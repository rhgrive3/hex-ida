#!/usr/bin/env node
/**
 * IR v2 (shadow) vs Adopted Decompiler Quality Comparison Tool (W5b).
 *
 * Compares two report JSON files in `tools/decompiler/golden-snapshot.mjs --shadow-report`
 * format, computing per-function metric diffs (`shadow - adopted`, or `null` when missing)
 * and reporting functions where IR v2 (shadow) is worse along with their ratio over
 * comparable functions.
 *
 * Usage:
 *   node tools/decompiler/ir-quality-compare.mjs <shadow-report.json> <adopted-report.json>
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeDecompiledC } from './quality/measure.mjs';

export const METRIC_KEYS = Object.freeze([
  'goto',
  'cast',
  'lines',
  'partial_calls',
  'unknown_types',
]);

const METRIC_FIELD_ALIASES = Object.freeze({
  goto: ['goto_count', 'goto', 'gotos'],
  cast: ['cast_count', 'cast', 'casts'],
  lines: ['line_count', 'lines', 'line'],
  partial_calls: ['partial_calls', 'partial_call_count'],
  unknown_types: ['unknown_types', 'unknown_type_count'],
});

function compareStrings(a, b) {
  const sa = a ?? '';
  const sb = b ?? '';
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

function toFiniteNumberOrNull(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return value;
}

function pickMetric(fnRecord, aliases) {
  const quality =
    fnRecord && typeof fnRecord.quality === 'object' && fnRecord.quality !== null
      ? fnRecord.quality
      : null;

  if (quality) {
    for (const key of aliases) {
      if (Object.prototype.hasOwnProperty.call(quality, key)) {
        return toFiniteNumberOrNull(quality[key]);
      }
    }
  }

  if (fnRecord && typeof fnRecord === 'object') {
    for (const key of aliases) {
      if (Object.prototype.hasOwnProperty.call(fnRecord, key)) {
        return toFiniteNumberOrNull(fnRecord[key]);
      }
    }
  }

  return null;
}

/**
 * Extract normalized quality metrics from a single function record.
 * Missing or non-numeric fields become `null`.
 *
 * @param {Record<string, any> | null | undefined} fnRecord
 * @returns {{ goto: number | null, cast: number | null, lines: number | null, partial_calls: number | null, unknown_types: number | null }}
 */
export function extractFunctionMetrics(fnRecord) {
  return {
    goto: pickMetric(fnRecord, METRIC_FIELD_ALIASES.goto),
    cast: pickMetric(fnRecord, METRIC_FIELD_ALIASES.cast),
    lines: pickMetric(fnRecord, METRIC_FIELD_ALIASES.lines),
    partial_calls: pickMetric(fnRecord, METRIC_FIELD_ALIASES.partial_calls),
    unknown_types: pickMetric(fnRecord, METRIC_FIELD_ALIASES.unknown_types),
  };
}

function indexReportFunctions(report) {
  const map = new Map();
  const list = report && Array.isArray(report.functions) ? report.functions : [];
  for (const fn of list) {
    if (!fn || typeof fn !== 'object') continue;
    const id = typeof fn.id === 'string' && fn.id.length > 0 ? fn.id : null;
    const name = typeof fn.name === 'string' && fn.name.length > 0 ? fn.name : null;
    const key = id ?? name;
    if (!key) continue;
    map.set(key, {
      key,
      id,
      name,
      metrics: extractFunctionMetrics(fn),
    });
  }
  return map;
}

function emptyMetrics() {
  return {
    goto: null,
    cast: null,
    lines: null,
    partial_calls: null,
    unknown_types: null,
  };
}

/**
 * Compare a shadow (IR v2) report against an adopted report.
 *
 * @param {Record<string, any> | null | undefined} shadowReport
 * @param {Record<string, any> | null | undefined} adoptedReport
 * @returns {{
 *   schema_version: number,
 *   shadow_function_count: number,
 *   adopted_function_count: number,
 *   total_function_count: number,
 *   comparable_function_count: number,
 *   worse_function_count: number,
 *   worse_ratio: number | null,
 *   worse_functions: Array<Record<string, any>>,
 *   functions: Array<Record<string, any>>,
 * }}
 */
