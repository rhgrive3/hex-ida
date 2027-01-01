/*
 * Lightweight Delta Session Persistence & BookmarkStore Core.
 *
 * Pure JS (zero DOM imports, zero js/semantics/ imports).
 * Persists ONLY lightweight user-authored deltas (renames, comments, vars,
 * types, structs, bookmarks, patches, project annotations) and minimal resume
 * pointers (last address/function/region/mode/route/history/goal).
 * Never persists raw binary bytes or derived analysis caches.
 */

import { folderName, folderFields } from '../project/limits.js';
import { idbRequest, txDone } from './analysis-cache.js';
import {
  MAX_COMMENT_LENGTH, MAX_NAME_LENGTH, MAX_TYPE_LENGTH, ProjectFormatError, validatePatchEntries,
} from '../project/index.js';
import { recordFallback } from '../core/wasm-telemetry.js';

export const DELTA_SESSION_FORMAT = 'hex-delta-session';
export const DELTA_SESSION_VERSION = 2;
export const SUPPORTED_DELTA_VERSIONS = new Set([1, 2]);
export const MAX_BOOKMARKS = 500;
export const MAX_BOOKMARK_NOTE_UNITS = 500;
export const MAX_RECENT_DELTAS = 25;
export const MAX_DELTA_ENTRY_BYTES = 512 * 1024;      // 512 KiB per-binary
export const MAX_DELTA_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MiB total localStorage budget

const DB_NAME = 'hex-delta-session-v1';
const DB_VERSION = 1;
const SESSIONS_STORE = 'sessions';
const RECENTS_STORE = 'recents';
const LS_PREFIX = 'hex.delta.v1.';
const LS_RECENTS_KEY = 'hex.delta.v1.recents';
const MAX_HISTORY_ENTRIES = 200;

const DECIMAL_RE = /^\d+$/;
const HEX_RE = /^0x[0-9a-f]+$/i;

export const VALID_EXPLORER_FILTERS = new Set(['all', 'saved', 'edited']);
export const VALID_EXPLORER_SORTS = new Set(['address', 'name', 'size', 'size-asc', 'priority']);
export const VALID_FUNCTION_TABS = new Set(['overview', 'pseudocode', 'flow', 'calls', 'evidence', 'runtime']);
export const STAGED_AUTO_ANALYSIS_VERSION = 2;
export const STAGED_AUTO_ANALYSIS_STAGES = Object.freeze(['names', 'strings', 'callgraph', 'goals']);
const MAX_CACHED_RECOVERED_NAMES = 256;
const MAX_CACHED_GOAL_CANDIDATES = 32;

/* ── Address & Value Helpers ─────────────────────────────────── */

function toBigIntAddress(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (DECIMAL_RE.test(text) || HEX_RE.test(text)) {
      try {
        const parsed = BigInt(text);
        return parsed >= 0n ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function toAddressDecimalString(value) {
  const big = toBigIntAddress(value);
  return big == null ? null : big.toString();
}

function stringOrNull(value, maxLen = 512) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function toSafeSize(value) {
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (DECIMAL_RE.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isSafeInteger(num) ? num : trimmed;
    }
  }
  return null;
}

function byteLengthUtf8(text) {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(text).byteLength;
  }
  return Buffer.byteLength(text, 'utf8');
}

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenJsonKeys(value, depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  // R2-H-05: exceeding the maximum inspection depth is not a successful scan.
  if (depth > 32) return true;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasForbiddenJsonKeys(value[i], depth + 1, seen)) return true;
    }
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return true;
    if (hasForbiddenJsonKeys(value[key], depth + 1, seen)) return true;
  }
  return false;
}

function sanitizeJsonValue(value, depth = 0, seen = new WeakSet()) {
  if (depth > 16 || value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return null;
  }
  if (value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    // Zero-Bloat invariant: never serialize raw binary buffers/typed arrays.
    return null;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return null;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitizeJsonValue(item, depth + 1, seen));
      }
      if (value instanceof Set) {
        return Array.from(value, (item) => sanitizeJsonValue(item, depth + 1, seen));
      }
      if (value instanceof Map) {
        const out = {};
        for (const [rawK, v] of value.entries()) {
          const k = String(rawK);
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
          if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) continue;
          out[k] = sanitizeJsonValue(v, depth + 1, seen);
        }
        return out;
      }
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) continue;
        out[k] = sanitizeJsonValue(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return null;
}

class DeltaValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function normalizeStringMap(input, { addressKeys = false, maxValueLen }) {
  const out = {};
  if (!input) return out;
  const entries = input instanceof Map
    ? input.entries()
    : (typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : []);
  for (const [rawKey, rawVal] of entries) {
    if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') continue;
    if (rawVal == null) continue;
    const key = addressKeys ? toAddressDecimalString(rawKey) : String(rawKey).trim();
    if (!key) continue;
    // REG-DELTA-ANNOTATION-LENGTH (tests/delta-session.mjs): slicing a
    // 501-unit comment ending in 🙂 at 500 splits the pair. Keep the entire
    // accepted value or reject the record before writing any storage.
    const val = String(rawVal);
    if (val.length > maxValueLen) {
      throw new DeltaValidationError('DELTA_ANNOTATION_TOO_LONG', `Annotation exceeds ${maxValueLen} characters`);
    }
    if (!val.trim()) continue;
    out[key] = val;
  }
  return out;
}

// REG-BOOKMARK-NOTE-LIMIT: never split a surrogate pair or silently drop
// part of a note; reject before mutating the existing bookmark or storage.
function bookmarkNoteValue(raw) {
  const note = String(raw ?? '').trim();
  if (note.length > MAX_BOOKMARK_NOTE_UNITS) {
    throw new DeltaValidationError('DELTA_ANNOTATION_TOO_LONG', `Bookmark note exceeds ${MAX_BOOKMARK_NOTE_UNITS} UTF-16 units`);
  }
  return note;
}

function normalizeBookmarkForStorage(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const addrStr = toAddressDecimalString(entry.addr ?? entry.address);
  if (!addrStr) return null;
  const name = entry.name != null && String(entry.name).trim()
    ? String(entry.name).trim().slice(0, 120)
    : null;
  const note = bookmarkNoteValue(entry.note);
  const tag = entry.tag != null ? String(entry.tag).slice(0, 40).trim() : '';
  const createdAt = (entry.createdAt != null && entry.createdAt !== '' && Number.isFinite(Number(entry.createdAt))) ? Number(entry.createdAt) : Date.now();
  return { addr: addrStr, name, note, tag, createdAt, ...folderFields(entry.folder) };
}

function hydrateBookmark(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const addr = toBigIntAddress(entry.addr ?? entry.address);
  if (addr == null) return null;
  const name = entry.name != null && String(entry.name).trim()
    ? String(entry.name).trim().slice(0, 120)
    : null;
  const note = bookmarkNoteValue(entry.note);
  const tag = entry.tag != null ? String(entry.tag).slice(0, 40).trim() : '';
  const createdAt = (entry.createdAt != null && entry.createdAt !== '' && Number.isFinite(Number(entry.createdAt))) ? Number(entry.createdAt) : Date.now();
  return { addr, name, note, tag, createdAt, ...folderFields(entry.folder) };
}

function normalizePatchForStorage(entry) {
  if (!entry || typeof entry !== 'object') throw new DeltaValidationError('DELTA_INVALID_PATCH', 'Invalid patch entry');
  if (entry.lines != null && (!Array.isArray(entry.lines) || entry.lines.some(line => typeof line !== 'string'))) {
    throw new DeltaValidationError('DELTA_INVALID_PATCH', 'Patch lines must be strings');
  }
  // REG-PATCH-SESSION-STATE (tests/delta-session.mjs): v1/v2 omitted
  // enabled, so the original state is unknowable. Preserve the legacy
  // active default only when absent. A string "false" must never activate.
  return {
    offset: toAddressDecimalString(entry.offset),
    before: Array.isArray(entry.before) || entry.before instanceof Uint8Array ? Array.from(entry.before) : [],
    after: Array.isArray(entry.after) || entry.after instanceof Uint8Array ? Array.from(entry.after) : [],
    addr: toAddressDecimalString(entry.addr),
    enabled: entry.enabled === undefined ? true : entry.enabled,
    text: typeof entry.text === 'string' ? entry.text : null,
    label: typeof entry.label === 'string' ? entry.label : null,
    reason: typeof entry.reason === 'string' ? entry.reason : null,
    ...(Array.isArray(entry.lines) ? { lines: entry.lines.slice() } : {}),
    ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
  };
}

function normalizePatches(entries) {
  if (entries == null) return [];
  if (!Array.isArray(entries)) throw new DeltaValidationError('DELTA_INVALID_PATCH', 'Expected a patch list');
  // The preview and restore must see identical entries. Validate the entire
  // set before a duplicate offset or an invalid byte like 256 can replace
  // or silently change a patch (REG-PATCH-SESSION-STATE, tests/delta-session.mjs).
  try {
    return validatePatchEntries(entries.map(normalizePatchForStorage), 'delta.patches');
  } catch (error) {
    if (!(error instanceof ProjectFormatError)) throw error;
    throw new DeltaValidationError('DELTA_INVALID_PATCH', error.message);
  }
}

