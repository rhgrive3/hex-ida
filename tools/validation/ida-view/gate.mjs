#!/usr/bin/env node
// Unified IDA-style Clean View validation gate.
// Runs:
//   1. npm run lint
//   2. node --test tests/decompiler/ida-*.test.mjs
//   3. O2 & O0 metrics.py comparison (Base vs Current vs IDA + IDA baseline check)
//   4. timing.mjs (iPad 2.0x budget check + slowest top 10)
//   5. Optional --meaning: cf-diff, cf-compile, he-eval sequentially per phase (<=4 concurrent, ulimit -c 0)
//
// Usage:
//   node tools/validation/ida-view/gate.mjs --dumps <dumpdir> --base <basedir> --out <outdir> [--he <hedir>] [--meaning] [--shards 4] [--jobs 4] [--meaning-jobs 4] [--budget 2.0]

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatTimingMarkdown, normalizeOptToken, resolveOptsForFilter } from './timing.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

export const DEFAULT_MEANING_CONCURRENCY = 4;

const IDA_METRIC_RULES = {
  Lines: { cmp: 'le', passLabel: 'PASS (<= IDA)', failLabel: 'FAIL (> IDA)' },
  Casts: { cmp: 'le', passLabel: 'PASS (<= IDA)', failLabel: 'FAIL (> IDA)' },
  Strings: { cmp: 'ge', passLabel: 'PASS (>= IDA)', failLabel: 'FAIL (< IDA)' },
  PtrParams: { cmp: 'ge', passLabel: 'PASS (>= IDA)', failLabel: 'FAIL (< IDA)' },
};

const IDA_METRIC_KEYS = ['Lines', 'Casts', 'Strings', 'PtrParams'];

export function evaluateIdaMetric(metricName, curVal, idaVal) {
  const rule = IDA_METRIC_RULES[metricName];
  if (!rule || !Number.isFinite(curVal) || !Number.isFinite(idaVal)) {
    return { metric: metricName, pass: false, label: 'N/A', rule: rule?.cmp || 'unknown' };
  }
  const pass = rule.cmp === 'le' ? curVal <= idaVal : curVal >= idaVal;
  return {
    metric: metricName,
    pass,
    label: pass ? rule.passLabel : rule.failLabel,
    rule: rule.cmp,
  };
}

export function evaluateIdaMetrics(metricsMap) {
  const perMetric = {};
  const failedMetrics = [];
  let passed = 0;
  for (const k of IDA_METRIC_KEYS) {
    const entry = metricsMap?.[k];
    const res = evaluateIdaMetric(k, entry ? entry.hex : NaN, entry ? entry.ida : NaN);
    perMetric[k] = res;
    if (res.pass) passed++;
    else failedMetrics.push(k);
  }
  return {
    pass: failedMetrics.length === 0,
    passed,
    total: IDA_METRIC_KEYS.length,
    failedMetrics,
    perMetric,
  };
}

export function wrapWithNoCoreDump(cmd, cmdArgs = []) {
  return {
    cmd: '/bin/sh',
    args: ['-c', 'ulimit -c 0 2>/dev/null || true; exec "$@"', '_', cmd, ...cmdArgs],
  };
}

export function parseMetricsOutput(stdout) {
  const result = {
    functions: 0,
    missing: [],
    metrics: {},
  };
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const missMatch = /^missing\s+(\S+)/.exec(line);
    if (missMatch) {
      result.missing.push(missMatch[1]);
      continue;
    }
    const fnMatch = /^functions\s+(\d+)/.exec(line);
    if (fnMatch) {
      result.functions = Number(fnMatch[1]);
      continue;
    }
    const rowMatch = /^(Lines|Casts|Strings|PtrParams)\s+(\d+)\s+(\d+)$/.exec(line);
    if (rowMatch) {
      result.metrics[rowMatch[1]] = {
        hex: Number(rowMatch[2]),
        ida: Number(rowMatch[3]),
      };
    }
  }
  return result;
}

