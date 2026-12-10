# Labeled dataset benchmark

From the repository root, install the dependencies, fetch snapshots, then run the offline evaluation.

```sh
npm install
npm run benchmark:fetch
npm run benchmark:dataset
```

The manifest is [`dataset/manifest.json5`](../../dataset/manifest.json5). Each row specifies an old and new Wayback capture and a ground-truth label. The fetcher shares cached captures across rows with the same URL and timestamp. The manifest's `file` fields record the original proposed fixture layout. The benchmark uses `benchmark/dataset/cache/` for shared fixtures.

The fetcher asks CDX for the exact timestamp, records the archived HTTP status, and downloads raw HTML for successful captures. If the index lists multiple URLs at that timestamp, it prefers the requested URL or its same-origin trailing-slash form. For revisit records without an indexed status, it uses a successful replay that confirms the exact timestamp. It rejects replay redirects and timestamp mismatches. It reuses cached fixtures on subsequent runs, prints capture errors, and stops sending requests on a rate limit. Run one fetcher at a time and avoid running the extension against Wayback during the fetch. [Wayback CDX API](https://github.com/internetarchive/wayback/tree/master/wayback-cdx-server)

```sh
# Try one manifest ID before fetching the full dataset
npm run benchmark:fetch -- --id facebook-privacy-001

# Include full diff timing and output size in a separate report
npm run benchmark:dataset -- --mode diff --output benchmark/dataset/results-diff.json
```

Both commands accept `--cache-dir <path>` to use a shared or alternate cache. Git ignores the cache and both report paths above.

## Classification optimization dataset

The threshold optimization used [48 content-labeled pairs](../../dataset/manifest_no_404.json), including six pairs added on `main` and revised labels for some existing pairs. Use the same manifest for both benchmark commands.

```sh
npm run benchmark:fetch -- --manifest dataset/manifest_no_404.json
npm run benchmark:dataset -- --manifest dataset/manifest_no_404.json --output benchmark/dataset/results-classification.json
```

The fetcher reuses the shared cache for matching URLs and timestamps. The optimization script follows Wayback replay redirects and can use HTML from an exact archived error response. This benchmark requires successful HTML at the requested capture time for content scoring and keeps archived status for the link-rot analysis. The classification report can therefore include all 48 manifest rows while scoring fewer content pairs. Its labels and pairs were used to tune thresholds, so accuracy on this cohort measures performance on the tuning data.

## Reading the report

The evaluation writes `benchmark/dataset/results.json` with a result for every manifest ID. It exits with status 1 if any case lacks a required result, even though it still writes the report. Prediction disagreements are recorded in the report and do not change the exit code.

Open [`analyze.ipynb`](analyze.ipynb) in Jupyter to visualize coverage, classification, similarity distributions, and runtime. Set `REPORT_PATH` in the notebook to the full-diff report to include diff sizes and construction times.

- Content change scores the content-labeled pairs with every L1 algorithm plus `buld`. The benchmark maps `no_change` to `unchanged`. Reports include per-pair scores and timings, confusion matrices, and recall among scored cases, with coverage counts by class.
- Archived link rot is evaluated against every pair’s newer capture. An archived HTTP 404 or 410 is a positive prediction, and a 2xx response is a negative prediction. Other statuses and missing captures are unscored. This rule measures archive evidence of missing pages. Soft 404s and error pages that were captured with HTTP 200 can disagree with the manifest labels.

The [Playwright benchmark](../README.md) continues to cover the extension's live browser workflow.
