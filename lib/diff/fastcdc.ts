// FastCDC but per word

import { diffArrays } from 'diff';
import { htmlToBlocks } from '../parse/html';
import type { DiffResult, TextRep } from './diff-interfaces';
import { Differ, type DifferAbout } from './differ';
import type { PreviewRun } from './preview';

// Chunk sizes in words vs bytes
const MIN_SIZE = 4;
const AVG_SIZE = 16;
const MAX_SIZE = 64;

// Stricter boundary condition before AVG_SIZE,
// looser boundary condition afterwards
const MASK_SMALL = 0b11111;
const MASK_LARGE = 0b00111;

interface Chunk {
  text: string;
  length: number;
}

export interface FastCDCDiff {
  changes: PreviewRun[];
  similarity: number;
  counts: {
    oldChunks: number;
    newChunks: number;
    sharedWords: number;
  };
}

export class FastCDCDiffer extends Differ<TextRep, FastCDCDiff> {
  readonly name: string;

  constructor(private options: { refineText?: boolean } = {}) {
  super();
  this.name = options.refineText
      ? 'fastcdc-refined'
      : 'fastcdc';
  }

  override readonly about: DifferAbout = {
    summary: 'Splits text into variable-length chunks using content-defined boundaries.',
    bestFor: 'Finding large unchanged regions even after insertions and deletions.',
    watchOut: 'A small edit can invalidate an entire chunk, making the diff coarse.',
  };

  protected parse(html: string): TextRep {
    return {
      kind: 'text',
      tokens: htmlToBlocks(html).flatMap(b => b.split(' ')).filter(w => w !== ''),
    };
  }

  protected computeDiff(
    oldRep: TextRep,
    newRep: TextRep
  ): DiffResult<FastCDCDiff> {
    const oldChunks = chunk(oldRep.tokens);
    const newChunks = chunk(newRep.tokens);

    // First compute the coarse chunk-level diff.
    const coarseChanges: PreviewRun[] = diffArrays(
      oldChunks.map(c => c.text),
      newChunks.map(c => c.text)
    ).map(change => ({
      op: change.added ? 'insert'
        : change.removed ? 'delete'
        : 'equal',
      text: change.value.join(' '),
    }));

    // Optionally refine changed regions at word level.
    const changes = this.options.refineText
      ? refineChanges(coarseChanges)
      : coarseChanges;

    const shared = sharedWords(oldChunks, newChunks);
    const total = oldRep.tokens.length + newRep.tokens.length;

    const diff: FastCDCDiff = {
      changes,
      similarity: total === 0 ? 1 : 2 * shared / total,
      counts: {
        oldChunks: oldChunks.length,
        newChunks: newChunks.length,
        sharedWords: shared,
      },
    };

    return {
      algorithm: this.name,
      diff,
      stats: {
        sizeBytes: new TextEncoder()
          .encode(JSON.stringify(diff)).length,
      },
    };
  }

  protected computeSimilarity(
    oldRep: TextRep,
    newRep: TextRep,
    diff?: DiffResult<FastCDCDiff>
  ): number {
    // Reuse score if compare() already computed diff
    if (diff) return diff.diff.similarity;

    const total = oldRep.tokens.length + newRep.tokens.length;
    if (total === 0) return 1;

    const shared = sharedWords(chunk(oldRep.tokens), chunk(newRep.tokens));

    return 2 * shared / total;
  }

  override runs(diff: DiffResult<FastCDCDiff>): PreviewRun[] {
    return diff.diff.changes;
  }
}

// Deterministic 32-bit FNV-1a hash of a word
// Replaces FastCDC's byte-indexed Gear table
function hashWord(word: string): number {
  let hash = 2166136261;

  for (let i = 0; i < word.length; i++) {
    hash = Math.imul(hash ^ word.charCodeAt(i), 16777619);
  }

  return hash >>> 0;
}

// Divide words into non-overlapping content-defined chunks
function chunk(words: string[]): Chunk[] {
  const chunks: Chunk[] = [];
  let start = 0;

  while (start < words.length) {
    const end = Math.min(start + MAX_SIZE, words.length);

    // Skip boundary checks before the minimum chunk size.
    let cut = Math.min(start + MIN_SIZE - 1, end);
    let hash = 0;

    while (cut < end) {
      // Gear-style rolling fingerprint
      hash = ((hash << 1) + hashWord(words[cut]!)) >>> 0;
      cut++;

      // Make small chunks less likely and large chunks more likely
      // to terminate as they grow past the target size
      const mask = cut - start < AVG_SIZE ? MASK_SMALL : MASK_LARGE;

      if ((hash & mask) === 0) break;
    }

    chunks.push({
      text: words.slice(start, cut).join(' '),
      length: cut - start,
    });

    start = cut;
  }

  return chunks;
}

// Count words belonging to identical chunks
// Each chunk occurrence can only be matched once
function sharedWords(a: Chunk[], b: Chunk[]): number {
  const counts = new Map<string, number>();

  for (const c of b) {
    counts.set(c.text, (counts.get(c.text) ?? 0) + 1);
  }

  let shared = 0;

  for (const c of a) {
    const remaining = counts.get(c.text) ?? 0;

    if (remaining > 0) {
      shared += c.length;
      counts.set(c.text, remaining - 1);
    }
  }

  return shared;
}

// Refine consecutive changed chunks into word-level differences
// Unchanged chunks are preserved without further processing
function refineChanges(changes: PreviewRun[]): PreviewRun[] {
  const result: PreviewRun[] = [];

  let deleted: string[] = [];
  let inserted: string[] = [];

  // Process a contiguous region of changed chunks
  function flush() {
    const before = deleted.join(' ');
    const after = inserted.join(' ');

    if (before && after) {
      // Both deleted and inserted text: refine at word level.
      // Split on spaces only (diffWords would split off punctuation), since the overlay finds whole words
      // like "cat." on the page
      for (const change of diffArrays(before.split(' '), after.split(' '))) {
        result.push({
          op: change.added ? 'insert'
            : change.removed ? 'delete'
            : 'equal',
          text: change.value.join(' '),
        });
      }
    } else if (before) {
      result.push({ op: 'delete', text: before });
    } else if (after) {
      result.push({ op: 'insert', text: after });
    }

    deleted = [];
    inserted = [];
  }

  for (const change of changes) {
    if (change.op === 'equal') {
      flush();
      result.push(change);
    } else if (change.op === 'delete') {
      deleted.push(change.text);
    } else if (change.op === 'insert') {
      inserted.push(change.text);
    }
  }

  // Handle changes at the end of the document
  flush();

  return result;
}