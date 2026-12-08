import { ANALYSIS_SCOPES, analysisKey, CONFIG_KEY, type Analysis, type AnalysisScope, type AnalysisUpdateMessage, type AnalysisConfig, type L0ChangesMessage, type LinkLookup, type Times } from '@/lib/analysis';
import { diffLink, type LinkDiff } from '@/lib/linkDiff';
import type { PageContent } from '@/lib/parse/extract';
import { DEFAULT_L0_ALGORITHM, DEFAULT_L1_ALGORITHM, L0_ALGORITHMS, L1_ALGORITHMS, measureL0Diffs, type DifferMetrics } from '@/lib/metrics';
import { RunControl } from '@/lib/runControl';
import { fetchSnapshotHtml, findSnapshot, type Snapshot } from '@/lib/wayback';
import { WaybackRateLimitedError, waitForFreeSlot } from '@/lib/waybackRateLimit';
import { saveAnalysis, getAnalysis, clearAnalysis, saveCrawl, getCachedDiff, getCachedDiffs, saveRun, type CrawlRecord, type ChangeType } from '@/lib/storage/storage';
import { getSessionId, DEFAULT_CACHE_MAX_AGE_MS } from '@/lib/storage/session';

// the current analysis run for each tab
interface Run {
  runId: number;
  control: RunControl; // pause / resume / stop
  update: (changes: Partial<Analysis>) => Promise<void>; // saves changes to the run's results
}
const currentRun = new Map<number, Run>();
let nextRunId = 0;

// runs the analysis in the background so it keeps going after the popup closes
export default defineBackground(() => {
  // listen for message from the popup to trigger analysis
  browser.runtime.onMessage.addListener((msg, sender) => {
    if (msg.type === 'analyze-tab') {
      // from the popup (which says which tab), or from a tab's content script (Select scope, after picking on the page)
      const tabId: number | undefined = msg.tabId ?? sender.tab?.id;
      if (tabId === undefined) return;
      const date = typeof msg.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(msg.date) ? msg.date : undefined;
      // unknown/missing names fall back to the defaults
      const l0Algorithm = L0_ALGORITHMS.includes(msg.l0Algorithm) ? msg.l0Algorithm : DEFAULT_L0_ALGORITHM;
      const l1Algorithm = L1_ALGORITHMS.includes(msg.l1Algorithm) ? msg.l1Algorithm : DEFAULT_L1_ALGORITHM;
      const scope: AnalysisScope = ANALYSIS_SCOPES.includes(msg.scope) ? msg.scope : 'full';
      // link results are only cached when full L1 diffs are on (see analyzeLinks), so the popup's cache checkbox turns those on
      const useFullL1Diffs = msg.cacheLinkResults === true;
      analyzeTab(tabId, date, scope, { l0Algorithm, l1Algorithm, useFullL1Diffs });
    } else if (msg.type === 'pause-tab' || msg.type === 'resume-tab' || msg.type === 'stop-tab') {
      controlTab(msg.tabId, msg.type);
    }
  });

  // clear a tab's results when it loads a new page (or reloads), so the popup doesn't show prev page results
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') clearTab(tabId);
  });
  // clean up when a tab is closed
  browser.tabs.onRemoved.addListener((tabId) => clearTab(tabId));
});

function clearTab(tabId: number) {
  currentRun.get(tabId)?.control.stop(); // releases anything waiting on a pause
  currentRun.delete(tabId);
  clearAnalysis(tabId).catch(() => {}); // Clear from IndexedDB
}

// save a tab's results (for the popup, which watches IndexedDB) and send them to the tab (for the overlay's badges)
// TODO: both happen on every progress change; throttle if it gets expensive on pages with many links
async function save(tabId: number, analysis: Analysis) {
  await saveAnalysis(tabId, analysis);
  const message: AnalysisUpdateMessage = { type: 'analysis-update', analysis };
  // fails if the tab has no content script (e.g. a browser page) or is mid-navigation; the overlay just misses that update
  browser.tabs.sendMessage(tabId, message).catch(() => {});
}