function hydratePatch(entry) {
  // normalizeDeltaForStorage already copied and allowlisted every field.
  return { ...entry, offset: toBigIntAddress(entry.offset), addr: toBigIntAddress(entry.addr) };
}

function normalizeHistoryEntryForStorage(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const addr = toAddressDecimalString(entry.addr);
  if (!addr) return null;
  return {
    key: stringOrNull(entry.key, 200),
    regionId: stringOrNull(entry.regionId, 120),
    addr,
    mode: entry.mode === 'asm' || entry.mode === 'hex' ? entry.mode : null,
    label: stringOrNull(entry.label, 120),
  };
}

function hydrateHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const addr = toBigIntAddress(entry.addr);
  if (addr == null) return null;
  return {
    key: stringOrNull(entry.key, 200),
    regionId: stringOrNull(entry.regionId, 120),
    addr,
    mode: entry.mode === 'asm' || entry.mode === 'hex' ? entry.mode : null,
    label: stringOrNull(entry.label, 120),
  };
}

function normalizeFingerprint(fp) {
  const src = fp && typeof fp === 'object' && !Array.isArray(fp) ? fp : {};
  const sha256 = typeof src.sha256 === 'string' && src.sha256.trim()
    ? src.sha256.trim().toLowerCase().slice(0, 128)
    : null;
  const prefix = typeof src.prefix === 'string' && src.prefix.trim()
    ? src.prefix.trim().toLowerCase().slice(0, 64)
    : (sha256 ? sha256.slice(0, 16) : null);
  return {
    sha256,
    prefix,
    name: stringOrNull(src.name, 256),
    size: toSafeSize(src.size),
    format: stringOrNull(src.format, 64),
    sliceIndex: Number.isSafeInteger(src.sliceIndex) ? src.sliceIndex : -1,
    uuid: stringOrNull(src.uuid, 128),
    architecture: stringOrNull(src.architecture, 64),
  };
}

function normalizeLastGoal(goal) {
  if (!goal) return null;
  if (typeof goal === 'string') {
    const text = goal.trim().slice(0, 240);
    return text ? { text } : null;
  }
  if (typeof goal === 'object' && typeof goal.text === 'string') {
    const text = goal.text.trim().slice(0, 240);
    return text ? { text } : null;
  }
  return null;
}

function toSafeNonNegInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(n));
}

