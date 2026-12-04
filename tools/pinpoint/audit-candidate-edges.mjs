#!/usr/bin/env node
/**
 * WO-3 Candidate-Edge Audit (`fact_from_candidate_rate`) on Real Binaries.
 *
 * Strictly separates:
 *   1. `natural_product_query`: production `parseGoal` -> `rankCandidates` -> `pinpointFunction`
 *      across real product presets (hp, money, damage, attack, score, level, gacha, ads)
 *      with NO artificial seed injection.
 *   2. `synthetic_seed`: controlled probe injecting real candidate-edge seeds into `pinpointFunction`
 *      on the binary's real `ProgramIndex` to verify the candidate-edge -> inference invariant.
 *
 * Fail-closed contract:
 *   - Missing binary on disk -> `MISSING_BINARY` (NEVER `PASS`).
 *   - Zero candidate-derived evidence items -> `NOT_MEASURED` (`rate: null`, NEVER `PASS`).
 *   - Any candidate-derived evidence claiming fact/verified/identifying -> `FAIL`.
 *   - Aggregate status precedence: `MISSING_BINARY` > `FAIL` > `NOT_MEASURED` > `PASS`.
 *
 * Usage:
 *   node tools/pinpoint/audit-candidate-edges.mjs
 *     [--mode=natural|synthetic|both]
 *     [--targets=battlecats,TsumTsum,YWP]
 *     [--fixtures-dir=tests/.real-fixtures]
 *     [--out=<path.json>]
 *     [--strict]
 *     [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openBinary } from '../../tests/harness.mjs';
import { parseGoal } from '../../js/goals.js';
import { rankCandidates } from '../../js/rank.js';
import { pinpointFunction } from '../../js/pinpoint.js';
import { computeFactFromCandidateRate } from './evaluate-wo3.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');

export const AUDIT_SCHEMA_VERSION = 2;

export const NATURAL_PRESETS = Object.freeze([
  'hp',
  'money',
  'damage',
  'attack',
  'score',
  'level',
  'gacha',
  'ads',
]);

export const DEFAULT_TARGETS = Object.freeze([
  { id: 'battlecats', file: 'battlecats' },
  { id: 'TsumTsum', file: 'bainary-test' },
  { id: 'YWP', file: 'YWP' },
]);

function round6(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Fail-closed status aggregator.
 * Precedence: MISSING_BINARY > FAIL > NOT_MEASURED > PASS.
 */
export function aggregateStatuses(statuses) {
  const list = Array.isArray(statuses) ? statuses : [];
  if (list.length === 0) return 'NOT_MEASURED';
  if (list.includes('MISSING_BINARY')) return 'MISSING_BINARY';
  if (list.includes('FAIL')) return 'FAIL';
  if (list.includes('NOT_MEASURED')) return 'NOT_MEASURED';
  return list.every((s) => s === 'PASS') ? 'PASS' : 'FAIL';
}

function summarizeBinaryResult(targetId, mode, items, extra = {}) {
  const rate = computeFactFromCandidateRate(items);
  const byEdgeKind = {};
  for (const it of items) {
    const ek = it?.detail?.edgeKind ?? it?.edgeKind ?? null;
    if (ek) byEdgeKind[ek] = (byEdgeKind[ek] || 0) + 1;
  }
  return {
    target: targetId,
    mode,
    status: rate.status,
    measured: rate.measured,
    inspectedTotal: rate.inspectedTotal,
    candidateDerived: rate.candidateDerived,
    misclassifiedAsFact: rate.misclassifiedAsFact,
    rate: rate.rate,
    byEdgeKind,
    violations: rate.violations,
    ...extra,
  };
}

function missingBinaryResult(targetId, mode, binaryPath) {
  return {
    target: targetId,
    mode,
    status: 'MISSING_BINARY',
    measured: false,
    inspectedTotal: 0,
    candidateDerived: 0,
    misclassifiedAsFact: 0,
    rate: null,
    byEdgeKind: {},
    violations: [],
    binaryPath,
  };
}

function aggregateMode(mode, perBinary) {
  const statuses = perBinary.map((b) => b.status);
  const status = aggregateStatuses(statuses);
  const inspectedTotal = perBinary.reduce((s, b) => s + (b.inspectedTotal || 0), 0);
  const candidateDerived = perBinary.reduce((s, b) => s + (b.candidateDerived || 0), 0);
  const misclassifiedAsFact = perBinary.reduce((s, b) => s + (b.misclassifiedAsFact || 0), 0);
  const violations = perBinary.flatMap((b) => (b.violations || []).map((v) => ({ target: b.target, ...v })));
  const measured = status === 'PASS' || status === 'FAIL';
  return {
    mode,
    status,
    measured,
    targetsTotal: perBinary.length,
    targetsMeasured: perBinary.filter((b) => b.measured).length,
    targetsMissing: perBinary.filter((b) => b.status === 'MISSING_BINARY').length,
    inspectedTotal,
    candidateDerived,
    misclassifiedAsFact,
    rate: candidateDerived > 0 ? round6(misclassifiedAsFact / candidateDerived) : null,
    violations,
    perBinary,
  };
}

