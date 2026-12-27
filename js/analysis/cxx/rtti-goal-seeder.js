// @ts-check
/**
 * Generic C++ RTTI Class/Method Seeder for Pinpoint.
 *
 * Ranks RTTI-recovered C++ classes and their non-inherited virtual methods using
 * domain-independent Information Retrieval and structural signals (zero hardcoded
 * UI/domain word lists, zero plain-RMW assumptions):
 * 1. Segment Token Coverage: rewards exact standalone `::` namespace/class segments
 *    (e.g. `1/1 = 1.0`) over buried substrings inside long compound identifiers
 *    (e.g. `1/5 = 0.20`).
 * 2. Vendor/SDK Demotion: uses caller-supplied `vendorOf` / `vendorConflicts`.
 * 3. In-Class Structural Complexity: skips tiny/trivial stubs and inherited base-class
 *    methods, demotes pure asset/log leaf methods, and ranks core logic methods by
 *    `log2(byteSize) + 0.8 * log2(1 + calleeCount)`.
 * 4. Per-Class Diversity Cap: caps seeds per class so no single class monopolizes
 *    the candidate budget.
 */

import { goalFromPreset } from '../../goals.js';
import { prepareAutoRtti, collectAutoRtti } from '../auto-rank-rtti.js';
import { scoreRttiNames } from '../auto-evidence-wasm.js';

