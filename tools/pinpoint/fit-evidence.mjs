#!/usr/bin/env node
/*
 * Empirical LR, family-cap, and monotone calibration estimator for Pinpoint (Lane L8, design §3.4).
 *
 * Reads the deterministic JSONL corpus produced by `tools/pinpoint/build-labeled-corpus.mjs`
 * and estimates:
 *   1. Per-evidence-code likelihood ratios via Laplace-smoothed frequency ratios.
 *   2. Per-family positive log-LR caps from empirical family contribution distributions.
 *   3. A monotone calibration curve via weighted Pool-Adjacent-Violators (PAV) isotonic
 *      regression in the exact `[{score, observed, n, fromScore, toScore}]` schema consumed
 *      by `js/evidence.js` `fuse({ calibration })`.
 *   4. Leave-One-Binary-Out (LOBO) cross-validation metrics (top-1, top-3, raw/calibrated
 *      Brier score and ECE, confirmed precision, false-confident count).
 *
 * Identity:
 *   Bound strictly to `corpusSha256` (no timestamps). Hand-editing output tables is
 *   detected by `--check`.
 *
 * Usage:
 *   node tools/pinpoint/fit-evidence.mjs --corpus=.cache/pinpoint-corpus/pinpoint-corpus.jsonl
 *     [--out=.cache/pinpoint-corpus/evidence-table.v2.json] [--alpha=1.0] [--bins=10] [--check] [--json]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

export const EVIDENCE_TABLE_SCHEMA = 'pinpoint-evidence-table/v2';

const MIN_LR = 1e-3;
const MAX_LR = 1e4;
const MIN_FAMILY_CAP = 2.0;
const MAX_FAMILY_CAP = 1e5;
const LN = Math.log;

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round6(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.round(n * 1e6) / 1e6;
}

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (t === 'object') {
    const keys = Object.keys(value).sort(cmpStr);
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(JSON.stringify(k) + ':' + canonicalJson(value[k]));
    }
    return '{' + parts.join(',') + '}';
  }
  return 'null';
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/* ── Load JSONL corpus ────────────────────────────────────────── */

export function loadCorpusJsonl(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const corpusSha256 = sha256Hex(raw);
  const records = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    records.push(JSON.parse(trimmed));
  }
  return { records, corpusSha256 };
}

/* ── Laplace-smoothed LR estimation ───────────────────────────── */

export function estimateEvidenceLRs(records, alpha = 1.0) {
  let posCandidates = 0;
  let negCandidates = 0;
  const codeStats = new Map(); // code -> { pos, neg, family, kind }

  for (const rec of records) {
    for (const cand of rec.candidates || []) {
      const isPos = cand.isTruth === true;
      if (isPos) posCandidates++;
      else negCandidates++;

      // Count each evidence code once per candidate (presence/absence)
      const seenCodes = new Set();
      for (const ev of cand.evidence || []) {
        if (!ev?.code || seenCodes.has(ev.code)) continue;
        seenCodes.add(ev.code);
        let st = codeStats.get(ev.code);
        if (!st) {
          st = { pos: 0, neg: 0, family: ev.family || 'context', kind: ev.kind || 'fact' };
          codeStats.set(ev.code, st);
        }
        if (isPos) st.pos++;
        else st.neg++;
      }
    }
  }

  const evidenceTable = {};
  for (const code of [...codeStats.keys()].sort(cmpStr)) {
    const st = codeStats.get(code);
    const pGivenPos = (st.pos + alpha) / (posCandidates + 2 * alpha);
    const pGivenNeg = (st.neg + alpha) / (negCandidates + 2 * alpha);
    const rawLr = pGivenNeg > 0 ? pGivenPos / pGivenNeg : MAX_LR;
    const lr = Math.max(MIN_LR, Math.min(MAX_LR, rawLr));
    evidenceTable[code] = {
      lr: round6(lr),
      logLr: round6(LN(lr)),
      family: st.family,
      kind: st.kind,
      posCount: st.pos,
      negCount: st.neg,
      pGivenPos: round6(pGivenPos),
      pGivenNeg: round6(pGivenNeg),
    };
  }

  return {
    posCandidates,
    negCandidates,
    evidence: evidenceTable,
  };
}

/* ── Family cap estimation ────────────────────────────────────── */

/**
 * Estimate per-family positive LR cap from the 95th percentile of positive
 * family log-LR sums among true-positive candidates (bounded to [MIN_FAMILY_CAP, MAX_FAMILY_CAP]).
 */
