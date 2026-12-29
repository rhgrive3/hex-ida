import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  classifyQualityCrash, createQualityMetrics, evaluateQualityThresholds, sampleQualityMemory,
} from '../../js/platform/quality-metrics.js';
import { corpus } from '../../tools/validation/quality-metrics/corpus.mjs';
import { checkUpdate } from '../../tools/validation/quality-metrics/oracle.mjs';
import { superviseCase } from '../../tools/validation/quality-metrics/supervise.mjs';
import { createSlowReporter } from '../../js/platform/slow-report.js';
import { formatJSON, formatMarkdown } from '../../tools/validation/quality-metrics/scorecard.mjs';

const tool = new URL('../../tools/validation/quality-metrics/', import.meta.url);
const thresholds = JSON.parse(readFileSync(new URL('thresholds.json', tool), 'utf8'));

test('empty batch has no fabricated measurements, rates or passing gates', () => {
  const snapshot = createQualityMetrics().snapshot();
  for (const key of ['crashRate', 'completionRate', 'partialRate', 'failedRate', 'abortedRate',
    'supportedCompletionRate', 'expectedRejectionRate', 'misjudgmentRate', 'unknownRate', 'coverageRate']) assert.equal(snapshot[key], null);
  assert.deepEqual(snapshot.analysisDurationMs, { count: 0, min: null, p50: null, p95: null, max: null, mean: null });
  assert.equal(snapshot.memoryUsageBytes.peakBytes, null);
  const gates = evaluateQualityThresholds(snapshot, thresholds);
  assert.equal(gates.pass, false);
  assert.ok(Object.values(gates.checks).every(check => !check.pass));
  assert.doesNotMatch(formatMarkdown({ snapshot, thresholds, gates }), /NaN|Infinity/);
});

test('crashes are a subset of failed runs, including worker, WASM, memory and unexpected failures', () => {
  const metrics = createQualityMetrics();
  assert.equal(classifyQualityCrash({ code: 'WORKER_FAILED', workerName: 'legacy' }), 'worker_crash');
  assert.equal(classifyQualityCrash({ workerName: 'platform' }), 'worker_crash');
  assert.equal(classifyQualityCrash({ code: 'WASM_MEMORY_SOFT_LIMIT' }), 'oom_budget');
  for (const [error, category] of [
    [new Error('worker-exited:1'), 'worker_crash'],
    [new WebAssembly.RuntimeError('unreachable'), 'wasm_trap'],
    [{ code: 'ERR_WORKER_OUT_OF_MEMORY' }, 'oom_budget'],
    [new TypeError('bad adapter'), 'uncaught_error'],
  ]) {
    assert.equal(classifyQualityCrash(error), category);
    metrics.recordRun({ id: category, outcome: 'failed', crashCategory: category });
  }
  for (const outcome of ['completed', 'partial', 'aborted', 'failed']) metrics.recordRun({ id: outcome, outcome });
  const s = metrics.snapshot();
  assert.equal(s.totalRuns, 8);
  assert.equal(s.crashRate, 0.5);
  assert.equal(s.failedRate, 5 / 8);
  assert.equal(s.completionRate, 1 / 8);
  assert.equal(s.abortedRate, 1 / 8);
  assert.equal(s.partialRate, 1 / 8);
  assert.deepEqual(s.crashesByCategory, { worker_crash: 1, wasm_trap: 1, oom_budget: 1, uncaught_error: 1 });
  assert.throws(() => metrics.recordRun({ outcome: 'completed', crashCategory: 'worker_crash' }), /failed runs/);
  assert.throws(() => metrics.recordRun({ outcome: 'failed', crashCategory: 'other' }), /categorized/);
  assert.throws(() => metrics.recordRun({ outcome: 'skipped' }), /outcome/);
});

