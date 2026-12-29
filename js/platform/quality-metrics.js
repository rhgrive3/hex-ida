// @ts-check
// Local diagnostics only. Keep numeric observations and labels, never input
// bytes, pseudocode, paths, raw errors or oracle values. One collector per batch.
import { isWasmTrapError } from '../core/wasm-telemetry.js';

const CRASHES = Object.freeze(['worker_crash', 'wasm_trap', 'oom_budget', 'uncaught_error']);
const MEMORY_FIELDS = Object.freeze([
  'rss', 'heapUsed', 'external', 'arrayBuffers', 'usedJSHeapSize', 'totalJSHeapSize',
  'jsHeapSizeLimit', 'trackedCacheBytes', 'wasmLinearMemoryBytes', 'trackedBytes', 'peakBytes',
]);

export function classifyQualityCrash(error) {
  if (isWasmTrapError(error)) return 'wasm_trap';
  const description = [error?.code, error?.name, error?.message].join(' ');
  if (/\boom\b|_oom|out.of.memory|memory.(?:soft.)?limit|memory.budget|allocation failed/i.test(description)) return 'oom_budget';
  if (/worker[_ -]?(?:crash|exited|error|boot|terminated)/i.test(description)) return 'worker_crash';
  return 'uncaught_error';
}

