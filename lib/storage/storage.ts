import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { ChangeLabel } from "../classify/classify-interface";
import type { DifferMetrics } from "../metrics";

// the classifier's label, or "rotted" if the link is dead (decided before any diff runs, so it isn't a classifier label)
// TODO: add more types instead of a null change_type (e.g. "no_snapshot", "blocked"), if we want to tell those apart in saved data?
export type ChangeType = ChangeLabel | "rotted";

// Performance and storage metrics
export interface StorageMetrics {
  operation: string;
  durationMs: number;
  recordCount?: number;
  storageBefore?: number;
  storageAfter?: number;
  storageUsed?: number;
  serializedSizeBytes?: number;
  timestamp: number;
}

export interface StorageEstimate {
  usage: number;
  quota: number;
  usageDetails?: Record<string, number>;
  percentUsed: number;
}

export interface CrawlRecord {
  id?: number;
  url: string;
  status: number | null;        // HTTP code; null if the request failed (DNS, timeout)
  error_message?: string // if error
  session_id: string;
  parent_crawl_ts: number;      // ms since when the user clicked
  crawl_timestamp: number;      // ms since when this URL was fetched
  change_type: ChangeType | null; // null = no verdict (e.g. no snapshot, not HTML, blocked, failed)
  parent_url: string | null;    // null for the L0 page
  diff: DifferMetrics[] | null; // full diff metrics when useFullL1Diffs is enabled; null otherwise
}

interface AnalysisRecord {
  tabId: number;
  analysis: any; // Using any to match the existing Analysis type from lib/analysis.ts
  timestamp: number;
}

interface RefDeltaDB extends DBSchema {
  crawls: {
    key: number;
    value: CrawlRecord;
    indexes: {
      by_url: string;
      by_session: string;
      by_parent: [string, number];        // [parent_url, parent_crawl_ts]
      by_url_time: [string, number];      // [url, crawl_timestamp]
    };
  };
  analyses: {
    key: number; // tabId
    value: AnalysisRecord;
    indexes: {
      by_timestamp: number;
    };
  };
}

const DB_NAME = "refdelta";
const DB_VERSION = 2; // Incremented for new analyses store

let dbPromise: Promise<IDBPDatabase<RefDeltaDB>> | null = null;

export function getDB() {
  if (!dbPromise) {
    dbPromise = openDB<RefDeltaDB>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        // Create crawls store if it doesn't exist (v1)
        if (!db.objectStoreNames.contains("crawls")) {
          const store = db.createObjectStore("crawls", { keyPath: "id", autoIncrement: true });
          store.createIndex("by_url", "url");
          store.createIndex("by_session", "session_id");
          store.createIndex("by_parent", ["parent_url", "parent_crawl_ts"]);
          store.createIndex("by_url_time", ["url", "crawl_timestamp"]);
        }

        // Create analyses store (v2)
        if (oldVersion < 2 && !db.objectStoreNames.contains("analyses")) {
          const analysesStore = db.createObjectStore("analyses", { keyPath: "tabId" });
          analysesStore.createIndex("by_timestamp", "timestamp");
        }
      },
    });
  }
  return dbPromise;
}

// insert one record + return id 
export async function saveCrawl(record: CrawlRecord): Promise<number> {
  const db = await getDB();
  return db.add("crawls", record);
}

// insert mult records 
export async function saveCrawls(records: CrawlRecord[]): Promise<void> {
  const db = await getDB();
  const tx = db.transaction("crawls", "readwrite");
  await Promise.all([...records.map(r => tx.store.add(r)), tx.done]);
}

// get all links from parent
export async function getChildren(parentUrl: string, parentCrawlTs: number) {
  const db = await getDB();
  return db.getAllFromIndex("crawls", "by_parent", [parentUrl, parentCrawlTs]);
}

// fet most recent for url 
export async function getLatest(url: string): Promise<CrawlRecord | undefined> {
  const db = await getDB();
  const range = IDBKeyRange.bound([url, 0], [url, Infinity]);
  const cursor = await db.transaction("crawls").store
    .index("by_url_time").openCursor(range, "prev");  
  return cursor?.value;
}


export async function getSession(sessionId: string) {
  const db = await getDB();
  return db.getAllFromIndex("crawls", "by_session", sessionId);
}

// delete a session for cleanup
export async function clearSession(sessionId: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction("crawls", "readwrite");
  for await (const cursor of tx.store.index("by_session").iterate(sessionId)) {
    await cursor.delete();
  }
  await tx.done;
}

// --- Diff Retrieval (optimized for speed) ---

// Get diff for a specific URL in a session (fastest lookup for popup)
export async function getDiff(url: string, sessionId: string): Promise<DifferMetrics[] | null> {
  const db = await getDB();
  // Use the by_session index and filter by URL (session is usually small)
  const records = await db.getAllFromIndex("crawls", "by_session", sessionId);
  const record = records.find(r => r.url === url);
  return record?.diff ?? null;
}

// Get all diffs for a session (for batch loading)
export async function getSessionDiffs(sessionId: string): Promise<Map<string, DifferMetrics[]>> {
  const db = await getDB();
  const records = await db.getAllFromIndex("crawls", "by_session", sessionId);
  const diffs = new Map<string, DifferMetrics[]>();
  for (const record of records) {
    if (record.diff) {
      diffs.set(record.url, record.diff);
    }
  }
  return diffs;
}

