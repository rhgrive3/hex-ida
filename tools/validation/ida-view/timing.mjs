#!/usr/bin/env node
// Measure per-function IDA-style Clean View timing against a baseline checkout (iPad 2.0x budget).
// Usage:
//   node tools/validation/ida-view/timing.mjs --dumps <dumpdir> [--base <dir>] [--opts O2,O0] [--budget 2.0] [--top 10] [--large-fn-lines 100] [--warmup 1] [--warmup-fns 10] [--jobs 1] [--filter <substr>] [--max-files N] [--json]
//   HEXR=<dir> node tools/validation/ida-view/timing.mjs --single --dumps <dumpdir> --opt O2 [--shard 0 --nshards 1] [--warmup 1] [--warmup-fns 10]

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

export const DEFAULT_WARMUP_ROUNDS = 1;
export const DEFAULT_WARMUP_FNS = 10;
export const DEFAULT_LARGE_FN_LINES = 100;

const BYTES_PER_MB = 1024 * 1024;

export function normalizeOptToken(token) {
  const cleaned = String(token || '').trim().replace(/^_+|_+$/g, '');
  const m = /^o([0-3s])$/i.exec(cleaned);
  if (!m) return cleaned;
  return `O${m[1].toLowerCase()}`;
}

export function extractOptFromFilter(filter) {
  const s = String(filter || '').trim();
  if (!s) return '';
  const exact = /^_?(o[0-3s])_?$/i.exec(s);
  if (exact) return normalizeOptToken(exact[1]);
  const embedded = /(?:^|_)(o[0-3s])(?:_|$)/i.exec(s);
  if (embedded) return normalizeOptToken(embedded[1]);
  return '';
}

export function resolveOptsForFilter(opts, filter, optsExplicit = false) {
  const normalized = (Array.isArray(opts) ? opts : [])
    .map((o) => normalizeOptToken(o))
    .filter(Boolean);
  const filterOpt = extractOptFromFilter(filter);
  if (!filterOpt) return normalized.length > 0 ? normalized : ['O2', 'O0'];
  if (!optsExplicit) return [filterOpt];
  const matched = normalized.filter((o) => o === filterOpt);
  return matched.length > 0 ? matched : [filterOpt];
}

