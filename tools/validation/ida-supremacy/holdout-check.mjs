#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeSubjectCompletion } from '../public-benchmark/run-case.mjs';
import { structuralReadabilityMetrics } from '../public-benchmark/metrics.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SUBJECT_SCRIPT = path.join(REPO_ROOT, 'tools/validation/public-benchmark/subject.mjs');

const MAPPING_SYM_RE = /^\$[xadtn](?:\.|$)/;
const RAW_PTR_OFF_RE = /\*\s*\(\s*[^()\n]+\*\s*\)\s*\(\s*(?:\([^()\n]+\)\s*)?[A-Za-z_]\w*\s*[+-]\s*(?:0x[0-9a-fA-F]+|\d+)\s*\)/g;

function runSubjectToFile(binaryPath, outJsonPath, errLogPath) {
  const outFd = fs.openSync(outJsonPath, 'w');
  const errFd = fs.openSync(errLogPath, 'w');
  const t0 = performance.now();
  const proc = spawnSync(process.execPath, ['--max-old-space-size=6144', SUBJECT_SCRIPT, binaryPath, '--progress'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', outFd, errFd],
    timeout: 600000,
  });
  const elapsedMs = performance.now() - t0;
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  return { exitCode: proc.status, signal: proc.signal, error: proc.error, elapsedMs };
}

function analyzeSubjectOutput(outJsonPath, binaryPath, run) {
  // REG-HOLDOUT-EXIT (tests/public-benchmark/holdout.test.mjs): a subject
  // killed at 600s can leave empty or even valid stdout. Neither measures
  // a 0% partial rate. Classify the process before interpreting its output.
  const raw = normalizeSubjectCompletion({
    stdout: run.error || run.signal ? '' : fs.readFileSync(outJsonPath, 'utf8'),
    code: run.exitCode,
    signal: run.signal,
    error: run.error,
    timed: run.error?.code === 'ETIMEDOUT',
  });
  if (raw.state !== 'PASS') return { state: raw.state, error: raw.reason || raw.state };
  const funcs = raw.functions;
  if (!funcs.length) return { state: 'ERROR', error: 'subject-no-functions' };
  const sizeBytes = fs.statSync(binaryPath).size;
  let complete = 0;
  let partial = 0;
  let stateMachine = 0;
  let pseudoStack = 0;
  let mappingSymbols = 0;
  let rawPtrOffFuncs = 0;
  let rawPtrOffSites = 0;
  const mappingExamples = [];

  for (const fn of funcs) {
    if (fn.name && MAPPING_SYM_RE.test(fn.name)) {
      mappingSymbols++;
      if (mappingExamples.length < 10) mappingExamples.push({ address: fn.address, name: fn.name });
    }
    const code = fn.pseudocode ?? '';
    const m = structuralReadabilityMetrics(code);
    if (m.hasStateMachine) stateMachine++;
    if (m.hasPseudoStack) pseudoStack++;
    const isPartial = (fn.state && fn.state !== 'PASS')
      || fn.completeness === 'partial'
      || fn.completeness === 'fallback'
      || fn.completeness === 'incomplete'
      || m.hasStateMachine
      || m.hasPseudoStack;
    if (isPartial) partial++;
    else complete++;

    const rawMatches = [...code.matchAll(RAW_PTR_OFF_RE)];
    if (rawMatches.length > 0) {
      rawPtrOffFuncs++;
      rawPtrOffSites += rawMatches.length;
    }
  }

  return {
    state: raw.state,
    sizeBytes,
    sizeMB: +(sizeBytes / (1024 * 1024)).toFixed(2),
    functionCount: funcs.length,
    completeCount: complete,
    partialCount: partial,
    partialRate: funcs.length > 0 ? +(partial / funcs.length).toFixed(4) : 0,
    stateMachineCount: stateMachine,
    stateMachineRate: funcs.length > 0 ? +(stateMachine / funcs.length).toFixed(4) : 0,
    pseudoStackCount: pseudoStack,
    mappingSymbolCount: mappingSymbols,
    mappingExamples,
    rawPtrOffFuncs,
    rawPtrOffSites,
  };
}

