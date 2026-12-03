#!/usr/bin/env node
// Unified IDA-style Clean View validation gate.
// Runs:
//   1. npm run lint
//   2. node --test tests/decompiler/ida-*.test.mjs
//   3. O2 & O0 metrics.py comparison (Base vs Current vs IDA + IDA achievement dashboard)
//   4. timing.mjs (iPad 2.0x budget check + slowest top 10)
//   5. Optional --meaning: cf-diff (with 1-parallel TIMEOUT auto-retry & separated breakdown),
//      cf-compile, he-eval sequentially per phase (<=4 concurrent, ulimit -c 0)
//
// Usage:
//   node tools/validation/ida-view/gate.mjs --dumps <dumpdir> --base <basedir> --out <outdir> [--he <hedir>] [--meaning] [--reexec-check] [--ida-pass-count] [--summary-md [path]] [--from-json <summary.json>] [--shards 4] [--jobs 4] [--meaning-jobs 4] [--budget 2.0]

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatTimingMarkdown, normalizeOptToken, resolveOptsForFilter } from './timing.mjs';
import { DEFAULT_MEMORY_BUDGETS, formatMemoryMarkdown } from './memory-bench.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

export const DEFAULT_MEANING_CONCURRENCY = 4;
export const DEFAULT_BASE_LABEL = '906a65d';
export const DEFAULT_TIMING_BUDGET = 2.0;

const IDA_METRIC_RULES = {
  Lines: { cmp: 'le', target: '<= IDA', passLabel: 'BEAT', failLabel: 'GAP' },
  Casts: { cmp: 'le', target: '<= IDA', passLabel: 'BEAT', failLabel: 'GAP' },
  Strings: { cmp: 'ge', target: '>= IDA', passLabel: 'BEAT', failLabel: 'GAP' },
  PtrParams: { cmp: 'ge', target: '>= IDA', passLabel: 'BEAT', failLabel: 'GAP' },
};

export const IDA_METRIC_KEYS = ['Lines', 'Casts', 'Strings', 'PtrParams'];
export const REEXEC_TEST_NAME_PATTERN = 'liftReexecutable|reexecutable';