export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return 0;
  if (p <= 0) return sorted[0];
  if (p >= 1) return sorted[sorted.length - 1];
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export function computeStats(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return {
      count: 0,
      totalMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  let totalMs = 0;
  for (let i = 0; i < sorted.length; i++) totalMs += sorted[i];
  return {
    count: sorted.length,
    totalMs,
    meanMs: totalMs / sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted[sorted.length - 1],
  };
}

export function safeRatio(cur, base) {
  if (!Number.isFinite(base) || base <= 0) {
    if (!Number.isFinite(cur) || cur <= 0) return 1;
    return Infinity;
  }
  return cur / base;
}

export function evaluateBudget(baseStats, curStats, budget = 2.0) {
  const valid = baseStats && curStats && baseStats.count > 0 && curStats.count > 0;
  if (!valid) {
    return {
      pass: false,
      budget,
      reason: 'no_functions_measured',
      ratios: {
        mean: NaN,
        p50: NaN,
        p95: NaN,
        p99: NaN,
        max: NaN,
        total: NaN,
      },
    };
  }
  const ratios = {
    mean: safeRatio(curStats.meanMs, baseStats.meanMs),
    p50: safeRatio(curStats.p50Ms, baseStats.p50Ms),
    p95: safeRatio(curStats.p95Ms, baseStats.p95Ms),
    p99: safeRatio(curStats.p99Ms, baseStats.p99Ms),
    max: safeRatio(curStats.maxMs, baseStats.maxMs),
    total: safeRatio(curStats.totalMs, baseStats.totalMs),
  };
  const pass = ratios.mean <= budget && ratios.p95 <= budget;
  const reasons = [];
  if (ratios.mean > budget) reasons.push(`mean ratio ${ratios.mean.toFixed(2)}x > ${budget.toFixed(2)}x`);
  if (ratios.p95 > budget) reasons.push(`p95 ratio ${ratios.p95.toFixed(2)}x > ${budget.toFixed(2)}x`);
  return {
    pass,
    budget,
    reason: reasons.length ? reasons.join('; ') : 'within_budget',
    ratios,
  };
}

export function topSlowest(curRecords, baseRecords = [], limit = 10) {
  const baseByKey = new Map();
  for (const r of baseRecords) {
    baseByKey.set(`${r.file}::${r.address}`, r);
  }
  return curRecords
    .slice()
    .sort((a, b) => b.ms - a.ms)
    .slice(0, Math.max(0, limit))
    .map((r, idx) => {
      const b = baseByKey.get(`${r.file}::${r.address}`);
      const baseMs = b ? b.ms : null;
      return {
        rank: idx + 1,
        file: r.file,
        name: r.name,
        address: r.address,
        lines: r.lines,
        curMs: r.ms,
        baseMs,
        ratio: baseMs !== null ? safeRatio(r.ms, baseMs) : null,
      };
    });
}

export function summarizeLargeFunctionWorstRatio(
  curRecords,
  baseRecords = [],
  minLines = DEFAULT_LARGE_FN_LINES,
) {
  const threshold = Number.isFinite(minLines) && minLines > 0 ? minLines : DEFAULT_LARGE_FN_LINES;
  const baseByKey = new Map();
  for (const r of baseRecords) {
    baseByKey.set(`${r.file}::${r.address}`, r);
  }
  const paired = [];
  for (const r of curRecords || []) {
    if (!Number.isFinite(r.lines) || r.lines < threshold) continue;
    const b = baseByKey.get(`${r.file}::${r.address}`);
    if (!b || !Number.isFinite(b.ms) || b.ms <= 0) continue;
    const ratio = safeRatio(r.ms, b.ms);
    if (!Number.isFinite(ratio)) continue;
    paired.push({
      file: r.file,
      name: r.name,
      address: r.address,
      lines: r.lines,
      baseMs: b.ms,
      curMs: r.ms,
      ratio,
    });
  }
  if (paired.length === 0) {
    return {
      minLines: threshold,
      count: 0,
      worstRatio: null,
      p95Ratio: null,
      meanRatio: null,
      worstFunction: null,
    };
  }
  paired.sort((a, b) => (b.ratio - a.ratio) || (b.curMs - a.curMs));
  const sortedRatios = paired.map((p) => p.ratio).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sortedRatios.length; i++) sum += sortedRatios[i];
  return {
    minLines: threshold,
    count: paired.length,
    worstRatio: paired[0].ratio,
    p95Ratio: percentile(sortedRatios, 0.95),
    meanRatio: sum / sortedRatios.length,
    worstFunction: paired[0],
  };
}

function fmtMs(v) {
  return Number.isFinite(v) ? v.toFixed(3) : 'N/A';
}

function fmtMb(v) {
  return Number.isFinite(v) ? v.toFixed(2) : 'N/A';
}

function fmtRatio(v) {
  return Number.isFinite(v) ? `${v.toFixed(2)}x` : 'N/A';
}

