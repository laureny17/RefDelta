import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultManifest = resolve(root, 'dataset', 'manifest_no_404.json');
const labels = ['unchanged', 'minor', 'major'];

function usage() {
  console.log(`Usage: npm run evaluate:classification -- [options]

Options:
  --manifest <path>         Manifest file (default: dataset/manifest_no_404.json)
  --offline                 Use cached HTML only; fail if a file is missing
  --sweep                   Find the most accurate threshold pair for each differ
  --word-unchanged <0..1>   myers-word unchanged threshold
  --word-minor <0..1>       myers-word minor threshold
  --block-unchanged <0..1>  myers-block unchanged threshold
  --block-minor <0..1>      myers-block minor threshold
  --fastcdc-unchanged <0..1>  fastcdc-refined unchanged threshold
  --fastcdc-minor <0..1>      fastcdc-refined minor threshold
  --shingling-unchanged <0..1> shingling-4 unchanged threshold
  --shingling-minor <0..1>    shingling-4 minor threshold
  --buld-unchanged <0..1>     BULD unchanged threshold
  --buld-minor <0..1>         BULD minor threshold
  --help                    Show this help

The manifest must be a JSON array with unchanged, minor, or major labels. HTML
file paths are resolved relative to it and fetched from their Wayback timestamps
when missing. --offline disables Wayback requests.`);
}

function parseArgs(args) {
  const thresholdOptions = {
    'myers-word': {},
    'myers-block': {},
    'fastcdc-refined': {},
    'shingling-4': {},
    buld: {},
  };
  const options = {
    manifest: defaultManifest,
    thresholds: thresholdOptions,
    offline: false,
    sweep: false,
    help: false,
  };
  const thresholdFlags = new Map([
    ['--word-unchanged', ['myers-word', 'unchanged']],
    ['--word-minor', ['myers-word', 'minor']],
    ['--block-unchanged', ['myers-block', 'unchanged']],
    ['--block-minor', ['myers-block', 'minor']],
    ['--fastcdc-unchanged', ['fastcdc-refined', 'unchanged']],
    ['--fastcdc-minor', ['fastcdc-refined', 'minor']],
    ['--shingling-unchanged', ['shingling-4', 'unchanged']],
    ['--shingling-minor', ['shingling-4', 'minor']],
    ['--buld-unchanged', ['buld', 'unchanged']],
    ['--buld-minor', ['buld', 'minor']],
  ]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help') {
      options.help = true;
    } else if (arg === '--offline') {
      options.offline = true;
    } else if (arg === '--sweep') {
      options.sweep = true;
    } else if (arg === '--manifest') {
      if (!args[i + 1]) throw new Error('--manifest requires a path');
      options.manifest = resolve(process.cwd(), args[++i]);
    } else if (thresholdFlags.has(arg)) {
      if (args[i + 1] === undefined) throw new Error(`${arg} requires a number between 0 and 1`);
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error(`${arg} must be a number between 0 and 1`);
      }
      const [algorithm, threshold] = thresholdFlags.get(arg);
      options.thresholds[algorithm][threshold] = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function resolveRecordFile(manifestPath, recordId, file) {
  if (typeof file !== 'string' || file.length === 0) {
    throw new Error(`Record "${recordId}" must specify an HTML file path`);
  }
  const manifestDirectory = dirname(manifestPath);
  const filePath = resolve(manifestDirectory, file);
  const relativePath = relative(manifestDirectory, filePath);
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`Record "${recordId}" file path escapes the manifest directory: ${file}`);
  }
  return filePath;
}

function validateRecordForFetch(record) {
  if (typeof record.url !== 'string') throw new Error(`Record "${record.id}" must specify a URL`);
  let url;
  try {
    url = new URL(record.url);
  } catch {
    throw new Error(`Record "${record.id}" has an invalid URL: ${record.url}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Record "${record.id}" URL must use HTTP or HTTPS`);
  }

  for (const version of ['old', 'new']) {
    if (!/^\d{14}$/.test(record[version]?.timestamp ?? '')) {
      throw new Error(`Record "${record.id}" must have a 14-digit ${version}.timestamp`);
    }
  }
}

