import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_WARMUP_FNS,
  extractOptFromFilter,
  resolveOptsForFilter,
  listDumpFiles,
  percentile,
  computeStats,
  evaluateBudget,
  topSlowest,
  formatTimingMarkdown,
  parseArgs as parseTimingArgs,
} from '../../tools/validation/ida-view/timing.mjs';

import {
  DEFAULT_BASE_LABEL,
  DEFAULT_MEANING_CONCURRENCY,
  evaluateIdaMetric,
  evaluateIdaMetrics,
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