export function formatTimingMarkdown(report) {
  const lines = [];
  lines.push(`### Timing Budget Check (limit: <= ${report.budget.toFixed(2)}x of base)`);
  lines.push('');
  lines.push(`- Base checkout: \`${report.baseDir}\``);
  lines.push(`- Current checkout: \`${report.currentDir}\``);
  lines.push(`- Dumps directory: \`${report.dumpsDir}\``);
  if (report.filter) lines.push(`- Filter: \`${report.filter}\``);
  if (Number.isFinite(report.warmup) && report.warmup > 0) {
    const wf = Number.isFinite(report.warmupFns) ? report.warmupFns : DEFAULT_WARMUP_FNS;
    lines.push(`- V8 JIT warm-up: ${report.warmup} round(s) x first ${wf} functions (per checkout)`);
  }
  if (report.maxFiles > 0) lines.push(`- Max files per opt: ${report.maxFiles}`);
  lines.push(`- Overall: **${report.pass ? 'PASS' : 'FAIL'}**`);
  lines.push('');
  lines.push('| Opt | Files | Functions | Metric | Base (ms) | Current (ms) | Ratio | Status |');
  lines.push('| --- | ---: | ---: | --- | ---: | ---: | ---: | --- |');

  const metricRows = [
    ['Mean', 'meanMs', 'mean'],
    ['P50', 'p50Ms', 'p50'],
    ['P95', 'p95Ms', 'p95'],
    ['P99', 'p99Ms', 'p99'],
    ['Max', 'maxMs', 'max'],
    ['Total', 'totalMs', 'total'],
  ];

  for (const optRes of report.results) {
    const status = optRes.evaluation.pass ? 'PASS' : 'FAIL';
    for (let i = 0; i < metricRows.length; i++) {
      const [label, key, rKey] = metricRows[i];
      const optCell = i === 0 ? optRes.opt : '';
      const filesCell = i === 0 ? String(optRes.fileCount) : '';
      const fnCell = i === 0 ? String(optRes.current.count) : '';
      const statusCell = i === 0 ? `**${status}**` : '';
      lines.push(
        `| ${optCell} | ${filesCell} | ${fnCell} | ${label} | ${fmtMs(optRes.base[key])} | ${fmtMs(optRes.current[key])} | ${fmtRatio(optRes.evaluation.ratios[rKey])} | ${statusCell} |`,
      );
    }
  }

  const hasExtendedSummary = report.results.some(
    (r) => Number.isFinite(r.currentPeakHeapMb) || Number.isFinite(r.basePeakHeapMb) || r.largeFunctions,
  );
  if (hasExtendedSummary) {
    const minLines = report.results.find((r) => r.largeFunctions)?.largeFunctions?.minLines ?? DEFAULT_LARGE_FN_LINES;
    lines.push('');
    lines.push(`#### Peak Heap & Large-Function Worst Ratio Summary (>= ${minLines} lines)`);
    lines.push('');
    lines.push('| Opt | Base Peak Heap (MB) | Current Peak Heap (MB) | Heap Ratio | Large Fns | Large Fn P95 Ratio | Large Fn Worst Ratio | Worst Large Function |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const optRes of report.results) {
      const lf = optRes.largeFunctions;
      const worstLabel = lf?.worstFunction
        ? `\`${lf.worstFunction.name}\` (${lf.worstFunction.address}, ${lf.worstFunction.lines}L: ${fmtMs(lf.worstFunction.baseMs)} -> ${fmtMs(lf.worstFunction.curMs)} ms)`
        : 'N/A';
      lines.push(
        `| ${optRes.opt} | ${fmtMb(optRes.basePeakHeapMb)} | ${fmtMb(optRes.currentPeakHeapMb)} | ${fmtRatio(optRes.peakHeapRatio)} | ${lf ? lf.count : 0} | ${fmtRatio(lf?.p95Ratio)} | ${fmtRatio(lf?.worstRatio)} | ${worstLabel} |`,
      );
    }
  }

  for (const optRes of report.results) {
    lines.push('');
    lines.push(`#### Slowest Top ${optRes.slowest.length} Functions (${optRes.opt})`);
    lines.push('');
    if (optRes.slowest.length === 0) {
      lines.push('_No functions measured._');
      continue;
    }
    lines.push('| # | Function | Dump | Lines | Base (ms) | Current (ms) | Ratio |');
    lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: |');
    for (const s of optRes.slowest) {
      lines.push(
        `| ${s.rank} | \`${s.name}\` (${s.address}) | \`${s.file}\` | ${s.lines} | ${s.baseMs !== null ? fmtMs(s.baseMs) : 'N/A'} | ${fmtMs(s.curMs)} | ${s.ratio !== null ? fmtRatio(s.ratio) : 'N/A'} |`,
      );
    }
  }

  return lines.join('\n');
}

