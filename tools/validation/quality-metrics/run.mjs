import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { openBinary, scanStrings } from '../../../js/binary/index.js';
import { CachedByteSource } from '../../../js/bytesource/cached.js';
import { getHexEngineExports, getHexEngineStatus } from '../../../js/core/hex-engine-wasm.js';
import { getPageBroker } from '../../../js/core/wasm-page-broker.js';
import { analysisFromBinaryImage } from '../../../js/platform/analysis-result.js';
import { createSlowReporter } from '../../../js/platform/slow-report.js';
import {
  classifyQualityCrash, createQualityMetrics, evaluateQualityThresholds, sampleQualityMemory,
} from '../../../js/platform/quality-metrics.js';
import { corpus, observeHoldout, observeImage } from './corpus.mjs';
import { formatJSON, formatMarkdown } from './scorecard.mjs';

async function runCase(metrics, { id, bytes, expected }) {
  const source = new CachedByteSource(bytes);
  const sample = () => {
    // Reading telemetry must never initialize an engine.
    const memory = getHexEngineStatus().ready ? getHexEngineExports()?.memory : null;
    return sampleQualityMemory({
      trackedCacheBytes: source.memoryStats().bytesCached,
      wasmLinearMemoryBytes: memory ? getPageBroker(memory).byteLength : null,
    });
  };
  const stages = [], memorySamples = [sample()];
  const reporter = createSlowReporter({ onMeasure(stage) {
    stages.push(stage);
    memorySamples.push(sample());
  } });
  const { measure, measureAsync } = reporter;
  const actual = {};
  let outcome = 'failed', crashCategory = null, opening = false;
  const started = performance.now();
  try {
    const data = await measureAsync('read', () => source.readExactly(0n, bytes.length));
    opening = true;
    const image = measure('open', () => openBinary(data, { _engine: 'auto' }));
    opening = false;
    const analysis = measure('normalize', () => analysisFromBinaryImage(image));
    Object.assign(actual, observeImage(image, analysis));
    let complete = !analysis.capped && analysis.symbolTruth?.complete !== false;
    if (id === 'large-macho') {
      const strings = measure('strings', () => scanStrings(image, { includeExecutable: true, utf16: false, _engine: 'auto' }));
      const markers = strings.filter(s => s.text === 'quality-scale-marker');
      actual['strings:count'] = markers.length;
      actual['strings:last-offset'] = markers.at(-1)?.fileOffset;
    }
    if (id === 'cxx-holdout') complete = await observeHoldout(measureAsync, actual) && complete;
    outcome = complete ? 'completed' : 'partial';
  } catch (error) {
    // Only the fixture's specific loader rejection is a handled input failure.
    // An exception at any other stage (including on malformed data) is a crash.
    if (opening && error?.name === 'Error' && expected['input:rejection'] && error.message === expected['input:rejection']) {
      actual['input:rejection'] = error.message;
    } else if (error?.name === 'AbortError') {
      outcome = 'aborted';
    } else {
      crashCategory = classifyQualityCrash(error);
      console.error(id, crashCategory, error);
    }
  } finally {
    source.clear();
  }
  const durationMs = performance.now() - started;
  const assertions = Object.entries(expected).map(([key, value]) => {
    const [kind, label] = key.split(':');
    return { kind, id: label, expected: value, actual: actual[key] };
  });
  metrics.recordRun({ id, outcome, crashCategory, durationMs, stages, memorySamples, postDispose: sample(), assertions });
}

const { values } = parseArgs({ options: {
  json: { type: 'boolean' }, out: { type: 'string' }, 'check-gates': { type: 'boolean' },
  thresholds: { type: 'string' },
} });
const thresholds = JSON.parse(readFileSync(values.thresholds ?? new URL('./thresholds.json', import.meta.url), 'utf8'));
const metrics = createQualityMetrics();
for (const fixture of corpus()) await runCase(metrics, fixture);
const snapshot = metrics.snapshot();
const gates = evaluateQualityThresholds(snapshot, thresholds);
const report = { snapshot, thresholds, gates };
const text = values.json ? formatJSON(report) : formatMarkdown(report);
if (values.out) {
  const temporary = values.out + '.' + process.pid + '.tmp';
  writeFileSync(temporary, text, { flag: 'wx' });
  try { renameSync(temporary, values.out); }
  finally { rmSync(temporary, { force: true }); }
}
process.stdout.write(text);
if (values['check-gates'] && !gates.pass) process.exitCode = 1;
