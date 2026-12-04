// shingling + Jaccard similarity (as used for near-duplicate web page detection)
//
// a page becomes the set of its "shingles": every run of k consecutive words. two versions' similarity is the Jaccard
// index of their shingle sets, |A ∩ B| / |A ∪ B|. unlike Myers, this doesn't need a diff to get a similarity, so
// similarity() (used for every L1 link) skips diffing entirely
//
// the diff marks each word by whether a shingle containing it survives in the other version, then places each deleted
// passage after the shared shingle just before it. this gives an inline diff in page order (like Myers'), in O(n),
// but only approximately: e.g. moved text shows as unchanged, since its shingles still exist on both pages

import { htmlToBlocks } from '../parse/html';
import type { DiffResult, TextRep } from './diff-interfaces';
import { Differ, type DifferAbout } from './differ';
import { MAX_RUNS, shortenRun, type PreviewRun } from './preview';

// words per shingle. smaller k: more sensitive to small rewordings; larger k: more sensitive to word order
// TODO: maybe change? 4-word shingles are a common choice for web pages, can be tuned later
const DEFAULT_K = 4;

export interface ShinglingDiff {
  k: number;
  changes: { op: 'equal' | 'insert' | 'delete'; words: string[] }[]; // in the new page's order
  counts: { shared: number; added: number; removed: number }; // shingles (not words) per kind
}

// a page's words and the shingles built from them, with where each shingle starts
interface Shingled {
  words: string[];
  shingles: { text: string; start: number; length: number }[];
  set: Set<string>;
}

export class ShinglingDiffer extends Differ<TextRep, ShinglingDiff> {
  readonly name: string;
  override readonly about: DifferAbout;

  constructor(private k: number = DEFAULT_K) {
    super();
    this.name = `shingling-${k}`;
    this.about = {
      summary: `Splits each version into overlapping ${k}-word phrases and scores the share of phrases both have (Jaccard).`,
      bestFor: "Fast scores for many links, since it doesn't need a diff; ignores text that only moved.",
      watchOut: `Its inline diff is approximate, and one changed word affects ${k} phrases, so scores drop fast.`,
    };
  }

  // the page's words, in order (shingles are built from them in shingle())
  protected parse(html: string): TextRep {
    return { kind: 'text', tokens: htmlToBlocks(html).flatMap((b) => b.split(' ')) };
  }

  // Jaccard index of the two shingle sets; ignores `diff`, since computing the sets directly is just as cheap
  protected computeSimilarity(oldRep: TextRep, newRep: TextRep): number {
    const oldSet = this.shingle(oldRep).set;
    const newSet = this.shingle(newRep).set;
    let shared = 0;
    for (const s of oldSet) if (newSet.has(s)) shared++;
    const union = oldSet.size + newSet.size - shared;
    return union === 0 ? 1 : shared / union;
  }

  protected computeDiff(oldRep: TextRep, newRep: TextRep): DiffResult<ShinglingDiff> {
    const oldPage = this.shingle(oldRep);
    const newPage = this.shingle(newRep);

    // a word is unchanged if any shingle containing it is on both pages
    const oldKept = keptWords(oldPage, newPage.set);
    const newKept = keptWords(newPage, oldPage.set);

    // where each shared shingle first starts on the new page, to place deletions
    const newStart = new Map<string, number>();
    for (const s of newPage.shingles) if (oldPage.set.has(s.text) && !newStart.has(s.text)) newStart.set(s.text, s.start);

    // each deleted passage (run of old words not kept), keyed by the new-page position it goes before
    const deletions = new Map<number, string[]>();
    for (const [from, to] of runsOf(oldKept, false)) {
      const at = from === 0 ? 0 : newPositionAfter(oldPage, from - 1, newStart);
      deletions.set(at, [...(deletions.get(at) ?? []), ...oldPage.words.slice(from, to)]);
    }

    // walk the new page: kept words are equal, the rest inserted, with deletions dropped in at their positions
    const changes: ShinglingDiff['changes'] = [];
    const push = (op: ShinglingDiff['changes'][number]['op'], words: string[]) => {
      const last = changes[changes.length - 1];
      if (last?.op === op) last.words.push(...words);
      else changes.push({ op, words: [...words] });
    };
    for (let i = 0; i <= newPage.words.length; i++) {
      const deleted = deletions.get(i);
      if (deleted) push('delete', deleted);
      const word = newPage.words[i];
      if (word !== undefined) push(newKept[i] ? 'equal' : 'insert', [word]);
    }

    let shared = 0;
    for (const s of oldPage.set) if (newPage.set.has(s)) shared++;
    const diff: ShinglingDiff = {
      k: this.k,
      changes,
      counts: { shared, added: newPage.set.size - shared, removed: oldPage.set.size - shared },
    };
    return {
      algorithm: this.name,
      diff,
      stats: { sizeBytes: new TextEncoder().encode(JSON.stringify(diff)).length },
    };
  }

  // the inline diff's runs, in order, with long ones shortened (same as Myers' word preview)
  override preview(diff: DiffResult<ShinglingDiff>): PreviewRun[] {
    return diff.diff.changes.slice(0, MAX_RUNS).map(({ op, words }) => shortenRun({ op, text: words.join(' ') }));
  }

  // every run of k consecutive words. a page with fewer than k words is one shingle (all its words), so short pages
  // still compare; an empty page has no shingles
  private shingle({ tokens }: TextRep): Shingled {
    const words = tokens.filter((w) => w !== '');
    const length = Math.min(this.k, words.length);
    const shingles = [];
    if (length > 0) {
      for (let start = 0; start + length <= words.length; start++) {
        shingles.push({ text: words.slice(start, start + length).join(' '), start, length });
      }
    }
    return { words, shingles, set: new Set(shingles.map((s) => s.text)) };
  }
}

// for each word on `page`: is it inside a shingle that `other` also has?
function keptWords(page: Shingled, other: Set<string>): boolean[] {
  const kept = new Array<boolean>(page.words.length).fill(false);
  for (const s of page.shingles) {
    if (other.has(s.text)) kept.fill(true, s.start, s.start + s.length);
  }
  return kept;
}

// [from, to) ranges where kept[i] === value
function runsOf(kept: boolean[], value: boolean): [number, number][] {
  const runs: [number, number][] = [];
  for (let i = 0; i < kept.length; i++) {
    if (kept[i] !== value) continue;
    const from = i;
    while (i < kept.length && kept[i] === value) i++;
    runs.push([from, i]);
  }
  return runs;
}

// where old word `oldIndex` (a kept word) is on the new page, plus one: found through the last shared shingle covering it
function newPositionAfter(oldPage: Shingled, oldIndex: number, newStart: Map<string, number>): number {
  for (let i = oldPage.shingles.length - 1; i >= 0; i--) {
    const s = oldPage.shingles[i]!;
    if (s.start > oldIndex || s.start + s.length <= oldIndex) continue;
    const start = newStart.get(s.text);
    if (start !== undefined) return start + (oldIndex - s.start) + 1;
  }
  return 0; // unreachable for a kept word
}