test('per-run and per-stage durations use interpolated quantiles and exclude unavailable timing', () => {
  const metrics = createQualityMetrics();
  for (const durationMs of [40, 0, 20, NaN]) {
    metrics.recordRun({ id: durationMs, durationMs, outcome: 'completed',
      stages: [{ label: 'read', durationMs: durationMs / 2, completed: true }] });
  }
  const s = metrics.snapshot();
  assert.deepEqual(s.analysisDurationMs, { count: 3, min: 0, p50: 20, p95: 38, max: 40, mean: 20 });
  assert.deepEqual(s.stages.read, {
    attempts: 4, completed: 4, durationMs: { count: 3, min: 0, p50: 10, p95: 19, max: 20, mean: 10 },
  });
  assert.equal(s.runs[3].durationMs, null);
  s.runs[0].stages[0].durationMs = 100;
  assert.equal(metrics.snapshot().runs[0].stages[0].durationMs, 20);
});

test('valid duration includes partial work and also separates all five outcomes', () => {
  const metrics = createQualityMetrics();
  metrics.recordRun({ id: 'complete', outcome: 'completed', durationMs: 10 });
  metrics.recordRun({ id: 'partial', outcome: 'partial', durationMs: 1000 });
  const stats = metrics.snapshot().durationByOutcomeMs;
  assert.deepEqual(stats.completed, { count: 1, min: 10, p50: 10, p95: 10, max: 10, mean: 10 });
  assert.deepEqual(stats.partial, { count: 1, min: 1000, p50: 1000, p95: 1000, max: 1000, mean: 1000 });
  assert.equal(stats.valid.mean, 505);
  for (const key of ['aborted', 'failed', 'rejected']) {
    assert.deepEqual(stats[key], { count: 0, min: null, p50: null, p95: null, max: null, mean: null });
  }
});

test('observer captures fast and exceptional stages without changing slow reports, results or errors', async () => {
  const stages = [];
  const reporter = createSlowReporter({ thresholdMs: Number.MAX_VALUE, onMeasure: stage => stages.push(stage) });
  const value = {}, failure = new Error('cancelled');
  assert.equal(reporter.measure('open', () => value), value);
  assert.throws(() => reporter.measure('read', () => { throw failure; }), error => error === failure);
  assert.equal(await reporter.measureAsync('analyze', async () => value), value);
  await assert.rejects(reporter.measureAsync('close', async () => { throw failure; }), error => error === failure);
  assert.deepEqual(stages.map(s => [s.label, s.completed]), [['open', true], ['read', false], ['analyze', true], ['close', false]]);
  assert.ok(stages.every(s => Number.isFinite(s.durationMs)));
  assert.deepEqual(reporter.getReports(), []);
});

test('Safari without performance.memory retains real tracked counters, including zero after disposal', () => {
  const runtime = { performance: {} };
  const sample = (trackedCacheBytes, wasmLinearMemoryBytes) =>
    sampleQualityMemory({ trackedCacheBytes, wasmLinearMemoryBytes }, runtime);
  assert.equal(sampleQualityMemory({}, runtime).peakBytes, null);
  const metrics = createQualityMetrics();
  metrics.recordRun({ id: 'safari', outcome: 'completed', memorySamples: [sample(200, 100), sample(0, 250)], postDispose: sample(0, 0) });
  const memory = metrics.snapshot().memoryUsageBytes;
  assert.equal(memory.peakBytes, 300, 'avoid adding peaks from different samples');
  assert.equal(memory.trackedCacheBytes, 200);
  assert.equal(memory.wasmLinearMemoryBytes, 250);
  assert.equal(memory.postDisposeRetainedBytes, 0);
  assert.equal(memory.rss, null);
  assert.equal(memory.usedJSHeapSize, null);
  const browser = sampleQualityMemory({ trackedCacheBytes: 50 }, {
    performance: { memory: { usedJSHeapSize: 100, totalJSHeapSize: 200, jsHeapSizeLimit: 300 } },
  });
  assert.equal(browser.peakBytes, 100);
  assert.equal(browser.totalJSHeapSize, 200);
  assert.equal(browser.jsHeapSizeLimit, 300);
  const node = sampleQualityMemory();
  for (const key of ['rss', 'heapUsed', 'external', 'arrayBuffers']) assert.ok(node[key] > 0);
  assert.equal(node.peakBytes, node.rss);
});