export function parseArgs(argv) {
  const args = {
    dumpsDir: process.env.DUMPS || '',
    baseDir: process.env.HEXR || process.env.HEX_BASE || '',
    currentDir: REPO_ROOT,
    opts: ['O2', 'O0'],
    budget: 2.0,
    top: 10,
    largeFnLines: DEFAULT_LARGE_FN_LINES,
    warmup: DEFAULT_WARMUP_ROUNDS,
    warmupFns: DEFAULT_WARMUP_FNS,
    jobs: 1,
    filter: '',
    maxFiles: 0,
    single: false,
    opt: 'O2',
    shard: 0,
    nshards: 1,
    json: false,
    outFile: '',
  };

  let optsExplicit = false;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dumps' && i + 1 < argv.length) args.dumpsDir = argv[++i];
    else if (a === '--base' && i + 1 < argv.length) args.baseDir = argv[++i];
    else if (a === '--current' && i + 1 < argv.length) args.currentDir = argv[++i];
    else if (a === '--opts' && i + 1 < argv.length) {
      optsExplicit = true;
      args.opts = argv[++i].split(',').map((s) => normalizeOptToken(s)).filter(Boolean);
    } else if (a === '--opt' && i + 1 < argv.length) args.opt = normalizeOptToken(argv[++i]);
    else if (a === '--budget' && i + 1 < argv.length) args.budget = Number(argv[++i]);
    else if (a === '--top' && i + 1 < argv.length) args.top = Number(argv[++i]);
    else if (a === '--large-fn-lines' && i + 1 < argv.length) args.largeFnLines = Math.max(1, Number(argv[++i]));
    else if (a === '--warmup' && i + 1 < argv.length) args.warmup = Math.max(0, Number(argv[++i]));
    else if (a === '--warmup-fns' && i + 1 < argv.length) args.warmupFns = Math.max(0, Number(argv[++i]));
    else if (a === '--jobs' && i + 1 < argv.length) args.jobs = Math.max(1, Number(argv[++i]));
    else if (a === '--filter' && i + 1 < argv.length) args.filter = argv[++i];
    else if (a === '--max-files' && i + 1 < argv.length) args.maxFiles = Math.max(0, Number(argv[++i]));
    else if (a === '--shard' && i + 1 < argv.length) args.shard = Math.max(0, Number(argv[++i]));
    else if (a === '--nshards' && i + 1 < argv.length) args.nshards = Math.max(1, Number(argv[++i]));
    else if (a === '--out' && i + 1 < argv.length) args.outFile = argv[++i];
    else if (a === '--single') args.single = true;
    else if (a === '--json') args.json = true;
    else if (!a.startsWith('-')) positional.push(a);
  }
  for (const pos of positional) {
    if (!args.dumpsDir) {
      args.dumpsDir = pos;
    } else if (!args.filter && (extractOptFromFilter(pos) || pos.startsWith('_'))) {
      args.filter = pos;
    } else if (!args.baseDir) {
      args.baseDir = pos;
    } else if (!args.filter) {
      args.filter = pos;
    }
  }
  if (!args.baseDir) args.baseDir = args.currentDir;
  args.opts = resolveOptsForFilter(args.opts, args.filter, optsExplicit);
  return args;
}

const revive = (_k, v) => (v && typeof v === 'object' && '__big' in v ? BigInt(v.__big) : v);

export function listDumpFiles(dumpsDir, opt, filter = '', maxFiles = 0) {
  const normalizedOpt = normalizeOptToken(opt);
  const optToken = normalizedOpt ? `_${normalizedOpt}_` : '';
  let files = fs
    .readdirSync(dumpsDir)
    .filter((f) => f.endsWith('.json') && (!optToken || f.includes(optToken)) && (!filter || f.includes(filter)))
    .sort();
  if (maxFiles > 0) files = files.slice(0, maxFiles);
  return files;
}

