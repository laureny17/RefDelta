# Analyzing IndexedDB Usage

Quick guide to monitor and analyze your extension's IndexedDB storage.

## 1. Visual Inspection (Chrome DevTools)

### View Stored Data
1. Go to `chrome://extensions`
2. Click **"Service Worker"** under your extension
3. **Application** tab → **IndexedDB** → **refdelta**
4. Explore:
   - **crawls** - Historical crawl records
   - **analyses** - Current tab analysis results

### Check Storage Usage
In the same DevTools window → **Application** tab → **Storage** (top section):
- Shows total storage used
- Shows quota available

## 2. Programmatic Analysis (Console)

Open Service Worker console (`chrome://extensions` → Service Worker) and paste:

### Quick Stats
```javascript
// Import storage utilities
const { getStorageEstimate, getRecordCount, getAllAnalyses } = await import('./lib/storage/storage.js');

// Get storage overview
const estimate = await getStorageEstimate();
console.log(`📊 Storage: ${(estimate.usage / 1024 / 1024).toFixed(2)} MB / ${(estimate.quota / 1024 / 1024).toFixed(0)} MB (${estimate.percentUsed.toFixed(4)}%)`);

// Count records
const crawlCount = await getRecordCount();
const analyses = await getAllAnalyses();
console.log(`📝 Records: ${crawlCount} crawls, ${analyses.length} analyses`);

// Show analyses
console.table(analyses.map(a => ({
  tabId: a.tabId,
  timestamp: new Date(a.timestamp).toLocaleString(),
  runState: a.analysis.runState,
  links: a.analysis.linksToLookUp?.length || 0,
})));
```

### Detailed Analysis Stats
```javascript
const { getStorageEstimate, getRecordCount, getAllAnalyses, getSerializedSize } = await import('./lib/storage/storage.js');

// Get all analyses
const analyses = await getAllAnalyses();
const crawlCount = await getRecordCount();
const estimate = await getStorageEstimate();

// Calculate sizes
const analysisSizes = analyses.map(a => ({
  tabId: a.tabId,
  sizeKB: (getSerializedSize(a.analysis) / 1024).toFixed(2),
  links: a.analysis.linksToLookUp?.length || 0,
  age: ((Date.now() - a.timestamp) / 1000 / 60).toFixed(1) + ' min ago',
}));

console.log('=== IndexedDB Analysis ===\n');
console.log(`Storage Used: ${(estimate.usage / 1024 / 1024).toFixed(2)} MB`);
console.log(`Storage Quota: ${(estimate.quota / 1024 / 1024).toFixed(0)} MB`);
console.log(`Percent Used: ${estimate.percentUsed.toFixed(4)}%`);
console.log(`\nCrawl Records: ${crawlCount}`);
console.log(`Analysis Records: ${analyses.length}\n`);
console.table(analysisSizes);
```


### Cleanup Old Data
```javascript
const { clearOldAnalyses } = await import('./lib/storage/storage.js');

// Clear analyses older than 7 days (default)
const deleted = await clearOldAnalyses(7);
console.log(`🗑️  Deleted ${deleted} old analysis records`);

// Or specify different age
const deleted24h = await clearOldAnalyses(1);
console.log(`🗑️  Deleted ${deleted24h} analyses older than 24 hours`);
```

## Export Data for External Analysis

```javascript
// Export all data to JSON
const { getAllAnalyses } = await import('./lib/storage/storage.js');
const data = await getAllAnalyses();

// Copy to clipboard
copy(JSON.stringify(data, null, 2));
console.log(`📋 Copied ${data.length} analyses to clipboard`);

// Or download as file
const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
const url = URL.createObjectURL(blob);
const a = document.createElement('a');
a.href = url;
a.download = `refdelta-analyses-${Date.now()}.json`;
a.click();
console.log('💾 Downloaded analyses data');
```