const ASSET_PATH_RE = /(?:^|[\s"'(\[])(?:[\w.%/-]+\/)?[\w.%-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|astc|ktx|mp3|wav|ogg|m4a|aac|mp4|mov|json|xml|plist|yaml|yml|ini|cfg|csv|tsv|txt|bin|dat|ttf|otf|woff2?|fnt|shader|glsl|metal|hlsl|html?|css)(?:$|\b|[\s"')\]:])/i;
const LOG_OR_FMT_RE = /^(?:\s*(?:\[[^\]]{1,40}\]\s*|<[A-Za-z0-9_.:-]{1,32}>\s*|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|LOG|ASSERT(?:ION)?)\s*[:\[])|[^A-Za-z]*%[0-9.#+-]*[diouxXeEfFgGaAcspn%]+[^A-Za-z]*$)/i;

const TRIVIAL_FN_MAX_BYTES_FIXED4 = 24;
const TRIVIAL_FN_MAX_BYTES_VARLEN = 8;
// C++ STL smart-pointer / allocator / type-erasure control blocks only hold
// ref-count release & deallocation boilerplate, never application logic.
const STL_CONTROL_BLOCK_RE = /^(?:std::(?:__\w+::)?(?:__shared_ptr_(?:emplace|pointer)|_Sp_counted_\w+|_Ref_count\w*|_Func_impl\w*|_Function_handler|_Associated_state\w*|__future_base::\w+|__function::__func|__assoc_state|allocator|default_delete)(?![A-Za-z0-9_])|__cxxabiv1::)/;

const CXX_OPERATOR_TOKEN_RE = /^operator(?:<<=|>>=|<=|>=|<<|>>|->\*|->|\(\)|<|>)/;

function stripTemplateArgs(name) {
  if (typeof name !== 'string' || (!name.includes('<') && !name.includes('('))) return name;
  let out = '';
  let angleDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < name.length; i++) {
    if (angleDepth === 0 && parenDepth === 0 && name[i] === 'o' && name.startsWith('operator', i)) {
      const m = CXX_OPERATOR_TOKEN_RE.exec(name.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    const ch = name[i];
    if (ch === '<') { angleDepth++; continue; }
    if (ch === '>' && angleDepth > 0) { angleDepth--; continue; }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth--; continue; }
    if (angleDepth === 0 && parenDepth === 0) out += ch;
  }
  return out;
}

export function isStlControlBlockClass(className) {
  return typeof className === 'string' && STL_CONTROL_BLOCK_RE.test(className.trim());
}

const LAMBDA_CLOSURE_RE = /\$_\d+|::lambda\b|<lambda[_(]|\{lambda\(/;

export function isLambdaClosureClass(className) {
  return typeof className === 'string' && className.length > 0 && LAMBDA_CLOSURE_RE.test(className);
}

function toBigIntAddr(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function trivialMaxBytesFor(program) {
  const arch = String(program?.architecture || '').toLowerCase();
  if (arch.includes('x86') || arch.includes('amd64') || arch.includes('i386') || arch.includes('x64')) {
    return TRIVIAL_FN_MAX_BYTES_VARLEN;
  }
  return TRIVIAL_FN_MAX_BYTES_FIXED4;
}

export function splitIdentifierTokens(segment) {
  if (typeof segment !== 'string' || !segment) return [];
  return segment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

/**
 * Extract normalized lowercase query terms from a Pinpoint `goal` object,
 * separating user-typed primary terms (`goal.text`) from expanded synonyms (`extraTerms`).
 */
export function extractGoalTerms(goal) {
  const primarySet = new Set();
  const secondarySet = new Set();
  const addTokens = (val, targetSet) => {
    if (typeof val !== 'string' || !val) return;
    const tokens = splitIdentifierTokens(val);
    for (let j = 0; j < tokens.length; j++) {
      if (tokens[j].length >= 2) targetSet.add(tokens[j]);
    }
  };
  addTokens(goal?.text, primarySet);
  addTokens(goal?.raw, primarySet);
  if (typeof goal?.id === 'string' && goal.id !== 'free') addTokens(goal.id, secondarySet);
  for (const list of [goal?.words, goal?.terms, goal?.extraTerms]) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (typeof item === 'string') addTokens(item, secondarySet);
      else if (item && typeof item === 'object' && typeof item.word === 'string') {
        addTokens(item.word, secondarySet);
      }
    }
  }
  for (const p of primarySet) secondarySet.delete(p);
  return {
    primary: Array.from(primarySet),
    secondary: Array.from(secondarySet),
    all: [...primarySet, ...secondarySet],
  };
}

// REG-RTTI-REUSE (rtti-goal-seeder.test.mjs): one automatic run asks many
// goals about the same RTTI records. Cache only the name decomposition.
// A renamed class must be tokenized again, and each goal scores independently.
const classNames = new WeakMap();
function prepareClassName(name, cls) {
  const prior = cls && classNames.get(cls);
  if (prior?.name === name) return prior;
  const outer = stripTemplateArgs(name);
  const tokenize = text => text.split('::').filter(Boolean).map(splitIdentifierTokens);
  const info = {
    name, outer, segments:tokenize(outer),
    full:outer === name ? null : tokenize(name), lambda:isLambdaClosureClass(name),
  };
  if (cls && name.length <= 4096) classNames.set(cls, info);
  return info;
}

/**
 * Pure Information Retrieval segment-specificity score for a qualified C++ class name.
 * Exact standalone `::` segments (e.g. `::Coin::` -> 1/1 = 1.0) strictly outrank
 * compound identifiers containing the term (e.g. `LayerDialogDidExchMedal` -> 1/5 = 0.2),
 * and user-typed primary terms outrank expanded synonyms.
 */
export function scoreQualifiedClassSpecificity(queryTerms, className) {
  const primary = Array.isArray(queryTerms) ? queryTerms : (queryTerms?.primary || []);
  const secondary = Array.isArray(queryTerms) ? [] : (queryTerms?.secondary || []);
  if ((primary.length === 0 && secondary.length === 0) || typeof className !== 'string' || !className) {
    return 0;
  }
  if (isStlControlBlockClass(className)) return 0;
  return scorePreparedName(primary, secondary, prepareClassName(className));
}

function scorePreparedName(primary, secondary, info) {
  const scoreSegments = (segments) => {
    let best = 0;
    for (let si = 0; si < segments.length; si++) {
      const tokens = segments[si];
      if (tokens.length === 0) continue;
      let pMatch = 0;
      for (let qi = 0; qi < primary.length; qi++) {
        if (tokens.includes(primary[qi])) pMatch++;
      }
      let sMatch = 0;
      for (let qi = 0; qi < secondary.length; qi++) {
        if (tokens.includes(secondary[qi])) sMatch++;
      }
      if (pMatch > 0) {
        const cov = Math.min(1, pMatch / tokens.length);
        if (cov > best) best = cov;
      } else if (sMatch > 0) {
        const cov = Math.min(1, sMatch / tokens.length) * 0.55;
        if (cov > best) best = cov;
      }
    }
    return best;
  };

  let bestScore = scoreSegments(info.segments);
  if (bestScore <= 0 && info.full) {
    // Template-argument-only matches are heavily discounted relative to the owning class name
    bestScore = scoreSegments(info.full) * 0.35;
  }
  if (bestScore <= 0) return 0;
  return info.lambda ? bestScore * 0.35 : bestScore;
}

export function isDisplayOrLogLeaf(strings) {
  const list = Array.isArray(strings) ? strings : [];
  if (list.length === 0) return false;
  let nonLogic = 0;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const text = typeof item === 'string' ? item : (item && typeof item.text === 'string' ? item.text : '');
    if (!text) continue;
    if (ASSET_PATH_RE.test(text) || LOG_OR_FMT_RE.test(text)) nonLogic++;
  }
  return nonLogic > 0 && (nonLogic / list.length) >= 0.6;
}

// A single automatic investigation supplies the same set of preset goals to
// every class. Bind each score to the original name and term list. A rename
// or new query falls through to the ordinary scorer (REG-RTTI-REUSE).
const preparedScores = new WeakMap();
export function automaticRttiGoals(cxxRtti, query = null) {
  return prepareAutoRtti(cxxRtti, [STL_CONTROL_BLOCK_RE, LAMBDA_CLOSURE_RE,
    CXX_OPERATOR_TOKEN_RE, ASSET_PATH_RE, LOG_OR_FMT_RE], query);
}

export function prepareRttiGoals(cxxRtti, goals, textMasks, goalBit, matchText, {autoWasm = false} = {}) {
  if (autoWasm) return automaticRttiGoals(cxxRtti);
  const classes = cxxRtti?.classes;
  if (!Array.isArray(classes) || !classes.length || classes.length > 100000 ||
      !goals.length || goals.length > 32) return null;
  const infos = new Array(classes.length);
  const texts = [];
  const variants = new Int32Array(classes.length);
  for (let i = 0; i < classes.length; i++) {
    const cls = classes[i];
    const name = cls?.className;
    if (typeof name !== 'string' || !name || name.length > 4096 || !cls.methods?.length ||
        isStlControlBlockClass(name)) continue;
    const info = infos[i] = prepareClassName(name, cls);
    variants[i] = texts.length;
    texts.push(info.outer);
    if (info.outer !== name) texts.push(name);
  }
  if (!texts.length) return null;
  const queries = goals.map(extractGoalTerms);
  const scores = scoreRttiNames(infos, queries);
  if (!scores) return null;
  const masks = textMasks(texts);
  const handle = {};
  const columns = new Map(goals.map((g, i) => [g, { index:i, terms:JSON.stringify(queries[i]) }]));
  preparedScores.set(handle, { columns, infos, variants, scores, masks, goalBit, matchText, width:goals.length });
  return handle;
}

/**
 * Collect and rank C++ RTTI class method seeds for a Pinpoint `goal`.
 */
export function collectCxxRttiGoalSeeds(goal, opts = {}) {
  const cxxRtti = opts.cxxRtti || opts.wasmAnalysis?.cxxRtti || null;
  if (!goal || !cxxRtti || !Array.isArray(cxxRtti.classes) || cxxRtti.classes.length === 0) {
    return [];
  }

  // REG-RTTI-NO-RETRY (wasm-auto-rank.test.mjs). A direct automatic
  // query without a prepared index must not enter the manual scorer.
  if (opts.autoWasm || opts.rttiGoals?.autoWasm) {
    // #10195 (wasm-auto-rank.test.mjs): a shared preset index contains
    // stock text hits, including when the caller passes only the index.
    // Never reuse those columns for a different set of search terms.
    const shared = opts.rttiGoals?.autoWasm && goal.id !== 'free' && !goal.raw &&
      !goal.words?.length && !goal.terms?.length && !goal.extraTerms?.length &&
      (goal.text == null || goal.text === goalFromPreset(goal.id)?.text);
    const native = shared ? opts.rttiGoals : automaticRttiGoals(cxxRtti, {
      goal, matchText:opts.matchText, vendorOf:opts.vendorOf, vendorConflicts:opts.vendorConflicts,
    });
    return collectAutoRtti(native, goal, cxxRtti, opts, toBigIntAddr);
  }
  const queryTerms = extractGoalTerms(goal);
  const matchText = typeof opts.matchText === 'function' ? opts.matchText : null;
  if (queryTerms.all.length === 0 && !matchText) return [];

  const program = opts.program || null;
  const vendorOfFn = typeof opts.vendorOf === 'function' ? opts.vendorOf : null;
  const vendorConflictsFn = typeof opts.vendorConflicts === 'function' ? opts.vendorConflicts : null;
  const stringsByFunc = opts.stringsByFunc instanceof Map ? opts.stringsByFunc : null;
  const tinyByAddr = opts.tinyFunctions?.byAddress instanceof Map
    ? opts.tinyFunctions.byAddress
    : (opts.wasmAnalysis?.tinyFunctions?.byAddress instanceof Map ? opts.wasmAnalysis.tinyFunctions.byAddress : null);

  const maxSeeds = Number.isSafeInteger(opts.maxSeeds) && opts.maxSeeds > 0 ? opts.maxSeeds : 24;
  const maxPerClass = Number.isSafeInteger(opts.maxPerClass) && opts.maxPerClass > 0 ? opts.maxPerClass : 3;
  const trivialLimit = trivialMaxBytesFor(program);

  const batch = preparedScores.get(opts.rttiGoals);
  const column = batch?.columns.get(goal);
  const useBatch = column && column.terms === JSON.stringify(queryTerms);
  const bit = useBatch && batch.masks && matchText === batch.matchText ? batch.goalBit(goal) : 0;
  const matchedClasses = [];
  for (let i = 0; i < cxxRtti.classes.length; i++) {
    const cls = cxxRtti.classes[i];
    if (!cls || typeof cls.className !== 'string' || !cls.className) continue;
    if (isStlControlBlockClass(cls.className)) continue;
    if (!Array.isArray(cls.methods) || cls.methods.length === 0) continue;

    const info = prepareClassName(cls.className, cls);
    const hit = useBatch && batch.infos[i] === info;
    let specificity = hit ? batch.scores[i * batch.width + column.index]
      : scorePreparedName(queryTerms.primary, queryTerms.secondary, info);
    if (specificity <= 0 && matchText) {
      const outer = info.outer;
      const row = hit && bit ? batch.variants[i] : -1;
      const mOuter = row < 0 || (batch.masks[row] & bit) ? matchText(goal, outer) : null;
      if (mOuter && mOuter.score > 0) {
        specificity = mOuter.score * 0.35;
      } else if (outer !== cls.className && (row < 0 || (batch.masks[row + 1] & bit))) {
        const mFull = matchText(goal, cls.className);
        if (mFull && mFull.score > 0) specificity = mFull.score * 0.35 * 0.35;
      }
      if (specificity > 0 && info.lambda) {
        specificity *= 0.35;
      }
    }
    if (specificity <= 0) continue;

    const vendorHit = vendorOfFn ? vendorOfFn(cls.className) : null;
    if (vendorHit && vendorHit.confidence !== 'low') {
      const conflict = Boolean(vendorConflictsFn && vendorConflictsFn(goal.id, vendorHit));
      if (vendorHit.kind === 'system') specificity *= 0.08;
      else specificity *= conflict ? 0.15 : 0.45;
    }

    matchedClasses.push({ cls, specificity });
  }

  if (matchedClasses.length === 0) return [];
  matchedClasses.sort((a, b) => b.specificity - a.specificity);

  const byFunction = cxxRtti.byFunction instanceof Map ? cxxRtti.byFunction : null;
  const getRange = program && typeof program.functionRange === 'function'
    ? (a) => program.functionRange(a)
    : null;
  const canCallees = Boolean(program && typeof program.calleesOf === 'function');

  const seeds = [];
  const seenFn = new Set();
  const maxYieldingClasses = 12;
  const maxClassScan = Math.min(matchedClasses.length, 64);
  let yieldingClasses = 0;

  for (let ci = 0; ci < maxClassScan && yieldingClasses < maxYieldingClasses; ci++) {
    const { cls, specificity } = matchedClasses[ci];
    const scoredMethods = [];

    for (let mi = 0; mi < cls.methods.length; mi++) {
      const m = cls.methods[mi];
      const fnVa = toBigIntAddr(typeof m === 'object' ? (m.fnVa ?? m.addr ?? m.va) : m);
      if (fnVa == null) continue;
      if (tinyByAddr && tinyByAddr.has(fnVa)) continue;

      // Skip inherited framework/base-class virtual methods whose primaryOwner
      // is an unrelated class that does not match the query.
      const ownerInfo = byFunction ? byFunction.get(fnVa) : null;
      if (ownerInfo?.primaryOwner && ownerInfo.primaryOwner !== cls.className) {
        const ownerSpec = scoreQualifiedClassSpecificity(queryTerms, ownerInfo.primaryOwner);
        const ownerHit = ownerSpec > 0 ? true : Boolean(matchText && matchText(goal, ownerInfo.primaryOwner)?.score > 0);
        if (!ownerHit) continue;
      }

      const range = getRange ? getRange(fnVa) : null;
      const fnSize = (range && range.start != null && range.end != null && range.end > range.start)
        ? Number(range.end - range.start)
        : null;
      if (fnSize != null && fnSize <= trivialLimit) continue;

      const fnStrings = stringsByFunc ? (stringsByFunc.get(fnVa) || []) : [];
      const displayLeaf = isDisplayOrLogLeaf(fnStrings);

      let calleeCount = 0;
      if (canCallees && range && range.start != null && range.end != null && range.end > range.start) {
        calleeCount = (program.calleesOf(range.start, range.end, 100) || []).length;
      }

      const complexity = (fnSize != null ? Math.log2(Math.max(16, fnSize)) : 4)
        + 0.8 * Math.log2(1 + calleeCount);
      const rankScore = specificity * (displayLeaf ? 0.30 : 1.0) * (1 + complexity / 20);

      scoredMethods.push({
        addr: fnVa,
        className: cls.className,
        slotIndex: typeof m === 'object' && Number.isInteger(m.slotIndex) ? m.slotIndex : mi,
        specificity,
        fnSize,
        calleeCount,
        isDisplayLeaf: displayLeaf,
        rankScore,
        via: 'cxx-rtti',
      });
    }

    scoredMethods.sort((a, b) => b.rankScore - a.rankScore);
    let added = 0;
    for (let mi = 0; mi < scoredMethods.length && added < maxPerClass; mi++) {
      const sm = scoredMethods[mi];
      const key = sm.addr.toString();
      if (seenFn.has(key)) continue;
      seenFn.add(key);
      seeds.push(sm);
      added++;
      if (seeds.length >= maxSeeds) break;
    }
    if (added > 0) yieldingClasses++;
    if (seeds.length >= maxSeeds) break;
  }

  seeds.sort((a, b) => b.rankScore - a.rankScore);
  return seeds.slice(0, maxSeeds);
}
