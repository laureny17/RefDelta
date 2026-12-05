// L0 change highlights: words the live page added since its snapshot get a green highlight (drawn in an overlay layer,
// like the L1 link highlights in highlights.ts), and text it removed is shown struck through, right where it used to
// be. styles: overlay.css
//
// removed text is the one thing put INTO the page (as <refdelta-removed> elements), since it has to take up space in
// the text to be readable; clear() takes it out again, and it's removed before the page is re-read for a new run.
//
// the diff is computed in the background from this page's HTML (see background.ts), so to draw it here its words
// are found again in the page's text, read the same way the parser reads it (lib/parse/extract.ts)

import type { L0ChangesMessage } from '@/lib/analysis';
import { BLOCK_TAGS, BOILERPLATE, NON_CONTENT } from '@/lib/parse/extract';

// how far ahead (in page words) to look for the diff's next word before giving up on it. the diff comes from this
// same page, so its words are normally found right away; this just stops a missing word from matching far ahead
const MATCH_WINDOW = 1000;
// removed text longer than this is cut short on the page (the whole text is shown on hover)
const MAX_REMOVED_CHARS = 150;
const REMOVED_TAG = 'refdelta-removed';
// removed text is only put into the page inside running text, where an extra inline element just reflows the line.
// anywhere else (menus, search boxes, cards, carousels: often fixed-size or flex/grid boxes) it could break the
// layout, so it gets a small marker in the overlay instead
const TEXT_BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, figcaption, td, th, pre';

// a word in the page's text: its [start, end) offsets in PageText.text
interface PageWord {
  text: string;
  start: number;
  end: number;
}

// the page's main content as one string, with where each text node's text starts in it
interface PageText {
  text: string;
  nodes: { node: Text; start: number }[]; // in order
}

// a run of inserted words: a tint over each line box of [start, end)
interface Insertion {
  start: number;
  end: number;
  marks: HTMLElement[];
}

// a removed passage and where it goes: right after the word ending at `at`, or right before the word starting there
interface Deletion {
  text: string;
  at: number; // offset in PageText.text
  side: 'after' | 'before';
}

// a removed passage shown as a marker in the overlay (see TEXT_BLOCKS), next to the word it goes after / before
interface Marker extends Deletion {
  mark?: HTMLElement;
}

export class L0Changes {
  private layer?: HTMLElement;
  private tooltip?: HTMLElement; // the removed text, while a removal is hovered
  private page?: PageText;
  private insertions: Insertion[] = [];
  private markers: Marker[] = [];
  private removed: HTMLElement[] = []; // the <refdelta-removed> elements put into the page
  private shown = new Map<Text, boolean>(); // whether each text node is visible (see isShown)
  private framePending = false;
  private resizeObserver?: ResizeObserver;

