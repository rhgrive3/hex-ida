#!/usr/bin/env node
/*
 * Empirical LR, family-cap, and monotone calibration estimator for Pinpoint (Lane L8, design §3.4).
 *
 * Reads the deterministic JSONL corpus produced by `tools/pinpoint/build-labeled-corpus.mjs`
 * and estimates:
 *   1. Per-evidence-code likelihood ratios via Laplace-smoothed frequency ratios
 *      (retaining prior LR for registered codes unobserved in the corpus).
 *   2. Per-family positive log-LR caps from empirical family contribution distributions.
 *   3. A monotone calibration curve via weighted Pool-Adjacent-Violators (PAV) isotonic
 *      regression in the exact `[{score, observed, n, fromScore, toScore}]` schema consumed
 *      by `js/evidence.js` `fuse({ calibration })`.
 *   4. Leave-One-Binary-Out (LOBO) cross-validation metrics (`aggregate` + `folds`).
 *
 * Identity:
 *   Bound strictly to `corpusSha256` (no timestamps). Hand-editing output tables is
 *   detected by `contentSha256` / `tableSha256` and `--check`.
 *
 * Usage:
 *   node tools/pinpoint/fit-evidence.mjs --corpus=.cache/pinpoint-corpus/pinpoint-corpus.jsonl
 *     [--out=.cache/pinpoint-corpus/evidence-table.v2.json] [--alpha=1.0] [--bins=10] [--check] [--json]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EVIDENCE, FAMILY } from '../../js/evidence.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

export const EVIDENCE_TABLE_SCHEMA = 'hex.pinpoint.evidence-table.v2';

const MIN_LR = 1e-3;
const MAX_LR = 1e4;
const MAX_SCHEMA_LR = 1e6;
const MIN_FAMILY_CAP = 2.0;
const MAX_FAMILY_CAP = 1e5;
const DEFAULT_PRIOR_WEIGHT = 10.0;
const POSITIVE_SUPPORT_LR_FLOOR = 1.05;
const STRICT_TIER_MIN_RATIO = 1.05;
const FAMILY_CAP_HEADROOM_FACTOR = 1.25;
const LN = Math.log;

/* Inclusion hierarchy for field-name match evidence (strongest -> weakest).
   Enforced monotonically via weighted Pool-Adjacent-Violators (PAV). */
export const NAME_MATCH_HIERARCHY = Object.freeze([
  'field-name-exact-spelling',
  'field-name-exact-normalized',
  'field-name-asked',
  'field-name-exact',
  'field-name-contains',
  'field-name-words',
  'field-name-strong',
  'field-name-weak',
]);

/* Strict name-match inclusion chain (must satisfy strict > ordering). */
export const STRICT_NAME_HIERARCHY = Object.freeze([
  'field-name-exact-spelling',
  'field-name-exact-normalized',
  'field-name-contains',
  'field-name-words',
]);

const POSITIVE_SUPPORT_CODES = new Set([
  'property-name',
  'accessor-name',
  'storage-consistent',
  'getter-verified',
  'setter-verified',
  'access-verified',
  'access-proven',
  'rmw-verified',
]);

function isPositiveSupportCode(code, meta) {
  if (meta && Number.isFinite(meta.lr) && meta.lr > 1) return true;
  if (code.startsWith('field-name-')) return true;
  if (POSITIVE_SUPPORT_CODES.has(code)) return true;
  if (meta && meta.family === 'verified' && meta.lr >= 1.0) return true;
  return false;
}

const REQUIRED_FAMILIES = Object.freeze([
  'name',
  'type',
  'context',
  'usage',
  'struct',
  'verified',
  'naming',
]);

const DEFAULT_FAMILY_CAPS = Object.freeze({
  name: 120,
  type: 6,
  context: 25,
  usage: 80,
  struct: 12,
  verified: 4000,
  naming: 1e9,
});

const ALLOWED_FAMILIES = new Set(REQUIRED_FAMILIES);
const ALLOWED_KINDS = new Set(['verified', 'fact', 'inference']);

/* WO-3 L7: Correlated observation groups — codes derived from the same underlying
   call-graph / locality observation must not be double-counted multiplicatively. */
export const CORRELATED_EVIDENCE_GROUPS = Object.freeze({
  'call-graph-edge': Object.freeze(['fn-callee-match', 'fn-callee-candidate', 'fn-caller-match', 'fn-va-locality-core']),
});

export const WO3_SINGLE_EVIDENCE_MAX_LR = 200;

