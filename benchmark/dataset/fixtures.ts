import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSON5 from 'json5';

export const manifestPath = fileURLToPath(new URL('../../dataset/manifest.json5', import.meta.url));
export const defaultCacheDir = fileURLToPath(new URL('./cache/', import.meta.url));
export const defaultOutputPath = fileURLToPath(new URL('./results.json', import.meta.url));

export const datasetLabels = ['no_change', 'minor', 'major', '404'] as const;
type DatasetLabel = typeof datasetLabels[number];

export interface Capture {
  url: string;
  timestamp: string;
}

export interface DatasetCase {
  id: string;
  url: string;
  old: Capture;
  new: Capture;
  expected: DatasetLabel;
}

export interface Fixture extends Capture {
  originalUrl: string;
  status: number;
  html?: string;
  htmlSha256?: string;
  htmlError?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{14}$/.test(value)) return false;
  const iso = value.replace(/^(....)(..)(..)(..)(..)(..)$/, '$1-$2-$3T$4:$5:$6.000Z');
  const date = new Date(iso);
  return !Number.isNaN(date.getTime()) && date.toISOString() === iso;
}

export async function loadManifest(path = manifestPath): Promise<DatasetCase[]> {
  const entries: unknown = JSON5.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('Expected a nonempty manifest array');

  const ids = new Set<string>();
  return entries.map((entry: unknown, index) => {
    if (!isRecord(entry)) throw new Error(`Manifest entry ${index + 1} must be an object`);
    const { id, url, old, new: newer, change_type: label } = entry;
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) {
      throw new Error(`Missing or duplicate ID at manifest entry ${index + 1}: ${id}`);
    }
    if (!isHttpUrl(url)) throw new Error(`${id}: expected an HTTP(S) URL`);
    if (!isRecord(old) || !isRecord(newer) || !isTimestamp(old.timestamp)
      || !isTimestamp(newer.timestamp) || old.timestamp > newer.timestamp) {
      throw new Error(`${id}: expected valid old and new timestamps in chronological order`);
    }
    const expected = label === 'unchanged' ? 'no_change' : datasetLabels.find((candidate) => candidate === label);
    if (!expected) throw new Error(`${id}: unknown change label ${label}`);
    ids.add(id);
    return { id, url, old: { url, timestamp: old.timestamp }, new: { url, timestamp: newer.timestamp }, expected };
  });
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function captureKey({ url, timestamp }: Capture): string {
  return sha256(JSON.stringify([url, timestamp]));
}

function fixturePath(cacheDir: string, capture: Capture): string {
  return join(cacheDir, `${captureKey(capture)}.json`);
}

export async function readFixture(cacheDir: string, capture: Capture): Promise<Fixture | undefined> {
  let source: string;
  try {
    source = await readFile(fixturePath(cacheDir, capture), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const fixture: unknown = JSON.parse(source);
  if (!isRecord(fixture) || fixture.url !== capture.url || fixture.timestamp !== capture.timestamp
    || !isHttpUrl(fixture.originalUrl) || typeof fixture.status !== 'number'
    || !Number.isInteger(fixture.status) || fixture.status < 200 || fixture.status >= 600
    || (fixture.htmlError !== undefined && typeof fixture.htmlError !== 'string')
    || (fixture.html === undefined && fixture.htmlSha256 !== undefined)
    || (fixture.html !== undefined && (fixture.status >= 300 || typeof fixture.html !== 'string' || !fixture.html.trim()
      || fixture.htmlSha256 !== sha256(fixture.html)))) {
    throw new Error('Invalid cached fixture or HTML checksum mismatch');
  }
  return fixture as unknown as Fixture;
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const pending = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, JSON.stringify(value, null, 2) + '\n');
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

export function writeFixture(cacheDir: string, fixture: Fixture): Promise<void> {
  return writeJson(fixturePath(cacheDir, fixture), fixture);
}