test('REG-QUALITY-ABSTENTION distinguishes explicit uncertainty, missing observations and false claims', () => {
  const metrics = createQualityMetrics();
  const assertions = [
    { actual: 8n, certainty: 'confirmed' }, { actual: 12n, certainty: 'inferred' },
    { actual: 'unknown' }, { actual: '不明' }, { actual: 8n, certainty: 'unknown' }, {},
  ].map((a, id) => ({ kind: 'function', id, expected: 8n, ...a }));
  metrics.recordRun({ id: 'truth', outcome: 'completed', assertions });
  const s = metrics.snapshot();
  assert.equal(s.evaluatedAssertions, 6);
  assert.equal(s.falseJudgments, 2);
  assert.equal(s.unknownAbstentions, 3);
  assert.equal(s.misjudgmentRate, 2 / 6);
  assert.equal(s.unknownRate, 0.5);
  assert.equal(s.coverageRate, 0.5);
  assert.deepEqual(JSON.parse(formatJSON({ snapshot: s })).snapshot, s);
  assert.throws(() => metrics.recordRun({ id: 'missing-truth', outcome: 'completed', assertions: [{}] }), /ground truth/);
});

test('each blocking KPI fails independently, duration remains advisory and abstaining cannot game the gate', () => {
  const metrics = createQualityMetrics();
  const memory = sampleQualityMemory({ trackedCacheBytes: 32, wasmLinearMemoryBytes: 64 }, {});
  metrics.recordRun({ id: 'test', outcome: 'completed', supported: true, durationMs: thresholds.maxP95Ms + 1,
    memorySamples: [memory], postDispose: memory, assertions: [{ kind: 'role', id: 'main', expected: true, actual: true }] });
  metrics.recordRun({ id: 'bad-input', outcome: 'rejected', expectRejection: true, memorySamples: [memory], postDispose: memory });
  const snapshot = metrics.snapshot();
  const limits = { ...thresholds, minRuns: 1, minAssertions: 1 };
  const gates = evaluateQualityThresholds(snapshot, limits);
  assert.equal(gates.pass, true);
  assert.deepEqual(gates.checks.analysisDurationMs, { pass: false, advisory: true });
  assert.match(formatMarkdown({ snapshot, thresholds: limits, gates }), /解析所要時間.*FAIL \(advisory\)/);
  for (const [key, change] of [
    ['crashRate', { crashRate: 1 }], ['completionRate', { completionRate: 0 }],
    ['completionRate', { supportedCompletionRate: null }], ['completionRate', { expectedRejectionRate: null }],
    ['memoryUsageBytes', { memoryUsageBytes: { peakBytes: limits.maxPeakBytes + 1, postDisposeRetainedBytes: 0 } }],
    ['memoryUsageBytes', { memoryUsageBytes: { peakBytes: 1, postDisposeRetainedBytes: null } }],
    ['misjudgmentRate', { misjudgmentRate: 1 }], ['misjudgmentRate', { unknownRate: 1, coverageRate: 0 }],
    ['misjudgmentRate', { evaluatedAssertions: 0 }],
  ]) {
    const result = evaluateQualityThresholds({ ...snapshot, ...change }, limits);
    assert.equal(result.pass, false);
    assert.equal(result.checks[key].pass, false);
  }
});

