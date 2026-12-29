import { openBinary, scanStrings } from '../../../js/binary/index.js';
import { CachedByteSource } from '../../../js/bytesource/cached.js';
import { createSlowReporter } from '../../../js/platform/slow-report.js';
import { classifyQualityCrash, sampleQualityMemory } from '../../../js/platform/quality-metrics.js';
import { readEngine } from './worker-observer.mjs';

function sum(values) {
  return values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null;
}

function combineEngines(engines, required, verified) {
  const calls = {}, fallbacks = {}, traps = [];
  for (const [name, engine] of Object.entries(engines)) {
    for (const [domain, count] of Object.entries(engine.calls)) calls[name + '/' + domain] = count;
    for (const [reason, count] of Object.entries(engine.fallbacks)) fallbacks[name + '/' + reason] = count;
    traps.push(...engine.traps.map(reason => name + '/' + reason));
  }
  const missingCalls = required.filter(domain => !(calls[domain] > 0));
  return { calls, fallbacks, traps, missingCalls, verified: verified && traps.length === 0 && !missingCalls.length };
}

async function runCase(fixture) {
  const { id, bytes, expected, requiredWasm = [] } = fixture;
  const source = new CachedByteSource(bytes);
  const actual = {}, certainty = {}, engines = {};
  const stages = [], memorySamples = [], workerMemory = [], incompleteStages = [];
  function sample(phase, workers = {}) {
    const counters = Object.values(workers);
    if (phase && phase !== 'disposed') workerMemory.push({ phase, workers });
    const reading = sampleQualityMemory({
      trackedCacheBytes: sum([source.memoryStats().bytesCached, ...counters.map(w => w.trackedCacheBytes)]),
      wasmLinearMemoryBytes: sum([readEngine().wasmLinearMemoryBytes, ...counters.map(w => w.wasmLinearMemoryBytes)]),
    });
    if (phase !== 'disposed') memorySamples.push(reading);
    return reading;
  }
  const { measure, measureAsync } = createSlowReporter({ onMeasure(stage) {
    stages.push(stage);
    sample();
  } });
  const run = { stages, actual, certainty, engines, sample, incompleteStages, startedWorkers: [], workerCrash: null };
  let outcome = 'failed', crashCategory = null, opening = false;
  let verified = true;
  const started = performance.now();
  try {
    const data = await measureAsync('read', () => source.readExactly(0n, bytes.length));
    opening = true;
    const image = measure('open', () => openBinary(data, { _engine: 'auto' }));
    opening = false;
    run.entrypoint = image.entrypoint;
    actual['type:myfunc'] = image.symbols.find(s => s.name === 'myfunc')?.kind;
    actual['role:puts-import'] = image.imports.some(s => s.name === 'puts');
    actual['role:myfunc-export'] = image.exports.some(s => s.name === 'myfunc');
    actual['role:import-library'] = image.imports.find(s => s.name === 'ExitProcess')?.library;
    if (id === 'large-macho') {
      const strings = measure('strings', () => scanStrings(image, { includeExecutable: true, utf16: false, _engine: 'auto' }));
      const markers = strings.filter(s => s.text === 'quality-scale-marker');
      actual['strings:count'] = markers.length;
      actual['strings:last-offset'] = markers.at(-1)?.fileOffset;
    }
    const { analyzeProduct } = await import('./product.mjs');
    await analyzeProduct(fixture, run, measureAsync);
    outcome = incompleteStages.length ? 'partial' : 'completed';
  } catch (error) {
    if (opening && error?.name === 'Error' && expected['input:rejection'] && error.message === expected['input:rejection']) {
      actual['input:rejection'] = error.message;
      outcome = 'rejected';
    } else if (error?.name === 'AbortError') {
      outcome = 'aborted';
    } else if (error?.code === 'AUTO_WASM_REQUIRED') {
      verified = false;
      incompleteStages.push(error.domain ?? 'wasm');
      outcome = 'partial';
    } else {
      crashCategory = run.workerCrash ?? classifyQualityCrash(error);
      console.error(id, crashCategory, error);
    }
  } finally {
    source.clear();
  }
  const durationMs = performance.now() - started;
  if (run.workerCrash) {
    outcome = 'failed';
    crashCategory = run.workerCrash;
  }
  const engine = combineEngines({ main: readEngine(), ...engines }, requiredWasm, verified);
  if (!engine.verified) {
    incompleteStages.push('engine');
    if (outcome === 'completed') outcome = 'partial';
  }
  return { outcome, crashCategory, durationMs, stages, memorySamples, postDispose: sample('disposed'),
    startedWorkers: run.startedWorkers, workerMemory, engine, incompleteStages, actual, certainty };
}

process.once('message', async fixture => {
  const result = await runCase(fixture);
  process.send(result);
});