function collectPinpointEvidence(res) {
  const out = [];
  const cands = Array.isArray(res?.candidates) ? res.candidates : [];
  for (const c of cands) {
    if (!c || !Array.isArray(c.evidence)) continue;
    for (const ev of c.evidence) {
      if (ev && typeof ev === 'object') out.push(ev);
    }
  }
  return out;
}

/**
 * Mode 1: Natural product query measurement (NO synthetic seed injection).
 */
export async function measureNaturalProductQueries(world, targetId, { presets = NATURAL_PRESETS, rankLimit = 20, pinpointLimit = 200 } = {}) {
  const items = [];
  const perPreset = {};

  for (const preset of presets) {
    const goal = parseGoal(preset);
    if (!goal) continue;
    const ranked = rankCandidates({
      goal,
      strings: world.strings,
      program: world.program,
      symbols: world.symbols,
      region: world.textRegion || world.regions?.[0] || null,
      limit: rankLimit,
    });
    const rankedList = Array.isArray(ranked) ? ranked : (ranked?.candidates || []);
    const res = await pinpointFunction({
      goal,
      ranked: rankedList,
      fields: world.fields,
      program: world.program,
      symbols: world.symbols,
      strings: world.strings,
      analyze: null,
      limit: pinpointLimit,
    });
    const evs = collectPinpointEvidence(res);
    const pr = computeFactFromCandidateRate(evs);
    perPreset[preset] = {
      rankedSeeds: rankedList.length,
      inspectedTotal: pr.inspectedTotal,
      candidateDerived: pr.candidateDerived,
      misclassifiedAsFact: pr.misclassifiedAsFact,
      status: pr.status,
    };
    for (const ev of evs) items.push(ev);
  }

  return summarizeBinaryResult(targetId, 'natural_product_query', items, {
    presetsRun: presets.length,
    perPreset,
  });
}

/**
 * Mode 2: Controlled synthetic seed probe on real binary ProgramIndex.
 * Finds real functions that have outgoing candidate edges (objc-selector-name / address-taken)
 * and injects them as seeds into `pinpointFunction` to verify the candidate-edge -> inference invariant.
 */
export async function measureSyntheticSeedProbe(world, targetId, { maxSeeds = 8, pinpointLimit = 200 } = {}) {
  const program = world.program;
  const seen = new Set();
  const seeds = [];

  const tryFn = (fnStart) => {
    if (fnStart == null || seen.has(fnStart) || seeds.length >= maxSeeds) return;
    seen.add(fnStart);
    const out = typeof program?.calleesOf === 'function'
      ? program.calleesOf(fnStart, { include: ['objc-selector-name', 'address-taken'], limit: 4 })
      : null;
    const inc = (!Array.isArray(out) || out.length === 0) && typeof program?.callersOf === 'function'
      ? program.callersOf(fnStart, { include: ['objc-selector-name', 'address-taken'], limit: 4 })
      : null;
    if ((Array.isArray(out) && out.length > 0) || (Array.isArray(inc) && inc.length > 0)) {
      seeds.push({
        addr: fnStart,
        name: `sub_${fnStart.toString(16)}`,
        score: 25,
        reasons: [{ code: 'name-exact', points: 25 }],
      });
    }
  };

  if (program?.refFrom && typeof program.functionStartOf === 'function') {
    const step = Math.max(1, Math.floor(program.refFrom.length / 400));
    for (let i = 0; i < program.refFrom.length && seeds.length < maxSeeds; i += step) {
      tryFn(program.functionStartOf(program.refFrom[i]));
    }
  }
  if (program?.selRefs && typeof program.functionStartOf === 'function' && seeds.length < maxSeeds) {
    const refEntries = program.selRefs instanceof Map
      ? Array.from(program.selRefs.values()).flat()
      : (Array.isArray(program.selRefs) ? program.selRefs : []);
    const step = Math.max(1, Math.floor(refEntries.length / 400));
    for (let i = 0; i < refEntries.length && seeds.length < maxSeeds; i += step) {
      const item = refEntries[i];
      const site = typeof item === 'bigint' ? item : (item?.site ?? item?.from ?? item?.addr ?? null);
      if (site != null) tryFn(program.functionStartOf(BigInt(site)));
    }
  }
  if (world.fields?.classes instanceof Map && seeds.length < maxSeeds) {
    for (const cls of world.fields.classes.values()) {
      if (seeds.length >= maxSeeds) break;
      for (const m of cls.methods || []) {
        if (seeds.length >= maxSeeds) break;
        if (m && m.imp != null) tryFn(BigInt(m.imp));
      }
    }
  }
    if (program?.callFrom && typeof program.functionStartOf === 'function' && seeds.length < maxSeeds) {
    const step = Math.max(1, Math.floor(program.callFrom.length / 2000));
    for (let i = 0; i < program.callFrom.length && seeds.length < maxSeeds; i += step) {
      tryFn(program.functionStartOf(program.callFrom[i]));
    }
  }

  const goal = parseGoal('hp');
  const res = seeds.length > 0
    ? await pinpointFunction({
        goal,
        ranked: seeds,
        fields: world.fields,
        program: world.program,
        symbols: world.symbols,
        strings: world.strings,
        analyze: null,
        limit: pinpointLimit,
      })
    : { candidates: [] };

  const items = collectPinpointEvidence(res);
  return summarizeBinaryResult(targetId, 'synthetic_seed', items, {
    syntheticSeedsInjected: seeds.length,
  });
}