test('CLI runs the fixed corpus, exports JSON and exits nonzero on a real memory gate regression', () => {
  const dir = mkdtempSync(fileURLToPath(new URL('./.report-', import.meta.url)));
  try {
    const out = join(dir, 'report.json'), policy = join(dir, 'strict.json');
    writeFileSync(policy, JSON.stringify({ ...thresholds, maxPeakBytes: 0 }));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('run.mjs', tool)),
      '--json', '--out', out, '--thresholds', policy, '--check-gates'], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, readFileSync(out, 'utf8'));
    const { labels, snapshot: s, gates } = JSON.parse(result.stdout);
    assert.match(labels.crashRate, /クラッシュ率/);
    assert.equal(gates.pass, false);
    assert.equal(gates.checks.memoryUsageBytes.pass, false);
    const baseline = evaluateQualityThresholds(s, thresholds);
    assert.equal(baseline.checks.memoryUsageBytes.pass, true);
    assert.equal(baseline.checks.crashRate.pass, true);
    assert.equal(baseline.checks.misjudgmentRate.pass, true);
    assert.equal(baseline.checks.completionRate.pass, true);
    assert.equal(baseline.pass, true);
    assert.equal(s.supportedRuns, 3);
    assert.equal(s.supportedCompletedRuns, 3);
    assert.equal(s.supportedCompletionRate, 1);
    assert.deepEqual(s.runs.filter(r => r.supported).map(r => r.id), ['macho-arm64', 'large-macho', 'cxx-holdout']);
    assert.ok(s.completionRate >= 0.6);
    const markdown = formatMarkdown({ snapshot: s, thresholds, gates: baseline });
    assert.match(markdown, /CI floor 60\.00%, overall target 100\.00% \(advisory\)/);
    assert.match(markdown, /Supported ARM64 completion 3\/3/);
    assert.equal(s.totalRuns, 7);
    assert.equal(s.crashedRuns, 0);
    assert.equal(s.validRuns, 5);
    assert.equal(s.expectedRejectionRate, 1);
    assert.equal(s.durationByOutcomeMs.valid.count, 5);
    assert.equal(s.durationByOutcomeMs.rejected.count, 2);
    assert.deepEqual(s.runs.filter(r => r.outcome === 'rejected').map(r => r.id), ['truncated-pe', 'malformed-macho']);
    for (const stage of ['workerOpen', 'workerAnalysis', 'functionDiscovery', 'programAnalysis']) {
      assert.equal(s.stages[stage].attempts, 5);
    }
    for (const run of s.runs.filter(r => !r.expectRejection)) {
      const complete = run.stages.every(stage => stage.completed);
      assert.equal(run.outcome, complete ? 'completed' : 'partial');
      if (!run.id.endsWith('x64')) assert.equal(run.outcome, 'completed');
      const [active, cleanup] = run.workerMemory;
      assert.ok(active.workers.platform.trackedCacheBytes > 0);
      assert.equal(cleanup.workers.platform.trackedCacheBytes, 0);
      assert.ok(Object.values(active.workers).some(w => w.wasmLinearMemoryBytes > 0));
      assert.ok(Object.values(cleanup.workers).some(w => w.wasmLinearMemoryBytes > 0));
      assert.equal(run.engine.verified, true);
    }
    const scale = s.runs.find(r => r.id === 'large-macho');
    assert.ok(scale.engine.calls['main/strings'] > 0);
    assert.ok(scale.engine.calls['legacy/program_scan'] > 0);
    assert.ok(scale.workerMemory[0].workers.legacy.trackedCacheBytes > 0);
    assert.equal(s.stages.open.attempts, 7);
    assert.equal(s.stages.open.completed, 5);
    for (const stage of ['strings', 'decompile', 'pinpoint']) assert.equal(s.stages[stage].completed, 1);
    assert.equal(s.analysisDurationMs.count, 7);
    assert.ok(s.memoryUsageBytes.trackedCacheBytes > 8 * 1024 * 1024);
    assert.ok(s.memoryUsageBytes.wasmLinearMemoryBytes > 0);
    assert.ok(s.memoryUsageBytes.postDisposeRetainedBytes < s.memoryUsageBytes.wasmLinearMemoryBytes);
    assert.equal(s.evaluatedAssertions, 29);
    assert.equal(s.falseJudgments, 0);
    // A future correct Pinpoint answer is an improvement. No other assertion
    // may turn into an abstention unnoticed.
    const judgments = s.runs.flatMap(r => r.assertions);
    const interior = judgments.find(a => a.kind === 'function' && a.id === 'interior');
    assert.equal(interior.verdict, 'correct');
    assert.equal(interior.certainty, 'confirmed');
    const health = judgments.find(a => a.kind === 'pinpoint' && a.id === 'health');
    assert.ok(['correct', 'unknown'].includes(health.verdict));
    if (health.verdict === 'unknown') assert.equal(health.certainty, 'unknown');
    assert.ok(judgments.some(a => a.certainty === 'confirmed'));
    assert.equal(s.unknownAbstentions, Number(health.verdict === 'unknown'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REG-QUALITY-OBSERVER: unavailable logging and rejected promises preserve results and errors', async () => {
  const warn = console.warn;
  const original = new Error('operation');
  try {
    for (const logger of [undefined, () => { throw new Error('logger'); }]) {
      console.warn = logger;
      for (const observer of [() => { throw new Error('observer'); }, async () => { throw new Error('async observer'); }]) {
        const reporter = createSlowReporter({ thresholdMs: 0, onMeasure: observer, onSlow: observer });
        assert.equal(reporter.measure('a', () => 1), 1);
        assert.equal(await reporter.measureAsync('b', async () => 2), 2);
        assert.throws(() => reporter.measure('c', () => { throw original; }), e => e === original);
        await assert.rejects(reporter.measureAsync('d', async () => { throw original; }), e => e === original);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(reporter.getWarningFailureCount(), logger ? 8 : 0);
      }
    }
  } finally {
    console.warn = warn;
  }
});