function toSafeTimestampOrNull(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

export function normalizeStagedAutoAnalysis(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawStages = raw.stages && typeof raw.stages === 'object' && !Array.isArray(raw.stages)
    ? raw.stages
    : {};

  const normNames = rawStages.names && typeof rawStages.names === 'object' ? rawStages.names : {};
  const normStrings = rawStages.strings && typeof rawStages.strings === 'object' ? rawStages.strings : {};
  const normCallgraph = rawStages.callgraph && typeof rawStages.callgraph === 'object' ? rawStages.callgraph : {};
  const normGoals = rawStages.goals && typeof rawStages.goals === 'object' ? rawStages.goals : {};

  // REG-AUTO-RETRY (tests/ux-review-51-staged-auto-analysis.test.mjs):
  // v1 marked failed and capped reads as done. Preserve names but refresh
  // the indexes and their dependent suggestions once on upgrade.
  const current = raw.version === STAGED_AUTO_ANALYSIS_VERSION;
  const stages = {
    names: {
      completed: Boolean(normNames.completed),
      recovered: toSafeNonNegInt(normNames.recovered ?? normNames.named, 0),
      total: toSafeNonNegInt(normNames.total, 0),
      objcCount: toSafeNonNegInt(normNames.objcCount ?? normNames.objc, 0),
      swiftCount: toSafeNonNegInt(normNames.swiftCount ?? normNames.swift, 0),
      hexsigCount: toSafeNonNegInt(normNames.hexsigCount ?? normNames.hexsig, 0),
      completedAt: toSafeTimestampOrNull(normNames.completedAt),
    },
    strings: {
      completed: current && normStrings.completed === true,
      count: toSafeNonNegInt(normStrings.count ?? normStrings.completedCount, 0),
      completedAt: toSafeTimestampOrNull(normStrings.completedAt),
    },
    callgraph: {
      completed: current && normCallgraph.completed === true,
      autoWasm: current && normCallgraph.autoWasm === true,
      functionCount: toSafeNonNegInt(normCallgraph.functionCount, 0),
      callCount: toSafeNonNegInt(normCallgraph.callCount, 0),
      refCount: toSafeNonNegInt(normCallgraph.refCount, 0),
      completedAt: toSafeTimestampOrNull(normCallgraph.completedAt),
    },
    goals: {
      completed: current && normGoals.completed === true,
      count: toSafeNonNegInt(normGoals.count, 0),
      completedAt: toSafeTimestampOrNull(normGoals.completedAt),
    },
  };

  const rawNamesSummary = raw.recoveredNamesSummary && typeof raw.recoveredNamesSummary === 'object' && !Array.isArray(raw.recoveredNamesSummary)
    ? raw.recoveredNamesSummary
    : {};
  const rawEntries = Array.isArray(rawNamesSummary.entries) ? rawNamesSummary.entries : [];
  const entries = [];
  const seenVa = new Set();
  for (const item of rawEntries) {
    if (entries.length >= MAX_CACHED_RECOVERED_NAMES) break;
    if (!item || typeof item !== 'object') continue;
    const vaBig = toBigIntAddress(item.va ?? item.vaHex ?? item.addr);
    const name = stringOrNull(item.name, 160);
    if (vaBig == null || !name) continue;
    const va = `0x${vaBig.toString(16)}`;
    if (seenVa.has(va)) continue;
    seenVa.add(va);
    entries.push({
      va,
      name,
      source: stringOrNull(item.source, 40) || 'auto',
    });
  }

  const recoveredNamesSummary = {
    named: toSafeNonNegInt(rawNamesSummary.named ?? stages.names.recovered, stages.names.recovered),
    total: toSafeNonNegInt(rawNamesSummary.total ?? stages.names.total, stages.names.total),
    objc: toSafeNonNegInt(rawNamesSummary.objc ?? stages.names.objcCount, stages.names.objcCount),
    swift: toSafeNonNegInt(rawNamesSummary.swift ?? stages.names.swiftCount, stages.names.swiftCount),
    hexsig: toSafeNonNegInt(rawNamesSummary.hexsig ?? stages.names.hexsigCount, stages.names.hexsigCount),
    entries,
  };

  const rawGoalsSummary = stages.goals.completed && Array.isArray(raw.goalCandidatesSummary) ? raw.goalCandidatesSummary : [];
  const goalCandidatesSummary = [];
  const seenGoalVa = new Set();
  for (const item of rawGoalsSummary) {
    if (goalCandidatesSummary.length >= MAX_CACHED_GOAL_CANDIDATES) break;
    if (!item || typeof item !== 'object') continue;
    const vaBig = toBigIntAddress(item.vaHex ?? item.va ?? item.addr);
    if (vaBig == null) continue;
    const vaHex = `0x${vaBig.toString(16)}`;
    if (seenGoalVa.has(vaHex)) continue;
    seenGoalVa.add(vaHex);
    const scoreNum = Number(item.score);
    goalCandidatesSummary.push({
      vaHex,
      name: stringOrNull(item.name ?? item.displayName, 160) || `sub_${vaBig.toString(16)}`,
      score: Number.isFinite(scoreNum) ? Math.round(scoreNum * 100) / 100 : 0,
      reason: stringOrNull(item.reason, 200) || '',
      goal: stringOrNull(item.goal, 80),
    });
  }

  const anyStageCompleted = STAGED_AUTO_ANALYSIS_STAGES.some((k) => stages[k].completed);
  if (!anyStageCompleted && entries.length === 0 && goalCandidatesSummary.length === 0) {
    return null;
  }

  const analysisIdentity = stringOrNull(raw.analysisIdentity, 128);
  return {
    version: STAGED_AUTO_ANALYSIS_VERSION,
    ...(analysisIdentity ? { analysisIdentity } : {}),
    updatedAt: toSafeTimestampOrNull(raw.updatedAt) ?? Date.now(),
    stages,
    recoveredNamesSummary,
    goalCandidatesSummary,
  };
}

function isSupportedStoredDelta(raw) {
  return !!raw && raw.format === DELTA_SESSION_FORMAT && SUPPORTED_DELTA_VERSIONS.has(raw.version);
}

function isSupportedLocalDelta(raw) {
  return isSupportedStoredDelta(raw) && !hasForbiddenJsonKeys(raw);
}

function normalizeDeltaForStorage(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawDelta = src.delta && typeof src.delta === 'object' && !Array.isArray(src.delta) ? src.delta : {};
  const rawResume = src.resume && typeof src.resume === 'object' && !Array.isArray(src.resume) ? src.resume : {};

  const bookmarks = [];
  if (Array.isArray(rawDelta.bookmarks)) {
    const seen = new Set();
    for (const item of rawDelta.bookmarks.slice(-MAX_BOOKMARKS)) {
      const normalized = normalizeBookmarkForStorage(item);
      if (!normalized || seen.has(normalized.addr)) continue;
      seen.add(normalized.addr);
      bookmarks.push(normalized);
    }
  }

  const patches = normalizePatches(rawDelta.patches);

  const structs = Array.isArray(rawDelta.structs)
    ? rawDelta.structs.map((s) => sanitizeJsonValue(s)).filter((s) => s != null)
    : [];

  const projectAnnotations = Array.isArray(rawDelta.projectAnnotations)
    ? rawDelta.projectAnnotations.map((a) => sanitizeJsonValue(a)).filter((a) => a != null)
    : [];

  const sanitizeArray = (arr) => (Array.isArray(arr) ? arr.map((x) => sanitizeJsonValue(x)).filter((x) => x != null) : []);
  const sanitizeMapObj = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const sanitized = sanitizeJsonValue(obj);
    return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
  };
  const sanitizeArrayOrMap = (val) => {
    if (Array.isArray(val)) return sanitizeArray(val);
    return sanitizeMapObj(val);
  };

  const manualSegments = sanitizeArray(rawDelta.manualSegments);
  // Lossless v1->v2 migration of legacy structOverrides (array or object) -> manualSegments
  const legacyOverrides = rawDelta.structOverrides ?? src.structOverrides;
  if (Array.isArray(legacyOverrides)) {
    for (const item of legacyOverrides) {
      if (!item || typeof item !== 'object') continue;
      const startBig = toBigIntAddress(item.startVa ?? item.va);
      if (startBig == null) continue;
      const byteLen = Number.isSafeInteger(Number(item.byteLen ?? item.size)) && Number(item.byteLen ?? item.size) > 0
        ? Number(item.byteLen ?? item.size)
        : 8;
      manualSegments.push(sanitizeJsonValue({
        startVa: `0x${startBig.toString(16)}`,
        byteLen,
        kind: 5,
        migratedFromLegacyStructOverride: true,
        ...(item.structName ? { structName: String(item.structName) } : {}),
      }));
    }
  } else if (legacyOverrides && typeof legacyOverrides === 'object') {
    for (const [rawKey, rawVal] of Object.entries(legacyOverrides)) {
      if (FORBIDDEN_JSON_KEYS.has(rawKey)) continue;
      const startBig = toBigIntAddress(rawKey);
      if (startBig == null) continue;
      const byteLen = rawVal && typeof rawVal === 'object' && Number.isSafeInteger(Number(rawVal.byteLen ?? rawVal.size)) && Number(rawVal.byteLen ?? rawVal.size) > 0
        ? Number(rawVal.byteLen ?? rawVal.size)
        : 8;
      const structName = typeof rawVal === 'string'
        ? rawVal
        : (rawVal && typeof rawVal === 'object' && rawVal.structName ? String(rawVal.structName) : null);
      manualSegments.push(sanitizeJsonValue({
        startVa: `0x${startBig.toString(16)}`,
        byteLen,
        kind: 5,
        migratedFromLegacyStructOverride: true,
        ...(structName ? { structName } : {}),
      }));
    }
  }

  const delta = {
    names: normalizeStringMap(rawDelta.names ?? rawDelta.renames, { addressKeys: true, maxValueLen: MAX_NAME_LENGTH }),
    comments: normalizeStringMap(rawDelta.comments, { addressKeys: true, maxValueLen: MAX_COMMENT_LENGTH }),
    vars: normalizeStringMap(rawDelta.vars, { addressKeys: false, maxValueLen: MAX_NAME_LENGTH }),
    types: normalizeStringMap(rawDelta.types, { addressKeys: false, maxValueLen: MAX_TYPE_LENGTH }),
    structs,
    bookmarks,
    patches,
    projectAnnotations,
    displayHints: sanitizeMapObj(rawDelta.displayHints),
    manualSegments,
    funcChunks: sanitizeArray(rawDelta.funcChunks),
    customAbis: sanitizeArrayOrMap(rawDelta.customAbis),
    stackSlotOverrides: sanitizeArrayOrMap(rawDelta.stackSlotOverrides),
    shiftedPtrs: sanitizeArrayOrMap(rawDelta.shiftedPtrs),
    pinnedMasks: sanitizeMapObj(rawDelta.pinnedMasks),
  };

  const rawHistory = Array.isArray(rawResume.history) ? rawResume.history : [];
  const droppedPrefix = Math.max(0, rawHistory.length - MAX_HISTORY_ENTRIES);
  const history = rawHistory
    .slice(-MAX_HISTORY_ENTRIES)
    .map(normalizeHistoryEntryForStorage)
    .filter(Boolean);

  let historyIndex = -1;
  if (history.length > 0) {
    const rawIdx = (rawResume.historyIndex != null && rawResume.historyIndex !== '')
      ? Number(rawResume.historyIndex)
      : NaN;
    historyIndex = Number.isSafeInteger(rawIdx)
      ? Math.max(0, Math.min(history.length - 1, rawIdx - droppedPrefix))
      : history.length - 1;
  }

  const explorerFilter = typeof rawResume.explorerFilter === 'string' && VALID_EXPLORER_FILTERS.has(rawResume.explorerFilter)
    ? rawResume.explorerFilter
    : 'all';
  const explorerSort = typeof rawResume.explorerSort === 'string' && VALID_EXPLORER_SORTS.has(rawResume.explorerSort)
    ? rawResume.explorerSort
    : 'address';
  const explorerHideLibrary = rawResume.explorerHideLibrary !== false;
  const lastFunctionTab = typeof rawResume.lastFunctionTab === 'string' && VALID_FUNCTION_TABS.has(rawResume.lastFunctionTab)
    ? rawResume.lastFunctionTab
    : null;

  const resume = {
    lastAddress: toAddressDecimalString(rawResume.lastAddress),
    lastFunction: toAddressDecimalString(rawResume.lastFunction),
    lastRegionId: stringOrNull(rawResume.lastRegionId, 120),
    displayMode: rawResume.displayMode === 'asm' || rawResume.displayMode === 'hex'
      ? rawResume.displayMode
      : null,
    ...(['unknown', 'arm64', 'x86_64', 'riscv64'].includes(rawResume.rawArchitecture)
      ? { rawArchitecture: rawResume.rawArchitecture } : {}),
    routePath: stringOrNull(rawResume.routePath, 240),
    history,
    historyIndex,
    lastGoal: normalizeLastGoal(rawResume.lastGoal),
    explorerFilter,
    explorerSort,
    explorerHideLibrary,
    lastFunctionTab,
    stagedAutoAnalysis: normalizeStagedAutoAnalysis(rawResume.stagedAutoAnalysis),
  };

  const updatedAt = (src.updatedAt != null && src.updatedAt !== '' && Number.isFinite(Number(src.updatedAt))) ? Number(src.updatedAt) : Date.now();
  const savedCount = countDeltaItems(delta);

  return {
    format: DELTA_SESSION_FORMAT,
    version: DELTA_SESSION_VERSION,
    fingerprint: normalizeFingerprint(src.fingerprint),
    updatedAt,
    savedCount,
    delta,
    resume,
  };
}

function hydrateDeltaRecord(stored) {
  if (!stored || typeof stored !== 'object') return null;
  const normalized = normalizeDeltaForStorage(stored);
  return {
    format: normalized.format,
    version: normalized.version,
    fingerprint: normalized.fingerprint,
    updatedAt: normalized.updatedAt,
    savedCount: normalized.savedCount,
    delta: {
      names: normalized.delta.names,
      comments: normalized.delta.comments,
      vars: normalized.delta.vars,
      types: normalized.delta.types,
      structs: normalized.delta.structs,
      bookmarks: normalized.delta.bookmarks.map(hydrateBookmark).filter(Boolean),
      patches: normalized.delta.patches.map(hydratePatch),
      projectAnnotations: normalized.delta.projectAnnotations,
      displayHints: normalized.delta.displayHints,
      manualSegments: normalized.delta.manualSegments,
      funcChunks: normalized.delta.funcChunks,
      customAbis: normalized.delta.customAbis,
      stackSlotOverrides: normalized.delta.stackSlotOverrides,
      shiftedPtrs: normalized.delta.shiftedPtrs,
      pinnedMasks: normalized.delta.pinnedMasks,
    },
    resume: {
      lastAddress: toBigIntAddress(normalized.resume.lastAddress),
      lastFunction: toBigIntAddress(normalized.resume.lastFunction),
      lastRegionId: normalized.resume.lastRegionId,
      displayMode: normalized.resume.displayMode,
      ...(normalized.resume.rawArchitecture ? { rawArchitecture: normalized.resume.rawArchitecture } : {}),
      routePath: normalized.resume.routePath,
      history: normalized.resume.history.map(hydrateHistoryEntry).filter(Boolean),
      historyIndex: normalized.resume.historyIndex,
      lastGoal: normalized.resume.lastGoal,
      explorerFilter: normalized.resume.explorerFilter,
      explorerSort: normalized.resume.explorerSort,
      explorerHideLibrary: normalized.resume.explorerHideLibrary !== false,
      lastFunctionTab: normalized.resume.lastFunctionTab,
      stagedAutoAnalysis: normalized.resume.stagedAutoAnalysis,
    },
  };
}