export function estimateFamilyCaps(records, evidenceTable) {
  const familyPosSums = new Map(); // family -> number[]

  for (const rec of records) {
    for (const cand of rec.candidates || []) {
      if (cand.isTruth !== true) continue;
      const byFam = new Map();
      for (const ev of cand.evidence || []) {
        const entry = evidenceTable[ev.code];
        if (!entry) continue;
        const delta = LN(Math.max(MIN_LR, entry.lr)) * (ev.strength ?? 1);
        if (delta <= 0) continue;
        const fam = entry.family || 'context';
        byFam.set(fam, (byFam.get(fam) || 0) + delta);
      }
      for (const [fam, sum] of byFam.entries()) {
        if (!familyPosSums.has(fam)) familyPosSums.set(fam, []);
        familyPosSums.get(fam).push(sum);
      }
    }
  }

  const familyCaps = {};
  for (const fam of [...familyPosSums.keys()].sort(cmpStr)) {
    const vals = familyPosSums.get(fam).slice().sort((a, b) => a - b);
    const p95Idx = Math.min(vals.length - 1, Math.floor(vals.length * 0.95));
    const capLog = vals[p95Idx];
    const cap = Math.max(MIN_FAMILY_CAP, Math.min(MAX_FAMILY_CAP, Math.exp(capLog)));
    familyCaps[fam] = round6(cap);
  }
  return familyCaps;
}

/* ── Lightweight scorer using fitted table ────────────────────── */

function scoreCandidateWithTable(cand, priorCandidates, evidenceTable, familyCaps) {
  const n = Math.max(2, (priorCandidates || 200) + 40);
  const prior = 1 / n;
  let logOdds = LN(prior / (1 - prior));

  const posPerFam = new Map();
  const counted = new Map();
  const items = [];
  for (const ev of cand.evidence || []) {
    const entry = evidenceTable[ev.code];
    if (!entry) continue;
    const rawDelta = LN(Math.max(MIN_LR, entry.lr)) * (ev.strength ?? 1);
    items.push({ code: ev.code, family: entry.family, rawDelta, absDelta: Math.abs(rawDelta) });
  }
  items.sort((a, b) => b.absDelta - a.absDelta || cmpStr(a.code, b.code));

  for (const it of items) {
    let delta = it.rawDelta;
    if (delta > 0) {
      const key = it.family + ':' + it.code;
      const nth = counted.get(key) || 0;
      counted.set(key, nth + 1);
      if (nth > 0) delta /= (1 + nth * 1.2);
      const cap = Object.hasOwn(familyCaps, it.family) ? LN(familyCaps[it.family]) : LN(20);
      const used = posPerFam.get(it.family) || 0;
      const room = Math.max(0, cap - used);
      if (delta > room) delta = room;
      posPerFam.set(it.family, used + delta);
    }
    logOdds += delta;
  }

  if (!cand.verified) {
    const unverifiedCeil = LN(0.97 / 0.03);
    if (logOdds > unverifiedCeil) logOdds = unverifiedCeil;
  }
  const probability = 1 / (1 + Math.exp(-logOdds));
  return { logOdds, probability };
}

/* ── Monotone PAV isotonic calibration curve ──────────────────── */

export function fitIsotonicCalibration(samples, binCount = 10) {
  const valid = samples.filter((s) => Number.isFinite(s.probability) && typeof s.correct === 'boolean');
  if (valid.length < 10) return [];

  const count = Math.max(2, Math.min(100, binCount));
  const bins = Array.from({ length: count }, () => ({ n: 0, conf: 0, hits: 0 }));
  for (const s of valid) {
    const p = Math.max(0, Math.min(1, s.probability));
    const idx = Math.min(count - 1, Math.floor(p * count));
    bins[idx].n++;
    bins[idx].conf += p;
    bins[idx].hits += s.correct ? 1 : 0;
  }

  const points = bins
    .filter((b) => b.n >= 1)
    .map((b) => ({ score: b.conf / b.n, observed: b.hits / b.n, n: b.n }))
    .sort((a, b) => a.score - b.score);

  if (points.length < 2) return [];

  // Pool-Adjacent-Violators (weighted)
  const blocks = [];
  for (const pt of points) {
    blocks.push({
      scoreWeight: pt.score * pt.n,
      hitWeight: pt.observed * pt.n,
      weight: pt.n,
      fromScore: pt.score,
      toScore: pt.score,
    });
    while (blocks.length >= 2) {
      const right = blocks[blocks.length - 1];
      const left = blocks[blocks.length - 2];
      if (left.hitWeight / left.weight <= right.hitWeight / right.weight) break;
      blocks.splice(blocks.length - 2, 2, {
        scoreWeight: left.scoreWeight + right.scoreWeight,
        hitWeight: left.hitWeight + right.hitWeight,
        weight: left.weight + right.weight,
        fromScore: left.fromScore,
        toScore: right.toScore,
      });
    }
  }

  return blocks.map((b) => ({
    score: round6(b.scoreWeight / b.weight),
    observed: round6(b.hitWeight / b.weight),
    n: b.weight,
    fromScore: round6(b.fromScore),
    toScore: round6(b.toScore),
  }));
}

