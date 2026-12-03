import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_WARMUP_FNS,
  DEFAULT_LARGE_FN_LINES,
  extractOptFromFilter,
  resolveOptsForFilter,
  listDumpFiles,
  percentile,
  computeStats,
  evaluateBudget,
  topSlowest,
  summarizeLargeFunctionWorstRatio,
  formatTimingMarkdown,
  parseArgs as parseTimingArgs,
} from '../../tools/validation/ida-view/timing.mjs';

import {
  DEFAULT_MEMORY_BUDGETS,
  bytesToKb,
  bytesToMb,
  computeMemorySummary,
  evaluateMemoryBudget,
  topLargeFunctions,
  formatMemoryMarkdown,
  parseMemoryArgs,
} from '../../tools/validation/ida-view/memory-bench.mjs';

import {
  DEFAULT_BASE_LABEL,
  DEFAULT_MEANING_CONCURRENCY,
  DEFAULT_TIMING_BUDGET,
  IDA_METRIC_KEYS,
  REEXEC_TEST_NAME_PATTERN,
  formatIdaGap,
  evaluateIdaMetric,
  evaluateIdaMetrics,
  evaluateIdaPassCount,
  formatIdaPassCountLine,
  discoverReexecTestFiles,
  runReexecCheck,
  evaluateMetricRegression,
  evaluateMetricRegressions,
  evaluateAllMetricRegressions,
  evaluateTimingBudgetCheck,
  evaluateMemoryBudgetCheck,
  evaluateGateRegressions,
  formatIdaDashboardSummary,
  wrapWithNoCoreDump,
  runShardsBounded,
  parseMetricsOutput,
  parseNodeTestOutput,
  parseCfdCmpOutput,
  classifyCfdRegressions,
  retryCfdTimeoutFiles,
  parseCfCmpOutput,
  parseHeCmpOutput,
  formatMetricsComparisonTable,
  evaluateOverallGate,
  formatGateMarkdown,
  formatSummaryMarkdown,
  parseGateArgs,
} from '../../tools/validation/ida-view/gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

test('timing: percentile and computeStats compute exact summary statistics', () => {
  assert.deepEqual(computeStats([]), {
    count: 0,
    totalMs: 0,
    meanMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0,
  });

  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  // Reverse order to ensure computeStats sorts without mutating input
  const reversed = samples.slice().reverse();
  const stats = computeStats(reversed);
  assert.equal(reversed[0], 100, 'input array must not be mutated');
  assert.equal(stats.count, 100);
  assert.equal(stats.totalMs, 5050);
  assert.equal(stats.meanMs, 50.5);
  assert.equal(stats.p50Ms, 50);
  assert.equal(stats.p95Ms, 95);
  assert.equal(stats.p99Ms, 99);
  assert.equal(stats.maxMs, 100);

  assert.equal(percentile([10], 0.5), 10);
  assert.equal(percentile([10], 0.99), 10);
});

test('timing: evaluateBudget enforces 2.0x iPad budget on mean and p95', () => {
  const base = { count: 10, totalMs: 100, meanMs: 10, p50Ms: 8, p95Ms: 20, p99Ms: 30, maxMs: 40 };

  const ok = evaluateBudget(base, { ...base, totalMs: 180, meanMs: 18, p95Ms: 38 }, 2.0);
  assert.equal(ok.pass, true);
  assert.equal(ok.reason, 'within_budget');
  assert.ok(Math.abs(ok.ratios.mean - 1.8) < 1e-9);
  assert.ok(Math.abs(ok.ratios.p95 - 1.9) < 1e-9);

  const slowMean = evaluateBudget(base, { ...base, totalMs: 210, meanMs: 21, p95Ms: 30 }, 2.0);
  assert.equal(slowMean.pass, false);
  assert.match(slowMean.reason, /mean ratio 2\.10x > 2\.00x/);

  const slowP95 = evaluateBudget(base, { ...base, totalMs: 150, meanMs: 15, p95Ms: 45 }, 2.0);
  assert.equal(slowP95.pass, false);
  assert.match(slowP95.reason, /p95 ratio 2\.25x > 2\.00x/);

  const empty = evaluateBudget(computeStats([]), base, 2.0);
  assert.equal(empty.pass, false);
  assert.equal(empty.reason, 'no_functions_measured');
});

test('timing: topSlowest ranks descending and pairs baseline durations', () => {
  const baseRecs = [
    { file: 'a.json', address: '0x10', name: 'f1', lines: 10, ms: 2.0 },
    { file: 'a.json', address: '0x20', name: 'f2', lines: 50, ms: 5.0 },
  ];
  const curRecs = [
    { file: 'a.json', address: '0x10', name: 'f1', lines: 10, ms: 1.0 },
    { file: 'a.json', address: '0x20', name: 'f2', lines: 50, ms: 10.0 },
    { file: 'b.json', address: '0x30', name: 'f3', lines: 30, ms: 6.0 },
  ];
  const top2 = topSlowest(curRecs, baseRecs, 2);
  assert.equal(top2.length, 2);
  assert.equal(top2[0].name, 'f2');
  assert.equal(top2[0].rank, 1);
  assert.equal(top2[0].baseMs, 5.0);
  assert.equal(top2[0].ratio, 2.0);
  assert.equal(top2[1].name, 'f3');
  assert.equal(top2[1].baseMs, null);
  assert.equal(top2[1].ratio, null);
});

test('timing: filter argument narrows optimization levels accurately', () => {
  assert.equal(extractOptFromFilter('_O2_'), 'O2');
  assert.equal(extractOptFromFilter('_O0_'), 'O0');
  assert.equal(extractOptFromFilter('_Os_'), 'Os');
  assert.equal(extractOptFromFilter('clang_O2_no_g'), 'O2');
  assert.equal(extractOptFromFilter('clang'), '');

  assert.deepEqual(resolveOptsForFilter(['O2', 'O0'], '_O2_', false), ['O2']);
  assert.deepEqual(resolveOptsForFilter(['O2', 'O0'], '_O0_', false), ['O0']);
  assert.deepEqual(resolveOptsForFilter(['O2', 'O0'], '_O2_', true), ['O2']);
  assert.deepEqual(resolveOptsForFilter(['O2', 'O0'], 'clang', false), ['O2', 'O0']);

  const f1 = parseTimingArgs(['--dumps', '/d', '--base', '/b', '--filter', '_O2_']);
  assert.deepEqual(f1.opts, ['O2']);
  assert.equal(f1.filter, '_O2_');
  assert.equal(f1.warmupFns, DEFAULT_WARMUP_FNS);

  const f2 = parseTimingArgs(['--dumps', '/d', '--base', '/b', '_O0_']);
  assert.deepEqual(f2.opts, ['O0']);
  assert.equal(f2.filter, '_O0_');

  const f3 = parseTimingArgs(['/d', '/b', '_O2_', '--warmup', '2', '--warmup-fns', '12']);
  assert.equal(f3.dumpsDir, '/d');
  assert.equal(f3.baseDir, '/b');
  assert.deepEqual(f3.opts, ['O2']);
  assert.equal(f3.warmup, 2);
  assert.equal(f3.warmupFns, 12);
});

test('timing: formatTimingMarkdown and parseTimingArgs work cleanly', () => {
  const args = parseTimingArgs(['--dumps', '/d', '--base', '/b', '--opts', 'O2,O0', '--budget', '1.5', '--top', '5', '--json']);
  assert.equal(args.dumpsDir, '/d');
  assert.equal(args.baseDir, '/b');
  assert.deepEqual(args.opts, ['O2', 'O0']);
  assert.equal(args.budget, 1.5);
  assert.equal(args.top, 5);
  assert.equal(args.json, true);

  const md = formatTimingMarkdown({
    pass: true,
    budget: 2.0,
    warmup: 1,
    warmupFns: 10,
    filter: '_O2_',
    dumpsDir: '/d',
    baseDir: '/b',
    currentDir: '/c',
    results: [
      {
        opt: 'O2',
        fileCount: 1,
        base: { count: 2, totalMs: 4, meanMs: 2, p50Ms: 2, p95Ms: 3, p99Ms: 3, maxMs: 3 },
        current: { count: 2, totalMs: 5, meanMs: 2.5, p50Ms: 2.5, p95Ms: 3.5, p99Ms: 3.5, maxMs: 3.5 },
        evaluation: { pass: true, ratios: { mean: 1.25, p50: 1.25, p95: 1.17, p99: 1.17, max: 1.17, total: 1.25 } },
        slowest: [{ rank: 1, name: 'foo', address: '0x100', file: '1_O2.json', lines: 20, baseMs: 3, curMs: 3.5, ratio: 1.17 }],
      },
    ],
  });
  assert.match(md, /Overall: \*\*PASS\*\*/);
  assert.match(md, /V8 JIT warm-up: 1 round\(s\) x first 10 functions/);
  assert.match(md, /Slowest Top 1 Functions \(O2\)/);
  assert.match(md, /`foo` \(0x100\)/);
});