test('REG-QUALITY-MEMORY: a missing arena is not zero and cannot hide behind another good sample', () => {
  const sample = sampleQualityMemory({ trackedCacheBytes: 0 }, { performance: {} });
  assert.equal(sample.trackedBytes, null);
  assert.equal(sample.peakBytes, null);
  const complete = sampleQualityMemory({ trackedCacheBytes: 0, wasmLinearMemoryBytes: 10 }, {});
  const metrics = createQualityMetrics();
  metrics.recordRun({ id: 'missing', outcome: 'completed', memorySamples: [sample, complete], postDispose: complete });
  const s = metrics.snapshot();
  assert.equal(s.memoryUsageBytes.missingCounterRuns, 1);
  assert.deepEqual(s.runs[0].memoryUsageBytes.missingCounters, ['wasmLinearMemoryBytes']);
  assert.equal(evaluateQualityThresholds(s, thresholds).checks.memoryUsageBytes.pass, false);
});

test('REG-QUALITY-MEMORY: both worker boundaries require real readings even with complete host counters', () => {
  const metrics = createQualityMetrics();
  const host = sampleQualityMemory({ trackedCacheBytes: 0, wasmLinearMemoryBytes: 32 }, {});
  metrics.recordRun({ id: 'lost', outcome: 'partial', memorySamples: [host], postDispose: host,
    stages: [{ label: 'workerOpen', completed: true }],
    workerMemory: [{ phase: 'active', workers: { platform: host, legacy: host } },
      { phase: 'cleanup', workers: { platform: { trackedCacheBytes: 0 } } }] });
  const s = metrics.snapshot();
  assert.deepEqual(s.runs[0].memoryUsageBytes.missingCounters, [
    'cleanup.platform.wasmLinearMemoryBytes', 'cleanup.legacy.trackedCacheBytes', 'cleanup.legacy.wasmLinearMemoryBytes',
  ]);
  assert.equal(evaluateQualityThresholds(s, thresholds).checks.memoryUsageBytes.pass, false);
});

test('REG-QUALITY-DENOMINATOR: enforce independent overall, supported and expected rejection floors', () => {
  const metrics = createQualityMetrics();
  const pass = snapshot => evaluateQualityThresholds(snapshot, thresholds).checks.completionRate.pass;
  for (let id = 1; id <= 3; id++) metrics.recordRun({ id, outcome: 'completed', supported: true, durationMs: 10 });
  for (let id = 4; id <= 5; id++) metrics.recordRun({ id, outcome: 'partial', durationMs: 10 });
  metrics.recordRun({ id: 'expected', expectRejection: true, outcome: 'rejected', durationMs: 1 });
  const s = metrics.snapshot();
  assert.equal(s.completionRate, 3 / 5);
  assert.equal(s.supportedCompletionRate, 1);
  assert.equal(s.expectedRejectedRuns, 1);
  assert.equal(s.expectedRejectionRate, 1);
  assert.equal(s.durationByOutcomeMs.valid.min, 10);
  assert.equal(s.durationByOutcomeMs.rejected.max, 1);
  assert.equal(s.analysisDurationMs.min, 1);
  assert.equal(pass(s), true);
  assert.equal(pass({ ...s, completionRate: 0.59 }), false);
  metrics.recordRun({ id: 'accepted', expectRejection: true, outcome: 'completed', durationMs: 30 });
  assert.equal(metrics.snapshot().completionRate, 3 / 5);
  assert.equal(metrics.snapshot().expectedRejectionRate, 0.5);
  assert.equal(pass(metrics.snapshot()), false);
  const swapped = createQualityMetrics();
  for (const row of s.runs) {
    swapped.recordRun({ ...row, outcome: row.id === '1' ? 'partial' : row.id === '4' ? 'completed' : row.outcome });
  }
  assert.equal(swapped.snapshot().completionRate, 3 / 5);
  assert.equal(swapped.snapshot().supportedCompletionRate, 2 / 3);
  assert.equal(pass(swapped.snapshot()), false);
});

