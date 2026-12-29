// @ts-check
// Local diagnostics only. Keep numeric observations and labels, never input
// bytes, pseudocode, paths, raw errors or oracle values. One collector per batch.
import { isWasmTrapError } from '../core/wasm-telemetry.js';

const OUTCOMES = Object.freeze(['completed', 'partial', 'aborted', 'failed', 'rejected']);
const CRASHES = Object.freeze(['worker_crash', 'wasm_trap', 'oom_budget', 'uncaught_error']);
const MEMORY_FIELDS = Object.freeze([
  'rss', 'heapUsed', 'external', 'arrayBuffers', 'usedJSHeapSize', 'totalJSHeapSize',
  'jsHeapSizeLimit', 'trackedCacheBytes', 'wasmLinearMemoryBytes', 'trackedBytes', 'peakBytes',
]);

export function classifyQualityCrash(error) {
  if (isWasmTrapError(error)) return 'wasm_trap';
  const description = [error?.code, error?.name, error?.message].join(' ');
  if (/\boom\b|_oom|out.of.memory|memory.(?:soft.)?limit|memory.budget|allocation failed/i.test(description)) return 'oom_budget';
  if (error?.code === 'WORKER_FAILED' || error?.workerName || /worker[_ -]?(?:crash|exited|error|boot|terminated)/i.test(description)) return 'worker_crash';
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
  const trackedBytes = cache === null || wasm === null ? null : cache + wasm;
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
  return { kind: String(kind), id: String(id),
    certainty: abstain ? 'unknown' : ['confirmed', 'inferred'].includes(certainty) ? certainty : null,
    verdict: abstain ? 'unknown' : actual === expected ? 'correct' : 'false' };
}

function ratio(n, total) {
  return total ? n / total : null;
}

