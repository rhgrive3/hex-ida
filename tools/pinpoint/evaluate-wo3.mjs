#!/usr/bin/env node
/**
 * WO-3 L3 Evaluation Harness:
 *   1. Leave-One-Binary-Out (LOBO) holdout evaluation (strict binary-level split).
 *   2. `fact_from_candidate_rate`: proportion of evidence/tool/UI rows derived from
 *      candidate call-graph edges (`objc-selector-name`, `vtable-slot`, `address-taken`)
 *      that were erroneously emitted as `kind === 'fact'` or `id === true` (target: 0).
 *   3. Per-evidence-code ablation contribution (`deltaTop1` on holdout).
 *   4. Deterministic report writer (`tools/pinpoint/report-<sha>.json`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EVIDENCE, evidenceKind, isIdentifying } from '../../js/evidence.js';
import { CANDIDATE_EDGE_KINDS, normalizeEdgeKind } from '../../js/program.js';

const CANDIDATE_SET = new Set(CANDIDATE_EDGE_KINDS);

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round6(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Inspect Pinpoint evidence items, AI tool rows, or UI rows and compute
 * `fact_from_candidate_rate` = candidate_as_fact / total_candidate_derived.
 * Target: 0.
 */
export function computeFactFromCandidateRate(items = []) {
  let candidateDerived = 0;
  let misclassifiedAsFact = 0;
  const violations = [];

  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    const rawEdgeKind = item.edgeKind ?? item.detail?.edgeKind ?? item.kind ?? null;
    const normEdge = rawEdgeKind ? normalizeEdgeKind(rawEdgeKind) : null;
    const isCandidateEdge = Boolean(
      (normEdge && CANDIDATE_SET.has(normEdge))
      || item.candidate === true
      || item.confidence === 'candidate'
      || item.detail?.candidate === true
    );
    if (!isCandidateEdge) continue;

    candidateDerived++;
    const code = item.code || null;
    const declaredKind = item.evidenceKind ?? (code ? evidenceKind(code) : null) ?? item.claimKind ?? null;
    const declaredId = item.id ?? (code ? isIdentifying(code) : false);
    const claimedFact = declaredKind === 'fact' || declaredKind === 'verified' || declaredId === true || item.claimedAsFact === true;
    if (claimedFact) {
      misclassifiedAsFact++;
      violations.push({
        code,
        edgeKind: normEdge || rawEdgeKind,
        declaredKind,
        declaredId: Boolean(declaredId),
      });
    }
  }

  return {
    candidateDerived,
    misclassifiedAsFact,
    rate: candidateDerived > 0 ? round6(misclassifiedAsFact / candidateDerived) : 0,
    violations,
  };
}

/**
 * Compute top-1, top-5, and MRR for a set of goal-level candidate lists.
 * Each goal record: `{ binary, goal, candidates: [{ id, isPositive, evidence: [{ code, strength? }] }] }`.
 */