// Get diff history for a URL across all sessions (sorted by time, newest first)
export async function getDiffHistory(url: string): Promise<CrawlRecord[]> {
  const db = await getDB();
  const range = IDBKeyRange.bound([url, 0], [url, Infinity]);
  const records: CrawlRecord[] = [];
  const cursor = await db.transaction("crawls").store
    .index("by_url_time").openCursor(range, "prev");

  let current = cursor;
  while (current) {
    if (current.value.diff) {
      records.push(current.value);
    }
    current = await current.continue();
  }
  return records;
}

// --- Analysis Storage ---

// Save analysis for a tab
export async function saveAnalysis(tabId: number, analysis: any): Promise<void> {
  const db = await getDB();
  await db.put("analyses", {
    tabId,
    analysis,
    timestamp: Date.now(),
  });
}

// Get analysis for a tab
export async function getAnalysis(tabId: number): Promise<any | undefined> {
  const db = await getDB();
  const record = await db.get("analyses", tabId);
  return record?.analysis;
}

// Delete analysis for a tab
export async function clearAnalysis(tabId: number): Promise<void> {
  const db = await getDB();
  await db.delete("analyses", tabId);
}

// Get all analyses (for debugging/cleanup)
export async function getAllAnalyses(): Promise<AnalysisRecord[]> {
  const db = await getDB();
  return db.getAll("analyses");
}

// Clear old analyses (older than N days)
export async function clearOldAnalyses(daysOld: number = 7): Promise<number> {
  const db = await getDB();
  const cutoff = Date.now() - daysOld * 24 * 60 * 60 * 1000;
  const tx = db.transaction("analyses", "readwrite");
  let deleted = 0;

  for await (const cursor of tx.store.index("by_timestamp").iterate()) {
    if (cursor.value.timestamp < cutoff) {
      await cursor.delete();
      deleted++;
    }
  }

  await tx.done;
  return deleted;
}

// --- Performance & Storage Metrics ---

// Get current storage estimate
export async function getStorageEstimate(): Promise<StorageEstimate> {
  const estimate = await navigator.storage.estimate();
  return {
    usage: estimate.usage ?? 0,
    quota: estimate.quota ?? 0,
    usageDetails: estimate.usageDetails,
    percentUsed: ((estimate.usage ?? 0) / (estimate.quota ?? 1)) * 100,
  };
}

// Get total record count
export async function getRecordCount(): Promise<number> {
  const db = await getDB();
  return db.count("crawls");
}

// Get serialized size of data
export function getSerializedSize(data: unknown): number {
  return new TextEncoder().encode(JSON.stringify(data)).length;
}

// Instrumented version: saveCrawl with metrics
export async function saveCrawlWithMetrics(record: CrawlRecord): Promise<{ id: number; metrics: StorageMetrics }> {
  const start = performance.now();
  const storageBefore = (await navigator.storage.estimate()).usage ?? 0;
  const serializedSizeBytes = getSerializedSize(record);

  const id = await saveCrawl(record);

  const storageAfter = (await navigator.storage.estimate()).usage ?? 0;
  const durationMs = performance.now() - start;

  const metrics: StorageMetrics = {
    operation: 'saveCrawl',
    durationMs,
    recordCount: 1,
    storageBefore,
    storageAfter,
    storageUsed: storageAfter - storageBefore,
    serializedSizeBytes,
    timestamp: Date.now(),
  };

  return { id, metrics };
}

// Instrumented version: saveCrawls with metrics
export async function saveCrawlsWithMetrics(records: CrawlRecord[]): Promise<StorageMetrics> {
  const start = performance.now();
  const storageBefore = (await navigator.storage.estimate()).usage ?? 0;
  const serializedSizeBytes = getSerializedSize(records);

  await saveCrawls(records);

  const storageAfter = (await navigator.storage.estimate()).usage ?? 0;
  const durationMs = performance.now() - start;

  return {
    operation: 'saveCrawls',
    durationMs,
    recordCount: records.length,
    storageBefore,
    storageAfter,
    storageUsed: storageAfter - storageBefore,
    serializedSizeBytes,
    timestamp: Date.now(),
  };
}

// Instrumented version: getChildren with metrics
export async function getChildrenWithMetrics(parentUrl: string, parentCrawlTs: number): Promise<{ records: CrawlRecord[]; metrics: StorageMetrics }> {
  const start = performance.now();

  const records = await getChildren(parentUrl, parentCrawlTs);

  const durationMs = performance.now() - start;

  const metrics: StorageMetrics = {
    operation: 'getChildren',
    durationMs,
    recordCount: records.length,
    serializedSizeBytes: getSerializedSize(records),
    timestamp: Date.now(),
  };

  return { records, metrics };
}

// Instrumented version: getLatest with metrics
export async function getLatestWithMetrics(url: string): Promise<{ record: CrawlRecord | undefined; metrics: StorageMetrics }> {
  const start = performance.now();

  const record = await getLatest(url);

  const durationMs = performance.now() - start;

  const metrics: StorageMetrics = {
    operation: 'getLatest',
    durationMs,
    recordCount: record ? 1 : 0,
    serializedSizeBytes: record ? getSerializedSize(record) : 0,
    timestamp: Date.now(),
  };

  return { record, metrics };
}

// Instrumented version: getSession with metrics
export async function getSessionWithMetrics(sessionId: string): Promise<{ records: CrawlRecord[]; metrics: StorageMetrics }> {
  const start = performance.now();

  const records = await getSession(sessionId);

  const durationMs = performance.now() - start;

  const metrics: StorageMetrics = {
    operation: 'getSession',
    durationMs,
    recordCount: records.length,
    serializedSizeBytes: getSerializedSize(records),
    timestamp: Date.now(),
  };

  return { records, metrics };
}