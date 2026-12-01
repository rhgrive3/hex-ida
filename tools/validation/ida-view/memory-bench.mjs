#!/usr/bin/env node
// Measure per-function IDA-style Clean View memory footprint against a baseline checkout (iPad memory budget).
// Each checkout (base / current) and optimization level (O2 / O0) runs in its own isolated Node child process
// with --expose-gc and streaming per-file dump loading/release so Peak RSS / Peak HeapUsed reflect true
// single-process footprint without cross-checkout or all-files-in-memory inflation.
// Usage:
//   node tools/validation/ida-view/memory-bench.mjs --dumps <dumpdir> [--base <dir>] [--current <dir>]
//     [--opts O2,O0] [--top 10] [--warmup 1] [--warmup-fns 10]
//     [--rss-budget-mb 512] [--heap-budget-mb 256] [--ratio-budget 1.5]
//     [--filter <substr>] [--max-files N] [--out <json>] [--md-out <md>] [--json]
//   HEXR=<dir> node tools/validation/ida-view/memory-bench.mjs --single --dumps <dumpdir> --opt O2 [--warmup 1] [--warmup-fns 10]

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_WARMUP_ROUNDS,
  DEFAULT_WARMUP_FNS,
  normalizeOptToken,
  extractOptFromFilter,
  resolveOptsForFilter,
  percentile,
  safeRatio,
  listDumpFiles,
} from './timing.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

export const DEFAULT_MEMORY_BUDGETS = Object.freeze({
  maxRssMb: 512,
  maxHeapMb: 256,
  maxRatio: 1.5,
});

const BYTES_PER_KB = 1024;
const BYTES_PER_MB = 1024 * 1024;

export function bytesToKb(bytes) {
  return Number.isFinite(bytes) ? bytes / BYTES_PER_KB : 0;
}

export function bytesToMb(bytes) {
  return Number.isFinite(bytes) ? bytes / BYTES_PER_MB : 0;
}

export function computeMemorySummary(records, processStats = {}) {
  const list = Array.isArray(records) ? records : [];
  const count = list.length;
  let totalAllocBytes = 0;
  let totalMs = 0;
  const heapDeltas = [];
  const durations = [];
  let maxRecordRss = 0;
  let maxRecordHeap = 0;

  for (let i = 0; i < count; i++) {
    const r = list[i];
    const delta = Number.isFinite(r.heapDeltaBytes) && r.heapDeltaBytes > 0 ? r.heapDeltaBytes : 0;
    const ms = Number.isFinite(r.ms) && r.ms >= 0 ? r.ms : 0;
    totalAllocBytes += delta;
    totalMs += ms;
    heapDeltas.push(delta);
    durations.push(ms);
    if (Number.isFinite(r.rssBytes) && r.rssBytes > maxRecordRss) maxRecordRss = r.rssBytes;
    if (Number.isFinite(r.heapUsedBytes) && r.heapUsedBytes > maxRecordHeap) maxRecordHeap = r.heapUsedBytes;
  }

  const peakRssBytes = Math.max(
    Number.isFinite(processStats.peakRssBytes) ? processStats.peakRssBytes : 0,
    maxRecordRss,
  );
  const peakHeapUsedBytes = Math.max(
    Number.isFinite(processStats.peakHeapUsedBytes) ? processStats.peakHeapUsedBytes : 0,
    maxRecordHeap,
  );
  const baselineRssBytes = Number.isFinite(processStats.baselineRssBytes) ? processStats.baselineRssBytes : 0;
  const baselineHeapUsedBytes = Number.isFinite(processStats.baselineHeapUsedBytes) ? processStats.baselineHeapUsedBytes : 0;

  const sortedDeltas = heapDeltas.slice().sort((a, b) => a - b);
  const sortedMs = durations.slice().sort((a, b) => a - b);
  const meanHeapDeltaBytes = count > 0 ? totalAllocBytes / count : 0;
  const p95HeapDeltaBytes = count > 0 ? percentile(sortedDeltas, 0.95) : 0;
  const maxHeapDeltaBytes = count > 0 ? sortedDeltas[sortedDeltas.length - 1] : 0;
  const meanMs = count > 0 ? totalMs / count : 0;
  const p95Ms = count > 0 ? percentile(sortedMs, 0.95) : 0;

  return {
    count,
    baselineRssBytes,
    baselineRssMb: bytesToMb(baselineRssBytes),
    baselineHeapUsedBytes,
    baselineHeapUsedMb: bytesToMb(baselineHeapUsedBytes),
    peakRssBytes,
    peakRssMb: bytesToMb(peakRssBytes),
    peakHeapUsedBytes,
    peakHeapUsedMb: bytesToMb(peakHeapUsedBytes),
    totalAllocBytes,
    totalAllocMb: bytesToMb(totalAllocBytes),
    meanHeapDeltaBytes,
    meanHeapDeltaKb: bytesToKb(meanHeapDeltaBytes),
    p95HeapDeltaBytes,
    p95HeapDeltaKb: bytesToKb(p95HeapDeltaBytes),
    maxHeapDeltaBytes,
    maxHeapDeltaKb: bytesToKb(maxHeapDeltaBytes),
    totalMs,
    meanMs,
    p95Ms,
  };
}

