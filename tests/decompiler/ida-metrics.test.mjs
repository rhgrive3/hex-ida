import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  percentile,
  computeStats,
  evaluateBudget,
  topSlowest,
  formatTimingMarkdown,
  parseArgs as parseTimingArgs,
} from '../../tools/validation/ida-view/timing.mjs';

import {
  parseMetricsOutput,
  parseNodeTestOutput,
  parseCfdCmpOutput,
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
    { regressions: 0, baseSameNewSame: 55, pass: true },
  );
  assert.equal(parseCfdCmpOutput('REGRESSIONS 2\n').pass, false);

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

test('gate: evaluateOverallGate, formatMetricsComparisonTable, formatGateMarkdown, parseGateArgs', () => {
  const args = parseGateArgs(['--dumps', '/d', '--base', '/b', '--he', '/h', '--out', '/o', '--meaning', '--shards', '2', '--budget', '1.8']);
  assert.equal(args.meaning, true);
  assert.equal(args.shards, 2);
  assert.equal(args.budget, 1.8);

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
  ]);
  assert.match(metricsTable, /\| O2 \| 10 \| Lines \| 200 \| 190 \| -10 \| 180 \| \+10 \|/);

  const gateMd = formatGateMarkdown({
    overall: overallPass,
    checks: [{ name: 'npm run lint', status: 'PASS', detail: 'ok' }],
    metrics: [],
    timing: null,
    meaning: [{ name: 'cf-compile', status: 'PASS', regressions: 0, detail: 'regressions=0' }],
  });
  assert.match(gateMd, /IDA-View Validation Gate: \*\*PASS\*\*/);
  assert.match(gateMd, /cf-compile/);
});

test('timing CLI: end-to-end measurement on synthetic dump passes 2.0x budget and fails impossible budget', () => {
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

    const script = path.join(REPO_ROOT, 'tools/validation/ida-view/timing.mjs');
    const okRun = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--opts', 'O2', '--budget', '5.0', '--top', '2', '--warmup', '1', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, `expected exit 0, got ${okRun.status}: ${okRun.stderr}`);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.pass, true);
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].current.count, 2);
    assert.equal(parsed.results[0].slowest.length, 2);

    const failRun = spawnSync(
      process.execPath,
      [script, '--dumps', workDir, '--base', REPO_ROOT, '--opts', 'O2', '--budget', '0.0001', '--top', '2', '--warmup', '1', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(failRun.status, 1, 'impossible budget must exit 1');
    const parsedFail = JSON.parse(failRun.stdout);
    assert.equal(parsedFail.pass, false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