export function scoreGoalRecords(records, lrTable, { excludeCode = null } = {}) {
  const byBinary = new Map();
  const byGoal = [];
  let total = 0;
  let top1Hits = 0;
  let top5Hits = 0;
  let mrrSum = 0;

  const sortedRecords = (records || []).slice().sort((a, b) => {
    const bc = cmpStr(String(a.binary || ''), String(b.binary || ''));
    if (bc !== 0) return bc;
    return cmpStr(String(a.goal || ''), String(b.goal || ''));
  });

  for (const rec of sortedRecords) {
    const scored = (rec.candidates || []).map((c) => {
      let score = 0;
      const evList = Array.isArray(c.evidence) ? c.evidence : [];
      // Deterministic sort before float addition (WO-3 §8)
      const orderedEv = evList.slice().sort((x, y) => cmpStr(String(x?.code || ''), String(y?.code || '')));
      for (const ev of orderedEv) {
        if (!ev?.code || ev.code === excludeCode) continue;
        const lr = lrTable && Object.hasOwn(lrTable, ev.code)
          ? Number(lrTable[ev.code])
          : (Object.hasOwn(EVIDENCE, ev.code) ? Number(EVIDENCE[ev.code].lr) : 1);
        const strength = ev.strength != null && Number.isFinite(Number(ev.strength)) ? Number(ev.strength) : 1;
        if (Number.isFinite(lr) && lr > 0) score += Math.log(lr) * strength;
      }
      return { id: String(c.id ?? ''), isPositive: Boolean(c.isPositive), score };
    });

    scored.sort((a, b) => (b.score - a.score) || cmpStr(a.id, b.id));
    const rankIdx = scored.findIndex((x) => x.isPositive);
    const rank = rankIdx >= 0 ? rankIdx + 1 : null;
    const hit1 = rank === 1 ? 1 : 0;
    const hit5 = rank != null && rank <= 5 ? 1 : 0;
    const rr = rank != null ? 1 / rank : 0;

    total++;
    top1Hits += hit1;
    top5Hits += hit5;
    mrrSum += rr;

    const bin = String(rec.binary || 'unknown');
    let b = byBinary.get(bin);
    if (!b) {
      b = { binary: bin, total: 0, top1Hits: 0, top5Hits: 0, mrrSum: 0 };
      byBinary.set(bin, b);
    }
    b.total++;
    b.top1Hits += hit1;
    b.top5Hits += hit5;
    b.mrrSum += rr;

    byGoal.push({
      binary: bin,
      goal: String(rec.goal || ''),
      rank,
      top1: hit1 === 1,
      top5: hit5 === 1,
      rr: round6(rr),
    });
  }

  const perBinary = {};
  for (const bin of Array.from(byBinary.keys()).sort(cmpStr)) {
    const b = byBinary.get(bin);
    perBinary[bin] = {
      goals: b.total,
      top1: b.total > 0 ? round6(b.top1Hits / b.total) : 0,
      top5: b.total > 0 ? round6(b.top5Hits / b.total) : 0,
      mrr: b.total > 0 ? round6(b.mrrSum / b.total) : 0,
    };
  }

  return {
    goals: total,
    top1: total > 0 ? round6(top1Hits / total) : 0,
    top5: total > 0 ? round6(top5Hits / total) : 0,
    mrr: total > 0 ? round6(mrrSum / total) : 0,
    perBinary,
    byGoal,
  };
}

/**
 * Fit Laplace-smoothed log-odds LR table strictly on training binaries
 * (never leaking the holdout binary).
 */
export function fitLrOnTrain(trainRecords, { alpha = 1.0, maxLr = 50.0, minLr = 0.05 } = {}) {
  const posCounts = new Map();
  const negCounts = new Map();
  let totalPos = 0;
  let totalNeg = 0;

  for (const rec of trainRecords || []) {
    for (const c of rec.candidates || []) {
      const seenCodes = new Set();
      for (const ev of c.evidence || []) {
        if (ev?.code) seenCodes.add(ev.code);
      }
      if (c.isPositive) {
        totalPos++;
        for (const code of seenCodes) posCounts.set(code, (posCounts.get(code) || 0) + 1);
      } else {
        totalNeg++;
        for (const code of seenCodes) negCounts.set(code, (negCounts.get(code) || 0) + 1);
      }
    }
  }

  const allCodes = new Set([...Object.keys(EVIDENCE), ...posCounts.keys(), ...negCounts.keys()]);
  const table = {};
  for (const code of Array.from(allCodes).sort(cmpStr)) {
    const p = posCounts.get(code) || 0;
    const n = negCounts.get(code) || 0;
    if (p === 0 && n === 0) {
      table[code] = Object.hasOwn(EVIDENCE, code) ? Number(EVIDENCE[code].lr) : 1.0;
      continue;
    }
    const pRate = (p + alpha) / (totalPos + 2 * alpha);
    const nRate = (n + alpha) / (totalNeg + 2 * alpha);
    const rawLr = pRate / nRate;
    table[code] = round6(Math.max(minLr, Math.min(maxLr, rawLr)));
  }
  return table;
}

/**
 * Strict Leave-One-Binary-Out (LOBO) holdout evaluation + per-evidence ablation.
 */