async function fetchArchivedHtml(record, version, waybackFetch, findSnapshot) {
  const timestamp = record[version].timestamp;
  const archivedUrl = `https://web.archive.org/web/${timestamp}id_/${record.url}`;

  let response;
  try {
    response = await waybackFetch(archivedUrl, 'download');
  } catch (error) {
    throw new Error(`Could not fetch ${record.id} ${version} snapshot (${archivedUrl}): ${error.message}`);
  }
  if (!response.ok) {
    // Wayback can return the original page's error status; confirm the capture before using its body.
    const snapshot = await findSnapshot(record.url, timestamp);
    if (!snapshot || snapshot.timestamp !== timestamp || snapshot.statusCode !== String(response.status)) {
      throw new Error(`Wayback returned HTTP ${response.status} for ${record.id} ${version} (${archivedUrl})`);
    }
    console.log(`Archived ${record.id} ${version} capture has original HTTP ${response.status}; using its HTML body`);
  }
  return response.text();
}

async function loadSnapshotHtml(record, version, filePath, options, stats, snapshotFiles, waybackFetch, findSnapshot) {
  const timestamp = record[version].timestamp;
  const cacheKey = `${record.url}\0${timestamp}`;

  try {
    const html = await readFile(filePath, 'utf8');
    stats.diskCacheHits++;
    if (!snapshotFiles.has(cacheKey)) snapshotFiles.set(cacheKey, filePath);
    return html;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`Could not read cached HTML for "${record.id}" (${filePath}): ${error.message}`);
    }
  }

  const existingSnapshot = snapshotFiles.get(cacheKey);
  if (existingSnapshot) {
    const html = await readFile(existingSnapshot, 'utf8');
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, html, 'utf8');
    stats.reusedSnapshots++;
    return html;
  }

  if (options.offline) {
    throw new Error(`Missing cached HTML for "${record.id}" ${version}: ${filePath} (omit --offline to fetch it from Wayback)`);
  }

  console.log(`Fetching ${record.id} ${version} (${timestamp}) from Wayback`);
  const html = await fetchArchivedHtml(record, version, waybackFetch, findSnapshot);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, html, 'utf8');
  snapshotFiles.set(cacheKey, filePath);
  stats.downloads++;
  return html;
}

function validateThresholds(thresholds, algorithm) {
  if (thresholds.minor > thresholds.unchanged) {
    throw new Error(`${algorithm} minor threshold must be less than or equal to its unchanged threshold`);
  }
}