async function measureSingleCheckout(
  checkoutDir,
  dumpsDir,
  opt,
  warmupRounds,
  warmupFns,
  filter,
  maxFiles,
  shard,
  nshards,
) {
  const cleanViewUrl = pathToFileURL(path.join(checkoutDir, 'js/decompiler/clean-view.js')).href;
  const idaStyleUrl = pathToFileURL(path.join(checkoutDir, 'js/decompiler/ida-style.js')).href;
  const stringLitUrl = pathToFileURL(path.join(checkoutDir, 'js/decompiler/string-literals.js')).href;

  const { formatCleanViewLines } = await import(cleanViewUrl);
  const { idaStyleLines } = await import(idaStyleUrl);
  const { stringLookup } = await import(stringLitUrl);

  const allFiles = listDumpFiles(dumpsDir, opt, filter, maxFiles);
  const files = allFiles.filter((_, idx) => idx % nshards === shard);
  const loaded = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dumpsDir, file), 'utf8'), revive);
      if (data && Array.isArray(data.functions)) loaded.push({ file, data });
    } catch (err) {
      process.stderr.write(`timing: skipping unreadable dump ${file}: ${err.message}\n`);
    }
  }

  const runOne = (d, fn) => {
    const stringAt = stringLookup(new Map(Object.entries(fn.strings || {}).map(([k, v]) => [BigInt(k), v])));
    const symbolFor = (a) => d.symAt?.[Number(a)] ?? null;
    const cleaned = formatCleanViewLines(fn.lines, {
      hideTypedefPrelude: true,
      elideDeadSpills: true,
      foldCalleeSavedSpills: true,
      refineAppleSwift: true,
    });
    const base = Array.isArray(cleaned?.lines) ? cleaned.lines : fn.lines;
    idaStyleLines(base, { hideCompilePrelude: true, stringAt, symbolFor });
  };

  // V8 JIT warm-up: dry-run the first `warmupFns` (default 10) functions before measuring.
  const targetWarmFns = Math.max(0, Number.isFinite(warmupFns) ? warmupFns : DEFAULT_WARMUP_FNS);
  let warmedFunctions = 0;
  if (warmupRounds > 0 && targetWarmFns > 0 && loaded.length > 0) {
    for (let r = 0; r < warmupRounds; r++) {
      let roundCount = 0;
      for (const { data } of loaded) {
        for (const fn of data.functions) {
          if (!fn.lines) continue;
          runOne(data, fn);
          roundCount++;
          warmedFunctions++;
          if (roundCount >= targetWarmFns) break;
        }
        if (roundCount >= targetWarmFns) break;
      }
    }
  }

  const initMem = process.memoryUsage();
  let peakHeapUsedBytes = initMem.heapUsed;
  let peakRssBytes = initMem.rss;

  const records = [];
  for (const { file, data } of loaded) {
    for (const fn of data.functions) {
      if (!fn.lines) continue;
      const t0 = process.hrtime.bigint();
      runOne(data, fn);
      const t1 = process.hrtime.bigint();
      const mem = process.memoryUsage();
      if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
      if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
      const ms = Number(t1 - t0) / 1e6;
      const addrHex = typeof fn.address === 'number' || typeof fn.address === 'bigint'
        ? `0x${fn.address.toString(16)}`
        : String(fn.address ?? '');
      records.push({
        file,
        name: fn.name || addrHex,
        address: addrHex,
        lines: fn.lines.length,
        ms,
      });
    }
  }

  return {
    opt,
    checkoutDir,
    fileCount: loaded.length,
    warmedFunctions,
    peakHeapUsedBytes,
    peakRssBytes,
    records,
  };
}