export function evaluateMemoryBudget(baseSummary, curSummary, budgets = DEFAULT_MEMORY_BUDGETS) {
  const maxRssMb = Number.isFinite(budgets?.maxRssMb) ? budgets.maxRssMb : DEFAULT_MEMORY_BUDGETS.maxRssMb;
  const maxHeapMb = Number.isFinite(budgets?.maxHeapMb) ? budgets.maxHeapMb : DEFAULT_MEMORY_BUDGETS.maxHeapMb;
  const maxRatio = Number.isFinite(budgets?.maxRatio) ? budgets.maxRatio : DEFAULT_MEMORY_BUDGETS.maxRatio;
  const normalizedBudgets = { maxRssMb, maxHeapMb, maxRatio };

  const valid = baseSummary && curSummary && baseSummary.count > 0 && curSummary.count > 0;
  if (!valid) {
    return {
      pass: false,
      budgets: normalizedBudgets,
      reason: 'no_functions_measured',
      reasons: ['no_functions_measured'],
      ratios: {
        peakRss: NaN,
        peakHeapUsed: NaN,
        totalAlloc: NaN,
        meanHeapDelta: NaN,
      },
    };
  }

  const ratios = {
    peakRss: safeRatio(curSummary.peakRssBytes, baseSummary.peakRssBytes),
    peakHeapUsed: safeRatio(curSummary.peakHeapUsedBytes, baseSummary.peakHeapUsedBytes),
    totalAlloc: safeRatio(curSummary.totalAllocBytes, baseSummary.totalAllocBytes),
    meanHeapDelta: safeRatio(curSummary.meanHeapDeltaBytes, baseSummary.meanHeapDeltaBytes),
  };

  const reasons = [];
  if (curSummary.peakRssMb > maxRssMb) {
    reasons.push(`peak RSS ${curSummary.peakRssMb.toFixed(1)} MB > ${maxRssMb.toFixed(1)} MB`);
  }
  if (curSummary.peakHeapUsedMb > maxHeapMb) {
    reasons.push(`peak HeapUsed ${curSummary.peakHeapUsedMb.toFixed(1)} MB > ${maxHeapMb.toFixed(1)} MB`);
  }
  if (ratios.peakRss > maxRatio) {
    reasons.push(`peak RSS ratio ${ratios.peakRss.toFixed(2)}x > ${maxRatio.toFixed(2)}x`);
  }
  if (ratios.peakHeapUsed > maxRatio) {
    reasons.push(`peak HeapUsed ratio ${ratios.peakHeapUsed.toFixed(2)}x > ${maxRatio.toFixed(2)}x`);
  }

  return {
    pass: reasons.length === 0,
    budgets: normalizedBudgets,
    reason: reasons.length ? reasons.join('; ') : 'within_budget',
    reasons,
    ratios,
  };
}