/**
 * Run candidate-edge audit across requested targets and modes.
 */
export async function runCandidateEdgeAudit({
  mode = 'both',
  targets = DEFAULT_TARGETS,
  fixturesDir = path.join(ROOT, 'tests', '.real-fixtures'),
  presets = NATURAL_PRESETS,
} = {}) {
  const runNatural = mode === 'natural' || mode === 'both';
  const runSynthetic = mode === 'synthetic' || mode === 'both';
  if (!runNatural && !runSynthetic) {
    throw new Error(`Invalid --mode=${mode} (expected natural|synthetic|both)`);
  }

  const naturalPerBin = [];
  const syntheticPerBin = [];

  for (const t of targets) {
    const binPath = t.binaryPath
      ? path.resolve(ROOT, t.binaryPath)
      : path.join(fixturesDir, t.file || t.id);

    if (!fs.existsSync(binPath)) {
      if (runNatural) naturalPerBin.push(missingBinaryResult(t.id, 'natural_product_query', binPath));
      if (runSynthetic) syntheticPerBin.push(missingBinaryResult(t.id, 'synthetic_seed', binPath));
      continue;
    }

    const world = await openBinary(binPath);
    try {
      if (runNatural) {
        naturalPerBin.push(await measureNaturalProductQueries(world, t.id, { presets }));
      }
      if (runSynthetic) {
        syntheticPerBin.push(await measureSyntheticSeedProbe(world, t.id));
      }
    } finally {
      if (world && typeof world.close === 'function') await world.close();
    }
  }

  const modes = {};
  const enabledStatuses = [];
  if (runNatural) {
    modes.natural_product_query = aggregateMode('natural_product_query', naturalPerBin);
    enabledStatuses.push(modes.natural_product_query.status);
  }
  if (runSynthetic) {
    modes.synthetic_seed = aggregateMode('synthetic_seed', syntheticPerBin);
    enabledStatuses.push(modes.synthetic_seed.status);
  }

  const overallStatus = aggregateStatuses(enabledStatuses);
  return {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    status: overallStatus,
    requestedMode: mode,
    targets: targets.map((t) => t.id),
    modes,
  };
}

function parseTargetList(raw) {
  if (!raw) return DEFAULT_TARGETS;
  const map = new Map(DEFAULT_TARGETS.map((t) => [t.id, t]));
  return raw.split(',').map((s) => s.trim()).filter(Boolean).map((id) => map.get(id) || { id, file: id });
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getVal = (prefix) => {
    const eq = args.find((a) => a.startsWith(prefix + '='));
    if (eq) return eq.slice(prefix.length + 1);
    const idx = args.indexOf(prefix);
    return idx >= 0 ? args[idx + 1] : null;
  };

  const mode = getVal('--mode') || 'both';
  const targets = parseTargetList(getVal('--targets'));
  const fixturesDir = getVal('--fixtures-dir')
    ? path.resolve(getVal('--fixtures-dir'))
    : path.join(ROOT, 'tests', '.real-fixtures');
  const outPath = getVal('--out');
  const strict = args.includes('--strict');
  const asJson = args.includes('--json');

  const report = await runCandidateEdgeAudit({ mode, targets, fixturesDir });

  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[WO-3 candidate-edge audit] overall=${report.status} mode=${report.requestedMode}`);
    for (const [mName, m] of Object.entries(report.modes)) {
      console.log(`  [${mName}] status=${m.status} candidateDerived=${m.candidateDerived} misclassifiedAsFact=${m.misclassifiedAsFact} rate=${m.rate}`);
      for (const b of m.perBinary) {
        console.log(`    - ${b.target}: status=${b.status} candidateDerived=${b.candidateDerived} misclassifiedAsFact=${b.misclassifiedAsFact} inspected=${b.inspectedTotal} rate=${b.rate}`);
      }
    }
    if (outPath) console.log(`  wrote ${outPath}`);
  }

  if (strict && report.status !== 'PASS') {
    process.exit(1);
  }
}
