#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { structuralReadabilityMetrics } from '../public-benchmark/metrics.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SUBJECT_SCRIPT = path.join(REPO_ROOT, 'tools/validation/public-benchmark/subject.mjs');

const argv = process.argv.slice(2);
function getOpt(name, fallback = null) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : fallback;
}

const configPath = path.resolve(getOpt('--config', '/tmp/holdout-config.json'));
const outDir = path.resolve(getOpt('--out', '/tmp/holdout-out'));
fs.mkdirSync(outDir, { recursive: true });

const MAPPING_SYM_RE = /^\$[xadtn](?:\.|$)/;
const RAW_PTR_OFF_RE = /\*\s*\(\s*[^()\n]+\*\s*\)\s*\(\s*(?:\([^()\n]+\)\s*)?[A-Za-z_]\w*\s*[+-]\s*(?:0x[0-9a-fA-F]+|\d+)\s*\)/g;

const entries = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const results = [];

function runSubjectToFile(binaryPath, outJsonPath, errLogPath) {
  const outFd = fs.openSync(outJsonPath, 'w');
  const errFd = fs.openSync(errLogPath, 'w');
  const t0 = performance.now();
  const proc = spawnSync(process.execPath, ['--max-old-space-size=6144', SUBJECT_SCRIPT, binaryPath], {
    cwd: REPO_ROOT,
    stdio: ['ignore', outFd, errFd],
    timeout: 600000,
  });
  const elapsedMs = performance.now() - t0;
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  return { exitCode: proc.status, signal: proc.signal, elapsedMs };
}

function analyzeSubjectOutput(outJsonPath, binaryPath) {
  const sizeBytes = fs.statSync(binaryPath).size;
  const raw = JSON.parse(fs.readFileSync(outJsonPath, 'utf8'));
  const funcs = Array.isArray(raw.functions) ? raw.functions : [];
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

for (const item of entries) {
  const outJsonPath = path.join(outDir, `${item.name}.json`);
  const errLogPath = path.join(outDir, `${item.name}.err.log`);
  console.log(`[holdout] running ${item.name} (${item.binary})...`);
  const run = runSubjectToFile(item.binary, outJsonPath, errLogPath);
  let stats = null;
  try {
    stats = analyzeSubjectOutput(outJsonPath, item.binary);
  } catch (e) {
    stats = { error: String(e?.message || e) };
  }
  const sec = +(run.elapsedMs / 1000).toFixed(2);
  const est10MB = stats?.sizeMB > 0 ? +((sec / stats.sizeMB) * 10).toFixed(2) : null;
  const entryResult = {
    name: item.name,
    binary: path.basename(item.binary),
    strippedOf: item.strippedOf ?? null,
    hasDwarf: !!item.hasDwarf,
    exitCode: run.exitCode,
    elapsedSec: sec,
    est10MBSec: est10MB,
    ...stats,
  };
  results.push(entryResult);
  console.log(`[holdout] ${item.name}: ${sec}s, ${stats?.sizeMB ?? '?'}MB, funcs=${stats?.functionCount ?? '?'}, partial=${((stats?.partialRate ?? 0) * 100).toFixed(1)}%, stateMachine=${((stats?.stateMachineRate ?? 0) * 100).toFixed(2)}%, mappingSym=${stats?.mappingSymbolCount ?? '?'}`);
}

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

const summary = {
  timestamp: new Date().toISOString(),
  results,
  gates: {
    c8_partial_le_10pct: results.every(r => !r.error && r.partialRate <= 0.10),
    c8_state_machine_le_1pct: results.every(r => !r.error && r.stateMachineRate <= 0.01),
    c10_stripped_discovery_ge_98pct: results.filter(r => r.strippedOf).every(r => (r.strippedDiscoveryRatio ?? 0) >= 0.98),
    c12_mapping_symbols_eq_0: results.every(r => !r.error && r.mappingSymbolCount === 0),
  },
};

fs.writeFileSync(path.join(outDir, 'holdout-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log('=== HOLDOUT SUMMARY ===');
console.log(JSON.stringify(summary, null, 2));