export function topLargeFunctions(curRecords, baseRecords = [], limit = 10) {
  const baseByKey = new Map();
  for (const r of baseRecords) {
    baseByKey.set(`${r.file}::${r.address}`, r);
  }
  return curRecords
    .slice()
    .sort((a, b) => (b.lines - a.lines) || (b.heapDeltaBytes - a.heapDeltaBytes) || (b.ms - a.ms))
    .slice(0, Math.max(0, limit))
    .map((r, idx) => {
      const b = baseByKey.get(`${r.file}::${r.address}`);
      const baseHeapDeltaBytes = b ? b.heapDeltaBytes : null;
      const baseMs = b ? b.ms : null;
      return {
        rank: idx + 1,
        file: r.file,
        name: r.name,
        address: r.address,
        lines: r.lines,
        curHeapDeltaBytes: r.heapDeltaBytes,
        curHeapDeltaKb: bytesToKb(r.heapDeltaBytes),
        baseHeapDeltaBytes,
        baseHeapDeltaKb: baseHeapDeltaBytes !== null ? bytesToKb(baseHeapDeltaBytes) : null,
        heapRatio: baseHeapDeltaBytes !== null ? safeRatio(r.heapDeltaBytes, baseHeapDeltaBytes) : null,
        curMs: r.ms,
        baseMs,
        msRatio: baseMs !== null ? safeRatio(r.ms, baseMs) : null,
      };
    });
}

function fmtNum(v, digits = 2) {
  return Number.isFinite(v) ? v.toFixed(digits) : 'N/A';
}

function fmtRatio(v) {
  return Number.isFinite(v) ? `${v.toFixed(2)}x` : 'N/A';
}

export function formatMemoryMarkdown(report) {
  const budgets = report.budgets || DEFAULT_MEMORY_BUDGETS;
  const lines = [];
  lines.push(
    `### Memory Budget Check (iPad limits: Peak RSS <= ${fmtNum(budgets.maxRssMb, 0)} MB, Peak Heap <= ${fmtNum(budgets.maxHeapMb, 0)} MB, Ratio <= ${fmtNum(budgets.maxRatio, 2)}x)`,
  );
  lines.push('');
  lines.push(`- Base checkout: \`${report.baseDir}\``);
  lines.push(`- Current checkout: \`${report.currentDir}\``);
  lines.push(`- Dumps directory: \`${report.dumpsDir}\``);
  if (report.filter) lines.push(`- Filter: \`${report.filter}\``);
  if (report.isolated) {
    const releaseNote = report.streamingRelease ? ', streaming 1 dump file at a time with file-boundary GC' : '';
    lines.push(`- Process isolation: separate Node child processes per checkout & opt${releaseNote}`);
  }
  if (Number.isFinite(report.warmup) && report.warmup > 0) {
    const wf = Number.isFinite(report.warmupFns) ? report.warmupFns : DEFAULT_WARMUP_FNS;
    lines.push(`- V8 JIT warm-up: ${report.warmup} round(s) x first ${wf} functions (per checkout)`);
  }
  if (report.maxFiles > 0) lines.push(`- Max files per opt: ${report.maxFiles}`);
  lines.push(`- Overall: **${report.pass ? 'PASS' : 'FAIL'}**`);
  lines.push('');
  lines.push('| Opt | Files | Functions | Metric | Base | Current | Ratio | Status |');
  lines.push('| --- | ---: | ---: | --- | ---: | ---: | ---: | --- |');

  const metricRows = [
    ['Peak RSS (MB)', 'peakRssMb', 'peakRss', 2],
    ['Peak HeapUsed (MB)', 'peakHeapUsedMb', 'peakHeapUsed', 2],
    ['Total Alloc Delta (MB)', 'totalAllocMb', 'totalAlloc', 2],
    ['Mean Heap Delta / fn (KB)', 'meanHeapDeltaKb', 'meanHeapDelta', 2],
  ];

  for (const optRes of report.results) {
    const status = optRes.evaluation.pass ? 'PASS' : 'FAIL';
    for (let i = 0; i < metricRows.length; i++) {
      const [label, key, rKey, digits] = metricRows[i];
      const optCell = i === 0 ? optRes.opt : '';
      const filesCell = i === 0 ? String(optRes.fileCount) : '';
      const fnCell = i === 0 ? String(optRes.current.count) : '';
      const statusCell = i === 0 ? `**${status}**` : '';
      lines.push(
        `| ${optCell} | ${filesCell} | ${fnCell} | ${label} | ${fmtNum(optRes.base[key], digits)} | ${fmtNum(optRes.current[key], digits)} | ${fmtRatio(optRes.evaluation.ratios[rKey])} | ${statusCell} |`,
      );
    }
    if (!optRes.evaluation.pass && optRes.evaluation.reason) {
      lines.push(`| ${optRes.opt} | | | Failure Reason | | | | ${optRes.evaluation.reason} |`);
    }
  }

  for (const optRes of report.results) {
    const top = Array.isArray(optRes.topLarge) ? optRes.topLarge : [];
    lines.push('');
    lines.push(`#### Top ${top.length} Largest Functions — Heap Delta & Time (${optRes.opt})`);
    lines.push('');
    if (top.length === 0) {
      lines.push('_No functions measured._');
      continue;
    }
    lines.push('| # | Function | Dump | Lines | Base Heap Δ (KB) | Cur Heap Δ (KB) | Heap Ratio | Base (ms) | Cur (ms) | Time Ratio |');
    lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const fn of top) {
      lines.push(
        `| ${fn.rank} | \`${fn.name}\` (${fn.address}) | \`${fn.file}\` | ${fn.lines} | ${fn.baseHeapDeltaKb !== null ? fmtNum(fn.baseHeapDeltaKb, 1) : 'N/A'} | ${fmtNum(fn.curHeapDeltaKb, 1)} | ${fn.heapRatio !== null ? fmtRatio(fn.heapRatio) : 'N/A'} | ${fn.baseMs !== null ? fmtNum(fn.baseMs, 3) : 'N/A'} | ${fmtNum(fn.curMs, 3)} | ${fn.msRatio !== null ? fmtRatio(fn.msRatio) : 'N/A'} |`,
      );
    }
  }

  return lines.join('\n');
}