// pause / resume / stop the tab's current run (from the popup's buttons)
async function controlTab(tabId: number, action: 'pause-tab' | 'resume-tab' | 'stop-tab') {
  const run = currentRun.get(tabId);
  if (!run) {
    // no run in memory (e.g. the service worker was restarted), so there's nothing to resume:
    // mark saved results as stopped so the popup doesn't stay stuck on paused/running
    const saved = await getAnalysis(tabId);
    if (saved && (saved.runState === 'running' || saved.runState === 'paused')) {
      await save(tabId, { ...saved, runState: 'stopped' });
    }
    return;
  }
  if (run.control.stopped) return;
  if (action === 'pause-tab') {
    run.control.pause();
    await run.update({ runState: 'paused' });
  } else if (action === 'resume-tab') {
    if (!run.control.resume()) return; // still rate-limited (the popup's button is disabled until then)
    await run.update({ runState: 'running', rateLimitedUntil: undefined });
  } else {
    run.control.stop();
    await run.update({ runState: 'stopped', rateLimitedUntil: undefined });
  }
}

// analyze a single tab, saving results to storage.session as they become available
// TEMPORARY: using storage.session for now;
// TODO: replace/complement with IndexedDB
async function analyzeTab(tabId: number, requestedDate: string | undefined, selectedScope: AnalysisScope, selected: Pick<AnalysisConfig, 'l0Algorithm' | 'l1Algorithm' | 'useFullL1Diffs'>) {
  const key = analysisKey(tabId);
  const runId = ++nextRunId;
  currentRun.get(tabId)?.control.stop(); // a previous run on this tab (e.g. paused) stops starting new work
  const control = new RunControl(() => void browser.runtime.getPlatformInfo());
  // registered right away, so the previous run's in-flight requests stop saving immediately
  const run: Run = { runId, control, update: async () => {} }; // `update` is filled in once the results object exists
  currentRun.set(tabId, run);
  const isCurrent = () => currentRun.get(tabId)?.runId === runId;

  // extra settings from a benchmark run (set in storage by benchmark/playwright.ts), if any; its `algorithms`
  // overrides the popup's selected differs (the benchmark clicks the popup's Start button with the selects' defaults)
  const configData = await browser.storage.session.get(CONFIG_KEY);
  const config: AnalysisConfig = { ...selected, ...(configData[CONFIG_KEY] as Partial<AnalysisConfig> | undefined) };
  // a benchmark run always covers the full page (it clicks the popup's Start, whatever scope is selected there)
  const scope: AnalysisScope = configData[CONFIG_KEY] ? 'full' : selectedScope;

  // wall-clock time of each step (see Times); total and linkLookups are refreshed on every update
  const start = performance.now();
  let linksStart: number | undefined;
  const times: Times = {};

  // accumulated results; each update merges in new fields and re-saves the whole thing
  const analysis: Analysis = {
    runState: 'running',
    times,
    requestedDate,
    scope,
    l0Algorithm: config.l0Algorithm,
    l1Algorithm: config.l1Algorithm,
  };
  const update = async (changes: Partial<Analysis>) => {
    Object.assign(analysis, changes);
    times.total = performance.now() - start;
    if (linksStart !== undefined) times.linkLookups = performance.now() - linksStart;
    // only save if this run is still current (else outdated: tab navigated/closed, or Analyze re-clicked)
    if (isCurrent()) await save(tabId, analysis);
  };
  run.update = update;
  // a run that ends on its own is done (unless the user stopped it, which already saved 'stopped')
  const finish = (changes: Partial<Analysis> = {}) => update({ ...changes, ...(!control.stopped && { runState: 'done' }) });
  // replace the old results with this run's (so far empty) ones, so the popup sees it's running
  await update({});

  let livePage: PageContent;
  let liveHtml: string; // kept here only, not saved with the results (too big to re-save on every update)
  // try to get the page links from the content script
  try {
    ({ html: liveHtml, ...livePage } = await timed<PageContent & { html: string }>(times, 'page', () =>
      browser.tabs.sendMessage(tabId, { type: 'analyze', scope }),
    ));
  } catch (err) {
    await finish({ error: `Could not analyze page: ${err}` });
    return;
  }
  await update({ livePage }); // links ready; snapshot still pending

  // Find either the latest L0 snapshot or the one closest to the requested date. Noon makes a
  // date-only selection neutral with respect to captures earlier/later on that calendar day.
  // (timed() is inside pauseOnRateLimit, so a step's time doesn't include a rate-limit pause)
  let snapshot: Snapshot | null = null;
  try {
    const targetTimestamp = requestedDate ? `${requestedDate.replaceAll('-', '')}120000` : undefined;
    snapshot = await pauseOnRateLimit(control, update, () =>
      timed(times, 'snapshotLookup', () => findSnapshot(livePage.url, targetTimestamp)),
    );
    await update({ snapshot });
  } catch (err) {
    await update({ snapshotError: `${err}` });
  }

  // Session ID for crawl storage (ULID-based, persists across tabs)
  const sessionId = await getSessionId();
  let l0CacheHit = false;

  // diff the snapshot against the live page with every differ. the CDX lookup above only gives us the
  // snapshot's link; following it to get the HTML is 1 more Wayback request (paced like the lookup)
  if (snapshot) {
    // highlight the L0 page's changes on it
    const showChanges = (message: L0ChangesMessage) => {
      if (isCurrent()) browser.tabs.sendMessage(tabId, message).catch(() => {}); // see save()
    };

    // Check for cached L0 diff first. one without the changes to highlight can't be used (e.g. saved when this page was
    // an L1 link, or before they were saved)
    const cachedL0 = await getCachedDiff(livePage.url, DEFAULT_CACHE_MAX_AGE_MS, snapshot.timestamp, config.l0Algorithm);
    if (cachedL0?.l0Changes) {
      // Use cached diff
      l0CacheHit = true;
      await update({ differMetrics: cachedL0.diff });
      showChanges(cachedL0.l0Changes);
    } else {
      try {
        const snapshotHtml = await pauseOnRateLimit(control, update, () =>
          timed(times, 'snapshotDownload', () => fetchSnapshotHtml(snapshot!)),
        );
        const { metrics, runs } = await timed(times, 'differs', async () => measureL0Diffs(snapshotHtml, liveHtml, config));
        await update({ differMetrics: metrics });

        // the selected L0 differ's diff, for highlighting the changes on the page (a benchmark config can run several)
        const algorithm = runs[config.l0Algorithm] ? config.l0Algorithm : Object.keys(runs)[0];
        const l0Changes: L0ChangesMessage | undefined = algorithm ? { type: 'l0-changes', algorithm, runs: runs[algorithm]! } : undefined;
        if (l0Changes) showChanges(l0Changes);

        // Save L0 diff to IndexedDB for future cache hits
        const l0CrawlRecord: CrawlRecord = {
          url: livePage.url,
          status: 200,
          session_id: sessionId,
          parent_crawl_ts: start,
          crawl_timestamp: Date.now(),
          change_type: null, // L0 doesn't have a single change type
          parent_url: null, // L0 has no parent
          diff: metrics,
          snapshot_target: snapshot.timestamp,
          l0_changes: l0Changes,
        };
        saveCrawl(l0CrawlRecord).catch(() => {}); // Fire and forget
      } catch (err) {
        await update({ metricsError: `${err}` });
      }
    }
  }

  // the user's pause/stop takes effect here at the earliest: the L0 page (a few requests) always finishes,
  // unless Wayback rate-limits it (see pauseOnRateLimit)
  await control.waitIfPaused();
  if (control.stopped) return;

  // Anchor every L1 lookup to the actual L0 capture so all archived pages are from as close to
  // the same moment as Wayback can provide.
  // every L1 link, in page order (lookups are paced at 24/min, so a page with many links takes a while;
  // the popup shows progress + time left, and the user can pause/stop)
  const linksToLookUp = livePage.links;
  linksStart = performance.now();
  await update({ linksToLookUp, linkLookups: {}, linkDiffs: {} });

  await analyzeLinks(linksToLookUp, snapshot?.timestamp, analysis, update, isCurrent, config, control, start, sessionId, livePage.url);

  // Save run record for latency analysis
  const linkDiffCount = Object.keys(analysis.linkDiffs ?? {}).length;
  saveRun({
    url: livePage.url,
    sessionId,
    timestamp: Date.now(),
    cacheHit: l0CacheHit,
    times: { ...times },
    linkCount: linkDiffCount,
    algorithm: config.l0Algorithm,
  }).catch(() => {}); // Fire and forget

  await finish();
}

