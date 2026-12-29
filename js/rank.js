import { networkCallers } from './analysis/network-callers.js';
import { runSteps } from './core/steps.js';
import { prepareAutoRankSteps, rankAutoGoalSteps, autoClassOwners } from './analysis/auto-rank-run.js';
import { QUERY_TERM_LIMIT, presetDictionary, queryDictionary, matchPresets } from './analysis/auto-rank-presets.js';
import { compilePresetRules, scanPresetRules, rankNameBatch, rankCandidateBatch } from './analysis/rank-wasm.js';
import { restoreEvidenceWeight } from './analysis/persistence-intent.js';
import { GOALS, autoQueryGoal, matchField, matchText, matchName, numericSymbolRole, isDiagnosticString, isExcludedText, normalizeCallableName, normalizeIdentifierBoundaries, symbolMutationKind } from './goals.js';
import { createContextOnlyOwnerCheck, createPeripheralOwnerCheck } from './purpose-scope.js';
import { vendorOfSymbol, vendorInText, vendorConflicts, vendorYields, classFromSymbol } from './vendors.js';
import { boundedVirtualUpdate } from './analysis/bounded-virtual-update.js';
import { collectIncreaseCandidates, MAX_FIELDS as INCREASE_LEAD_FIELDS, MAX_SITES_PER_FIELD as INCREASE_LEAD_SITES } from './shape-increase-candidates.js';

export const REASON = {
  STRING_REF: 'string-ref', NAME: 'name-match', CLASS_OWNER: 'class-owner', CALLEE_NAME: 'callee-name', CALLER_NAME: 'caller-name',
  CALLS_MATCH: 'calls-match', CALLED_BY_MATCH: 'called-by-match', NUMERIC: 'numeric', PARTIAL_NUMERIC: 'partial-numeric', VIRTUAL_UPDATE: 'virtual-update', STORE: 'store',
  COMPARE: 'compare', POPULAR: 'popular', SIZE_PENALTY: 'size-penalty', VENDOR: 'vendor', CRYPTO_CONST: 'crypto-const', STATE_KEY: 'state-key', FIELD_LABEL: 'field-label', VALUE_FORM: 'value-form', COUNTDOWN: 'countdown', NO_EVIDENCE: 'no-evidence',
};
const POINTS = {
  [REASON.STRING_REF]: 20, [REASON.NAME]: 25, [REASON.CLASS_OWNER]: 18, [REASON.CALLEE_NAME]: 12, [REASON.CALLER_NAME]: 10,
  [REASON.CALLS_MATCH]: 8, [REASON.CALLED_BY_MATCH]: 8, [REASON.NUMERIC]: 12, [REASON.STORE]: 8,
  [REASON.COMPARE]: 6, [REASON.POPULAR]: 5, [REASON.SIZE_PENALTY]: -6, [REASON.VENDOR]: -34, [REASON.CRYPTO_CONST]: 32,
};
const KIND_OF = {
  [REASON.STRING_REF]: 'fact', [REASON.NAME]: 'fact', [REASON.CLASS_OWNER]: 'fact', [REASON.CALLEE_NAME]: 'fact', [REASON.CALLER_NAME]: 'fact',
  [REASON.CALLS_MATCH]: 'inference', [REASON.CALLED_BY_MATCH]: 'inference', [REASON.NUMERIC]: 'fact', [REASON.PARTIAL_NUMERIC]: 'inference', [REASON.VIRTUAL_UPDATE]: 'inference', [REASON.STORE]: 'fact',
  [REASON.COMPARE]: 'fact', [REASON.POPULAR]: 'fact', [REASON.SIZE_PENALTY]: 'inference', [REASON.VENDOR]: 'fact', [REASON.CRYPTO_CONST]: 'fact',
  [REASON.STATE_KEY]: 'inference', [REASON.FIELD_LABEL]: 'inference', [REASON.VALUE_FORM]: 'inference', [REASON.COUNTDOWN]: 'inference',
};
const UTF8_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
const EMPTY_ARRAY = Object.freeze([]);
const ASSERT_OR_SOURCE_RE = /(?:\.(?:cc|cpp|cxx|mm|h|hpp|swift)\b|->|\s(?:>=|<=|!=|==)\s)/;
const SHORT_CMP_EXCL_RE = /[%×÷]/;
const SHORT_CMP_TAG_RE = /<\/?[A-Za-z]/;
const SHORT_CMP_ASSERT_RE = /^[A-Za-z_][\w.()\[\]\s]*\s*(?:>=|<=|!=|==|<|>)\s*(?:-?\d+(?:\.\d+)?|[A-Za-z_][\w.()]*)$/;
const STUB_LIBC_RE = /^_+(?:exp|exp2|exp10|expm1|frexp|ldexp|log|log2|log10|pow|sin|cos|tan|atan2|fmod|sqrt|floor|ceil|round|trunc|fabs|malloc|calloc|realloc|free|aligned_alloc|posix_memalign|memcpy|memmove|memset|memcmp|strlen|strnlen|strcmp|strncmp|strcpy|strncpy|strchr|strstr|printf|sprintf|snprintf|vsnprintf|sscanf|qsort|bsearch|abort|exit)$/;
const STUB_RUNTIME_RE = /^_+(?:objc_|swift_)/;
const STUB_SWIFT_META_RE = /^_?\$s.*(?:Ma|Md|Mn|Ml|vw|vM|WT|Wl)$/;

function purposeScope(goal) {
  const isPeripheralOwner = createPeripheralOwnerCheck(goal);
  const symbolOwners = new Map();
  const isPeripheralSymbol = (name) => {
    if (!name) return false;
    let peripheral = symbolOwners.get(name);
    if (peripheral === undefined) {
      peripheral = isPeripheralOwner(classFromSymbol(name));
      symbolOwners.set(name, peripheral);
    }
    return peripheral;
  };
  const symbols = new Map();
  const symbolRole = (name) => {
    let role = symbols.get(name);
    if (role === undefined) {
      // numericSymbolRole parses ObjC and mangled C++; for an already
      // demangled callable, isolate the leaf before evaluating its role.
      const cxxHead = name.includes('::') ? name.split('(', 1)[0] : '';
      const cxxLeaf = cxxHead.slice(cxxHead.lastIndexOf('::') + 2);
      const leaf = /^[A-Za-z_][A-Za-z0-9_]*$/.test(cxxLeaf) ? cxxLeaf : name;
      role = isPeripheralSymbol(name) ? 'non-value' : numericSymbolRole(goal, leaf);
      symbols.set(name, role);
    }
    return role;
  };
  return { isPeripheralOwner, isPeripheralSymbol, symbolRole };
}

export function reasonKind(code) { return Object.hasOwn(KIND_OF, code) ? KIND_OF[code] : 'inference'; }
export function scoreToConfidence(score) { return score > 0 ? 1 - Math.exp(-score / 45) : 0; }
export function stars(confidence) { return confidence >= 0.85 ? 5 : confidence >= 0.7 ? 4 : confidence >= 0.5 ? 3 : confidence >= 0.3 ? 2 : 1; }