export function formatIdaGap(curVal, idaVal) {
  if (!Number.isFinite(curVal) || !Number.isFinite(idaVal)) return 'N/A';
  const delta = curVal - idaVal;
  const signed = delta > 0 ? `+${delta}` : String(delta);
  if (idaVal === 0) return signed;
  const pct = (delta / idaVal) * 100;
  const pctStr = pct > 0 ? `+${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
  return `${signed} (${pctStr})`;
}

export function evaluateIdaMetric(metricName, curVal, idaVal) {
  const rule = IDA_METRIC_RULES[metricName];
  if (!rule || !Number.isFinite(curVal) || !Number.isFinite(idaVal)) {
    return {
      metric: metricName,
      current: curVal,
      ida: idaVal,
      delta: NaN,
      gap: NaN,
      gapPct: NaN,
      formattedGap: 'N/A',
      pass: false,
      verdict: 'N/A',
      label: 'N/A',
      checkmark: '❌',
      target: rule?.target || 'N/A',
      rule: rule?.cmp || 'unknown',
    };
  }
  const pass = rule.cmp === 'le' ? curVal <= idaVal : curVal >= idaVal;
  const delta = curVal - idaVal;
  const gap = pass ? 0 : (rule.cmp === 'le' ? curVal - idaVal : idaVal - curVal);
  const gapPct = idaVal !== 0 ? (delta / idaVal) * 100 : null;
  const verdict = pass ? rule.passLabel : rule.failLabel;
  return {
    metric: metricName,
    current: curVal,
    ida: idaVal,
    delta,
    gap,
    gapPct,
    formattedGap: formatIdaGap(curVal, idaVal),
    pass,
    verdict,
    label: verdict,
    checkmark: pass ? '✅' : '❌',
    target: rule.target,
    rule: rule.cmp,
  };
}

export function evaluateIdaMetrics(metricsMap) {
  const perMetric = {};
  const gaps = {};
  const failedMetrics = [];
  let passed = 0;
  for (const k of IDA_METRIC_KEYS) {
    const entry = metricsMap?.[k];
    const res = evaluateIdaMetric(k, entry ? entry.hex : NaN, entry ? entry.ida : NaN);
    perMetric[k] = res;
    gaps[k] = res.gap;
    if (res.pass) passed++;
    else failedMetrics.push(k);
  }
  const pass = failedMetrics.length === 0;
  return {
    pass,
    verdict: pass ? 'BEAT' : 'GAP',
    checkmark: pass ? '✅' : '❌',
    passed,
    total: IDA_METRIC_KEYS.length,
    failedMetrics,
    gaps,
    perMetric,
  };
}

export function evaluateIdaPassCount(metricsResults) {
  const list = Array.isArray(metricsResults) ? metricsResults : [];
  const perOpt = [];
  const remaining = [];
  let beaten = 0;
  let total = 0;

  for (const item of list) {
    const idaSummary = evaluateIdaMetrics(item.current?.metrics);
    beaten += idaSummary.passed;
    total += idaSummary.total;
    const metrics = {};
    for (const k of IDA_METRIC_KEYS) {
      const m = idaSummary.perMetric[k];
      const formattedDelta = Number.isFinite(m.delta)
        ? (m.delta > 0 ? `+${m.delta}` : String(m.delta))
        : 'N/A';
      metrics[k] = {
        current: m.current,
        ida: m.ida,
        delta: m.delta,
        remaining: m.gap,
        pass: m.pass,
        verdict: m.verdict,
        target: m.target,
        formattedDelta,
      };
      if (!m.pass) {
        remaining.push({
          opt: item.opt,
          metric: k,
          current: m.current,
          ida: m.ida,
          delta: m.delta,
          remaining: m.gap,
          target: m.target,
          formattedDelta,
        });
      }
    }
    perOpt.push({
      opt: item.opt,
      beaten: idaSummary.passed,
      total: idaSummary.total,
      metrics,
    });
  }

  return {
    beaten,
    total,
    allBeaten: total > 0 && beaten === total,
    summaryLabel: `${beaten}/${total} IDA targets beaten`,
    perOpt,
    remaining,
  };
}

export function formatIdaPassCountLine(metricsResults) {
  const res = evaluateIdaPassCount(metricsResults);
  if (res.total === 0) {
    return `${res.summaryLabel} (no metrics available)`;
  }
  const optSegments = res.perOpt.map((entry) => {
    const metricParts = IDA_METRIC_KEYS.map((k) => {
      const m = entry.metrics[k];
      return `${k} ${m.formattedDelta} (${m.verdict})`;
    });
    return `${entry.opt}: ${metricParts.join(', ')}`;
  });
  return `${res.summaryLabel} | ${optSegments.join(' | ')}`;
}

export function evaluateMetricRegression(metricName, baseVal, curVal) {
  const rule = IDA_METRIC_RULES[metricName];
  if (!rule || !Number.isFinite(baseVal) || !Number.isFinite(curVal)) {
    return {
      metric: metricName,
      base: baseVal,
      current: curVal,
      delta: NaN,
      regressed: false,
      missing: true,
      pass: false,
      checkmark: '❌',
      rule: rule?.cmp || 'unknown',
    };
  }
  const delta = curVal - baseVal;
  const regressed = rule.cmp === 'le' ? curVal > baseVal : curVal < baseVal;
  const pass = !regressed;
  return {
    metric: metricName,
    base: baseVal,
    current: curVal,
    delta,
    regressed,
    missing: false,
    pass,
    checkmark: pass ? '✅' : '❌',
    rule: rule.cmp,
  };
}

export function evaluateMetricRegressions(baseMetrics, curMetrics) {
  const perMetric = {};
  const regressedMetrics = [];
  const missingMetrics = [];
  for (const k of IDA_METRIC_KEYS) {
    const b = baseMetrics?.[k];
    const c = curMetrics?.[k];
    const res = evaluateMetricRegression(k, b ? b.hex : NaN, c ? c.hex : NaN);
    perMetric[k] = res;
    if (res.regressed) regressedMetrics.push(k);
    if (res.missing) missingMetrics.push(k);
  }
  const pass = regressedMetrics.length === 0 && missingMetrics.length === 0;
  return {
    pass,
    regressed: regressedMetrics.length > 0,
    checkmark: pass ? '✅' : '❌',
    regressedMetrics,
    missingMetrics,
    perMetric,
  };
}

export function evaluateAllMetricRegressions(metricsResults) {
  const list = Array.isArray(metricsResults) ? metricsResults : [];
  const regressions = [];
  const missing = [];
  const perOpt = [];
  for (const item of list) {
    const check = evaluateMetricRegressions(item.base?.metrics, item.current?.metrics);
    perOpt.push({ opt: item.opt, ...check });
    for (const metric of check.regressedMetrics) {
      const m = check.perMetric[metric];
      regressions.push({ opt: item.opt, metric, base: m.base, current: m.current, delta: m.delta });
    }
    for (const metric of check.missingMetrics) {
      missing.push({ opt: item.opt, metric });
    }
  }
  const pass = list.length > 0 && regressions.length === 0 && missing.length === 0;
  return {
    pass,
    regressed: regressions.length > 0,
    checkmark: pass ? '✅' : '❌',
    regressions,
    missing,
    perOpt,
  };
}

export function evaluateTimingBudgetCheck(timingReport, budget = DEFAULT_TIMING_BUDGET) {
  const limit = Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_TIMING_BUDGET;
  if (!timingReport || !Array.isArray(timingReport.results) || timingReport.results.length === 0) {
    return {
      pass: false,
      budget: limit,
      checkmark: '❌',
      failures: ['missing timing report'],
      perOpt: [],
    };
  }
  const failures = [];
  const perOpt = [];
  for (const r of timingReport.results) {
    const meanRatio = r.evaluation?.ratios?.mean;
    const p95Ratio = r.evaluation?.ratios?.p95;
    const meanPass = Number.isFinite(meanRatio) && meanRatio <= limit;
    const p95Pass = Number.isFinite(p95Ratio) && p95Ratio <= limit;
    const evalPass = r.evaluation?.pass !== false;
    const optFailures = [];
    if (!meanPass) {
      optFailures.push(
        `${r.opt} mean ratio ${Number.isFinite(meanRatio) ? `${meanRatio.toFixed(2)}x` : 'N/A'} > ${limit.toFixed(2)}x`,
      );
    }
    if (!p95Pass) {
      optFailures.push(
        `${r.opt} p95 ratio ${Number.isFinite(p95Ratio) ? `${p95Ratio.toFixed(2)}x` : 'N/A'} > ${limit.toFixed(2)}x`,
      );
    }
    if (optFailures.length === 0 && !evalPass) {
      optFailures.push(`${r.opt} ${r.evaluation?.reason || 'exceeded timing budget'}`);
    }
    const pass = optFailures.length === 0;
    failures.push(...optFailures);
    perOpt.push({
      opt: r.opt,
      functions: r.current?.count ?? 0,
      meanRatio,
      p95Ratio,
      pass,
      checkmark: pass ? '✅' : '❌',
      failures: optFailures,
    });
  }
  if (timingReport.pass === false && failures.length === 0) {
    failures.push('timing report marked failed');
  }
  const pass = failures.length === 0;
  return {
    pass,
    budget: limit,
    checkmark: pass ? '✅' : '❌',
    failures,
    perOpt,
  };
}

export function evaluateMemoryBudgetCheck(memoryReport) {
  if (!memoryReport || !Array.isArray(memoryReport.results) || memoryReport.results.length === 0) {
    return {
      pass: false,
      checkmark: '❌',
      budgets: memoryReport?.budgets || DEFAULT_MEMORY_BUDGETS,
      failures: ['missing memory report'],
      perOpt: [],
    };
  }
  const budgets = {
    maxRssMb: Number.isFinite(memoryReport.budgets?.maxRssMb)
      ? memoryReport.budgets.maxRssMb
      : DEFAULT_MEMORY_BUDGETS.maxRssMb,
    maxHeapMb: Number.isFinite(memoryReport.budgets?.maxHeapMb)
      ? memoryReport.budgets.maxHeapMb
      : DEFAULT_MEMORY_BUDGETS.maxHeapMb,
    maxRatio: Number.isFinite(memoryReport.budgets?.maxRatio)
      ? memoryReport.budgets.maxRatio
      : DEFAULT_MEMORY_BUDGETS.maxRatio,
  };
  const failures = [];
  const perOpt = [];
  for (const r of memoryReport.results) {
    const peakRssMb = r.current?.peakRssMb;
    const peakHeapUsedMb = r.current?.peakHeapUsedMb;
    const totalAllocMb = r.current?.totalAllocMb;
    const rssRatio = r.evaluation?.ratios?.peakRss;
    const heapRatio = r.evaluation?.ratios?.peakHeapUsed;
    const allocRatio = r.evaluation?.ratios?.totalAlloc;
    const optFailures = [];
    if (!Number.isFinite(peakRssMb) || peakRssMb > budgets.maxRssMb) {
      optFailures.push(
        `${r.opt} peak RSS ${Number.isFinite(peakRssMb) ? `${peakRssMb.toFixed(1)} MB` : 'N/A'} > ${budgets.maxRssMb.toFixed(1)} MB`,
      );
    }
    if (!Number.isFinite(peakHeapUsedMb) || peakHeapUsedMb > budgets.maxHeapMb) {
      optFailures.push(
        `${r.opt} peak HeapUsed ${Number.isFinite(peakHeapUsedMb) ? `${peakHeapUsedMb.toFixed(1)} MB` : 'N/A'} > ${budgets.maxHeapMb.toFixed(1)} MB`,
      );
    }
    if (!Number.isFinite(rssRatio) || rssRatio > budgets.maxRatio) {
      optFailures.push(
        `${r.opt} peak RSS ratio ${Number.isFinite(rssRatio) ? `${rssRatio.toFixed(2)}x` : 'N/A'} > ${budgets.maxRatio.toFixed(2)}x`,
      );
    }
    if (!Number.isFinite(heapRatio) || heapRatio > budgets.maxRatio) {
      optFailures.push(
        `${r.opt} peak HeapUsed ratio ${Number.isFinite(heapRatio) ? `${heapRatio.toFixed(2)}x` : 'N/A'} > ${budgets.maxRatio.toFixed(2)}x`,
      );
    }
    if (optFailures.length === 0 && r.evaluation?.pass === false) {
      optFailures.push(`${r.opt} ${r.evaluation?.reason || 'exceeded memory budget'}`);
    }
    const pass = optFailures.length === 0;
    failures.push(...optFailures);
    perOpt.push({
      opt: r.opt,
      functions: r.current?.count ?? 0,
      peakRssMb,
      peakHeapUsedMb,
      totalAllocMb,
      rssRatio,
      heapRatio,
      allocRatio,
      pass,
      checkmark: pass ? '✅' : '❌',
      failures: optFailures,
    });
  }
  if (memoryReport.pass === false && failures.length === 0) {
    failures.push('memory report marked failed');
  }
  const pass = failures.length === 0;
  return {
    pass,
    checkmark: pass ? '✅' : '❌',
    budgets,
    failures,
    perOpt,
  };
}

export function evaluateGateRegressions({ metrics = [], timing = null, memory = null, budget = DEFAULT_TIMING_BUDGET } = {}) {
  const metricCheck = Array.isArray(metrics) && metrics.length > 0
    ? evaluateAllMetricRegressions(metrics)
    : { pass: true, regressed: false, checkmark: '✅', regressions: [], missing: [], perOpt: [] };
  const timingCheck = timing ? evaluateTimingBudgetCheck(timing, budget) : null;
  const memoryCheck = memory ? evaluateMemoryBudgetCheck(memory) : null;
  const failures = [];
  for (const reg of metricCheck.regressions) {
    const sign = reg.delta > 0 ? `+${reg.delta}` : String(reg.delta);
    failures.push(`${reg.opt} ${reg.metric} regressed (${reg.base} -> ${reg.current}, ${sign})`);
  }
  for (const miss of metricCheck.missing) {
    failures.push(`${miss.opt} ${miss.metric} missing`);
  }
  if (timingCheck && !timingCheck.pass) {
    failures.push(...timingCheck.failures);
  }
  if (memoryCheck && !memoryCheck.pass) {
    failures.push(...memoryCheck.failures);
  }
  const pass = failures.length === 0;
  return {
    pass,
    checkmark: pass ? '✅' : '❌',
    metrics: metricCheck,
    timing: timingCheck,
    memory: memoryCheck,
    failures,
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

  const cfMatch = /(\d+)\s+\('base same',\s*'new diff:COMPILE_FAIL'\)/.exec(text);
  const nosigMatch = /(\d+)\s+\('base same',\s*'new diff:NOSIG'\)/.exec(text);
  const ranDiffMatch = /(\d+)\s+\('base same',\s*'new diff:RAN'\)/.exec(text);

  const compileFail = cfMatch ? Number(cfMatch[1]) : 0;
  const nosig = nosigMatch ? Number(nosigMatch[1]) : 0;
  const ranDiff = ranDiffMatch ? Number(ranDiffMatch[1]) : 0;

  let timeout = 0;
  let valueMismatch = 0;
  const timeoutFileSet = new Set();

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const tupleMatch = /^\('([^']+)'\s*,\s*'([^']*)'\s*,\s*\[(.*)\]\)$/.exec(line);
    if (!tupleMatch) continue;
    const file = tupleMatch[1];
    const diffsBody = tupleMatch[3];
    const pairs = [];
    const pairRe = /\(\s*'((?:\\.|[^'\\])*)'\s*,\s*'((?:\\.|[^'\\])*)'\s*\)/g;
    let pm;
    while ((pm = pairRe.exec(diffsBody)) !== null) {
      pairs.push([pm[1], pm[2]]);
    }
    if (pairs.length > 0 && pairs.every(([rawOut, curOut]) => curOut === 'TIMEOUT' && rawOut !== 'TIMEOUT')) {
      timeout++;
      timeoutFileSet.add(file);
    } else if (pairs.length > 0) {
      valueMismatch++;
    }
  }

  if (ranDiff > timeout + valueMismatch) {
    valueMismatch = ranDiff - timeout;
  }

  return {
    regressions,
    baseSameNewSame,
    pass: regressions === 0,
    breakdown: {
      valueMismatch,
      compileFail,
      timeout,
      nosig,
    },
    timeoutFiles: [...timeoutFileSet].sort(),
  };
}

function outsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function classifyCfdRegressions(baseDir, curDir) {
  const categories = {
    timeout: [],
    valueMismatch: [],
    compileFail: [],
    nosig: [],
    other: [],
  };
  let rawNotRan = 0;
  let baseSameNewSame = 0;
  let baseDiffNewSame = 0;

  if (!fs.existsSync(baseDir) || !fs.existsSync(curDir)) {
    return {
      rawNotRan,
      baseSameNewSame,
      baseDiffNewSame,
      regressions: 0,
      counts: { total: 0, timeout: 0, valueMismatch: 0, compileFail: 0, nosig: 0, other: 0 },
      categories,
      timeoutFiles: [],
      pass: true,
    };
  }

  const baseFiles = fs.readdirSync(baseDir).filter((f) => f.endsWith('.json')).sort();
  for (const file of baseFiles) {
    const basePath = path.join(baseDir, file);
    const curPath = path.join(curDir, file);
    if (!fs.existsSync(curPath)) continue;

    let baseJson;
    let curJson;
    try {
      baseJson = JSON.parse(fs.readFileSync(basePath, 'utf8'));
      curJson = JSON.parse(fs.readFileSync(curPath, 'utf8'));
    } catch {
      continue;
    }

    for (const [address, baseEntry] of Object.entries(baseJson)) {
      const curEntry = curJson[address];
      if (!curEntry || !baseEntry || !baseEntry.raw) continue;
      const raw = baseEntry.raw;
      if (raw.state !== 'RAN') {
        rawNotRan++;
        continue;
      }
      const same = (x) => Boolean(x && x.state === 'RAN' && outsEqual(x.outs, raw.outs));
      const bs = same(baseEntry.ida);
      const ns = same(curEntry.ida);
      if (bs && ns) {
        baseSameNewSame++;
      } else if (!bs && ns) {
        baseDiffNewSame++;
      } else if (bs && !ns) {
        const curIda = curEntry.ida || {};
        const state = curIda.state || 'UNKNOWN';
        const record = {
          file,
          address,
          name: curEntry.name || baseEntry.name || address,
          state,
          diffs: [],
        };
        if (state === 'COMPILE_FAIL') {
          categories.compileFail.push(record);
        } else if (state === 'NOSIG') {
          categories.nosig.push(record);
        } else if (state === 'RAN') {
          const rawOuts = Array.isArray(raw.outs) ? raw.outs : [];
          const curOuts = Array.isArray(curIda.outs) ? curIda.outs : [];
          const len = Math.max(rawOuts.length, curOuts.length);
          for (let i = 0; i < len; i++) {
            if (rawOuts[i] !== curOuts[i]) {
              record.diffs.push({
                inputIdx: i,
                raw: String(rawOuts[i] ?? '').slice(0, 80),
                cur: String(curOuts[i] ?? '').slice(0, 80),
              });
            }
          }
          const isTimeoutOnly =
            record.diffs.length > 0 &&
            record.diffs.every((d) => d.cur === 'TIMEOUT' && d.raw !== 'TIMEOUT');
          if (isTimeoutOnly) {
            categories.timeout.push(record);
          } else {
            categories.valueMismatch.push(record);
          }
        } else {
          categories.other.push(record);
        }
      }
    }
  }

  const total =
    categories.timeout.length +
    categories.valueMismatch.length +
    categories.compileFail.length +
    categories.nosig.length +
    categories.other.length;

  return {
    rawNotRan,
    baseSameNewSame,
    baseDiffNewSame,
    regressions: total,
    counts: {
      total,
      timeout: categories.timeout.length,
      valueMismatch: categories.valueMismatch.length,
      compileFail: categories.compileFail.length,
      nosig: categories.nosig.length,
      other: categories.other.length,
    },
    categories,
    timeoutFiles: [...new Set(categories.timeout.map((r) => r.file))].sort(),
    pass: total === 0,
  };
}

export async function retryCfdTimeoutFiles({
  timeoutFiles,
  dumpsDir,
  cfdCurDir,
  curCheckoutDir = REPO_ROOT,
  runner = runCmdAsync,
}) {
  const uniqueFiles = [...new Set(Array.isArray(timeoutFiles) ? timeoutFiles : [])].filter(Boolean).sort();
  const runs = [];
  // Strictly 1-parallel sequential retry to eliminate QEMU CPU contention.
  for (const file of uniqueFiles) {
    const spec = wrapWithNoCoreDump(process.execPath, [
      path.join(__dirname, 'cf-diff.mjs'),
      dumpsDir,
      cfdCurDir,
      '0',
      '1',
      file,
      'noraw',
    ]);
    const r = await runner(spec.cmd, spec.args, {
      env: { ...process.env, HEXR: curCheckoutDir },
    });
    runs.push({ file, ...r });
  }
  return {
    retriedFiles: uniqueFiles,
    runs,
    ok: runs.every((r) => r.status === 0),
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

function fmtDeltaWithPct(curVal, baseVal) {
  if (!Number.isFinite(curVal) || !Number.isFinite(baseVal)) return 'N/A';
  const delta = curVal - baseVal;
  const signed = fmtSigned(delta);
  if (baseVal === 0) return signed;
  const pct = (delta / baseVal) * 100;
  const pctStr = pct > 0 ? `+${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
  return `${signed} (${pctStr})`;
}

export function resolveBaseLabel(baseDir, explicitLabel = '') {
  if (explicitLabel) return explicitLabel;
  if (baseDir && fs.existsSync(baseDir)) {
    const res = spawnSync('git', ['-C', baseDir, 'rev-parse', '--short=7', 'HEAD'], {
      encoding: 'utf8',
    });
    if (res.status === 0) {
      const sha = String(res.stdout || '').trim();
      if (sha) return sha;
    }
  }
  return DEFAULT_BASE_LABEL;
}

export function formatMetricsComparisonTable(metricsResults, options = {}) {
  const baseLabel = options.baseLabel || DEFAULT_BASE_LABEL;
  const lines = [];
  lines.push(`### IDA Achievement Dashboard (Base \`${baseLabel}\` vs Current vs IDA Pro 9.1)`);
  lines.push('');
  lines.push(`| Opt | Fns | Metric | Target | Base (\`${baseLabel}\`) | Current | vs Base | IDA | vs IDA | IDA Verdict |`);
  lines.push('| --- | ---: | --- | :---: | ---: | ---: | ---: | ---: | ---: | :---: |');

  const optSummaries = [];
  let totalPassed = 0;
  let totalMetrics = 0;

  for (const item of metricsResults) {
    const idaSummary = evaluateIdaMetrics(item.current?.metrics);
    totalPassed += idaSummary.passed;
    totalMetrics += idaSummary.total;

    for (let i = 0; i < IDA_METRIC_KEYS.length; i++) {
      const k = IDA_METRIC_KEYS[i];
      const b = item.base?.metrics?.[k];
      const c = item.current?.metrics?.[k];
      const baseVal = b ? b.hex : NaN;
      const curVal = c ? c.hex : NaN;
      const idaVal = c ? c.ida : b ? b.ida : NaN;
      const gap = Number.isFinite(curVal) && Number.isFinite(idaVal) ? curVal - idaVal : NaN;
      const check = evaluateIdaMetric(k, curVal, idaVal);
      const verdictCell = check.verdict === 'N/A' ? 'N/A' : `**${check.verdict}**`;
      lines.push(
        `| ${i === 0 ? `**${item.opt}**` : ''} | ${i === 0 ? String(item.current?.functions ?? 0) : ''} | ${k} | ${check.target} | ${Number.isFinite(baseVal) ? baseVal : 'N/A'} | ${Number.isFinite(curVal) ? curVal : 'N/A'} | ${fmtDeltaWithPct(curVal, baseVal)} | ${Number.isFinite(idaVal) ? idaVal : 'N/A'} | ${fmtSigned(gap)} | ${verdictCell} |`,
      );
    }
    const gapNote = idaSummary.failedMetrics.length > 0 ? `; gap: ${idaSummary.failedMetrics.join(', ')}` : '';
    optSummaries.push(
      `${item.opt} **${idaSummary.verdict}** (${idaSummary.passed}/${idaSummary.total} BEAT${gapNote})`,
    );
  }

  if (optSummaries.length > 0) {
    lines.push('');
    lines.push(
      `**IDA Achievement Summary**: ${optSummaries.join(' | ')} | Total **${totalPassed}/${totalMetrics} BEAT**`,
    );
    lines.push(`**IDA Pass Count**: ${formatIdaPassCountLine(metricsResults)}`);
    lines.push('');
    lines.push('**Exact IDA Gaps**:');
    for (const item of metricsResults) {
      const idaSummary = evaluateIdaMetrics(item.current?.metrics);
      const metricParts = IDA_METRIC_KEYS.map((k) => {
        const m = idaSummary.perMetric[k];
        return `${k} ${m.formattedGap} ${m.checkmark}`;
      });
      lines.push(`- **${item.opt}**: ${metricParts.join(' | ')}`);
    }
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

export function formatIdaDashboardSummary(summary, options = {}) {
  const budget = Number.isFinite(options.budget)
    ? options.budget
    : Number.isFinite(summary?.timing?.budget)
      ? summary.timing.budget
      : DEFAULT_TIMING_BUDGET;
  const ida = evaluateIdaPassCount(summary?.metrics || []);
  const timingCheck = summary?.timing ? evaluateTimingBudgetCheck(summary.timing, budget) : null;
  const memoryCheck = summary?.memory ? evaluateMemoryBudgetCheck(summary.memory) : null;

  const lines = [];
  lines.push('### 8/8 IDA Achievement & iPad Performance Dashboard');
  lines.push('');

  if (ida.total > 0) {
    const optParts = ida.perOpt.map((o) => {
      const verdict = o.beaten === o.total ? 'BEAT' : 'GAP';
      return `${o.opt}: ${o.beaten}/${o.total} ${verdict}`;
    });
    const remNote = ida.remaining.length > 0
      ? `; remaining: ${ida.remaining.map((r) => `${r.opt} ${r.metric} ${r.formattedDelta}`).join(', ')}`
      : '';
    lines.push(
      `- **IDA-beating metrics: ${ida.beaten}/${ida.total}** ${ida.allBeaten ? '✅' : '❌'} (${optParts.join(', ')}${remNote})`,
    );
  } else {
    lines.push('- **IDA-beating metrics: 0/0** ⏭️ (metrics not run)');
  }

  if (timingCheck) {
    const timingDetails = timingCheck.perOpt
      .map((r) => `${r.opt} mean ${Number.isFinite(r.meanRatio) ? `${r.meanRatio.toFixed(2)}x` : 'N/A'} / p95 ${Number.isFinite(r.p95Ratio) ? `${r.p95Ratio.toFixed(2)}x` : 'N/A'}`)
      .join('; ');
    lines.push(
      `- **Speed (iPad <= ${budget.toFixed(2)}x)**: ${timingCheck.checkmark} **${timingCheck.pass ? 'PASS' : 'FAIL'}**${timingDetails ? ` (${timingDetails})` : ''}`,
    );
  } else {
    lines.push(`- **Speed (iPad <= ${budget.toFixed(2)}x)**: ⏭️ **SKIP**`);
  }

  if (memoryCheck) {
    const b = memoryCheck.budgets;
    const memDetails = memoryCheck.perOpt
      .map((r) => {
        const rss = Number.isFinite(r.peakRssMb) ? `${r.peakRssMb.toFixed(1)} MB` : 'N/A';
        const heap = Number.isFinite(r.peakHeapUsedMb) ? `${r.peakHeapUsedMb.toFixed(1)} MB` : 'N/A';
        const rssR = Number.isFinite(r.rssRatio) ? `${r.rssRatio.toFixed(2)}x` : 'N/A';
        const heapR = Number.isFinite(r.heapRatio) ? `${r.heapRatio.toFixed(2)}x` : 'N/A';
        return `${r.opt} RSS ${rss} [${rssR}] / Heap ${heap} [${heapR}]`;
      })
      .join('; ');
    lines.push(
      `- **Memory (iPad <= ${b.maxRssMb.toFixed(0)} MB RSS / <= ${b.maxHeapMb.toFixed(0)} MB Heap / <= ${b.maxRatio.toFixed(2)}x)**: ${memoryCheck.checkmark} **${memoryCheck.pass ? 'PASS' : 'FAIL'}**${memDetails ? ` (${memDetails})` : ''}`,
    );
  } else {
    lines.push(
      `- **Memory (iPad <= ${DEFAULT_MEMORY_BUDGETS.maxRssMb} MB RSS / <= ${DEFAULT_MEMORY_BUDGETS.maxHeapMb} MB Heap / <= ${DEFAULT_MEMORY_BUDGETS.maxRatio.toFixed(2)}x)**: ⏭️ **SKIP**`,
    );
  }

  return lines.join('\n');
}

export function formatGateMarkdown(summary) {
  const lines = [];
  lines.push(`## IDA-View Validation Gate: **${summary.overall.pass ? 'PASS' : 'FAIL'}**`);
  lines.push('');
  lines.push(formatIdaDashboardSummary(summary));
  lines.push('');
  lines.push('| Step | Check | Status | Details |');
  lines.push('| ---: | --- | --- | --- |');
  summary.checks.forEach((c, idx) => {
    lines.push(`| ${idx + 1} | ${c.name} | **${c.status}** | ${c.detail} |`);
  });

  if (summary.metrics && summary.metrics.length > 0) {
    lines.push('');
    lines.push(formatMetricsComparisonTable(summary.metrics, { baseLabel: summary.baseLabel }));
  }

  if (summary.timing) {
    lines.push('');
    lines.push(formatTimingMarkdown(summary.timing));
  }

  if (summary.memory) {
    lines.push('');
    lines.push(formatMemoryMarkdown(summary.memory));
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

    const cfdEntry = summary.meaning.find((m) => m.breakdown);
    if (cfdEntry?.breakdown) {
      const b = cfdEntry.breakdown;
      const retried = Array.isArray(b.retriedTimeoutFiles) ? b.retriedTimeoutFiles.length : 0;
      const timeoutNote =
        retried > 0
          ? `1-parallel retried ${retried} file(s): ${b.initialTimeouts ?? 0} initial -> ${b.resolvedTimeouts ?? 0} resolved, ${b.timeout} remaining`
          : 'no transient timeouts detected';
      lines.push('');
      lines.push('#### cf-diff Regression Breakdown');
      lines.push('');
      lines.push('| Category | Count | Notes |');
      lines.push('| --- | ---: | --- |');
      lines.push(`| Value Mismatch | ${b.valueMismatch ?? 0} | actual output/status divergence vs raw |`);
      lines.push(`| Compile Fail | ${b.compileFail ?? 0} | aarch64-linux-gnu-gcc compilation failure |`);
      lines.push(`| QEMU Timeout | ${b.timeout ?? 0} | ${timeoutNote} |`);
      if ((b.nosig ?? 0) > 0) {
        lines.push(`| No Signature (NOSIG) | ${b.nosig} | function signature not parsed |`);
      }
      if ((b.other ?? 0) > 0) {
        lines.push(`| Other | ${b.other} | unclassified state |`);
      }
    }
  }

  return lines.join('\n');
}

function statusCheckmark(status) {
  if (status === 'PASS') return '✅';
  if (status === 'FAIL') return '❌';
  if (status === 'SKIP') return '⏭️';
  return '•';
}

export function formatSummaryMarkdown(summary, options = {}) {
  const baseLabel = options.baseLabel || summary.baseLabel || DEFAULT_BASE_LABEL;
  const budget = Number.isFinite(options.budget)
    ? options.budget
    : Number.isFinite(summary.timing?.budget)
      ? summary.timing.budget
      : DEFAULT_TIMING_BUDGET;
  const metricsList = Array.isArray(summary.metrics) ? summary.metrics : [];
  const regressionAudit = evaluateGateRegressions({
    metrics: metricsList,
    timing: summary.timing || null,
    memory: summary.memory || null,
    budget,
  });
  const overallPass = (summary.overall ? Boolean(summary.overall.pass) : true) && regressionAudit.pass;
  const lines = [];
  lines.push(`## IDA-View Validation Summary: ${overallPass ? '✅ **PASS**' : '❌ **FAIL**'}`);
  lines.push('');
  lines.push(formatIdaDashboardSummary(summary, { budget }));
  lines.push('');

  if (metricsList.length > 0) {
    lines.push(`### Base (\`${baseLabel}\`) vs Current vs IDA Pro 9.1`);
    lines.push('');
    lines.push(`| Opt | Fns | Metric | Target | Base (\`${baseLabel}\`) | Current | vs Base | IDA Pro 9.1 | IDA Gap | Status |`);
    lines.push('| --- | ---: | --- | :---: | ---: | ---: | ---: | ---: | ---: | :---: |');

    const optGapLines = [];
    let totalBeat = 0;
    let totalCount = 0;

    for (const item of metricsList) {
      const idaSummary = evaluateIdaMetrics(item.current?.metrics);
      const regSummary = evaluateMetricRegressions(item.base?.metrics, item.current?.metrics);
      totalBeat += idaSummary.passed;
      totalCount += idaSummary.total;

      for (let i = 0; i < IDA_METRIC_KEYS.length; i++) {
        const k = IDA_METRIC_KEYS[i];
        const b = item.base?.metrics?.[k];
        const c = item.current?.metrics?.[k];
        const baseVal = b ? b.hex : NaN;
        const curVal = c ? c.hex : NaN;
        const idaVal = c ? c.ida : b ? b.ida : NaN;
        const idaCheck = idaSummary.perMetric[k];
        const regCheck = regSummary.perMetric[k];
        const vsBaseStr = fmtDeltaWithPct(curVal, baseVal);
        const vsBaseCell = regCheck.regressed ? `${vsBaseStr} ❌` : vsBaseStr;
        const statusCell = regCheck.regressed
          ? `${idaCheck.checkmark} ${idaCheck.verdict} (❌ REGRESS)`
          : `${idaCheck.checkmark} ${idaCheck.verdict}`;
        lines.push(
          `| ${i === 0 ? `**${item.opt}**` : ''} | ${i === 0 ? String(item.current?.functions ?? 0) : ''} | ${k} | ${idaCheck.target} | ${Number.isFinite(baseVal) ? baseVal : 'N/A'} | ${Number.isFinite(curVal) ? curVal : 'N/A'} | ${vsBaseCell} | ${Number.isFinite(idaVal) ? idaVal : 'N/A'} | ${idaCheck.formattedGap} | ${statusCell} |`,
        );
      }

      const metricGapParts = IDA_METRIC_KEYS.map((k) => {
        const m = idaSummary.perMetric[k];
        return `${k}: ${m.formattedGap} ${m.checkmark}`;
      });
      optGapLines.push(
        `- **${item.opt}** (${idaSummary.passed}/${idaSummary.total} ${idaSummary.verdict} ${idaSummary.checkmark}): ${metricGapParts.join(' | ')}`,
      );
    }

    lines.push('');
    lines.push(`**IDA Pass Count**: ${formatIdaPassCountLine(metricsList)}`);
    lines.push(`**Exact IDA Gap Summary** (Total ${totalBeat}/${totalCount} BEAT):`);
    lines.push(...optGapLines);

    if (regressionAudit.metrics.regressed) {
      const regText = regressionAudit.metrics.regressions
        .map((r) => `${r.opt} ${r.metric} (${r.base} -> ${r.current}, ${fmtSigned(r.delta)})`)
        .join('; ');
      lines.push(`- **Metric Regressions vs Base**: ❌ ${regText}`);
    } else if (regressionAudit.metrics.missing.length > 0) {
      const missText = regressionAudit.metrics.missing.map((m) => `${m.opt} ${m.metric}`).join(', ');
      lines.push(`- **Metric Regressions vs Base**: ❌ missing metrics (${missText})`);
    } else {
      lines.push('- **Metric Regressions vs Base**: ✅ None');
    }
  } else {
    lines.push('_No metrics data available._');
  }

  lines.push('');
  lines.push(`### Timing Budget (<= ${budget.toFixed(2)}x)`);
  lines.push('');
  if (summary.timing && regressionAudit.timing) {
    lines.push('| Opt | Functions | Mean Ratio | P95 Ratio | Budget | Status |');
    lines.push('| --- | ---: | ---: | ---: | :---: | :---: |');
    for (const row of regressionAudit.timing.perOpt) {
      const meanStr = Number.isFinite(row.meanRatio) ? `${row.meanRatio.toFixed(2)}x` : 'N/A';
      const p95Str = Number.isFinite(row.p95Ratio) ? `${row.p95Ratio.toFixed(2)}x` : 'N/A';
      lines.push(
        `| **${row.opt}** | ${row.functions} | ${meanStr} | ${p95Str} | <= ${budget.toFixed(2)}x | ${row.checkmark} ${row.pass ? 'PASS' : 'FAIL'} |`,
      );
    }
    if (!regressionAudit.timing.pass && regressionAudit.timing.failures.length > 0) {
      lines.push('');
      lines.push(`- **Timing Budget Violations**: ❌ ${regressionAudit.timing.failures.join('; ')}`);
    }
  } else {
    lines.push(`- Timing check: ⏭️ SKIP (budget <= ${budget.toFixed(2)}x)`);
  }

  if (summary.memory && regressionAudit.memory) {
    const mb = regressionAudit.memory.budgets;
    lines.push('');
    lines.push(`### Memory Budget (iPad <= ${mb.maxRssMb.toFixed(0)} MB RSS / <= ${mb.maxHeapMb.toFixed(0)} MB Heap / <= ${mb.maxRatio.toFixed(2)}x)`);
    lines.push('');
    lines.push('| Opt | Functions | Peak RSS (MB) | RSS Ratio | Peak Heap (MB) | Heap Ratio | Alloc Delta (MB) | Status |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
    for (const row of regressionAudit.memory.perOpt) {
      const rssStr = Number.isFinite(row.peakRssMb) ? row.peakRssMb.toFixed(2) : 'N/A';
      const rssRatioStr = Number.isFinite(row.rssRatio) ? `${row.rssRatio.toFixed(2)}x` : 'N/A';
      const heapStr = Number.isFinite(row.peakHeapUsedMb) ? row.peakHeapUsedMb.toFixed(2) : 'N/A';
      const heapRatioStr = Number.isFinite(row.heapRatio) ? `${row.heapRatio.toFixed(2)}x` : 'N/A';
      const allocStr = Number.isFinite(row.totalAllocMb) ? row.totalAllocMb.toFixed(2) : 'N/A';
      lines.push(
        `| **${row.opt}** | ${row.functions} | ${rssStr} | ${rssRatioStr} | ${heapStr} | ${heapRatioStr} | ${allocStr} | ${row.checkmark} ${row.pass ? 'PASS' : 'FAIL'} |`,
      );
    }
    if (!regressionAudit.memory.pass && regressionAudit.memory.failures.length > 0) {
      lines.push('');
      lines.push(`- **Memory Budget Violations**: ❌ ${regressionAudit.memory.failures.join('; ')}`);
    }
  }

  if (Array.isArray(summary.checks) && summary.checks.length > 0) {
    lines.push('');
    const checkBadges = summary.checks.map((c) => `${statusCheckmark(c.status)} ${c.name}`).join(' | ');
    lines.push(`**Gate Checks**: ${checkBadges}`);
  }

  return lines.join('\n');
}

export function parseGateArgs(argv) {
  const args = {
    dumpsDir: process.env.DUMPS || '',
    baseDir: process.env.HEXR || process.env.HEX_BASE || '',
    baseLabel: '',
    heDir: process.env.HE_DIR || '',
    outDir: process.env.GATE_OUT || path.join(REPO_ROOT, '.ida-gate-out'),
    opts: ['O2', 'O0'],
    budget: DEFAULT_TIMING_BUDGET,
    shards: 4,
    jobs: 4,
    meaningJobs: DEFAULT_MEANING_CONCURRENCY,
    filter: '',
    maxFiles: 0,
    meaning: false,
    memory: false,
    memoryJson: '',
    rssBudgetMb: DEFAULT_MEMORY_BUDGETS.maxRssMb,
    heapBudgetMb: DEFAULT_MEMORY_BUDGETS.maxHeapMb,
    memoryRatioBudget: DEFAULT_MEMORY_BUDGETS.maxRatio,
    reexecCheck: false,
    idaPassCount: false,
    summaryMd: false,
    summaryMdOut: '',
    fromJson: '',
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
    else if (a === '--base-label' && i + 1 < argv.length) args.baseLabel = argv[++i];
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
    else if (a === '--from-json' && i + 1 < argv.length) args.fromJson = argv[++i];
    else if (a === '--summary-md') {
      args.summaryMd = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        args.summaryMdOut = argv[++i];
      }
    } else if (a === '--meaning') args.meaning = true;
    else if (a === '--memory') args.memory = true;
    else if (a === '--memory-json' && i + 1 < argv.length) args.memoryJson = argv[++i];
    else if (a === '--rss-budget-mb' && i + 1 < argv.length) args.rssBudgetMb = Number(argv[++i]);
    else if (a === '--heap-budget-mb' && i + 1 < argv.length) args.heapBudgetMb = Number(argv[++i]);
    else if (a === '--memory-ratio-budget' && i + 1 < argv.length) args.memoryRatioBudget = Number(argv[++i]);
    else if (a === '--reexec-check') args.reexecCheck = true;
    else if (a === '--ida-pass-count') args.idaPassCount = true;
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

export function discoverReexecTestFiles(
  testDir = path.join(REPO_ROOT, 'tests/decompiler'),
  rootDir = REPO_ROOT,
) {
  if (!testDir || !fs.existsSync(testDir)) return [];
  const files = [];
  for (const f of fs.readdirSync(testDir).filter((name) => name.endsWith('.test.mjs') && name !== 'ida-metrics.test.mjs').sort()) {
    const fullPath = path.join(testDir, f);
    try {
      const content = fs.readFileSync(fullPath, 'utf8');
      if (/\bliftReexecutable(?:Text|Lines)\b/.test(content)) {
        files.push(rootDir ? path.relative(rootDir, fullPath) : fullPath);
      }
    } catch {
      // Ignore unreadable files during test discovery.
    }
  }
  return files;
}

export function runReexecCheck({
  testDir = path.join(REPO_ROOT, 'tests/decompiler'),
  rootDir = REPO_ROOT,
  pattern = REEXEC_TEST_NAME_PATTERN,
  runner = runCmd,
} = {}) {
  const files = discoverReexecTestFiles(testDir, rootDir);
  if (files.length === 0) {
    return {
      name: 'reexec check (liftReexecutable)',
      status: 'FAIL',
      files: [],
      tests: 0,
      pass: 0,
      fail: 0,
      skipped: 0,
      detail: 'no liftReexecutable test files found',
    };
  }
  const res = runner(
    process.execPath,
    ['--test', `--test-name-pattern=${pattern}`, ...files],
    { cwd: rootDir },
  );
  const parsed = parseNodeTestOutput(res.stdout, res.stderr);
  const matchedPass = parsed.pass !== null ? parsed.pass : 0;
  const matchedFail = parsed.fail !== null ? parsed.fail : 0;
  const hasMatchedTests = parsed.pass === null ? res.status === 0 : matchedPass > 0;
  const ok = res.status === 0 && matchedFail === 0 && hasMatchedTests;
  let detail;
  if (parsed.pass !== null) {
    detail = matchedPass > 0
      ? `${files.length} files, pass=${matchedPass}, fail=${matchedFail}, skipped=${parsed.skipped ?? 0}`
      : `${files.length} files, 0 liftReexecutable tests matched (skipped=${parsed.skipped ?? 0})`;
  } else {
    detail = `${files.length} files, exit=${res.status}`;
  }
  return {
    name: 'reexec check (liftReexecutable)',
    status: ok ? 'PASS' : 'FAIL',
    files,
    tests: parsed.tests,
    pass: parsed.pass,
    fail: parsed.fail,
    skipped: parsed.skipped,
    detail,
  };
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

  // Phase 1) cf-diff (_no_g) with 1-parallel auto-retry for transient QEMU TIMEOUTs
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

  const initialClassified = classifyCfdRegressions(cfdBase, cfdCur);
  let retryInfo = { retriedFiles: [], runs: [], ok: true };
  if (cfdExecOk && initialClassified.timeoutFiles.length > 0) {
    retryInfo = await retryCfdTimeoutFiles({
      timeoutFiles: initialClassified.timeoutFiles,
      dumpsDir,
      cfdCurDir: cfdCur,
      curCheckoutDir: REPO_ROOT,
    });
  }
  const finalClassified =
    retryInfo.retriedFiles.length > 0 ? classifyCfdRegressions(cfdBase, cfdCur) : initialClassified;

  const cfdCmp = runCmd('python3', [path.join(__dirname, 'cfd-cmp.py'), cfdBase, cfdCur]);
  const cfdParsed = parseCfdCmpOutput(cfdCmp.stdout);
  const resolvedTimeouts = Math.max(0, initialClassified.counts.timeout - finalClassified.counts.timeout);
  const breakdown = {
    valueMismatch: finalClassified.counts.valueMismatch,
    compileFail: finalClassified.counts.compileFail,
    timeout: finalClassified.counts.timeout,
    nosig: finalClassified.counts.nosig,
    other: finalClassified.counts.other,
    retriedTimeoutFiles: retryInfo.retriedFiles,
    initialTimeouts: initialClassified.counts.timeout,
    resolvedTimeouts,
  };
  const retryNote =
    retryInfo.retriedFiles.length > 0
      ? `; retried ${retryInfo.retriedFiles.length} timeout file(s) @1-parallel -> ${resolvedTimeouts} resolved`
      : '';
  const nosigNote = breakdown.nosig > 0 ? `, nosig=${breakdown.nosig}` : '';
  const cfdOk = cfdExecOk && retryInfo.ok && cfdCmp.status === 0;
  results.push({
    name: 'cf-diff (_no_g)',
    status: cfdOk && finalClassified.pass && cfdParsed.pass ? 'PASS' : 'FAIL',
    regressions: finalClassified.counts.total,
    breakdown,
    detail: cfdOk
      ? `base-same/new-same=${finalClassified.baseSameNewSame}, regressions=${finalClassified.counts.total} (value-mismatch=${breakdown.valueMismatch}, compile-fail=${breakdown.compileFail}, timeout=${breakdown.timeout}${nosigNote}${retryNote})`
      : `execution failed (cmp status=${cfdCmp.status}, retry ok=${retryInfo.ok})`,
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

  if (args.fromJson) {
    const raw = fs.readFileSync(path.resolve(args.fromJson), 'utf8');
    const loaded = JSON.parse(raw);
    const memoryReport = args.memoryJson
      ? JSON.parse(fs.readFileSync(path.resolve(args.memoryJson), 'utf8'))
      : loaded.memory || null;
    const budget = Number.isFinite(args.budget) && args.budget > 0
      ? args.budget
      : Number.isFinite(loaded.timing?.budget)
        ? loaded.timing.budget
        : DEFAULT_TIMING_BUDGET;
    const regressionAudit = evaluateGateRegressions({
      metrics: loaded.metrics || [],
      timing: loaded.timing || null,
      memory: memoryReport,
      budget,
    });
    const overallPass = (loaded.overall ? Boolean(loaded.overall.pass) : true) && regressionAudit.pass;
    const summary = {
      ...loaded,
      memory: memoryReport,
      baseLabel: args.baseLabel || loaded.baseLabel || DEFAULT_BASE_LABEL,
      overall: {
        ...(loaded.overall || { passed: 0, failed: 0, skipped: 0 }),
        pass: overallPass,
      },
    };
    const outText = args.idaPassCount && !args.summaryMd
      ? formatIdaPassCountLine(summary.metrics || [])
      : args.summaryMd
        ? formatSummaryMarkdown(summary, { baseLabel: summary.baseLabel, budget })
        : formatGateMarkdown(summary);
    if (args.summaryMdOut) {
      fs.mkdirSync(path.dirname(path.resolve(args.summaryMdOut)), { recursive: true });
      fs.writeFileSync(args.summaryMdOut, outText + '\n');
    }
    process.stdout.write(outText + '\n');
    process.exit(overallPass ? 0 : 1);
  }

  const outDir = path.resolve(args.outDir);
  const baseLabel = resolveBaseLabel(path.resolve(args.baseDir), args.baseLabel);
  fs.mkdirSync(outDir, { recursive: true });

  const checks = [];
  const metricsResults = [];
  let timingReport = null;
  let memoryReport = null;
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

  // 2b. Optional --reexec-check (liftReexecutable tests alongside ida-*.test.mjs)
  if (args.reexecCheck) {
    const reexecRes = runReexecCheck();
    checks.push({
      name: reexecRes.name,
      status: reexecRes.status,
      detail: reexecRes.detail,
    });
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
      const regressionCheck = evaluateMetricRegressions(parsedBase.metrics, parsedCur.metrics);
      const ok =
        rBase.status === 0 &&
        rCur.status === 0 &&
        mBase.status === 0 &&
        mCur.status === 0 &&
        parsedCur.functions > 0 &&
        regressionCheck.pass;
      if (!ok) metricsOk = false;
      metricsResults.push({ opt, base: parsedBase, current: parsedCur, idaCheck, regressionCheck, ok });
      const regressNote = regressionCheck.regressedMetrics.length > 0
        ? `; REGRESS: ${regressionCheck.regressedMetrics.map((m) => `${m}(${fmtSigned(regressionCheck.perMetric[m].delta)})`).join(', ')}`
        : '';
      parts.push(`${opt}: ${parsedCur.functions} fns (IDA ${idaCheck.passed}/${idaCheck.total} ${idaCheck.verdict}${regressNote})`);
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
    const timingBudgetCheck = timingReport ? evaluateTimingBudgetCheck(timingReport, args.budget) : null;
    const detail = timingReport
      ? timingReport.results
        .map((r) => `${r.opt}: mean ${r.evaluation.ratios.mean.toFixed(2)}x, p95 ${r.evaluation.ratios.p95.toFixed(2)}x`)
        .join('; ')
      : `exit=${tRes.status} (${(tRes.stderr || '').trim().split('\n').pop() || 'parse error'})`;
    checks.push({
      name: `timing.mjs (<=${args.budget.toFixed(2)}x budget)`,
      status: tRes.status === 0 && Boolean(timingBudgetCheck?.pass) ? 'PASS' : 'FAIL',
      detail,
    });
  }

  // 4b. Optional --memory / --memory-json check (iPad memory budget)
  if (args.memoryJson) {
    try {
      memoryReport = JSON.parse(fs.readFileSync(path.resolve(args.memoryJson), 'utf8'));
    } catch (err) {
      memoryReport = null;
      checks.push({
        name: 'memory-bench.mjs (iPad budget)',
        status: 'FAIL',
        detail: `failed to load --memory-json: ${err.message}`,
      });
    }
    if (memoryReport) {
      const memCheck = evaluateMemoryBudgetCheck(memoryReport);
      const detail = memCheck.perOpt
        .map((r) => `${r.opt}: RSS ${r.peakRssMb.toFixed(1)} MB (${r.rssRatio.toFixed(2)}x), Heap ${r.peakHeapUsedMb.toFixed(1)} MB (${r.heapRatio.toFixed(2)}x)`)
        .join('; ');
      checks.push({
        name: 'memory-bench.mjs (iPad budget)',
        status: memCheck.pass ? 'PASS' : 'FAIL',
        detail: detail || (memCheck.failures.join('; ') || 'no results'),
      });
    }
  } else if (args.memory) {
    if (!stableDumpsDir) {
      checks.push({ name: 'memory-bench.mjs (iPad budget)', status: 'FAIL', detail: 'missing --dumps directory' });
    } else {
      const memOut = path.join(outDir, 'memory.json');
      const memArgs = [
        path.join(__dirname, 'memory-bench.mjs'),
        '--dumps', stableDumpsDir,
        '--base', path.resolve(args.baseDir),
        '--opts', args.opts.join(','),
        '--rss-budget-mb', String(args.rssBudgetMb),
        '--heap-budget-mb', String(args.heapBudgetMb),
        '--ratio-budget', String(args.memoryRatioBudget),
        '--json',
        '--out', memOut,
      ];
      if (args.filter) memArgs.push('--filter', args.filter);
      if (args.maxFiles > 0) memArgs.push('--max-files', String(args.maxFiles));

      const mRes = runCmd(process.execPath, memArgs);
      try {
        memoryReport = JSON.parse(mRes.stdout);
      } catch {
        memoryReport = null;
      }
      const memCheck = memoryReport ? evaluateMemoryBudgetCheck(memoryReport) : null;
      const detail = memCheck && memCheck.perOpt.length > 0
        ? memCheck.perOpt
          .map((r) => `${r.opt}: RSS ${r.peakRssMb.toFixed(1)} MB (${r.rssRatio.toFixed(2)}x), Heap ${r.peakHeapUsedMb.toFixed(1)} MB (${r.heapRatio.toFixed(2)}x)`)
          .join('; ')
        : `exit=${mRes.status} (${(mRes.stderr || '').trim().split('\n').pop() || 'parse error'})`;
      checks.push({
        name: 'memory-bench.mjs (iPad budget)',
        status: mRes.status === 0 && Boolean(memCheck?.pass) ? 'PASS' : 'FAIL',
        detail,
      });
    }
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
    baseLabel,
    checks,
    metrics: metricsResults,
    idaPassCount: evaluateIdaPassCount(metricsResults),
    timing: timingReport,
    memory: memoryReport,
    meaning: meaningResults,
  };

  const md = formatGateMarkdown(summary);
  const summaryMd = formatSummaryMarkdown(summary, { baseLabel, budget: args.budget });
  fs.writeFileSync(path.join(outDir, 'gate-report.md'), md + '\n');
  fs.writeFileSync(path.join(outDir, 'gate-summary.md'), summaryMd + '\n');
  if (args.summaryMdOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.summaryMdOut)), { recursive: true });
    fs.writeFileSync(args.summaryMdOut, summaryMd + '\n');
  }
  if (args.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.jsonOut)), { recursive: true });
    fs.writeFileSync(args.jsonOut, JSON.stringify(summary, null, 2));
  } else {
    fs.writeFileSync(path.join(outDir, 'gate-summary.json'), JSON.stringify(summary, null, 2));
  }

  const stdoutText = args.idaPassCount && !args.summaryMd
    ? formatIdaPassCountLine(metricsResults)
    : args.summaryMd
      ? summaryMd
      : md;
  process.stdout.write(stdoutText + '\n');
  process.exit(overall.pass ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n');
    process.exit(1);
  });
}
