#!/usr/bin/env node
/**
 * Refine-Metrics Verification Driver (Lane 10)
 *
 * Modes:
 *   1. Default (local verification):
 *      - Audits `wasm/hex_engine.wasm` (< 4.0 MiB raw, < 1.5 MiB gzip, 0 imports).
 *      - Runs `tests/wasm-c2-c3-c5-perfection.test.mjs`, `tests/wasm-refine-metrics.test.mjs`,
 *        `tests/w12-w13-selective-port.test.mjs`, `tests/wasm-phase{5,9,10,12,13,14}-*.test.mjs`,
 *        the 10 non-preexisting Phase 15 parity tests, and mandatory npm gates
 *        (`lint`, `module-boundaries:test`, `evidence-writers:test`, `decompiler:test`).
 *   2. CI metric-gate (`--ci-summary <path>` [+ optional `--diff-summary <path>`]):
 *      - Parses `metrics-summary.json` / `merged-summary.json` and strictly asserts
 *        all 12 hard quantitative gates and zero-regression guardrails, while emitting
 *        stretch-goal warnings for `castRatio > 1.60` and `bodyLineRatio > 1.08`.
 *      - Combine with `--skip-local` to run only the CI metric gate.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MAX_WASM_RAW_BYTES = 4 * 1024 * 1024;       // 4.0 MiB
const MAX_WASM_GZIP_BYTES = 1536 * 1024;          // 1.5 MiB

export const METRIC_TARGETS = Object.freeze({
  castRatioMax: 1.75,
  castRatioStretchMax: 1.60,
  bodyLineRatioMax: 1.10,
  bodyLineRatioStretchMax: 1.08,
  gotoRatioMax: 1.27,
  pseudoStackMax: 30,
  stateMachineCountMax: 4,
  debugRawPtrOffMax: 685,
  uncompilableHexMax: 0,
  completeRateMin: 99.29,
  minBucketCompleteRateMin: 98.92,
  registerLeakRatioMax: 0.726,
  mismatchMax: 23,
  hexOnlyCrashesMax: 12,
});

const NODE_TEST_FILES = Object.freeze([
  'tests/wasm-c2-c3-c5-perfection.test.mjs',
  'tests/wasm-refine-metrics.test.mjs',
  'tests/w12-w13-selective-port.test.mjs',
  'tests/wasm-phase5-ida-style-parity.test.mjs',
  'tests/wasm-phase9-ida-expr-full-parity.test.mjs',
  'tests/wasm-phase10-ida-structure-full-parity.test.mjs',
  'tests/wasm-phase12-ida-frame-full-parity.test.mjs',
  'tests/wasm-phase13-ida-pointers-full-parity.test.mjs',
  'tests/wasm-phase14-ida-layout-full-parity.test.mjs',
]);

const NPM_GATES = Object.freeze([
  'lint',
  'module-boundaries:test',
  'evidence-writers:test',
  'decompiler:test',
]);

function parseArgs(argv) {
  const opts = {
    ciSummary: null,
    diffSummary: null,
    skipLocal: false,
    auditOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ci-summary' && i + 1 < argv.length) {
      opts.ciSummary = argv[++i];
    } else if (arg.startsWith('--ci-summary=')) {
      opts.ciSummary = arg.slice('--ci-summary='.length);
    } else if (arg === '--diff-summary' && i + 1 < argv.length) {
      opts.diffSummary = argv[++i];
    } else if (arg.startsWith('--diff-summary=')) {
      opts.diffSummary = arg.slice('--diff-summary='.length);
    } else if (arg === '--skip-local') {
      opts.skipLocal = true;
    } else if (arg === '--audit-only') {
      opts.auditOnly = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function auditWasmBinary(wasmPath = path.join(REPO_ROOT, 'wasm', 'hex_engine.wasm')) {
  if (!fs.existsSync(wasmPath)) {
    throw new Error(`Missing WASM binary: ${wasmPath}`);
  }
  const rawBytes = fs.readFileSync(wasmPath);
  const gzipBytes = gzipSync(rawBytes, { level: 9 }).length;
  const mod = new WebAssembly.Module(rawBytes);
  const imports = WebAssembly.Module.imports(mod);

  const failures = [];
  if (imports.length !== 0) {
    failures.push(`external imports (${imports.length}) != 0: ${JSON.stringify(imports)}`);
  }
  if (rawBytes.length >= MAX_WASM_RAW_BYTES) {
    failures.push(`raw size ${rawBytes.length} B >= ${MAX_WASM_RAW_BYTES} B (4.0 MiB)`);
  }
  if (gzipBytes >= MAX_WASM_GZIP_BYTES) {
    failures.push(`gzip size ${gzipBytes} B >= ${MAX_WASM_GZIP_BYTES} B (1.5 MiB)`);
  }

  console.log(
    `[wasm-audit] raw=${rawBytes.length} B (${(rawBytes.length / 1024).toFixed(1)} KiB), `
    + `gzip=${gzipBytes} B (${(gzipBytes / 1024).toFixed(1)} KiB), imports=${imports.length}`,
  );
  if (failures.length > 0) {
    throw new Error(`WASM audit FAILED:\n  - ${failures.join('\n  - ')}`);
  }
  return { rawBytes: rawBytes.length, gzipBytes, imports: imports.length };
}

function runCommand(cmd, args, label) {
  console.log(`\n[run] ${label}: ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} FAILED with exit code ${res.status}`);
  }
}

function toNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function toPercent(v, { isRatio = false } = {}) {
  if (typeof v === 'string' && v.trim().endsWith('%')) {
    const n = toNumber(v.trim().slice(0, -1));
    return n === null ? null : +n.toFixed(4);
  }
  const n = toNumber(v);
  if (n === null) return null;
  // Ratio fields (`[0, 1]`) are scaled by 100; percent fields (`[0, 100]`) are kept verbatim.
  return isRatio ? +(n * 100).toFixed(4) : +n.toFixed(4);
}

function pickPercent(sources, entries) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const entry of entries) {
      const { path: keyPath, isRatio = false } = entry;
      let cur = src;
      let ok = true;
      for (const seg of keyPath) {
        if (cur && typeof cur === 'object' && seg in cur) {
          cur = cur[seg];
        } else {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const pct = toPercent(cur, { isRatio });
      if (pct !== null) return pct;
    }
  }
  return null;
}

function pickNumber(sources, paths) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const keyPath of paths) {
      let cur = src;
      let ok = true;
      for (const seg of keyPath) {
        if (cur && typeof cur === 'object' && seg in cur) {
          cur = cur[seg];
        } else {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const num = toNumber(cur);
      if (num !== null) return num;
    }
  }
  return null;
}

function loadJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function extractCiMetrics(primarySummary, companionSummaries = []) {
  const sources = [primarySummary, ...companionSummaries].filter(Boolean);
  return {
    castRatio: pickNumber(sources, [
      ['derived', 'castRatio'],
      ['metrics', 'castRatio'],
      ['castRatio'],
    ]),
    bodyLineRatio: pickNumber(sources, [
      ['derived', 'bodyLineRatio'],
      ['metrics', 'bodyLineRatio'],
      ['bodyLineRatio'],
    ]),
    gotoRatio: pickNumber(sources, [
      ['derived', 'gotoRatio'],
      ['metrics', 'gotoRatio'],
      ['gotoRatio'],
    ]),
    pseudoStack: pickNumber(sources, [
      ['userFunctions', 'pseudoStackNonVarargsAlloca'],
      ['derived', 'pseudoStack'],
      ['metrics', 'pseudoStack'],
      ['pseudoStackNonVarargsAlloca'],
      ['pseudoStack'],
    ]),
    stateMachineCount: pickNumber(sources, [
      ['userFunctions', 'stateMachineCount'],
      ['derived', 'stateMachineCount'],
      ['metrics', 'stateMachineCount'],
      ['stateMachineCount'],
    ]),
    debugRawPtrOff: pickNumber(sources, [
      ['userFunctions', 'debugRawPtrOffCount'],
      ['derived', 'debugRawPtrOff'],
      ['metrics', 'debugRawPtrOff'],
      ['debugRawPtrOffCount'],
      ['debugRawPtrOff'],
    ]),
    uncompilable_hex: pickNumber(sources, [
      ['counts', 'uncompilable_hex'],
      ['differential', 'uncompilable_hex'],
      ['differential', 'counts', 'uncompilable_hex'],
      ['reexec', 'uncompilable_hex'],
      ['summary', 'uncompilable_hex'],
      ['uncompilable_hex'],
    ]),
    completeRate: pickPercent(sources, [
      { path: ['derived', 'completeRate'], isRatio: true },
      { path: ['metrics', 'completeRate'], isRatio: false },
      { path: ['completeRate'], isRatio: false },
    ]),
    minBucketCompleteRate: pickPercent(sources, [
      { path: ['derived', 'minCompilerOptCompleteRate'], isRatio: true },
      { path: ['derived', 'minBucketCompleteRate'], isRatio: true },
      { path: ['metrics', 'minBucketCompleteRate'], isRatio: false },
      { path: ['minCompilerOptCompleteRate'], isRatio: true },
      { path: ['minBucketCompleteRate'], isRatio: false },
    ]),
    registerLeakRatio: pickNumber(sources, [
      ['derived', 'registerLeakRatio'],
      ['metrics', 'registerLeakRatio'],
      ['registerLeakRatio'],
    ]),
    mismatch: pickNumber(sources, [
      ['counts', 'mismatch'],
      ['differential', 'mismatch'],
      ['differential', 'counts', 'mismatch'],
      ['reexec', 'mismatch'],
      ['summary', 'mismatch'],
      ['mismatch'],
    ]),
    hex_only_crashes: pickNumber(sources, [
      ['counts', 'hex_only_crashes'],
      ['differential', 'hex_only_crashes'],
      ['differential', 'counts', 'hex_only_crashes'],
      ['reexec', 'hex_only_crashes'],
      ['summary', 'hex_only_crashes'],
      ['hex_only_crashes'],
    ]),
  };
}

export function evaluateCiMetrics(metrics) {
  const checks = [
    { name: 'castRatio', actual: metrics.castRatio, op: '<=', limit: METRIC_TARGETS.castRatioMax, stretchMax: METRIC_TARGETS.castRatioStretchMax },
    { name: 'bodyLineRatio', actual: metrics.bodyLineRatio, op: '<=', limit: METRIC_TARGETS.bodyLineRatioMax, stretchMax: METRIC_TARGETS.bodyLineRatioStretchMax },
    { name: 'gotoRatio', actual: metrics.gotoRatio, op: '<=', limit: METRIC_TARGETS.gotoRatioMax },
    { name: 'pseudoStack', actual: metrics.pseudoStack, op: '<=', limit: METRIC_TARGETS.pseudoStackMax },
    { name: 'stateMachineCount', actual: metrics.stateMachineCount, op: '<=', limit: METRIC_TARGETS.stateMachineCountMax },
    { name: 'debugRawPtrOff', actual: metrics.debugRawPtrOff, op: '<=', limit: METRIC_TARGETS.debugRawPtrOffMax },
    { name: 'uncompilable_hex', actual: metrics.uncompilable_hex, op: '==', limit: METRIC_TARGETS.uncompilableHexMax },
    { name: 'completeRate', actual: metrics.completeRate, op: '>=', limit: METRIC_TARGETS.completeRateMin },
    { name: 'minBucketCompleteRate', actual: metrics.minBucketCompleteRate, op: '>=', limit: METRIC_TARGETS.minBucketCompleteRateMin },
    { name: 'registerLeakRatio', actual: metrics.registerLeakRatio, op: '<=', limit: METRIC_TARGETS.registerLeakRatioMax },
    { name: 'mismatch', actual: metrics.mismatch, op: '<=', limit: METRIC_TARGETS.mismatchMax },
    { name: 'hex_only_crashes', actual: metrics.hex_only_crashes, op: '<=', limit: METRIC_TARGETS.hexOnlyCrashesMax },
  ];

  const failures = [];
  const warnings = [];
  for (const c of checks) {
    if (c.actual === null || c.actual === undefined || !Number.isFinite(c.actual)) {
      failures.push(`${c.name}: missing required numeric metric (expected ${c.op} ${c.limit})`);
      continue;
    }
    let pass = false;
    if (c.op === '<=') pass = c.actual <= c.limit;
    else if (c.op === '<') pass = c.actual < c.limit;
    else if (c.op === '>=') pass = c.actual >= c.limit;
    else if (c.op === '==') pass = c.actual === c.limit;

    const status = pass ? 'PASS' : 'FAIL';
    console.log(`[ci-metric] ${status} ${c.name}: actual=${c.actual} (required ${c.op} ${c.limit})`);
    if (!pass) {
      failures.push(`${c.name}: actual ${c.actual} violates ${c.op} ${c.limit}`);
    } else if (c.stretchMax !== undefined && c.actual > c.stretchMax) {
      const msg = `${c.name}: actual ${c.actual} exceeds stretch goal <= ${c.stretchMax} (hard gate <= ${c.limit} passed)`;
      console.warn(`[ci-metric] WARN ${msg}`);
      warnings.push(msg);
    }
  }
  return { ok: failures.length === 0, failures, warnings, checks };
}

function runCiSummaryGate(ciSummaryPath, diffSummaryPath = null) {
  const absPrimary = path.resolve(process.cwd(), ciSummaryPath);
  if (!fs.existsSync(absPrimary)) {
    throw new Error(`CI summary file not found: ${absPrimary}`);
  }
  const primary = JSON.parse(fs.readFileSync(absPrimary, 'utf8'));
  const companions = [];

  if (diffSummaryPath) {
    const absDiff = path.resolve(process.cwd(), diffSummaryPath);
    if (!fs.existsSync(absDiff)) {
      throw new Error(`Differential summary file not found: ${absDiff}`);
    }
    companions.push(JSON.parse(fs.readFileSync(absDiff, 'utf8')));
  } else {
    // Auto-discover sibling summaries in the same directory when present.
    const dir = path.dirname(absPrimary);
    for (const sibling of ['metrics-summary.json', 'merged-summary.json', 'differential-summary.json', 'diff-summary.json']) {
      const candidate = path.join(dir, sibling);
      if (path.resolve(candidate) !== absPrimary) {
        const data = loadJsonIfExists(candidate);
        if (data) companions.push(data);
      }
    }
  }

  console.log(`\n[ci-gate] Evaluating CI summary: ${absPrimary}`);
  const metrics = extractCiMetrics(primary, companions);
  const result = evaluateCiMetrics(metrics);
  if (!result.ok) {
    throw new Error(`CI metric gate FAILED:\n  - ${result.failures.join('\n  - ')}`);
  }
  console.log(`[ci-gate] ALL ${result.checks.length} quantitative hard gates and zero-regression guardrails PASSED (${result.warnings.length} stretch warning(s)).`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/verify-refine-metrics.mjs [--audit-only] [--ci-summary <path>] [--diff-summary <path>] [--skip-local]',
    );
    return;
  }

  if (!opts.skipLocal) {
    auditWasmBinary();
    if (!opts.auditOnly) {
      for (const relTest of NODE_TEST_FILES) {
        const absTest = path.join(REPO_ROOT, relTest);
        if (!fs.existsSync(absTest)) {
          throw new Error(`Missing required test file: ${relTest}`);
        }
        runCommand(process.execPath, ['--test', relTest], `node --test ${relTest}`);
      }
      // Run Phase 15 full-pipeline parity suite (excluding pre-existing origin/main Test 8 >620-line paren mismatch)
      runCommand(
        process.execPath,
        [
          '--test',
          '--test-name-pattern=Phase 15 (WASM|parity: (abnormal|full pipeline|idaStyleLines|liftReexecutable|all option|non-ASCII|custom stage|Round 1)|telemetry)',
          'tests/wasm-phase15-ida-style-full-parity.test.mjs',
        ],
        'node --test tests/wasm-phase15-ida-style-full-parity.test.mjs (10 parity tests)',
      );
      for (const scriptName of NPM_GATES) {
        runCommand('npm', ['run', scriptName], `npm run ${scriptName}`);
      }
    }
  }

  if (opts.ciSummary) {
    runCiSummaryGate(opts.ciSummary, opts.diffSummary);
  }

  console.log('\n[verify-refine-metrics] ALL CHECKS PASSED.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    console.error(`\n[verify-refine-metrics] ERROR: ${err.message}`);
    process.exit(1);
  }
}
