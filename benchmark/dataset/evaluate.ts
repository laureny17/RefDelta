import { parseArgs } from 'node:util';
import { BuldDiffer } from '../../lib/diff/buld';
import {
  DEFAULT_L0_ALGORITHM, DEFAULT_L1_ALGORITHM, L1_ALGORITHMS, measureL1Diffs, measureL1Similarities,
} from '../../lib/metrics';
import {
  captureKey, datasetLabels, defaultCacheDir, defaultOutputPath, loadManifest, readFixture, writeJson,
  type Capture, type DatasetCase, type Fixture,
} from './fixtures';

const changeLabels = ['unchanged', 'minor', 'major'] as const;
const rotLabels = ['present', '404'] as const;
const datasetDiffers = [new BuldDiffer()];
const algorithms = [...L1_ALGORITHMS, ...datasetDiffers.map((differ) => differ.name)];
const config = {
  l0Algorithm: DEFAULT_L0_ALGORITHM,
  l1Algorithm: DEFAULT_L1_ALGORITHM,
  algorithms: L1_ALGORITHMS,
};
type Mode = 'similarity' | 'diff';

async function getCapture(cacheDir: string, capture: Capture) {
  try {
    const fixture = await readFixture(cacheDir, capture);
    if (fixture) return { fixture };
    return { error: 'Fixture missing. Run npm run benchmark:fetch.' };
  } catch (error) {
    return { error: String(error) };
  }
}

type LoadedCapture = Awaited<ReturnType<typeof getCapture>>;

function captureDetails(capture: Capture, { fixture, error }: LoadedCapture) {
  const { html: _html, ...metadata } = fixture ?? {};
  return { ...capture, ...metadata, ...(error && { error }) };
}

function getHtmlProblem(fixture?: Fixture, error?: string) {
  if (!fixture) return error ?? 'Fixture missing';
  if (!fixture.html) return fixture.htmlError ?? `No HTML for archived HTTP ${fixture.status}`;
}

function evaluatePair(entry: DatasetCase, old: LoadedCapture, newer: LoadedCapture, mode: Mode) {
  const expectedRot = entry.expected === '404' ? '404' : 'present';
  const status = newer.fixture?.status;
  const predictedRot = status === 404 || status === 410 ? '404' : status && status < 300 ? 'present' : undefined;
  const linkRot = {
    expected: expectedRot,
    predicted: predictedRot,
    error: predictedRot ? undefined : newer.error ?? `Archived HTTP ${status} does not establish presence or rot`,
  };

  const expectedChange = entry.expected === 'no_change' ? 'unchanged' : entry.expected;
  const blocked: string[] = [];
  const oldProblem = getHtmlProblem(old.fixture, old.error);
  const newProblem = getHtmlProblem(newer.fixture, newer.error);
  if (expectedChange !== '404') {
    if (oldProblem) blocked.push(`old: ${oldProblem}`);
    if (newProblem) blocked.push(`new: ${newProblem}`);
  }
  const oldHtml = old.fixture?.html;
  const newHtml = newer.fixture?.html;
  const measure = mode === 'diff' ? measureL1Diffs : measureL1Similarities;
  const metrics = expectedChange !== '404' && oldHtml && newHtml
    ? measure(oldHtml, newHtml, config, datasetDiffers)
    : [];

  return {
    id: entry.id,
    url: entry.url,
    label: entry.expected,
    old: captureDetails(entry.old, old),
    new: captureDetails(entry.new, newer),
    linkRot,
    content: expectedChange === '404' ? null : {
      expected: expectedChange,
      blocked,
      metrics: metrics.map((metric) => {
        if ('preview' in metric) {
          const { preview: _preview, ...measurement } = metric;
          return measurement;
        }
        return metric;
      }),
    },
  };
}

function summarize(
  labels: readonly string[],
  observations: { expected: string; predicted?: string }[],
) {
  const scored = observations.filter(({ predicted }) => predicted !== undefined);
  const correct = scored.filter(({ expected, predicted }) => expected === predicted).length;
  const confusionMatrix = Object.fromEntries(labels.map((expected) => [
    expected,
    Object.fromEntries(labels.map((predicted) => [
      predicted, scored.filter((item) => item.expected === expected && item.predicted === predicted).length,
    ])),
  ]));
  const perClass = Object.fromEntries(labels.map((label) => {
    const expected = observations.filter((item) => item.expected === label).length;
    const evaluated = scored.filter((item) => item.expected === label).length;
    return [label, {
      expected, evaluated,
      recall: evaluated ? (confusionMatrix[label]?.[label] ?? 0) / evaluated : null,
    }];
  }));
  return {
    total: observations.length,
    evaluated: scored.length,
    blocked: observations.length - scored.length,
    correct,
    accuracy: scored.length ? correct / scored.length : null,
    confusionMatrix,
    perClass,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    'cache-dir': { type: 'string', default: defaultCacheDir },
    manifest: { type: 'string' },
    output: { type: 'string', default: defaultOutputPath },
    mode: { type: 'string', default: 'similarity' },
  } });
  const { mode, output } = values;
  if (mode !== 'similarity' && mode !== 'diff') throw new Error('Expected --mode similarity or diff');
  const manifest = await loadManifest(values.manifest);
  const loaded = new Map<string, LoadedCapture>();
  async function loadCapture(capture: Capture) {
    const key = captureKey(capture);
    const result = loaded.get(key) ?? await getCapture(values['cache-dir'], capture);
    loaded.set(key, result);
    return result;
  }
  const cases: ReturnType<typeof evaluatePair>[] = [];
  for (const entry of manifest) {
    const old = await loadCapture(entry.old);
    const newer = await loadCapture(entry.new);
    cases.push(evaluatePair(entry, old, newer, mode));
  }

  const labelCounts = Object.fromEntries(datasetLabels.map((label) => [
    label, cases.filter((entry) => entry.label === label).length,
  ]));
  const linkRot = summarize(rotLabels, cases.map((entry) => entry.linkRot));
  const content = Object.fromEntries(algorithms.map((algorithm) => {
    const observations = cases.flatMap(({ content }) => {
      if (!content) return [];
      const metric = content.metrics.find((candidate) => candidate.algorithm === algorithm);
      return [{ expected: content.expected, predicted: metric && 'label' in metric ? metric.label : undefined }];
    });
    const summary = summarize(changeLabels, observations);
    return [algorithm, summary];
  }));
  const totalBlocked = cases.filter(({ linkRot, content }) =>
    !linkRot.predicted || (content && content.metrics.filter((metric) => 'label' in metric).length !== algorithms.length),
  ).length;

  const report = { mode, totalPairs: cases.length, labelCounts, totalBlocked, linkRot, content, cases };
  await writeJson(output, report);
  console.log(`Reported ${cases.length} pairs (${cases.length - totalBlocked} fully evaluated, ${totalBlocked} blocked)`);
  console.log(`Archived link rot: ${linkRot.evaluated}/${linkRot.total} evaluated, ${linkRot.correct} correct`);
  for (const [algorithm, summary] of Object.entries(content)) {
    console.log(`${algorithm}: ${summary.evaluated}/${summary.total} content pairs evaluated, ${summary.correct} correct`);
  }
  console.log(`Report saved to ${output}`);
  if (totalBlocked) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
