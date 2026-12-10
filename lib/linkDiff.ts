// checks + diffs one L1 link: fetches its live page (from the link's own site) and checks it for link rot
// if it's fine and has a snapshot, fetches the snapshot's HTML (from Wayback) and
// computes each strategy's L1 similarity score (see DiffStrategy in lib/metrics.ts); no full diff is kept.
// to see a link's full diff, open the link and click Analyze

// only the L1 page's own content is diffed; its links (L2) aren't followed; we stop
// after one level: when the user opens an L1 page, it becomes the new L0 and gets analyzed from there

import { measureL1Similarities, measureL1Diffs, type SimilarityMetrics, type DifferMetrics } from './metrics';
import { fetchSnapshotHtml, type Snapshot } from './wayback';
import { WaybackRateLimitedError } from './waybackRateLimit';
import type { AnalysisConfig, L1Mode } from './analysis';

// give up on a live page after this long (same as Wayback requests)
const LIVE_TIMEOUT_MS = 30 * 1000;

// HTTP statuses that don't tell us whether the page is gone, so they're not counted as link rot:
//   401: needs a login (we don't send the user's cookies),
//   429: rate limited,
//   403: often bot protection (e.g. Cloudflare), but some sites also use it for removed pages
// TODO: validate?
const BLOCKED_STATUSES = [401, 403, 429];

// Timing breakdown for L1 link analysis
export interface LinkDiffTimings {
  liveFetchMs: number; // time to fetch the live page
  snapshotDownloadMs?: number; // time to download snapshot (if applicable)
  diffMs?: number; // time to compute diff/similarity (if applicable)
  totalMs: number; // total time for the entire operation
}

export type LinkDiff =
  // both versions fetched + compared: each L1 differ's metrics (similarity-only or full diff based on config).
  // `mode` is only set in benchmark runs, which can have both for each differ (see AnalysisConfig.modes)
  | { live: LiveFetch; metrics: ((SimilarityMetrics | DifferMetrics) & { mode?: L1Mode })[]; durationMs: number; timings: LinkDiffTimings }
  // link rot: the live page is gone or the site can't be reached, so it isn't diffed
  | { live?: LiveFetch; rot: string; durationMs: number; timings: LinkDiffTimings } // no `live` if the site couldn't be reached at all
  // live page is fine but not diffed (e.g. no snapshot, not an HTML page, blocked)
  | { live: LiveFetch; skipped: string; durationMs: number; timings: LinkDiffTimings }
  // something failed (e.g. timeout, snapshot fetch failed)
  | { error: string; durationMs: number; timings: LinkDiffTimings };

// what we got back when fetching the live page
export interface LiveFetch {
  status: number; // HTTP status, e.g. 200, 404
  // the URL we ended up at, if it redirected. redirects aren't counted as link rot (e.g. youtu.be -> youtube.com is fine)
  // TODO: detect unrelated redirects (e.g. to a domain parking page); maybe redirected + very low similarity to the snapshot?
  redirectedTo?: string;
}

// the step diffLink is on, for showing progress
export type LinkDiffPhase =
  | 'checkingLive' // fetching the live page
  | 'waitingToDownload' // snapshot download waiting for a rate-limit slot
  | 'downloadingSnapshot'; // snapshot download sent to Wayback

// `snapshot`: the link's snapshot closest to its L0 page's snapshot, or null if it has none
// (then it's only checked for link rot)
// `onPhase`: called as each step starts; not awaited, so e.g. saving progress doesn't delay the step or add to its time
// `config`: analysis configuration (e.g., whether to compute full diffs for L1)
// throws WaybackRateLimitedError if Wayback rate-limits the snapshot fetch, so the caller can pause and retry
export async function diffLink(
  link: string,
  snapshot: Snapshot | null,
  onPhase: (phase: LinkDiffPhase) => void = () => {},
  config: AnalysisConfig,
): Promise<LinkDiff> {
  const start = performance.now();
  const durationMs = () => performance.now() - start;

  // Track timing for each phase
  const timings: LinkDiffTimings = {
    liveFetchMs: 0,
    totalMs: 0,
  };

  let live: LiveFetch;
  let liveHtml: string;
  onPhase('checkingLive');

  const liveFetchStart = performance.now();
  try {
    // NOT through waybackFetch: this goes to the link's own site, so Wayback's rate limit doesn't apply
    // (needs host_permissions for all sites; see wxt.config.ts)
    // raw HTML, before any JavaScript runs, same as the snapshot (unlike L0, which we read after JS)
    const res = await fetch(link, { signal: AbortSignal.timeout(LIVE_TIMEOUT_MS) });
    live = { status: res.status, ...(res.redirected && { redirectedTo: res.url }) };
    const rot = rotReason(res);
    timings.liveFetchMs = performance.now() - liveFetchStart;
    timings.totalMs = durationMs();
    if (rot) return { live, rot, durationMs: durationMs(), timings };
    if (!res.ok) return { live, skipped: `live page returned ${res.status} (probably blocking automated requests)`, durationMs: durationMs(), timings };
    if (!snapshot) return { live, skipped: 'no snapshot to compare against', durationMs: durationMs(), timings };
    const type = res.headers.get('Content-Type') ?? '';
    if (!type.includes('html')) return { live, skipped: `not an HTML page (${type || 'unknown type'})`, durationMs: durationMs(), timings };
    liveHtml = await res.text();
    timings.liveFetchMs = performance.now() - liveFetchStart;
  } catch (err) {
    timings.liveFetchMs = performance.now() - liveFetchStart;
    timings.totalMs = durationMs();
    // a timeout could just be a slow site, so it's an error rather than link rot
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return { error: `live page timed out after ${LIVE_TIMEOUT_MS / 1000}s`, durationMs: durationMs(), timings };
    }
    // anything else (e.g. the domain no longer exists, connection refused): the site couldn't be reached at all
    // TODO: retry once before calling it rot?
    return { rot: `site unreachable (${err})`, durationMs: durationMs(), timings };
  }

  let snapshotHtml: string;
  onPhase('waitingToDownload');

  const snapshotStart = performance.now();
  try {
    // 1 more Wayback request, rate-limited by waybackFetch
    snapshotHtml = await fetchSnapshotHtml(snapshot, () => onPhase('downloadingSnapshot'));
    timings.snapshotDownloadMs = performance.now() - snapshotStart;
  } catch (err) {
    timings.snapshotDownloadMs = performance.now() - snapshotStart;
    timings.totalMs = durationMs();
    if (err instanceof WaybackRateLimitedError) throw err;
    return { error: `snapshot: ${err}`, durationMs: durationMs(), timings };
  }

  // Use full diffs or similarity-only based on config
  const diffStart = performance.now();
  const measure = (mode: L1Mode) => (mode === 'diff' ? measureL1Diffs : measureL1Similarities)(snapshotHtml, liveHtml, config);
  const metrics = config.modes?.length
    ? config.modes.flatMap((mode) => measure(mode).map((m) => ({ ...m, mode })))
    : measure(config.useFullL1Diffs ? 'diff' : 'similarity');
  timings.diffMs = performance.now() - diffStart;
  timings.totalMs = durationMs();

  return { live, metrics, durationMs: durationMs(), timings };
}

// why the live page counts as link rot, if it does:
//   an error status (e.g. 404 not found, 410 gone, 500), except ones that don't tell us if the page is gone (see BLOCKED_STATUSES)
// (an unreachable site is also rot; see diffLink)
function rotReason(res: Response): string | undefined {
  if (res.status >= 400 && !BLOCKED_STATUSES.includes(res.status)) return `live page returned ${res.status}`;
  return undefined;
}