function measureEntry(item, outDir, runSubject) {
  const outJsonPath = path.join(outDir, `${item.name}.json`);
  const errLogPath = path.join(outDir, `${item.name}.err.log`);
  console.log(`[holdout] running ${item.name} (${item.binary})...`);
  const run = runSubject(item.binary, outJsonPath, errLogPath);
  let stats = null;
  try {
    stats = analyzeSubjectOutput(outJsonPath, item.binary, run);
  } catch (e) {
    stats = { state: 'ERROR', error: String(e?.message || e) };
  }
  const sec = +(run.elapsedMs / 1000).toFixed(2);
  const est10MB = stats?.sizeMB > 0 ? +((sec / stats.sizeMB) * 10).toFixed(2) : null;
  const entryResult = {
    name: item.name,
    binary: path.basename(item.binary),
    strippedOf: item.strippedOf ?? null,
    hasDwarf: !!item.hasDwarf,
    exitCode: run.exitCode,
    signal: run.signal ?? null,
    elapsedSec: sec,
    est10MBSec: est10MB,
    ...stats,
  };
  const prefix = `[holdout] ${item.name}: ${sec}s`;
  if (stats.error) {
    console.error(`${prefix}, ${stats.state}: ${stats.error}`);
  } else {
    console.log(`${prefix}, ${stats.sizeMB}MB, funcs=${stats.functionCount}, partial=${(stats.partialRate * 100).toFixed(1)}%, stateMachine=${(stats.stateMachineRate * 100).toFixed(2)}%, mappingSym=${stats.mappingSymbolCount}`);
  }
  return entryResult;
}

export function measureHoldouts(entries, outDir, runSubject = runSubjectToFile) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('No holdout inputs');
  fs.mkdirSync(outDir, { recursive: true });
  const results = entries.map(item => measureEntry(item, outDir, runSubject));
  // Compute stripped discovery ratios
  const byName = new Map(results.map(r => [r.name, r]));
  for (const r of results) {
    if (r.strippedOf && byName.has(r.strippedOf)) {
      const base = byName.get(r.strippedOf);
      if (base.functionCount > 0 && r.functionCount >= 0) {
        r.strippedDiscoveryRatio = +(r.functionCount / base.functionCount).toFixed(4);
      }
    }
  }

  return {
    timestamp: new Date().toISOString(),
    results,
    gates: {
      // REG-HOLDOUT-GATES (tests/public-benchmark/holdout.test.mjs):
      // the rounded display rates can conceal a small threshold breach.
      c8_partial_le_10pct: results.every(r => !r.error && r.partialCount * 10 <= r.functionCount),
      c8_state_machine_le_1pct: results.every(r => !r.error && r.stateMachineCount * 100 <= r.functionCount),
      c10_stripped_discovery_ge_98pct: results.filter(r => r.strippedOf).every(r => {
        const base = byName.get(r.strippedOf);
        return !r.error && base?.functionCount > 0 && r.functionCount * 100 >= base.functionCount * 98;
      }),
      c12_mapping_symbols_eq_0: results.every(r => !r.error && r.mappingSymbolCount === 0),
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  function getOpt(name, fallback = null) {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] : fallback;
  }

  const configPath = path.resolve(getOpt('--config', '/tmp/holdout-config.json'));
  const outDir = path.resolve(getOpt('--out', '/tmp/holdout-out'));
  const summary = measureHoldouts(JSON.parse(fs.readFileSync(configPath, 'utf8')), outDir);
  fs.writeFileSync(path.join(outDir, 'holdout-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log('=== HOLDOUT SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  // Preserve the report even when every subject ran but a quality gate failed.
  const failed = Object.keys(summary.gates).filter(name => !summary.gates[name]);
  if (failed.length) console.error(`[holdout] failed gates: ${failed.join(', ')}`);
  if (failed.length || summary.results.some(r => r.error)) process.exitCode = 1;
}