test('REG-QUALITY-RETURN: only executable accesses in the update sum count', () => {
  const check = body => checkUpdate('int32 ZNK5Thing6updateEi(Thing * this, uint64 a2) { ' + body + ' }');
  const sum = 'this->field_0x8 + (uint32_t)a2 + this->field_0xC';
  assert.equal(check('return ' + sum + ';')['decompiler:health'], true);
  for (const body of [
    'return 0; /* this->field_0x8 + (uint32_t)a2 + this->field_0xC */',
    'return 0; // ' + sum + '\n', 'return "' + sum + '";',
    '// hidden \\\nreturn ' + sum + ';\n', '// hidden \\\r\nreturn ' + sum + ';\r\n',
    'return this->field_0x8 - a2 + this->field_0xC;', 'return this->field_0x8 + this->field_0xC;',
  ]) {
    assert.equal(check(body)['decompiler:health'], false);
    assert.equal(check(body)['decompiler:power'], false);
  }
});

const inject = source => ['--import', 'data:text/javascript,' + encodeURIComponent(source)];

function machOWithMissingStarts(damagedSymbols = false) {
  const fixture = [...corpus()].find(f => f.id === 'macho-arm64');
  const { bytes } = fixture;
  const view = new DataView(bytes.buffer);
  // Point LC_FUNCTION_STARTS at EOF and append an empty LC_SYMTAB.
  view.setUint32(32 + 152 + 56 + 8, bytes.length, true);
  view.setUint32(16, 5, true);
  view.setUint32(20, 248 + 24, true);
  const table = [2, 24, damagedSymbols ? bytes.length : 0x200, damagedSymbols ? 1 : 0, 0x210, 1];
  table.forEach((word, i) => view.setUint32(32 + 248 + 4 * i, word, true));
  return fixture;
}

test('REG-QUALITY-SYMTAB: invalid function starts do not invalidate independent symbol coverage', async () => {
  const damaged = await superviseCase(machOWithMissingStarts(true));
  assert.ok(damaged.incompleteStages.includes('workerAnalysis'));
  const run = await superviseCase(machOWithMissingStarts());
  assert.deepEqual(run.incompleteStages, []);
  assert.equal(run.outcome, 'completed');
  for (const label of ['workerAnalysis', 'functionDiscovery', 'programAnalysis']) {
    assert.equal(run.stages.find(stage => stage.label === label)?.completed, true);
  }
});

test('REG-QUALITY-INTERIOR: incomplete discovery cannot confirm absence or excuse a false start', async () => {
  const backend = new URL('../../../js/backend.js', tool).href;
  for (const present of [true, false]) {
    const run = await superviseCase(machOWithMissingStarts(), inject(`
      import { isMainThread } from 'node:worker_threads';
      if (isMainThread) {
        const { Backend } = await import('${backend}');
        Backend.prototype.guessFunctions = async () => ({
          complete: false, starts: ${present ? '[0x100000304n]' : '[]'},
        });
      }
    `));
    assert.ok(run.incompleteStages.includes('functionDiscovery'));
    assert.equal(run.assertions.find(a => a.id === 'interior').actual, present);
    const metrics = createQualityMetrics();
    metrics.recordRun(run);
    const assertion = metrics.snapshot().runs[0].assertions.find(a => a.id === 'interior');
    assert.equal(assertion.verdict, present ? 'false' : 'unknown');
  }
});