  show({ runs }: L0ChangesMessage) {
    this.clear();
    const page = readPage();
    const words = [...page.text.matchAll(/\S+/g)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
    const { insertions, deletions } = locate(runs, words);
    if (!insertions.length && !deletions.length) return; // nothing changed (or nothing found on the page)

    // last to first: putting one in splits a text node, which would shift the positions of any later ones in it
    for (const deletion of [...deletions].reverse()) {
      const { node, offset } = pointAt(page, deletion);
      if (!this.isShown(node)) continue; // removed from a part of the page that isn't visible (e.g. a closed menu)
      const el = inRunningText(node) ? insertRemoved(node, offset, deletion.text) : undefined;
      if (el) {
        this.showOnHover(el, deletion.text);
        this.removed.push(el);
      } else this.markers.push({ ...deletion });
    }
    // splitting text nodes changed `nodes`, but not the text (removed text is skipped when reading), so the
    // insertions' + markers' offsets still hold
    this.page = readPage();
    this.insertions = insertions;

    // outside <body>, like the L1 link highlights' layer
    this.layer = document.createElement('refdelta-overlay');
    this.tooltip = document.createElement('refdelta-tooltip');
    this.tooltip.hidden = true;
    this.layer.append(this.tooltip);
    document.documentElement.append(this.layer);

    window.addEventListener('resize', this.scheduleReposition);
    window.addEventListener('scroll', this.scheduleReposition, { capture: true, passive: true });
    this.resizeObserver = new ResizeObserver(this.scheduleReposition);
    this.resizeObserver.observe(document.body);
    this.reposition();
  }

  clear() {
    this.layer?.remove();
    for (const el of this.removed) el.remove();
    this.layer = this.tooltip = this.page = undefined;
    this.insertions = [];
    this.markers = [];
    this.removed = [];
    this.shown.clear();
    window.removeEventListener('resize', this.scheduleReposition);
    window.removeEventListener('scroll', this.scheduleReposition, true);
    this.resizeObserver?.disconnect();
  }

  private scheduleReposition = () => {
    if (this.framePending) return;
    this.framePending = true;
    requestAnimationFrame(() => {
      this.framePending = false;
      this.reposition();
    });
  };

  private reposition() {
    if (!this.layer || !this.page) return;
    for (const insertion of this.insertions) {
      const rects = this.rects(insertion.start, insertion.end);
      while (insertion.marks.length < rects.length) {
        const mark = document.createElement('refdelta-change');
        this.layer.insertBefore(mark, this.tooltip!); // tooltip stays on top
        insertion.marks.push(mark);
      }
      for (const mark of insertion.marks.splice(rects.length)) mark.remove();
      insertion.marks.forEach((mark, i) => placeRect(mark, rects[i]!));
    }
    for (const marker of this.markers) {
      // the last character of the word before it, or the first of the word after it
      const rect = marker.side === 'after' ? this.rects(marker.at - 1, marker.at).at(-1) : this.rects(marker.at, marker.at + 1)[0];
      if (!rect) {
        marker.mark?.remove();
        marker.mark = undefined;
        continue;
      }
      if (!marker.mark) {
        marker.mark = document.createElement('refdelta-removed-mark');
        marker.mark.textContent = '−';
        this.showOnHover(marker.mark, marker.text);
        this.layer.insertBefore(marker.mark, this.tooltip!);
      }
      const size = Math.min(16, Math.max(12, rect.height * 0.8));
      const left = marker.side === 'after' ? rect.right + 2 : rect.left - size - 2;
      placeRect(marker.mark, { left, top: rect.top + (rect.height - size) / 2, width: size, height: size });
    }
  }

  // shows the whole removed text right away while `el` (a marker, or removed text on the page) is hovered.
  // (not the native `title` tooltip: it only shows after holding still for a while, so it's easy to miss)
  private showOnHover(el: HTMLElement, text: string) {
    el.addEventListener('mouseenter', () => {
      if (!this.tooltip) return;
      const title = document.createElement('refdelta-tooltip-title');
      title.textContent = 'Removed since the snapshot';
      const line = document.createElement('refdelta-tooltip-line');
      line.textContent = text;
      this.tooltip.replaceChildren(title, line);
      this.tooltip.hidden = false;
      // below the hovered element's last line, kept inside the window horizontally
      const rect = [...el.getClientRects()].at(-1) ?? el.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - this.tooltip.offsetWidth - 8));
      this.tooltip.style.setProperty('left', `${left + window.scrollX}px`, 'important');
      this.tooltip.style.setProperty('top', `${rect.bottom + window.scrollY + 6}px`, 'important');
    });
    el.addEventListener('mouseleave', () => {
      if (this.tooltip) this.tooltip.hidden = true;
    });
  }

  // whether a text node is visible on the page: not hidden / transparent, and not clipped away by an ancestor
  // (screen-reader-only text, inactive carousel slides, closed menus). checked once per node, when it's first needed
  private isShown(node: Text): boolean {
    let shown = this.shown.get(node);
    if (shown === undefined) {
      shown = isVisible(node);
      this.shown.set(node, shown);
    }
    return shown;
  }

  // the line boxes of the visible page text in [start, end), one Range per text node (a Range spanning elements
  // would also return those elements' whole boxes)
  private rects(start: number, end: number): DOMRect[] {
    const rects: DOMRect[] = [];
    for (const { node, start: nodeStart } of this.page!.nodes) {
      const nodeEnd = nodeStart + node.data.length;
      if (nodeEnd <= start) continue;
      if (nodeStart >= end) break;
      if (!this.isShown(node)) continue;
      const range = document.createRange();
      range.setStart(node, Math.max(0, start - nodeStart));
      range.setEnd(node, Math.min(node.data.length, end - nodeStart));
      rects.push(...[...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0));
    }
    return rects;
  }
}

// the page's main content text, read like extract() reads it: only <main> if the page has one, without
// boilerplate (nav, header, footer, ...) or non-content (script, style, hidden), with blocks separated by a space.
// the text nodes are kept so offsets can be turned back into positions on the page
function readPage(): PageText {
  const root = document.querySelector('main, [role="main"]') ?? document.body;
  const page: PageText = { text: '', nodes: [] };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      page.nodes.push({ node: node as Text, start: page.text.length });
      page.text += (node as Text).data;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el.matches(NON_CONTENT) || el.localName === REMOVED_TAG) return;
    // a <header>/<footer> inside an <article> is the article's own (see splitContent in extract.ts)
    if (el.matches(BOILERPLATE) && !(el.matches('header, footer') && el.parentElement?.closest('article'))) return;
    const isBlock = BLOCK_TAGS.has(el.tagName.toLowerCase());
    if (isBlock) page.text += ' ';
    for (const child of el.childNodes) walk(child);
    if (isBlock) page.text += ' ';
  };
  walk(root);
  return page;
}