export function parseMemoryArgs(argv) {
  const args = {
    dumpsDir: process.env.DUMPS || '',
    baseDir: process.env.HEXR || process.env.HEX_BASE || '',
    currentDir: REPO_ROOT,
    opts: ['O2', 'O0'],
    top: 10,
    warmup: DEFAULT_WARMUP_ROUNDS,
    warmupFns: DEFAULT_WARMUP_FNS,
    rssBudgetMb: DEFAULT_MEMORY_BUDGETS.maxRssMb,
    heapBudgetMb: DEFAULT_MEMORY_BUDGETS.maxHeapMb,
    ratioBudget: DEFAULT_MEMORY_BUDGETS.maxRatio,
    filter: '',
    maxFiles: 0,
    single: false,
    opt: 'O2',
    json: false,
    outFile: '',
    mdOutFile: '',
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
    else if (a === '--top' && i + 1 < argv.length) args.top = Math.max(0, Number(argv[++i]));
    else if (a === '--warmup' && i + 1 < argv.length) args.warmup = Math.max(0, Number(argv[++i]));
    else if (a === '--warmup-fns' && i + 1 < argv.length) args.warmupFns = Math.max(0, Number(argv[++i]));
    else if (a === '--rss-budget-mb' && i + 1 < argv.length) args.rssBudgetMb = Number(argv[++i]);
    else if (a === '--heap-budget-mb' && i + 1 < argv.length) args.heapBudgetMb = Number(argv[++i]);
    else if (a === '--ratio-budget' && i + 1 < argv.length) args.ratioBudget = Number(argv[++i]);
    else if (a === '--filter' && i + 1 < argv.length) args.filter = argv[++i];
    else if (a === '--max-files' && i + 1 < argv.length) args.maxFiles = Math.max(0, Number(argv[++i]));
    else if (a === '--out' && i + 1 < argv.length) args.outFile = argv[++i];
    else if (a === '--md-out' && i + 1 < argv.length) args.mdOutFile = argv[++i];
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

async function measureSingleCheckout(
  checkoutDir,
  dumpsDir,
  opt,
  warmupRounds,
  warmupFns,
  filter,
  maxFiles,
) {
  const cleanViewUrl = pathToFileURL(path.join(checkoutDir, 'js/decompiler/clean-view.js')).href;
  const idaStyleUrl = pathToFileURL(path.join(checkoutDir, 'js/decompiler/ida-style.js')).href;
  const stringLitUrl = pathToFileURL(path.join(checkoutDir, 'js/decompiler/string-literals.js')).href;

  const { formatCleanViewLines } = await import(cleanViewUrl);
  const { idaStyleLines } = await import(idaStyleUrl);
  const { stringLookup } = await import(stringLitUrl);

  const files = listDumpFiles(dumpsDir, opt, filter, maxFiles);
  const readDump = (file) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dumpsDir, file), 'utf8'), revive);
      if (data && Array.isArray(data.functions)) return data;
    } catch (err) {
      process.stderr.write(`memory-bench: skipping unreadable dump ${file}: ${err.message}\n`);
    }
    return null;
  };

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

  const targetWarmFns = Math.max(0, Number.isFinite(warmupFns) ? warmupFns : DEFAULT_WARMUP_FNS);
  let warmedFunctions = 0;
  if (warmupRounds > 0 && targetWarmFns > 0 && files.length > 0) {
    for (let r = 0; r < warmupRounds; r++) {
      let roundCount = 0;
      for (const file of files) {
        let data = readDump(file);
        if (!data) continue;
        for (const fn of data.functions) {
          if (!fn.lines) continue;
          runOne(data, fn);
          roundCount++;
          warmedFunctions++;
          if (roundCount >= targetWarmFns) break;
        }
        data = null;
        if (roundCount >= targetWarmFns) break;
      }
    }
  }

  const gcExposed = typeof globalThis.gc === 'function';
  let gcCollections = 0;
  if (gcExposed) {
    globalThis.gc();
    gcCollections++;
  }
  const baseMem = process.memoryUsage();
  let peakRssBytes = baseMem.rss;
  let peakHeapUsedBytes = baseMem.heapUsed;

  const records = [];
  let fileCount = 0;
  for (const file of files) {
    let data = readDump(file);
    if (!data) continue;
    fileCount++;
    for (const fn of data.functions) {
      if (!fn.lines) continue;
      const m0 = process.memoryUsage();
      if (m0.rss > peakRssBytes) peakRssBytes = m0.rss;
      if (m0.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = m0.heapUsed;

      const t0 = process.hrtime.bigint();
      runOne(data, fn);
      const t1 = process.hrtime.bigint();

      const m1 = process.memoryUsage();
      if (m1.rss > peakRssBytes) peakRssBytes = m1.rss;
      if (m1.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = m1.heapUsed;

      const ms = Number(t1 - t0) / 1e6;
      const heapDeltaBytes = Math.max(0, m1.heapUsed - m0.heapUsed);
      const addrHex = typeof fn.address === 'number' || typeof fn.address === 'bigint'
        ? `0x${fn.address.toString(16)}`
        : String(fn.address ?? '');
      records.push({
        file,
        name: fn.name || addrHex,
        address: addrHex,
        lines: fn.lines.length,
        ms,
        heapDeltaBytes,
        rssBytes: m1.rss,
        heapUsedBytes: m1.heapUsed,
      });
    }
    // Release parsed dump at file boundary so multi-file benchmark does not retain all dumps in heap.
    data = null;
    if (gcExposed) {
      globalThis.gc();
      gcCollections++;
    }
  }

  return {
    opt,
    checkoutDir,
    pid: process.pid,
    isolated: true,
    streamingRelease: true,
    fileCount,
    warmedFunctions,
    gcExposed,
    gcCollections,
    processStats: {
      baselineRssBytes: baseMem.rss,
      baselineHeapUsedBytes: baseMem.heapUsed,
      peakRssBytes,
      peakHeapUsedBytes,
    },
    records,
  };
}

function spawnCheckout(checkoutDir, dumpsDir, opt, options) {
  return new Promise((resolve, reject) => {
    const warmupRounds = Number.isFinite(options.warmup) ? options.warmup : DEFAULT_WARMUP_ROUNDS;
    const warmupFns = Number.isFinite(options.warmupFns) ? options.warmupFns : DEFAULT_WARMUP_FNS;
    const cliArgs = [
      '--expose-gc',
      __filename,
      '--single',
      '--dumps', dumpsDir,
      '--opt', opt,
      '--warmup', String(warmupRounds),
      '--warmup-fns', String(warmupFns),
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
        reject(new Error(`memory-bench failed for ${checkoutDir} (${opt}): exit=${code}\n${stderr || stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`memory-bench invalid JSON for ${checkoutDir} (${opt}): ${err.message}\n${stderr}`));
      }
    });
  });
}

export async function runMemoryBench(options) {
  const dumpsDir = path.resolve(options.dumpsDir);
  const baseDir = path.resolve(options.baseDir);
  const currentDir = path.resolve(options.currentDir);
  const warmup = Number.isFinite(options.warmup) ? options.warmup : DEFAULT_WARMUP_ROUNDS;
  const warmupFns = Number.isFinite(options.warmupFns) ? options.warmupFns : DEFAULT_WARMUP_FNS;
  const opts = resolveOptsForFilter(options.opts, options.filter, true);
  const budgets = {
    maxRssMb: Number.isFinite(options.rssBudgetMb) ? options.rssBudgetMb : DEFAULT_MEMORY_BUDGETS.maxRssMb,
    maxHeapMb: Number.isFinite(options.heapBudgetMb) ? options.heapBudgetMb : DEFAULT_MEMORY_BUDGETS.maxHeapMb,
    maxRatio: Number.isFinite(options.ratioBudget) ? options.ratioBudget : DEFAULT_MEMORY_BUDGETS.maxRatio,
  };
  const topLimit = Number.isFinite(options.top) ? options.top : 10;

  const results = [];
  for (const opt of opts) {
    const baseRun = await spawnCheckout(baseDir, dumpsDir, opt, { ...options, warmup, warmupFns });
    const curRun = await spawnCheckout(currentDir, dumpsDir, opt, { ...options, warmup, warmupFns });
    const baseSummary = computeMemorySummary(baseRun.records, baseRun.processStats);
    const curSummary = computeMemorySummary(curRun.records, curRun.processStats);
    const evaluation = evaluateMemoryBudget(baseSummary, curSummary, budgets);
    const topLarge = topLargeFunctions(curRun.records, baseRun.records, topLimit);
    results.push({
      opt,
      fileCount: curRun.fileCount,
      basePid: baseRun.pid,
      currentPid: curRun.pid,
      isolated: Boolean(
        baseRun.isolated &&
        curRun.isolated &&
        baseRun.pid !== curRun.pid &&
        baseRun.pid !== process.pid &&
        curRun.pid !== process.pid,
      ),
      streamingRelease: Boolean(baseRun.streamingRelease && curRun.streamingRelease),
      baseWarmupCount: baseRun.warmedFunctions,
      currentWarmupCount: curRun.warmedFunctions,
      gcExposed: Boolean(baseRun.gcExposed && curRun.gcExposed),
      gcCollections: {
        base: baseRun.gcCollections || 0,
        current: curRun.gcCollections || 0,
      },
      base: baseSummary,
      current: curSummary,
      evaluation,
      topLarge,
    });
  }

  const pass = results.length > 0 && results.every((r) => r.evaluation.pass);
  return {
    pass,
    isolated: results.length > 0 && results.every((r) => r.isolated),
    streamingRelease: results.length > 0 && results.every((r) => r.streamingRelease),
    parentPid: process.pid,
    budgets,
    warmup,
    warmupFns,
    filter: options.filter || '',
    maxFiles: options.maxFiles || 0,
    dumpsDir,
    baseDir,
    currentDir,
    results,
  };
}

async function main() {
  const args = parseMemoryArgs(process.argv.slice(2));
  if (!args.dumpsDir) {
    process.stderr.write(
      'Usage: node tools/validation/ida-view/memory-bench.mjs --dumps <dumpdir> [--base <dir>] [--current <dir>] [--opts O2,O0] [--top 10] [--warmup 1] [--warmup-fns 10] [--rss-budget-mb 512] [--heap-budget-mb 256] [--ratio-budget 1.5] [--filter <substr>] [--max-files N] [--out <json>] [--md-out <md>] [--json]\n',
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
    );
    process.stdout.write(JSON.stringify(result));
    return;
  }

  const report = await runMemoryBench(args);
  const md = formatMemoryMarkdown(report);
  if (args.outFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
    fs.writeFileSync(args.outFile, JSON.stringify(report, null, 2));
  }
  if (args.mdOutFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.mdOutFile)), { recursive: true });
    fs.writeFileSync(args.mdOutFile, md + '\n');
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(md + '\n');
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