// run `fn`, recording how long it took (wall-clock) in times[step], even if it throws
async function timed<T>(times: Times, step: Exclude<keyof Times, 'total'>, fn: () => Promise<T>): Promise<T> {
  const t = performance.now();
  try {
    return await fn();
  } finally {
    times[step] = performance.now() - t;
  }
}

// run `request` (something that sends Wayback requests). if Wayback rate-limits us (429), pause the whole run instead of
// failing, and try the same request again once the user resumes, so no progress is lost. resuming is only possible after
// the block is over (see RunControl.resume); we never retry on our own (see waybackRateLimit.ts).
// throws the WaybackRateLimitedError only if the run is stopped instead of resumed
async function pauseOnRateLimit<T>(
  control: RunControl,
  update: (changes: Partial<Analysis>) => Promise<void>,
  request: () => Promise<T>,
): Promise<T> {
  while (true) {
    try {
      return await request();
    } catch (err) {
      if (!(err instanceof WaybackRateLimitedError) || control.stopped) throw err;
      control.pause(err.blockedUntil);
      await update({ runState: 'paused', rateLimitedUntil: control.blockedUntil });
      await control.waitIfPaused();
      if (control.stopped) throw err;
    }
  }
}

// check (+ diff, if it has a snapshot) one L1 link and save the result. if Wayback rate-limits us, the run pauses and the
// link is retried on resume (re-fetching the live page too); throws only if stopped while rate-limited
// NOTE: cache is checked upfront in analyzeLinks, so this only handles uncached links
async function diffAndSaveUncached(
  link: string,
  snapshot: Snapshot | null,
  targetTimestamp: string | undefined, // what `snapshot` was looked up with (see analyzeLinks)
  analysis: Analysis,
  update: (changes: Partial<Analysis>) => Promise<void>,
  isCurrent: () => boolean,
  config: AnalysisConfig,
  control: RunControl,
  start: number,
  sessionId: string,
  parentUrl: string,
): Promise<void> {
  const diff = await pauseOnRateLimit(control, update, () =>
    diffLink(link, snapshot, (phase) => void update({ linkPhases: { ...analysis.linkPhases, [link]: phase } }), config),
  );
  if (isCurrent()) {
    await update({ linkDiffs: { ...analysis.linkDiffs, [link]: diff } });

    // Save to crawls store when useFullL1Diffs is enabled (for persistent diff storage with indexes)
    if (config.useFullL1Diffs && 'metrics' in diff) {
      const crawlRecord: CrawlRecord = {
        url: link,
        status: diff.live.status,
        session_id: sessionId,
        parent_crawl_ts: start,
        crawl_timestamp: Date.now(),
        change_type: getChangeType(diff),
        parent_url: parentUrl,
        diff: diff.metrics as DifferMetrics[],
        snapshot_target: targetTimestamp ?? null,
      };
      saveCrawl(crawlRecord).catch(() => {}); // Fire and forget, don't block analysis
    }
  }
}