/* ── Exported Pure Helpers ───────────────────────────────────── */

// DELTA-SLICE (wave5-app-panels-provenance.test.mjs): fat slices 0 and 1
// share a file hash but use separate delta keys. Compare declared identity
// fields, retaining older exports that omit a slice number or UUID.
export function deltaSliceMismatch(current, imported) {
  if (!current || !imported) return false;
  const a = normalizeFingerprint(current);
  const b = normalizeFingerprint(imported);
  if (b.sliceIndex >= 0 && b.sliceIndex !== a.sliceIndex) return true;
  if (a.uuid && b.uuid) return a.uuid.toLowerCase() !== b.uuid.toLowerCase();
  return Boolean(a.architecture && b.architecture
    && a.architecture.toLowerCase() !== b.architecture.toLowerCase());
}

// REG-DELTA-UNVERIFIED (#10297, tests/wave5-app-panels-provenance.test.mjs,
// tests/v6-track10-ui-gate-e.test.mjs): an old workbench export containing
// only displayHints must require consent in both importers. Check known
// mismatches separately before considering incomplete identity.
export function deltaTargetUnverified(current, imported) {
  const a = normalizeFingerprint(current);
  const b = normalizeFingerprint(imported);
  return !a.sha256 || !b.sha256
    || (a.sliceIndex >= 0 && b.sliceIndex < 0 && !(a.uuid && b.uuid));
}

export function makeDeltaKey(fingerprint) {
  if (!fingerprint || typeof fingerprint !== 'object') return null;
  const sha256 = typeof fingerprint.sha256 === 'string' ? fingerprint.sha256.trim().toLowerCase() : '';
  const prefix = typeof fingerprint.prefix === 'string' ? fingerprint.prefix.trim().toLowerCase() : '';
  const name = typeof fingerprint.name === 'string' ? fingerprint.name.trim() : '';
  const size = toSafeSize(fingerprint.size);
  const base = sha256 || prefix || (name && size != null ? `meta:${name}:${String(size)}` : '');
  if (!base) return null;
  const slicePart = Number.isSafeInteger(fingerprint.sliceIndex) && fingerprint.sliceIndex >= 0
    ? String(fingerprint.sliceIndex)
    : '';
  const uuidPart = typeof fingerprint.uuid === 'string' ? fingerprint.uuid.trim().toLowerCase() : '';
  const archPart = typeof fingerprint.architecture === 'string' ? fingerprint.architecture.trim().toLowerCase() : '';
  return [base, slicePart, uuidPart || archPart].join('|');
}

export function countDeltaItems(delta) {
  if (!delta || typeof delta !== 'object') return 0;
  const mapCount = (v) => {
    if (!v) return 0;
    if (v instanceof Map) return v.size;
    if (Array.isArray(v)) return v.length;
    if (typeof v === 'object') return Object.keys(v).length;
    return 0;
  };
  const arrCount = (v) => (Array.isArray(v) ? v.length : 0);
  return (
    mapCount(delta.names)
    + mapCount(delta.comments)
    + mapCount(delta.vars)
    + mapCount(delta.types)
    + arrCount(delta.structs)
    + arrCount(delta.bookmarks)
    + arrCount(delta.patches)
    + arrCount(delta.projectAnnotations)
    + mapCount(delta.displayHints)
    + arrCount(delta.manualSegments)
    + arrCount(delta.funcChunks)
    + mapCount(delta.customAbis)
    + mapCount(delta.stackSlotOverrides)
    + mapCount(delta.shiftedPtrs)
    + mapCount(delta.pinnedMasks)
  );
}

export function serializeDeltaJson(record) {
  const normalized = normalizeDeltaForStorage(record);
  const json = JSON.stringify(normalized, null, 2);
  const bytes = byteLengthUtf8(json);
  if (bytes > MAX_DELTA_ENTRY_BYTES) {
    const err = new Error(`Delta JSON exceeds ${MAX_DELTA_ENTRY_BYTES} byte budget (${bytes} bytes)`);
    err.code = 'DELTA_JSON_TOO_LARGE';
    throw err;
  }
  return json;
}

export function parseDeltaJson(text, expectedSha256 = null) {
  if (typeof text !== 'string') {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-not-string' };
  }
  if (byteLengthUtf8(text) > MAX_DELTA_ENTRY_BYTES) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-too-large' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-invalid-syntax' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-invalid-root' };
  }
  if (hasForbiddenJsonKeys(parsed)) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-forbidden-key' };
  }
  if (parsed.format !== DELTA_SESSION_FORMAT) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-invalid-format' };
  }
  if (!SUPPORTED_DELTA_VERSIONS.has(parsed.version)) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-unsupported-version' };
  }
  if (!parsed.delta || typeof parsed.delta !== 'object' || Array.isArray(parsed.delta)) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-invalid-delta' };
  }
  if (parsed.fingerprint != null && (typeof parsed.fingerprint !== 'object' || Array.isArray(parsed.fingerprint))) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-invalid-fingerprint' };
  }
  if (parsed.resume != null && (typeof parsed.resume !== 'object' || Array.isArray(parsed.resume))) {
    return { ok: false, record: null, hashMismatch: false, error: 'delta-json-invalid-resume' };
  }

  let record;
  try {
    record = hydrateDeltaRecord(parsed);
  } catch (error) {
    if (!(error instanceof DeltaValidationError)) throw error;
    const reason = error.code === 'DELTA_INVALID_PATCH' ? 'delta-json-invalid-patch' : 'delta-json-annotation-too-long';
    return { ok: false, record: null, hashMismatch: false, error: reason };
  }
  const normExpected = typeof expectedSha256 === 'string' && expectedSha256.trim()
    ? expectedSha256.trim().toLowerCase()
    : null;
  const normActual = record.fingerprint?.sha256 || null;
  const hashMismatch = Boolean(normExpected && normActual && normExpected !== normActual);
  return { ok: true, record, hashMismatch, error: null };
}

/* ── BookmarkStore ───────────────────────────────────────────── */

export class BookmarkStore {
  constructor({ onChange = null, maxEntries = MAX_BOOKMARKS } = {}) {
    this.items = new Map();
    this.onChange = typeof onChange === 'function' ? onChange : null;
    const cap = Number(maxEntries);
    this._maxEntries = Number.isSafeInteger(cap) && cap > 0 ? Math.min(cap, MAX_BOOKMARKS) : MAX_BOOKMARKS;
    this._listeners = new Set();
    this.revision = 0;
  }

  get count() {
    return this.items.size;
  }

  _notify(event) {
    this.revision++;
    if (typeof this.onChange === 'function') {
      try { this.onChange(event); } catch { recordFallback('delta-session:catch_L736'); /* observer isolation */ }
    }
    for (const fn of this._listeners) {
      try { fn(event); } catch { recordFallback('delta-session:catch_L739'); /* observer isolation */ }
    }
  }

  subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('bookmark-subscriber-invalid');
    this._listeners.add(fn);
    return () => { this._listeners.delete(fn); };
  }

  has(addr) {
    const k = toAddressDecimalString(addr);
    return k != null && this.items.has(k);
  }

  get(addr) {
    const k = toAddressDecimalString(addr);
    if (k == null) return null;
    const item = this.items.get(k);
    return item ? { ...item } : null;
  }

  list() {
    return Array.from(this.items.values(), (item) => ({ ...item }));
  }

  toggle(addr, meta = {}) {
    const big = toBigIntAddress(addr);
    if (big == null) return false;
    const k = big.toString();
    if (this.items.has(k)) {
      const prev = this.items.get(k);
      this.items.delete(k);
      this._notify({ type: 'remove', addr: big, item: prev ? { ...prev } : null });
      return false;
    }
    const note = bookmarkNoteValue(meta?.note);
    if (this.items.size >= this._maxEntries) {
      const oldestKey = this.items.keys().next().value;
      if (oldestKey !== undefined) this.items.delete(oldestKey);
    }
    const item = {
      addr: big,
      name: meta?.name != null && String(meta.name).trim()
        ? String(meta.name).trim().slice(0, 120)
        : null,
      note,
      ...folderFields(meta?.folder),
      tag: meta?.tag != null ? String(meta.tag).slice(0, 40).trim() : '',
      createdAt: (meta?.createdAt != null && meta.createdAt !== '' && Number.isFinite(Number(meta.createdAt))) ? Number(meta.createdAt) : Date.now(),
    };
    this.items.set(k, item);
    this._notify({ type: 'add', addr: big, item: { ...item } });
    return true;
  }

  moveToFolder(addr, raw) {
    const item = this.items.get(toAddressDecimalString(addr));
    const folder = folderName(raw);
    if (!item || folder === null) return false;
    if ((item.folder || '') === folder) return true;
    if (folder) item.folder = folder;
    else delete item.folder;
    this._notify({ type: 'update', addr: item.addr, item: { ...item } });
    return true;
  }

  /** Moves several bookmarks at once. Returns how many are in the folder now. */
  moveAllToFolder(addrs, raw) {
    const folder = folderName(raw);
    if (folder === null) return 0;
    const members = addrs.map(addr => this.items.get(toAddressDecimalString(addr))).filter(Boolean);
    const moved = members.filter(item => (item.folder || '') !== folder);
    for (const item of moved) {
      if (folder) item.folder = folder;
      else delete item.folder;
    }
    // One autosave and one redraw, as for renameFolder.
    if (moved.length) this._notify({ type: 'folders', addrs: moved.map(item => item.addr) });
    return members.length;
  }

  renameFolder(from, to) {
    const source = folderName(from), dest = folderName(to);
    if (!source || dest === null || source === dest) return 0;
    const members = [];
    for (const item of this.items.values()) {
      if (dest && item.folder === dest) return 0;
      if (item.folder === source) members.push(item);
    }
    if (!members.length) return 0;
    for (const item of members) {
      if (dest) item.folder = dest;
      else delete item.folder;
    }
    // One autosave/invalidation for the entire folder, even at the 500-mark cap.
    this._notify({ type: 'folders', addrs: members.map(item => item.addr) });
    return members.length;
  }

  setNote(addr, { note, tag, name } = {}) {
    const big = toBigIntAddress(addr);
    if (big == null) return null;
    const k = big.toString();
    const nextNote = note === undefined ? undefined : bookmarkNoteValue(note);
    let item = this.items.get(k);
    if (!item) {
      if (this.items.size >= this._maxEntries) {
        const oldestKey = this.items.keys().next().value;
        if (oldestKey !== undefined) this.items.delete(oldestKey);
      }
      item = {
        addr: big,
        name: null,
        note: '',
        tag: '',
        createdAt: Date.now(),
      };
      this.items.set(k, item);
    }
    if (nextNote !== undefined) item.note = nextNote;
    if (tag !== undefined) item.tag = tag != null ? String(tag).slice(0, 40).trim() : '';
    if (name !== undefined) {
      item.name = name != null && String(name).trim() ? String(name).trim().slice(0, 120) : null;
    }
    const copy = { ...item };
    this._notify({ type: 'update', addr: big, item: copy });
    return copy;
  }

  remove(addr) {
    const big = toBigIntAddress(addr);
    if (big == null) return false;
    const k = big.toString();
    if (!this.items.has(k)) return false;
    const prev = this.items.get(k);
    this.items.delete(k);
    this._notify({ type: 'remove', addr: big, item: prev ? { ...prev } : null });
    return true;
  }

  clear({ silent = false } = {}) {
    const had = this.items.size > 0;
    this.items.clear();
    if (had) { if (silent) this.revision++; else this._notify({ type: 'clear' }); }
    return had;
  }

  validateRestore(items) {
    return Array.isArray(items) ? items.slice(-this._maxEntries).map(hydrateBookmark) : [];
  }

  restore(items, { silent = false } = {}) {
    const entries = this.validateRestore(items);
    this.items.clear();
    for (const hydrated of entries) {
      if (!hydrated) continue;
      const k = hydrated.addr.toString();
      if (this.items.size >= this._maxEntries && !this.items.has(k)) {
        const oldestKey = this.items.keys().next().value;
        if (oldestKey !== undefined) this.items.delete(oldestKey);
      }
      this.items.set(k, hydrated);
    }
    if (silent) this.revision++; else this._notify({ type: 'restore', count: this.items.size });
    return this.items.size;
  }
}

/* ── DeltaSessionStore ───────────────────────────────────────── */

export class DeltaSessionStore {
  constructor(options = {}) {
    let defaultIdb = null;
    let defaultLs = null;
    if (options.indexedDB === undefined) { try { defaultIdb = globalThis.indexedDB; } catch { defaultIdb = null; } }
    if (options.localStorage === undefined) { try { defaultLs = globalThis.localStorage; } catch { defaultLs = null; } }
    this.indexedDB = options.indexedDB === undefined ? defaultIdb : options.indexedDB;
    this.localStorage = options.localStorage === undefined ? defaultLs : options.localStorage;
    this.maxEntryBytes = Number.isSafeInteger(options.maxEntryBytes) && options.maxEntryBytes > 0
      ? options.maxEntryBytes
      : MAX_DELTA_ENTRY_BYTES;
    this.maxTotalBytes = Number.isSafeInteger(options.maxTotalBytes) && options.maxTotalBytes > 0
      ? options.maxTotalBytes
      : MAX_DELTA_TOTAL_BYTES;
    this.maxRecents = Number.isSafeInteger(options.maxRecents) && options.maxRecents > 0
      ? options.maxRecents
      : MAX_RECENT_DELTAS;
    this.dbPromise = null;
    this._writeChain = Promise.resolve();
    // PR #10214 (tests/delta-session.mjs): old overlapping patches with no
    // enabled flags cannot be restored safely. A valid fallback must not
    // authorize overwriting the rejected copy on pagehide. Track each
    // source separately until it can be read again or explicitly deleted.
    this._rejectedIdb = new Set();
    this._rejectedLs = new Set();
    /** @type {Map<string, ReturnType<typeof normalizeDeltaForStorage>>} */
    this._pendingUnsaved = new Map();
    this._pendingFallbackErrors = new Map();
    this.lastError = null;
    this.storageFailureCount = 0;
    this.lastStorageFailure = null;
  }

  _noteStorageFailure(code) {
    this.storageFailureCount += 1;
    this.lastStorageFailure = { code };
  }

  getPendingUnsaved(deltaKey) {
    if (typeof deltaKey !== 'string' || !deltaKey.trim()) return null;
    return this._pendingUnsaved.get(deltaKey.trim()) ?? null;
  }

  get hasPendingFallbackErrors() { return this._pendingFallbackErrors.size > 0; }

  getPendingFallbackError(deltaKey) {
    if (typeof deltaKey !== 'string' || !deltaKey.trim()) return null;
    const key = deltaKey.trim();
    return this._pendingUnsaved.has(key) ? this._pendingFallbackErrors.get(key) ?? null : null;
  }

  isSaveBlocked(deltaKey) {
    const key = typeof deltaKey === 'string' ? deltaKey.trim() : '';
    return this._rejectedIdb.has(key) || this._rejectedLs.has(key);
  }