export function poolCorrelatedEvidence(evidenceItems = []) {
  const codeToGroup = new Map();
  for (const [group, codes] of Object.entries(CORRELATED_EVIDENCE_GROUPS)) {
    for (const c of codes) codeToGroup.set(c, group);
  }
  const bestByGroup = new Map();
  const out = [];
  for (const item of evidenceItems || []) {
    if (!item || !item.code) continue;
    const grp = codeToGroup.get(item.code);
    if (!grp) {
      out.push(item);
      continue;
    }
    const lr = Number(item.lr ?? (Object.hasOwn(EVIDENCE, item.code) ? EVIDENCE[item.code].lr : 1));
    const strength = item.strength != null ? Number(item.strength) : 1;
    const score = (Number.isFinite(lr) && lr > 0 ? Math.log(lr) : 0) * (Number.isFinite(strength) ? strength : 1);
    const prev = bestByGroup.get(grp);
    if (!prev || score > prev.score || (score === prev.score && String(item.code) < String(prev.item.code))) {
      bestByGroup.set(grp, { score, item });
    }
  }
  for (const grp of Array.from(bestByGroup.keys()).sort(cmpStr)) {
    out.push(bestByGroup.get(grp).item);
  }
  return out;
}

const FAMILY_TO_GROUP = Object.freeze({
  name: 'metadata',
  context: 'metadata',
  type: 'structural',
  struct: 'structural',
  usage: 'dataflow',
  verified: 'dataflow',
  naming: 'semantic',
});

/* Fallback metadata for Wave-2 evidence codes prior to L4/L1/L2 merge into js/evidence.js.
   When a code is already registered in EVIDENCE, EVIDENCE always takes strict precedence. */
