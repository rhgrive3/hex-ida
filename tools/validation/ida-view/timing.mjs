#!/usr/bin/env node
// Measure per-function IDA-style Clean View timing against a baseline checkout (iPad 2.0x budget).
// Usage:
//   node tools/validation/ida-view/timing.mjs --dumps <dumpdir> [--base <dir>] [--opts O2,O0] [--budget 2.0] [--top 10] [--jobs 1] [--filter <substr>] [--max-files N] [--json]
//   HEXR=<dir> node tools/validation/ida-view/timing.mjs --single --dumps <dumpdir> --opt O2 [--shard 0 --nshards 1] [--warmup 1]

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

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

function fmtMs(v) {
  return Number.isFinite(v) ? v.toFixed(3) : 'N/A';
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
  if (report.filter) lines.push(`- Extra filter: \`${report.filter}\``);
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
    warmup: 1,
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

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dumps' && i + 1 < argv.length) args.dumpsDir = argv[++i];
    else if (a === '--base' && i + 1 < argv.length) args.baseDir = argv[++i];
    else if (a === '--current' && i + 1 < argv.length) args.currentDir = argv[++i];
    else if (a === '--opts' && i + 1 < argv.length) args.opts = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--opt' && i + 1 < argv.length) args.opt = argv[++i];
    else if (a === '--budget' && i + 1 < argv.length) args.budget = Number(argv[++i]);
    else if (a === '--top' && i + 1 < argv.length) args.top = Number(argv[++i]);
    else if (a === '--warmup' && i + 1 < argv.length) args.warmup = Number(argv[++i]);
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
  if (!args.dumpsDir && positional.length > 0) args.dumpsDir = positional[0];
  if (!args.baseDir && positional.length > 1) args.baseDir = positional[1];
  if (!args.baseDir) args.baseDir = args.currentDir;
  return args;
}

const revive = (_k, v) => (v && typeof v === 'object' && '__big' in v ? BigInt(v.__big) : v);

function listDumpFiles(dumpsDir, opt, filter = '', maxFiles = 0) {
  const optToken = opt ? `_${opt}_` : '';
  let files = fs
    .readdirSync(dumpsDir)
    .filter((f) => f.endsWith('.json') && (!optToken || f.includes(optToken)) && (!filter || f.includes(filter)))
    .sort();
  if (maxFiles > 0) files = files.slice(0, maxFiles);
  return files;
}

async function measureSingleCheckout(checkoutDir, dumpsDir, opt, warmupRounds, filter, maxFiles, shard, nshards) {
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

  if (warmupRounds > 0 && loaded.length > 0) {
    for (let r = 0; r < warmupRounds; r++) {
      let warmCount = 0;
      for (const { data } of loaded) {
        for (const fn of data.functions) {
          if (!fn.lines) continue;
          runOne(data, fn);
          warmCount++;
          if (warmCount >= 10) break;
        }
        if (warmCount >= 10) break;
      }
    }
  }

  const records = [];
  for (const { file, data } of loaded) {
    for (const fn of data.functions) {
      if (!fn.lines) continue;
      const t0 = process.hrtime.bigint();
      runOne(data, fn);
      const t1 = process.hrtime.bigint();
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
    records,
  };
}

function spawnShard(checkoutDir, dumpsDir, opt, options, shard, nshards) {
  return new Promise((resolve, reject) => {
    const cliArgs = [
      __filename,
      '--single',
      '--dumps', dumpsDir,
      '--opt', opt,
      '--warmup', String(options.warmup),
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
  for (const s of shardRuns) {
    fileCount += s.fileCount;
    for (const r of s.records) records.push(r);
  }
  return {
    opt,
    checkoutDir,
    fileCount,
    stats: computeStats(records.map((r) => r.ms)),
    records,
  };
}

export async function runTiming(options) {
  const dumpsDir = path.resolve(options.dumpsDir);
  const baseDir = path.resolve(options.baseDir);
  const currentDir = path.resolve(options.currentDir);
  const results = [];

  for (const opt of options.opts) {
    const baseRun = await runCheckoutMeasurement(baseDir, dumpsDir, opt, options);
    const curRun = await runCheckoutMeasurement(currentDir, dumpsDir, opt, options);
    const evaluation = evaluateBudget(baseRun.stats, curRun.stats, options.budget);
    const slowest = topSlowest(curRun.records, baseRun.records, options.top);
    results.push({
      opt,
      fileCount: curRun.fileCount,
      base: baseRun.stats,
      current: curRun.stats,
      evaluation,
      slowest,
    });
  }

  const pass = results.length > 0 && results.every((r) => r.evaluation.pass);
  return {
    pass,
    budget: options.budget,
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
      'Usage: node tools/validation/ida-view/timing.mjs --dumps <dumpdir> [--base <dir>] [--opts O2,O0] [--budget 2.0] [--top 10] [--jobs 1] [--filter <substr>] [--max-files N] [--json]\n',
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