test('gate: parsers handle metrics.py, node --test, and meaning checker outputs', () => {
  const m = parseMetricsOutput(`missing 9__9_gcc_O2_g
functions 42
           Hex      IDA
Lines     1200     1000
Casts      150       80
Strings     30       32
PtrParams   25       28
`);
  assert.equal(m.functions, 42);
  assert.deepEqual(m.missing, ['9__9_gcc_O2_g']);
  assert.deepEqual(m.metrics.Lines, { hex: 1200, ida: 1000 });
  assert.deepEqual(m.metrics.PtrParams, { hex: 25, ida: 28 });

  const tap = parseNodeTestOutput('1..12\n# tests 12\n# pass 12\n# fail 0\n# skipped 0\n');
  assert.deepEqual(tap, { tests: 12, pass: 12, fail: 0, skipped: 0 });

  assert.deepEqual(
    parseCfdCmpOutput("55 ('base same', 'new same')\nREGRESSIONS 0\n"),
    {
      regressions: 0,
      baseSameNewSame: 55,
      pass: true,
      breakdown: { valueMismatch: 0, compileFail: 0, timeout: 0, nosig: 0 },
      timeoutFiles: [],
    },
  );

  const cfdMixed = parseCfdCmpOutput([
    "1 ('base same', 'new diff:COMPILE_FAIL')",
    "2 ('base same', 'new diff:RAN')",
    "2868 ('base same', 'new same')",
    'REGRESSIONS 3',
    "('6__6_clang_O0_no_g.json', 'param_pthread_create', [('null|SIGSEGV|', 'TIMEOUT')])",
    "('3__3_gcc_O2_no_g.json', 'calc', [('0|null|1\\n', '0|null|2\\n')])",
    "('4__4_gcc_O2_no_g.json', 'broken_fn', [])",
  ].join('\n'));
  assert.equal(cfdMixed.pass, false);
  assert.equal(cfdMixed.regressions, 3);
  assert.equal(cfdMixed.baseSameNewSame, 2868);
  assert.deepEqual(cfdMixed.breakdown, {
    valueMismatch: 1,
    compileFail: 1,
    timeout: 1,
    nosig: 0,
  });
  assert.deepEqual(cfdMixed.timeoutFiles, ['6__6_clang_O0_no_g.json']);

  assert.deepEqual(
    parseCfCmpOutput("100 ('raw ok', 'base ok', 'new ok')\n0\n"),
    { regressions: 0, pass: true },
  );
  assert.equal(parseCfCmpOutput("100 ('raw ok', 'base ok', 'new ok')\n3\n").pass, false);

  const heOk = parseHeCmpOutput("FIXED he/he-001-O0/cur.json\n120 ('PASS', 'PASS')\n");
  assert.equal(heOk.pass, true);
  assert.equal(heOk.fixed, 1);
  assert.equal(heOk.bothPass, 120);

  const heFail = parseHeCmpOutput("REGRESS he/he-002-O2/cur.json error: bad\n119 ('PASS', 'PASS')\n");
  assert.equal(heFail.pass, false);
  assert.equal(heFail.regressions, 1);
});

test('gate: classifyCfdRegressions separates TIMEOUT, VALUE_MISMATCH, COMPILE_FAIL, and NOSIG', () => {
  const tmpRoot = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-cfd-cls-test-'));
  try {
    const baseDir = path.join(tmpRoot, 'base');
    const curDir = path.join(tmpRoot, 'cur');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(curDir, { recursive: true });

    const okOuts = ['0|null|1\n', '0|null|2\n', '0|null|3\n', '0|null|4\n', '0|null|5\n'];
    fs.writeFileSync(
      path.join(baseDir, 'a_no_g.json'),
      JSON.stringify({
        '100': { name: 'same_fn', raw: { state: 'RAN', outs: okOuts }, ida: { state: 'RAN', outs: okOuts } },
        '200': { name: 'timeout_fn', raw: { state: 'RAN', outs: okOuts }, ida: { state: 'RAN', outs: okOuts } },
        '300': { name: 'mismatch_fn', raw: { state: 'RAN', outs: okOuts }, ida: { state: 'RAN', outs: okOuts } },
        '400': { name: 'compile_fail_fn', raw: { state: 'RAN', outs: okOuts }, ida: { state: 'RAN', outs: okOuts } },
        '500': { name: 'nosig_fn', raw: { state: 'RAN', outs: okOuts }, ida: { state: 'RAN', outs: okOuts } },
        '600': { name: 'raw_fail_fn', raw: { state: 'COMPILE_FAIL' }, ida: { state: 'COMPILE_FAIL' } },
      }),
    );
    fs.writeFileSync(
      path.join(curDir, 'a_no_g.json'),
      JSON.stringify({
        '100': { name: 'same_fn', ida: { state: 'RAN', outs: okOuts } },
        '200': { name: 'timeout_fn', ida: { state: 'RAN', outs: ['0|null|1\n', 'TIMEOUT', '0|null|3\n', '0|null|4\n', '0|null|5\n'] } },
        '300': { name: 'mismatch_fn', ida: { state: 'RAN', outs: ['0|null|1\n', '0|null|999\n', 'TIMEOUT', '0|null|4\n', '0|null|5\n'] } },
        '400': { name: 'compile_fail_fn', ida: { state: 'COMPILE_FAIL' } },
        '500': { name: 'nosig_fn', ida: { state: 'NOSIG' } },
        '600': { name: 'raw_fail_fn', ida: { state: 'COMPILE_FAIL' } },
      }),
    );

    const cls = classifyCfdRegressions(baseDir, curDir);
    assert.equal(cls.pass, false);
    assert.equal(cls.rawNotRan, 1);
    assert.equal(cls.baseSameNewSame, 1);
    assert.deepEqual(cls.counts, {
      total: 4,
      timeout: 1,
      valueMismatch: 1,
      compileFail: 1,
      nosig: 1,
      other: 0,
    });
    assert.deepEqual(cls.timeoutFiles, ['a_no_g.json']);
    assert.equal(cls.categories.timeout[0].name, 'timeout_fn');
    assert.equal(cls.categories.valueMismatch[0].name, 'mismatch_fn');
    assert.equal(cls.categories.compileFail[0].name, 'compile_fail_fn');
    assert.equal(cls.categories.nosig[0].name, 'nosig_fn');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('gate: retryCfdTimeoutFiles retries each timed-out file strictly 1-parallel with ulimit -c 0', async () => {
  let active = 0;
  let peak = 0;
  const calls = [];
  const res = await retryCfdTimeoutFiles({
    timeoutFiles: ['b_no_g.json', 'a_no_g.json', 'a_no_g.json'],
    dumpsDir: '/dumps',
    cfdCurDir: '/out/cfd-cur',
    curCheckoutDir: '/repo',
    runner: async (cmd, args, opts) => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 5));
      calls.push({ cmd, args, hexr: opts.env.HEXR });
      active--;
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(peak, 1, 'timeout retry must run strictly 1-parallel');
  assert.deepEqual(res.retriedFiles, ['a_no_g.json', 'b_no_g.json']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, '/bin/sh');
  assert.match(calls[0].args[1], /ulimit -c 0/);
  assert.equal(calls[0].args[calls[0].args.length - 4], '0');
  assert.equal(calls[0].args[calls[0].args.length - 3], '1');
  assert.equal(calls[0].args[calls[0].args.length - 2], 'a_no_g.json');
  assert.equal(calls[0].args[calls[0].args.length - 1], 'noraw');
  assert.equal(calls[0].hexr, '/repo');
});

test('gate: evaluateIdaMetric and evaluateIdaMetrics verify all 4 IDA targets with BEAT/GAP verdicts', () => {
  assert.equal(evaluateIdaMetric('Lines', 180, 180).pass, true);
  assert.equal(evaluateIdaMetric('Lines', 180, 180).verdict, 'BEAT');
  assert.equal(evaluateIdaMetric('Lines', 181, 180).pass, false);
  assert.equal(evaluateIdaMetric('Lines', 181, 180).verdict, 'GAP');
  assert.equal(evaluateIdaMetric('Casts', 9, 10).pass, true);
  assert.equal(evaluateIdaMetric('Casts', 11, 10).pass, false);
  assert.equal(evaluateIdaMetric('Strings', 5, 5).pass, true);
  assert.equal(evaluateIdaMetric('Strings', 4, 5).pass, false);
  assert.equal(evaluateIdaMetric('PtrParams', 6, 5).pass, true);
  assert.equal(evaluateIdaMetric('PtrParams', 4, 5).pass, false);

  const allPass = evaluateIdaMetrics({
    Lines: { hex: 170, ida: 180 },
    Casts: { hex: 10, ida: 10 },
    Strings: { hex: 6, ida: 5 },
    PtrParams: { hex: 5, ida: 5 },
  });
  assert.equal(allPass.pass, true);
  assert.equal(allPass.verdict, 'BEAT');
  assert.equal(allPass.passed, 4);
  assert.deepEqual(allPass.failedMetrics, []);

  const partial = evaluateIdaMetrics({
    Lines: { hex: 190, ida: 180 },
    Casts: { hex: 12, ida: 10 },
    Strings: { hex: 5, ida: 5 },
    PtrParams: { hex: 5, ida: 5 },
  });
  assert.equal(partial.pass, false);
  assert.equal(partial.verdict, 'GAP');
  assert.equal(partial.passed, 2);
  assert.deepEqual(partial.failedMetrics, ['Lines', 'Casts']);
});

test('gate: wrapWithNoCoreDump enforces ulimit -c 0 in spawned subprocesses', () => {
  const wrapped = wrapWithNoCoreDump('/bin/sh', ['-c', 'ulimit -c']);
  assert.equal(wrapped.cmd, '/bin/sh');
  assert.match(wrapped.args[1], /ulimit -c 0/);

  const res = spawnSync(wrapped.cmd, wrapped.args, { encoding: 'utf8' });
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
  assert.equal(res.stdout.trim(), '0');
});

test('gate: runShardsBounded caps concurrency at 4 even when shards > 4', async () => {
  let active = 0;
  let peak = 0;
  const seen = [];
  const results = await runShardsBounded(
    12,
    DEFAULT_MEANING_CONCURRENCY,
    (i, n) => ({ cmd: 'mock', args: [String(i), String(n)] }),
    async (_cmd, args) => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 5));
      seen.push(Number(args[0]));
      active--;
      return { status: 0, stdout: args[0], stderr: '' };
    },
  );
  assert.equal(results.length, 12);
  assert.ok(peak <= 4, `peak concurrency ${peak} must not exceed 4`);
  assert.equal(peak, 4, `expected full 4-way concurrency, got ${peak}`);
  assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i));
});