export function evaluateLeaveOneBinaryOut(records, { alpha = 1.0, maxLr = 50.0, evidenceOutputs = [] } = {}) {
  const binaries = Array.from(new Set((records || []).map((r) => String(r.binary || 'unknown')))).sort(cmpStr);
  const folds = [];
  const holdoutByGoal = [];
  const holdoutPerBinary = {};
  let totalGoals = 0;
  let totalTop1 = 0;
  let totalTop5 = 0;
  let totalMrr = 0;

  const observedCodes = new Set();
  for (const rec of records || []) {
    for (const c of rec.candidates || []) {
      for (const ev of c.evidence || []) {
        if (ev?.code) observedCodes.add(ev.code);
      }
    }
  }

  const ablationDeltas = new Map();
  for (const code of observedCodes) ablationDeltas.set(code, { top1DropSum: 0, folds: 0 });

  for (const holdoutBin of binaries) {
    const train = records.filter((r) => String(r.binary || 'unknown') !== holdoutBin);
    const test = records.filter((r) => String(r.binary || 'unknown') === holdoutBin);
    const lrTable = train.length > 0 ? fitLrOnTrain(train, { alpha, maxLr }) : null;
    const evalRes = scoreGoalRecords(test, lrTable);

    folds.push({
      holdoutBinary: holdoutBin,
      trainBinaries: binaries.filter((b) => b !== holdoutBin),
      goals: evalRes.goals,
      top1: evalRes.top1,
      top5: evalRes.top5,
      mrr: evalRes.mrr,
    });
    holdoutPerBinary[holdoutBin] = {
      goals: evalRes.goals,
      top1: evalRes.top1,
      top5: evalRes.top5,
      mrr: evalRes.mrr,
    };
    for (const g of evalRes.byGoal) holdoutByGoal.push(g);
    totalGoals += evalRes.goals;
    totalTop1 += evalRes.top1 * evalRes.goals;
    totalTop5 += evalRes.top5 * evalRes.goals;
    totalMrr += evalRes.mrr * evalRes.goals;

    for (const code of Array.from(observedCodes).sort(cmpStr)) {
      const ablated = scoreGoalRecords(test, lrTable, { excludeCode: code });
      const drop = evalRes.top1 - ablated.top1;
      const acc = ablationDeltas.get(code);
      acc.top1DropSum += drop * evalRes.goals;
      acc.folds += evalRes.goals;
    }
  }

  const evidenceContribution = {};
  for (const code of Array.from(observedCodes).sort(cmpStr)) {
    const acc = ablationDeltas.get(code);
    evidenceContribution[code] = {
      deltaTop1OnRemoval: acc.folds > 0 ? round6(acc.top1DropSum / acc.folds) : 0,
    };
  }

  const factFromCandidate = computeFactFromCandidateRate(evidenceOutputs);

  return {
    schemaVersion: 1,
    splitMode: 'leave-one-binary-out',
    binaries,
    holdoutAggregate: {
      goals: totalGoals,
      top1: totalGoals > 0 ? round6(totalTop1 / totalGoals) : 0,
      top5: totalGoals > 0 ? round6(totalTop5 / totalGoals) : 0,
      mrr: totalGoals > 0 ? round6(totalMrr / totalGoals) : 0,
    },
    perBinary: holdoutPerBinary,
    folds,
    byGoal: holdoutByGoal,
    fact_from_candidate_rate: factFromCandidate.rate,
    factFromCandidate,
    evidenceContribution,
  };
}

export function writeWo3Report(report, { sha = null, outDir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  let resolvedSha = sha;
  if (!resolvedSha) {
    try {
      resolvedSha = execSync('git rev-parse --short=12 HEAD', { encoding: 'utf8' }).trim();
    } catch {
      resolvedSha = 'unknown';
    }
  }
  const outPath = path.join(outDir, `report-${resolvedSha}.json`);
  const payload = { sha: resolvedSha, ...report };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return outPath;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const inputPath = getArg('--input');
  if (!inputPath) {
    console.error('Usage: node tools/pinpoint/evaluate-wo3.mjs --input <goals.json> [--out-dir <dir>] [--sha <sha>]');
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const records = Array.isArray(raw) ? raw : (raw.records || []);
  const evidenceOutputs = Array.isArray(raw?.evidenceOutputs) ? raw.evidenceOutputs : [];
  const report = evaluateLeaveOneBinaryOut(records, { evidenceOutputs });
  const outPath = writeWo3Report(report, {
    sha: getArg('--sha'),
    outDir: getArg('--out-dir') || path.dirname(fileURLToPath(import.meta.url)),
  });
  console.log(`[WO-3 L3] wrote ${outPath} (holdout top1=${report.holdoutAggregate.top1}, mrr=${report.holdoutAggregate.mrr}, fact_from_candidate_rate=${report.fact_from_candidate_rate})`);
}