function percent(numerator, denominator) {
  return denominator === 0 ? 'n/a' : `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function addPrediction(summary, record, actual, prediction) {
  summary.total++;
  summary.confusion[actual][prediction.label]++;
  summary.observations.push({ id: record.id, actual, similarity: prediction.similarity });
  if (actual === prediction.label) summary.correct++;
  else {
    summary.mismatches.push({
      id: record.id,
      actual,
      predicted: prediction.label,
      similarity: prediction.similarity,
    });
  }
}

function printSummary(name, summary, thresholds) {
  console.log(`\n${name}: ${summary.correct}/${summary.total} correct (${percent(summary.correct, summary.total)})`);
  console.log(`  thresholds: unchanged >= ${thresholds.unchanged}; minor >= ${thresholds.minor}; otherwise major`);
  console.log('  confusion matrix (rows = actual, columns = predicted)');
  console.log('                 unchanged  minor  major');
  for (const actual of labels) {
    const row = summary.confusion[actual];
    console.log(`  ${actual.padEnd(14)} ${String(row.unchanged).padStart(9)} ${String(row.minor).padStart(7)} ${String(row.major).padStart(7)}`);
  }
  if (summary.mismatches.length) {
    console.log('  incorrect predictions:');
    for (const mismatch of summary.mismatches) {
      console.log(
        `    ${mismatch.id}: actual=${mismatch.actual}, predicted=${mismatch.predicted}, similarity=${mismatch.similarity.toFixed(4)}`,
      );
    }
  }
}

function findBestThresholds(observations, ThresholdClassifier, preferredThresholds) {
  const scores = [...new Set(observations.map(({ similarity }) => similarity))].sort((a, b) => a - b);
  const boundaries = [...new Set([0, ...scores, 1])].sort((a, b) => a - b);
  const candidates = new Set(boundaries);
  for (let i = 0; i < boundaries.length - 1; i++) {
    const low = boundaries[i];
    const high = boundaries[i + 1];
    const midpoint = low + (high - low) / 2;
    if (midpoint > low && midpoint < high) candidates.add(midpoint);
  }

  const cutoffs = [...candidates].sort((a, b) => a - b);
  let bestCorrect = -1;
  let bestPairCount = 0;
  let bestDistance = Infinity;
  let bestThresholds;
  let pairsTested = 0;

  for (const minor of cutoffs) {
    for (const unchanged of cutoffs) {
      if (minor > unchanged) continue;
      pairsTested++;
      const classifier = new ThresholdClassifier({ minor, unchanged });
      const correct = observations.reduce(
        (count, observation) =>
          count + Number(classifier.classify(observation.similarity).label === observation.actual),
        0,
      );
      const distance =
        Math.abs(minor - preferredThresholds.minor) + Math.abs(unchanged - preferredThresholds.unchanged);

      if (correct > bestCorrect) {
        bestCorrect = correct;
        bestPairCount = 1;
        bestDistance = distance;
        bestThresholds = { minor, unchanged };
      } else if (correct === bestCorrect) {
        bestPairCount++;
        if (distance < bestDistance) {
          bestDistance = distance;
          bestThresholds = { minor, unchanged };
        }
      }
    }
  }

  return {
    correct: bestCorrect,
    total: observations.length,
    thresholds: bestThresholds,
    tiedPairs: bestPairCount,
    pairsTested,
    cutoffCount: cutoffs.length,
  };
}

function printBestThresholds(name, result) {
  console.log(`\n${name} best threshold pair: ${result.correct}/${result.total} correct (${percent(result.correct, result.total)})`);
  console.log(`  unchanged >= ${result.thresholds.unchanged}; minor >= ${result.thresholds.minor}; otherwise major`);
  console.log(
    `  searched ${result.pairsTested} valid pairs from ${result.cutoffCount} exact outcome cutoffs; ${result.tiedPairs} pairs tie for best`,
  );
  if (result.tiedPairs > 1) console.log('  tie-break: chose the pair closest to the current thresholds');
}

function installNodeStorageShim() {
  // waybackRateLimit uses extension storage to persist its 429 cooldown.
  const localStorage = new Map();
  globalThis.browser = {
    storage: {
      local: {
        async get(key) {
          return { [key]: localStorage.get(key) };
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) localStorage.set(key, value);
        },
      },
    },
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const manifestPath = resolve(options.manifest);
  const manifestText = await readFile(manifestPath, 'utf8');
  let records;
  try {
    records = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`Invalid JSON manifest ${manifestPath}: ${error.message}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Manifest must contain a non-empty JSON array: ${manifestPath}`);
  }
  const cases = records.map((record) => {
    if (!record || typeof record.id !== 'string') throw new Error('Every manifest record must have a string id');
    if (!labels.includes(record.change_type)) {
      throw new Error(`Record "${record.id}" has unsupported change_type "${record.change_type}"`);
    }
    validateRecordForFetch(record);
    return {
      record,
      actual: record.change_type,
      oldPath: resolveRecordFile(manifestPath, record.id, record.old?.file),
      newPath: resolveRecordFile(manifestPath, record.id, record.new?.file),
    };
  });

  installNodeStorageShim();
  const vite = await createServer({
    root,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true },
  });

  try {
    const { MyersDiffer, MYERS_DEFAULT_THRESHOLDS } = await vite.ssrLoadModule('/lib/diff/myers.ts');
    const { FastCDCDiffer } = await vite.ssrLoadModule('/lib/diff/fastcdc.ts');
    const { ShinglingDiffer } = await vite.ssrLoadModule('/lib/diff/shingling.ts');
    const { BuldDiffer } = await vite.ssrLoadModule('/lib/diff/buld.ts');
    const { findSnapshot } = await vite.ssrLoadModule('/lib/wayback.ts');
    const { waybackFetch } = await vite.ssrLoadModule('/lib/waybackRateLimit.ts');
    const { ThresholdClassifier, DEFAULT_THRESHOLDS } = await vite.ssrLoadModule('/lib/classify/threshold.ts');
    const thresholds = {
      'myers-word': { ...MYERS_DEFAULT_THRESHOLDS, ...options.thresholds['myers-word'] },
      'myers-block': { ...MYERS_DEFAULT_THRESHOLDS, ...options.thresholds['myers-block'] },
      'fastcdc-refined': { ...DEFAULT_THRESHOLDS, ...options.thresholds['fastcdc-refined'] },
      'shingling-4': { ...DEFAULT_THRESHOLDS, ...options.thresholds['shingling-4'] },
      buld: { ...DEFAULT_THRESHOLDS, ...options.thresholds.buld },
    };
    for (const [name, values] of Object.entries(thresholds)) validateThresholds(values, name);

    const differs = {
      'myers-word': new MyersDiffer('word', thresholds['myers-word']),
      'myers-block': new MyersDiffer('block', thresholds['myers-block']),
      'fastcdc-refined': new FastCDCDiffer({ refineText: true }),
      'shingling-4': new ShinglingDiffer(4),
      buld: new BuldDiffer(),
    };
    const summaries = Object.fromEntries(
      Object.keys(differs).map((name) => [
        name,
        {
          total: 0,
          correct: 0,
          confusion: Object.fromEntries(labels.map((label) => [label, { unchanged: 0, minor: 0, major: 0 }])),
          mismatches: [],
          observations: [],
        },
      ]),
    );
    const stats = { downloads: 0, diskCacheHits: 0, reusedSnapshots: 0 };
    const snapshotFiles = new Map();

    console.log(`Evaluating ${records.length} records from ${manifestPath}`);
    for (const { record, actual, oldPath, newPath } of cases) {
      let oldHtml;
      let newHtml;
      try {
        oldHtml = await loadSnapshotHtml(record, 'old', oldPath, options, stats, snapshotFiles, waybackFetch, findSnapshot);
        newHtml = await loadSnapshotHtml(record, 'new', newPath, options, stats, snapshotFiles, waybackFetch, findSnapshot);
      } catch (error) {
        throw new Error(`Could not prepare HTML for "${record.id}": ${error.message}`);
      }

      for (const [name, differ] of Object.entries(differs)) {
        let result;
        try {
          result = differ.compare(oldHtml, newHtml);
        } catch (error) {
          throw new Error(`Differ "${name}" failed on "${record.id}": ${error.message}`);
        }
        addPrediction(summaries[name], record, actual, {
          label: new ThresholdClassifier(thresholds[name]).classify(result.similarity).label,
          similarity: result.similarity,
        });
      }
    }

    console.log(`Manifest labels evaluated: ${records.length}`);
    console.log(
      `Snapshot inputs: ${stats.downloads} downloaded, ${stats.diskCacheHits} cache hits, ${stats.reusedSnapshots} reused from another manifest entry`,
    );
    for (const name of Object.keys(differs)) printSummary(name, summaries[name], thresholds[name]);
    if (options.sweep) {
      console.log('\nThreshold sweep');
      for (const name of Object.keys(differs)) {
        printBestThresholds(
          name,
          findBestThresholds(summaries[name].observations, ThresholdClassifier, thresholds[name]),
        );
      }
    }
  } finally {
    await vite.close();
  }
}

main().catch((error) => {
  console.error(`Classification evaluation failed: ${error.message}`);
  process.exitCode = 1;
});