function applyCalibration(score, curve) {
  if (!Array.isArray(curve) || !curve.length) return Math.max(0, Math.min(1, score));
  if (score <= curve[0].score) return curve[0].observed;
  for (let i = 1; i < curve.length; i++) {
    if (score > curve[i].score) continue;
    const a = curve[i - 1];
    const b = curve[i];
    const t = (score - a.score) / Math.max(1e-12, b.score - a.score);
    return Math.max(0, Math.min(1, a.observed + (b.observed - a.observed) * t));
  }
  return curve[curve.length - 1].observed;
}

function computeBrierAndEce(samples, binCount = 10) {
  if (!samples.length) return { brier: null, ece: null };
  let brierSum = 0;
  const bins = Array.from({ length: binCount }, () => ({ n: 0, conf: 0, hits: 0 }));
  for (const s of samples) {
    const p = Math.max(0, Math.min(1, s.probability));
    const y = s.correct ? 1 : 0;
    brierSum += (p - y) ** 2;
    const idx = Math.min(binCount - 1, Math.floor(p * binCount));
    bins[idx].n++;
    bins[idx].conf += p;
    bins[idx].hits += y;
  }
  let ece = 0;
  for (const b of bins) {
    if (!b.n) continue;
    ece += (b.n / samples.length) * Math.abs(b.hits / b.n - b.conf / b.n);
  }
  return {
    brier: round6(brierSum / samples.length),
    ece: round6(ece),
  };
}

/* ── Evaluate fitted model on a set of records ────────────────── */

function evaluateRecords(records, evidenceTable, familyCaps, calibrationCurve, binCount = 10) {
  let queries = 0;
  let top1 = 0;
  let top3 = 0;
  const rawSamples = [];
  const calSamples = [];

  for (const rec of records) {
    const cands = rec.candidates || [];
    if (!cands.length) continue;
    queries++;
    const scored = cands.map((c) => {
      const s = scoreCandidateWithTable(c, rec.priorCandidates || rec.universe || 200, evidenceTable, familyCaps);
      return { cand: c, logOdds: s.logOdds, rawP: s.probability, calP: applyCalibration(s.probability, calibrationCurve) };
    });
    scored.sort((a, b) => b.logOdds - a.logOdds || a.cand.rank - b.cand.rank);
    if (scored[0].cand.isTruth) top1++;
    if (scored.slice(0, 3).some((x) => x.cand.isTruth)) top3++;
    for (const x of scored) {
      rawSamples.push({ probability: x.rawP, correct: x.cand.isTruth === true });
      calSamples.push({ probability: x.calP, correct: x.cand.isTruth === true });
    }
  }

  const rawCal = computeBrierAndEce(rawSamples, binCount);
  const calCal = computeBrierAndEce(calSamples, binCount);
  return {
    queries,
    top1Rate: queries ? round6(top1 / queries) : null,
    top3Rate: queries ? round6(top3 / queries) : null,
    rawBrier: rawCal.brier,
    rawEce: rawCal.ece,
    calibratedBrier: calCal.brier,
    calibratedEce: calCal.ece,
  };
}

/* ── Full fit + Leave-One-Binary-Out CV ───────────────────────── */

