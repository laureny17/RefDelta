// shingling + Jaccard similarity (as used for near-duplicate web page detection)
//
// a page becomes the set of its "shingles": every run of k consecutive words. two versions' similarity is the Jaccard
// index of their shingle sets, |A ∩ B| / |A ∪ B|. unlike Myers, this doesn't need a diff to get a similarity, so
// similarity() (used for every L1 link) skips diffing entirely
//
// the "diff" is just which shingles were added / removed: unordered, so it says *what* changed but not *where*

import { htmlToBlocks } from '../parse/html';
import type { DiffResult, TextRep } from './diff-interfaces';
import { Differ } from './differ';

// words per shingle. smaller k: more sensitive to small rewordings; larger k: more sensitive to word order
// TODO: maybe change? 4-word shingles are a common choice for web pages, can be tuned later
const DEFAULT_K = 4;

export interface ShinglingDiff {
  k: number;
  added: string[]; // shingles only in the new version
  removed: string[]; // shingles only in the old version
  counts: { shared: number; added: number; removed: number };
}

export class ShinglingDiffer extends Differ<TextRep, ShinglingDiff> {
  readonly name: string;

  constructor(private k: number = DEFAULT_K) {
    super();
    this.name = `shingling-${k}`;
  }

  // the page's words, in order (shingles are built from them in shingles())
  protected parse(html: string): TextRep {
    return { kind: 'text', tokens: htmlToBlocks(html).flatMap((b) => b.split(' ')) };
  }

  // Jaccard index of the two shingle sets; ignores `diff`, since computing the sets directly is just as cheap
  protected computeSimilarity(oldRep: TextRep, newRep: TextRep): number {
    const oldSet = this.shingles(oldRep);
    const newSet = this.shingles(newRep);
    let shared = 0;
    for (const s of oldSet) if (newSet.has(s)) shared++;
    const union = oldSet.size + newSet.size - shared;
    return union === 0 ? 1 : shared / union;
  }

  protected computeDiff(oldRep: TextRep, newRep: TextRep): DiffResult<ShinglingDiff> {
    const oldSet = this.shingles(oldRep);
    const newSet = this.shingles(newRep);
    const added = [...newSet].filter((s) => !oldSet.has(s));
    const removed = [...oldSet].filter((s) => !newSet.has(s));
    const diff: ShinglingDiff = {
      k: this.k,
      added,
      removed,
      counts: { shared: oldSet.size - removed.length, added: added.length, removed: removed.length },
    };
    return {
      algorithm: this.name,
      diff,
      stats: { sizeBytes: new TextEncoder().encode(JSON.stringify(diff)).length },
    };
  }

  // every run of k consecutive words, as a set. a page with fewer than k words is one shingle (all its words), so
  // short pages still compare; an empty page has no shingles
  private shingles({ tokens }: TextRep): Set<string> {
    const words = tokens.filter((w) => w !== '');
    if (words.length === 0) return new Set();
    if (words.length < this.k) return new Set([words.join(' ')]);
    const set = new Set<string>();
    for (let i = 0; i + this.k <= words.length; i++) set.add(words.slice(i, i + this.k).join(' '));
    return set;
  }
}
