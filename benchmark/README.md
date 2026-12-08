# Benchmarks

Run automated testing on URLs specified in playwright.ts.

## Parameters

1. Similarity only versus full diff construction
2. Diff algorithm used


## Usage
- Runs every algorithm by default (the ones in `lib/metrics.ts`), or pick some with --algorithms (comma-separated). Running more doesn't send more Wayback requests: each page is downloaded once and every algorithm runs on it
- Specify output path identifier with --name

```
# Run ONLY myers-word
npm run benchmark:playwright -- --algorithms myers-word --name word-only

# Run ONLY myers-block
npm run benchmark:playwright -- --algorithms myers-block --name block-only

# Run several
npm run benchmark:playwright -- --algorithms myers-word,shingling-4 --name word-shingling

# Run ALL (default)
npm run benchmark:playwright -- --name all-algorithms
```