test('gate: evaluateOverallGate, IDA achievement dashboard table, formatGateMarkdown, parseGateArgs', () => {
  const args = parseGateArgs([
    '--dumps', '/d',
    '--base', '/b',
    '--base-label', '906a65d',
    '--he', '/h',
    '--out', '/o',
    '--meaning',
    '--shards', '8',
    '--meaning-jobs', '12',
    '--budget', '1.8',
  ]);
  assert.equal(args.meaning, true);
  assert.equal(args.baseLabel, '906a65d');
  assert.equal(args.shards, 8);
  assert.equal(args.meaningJobs, 4, 'meaningJobs must be safely capped at 4');
  assert.equal(args.budget, 1.8);

  const filteredArgs = parseGateArgs(['--dumps', '/d', '--filter', '_O2_']);
  assert.deepEqual(filteredArgs.opts, ['O2']);

  const overallPass = evaluateOverallGate([
    { name: 'lint', status: 'PASS', detail: 'ok' },
    { name: 'meaning', status: 'SKIP', detail: 'skipped' },
  ]);
  assert.equal(overallPass.pass, true);
  assert.equal(overallPass.passed, 1);
  assert.equal(overallPass.skipped, 1);

  const overallFail = evaluateOverallGate([
    { name: 'lint', status: 'PASS', detail: 'ok' },
    { name: 'timing', status: 'FAIL', detail: '2.5x' },
  ]);
  assert.equal(overallFail.pass, false);
  assert.equal(overallFail.failed, 1);

  const metricsTable = formatMetricsComparisonTable([
    {
      opt: 'O2',
      base: { functions: 10, missing: [], metrics: { Lines: { hex: 200, ida: 180 }, Casts: { hex: 20, ida: 10 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 4, ida: 5 } } },
      current: { functions: 10, missing: [], metrics: { Lines: { hex: 190, ida: 180 }, Casts: { hex: 18, ida: 10 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 5, ida: 5 } } },
    },
    {
      opt: 'O0',
      base: { functions: 10, missing: [], metrics: { Lines: { hex: 220, ida: 200 }, Casts: { hex: 15, ida: 10 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 5, ida: 5 } } },
      current: { functions: 10, missing: [], metrics: { Lines: { hex: 195, ida: 200 }, Casts: { hex: 9, ida: 10 }, Strings: { hex: 6, ida: 5 }, PtrParams: { hex: 5, ida: 5 } } },
    },
  ]);
  assert.equal(DEFAULT_BASE_LABEL, '906a65d');
  assert.match(metricsTable, /### IDA Achievement Dashboard \(Base `906a65d` vs Current vs IDA Pro 9\.1\)/);
  assert.match(metricsTable, /\| Opt \| Fns \| Metric \| Target \| Base \(`906a65d`\) \| Current \| vs Base \| IDA \| vs IDA \| IDA Verdict \|/);
  assert.match(metricsTable, /\| \*\*O2\*\* \| 10 \| Lines \| <= IDA \| 200 \| 190 \| -10 \(-5\.0%\) \| 180 \| \+10 \| \*\*GAP\*\* \|/);
  assert.match(metricsTable, /\| \*\*O0\*\* \| 10 \| Lines \| <= IDA \| 220 \| 195 \| -25 \(-11\.4%\) \| 200 \| -5 \| \*\*BEAT\*\* \|/);
  assert.match(metricsTable, /\*\*IDA Achievement Summary\*\*: O2 \*\*GAP\*\* \(2\/4 BEAT; gap: Lines, Casts\) \| O0 \*\*BEAT\*\* \(4\/4 BEAT\) \| Total \*\*6\/8 BEAT\*\*/);

  const gateMd = formatGateMarkdown({
    overall: overallPass,
    baseLabel: '906a65d',
    checks: [{ name: 'npm run lint', status: 'PASS', detail: 'ok' }],
    metrics: [],
    timing: null,
    meaning: [
      {
        name: 'cf-diff (_no_g)',
        status: 'PASS',
        regressions: 0,
        breakdown: {
          valueMismatch: 0,
          compileFail: 0,
          timeout: 0,
          nosig: 0,
          other: 0,
          retriedTimeoutFiles: ['6__6_clang_O0_no_g.json'],
          initialTimeouts: 1,
          resolvedTimeouts: 1,
        },
        detail: 'base-same/new-same=2868, regressions=0 (value-mismatch=0, compile-fail=0, timeout=0; retried 1 timeout file(s) @1-parallel -> 1 resolved)',
      },
      { name: 'cf-compile', status: 'PASS', regressions: 0, detail: 'regressions=0' },
    ],
  });
  assert.match(gateMd, /IDA-View Validation Gate: \*\*PASS\*\*/);
  assert.match(gateMd, /ulimit -c 0/);
  assert.match(gateMd, /#### cf-diff Regression Breakdown/);
  assert.match(gateMd, /\| Value Mismatch \| 0 \|/);
  assert.match(gateMd, /\| Compile Fail \| 0 \|/);
  assert.match(gateMd, /\| QEMU Timeout \| 0 \| 1-parallel retried 1 file\(s\): 1 initial -> 1 resolved, 0 remaining \|/);
  assert.match(gateMd, /cf-compile/);
});

test('timing CLI: end-to-end measurement with --filter _O2_ measures only O2, warms up, and checks budget', () => {
  const workDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-metrics-test-'));
  try {
    const sampleDump = {
      symAt: {},
      functions: [
        {
          address: 4096,
          name: 'add_two',
          strings: {},
          lines: [
            { kind: 'sig', indent: 0, text: 'uint64 add_two(uint64 a1, uint64 a2)' },
            { kind: 'ctrl', indent: 0, text: '{' },
            { kind: 'stmt', indent: 1, text: 'uint64 x0 = a1;' },
            { kind: 'stmt', indent: 1, text: 'uint64 x1 = a2;' },
            { kind: 'stmt', indent: 1, text: 'return x0 + x1;' },
            { kind: 'ctrl', indent: 0, text: '}' },
          ],
        },
        {
          address: 4160,
          name: 'load_val',
          strings: {},
          lines: [
            { kind: 'sig', indent: 0, text: 'uint64 load_val(uint64 a1)' },
            { kind: 'ctrl', indent: 0, text: '{' },
            { kind: 'stmt', indent: 1, text: 'uint64 x0 = a1;' },
            { kind: 'stmt', indent: 1, text: 'if (x0 == 0) return 0;' },
            { kind: 'stmt', indent: 1, text: 'return *(uint32_t *)(uintptr_t)x0;' },
            { kind: 'ctrl', indent: 0, text: '}' },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(workDir, '1__1_clang_O2_no_g.json'), JSON.stringify(sampleDump));
    fs.writeFileSync(path.join(workDir, '1__1_clang_O0_no_g.json'), JSON.stringify(sampleDump));

    assert.deepEqual(listDumpFiles(workDir, 'O2', '_O2_'), ['1__1_clang_O2_no_g.json']);
    assert.deepEqual(listDumpFiles(workDir, 'O0', '_O0_'), ['1__1_clang_O0_no_g.json']);

    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/timing.mjs');
    const okRun = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--filter', '_O2_', '--budget', '5.0', '--top', '2', '--warmup', '1', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, `expected exit 0, got ${okRun.status}: ${okRun.stderr}`);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.pass, true);
    assert.equal(parsed.results.length, 1, '--filter _O2_ must measure only O2');
    assert.equal(parsed.results[0].opt, 'O2');
    assert.equal(parsed.results[0].current.count, 2);
    assert.equal(parsed.results[0].baseWarmupCount, 2);
    assert.equal(parsed.results[0].currentWarmupCount, 2);
    assert.equal(parsed.results[0].slowest.length, 2);

    const failRun = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--filter', '_O2_', '--budget', '0.0001', '--top', '2', '--warmup', '1', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(failRun.status, 1, 'impossible budget must exit 1');
    const parsedFail = JSON.parse(failRun.stdout);
    assert.equal(parsedFail.pass, false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('gate: exact IDA gap calculation and checkmarks for Lines, Casts, Strings, PtrParams', () => {
  assert.deepEqual(IDA_METRIC_KEYS, ['Lines', 'Casts', 'Strings', 'PtrParams']);
  assert.equal(DEFAULT_TIMING_BUDGET, 2.0);
  assert.equal(formatIdaGap(190, 180), '+10 (+5.6%)');
  assert.equal(formatIdaGap(170, 180), '-10 (-5.6%)');
  assert.equal(formatIdaGap(180, 180), '0 (0.0%)');
  assert.equal(formatIdaGap(5, 0), '+5');
  assert.equal(formatIdaGap(NaN, 10), 'N/A');

  const linesGap = evaluateIdaMetric('Lines', 190, 180);
  assert.equal(linesGap.pass, false);
  assert.equal(linesGap.delta, 10);
  assert.equal(linesGap.gap, 10);
  assert.equal(linesGap.formattedGap, '+10 (+5.6%)');
  assert.equal(linesGap.checkmark, '❌');

  const linesBeat = evaluateIdaMetric('Lines', 175, 180);
  assert.equal(linesBeat.pass, true);
  assert.equal(linesBeat.delta, -5);
  assert.equal(linesBeat.gap, 0);
  assert.equal(linesBeat.checkmark, '✅');

  const stringsGap = evaluateIdaMetric('Strings', 4, 5);
  assert.equal(stringsGap.pass, false);
  assert.equal(stringsGap.delta, -1);
  assert.equal(stringsGap.gap, 1);
  assert.equal(stringsGap.formattedGap, '-1 (-20.0%)');
  assert.equal(stringsGap.checkmark, '❌');

  const ptrBeat = evaluateIdaMetric('PtrParams', 7, 5);
  assert.equal(ptrBeat.pass, true);
  assert.equal(ptrBeat.delta, 2);
  assert.equal(ptrBeat.gap, 0);
  assert.equal(ptrBeat.formattedGap, '+2 (+40.0%)');
  assert.equal(ptrBeat.checkmark, '✅');

  const combined = evaluateIdaMetrics({
    Lines: { hex: 190, ida: 180 },
    Casts: { hex: 14, ida: 10 },
    Strings: { hex: 4, ida: 5 },
    PtrParams: { hex: 5, ida: 5 },
  });
  assert.equal(combined.pass, false);
  assert.equal(combined.checkmark, '❌');
  assert.deepEqual(combined.gaps, { Lines: 10, Casts: 4, Strings: 1, PtrParams: 0 });
});

test('gate: regression checks flag any regression in Lines, Casts, Strings, PtrParams, or timing > 2.00x', () => {
  const baseMetrics = {
    Lines: { hex: 1000, ida: 950 },
    Casts: { hex: 100, ida: 80 },
    Strings: { hex: 50, ida: 50 },
    PtrParams: { hex: 40, ida: 40 },
  };

  // Identical to base passes
  const same = evaluateMetricRegressions(baseMetrics, baseMetrics);
  assert.equal(same.pass, true);
  assert.equal(same.regressed, false);
  assert.equal(same.checkmark, '✅');
  assert.deepEqual(same.regressedMetrics, []);

  // Improvement passes
  const improved = evaluateMetricRegressions(baseMetrics, {
    Lines: { hex: 940, ida: 950 },
    Casts: { hex: 75, ida: 80 },
    Strings: { hex: 52, ida: 50 },
    PtrParams: { hex: 43, ida: 40 },
  });
  assert.equal(improved.pass, true);
  assert.equal(improved.regressed, false);

  // Individual regressions for each of the 4 metrics must be flagged
  assert.equal(evaluateMetricRegression('Lines', 1000, 1001).regressed, true);
  assert.equal(evaluateMetricRegression('Lines', 1000, 1001).checkmark, '❌');
  assert.equal(evaluateMetricRegression('Casts', 100, 101).regressed, true);
  assert.equal(evaluateMetricRegression('Strings', 50, 49).regressed, true);
  assert.equal(evaluateMetricRegression('PtrParams', 40, 39).regressed, true);

  for (const [metric, badVal] of [
    ['Lines', 1005],
    ['Casts', 102],
    ['Strings', 49],
    ['PtrParams', 38],
  ]) {
    const curMetrics = { ...baseMetrics, [metric]: { ...baseMetrics[metric], hex: badVal } };
    const check = evaluateMetricRegressions(baseMetrics, curMetrics);
    assert.equal(check.pass, false, `${metric} regression must fail`);
    assert.equal(check.regressed, true, `${metric} regression must set regressed=true`);
    assert.deepEqual(check.regressedMetrics, [metric]);

    const allCheck = evaluateAllMetricRegressions([
      { opt: 'O2', base: { functions: 10, metrics: baseMetrics }, current: { functions: 10, metrics: curMetrics } },
    ]);
    assert.equal(allCheck.pass, false, `evaluateAllMetricRegressions must fail on ${metric}`);
    assert.equal(allCheck.regressions[0].metric, metric);

    const gateAudit = evaluateGateRegressions({
      metrics: [{ opt: 'O2', base: { functions: 10, metrics: baseMetrics }, current: { functions: 10, metrics: curMetrics } }],
      timing: null,
    });
    assert.equal(gateAudit.pass, false, `evaluateGateRegressions must fail on ${metric} regression`);
    assert.ok(gateAudit.failures.some((f) => f.includes(`O2 ${metric} regressed`)));
  }

  // Timing budget checks (<= 2.00x passes, > 2.00x fails)
  const mkTiming = (o2Mean, o2P95, o0Mean = 1.1, o0P95 = 1.2) => ({
    pass: o2Mean <= 2.0 && o2P95 <= 2.0 && o0Mean <= 2.0 && o0P95 <= 2.0,
    budget: 2.0,
    results: [
      {
        opt: 'O2',
        current: { count: 20 },
        evaluation: { pass: o2Mean <= 2.0 && o2P95 <= 2.0, ratios: { mean: o2Mean, p95: o2P95 } },
      },
      {
        opt: 'O0',
        current: { count: 20 },
        evaluation: { pass: o0Mean <= 2.0 && o0P95 <= 2.0, ratios: { mean: o0Mean, p95: o0P95 } },
      },
    ],
  });

  const boundaryOk = evaluateTimingBudgetCheck(mkTiming(2.0, 2.0, 1.99, 2.0), 2.0);
  assert.equal(boundaryOk.pass, true);
  assert.equal(boundaryOk.checkmark, '✅');

  const meanFail = evaluateTimingBudgetCheck(mkTiming(2.01, 1.5), 2.0);
  assert.equal(meanFail.pass, false);
  assert.equal(meanFail.checkmark, '❌');
  assert.match(meanFail.failures[0], /O2 mean ratio 2\.01x > 2\.00x/);

  const p95Fail = evaluateTimingBudgetCheck(mkTiming(1.2, 1.3, 1.4, 2.15), 2.0);
  assert.equal(p95Fail.pass, false);
  assert.match(p95Fail.failures[0], /O0 p95 ratio 2\.15x > 2\.00x/);

  // Even if timingReport.pass were optimistically true, evaluateTimingBudgetCheck enforces > 2.00x
  const staleTiming = mkTiming(2.25, 1.1);
  staleTiming.pass = true;
  staleTiming.results[0].evaluation.pass = true;
  const gateTimingFail = evaluateGateRegressions({ metrics: [], timing: staleTiming, budget: 2.0 });
  assert.equal(gateTimingFail.pass, false);
  assert.match(gateTimingFail.failures[0], /O2 mean ratio 2\.25x > 2\.00x/);
});

test('gate: --summary-md arg parsing and formatSummaryMarkdown render Base vs Current vs IDA Pro 9.1 for O2 & O0', () => {
  const argsFlagOnly = parseGateArgs(['--dumps', '/d', '--summary-md', '--skip-lint']);
  assert.equal(argsFlagOnly.summaryMd, true);
  assert.equal(argsFlagOnly.summaryMdOut, '');
  assert.equal(argsFlagOnly.skipLint, true);

  const argsWithOut = parseGateArgs(['--from-json', '/tmp/s.json', '--summary-md', '/tmp/out.md']);
  assert.equal(argsWithOut.fromJson, '/tmp/s.json');
  assert.equal(argsWithOut.summaryMd, true);
  assert.equal(argsWithOut.summaryMdOut, '/tmp/out.md');

  const summary = {
    overall: { pass: true, passed: 4, failed: 0, skipped: 1 },
    baseLabel: '2436cd8',
    checks: [
      { name: 'npm run lint', status: 'PASS', detail: 'ok' },
      { name: 'metrics.py (O2 & O0)', status: 'PASS', detail: 'ok' },
      { name: 'timing.mjs (<=2.00x budget)', status: 'PASS', detail: 'ok' },
    ],
    metrics: [
      {
        opt: 'O2',
        base: {
          functions: 50,
          missing: [],
          metrics: { Lines: { hex: 200, ida: 180 }, Casts: { hex: 20, ida: 10 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 4, ida: 5 } },
        },
        current: {
          functions: 50,
          missing: [],
          metrics: { Lines: { hex: 190, ida: 180 }, Casts: { hex: 15, ida: 10 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 5, ida: 5 } },
        },
      },
      {
        opt: 'O0',
        base: {
          functions: 50,
          missing: [],
          metrics: { Lines: { hex: 220, ida: 200 }, Casts: { hex: 15, ida: 10 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 5, ida: 5 } },
        },
        current: {
          functions: 50,
          missing: [],
          metrics: { Lines: { hex: 195, ida: 200 }, Casts: { hex: 9, ida: 10 }, Strings: { hex: 6, ida: 5 }, PtrParams: { hex: 5, ida: 5 } },
        },
      },
    ],
    timing: {
      pass: true,
      budget: 2.0,
      results: [
        { opt: 'O2', current: { count: 50 }, evaluation: { pass: true, ratios: { mean: 1.25, p95: 1.4 } } },
        { opt: 'O0', current: { count: 50 }, evaluation: { pass: true, ratios: { mean: 1.1, p95: 1.35 } } },
      ],
    },
  };

  const md = formatSummaryMarkdown(summary);
  assert.match(md, /## IDA-View Validation Summary: ✅ \*\*PASS\*\*/);
  assert.match(md, /### Base \(`2436cd8`\) vs Current vs IDA Pro 9\.1/);
  assert.match(md, /\| Opt \| Fns \| Metric \| Target \| Base \(`2436cd8`\) \| Current \| vs Base \| IDA Pro 9\.1 \| IDA Gap \| Status \|/);
  assert.match(md, /\| \*\*O2\*\* \| 50 \| Lines \| <= IDA \| 200 \| 190 \| -10 \(-5\.0%\) \| 180 \| \+10 \(\+5\.6%\) \| ❌ GAP \|/);
  assert.match(md, /\| \*\*O0\*\* \| 50 \| Lines \| <= IDA \| 220 \| 195 \| -25 \(-11\.4%\) \| 200 \| -5 \(-2\.5%\) \| ✅ BEAT \|/);
  assert.match(md, /\*\*Exact IDA Gap Summary\*\* \(Total 6\/8 BEAT\):/);
  assert.match(md, /- \*\*Metric Regressions vs Base\*\*: ✅ None/);
  assert.match(md, /### Timing Budget \(<= 2\.00x\)/);
  assert.match(md, /\| \*\*O2\*\* \| 50 \| 1\.25x \| 1\.40x \| <= 2\.00x \| ✅ PASS \|/);
  assert.match(md, /\| \*\*O0\*\* \| 50 \| 1\.10x \| 1\.35x \| <= 2\.00x \| ✅ PASS \|/);

  // Also confirm formatMetricsComparisonTable includes Exact IDA Gaps
  const fullTable = formatMetricsComparisonTable(summary.metrics, { baseLabel: '2436cd8' });
  assert.match(fullTable, /\*\*Exact IDA Gaps\*\*:/);
  assert.match(fullTable, /- \*\*O2\*\*: Lines \+10 \(\+5\.6%\) ❌ \| Casts \+5 \(\+50\.0%\) ❌ \| Strings 0 \(0\.0%\) ✅ \| PtrParams 0 \(0\.0%\) ✅/);
});

test('gate CLI: --from-json --summary-md exits 0 on pass and exits 1 on metric or timing regression', () => {
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-gate-summary-test-'));
  try {
    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/gate.mjs');
    const makeSummary = (overrides = {}) => ({
      overall: { pass: true, passed: 2, failed: 0, skipped: 0 },
      baseLabel: '2436cd8',
      checks: [
        { name: 'metrics.py (O2 & O0)', status: 'PASS', detail: 'ok' },
        { name: 'timing.mjs (<=2.00x budget)', status: 'PASS', detail: 'ok' },
      ],
      metrics: [
        {
          opt: 'O2',
          base: { functions: 10, metrics: { Lines: { hex: 100, ida: 95 }, Casts: { hex: 10, ida: 8 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 4, ida: 4 } } },
          current: { functions: 10, metrics: { Lines: { hex: 95, ida: 95 }, Casts: { hex: 8, ida: 8 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 4, ida: 4 } } },
        },
        {
          opt: 'O0',
          base: { functions: 10, metrics: { Lines: { hex: 120, ida: 110 }, Casts: { hex: 12, ida: 10 }, Strings: { hex: 6, ida: 6 }, PtrParams: { hex: 5, ida: 5 } } },
          current: { functions: 10, metrics: { Lines: { hex: 110, ida: 110 }, Casts: { hex: 10, ida: 10 }, Strings: { hex: 6, ida: 6 }, PtrParams: { hex: 5, ida: 5 } } },
        },
      ],
      timing: {
        pass: true,
        budget: 2.0,
        results: [
          { opt: 'O2', current: { count: 10 }, evaluation: { pass: true, ratios: { mean: 1.15, p95: 1.3 } } },
          { opt: 'O0', current: { count: 10 }, evaluation: { pass: true, ratios: { mean: 1.05, p95: 1.2 } } },
        ],
      },
      ...overrides,
    });

    // 1. Passing summary
    const passJson = path.join(tmpDir, 'pass.json');
    const passMdOut = path.join(tmpDir, 'pass-summary.md');
    fs.writeFileSync(passJson, JSON.stringify(makeSummary()));
    const passRun = spawnSync(process.execPath, [script, '--from-json', passJson, '--summary-md', passMdOut], { encoding: 'utf8' });
    assert.equal(passRun.status, 0, `expected exit 0, got ${passRun.status}: ${passRun.stderr}`);
    assert.match(passRun.stdout, /## IDA-View Validation Summary: ✅ \*\*PASS\*\*/);
    assert.match(passRun.stdout, /### Base \(`2436cd8`\) vs Current vs IDA Pro 9\.1/);
    assert.equal(fs.readFileSync(passMdOut, 'utf8').trim(), passRun.stdout.trim());

    // 2. Regression in each metric (Lines, Casts, Strings, PtrParams) and timing > 2.00x exits 1
    const cases = [
      { name: 'Lines', mutate: (s) => { s.metrics[0].current.metrics.Lines.hex = 105; }, expected: /O2 Lines \(100 -> 105, \+5\)/ },
      { name: 'Casts', mutate: (s) => { s.metrics[0].current.metrics.Casts.hex = 11; }, expected: /O2 Casts \(10 -> 11, \+1\)/ },
      { name: 'Strings', mutate: (s) => { s.metrics[1].current.metrics.Strings.hex = 5; }, expected: /O0 Strings \(6 -> 5, -1\)/ },
      { name: 'PtrParams', mutate: (s) => { s.metrics[1].current.metrics.PtrParams.hex = 4; }, expected: /O0 PtrParams \(5 -> 4, -1\)/ },
      { name: 'Timing', mutate: (s) => { s.timing.results[0].evaluation.ratios.p95 = 2.15; }, expected: /O2 p95 ratio 2\.15x > 2\.00x/ },
    ];
    for (const c of cases) {
      const s = makeSummary();
      c.mutate(s);
      const p = path.join(tmpDir, `fail-${c.name}.json`);
      fs.writeFileSync(p, JSON.stringify(s));
      const r = spawnSync(process.execPath, [script, '--from-json', p, '--summary-md'], { encoding: 'utf8' });
      assert.equal(r.status, 1, `${c.name} regression must exit 1`);
      assert.match(r.stdout, /## IDA-View Validation Summary: ❌ \*\*FAIL\*\*/);
      assert.match(r.stdout, c.expected);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gate: evaluateIdaPassCount and formatIdaPassCountLine report X/8 IDA targets beaten and exact remaining deltas', () => {
  const partialMetrics = [
    {
      opt: 'O2',
      current: {
        functions: 50,
        metrics: {
          Lines: { hex: 190, ida: 180 },
          Casts: { hex: 15, ida: 10 },
          Strings: { hex: 4, ida: 5 },
          PtrParams: { hex: 5, ida: 5 },
        },
      },
    },
    {
      opt: 'O0',
      current: {
        functions: 50,
        metrics: {
          Lines: { hex: 195, ida: 200 },
          Casts: { hex: 9, ida: 10 },
          Strings: { hex: 6, ida: 5 },
          PtrParams: { hex: 5, ida: 5 },
        },
      },
    },
  ];

  const partial = evaluateIdaPassCount(partialMetrics);
  assert.equal(partial.beaten, 5);
  assert.equal(partial.total, 8);
  assert.equal(partial.allBeaten, false);
  assert.equal(partial.summaryLabel, '5/8 IDA targets beaten');
  assert.equal(partial.remaining.length, 3);
  assert.deepEqual(
    partial.remaining.map((r) => ({ opt: r.opt, metric: r.metric, delta: r.delta, remaining: r.remaining })),
    [
      { opt: 'O2', metric: 'Lines', delta: 10, remaining: 10 },
      { opt: 'O2', metric: 'Casts', delta: 5, remaining: 5 },
      { opt: 'O2', metric: 'Strings', delta: -1, remaining: 1 },
    ],
  );

  const partialLine = formatIdaPassCountLine(partialMetrics);
  assert.equal(
    partialLine,
    '5/8 IDA targets beaten | O2: Lines +10 (GAP), Casts +5 (GAP), Strings -1 (GAP), PtrParams 0 (BEAT) | O0: Lines -5 (BEAT), Casts -1 (BEAT), Strings +1 (BEAT), PtrParams 0 (BEAT)',
  );

  const allBeatenMetrics = [
    {
      opt: 'O2',
      current: {
        functions: 50,
        metrics: {
          Lines: { hex: 170, ida: 180 },
          Casts: { hex: 8, ida: 10 },
          Strings: { hex: 6, ida: 5 },
          PtrParams: { hex: 6, ida: 5 },
        },
      },
    },
    {
      opt: 'O0',
      current: {
        functions: 50,
        metrics: {
          Lines: { hex: 195, ida: 200 },
          Casts: { hex: 9, ida: 10 },
          Strings: { hex: 6, ida: 5 },
          PtrParams: { hex: 5, ida: 5 },
        },
      },
    },
  ];
  const allBeaten = evaluateIdaPassCount(allBeatenMetrics);
  assert.equal(allBeaten.beaten, 8);
  assert.equal(allBeaten.total, 8);
  assert.equal(allBeaten.allBeaten, true);
  assert.deepEqual(allBeaten.remaining, []);
  assert.match(formatIdaPassCountLine(allBeatenMetrics), /^8\/8 IDA targets beaten \| O2: Lines -10 \(BEAT\), Casts -2 \(BEAT\), Strings \+1 \(BEAT\), PtrParams \+1 \(BEAT\) \| O0: Lines -5 \(BEAT\), Casts -1 \(BEAT\), Strings \+1 \(BEAT\), PtrParams 0 \(BEAT\)$/);

  assert.equal(formatIdaPassCountLine([]), '0/0 IDA targets beaten (no metrics available)');

  const tableMd = formatMetricsComparisonTable(partialMetrics);
  assert.match(tableMd, /\*\*IDA Pass Count\*\*: 5\/8 IDA targets beaten/);

  const summaryMd = formatSummaryMarkdown({
    overall: { pass: true, passed: 1, failed: 0, skipped: 0 },
    metrics: partialMetrics.map((m) => ({ ...m, base: m.current })),
    checks: [],
  });
  assert.match(summaryMd, /\*\*IDA Pass Count\*\*: 5\/8 IDA targets beaten/);
});

test('gate: parseGateArgs parses --ida-pass-count and --reexec-check flags', () => {
  const defaults = parseGateArgs([]);
  assert.equal(defaults.idaPassCount, false);
  assert.equal(defaults.reexecCheck, false);

  const enabled = parseGateArgs(['--ida-pass-count', '--reexec-check']);
  assert.equal(enabled.idaPassCount, true);
  assert.equal(enabled.reexecCheck, true);
});

test('gate CLI: --from-json --ida-pass-count prints X/8 summary line and respects regression exit codes', () => {
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-pass-count-test-'));
  try {
    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/gate.mjs');
    const summaryObj = {
      overall: { pass: true, passed: 2, failed: 0, skipped: 0 },
      baseLabel: '955650e',
      checks: [{ name: 'metrics.py (O2 & O0)', status: 'PASS', detail: 'ok' }],
      metrics: [
        {
          opt: 'O2',
          base: { functions: 10, metrics: { Lines: { hex: 110, ida: 95 }, Casts: { hex: 12, ida: 8 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 4, ida: 4 } } },
          current: { functions: 10, metrics: { Lines: { hex: 100, ida: 95 }, Casts: { hex: 8, ida: 8 }, Strings: { hex: 5, ida: 5 }, PtrParams: { hex: 4, ida: 4 } } },
        },
        {
          opt: 'O0',
          base: { functions: 10, metrics: { Lines: { hex: 120, ida: 110 }, Casts: { hex: 12, ida: 10 }, Strings: { hex: 6, ida: 6 }, PtrParams: { hex: 5, ida: 5 } } },
          current: { functions: 10, metrics: { Lines: { hex: 108, ida: 110 }, Casts: { hex: 9, ida: 10 }, Strings: { hex: 6, ida: 6 }, PtrParams: { hex: 5, ida: 5 } } },
        },
      ],
    };
    const jsonPath = path.join(tmpDir, 'summary.json');
    fs.writeFileSync(jsonPath, JSON.stringify(summaryObj));

    const res = spawnSync(process.execPath, [script, '--from-json', jsonPath, '--ida-pass-count'], { encoding: 'utf8' });
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    assert.equal(
      res.stdout.trim(),
      '7/8 IDA targets beaten | O2: Lines +5 (GAP), Casts 0 (BEAT), Strings 0 (BEAT), PtrParams 0 (BEAT) | O0: Lines -2 (BEAT), Casts -1 (BEAT), Strings 0 (BEAT), PtrParams 0 (BEAT)',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gate: discoverReexecTestFiles and runReexecCheck verify liftReexecutable tests', () => {
  const discovered = discoverReexecTestFiles();
  assert.ok(discovered.includes('tests/decompiler/ida-style.test.mjs'));
  assert.ok(discovered.includes('tests/decompiler/ida-meaning-audit.test.mjs'));
  assert.ok(discovered.includes('tests/decompiler/ida-integration.test.mjs'));
  assert.ok(!discovered.includes('tests/decompiler/ida-metrics.test.mjs'));

  // Mocked PASS run
  const calls = [];
  const passRes = runReexecCheck({
    runner: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: '# tests 150\n# pass 9\n# fail 0\n# skipped 141\n', stderr: '' };
    },
  });
  assert.equal(passRes.status, 'PASS');
  assert.equal(passRes.pass, 9);
  assert.equal(passRes.fail, 0);
  assert.match(passRes.detail, new RegExp(`^${discovered.length} files, pass=9, fail=0, skipped=141$`));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], '--test');
  assert.equal(calls[0].args[1], `--test-name-pattern=${REEXEC_TEST_NAME_PATTERN}`);

  // Mocked FAIL when a liftReexecutable test fails
  const failRes = runReexecCheck({
    runner: () => ({ status: 1, stdout: '# tests 150\n# pass 8\n# fail 1\n# skipped 141\n', stderr: '' }),
  });
  assert.equal(failRes.status, 'FAIL');
  assert.equal(failRes.fail, 1);

  // Mocked FAIL when 0 tests matched the pattern
  const zeroRes = runReexecCheck({
    runner: () => ({ status: 0, stdout: '# tests 150\n# pass 0\n# fail 0\n# skipped 150\n', stderr: '' }),
  });
  assert.equal(zeroRes.status, 'FAIL');
  assert.match(zeroRes.detail, /0 liftReexecutable tests matched/);

  // Empty directory fails cleanly
  const emptyDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-reexec-empty-'));
  try {
    const emptyRes = runReexecCheck({ testDir: emptyDir, rootDir: emptyDir });
    assert.equal(emptyRes.status, 'FAIL');
    assert.match(emptyRes.detail, /no liftReexecutable test files found/);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('gate CLI: --reexec-check runs real liftReexecutable tests end-to-end and passes', () => {
  const outDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-reexec-cli-'));
  try {
    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/gate.mjs');
    const res = spawnSync(
      process.execPath,
      [script, '--skip-lint', '--skip-tests', '--skip-metrics', '--skip-timing', '--reexec-check', '--out', outDir],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}\n${res.stdout}`);
    assert.match(res.stdout, /reexec check \(liftReexecutable\) \| \*\*PASS\*\*/);
    const saved = JSON.parse(fs.readFileSync(path.join(outDir, 'gate-summary.json'), 'utf8'));
    assert.equal(saved.overall.pass, true);
    const reexecStep = saved.checks.find((c) => c.name === 'reexec check (liftReexecutable)');
    assert.ok(reexecStep, 'reexec check step must be recorded in gate-summary.json');
    assert.equal(reexecStep.status, 'PASS');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('timing: summarizeLargeFunctionWorstRatio and extended formatTimingMarkdown report peak heap and large-fn worst ratio', () => {
  const baseRecs = [
    { file: 'a.json', address: '0x10', name: 'small_fn', lines: 20, ms: 1.0 },
    { file: 'a.json', address: '0x20', name: 'large_a', lines: 120, ms: 4.0 },
    { file: 'a.json', address: '0x30', name: 'large_b', lines: 300, ms: 10.0 },
  ];
  const curRecs = [
    { file: 'a.json', address: '0x10', name: 'small_fn', lines: 20, ms: 9.0 },
    { file: 'a.json', address: '0x20', name: 'large_a', lines: 120, ms: 7.0 },
    { file: 'a.json', address: '0x30', name: 'large_b', lines: 300, ms: 12.0 },
  ];

  const summary = summarizeLargeFunctionWorstRatio(curRecs, baseRecs, DEFAULT_LARGE_FN_LINES);
  assert.equal(summary.minLines, 100);
  assert.equal(summary.count, 2);
  assert.ok(Math.abs(summary.worstRatio - 1.75) < 1e-9);
  assert.equal(summary.worstFunction.name, 'large_a');
  assert.equal(summary.worstFunction.lines, 120);

  const empty = summarizeLargeFunctionWorstRatio(curRecs, baseRecs, 500);
  assert.equal(empty.count, 0);
  assert.equal(empty.worstRatio, null);
  assert.equal(empty.worstFunction, null);

  const args = parseTimingArgs(['--dumps', '/d', '--large-fn-lines', '150']);
  assert.equal(args.largeFnLines, 150);

  const md = formatTimingMarkdown({
    pass: true,
    budget: 2.0,
    warmup: 1,
    warmupFns: 10,
    dumpsDir: '/d',
    baseDir: '/b',
    currentDir: '/c',
    results: [
      {
        opt: 'O2',
        fileCount: 1,
        basePeakHeapMb: 80.5,
        currentPeakHeapMb: 92.25,
        peakHeapRatio: 92.25 / 80.5,
        base: { count: 3, totalMs: 15, meanMs: 5, p50Ms: 4, p95Ms: 10, p99Ms: 10, maxMs: 10 },
        current: { count: 3, totalMs: 28, meanMs: 9.333, p50Ms: 9, p95Ms: 12, p99Ms: 12, maxMs: 12 },
        evaluation: { pass: true, ratios: { mean: 1.87, p50: 2.25, p95: 1.2, p99: 1.2, max: 1.2, total: 1.87 } },
        largeFunctions: summary,
        slowest: [{ rank: 1, name: 'large_b', address: '0x30', file: 'a.json', lines: 300, baseMs: 10, curMs: 12, ratio: 1.2 }],
      },
    ],
  });
  assert.match(md, /Peak Heap & Large-Function Worst Ratio Summary \(>= 100 lines\)/);
  assert.match(md, /\| O2 \| 80\.50 \| 92\.25 \| 1\.15x \| 2 \| 1\.75x \| 1\.75x \| `large_a`/);
});

test('memory-bench: computeMemorySummary, evaluateMemoryBudget, topLargeFunctions, parseMemoryArgs, and formatMemoryMarkdown', () => {
  const MB = 1024 * 1024;
  const KB = 1024;
  assert.equal(bytesToKb(2048), 2);
  assert.equal(bytesToMb(2 * MB), 2);

  const emptySummary = computeMemorySummary([]);
  assert.equal(emptySummary.count, 0);
  assert.equal(emptySummary.peakRssMb, 0);
  assert.equal(emptySummary.totalAllocMb, 0);
  assert.equal(emptySummary.meanHeapDeltaKb, 0);

  const baseRecords = [
    { file: 'a.json', address: '0x10', name: 'small', lines: 20, ms: 1.0, heapDeltaBytes: 10 * KB, rssBytes: 100 * MB, heapUsedBytes: 50 * MB },
    { file: 'a.json', address: '0x20', name: 'huge', lines: 400, ms: 8.0, heapDeltaBytes: 200 * KB, rssBytes: 120 * MB, heapUsedBytes: 60 * MB },
    { file: 'b.json', address: '0x30', name: 'mid', lines: 150, ms: 3.0, heapDeltaBytes: 90 * KB, rssBytes: 110 * MB, heapUsedBytes: 55 * MB },
  ];
  const curRecords = [
    { file: 'a.json', address: '0x10', name: 'small', lines: 20, ms: 1.2, heapDeltaBytes: 12 * KB, rssBytes: 105 * MB, heapUsedBytes: 52 * MB },
    { file: 'a.json', address: '0x20', name: 'huge', lines: 400, ms: 9.6, heapDeltaBytes: 240 * KB, rssBytes: 132 * MB, heapUsedBytes: 66 * MB },
    { file: 'b.json', address: '0x30', name: 'mid', lines: 150, ms: 3.3, heapDeltaBytes: 108 * KB, rssBytes: 118 * MB, heapUsedBytes: 58 * MB },
  ];

  const baseSum = computeMemorySummary(baseRecords, { peakRssBytes: 120 * MB, peakHeapUsedBytes: 60 * MB });
  const curSum = computeMemorySummary(curRecords, { peakRssBytes: 132 * MB, peakHeapUsedBytes: 66 * MB });

  assert.equal(baseSum.count, 3);
  assert.equal(baseSum.peakRssMb, 120);
  assert.equal(baseSum.peakHeapUsedMb, 60);
  assert.equal(baseSum.meanHeapDeltaKb, 100);
  assert.equal(curSum.peakRssMb, 132);
  assert.equal(curSum.peakHeapUsedMb, 66);
  assert.equal(curSum.meanHeapDeltaKb, 120);

  const okEval = evaluateMemoryBudget(baseSum, curSum, DEFAULT_MEMORY_BUDGETS);
  assert.equal(okEval.pass, true);
  assert.equal(okEval.reason, 'within_budget');
  assert.ok(Math.abs(okEval.ratios.peakRss - 1.1) < 1e-9);
  assert.ok(Math.abs(okEval.ratios.peakHeapUsed - 1.1) < 1e-9);
  assert.ok(Math.abs(okEval.ratios.totalAlloc - 1.2) < 1e-9);

  const rssOver = evaluateMemoryBudget(baseSum, curSum, { maxRssMb: 128, maxHeapMb: 256, maxRatio: 1.5 });
  assert.equal(rssOver.pass, false);
  assert.match(rssOver.reason, /peak RSS 132\.0 MB > 128\.0 MB/);

  const heapOver = evaluateMemoryBudget(baseSum, curSum, { maxRssMb: 512, maxHeapMb: 64, maxRatio: 1.5 });
  assert.equal(heapOver.pass, false);
  assert.match(heapOver.reason, /peak HeapUsed 66\.0 MB > 64\.0 MB/);

  const ratioOver = evaluateMemoryBudget(baseSum, curSum, { maxRssMb: 512, maxHeapMb: 256, maxRatio: 1.05 });
  assert.equal(ratioOver.pass, false);
  assert.match(ratioOver.reason, /peak RSS ratio 1\.10x > 1\.05x/);

  const emptyEval = evaluateMemoryBudget(emptySummary, curSum, DEFAULT_MEMORY_BUDGETS);
  assert.equal(emptyEval.pass, false);
  assert.equal(emptyEval.reason, 'no_functions_measured');

  const top2 = topLargeFunctions(curRecords, baseRecords, 2);
  assert.equal(top2.length, 2);
  assert.equal(top2[0].name, 'huge');
  assert.equal(top2[0].lines, 400);
  assert.ok(Math.abs(top2[0].heapRatio - 1.2) < 1e-9);
  assert.ok(Math.abs(top2[0].msRatio - 1.2) < 1e-9);
  assert.equal(top2[1].name, 'mid');
  assert.equal(top2[1].lines, 150);

  const parsed = parseMemoryArgs([
    '--dumps', '/d',
    '--base', '/b',
    '--opts', 'O2,O0',
    '--top', '5',
    '--rss-budget-mb', '400',
    '--heap-budget-mb', '200',
    '--ratio-budget', '1.25',
    '--out', '/tmp/m.json',
    '--md-out', '/tmp/m.md',
    '--json',
  ]);
  assert.equal(parsed.dumpsDir, '/d');
  assert.equal(parsed.baseDir, '/b');
  assert.deepEqual(parsed.opts, ['O2', 'O0']);
  assert.equal(parsed.top, 5);
  assert.equal(parsed.rssBudgetMb, 400);
  assert.equal(parsed.heapBudgetMb, 200);
  assert.equal(parsed.ratioBudget, 1.25);
  assert.equal(parsed.outFile, '/tmp/m.json');
  assert.equal(parsed.mdOutFile, '/tmp/m.md');
  assert.equal(parsed.json, true);

  const md = formatMemoryMarkdown({
    pass: true,
    budgets: DEFAULT_MEMORY_BUDGETS,
    warmup: 1,
    warmupFns: 10,
    filter: '_O2_',
    dumpsDir: '/d',
    baseDir: '/b',
    currentDir: '/c',
    results: [
      {
        opt: 'O2',
        fileCount: 2,
        base: baseSum,
        current: curSum,
        evaluation: okEval,
        topLarge: top2,
      },
    ],
  });
  assert.match(md, /Memory Budget Check \(iPad limits: Peak RSS <= 512 MB, Peak Heap <= 256 MB, Ratio <= 1\.50x\)/);
  assert.match(md, /Overall: \*\*PASS\*\*/);
  assert.match(md, /\| O2 \| 2 \| 3 \| Peak RSS \(MB\) \| 120\.00 \| 132\.00 \| 1\.10x \| \*\*PASS\*\* \|/);
  assert.match(md, /\|  \|  \|  \| Peak HeapUsed \(MB\) \| 60\.00 \| 66\.00 \| 1\.10x \|  \|/);
  assert.match(md, /Top 2 Largest Functions — Heap Delta & Time \(O2\)/);
  assert.match(md, /`huge` \(0x20\)/);
});

test('memory-bench CLI: end-to-end measurement outputs JSON & Markdown and enforces iPad memory budget', () => {
  const workDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-mem-bench-test-'));
  try {
    const sampleDump = {
      symAt: {},
      functions: [
        {
          address: 4096,
          name: 'add_two',
          strings: {},
          lines: [
            { kind: 'sig', indent: 0, text: 'uint64 add_two(uint64 a1, uint64 a2)' },
            { kind: 'ctrl', indent: 0, text: '{' },
            { kind: 'stmt', indent: 1, text: 'uint64 x0 = a1;' },
            { kind: 'stmt', indent: 1, text: 'uint64 x1 = a2;' },
            { kind: 'stmt', indent: 1, text: 'return x0 + x1;' },
            { kind: 'ctrl', indent: 0, text: '}' },
          ],
        },
        {
          address: 4160,
          name: 'bigger_fn',
          strings: {},
          lines: [
            { kind: 'sig', indent: 0, text: 'uint64 bigger_fn(uint64 a1)' },
            { kind: 'ctrl', indent: 0, text: '{' },
            ...Array.from({ length: 12 }, (_, i) => ({
              kind: 'stmt',
              indent: 1,
              text: `uint64 v${i} = a1 + ${i};`,
            })),
            { kind: 'stmt', indent: 1, text: 'return v11;' },
            { kind: 'ctrl', indent: 0, text: '}' },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(workDir, '1__1_clang_O2_no_g.json'), JSON.stringify(sampleDump));

    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/memory-bench.mjs');
    const mdOut = path.join(workDir, 'mem.md');
    const okRun = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--filter', '_O2_', '--top', '2', '--warmup', '1', '--md-out', mdOut, '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, `expected exit 0, got ${okRun.status}: ${okRun.stderr}`);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.pass, true);
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].opt, 'O2');
    assert.equal(parsed.results[0].current.count, 2);
    assert.ok(parsed.results[0].current.peakRssMb > 0);
    assert.ok(parsed.results[0].current.peakHeapUsedMb > 0);
    assert.equal(parsed.results[0].topLarge.length, 2);
    assert.equal(parsed.results[0].topLarge[0].name, 'bigger_fn');
    assert.match(fs.readFileSync(mdOut, 'utf8'), /Memory Budget Check/);

    const failRun = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--filter', '_O2_', '--heap-budget-mb', '0.01', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(failRun.status, 1, 'impossible heap budget must exit 1');
    const parsedFail = JSON.parse(failRun.stdout);
    assert.equal(parsedFail.pass, false);
    assert.match(parsedFail.results[0].evaluation.reason, /peak HeapUsed/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('memory-bench CLI: isolates base & current in separate child processes with streaming file-boundary GC', () => {
  const workDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-mem-iso-test-'));
  try {
    const sampleDump = {
      symAt: {},
      functions: [
        {
          address: 4096,
          name: 'iso_fn',
          strings: {},
          lines: [
            { kind: 'sig', indent: 0, text: 'uint64 iso_fn(uint64 a1)' },
            { kind: 'ctrl', indent: 0, text: '{' },
            { kind: 'stmt', indent: 1, text: 'return a1 + 1;' },
            { kind: 'ctrl', indent: 0, text: '}' },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(workDir, '1__1_clang_O2_no_g.json'), JSON.stringify(sampleDump));
    fs.writeFileSync(path.join(workDir, '2__2_clang_O2_no_g.json'), JSON.stringify(sampleDump));

    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/memory-bench.mjs');
    const run = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--filter', '_O2_', '--warmup', '1', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, `expected exit 0, got ${run.status}: ${run.stderr}`);
    const report = JSON.parse(run.stdout);
    assert.equal(report.isolated, true);
    assert.equal(report.streamingRelease, true);
    assert.equal(report.results.length, 1);
    const r = report.results[0];
    assert.equal(r.fileCount, 2);
    assert.equal(r.isolated, true);
    assert.equal(r.streamingRelease, true);
    assert.equal(r.gcExposed, true);
    assert.notEqual(r.basePid, r.currentPid, 'base and current must run in distinct child PIDs');
    assert.notEqual(r.basePid, report.parentPid, 'base must run in a child process');
    assert.notEqual(r.currentPid, report.parentPid, 'current must run in a child process');
    assert.ok(r.gcCollections.base >= 3, 'base must run initial GC plus file-boundary GC per file');
    assert.ok(r.gcCollections.current >= 3, 'current must run initial GC plus file-boundary GC per file');

    const md = formatMemoryMarkdown(report);
    assert.match(md, /Process isolation: separate Node child processes per checkout & opt, streaming 1 dump file at a time with file-boundary GC/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('gate: 8/8 IDA dashboard, evaluateMemoryBudgetCheck, and --memory / --memory-json integration', () => {
  const args = parseGateArgs([
    '--dumps', '/d',
    '--memory',
    '--memory-json', '/tmp/mem.json',
    '--rss-budget-mb', '480',
    '--heap-budget-mb', '240',
    '--memory-ratio-budget', '1.4',
  ]);
  assert.equal(args.memory, true);
  assert.equal(args.memoryJson, '/tmp/mem.json');
  assert.equal(args.rssBudgetMb, 480);
  assert.equal(args.heapBudgetMb, 240);
  assert.equal(args.memoryRatioBudget, 1.4);

  const okMemory = {
    pass: true,
    budgets: { maxRssMb: 512, maxHeapMb: 256, maxRatio: 1.5 },
    results: [
      {
        opt: 'O2',
        fileCount: 32,
        current: { count: 2050, peakRssMb: 290.25, peakHeapUsedMb: 68.69, totalAllocMb: 2018.96, meanHeapDeltaKb: 1008.49 },
        base: { count: 2050, peakRssMb: 258.75, peakHeapUsedMb: 45.91, totalAllocMb: 2822.25, meanHeapDeltaKb: 1409.75 },
        evaluation: { pass: true, ratios: { peakRss: 1.12, peakHeapUsed: 1.5, totalAlloc: 0.72, meanHeapDelta: 0.72 } },
        topLarge: [],
      },
      {
        opt: 'O0',
        fileCount: 32,
        current: { count: 2702, peakRssMb: 330.96, peakHeapUsedMb: 75.0, totalAllocMb: 3043.87, meanHeapDeltaKb: 1153.56 },
        base: { count: 2702, peakRssMb: 232.02, peakHeapUsedMb: 51.33, totalAllocMb: 4653.67, meanHeapDeltaKb: 1763.64 },
        evaluation: { pass: true, ratios: { peakRss: 1.43, peakHeapUsed: 1.46, totalAlloc: 0.65, meanHeapDelta: 0.65 } },
        topLarge: [],
      },
    ],
  };

  const memPass = evaluateMemoryBudgetCheck(okMemory);
  assert.equal(memPass.pass, true);
  assert.equal(memPass.checkmark, '✅');
  assert.equal(memPass.perOpt.length, 2);

  const badMemory = {
    ...okMemory,
    pass: false,
    results: [
      okMemory.results[0],
      {
        ...okMemory.results[1],
        current: { ...okMemory.results[1].current, peakRssMb: 540.0 },
        evaluation: { pass: false, ratios: { peakRss: 1.6, peakHeapUsed: 1.46, totalAlloc: 0.65 } },
      },
    ],
  };
  const memFail = evaluateMemoryBudgetCheck(badMemory);
  assert.equal(memFail.pass, false);
  assert.equal(memFail.checkmark, '❌');
  assert.ok(memFail.failures.some((f) => f.includes('O0 peak RSS 540.0 MB > 512.0 MB')));
  assert.ok(memFail.failures.some((f) => f.includes('O0 peak RSS ratio 1.60x > 1.50x')));

  const fullSummary = {
    overall: { pass: true, passed: 4, failed: 0, skipped: 0 },
    baseLabel: '4c70f53',
    checks: [{ name: 'npm run lint', status: 'PASS', detail: 'ok' }],
    metrics: [
      {
        opt: 'O2',
        base: { functions: 100, metrics: { Lines: { hex: 1100, ida: 1000 }, Casts: { hex: 120, ida: 100 }, Strings: { hex: 40, ida: 50 }, PtrParams: { hex: 45, ida: 50 } } },
        current: { functions: 100, metrics: { Lines: { hex: 950, ida: 1000 }, Casts: { hex: 90, ida: 100 }, Strings: { hex: 55, ida: 50 }, PtrParams: { hex: 52, ida: 50 } } },
      },
      {
        opt: 'O0',
        base: { functions: 100, metrics: { Lines: { hex: 1200, ida: 1100 }, Casts: { hex: 130, ida: 110 }, Strings: { hex: 45, ida: 50 }, PtrParams: { hex: 48, ida: 50 } } },
        current: { functions: 100, metrics: { Lines: { hex: 1050, ida: 1100 }, Casts: { hex: 100, ida: 110 }, Strings: { hex: 55, ida: 50 }, PtrParams: { hex: 51, ida: 50 } } },
      },
    ],
    timing: {
      pass: true,
      budget: 2.0,
      results: [
        { opt: 'O2', current: { count: 100 }, evaluation: { pass: true, ratios: { mean: 1.15, p95: 1.3 } } },
        { opt: 'O0', current: { count: 100 }, evaluation: { pass: true, ratios: { mean: 1.05, p95: 1.2 } } },
      ],
    },
    memory: okMemory,
  };

  const dash = formatIdaDashboardSummary(fullSummary);
  assert.match(dash, /### 8\/8 IDA Achievement & iPad Performance Dashboard/);
  assert.match(dash, /IDA-beating metrics: 8\/8\*\* ✅ \(O2: 4\/4 BEAT, O0: 4\/4 BEAT\)/);
  assert.match(dash, /Speed \(iPad <= 2\.00x\)\*\*: ✅ \*\*PASS\*\*/);
  assert.match(dash, /Memory \(iPad <= 512 MB RSS \/ <= 256 MB Heap \/ <= 1\.50x\)\*\*: ✅ \*\*PASS\*\*/);

  const summaryMd = formatSummaryMarkdown(fullSummary);
  assert.match(summaryMd, /IDA-beating metrics: 8\/8/);
  assert.match(summaryMd, /### Memory Budget \(iPad <= 512 MB RSS \/ <= 256 MB Heap \/ <= 1\.50x\)/);
  assert.match(summaryMd, /\| \*\*O2\*\* \| 2050 \| 290\.25 \| 1\.12x \| 68\.69 \| 1\.50x \| 2018\.96 \| ✅ PASS \|/);

  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.ida-gate-mem-cli-'));
  try {
    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/gate.mjs');
    const sumPath = path.join(tmpDir, 'summary.json');
    const okMemPath = path.join(tmpDir, 'mem-ok.json');
    const badMemPath = path.join(tmpDir, 'mem-bad.json');
    const { memory: _omit, ...summaryWithoutMem } = fullSummary;
    fs.writeFileSync(sumPath, JSON.stringify(summaryWithoutMem));
    fs.writeFileSync(okMemPath, JSON.stringify(okMemory));
    fs.writeFileSync(badMemPath, JSON.stringify(badMemory));

    const okCli = spawnSync(
      process.execPath,
      [script, '--from-json', sumPath, '--memory-json', okMemPath, '--summary-md'],
      { encoding: 'utf8' },
    );
    assert.equal(okCli.status, 0, `expected exit 0, got ${okCli.status}: ${okCli.stderr}`);
    assert.match(okCli.stdout, /IDA-beating metrics: 8\/8/);
    assert.match(okCli.stdout, /Memory \(iPad <= 512 MB RSS \/ <= 256 MB Heap \/ <= 1\.50x\)\*\*: ✅ \*\*PASS\*\*/);

    const failCli = spawnSync(
      process.execPath,
      [script, '--from-json', sumPath, '--memory-json', badMemPath, '--summary-md'],
      { encoding: 'utf8' },
    );
    assert.equal(failCli.status, 1, 'memory budget violation must exit 1');
    assert.match(failCli.stdout, /## IDA-View Validation Summary: ❌ \*\*FAIL\*\*/);
    assert.match(failCli.stdout, /Memory Budget Violations/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