  async _openDb() {
    if (!this.indexedDB || typeof this.indexedDB.open !== 'function') return null;
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      let settled = false;
      let request;
      try {
        request = this.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
          db.createObjectStore(SESSIONS_STORE, { keyPath: 'deltaKey' });
        }
        if (!db.objectStoreNames.contains(RECENTS_STORE)) {
          const recents = db.createObjectStore(RECENTS_STORE, { keyPath: 'deltaKey' });
          recents.createIndex('lastOpenedAt', 'lastOpenedAt', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          try { db.close?.(); } catch { recordFallback('delta-session:catch_L925'); /* ignore */ }
          return;
        }
        settled = true;
        // REG-SESSION-CLOSE: native abnormal close also invalidates the
        // handle, without a versionchange. An old event cannot retire a newer open.
        const cached = this.dbPromise;
        const forget = () => { if (this.dbPromise === cached) this.dbPromise = null; };
        db.onversionchange = () => {
          try { db.close?.(); } catch { recordFallback('delta-session:catch_L930'); /* ignore */ }
          forget();
        };
        try { db.onclose = forget; } catch { this._noteStorageFailure('IDB_CLOSE_HANDLER_FAILED'); }
        resolve(db);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(request.error || new Error('delta-session-db-open-failed'));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(new Error('delta-session-db-open-blocked'));
      };
    }).catch(() => {
      this._noteStorageFailure('IDB_OPEN_FAILED');
      this.dbPromise = null;
      return null;
    });
    return this.dbPromise;
  }

  _lsKey(deltaKey) {
    return `${LS_PREFIX}${deltaKey}`;
  }

  _readLsRecents({ strict = false } = {}) {
    if (!this.localStorage) return [];
    try {
      const raw = this.localStorage.getItem(LS_RECENTS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || hasForbiddenJsonKeys(parsed)) return [];
      return parsed
        .filter((r) => r && typeof r === 'object' && !Array.isArray(r) && typeof r.deltaKey === 'string')
        .map((r) => sanitizeJsonValue(r))
        .filter((r) => r && typeof r.deltaKey === 'string');
    } catch {
      this._noteStorageFailure('RECENTS_READ_FAILED');
      return strict ? null : [];
    }
  }

  _writeLsRecents(recents) {
    if (!this.localStorage) return false;
    try {
      this.localStorage.setItem(LS_RECENTS_KEY, JSON.stringify(recents.slice(0, this.maxRecents)));
      return true;
    } catch {
      this._noteStorageFailure('RECENTS_WRITE_FAILED');
      return false;
    }
  }

  _restoreLsRecent(deltaKey, previous) {
    const current = this._readLsRecents({ strict: true });
    // A concurrent insert can fill the freed slot. Do not evict a
    // different recent in order to restore this metadata.
    if (current === null || current.length >= this.maxRecents || current.some((row) => row.deltaKey === deltaKey)) return;
    this._writeLsRecents([...current, ...previous.filter((row) => row.deltaKey === deltaKey)]
      .sort((a, b) => Number(b.lastOpenedAt || 0) - Number(a.lastOpenedAt || 0)));
  }

  _measureLsUsage(excludeKey = null) {
    if (!this.localStorage) return { totalBytes: 0, entries: [], complete: true };
    let totalBytes = 0;
    const entries = [];
    try {
      for (let i = 0; i < this.localStorage.length; i++) {
        const k = this.localStorage.key(i);
        if (typeof k !== 'string' || !k.startsWith(LS_PREFIX) || k === LS_RECENTS_KEY || k === excludeKey) continue;
        const val = this.localStorage.getItem(k);
        const bytes = val != null ? byteLengthUtf8(val) : 0;
        totalBytes += bytes;
        entries.push({ storageKey: k, deltaKey: k.slice(LS_PREFIX.length), bytes });
      }
    } catch {
      this._noteStorageFailure('STORAGE_SCAN_FAILED');
      return { totalBytes, entries, complete: false };
    }
    return { totalBytes, entries, complete: true };
  }

  _saveLocalStorage(deltaKey, storageRecord, json, bytes, recentEntry) {
    if (!this.localStorage) {
      this.lastError = { code: 'STORAGE_UNAVAILABLE', message: 'localStorage unavailable' };
      return false;
    }
    const quotaError = { code: 'TOTAL_QUOTA_EXCEEDED', bytes, maxTotalBytes: this.maxTotalBytes };
    if (bytes > this.maxTotalBytes) {
      this.lastError = quotaError;
      return false;
    }
    const ls = this.localStorage;
    const targetKey = this._lsKey(deltaKey);
    let previous;
    try { previous = ls.getItem(targetKey); }
    catch {
      this._noteStorageFailure('STORAGE_READ_FAILED');
      this.lastError = { code: 'STORAGE_READ_FAILED', message: 'Cannot capture the session before replacement' };
      return false;
    }
    const originalRecents = this._readLsRecents({ strict: true });
    if (originalRecents === null) {
      this.lastError = { code: 'RECENTS_READ_FAILED', message: 'Cannot read recents index' };
      return false;
    }
    const recents = originalRecents.filter((r) => r.deltaKey !== deltaKey);
    const recentsByKey = new Map(recents.map((r) => [r.deltaKey, r]));
    const { totalBytes, entries, complete } = this._measureLsUsage(targetKey);
    if (!complete) {
      this.lastError = { code: 'STORAGE_SCAN_FAILED', message: 'Cannot determine session storage usage' };
      return false;
    }
    let currentTotal = totalBytes;
    entries.sort((a, b) => Number(recentsByKey.get(a.deltaKey)?.lastOpenedAt || 0)
      - Number(recentsByKey.get(b.deltaKey)?.lastOpenedAt || 0));
    let victimIndex = 0;
    const evicted = new Map(); // index is not committed; retain victims until it is
    const evictNext = () => {
      while (victimIndex < entries.length) {
        const victim = entries[victimIndex++];
        // Still count protected bytes against the quota (PR #10214).
        if (this.isSaveBlocked(victim.deltaKey)) continue;
        try {
          const old = ls.getItem(victim.storageKey);
          ls.removeItem(victim.storageKey);
          evicted.set(victim.deltaKey, { key: victim.storageKey, old });
          currentTotal -= victim.bytes;
          return true;
        } catch { this._noteStorageFailure('EVICT_FAILED'); }
      }
      return false;
    };
    const rollback = (error) => {
      let completeRollback = true;
      const restore = (key, value) => {
        try {
          if (value == null) ls.removeItem(key);
          else ls.setItem(key, value);
        } catch {
          completeRollback = false;
          this._noteStorageFailure('STORAGE_ROLLBACK_FAILED');
        }
      };
      restore(targetKey, previous);
      for (const { key, old } of evicted.values()) if (old != null) restore(key, old);
      this.lastError = completeRollback ? error : {
        code: 'STORAGE_ROLLBACK_FAILED', message: 'Could not restore all local sessions', previousCode: error.code,
      };
      return false;
    };

    const failBeforeTarget = (error) => {
      // #10174: updating A can evict B and still fail. A's old body
      // survives, so preserve its original index entry (tests/delta-session).
      if (evicted.size) this._writeLsRecents(originalRecents.filter((r) => !evicted.has(r.deltaKey)));
      this.lastError = error;
      return false;
    };
    while (currentTotal + bytes > this.maxTotalBytes) {
      if (!evictNext()) return failBeforeTarget(quotaError);
    }

    for (;;) {
      try { ls.setItem(targetKey, json); break; }
      catch (error) {
        this._noteStorageFailure('SESSION_WRITE_FAILED');
        if (!evictNext()) return failBeforeTarget({ code: error?.name || 'QUOTA_EXCEEDED', message: String(error?.message || error) });
      }
    }

    // Keep the newly saved session indexed. Do not delete entries excluded by
    // the recents cap until the replacement index is successfully written.
    let indexed;
    for (;;) {
      indexed = [recentEntry, ...recents.filter((r) => !evicted.has(r.deltaKey)).slice(0, this.maxRecents - 1)]
        .sort((a, b) => Number(b.lastOpenedAt || 0) - Number(a.lastOpenedAt || 0));
      if (this._writeLsRecents(indexed)) break;
      if (evictNext()) continue;
      if (indexed.length > 1 && this._writeLsRecents([recentEntry])) {
        indexed = [recentEntry];
        break;
      }
      // R2-H-03: restore a replaced record, or remove a newly created one.
      return rollback({ code: 'RECENTS_QUOTA_EXCEEDED', message: 'Failed to persist recents index' });
    }

    const retained = new Set(indexed.map((r) => r.deltaKey));
    for (const old of recents) {
      if (retained.has(old.deltaKey) || evicted.has(old.deltaKey) || this.isSaveBlocked(old.deltaKey)) continue;
      try { ls.removeItem(this._lsKey(old.deltaKey)); }
      catch { this._noteStorageFailure('RECENTS_PRUNE_FAILED'); }
    }
    this.lastError = null;
    return true;
  }

  async _saveIndexedDB(db, deltaKey, storageRecord, recentEntry) {
    // REG-SESSION-CLEANUP-WITNESS: only remove the precise local copy
    // observed before publishing or pruning an IDB snapshot. A different
    // tab may have confirmed a new fallback while oncomplete was delayed.
    const observedLocal = new Map();
    const observeLocal = key => {
      if (!this.localStorage) return;
      try { observedLocal.set(key,this.localStorage.getItem(this._lsKey(key))); }
      catch { this._noteStorageFailure('LOCAL_CLEANUP_READ_FAILED'); }
    };
    observeLocal(deltaKey);
    const tx = db.transaction([SESSIONS_STORE, RECENTS_STORE], 'readwrite');
    const sessions = tx.objectStore(SESSIONS_STORE);
    const recents = tx.objectStore(RECENTS_STORE);
    const done = txDone(tx);
    const prunedKeys = [];
    // REG-RECENTS-KEEP-SAVED (tests/delta-session.mjs): selecting victims
    // after commit lets two tabs remove each other's just-saved notes. Use a
    // single IDB transaction for the new row, the index and its evictions.
    try {
      sessions.put({ deltaKey, ...storageRecord });
      recents.put(recentEntry);
      const req = recents.getAll();
      req.onsuccess = () => {
        const rows = req.result;
        if (rows.length <= this.maxRecents) return;
        // A clock rollback or equal timestamps do not make this save a victim.
        const others = rows.filter(row => row.deltaKey !== deltaKey).sort(
          (a, b) => Number(b.lastOpenedAt || 0) - Number(a.lastOpenedAt || 0),
        );
        for (const row of others.slice(this.maxRecents - 1)) {
          if (!row?.deltaKey) continue;
          observeLocal(row.deltaKey);
          if (!this.isSaveBlocked(row.deltaKey)) sessions.delete(row.deltaKey);
          recents.delete(row.deltaKey);
          prunedKeys.push(row.deltaKey);
        }
      };
    } catch (error) {
      // Only synchronous request setup can leave earlier puts pending.
      // An asynchronous abort is already terminal (REG-RECENTS-ABORT, #10282).
      try { tx.abort(); }
      catch (abortError) { this._noteStorageFailure('IDB_ABORT_FAILED'); }
      await Promise.allSettled([done]);
      throw error;
    }
    await done;

    const dropLocalStorageKeys = (keys) => {
      if (!this.localStorage || !keys.length) return;
      try {
        const drop = new Set();
        for (const k of keys) {
          if (this.isSaveBlocked(k) || !observedLocal.has(k)) continue;
          const storageKey = this._lsKey(k);
          if (this.localStorage.getItem(storageKey) !== observedLocal.get(k)) continue;
          this.localStorage.removeItem(storageKey);
          drop.add(k);
        }
        const lsRecents = this._readLsRecents();
        const filtered = lsRecents.filter((r) => !drop.has(r?.deltaKey));
        if (filtered.length !== lsRecents.length) {
          this._writeLsRecents(filtered);
        }
      } catch { this._noteStorageFailure('LOCAL_CLEANUP_FAILED'); }
    };
    dropLocalStorageKeys([deltaKey, ...prunedKeys]);

    this.lastError = null;
    return true;
  }

  // An IDB write failure is not permission to overwrite an unrelated,
  // newer fallback copy, or to report a local write that normal load() hides.
  async _fallbackCopy(db, key) {
    const tx = db.transaction([SESSIONS_STORE], 'readonly');
    const done = txDone(tx);
    const [raw] = await Promise.all([idbRequest(tx.objectStore(SESSIONS_STORE).get(key)), done]);
    if (!raw) return null;
    if (!isSupportedStoredDelta(raw)) {
      throw new DeltaValidationError('DELTA_FALLBACK_UNVERIFIED', 'The existing saved session could not be confirmed.');
    }
    return hydrateDeltaRecord(raw);
  }

  _fallbackLocalCopy(key) {
    if (!this.localStorage) return null;
    const text = this.localStorage.getItem(this._lsKey(key));
    if (!text) return null;
    const raw = JSON.parse(text);
    if (!isSupportedLocalDelta(raw)) {
      throw new DeltaValidationError('DELTA_FALLBACK_UNVERIFIED', 'The existing local session could not be confirmed.');
    }
    return hydrateDeltaRecord(raw);
  }

  _fallbackSameContent(a, b) {
    if (!a || !b) return false;
    // Compare the actual ordinary read representation on both sides.
    const wanted = hydrateDeltaRecord(b);
    const equal = (x, y) => {
      if (x === y) return true;
      if (!x || !y || typeof x !== 'object' || typeof y !== 'object'
          || Array.isArray(x) !== Array.isArray(y)) return false;
      const keys = Object.keys(x);
      return keys.length === Object.keys(y).length
        && keys.every(key => Object.hasOwn(y, key) && equal(x[key], y[key]));
    };
    return equal(a.fingerprint, wanted.fingerprint) && equal(a.delta, wanted.delta) && equal(a.resume, wanted.resume);
  }

  async save(deltaKey, payload) {
    if (typeof deltaKey !== 'string' || !deltaKey.trim()) {
      this.lastError = { code: 'INVALID_DELTA_KEY', message: 'deltaKey is required' };
      return false;
    }
    const cleanKey = deltaKey.trim();
    const task = async () => {
      if (this.isSaveBlocked(cleanKey)) {
        this.lastError = {
          code: 'DELTA_RESTORE_BLOCKED',
          message: 'A saved session failed validation. Repair or remove it before saving over it.',
        };
        return false;
      }
      let storageRecord;
      try {
        storageRecord = normalizeDeltaForStorage(payload);
      } catch (error) {
        if (!(error instanceof DeltaValidationError)) throw error;
        this.lastError = { code: error.code, message: error.message };
        return false;
      }
      const json = JSON.stringify(storageRecord);
      const bytes = byteLengthUtf8(json);
      if (bytes > this.maxEntryBytes) {
        this.lastError = {
          code: 'ENTRY_TOO_LARGE',
          bytes,
          maxBytes: this.maxEntryBytes,
        };
        return false;
      }

      const recentEntry = {
        deltaKey: cleanKey,
        name: storageRecord.fingerprint.name,
        size: storageRecord.fingerprint.size,
        format: storageRecord.fingerprint.format,
        architecture: storageRecord.fingerprint.architecture,
        sha256: storageRecord.fingerprint.sha256,
        prefix: storageRecord.fingerprint.prefix,
        sliceIndex: storageRecord.fingerprint.sliceIndex,
        uuid: storageRecord.fingerprint.uuid,
        savedCount: storageRecord.savedCount,
        lastOpenedAt: storageRecord.updatedAt,
        updatedAt: storageRecord.updatedAt,
        bytes,
      };

      const fallbackFailed = (code, message) => {
        this.lastError = { code, message };
        this._pendingUnsaved.set(cleanKey, storageRecord);
        this._pendingFallbackErrors.set(cleanKey, this.lastError);
        return false;
      };
      const db = await this._openDb();
      if (db) {
        let committed = false;
        try { committed = await this._saveIndexedDB(db, cleanKey, storageRecord, recentEntry); }
        catch {
          this._noteStorageFailure('IDB_WRITE_FAILED');
          // Fall back to localStorage if IDB transaction fails.
        }
        if (committed) {
          // REG-SESSION-CLEANUP-RECEIPT: failed cleanup or a newly-confirmed
          // concurrent fallback can still take priority over this commit.
          // Do not rewrite a successful primary after an uncertain readback.
          try {
            const local = this._fallbackLocalCopy(cleanKey);
            if (local && local.updatedAt > storageRecord.updatedAt) {
              const primary = await this._fallbackCopy(db, cleanKey);
              // REG-SESSION-CLEANUP-RECEIPT: a peer can replace or remove
              // the observed local copy while the primary read is pending.
              // Check the same current preference used by normal load().
              const currentLocal = this._fallbackLocalCopy(cleanKey);
              const preferred = currentLocal && (!primary || currentLocal.updatedAt > primary.updatedAt) ? currentLocal : primary;
              if (!this._fallbackSameContent(preferred, storageRecord))
                return fallbackFailed('DELTA_FALLBACK_CONFLICT', 'A different saved copy currently takes precedence.');
            }
          } catch {
            return fallbackFailed('DELTA_FALLBACK_UNVERIFIED', 'The primary was written, but the preferred saved copy could not be confirmed.');
          }
          this._pendingUnsaved.delete(cleanKey);
          this._pendingFallbackErrors.delete(cleanKey);
          return true;
        }
      }
      // Only do the additional reads on the fallback of a failed IDB write;
      // successful IDB and IDB-unavailable local-only saves keep their path.
      if (db) {
        try {
          const primary = await this._fallbackCopy(db, cleanKey);
          const local = this._fallbackLocalCopy(cleanKey);
          const preferred = local && (!primary || local.updatedAt > primary.updatedAt) ? local : primary;
          if (preferred && preferred.updatedAt >= storageRecord.updatedAt
              && this._fallbackSameContent(preferred, storageRecord)) {
            this._pendingUnsaved.delete(cleanKey);
            this._pendingFallbackErrors.delete(cleanKey);
            this.lastError = null;
            return true;
          }
          // load() prefers IDB on equal timestamps; localStorage does not
          // have that tie-break against its own replacement. Keep existing
          // same-timestamp local editing behavior, checking actual readback.
          if ((primary && primary.updatedAt >= storageRecord.updatedAt)
              || (local && local.updatedAt > storageRecord.updatedAt)) {
            return fallbackFailed('DELTA_FALLBACK_CONFLICT', 'A different saved session takes precedence over the proposed fallback.');
          }
        } catch {
          return fallbackFailed('DELTA_FALLBACK_UNVERIFIED', 'Existing saved copies could not be checked safely.');
        }
      }
      // REG-SESSION-OPEN-RECEIPT: an available IDB API whose open failed
      // may still contain a primary. Preserve a fallback as recovery data,
      // but do not attest it until ordinary read precedence can be checked.
      const expectIdb = !!this.indexedDB && typeof this.indexedDB.open === 'function';
      if (!db && expectIdb) {
        try {
          const local = this._fallbackLocalCopy(cleanKey);
          if (local && local.updatedAt > storageRecord.updatedAt && !this._fallbackSameContent(local,storageRecord))
            return fallbackFailed('DELTA_FALLBACK_CONFLICT', 'A newer local saved copy takes precedence.');
        } catch {
          return fallbackFailed('DELTA_FALLBACK_UNVERIFIED', 'The previous local copy could not be confirmed.');
        }
      }
      const ok = this._saveLocalStorage(cleanKey, storageRecord, json, bytes, recentEntry);
      if (ok && expectIdb) {
        // A different tab may have committed since the first read. Verify
        // the normal read precedence before claiming this fallback is saved.
        try {
          const reader = db || await this._openDb();
          if (!reader) return fallbackFailed('DELTA_FALLBACK_UNVERIFIED', 'The fallback was written, but the primary could not be reopened.');
          const primary = await this._fallbackCopy(reader, cleanKey);
          const local = this._fallbackLocalCopy(cleanKey);
          const preferred = local && (!primary || local.updatedAt > primary.updatedAt) ? local : primary;
          if (!this._fallbackSameContent(preferred, storageRecord)) {
            return fallbackFailed('DELTA_FALLBACK_CONFLICT', 'Another saved copy currently takes precedence over the fallback.');
          }
        } catch {
          return fallbackFailed('DELTA_FALLBACK_UNVERIFIED', 'The fallback was written, but the preferred saved copy could not be confirmed.');
        }
      }
      if (ok) {
        this._pendingUnsaved.delete(cleanKey);
        this._pendingFallbackErrors.delete(cleanKey);
      } else {
        // Keep the latest failed record in memory so UI/retry can distinguish
        // an unpersisted draft from an older copy still on disk.
        this._pendingUnsaved.set(cleanKey, storageRecord);
      }
      return ok;
    };

    const pending = this._writeChain.then(task, task);
    this._writeChain = pending.catch(() => false);
    return pending;
  }

  async load(deltaKey) {
    if (typeof deltaKey !== 'string' || !deltaKey.trim()) return null;
    // PR #10214: a save queued while IDB is reading must observe this
    // load's validation result. Keep the record itself off the write chain.
    const task = () => this._load(deltaKey.trim());
    const pending = this._writeChain.then(task, task);
    this._writeChain = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async _load(cleanKey) {
    let idbRecord = null;
    const db = await this._openDb();
    if (db) {
      try {
        const tx = db.transaction([SESSIONS_STORE], 'readonly');
        const done = txDone(tx);
        const [raw] = await Promise.all([idbRequest(tx.objectStore(SESSIONS_STORE).get(cleanKey)), done]);
        if (isSupportedStoredDelta(raw)) {
          idbRecord = hydrateDeltaRecord(raw);
        }
        this._rejectedIdb.delete(cleanKey);
      } catch (error) {
        if (error instanceof DeltaValidationError) {
          this._rejectedIdb.add(cleanKey);
          this._noteStorageFailure(error.code);
        } else recordFallback('delta-session:catch_L1222');
        // Fall through to localStorage fallback.
      }
    }

    let lsRecord = null;
    if (this.localStorage) {
      const lsKey = this._lsKey(cleanKey);
      let rawText;
      try {
        rawText = this.localStorage.getItem(lsKey);
        if (rawText) {
          const parsed = JSON.parse(rawText);
          if (isSupportedLocalDelta(parsed)) {
            lsRecord = hydrateDeltaRecord(parsed);
          } else {
            try { this.localStorage.removeItem(lsKey); } catch { recordFallback('delta-session:catch_L1237'); /* ignore */ }
          }
        }
        this._rejectedLs.delete(cleanKey);
      } catch (error) {
        // REG-PATCH-SESSION-STATE (tests/delta-session.mjs): old overlapping
        // entries without flags are ambiguous. Reject restoration, but keep
        // the original JSON available instead of deleting it as corrupt syntax.
        if (error instanceof DeltaValidationError) {
          this._rejectedLs.add(cleanKey);
          this._noteStorageFailure(error.code);
        } else if (rawText && error instanceof SyntaxError) {
          try { this.localStorage.removeItem(lsKey); } catch { recordFallback('delta-session:catch_L1241'); /* ignore */ }
        } else this._noteStorageFailure('STORAGE_READ_FAILED');
        lsRecord = null;
      }
    }

    if (idbRecord && lsRecord) {
      return Number(lsRecord.updatedAt || 0) > Number(idbRecord.updatedAt || 0) ? lsRecord : idbRecord;
    }
    return idbRecord || lsRecord || null;
  }

  async remove(deltaKey, { canRemove = () => true } = {}) {
    if (typeof deltaKey !== 'string' || !deltaKey.trim()) return false;
    const cleanKey = deltaKey.trim();
    const task = async () => {
      let removed = false;
      const db = await this._openDb();
      if (!canRemove() || (!db && typeof this.indexedDB?.open === 'function')) return false;
      let lsRecents = null;
      let localBefore = null;
      let changedIndex = false;
      const lsKey = this._lsKey(cleanKey);
      const restoreLocalRecent = () => {
        if (!changedIndex) return;
        try {
          if (this.localStorage.getItem(lsKey) === localBefore) this._restoreLsRecent(cleanKey, lsRecents);
        } catch { this._noteStorageFailure('STORAGE_READ_FAILED'); }
      };
      if (this.localStorage) {
        // Check the metadata receipt before touching either copy of the
        // payload. A read error is not an empty index.
        lsRecents = this._readLsRecents({ strict: true });
        if (lsRecents === null) return false;
        try { localBefore = this.localStorage.getItem(lsKey); }
        catch { this._noteStorageFailure('STORAGE_READ_FAILED'); return false; }
        const remaining = lsRecents.filter((r) => r.deltaKey !== cleanKey);
        changedIndex = remaining.length !== lsRecents.length;
        // Only strip the local recents index up front when coordinating with an
        // IDB transaction. In localStorage-only mode, remove the body first.
        if (db && changedIndex && !this._writeLsRecents(remaining)) return false;
      }
      if (db) {
        let tx, done;
        try {
          tx = db.transaction([SESSIONS_STORE, RECENTS_STORE], 'readwrite');
          done = txDone(tx);
          // REG-DELTA-REMOVE-ATOMIC: a synchronous recents.delete failure
          // must abort the already queued session delete in the same transaction.
          void done.catch(()=>{});
          tx.objectStore(SESSIONS_STORE).delete(cleanKey);
          tx.objectStore(RECENTS_STORE).delete(cleanKey);
          await done;
          this._rejectedIdb.delete(cleanKey);
          removed = true;
        } catch {
          if (tx) {
            try { tx.abort?.(); } catch { recordFallback('delta-session:remove-abort'); }
            if (done) await Promise.allSettled([done]);
          }
          recordFallback('delta-session:catch_L1265');
          restoreLocalRecent();
          return false;
        }
      }
      if (db && !canRemove()) {
        restoreLocalRecent();
        return false;
      }
      if (this.localStorage) {
        try {
          if (db) {
            // Another tab may have saved this key while the IDB transaction
            // was pending. Never remove that valid replacement or orphan it
            // from the recents index.
            const latest = this._readLsRecents({ strict: true });
            if (latest === null) {
              restoreLocalRecent();
              return false;
            }
            if (latest.some((row) => row.deltaKey === cleanKey)
                || this.localStorage.getItem(lsKey) !== localBefore) return false;
          }
          this.localStorage.removeItem(lsKey);
          if (!db && changedIndex) {
            const remaining = lsRecents.filter((r) => r.deltaKey !== cleanKey);
            if (!this._writeLsRecents(remaining)) {
              if (localBefore != null) {
                try { this.localStorage.setItem(lsKey, localBefore); }
                catch { this._noteStorageFailure('STORAGE_ROLLBACK_FAILED'); }
              }
              return false;
            }
          }
          this._rejectedLs.delete(cleanKey);
          removed = true;
        } catch {
          recordFallback('delta-session:catch_L1273');
          if (db) restoreLocalRecent();
          return false;
        }
      }
      if (removed) {
        this._pendingUnsaved.delete(cleanKey);
        this._pendingFallbackErrors.delete(cleanKey);
      }
      return removed && !this.isSaveBlocked(cleanKey);
    };
    const pending = this._writeChain.then(task, task);
    this._writeChain = pending.catch(() => false);
    return pending;
  }

  async listRecent({ onlyWithDelta = false, limit = 10 } = {}) {
    const cap = Number.isSafeInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : 10;
    await this._writeChain.catch(() => {});
    let items = null;

    const db = await this._openDb();
    if (db) {
      try {
        const tx = db.transaction([RECENTS_STORE], 'readonly');
        const done = txDone(tx);
        const all = await idbRequest(tx.objectStore(RECENTS_STORE).getAll());
        await done;
        if (Array.isArray(all)) items = all;
      } catch {
        items = null;
      }
    }

    const mergedByKey = new Map();
    const lsItems = this._readLsRecents();
    for (const entry of [...(Array.isArray(items) ? items : []), ...(Array.isArray(lsItems) ? lsItems : [])]) {
      if (!entry || typeof entry.deltaKey !== 'string') continue;
      const prev = mergedByKey.get(entry.deltaKey);
      if (!prev || Number(entry.lastOpenedAt || 0) > Number(prev.lastOpenedAt || 0)) {
        mergedByKey.set(entry.deltaKey, entry);
      }
    }

    const sorted = [...mergedByKey.values()]
      .sort((a, b) => Number(b.lastOpenedAt || 0) - Number(a.lastOpenedAt || 0));

    const filtered = onlyWithDelta
      ? sorted.filter((entry) => Number(entry.savedCount || 0) > 0)
      : sorted;

    return filtered.slice(0, cap).map((entry) => ({ ...entry }));
  }

  async clearAll() {
    const task = async () => {
      let cleared = false;
      const db = await this._openDb();
      if (db) {
        try {
          const tx = db.transaction([SESSIONS_STORE, RECENTS_STORE], 'readwrite');
          tx.objectStore(SESSIONS_STORE).clear();
          tx.objectStore(RECENTS_STORE).clear();
          await txDone(tx);
          this._rejectedIdb.clear();
          cleared = true;
        } catch { recordFallback('delta-session:catch_L1331'); /* fall through */ }
      }
      if (this.localStorage) {
        try {
          const toDelete = [];
          for (let i = 0; i < this.localStorage.length; i++) {
            const k = this.localStorage.key(i);
            if (typeof k === 'string' && k.startsWith(LS_PREFIX)) toDelete.push(k);
          }
          for (const k of toDelete) this.localStorage.removeItem(k);
          this._rejectedLs.clear();
          cleared = true;
        } catch { recordFallback('delta-session:catch_L1342'); /* ignore */ }
      }
      const success = cleared && !this._rejectedIdb.size && !this._rejectedLs.size;
      if (success) this._pendingFallbackErrors.clear();
      return success;
    };
    const pending = this._writeChain.then(task, task);
    this._writeChain = pending.catch(() => false);
    return pending;
  }
}
