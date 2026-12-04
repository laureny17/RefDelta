// baseline differ: Myers' O(ND) diff ("An O(ND) Difference Algorithm and Its Variations", Myers 1986) over the
// page's text, via the jsdiff library (`diff` on npm). its README says its deviations from the paper
// "don't affect results but do affect performance"
//
// compares a flat sequence of tokens: either words, or blocks (paragraphs/headings/list items; see lib/parse/)

import { diffArrays } from 'diff';
import { ThresholdClassifier } from '../classify/threshold';
import { htmlToBlocks } from '../parse/html';
import type { DiffResult, TextRep } from './diff-interfaces';
import { Differ, type DifferAbout } from './differ';
import { MAX_RUNS, shortenRun, type PreviewRun } from './preview';

export type Granularity = 'word' | 'block';

// what Myers produces: the old text turned into the new one as a sequence of runs
export interface MyersDiff {
  granularity: Granularity;
  changes: { op: 'equal' | 'insert' | 'delete'; tokens: string[] }[]; // in order
  counts: { equal: number; insert: number; delete: number }; // counts per op
}

const ABOUT: Record<Granularity, DifferAbout> = {
  word: {
    summary: 'Lines up the two versions word by word and finds the fewest words to add or remove.',
    bestFor: 'Exact wording changes, with a precise inline diff.',
    watchOut: 'Moved paragraphs show as deleted + re-added, and it needs a full diff just to get a score.',
  },
  block: {
    summary: 'Same as myers-word, but compares whole paragraphs, headings, and list items.',
    bestFor: 'A quick, cheap overview of which sections changed.',
    watchOut: 'One changed word marks its whole paragraph as changed, so small edits score harshly.',
  },
};

export class MyersDiffer extends Differ<TextRep, MyersDiff> {
  readonly name: string;
  override readonly about: DifferAbout;

  constructor(private granularity: Granularity = 'word') {
    // this algorithm's own thresholds (without this, `super()` gets the defaults in lib/classify/threshold.ts)
    // TODO: PLACEHOLDER values (same as the defaults for now); to be set by experiments, maybe per granularity
    super(new ThresholdClassifier({ unchanged: 0.99, minor: 0.8 }));
    this.name = `myers-${granularity}`;
    this.about = ABOUT[granularity];
  }

  // works anywhere, incl. the background script and Node (see lib/parse/html.ts)
  protected parse(html: string): TextRep {
    const blocks = htmlToBlocks(html);
    const tokens = this.granularity === 'block' ? blocks : blocks.flatMap((b) => b.split(' '));
    return { kind: 'text', tokens };
  }

  // fraction of tokens the two versions share: 2 * equal / (old + new)
  // needs the diff's count of equal tokens: reuses `diff` if given, otherwise runs the diff
  protected computeSimilarity(oldRep: TextRep, newRep: TextRep, diff?: DiffResult<MyersDiff>): number {
    const total = oldRep.tokens.length + newRep.tokens.length;
    const { counts } = diff ? diff.diff : this.myers(oldRep, newRep);
    return total === 0 ? 1 : (2 * counts.equal) / total;
  }

  protected computeDiff(oldRep: TextRep, newRep: TextRep): DiffResult<MyersDiff> {
    const diff = this.myers(oldRep, newRep);
    return {
      algorithm: this.name,
      diff,
      stats: { sizeBytes: new TextEncoder().encode(JSON.stringify(diff)).length },
    };
  }

  // the diff's runs, in order, with long ones shortened
  override preview(diff: DiffResult<MyersDiff>): PreviewRun[] {
    const { changes, granularity } = diff.diff;
    const sep = granularity === 'block' ? '\n' : ' ';
    return changes.slice(0, MAX_RUNS).map(({ op, tokens }) => shortenRun({ op, text: tokens.join(sep) }));
  }

  private myers(oldRep: TextRep, newRep: TextRep): MyersDiff {
    const counts = { equal: 0, insert: 0, delete: 0 };
    const changes = diffArrays(oldRep.tokens, newRep.tokens).map((c) => {
      const op = c.added ? 'insert' : c.removed ? 'delete' : 'equal';
      counts[op] += c.value.length;
      return { op, tokens: c.value } as const;
    });
    return { granularity: this.granularity, changes, counts };
  }
}