// finds the diff's words on the page, in order: equal + inserted runs are the live page's own text, so each of their
// words is matched to the next page word with the same text. inserted words become Insertions (consecutive ones
// merged). each deleted run goes next to the text around it:
//   - replaced (followed by an insert): right BEFORE the replacement, so old and new sit side by side. "after the
//     previous word" could be somewhere else entirely, e.g. the end of an image caption or infobox that comes just
//     before the paragraph in the HTML but is shown off to the side
//   - otherwise: right after the last matched word before it (or before the first one, at the start of the page)
function locate(runs: L0ChangesMessage['runs'], words: PageWord[]): { insertions: Insertion[]; deletions: Deletion[] } {
  const insertions: Insertion[] = [];
  const deletions: Deletion[] = [];
  let next = 0; // index of the first page word not matched yet
  let lastMatched: PageWord | undefined;
  let pending: string[] = []; // removed runs waiting to go before the next matched word

  runs.forEach(({ op, text }, r) => {
    if (op === 'delete') {
      const removed = text.replace(/\s+/g, ' ').trim();
      if (!removed) return;
      if (lastMatched && runs[r + 1]?.op !== 'insert') deletions.push({ text: removed, at: lastMatched.end, side: 'after' });
      else pending.push(removed);
      return;
    }
    for (const word of text.split(/\s+/)) {
      if (!word) continue;
      const end = Math.min(words.length, next + MATCH_WINDOW);
      let i = next;
      while (i < end && words[i]!.text !== word) i++;
      if (i === end) continue; // not found nearby: skip this word
      const found = words[i]!;
      next = i + 1;
      lastMatched = found;
      if (pending.length) {
        deletions.push({ text: pending.join(' '), at: found.start, side: 'before' });
        pending = [];
      }
      if (op !== 'insert') continue;
      const previous = insertions[insertions.length - 1];
      // extend the previous insertion if this word directly follows it on the page
      if (previous && words[i - 1]?.end === previous.end) previous.end = found.end;
      else insertions.push({ start: found.start, end: found.end, marks: [] });
    }
  });
  // removed at the very end (or before words that weren't found): after the last word
  if (pending.length && lastMatched) deletions.push({ text: pending.join(' '), at: lastMatched.end, side: 'after' });
  return { insertions, deletions };
}

// the text node + offset in it where a deletion goes: in the node holding the word it goes after / before (not the
// neighboring node at a node boundary, which could be in a different element, e.g. the end of an image caption)
function pointAt(page: PageText, { at, side }: Deletion): { node: Text; offset: number } {
  const entry =
    (side === 'after' ? page.nodes.findLast(({ start }) => start < at) : page.nodes.findLast(({ start }) => start <= at)) ??
    page.nodes[0]!;
  return { node: entry.node, offset: Math.min(entry.node.data.length, Math.max(0, at - entry.start)) };
}

// inside a paragraph / list item / heading / ..., not directly in a flex or grid box (where an inserted element would
// become a new item of its own); see TEXT_BLOCKS
function inRunningText(node: Text): boolean {
  const parent = node.parentElement;
  if (!parent?.closest(TEXT_BLOCKS)) return false;
  const display = getComputedStyle(parent).display;
  return !display.includes('flex') && !display.includes('grid');
}

// whether a text node can be seen: rendered, not hidden or transparent, and not entirely outside an ancestor that
// clips its content (overflow other than visible), e.g. 1px screen-reader-only boxes or off-screen carousel slides
function isVisible(node: Text): boolean {
  const parent = node.parentElement;
  if (!parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const range = document.createRange();
  range.selectNodeContents(node);
  const box = range.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return false;
  for (let el: Element | null = parent; el && el !== document.documentElement; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.overflowX === 'visible' && style.overflowY === 'visible' && style.clip === 'auto') continue;
    const clip = el.getBoundingClientRect();
    const overlapX = Math.min(box.right, clip.right) - Math.max(box.left, clip.left);
    const overlapY = Math.min(box.bottom, clip.bottom) - Math.max(box.top, clip.top);
    if (overlapX < 2 || overlapY < 2) return false;
  }
  return true;
}

// puts a <refdelta-removed> with the removed text into the page at that point (splitting the text node there).
// never inside a link (it would become part of the link): at a link's start / end it goes just outside it instead;
// in the middle of one, it isn't put in (undefined: the caller shows a marker instead)
function insertRemoved(node: Text, offset: number, text: string): HTMLElement | undefined {
  const range = document.createRange();
  const link = node.parentElement?.closest('a');
  if (link) {
    const inLink = document.createRange();
    inLink.selectNodeContents(link);
    const before = document.createRange();
    before.setStart(inLink.startContainer, inLink.startOffset);
    before.setEnd(node, offset);
    const textBefore = before.toString().trim();
    const textAfter = (link.textContent ?? '').trim().slice(textBefore.length).trim();
    if (!textAfter) range.setStartAfter(link);
    else if (!textBefore) range.setStartBefore(link);
    else return undefined;
  } else range.setStart(node, offset);
  const el = document.createElement(REMOVED_TAG);
  el.textContent = text.length > MAX_REMOVED_CHARS ? `${text.slice(0, MAX_REMOVED_CHARS)} …` : text;
  range.insertNode(el);
  return el;
}

function placeRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  el.style.setProperty('left', `${rect.left + window.scrollX}px`, 'important');
  el.style.setProperty('top', `${rect.top + window.scrollY}px`, 'important');
  el.style.setProperty('width', `${rect.width}px`, 'important');
  el.style.setProperty('height', `${rect.height}px`, 'important');
}