function utf8ByteLength(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  if (UTF8_ENCODER) return UTF8_ENCODER.encode(text).byteLength;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function compareAddr(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function orderCandidates(rows) {
  return rankCandidateBatch(rows) ?? rows.sort((a, b) => b.score - a.score || compareAddr(a.addr, b.addr));
}

const NON_ASCII_RE = /[^\x00-\x7f]/;
const PURE_JA_LITERAL_RE = /^[ぁ-んァ-ヶ一-龥ー々Ａ-Ｚ]+$/;
const MANDATORY_JA_OPT_TAIL_RE = /^[ぁ-んァ-ヶ一-龥ー々]{2,}\?$/;
const MANDATORY_JA_GROUP_TAIL_RE = /^[ぁ-んァ-ヶ一-龥ー々]+(?:\(\?:[^()|]+(?:\|[^()|]+)*\)[?]?)+$/;

function splitTopLevelAlternation(source) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (escaped) { escaped = false; continue; }
    if (c === 92) { escaped = true; continue; }
    if (inClass) {
      if (c === 93) inClass = false;
      continue;
    }
    if (c === 91) { inClass = true; continue; }
    if (c === 40) { depth++; continue; }
    if (c === 41) { if (depth > 0) depth--; continue; }
    if (c === 124 && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

function hasMandatoryNonAscii(source) {
  if (!NON_ASCII_RE.test(source)) return false;
  if (PURE_JA_LITERAL_RE.test(source)) return true;
  if (MANDATORY_JA_OPT_TAIL_RE.test(source)) return true;
  if (MANDATORY_JA_GROUP_TAIL_RE.test(source)) return true;
  if (source.startsWith('(?:') && source.endsWith(')')) {
    const inner = source.slice(3, -1);
    const subs = splitTopLevelAlternation(inner);
    if (subs.length > 0 && subs.every((sub) => hasMandatoryNonAscii(sub))) {
      let depth = 0, inClass = false, escaped = false, wrapsAll = true;
      for (let i = 0; i < source.length - 1; i++) {
        const c = source.charCodeAt(i);
        if (escaped) { escaped = false; continue; }
        if (c === 92) { escaped = true; continue; }
        if (inClass) { if (c === 93) inClass = false; continue; }
        if (c === 91) { inClass = true; continue; }
        if (c === 40) depth++;
        else if (c === 41) { depth--; if (depth === 0) { wrapsAll = false; break; } }
      }
      if (wrapsAll) return true;
    }
  }
  return false;
}

function buildDualMatcher(sources) {
  if (!sources.length) return null;
  const asciiParts = [];
  const fullParts = [];
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    fullParts.push(`(?:${s})`);
    const branches = splitTopLevelAlternation(s);
    for (let j = 0; j < branches.length; j++) {
      const b = branches[j];
      if (!hasMandatoryNonAscii(b)) asciiParts.push(`(?:${b})`);
    }
  }
  let full = null;
  let ascii = null;
  try { full = new RegExp(fullParts.join('|'), 'i'); } catch { return null; }
  if (asciiParts.length) {
    try { ascii = new RegExp(asciiParts.join('|'), 'i'); } catch { ascii = full; }
  }
  return { ascii, full };
}

function testDualMatcher(matcher, text, nonAscii) {
  if (!matcher) return true;
  const re = nonAscii ? matcher.full : matcher.ascii;
  return re ? re.test(text) : false;
}

function combinedMatcher(goal) {
  if (goal?.literalLabel) return null;
  const parts = [];
  for (const re of goal.strong || []) parts.push(re.source);
  for (const re of goal.weak || []) parts.push(re.source);
  for (const term of goal.extraTerms || []) parts.push(term.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return buildDualMatcher(parts);
}

const BOUNDARY_SENSITIVE_SOURCE_RE = /\\[bB]|[\^$]|\[\^/;

function buildBoundaryMatcher(goal) {
  const parts = [];
  for (const re of goal.strong || []) {
    if (BOUNDARY_SENSITIVE_SOURCE_RE.test(re.source)) parts.push(`(?:${re.source})`);
  }
  for (const re of goal.weak || []) {
    if (BOUNDARY_SENSITIVE_SOURCE_RE.test(re.source)) parts.push(`(?:${re.source})`);
  }
  if (!parts.length) return null;
  try { return new RegExp(parts.join('|'), 'i'); } catch { return null; }
}

const PRESET_GOAL_BY_ID = new Map();
const PRESET_COMBINED_MATCHERS = new Map();
const PRESET_BOUNDARY_MATCHERS = new Map();
const ALL_PRESET_BOUNDARY_PARTS = [];
const ALL_PRESET_GOALS_MATCHER = (() => {
  const allParts = [];
  for (const g of GOALS) {
    const snapshot = rules => ({
      rules, entries:rules.map(re => ({ re, source:re.source, flags:re.flags })),
    });
    PRESET_GOAL_BY_ID.set(g.id, { strong:snapshot(g.strong), weak:snapshot(g.weak) });
    const cm = combinedMatcher(g);
    if (cm) PRESET_COMBINED_MATCHERS.set(g.id, cm);
    const bm = buildBoundaryMatcher(g);
    if (bm) {
      PRESET_BOUNDARY_MATCHERS.set(g.id, bm);
      ALL_PRESET_BOUNDARY_PARTS.push(`(?:${bm.source})`);
    }
    for (const re of g.strong || []) allParts.push(re.source);
    for (const re of g.weak || []) allParts.push(re.source);
  }
  return buildDualMatcher(allParts);
})();
const ALL_PRESET_BOUNDARY_RE = ALL_PRESET_BOUNDARY_PARTS.length
  ? new RegExp(ALL_PRESET_BOUNDARY_PARTS.join('|'), 'i')
  : null;

const PRESET_BITS = new Map(GOALS.map((goal, i) => [goal.id, i < 31 ? 1 << i : 0]));
const PRESET_RULES = (() => {
  if (GOALS.length > 31) return null;
  const branches = [];
  for (const goal of GOALS) {
    for (const re of [...goal.strong, ...goal.weak]) {
      const boundary = BOUNDARY_SENSITIVE_SOURCE_RE.test(re.source);
      for (const source of splitTopLevelAlternation(re.source)) {
        if (!hasMandatoryNonAscii(source)) branches.push({ source, mask:PRESET_BITS.get(goal.id), boundary });
      }
    }
  }
  return compilePresetRules(branches);
})();

// REG-RANK-MUTABLE (tests/wasm-auto-rank.test.mjs): goalFromPreset
// shares its arrays. A replaced term must not reuse masks or matchers
// compiled before the replacement, even if the array length is unchanged.
function unchangedTerms(current, { rules, entries }) {
  return current === rules && current.length === entries.length &&
    entries.every(({ re, source, flags }, i) =>
      current[i] === re && re.source === source && re.flags === flags && re.exec === RegExp.prototype.exec);
}

export function presetGoalBit(goal) {
  const preset = PRESET_GOAL_BY_ID.get(goal?.id);
  return preset && !goal.literalLabel && (goal.extraTerms == null || (Array.isArray(goal.extraTerms) && !goal.extraTerms.length))
    && unchangedTerms(goal.strong, preset.strong) && unchangedTerms(goal.weak, preset.weak)
    ? PRESET_BITS.get(goal.id) : 0;
}

// A positive mask is a lead. matchText still checks exclusions, quality,
// and the literal matched span. Unicode and long rows retain every goal.
export function presetTextGoalMasks(texts, boundaryOnly = false) {
  const pairs = scanPresetRules(PRESET_RULES, texts, boundaryOnly ? 1 : 2);
  if (!pairs) return null;
  const masks = new Uint32Array(texts.length);
  for (let i = 0; i < masks.length; i++) masks[i] = pairs[i * 2] | pairs[i * 2 + 1];
  return masks;
}

// Only a surviving literal head can match after ASCII owner/leaf extraction.
// Batch these normalized names separately, preserving input order.
function visitPresetNames(names, accept) {
  const raw = scanPresetRules(PRESET_RULES, names, 0);
  const norms = [];
  if (raw) {
    for (let i = 0; i < names.length; i++) {
      if (raw[i * 2 + 1]) norms.push(normalizeCallableName(names[i]));
    }
  }
  const normalized = norms.length ? scanPresetRules(PRESET_RULES, norms, 0) : null;
  let next = 0;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (raw && raw[i * 2] !== 0xffffffff) {
      const more = raw[i * 2 + 1] ? next++ : -1;
      if (more < 0 || (normalized && normalized[more * 2] !== 0xffffffff)) {
        const mask = raw[i * 2] | (more < 0 ? 0 : normalized[more * 2]);
        if (mask) accept(i, { normName:more < 0 ? undefined : norms[more], nonAscii:false, goalMask:mask });
        continue;
      }
    }
    const nonAscii = NON_ASCII_RE.test(name);
    if (testDualMatcher(ALL_PRESET_GOALS_MATCHER, name, nonAscii)) {
      accept(i, { normName:undefined, nonAscii, rawMatchedAll:true });
      continue;
    }
    const normName = normalizeCallableName(name);
    if (normName && testDualMatcher(ALL_PRESET_GOALS_MATCHER, normName, nonAscii)) {
      accept(i, { normName, nonAscii, rawMatchedAll:false });
    }
  }
}

const CLASS_OWNER_ADDR_RE = /^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/;

function safeBigInt(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    return CLASS_OWNER_ADDR_RE.test(s) ? BigInt(s) : null;
  }
  return null;
}

function parseClassOwnerAddr(rawKey) {
  if (typeof rawKey === 'bigint') return rawKey >= 0n ? rawKey : null;
  if (typeof rawKey === 'number') {
    return Number.isSafeInteger(rawKey) && rawKey >= 0 ? BigInt(rawKey) : null;
  }
  if (typeof rawKey === 'string') {
    const trimmed = rawKey.trim();
    if (!trimmed || !CLASS_OWNER_ADDR_RE.test(trimmed)) return null;
    try {
      const addr = BigInt(trimmed);
      return addr >= 0n ? addr : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeClassOwnerEntry(addr, rawEntry) {
  if (rawEntry == null) return null;
  if (typeof rawEntry === 'string') {
    const trimmed = rawEntry.trim();
    if (!trimmed) return null;
    return { addr, primaryOwner: trimmed, sharedOwners: EMPTY_ARRAY, slotIndex: null, isShared: false };
  }
  if (typeof rawEntry !== 'object') return null;
  const rawPrimary = typeof rawEntry.primaryOwner === 'string' ? rawEntry.primaryOwner.trim() : '';
  const primaryOwner = rawPrimary || null;
  let sharedOwners = EMPTY_ARRAY;
  const rawShared = rawEntry.sharedOwners;
  if (Array.isArray(rawShared) && rawShared.length > 0) {
    if (rawShared.length === 1) {
      const item = rawShared[0];
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed && trimmed !== primaryOwner) sharedOwners = [trimmed];
      }
    } else {
      const seen = new Set();
      if (primaryOwner) seen.add(primaryOwner);
      let list = null;
      for (let i = 0; i < rawShared.length; i++) {
        const item = rawShared[i];
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        if (!list) list = [];
        list.push(trimmed);
      }
      if (list) sharedOwners = list;
    }
  }
  if (!primaryOwner && sharedOwners.length === 0) return null;
  const slotIndex = Number.isSafeInteger(rawEntry.slotIndex) ? rawEntry.slotIndex : null;
  const isShared = Boolean(rawEntry.isShared || (!primaryOwner && sharedOwners.length > 0));
  return { addr, primaryOwner, sharedOwners, slotIndex, isShared };
}

const normalizedClassOwnersCache = new WeakMap();

function normalizeClassOwners(classOwners) {
  if (!classOwners || typeof classOwners !== 'object' || Array.isArray(classOwners) || classOwners instanceof Set) return null;
  const isMap = classOwners instanceof Map;
  const cacheable = !isMap && Object.isFrozen(classOwners);
  if (cacheable && normalizedClassOwnersCache.has(classOwners)) {
    return normalizedClassOwnersCache.get(classOwners);
  }
  const entries = isMap
    ? classOwners.entries()
    : Object.entries(classOwners);
  const out = new Map();
  for (const [rawKey, rawEntry] of entries) {
    const keyAddr = parseClassOwnerAddr(rawKey);
    const entryAddr = rawEntry && typeof rawEntry === 'object' ? parseClassOwnerAddr(rawEntry.fnVa) : null;
    const addr = keyAddr != null ? keyAddr : entryAddr;
    if (addr == null) continue;
    const normalized = normalizeClassOwnerEntry(addr, rawEntry);
    if (!normalized) continue;
    out.set(addr, normalized);
  }
  const result = out.size > 0 ? out : null;
  if (cacheable) normalizedClassOwnersCache.set(classOwners, result);
  return result;
}

function buildNormalizedRenames(symbols) {
  if (!(symbols?.renames instanceof Map) || symbols.renames.size === 0) return null;
  const normalizedRenames = new Map();
  for (const [rawKey, name] of symbols.renames.entries()) {
    if (typeof rawKey !== 'string' && typeof rawKey !== 'bigint' && typeof rawKey !== 'number') continue;
    if (typeof rawKey === 'string' && !rawKey.trim()) continue;
    if (typeof rawKey === 'number' && (!Number.isSafeInteger(rawKey) || rawKey < 0)) continue;
    let a;
    try {
      a = typeof rawKey === 'bigint' ? rawKey : BigInt(typeof rawKey === 'string' ? rawKey.trim() : rawKey);
      if (a < 0n) continue;
    } catch {
      continue;
    }
    normalizedRenames.set(a, { addr: a, name });
  }
  return normalizedRenames.size > 0 ? normalizedRenames : null;
}

function computeRegionBounds(region) {
  const rawLo = region?.vmAddr != null && region?.size != null ? safeBigInt(region.vmAddr) : null;
  const rawSize = rawLo != null ? safeBigInt(region.size) : null;
  const lo = rawLo != null && rawSize != null ? rawLo : null;
  const hi = lo != null ? lo + rawSize : null;
  return { lo, hi };
}

// Qualified signature + a validation failure message is a diagnostic
// reference, independent of which specific product or domain is loaded.
const ROUTINE_DIAGNOSTIC_RE = /^[\w:$~]+(?:::[\w$~]+)+\(\)[ :]+[^\n]{0,120}\b(?:is (?:null(?:ptr)?|invalid|(?:too )?short|out of range)|(?:not found|has failed))\s*[!?.]*$/i;
const BODY_OPERATIONS = new Set(['calculate', 'set', 'check', 'update']);
function useOperationEvidence(goal) {
  return goal?.isPreset === true && goal?.query?.fixedOperation === goal?.query?.action && BODY_OPERATIONS.has(goal?.query?.fixedOperation) &&
    !/\b(?:logs?|diagnostics?|logging|assertions?)\b|ログ|診断/i.test(goal.text ?? '');
}

const ASSET_FILENAME_RE = /^[\w./\\%+-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|ktx|astc|mp3|wav|ogg|m4a|caf|aac|acb|awb|mp4|mov|webm|json|xml|plist|csv|dat|bin|pak|bundle|unity3d|asset|prefab|mat|anim|fnt|ttf|otf|shader|glsl|metal|spv|csb|csd|ccbi|skel|atlas)$/i;

const RANK_CHECKS = [
  ASSERT_OR_SOURCE_RE, SHORT_CMP_EXCL_RE, SHORT_CMP_TAG_RE, SHORT_CMP_ASSERT_RE,
  STUB_LIBC_RE, STUB_RUNTIME_RE, STUB_SWIFT_META_RE, ASSET_FILENAME_RE, /^(?:unhandled|ignoring)\b|\bis invalid\.?$/i,
];
export function rankDictionary() {
  return presetDictionary(RANK_CHECKS);
}
export function rankQueryDictionary(goal) {
  return queryDictionary(goal, RANK_CHECKS, useOperationEvidence(goal) ? ROUTINE_DIAGNOSTIC_RE : null);
}

export function autoPresetFieldMatches(texts) {
  return matchPresets(rankDictionary(), texts, 11);
}

export function autoPresetTextMatches(texts) {
  return matchPresets(rankDictionary(), texts, 2);
}

function computeDiagFactor(text) {
  const trimmedText = text.trim();
  const isAssertOrSource = ASSERT_OR_SOURCE_RE.test(text);
  if (isAssertOrSource) return 0.15;
  if (ASSET_FILENAME_RE.test(trimmedText)) return 0.18;
  if (/^(?:unhandled|ignoring)\b|\bis invalid\.?$/i.test(trimmedText)) return 0.18;
  const isShortCmpAssert = trimmedText.length <= 48
    && !SHORT_CMP_EXCL_RE.test(trimmedText)
    && !SHORT_CMP_TAG_RE.test(trimmedText)
    && SHORT_CMP_ASSERT_RE.test(trimmedText);
  if (isShortCmpAssert) return 0.25;
  return isDiagnosticString(text) ? 0.45 : 1;
}

function vendorOfClassOwners(primaryOwner, sharedOwners, getVendor) {
  if (primaryOwner) {
    const v = getVendor(primaryOwner);
    if (v) return { ...v, where: 'class-owner', name: primaryOwner };
  }
  if (!primaryOwner && Array.isArray(sharedOwners) && sharedOwners.length > 0) {
    let firstVendor = null;
    for (let i = 0; i < sharedOwners.length; i++) {
      const owner = sharedOwners[i];
      const v = getVendor(owner);
      if (!v) return null;
      if (!firstVendor) firstVendor = { ...v, where: 'class-owner', name: owner };
    }
    return firstVendor;
  }
  return null;
}

function vendorOfCandidate(c, getVendor) {
  if (c.name) {
    const v = getVendor(c.name);
    if (v) return { ...v, where: 'name', name: c.name };
  }
  if (c.classOwner || (Array.isArray(c.sharedOwners) && c.sharedOwners.length > 0)) {
    const v = vendorOfClassOwners(c.classOwner || null, c.sharedOwners || null, getVendor);
    if (v) return v;
  }
  for (const s of c.strings || []) {
    const v = vendorInText(s.text, { ranking:true });
    if (v) return { ...v, where: 'string', text: s.text };
  }
  // REG-LIBRARY-LABEL, as in js/analysis/auto-rank-run.js.
  for (const r of c.reasons || []) {
    const text = r.code === REASON.FIELD_LABEL ? r.detail?.label : null;
    const v = text ? vendorInText(text, { ranking:true }) : null;
    if (v) return { ...v, where: 'string', text };
  }
  return null;
}

function fairPrefix(values, max) {
  if (values.length <= max) return { values, complete: true };
  /* Keep the strongest half while reserving the other half for stratified tail
     samples. Rank 301+ can therefore seed a candidate without an unbounded xref
     expansion. */
  const head = Math.floor(max / 2);
  const out = values.slice(0, head);
  const tailSlots = max - head;
  const tailSize = values.length - head;
  const seen = new Set(out.map((x) => `${x.addr}:${x.text}`));
  for (let i = 0; i < tailSlots; i++) {
    const index = head + Math.min(tailSize - 1, Math.floor((i + 0.5) * tailSize / tailSlots));
    const item = values[index];
    const key = `${item.addr}:${item.text}`;
    if (!seen.has(key)) { seen.add(key); out.push(item); }
  }
  return { values: out, complete: false };
}

/**
 * Precompute shared ranking structures once before running the preset goals.
 * Callers should drop the returned reference after the goal loop completes.
 */
export function prepareRankContext(options = {}) {
  return runSteps(prepareRankContextSteps(options));
}

export function* prepareRankContextSteps({ strings = null, symbols = null, region = null, vendors = null, classOwners = null, program = null, stateKeys = null, fieldLabels = null, valueForms = null, autoWasm = false, request = null } = {}) {
  const { lo: regionLo, hi: regionHi } = computeRegionBounds(region);
  const normalizedClassOwners = autoWasm ? autoClassOwners(classOwners,parseClassOwnerAddr) : normalizeClassOwners(classOwners);
  const normalizedRenames = buildNormalizedRenames(symbols);

  if (autoWasm) return yield* prepareAutoRankSteps({
    dictionary:request?.dictionary ?? rankDictionary(), safeAddress:safeBigInt, strings, symbols, program, regionLo, regionHi, normalizedClassOwners,
    normalizedRenames, vendors, stateKeys, fieldLabels, valueForms, ...request,
  });

  // Scan each owner once. Allocate entry lists only for owners that hit.
  let presetOwnerBuckets = null;
  if (normalizedClassOwners) {
    presetOwnerBuckets = new Map();
    const unique = new Set();
    for (const entry of normalizedClassOwners.values()) {
      if (regionLo != null && (entry.addr < regionLo || entry.addr >= regionHi)) continue;
      if (entry.primaryOwner) unique.add(entry.primaryOwner);
      for (const owner of entry.sharedOwners) unique.add(owner);
    }
    const owners = Array.from(unique);
    visitPresetNames(owners, (i, hit) => {
      presetOwnerBuckets.set(owners[i], { ...hit, primaryEntries:[], sharedEntries:[] });
    });
    for (const entry of normalizedClassOwners.values()) {
      if (regionLo != null && (entry.addr < regionLo || entry.addr >= regionHi)) continue;
      if (entry.primaryOwner) presetOwnerBuckets.get(entry.primaryOwner)?.primaryEntries.push(entry);
      for (const owner of entry.sharedOwners) presetOwnerBuckets.get(owner)?.sharedEntries.push(entry);
    }
    for (const bucket of presetOwnerBuckets.values()) {
      if (bucket.primaryEntries.length > 1) {
        bucket.primaryEntries.sort((a, b) => compareAddr(a.addr, b.addr));
      }
    }
  }

  // Single-pass string pre-filter for preset goals
  const presetStrings = [];
  if (Array.isArray(strings) && strings.length > 0) {
    for (let start = 0; start < strings.length; start += 8192) {
      const rows = strings.slice(start, start + 8192);
      const texts = rows.map(s => s?.text);
      const masks = presetTextGoalMasks(texts, true);
      for (let i = 0; i < rows.length; i++) {
        const s = rows[i], text = texts[i];
        if (masks?.[i] === 0 || isExcludedText(text)) continue;
        if (masks && masks[i] !== 0xffffffff) {
          presetStrings.push({ s, norm:undefined, nonAscii:false, goalMask:masks[i], excluded:false });
          continue;
        }
        const nonAscii = NON_ASCII_RE.test(text);
        if (testDualMatcher(ALL_PRESET_GOALS_MATCHER, text, nonAscii)) {
          presetStrings.push({ s, norm:undefined, nonAscii, rawMatchedAll:true, excluded:false });
        } else if (ALL_PRESET_BOUNDARY_RE) {
          const norm = normalizeIdentifierBoundaries(text);
          if (norm !== text && ALL_PRESET_BOUNDARY_RE.test(norm)) {
            presetStrings.push({ s, norm, nonAscii, rawMatchedAll:false, excluded:false });
          }
        }
      }
    }
  }

  let presetSymbols = null;
  if (symbols && (symbols.symbolCount > 0 || (symbols.renames?.size > 0))) {
    presetSymbols = [];
    const seenRenameKeys = normalizedRenames ? new Set() : null;
    const symAddrs = symbols.addrs || [];
    const symNames = symbols.names || [];
    const names = [], addresses = [];
    const flush = () => {
      visitPresetNames(names, (i, hit) => {
        presetSymbols.push({ a:addresses[i], name:names[i], ...hit });
      });
      names.length = addresses.length = 0;
    };
    const pushIfPreset = (a, name) => {
      if (!name || typeof name !== 'string') return;
      names.push(name);
      addresses.push(a);
      if (names.length === 8192) flush();
    };
    for (let i = 0; i < symAddrs.length; i++) {
      const a = symAddrs[i];
      let name = symNames[i];
      if (normalizedRenames && normalizedRenames.has(a)) {
        seenRenameKeys.add(a);
        name = normalizedRenames.get(a).name;
      }
      if (regionLo != null && (a < regionLo || a >= regionHi)) continue;
      pushIfPreset(a, name);
    }
    if (normalizedRenames) {
      for (const [a, { name }] of normalizedRenames.entries()) {
        if (seenRenameKeys.has(a)) continue;
        if (regionLo != null && (a < regionLo || a >= regionHi)) continue;
        pushIfPreset(a, name);
      }
    }
    if (names.length) flush();
  }

  return {
    strings,
    symbols,
    region,
    regionLo,
    regionHi,
    vendors,
    classOwners,
    program,
    normalizedClassOwners,
    presetOwnerBuckets,
    normalizedRenames,
    presetStrings,
    presetSymbols,
    vendorCache: new Map(),
    strRefsCache: new Map(),
    rangeCache: new Map(),
    callCountCache: new Map(),
    statsCache: new Map(),
    boundedWindow: prepareBoundedIndexedBodyWindows(program, symbols),
    calleesCache: new Map(),
    callersCache: new Map(),
  };
}

const BODY_WINDOW_MAX_BYTES = 1024n;

function indexDeclaredOverlaps(symbols) {
  const starts = symbols?.funcs;
  if (!starts || !Number.isSafeInteger(starts.length)) return null;
  const overlapping = new Set();
  const topology = symbols.functionTopologyEnds;
  // A start-only index needs no overlap pass, regardless of its size.
  if (!symbols.funcEnds?.length && !topology?.size) return overlapping;
  if (starts.length > 1_000_000) return null;
  // Prefix maximum catches non-neighboring overlaps too, without an unbounded
  // backward function lookup for every call target in stripped binaries.
  let end = 0n;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (typeof start !== 'bigint' || start < 0n) return null;
    if (end > start) overlapping.add(start);
    const declared = symbols.funcEnds?.[i];
    const refined = topology?.size ? topology.get(start.toString()) : null;
    if (typeof declared === 'bigint' && declared > end) end = declared;
    if (typeof refined === 'bigint' && refined > end) end = refined;
  }
  return overlapping;
}

function executableBodyBounds(program) {
  const regions = program.regions;
  const exec = program.symbols?.functionRegions;
  if (!Array.isArray(regions) || regions.length > 64 || !Array.isArray(exec) || exec.length > 64) return [];
  return regions.flatMap((r) => {
    if (typeof r?.vmAddr !== 'bigint' || r.vmAddr < 0n ||
        typeof r?.size !== 'bigint' || r.size <= 0n) return [];
    const start = r.vmAddr, end = start + r.size;
    // Merged ProgramIndex regions omit the executable flag. Confirm the same
    // interval in the loader's executable symbol regions, not by address guess.
    const enclosing = exec.filter((x) => x.start < end && x.end > start);
    return [{ start, end, exec: r.exec !== false && enclosing.length === 1 &&
      enclosing[0].start === start && enclosing[0].end === end }];
  });
}

/**
 * Prepare a validator for weak, bounded body observations. The result's
 * `windowEnd` must never replace a declared function end or establish extent
 * or semantic ownership. Keep the validator within the current index revision.
 */
export function prepareBoundedIndexedBodyWindows(program, symbols, {maxBytes = BODY_WINDOW_MAX_BYTES, allowExact = false} = {}) {
  if (typeof maxBytes !== 'bigint' || maxBytes < 4n || maxBytes > 32768n) return () => null;
  if (!program || program.symbols !== symbols || typeof symbols?.nextFunctionStart !== 'function' ||
      typeof symbols?.isFunctionStart !== 'function') return () => null;
  const bounds = executableBodyBounds(program);
  const overlaps = bounds.some((r) => r.exec) ? indexDeclaredOverlaps(symbols) : null;
  if (!overlaps) return () => null;
  const gen = symbols.gen;
  return (start, existingRange) => {
    if (symbols.gen !== gen || typeof start !== 'bigint' || start < 0n || existingRange?.start !== start ||
        (!allowExact && existingRange.end != null) || !symbols.isFunctionStart(start) || overlaps.has(start)) return null;
    const exact = typeof existingRange.end === 'bigint';
    const next = symbols.nextFunctionStart(start);
    const boundary = exact ? existingRange.end : next;
    if (typeof boundary !== 'bigint' || boundary <= start || boundary - start > maxBytes ||
        (exact ? (next != null && next < boundary) : !symbols.isFunctionStart(boundary))) return null;
    // Include the boundary when checking region identity so the next executable
    // region (even if adjacent) can never supply a guessed end.
    const overlapping = bounds.filter((r) => r.start <= boundary && r.end > start);
    const region = overlapping[0];
    if (overlapping.length !== 1 || !region?.exec || region.start > start || region.end <= boundary) return null;
    return { start, windowEnd: boundary };
  };
}

// The automatic report ranks many goals against one prepared context.
export function rankAutoCandidatesSteps({ goal, sharedContext, limit = 40, cryptoConstants = null }) {
  return rankAutoGoalSteps(sharedContext, goal, limit, cryptoConstants, reasonKind);
}

/**
 * One typed request, matched and ranked by the engine alone. Returns the goal
 * whose names the later steps must match, bound to the same dictionary.
 */
export function* rankRequestSteps({ goal, limit = 40, cryptoConstants = null, shapes = null, operationCode = null, countdowns = null, fieldLabels = null, valueForms = null, ...input }) {
  const bound = autoQueryGoal(goal);
  const context = yield* prepareRankContextSteps({ ...input, autoWasm:true, request:{
    dictionary:rankQueryDictionary(bound), ids:[bound.id], typed:true, shapes, operationCode,
    countdowns:goal.expects?.countdown ? countdowns : null,
    operation:useOperationEvidence(bound) ? bound.query : null,
  }, fieldLabels:new Map([[bound.id, fieldLabels ?? []]]), valueForms:new Map([[bound.id, valueForms ?? []]]) });
  const ranked = yield* rankAutoGoalSteps(context, bound, limit, cryptoConstants, reasonKind);
  if ((bound.extraTerms?.length || 0) > QUERY_TERM_LIMIT) ranked.notes.push('query-terms-capped');
  return { goal:bound, ranked };
}

export function rankCandidates({ goal, strings, program, symbols, region, limit = 40, vendors = null, cryptoConstants = null, classOwners = null, sharedContext = null, shapes = null, operationCode = null, stateKeys = null, countdowns = null, fieldLabels = null, valueForms = null, autoWasm = false }) {
  if (autoWasm || sharedContext?.autoWasm) {
    const ctx = sharedContext?.autoWasm ? sharedContext : prepareRankContext({
      strings, symbols, program, region, vendors, classOwners, stateKeys, fieldLabels, valueForms, autoWasm:true,
    });
    return runSteps(rankAutoGoalSteps(ctx, goal, limit, cryptoConstants, reasonKind));
  }
  const notes = [], byAddr = new Map();
  if (!goal) return { candidates: [], matchedStrings: [], notes: ['no-goal'] };
  const resultLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const hasProgram = !!program;
  if (!hasProgram) notes.push('no-program-index');

  const ctx = sharedContext && typeof sharedContext === 'object' ? sharedContext : null;
  const goalBit = presetGoalBit(goal);
  const isExactPreset = goalBit !== 0;
  if (!isExactPreset) {
    // matchText caches the ASCII projection by array identity. A same-length
    // edit must bypass that older projection as well as the compiled masks.
    const preset = PRESET_GOAL_BY_ID.get(goal.id);
    if (preset && (goal.strong === preset.strong.rules || goal.weak === preset.weak.rules)) {
      goal = { ...goal,
        strong:goal.strong === preset.strong.rules ? goal.strong.slice() : goal.strong,
        weak:goal.weak === preset.weak.rules ? goal.weak.slice() : goal.weak,
      };
    }
  }
  const matcher = isExactPreset
    ? (PRESET_COMBINED_MATCHERS.get(goal.id) || null)
    : combinedMatcher(goal);
  const boundaryMatcher = isExactPreset
    ? (PRESET_BOUNDARY_MATCHERS.get(goal.id) || null)
    : null;

  const normalizedClassOwners = (ctx && ctx.classOwners === classOwners)
    ? ctx.normalizedClassOwners
    : normalizeClassOwners(classOwners);

  const normalizedRenames = (ctx && ctx.symbols === symbols)
    ? ctx.normalizedRenames
    : buildNormalizedRenames(symbols);

  const { isPeripheralOwner, isPeripheralSymbol, symbolRole } = purposeScope(goal);
  const restoresState = goal.persistenceDirection === 'input';
  const directionalWeight = (text) => restoresState
    ? restoreEvidenceWeight(goal, normalizeIdentifierBoundaries(text)) : 1;
  const directionalNameWeight = (name, normalized) => restoresState
    ? directionalWeight(normalized ?? normalizeCallableName(name) ?? name) : 1;
  const contextOnlyOwner = createContextOnlyOwnerCheck(goal);
  const ownerRoleWeight = (owner) => (isPeripheralOwner(owner) || contextOnlyOwner(owner) ? 0.4 : 1) * directionalWeight(owner);
  const vendorCache = (ctx && ctx.vendors === vendors) ? ctx.vendorCache : new Map();
  const getVendor = (name) => {
    let v = vendorCache.get(name);
    if (v === undefined) {
      v = vendorOfSymbol(name, vendors, { ranking:true }) || null;
      vendorCache.set(name, v);
    }
    return v;
  };

  const strRefsCache = (ctx && ctx.program === program) ? ctx.strRefsCache : null;
  const rangeCache = (ctx && ctx.program === program) ? ctx.rangeCache : null;
  const callCountCache = (ctx && ctx.program === program) ? ctx.callCountCache : null;
  const statsCache = (ctx && ctx.program === program) ? ctx.statsCache : null;
  const calleesCache = (ctx && ctx.program === program) ? ctx.calleesCache : null;
  const callersCache = (ctx && ctx.program === program) ? ctx.callersCache : null;

  const getFunctionRange = (addr) => {
    if (!rangeCache) return program.functionRange(addr);
    let r = rangeCache.get(addr);
    if (r === undefined) {
      r = program.functionRange(addr) || null;
      rangeCache.set(addr, r);
    }
    return r;
  };
  const getCallCount = (addr) => {
    if (!callCountCache) return program.callCountOf(addr);
    let n = callCountCache.get(addr);
    if (n === undefined) {
      n = program.callCountOf(addr);
      callCountCache.set(addr, n);
    }
    return n;
  };
  const getStats = (start, end) => {
    if (!statsCache) return program.statsOf(start, end);
    const key = `${start}:${end}`;
    let st = statsCache.get(key);
    if (st === undefined) {
      st = program.statsOf(start, end);
      statsCache.set(key, st);
    }
    return st;
  };
  const getCallees = (start, end) => {
    if (!calleesCache) return program.calleesOf(start, end, 40);
    const key = `${start}:${end}`;
    let list = calleesCache.get(key);
    if (list === undefined) {
      list = program.calleesOf(start, end, 40);
      calleesCache.set(key, list);
    }
    return list;
  };
  const getCallers = (addr) => {
    const query = (a) => program.callersOf(a, 40);
    if (!callersCache) return query(addr);
    let list = callersCache.get(addr);
    if (list === undefined) {
      list = query(addr);
      callersCache.set(addr, list);
    }
    return list;
  };

  const symbolNameAt = (addr) => {
    if (!symbols || addr == null) return null;
    if (normalizedRenames) {
      const a = typeof addr === 'bigint' ? addr : safeBigInt(addr);
      if (a != null) {
        const renamed = normalizedRenames.get(a);
        if (renamed && renamed.name) return renamed.name;
      }
    }
    return typeof symbols.nameAt === 'function' ? (symbols.nameAt(addr) || null) : null;
  };

  const candidate = (addr, site) => {
    if (addr == null) return null;
    const key = addr.toString();
    let c = byAddr.get(key);
    if (!c) {
      c = { addr, name: symbolNameAt(addr), score: 0, reasons: [], strings: [], stats: null, firstSite: site != null ? site : addr };
      if (normalizedClassOwners) {
        const a = typeof addr === 'bigint' ? addr : safeBigInt(addr);
        const ownerInfo = a != null ? normalizedClassOwners.get(a) : null;
        if (ownerInfo) {
          if (ownerInfo.primaryOwner) c.classOwner = ownerInfo.primaryOwner;
          if (ownerInfo.sharedOwners.length > 0) c.sharedOwners = ownerInfo.sharedOwners;
        }
      }
      byAddr.set(key, c);
    }
    return c;
  };
  const addReason = (c, code, points, detail) => {
    if (!c || !Number.isFinite(points) || points === 0) return;
    c.reasons.push({ code, points: Math.round(points), kind: reasonKind(code), detail: detail || null });
    c.score += points;
  };

  const CRYPTO_DECAY_WEIGHTS = [1, 0.5, 0.25];
  if (hasProgram && Array.isArray(cryptoConstants) && cryptoConstants.length > 0 && (goal.id === 'crypto' || goal.expects?.crypto)) {
    const seenCryptoIdsByCand = new Map();
    for (const hit of cryptoConstants.slice(0, 64)) {
      if (hit?.address == null) continue;
      const addr = safeBigInt(hit.address);
      if (addr == null) continue;
      const bytes = Number.isSafeInteger(hit.length) && hit.length > 0 ? hit.length : 16;
      const users = program.functionsReferencing(addr, BigInt(bytes));
      if (!users || !users.length) continue;
      const hitKey = hit.id != null ? String(hit.id) : `${addr}:${hit.name ?? ''}`;
      for (const u of users) {
        const c = candidate(u.addr != null ? u.addr : u.site, u.site);
        if (!c) continue;
        let seenCryptoIds = seenCryptoIdsByCand.get(c);
        if (!seenCryptoIds) {
          seenCryptoIds = new Set();
          seenCryptoIdsByCand.set(c, seenCryptoIds);
        }
        if (seenCryptoIds.has(hitKey)) continue;
        const nth = seenCryptoIds.size;
        seenCryptoIds.add(hitKey);
        const weight = nth < CRYPTO_DECAY_WEIGHTS.length ? CRYPTO_DECAY_WEIGHTS[nth] : 0;
        if (weight > 0) {
          addReason(c, REASON.CRYPTO_CONST, POINTS[REASON.CRYPTO_CONST] * weight, {
            algo: hit.id, name: hit.name, addr, site: u.site,
          });
        }
      }
    }
  }

  const operationEvidence = useOperationEvidence(goal);
  const adjustDiagnostic = (text, score) => (operationEvidence && ROUTINE_DIAGNOSTIC_RE.test(text.trim())
    ? Math.min(0.18, score) : score) * directionalWeight(text);
  let matchedStrings = [];
  const seenStrings = new Set();
  if (isExactPreset && ctx && ctx.strings === strings && Array.isArray(ctx.presetStrings)) {
    const list = ctx.presetStrings;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const s = item.s;
      const text = s.text;
      if (item.goalMask != null && goalBit) {
        if (!(item.goalMask & goalBit)) continue;
      } else if (matcher) {
        const nonAscii = item.nonAscii;
        if (!item.rawMatchedAll || !testDualMatcher(matcher, text, nonAscii)) {
          if (!boundaryMatcher) continue;
          if (item.norm === undefined) item.norm = normalizeIdentifierBoundaries(text);
          if (item.norm === text || !boundaryMatcher.test(item.norm)) continue;
        }
      }
      const dedupKey = `${s.addr}:${text}`;
      if (seenStrings.has(dedupKey)) continue;
      const m = matchText(goal, text, item);
      if (m) {
        seenStrings.add(dedupKey);
        if (item.diagFactor === undefined) item.diagFactor = computeDiagFactor(text);
        const diagFactor = adjustDiagnostic(text, item.diagFactor);
        matchedStrings.push({
          addr: s.addr,
          text,
          score: m.score,
          diagFactor,
          effectiveScore: m.score * diagFactor,
          byteLength: s.byteLength,
          term: m.term,
          region: s.region,
        });
      }
    }
  } else {
    for (const s of strings || []) {
      if (!s || typeof s.text !== 'string') continue;
      const text = s.text;
      const nonAscii = NON_ASCII_RE.test(text);
      let normText;
      if (matcher && !testDualMatcher(matcher, text, nonAscii)) {
        normText = normalizeIdentifierBoundaries(text);
        if (normText === text || !testDualMatcher(matcher, normText, nonAscii)) continue;
      }
      const dedupKey = `${s.addr}:${text}`;
      if (seenStrings.has(dedupKey)) continue;
      const m = normText !== undefined
        ? matchText(goal, text, { norm: normText, nonAscii, excluded: isExcludedText(text) })
        : matchText(goal, text, { nonAscii, excluded: isExcludedText(text) });
      if (m) {
        seenStrings.add(dedupKey);
        const diagFactor = adjustDiagnostic(text, computeDiagFactor(text));
        matchedStrings.push({
          addr: s.addr,
          text,
          score: m.score,
          diagFactor,
          effectiveScore: m.score * diagFactor,
          byteLength: s.byteLength,
          term: m.term,
          region: s.region,
        });
      }
    }
  }
  matchedStrings = rankCandidateBatch(matchedStrings, true) ?? matchedStrings.sort((a, b) => (
    b.effectiveScore - a.effectiveScore
    || b.diagFactor - a.diagFactor
    || a.text.length - b.text.length
    || compareAddr(a.addr, b.addr)
  ));
  const STRING_EXPANSION_BUDGET = 1200;
  const selectedStrings = hasProgram
    ? fairPrefix(matchedStrings, STRING_EXPANSION_BUDGET)
    : { values: [], complete: true };
  if (!selectedStrings.complete) notes.push(`string-matches-sampled:${selectedStrings.values.length}/${matchedStrings.length}`);
  const votedTexts = new Map();
  let referenced = 0;
  for (const ms of selectedStrings.values) {
    if (!hasProgram) break;
    const bytes = Number.isSafeInteger(ms.byteLength) && ms.byteLength > 0
      ? ms.byteLength
      : utf8ByteLength(ms.text);
    const span = BigInt(Math.max(1, Math.min(bytes, 256)));
    let users;
    if (strRefsCache) {
      const refKey = `${ms.addr}:${span}`;
      users = strRefsCache.get(refKey);
      if (users === undefined) {
        users = program.functionsReferencing(ms.addr, span, 60, true);
        strRefsCache.set(refKey, users);
      }
    } else {
      users = program.functionsReferencing(ms.addr, span, 60, true);
    }
    if (users.length) referenced++;
    for (const u of users) {
      const c = candidate(u.addr != null ? u.addr : u.site, u.site);
      if (!c) continue;
      // REG-DISTINCT-LABELS (tests/rank-hygiene-comprehensive.test.mjs):
      // Three copies of one label used all three slots. Keep every site,
      // but apply decay to distinct texts per function, in relevance order.
      let labels = votedTexts.get(c);
      if (!labels) { labels = new Set(); votedTexts.set(c, labels); }
      const factor = labels.size >= 3 || labels.has(ms.text) ? 0
        : labels.size === 0 ? 1 : labels.size === 1 ? 0.6 : 0.35;
      if (factor > 0) labels.add(ms.text);
      const sites = Array.isArray(u.sites) ? u.sites.slice() : null;
      c.strings.push({
        addr: ms.addr, text: ms.text, site: u.site, kind: u.kind, users: users.length,
        score: ms.score, complete: users.complete !== false,
        ...(sites ? { sites, siteCount:u.count, sitesComplete:users.complete === true && sites.length === u.count } : {}),
      });
      if (factor > 0) addReason(c, REASON.STRING_REF, POINTS[REASON.STRING_REF] * ms.effectiveScore * factor, {
        text: ms.text, addr: ms.addr, site: u.site, term: ms.term, refKind: u.kind,
        users: users.length, complete: users.complete !== false,
      });
    }
  }
  if (hasProgram && matchedStrings.length && !referenced) notes.push('strings-unreferenced');

  const { lo, hi } = (ctx && ctx.region === region)
    ? { lo: ctx.regionLo, hi: ctx.regionHi }
    : computeRegionBounds(region);

  if (goal.id === 'network') {
    for (const { caller, detail } of networkCallers(symbols, program, lo, hi, false)) {
      addReason(candidate(caller, detail.site), REASON.CALLEE_NAME, 40, detail);
    }
  }

  /* Preserve latest-main behaviour: collect all name matches, sort by match
     quality, then cap. An address-order first-400 cap is biased. */
  if (symbols && (symbols.symbolCount > 0 || (symbols.renames?.size > 0))) {
    const resolveCandAddr = (a) => {
      if (!symbols.functionCount) return a;
      if (typeof symbols.functionStartAt === 'function') {
        const start = symbols.functionStartAt(a);
        return start != null ? start : a;
      }
      if (typeof symbols.isFunctionStart === 'function') {
        const start = symbols.isFunctionStart(a) ? a : null;
        return start != null ? start : a;
      }
      return a;
    };
    const goalAction = goal.query?.action || goal.action || null;
    const wantsMutation = !!(
      (goal.expects && goal.expects.store)
      || goalAction === 'increase'
      || goalAction === 'decrease'
      || goalAction === 'set'
    );
    const compareNameMatch = (a, b) => (
      (a.vendorConflict ? 1 : 0) - (b.vendorConflict ? 1 : 0)
      || (a.isVendor ? 1 : 0) - (b.isVendor ? 1 : 0)
      || b.effScore - a.effScore
      || b.roleRank - a.roleRank
      || b.mutatorRank - a.mutatorRank
      || a.leafLen - b.leafLen
      || a.name.length - b.name.length
      || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      || compareAddr(a.candAddr, b.candAddr)
      || compareAddr(a.a, b.a)
    );
    const bestByCand = new Map();
    const pendingNames = [];
    let orderedBatch = false;
    const flushNames = () => {
      const ordered = rankNameBatch(pendingNames, wantsMutation);
      orderedBatch = !!ordered && bestByCand.size === 0;
      if (!ordered) {
        for (const row of pendingNames) {
          const roleWeight = row.isStub ? 0.2 : row.role === 'value' ? 1.6 : row.role === 'non-value' ? 0.4 : 1;
          row.roleMult = row.vendorConflict ? Math.min(roleWeight, 1) : roleWeight;
          row.mutatorMult = wantsMutation && row.role !== 'non-value' && !row.vendorConflict
            ? (row.mutatorRank === 2 ? 1.15 : row.mutatorRank === 0 ? 0.95 : 1) : 1;
          row.effScore = row.m.score * row.roleMult * row.mutatorMult * row.directionMult;
        }
      }
      for (const row of ordered || pendingNames) {
        const prev = bestByCand.get(row.candKey);
        if (!prev || compareNameMatch(row, prev) < 0) bestByCand.set(row.candKey, row);
      }
      pendingNames.length = 0;
    };
    const considerSymbol = (a, name, precomputedNorm = undefined, skipMatcher = false) => {
      if (!name || typeof name !== 'string') return;
      let normName = precomputedNorm;
      if (!skipMatcher && matcher) {
        const nonAscii = NON_ASCII_RE.test(name);
        if (!testDualMatcher(matcher, name, nonAscii)) {
          if (normName === undefined) normName = normalizeCallableName(name);
          if (!normName || !testDualMatcher(matcher, normName, nonAscii)) return;
        }
      }
      const m = matchName(goal, name, normName);
      if (!m) return;
      const isStub = STUB_LIBC_RE.test(name) || STUB_RUNTIME_RE.test(name) || STUB_SWIFT_META_RE.test(name);
      const role = isStub ? 'non-value' : symbolRole(name);
      const roleRank = isStub ? 0 : (role === 'value' ? 2 : role === 'neutral' ? 1 : 0);
      const mutInfo = symbolMutationKind(name);
      const mutatorRank = mutInfo.kind === 'mutator' ? 2 : mutInfo.kind === 'const-getter' ? 0 : 1;
      const v = getVendor(name);
      const isVendor = !!v;
      const vendorConflict = !!(v && vendorConflicts(goal.id, v, goal.text));
      const directionMult = directionalNameWeight(name, normName);
      const leafLen = mutInfo.leafLen || name.length;
      const candAddr = resolveCandAddr(a);
      pendingNames.push({
        a, candAddr, candKey:candAddr.toString(), name, m, role, roleRank, mutatorRank,
        isStub, directionMult, isVendor, vendorConflict, leafLen,
      });
      if (pendingNames.length === 8192) flushNames();
    };

    if (isExactPreset && ctx && ctx.symbols === symbols && ctx.regionLo === lo && ctx.regionHi === hi && Array.isArray(ctx.presetSymbols)) {
      const syms = ctx.presetSymbols;
      for (let i = 0; i < syms.length; i++) {
        const item = syms[i];
        if (item.goalMask != null && goalBit) {
          if (!(item.goalMask & goalBit)) continue;
        } else if (matcher) {
          const nonAscii = item.nonAscii;
          if (!item.rawMatchedAll || !testDualMatcher(matcher, item.name, nonAscii)) {
            if (item.normName === undefined) item.normName = normalizeCallableName(item.name);
            if (!item.normName || !testDualMatcher(matcher, item.normName, nonAscii)) continue;
          }
        }
        considerSymbol(item.a, item.name, item.normName, true);
      }
    } else {
      const seenRenameKeys = normalizedRenames ? new Set() : null;
      const symAddrs = symbols.addrs || [];
      const symNames = symbols.names || [];
      for (let i = 0; i < symAddrs.length; i++) {
        const a = symAddrs[i];
        let name = symNames[i];
        if (normalizedRenames && normalizedRenames.has(a)) {
          seenRenameKeys.add(a);
          name = normalizedRenames.get(a).name;
        }
        if (lo != null && (a < lo || a >= hi)) continue;
        considerSymbol(a, name);
      }
      if (normalizedRenames) {
        for (const [a, { name }] of normalizedRenames.entries()) {
          if (seenRenameKeys.has(a)) continue;
          if (lo != null && (a < lo || a >= hi)) continue;
          considerSymbol(a, name);
        }
      }
    }

    if (pendingNames.length) flushNames();
    const matches = Array.from(bestByCand.values());
    if (!orderedBatch) matches.sort(compareNameMatch);
    const kept = [];
    let newMatchCount = 0;
    let capped = false;
    for (const entry of matches) {
      if (byAddr.has(entry.candKey)) {
        kept.push(entry);
      } else if (newMatchCount < 400) {
        kept.push(entry);
        newMatchCount++;
      } else {
        capped = true;
      }
    }
    if (capped) notes.push('name-matches-capped');
    for (const { candAddr, a, name, m, role, roleMult, mutatorMult, directionMult } of kept) {
      const c = candidate(candAddr, a);
      if (!c) continue;
      c.name = c.name || name;
      const hadStringRef = c.reasons.some((r) => r.code === REASON.STRING_REF);
      if (hadStringRef) {
        for (const r of c.reasons) {
          if (r.code !== REASON.STRING_REF || !(r.points > 0)) continue;
          const reduced = Math.round(r.points * 0.5);
          c.score -= (r.points - reduced);
          r.points = reduced;
        }
      }
      addReason(c, REASON.NAME, POINTS[REASON.NAME] * m.score * roleMult * mutatorMult * directionMult, { name, term: m.term, role });
    }
  }

  if (normalizedClassOwners) {
    const usePresetOwnerBuckets = !!(
      isExactPreset
      && ctx
      && ctx.classOwners === classOwners
      && ctx.regionLo === lo
      && ctx.regionHi === hi
      && ctx.presetOwnerBuckets instanceof Map
    );

    let ownerCapped = false;
    const keptOwnerMatches = [];
    if (usePresetOwnerBuckets) {
      const matchedClassMap = new Map();
      const primaryGroups = [];
      for (const [owner, bucket] of ctx.presetOwnerBuckets) {
        if (bucket.goalMask != null && goalBit) {
          if (!(bucket.goalMask & goalBit)) continue;
        } else if (matcher) {
          const nonAscii = bucket.nonAscii;
          if (!bucket.rawMatchedAll || !testDualMatcher(matcher, owner, nonAscii)) {
            if (bucket.normName === undefined) bucket.normName = normalizeCallableName(owner);
            if (!bucket.normName || !testDualMatcher(matcher, bucket.normName, nonAscii)) continue;
          }
        }
        if (bucket.normName === undefined) bucket.normName = normalizeCallableName(owner);
        const m = matchName(goal, owner, bucket.normName);
        if (!m) continue;
        const v = getVendor(owner);
        const isVendor = !!v;
        const vendorConflict = !!(v && vendorConflicts(goal.id, v, goal.text));
        const roleMult = ownerRoleWeight(owner);
        const hit = { owner, m, vendor: v, isVendor, vendorConflict, effScore: m.score * roleMult, bucket };
        matchedClassMap.set(owner, hit);
        if (bucket.primaryEntries.length > 0) primaryGroups.push(hit);
      }

      if (matchedClassMap.size > 0) {
        const evalSharedEntry = (entry) => {
          let primaryVendorConflict = false;
          if (entry.primaryOwner) {
            const pv = getVendor(entry.primaryOwner);
            primaryVendorConflict = !!(pv && vendorConflicts(goal.id, pv, goal.text));
          }
          if (primaryVendorConflict) return null;
          let bestMatch = null;
          const shared = entry.sharedOwners;
          for (let i = 0; i < shared.length; i++) {
            const owner = shared[i];
            const ev = matchedClassMap.get(owner);
            if (!ev) continue;
            // If primaryOwner is present, do not boost via a vendor-conflicting sharedOwner.
            if (entry.primaryOwner && ev.vendorConflict) continue;
            const effScore = ev.effScore * 0.75;
            if (
              !bestMatch
              || (ev.vendorConflict ? 1 : 0) < (bestMatch.vendorConflict ? 1 : 0)
              || ((ev.vendorConflict === bestMatch.vendorConflict) && (
                effScore > bestMatch.effScore
                || (effScore === bestMatch.effScore && owner < bestMatch.owner)
              ))
            ) {
              bestMatch = {
                key: entry.addr.toString(),
                entry,
                owner,
                m: ev.m,
                matchKind: 'shared',
                effScore,
                isVendor: ev.isVendor,
                vendorConflict: ev.vendorConflict,
              };
            }
          }
          return bestMatch;
        };

        let sharedTouched = null;
        for (const hit of matchedClassMap.values()) {
          const se = hit.bucket.sharedEntries;
          if (se.length > 0) {
            if (!sharedTouched) sharedTouched = new Set();
            for (let i = 0; i < se.length; i++) {
              const entry = se[i];
              if (entry.primaryOwner && matchedClassMap.has(entry.primaryOwner)) continue;
              sharedTouched.add(entry);
            }
          }
        }

        const sharedMatches = [];
        if (sharedTouched && sharedTouched.size > 0) {
          for (const entry of sharedTouched) {
            const bm = evalSharedEntry(entry);
            if (bm) sharedMatches.push(bm);
          }
          if (sharedMatches.length > 1) {
            sharedMatches.sort((a, b) => (
              (a.vendorConflict ? 1 : 0) - (b.vendorConflict ? 1 : 0)
              || (a.isVendor ? 1 : 0) - (b.isVendor ? 1 : 0)
              || b.effScore - a.effScore
              || a.owner.length - b.owner.length
              || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0)
              || compareAddr(a.entry.addr, b.entry.addr)
            ));
          }
        }

        if (primaryGroups.length > 1) {
          primaryGroups.sort((a, b) => (
            (a.vendorConflict ? 1 : 0) - (b.vendorConflict ? 1 : 0)
            || (a.isVendor ? 1 : 0) - (b.isVendor ? 1 : 0)
            || b.effScore - a.effScore
            || a.owner.length - b.owner.length
            || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0)
          ));
        }

        const primaryBeforeShared = (pg, sm) => {
          const vcDiff = (pg.vendorConflict ? 1 : 0) - (sm.vendorConflict ? 1 : 0);
          if (vcDiff !== 0) return vcDiff < 0;
          const ivDiff = (pg.isVendor ? 1 : 0) - (sm.isVendor ? 1 : 0);
          if (ivDiff !== 0) return ivDiff < 0;
          const scDiff = sm.effScore - pg.effScore;
          if (scDiff !== 0) return scDiff < 0;
          return true; // matchKind: 'primary' (0) < 'shared' (1)
        };

        let pi = 0;
        let peIdx = 0;
        let si = 0;
        let newOwnerMatchCount = 0;
        const existingMatched = byAddr.size > 0 ? new Set() : null;

        while (newOwnerMatchCount < 400 && (pi < primaryGroups.length || si < sharedMatches.length)) {
          const hasP = pi < primaryGroups.length;
          const hasS = si < sharedMatches.length;
          let takePrimary;
          if (hasP && hasS) {
            takePrimary = primaryBeforeShared(primaryGroups[pi], sharedMatches[si]);
          } else {
            takePrimary = hasP;
          }
          if (takePrimary) {
            const pg = primaryGroups[pi];
            const pe = pg.bucket.primaryEntries;
            const entry = pe[peIdx++];
            if (peIdx >= pe.length) { pi++; peIdx = 0; }
            const key = entry.addr.toString();
            const match = {
              key,
              entry,
              owner: pg.owner,
              m: pg.m,
              matchKind: 'primary',
              effScore: pg.effScore,
              isVendor: pg.isVendor,
              vendorConflict: pg.vendorConflict,
            };
            if (existingMatched && byAddr.has(key)) {
              keptOwnerMatches.push(match);
              existingMatched.add(key);
            } else {
              keptOwnerMatches.push(match);
              newOwnerMatchCount++;
            }
          } else {
            const match = sharedMatches[si++];
            if (existingMatched && byAddr.has(match.key)) {
              keptOwnerMatches.push(match);
              existingMatched.add(match.key);
            } else {
              keptOwnerMatches.push(match);
              newOwnerMatchCount++;
            }
          }
        }

        // After hitting the 400 new-candidate cap, resolve any remaining existing
        // candidates via O(|byAddr|) lookup instead of expanding/sorting thousands
        // of capped primaryEntries.
        if (pi < primaryGroups.length || si < sharedMatches.length) {
          let remainingTotal = sharedMatches.length - si;
          if (pi < primaryGroups.length) {
            remainingTotal += primaryGroups[pi].bucket.primaryEntries.length - peIdx;
            for (let k = pi + 1; k < primaryGroups.length; k++) {
              remainingTotal += primaryGroups[k].bucket.primaryEntries.length;
            }
          }
          let extraExisting = 0;
          if (existingMatched) {
            for (const [key, c] of byAddr.entries()) {
              if (existingMatched.has(key)) continue;
              const a = typeof c.addr === 'bigint' ? c.addr : safeBigInt(c.addr);
              if (a == null) continue;
              const entry = normalizedClassOwners.get(a);
              if (!entry) continue;
              if (lo != null && (entry.addr < lo || entry.addr >= hi)) continue;
              if (entry.primaryOwner) {
                const hit = matchedClassMap.get(entry.primaryOwner);
                if (hit) {
                  keptOwnerMatches.push({
                    key,
                    entry,
                    owner: hit.owner,
                    m: hit.m,
                    matchKind: 'primary',
                    effScore: hit.effScore,
                    isVendor: hit.isVendor,
                    vendorConflict: hit.vendorConflict,
                  });
                  extraExisting++;
                  continue;
                }
              }
              if (entry.sharedOwners.length > 0) {
                const bm = evalSharedEntry(entry);
                if (bm) {
                  keptOwnerMatches.push(bm);
                  extraExisting++;
                }
              }
            }
          }
          if (remainingTotal > extraExisting) ownerCapped = true;
        }
      }
    } else {
      const ownerEvalCache = new Map();
      const evalOwnerCached = (owner) => {
        let cached = ownerEvalCache.get(owner);
        if (cached !== undefined) return cached;
        const normOwner = normalizeCallableName(owner);
        const nonAscii = NON_ASCII_RE.test(owner);
        if (matcher && !testDualMatcher(matcher, owner, nonAscii) && !(normOwner && testDualMatcher(matcher, normOwner, nonAscii))) {
          ownerEvalCache.set(owner, null);
          return null;
        }
        const m = matchName(goal, owner, normOwner);
        if (!m) {
          ownerEvalCache.set(owner, null);
          return null;
        }
        const v = getVendor(owner);
        const isVendor = !!v;
        const vendorConflict = !!(v && vendorConflicts(goal.id, v, goal.text));
        const roleMult = ownerRoleWeight(owner);
        cached = { m, isVendor, vendorConflict, effScore: m.score * roleMult };
        ownerEvalCache.set(owner, cached);
        return cached;
      };

      const ownerMatches = [];
      for (const entry of normalizedClassOwners.values()) {
        if (lo != null && (entry.addr < lo || entry.addr >= hi)) continue;
        let bestMatch = null;
        if (entry.primaryOwner) {
          const ev = evalOwnerCached(entry.primaryOwner);
          if (ev) {
            bestMatch = {
              key: entry.addr.toString(),
              entry,
              owner: entry.primaryOwner,
              m: ev.m,
              matchKind: 'primary',
              effScore: ev.effScore,
              isVendor: ev.isVendor,
              vendorConflict: ev.vendorConflict,
            };
          }
        }
        if (!bestMatch && entry.sharedOwners.length > 0) {
          let primaryVendorConflict = false;
          if (entry.primaryOwner) {
            const pv = getVendor(entry.primaryOwner);
            primaryVendorConflict = !!(pv && vendorConflicts(goal.id, pv, goal.text));
          }
          if (!primaryVendorConflict) {
            const shared = entry.sharedOwners;
            for (let i = 0; i < shared.length; i++) {
              const owner = shared[i];
              const ev = evalOwnerCached(owner);
              if (!ev) continue;
              // If primaryOwner is present, do not boost via a vendor-conflicting sharedOwner.
              if (entry.primaryOwner && ev.vendorConflict) continue;
              const effScore = ev.effScore * 0.75;
              if (
                !bestMatch
                || (ev.vendorConflict ? 1 : 0) < (bestMatch.vendorConflict ? 1 : 0)
                || ((ev.vendorConflict === bestMatch.vendorConflict) && (
                  effScore > bestMatch.effScore
                  || (effScore === bestMatch.effScore && owner < bestMatch.owner)
                ))
              ) {
                bestMatch = {
                  key: entry.addr.toString(),
                  entry,
                  owner,
                  m: ev.m,
                  matchKind: 'shared',
                  effScore,
                  isVendor: ev.isVendor,
                  vendorConflict: ev.vendorConflict,
                };
              }
            }
          }
        }
        if (bestMatch) ownerMatches.push(bestMatch);
      }

      ownerMatches.sort((a, b) => (
        (a.vendorConflict ? 1 : 0) - (b.vendorConflict ? 1 : 0)
        || (a.isVendor ? 1 : 0) - (b.isVendor ? 1 : 0)
        || b.effScore - a.effScore
        || (a.matchKind === 'primary' ? 0 : 1) - (b.matchKind === 'primary' ? 0 : 1)
        || a.owner.length - b.owner.length
        || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0)
        || compareAddr(a.entry.addr, b.entry.addr)
      ));

      let newOwnerMatchCount = 0;
      for (const match of ownerMatches) {
        if (byAddr.has(match.key)) {
          keptOwnerMatches.push(match);
        } else if (newOwnerMatchCount < 400) {
          keptOwnerMatches.push(match);
          newOwnerMatchCount++;
        } else {
          ownerCapped = true;
        }
      }
    }
    if (ownerCapped) notes.push('class-owner-matches-capped');
    for (const match of keptOwnerMatches) {
      const { entry, owner, m, matchKind, effScore } = match;
      const c = candidate(entry.addr, entry.addr);
      if (!c) continue;
      if (entry.primaryOwner && !c.classOwner) c.classOwner = entry.primaryOwner;
      if (entry.sharedOwners.length > 0 && !c.sharedOwners) c.sharedOwners = entry.sharedOwners;
      addReason(c, REASON.CLASS_OWNER, POINTS[REASON.CLASS_OWNER] * effScore, {
        owner,
        name: owner,
        primaryOwner: entry.primaryOwner,
        sharedOwners: entry.sharedOwners,
        slotIndex: entry.slotIndex,
        isShared: entry.isShared,
        term: m.term,
        matchKind,
      });
    }
  }

  const vendorChecked = new Set();
  const applyVendorPenalty = (c) => {
    const key = c.addr.toString();
    if (vendorChecked.has(key)) return;
    vendorChecked.add(key);
    const vendor = vendorOfCandidate(c, getVendor);
    if (!vendor) return;
    c.vendor = vendor;
    if (vendorYields(goal.id, vendor, goal.text)) {
      // A library that may still be the answer keeps a quarter of its points, so
      // that it is listed when the application has nothing (auto_rank_score.cpp).
      const penalty = vendor.confidence === 'low' ? POINTS[REASON.VENDOR] * 0.45
        : vendorConflicts(goal.id, vendor, goal.text) ? POINTS[REASON.VENDOR]
          : Math.max(POINTS[REASON.VENDOR], -0.75 * Math.max(0, c.score));
      addReason(c, REASON.VENDOR, penalty, {
        vendor: vendor.vendor, kind: vendor.kind, where: vendor.where,
        name: vendor.name || null, text: vendor.text || null,
      });
    }
  };
  for (const c of byAddr.values()) applyVendorPenalty(c);

  const isStubSymbol = (name) => !!name && (STUB_LIBC_RE.test(name) || STUB_RUNTIME_RE.test(name) || STUB_SWIFT_META_RE.test(name));
  const taintedName = (name, addr = null) => {
    if (name) {
      const v = getVendor(name);
      if (v && vendorConflicts(goal.id, v, goal.text)) return true;
    }
    if (normalizedClassOwners && addr != null) {
      const a = typeof addr === 'bigint' ? addr : safeBigInt(addr);
      const ownerInfo = a != null ? normalizedClassOwners.get(a) : null;
      if (ownerInfo) {
        const ov = vendorOfClassOwners(ownerInfo.primaryOwner, ownerInfo.sharedOwners, getVendor);
        if (ov && vendorConflicts(goal.id, ov, goal.text)) return true;
      }
    }
    return false;
  };
  const hasPeripheralScope = (c) => isPeripheralOwner(c.classOwner) || isPeripheralSymbol(c.name);
  const peripheral = (c) => {
    if (hasPeripheralScope(c)) return true;
    if (c.reasons.some((r) => r.code === REASON.NAME && r.detail?.role === 'non-value')) return true;
    return !!(c.name && (symbolRole(c.name) === 'non-value' || isStubSymbol(c.name)));
  };
  const tainted = (c) => {
    if (!c) return false;
    const v = vendorChecked.has(c.addr.toString()) ? (c.vendor || null) : vendorOfCandidate(c, getVendor);
    return !!v && vendorConflicts(goal.id, v, goal.text);
  };
  if (hasProgram) {
    const seeds = orderCandidates(Array.from(byAddr.values())).slice(0, 40);
    const baseScores = new Map(seeds.map((s) => [s, s.score]));
    for (const seed of seeds) {
      const seedBaseScore = baseScores.get(seed);
      const seedTainted = tainted(seed);
      const seedWeight = hasPeripheralScope(seed) ? 0.25 : 1;
      if (seedTainted) continue;
      let calleeNameHits = 0;
      let callerNameHits = 0;
      const range = getFunctionRange(seed.addr);
      /* Unknown end means "unknown body", never "from here to EOF". Callee
         evidence is valid only for an exact, bounded containing function. */
      if (range && range.start === seed.addr && range.end != null) {
        for (const callee of getCallees(range.start, range.end)) {
          if (callee.addr == null || callee.addr === seed.addr) continue;
          const name = symbolNameAt(callee.addr);
          const existingCallee = byAddr.get(callee.addr.toString());
          const calleeTainted = existingCallee ? tainted(existingCallee) : taintedName(name, callee.addr);
          const calleeWeight = (existingCallee ? hasPeripheralScope(existingCallee) : isPeripheralSymbol(name)) ? 0.25 : 1;
          const m = name && !calleeTainted ? matchName(goal, name) : null;
          if (m) {
            const factor = calleeNameHits === 0 ? 1 : calleeNameHits === 1 ? 0.6 : calleeNameHits === 2 ? 0.35 : 0;
            calleeNameHits++;
            if (factor > 0) addReason(seed, REASON.CALLEE_NAME, POINTS[REASON.CALLEE_NAME] * m.score * factor * calleeWeight * seedWeight * directionalNameWeight(name), { name, addr: callee.addr, site: callee.site });
          }
          if (seedBaseScore >= 9) {
            const c = candidate(callee.addr, callee.site);
            if (c && c !== seed && !c.reasons.some((r) => r.code === REASON.CALLED_BY_MATCH)) {
              const scale = seedBaseScore >= 20 ? 1 : Math.max(0.45, seedBaseScore / 20);
              addReason(c, REASON.CALLED_BY_MATCH, POINTS[REASON.CALLED_BY_MATCH] * scale * seedWeight * calleeWeight, { from: seed.addr, fromName: seed.name, site: callee.site });
            }
          }
        }
      } else notes.push('callee-range-unknown:' + seed.addr.toString());

      for (const caller of getCallers(seed.addr)) {
        if (caller.addr == null || caller.addr === seed.addr) continue;
        const name = symbolNameAt(caller.addr);
        const existingCaller = byAddr.get(caller.addr.toString());
        const callerTainted = existingCaller ? tainted(existingCaller) : taintedName(name, caller.addr);
        const callerWeight = (existingCaller ? hasPeripheralScope(existingCaller) : isPeripheralSymbol(name)) ? 0.25 : 1;
        const m = name && !callerTainted ? matchName(goal, name) : null;
        if (m) {
          const factor = callerNameHits === 0 ? 1 : callerNameHits === 1 ? 0.6 : callerNameHits === 2 ? 0.35 : 0;
          callerNameHits++;
          if (factor > 0) addReason(seed, REASON.CALLER_NAME, POINTS[REASON.CALLER_NAME] * m.score * factor * callerWeight * seedWeight * directionalNameWeight(name), { name, addr: caller.addr, site: caller.site });
        }
        if (seedBaseScore >= 9) {
          const c = candidate(caller.addr, caller.site);
          if (c && c !== seed && !c.reasons.some((r) => r.code === REASON.CALLS_MATCH)) {
            const scale = seedBaseScore >= 20 ? 1 : Math.max(0.45, seedBaseScore / 20);
            addReason(c, REASON.CALLS_MATCH, POINTS[REASON.CALLS_MATCH] * scale * seedWeight * callerWeight, { to: seed.addr, toName: seed.name, site: caller.site });
          }
        }
      }
    }
  }

  // REG-STATE-KEY-SEEDS: after the seeds were chosen, as auto_rank_score.cpp does.
  addStateEvidence({ goal, stateKeys, countdowns, fieldLabels, valueForms, region: { lo, hi }, candidate, byAddr, addReason });
  for (const c of byAddr.values()) {
    if (!c.vendor) vendorChecked.delete(c.addr.toString());
    applyVendorPenalty(c);
  }

  const expects = goal.expects || {};
  const calculateBody = operationEvidence && goal.query.action === 'calculate';
  const updateBody = operationEvidence && !!operationCode && ['set','update'].includes(goal.query.action);
  const bodyWindowFor = calculateBody || updateBody ? prepareBoundedIndexedBodyWindows(program, symbols) : null;
  let approximateScans = 0;
  const bodyCandidates = bodyWindowFor ? orderCandidates([...byAddr.values()]) : byAddr.values();
  for (const c of bodyCandidates) {
    if (!hasProgram) break;
    if (c.score <= 10 && c.vendor && vendorConflicts(goal.id, c.vendor, goal.text)) continue;
    const isLowVendor = c.vendor?.confidence === 'low';
    const isTaintedBody = tainted(c) || isStubSymbol(c.name);
    const shapeWeight = (peripheral(c) ? 0.25 : 1) * (isTaintedBody && !isLowVendor ? 0.5 : 1);
    const called = getCallCount(c.addr);
    if (called >= 3) {
      const isConstGetter = !!(c.name && symbolMutationKind(c.name).kind === 'const-getter');
      const hasStrong = (c.strings || []).some((s) => s.score >= 0.8) || c.reasons.some((r) => (r.code === REASON.NAME || r.code === REASON.CLASS_OWNER) && r.points >= 18);
      const popPoints = shapeWeight * ((isConstGetter || !hasStrong) ? POINTS[REASON.POPULAR] * 0.4 : POINTS[REASON.POPULAR]);
      addReason(c, REASON.POPULAR, popPoints, { n: called, complete: !program.callsCapped });
    }
    c.calledCount = called;
    const range = getFunctionRange(c.addr);
    if (!range || range.start !== c.addr) continue;
    if (range.end == null) {
      // An indexed prefix is weaker than a known function extent. Require
      // independent semantic context, complete coverage, and multiple types
      // of computation. Never award incidental stores, set extent on the
      // candidate, or let bounded stats certify the requested computation.
      if (!bodyWindowFor || approximateScans >= 512 || peripheral(c) ||
          !c.reasons.some(r => (r.code === REASON.CLASS_OWNER || r.code === REASON.NAME) && r.points >= POINTS[REASON.CLASS_OWNER])) continue;
      const window = bodyWindowFor(c.addr, range);
      if (!window) continue;
      approximateScans++;
      const stats = getStats(window.start, window.windowEnd);
      if (calculateBody && stats.covered && stats.ret > 0 && ((stats.fmul > 0 && stats.farith > 0) || (stats.mul > 0 && stats.div > 0))) {
        addReason(c, REASON.PARTIAL_NUMERIC, POINTS[REASON.NUMERIC], { mul:stats.mul, div:stats.div, fmul:stats.fmul, farith:stats.farith, complete:false });
      }
      if (updateBody && stats.covered && stats.indcall >= 3 &&
          boundedVirtualUpdate({ ...operationCode, ...window })) {
        addReason(c, REASON.VIRTUAL_UPDATE, POINTS[REASON.NUMERIC], { purposeVerified:false, complete:false });
      }
      continue;
    }
    const stats = getStats(range.start, range.end);
    c.stats = stats; c.range = range;
    if (!stats.total) continue;
    // Preserve observations but do not let a formatter's/local SDK bookkeeping
    // writes corroborate that it updates the requested domain value.
    if (expects.numeric && stats.numeric > 0) addReason(c, REASON.NUMERIC, shapeWeight * Math.min(POINTS[REASON.NUMERIC], 4 * stats.numeric), { mul: stats.mul, div: stats.div, fmul: stats.fmul, farith: stats.farith, complete: stats.covered !== false });
    if (expects.store && stats.store > 0) addReason(c, REASON.STORE, shapeWeight * POINTS[REASON.STORE], { n: stats.store, complete: stats.covered !== false });
    if (expects.compare && stats.cmp > 0) addReason(c, REASON.COMPARE, shapeWeight * POINTS[REASON.COMPARE], { n: stats.cmp, complete: stats.covered !== false });
    if (stats.total > 1500) addReason(c, REASON.SIZE_PENALTY, POINTS[REASON.SIZE_PENALTY], { n: stats.total, complete: stats.covered !== false });
  }

  // Statistical RMW shape is a weak lead, not proof of the requested value.
  // Run after graph expansion and body bonuses so shape-only rows cannot seed
  // more rows or amplify their own score with generic arithmetic/writes.
  let leadSampling = null;
  if (hasProgram && expects.increase === true && shapes?.size) {
    const structural = collectIncreaseCandidates(shapes, program);
    // A deliberate, non-resumable bound on shape-only leads. Report it
    // separately from scan completeness: confirmed matches are unaffected.
    if (structural.limited) {
      leadSampling = {
        capped:true, reason:'increase-shapes-capped',
        limit:{ fields:INCREASE_LEAD_FIELDS, sitesPerField:INCREASE_LEAD_SITES },
      };
    }
    for (const detail of structural.candidates) {
      const prior = byAddr.get(detail.addr.toString());
      const name = prior?.name ?? symbolNameAt(detail.addr);
      const owner = normalizedClassOwners?.get(detail.addr)?.primaryOwner ?? null;
      if (peripheral(prior ?? { name, classOwner:owner, reasons:[] }) || taintedName(name, detail.addr)) continue;
      if (prior && prior.score > 0) continue;
      const c = candidate(detail.addr, detail.site);
      c.structuralOnly = true;
      addReason(c, 'increase-shape', detail.identityKnown ? 8 : 4, detail);
    }
  }

  const display = [];
  const semantic = [];
  for (const c of byAddr.values()) {
    if (c.score <= 0) continue;
    const rankingOnly = c.reasons.reduce((sum, r) =>
      r.code === REASON.PARTIAL_NUMERIC || r.code === REASON.VIRTUAL_UPDATE ? sum + r.points : sum, 0);
    c.confidence = scoreToConfidence(c.score - rankingOnly);
    // Text direction and proximity do not establish that input was applied.
    if (goal.persistenceDirection === 'input') c.confidence = Math.min(0.49, c.confidence);
    c.stars = stars(c.confidence);
    c.reasons.sort((a, b) => b.points - a.points); display.push(c);
    const semanticScore = c.score - rankingOnly;
    if (!c.structuralOnly && semanticScore > 0) {
      semantic.push(rankingOnly ? {
        ...c, score:semanticScore,
        reasons:c.reasons.filter(r => r.code !== REASON.PARTIAL_NUMERIC && r.code !== REASON.VIRTUAL_UPDATE),
      } : c);
    }
  }
  const sameRows = display.length === semantic.length && display.every((c, i) => c === semantic[i]);
  const out = orderCandidates(display);
  const semanticCandidates = (sameRows ? out : orderCandidates(semantic)).slice(0, resultLimit);

  // REG-OWNER-TIE (tests/rank-purpose-precision.test.mjs): an earlier
  // class sibling with only a store used to win even over a numeric body.
  // Break ties only in the displayed list. A bounded window establishes
  // neither a function extent nor a data flow, so keep the pin inputs intact.
  if (expects.numeric && expects.store && !operationEvidence && typeof program?.statsOf === 'function' && resultLimit > 0) {
    const sharedWindow = ctx?.program === program && ctx.symbols === symbols ? ctx.boundedWindow : null;
    const windowFor = sharedWindow ?? prepareBoundedIndexedBodyWindows(program, symbols);
    let remaining = 512;
    for (let i = 0, end; i < out.length && i < resultLimit; i = end) {
      end = i + 1;
      while (end < out.length && out[end].score === out[i].score) end++;
      if (end === i + 1) continue;
      // Sample whole ties or none, so the scan budget cannot favor low addresses.
      if (end - i > remaining) break;
      remaining -= end - i;
      const slots = [], preferred = [], ordinary = [];
      for (let j = i; j < end; j++) {
        const c = out[j];
        if (c.reasons.length !== 1 || c.reasons[0].code !== REASON.CLASS_OWNER ||
            c.score < POINTS[REASON.CLASS_OWNER] || peripheral(c) || c.range) continue;
        const window = windowFor(c.addr, getFunctionRange(c.addr));
        if (!window) continue;
        const stats = getStats(window.start, window.windowEnd);
        if (stats.covered !== true || !(stats.ret > 0)) continue;
        slots.push(j);
        if (stats.numeric > 0 && stats.load > 0 && stats.store > 0) {
          preferred.push({ ...c, bodyHint:'numeric-store' });
        } else ordinary.push(c);
      }
      const ordered = preferred.concat(ordinary);
      for (let j = 0; j < slots.length; j++) out[slots[j]] = ordered[j];
    }
  }
  return {
    candidates: out.slice(0, resultLimit), matchedStrings, notes, total: out.length,
    semanticCandidates, leadSampling,
    matchedStringsComplete: selectedStrings.complete,
  };
}