function spawnShard(checkoutDir, dumpsDir, opt, options, shard, nshards) {
  return new Promise((resolve, reject) => {
    const warmupRounds = Number.isFinite(options.warmup) ? options.warmup : DEFAULT_WARMUP_ROUNDS;
    const warmupFns = Number.isFinite(options.warmupFns) ? options.warmupFns : DEFAULT_WARMUP_FNS;
    const cliArgs = [
      __filename,
      '--single',
      '--dumps', dumpsDir,
      '--opt', opt,
      '--warmup', String(warmupRounds),
      '--warmup-fns', String(warmupFns),
      '--shard', String(shard),
      '--nshards', String(nshards),
    ];
    if (options.filter) cliArgs.push('--filter', options.filter);
    if (options.maxFiles > 0) cliArgs.push('--max-files', String(options.maxFiles));

    const child = spawn(process.execPath, cliArgs, {
      env: { ...process.env, HEXR: checkoutDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`timing shard ${shard}/${nshards} failed for ${checkoutDir} (${opt}): exit=${code}\n${stderr || stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`timing shard ${shard}/${nshards} invalid JSON: ${err.message}\n${stderr}`));
      }
    });
  });
}

async function runCheckoutMeasurement(checkoutDir, dumpsDir, opt, options) {
  const nshards = Math.max(1, options.jobs || 1);
  const shardRuns = await Promise.all(
    Array.from({ length: nshards }, (_, i) => spawnShard(checkoutDir, dumpsDir, opt, options, i, nshards)),
  );
  const records = [];
  let fileCount = 0;
  let warmedFunctions = 0;
  let peakHeapUsedBytes = 0;
  let peakRssBytes = 0;
  for (const s of shardRuns) {
    fileCount += s.fileCount;
    warmedFunctions += s.warmedFunctions || 0;
    if (Number.isFinite(s.peakHeapUsedBytes) && s.peakHeapUsedBytes > peakHeapUsedBytes) {
      peakHeapUsedBytes = s.peakHeapUsedBytes;
    }
    if (Number.isFinite(s.peakRssBytes) && s.peakRssBytes > peakRssBytes) {
      peakRssBytes = s.peakRssBytes;
    }
    for (const r of s.records) records.push(r);
  }
  return {
    opt,
    checkoutDir,
    fileCount,
    warmedFunctions,
    peakHeapUsedBytes,
    peakHeapMb: peakHeapUsedBytes / BYTES_PER_MB,
    peakRssBytes,
    peakRssMb: peakRssBytes / BYTES_PER_MB,
    stats: computeStats(records.map((r) => r.ms)),
    records,
  };
}

export async function runTiming(options) {
  const dumpsDir = path.resolve(options.dumpsDir);
  const baseDir = path.resolve(options.baseDir);
  const currentDir = path.resolve(options.currentDir);
  const warmup = Number.isFinite(options.warmup) ? options.warmup : DEFAULT_WARMUP_ROUNDS;
  const warmupFns = Number.isFinite(options.warmupFns) ? options.warmupFns : DEFAULT_WARMUP_FNS;
  const largeFnLines = Number.isFinite(options.largeFnLines) && options.largeFnLines > 0
    ? options.largeFnLines
    : DEFAULT_LARGE_FN_LINES;
  const opts = resolveOptsForFilter(options.opts, options.filter, true);
  const results = [];

  for (const opt of opts) {
    const baseRun = await runCheckoutMeasurement(baseDir, dumpsDir, opt, { ...options, warmup, warmupFns });
    const curRun = await runCheckoutMeasurement(currentDir, dumpsDir, opt, { ...options, warmup, warmupFns });
    const evaluation = evaluateBudget(baseRun.stats, curRun.stats, options.budget);
    const slowest = topSlowest(curRun.records, baseRun.records, options.top);
    const largeFunctions = summarizeLargeFunctionWorstRatio(curRun.records, baseRun.records, largeFnLines);
    results.push({
      opt,
      fileCount: curRun.fileCount,
      baseWarmupCount: baseRun.warmedFunctions,
      currentWarmupCount: curRun.warmedFunctions,
      basePeakHeapMb: baseRun.peakHeapMb,
      currentPeakHeapMb: curRun.peakHeapMb,
      peakHeapRatio: safeRatio(curRun.peakHeapUsedBytes, baseRun.peakHeapUsedBytes),
      basePeakRssMb: baseRun.peakRssMb,
      currentPeakRssMb: curRun.peakRssMb,
      base: baseRun.stats,
      current: curRun.stats,
      evaluation,
      largeFunctions,
      slowest,
    });
  }

  const pass = results.length > 0 && results.every((r) => r.evaluation.pass);
  return {
    pass,
    budget: options.budget,
    warmup,
    warmupFns,
    largeFnLines,
    filter: options.filter || '',
    maxFiles: options.maxFiles || 0,
    dumpsDir,
    baseDir,
    currentDir,
    results,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dumpsDir) {
    process.stderr.write(
      'Usage: node tools/validation/ida-view/timing.mjs --dumps <dumpdir> [--base <dir>] [--opts O2,O0] [--budget 2.0] [--top 10] [--large-fn-lines 100] [--warmup 1] [--warmup-fns 10] [--jobs 1] [--filter <substr>] [--max-files N] [--json]\n',
    );
    process.exit(2);
  }

  if (args.single) {
    const checkoutDir = path.resolve(process.env.HEXR || args.currentDir);
    const result = await measureSingleCheckout(
      checkoutDir,
      path.resolve(args.dumpsDir),
      args.opt,
      args.warmup,
      args.warmupFns,
      args.filter,
      args.maxFiles,
      args.shard,
      args.nshards,
    );
    process.stdout.write(JSON.stringify(result));
    return;
  }

  const report = await runTiming(args);
  if (args.outFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
    fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2));
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatTimingMarkdown(report) + '\n');
  }
  process.exit(report.pass ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n');
    process.exit(1);
  });
}