export function compareQualityReports(shadowReport, adoptedReport) {
  const shadowMap = indexReportFunctions(shadowReport);
  const adoptedMap = indexReportFunctions(adoptedReport);

  const allKeys = new Set([...shadowMap.keys(), ...adoptedMap.keys()]);
  const entries = [];

  for (const key of allKeys) {
    const sEntry = shadowMap.get(key) || null;
    const aEntry = adoptedMap.get(key) || null;
    const id = sEntry?.id ?? aEntry?.id ?? null;
    const name = sEntry?.name ?? aEntry?.name ?? null;
    const shadow = sEntry ? sEntry.metrics : emptyMetrics();
    const adopted = aEntry ? aEntry.metrics : emptyMetrics();

    const diff = {};
    let comparable = false;
    const worseMetrics = [];

    for (const metric of METRIC_KEYS) {
      const sVal = shadow[metric];
      const aVal = adopted[metric];
      if (sVal === null || aVal === null) {
        diff[metric] = null;
      } else {
        const d = sVal - aVal;
        diff[metric] = d;
        comparable = true;
        if (d > 0) {
          worseMetrics.push(metric);
        }
      }
    }

    entries.push({
      _sortKey: key,
      id,
      name,
      comparable,
      worse: worseMetrics.length > 0,
      worse_metrics: worseMetrics,
      shadow,
      adopted,
      diff,
    });
  }

  entries.sort((a, b) => {
    const byId = compareStrings(a.id, b.id);
    if (byId !== 0) return byId;
    const byName = compareStrings(a.name, b.name);
    if (byName !== 0) return byName;
    return compareStrings(a._sortKey, b._sortKey);
  });

  const functions = entries.map(({ _sortKey, ...rest }) => rest);
  const comparableCount = functions.reduce((acc, fn) => acc + (fn.comparable ? 1 : 0), 0);
  const worseFunctions = functions
    .filter((fn) => fn.worse)
    .map((fn) => ({
      id: fn.id,
      name: fn.name,
      worse_metrics: fn.worse_metrics,
      shadow: fn.shadow,
      adopted: fn.adopted,
      diff: fn.diff,
    }));

  const worseRatio =
    comparableCount > 0 ? Number((worseFunctions.length / comparableCount).toFixed(6)) : null;

  return {
    schema_version: 1,
    shadow_function_count: shadowMap.size,
    adopted_function_count: adoptedMap.size,
    total_function_count: functions.length,
    comparable_function_count: comparableCount,
    worse_function_count: worseFunctions.length,
    worse_ratio: worseRatio,
    worse_functions: worseFunctions,
    functions,
  };
}


export const WO1_METRIC_KEYS = Object.freeze([
  'undeclared_count',
  'empty_blocks',
  'unknown_arg_calls',
  'clang_fail',
]);

export function extractWo1FunctionMetrics(fnRecord, opts = {}) {
  const base = extractFunctionMetrics(fnRecord);
  const code = typeof fnRecord?.pseudocode === 'string'
    ? fnRecord.pseudocode
    : (typeof fnRecord?.c_code === 'string' ? fnRecord.c_code : null);
  const measured = code !== null ? analyzeDecompiledC(code, { runClang: Boolean(opts.runClang) }) : null;
  const q = fnRecord && typeof fnRecord.quality === 'object' && fnRecord.quality !== null ? fnRecord.quality : fnRecord;
  const pick = (k, fallback) => {
    if (q && Object.prototype.hasOwnProperty.call(q, k) && typeof q[k] === 'number' && Number.isFinite(q[k])) return q[k];
    return fallback;
  };
  return {
    ...base,
    undeclared_count: pick('undeclared_count', measured ? measured.undeclaredCount : null),
    empty_blocks: pick('empty_blocks', measured ? measured.emptyBlocks : null),
    unknown_arg_calls: pick('unknown_arg_calls', measured ? measured.unknownArgCalls : null),
    clang_fail: pick('clang_fail', measured && measured.clangSyntaxOk !== null ? (measured.clangSyntaxOk ? 0 : 1) : null),
  };
}