const LABEL_POINTS = 55; // kPoints in member_rank.cpp

// Evidence from fields and timers, for functions without any name or text.
// The engine weighs keys, labels and forms (state_key_rank.cpp, member_rank.cpp).
// Matching them to the goal, and the points for timers, are applied here: this
// is the manual search only, where the goal is free text and the region is
// chosen by the user. Each is one step per row that the engine returned. The
// automatic path does its matching in auto_rank_score.cpp and takes no timers.
function addStateEvidence({ goal, stateKeys, countdowns, fieldLabels, valueForms, region, candidate, byAddr, addReason }) {
  const inside = (addr) => region.lo == null || (addr >= region.lo && addr < region.hi);
  const best = new Map();
  for (const item of stateKeys?.items || []) {
    const m = matchField(goal, item.key);
    // REG-STATE-KEY-SUBJECT: a longer key names something else (auto_rank_score.cpp).
    if (!m?.exact) continue;
    for (const use of item.uses) {
      const points = use.points * Math.min(1, m.score);
      if (!inside(use.addr) || points <= (best.get(use.addr)?.points ?? 0)) continue;
      best.set(use.addr, { points, code:REASON.STATE_KEY, detail:{ key:item.key, term:m.term, site:use.site,
        writes:use.writes, updates:use.updates, serializer:use.serializer, named:use.named, writers:use.writers } });
    }
  }
  const textPoints = (addr) => (byAddr.get(addr.toString())?.reasons ?? [])
    .reduce((sum, r) => sum + (r.code === REASON.STRING_REF ? r.points : 0), 0);
  // A saved key and a label describe the same field: keep the stronger hint.
  for (const row of fieldLabels || []) {
    // REG-MEMBER-ONCE: a label the function reads itself was paid as its text.
    const paid = row.reader !== row.addr ? 0 : textPoints(row.addr);
    if (!inside(row.addr) || row.points - paid <= (best.get(row.addr)?.points ?? 0)) continue;
    best.set(row.addr, { points:row.points - paid, code:REASON.FIELD_LABEL,
      detail:{ label:row.label, site:row.site, keyed:row.keyed, reader:row.reader, delegated:row.delegated } });
  }
  for (const [addr, { points, code, detail }] of best) {
    addReason(candidate(addr, detail.site), code, points, detail);
  }
  // The form of a value update, which needs no text at all. It cannot say which
  // value, so it ranks below a matching key or label (member_rank.cpp).
  for (const row of valueForms || []) {
    // REG-MEMBER-FORM-TEXT: with its text it says no more than a label (auto_rank_score.cpp).
    const points = Math.min(row.points, LABEL_POINTS - textPoints(row.addr));
    if (inside(row.addr) && points > 0) addReason(candidate(row.addr, row.site), REASON.VALUE_FORM, points, row.detail);
  }
  if (!goal.expects?.countdown || !countdowns) return;
  // REG-COUNTDOWN-SHARED (tests/state-key-rank.test.mjs): every animation
  // owns a private timer, but few functions run down one the whole program
  // shares. Only the latter may introduce a row, and less so when common.
  const shared = countdowns.rows.filter((row) => row.shared && inside(row.addr));
  const points = Math.max(12, 48 / Math.max(1, shared.length));
  for (const { addr, site } of shared) {
    addReason(candidate(addr, site), REASON.COUNTDOWN, points, { site, shared:true, total:shared.length });
  }
  for (const { addr, site, shared:global } of countdowns.rows) {
    const c = global ? null : byAddr.get(addr.toString());
    if (c) addReason(c, REASON.COUNTDOWN, 8, { site, shared:false });
  }
}

export function breakdown(candidate) {
  if (!candidate) return [];
  const merged = new Map();
  for (const r of candidate.reasons) {
    const key = r.code + ':' + (r.detail?.name || '');
    if (!merged.has(key)) merged.set(key, { ...r, points: 0, count: 0 });
    const m = merged.get(key); m.count++; m.points += r.points;
  }
  return Array.from(merged.values()).sort((a, b) => b.points - a.points);
}