const EXTENDED_EVIDENCE_META = Object.freeze({
  'field-name-exact-spelling': { lr: 400, family: FAMILY.NAME, kind: 'fact', id: true },
  'field-name-exact-normalized': { lr: 160, family: FAMILY.NAME, kind: 'fact', id: true },
  'storage-consistent': { lr: 1.6, family: FAMILY.STRUCT, kind: 'fact', id: false },
  'access-proven': { lr: 40, family: FAMILY.VERIFIED, kind: 'verified', id: false },
});

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round6(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function clamp01(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function canonicalJson(value) {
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

function omitKeys(obj, keysToOmit) {
  const omitSet = new Set(keysToOmit);
  const out = {};
  for (const k of Object.keys(obj)) {
    if (!omitSet.has(k)) out[k] = obj[k];
  }
  return out;
}

function resolveCodeMeta(code, observedEv = null) {
  if (Object.hasOwn(EVIDENCE, code)) {
    const e = EVIDENCE[code];
    return {
      lr: e.lr,
      family: e.family,
      kind: e.kind,
      id: Boolean(e.id),
    };
  }
  if (Object.hasOwn(EXTENDED_EVIDENCE_META, code)) {
    const e = EXTENDED_EVIDENCE_META[code];
    return {
      lr: e.lr,
      family: e.family,
      kind: e.kind,
      id: Boolean(e.id),
    };
  }
  const fam = ALLOWED_FAMILIES.has(observedEv?.family) ? observedEv.family : 'context';
  const kind = ALLOWED_KINDS.has(observedEv?.kind) ? observedEv.kind : 'fact';
  return {
    lr: typeof observedEv?.lr === 'number' && Number.isFinite(observedEv.lr) && observedEv.lr > 0 ? observedEv.lr : 1,
    family: fam,
    kind,
    id: false,
  };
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

/* ── Laplace-smoothed LR estimation (L4 lrTable schema) ───────── */

export function estimateEvidenceLRs(records, alpha = 1.0) {
  let totalPos = 0;
  let totalNeg = 0;
  let totalNegUniverse = 0;
  const codeStats = new Map(); // code -> { pos, neg, sampleEv }

  for (const rec of records) {
    const cands = rec.candidates || [];
    let posInRec = 0;
    for (const cand of cands) {
      const isPos = cand.isTruth === true;
      if (isPos) {
        totalPos++;
        posInRec++;
      } else {
        totalNeg++;
      }

      // Count each evidence code once per candidate (presence/absence)
      const seenCodes = new Set();
      for (const ev of cand.evidence || []) {
        if (!ev?.code || seenCodes.has(ev.code)) continue;
        seenCodes.add(ev.code);
        let st = codeStats.get(ev.code);
        if (!st) {
          st = { pos: 0, neg: 0, sampleEv: ev };
          codeStats.set(ev.code, st);
        }
        if (isPos) st.pos++;
        else st.neg++;
      }
    }
    const univ = Math.max(cands.length, Number(rec.priorCandidates || rec.universe || cands.length));
    totalNegUniverse += Math.max(0, univ - posInRec);
  }

  const allCodes = new Set([...Object.keys(EVIDENCE), ...codeStats.keys()]);
  const lrTable = {};
  const alphaRounded = round6(alpha);

  for (const code of [...allCodes].sort(cmpStr)) {
    const st = codeStats.get(code) || null;
    const meta = resolveCodeMeta(code, st?.sampleEv || null);
    const observed = st !== null && st.pos >= 1 && (st.pos + st.neg >= 5);

    if (observed && !(Number.isFinite(meta.lr) && meta.lr < 1)) {
      const pGivenPos = (st.pos + alpha) / (totalPos + 2 * alpha);
      const pGivenNeg = (st.neg + alpha) / (totalNeg + 2 * alpha);
      const rawLr = pGivenNeg > 0 ? pGivenPos / pGivenNeg : MAX_LR;
      const empLr = Math.max(MIN_LR, Math.min(MAX_LR, rawLr));
      const priorLr = Math.max(MIN_LR, Math.min(MAX_LR, meta.lr));
      // Empirical Bayes shrinkage in log-LR space toward prior LR (effective sample size m = 10)
      const nObs = st.pos + st.neg;
      const shrunkLogLr = (nObs * LN(empLr) + DEFAULT_PRIOR_WEIGHT * LN(priorLr)) / (nObs + DEFAULT_PRIOR_WEIGHT);
      let lr = Math.max(MIN_LR, Math.min(MAX_LR, Math.exp(shrunkLogLr)));
      // Positive support & corroborating proof codes: shortlist-conditioned H0 inflates P(E|H0)
      // for non-name features; prevent conditioning bias from inverting or collapsing below prior floor.
      if (isPositiveSupportCode(code, meta)) {
        const floor = meta.family === 'name'
          ? POSITIVE_SUPPORT_LR_FLOOR
          : Math.max(POSITIVE_SUPPORT_LR_FLOOR, Math.sqrt(priorLr));
        if (lr < floor) lr = floor;
      }
      lrTable[code] = {
        lr: round6(lr),
        family: meta.family,
        kind: meta.kind,
        id: Boolean(meta.id),
        fit: {
          method: 'empirical-laplace',
          posCount: st.pos,
          negCount: st.neg,
          totalPos,
          totalNeg,
          alpha: alphaRounded,
        },
      };
    } else {
      const retainedLr = Math.max(MIN_LR, Math.min(MAX_SCHEMA_LR, meta.lr));
      lrTable[code] = {
        lr: round6(retainedLr),
        family: meta.family,
        kind: meta.kind,
        id: Boolean(meta.id),
        fit: {
          method: 'retained-prior',
          posCount: 0,
          negCount: 0,
          totalPos,
          totalNeg,
          alpha: alphaRounded,
        },
      };
    }
  }

  // Enforce monotone non-increasing order along NAME_MATCH_HIERARCHY via weighted PAV in log-LR space
  // (run from weakest -> strongest so PAV enforces non-decreasing order).
  const orderedWeakToStrong = NAME_MATCH_HIERARCHY
    .slice()
    .reverse()
    .filter((code) => Object.hasOwn(lrTable, code));
  if (orderedWeakToStrong.length >= 2) {
    const blocks = [];
    for (const code of orderedWeakToStrong) {
      const entry = lrTable[code];
      const w = Math.max(1, (entry.fit?.posCount || 0) + (entry.fit?.negCount || 0) + DEFAULT_PRIOR_WEIGHT);
      const val = LN(Math.max(MIN_LR, entry.lr));
      blocks.push({ codes: [code], sumWVal: val * w, sumW: w });
      while (blocks.length >= 2) {
        const right = blocks[blocks.length - 1];
        const left = blocks[blocks.length - 2];
        if (left.sumWVal / left.sumW <= right.sumWVal / right.sumW) break;
        blocks.splice(blocks.length - 2, 2, {
          codes: [...left.codes, ...right.codes],
          sumWVal: left.sumWVal + right.sumWVal,
          sumW: left.sumW + right.sumW,
        });
      }
    }
    for (const b of blocks) {
      const isoLr = round6(Math.max(MIN_LR, Math.min(MAX_LR, Math.exp(b.sumWVal / b.sumW))));
      for (const code of b.codes) {
        lrTable[code].lr = isoLr;
      }
    }
    // Guard against 6-decimal rounding inversions
    for (let i = 1; i < orderedWeakToStrong.length; i++) {
      const prevCode = orderedWeakToStrong[i - 1];
      const currCode = orderedWeakToStrong[i];
      if (lrTable[currCode].lr < lrTable[prevCode].lr) {
        lrTable[currCode].lr = lrTable[prevCode].lr;
      }
    }

    // Enforce strict ordering on STRICT_NAME_HIERARCHY:
    // field-name-exact-spelling > field-name-exact-normalized > field-name-contains > field-name-words
    const strictWeakToStrong = STRICT_NAME_HIERARCHY
      .slice()
      .reverse()
      .filter((code) => Object.hasOwn(lrTable, code));
    for (let i = 1; i < strictWeakToStrong.length; i++) {
      const weaker = strictWeakToStrong[i - 1];
      const stronger = strictWeakToStrong[i];
      if (lrTable[stronger].lr <= lrTable[weaker].lr) {
        lrTable[stronger].lr = round6(
          Math.min(MAX_LR, Math.max(POSITIVE_SUPPORT_LR_FLOOR, lrTable[weaker].lr * STRICT_TIER_MIN_RATIO))
        );
      }
    }
    // Keep field-name-asked consistent with [contains, exact-normalized]
    if (
      Object.hasOwn(lrTable, 'field-name-asked')
      && Object.hasOwn(lrTable, 'field-name-contains')
      && Object.hasOwn(lrTable, 'field-name-exact-normalized')
    ) {
      lrTable['field-name-asked'].lr = round6(
        Math.max(
          lrTable['field-name-contains'].lr,
          Math.min(lrTable['field-name-exact-normalized'].lr, lrTable['field-name-asked'].lr)
        )
      );
    }
  }

  return {
    posCandidates: totalPos,
    negCandidates: totalNeg,
    lrTable,
  };
}

/* ── Family cap estimation (all 7 required families) ──────────── */

/**
 * Estimate per-family positive LR cap from the 95th percentile of positive
 * family log-LR sums among true-positive candidates (bounded to [MIN_FAMILY_CAP, MAX_FAMILY_CAP]).
 * Families unobserved in positive candidates retain their default cap (> 1).
 */
export function estimateFamilyCaps(records, lrTable) {
  const familyPosSums = new Map(); // family -> number[]

  for (const rec of records) {
    for (const cand of rec.candidates || []) {
      if (cand.isTruth !== true) continue;
      const byFam = new Map();
      for (const ev of cand.evidence || []) {
        const entry = lrTable[ev.code];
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
  for (const fam of REQUIRED_FAMILIES) {
    const rawVals = familyPosSums.get(fam);
    if (rawVals && rawVals.length > 0) {
      const vals = rawVals.slice().sort((a, b) => a - b);
      const p95Idx = Math.min(vals.length - 1, Math.floor(vals.length * 0.95));
      const capLog = vals[p95Idx];
      const cap = Math.max(MIN_FAMILY_CAP, Math.min(MAX_FAMILY_CAP, Math.exp(capLog)));
      familyCaps[fam] = round6(cap);
    } else {
      familyCaps[fam] = DEFAULT_FAMILY_CAPS[fam];
    }
  }

  // D5 structural guard: every familyCap must exceed max(LR of codes in that family) * 1.25
  for (const fam of REQUIRED_FAMILIES) {
    let maxCodeLr = 0;
    for (const entry of Object.values(lrTable || {})) {
      if (entry && entry.family === fam && typeof entry.lr === 'number' && Number.isFinite(entry.lr)) {
        if (entry.lr > maxCodeLr) maxCodeLr = entry.lr;
      }
    }
    if (maxCodeLr > 0) {
      const minFloor = round6(Math.min(MAX_SCHEMA_LR, Math.max(MIN_FAMILY_CAP, maxCodeLr * FAMILY_CAP_HEADROOM_FACTOR)));
      if (familyCaps[fam] < minFloor) {
        familyCaps[fam] = minFloor;
      }
    }
  }
  if (
    Object.hasOwn(familyCaps, 'verified')
    && lrTable?.['access-verified']?.lr > 1
    && lrTable?.['rmw-verified']?.lr > 1
  ) {
    const rmwHeadroom = round6(Math.min(
      MAX_FAMILY_CAP,
      lrTable['access-verified'].lr * lrTable['rmw-verified'].lr * FAMILY_CAP_HEADROOM_FACTOR,
    ));
    if (familyCaps.verified < rmwHeadroom) {
      familyCaps.verified = rmwHeadroom;
    }
  }

  return familyCaps;
}

/* ── Lightweight scorer using fitted table ────────────────────── */

function scoreCandidateWithTable(cand, priorCandidates, lrTable, familyCaps) {
  const n = Math.max(2, (priorCandidates || 200) + 40);
  const prior = 1 / n;
  let logOdds = LN(prior / (1 - prior));

  const posPerFam = new Map();
  const counted = new Map();
  const groupNet = new Map();
  let identifying = 0;
  let nameScore = 0;
  let verifiedCount = 0;

  const items = [];
  for (const ev of cand.evidence || []) {
    const entry = lrTable[ev.code];
    if (!entry) continue;
    const strength = ev.strength ?? 1;
    const rawDelta = LN(Math.max(MIN_LR, entry.lr)) * strength;
    items.push({
      code: ev.code,
      family: entry.family,
      kind: entry.kind,
      id: Boolean(entry.id),
      rawDelta,
      absDelta: Math.abs(rawDelta),
    });
  }
  items.sort((a, b) => b.absDelta - a.absDelta || cmpStr(a.code, b.code));

  for (const it of items) {
    let delta = it.rawDelta;
    if (delta > 0) {
      const key = it.family + ':' + it.code;
      const nth = counted.get(key) || 0;
      counted.set(key, nth + 1);
      if (nth > 0) delta /= (1 + nth * 1.2);
      if (it.family === 'name') {
        nameScore = Math.max(nameScore, it.rawDelta);
      }
      const cap = Object.hasOwn(familyCaps, it.family) ? LN(familyCaps[it.family]) : LN(20);
      const used = posPerFam.get(it.family) || 0;
      const room = Math.max(0, cap - used);
      if (delta > room) delta = room;
      posPerFam.set(it.family, used + delta);
    }
    logOdds += delta;
    if (delta > 0 && it.id) identifying++;
    if (delta > 0 && it.kind === 'verified') verifiedCount++;
    const grp = FAMILY_TO_GROUP[it.family] || 'metadata';
    groupNet.set(grp, (groupNet.get(grp) || 0) + delta);
  }

  const isVerified = Boolean(cand.verified || verifiedCount > 0);
  if (!isVerified) {
    const unverifiedCeil = LN(0.97 / 0.03);
    if (logOdds > unverifiedCeil) logOdds = unverifiedCeil;
  }

  const positiveGroups = [];
  for (const [grp, net] of groupNet.entries()) {
    if (net > 0) positiveGroups.push(grp);
  }
  positiveGroups.sort(cmpStr);

  const probability = 1 / (1 + Math.exp(-logOdds));
  return {
    logOdds,
    probability,
    verified: isVerified,
    identifying,
    nameScore,
    independentGroups: positiveGroups.length,
    groups: positiveGroups,
  };
}

function decideScoredQuery(scored) {
  if (!scored.length) return 'none';
  const top = scored[0];
  const runner = scored[1] || null;
  const margin = runner ? top.logOdds - runner.logOdds : Infinity;
  const hasUnverifiedRival = Boolean(
    top.nameScore > 0
    && scored.slice(1).some((r) => !r.verified && r.nameScore >= top.nameScore - 1e-12)
  );
  const canConfirm = Boolean(
    top.identifying > 0
    && top.verified
    && !hasUnverifiedRival
    && top.independentGroups >= 3
    && top.calP >= 0.99
    && margin >= LN(20)
  );
  if (canConfirm) return 'confirmed';

  const trustedTwoGroup = top.independentGroups === 2
    && top.groups.includes('metadata')
    && top.groups.includes('structural');
  const canLikely = Boolean(
    top.identifying > 0
    && (top.independentGroups >= 3 || trustedTwoGroup)
    && top.calP >= 0.85
    && margin >= LN(4)
  );
  if (canLikely) return 'likely';
  if (top.calP >= 0.05) return 'ambiguous';
  return 'none';
}

/* ── Monotone PAV isotonic calibration curve ──────────────────── */

function ensureStrictMonotoneCurve(blocks, sortedValid) {
  let pts = blocks.map((b) => ({
    score: clamp01(round6(b.scoreWeight / b.weight)),
    observed: clamp01(round6(b.hitWeight / b.weight)),
    n: b.weight,
    fromScore: clamp01(round6(b.fromScore)),
    toScore: clamp01(round6(b.toScore)),
  }));

  // Ensure at least 2 points with strictly ascending score and monotone non-decreasing observed
  if (pts.length < 2) {
    if (sortedValid.length >= 2) {
      const mid = Math.floor(sortedValid.length / 2);
      const left = sortedValid.slice(0, mid);
      const right = sortedValid.slice(mid);
      const avg = (arr, fn) => arr.reduce((s, x) => s + fn(x), 0) / arr.length;
      const leftObs = avg(left, (x) => (x.correct ? 1 : 0));
      const rightObs = avg(right, (x) => (x.correct ? 1 : 0));
      const pooledObs = avg(sortedValid, (x) => (x.correct ? 1 : 0));
      const lObs = leftObs <= rightObs ? leftObs : pooledObs;
      const rObs = leftObs <= rightObs ? rightObs : pooledObs;
      let lScore = clamp01(round6(avg(left, (x) => x.p)));
      let rScore = clamp01(round6(avg(right, (x) => x.p)));
      if (rScore <= lScore) {
        lScore = clamp01(round6(Math.max(0, lScore - 1e-6)));
        rScore = clamp01(round6(Math.min(1, lScore + 1e-6)));
      }
      pts = [
        {
          score: lScore,
          observed: clamp01(round6(lObs)),
          n: left.length,
          fromScore: clamp01(round6(left[0].p)),
          toScore: clamp01(round6(left[left.length - 1].p)),
        },
        {
          score: rScore,
          observed: clamp01(round6(rObs)),
          n: right.length,
          fromScore: clamp01(round6(right[0].p)),
          toScore: clamp01(round6(right[right.length - 1].p)),
        },
      ];
    } else {
      const p0 = sortedValid.length === 1 ? clamp01(round6(sortedValid[0].p)) : 0;
      const obs = sortedValid.length === 1 ? (sortedValid[0].correct ? 1 : 0) : 0;
      pts = [
        { score: 0, observed: obs, n: 1, fromScore: 0, toScore: p0 },
        { score: 1, observed: obs, n: 1, fromScore: p0, toScore: 1 },
      ];
    }
  }

  // Enforce strict ascending score & non-decreasing observed after rounding
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].observed < pts[i - 1].observed) {
      pts[i].observed = pts[i - 1].observed;
    }
    if (pts[i].score <= pts[i - 1].score) {
      pts[i].score = clamp01(round6(pts[i - 1].score + 1e-6));
    }
    if (pts[i].toScore < pts[i].fromScore) {
      pts[i].toScore = pts[i].fromScore;
    }
  }
  return pts;
}

export function fitIsotonicCalibration(samples, binCount = 10) {
  const valid = samples
    .filter((s) => Number.isFinite(s.probability) && typeof s.correct === 'boolean')
    .map((s) => ({ p: clamp01(s.probability), correct: s.correct }))
    .sort((a, b) => a.p - b.p);

  if (valid.length < 2) {
    return ensureStrictMonotoneCurve([], valid);
  }

  const count = Math.max(2, Math.min(100, binCount));
  const edges = [];
  for (let i = 1; i < count; i++) edges.push(i / count);
  if (count <= 20) {
    if (!edges.includes(0.95)) edges.push(0.95);
    if (!edges.includes(0.99)) edges.push(0.99);
    edges.sort((a, b) => a - b);
  }
  const numBins = edges.length + 1;
  const bins = Array.from({ length: numBins }, () => ({ n: 0, conf: 0, hits: 0, minP: 1, maxP: 0 }));
  for (const s of valid) {
    let idx = numBins - 1;
    for (let e = 0; e < edges.length; e++) {
      if (s.p < edges[e]) {
        idx = e;
        break;
      }
    }
    const b = bins[idx];
    b.n++;
    b.conf += s.p;
    b.hits += s.correct ? 1 : 0;
    if (s.p < b.minP) b.minP = s.p;
    if (s.p > b.maxP) b.maxP = s.p;
  }

  const ebPrior = DEFAULT_PRIOR_WEIGHT;
  const points = bins
    .filter((b) => b.n >= 1)
    .map((b) => {
      const meanScore = b.conf / b.n;
      const shrunkObs = (b.hits + ebPrior * meanScore) / (b.n + ebPrior);
      return {
        score: meanScore,
        observed: shrunkObs,
        n: b.n,
        fromScore: b.minP,
        toScore: b.maxP,
      };
    })
    .sort((a, b) => a.score - b.score);

  if (points.length < 2) {
    return ensureStrictMonotoneCurve([], valid);
  }

  // Pool-Adjacent-Violators (weighted)
  const blocks = [];
  for (const pt of points) {
    blocks.push({
      scoreWeight: pt.score * pt.n,
      hitWeight: pt.observed * pt.n,
      weight: pt.n,
      fromScore: pt.fromScore,
      toScore: pt.toScore,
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

  return ensureStrictMonotoneCurve(blocks, valid);
}

function applyCalibration(score, curve) {
  if (!Array.isArray(curve) || !curve.length) return clamp01(score);
  if (score <= curve[0].score) return curve[0].observed;
  for (let i = 1; i < curve.length; i++) {
    if (score > curve[i].score) continue;
    const a = curve[i - 1];
    const b = curve[i];
    const t = (score - a.score) / Math.max(1e-12, b.score - a.score);
    return clamp01(a.observed + (b.observed - a.observed) * t);
  }
  return curve[curve.length - 1].observed;
}

function computeBrierAndEce(samples, binCount = 10) {
  if (!samples.length) return { brier: 0, ece: 0 };
  let brierSum = 0;
  const bins = Array.from({ length: binCount }, () => ({ n: 0, conf: 0, hits: 0 }));
  for (const s of samples) {
    const p = clamp01(s.probability);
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
    brier: clamp01(round6(brierSum / samples.length)),
    ece: clamp01(round6(ece)),
  };
}

/* ── Evaluate fitted model on a set of records (L4 loboMetric) ── */

function buildLoboMetric(evalState, binCount = 10) {
  const rawCal = computeBrierAndEce(evalState.rawSamples, binCount);
  const calCal = computeBrierAndEce(evalState.calSamples, binCount);
  const sampleCount = Math.max(1, evalState.queries);
  return {
    sampleCount,
    brierBefore: rawCal.brier,
    brierAfter: calCal.brier,
    eceBefore: rawCal.ece,
    eceAfter: calCal.ece,
    top1Accuracy: evalState.queries > 0 ? clamp01(round6(evalState.top1 / evalState.queries)) : 0,
    confirmedCount: evalState.confirmedCount,
    confirmedPrecision: evalState.confirmedCount > 0
      ? clamp01(round6(evalState.confirmedCorrect / evalState.confirmedCount))
      : null,
    falseConfidentCount: evalState.falseConfidentCount,
    likelyCount: evalState.likelyCount,
    likelyPrecision: evalState.likelyCount > 0
      ? clamp01(round6(evalState.likelyCorrect / evalState.likelyCount))
      : null,
  };
}

function evaluateRecordsState(records, lrTable, familyCaps, calibrationCurve) {
  const state = {
    queries: 0,
    top1: 0,
    confirmedCount: 0,
    confirmedCorrect: 0,
    falseConfidentCount: 0,
    likelyCount: 0,
    likelyCorrect: 0,
    rawSamples: [],
    calSamples: [],
  };

  for (const rec of records) {
    const cands = rec.candidates || [];
    if (!cands.length) continue;
    state.queries++;
    const scored = cands.map((c) => {
      const s = scoreCandidateWithTable(c, rec.priorCandidates || rec.universe || 200, lrTable, familyCaps);
      return {
        cand: c,
        ...s,
        rawP: s.probability,
        calP: applyCalibration(s.probability, calibrationCurve),
      };
    });
    scored.sort((a, b) => b.logOdds - a.logOdds || a.cand.rank - b.cand.rank);

    const topCorrect = scored[0].cand.isTruth === true;
    if (topCorrect) state.top1++;

    const verdict = decideScoredQuery(scored);
    if (verdict === 'confirmed') {
      state.confirmedCount++;
      if (topCorrect) state.confirmedCorrect++;
      else state.falseConfidentCount++;
    } else if (verdict === 'likely') {
      state.likelyCount++;
      if (topCorrect) state.likelyCorrect++;
    }

    for (const x of scored) {
      state.rawSamples.push({ probability: x.rawP, correct: x.cand.isTruth === true });
      state.calSamples.push({ probability: x.calP, correct: x.cand.isTruth === true });
    }
  }

  return state;
}

function mergeEvalStates(states) {
  const merged = {
    queries: 0,
    top1: 0,
    confirmedCount: 0,
    confirmedCorrect: 0,
    falseConfidentCount: 0,
    likelyCount: 0,
    likelyCorrect: 0,
    rawSamples: [],
    calSamples: [],
  };
  for (const st of states) {
    merged.queries += st.queries;
    merged.top1 += st.top1;
    merged.confirmedCount += st.confirmedCount;
    merged.confirmedCorrect += st.confirmedCorrect;
    merged.falseConfidentCount += st.falseConfidentCount;
    merged.likelyCount += st.likelyCount;
    merged.likelyCorrect += st.likelyCorrect;
    for (const s of st.rawSamples) merged.rawSamples.push(s);
    for (const s of st.calSamples) merged.calSamples.push(s);
  }
  return merged;
}

function resolveHeldOutBinarySha256(testRecords) {
  for (const r of testRecords) {
    if (typeof r.binarySha256 === 'string' && /^[0-9a-f]{64}$/.test(r.binarySha256)) {
      return r.binarySha256;
    }
  }
  return sha256Hex(canonicalJson(testRecords));
}

/* ── Full fit + Leave-One-Binary-Out CV ───────────────────────── */

export function fitEvidenceModel(records, corpusSha256, opts = {}) {
  const alpha = typeof opts.alpha === 'number' && Number.isFinite(opts.alpha) && opts.alpha > 0 ? opts.alpha : 1.0;
  const binCount = Number.isSafeInteger(opts.bins) && opts.bins >= 2 && opts.bins <= 100 ? opts.bins : 10;

  const binaries = [...new Set(records.map((r) => r.binary).filter(Boolean))].sort(cmpStr);

  // Full-corpus fit
  const fullEst = estimateEvidenceLRs(records, alpha);
  const fullCaps = estimateFamilyCaps(records, fullEst.lrTable);

  // Collect per-query top-1 raw probabilities on truth-present queries for isotonic calibration
  // (decide() applies calibrated probability to the top-1 candidate; fallback to all candidates if <2).
  const collectCalibrationSamples = (recs, lrTbl, capsObj) => {
    const decisive = [];
    const all = [];
    const marginGate = LN(4);
    for (const rec of recs) {
      const cands = rec.candidates || [];
      const prior = rec.priorCandidates || rec.universe || 200;
      const scored = cands.map((c) => ({
        ...scoreCandidateWithTable(c, prior, lrTbl, capsObj),
        correct: c.isTruth === true,
      }));
      for (const s of scored) all.push({ probability: s.probability, correct: s.correct });
      if (scored.length > 0 && scored.some((s) => s.correct)) {
        scored.sort((a, b) => b.logOdds - a.logOdds);
        const topLog = scored[0].logOdds;
        const margin = scored.length > 1 ? topLog - scored[1].logOdds : Infinity;
        if (margin >= marginGate) {
          decisive.push({ probability: scored[0].probability, correct: scored[0].correct });
        }
        for (let i = 1; i < scored.length; i++) {
          if (topLog - scored[i].logOdds >= marginGate) {
            decisive.push({ probability: scored[i].probability, correct: scored[i].correct });
          }
        }
      }
    }
    return decisive.length >= 2 ? decisive : all;
  };
  const calibrationCurve = fitIsotonicCalibration(
    collectCalibrationSamples(records, fullEst.lrTable, fullCaps),
    binCount
  );

  // Leave-One-Binary-Out (LOBO) cross-validation
  const folds = [];
  const foldStates = [];
  if (binaries.length >= 2) {
    for (const heldOut of binaries) {
      const train = records.filter((r) => r.binary !== heldOut);
      const test = records.filter((r) => r.binary === heldOut);
      const foldEst = estimateEvidenceLRs(train, alpha);
      const foldCaps = estimateFamilyCaps(train, foldEst.lrTable);
      const foldCurve = fitIsotonicCalibration(
        collectCalibrationSamples(train, foldEst.lrTable, foldCaps),
        binCount
      );
      const state = evaluateRecordsState(test, foldEst.lrTable, foldCaps, foldCurve);
      foldStates.push(state);
      folds.push({
        heldOutBinaryId: heldOut,
        heldOutBinarySha256: resolveHeldOutBinarySha256(test),
        ...buildLoboMetric(state, binCount),
      });
    }
  } else {
    const heldOut = binaries[0] || 'single-corpus';
    const state = evaluateRecordsState(records, fullEst.lrTable, fullCaps, calibrationCurve);
    foldStates.push(state);
    folds.push({
      heldOutBinaryId: heldOut,
      heldOutBinarySha256: resolveHeldOutBinarySha256(records),
      ...buildLoboMetric(state, binCount),
    });
  }

  const leaveOneBinaryOutMetrics = {
    aggregate: buildLoboMetric(mergeEvalStates(foldStates), binCount),
    folds,
  };

  const basePayload = {
    schemaVersion: EVIDENCE_TABLE_SCHEMA,
    corpusSha256,
    lrTable: fullEst.lrTable,
    familyCaps: fullCaps,
    calibrationCurve,
    leaveOneBinaryOutMetrics,
  };

  const tableSha256 = sha256Hex(canonicalJson(basePayload));
  const payloadWithTableSha = {
    ...basePayload,
    tableSha256,
  };
  const contentSha256 = sha256Hex(canonicalJson(payloadWithTableSha));

  const output = {
    schemaVersion: EVIDENCE_TABLE_SCHEMA,
    corpusSha256,
    contentSha256,
    tableSha256,
    lrTable: fullEst.lrTable,
    familyCaps: fullCaps,
    calibrationCurve,
    leaveOneBinaryOutMetrics,
  };

  const outputBody = canonicalJson(output) + '\n';
  return { output, outputBody, tableSha256, contentSha256 };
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
  const { output, outputBody, tableSha256, contentSha256 } = fitEvidenceModel(records, corpusSha256, opts);
  const formatted = JSON.stringify(output, null, 2) + '\n';

  if (opts.check) {
    if (!fs.existsSync(opts.out)) {
      process.stderr.write(`[L8] FAIL: evidence table file not found: ${opts.out}\n`);
      process.exitCode = 1;
      return;
    }

    const existingRaw = fs.readFileSync(opts.out, 'utf8');
    let existingObj = null;
    try {
      existingObj = JSON.parse(existingRaw);
    } catch (err) {
      process.stderr.write(`[L8] FAIL: invalid JSON in ${opts.out}: ${err?.message || err}\n`);
      process.exitCode = 1;
      return;
    }

    const recomputedContentSha = sha256Hex(canonicalJson(omitKeys(existingObj, ['contentSha256'])));
    const existingCanonical = canonicalJson(existingObj) + '\n';
    const exactBytesMatch = existingRaw === formatted;

    if (
      !exactBytesMatch
      || existingObj.corpusSha256 !== corpusSha256
      || existingObj.contentSha256 !== recomputedContentSha
      || existingObj.contentSha256 !== contentSha256
      || existingObj.tableSha256 !== tableSha256
      || existingCanonical !== outputBody
    ) {
      process.stderr.write(
        `[L8] FAIL: evidence table drift or hand-edit detected against ${opts.out}\n`
        + `  exactBytesMatch:        ${exactBytesMatch}\n`
        + `  expected corpusSha256:  ${corpusSha256}\n`
        + `  actual   corpusSha256:  ${existingObj.corpusSha256}\n`
        + `  expected contentSha256: ${contentSha256}\n`
        + `  actual   contentSha256: ${existingObj.contentSha256} (recomputed=${recomputedContentSha})\n`
        + `  expected tableSha256:   ${tableSha256}\n`
        + `  actual   tableSha256:   ${existingObj.tableSha256}\n`
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `PASS: evidence table matches tool output (tableSha256=${tableSha256}, contentSha256=${contentSha256}, corpusSha256=${corpusSha256})\n`
    );
    return;
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, formatted, 'utf8');
  if (opts.json) {
    process.stdout.write(formatted);
  } else {
    process.stdout.write(
      `Wrote ${opts.out} (tableSha256=${tableSha256}, contentSha256=${contentSha256}, corpusSha256=${corpusSha256})\n`
    );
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
