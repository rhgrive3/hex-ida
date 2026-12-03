#!/usr/bin/env node
/**
 * Real-binary evidence-graph audit for `fact_from_candidate_rate`.
 * Traverses ProgramIndex candidate edges (address-taken, objc-selector-name, vtable-slot)
 * through production `pinpointFunction()` BFS and collects emitted evidence outputs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openBinary } from '../../tests/harness.mjs';
import { CANDIDATE_EDGE_KINDS } from '../../js/program.js';
import { pinpointFunction } from '../../js/pinpoint/location-function.js';
import { goalFromPreset } from '../../js/goals.js';
import { computeFactFromCandidateRate } from './evaluate-wo3.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const TARGET_FILES = {
  battlecats: 'tests/.real-fixtures/battlecats',
  TsumTsum: 'tests/.real-fixtures/bainary-test',
  YWP: 'tests/.real-fixtures/YWP',
};

export async function auditCandidateEdgesOnBinaries({ targets = ['battlecats', 'TsumTsum', 'YWP'], maxSeedsPerBinary = 12 } = {}) {
  const goal = goalFromPreset('hp');
  const evidenceOutputs = [];
  const perBinary = {};

  for (const name of targets) {
    const rel = TARGET_FILES[name];
    if (!rel) continue;
    const binPath = path.resolve(ROOT, rel);
    if (!fs.existsSync(binPath)) {
      perBinary[name] = { status: 'MISSING_BINARY', seedsTested: 0, candidateDerived: 0 };
      continue;
    }
    const w = await openBinary(binPath, { objc: true });
    const candidateTargets = [];
    const seenTargets = new Set();
    const refTo = w.program?.refTo;
    if (refTo && refTo.length) {
      const step = Math.max(1, Math.floor(refTo.length / 2000));
      for (let i = 0; i < refTo.length && candidateTargets.length < 200; i += step) {
        const target = refTo[i];
        const fnStart = w.program.functionStartOf?.(target);
        if (fnStart == null) continue;
        const key = fnStart.toString();
        if (seenTargets.has(key)) continue;
        seenTargets.add(key);
        candidateTargets.push(fnStart);
      }
    }
    candidateTargets.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const seeds = [];
    for (let i = 0; i < candidateTargets.length && seeds.length < maxSeedsPerBinary; i++) {
      const fn = candidateTargets[i];
      const candCallers = w.program?.callersOf?.(fn, { limit: 8, include: CANDIDATE_EDGE_KINDS }) || [];
      if (candCallers.length > 0) {
        const range = w.program.functionRange?.(fn);
        seeds.push({
          addr: fn,
          name: w.symbols?.nameAt?.(fn) || `sub_${fn.toString(16)}`,
          strings: [{ text: 'hp', addr: fn, site: fn, users: 1, score: 15 }],
          reasons: [{ code: 'string-ref', points: 20, detail: { text: 'hp', addr: fn } }],
          stats: range ? w.program.statsOf?.(fn, range.end) : null,
        });
      }
    }
    const fns = candidateTargets;

    const binEv = [];
    if (seeds.length > 0) {
      const res = await pinpointFunction({
        goal,
        ranked: seeds,
        program: w.program,
        symbols: w.symbols,
        fields: w.fields,
        strings: w.strings,
        functionCount: Math.max(200, fns.length),
      });
      for (const cand of res.candidates || []) {
        for (const ev of cand.evidence || []) {
          binEv.push(ev);
          evidenceOutputs.push(ev);
        }
      }
    }
    const binRate = computeFactFromCandidateRate(binEv);
    perBinary[name] = {
      seedsTested: seeds.length,
      inspectedTotal: binRate.inspectedTotal,
      candidateDerived: binRate.candidateDerived,
      misclassifiedAsFact: binRate.misclassifiedAsFact,
      rate: binRate.rate,
      status: binRate.status,
    };
  }

  const summary = computeFactFromCandidateRate(evidenceOutputs);
  return { summary, perBinary, evidenceOutputs };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const eq = args.find((a) => a.startsWith(flag + '='));
    if (eq) return eq.slice(flag.length + 1);
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  const targetsArg = getArg('--targets');
  const targets = targetsArg ? targetsArg.split(',').map((s) => s.trim()).filter(Boolean) : ['battlecats', 'TsumTsum', 'YWP'];
  const outPath = getArg('--out');
  const maxSeeds = Number(getArg('--max-seeds') || 12);

  const result = await auditCandidateEdgesOnBinaries({ targets, maxSeedsPerBinary: maxSeeds });
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify({ summary: result.summary, perBinary: result.perBinary }, null, 2));
}