export function compareQualityReportsV2(shadowReport, adoptedReport, opts = {}) {
  const allMetricKeys = [...METRIC_KEYS, ...WO1_METRIC_KEYS];
  const indexV2 = (report) => {
    const map = new Map();
    const list = report && Array.isArray(report.functions) ? report.functions : [];
    for (const fn of list) {
      if (!fn || typeof fn !== 'object') continue;
      const id = typeof fn.id === 'string' && fn.id.length > 0 ? fn.id : null;
      const name = typeof fn.name === 'string' && fn.name.length > 0 ? fn.name : null;
      const key = id ?? name;
      if (!key) continue;
      map.set(key, { key, id, name, metrics: extractWo1FunctionMetrics(fn, opts) });
    }
    return map;
  };
  const shadowMap = indexV2(shadowReport);
  const adoptedMap = indexV2(adoptedReport);
  const allKeys = new Set([...shadowMap.keys(), ...adoptedMap.keys()]);
  const emptyAll = () => Object.fromEntries(allMetricKeys.map((k) => [k, null]));
  const entries = [];
  for (const key of allKeys) {
    const sEntry = shadowMap.get(key) || null;
    const aEntry = adoptedMap.get(key) || null;
    const shadow = sEntry ? sEntry.metrics : emptyAll();
    const adopted = aEntry ? aEntry.metrics : emptyAll();
    const diff = {};
    let comparable = false;
    const worseMetrics = [];
    for (const metric of allMetricKeys) {
      const sVal = shadow[metric];
      const aVal = adopted[metric];
      if (sVal === null || aVal === null) {
        diff[metric] = null;
      } else {
        const d = sVal - aVal;
        diff[metric] = d;
        comparable = true;
        if (d > 0) worseMetrics.push(metric);
      }
    }
    entries.push({
      _sortKey: key,
      id: sEntry?.id ?? aEntry?.id ?? null,
      name: sEntry?.name ?? aEntry?.name ?? null,
      comparable,
      worse: worseMetrics.length > 0,
      worse_metrics: worseMetrics,
      shadow,
      adopted,
      diff,
    });
  }
  entries.sort((a, b) => compareStrings(a.id, b.id) || compareStrings(a.name, b.name) || compareStrings(a._sortKey, b._sortKey));
  const functions = entries.map(({ _sortKey, ...rest }) => rest);
  const comparableCount = functions.reduce((acc, fn) => acc + (fn.comparable ? 1 : 0), 0);
  const worseFunctions = functions.filter((fn) => fn.worse).map((fn) => ({
    id: fn.id,
    name: fn.name,
    worse_metrics: fn.worse_metrics,
    shadow: fn.shadow,
    adopted: fn.adopted,
    diff: fn.diff,
  }));
  return {
    schema_version: 2,
    shadow_function_count: shadowMap.size,
    adopted_function_count: adoptedMap.size,
    total_function_count: functions.length,
    comparable_function_count: comparableCount,
    worse_function_count: worseFunctions.length,
    worse_ratio: comparableCount > 0 ? Number((worseFunctions.length / comparableCount).toFixed(6)) : null,
    worse_functions: worseFunctions,
    functions,
  };
}

function parseArgs(argv) {
  const positional = [];
  let help = false;

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  return { help, positional };
}

function main() {
  const { help, positional } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(
      'Usage: node tools/decompiler/ir-quality-compare.mjs <shadow-report.json> <adopted-report.json>',
    );
    return;
  }

  if (positional.length !== 2) {
    console.error(
      'Usage: node tools/decompiler/ir-quality-compare.mjs <shadow-report.json> <adopted-report.json>',
    );
    process.exitCode = 1;
    return;
  }

  const shadowPath = path.resolve(process.cwd(), positional[0]);
  const adoptedPath = path.resolve(process.cwd(), positional[1]);

  const shadowReport = JSON.parse(fs.readFileSync(shadowPath, 'utf8'));
  const adoptedReport = JSON.parse(fs.readFileSync(adoptedPath, 'utf8'));

  const result = compareQualityReports(shadowReport, adoptedReport);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  main();
}