test('REG-QUALITY-WORKER: fatal OOM and transport errors in ELF discovery survive product error handling', async () => {
  const fixture = [...corpus()].find(f => f.id === 'elf-x64');
  const transport = new URL('../public-benchmark/node-worker.mjs', tool).href;
  const emit = (type, event) => `
      import { ProductNodeWorker } from '${transport}';
      const post = ProductNodeWorker.prototype.postMessage;
      ProductNodeWorker.prototype.postMessage = function(message, transfer) {
        if (message.t === 'guessFunctions') return this.emit('${type}', ${JSON.stringify(event)});
        return post.call(this, message, transfer);
      };
  `;
  for (const [category, source] of [
    ['oom_budget', emit('message', { data: { t: 'fatal', error: 'out of memory' } })],
    ['worker_crash', emit('error', { message: 'transport failed' })],
    ['wasm_trap', `
      import { parentPort } from 'node:worker_threads';
      parentPort?.on('message', message => {
        if (message.t === 'guessFunctions') throw new RangeError('Maximum call stack size exceeded');
      });
    `],
  ]) {
    const run = await superviseCase(fixture, inject(source));
    assert.equal(run.crashCategory, category);
    assert.equal(run.outcome, 'failed');
    assert.ok(run.stages.some(stage => stage.label === 'functionDiscovery'));
    assert.deepEqual(run.workerMemory, []);
    const metrics = createQualityMetrics();
    metrics.recordRun(run);
    const s = metrics.snapshot();
    assert.ok(s.runs[0].memoryUsageBytes.missingCounters.includes('active.platform.wasmLinearMemoryBytes'));
    assert.equal(s.memoryUsageBytes.missingCounterRuns, 1);
    assert.equal(evaluateQualityThresholds(s, thresholds).checks.memoryUsageBytes.pass, false);
  }
});

test('REG-QUALITY-EXIT: a fatal process exit and OOM still contribute to the scorecard', async () => {
  const fixture = corpus().next().value;
  const metrics = createQualityMetrics();
  metrics.recordRun(await superviseCase(fixture, inject('process.exit(23)')));
  metrics.recordRun(await superviseCase(fixture, inject('console.error("FATAL ERROR: heap out of memory"); process.exit(134)')));
  const s = metrics.snapshot();
  assert.equal(s.crashedRuns, 2);
  assert.equal(s.crashesByCategory.worker_crash, 1);
  assert.equal(s.crashesByCategory.oom_budget, 1);
  assert.equal(s.evaluatedAssertions, 2 * Object.keys(fixture.expected).length);
  assert.equal(s.falseJudgments, s.evaluatedAssertions);
});

test('REG-QUALITY-TRAP: recovered string scan traps are visible and fail engine verification', async () => {
  const fixture = [...corpus()].find(f => f.id === 'large-macho');
  const run = await superviseCase(fixture, inject(`
    import { isMainThread } from 'node:worker_threads';
    if (isMainThread) {
      const Native = WebAssembly.Instance;
      WebAssembly.Instance = function(module, imports) {
        const instance = new Native(module, imports);
        return { exports: { ...instance.exports,
          hex_string_scan_ranges() { throw new WebAssembly.RuntimeError('injected'); }
        } };
      };
    }
  `));
  assert.equal(run.crashCategory, null);
  assert.equal(run.engine.fallbacks['main/strings:wasm_exception'], 1);
  assert.ok(run.engine.missingCalls.includes('main/strings'));
  assert.equal(run.engine.verified, false);
  const metrics = createQualityMetrics();
  metrics.recordRun(run);
  const s = metrics.snapshot();
  assert.equal(s.crashedRuns, 0);
  assert.equal(s.recoveredWasmTraps, 1);
  assert.equal(s.enginePathFailures, 1);
  assert.equal(evaluateQualityThresholds(s, { ...thresholds, minRuns: 1 }).checks.crashRate.pass, false);
});

test('#10239 worker message handlers retain the WASM exception type', async t => {
  const { ProductNodeWorker } = await import('../../tools/validation/public-benchmark/node-worker.mjs');
  const worker = new ProductNodeWorker('data:text/javascript,' + encodeURIComponent(
    'self.onmessage = e => { throw e.data ? new WebAssembly.RuntimeError("trap") : new TypeError("trap"); }'
  ), {type:'module'});
  t.after(() => worker.terminate());
  for (const trap of [false, true]) {
    const error = await new Promise(resolve => {
      worker.onerror = e => resolve(e.error);
      worker.postMessage(trap);
    });
    assert.equal(error?.name, trap ? 'RuntimeError' : 'TypeError');
    assert.equal(classifyQualityCrash(error), trap ? 'wasm_trap' : 'uncaught_error');
  }
});