function summarize(runs) {
  const totalRuns = runs.length;
  const valid = runs.filter(run => !run.expectRejection);
  const rejected = runs.filter(run => run.outcome === 'rejected');
  // The full-pipeline cohort is fixed by the fixture, even on a failed open.
  const supported = valid.filter(run => run.supported);
  const supportedCompletedRuns = supported.filter(run => run.outcome === 'completed').length;
  const validRuns = valid.length;
  const rejectionCases = totalRuns - validRuns;
  const durations = group => statistics(group.map(run => run.durationMs));
  const count = outcome => valid.filter(run => run.outcome === outcome).length;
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
    recoveredWasmTraps: runs.reduce((sum, run) => sum + run.engine.traps.length, 0),
    fallbackCount: runs.reduce((n, run) => n + Object.values(run.engine.fallbacks).reduce((a, b) => a + Number(b), 0), 0),
    enginePathFailures: runs.filter(run => run.engine.verified === false).length,
    validRuns, rejectionCases, expectedRejectedRuns: rejected.length, expectedRejectionRate: ratio(rejected.length, rejectionCases),
    supportedRuns: supported.length, supportedCompletedRuns,
    supportedCompletionRate: ratio(supportedCompletedRuns, supported.length),
    completedRuns, partialRuns, abortedRuns, failedRuns, completionRate: ratio(completedRuns, validRuns),
    partialRate: ratio(partialRuns, validRuns), abortedRate: ratio(abortedRuns, validRuns), failedRate: ratio(failedRuns, validRuns),
    analysisDurationMs: durations(runs),
    durationByOutcomeMs: {
      valid: durations(valid),
      ...Object.fromEntries(OUTCOMES.map(outcome => [outcome, durations(runs.filter(run => run.outcome === outcome))])),
    },
    stages: Object.fromEntries([...stages].map(([label, observations]) => [label, {
      attempts: observations.length, completed: observations.filter(stage => stage.completed).length,
      durationMs: statistics(observations.map(stage => stage.durationMs)),
    }])),
    memoryUsageBytes: {
      ...memorySummary(runs.map(run => run.memoryUsageBytes)),
      missingCounterRuns: runs.filter(run => run.memoryUsageBytes.missingCounters.length > 0).length,
    },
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
    recordRun({ id, outcome, crashCategory = null, durationMs = null, stages = [], memorySamples = [],
      postDispose = null, assertions = [], expectRejection = false, supported = false, engine = null,
      startedWorkers = [], workerMemory = [], incompleteStages = [] }) {
      if (!OUTCOMES.includes(outcome)) throw new TypeError('Invalid run outcome');
      if (outcome === 'rejected' && !expectRejection) throw new TypeError('Unexpected rejection');
      if (crashCategory !== null && (outcome !== 'failed' || !CRASHES.includes(crashCategory))) {
        throw new TypeError('Crashes must be categorized failed runs');
      }
      const memoryUsageBytes = memorySummary(postDispose ? [...memorySamples, postDispose] : memorySamples);
      // Absolute bytes still owned by tracked resources after cleanup, including
      // any shared WASM arena. Process RSS is not a per-run leak measurement.
      memoryUsageBytes.postDisposeRetainedBytes = nonnegative(postDispose?.trackedBytes);
      // Check each boundary separately. A later zero must not hide a missing
      // active counter (REG-QUALITY-MEMORY, quality.test.mjs).
      memoryUsageBytes.missingCounters = ['trackedCacheBytes', 'wasmLinearMemoryBytes'].filter(key =>
        !memorySamples.length || memorySamples.some(sample => nonnegative(sample[key]) === null)
        || nonnegative(postDispose?.[key]) === null);
      // Host measurements cannot stand in for a worker lost during analysis.
      const requiredWorkers = new Set(startedWorkers);
      if (stages.some(stage => stage.label === 'workerOpen')) requiredWorkers.add('platform');
      for (const sample of workerMemory) {
        for (const name of Object.keys(sample.workers ?? {})) requiredWorkers.add(name);
      }
      for (const phase of ['active', 'cleanup']) {
        const sample = workerMemory.find(row => row.phase === phase);
        for (const name of requiredWorkers) {
          const reading = sample?.workers?.[name];
          for (const key of ['trackedCacheBytes', 'wasmLinearMemoryBytes']) {
            if (nonnegative(reading?.[key]) === null) memoryUsageBytes.missingCounters.push([phase, name, key].join('.'));
          }
        }
      }
      runs.push({
        expectRejection, supported, incompleteStages: incompleteStages.map(String),
        engine: { verified: engine?.verified ?? null, missingCalls: [...(engine?.missingCalls ?? [])], traps: [...(engine?.traps ?? [])],
          fallbacks: { ...engine?.fallbacks }, calls: { ...engine?.calls } },
        workerMemory: structuredClone(workerMemory),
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
    crashRate: { pass: atLeast(s.totalRuns, t.minRuns) && atMost(s.crashRate, t.maxCrashRate)
      && s.recoveredWasmTraps === 0 && s.enginePathFailures === 0 },
    completionRate: { pass: atLeast(s.completionRate, t.minCompletionRate)
      && atLeast(s.supportedCompletionRate, t.minSupportedCompletionRate)
      && atLeast(s.expectedRejectionRate, t.minExpectedRejectionRate) },
    // G-CLOCK: only display this diagnostic. Never block analysis or CI on elapsed time.
    analysisDurationMs: { pass: atMost(s.durationByOutcomeMs.valid.p95, t.maxP95Ms), advisory: true },
    memoryUsageBytes: { pass: s.memoryUsageBytes.missingCounterRuns === 0
      && atMost(s.memoryUsageBytes.peakBytes, t.maxPeakBytes)
      && atMost(s.memoryUsageBytes.postDisposeRetainedBytes, t.maxPostDisposeRetainedBytes) },
    misjudgmentRate: { pass: atLeast(s.evaluatedAssertions, t.minAssertions)
      && atMost(s.misjudgmentRate, t.maxMisjudgmentRate) && atMost(s.unknownRate, t.maxUnknownRate)
      && s.coverageRate > 0 },
  };
  return { pass: Object.values(checks).every(check => ('advisory' in check && check.advisory) || check.pass), checks };
}
