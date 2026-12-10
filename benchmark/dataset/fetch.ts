import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { LOOKUP_INTERVAL_MS } from '../../lib/waybackRateLimit';
import {
  captureKey, defaultCacheDir, isHttpUrl, loadManifest, readFixture, sha256, writeFixture,
  type Capture, type Fixture,
} from './fixtures';

const wayback = 'https://web.archive.org';
let nextLookupAt = 0;

class ArchiveUnavailable extends Error {}

async function request(url: URL): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    if (error instanceof TypeError) {
      const cause = error.cause as NodeJS.ErrnoException | undefined;
      const message = `Wayback request failed: ${String(cause ?? error)}`;
      if (cause?.code === 'ENOTFOUND' || cause?.code === 'EAI_AGAIN') throw new ArchiveUnavailable(message);
      throw new Error(message);
    }
    throw error;
  }
  if (response.status === 429) {
    const retryAfter = response.headers.get('Retry-After');
    await response.body?.cancel();
    throw new ArchiveUnavailable(`Wayback rate limited the fetch. Wait at least 10 minutes before retrying${retryAfter ? ` and respect Retry-After (${retryAfter})` : ''}.`);
  }
  return response;
}

async function fetchFixture(capture: Capture): Promise<Fixture> {
  const { url, timestamp } = capture;
  const lookup = new URL('/cdx/search/cdx', wayback);
  lookup.search = new URLSearchParams({
    url, from: timestamp, to: timestamp, matchType: 'exact',
    output: 'json', fl: 'timestamp,original,statuscode,mimetype',
  }).toString();

  await delay(Math.max(0, nextLookupAt - Date.now()));
  nextLookupAt = Date.now() + LOOKUP_INTERVAL_MS;
  const indexResponse = await request(lookup);
  if (!indexResponse.ok) {
    await indexResponse.body?.cancel();
    throw new Error(`Wayback CDX returned HTTP ${indexResponse.status}`);
  }
  const rows: unknown = await indexResponse.json();
  if (!Array.isArray(rows)) throw new Error('Unexpected Wayback CDX response');

  const matches = new Map<string, { originalUrl: string; status?: number }>();
  for (const row of rows) {
    if (!Array.isArray(row) || row[0] !== timestamp || !isHttpUrl(row[1])) continue;
    const status = Number(row[2]);
    if (Number.isInteger(status) && status >= 200 && status < 600) {
      matches.set(JSON.stringify([row[1], status]), { originalUrl: row[1], status });
    } else if (row[3] === 'warc/revisit') {
      matches.set(JSON.stringify([row[1], null]), { originalUrl: row[1] });
    }
  }
  const requested = new URL(url);
  const indexed = [...matches.values()];
  const exactUrlMatches = indexed.filter(({ originalUrl }) => new URL(originalUrl).href === requested.href);
  const canonicalUrlMatches = indexed.filter(({ originalUrl }) => {
    const original = new URL(originalUrl);
    return original.origin === requested.origin && original.search === requested.search
      && original.pathname.replace(/\/$/, '') === requested.pathname.replace(/\/$/, '');
  });
  const candidates = exactUrlMatches.length ? exactUrlMatches
    : canonicalUrlMatches.length ? canonicalUrlMatches : indexed;
  const [match] = candidates;
  if (!match) throw new Error('No exact capture with a recorded HTTP status or revisit record');
  if (candidates.length > 1) throw new Error('Conflicting CDX records for this timestamp');

  if (match.status !== undefined && match.status >= 300) {
    return { ...capture, originalUrl: match.originalUrl, status: match.status };
  }

  const replayUrl = new URL(`/web/${timestamp}id_/${match.originalUrl}`, wayback);
  const replay = await request(replayUrl);
  if (!replay.ok) {
    await replay.body?.cancel();
    const location = replay.headers.get('Location');
    throw new Error(`Wayback replay returned HTTP ${replay.status}${location ? ` with redirect to ${location}` : ''}`);
  }
  const mementoDate = replay.headers.get('Memento-Datetime');
  if (match.status === undefined && !mementoDate) {
    await replay.body?.cancel();
    throw new Error('Wayback revisit replay did not confirm the capture timestamp');
  }
  if (mementoDate) {
    const date = new Date(mementoDate);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19).replace(/\D/g, '') !== timestamp) {
      await replay.body?.cancel();
      throw new Error(`Wayback replay timestamp mismatch (${mementoDate})`);
    }
  }
  const fixture: Fixture = { ...capture, originalUrl: match.originalUrl, status: match.status ?? replay.status };
  const contentType = replay.headers.get('X-Archive-Orig-Content-Type') ?? replay.headers.get('Content-Type') ?? '';
  if (!/^(text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
    await replay.body?.cancel();
    return { ...fixture, htmlError: `Archived content type is ${contentType || 'unknown'}` };
  }
  const html = await replay.text();
  if (!html.trim()) return { ...fixture, htmlError: 'Archived HTML is empty' };
  return { ...fixture, html, htmlSha256: sha256(html) };
}

async function main() {
  const { values } = parseArgs({ options: {
    'cache-dir': { type: 'string', default: defaultCacheDir },
    manifest: { type: 'string' },
    id: { type: 'string', multiple: true },
  } });
  const cacheDir = values['cache-dir'];
  const manifest = await loadManifest(values.manifest);
  const ids = values.id;
  const cases = ids ? manifest.filter(({ id }) => ids.includes(id)) : manifest;
  for (const id of ids ?? []) {
    if (!cases.some((entry) => entry.id === id)) throw new Error(`Unknown manifest ID: ${id}`);
  }
  const captures = [...new Map(cases.flatMap(({ old, new: newer }) => [old, newer])
    .map((capture) => [captureKey(capture), capture])).values()];

  console.log(`Checking ${captures.length} unique captures for ${cases.length} pairs`);
  let available = 0;
  for (const capture of captures) {
    const description = `${capture.timestamp} ${capture.url}`;
    try {
      const cached = await readFixture(cacheDir, capture);
      if (cached) {
        console.log(`Cached  ${description}`);
      } else {
        const fixture = await fetchFixture(capture);
        await writeFixture(cacheDir, fixture);
        console.log(`Fetched ${description} (HTTP ${fixture.status}${fixture.htmlError ? `; ${fixture.htmlError}` : ''})`);
      }
      available++;
    } catch (error) {
      console.error(`Unavailable ${description}: ${String(error)}`);
      if (error instanceof ArchiveUnavailable) break;
    }
  }
  console.log(`${available}/${captures.length} capture fixtures available`);
  if (available !== captures.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