function nonnegative(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function maximum(values) {
  let max = null;
  for (const value of values) {
    if (value != null && (max === null || value > max)) max = value;
  }
  return max;
}

// Pass CachedByteSource.memoryStats().bytesCached and WasmPageBroker.byteLength
// from the same lifecycle boundary. Missing counters are not measured zeroes.
/**
 * @param {{trackedCacheBytes?: number, wasmLinearMemoryBytes?: number}} counters
 * @param {{process?: {versions?: object, memoryUsage?: () => Record<string, number>}, performance?: {memory?: Record<string, number>, now?: () => number}}} runtime
 */
export function sampleQualityMemory({ trackedCacheBytes = null, wasmLinearMemoryBytes = null } = {}, runtime = globalThis) {
  const node = runtime.process?.memoryUsage?.();
  const browser = runtime.performance?.memory;
  const rss = nonnegative(node?.rss);
  const usedJSHeapSize = nonnegative(browser?.usedJSHeapSize);
  const cache = nonnegative(trackedCacheBytes);
  const wasm = nonnegative(wasmLinearMemoryBytes);
  const trackedBytes = cache === null && wasm === null ? null : (cache ?? 0) + (wasm ?? 0);
  return {
    rss, heapUsed: nonnegative(node?.heapUsed), external: nonnegative(node?.external),
    arrayBuffers: nonnegative(node?.arrayBuffers), usedJSHeapSize,
    totalJSHeapSize: nonnegative(browser?.totalJSHeapSize), jsHeapSizeLimit: nonnegative(browser?.jsHeapSizeLimit),
    trackedCacheBytes: cache, wasmLinearMemoryBytes: wasm, trackedBytes,
    // RSS includes heap and mappings. Browser heap can overlap tracked buffers.
    peakBytes: rss ?? maximum([usedJSHeapSize, trackedBytes]),
  };
}

function memorySummary(samples) {
  return Object.fromEntries([...MEMORY_FIELDS, 'postDisposeRetainedBytes'].map(key =>
    [key, maximum(samples.map(sample => nonnegative(sample[key])))]));
}

function statistics(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const count = sorted.length;
  const percentile = p => {
    if (!count) return null;
    const index = (count - 1) * p;
    const low = Math.floor(index);
    return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
  };
  return {
    count, min: sorted[0] ?? null, p50: percentile(0.5), p95: percentile(0.95),
    max: sorted[count - 1] ?? null, mean: count ? sorted.reduce((a, b) => a + b, 0) / count : null,
  };
}

function unknown(value) {
  return typeof value === 'string' && /^(unknown|不明)$/i.test(value.trim());
}

// REG-QUALITY-ABSTENTION (quality.test.mjs): a missing result must not
// earn an abstention. Only an explicit uncertainty state can do that.
function evaluateAssertion({ kind, id, actual, expected, certainty }) {
  if (!['string', 'boolean', 'number', 'bigint'].includes(typeof expected)) {
    throw new TypeError('A scalar ground truth is required');
  }
  const abstain = unknown(certainty) || unknown(actual);
  return { kind: String(kind), id: String(id), verdict: abstain ? 'unknown' : actual === expected ? 'correct' : 'false' };
}

function ratio(n, total) {
  return total ? n / total : null;
}

function summarize(runs) {
  const totalRuns = runs.length;
  const count = outcome => runs.filter(run => run.outcome === outcome).length;
  const completedRuns = count('completed'), partialRuns = count('partial');
  const abortedRuns = count('aborted'), failedRuns = count('failed');
  const crashedRuns = runs.filter(run => run.crashCategory).length;
  const crashesByCategory = Object.fromEntries(CRASHES.map(key =>
    [key, runs.filter(run => run.crashCategory === key).length]));
  const stages = new Map();
  for (const run of runs) {
    for (const stage of run.stages) {
      if (!stages.has(stage.label)) stages.set(stage.label, []);
      stages.get(stage.label).push(stage);
    }
  }
  const assertions = runs.flatMap(run => run.assertions);
  const evaluatedAssertions = assertions.length;
  const unknownAbstentions = assertions.filter(a => a.verdict === 'unknown').length;
  const falseJudgments = assertions.filter(a => a.verdict === 'false').length;
  return {
    totalRuns, crashedRuns, crashesByCategory, crashRate: ratio(crashedRuns, totalRuns),
    completedRuns, partialRuns, abortedRuns, failedRuns, completionRate: ratio(completedRuns, totalRuns),
    partialRate: ratio(partialRuns, totalRuns), abortedRate: ratio(abortedRuns, totalRuns), failedRate: ratio(failedRuns, totalRuns),
    analysisDurationMs: statistics(runs.map(run => run.durationMs)),
    stages: Object.fromEntries([...stages].map(([label, observations]) => [label, {
      attempts: observations.length, completed: observations.filter(stage => stage.completed).length,
      durationMs: statistics(observations.map(stage => stage.durationMs)),
    }])),
    memoryUsageBytes: memorySummary(runs.map(run => run.memoryUsageBytes)),
    // Fixed denominator, including abstentions. Coverage is gated independently.
    evaluatedAssertions, falseJudgments, unknownAbstentions,
    misjudgmentRate: ratio(falseJudgments, evaluatedAssertions),
    unknownRate: ratio(unknownAbstentions, evaluatedAssertions),
    coverageRate: ratio(evaluatedAssertions - unknownAbstentions, evaluatedAssertions),
    runs,
  };
}

export function createQualityMetrics() {
  const runs = [];
  return {
    recordRun({ id, outcome, crashCategory = null, durationMs = null, stages = [], memorySamples = [], postDispose = null, assertions = [] }) {
      if (!['completed', 'partial', 'aborted', 'failed'].includes(outcome)) throw new TypeError('Invalid run outcome');
      if (crashCategory !== null && (outcome !== 'failed' || !CRASHES.includes(crashCategory))) {
        throw new TypeError('Crashes must be categorized failed runs');
      }
      const memoryUsageBytes = memorySummary(postDispose ? [...memorySamples, postDispose] : memorySamples);
      // Absolute bytes still owned by tracked resources after cleanup, including
      // any shared WASM arena. Process RSS is not a per-run leak measurement.
      memoryUsageBytes.postDisposeRetainedBytes = nonnegative(postDispose?.trackedBytes);
      runs.push({
        id: String(id), outcome, crashCategory, durationMs: nonnegative(durationMs), memoryUsageBytes,
        stages: stages.map(stage => ({
          label: String(stage.label), completed: stage.completed === true, durationMs: nonnegative(stage.durationMs),
        })),
        assertions: assertions.map(evaluateAssertion),
      });
    },
    snapshot() {
      return summarize(structuredClone(runs));
    },
  };
}

export function evaluateQualityThresholds(snapshot, thresholds) {
  const s = snapshot, t = thresholds;
  const atMost = (value, max) => nonnegative(value) !== null && nonnegative(max) !== null && value <= max;
  const atLeast = (value, min) => atMost(min, value);
  const checks = {
    crashRate: { pass: atLeast(s.totalRuns, t.minRuns) && atMost(s.crashRate, t.maxCrashRate) },
    completionRate: { pass: atLeast(s.completionRate, t.minCompletionRate) },
    // G-CLOCK: only display this diagnostic. Never block analysis or CI on elapsed time.
    analysisDurationMs: { pass: atMost(s.analysisDurationMs.p95, t.maxP95Ms), advisory: true },
    memoryUsageBytes: { pass: atMost(s.memoryUsageBytes.peakBytes, t.maxPeakBytes)
      && atMost(s.memoryUsageBytes.postDisposeRetainedBytes, t.maxPostDisposeRetainedBytes) },
    misjudgmentRate: { pass: atLeast(s.evaluatedAssertions, t.minAssertions)
      && atMost(s.misjudgmentRate, t.maxMisjudgmentRate) && atMost(s.unknownRate, t.maxUnknownRate)
      && s.coverageRate > 0 },
  };
  return { pass: Object.values(checks).every(check => ('advisory' in check && check.advisory) || check.pass), checks };
}