export function parseNodeTestOutput(stdout, stderr = '') {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const getNum = (re) => {
    const m = re.exec(combined);
    return m ? Number(m[1]) : null;
  };
  const tests = getNum(/#\s*tests\s+(\d+)/);
  const pass = getNum(/#\s*pass\s+(\d+)/);
  const fail = getNum(/#\s*fail\s+(\d+)/);
  const skipped = getNum(/#\s*skipped\s+(\d+)/);
  return { tests, pass, fail, skipped };
}

export function parseCfdCmpOutput(stdout) {
  const text = String(stdout || '');
  const m = /^REGRESSIONS\s+(\d+)/m.exec(text);
  const regressions = m ? Number(m[1]) : null;
  const sameMatch = /(\d+)\s+\('base same',\s*'new same'\)/.exec(text);
  const baseSameNewSame = sameMatch ? Number(sameMatch[1]) : 0;
  return {
    regressions,
    baseSameNewSame,
    pass: regressions === 0,
  };
}

export function parseCfCmpOutput(stdout) {
  const lines = String(stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines.length ? lines[lines.length - 1] : '';
  const regressions = /^\d+$/.test(last) ? Number(last) : null;
  return {
    regressions,
    pass: regressions === 0,
  };
}

export function parseHeCmpOutput(stdout) {
  const lines = String(stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const regressLines = lines.filter((l) => l.startsWith('REGRESS '));
  const fixedLines = lines.filter((l) => l.startsWith('FIXED '));
  const passMatch = /(\d+)\s+\('PASS',\s*'PASS'\)/.exec(String(stdout || ''));
  const bothPass = passMatch ? Number(passMatch[1]) : 0;
  return {
    regressions: regressLines.length,
    fixed: fixedLines.length,
    bothPass,
    regressSamples: regressLines.slice(0, 10),
    pass: regressLines.length === 0,
  };
}

function fmtSigned(n) {
  if (!Number.isFinite(n)) return 'N/A';
  if (n > 0) return `+${n}`;
  return String(n);
}

export function formatMetricsComparisonTable(metricsResults) {
  const lines = [];
  lines.push('### Readability Metrics (Base vs Current vs IDA Pro 9.1)');
  lines.push('');
  lines.push('| Opt | Functions | Metric | Base | Current | Delta (Cur-Base) | IDA | Gap (Cur-IDA) | vs IDA |');
  lines.push('| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |');

  const optSummaries = [];
  for (const item of metricsResults) {
    const idaSummary = evaluateIdaMetrics(item.current?.metrics);
    for (let i = 0; i < IDA_METRIC_KEYS.length; i++) {
      const k = IDA_METRIC_KEYS[i];
      const b = item.base?.metrics?.[k];
      const c = item.current?.metrics?.[k];
      const baseVal = b ? b.hex : NaN;
      const curVal = c ? c.hex : NaN;
      const idaVal = c ? c.ida : b ? b.ida : NaN;
      const delta = Number.isFinite(curVal) && Number.isFinite(baseVal) ? curVal - baseVal : NaN;
      const gap = Number.isFinite(curVal) && Number.isFinite(idaVal) ? curVal - idaVal : NaN;
      const check = evaluateIdaMetric(k, curVal, idaVal);
      lines.push(
        `| ${i === 0 ? item.opt : ''} | ${i === 0 ? String(item.current?.functions ?? 0) : ''} | ${k} | ${Number.isFinite(baseVal) ? baseVal : 'N/A'} | ${Number.isFinite(curVal) ? curVal : 'N/A'} | ${fmtSigned(delta)} | ${Number.isFinite(idaVal) ? idaVal : 'N/A'} | ${fmtSigned(gap)} | ${check.label} |`,
      );
    }
    const failNote = idaSummary.failedMetrics.length > 0 ? `: ${idaSummary.failedMetrics.join(', ')}` : '';
    optSummaries.push(`${item.opt} **${idaSummary.pass ? 'PASS' : 'FAIL'}** (${idaSummary.passed}/${idaSummary.total}${failNote})`);
  }

  if (optSummaries.length > 0) {
    lines.push('');
    lines.push(
      `IDA Baseline Check (Lines <= IDA, Casts <= IDA, Strings >= IDA, PtrParams >= IDA): ${optSummaries.join('; ')}`,
    );
  }

  const missingNotes = metricsResults
    .filter((item) => (item.current?.missing?.length || 0) > 0)
    .map((item) => `${item.opt}: ${item.current.missing.length} manifest cases missing dumps`);
  if (missingNotes.length > 0) {
    lines.push('');
    lines.push(`_Note: Partial dump coverage (${missingNotes.join('; ')})._`);
  }
  return lines.join('\n');
}

export function evaluateOverallGate(checks) {
  const executed = checks.filter((c) => c.status !== 'SKIP');
  const pass = executed.length > 0 && executed.every((c) => c.status === 'PASS');
  return {
    pass,
    passed: executed.filter((c) => c.status === 'PASS').length,
    failed: executed.filter((c) => c.status === 'FAIL').length,
    skipped: checks.filter((c) => c.status === 'SKIP').length,
  };
}

export function formatGateMarkdown(summary) {
  const lines = [];
  lines.push(`## IDA-View Validation Gate: **${summary.overall.pass ? 'PASS' : 'FAIL'}**`);
  lines.push('');
  lines.push('| Step | Check | Status | Details |');
  lines.push('| ---: | --- | --- | --- |');
  summary.checks.forEach((c, idx) => {
    lines.push(`| ${idx + 1} | ${c.name} | **${c.status}** | ${c.detail} |`);
  });

  if (summary.metrics && summary.metrics.length > 0) {
    lines.push('');
    lines.push(formatMetricsComparisonTable(summary.metrics));
  }

  if (summary.timing) {
    lines.push('');
    lines.push(formatTimingMarkdown(summary.timing));
  }

  if (summary.meaning) {
    lines.push('');
    lines.push('### Meaning Checks (--meaning, sequential phases, ulimit -c 0)');
    lines.push('');
    lines.push('| Check | Status | Regressions | Details |');
    lines.push('| --- | --- | ---: | --- |');
    for (const m of summary.meaning) {
      lines.push(`| ${m.name} | **${m.status}** | ${m.regressions ?? 'N/A'} | ${m.detail} |`);
    }
  }

  return lines.join('\n');
}

export function parseGateArgs(argv) {
  const args = {
    dumpsDir: process.env.DUMPS || '',
    baseDir: process.env.HEXR || process.env.HEX_BASE || '',
    heDir: process.env.HE_DIR || '',
    outDir: process.env.GATE_OUT || path.join(REPO_ROOT, '.ida-gate-out'),
    opts: ['O2', 'O0'],
    budget: 2.0,
    shards: 4,
    jobs: 4,
    meaningJobs: DEFAULT_MEANING_CONCURRENCY,
    filter: '',
    maxFiles: 0,
    meaning: false,
    jsonOut: '',
    skipLint: false,
    skipTests: false,
    skipMetrics: false,
    skipTiming: false,
  };

  let optsExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dumps' && i + 1 < argv.length) args.dumpsDir = argv[++i];
    else if (a === '--base' && i + 1 < argv.length) args.baseDir = argv[++i];
    else if (a === '--he' && i + 1 < argv.length) args.heDir = argv[++i];
    else if (a === '--out' && i + 1 < argv.length) args.outDir = argv[++i];
    else if (a === '--opts' && i + 1 < argv.length) {
      optsExplicit = true;
      args.opts = argv[++i].split(',').map((s) => normalizeOptToken(s)).filter(Boolean);
    } else if (a === '--budget' && i + 1 < argv.length) args.budget = Number(argv[++i]);
    else if (a === '--shards' && i + 1 < argv.length) args.shards = Math.max(1, Number(argv[++i]));
    else if (a === '--jobs' && i + 1 < argv.length) args.jobs = Math.max(1, Number(argv[++i]));
    else if (a === '--meaning-jobs' && i + 1 < argv.length) {
      args.meaningJobs = Math.max(1, Math.min(DEFAULT_MEANING_CONCURRENCY, Number(argv[++i])));
    } else if (a === '--filter' && i + 1 < argv.length) args.filter = argv[++i];
    else if (a === '--max-files' && i + 1 < argv.length) args.maxFiles = Math.max(0, Number(argv[++i]));
    else if (a === '--json' && i + 1 < argv.length) args.jsonOut = argv[++i];
    else if (a === '--meaning') args.meaning = true;
    else if (a === '--skip-lint') args.skipLint = true;
    else if (a === '--skip-tests') args.skipTests = true;
    else if (a === '--skip-metrics') args.skipMetrics = true;
    else if (a === '--skip-timing') args.skipTiming = true;
  }

  if (!args.baseDir) args.baseDir = REPO_ROOT;
  args.opts = resolveOptsForFilter(args.opts, args.filter, optsExplicit);
  return args;
}

function runCmd(cmd, cmdArgs, options = {}) {
  return spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runCmdAsync(cmd, cmdArgs, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: options.cwd || REPO_ROOT,
      env: options.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
    child.on('error', (err) => resolve({ status: 1, stdout, stderr: String(err) }));
  });
}

export async function runShardsBounded(
  shards,
  maxConcurrency = DEFAULT_MEANING_CONCURRENCY,
  buildSpec,
  runner = runCmdAsync,
) {
  const total = Math.max(0, shards);
  const limit = Math.max(1, Math.min(total || 1, maxConcurrency || DEFAULT_MEANING_CONCURRENCY));
  const results = new Array(total);
  let nextShard = 0;

  async function worker() {
    while (nextShard < total) {
      const shard = nextShard++;
      const { cmd, args, env, cwd } = buildSpec(shard, total);
      const r = await runner(cmd, args, { env, cwd });
      results[shard] = { shard, ...r };
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

function prepareValidDumpsSnapshot(srcDumpsDir, snapDir) {
  fs.rmSync(snapDir, { recursive: true, force: true });
  fs.mkdirSync(snapDir, { recursive: true });
  let count = 0;
  for (const f of fs.readdirSync(srcDumpsDir).filter((x) => x.endsWith('.json')).sort()) {
    const full = path.join(srcDumpsDir, f);
    try {
      const raw = fs.readFileSync(full, 'utf8');
      JSON.parse(raw);
      fs.symlinkSync(full, path.join(snapDir, f));
      count++;
    } catch {
      // Skip partially written dump files if another producer is active.
    }
  }
  return count;
}

async function runRenderSharded(stableDumpsDir, renderOutDir, opt, checkoutDir, jobs, scratchRoot, filter = '', maxFiles = 0) {
  fs.rmSync(renderOutDir, { recursive: true, force: true });
  fs.mkdirSync(renderOutDir, { recursive: true });
  const optToken = `_${opt}_`;
  let matching = fs.readdirSync(stableDumpsDir).filter((f) => f.endsWith('.json') && f.includes(optToken) && (!filter || f.includes(filter))).sort();
  if (maxFiles > 0) matching = matching.slice(0, maxFiles);
  if (matching.length === 0) return { status: 0, stdout: '', stderr: '' };

  const nshards = Math.max(1, Math.min(jobs, matching.length));
  const shardBase = path.join(scratchRoot, `render-shards-${opt}-${path.basename(renderOutDir)}`);
  fs.rmSync(shardBase, { recursive: true, force: true });
  const shardDirs = [];
  for (let i = 0; i < nshards; i++) {
    const sd = path.join(shardBase, `s${i}`);
    fs.mkdirSync(sd, { recursive: true });
    shardDirs.push(sd);
  }
  matching.forEach((f, idx) => {
    fs.symlinkSync(path.join(stableDumpsDir, f), path.join(shardDirs[idx % nshards], f));
  });

  const runs = await Promise.all(
    shardDirs.map((sd) =>
      runCmdAsync(
        process.execPath,
        [path.join(__dirname, 'render.mjs'), sd, renderOutDir, optToken],
        { env: { ...process.env, HEXR: checkoutDir } },
      ),
    ),
  );
  fs.rmSync(shardBase, { recursive: true, force: true });
  const failed = runs.find((r) => r.status !== 0);
  return failed || { status: 0, stdout: '', stderr: '' };
}

function prepareReadOnlyHeOverlay(srcHeDir, workHeDir) {
  fs.rmSync(workHeDir, { recursive: true, force: true });
  fs.mkdirSync(workHeDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcHeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const srcCase = path.join(srcHeDir, entry.name);
    const statePath = path.join(srcCase, 'state');
    const dumpPath = path.join(srcCase, 'dump.json');
    if (!fs.existsSync(statePath) || !fs.existsSync(dumpPath)) continue;
    const dstCase = path.join(workHeDir, entry.name);
    fs.mkdirSync(dstCase, { recursive: true });
    fs.symlinkSync(statePath, path.join(dstCase, 'state'));
    fs.symlinkSync(dumpPath, path.join(dstCase, 'dump.json'));
    count++;
  }
  return count;
}

async function runMeaningChecks(args, dumpsDir, outDir) {
  const results = [];
  const baseDir = path.resolve(args.baseDir);
  // Strictly run each meaning phase sequentially with at most 4 concurrent workers
  // and `ulimit -c 0` enabled to prevent GCC overload and QEMU SIGSEGV core dumps.
  const maxConcurrency = Math.max(1, Math.min(DEFAULT_MEANING_CONCURRENCY, args.meaningJobs || DEFAULT_MEANING_CONCURRENCY));

  // Phase 1) cf-diff (_no_g)
  const cfdBase = path.join(outDir, 'cfd-base');
  const cfdCur = path.join(outDir, 'cfd-cur');
  fs.rmSync(cfdBase, { recursive: true, force: true });
  fs.rmSync(cfdCur, { recursive: true, force: true });
  const cfdBaseRuns = await runShardsBounded(args.shards, maxConcurrency, (i, n) => ({
    ...wrapWithNoCoreDump(process.execPath, [
      path.join(__dirname, 'cf-diff.mjs'),
      dumpsDir,
      cfdBase,
      String(i),
      String(n),
      '_no_g',
    ]),
    env: { ...process.env, HEXR: baseDir },
  }));
  const cfdCurRuns = await runShardsBounded(args.shards, maxConcurrency, (i, n) => ({
    ...wrapWithNoCoreDump(process.execPath, [
      path.join(__dirname, 'cf-diff.mjs'),
      dumpsDir,
      cfdCur,
      String(i),
      String(n),
      '_no_g',
      'noraw',
    ]),
    env: { ...process.env, HEXR: REPO_ROOT },
  }));
  const cfdExecOk = [...cfdBaseRuns, ...cfdCurRuns].every((r) => r.status === 0);
  const cfdCmp = runCmd('python3', [path.join(__dirname, 'cfd-cmp.py'), cfdBase, cfdCur]);
  const cfdParsed = parseCfdCmpOutput(cfdCmp.stdout);
  results.push({
    name: 'cf-diff (_no_g)',
    status: cfdExecOk && cfdCmp.status === 0 && cfdParsed.pass ? 'PASS' : 'FAIL',
    regressions: cfdParsed.regressions,
    detail: cfdExecOk && cfdCmp.status === 0
      ? `base-same/new-same=${cfdParsed.baseSameNewSame}, regressions=${cfdParsed.regressions}`
      : `execution failed (cmp status=${cfdCmp.status})`,
    rawOutput: cfdCmp.stdout.trim(),
  });

  // Phase 2) cf-compile
  const cfBase = path.join(outDir, 'cf-base');
  const cfCur = path.join(outDir, 'cf-cur');
  fs.rmSync(cfBase, { recursive: true, force: true });
  fs.rmSync(cfCur, { recursive: true, force: true });
  const cfBaseRuns = await runShardsBounded(args.shards, maxConcurrency, (i, n) => ({
    ...wrapWithNoCoreDump(process.execPath, [
      path.join(__dirname, 'cf-compile.mjs'),
      dumpsDir,
      cfBase,
      String(i),
      String(n),
    ]),
    env: { ...process.env, HEXR: baseDir },
  }));
  const cfCurRuns = await runShardsBounded(args.shards, maxConcurrency, (i, n) => ({
    ...wrapWithNoCoreDump(process.execPath, [
      path.join(__dirname, 'cf-compile.mjs'),
      dumpsDir,
      cfCur,
      String(i),
      String(n),
      'noraw',
    ]),
    env: { ...process.env, HEXR: REPO_ROOT },
  }));
  const cfExecOk = [...cfBaseRuns, ...cfCurRuns].every((r) => r.status === 0);
  const cfCmp = runCmd('python3', [path.join(__dirname, 'cf-cmp.py'), cfBase, cfCur]);
  const cfParsed = parseCfCmpOutput(cfCmp.stdout);
  results.push({
    name: 'cf-compile',
    status: cfExecOk && cfCmp.status === 0 && cfParsed.pass ? 'PASS' : 'FAIL',
    regressions: cfParsed.regressions,
    detail: cfExecOk && cfCmp.status === 0
      ? `regressions=${cfParsed.regressions}`
      : `execution failed (cmp status=${cfCmp.status})`,
    rawOutput: cfCmp.stdout.trim(),
  });

  // Phase 3) he-eval (uses symlink overlay in outDir so shared W/he stays strictly read-only)
  if (!args.heDir || !fs.existsSync(args.heDir)) {
    results.push({
      name: 'he-eval',
      status: 'FAIL',
      regressions: null,
      detail: 'missing --he directory',
      rawOutput: '',
    });
  } else {
    const heWork = path.join(outDir, 'he-work');
    const caseCount = prepareReadOnlyHeOverlay(path.resolve(args.heDir), heWork);
    const heBaseRuns = await runShardsBounded(args.shards, maxConcurrency, (i, n) => ({
      ...wrapWithNoCoreDump(process.execPath, [
        path.join(__dirname, 'he-eval.mjs'),
        String(i),
        String(n),
        heWork,
        'base',
      ]),
      env: { ...process.env, HEXR: baseDir },
    }));
    const heCurRuns = await runShardsBounded(args.shards, maxConcurrency, (i, n) => ({
      ...wrapWithNoCoreDump(process.execPath, [
        path.join(__dirname, 'he-eval.mjs'),
        String(i),
        String(n),
        heWork,
        'cur',
        '1',
      ]),
      env: { ...process.env, HEXR: REPO_ROOT },
    }));
    const heExecOk = [...heBaseRuns, ...heCurRuns].every((r) => r.status === 0);
    const heCmp = runCmd('python3', [path.join(__dirname, 'he-cmp.py'), 'base', 'cur', heWork]);
    const heParsed = parseHeCmpOutput(heCmp.stdout);
    results.push({
      name: 'he-eval',
      status: heExecOk && heCmp.status === 0 && heParsed.pass ? 'PASS' : 'FAIL',
      regressions: heParsed.regressions,
      detail: heExecOk && heCmp.status === 0
        ? `cases=${caseCount}, both-pass=${heParsed.bothPass}, fixed=${heParsed.fixed}, regressions=${heParsed.regressions}`
        : `execution failed (cmp status=${heCmp.status})`,
      rawOutput: heCmp.stdout.trim(),
    });
  }

  return results;
}

async function main() {
  const args = parseGateArgs(process.argv.slice(2));
  const outDir = path.resolve(args.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const checks = [];
  const metricsResults = [];
  let timingReport = null;
  let meaningResults = null;

  let stableDumpsDir = '';
  if (args.dumpsDir && fs.existsSync(args.dumpsDir)) {
    stableDumpsDir = path.join(outDir, 'dumps-snapshot');
    prepareValidDumpsSnapshot(path.resolve(args.dumpsDir), stableDumpsDir);
  }

  // 1. npm run lint
  if (args.skipLint) {
    checks.push({ name: 'npm run lint', status: 'SKIP', detail: 'skipped via --skip-lint' });
  } else {
    const lintRes = runCmd('npm', ['run', 'lint']);
    const lastLine = (lintRes.stdout || lintRes.stderr || '').trim().split('\n').pop() || '';
    checks.push({
      name: 'npm run lint',
      status: lintRes.status === 0 ? 'PASS' : 'FAIL',
      detail: lintRes.status === 0 ? lastLine : `exit=${lintRes.status} (${lastLine})`,
    });
  }

  // 2. node --test tests/decompiler/ida-*.test.mjs
  if (args.skipTests) {
    checks.push({ name: 'node --test tests/decompiler/ida-*.test.mjs', status: 'SKIP', detail: 'skipped via --skip-tests' });
  } else {
    const testDir = path.join(REPO_ROOT, 'tests/decompiler');
    const testFiles = fs
      .readdirSync(testDir)
      .filter((f) => /^ida-.*\.test\.mjs$/.test(f))
      .sort()
      .map((f) => path.join('tests/decompiler', f));
    if (testFiles.length === 0) {
      checks.push({
        name: 'node --test tests/decompiler/ida-*.test.mjs',
        status: 'FAIL',
        detail: 'no matching ida-*.test.mjs files found',
      });
    } else {
      const testRes = runCmd(process.execPath, ['--test', ...testFiles]);
      const parsed = parseNodeTestOutput(testRes.stdout, testRes.stderr);
      const summaryDetail = parsed.tests !== null
        ? `${testFiles.length} files, tests=${parsed.tests}, pass=${parsed.pass}, fail=${parsed.fail}`
        : `${testFiles.length} files, exit=${testRes.status}`;
      checks.push({
        name: 'node --test tests/decompiler/ida-*.test.mjs',
        status: testRes.status === 0 ? 'PASS' : 'FAIL',
        detail: summaryDetail,
      });
    }
  }

  // 3. O2 & O0 metrics.py (Base vs Current vs IDA)
  if (args.skipMetrics) {
    checks.push({ name: 'metrics.py (O2 & O0)', status: 'SKIP', detail: 'skipped via --skip-metrics' });
  } else if (!stableDumpsDir) {
    checks.push({ name: 'metrics.py (O2 & O0)', status: 'FAIL', detail: 'missing --dumps directory' });
  } else {
    const baseDir = path.resolve(args.baseDir);
    let metricsOk = true;
    const parts = [];
    for (const opt of args.opts) {
      const baseRenderDir = path.join(outDir, `render-base-${opt}`);
      const curRenderDir = path.join(outDir, `render-cur-${opt}`);
      const rBase = await runRenderSharded(stableDumpsDir, baseRenderDir, opt, baseDir, args.jobs, outDir, args.filter, args.maxFiles);
      const rCur = await runRenderSharded(stableDumpsDir, curRenderDir, opt, REPO_ROOT, args.jobs, outDir, args.filter, args.maxFiles);
      const mBase = runCmd('python3', [path.join(__dirname, 'metrics.py'), baseRenderDir, opt]);
      const mCur = runCmd('python3', [path.join(__dirname, 'metrics.py'), curRenderDir, opt]);
      const parsedBase = parseMetricsOutput(mBase.stdout);
      const parsedCur = parseMetricsOutput(mCur.stdout);
      const idaCheck = evaluateIdaMetrics(parsedCur.metrics);
      const ok = rBase.status === 0 && rCur.status === 0 && mBase.status === 0 && mCur.status === 0 && parsedCur.functions > 0;
      if (!ok) metricsOk = false;
      metricsResults.push({ opt, base: parsedBase, current: parsedCur, idaCheck, ok });
      parts.push(`${opt}: ${parsedCur.functions} fns (IDA ${idaCheck.passed}/${idaCheck.total} ${idaCheck.pass ? 'PASS' : 'FAIL'})`);
    }
    checks.push({
      name: `metrics.py (${args.opts.join(' & ')})`,
      status: metricsOk ? 'PASS' : 'FAIL',
      detail: parts.join(', '),
    });
  }

  // 4. timing.mjs (2x iPad budget check)
  if (args.skipTiming) {
    checks.push({ name: 'timing.mjs (2x budget)', status: 'SKIP', detail: 'skipped via --skip-timing' });
  } else if (!stableDumpsDir) {
    checks.push({ name: 'timing.mjs (2x budget)', status: 'FAIL', detail: 'missing --dumps directory' });
  } else {
    const timingOut = path.join(outDir, 'timing.json');
    const timingArgs = [
      path.join(__dirname, 'timing.mjs'),
      '--dumps', stableDumpsDir,
      '--base', path.resolve(args.baseDir),
      '--opts', args.opts.join(','),
      '--budget', String(args.budget),
      '--jobs', String(args.jobs),
      '--json',
      '--out', timingOut,
    ];
    if (args.filter) timingArgs.push('--filter', args.filter);
    if (args.maxFiles > 0) timingArgs.push('--max-files', String(args.maxFiles));

    const tRes = runCmd(process.execPath, timingArgs);
    try {
      timingReport = JSON.parse(tRes.stdout);
    } catch {
      timingReport = null;
    }
    const detail = timingReport
      ? timingReport.results
        .map((r) => `${r.opt}: mean ${r.evaluation.ratios.mean.toFixed(2)}x, p95 ${r.evaluation.ratios.p95.toFixed(2)}x`)
        .join('; ')
      : `exit=${tRes.status} (${(tRes.stderr || '').trim().split('\n').pop() || 'parse error'})`;
    checks.push({
      name: `timing.mjs (<=${args.budget.toFixed(1)}x budget)`,
      status: tRes.status === 0 && timingReport?.pass ? 'PASS' : 'FAIL',
      detail,
    });
  }

  // 5. Optional --meaning checks
  if (args.meaning) {
    if (!stableDumpsDir) {
      checks.push({ name: 'meaning checks', status: 'FAIL', detail: 'missing --dumps directory' });
    } else {
      meaningResults = await runMeaningChecks(args, stableDumpsDir, outDir);
      for (const m of meaningResults) {
        checks.push({
          name: `meaning: ${m.name}`,
          status: m.status,
          detail: m.detail,
        });
      }
    }
  } else {
    checks.push({ name: 'meaning checks (--meaning)', status: 'SKIP', detail: 'not requested (pass --meaning to run)' });
  }

  const overall = evaluateOverallGate(checks);
  const summary = {
    overall,
    checks,
    metrics: metricsResults,
    timing: timingReport,
    meaning: meaningResults,
  };

  const md = formatGateMarkdown(summary);
  fs.writeFileSync(path.join(outDir, 'gate-report.md'), md + '\n');
  if (args.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.jsonOut)), { recursive: true });
    fs.writeFileSync(args.jsonOut, JSON.stringify(summary, null, 2));
  } else {
    fs.writeFileSync(path.join(outDir, 'gate-summary.json'), JSON.stringify(summary, null, 2));
  }

  process.stdout.write(md + '\n');
  process.exit(overall.pass ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n');
    process.exit(1);
  });
}
