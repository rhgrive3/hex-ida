#!/usr/bin/env node
/**
 * Blind 200 Aggregator & Statistical Reporter
 *
 * Aggregates blind readability judgments (JSONL/JSON) against pass-specific
 * answer keys (`hex.ida-supremacy.blind200-answer-key.v1`), checks A/B flip
 * consistency & position bias, computes Wilson 95% CIs, binomial p-values,
 * Cohen's / Fleiss' kappa, stratified win rates, and 9-category loss reasons.
 *
 * Node 18.20.4 & Node 22 compatible, zero external dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SUMMARY_SCHEMA = 'hex-blind200-summary/v1';

export const LOSS_REASON_CATEGORIES = Object.freeze([
  'casts',
  'var_names',
  'structure',
  'goto',
  'length',
  'types',
  'preamble',
  'semantics',
  'other',
]);

const REASON_ALIAS_MAP = new Map([
  // casts
  ['casts', 'casts'],
  ['cast', 'casts'],
  ['excessive_casts', 'casts'],
  ['pointer_cast', 'casts'],
  ['pointer_casts', 'casts'],
  ['32bit_cast', 'casts'],
  ['int_cast', 'casts'],
  ['type_cast', 'casts'],
  ['type_casts', 'casts'],
  // var_names
  ['var_names', 'var_names'],
  ['var_name', 'var_names'],
  ['variable_names', 'var_names'],
  ['variable_name', 'var_names'],
  ['names', 'var_names'],
  ['naming', 'var_names'],
  ['register_leak', 'var_names'],
  ['register_leaks', 'var_names'],
  ['reg_leak', 'var_names'],
  ['temp_names', 'var_names'],
  ['shadow_vars', 'var_names'],
  // structure
  ['structure', 'structure'],
  ['control_flow', 'structure'],
  ['cfg', 'structure'],
  ['nesting', 'structure'],
  ['loop', 'structure'],
  ['loops', 'structure'],
  ['state_machine', 'structure'],
  ['switch_structure', 'structure'],
  ['branching', 'structure'],
  // goto
  ['goto', 'goto'],
  ['gotos', 'goto'],
  ['labels', 'goto'],
  ['label', 'goto'],
  // length
  ['length', 'length'],
  ['verbosity', 'length'],
  ['lines', 'length'],
  ['line_count', 'length'],
  ['bloat', 'length'],
  ['long', 'length'],
  ['verbose', 'length'],
  // types
  ['types', 'types'],
  ['type', 'types'],
  ['type_inference', 'types'],
  ['stack_buf', 'types'],
  ['pseudo_stack', 'types'],
  ['struct_fields', 'types'],
  ['struct_recovery', 'types'],
  ['array_types', 'types'],
  ['signedness', 'types'],
  ['width', 'types'],
  // preamble
  ['preamble', 'preamble'],
  ['boilerplate', 'preamble'],
  ['prologue', 'preamble'],
  ['prologue_defs', 'preamble'],
  ['header_defs', 'preamble'],
  ['typedefs', 'preamble'],
  ['prelude', 'preamble'],
  // semantics
  ['semantics', 'semantics'],
  ['semantic', 'semantics'],
  ['correctness', 'semantics'],
  ['partial', 'semantics'],
  ['incomplete', 'semantics'],
  ['fallback', 'semantics'],
  ['bug', 'semantics'],
  ['missing_logic', 'semantics'],
  ['rodata', 'semantics'],
  // other
  ['other', 'other'],
  ['parens', 'other'],
  ['parentheses', 'other'],
  ['formatting', 'other'],
  ['style', 'other'],
  ['comments', 'other'],
  ['misc', 'other'],
  ['readability', 'other'],
]);

export function normalizeReason(rawReason) {
  const cleaned = String(rawReason ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!cleaned) return { category: 'other', known: false, raw: '' };
  const mapped = REASON_ALIAS_MAP.get(cleaned);
  if (mapped) return { category: mapped, known: true, raw: cleaned };
  return { category: 'other', known: false, raw: cleaned };
}

export function normalizeWinner(rawWinner) {
  const s = String(rawWinner ?? '').trim().toUpperCase();
  if (s === 'A') return 'A';
  if (s === 'B') return 'B';
  if (s === 'TIE' || s === 'DRAW' || s === 'EQUAL') return 'tie';
  return null;
}

export function wilsonCI(k, n, z = 1.959963984540054) {
  if (!Number.isFinite(n) || n <= 0) {
    return { low: 0, high: 0, center: 0, halfWidth: 0 };
  }
  const p = Math.max(0, Math.min(1, k / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    low: +Math.max(0, center - halfWidth).toFixed(4),
    high: +Math.min(1, center + halfWidth).toFixed(4),
    center: +center.toFixed(4),
    halfWidth: +halfWidth.toFixed(4),
  };
}

function logFactorial(n) {
  let acc = 0;
  for (let i = 2; i <= n; i++) acc += Math.log(i);
  return acc;
}

function binomPmf(k, n, p) {
  if (k < 0 || k > n) return 0;
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  const logC = logFactorial(n) - logFactorial(k) - logFactorial(n - k);
  return Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

export function binomialTestVsNull(k, n, p0 = 0.60) {
  if (!Number.isFinite(n) || n <= 0) {
    return { nullRate: p0, oneSidedGreater: 1, twoSided: 1 };
  }
  let oneSidedGreater = 0;
  const pk = binomPmf(k, n, p0);
  let twoSided = 0;
  for (let i = 0; i <= n; i++) {
    const pi = binomPmf(i, n, p0);
    if (i >= k) oneSidedGreater += pi;
    if (pi <= pk + 1e-12) twoSided += pi;
  }
  return {
    nullRate: p0,
    oneSidedGreater: +Math.min(1, oneSidedGreater).toFixed(6),
    twoSided: +Math.min(1, twoSided).toFixed(6),
  };
}

export function computeCohensKappa(pairsTwoRatings) {
  const cats = ['hex', 'tie', 'ida'];
  const n = pairsTwoRatings.length;
  if (n === 0) return null;
  const mat = new Map();
  for (const a of cats) {
    for (const b of cats) mat.set(`${a}|${b}`, 0);
  }
  const rowSum = { hex: 0, tie: 0, ida: 0 };
  const colSum = { hex: 0, tie: 0, ida: 0 };
  for (const [r1, r2] of pairsTwoRatings) {
    if (!rowSum.hasOwnProperty(r1) || !colSum.hasOwnProperty(r2)) continue;
    mat.set(`${r1}|${r2}`, mat.get(`${r1}|${r2}`) + 1);
    rowSum[r1]++;
    colSum[r2]++;
  }
  const diag = (mat.get('hex|hex') || 0) + (mat.get('tie|tie') || 0) + (mat.get('ida|ida') || 0);
  const po = diag / n;
  const pe = cats.reduce((acc, c) => acc + (rowSum[c] * colSum[c]) / (n * n), 0);
  if (1 - pe <= 1e-12) return po >= 1 - 1e-12 ? 1 : 0;
  return +((po - pe) / (1 - pe)).toFixed(4);
}

export function computeFleissKappa(ratingsPerSubject) {
  const cats = ['hex', 'tie', 'ida'];
  // Keep subjects that share the modal rating count k >= 2
  const valid = ratingsPerSubject.filter((arr) => Array.isArray(arr) && arr.length >= 2);
  if (valid.length === 0) return null;
  const freqByK = new Map();
  for (const arr of valid) freqByK.set(arr.length, (freqByK.get(arr.length) || 0) + 1);
  let k = 0;
  let bestFreq = -1;
  for (const [len, freq] of freqByK.entries()) {
    if (freq > bestFreq || (freq === bestFreq && len > k)) {
      bestFreq = freq;
      k = len;
    }
  }
  const uniform = valid.filter((arr) => arr.length === k);
  const N = uniform.length;
  if (N === 0 || k < 2) return null;

  const totalAssignments = N * k;
  const catTotals = { hex: 0, tie: 0, ida: 0 };
  let pBarSum = 0;

  for (const arr of uniform) {
    const counts = { hex: 0, tie: 0, ida: 0 };
    for (const v of arr) {
      if (counts.hasOwnProperty(v)) {
        counts[v]++;
        catTotals[v]++;
      }
    }
    const sumSq = counts.hex ** 2 + counts.tie ** 2 + counts.ida ** 2;
    pBarSum += (sumSq - k) / (k * (k - 1));
  }

  const pBar = pBarSum / N;
  const peBar = cats.reduce((acc, c) => acc + (catTotals[c] / totalAssignments) ** 2, 0);
  if (1 - peBar <= 1e-12) return pBar >= 1 - 1e-12 ? 1 : 0;
  return +((pBar - peBar) / (1 - peBar)).toFixed(4);
}

export function parseKeyFile(rawObj, filePath = '<key>') {
  if (!rawObj || typeof rawObj !== 'object') {
    throw new Error(`Invalid key JSON in ${filePath}`);
  }
  const passId = rawObj.passId || 'default';
  const keyMap = new Map();

  if (rawObj.keys && typeof rawObj.keys === 'object' && !Array.isArray(rawObj.keys)) {
    for (const [pairId, entry] of Object.entries(rawObj.keys)) {
      keyMap.set(pairId, {
        pairId,
        caseId: entry.caseId ?? null,
        address: entry.address ?? null,
        canonicalName: entry.canonicalName ?? entry.functionName ?? null,
        category: entry.category ?? entry.group ?? null,
        compiler: entry.compiler ?? null,
        optimization: entry.optimization ?? null,
        debug: typeof entry.debug === 'boolean' ? entry.debug : null,
        A: entry.A ?? entry.slotA,
        B: entry.B ?? entry.slotB,
        idaBodyLines: entry.idaBodyLines ?? entry.baselineMetrics?.idaBodyLines ?? null,
        hexBodyLines: entry.hexBodyLines ?? entry.baselineMetrics?.hexBodyLines ?? null,
      });
    }
  } else if (Array.isArray(rawObj.items)) {
    for (const entry of rawObj.items) {
      const pairId = entry.pairId;
      if (!pairId) throw new Error(`Missing pairId in key ${filePath}`);
      keyMap.set(pairId, {
        pairId,
        caseId: entry.caseId ?? null,
        address: entry.address ?? null,
        canonicalName: entry.canonicalName ?? entry.functionName ?? null,
        category: entry.category ?? entry.group ?? null,
        compiler: entry.compiler ?? null,
        optimization: entry.optimization ?? null,
        debug: typeof entry.debug === 'boolean' ? entry.debug : null,
        A: entry.A ?? entry.slotA,
        B: entry.B ?? entry.slotB,
        idaBodyLines: entry.idaBodyLines ?? entry.baselineMetrics?.idaBodyLines ?? null,
        hexBodyLines: entry.hexBodyLines ?? entry.baselineMetrics?.hexBodyLines ?? null,
      });
    }
  } else {
    throw new Error(`Unrecognized answer key format in ${filePath}: expected 'keys' object or 'items' array`);
  }

  return {
    passId,
    schema: rawObj.schema ?? null,
    manifestSha256: rawObj.manifestSha256 ?? null,
    keyMap,
  };
}

export function parseJudgmentsText(text, filePath = '<judgments>') {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed.items)) return parsed.items;
      if (Array.isArray(parsed.judgments)) return parsed.judgments;
      if (parsed.pairId) return [parsed];
    } catch {
      // Fall through to JSONL line-by-line parsing
    }
  }

  const records = [];
  const lines = trimmed.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line || line.startsWith('#')) continue;
    try {
      records.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`Invalid JSONL at ${filePath}:${idx + 1}: ${err.message}`);
    }
  }
  return records;
}

function lengthBucket(lines) {
  if (!Number.isFinite(lines) || lines <= 0) return 'unknown';
  if (lines < 10) return '<10';
  if (lines < 30) return '10-29';
  if (lines < 80) return '30-79';
  return '80+';
}

function resolvePairOutcome(outcomes, { softMajority = false } = {}) {
  const counts = { hex: 0, tie: 0, ida: 0 };
  for (const o of outcomes) {
    if (counts.hasOwnProperty(o)) counts[o]++;
  }
  const n = outcomes.length;
  const hasFlip = counts.hex > 0 && counts.ida > 0;

  if (n === 0) return { verdict: null, method: 'unjudged', hasFlip: false };
  if (n === 1) return { verdict: outcomes[0], method: 'single', hasFlip: false };

  if (n === 2) {
    if (counts.hex === 2) return { verdict: 'hex', method: 'unanimous', hasFlip: false };
    if (counts.ida === 2) return { verdict: 'ida', method: 'unanimous', hasFlip: false };
    if (counts.tie === 2) return { verdict: 'tie', method: 'unanimous', hasFlip: false };
    if (hasFlip) return { verdict: 'tie', method: 'flip-tie-conservative', hasFlip: true };
    // One decisive + one tie
    if (softMajority) {
      return {
        verdict: counts.hex === 1 ? 'hex' : 'ida',
        method: 'soft-majority',
        hasFlip: false,
      };
    }
    return { verdict: 'tie', method: 'tie-conservative', hasFlip: false };
  }

  // 3+ passes: strict majority (> n/2)
  const threshold = Math.floor(n / 2) + 1;
  if (counts.hex >= threshold) return { verdict: 'hex', method: 'majority', hasFlip };
  if (counts.ida >= threshold) return { verdict: 'ida', method: 'majority', hasFlip };
  if (counts.tie >= threshold) return { verdict: 'tie', method: 'majority', hasFlip };
  return { verdict: 'tie', method: 'no-majority-tie', hasFlip };
}

function makeEmptyBucket() {
  return { total: 0, hexWin: 0, tie: 0, idaWin: 0, hexWinPlusTieCount: 0, hexWinPlusTieRate: 0 };
}

function addToBucket(bucketMap, key, verdict) {
  const k = key || 'unknown';
  if (!bucketMap[k]) bucketMap[k] = makeEmptyBucket();
  const b = bucketMap[k];
  b.total++;
  if (verdict === 'hex') {
    b.hexWin++;
    b.hexWinPlusTieCount++;
  } else if (verdict === 'tie') {
    b.tie++;
    b.hexWinPlusTieCount++;
  } else if (verdict === 'ida') {
    b.idaWin++;
  }
}

function finalizeBuckets(bucketMap) {
  const sorted = {};
  for (const k of Object.keys(bucketMap).sort()) {
    const b = bucketMap[k];
    b.hexWinPlusTieRate = b.total > 0 ? +(b.hexWinPlusTieCount / b.total).toFixed(4) : 0;
    sorted[k] = b;
  }
  return sorted;
}

export function aggregateBlind200({
  keys = [],
  judgments = [],
  manifest = null,
  strict = false,
  softMajority = false,
} = {}) {
  const errors = [];
  const warnings = [];

  if (!keys.length) {
    throw new Error('At least one answer key is required');
  }

  const keyByPassId = new Map();
  const allPairMeta = new Map();

  for (const k of keys) {
    if (keyByPassId.has(k.passId)) {
      errors.push(`Duplicate passId in answer keys: ${k.passId}`);
    }
    keyByPassId.set(k.passId, k);
    for (const [pairId, meta] of k.keyMap.entries()) {
      if (!allPairMeta.has(pairId)) {
        allPairMeta.set(pairId, { ...meta });
      }
    }
  }

  if (manifest && Array.isArray(manifest.pairs)) {
    for (const m of manifest.pairs) {
      const existing = allPairMeta.get(m.pairId) || { pairId: m.pairId };
      allPairMeta.set(m.pairId, {
        ...existing,
        caseId: existing.caseId ?? m.caseId ?? null,
        address: existing.address ?? m.address ?? null,
        canonicalName: existing.canonicalName ?? m.canonicalName ?? null,
        category: existing.category ?? m.category ?? null,
        compiler: existing.compiler ?? m.compiler ?? null,
        optimization: existing.optimization ?? m.optimization ?? null,
        debug: existing.debug ?? m.debug ?? null,
        idaBodyLines: existing.idaBodyLines ?? m.baselineMetrics?.idaBodyLines ?? null,
        hexBodyLines: existing.hexBodyLines ?? m.baselineMetrics?.hexBodyLines ?? null,
      });
    }
  }

  const defaultPassId = keys.length === 1 ? keys[0].passId : null;
  const seenAssignments = new Set();
  const ratingsByPair = new Map();
  const unknownReasonTags = new Map();

  let rawPickA = 0;
  let rawPickB = 0;
  let rawTie = 0;

  for (let i = 0; i < judgments.length; i++) {
    const j = judgments[i];
    if (!j || typeof j !== 'object') {
      errors.push(`Judgment #${i} is not an object`);
      continue;
    }
    const pairId = String(j.pairId ?? '').trim();
    if (!pairId) {
      errors.push(`Judgment #${i} missing pairId`);
      continue;
    }
    const passId = j.passId ? String(j.passId).trim() : defaultPassId;
    if (!passId) {
      errors.push(`Judgment for ${pairId} missing passId when multiple keys are supplied`);
      continue;
    }
    const keyObj = keyByPassId.get(passId);
    if (!keyObj) {
      errors.push(`Judgment for ${pairId} references unknown passId '${passId}'`);
      continue;
    }
    const keyEntry = keyObj.keyMap.get(pairId);
    if (!keyEntry) {
      errors.push(`Pair '${pairId}' not found in answer key for pass '${passId}'`);
      continue;
    }

    const winnerNorm = normalizeWinner(j.winner);
    if (!winnerNorm) {
      errors.push(`Invalid winner '${j.winner}' for ${pairId} (pass=${passId})`);
      continue;
    }

    const judgeId = String(j.judgeId ?? 'default').trim();
    const dedupKey = `${pairId}::${passId}::${judgeId}`;
    if (seenAssignments.has(dedupKey)) {
      const msg = `Duplicate judgment for ${dedupKey}`;
      if (strict) {
        errors.push(msg);
        continue;
      }
      warnings.push(msg);
    }
    seenAssignments.add(dedupKey);

    let mappedOutcome = 'tie';
    if (winnerNorm === 'A') {
      rawPickA++;
      mappedOutcome = keyEntry.A;
    } else if (winnerNorm === 'B') {
      rawPickB++;
      mappedOutcome = keyEntry.B;
    } else {
      rawTie++;
      mappedOutcome = 'tie';
    }

    if (mappedOutcome !== 'hex' && mappedOutcome !== 'ida' && mappedOutcome !== 'tie') {
      errors.push(`Key slot mapping invalid for ${pairId} (pass=${passId}): ${mappedOutcome}`);
      continue;
    }

    const rawReasons = Array.isArray(j.reasons) ? j.reasons : [];
    const normalizedReasons = [];
    for (const r of rawReasons) {
      const res = normalizeReason(r);
      if (!res.known && res.raw) {
        unknownReasonTags.set(res.raw, (unknownReasonTags.get(res.raw) || 0) + 1);
        warnings.push(`Unknown reason tag '${res.raw}' mapped to 'other' (${pairId}, ${passId})`);
      }
      if (!normalizedReasons.includes(res.category)) {
        normalizedReasons.push(res.category);
      }
    }

    if (!ratingsByPair.has(pairId)) ratingsByPair.set(pairId, []);
    ratingsByPair.get(pairId).push({
      passId,
      judgeId,
      rawWinner: winnerNorm,
      mappedOutcome,
      reasons: normalizedReasons,
      confidence: j.confidence ?? null,
      note: j.note ?? null,
    });
  }

  const totalPairs = allPairMeta.size;
  const sortedPairIds = [...allPairMeta.keys()].sort();
  const missingPairs = [];

  for (const pid of sortedPairIds) {
    const entries = ratingsByPair.get(pid) || [];
    if (entries.length === 0) {
      missingPairs.push(pid);
    } else if (strict && keys.length > 1) {
      const coveredPasses = new Set(entries.map((e) => e.passId));
      for (const k of keys) {
        if (k.keyMap.has(pid) && !coveredPasses.has(k.passId)) {
          errors.push(`Missing judgment for pair '${pid}' in pass '${k.passId}'`);
        }
      }
    }
  }

  if (strict && missingPairs.length > 0) {
    errors.push(`Missing judgments for ${missingPairs.length} pair(s): ${missingPairs.slice(0, 10).join(', ')}`);
  }

  if (strict && errors.length > 0) {
    const err = new Error(`Strict validation failed:\n- ${errors.join('\n- ')}`);
    err.validationErrors = errors;
    throw err;
  }

  let hexWin = 0;
  let tie = 0;
  let idaWin = 0;
  let judgedPairs = 0;

  let pairedCount = 0;
  let exactAgreementCount = 0;
  let flipCount = 0;
  let resolvedByMajority = 0;
  let resolvedToTieByConflict = 0;
  const twoPassPairs = [];
  const allMultiRatings = [];

  const reasonStats = {};
  for (const cat of LOSS_REASON_CATEGORIES) {
    reasonStats[cat] = {
      category: cat,
      count: 0,
      shareOfIdaWins: 0,
      normalizedContribution: 0,
      examples: [],
    };
  }

  const byCompilerOpt = {};
  const byDebug = {};
  const byGroup = {};
  const byLengthBucket = {};
  const perPair = [];

  for (const pid of sortedPairIds) {
    const meta = allPairMeta.get(pid);
    const entries = ratingsByPair.get(pid) || [];
    const outcomes = entries.map((e) => e.mappedOutcome);
    const resolution = resolvePairOutcome(outcomes, { softMajority });

    if (resolution.verdict) {
      judgedPairs++;
      if (resolution.verdict === 'hex') hexWin++;
      else if (resolution.verdict === 'tie') tie++;
      else if (resolution.verdict === 'ida') idaWin++;
    }

    if (entries.length >= 2) {
      pairedCount++;
      allMultiRatings.push(outcomes);
      twoPassPairs.push([outcomes[0], outcomes[1]]);
      const uniqueOutcomes = new Set(outcomes);
      if (uniqueOutcomes.size === 1) exactAgreementCount++;
      if (resolution.hasFlip) flipCount++;
      if (resolution.method === 'majority' || resolution.method === 'soft-majority') {
        resolvedByMajority++;
      }
      if (resolution.method === 'flip-tie-conservative' || resolution.method === 'no-majority-tie') {
        resolvedToTieByConflict++;
      }
    }

    if (resolution.verdict === 'ida') {
      const idaReasonsSet = new Set();
      for (const e of entries) {
        if (e.mappedOutcome === 'ida') {
          for (const r of e.reasons) idaReasonsSet.add(r);
        }
      }
      const reasonsForPair = idaReasonsSet.size > 0 ? [...idaReasonsSet] : ['other'];
      const weight = 1 / reasonsForPair.length;
      for (const cat of reasonsForPair) {
        const rs = reasonStats[cat] || reasonStats.other;
        rs.count++;
        rs.normalizedContribution += weight;
        if (rs.examples.length < 5) {
          rs.examples.push({
            pairId: pid,
            canonicalName: meta.canonicalName,
            caseId: meta.caseId,
          });
        }
      }
    }

    if (resolution.verdict) {
      const compOpt = meta.compiler && meta.optimization
        ? `${meta.compiler}_${meta.optimization}`
        : 'unknown';
      const dbg = meta.debug === true ? 'g' : meta.debug === false ? 'no_g' : 'unknown';
      const grp = meta.category || (meta.caseId ? String(meta.caseId).split('/')[0] : 'unknown');
      const lenBucket = lengthBucket(meta.idaBodyLines ?? meta.hexBodyLines);

      addToBucket(byCompilerOpt, compOpt, resolution.verdict);
      addToBucket(byDebug, dbg, resolution.verdict);
      addToBucket(byGroup, grp, resolution.verdict);
      addToBucket(byLengthBucket, lenBucket, resolution.verdict);
    }

    perPair.push({
      pairId: pid,
      caseId: meta.caseId,
      address: meta.address,
      canonicalName: meta.canonicalName,
      compiler: meta.compiler,
      optimization: meta.optimization,
      debug: meta.debug,
      verdict: resolution.verdict,
      resolutionMethod: resolution.method,
      hasFlip: resolution.hasFlip,
      passes: entries,
    });
  }

  const hexWinPlusTieCount = hexWin + tie;
  const hexWinRate = judgedPairs > 0 ? +(hexWin / judgedPairs).toFixed(4) : 0;
  const hexWinPlusTieRate = judgedPairs > 0 ? +(hexWinPlusTieCount / judgedPairs).toFixed(4) : 0;
  const gatePass = judgedPairs > 0 && hexWinPlusTieRate >= 0.60;

  const abTotal = rawPickA + rawPickB;
  const slotARate = abTotal > 0 ? +(rawPickA / abTotal).toFixed(4) : 0;
  const slotBRate = abTotal > 0 ? +(rawPickB / abTotal).toFixed(4) : 0;
  const posZ = abTotal > 0 ? +((rawPickA - 0.5 * abTotal) / Math.sqrt(0.25 * abTotal)).toFixed(4) : 0;

  const lossReasonsList = Object.values(reasonStats)
    .map((r) => ({
      ...r,
      shareOfIdaWins: idaWin > 0 ? +(r.count / idaWin).toFixed(4) : 0,
      normalizedContribution: +r.normalizedContribution.toFixed(2),
    }))
    .sort((a, b) => (b.count - a.count) || (b.normalizedContribution - a.normalizedContribution));

  return {
    schema: SUMMARY_SCHEMA,
    generatedAt: new Date().toISOString(),
    totals: {
      totalPairs,
      judgedPairs,
      missingPairs: missingPairs.length,
      hexWin,
      tie,
      idaWin,
      hexWinRate,
      hexWinPlusTieCount,
      hexWinPlusTieRate,
      gateTarget: 0.60,
      gatePass,
    },
    statistics: {
      hexWinPlusTieCI95: wilsonCI(hexWinPlusTieCount, judgedPairs),
      hexWinCI95: wilsonCI(hexWin, judgedPairs),
      binomialTestVs60: binomialTestVsNull(hexWinPlusTieCount, judgedPairs, 0.60),
    },
    consistency: {
      passIds: keys.map((k) => k.passId),
      pairedCount,
      exactAgreementCount,
      exactAgreementRate: pairedCount > 0 ? +(exactAgreementCount / pairedCount).toFixed(4) : null,
      flipCount,
      flipRate: pairedCount > 0 ? +(flipCount / pairedCount).toFixed(4) : null,
      resolvedByMajority,
      resolvedToTieByConflict,
      cohensKappa: computeCohensKappa(twoPassPairs),
      fleissKappa: computeFleissKappa(allMultiRatings),
      positionBias: {
        pickA: rawPickA,
        pickB: rawPickB,
        tie: rawTie,
        abTotal,
        slotARate,
        slotBRate,
        zScore: posZ,
        detected: abTotal >= 10 && Math.abs(posZ) >= 1.96,
      },
    },
    lossReasons: {
      idaWinCount: idaWin,
      categories: lossReasonsList,
      unknownTags: Object.fromEntries(unknownReasonTags),
    },
    stratified: {
      byCompilerOpt: finalizeBuckets(byCompilerOpt),
      byDebug: finalizeBuckets(byDebug),
      byGroup: finalizeBuckets(byGroup),
      byLengthBucket: finalizeBuckets(byLengthBucket),
    },
    warnings,
    errors,
    perPair,
  };
}

function pct(v) {
  return v == null ? 'N/A' : `${(v * 100).toFixed(1)}%`;
}

export function renderMarkdownReport(summary, { title = 'Blind 200 Readability Report' } = {}) {
  const t = summary.totals;
  const s = summary.statistics;
  const c = summary.consistency;
  const pb = c.positionBias;
  const ci = s.hexWinPlusTieCI95;

  const lines = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`- **Schema**: \`${summary.schema}\``);
  lines.push(`- **Passes**: ${c.passIds.map((p) => `\`${p}\``).join(', ')}`);
  lines.push(`- **Judged / Total**: ${t.judgedPairs} / ${t.totalPairs} (missing: ${t.missingPairs})`);
  lines.push(`- **Gate (Hex win + tie ≥ 60.0%)**: **${t.gatePass ? 'PASS' : 'FAIL'}**`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---:|');
  lines.push(`| Hex Win | ${t.hexWin} (${pct(t.hexWinRate)}) |`);
  lines.push(`| Tie | ${t.tie} (${pct(t.judgedPairs ? t.tie / t.judgedPairs : 0)}) |`);
  lines.push(`| IDA Win | ${t.idaWin} (${pct(t.judgedPairs ? t.idaWin / t.judgedPairs : 0)}) |`);
  lines.push(`| **Hex Win + Tie** | **${t.hexWinPlusTieCount} / ${t.judgedPairs} (${pct(t.hexWinPlusTieRate)})** |`);
  lines.push(`| Wilson 95% CI (Win + Tie) | [${pct(ci.low)}, ${pct(ci.high)}] |`);
  lines.push(`| Binomial p-value vs 60% (one-sided / two-sided) | ${s.binomialTestVs60.oneSidedGreater} / ${s.binomialTestVs60.twoSided} |`);
  lines.push('');

  lines.push('## Consistency & Position Bias');
  lines.push('');
  lines.push('| Check | Value |');
  lines.push('|---|---:|');
  lines.push(`| Paired Multi-Pass Items | ${c.pairedCount} |`);
  lines.push(`| Exact Agreement | ${c.exactAgreementCount} (${pct(c.exactAgreementRate)}) |`);
  lines.push(`| A/B Flip Conflicts (\`hex\` vs \`ida\`) | ${c.flipCount} (${pct(c.flipRate)}) |`);
  lines.push(`| Cohen's κ (first 2 passes) | ${c.cohensKappa ?? 'N/A'} |`);
  lines.push(`| Fleiss' κ | ${c.fleissKappa ?? 'N/A'} |`);
  lines.push(`| Raw Slot Picks (A / B / Tie) | ${pb.pickA} (${pct(pb.slotARate)}) / ${pb.pickB} (${pct(pb.slotBRate)}) / ${pb.tie} |`);
  lines.push(`| Position Bias z-score | ${pb.zScore} (${pb.detected ? 'DETECTED' : 'within normal range'}) |`);
  lines.push('');

  lines.push(`## Loss Reasons (IDA Wins: ${summary.lossReasons.idaWinCount})`);
  lines.push('');
  lines.push('| Rank | Category | Count | Share of IDA Wins | Normalized (1/k) | Sample Functions |');
  lines.push('|---:|---|---:|---:|---:|---|');
  summary.lossReasons.categories.forEach((cat, idx) => {
    if (cat.count === 0) return;
    const samples = cat.examples.map((e) => `\`${e.canonicalName || e.pairId}\``).join(', ');
    lines.push(`| ${idx + 1} | \`${cat.category}\` | ${cat.count} | ${pct(cat.shareOfIdaWins)} | ${cat.normalizedContribution} | ${samples} |`);
  });
  lines.push('');

  const addStratTable = (heading, mapObj) => {
    const keys = Object.keys(mapObj || {});
    if (!keys.length) return;
    lines.push(`### ${heading}`);
    lines.push('');
    lines.push('| Bucket | Total | Hex Win | Tie | IDA Win | Hex Win + Tie |');
    lines.push('|---|---:|---:|---:|---:|---:|');
    for (const k of keys) {
      const b = mapObj[k];
      lines.push(`| \`${k}\` | ${b.total} | ${b.hexWin} | ${b.tie} | ${b.idaWin} | ${b.hexWinPlusTieCount} (${pct(b.hexWinPlusTieRate)}) |`);
    }
    lines.push('');
  };

  lines.push('## Stratified Breakdown');
  lines.push('');
  addStratTable('By Compiler & Optimization', summary.stratified.byCompilerOpt);
  addStratTable('By Debug Info', summary.stratified.byDebug);
  addStratTable('By Group', summary.stratified.byGroup);
  addStratTable('By Function Length (IDA Body Lines)', summary.stratified.byLengthBucket);

  const flips = summary.perPair.filter((p) => p.hasFlip).slice(0, 15);
  if (flips.length > 0) {
    lines.push('## Sample A/B Flip Conflicts (First 15)');
    lines.push('');
    lines.push('| Pair ID | Function | Case ID | Pass Outcomes |');
    lines.push('|---|---|---|---|');
    for (const p of flips) {
      const seq = p.passes.map((x) => `${x.passId}:${x.mappedOutcome}(raw:${x.rawWinner})`).join(', ');
      lines.push(`| \`${p.pairId}\` | \`${p.canonicalName || '-'}\` | \`${p.caseId || '-'}\` | ${seq} |`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const opts = {
    judgments: [],
    keys: [],
    manifest: null,
    jsonOut: null,
    mdOut: null,
    title: 'Blind 200 Readability Report',
    strict: false,
    softMajority: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--judgments' && i + 1 < argv.length) opts.judgments.push(argv[++i]);
    else if (a === '--key' && i + 1 < argv.length) opts.keys.push(argv[++i]);
    else if (a === '--manifest' && i + 1 < argv.length) opts.manifest = argv[++i];
    else if (a === '--json-out' && i + 1 < argv.length) opts.jsonOut = argv[++i];
    else if (a === '--md-out' && i + 1 < argv.length) opts.mdOut = argv[++i];
    else if (a === '--title' && i + 1 < argv.length) opts.title = argv[++i];
    else if (a === '--strict') opts.strict = true;
    else if (a === '--soft-majority') opts.softMajority = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: blind200-aggregate.mjs --key <key.json> [--key <key2.json>] ' +
        '--judgments <j.jsonl> [--judgments <j2.jsonl>] [--manifest <m.json>] ' +
        '[--json-out <out.json>] [--md-out <out.md>] [--strict] [--soft-majority]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete option: ${a}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.keys.length === 0 || opts.judgments.length === 0) {
    throw new Error('Both --key and --judgments must be provided at least once.');
  }

  const parsedKeys = opts.keys.map((p) => {
    const abs = path.resolve(p);
    return parseKeyFile(JSON.parse(fs.readFileSync(abs, 'utf8')), abs);
  });

  const allJudgments = [];
  for (const p of opts.judgments) {
    const abs = path.resolve(p);
    allJudgments.push(...parseJudgmentsText(fs.readFileSync(abs, 'utf8'), abs));
  }

  const manifest = opts.manifest
    ? JSON.parse(fs.readFileSync(path.resolve(opts.manifest), 'utf8'))
    : null;

  const summary = aggregateBlind200({
    keys: parsedKeys,
    judgments: allJudgments,
    manifest,
    strict: opts.strict,
    softMajority: opts.softMajority,
  });

  const md = renderMarkdownReport(summary, { title: opts.title });

  if (opts.jsonOut) {
    const absJson = path.resolve(opts.jsonOut);
    fs.mkdirSync(path.dirname(absJson), { recursive: true });
    fs.writeFileSync(absJson, `${JSON.stringify(summary, null, 2)}\n`);
  }
  if (opts.mdOut) {
    const absMd = path.resolve(opts.mdOut);
    fs.mkdirSync(path.dirname(absMd), { recursive: true });
    fs.writeFileSync(absMd, md);
  }
  if (!opts.jsonOut && !opts.mdOut) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    const t = summary.totals;
    console.log(
      `Blind 200: Hex=${t.hexWin}, Tie=${t.tie}, IDA=${t.idaWin} | ` +
      `Win+Tie=${t.hexWinPlusTieCount}/${t.judgedPairs} (${(t.hexWinPlusTieRate * 100).toFixed(1)}%) | ` +
      `Gate=${t.gatePass ? 'PASS' : 'FAIL'}`
    );
  }
  if (opts.strict && !summary.totals.gatePass) {
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}
