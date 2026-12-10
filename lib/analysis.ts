import type { PreviewRun } from './diff/preview';
import type { LinkDiff, LinkDiffPhase } from './linkDiff';
import type { DifferMetrics } from './metrics';
import type { PageContent } from './parse/extract';
import type { Snapshot } from './wayback';

// what to run on an L1 link: just the similarity, or a full diff (+ similarity)
export type L1Mode = 'similarity' | 'diff';

// configuration for analysis behavior
export interface AnalysisConfig {
  skipL1Similarity?: boolean; // If true, only parse L1 links without computing similarity (for benchmarking parse overhead)
  useFullL1Diffs?: boolean; // If true, compute full diffs for L1 links (for benchmarking diff overhead)
  // BENCHMARK ONLY: run every strategy whose L0 differ is in this list, overriding l0Algorithm/l1Algorithm
  // (e.g. ['myers-word', 'myers-block'] to compare both in one run)
  algorithms?: string[];
  // BENCHMARK ONLY: run each of these on every L1 link, on the same downloaded pages, overriding useFullL1Diffs.
  // results are labeled with their mode, and not cached
  modes?: L1Mode[];
  l0Algorithm: string; // the differ to run on L0 (picked in the popup)
  l1Algorithm: string; // the differ to run on each L1 link (picked in the popup)
}

// analysis state for one tab, written by the background script and rendered by the popup.
// fields fill in as each stage finishes
export interface Analysis {
  error?: string; // analysis failed
  runState?: RunState;
  rateLimitedUntil?: number; // set while paused by a Wayback rate limit (429): when the run can be resumed (ms since epoch)
  requestedDate?: string; // YYYY-MM-DD selected by the user; undefined = latest L0 snapshot
  scope?: AnalysisScope; // which part of the page this run covers (picked in the popup)
  l0Algorithm?: string; // differ picked in the popup for L0
  l1Algorithm?: string; // differ picked in the popup for L1 links
  livePage?: PageContent; // what the content script sends back (see lib/parse/extract.ts)
  snapshot?: Snapshot | null; // undefined = lookup in progress, null = no snapshot found
  snapshotError?: string;
  differMetrics?: DifferMetrics[]; // each differ run on (snapshot, live page); undefined = not done yet
  metricsError?: string; // e.g. snapshot HTML couldn't be fetched
  linksToLookUp?: string[]; // the L1 links we'll look up snapshots for (every link on the page); set when the L1 stage starts
  linkPhases?: Record<string, LinkPhase>; // keyed by link URL: the step each link is on; missing = not started (waiting for a rate-limit slot)
  linkLookups?: Record<string, LinkLookup>; // keyed by link URL; missing = not looked up yet
  linkDiffs?: Record<string, LinkDiff>; // keyed by link URL, for links with a snapshot; missing = not diffed (yet)
  totalDurationMs?: number; // sum of each link lookup's own time (lookups overlap, so this isn't time waited)
  times?: Times;
}

// which part of the page an analysis covers (picked in the popup):
//   visible: links at least partly on screen when Start is pressed
//   select: links inside the blocks the user picked on the page (see entrypoints/content/picker.ts)
//   full: every link on the page
// only L1 links are scoped (that's where the time goes: one 2.5 s lookup each); the L0 page is still diffed whole
// TODO: only score/highlight the L0 changes inside the scope, once L0 changes are highlighted on the page
export type AnalysisScope = 'visible' | 'select' | 'full';
export const ANALYSIS_SCOPES: AnalysisScope[] = ['visible', 'select', 'full'];

// how many L1 links each scope would check on the open page (content script -> popup, for time estimates).
// not for 'select': that depends on what gets picked, so its count is shown on the page while picking
export type LinkCounts = Record<Exclude<AnalysisScope, 'select'>, number>;
// name of the connection the popup opens to the content script to get live LinkCounts
// (see watchLinkCounts in entrypoints/content/scope.ts)
export const LINK_COUNTS_PORT = 'link-counts';

// whether the run is still going (set from the popup's pause / resume / stop buttons)
//   running: in progress
//   paused: no new L1 lookups start until resumed (ones already sent still finish). also set automatically when Wayback
//     rate-limits us; then it can't be resumed until rateLimitedUntil
//   stopped: stopped by the user; no new lookups start, results so far are kept
//   done: finished on its own (incl. failing; see error)
export type RunState = 'running' | 'paused' | 'stopped' | 'done';

// wall-clock time (ms) of each step, i.e. how long we actually wait; missing = not started/done yet
export interface Times {
  total?: number; // since analysis started; updates as it runs
  page?: number; // content script parsing the live page
  snapshotLookup?: number; // CDX lookup for this page
  snapshotDownload?: number; // fetching the snapshot's HTML (incl. waiting for a rate-limit slot)
  differs?: number; // running every differ (see differMetrics for each one's breakdown)
  linkLookups?: number; // first L1 lookup started -> latest lookup/diff finished (incl. waiting for slots); updates as it runs
}

// the step one L1 link is on. stays at the last step started, so a result in linkLookups/linkDiffs takes precedence over it
export type LinkPhase =
  | 'lookingUp' // CDX request for a snapshot near the L0 snapshot sent (or about to be, within its slot)
  | LinkDiffPhase; // checking the live page / downloading the snapshot (see lib/linkDiff.ts)

// result of looking up one L1 link's snapshot closest to the L0 snapshot
export type LinkLookup =
  | { snapshot: Snapshot | null; durationMs: number }
  | { error: string; durationMs: number };

// what a run needs besides its scope; the popup sends these to the content script when Select starts picking,
// so they can go with the run once the user confirms the selection on the page
export interface RunSettings {
  date?: string; // YYYY-MM-DD
  l0Algorithm: string;
  l1Algorithm: string;
  cacheLinkResults: boolean; // the "Cache link diff results" checkbox; turns on AnalysisConfig.useFullL1Diffs
}

// sent from the background to the tab's content script on every save, so the overlay (L1 link badges) can update
// (content scripts can't read storage.session in Firefox, which doesn't support storage.session.setAccessLevel)
export interface AnalysisUpdateMessage {
  type: 'analysis-update';
  analysis: Analysis;
}

// sent from the background to the tab's content script once the L0 page is diffed: the selected L0 differ's whole
// diff, for highlighting the page's changes on it (see entrypoints/content/changes.ts). sent once, not saved with the
// Analysis (which is re-saved on every update), since it's the page's whole text; it's saved with the cached L0 diff
// instead (CrawlRecord.l0_changes in lib/storage/storage.ts)
export interface L0ChangesMessage {
  type: 'l0-changes';
  algorithm: string;
  runs: PreviewRun[];
}

// TEMPORARY: per-tab results are stored in storage.session (cleared when the browser closes)
// TODO: replace/complement with IndexedDB
export function analysisKey(tabId: number): string {
  return `analysis:${tabId}`;
}

// BENCHMARK ONLY: where benchmark/playwright.ts puts its AnalysisConfig settings (storage.session). a run counts as a
// benchmark run (always full page) if anything is saved here, so the popup's own settings go in RunSettings instead
export const CONFIG_KEY = 'analysisConfig';