// Extract change type from diff result for crawl storage
function getChangeType(diff: LinkDiff): ChangeType | null {
  if ('rot' in diff) return 'rotted';
  if ('metrics' in diff) {
    // Use the first metric's label as the change type
    const firstMetric = diff.metrics[0];
    if (firstMetric && !('error' in firstMetric)) {
      return firstMetric.label as ChangeType;
    }
  }
  return null;
}

// look up + check every L1 link, starting one lookup per rate-limit slot without waiting for earlier ones to
// finish, so several can be in flight at once. every Wayback request (this run's and other tabs') goes through
// waybackFetch, which paces lookups (24/min) and snapshot downloads (~456/min) on separate clocks (see waybackRateLimit.ts)
async function analyzeLinks(
  linksToLookUp: string[],
  targetTimestamp: string | undefined,
  analysis: Analysis,
  update: (changes: Partial<Analysis>) => Promise<void>,
  isCurrent: () => boolean,
  config: AnalysisConfig,
  control: RunControl,
  start: number,
  sessionId: string,
  parentUrl: string,
) {
  // OPTIMIZATION: batch check all caches upfront (when useFullL1Diffs is enabled)
  // This avoids waiting for rate-limit slots for cached links
  const cachedDiffs = config.useFullL1Diffs
    ? await getCachedDiffs(linksToLookUp, DEFAULT_CACHE_MAX_AGE_MS, targetTimestamp ?? null, config.l1Algorithm)
    : new Map();

  // Process ALL cached links in a single batch update (no sequential awaits)
  if (cachedDiffs.size > 0 && isCurrent() && !control.stopped) {
    const batchedLinkDiffs: Record<string, LinkDiff> = {};
    for (const [link, cached] of cachedDiffs) {
      batchedLinkDiffs[link] = {
        live: { status: 200 },
        metrics: cached.diff,
        durationMs: 0,
        timings: { liveFetchMs: 0, totalMs: 0 },
      };
    }
    await update({ linkDiffs: { ...analysis.linkDiffs, ...batchedLinkDiffs } });
  }

  // Filter out cached links - only rate-limit the ones we need to fetch
  const uncachedLinks = linksToLookUp.filter(link => !cachedDiffs.has(link));

  const lookUpLink = async (link: string) => {
    let startTime = performance.now();
    let result: LinkLookup;

    try {
      const snapshot = await pauseOnRateLimit(control, update, () => {
        startTime = performance.now(); // a retry after a rate-limit pause is timed from its own start
        // not awaited: the lookup has to take its rate-limit slot right away, or the loop below would see the
        // slot still free and start more lookups while this save is in progress
        void update({ linkPhases: { ...analysis.linkPhases, [link]: 'lookingUp' } });
        return findSnapshot(link, targetTimestamp);
      });
      result = { snapshot, durationMs: performance.now() - startTime };
    } catch (err) {
      if (err instanceof WaybackRateLimitedError) return; // stopped while rate-limited: the link was never checked
      result = { error: `${err}`, durationMs: performance.now() - startTime };
    }

    if (!isCurrent()) return;
    const updatedLookups = { ...analysis.linkLookups, [link]: result };
    const totalDurationMs = Object.values(updatedLookups).reduce((sum, r) => sum + r.durationMs, 0);
    await update({ linkLookups: updatedLookups, totalDurationMs });
    if (!('snapshot' in result)) return;

    // check every looked-up link for link rot (and diff it if it has a snapshot); the snapshot fetch goes
    // through waybackFetch, on the download clock (so it doesn't hold up the remaining lookups)
    await diffAndSaveUncached(link, result.snapshot, targetTimestamp, analysis, update, isCurrent, config, control, start, sessionId, parentUrl);
  };

  // start one lookup per free slot (without waiting for it to finish); stop starting new ones once
  // this run is outdated or stopped. while paused (by the user or a 429), wait (lookups already sent keep going)
  const lookupPromises: Promise<void>[] = [];
  for (const link of uncachedLinks) {
    await waitForFreeSlot('lookup');
    await control.waitIfPaused();
    if (!isCurrent() || control.stopped) break;
    lookupPromises.push(lookUpLink(link));
  }

  await Promise.allSettled(lookupPromises);
}