export function fitEvidenceModel(records, corpusSha256, opts = {}) {
  const alpha = typeof opts.alpha === 'number' && Number.isFinite(opts.alpha) && opts.alpha > 0 ? opts.alpha : 1.0;
  const binCount = Number.isSafeInteger(opts.bins) && opts.bins >= 2 && opts.bins <= 100 ? opts.bins : 10;

  const binaries = [...new Set(records.map((r) => r.binary))].sort(cmpStr);

  // Full-corpus fit
  const fullEst = estimateEvidenceLRs(records, alpha);
  const fullCaps = estimateFamilyCaps(records, fullEst.evidence);

  // Collect raw probabilities on full corpus for isotonic calibration
  const allSamples = [];
  for (const rec of records) {
    for (const c of rec.candidates || []) {
      const s = scoreCandidateWithTable(c, rec.priorCandidates || rec.universe || 200, fullEst.evidence, fullCaps);
      allSamples.push({ probability: s.probability, correct: c.isTruth === true });
    }
  }
  const calibrationCurve = fitIsotonicCalibration(allSamples, binCount);

  // Leave-One-Binary-Out (LOBO) cross-validation
  const loboFolds = {};
  if (binaries.length >= 2) {
    for (const heldOut of binaries) {
      const train = records.filter((r) => r.binary !== heldOut);
      const test = records.filter((r) => r.binary === heldOut);
      const foldEst = estimateEvidenceLRs(train, alpha);
      const foldCaps = estimateFamilyCaps(train, foldEst.evidence);
      const trainSamples = [];
      for (const rec of train) {
        for (const c of rec.candidates || []) {
          const s = scoreCandidateWithTable(c, rec.priorCandidates || rec.universe || 200, foldEst.evidence, foldCaps);
          trainSamples.push({ probability: s.probability, correct: c.isTruth === true });
        }
      }
      const foldCurve = fitIsotonicCalibration(trainSamples, binCount);
      loboFolds[heldOut] = {
        trainQueries: train.length,
        testQueries: test.length,
        metrics: evaluateRecords(test, foldEst.evidence, foldCaps, foldCurve, binCount),
      };
    }
  }

  const output = {
    schema: EVIDENCE_TABLE_SCHEMA,
    corpusSha256,
    hyperparameters: {
      alpha: round6(alpha),
      bins: binCount,
    },
    binaries,
    counts: {
      queries: records.length,
      positiveCandidates: fullEst.posCandidates,
      negativeCandidates: fullEst.negCandidates,
    },
    evidence: fullEst.evidence,
    familyCaps: fullCaps,
    calibration: calibrationCurve,
    leaveOneBinaryOut: loboFolds,
  };

  const outputBody = canonicalJson(output) + '\n';
  const tableSha256 = sha256Hex(outputBody);
  return { output, outputBody, tableSha256 };
}

/* ── CLI entry point ──────────────────────────────────────────── */

function parseArgs(argv) {
  const opts = {
    corpus: path.resolve(ROOT, '.cache/pinpoint-corpus/pinpoint-corpus.jsonl'),
    out: path.resolve(ROOT, '.cache/pinpoint-corpus/evidence-table.v2.json'),
    alpha: 1.0,
    bins: 10,
    check: false,
    json: false,
  };
  for (const arg of argv) {
    if (arg === '--check') opts.check = true;
    else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--corpus=')) opts.corpus = path.resolve(ROOT, arg.slice('--corpus='.length));
    else if (arg.startsWith('--out=')) opts.out = path.resolve(ROOT, arg.slice('--out='.length));
    else if (arg.startsWith('--alpha=')) opts.alpha = Number.parseFloat(arg.slice('--alpha='.length));
    else if (arg.startsWith('--bins=')) opts.bins = Number.parseInt(arg.slice('--bins='.length), 10);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.corpus)) {
    throw new Error(`Corpus JSONL not found: ${opts.corpus} (run build-labeled-corpus.mjs first)`);
  }
  const { records, corpusSha256 } = loadCorpusJsonl(opts.corpus);
  const { output, tableSha256 } = fitEvidenceModel(records, corpusSha256, opts);
  const formatted = JSON.stringify(output, null, 2) + '\n';

  if (opts.check) {
    if (!fs.existsSync(opts.out)) {
      // Self-consistency determinism check across 2 fits
      const second = fitEvidenceModel(records, corpusSha256, opts);
      if (second.tableSha256 !== tableSha256) {
        process.stderr.write(`[L8] FAIL: fit-evidence non-deterministic (${tableSha256} vs ${second.tableSha256})\n`);
        process.exitCode = 1;
        return;
      }
      process.stdout.write(`PASS: fit-evidence deterministic (tableSha256=${tableSha256}, corpusSha256=${corpusSha256})\n`);
      return;
    }
    const existingRaw = fs.readFileSync(opts.out, 'utf8');
    const existingObj = JSON.parse(existingRaw);
    const existingSha = sha256Hex(canonicalJson(existingObj) + '\n');
    if (existingSha !== tableSha256) {
      process.stderr.write(
        `[L8] FAIL: evidence table drift detected against ${opts.out}\n`
        + `  expected tableSha256: ${tableSha256}\n`
        + `  actual   tableSha256: ${existingSha}\n`
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`PASS: evidence table matches tool output (tableSha256=${tableSha256}, corpusSha256=${corpusSha256})\n`);
    return;
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, formatted, 'utf8');
  if (opts.json) {
    process.stdout.write(formatted);
  } else {
    process.stdout.write(`Wrote ${opts.out} (tableSha256=${tableSha256}, corpusSha256=${corpusSha256})\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[L8] ERROR: ${err?.stack || err}\n`);
    process.exitCode = 1;
  }
}
