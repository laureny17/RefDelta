# RefDelta

A browser extension that shows how a web page, and the pages it links to, have changed since they were archived on the Wayback Machine.

Open a page, click **Analyze this page**, and RefDelta:

1. compares the page to its Wayback snapshot and marks what was added and removed, right on the page, and
2. checks every link on the page for link rot: is the linked page gone / or how much has it changed since the same point in time?

**L0** = the page being analyzed. **L1** = the links on it

## What you see

**On the page** (an overlay drawn on top of the page; see `entrypoints/content/`):

- **Added text** (L0) is highlighted green.
- **Removed text** (L0) is put back where it used to be, struck through in red. Where inserting text could break the layout (menus, cards), it shows as a small red "−" marker instead. Hover either one to see the removed text.
- **Links** (L1) get a dashed border and a link badge, colored red → green by how similar the linked page is to its snapshot. Dead links are red; links with no snapshot or that couldn't be compared are gray. Hover a link for its score, snapshot date and algorithm.

**In the popup** (`entrypoints/popup/`):

- **Scope:** which links to check. Visible links only (the default), blocks you pick on the page, or the full page. Each option shows its link count and an estimated time.
- **Date:** compare against the snapshot closest to a date, or the latest one.
- **Algorithms:** which differ to use for L0 and for L1, with an "About the algorithms" section explaining each.
- **Results:** the L0 similarity, label (unchanged / minor / major) and timings, plus each L1 link's status. A run can be paused, resumed or stopped, and keeps going if the popup is closed.

## How it works

```
 page in the tab ──► content script: parse the page (lib/parse/)
                          │
                          ▼
 background: find the L0 snapshot (Wayback CDX) ──► download it ──► L0 diff + similarity
                          │
                          ▼
 for each L1 link: find its snapshot closest to the L0 snapshot's date,
                   fetch the live page + the snapshot ──► rot? / similarity
                          │
                          ▼
 results ──► popup (storage.session) + overlay on the page (messages to the tab)
```

- **Parsing** (`lib/parse/`): HTML → the page's main text as blocks (paragraphs, headings, list items), with boilerplate like menus and footers removed. The same parser runs on the live page and on snapshots, so they're compared like for like.
- **Wayback** (`lib/wayback.ts`, `lib/waybackRateLimit.ts`): every Wayback request is paced under the Internet Archive's limits (24 lookups/min, ~456 downloads/min). On a 429 (rate limited), all requests are blocked for at least 10 minutes, since ignoring it can get the IP blocked. The run pauses itself and keeps its progress; once the wait is over, **Resume** is enabled and it continues where it left off.
- **L1 links** (`lib/linkDiff.ts`): a link counts as **rot** if the live page returns an error (404, 410, 5xx) or can't be reached. It's **skipped** if it has no snapshot, isn't HTML, or is blocked (401 / 403 / 429). Otherwise it gets a similarity score only. To see a link's full diff, open it and analyze it as a new L0 page.
- **Pipeline** (`entrypoints/background.ts`): runs the steps above and saves progress after each one. The saved results have the shape of `Analysis` in `lib/analysis.ts`.

## Diff algorithms

Each differ compares a snapshot to the live page and returns a diff plus a similarity from 0 (nothing in common) to 1 (identical). All of them live in `lib/diff/`.

| differ                    | compares        | notes                                                                                                          |
| ------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------- |
| `myers-block` (default) | whole blocks    | Myers' diff over paragraphs. Fast; replaced blocks are refined word by word for display                        |
| `myers-word`            | words           | Myers' diff over every word. Finest-grained, slowest on big pages                                              |
| `shingling-4`           | 4-word shingles | Jaccard similarity of the two pages' shingle sets. Similarity needs no diff, so it's the cheapest for L1 links |

Each differ also labels the page **unchanged / minor / major** from its similarity. The thresholds are placeholders until set by experiments (`lib/classify/`).

To add a differ, see [lib/diff/README.md](lib/diff/README.md).

## Development

```sh
npm install
npm run dev            # build + open Chrome with the extension loaded (reloads on save)
npm run dev:firefox    # same, in Firefox
npm run compile        # type check
npm run build          # production build in .output/
```

After the extension rebuilds, reload the page you're testing on so it gets the new content script.

**Avoid running analyses in several browsers at once** (e.g. a Playwright benchmark while also testing by hand). Wayback rate-limits by IP address, and each browser's copy of the extension paces only its own requests, so together they can go over the limit and pause everyone on that IP.

## Benchmarks and dataset

- `benchmark/`: Playwright runs of the extension on a list of URLs, recording timings and similarities per algorithm. Results are in `benchmark/output/` and analyzed in `benchmark/analyze.ipynb`. See [benchmark/README.md](benchmark/README.md).
- `dataset/manifest.json5`: 50 labeled snapshot pairs for evaluating differs, thresholds, and archived link rot. See the [dataset benchmark](benchmark/dataset/README.md).

## Repo layout

```
entrypoints/
  background.ts      the analysis pipeline
  content/           reads the page; draws the overlay (highlights, L0 changes, block picker)
  popup/             settings + results
lib/
  parse/             HTML → main text + links
  diff/              the differs
  classify/          similarity → unchanged / minor / major
  metrics.ts         which differs run, and their results
  linkDiff.ts        checks one L1 link
  wayback.ts         snapshot lookup + download
benchmark/, dataset/ evaluation
docs/                older docs (e.g. the original baseline walkthrough)
```
