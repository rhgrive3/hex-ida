import { instructionLabelQuery } from '../../format.js';
import { isPlainObject } from '../../core/validation.js';
import { queryAddress as addressOf } from '../../core/address.js';
import { discoveryIncompleteReason } from '../../symbols.js';
import { scopedAnalysisHost, scopedImmutableSourceIdentity } from './scoped-host.js';
import { analyzeFunctionCached, resolvePointerBytes, supportsArm64SemanticAnalysis } from '../../analyze.js';
import { prettyName } from '../../rtti.js';
import { buildOverlay } from '../../narrate.js';
import { engineRequired, getEngineMode, wasmObjcClassCallAbi, X86_64_DECOMPILE_MAX_BYTES } from '../../core/hex-engine-bridge.js';
import { decompile, extractArm64Words, standalonePointerView } from '../../decompile.js';
import { resolveCodeSymbolName, displayCachedFunctionName, displayAliases, hasUserFuncNotesOverlay } from '../../decompiler/wasm-user-overlay.js';
import { nativeCppDisplay, annotateCppDisplay } from '../../decompiler/cxx-evidence.js';
import { signedLowReturnWidth } from '../../decompiler/linked-arm64-display.js';
import { decompileOffThread, isReducedDecompileResult } from '../../platform/decompile-rpc.js';
import { irFor } from '../../ir.js';
import { createCxxEvidenceProvider } from '../cxx/project.js';
import { createCxxQueryPlanner, recoverCxxQueryMembers, recoverCxxQueryStages } from '../cxx/query-recovery.js';
import { selectJevRecoveryPlan } from './jev-recovery.js';
import { withCxxReturnedMemberPreference } from './cxx-semantic-preference.js';
import { jevShortlist } from '../../pinpoint.js';
import { buildCTranslationUnit } from './translation-unit.js';
import { inferFunctionTypes, objcDeclaration, objcDisplaySignature } from '../../types.js';
import { loadDataSlots, loadObjcClassCalls } from '../../decompiler/data-slots.js';
import { resolveABIPlugin } from '../../targets/abi/index.js';
import { riscvAbiFromElfFlags } from '../../targets/abi/riscv-lp64.js';
import { X86_SEMANTIC_FUNCTION_MAX_DECODE_BYTES } from '../../targets/architecture/x86_64/semantic-function-contract.js';
import { ANALYSIS_COMPLETENESS, weakestCompleteness } from '../status.js';
import { entryIsNotCode, proveFunctionEnd, trimModelToProvenEnd } from '../function-end-proof.js';
import { PatchSet, overlayFilePatches, overlayVirtualPatches, patchedBackendFor } from '../../patch.js';
import { recordFallback } from '../../core/wasm-telemetry.js';
import { DECOMPILE_PUBLIC_FIELDS, DECOMPILE_INTERNAL_FIELDS } from './decompile-dto-fields.js';

const QUERY_ROUTED_FETCH = Symbol('analysis-query-routed-fetch');
const QUERY_ROUTED_ANALYZE = Symbol('analysis-query-routed-analyze');
const MAX_PAGE = 5_000;
const MAX_FUNCTION_SCAN = 400_000;

const DECOMPILER_QUERY_OPTION_KEYS = Object.freeze([
  'profile',
  'objcSyntax',
  'decompilerTimeBudgetMs',
  'phase8TimeBudgetMs',
  'phase8WorkBudget',
  'renderProvenanceBudget',
  'renderProvenanceBindingBudget',
  'dwarfTypes',
  'functionDwarfTypes',
  'dwarfGlobals',
]);

const normalizeObjcSyntax = (v) => (v === 'c' ? 'c' : 'objc');

const C_TYPE_QUALIFIER_OR_SPECIFIER_WORDS = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned',
  'bool', '_Bool', 'const', 'volatile', 'restrict', 'struct', 'union', 'enum',
  'inline', 'static', 'extern', 'register', 'auto', 'typeof', '__typeof__',
]);

const SINGLE_C_TYPE_ALLOWED_RE = /^[A-Za-z0-9_*&:<>,\[\]()\s]+$/;
const HAS_IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/;
const rebuiltDecompilerByCached = new WeakMap();
const symbolBoundsCache = new WeakMap();
const ELF_MAPPING_SYMBOL_RE = /^\$[adtx](?:\.|$)/;

/**
 * Compact structured-clone-safe symbol-address bounds view for worker
 * `decompileOffThread` calls (avoids cloning 100k symbol names / DWARF maps
 * or throwing DataCloneError on mock `app.symbols` objects with functions).
 */
function symbolBoundsForDecompile(symbols) {
  if (!symbols || typeof symbols !== 'object') return null;
  const rawAddrs = symbols.addrs;
  const hasAddrs = (rawAddrs instanceof BigUint64Array || Array.isArray(rawAddrs)) && rawAddrs.length > 0;
  const rawFuncs = (symbols.funcs instanceof BigUint64Array || Array.isArray(symbols.funcs)) && symbols.funcs.length > 0 ? symbols.funcs : null;
  const rawRenames = Array.isArray(symbols._renameAddrs) && symbols._renameAddrs.length > 0 ? symbols._renameAddrs : null;
  if (!hasAddrs && !rawRenames && !rawFuncs) return null;
  const gen = symbols.gen ?? null;
  const addrLen = hasAddrs ? rawAddrs.length : 0;
  const funcLen = rawFuncs ? rawFuncs.length : 0;
  const renameLen = rawRenames ? rawRenames.length : 0;
  const hit = symbolBoundsCache.get(symbols);
  if (hit && hit.gen === gen && hit.addrLen === addrLen && hit.funcLen === funcLen && hit.renameLen === renameLen) return hit.value;
  let compactAddrs = hasAddrs ? rawAddrs : new BigUint64Array(0);
  if (hasAddrs && Array.isArray(symbols.names) && symbols.names.length === rawAddrs.length) {
    let mappingCount = 0;
    for (let i = 0; i < symbols.names.length; i++) {
      if (typeof symbols.names[i] === 'string' && ELF_MAPPING_SYMBOL_RE.test(symbols.names[i])) mappingCount++;
    }
    if (mappingCount > 0) {
      const filtered = new BigUint64Array(rawAddrs.length - mappingCount);
      let outIdx = 0;
      for (let i = 0; i < rawAddrs.length; i++) {
        if (typeof symbols.names[i] === 'string' && ELF_MAPPING_SYMBOL_RE.test(symbols.names[i])) continue;
        filtered[outIdx++] = BigInt(rawAddrs[i]);
      }
      compactAddrs = filtered;
    }
  }
  const value = {
    addrs: compactAddrs,
    ...(rawFuncs ? { funcs: rawFuncs } : {}),
    ...(rawRenames ? { _renameAddrs: rawRenames.slice() } : {}),
    gen,
  };
  symbolBoundsCache.set(symbols, { gen, addrLen, funcLen, renameLen, value });
  return value;
}

function hasBalancedDelimiters(text) {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') paren++;
    else if (ch === ')') { paren--; if (paren < 0) return false; }
    else if (ch === '[') bracket++;
    else if (ch === ']') { bracket--; if (bracket < 0) return false; }
    else if (ch === '<') angle++;
    else if (ch === '>') {
      if (i > 0 && text[i - 1] === '-') continue;
      angle--;
      if (angle < 0) return false;
    }
  }
  return paren === 0 && bracket === 0 && angle === 0;
}

function hasTopLevelComma(text) {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    else if (ch === '<') angle++;
    else if (ch === '>') {
      if (i > 0 && text[i - 1] === '-') continue;
      angle--;
    } else if (ch === ',' && paren === 0 && bracket === 0 && angle === 0) {
      return true;
    }
  }
  return false;
}

function isValidSingleCType(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s) return false;
  if (/^[0-9]/.test(s)) return false;
  if (!SINGLE_C_TYPE_ALLOWED_RE.test(s)) return false;
  if (!HAS_IDENT_RE.test(s)) return false;
  if (!hasBalancedDelimiters(s)) return false;
  if (s.includes('(') || s.includes(')')) {
    const fnPtr = s.match(/^(.+?)\(\s*\*\s*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*\)\s*\((.*)\)$/);
    if (!fnPtr) return false;
    const retPart = fnPtr[1].trim();
    const argsPart = fnPtr[2].trim();
    if (!retPart || retPart.includes('(') || retPart.includes(')') || !isValidSingleCType(retPart)) return false;
    if (argsPart && argsPart !== 'void') {
      const parts = splitTopLevelParams(argsPart);
      for (const p of parts) {
        if (!p) return false;
        if (p !== '...' && !isValidSingleCType(p)) return false;
      }
    }
    return true;
  }
  if (hasTopLevelComma(s)) return false;
  return true;
}

function splitTopLevelParams(paramStr) {
  const parts = [];
  let current = '';
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let i = 0; i < paramStr.length; i++) {
    const ch = paramStr[i];
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    else if (ch === '<') angle++;
    else if (ch === '>') angle--;
    if (ch === ',' && paren === 0 && bracket === 0 && angle === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

function parseSingleParam(rawParam, index) {
  const s = rawParam.trim();
  if (!s) return null;
  if (s === '...') return { name: '...', type: '...' };
  if (!isValidSingleCType(s)) return null;
  // Function pointer parameter, e.g. `int (*cb)(int)` or `int (*)(int)`
  const fnPtrMatch = s.match(/^(.+?\(\s*\*\s*)([A-Za-z_][A-Za-z0-9_]*)?(\s*\)\s*\(.*\))$/);
  if (fnPtrMatch) {
    const paramName = fnPtrMatch[2] || `a${index + 1}`;
    const typeOnly = `${fnPtrMatch[1].trim()}${fnPtrMatch[3]}`;
    return { name: paramName, type: fnPtrMatch[2] ? typeOnly : s };
  }
  // Trailing identifier after whitespace or pointer/ref sigil
  const trailingMatch = s.match(/^(.*[\s*&])([A-Za-z_][A-Za-z0-9_]*)$/);
  if (trailingMatch) {
    const prefix = trailingMatch[1].trim();
    const ident = trailingMatch[2];
    const isTaggedTypeName = /(?:^|\s)(?:struct|union|enum)$/.test(prefix);
    if (prefix && !isTaggedTypeName && !C_TYPE_QUALIFIER_OR_SPECIFIER_WORDS.has(ident)) {
      return { name: ident, type: prefix };
    }
  }
  return { name: `a${index + 1}`, type: s };
}

function parseCFunctionSignature(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/;+$/, '').trim();
  if (!trimmed || !hasBalancedDelimiters(trimmed)) return null;
  if (!trimmed.endsWith(')')) return null;

  // Find matching '(' for the final ')'
  let depth = 0;
  let openIdx = -1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i];
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return null;

  const head = trimmed.slice(0, openIdx).trim();
  const paramStr = trimmed.slice(openIdx + 1, -1).trim();
  // Function pointer types like `int (*)(int)` or `void (*cb)(int)` end head with `)`
  if (!head || head.endsWith(')')) return null;

  const headMatch = head.match(/^(.*[\s*&])([A-Za-z_~][A-Za-z0-9_]*(?:::[A-Za-z_~][A-Za-z0-9_]*)*)$/);
  if (!headMatch) return null;
  const returnType = headMatch[1].trim();
  const fnName = headMatch[2];
  if (!returnType || !isValidSingleCType(returnType)) return null;

  const params = [];
  if (paramStr && paramStr !== 'void') {
    const parts = splitTopLevelParams(paramStr);
    for (let i = 0; i < parts.length; i++) {
      const parsed = parseSingleParam(parts[i], i);
      if (!parsed) return null;
      params.push(parsed);
    }
  }
  return {
    kind: 'signature',
    returnType,
    name: fnName,
    params,
    parameters: params,
    signature: trimmed,
  };
}

function readNotesTypeEntry(notesTypes, key) {
  if (!notesTypes) return null;
  let raw;
  if (typeof notesTypes.get === 'function') raw = notesTypes.get(key);
  else if (typeof notesTypes === 'object') raw = notesTypes[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function computeUserFunctionPrototype(notesTypes, address, fallbackProto = null) {
  const va = normalizeGlobalEvidenceAddress(address);
  if (va == null || !notesTypes) return { hasUser: false, prototype: fallbackProto };

  const hexKey = '0x' + va.toString(16);
  const decKey = va.toString(10);
  const wholeRaw = readNotesTypeEntry(notesTypes, hexKey) ?? readNotesTypeEntry(notesTypes, decKey);

  let hasUser = false;
  let base = fallbackProto && typeof fallbackProto === 'object' ? { ...fallbackProto } : null;

  if (wholeRaw != null) {
    const sig = parseCFunctionSignature(wholeRaw);
    if (sig) {
      hasUser = true;
      const clonedParams = sig.params.map((p) => ({ ...p }));
      base = {
        ...(base || {}),
        returnType: sig.returnType,
        params: clonedParams,
        parameters: clonedParams,
        signature: sig.signature,
      };
    } else if (isValidSingleCType(wholeRaw)) {
      hasUser = true;
      base = {
        ...(base || {}),
        returnType: wholeRaw,
      };
      delete base.signature;
    }
  }

  const retRaw = readNotesTypeEntry(notesTypes, `${decKey}:ret`);
  if (retRaw != null && isValidSingleCType(retRaw)) {
    hasUser = true;
    base = {
      ...(base || {}),
      returnType: retRaw,
    };
    delete base.signature;
  }

  const slotOverrides = new Map();
  let maxArgIndex = -1;
  for (let i = 0; i < 16; i++) {
    const argRaw = readNotesTypeEntry(notesTypes, `${decKey}:arg${i}`);
    if (argRaw != null && isValidSingleCType(argRaw)) {
      slotOverrides.set(i, argRaw);
      maxArgIndex = i;
    }
  }

  if (slotOverrides.size > 0) {
    hasUser = true;
    const baseParams = Array.isArray(base?.params)
      ? base.params
      : (Array.isArray(base?.parameters) ? base.parameters : []);
    const fbParams = Array.isArray(fallbackProto?.params)
      ? fallbackProto.params
      : (Array.isArray(fallbackProto?.parameters) ? fallbackProto.parameters : []);
    const total = Math.max(baseParams.length, maxArgIndex + 1);
    const params = new Array(total);
    for (let i = 0; i < total; i++) {
      const existing = baseParams[i] ?? fbParams[i] ?? null;
      const existingName = existing && typeof existing === 'object' && existing.name ? existing.name : `a${i + 1}`;
      if (slotOverrides.has(i)) {
        params[i] = {
          ...(existing && typeof existing === 'object' ? existing : {}),
          name: existingName,
          type: slotOverrides.get(i),
        };
      } else if (existing && typeof existing === 'object') {
        params[i] = {
          ...existing,
          name: existingName,
          type: existing.type || 'uint64_t',
        };
      } else {
        params[i] = { name: existingName, type: 'uint64_t' };
      }
    }
    base = {
      ...(base || {}),
      params,
      parameters: params,
    };
    delete base.signature;
  }

  if (hasUser && base) delete base.dwarfIntegerFormals;
  return { hasUser, prototype: hasUser ? base : fallbackProto };
}

export function hasUserFunctionPrototype(notesTypes, address) {
  return computeUserFunctionPrototype(notesTypes, address, null).hasUser;
}

export function resolveUserFunctionPrototype(notesTypes, address, fallbackProto = null) {
  return computeUserFunctionPrototype(notesTypes, address, fallbackProto).prototype;
}

// Alternate bytes and live patches cannot authenticate a source declaration
// attached to the original symbol table, even if an overlay has the same extent.
function queryFunctionPrototype(app, address, options) {
  if (address == null) return null;
  const fallback = app?.symbols?.functionPrototypeAt?.(address) ?? null;
  const prototype = resolveUserFunctionPrototype(app?.notes?.types, address, fallback);
  if (prototype?.dwarfIntegerFormals && (app?.patches?.size || options?.fileBytes || options?.bytes)) {
    const { dwarfIntegerFormals: _omitted, ...others } = prototype;
    return others;
  }
  return prototype;
}

function prototypeSignatureKey(proto) {
  if (!proto || typeof proto !== 'object') return '';
  const params = Array.isArray(proto.params)
    ? proto.params.map((p) => `${p?.type ?? ''}:${p?.name ?? ''}`)
    : null;
  return JSON.stringify({
    returnType: proto.returnType ?? null,
    signature: proto.signature ?? null,
    params,
    ...(proto.dwarfIntResult ? { dwarfIntResult: proto.dwarfIntResult } : {}),
    ...(proto.dwarfIntegerFormals ? { dwarfIntegerFormals: proto.dwarfIntegerFormals } : {}),
    ...(proto.dwarfRetX0 ? { dwarfRetX0: proto.dwarfRetX0 } : {}),
  });
}

// Only pass DWARF facts for actual direct-call targets in this preview, not
// the full debug-symbol table (or prototypes supplied as query arguments).
function linkedDwarfCallEvidence(app, address, insns, includeGp, includeFp) {
  if (address == null || app?.patches?.size > 0 || formatOf(app) !== 'elf' ||
      !Array.isArray(insns) || insns.length > 4096 || addressOf(insns[0]?.address) !== address) return null;
  const words = extractArm64Words(insns);
  if (!words) return null;
  const entries = Object.create(null);
  const callerOverride = hasUserFunctionPrototype(app?.notes?.types, address);
  let count = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const tail = (w >>> 26) === 0b000101;
    if (!tail && (w >>> 26) !== 0b100101) continue;
    const target = address + BigInt(i + ((w << 6) >> 6)) * 4n;
    if (target <= 0n || target > 0xffffffffffffffffn || Object.hasOwn(entries, target.toString())) continue;
    const proto = app?.symbols?.functionPrototypeAt?.(target);
    const witness = (includeFp && proto?.dwarfLinkedScalarFpCall) || (includeGp && proto?.dwarfLinkedGpCall);
    // REG-DWARF-CALL-ABI: only the exact C pointer signature covers
    // sibling branches too. The forwarded GP preview stays BL-only.
    if (!witness || (callerOverride && witness.abi === 'int-const-char-pointer') ||
        (tail && witness.abi !== 'int-const-char-pointer') ||
        hasUserFunctionPrototype(app?.notes?.types, target)) continue;
    entries[target.toString()] = witness;
    if (++count === 32) break;
  }
  return count ? entries : null;
}

function notesOverlayCacheKey(notes) {
  if (!notes) return '0:0';
  return `${notes._revCounter ?? 0}:${notes.count ?? 0}`;
}

function shouldBypassCachedDecompiler(app, result, address, cachedDecompiler) {
  if (!result?.value?.model) return false;
  if (result?.status?.producer === 'canonical-semantic-function') return false;
  if (address != null && (hasUserFunctionPrototype(app?.notes?.types, address) || hasUserFuncNotesOverlay(app?.notes, address))) return true;
  const cachedName = cachedDecompiler?.name ?? result?.value?.name ?? null;
  const currentSymName = address == null ? null : (app?.symbols?.nameAt?.(address) ?? null);
  if (currentSymName != null && cachedName !== currentSymName) return true;
  if ((app?._livePropagationEpoch ?? 0) > 0) return true;
  if (app?._livePropagationEpoch == null && (app?.symbols?.renames?.size ?? 0) > 0) return true;
  if ((app?.patches?.size ?? 0) > 0 || (app?.patches?.version ?? 0) > 0) return true;
  return false;
}


const GLOBAL_EVIDENCE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GLOBAL_EVIDENCE_ADDR_RE = /^(?:0[xX][0-9A-Fa-f]+|\d+)$/;

function normalizeGlobalEvidenceAddress(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!GLOBAL_EVIDENCE_ADDR_RE.test(trimmed)) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

function normalizeGlobalEvidenceEntries(source) {
  if (!source || typeof source !== 'object') return [];
  const entries = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (item && typeof item === 'object') entries.push({ ...item });
    }
    return entries;
  }
  const pairs = source instanceof Map ? source.entries() : Object.entries(source);
  for (const [key, value] of pairs) {
    if (!value || typeof value !== 'object') continue;
    const entry = { ...value };
    if (entry.address == null && normalizeGlobalEvidenceAddress(key) != null) {
      entry.address = key;
    }
    if (entry.name == null && typeof key === 'string' && GLOBAL_EVIDENCE_IDENT_RE.test(key)) {
      entry.name = key;
    }
    entries.push(entry);
  }
  return entries;
}

function mergeGlobalEvidence(primary, secondary) {
  if (primary == null) return secondary ?? null;
  if (secondary == null || secondary === primary) return primary;
  const merged = [];
  const seenNames = new Set();
  const seenAddresses = new Set();
  const addEntry = (entry) => {
    const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : null;
    const addr = normalizeGlobalEvidenceAddress(entry.address);
    if ((name != null && seenNames.has(name)) || (addr != null && seenAddresses.has(addr))) {
      return;
    }
    if (name != null) seenNames.add(name);
    if (addr != null) seenAddresses.add(addr);
    merged.push(entry);
  };
  for (const entry of normalizeGlobalEvidenceEntries(primary)) addEntry(entry);
  for (const entry of normalizeGlobalEvidenceEntries(secondary)) addEntry(entry);
  return merged;
}

// Cache by the immutable source object, then by loaded slice index. An entry
// also records the reader and SymbolIndex identities because either can be
// replaced while an app object or source wrapper is reused.
const SLICE_CXX_PROVIDERS = new WeakMap();
const CXX_QUERY_PLANNERS = new WeakMap();
export const MAX_FULL_FILE_BYTES_CACHE_BYTES = 64 * 1024 * 1024;
const FILE_BYTES_CACHE = new WeakMap();
const FILE_BYTES_LRU = new Map();
const FILE_BYTES_INFLIGHT = new WeakMap();
let fileBytesCacheTotalBytes = 0;
let fileBytesCacheEpoch = 0;
const FILE_BYTES_FINALIZER = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry((token) => {
      const lruEntry = FILE_BYTES_LRU.get(token);
      if (lruEntry) {
        FILE_BYTES_LRU.delete(token);
        fileBytesCacheTotalBytes = Math.max(0, fileBytesCacheTotalBytes - lruEntry.byteLength);
      }
    })
  : null;
const PATCHED_FILE_BYTES_CACHE = new WeakMap();

function sweepDeadFileBytesEntries() {
  for (const [token, lruEntry] of FILE_BYTES_LRU) {
    if (lruEntry.ref && lruEntry.ref.deref() === undefined) {
      FILE_BYTES_LRU.delete(token);
      fileBytesCacheTotalBytes = Math.max(0, fileBytesCacheTotalBytes - lruEntry.byteLength);
    }
  }
}

function getFileBytesCacheEntry(file) {
  const entry = FILE_BYTES_CACHE.get(file);
  if (!entry || entry.epoch !== fileBytesCacheEpoch) return null;
  const lruEntry = FILE_BYTES_LRU.get(entry.token);
  if (!lruEntry) {
    FILE_BYTES_CACHE.delete(file);
    return null;
  }
  return entry;
}

function touchFileBytesCache(file, entry) {
  const lruEntry = FILE_BYTES_LRU.get(entry.token);
  if (lruEntry) {
    FILE_BYTES_LRU.delete(entry.token);
    FILE_BYTES_LRU.set(entry.token, lruEntry);
  }
  return entry.bytes;
}

function storeFileBytesCache(file, bytes) {
  if (!(bytes instanceof Uint8Array)) return;
  if (bytes.byteLength > MAX_FULL_FILE_BYTES_CACHE_BYTES) {
    recordFallback('app_adapter:file_bytes_cache_size_limit');
    return;
  }
  sweepDeadFileBytesEntries();
  const existing = FILE_BYTES_CACHE.get(file);
  if (existing) {
    const oldLru = FILE_BYTES_LRU.get(existing.token);
    if (oldLru) {
      FILE_BYTES_LRU.delete(existing.token);
      fileBytesCacheTotalBytes = Math.max(0, fileBytesCacheTotalBytes - oldLru.byteLength);
    }
    FILE_BYTES_FINALIZER?.unregister(existing.token);
    FILE_BYTES_CACHE.delete(file);
  }
  while (fileBytesCacheTotalBytes + bytes.byteLength > MAX_FULL_FILE_BYTES_CACHE_BYTES && FILE_BYTES_LRU.size > 0) {
    const oldestToken = FILE_BYTES_LRU.keys().next().value;
    const oldest = FILE_BYTES_LRU.get(oldestToken);
    FILE_BYTES_LRU.delete(oldestToken);
    fileBytesCacheTotalBytes = Math.max(0, fileBytesCacheTotalBytes - (oldest?.byteLength ?? 0));
    FILE_BYTES_FINALIZER?.unregister(oldestToken);
    const oldestFile = oldest?.ref?.deref?.();
    if (oldestFile) FILE_BYTES_CACHE.delete(oldestFile);
  }
  const token = {};
  const ref = typeof WeakRef === 'function' ? new WeakRef(file) : null;
  const entry = { bytes, byteLength: bytes.byteLength, token, epoch: fileBytesCacheEpoch };
  FILE_BYTES_CACHE.set(file, entry);
  FILE_BYTES_LRU.set(token, { ref, byteLength: bytes.byteLength });
  fileBytesCacheTotalBytes += bytes.byteLength;
  FILE_BYTES_FINALIZER?.register(file, token, token);
}

export function releaseFileBytesCache(file = undefined) {
  if (file === undefined) {
    fileBytesCacheEpoch += 1;
    for (const [token, lruEntry] of FILE_BYTES_LRU) {
      FILE_BYTES_FINALIZER?.unregister(token);
      const target = lruEntry?.ref?.deref?.();
      if (target) FILE_BYTES_CACHE.delete(target);
    }
    FILE_BYTES_LRU.clear();
    fileBytesCacheTotalBytes = 0;
    return true;
  }
  const existing = FILE_BYTES_CACHE.get(file);
  let deleted = false;
  if (existing) {
    const lruEntry = FILE_BYTES_LRU.get(existing.token);
    if (lruEntry) {
      FILE_BYTES_LRU.delete(existing.token);
      fileBytesCacheTotalBytes = Math.max(0, fileBytesCacheTotalBytes - lruEntry.byteLength);
      deleted = true;
    }
    FILE_BYTES_FINALIZER?.unregister(existing.token);
    FILE_BYTES_CACHE.delete(file);
  }
  FILE_BYTES_INFLIGHT.delete(file);
  return deleted;
}

function overlayFilePatchesCached(patches, fileBytes) {
  if (!(fileBytes instanceof Uint8Array) || !(patches?.size > 0)) return fileBytes;
  if (fileBytes.byteLength > MAX_FULL_FILE_BYTES_CACHE_BYTES) {
    recordFallback('app_adapter:file_bytes_cache_size_limit');
    return overlayFilePatches(patches, fileBytes);
  }
  const version = patches.version ?? 0;
  const size = patches.size ?? 0;
  const cached = PATCHED_FILE_BYTES_CACHE.get(fileBytes);
  if (cached && cached.patches === patches && cached.version === version && cached.size === size) {
    return cached.bytes;
  }
  const patched = overlayFilePatches(patches, fileBytes);
  PATCHED_FILE_BYTES_CACHE.set(fileBytes, { patches, version, size, bytes: patched });
  return patched;
}
const ELF_RELATIVE_RELOCATIONS_CACHE = new WeakMap();
const MAX_ELF_RELOCATIONS = 200_000;
const MAX_ELF_DYNAMIC_ENTRIES = 16_384;

// An explicit interactive operation, separate from ordinary Fast decompilation
// and candidate enumeration. It reuses the scoped query owner's existing
// analysis; the canonical producer remains the sole publication authority.
export async function recoverCxxMembersForQuery(app, phrase, options = {}) {
  if (options.enabled !== true) return {status:'disabled',attempted:[],elapsedMs:0};
  if(options.unpublishedOwnersOnly===true&&options.jevRetrieval===true)
    throw new Error('unpublished-owner extension cannot use remote retrieval');
  if (!supportsArm64SemanticAnalysis(architectureOf(app))) return {status:'unsupported',attempted:[],elapsedMs:0};
  const query=app?.analysisQueries;
  if (!query?.snapshot || !query?.decompile) throw new Error('scoped C++ recovery owner unavailable');
  const snapshot=await query.snapshot({signal:options.signal});
  const entry=ensureCxxEvidenceProviderForApp(app);
  if (!entry) return {status:'unsupported',attempted:[],elapsedMs:0};
  await entry.buildPromise;
  const symbolsGen=app.symbols.gen;
  const checkBinding=()=>{
    if (cxxMemberIndexForApp(app)!==entry.provider.memberIndex() || app.symbols.gen!==symbolsGen) throw new Error('C++ recovery binding changed');
    if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new DOMException('Aborted','AbortError');
  };
  checkBinding();
  let cached=CXX_QUERY_PLANNERS.get(entry.provider);
  const planningPolicy=options.planningPolicy??'legacy';
  if (!cached || cached.symbolsGen!==app.symbols.gen || cached.planner.planningPolicy!==planningPolicy) {
    const planner=createCxxQueryPlanner({symbols:app.symbols,classEvidence:entry.provider.classEvidence(),
      isExecutable:address=>Boolean(app.executableRegionFor?.(address)),planningPolicy});
    cached={symbolsGen:app.symbols.gen,planner};CXX_QUERY_PLANNERS.set(entry.provider,cached);
  }
  const maxFunctions=options.maxFunctions??8;
  const selection=await selectJevRecoveryPlan(phrase,cached.planner,{enabled:options.jevRetrieval===true,
    client:options.jevClient,signal:options.signal,timeoutMs:options.jevTimeoutMs,maxFunctions,
    requestPolicy:options.jevRequestPolicy,maxDeclaredSizeBytes:options.maxDeclaredSizeBytes,
    isCurrent:()=>{checkBinding();return true;}});
  checkBinding();
  let plan=options.unpublishedOwnersOnly===true?cached.planner.plan(phrase,{maxFunctions,
    excludeOwners:new Set([...entry.provider.memberIndex().classes.values()].map(cls=>cls.name))}):selection.plan;
  // An extension after a captured local result has no deterministic fallback
  // work to do: API failure must leave the existing Hex result unchanged.
  if(options.requireJevSelection===true&&selection.source!=='jev-retrieval')plan=[];
  if(options.maxDeclaredSizeBytes!=null) {
    const bound=options.maxDeclaredSizeBytes;
    if(!Number.isSafeInteger(bound)||bound<4||bound>16384)throw new Error('invalid C++ selected-function extent budget');
    // Unknown extents fail closed; the declared extent is scheduling metadata,
    // never proof of a member, ownership, type, or source layout.
    plan=plan.filter(row=>typeof row.declaredSizeBytes==='bigint'&&row.declaredSizeBytes>0n
      &&row.declaredSizeBytes<=BigInt(bound));
  }
  const beforeCount=entry.provider.memberIndex().fieldCount,beforeRevision=entry.provider.memberIndex().revision;
  if(options.planOnly===true)return {status:'planned',attempted:[],elapsedMs:0,plan,
    retrievalSource:selection.source,selectedAddress:selection.selectedAddress,selectedClass:selection.selectedClass,
    functionCount:cached.planner.functionCount,beforeCount,beforeRevision,afterCount:beforeCount,
    afterRevision:beforeRevision,candidateCount:beforeCount};
  const result=await recoverCxxQueryMembers({...options,plan,snapshot,maxFunctions,
    decompile:async(bound,address,queryOptions)=>{
      checkBinding();
      const method=options.evidenceOnly===true?'cxxMembers':'decompile';
      if(typeof query[method]!=='function')throw new Error('scoped C++ recovery producer unavailable');
      const value=await query[method](bound,address,
        {...queryOptions,typedArgumentRecovery:['value-accessor-v3','object-context-v4','semantic-retrieval-v5'].includes(planningPolicy)});
      checkBinding();return value;
    }});
  checkBinding();
  const index=cxxMemberIndexForApp(app);
  return {...result,plan,retrievalSource:selection.source,selectedAddress:selection.selectedAddress,
    selectedClass:selection.selectedClass,functionCount:cached.planner.functionCount,beforeCount,beforeRevision,
    afterCount:index.fieldCount,afterRevision:index.revision,candidateCount:index.fieldCount};
}

// Prospective interactive extension. Still explicitly opt-in: evaluation must
// justify any default activation. A real selector may request one small existing
// Fast function; only canonical publication can create the resulting members.
export async function recoverCxxMemberWithJev(app,phrase,options={}) {
  if(typeof options.captureBaseline!=='function'||typeof options.captureCurrent!=='function')
    throw new Error('bound local result callbacks required');
  const symbols=app?.symbols,generation=symbols?.gen,index=cxxMemberIndexForApp(app),backend=app?.backend;
  const backendGeneration=backend?.gen??backend?.analysisEpoch??null,slice=storeValue(app,'sliceIndex')??0,
    source=backend?.file??storeValue(app,'file'),queryOwner=app?.analysisQueries,architecture=architectureOf(app);
  let boundIndex=index;
  const current=()=>app?.symbols===symbols&&symbols?.gen===generation&&app?.backend===backend
    &&(backend?.gen??backend?.analysisEpoch??null)===backendGeneration
    &&(storeValue(app,'sliceIndex')??0)===slice&&(backend?.file??storeValue(app,'file'))===source
    &&app?.analysisQueries===queryOwner&&architectureOf(app)===architecture
    &&(!boundIndex||cxxMemberIndexForApp(app)===boundIndex);
  const check=()=>{if(options.signal?.aborted)throw options.signal.reason instanceof Error?options.signal.reason:new DOMException('Aborted','AbortError');
    if(!current())throw new Error('C++ semantic retrieval binding changed');};
  check();const baseline=await options.captureBaseline();check();
  const unchanged=reason=>({result:baseline,recovery:null,reason});
  if(options.enabled!==true||options.mode!=='partial'||typeof options.jevClient?.call!=='function')
    return unchanged('disabled-or-unsupported-mode');
  if(!baseline||['confirmed','likely'].includes(baseline.verdict)
    ||!Array.isArray(baseline.candidates)
    ||baseline.candidates.some(c=>c.source!=='cxx'||c.anonymous!==true||c.askedByName))
    return unchanged('preserve-local-result');
  const recovery=await recoverCxxMembersForQuery(app,phrase,{...options,enabled:true,
    planningPolicy:'semantic-retrieval-v5',jevRetrieval:true,requireJevSelection:true,
    maxFunctions:1,maxDeclaredSizeBytes:256});
  check();
  boundIndex=cxxMemberIndexForApp(app);
  if(!recovery.attempted.length)return {result:baseline,recovery,reason:'no-selected-function-analysis'};
  const local=await options.captureCurrent();check();
  // Additional canonical observations remain published, including genuine
  // contradictions. Keep the captured top only while its current identity
  // remains valid; never silently mask conflicting new binary evidence.
  const prior=baseline.top&&local.candidates?.find(c=>c.key===baseline.top.key
    &&c.offset===baseline.top.offset&&c.size===baseline.top.size&&!c.field?.conflict);
  const retained=prior&&!['confirmed','likely'].includes(local.verdict)
    ?{...local,top:prior,candidates:[prior,...local.candidates.filter(c=>c!==prior)],
      runnerUp:local.candidates.find(c=>c!==prior)??null,margin:null,marginRatio:null,
      changeSites:prior.sites??[]}:local;
  const result=withCxxReturnedMemberPreference(retained,{source:recovery.retrievalSource,
    selectedAddress:recovery.selectedAddress,selectedClass:recovery.selectedClass},symbols,cxxMemberIndexForApp(app),
    {baseline,mode:options.mode,isCurrent:current,shortlist:jevShortlist(local.candidates,{max:255})});
  check();
  return {result,recovery,reason:result===retained?'no-unique-canonical-return':'selected-canonical-return',
    baselineIdentityInvalidated:Boolean(baseline.top&&!prior)};
}

export async function recoverCxxMembersForSemanticQuery(app,phrase,options={}) {
  const symbols=app?.symbols,symbolsGen=symbols?.gen;
  let index=null;
  return recoverCxxQueryStages({enabled:options.enabled===true,query:phrase,
    maxElapsedMs:options.maxElapsedMs??15000,
    primary:async()=>{
      const result=await recoverCxxMembersForQuery(app,phrase,{...options,planningPolicy:'value-accessor-v3',jevRetrieval:false});
      index=cxxMemberIndexForApp(app);return result;
    },
    captureBaseline:options.captureBaseline,
    owners:()=>[...(index?.classes.values()??[])].filter(cls=>cls.ivars.some(field=>!field.conflict)).map(cls=>cls.name),
    extend:(_priorOwners,remaining)=>recoverCxxMembersForQuery(app,phrase,{...options,planningPolicy:'object-context-v4',
      jevRetrieval:false,unpublishedOwnersOnly:true,maxElapsedMs:remaining}),
    isCurrent:()=>app?.symbols===symbols&&symbols?.gen===symbolsGen&&cxxMemberIndexForApp(app)===index});
}

// Publication only: a Pinpoint request must not build an index or reanalyze
// functions. The existing decompile producer fills the member lattice.
export function cxxMemberIndexForApp(app) {
  const backend = app?.backend;
  const source = backend?.file ?? storeValue(app, 'file');
  const key = source && (typeof source === 'object' || typeof source === 'function') ? source : backend;
  const entry = key && SLICE_CXX_PROVIDERS.get(key)?.get(String(storeValue(app, 'sliceIndex') ?? 0));
  if (!entry || entry.backend !== backend || entry.symbols !== app?.symbols
    || entry.symbolsGeneration !== (app?.symbols?.gen ?? null)
    || entry.backendGeneration !== (backend?.gen ?? backend?.analysisEpoch ?? null)
    || entry.architecture !== (architectureOf(app) ?? 'arm64')) return null;
  return entry.provider.memberIndex();
}

function ensureCxxEvidenceProviderForApp(app) {
  const symbols = app?.symbols ?? null;
  const backend = app?.backend ?? null;
  if (!symbols || typeof symbols !== 'object' || !backend || typeof backend.readAt !== 'function') return null;
  const sliceIndex = storeValue(app, 'sliceIndex') ?? 0;
  const architecture = architectureOf(app) ?? 'arm64';
  const pointerBytes = architecture === 'arm64_32' ? 4 : 8;
  const source = backend.file ?? storeValue(app, 'file');
  const sourceKey = source && (typeof source === 'object' || typeof source === 'function')
    ? source
    : backend;
  if (!sourceKey || (typeof sourceKey !== 'object' && typeof sourceKey !== 'function')) return null;
  let slices = SLICE_CXX_PROVIDERS.get(sourceKey);
  if (!slices) {
    slices = new Map();
    SLICE_CXX_PROVIDERS.set(sourceKey, slices);
  }
  const sliceKey = String(sliceIndex);
  const backendGeneration = backend.gen ?? backend.analysisEpoch ?? null;
  const symbolsGeneration = symbols.gen ?? null;
  let entry = slices.get(sliceKey);
  if (entry && (entry.backend !== backend || entry.symbols !== symbols || entry.symbolsGeneration !== symbolsGeneration
    || entry.backendGeneration !== backendGeneration
    || entry.architecture !== architecture || entry.pointerBytes !== pointerBytes)) entry = null;
  if (!entry) {
    const read = async (addr, len) => {
      try {
        const result = await backend.readAt(addr, len);
        return result?.found ? result.bytes : null;
      } catch {
        return null;
      }
    };
    const provider = createCxxEvidenceProvider({
      symbols,
      read,
      pointerBytes,
      architecture,
      snapshotId: `${typeof backend.binaryId === 'string' && backend.binaryId.trim() ? backend.binaryId : 'binary'}:slice:${sliceKey}`,
      maxClasses: 2500,
      maxSlots: 128,
      maxReads: 8192,
    });
    const buildPromise = provider.build().catch(() => null);
    entry = { provider, buildPromise, backend, symbols, symbolsGeneration, backendGeneration, architecture, pointerBytes };
    slices.set(sliceKey, entry);
  }
  return entry;
}

function fileSourceForApp(app) {
  return app?.backend?.file ?? storeValue(app, 'file') ?? null;
}

function cachedFileBytesForApp(app) {
  const file = fileSourceForApp(app);
  if (!file) return null;
  if (file instanceof Uint8Array) return file;
  if (file instanceof ArrayBuffer) return new Uint8Array(file);
  if (typeof file === 'object' || typeof file === 'function') {
    const cached = getFileBytesCacheEntry(file);
    if (cached && cached.bytes instanceof Uint8Array) {
      return touchFileBytesCache(file, cached);
    }
  }
  return null;
}

async function ensureFileBytesForApp(app, options = {}) {
  throwIfAborted(options.signal);
  const explicit = options.fileBytes ?? options.bytes ?? null;
  if (explicit instanceof Uint8Array) return explicit;
  const file = fileSourceForApp(app);
  if (!file) return null;
  let rawBytes = null;
  if (file instanceof Uint8Array) {
    rawBytes = file;
  } else if (file instanceof ArrayBuffer) {
    rawBytes = new Uint8Array(file);
  } else {
    if ((typeof file !== 'object' && typeof file !== 'function') || typeof file.arrayBuffer !== 'function') {
      return null;
    }
    const declaredSize = Number(file.size);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_FULL_FILE_BYTES_CACHE_BYTES) {
      recordFallback('app_adapter:file_bytes_cache_size_limit');
      return null;
    }
    const cached = getFileBytesCacheEntry(file);
    if (cached && cached.bytes instanceof Uint8Array) {
      rawBytes = touchFileBytesCache(file, cached);
    } else {
      const inflight = FILE_BYTES_INFLIGHT.get(file);
      if (inflight && typeof inflight.then === 'function') {
        rawBytes = await inflight;
        throwIfAborted(options.signal);
      } else {
        const taskEpoch = fileBytesCacheEpoch;
        let task = null;
        task = Promise.resolve()
          .then(() => file.arrayBuffer())
          .then((buf) => {
            let bytes = null;
            if (buf instanceof Uint8Array) bytes = buf;
            else if (buf instanceof ArrayBuffer) bytes = new Uint8Array(buf);
            else if (ArrayBuffer.isView(buf)) bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            const isCurrent = FILE_BYTES_INFLIGHT.get(file) === task;
            if (isCurrent) FILE_BYTES_INFLIGHT.delete(file);
            if (bytes) {
              if (bytes.byteLength > MAX_FULL_FILE_BYTES_CACHE_BYTES) {
                recordFallback('app_adapter:file_bytes_cache_size_limit');
                return null;
              }
              if (isCurrent && taskEpoch === fileBytesCacheEpoch) {
                storeFileBytesCache(file, bytes);
              }
            }
            return bytes;
          })
          .catch(() => {
            if (FILE_BYTES_INFLIGHT.get(file) === task) FILE_BYTES_INFLIGHT.delete(file);
            return null;
          });
        FILE_BYTES_INFLIGHT.set(file, task);
        rawBytes = await task;
        throwIfAborted(options.signal);
      }
    }
  }
  if (rawBytes instanceof Uint8Array && app?.patches?.size > 0) {
    return overlayFilePatchesCached(app.patches, rawBytes);
  }
  return rawBytes;
}

function currentPlatformSlice(app) {
  const slices = app?.backend?.platformInfo?.slices;
  if (!Array.isArray(slices) || !slices.length) return null;
  const index = validSliceIndex(storeValue(app, 'sliceIndex'));
  if (index !== null && index >= 0 && slices[index]) return slices[index];
  return slices[0] ?? null;
}

function normalizeRegionAsSection(region) {
  if (!region || typeof region !== 'object') return null;
  const addr = region.addr ?? region.vaddr ?? region.va ?? region.start ?? region.address ?? region.vmAddr ?? null;
  const zerofill = region.zerofill === true || region.nobits === true;
  const size = (zerofill && (region.size == null || region.size === 0 || region.size === 0n))
    ? (region.declaredSize ?? region.memsz ?? region.size)
    : (region.size ?? region.memsz ?? region.declaredSize ?? region.length ?? null);
  if (addr == null || size == null) return region;
  const fileOffset = region.offset ?? region.fileOffset ?? null;
  const readOnly = region.readOnly === true || region.readonly === true
    || (region.read === true && region.write === false && region.exec === false);
  return {
    ...region,
    addr,
    size,
    ...(fileOffset != null ? { offset: fileOffset, fileOffset } : {}),
    ...(zerofill ? { nobits: true, zerofill: true } : {}),
    ...(readOnly ? { readOnly: true } : {}),
  };
}

function parseElfRelativeRelocations(fileBytes) {
  if (!(fileBytes instanceof Uint8Array)) return [];
  const cached = ELF_RELATIVE_RELOCATIONS_CACHE.get(fileBytes);
  if (cached) return cached;
  const relocations = [];
  try {
    const byteLen = fileBytes.byteLength;
    if (byteLen < 64) {
      ELF_RELATIVE_RELOCATIONS_CACHE.set(fileBytes, relocations);
      return relocations;
    }
    if (fileBytes[0] !== 0x7f || fileBytes[1] !== 0x45 || fileBytes[2] !== 0x4c || fileBytes[3] !== 0x46) {
      ELF_RELATIVE_RELOCATIONS_CACHE.set(fileBytes, relocations);
      return relocations;
    }
    if (fileBytes[4] !== 2) {
      ELF_RELATIVE_RELOCATIONS_CACHE.set(fileBytes, relocations);
      return relocations;
    }
    const dataEncoding = fileBytes[5];
    if (dataEncoding !== 1 && dataEncoding !== 2) {
      ELF_RELATIVE_RELOCATIONS_CACHE.set(fileBytes, relocations);
      return relocations;
    }
    const le = dataEncoding === 1;
    const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, byteLen);
    const machine = view.getUint16(18, le);
    let targetRelocType = null;
    let targetTypeName = null;
    if (machine === 183) {
      targetRelocType = 1027;
      targetTypeName = 'R_AARCH64_RELATIVE';
    } else if (machine === 62) {
      targetRelocType = 8;
      targetTypeName = 'R_X86_64_RELATIVE';
    } else {
      ELF_RELATIVE_RELOCATIONS_CACHE.set(fileBytes, relocations);
      return relocations;
    }

    const byteLenBig = BigInt(byteLen);
    const MAX_ELF_RELOCATIONS_SCANNED = MAX_ELF_RELOCATIONS * 2;
    let scannedEntries = 0;
    const seenSpans = new Set();
    const seen = new Set();
    const scanRelaTable = (tableOffset, tableSize, entSize) => {
      if (relocations.length >= MAX_ELF_RELOCATIONS || scannedEntries >= MAX_ELF_RELOCATIONS_SCANNED) return;
      if (tableOffset < 0n || tableSize <= 0n || entSize < 24n) return;
      if (tableOffset > byteLenBig || tableSize > byteLenBig - tableOffset) return;
      const spanKey = `${tableOffset}:${tableSize}:${entSize}`;
      if (seenSpans.has(spanKey)) return;
      seenSpans.add(spanKey);
      const countBig = tableSize / entSize;
      const remainingScanned = BigInt(MAX_ELF_RELOCATIONS_SCANNED - scannedEntries);
      const limit = Number(countBig < remainingScanned ? countBig : remainingScanned);
      for (let i = 0; i < limit; i += 1) {
        if (relocations.length >= MAX_ELF_RELOCATIONS || scannedEntries >= MAX_ELF_RELOCATIONS_SCANNED) break;
        scannedEntries += 1;
        const entryOffBig = tableOffset + BigInt(i) * entSize;
        if (entryOffBig + 24n > byteLenBig) break;
        const off = Number(entryOffBig);
        const rInfo = view.getBigUint64(off + 8, le);
        const rType = Number(rInfo & 0xffffffffn);
        if (rType !== targetRelocType) continue;
        const rOffset = view.getBigUint64(off, le);
        if (seen.has(rOffset)) continue;
        seen.add(rOffset);
        const rAddend = view.getBigUint64(off + 16, le);
        relocations.push({ type: targetTypeName, address: rOffset, target: rAddend });
      }
    };

    const ePhoff = view.getBigUint64(32, le);
    const eShoff = view.getBigUint64(40, le);
    const ePhentsize = view.getUint16(54, le);
    const ePhnum = view.getUint16(56, le);
    const eShentsize = view.getUint16(58, le);
    const eShnum = view.getUint16(60, le);

    if (eShoff > 0n && eShnum > 0 && eShentsize >= 64) {
      const shTableSize = BigInt(eShnum) * BigInt(eShentsize);
      if (eShoff <= byteLenBig && shTableSize <= byteLenBig - eShoff) {
        for (let i = 0; i < eShnum; i += 1) {
          const shOffBig = eShoff + BigInt(i) * BigInt(eShentsize);
          if (shOffBig + 64n > byteLenBig) break;
          const sh = Number(shOffBig);
          const shType = view.getUint32(sh + 4, le);
          if (shType !== 4) continue; // SHT_RELA
          const secOffset = view.getBigUint64(sh + 24, le);
          const secSize = view.getBigUint64(sh + 32, le);
          const rawEntSize = view.getBigUint64(sh + 56, le);
          const entSize = rawEntSize === 0n ? 24n : rawEntSize;
          scanRelaTable(secOffset, secSize, entSize);
        }
      }
    }

    if (ePhoff > 0n && ePhnum > 0 && ePhentsize >= 56) {
      const phTableSize = BigInt(ePhnum) * BigInt(ePhentsize);
      if (ePhoff <= byteLenBig && phTableSize <= byteLenBig - ePhoff) {
        const ptLoads = [];
        let dynSeg = null;
        for (let i = 0; i < ePhnum; i += 1) {
          const phOffBig = ePhoff + BigInt(i) * BigInt(ePhentsize);
          if (phOffBig + 56n > byteLenBig) break;
          const ph = Number(phOffBig);
          const pType = view.getUint32(ph, le);
          const pOffset = view.getBigUint64(ph + 8, le);
          const pVaddr = view.getBigUint64(ph + 16, le);
          const pFilesz = view.getBigUint64(ph + 32, le);
          if (pType === 1 && pFilesz > 0n && pOffset <= byteLenBig && pFilesz <= byteLenBig - pOffset) {
            ptLoads.push({ pOffset, pVaddr, pFilesz });
          } else if (pType === 2 && !dynSeg && pFilesz >= 16n && pOffset <= byteLenBig && pFilesz <= byteLenBig - pOffset) {
            dynSeg = { pOffset, pFilesz };
          }
        }
        if (dynSeg && ptLoads.length > 0) {
          let relaVaddr = null;
          let relaSize = null;
          let relaEnt = 24n;
          const dynCountBig = dynSeg.pFilesz / 16n;
          const dynLimit = Number(dynCountBig < BigInt(MAX_ELF_DYNAMIC_ENTRIES) ? dynCountBig : BigInt(MAX_ELF_DYNAMIC_ENTRIES));
          for (let i = 0; i < dynLimit; i += 1) {
            const dynOffBig = dynSeg.pOffset + BigInt(i) * 16n;
            if (dynOffBig + 16n > byteLenBig) break;
            const off = Number(dynOffBig);
            const dTag = view.getBigInt64(off, le);
            if (dTag === 0n) break; // DT_NULL
            const dVal = view.getBigUint64(off + 8, le);
            if (dTag === 7n) relaVaddr = dVal; // DT_RELA
            else if (dTag === 8n) relaSize = dVal; // DT_RELASZ
            else if (dTag === 9n && dVal >= 24n) relaEnt = dVal; // DT_RELAENT
          }
          if (relaVaddr != null && relaSize != null && relaSize > 0n) {
            for (const seg of ptLoads) {
              if (relaVaddr >= seg.pVaddr && relaVaddr < seg.pVaddr + seg.pFilesz) {
                const delta = relaVaddr - seg.pVaddr;
                const fileOff = seg.pOffset + delta;
                const maxAvail = seg.pFilesz - delta;
                if (relaSize <= maxAvail) {
                  scanRelaTable(fileOff, relaSize, relaEnt);
                }
                break;
              }
            }
          }
        }
      }
    }
  } catch { recordFallback('app-adapter:catch_L898');
    // Fail closed on malformed ELF bytes.
  }
  ELF_RELATIVE_RELOCATIONS_CACHE.set(fileBytes, relocations);
  return relocations;
}

function normalizeArchitectureId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'aarch64') return 'arm64';
  if (trimmed === 'amd64') return 'x86_64';
  return trimmed;
}

function architectureDecompilerOptions(app, model, resultValue = null, options = {}) {
  const slice = currentSlice(app);
  const platformSlice = currentPlatformSlice(app);
  const rawArch = options.architectureId ?? options.architecture ?? options.arch
    ?? resultValue?.architectureId ?? resultValue?.architecture ?? resultValue?.arch
    ?? model?.architectureId ?? model?.architecture ?? model?.arch
    ?? (architectureOf(app) || null)
    ?? slice?.arch ?? slice?.architecture ?? slice?.architectureId
    ?? platformSlice?.capability?.architecture ?? platformSlice?.arch ?? platformSlice?.architecture
    ?? app?.backend?.platformInfo?.capability?.architecture
    ?? app?.architectureId ?? app?.architecture ?? app?.arch ?? null;
  const architectureId = normalizeArchitectureId(rawArch);
  const abiAdapter = options.abiAdapter ?? resultValue?.abiAdapter ?? model?.abiAdapter ?? app?.abiAdapter ?? null;
  return {
    ...(architectureId ? { architectureId } : {}),
    ...(abiAdapter ? { abiAdapter } : {}),
  };
}

/**
 * Binary access for a decompile outside the query path (the legacy sheet):
 * the same file bytes, sections and readers the query route passes, so call
 * arity and string reads do not depend on which screen asked.
 */
export async function imageDecompilerOptionsForApp(app, model, options = {}) {
  const cachedFileBytes = await ensureFileBytesForApp(app, options);
  return imageDecompilerOptions(app, model, cachedFileBytes ? { ...options, fileBytes: options.fileBytes ?? cachedFileBytes } : options);
}

function imageDecompilerOptions(app, model, options = {}) {
  const slice = currentSlice(app);
  const platformSlice = currentPlatformSlice(app);
  const info = currentInfo(app);
  const image = app?.image ?? app?.backend?.image ?? storeValue(app, 'image') ?? null;
  const regions = options.regions ?? model?.regions ?? slice?.regions ?? platformSlice?.regions
    ?? storeValue(app, 'regions') ?? image?.regions ?? app?.backend?.regions ?? app?.regions ?? null;
  const explicitSections = options.sections ?? model?.sections ?? slice?.sections ?? platformSlice?.sections ?? info?.sections
    ?? storeValue(app, 'sections') ?? image?.sections ?? app?.backend?.sections ?? app?.sections ?? null;
  const sections = explicitSections
    ?? (Array.isArray(regions) && regions.length ? regions.map(normalizeRegionAsSection).filter(Boolean) : null);
  const rawFileBytes = options.fileBytes ?? options.bytes ?? model?.fileBytes ?? model?.bytes
    ?? slice?.fileBytes ?? slice?.bytes ?? platformSlice?.fileBytes ?? platformSlice?.bytes
    ?? info?.fileBytes ?? info?.bytes
    ?? storeValue(app, 'fileBytes') ?? storeValue(app, 'bytes')
    ?? image?.fileBytes ?? image?.bytes ?? app?.backend?.fileBytes ?? app?.backend?.bytes
    ?? app?.fileBytes ?? app?.bytes ?? cachedFileBytesForApp(app) ?? null;
  const fileBytes = !(options.fileBytes ?? options.bytes) && rawFileBytes instanceof Uint8Array && app?.patches?.size > 0
    ? overlayFilePatchesCached(app.patches, rawFileBytes)
    : rawFileBytes;
  const explicitRelocations = options.relocations ?? model?.relocations ?? slice?.relocations ?? slice?.info?.relocations ?? platformSlice?.relocations ?? info?.relocations
    ?? storeValue(app, 'relocations') ?? image?.relocations ?? app?.backend?.relocations ?? app?.relocations ?? null;
  const parsedRelocations = explicitRelocations == null && fileBytes instanceof Uint8Array
    ? (() => {
        const cache = (imageDecompilerOptions.__elfRelocCache ||= new WeakMap());
        if (cache.has(fileBytes)) return cache.get(fileBytes);
        const parsed = parseElfRelativeRelocations(fileBytes);
        cache.set(fileBytes, parsed);
        return parsed;
      })()
    : null;
  const relocations = explicitRelocations ?? (parsedRelocations?.length ? parsedRelocations : null);
  const rawReadBytes = options.readBytes
    ?? (typeof model?.readBytes === 'function' ? model.readBytes.bind(model) : null)
    ?? (typeof image?.readBytes === 'function' ? image.readBytes.bind(image) : null)
    ?? (typeof app?.readBytes === 'function' ? app.readBytes.bind(app) : null)
    ?? (typeof app?.backend?.readBytes === 'function' ? app.backend.readBytes.bind(app.backend) : null);
  const rawReadByte = options.readByte
    ?? (typeof model?.readByte === 'function' ? model.readByte.bind(model) : null)
    ?? (typeof image?.readByte === 'function' ? image.readByte.bind(image) : null)
    ?? (typeof app?.readByte === 'function' ? app.readByte.bind(app) : null)
    ?? (typeof app?.backend?.readByte === 'function' ? app.backend.readByte.bind(app.backend) : null);
  const patchRegions = regions ?? storeValue(app, 'regions') ?? [];
  const readBytes = !options.readBytes && typeof rawReadBytes === 'function' && app?.patches?.size > 0
    ? (addr, len) => {
        const res = rawReadBytes(addr, len);
        if (res && typeof res.then === 'function') {
          return res.then((buf) => (buf instanceof Uint8Array ? overlayVirtualPatches(app.patches, patchRegions, addr, buf) : buf));
        }
        return res instanceof Uint8Array ? overlayVirtualPatches(app.patches, patchRegions, addr, res) : res;
      }
    : rawReadBytes;
  const readByte = !options.readByte && typeof rawReadByte === 'function' && app?.patches?.size > 0
    ? (addr) => {
        const res = rawReadByte(addr);
        if (res && typeof res.then === 'function') {
          return res.then((b) => (typeof b === 'number' ? overlayVirtualPatches(app.patches, patchRegions, addr, new Uint8Array([b]))[0] : b));
        }
        return typeof res === 'number' ? overlayVirtualPatches(app.patches, patchRegions, addr, new Uint8Array([res]))[0] : res;
      }
    : rawReadByte;
  const stringFor = options.stringFor
    ?? (typeof model?.stringFor === 'function' ? model.stringFor.bind(model) : null)
    ?? (typeof image?.stringFor === 'function' ? image.stringFor.bind(image) : null)
    ?? (typeof app?.stringFor === 'function' ? app.stringFor.bind(app) : null)
    ?? (typeof app?.backend?.stringFor === 'function' ? app.backend.stringFor.bind(app.backend) : null);
  const addressRefs = options.addressRefs ?? model?.addressRefs ?? slice?.addressRefs ?? platformSlice?.addressRefs ?? app?.addressRefs ?? null;
  return {
    ...(sections != null ? { sections } : {}),
    ...(regions != null ? { regions } : {}),
    ...(relocations != null ? { relocations } : {}),
    ...(fileBytes != null ? { fileBytes } : {}),
    ...(typeof readBytes === 'function' ? { readBytes } : {}),
    ...(typeof readByte === 'function' ? { readByte } : {}),
    ...(typeof stringFor === 'function' ? { stringFor } : {}),
    ...(addressRefs != null ? { addressRefs } : {}),
  };
}

export function decompilerOptionsFromQuery(options = {}) {
  if (!options || typeof options !== 'object') return {};
  const forwarded = {};
  for (const key of DECOMPILER_QUERY_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(options, key)) forwarded[key] = options[key];
  }
  return forwarded;
}

function decompilerQueryOptionsKey(options = {}) {
  const opts = decompilerOptionsFromQuery(options);
  const keys = Object.keys(opts).sort();
  if (!keys.length) return '';
  return keys.map((k) => `${k}:${String(opts[k])}`).join(',');
}

function cxxIndexCacheKey(app, options = {}) {
  if (!supportsArm64SemanticAnalysis(architectureOf(app))) return 'none';
  const entry = ensureCxxEvidenceProviderForApp(app);
  const settled = entry?.__settled === true ? '1' : '0';
  const awaitCxx = options?.awaitCxxIndex === true ? '1' : '0';
  return `${settled}:${awaitCxx}`;
}

function storeValue(app, key) {
  try { return typeof app?.store?.get === 'function' ? app.store.get(key) : (app?.store?.[key] ?? null); }
  catch { return null; }
}

const functionId = (value) => value == null ? null : `0x${BigInt(value).toString(16)}`;

function nonNegativeSafeInteger(value, fallback = 0) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

// Snapshot identity generations are authority-bearing: an explicitly present
// invalid value must never collapse into another valid generation (e.g. 0).
// Only a missing value falls back to the default.
function identityGeneration(value, code) {
  if (value == null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError(code);
  return value;
}

function positiveSafeIntegerScalar(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'bigint') return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  return null;
}

function abortError(signal, fallback = 'Analysis query aborted') {
  const reason = signal?.reason;
  let message = fallback;
  if (reason instanceof Error) {
    try { message = reason.message || String(reason) || fallback; } catch { recordFallback('app-adapter:catch_L1094'); /* use fallback */ }
  } else if (reason != null) {
    try { message = String(reason) || fallback; } catch { recordFallback('app-adapter:catch_L1096'); /* use fallback */ }
  }
  // Never mutate signal.reason: it can be frozen, shared, or otherwise
  // caller-owned. A fresh normalized error also prevents one consumer's
  // cancellation metadata from leaking into another consumer.
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

async function requestWithSignal(request, signal) {
  if (!request || typeof request.then !== 'function') {
    throwIfAborted(signal);
    return Promise.resolve(request);
  }
  const task = Promise.resolve(request);
  // A producer can abort synchronously while creating its request. Once a
  // cancelable request exists, observe it and cancel it before normalizing the
  // consumer abort; the pre-abort search check still prevents new work.
  if (signal?.aborted) {
    try { request.cancel?.(); } catch { recordFallback('app-adapter:catch_L1121'); /* best effort */ }
    void task.catch(() => {});
    throw abortError(signal);
  }
  if (!signal?.addEventListener) return task;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      if (settled) return;
      try { request.cancel?.(); } catch { recordFallback('app-adapter:catch_L1136'); /* best effort */ }
      finish(reject, abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once:true });
    if (signal.aborted) onAbort();
    task.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

function pageOf(page = {}) {
  const rawOffset = page.offset ?? page.start ?? 0;
  const rawLimit = page.limit ?? page.size ?? 200;
  return {
    offset:nonNegativeSafeInteger(rawOffset, 0),
    limit:typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(MAX_PAGE, rawLimit) : 200,
  };
}

// REG-MACHO-DATA-XREF (tests/phase7/issue-3882-analysis-query-xrefs-continuation.test.mjs).
// Keep pointer slots out of caller counts. Merge before paging so a call at
// 0x1100 followed by a table slot at 0x4000 exposes both on one-row pages.
export async function programXrefRows(app, program, address, cap, signal, autoWasm = false, includeMethods = true) {
  const refs = program.refSitesTo?.(address, 1n, cap) || [];
  const calls = program.callSitesTo?.(address, cap) || [];
  // #10217 (issue-3882-analysis-query-xrefs-continuation.test.mjs): keep
  // known code sites on optional lookup failure. An explicit automatic
  // request must still receive the original AUTO_WASM_REQUIRED error.
  let pointers = null;
  let pointerScanFailed = false;
  try {
    // Page two must continue page one. Slots in address order lead to code in
    // any order, so every page starts from the same complete set of slots.
    pointers = await app.backend?.dataReferencesTo?.(address, app.store?.get?.('sliceIndex'), Math.max(cap, OBJECT_REFERENCE_LIMIT), signal);
  } catch (error) {
    throwIfAborted(signal);
    if (error?.name === 'AbortError' || error?.stale || error?.name === 'AnalysisSnapshotStaleError' ||
        error?.code === 'analysis-snapshot-stale' || error?.code === 'ANALYSIS_SNAPSHOT_STALE') throw error;
    if (autoWasm === true) {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      // #10217: the platform worker sends only the message (for example
      // AUTO_WASM_REQUIRED: function_metadata). Restore its error code.
      if (/^AUTO_WASM_REQUIRED(?::|$)/.test(error?.message)) {
        throw Object.assign(new Error(error.message, { cause:error }), { code:'AUTO_WASM_REQUIRED' });
      }
    }
    pointerScanFailed = true;
    recordFallback('app-adapter:data-references-unavailable');
  }
  // REG-OBJC-IMP-XREF (tests/ui-objc-references.test.mjs): a lifecycle
  // method such as -[RootViewController viewDidLoad] need not have a direct
  // caller. Project only proven IMP fields, never callers inferred from a
  // selector name. A relative IMP is not a chained pointer.
  const runtime = app.objcRuntime ?? app.objcModel?.runtimeIndex;
  const stamp = app.objcModelSource;
  const methods = includeMethods && (!stamp || stamp.sourceMatches()) && runtime?.methodsByIMP?.get?.(String(address));
  const methodRows = [];
  const methodSites = new Set();
  if (Array.isArray(methods)) {
    for (const method of methods) {
      const site = method?.raw?.impField;
      if (method?.raw?.implementationProven !== true || method.imp !== address ||
          typeof site !== 'bigint' || site <= 0n || methodSites.has(site)) continue;
      methodSites.add(site);
      methodRows.push({ kind:'objc-method', site, target:address, name:method.raw.name });
    }
  }
  const through = objectReferences(app, program, pointers?.objects, Math.max(cap, OBJECT_REFERENCE_LIMIT));
  const rows = [
    ...methodRows,
    ...through.rows,
    ...Array.from(refs, x => ({ kind:'reference', site:x.site, target:x.target, refKind:x.kind ?? null })),
    ...Array.from(calls, x => ({ kind:'call', site:x.site, target:address, caller:x.caller ?? null })),
    // Full-width entries can also appear in the chained pointer index.
    ...Array.from(pointers?.sites || []).filter(site => !methodSites.has(site))
      .map(site => ({ kind:'data-pointer', site, target:address })),
  ].sort((a,b) => BigInt(a.site) < BigInt(b.site) ? -1 : BigInt(a.site) > BigInt(b.site) ? 1 : 0);
  const queryLimited = through.queryLimited || refs.queryLimited === true || calls.queryLimited === true || pointers?.queryLimited === true;
  const complete = !pointerScanFailed && refs.complete !== false && calls.complete !== false && pointers?.complete !== false && !queryLimited;
  const reason = refs.incompleteReason ?? calls.incompleteReason ?? (queryLimited ? 'query-limit'
    : pointerScanFailed ? 'data-references-unavailable'
    : pointers?.complete === false ? 'data-references-incomplete' : null);
  return { rows, queryLimited, complete, reason, pointersAvailable:pointers != null, pointerScanFailed };
}

/*
 * REG-DATA-XREF-TEXT (tests/macho-data-xref-text.test.mjs). Code that uses
 * @"text" names the string object, and a message send names the selector slot
 * or its stub. Asking who uses the text itself found nobody. Follow exactly
 * that one proven pointer, and one linker stub, to the instruction.
 */
const OBJECT_REFERENCE_LIMIT = 5000;
function objectReferences(app, program, objects, cap) {
  // REG-DATA-XREF-PAGE (macho-data-xref-text): grow the window on later
  // pages. Keep its lowest sites across *all* objects, since stub order
  // need not match caller order. Batch pruning bounds temporary storage.
  const rows = [], seen = new Set();
  let queryLimited = false;
  const trim = () => {
    if (rows.length <= cap) return;
    queryLimited = true;
    rows.sort((a, b) => a.site < b.site ? -1 : a.site > b.site ? 1 : 0);
    for (let i = cap; i < rows.length; ++i) seen.delete(rows[i].site);
    rows.length = cap;
  };
  const add = (kind, item, object) => {
    if (seen.has(item.site)) return;
    seen.add(item.site);
    rows.push({ kind, site:item.site, target:object.address, ...(kind === 'call' ? { caller:item.caller ?? null } : { refKind:item.kind ?? null }), via:object.role });
    if (rows.length >= cap * 2) trim();
  };
  const stubs = app.store?.get?.('regions')?.find?.(region => region?.section === '__objc_stubs');
  const inStubs = va => stubs && va >= BigInt(stubs.vmAddr) && va < BigInt(stubs.vmAddr) + BigInt(stubs.size);
  // A stub has 32 bytes, or 12 with -objc_stubs_small. Only a start that is
  // known, with the load in its first two instructions, names the stub.
  const stubOf = site => {
    const at = BigInt(site);
    if (!inStubs(at)) return null;
    const start = app.symbols?.functionStartAt?.(at) ?? program.functionStartOf?.(at) ?? null;
    return typeof start === 'bigint' && inStubs(start) && start <= at && at - start <= 4n ? start : null;
  };
  for (const object of objects || []) {
    const refs = program.refSitesTo?.(object.address, 1n, cap) || [];
    queryLimited ||= refs.queryLimited === true;
    for (const ref of refs) {
      const stub = stubOf(ref.site);
      if (stub == null) { add('reference', ref, object); continue; }
      const calls = program.callSitesTo?.(stub, cap) || [];
      queryLimited ||= calls.queryLimited === true;
      if (calls.length) for (const call of calls) add('call', call, object);
      else add('reference', ref, object);
    }
  }
  trim();
  return { rows, queryLimited };
}

function cumulativePageLimit(offset, limit) {
  return offset > Number.MAX_SAFE_INTEGER - limit ? null : offset + limit;
}

function nextPageOffset(offset, advance) {
  const next = offset + Math.max(1, advance);
  return Number.isSafeInteger(next) && next > offset ? next : null;
}

function unsupportedPage(id, page, reason) {
  const { offset, limit } = pageOf(page);
  return {
    value:[],
    functionId:id,
    page:{ offset, limit, returned:0, total:0, next:null },
    status:{ completeness:'unsupported', reason, paged:true },
  };
}
function unsupported(id, reason) {
  return { value:null, functionId:id, status:{ completeness:'unsupported', reason } };
}

const COMPLETENESS = new Set(ANALYSIS_COMPLETENESS);

function completenessOf(value, fallback = 'complete') {
  const evidence = [];
  const statusCompleteness = value?.status?.completeness;
  const topLevelCompleteness = value?.completeness;
  if (typeof statusCompleteness === 'string') evidence.push(statusCompleteness);
  if (typeof topLevelCompleteness === 'string') evidence.push(topLevelCompleteness);
  if (value?.unsupported === true) evidence.push('unsupported');
  if (value?.truncated === true) evidence.push('truncated');
  if (topLevelCompleteness?.complete === false || value?.complete === false || value?.partial === true) evidence.push('partial');
  if ((typeof value?.lossFlags === 'number' && value.lossFlags !== 0) || (Array.isArray(value?.lossReasons) && value.lossReasons.length > 0)) {
    evidence.push('partial');
  }

  const recognized = evidence.filter((item) => COMPLETENESS.has(item));
  const hasInvalidString = evidence.some((item) => typeof item === 'string' && !COMPLETENESS.has(item));
  if (hasInvalidString) recognized.push('partial');
  if (recognized.length === 0) return fallback;
  return weakestCompleteness(recognized);
}

function wrap(value, completeness = null, status = {}) {
  if (value == null) return null;
  return { value, status:{ ...status, completeness:completeness ?? completenessOf(value) } };
}

function paged(values, page, completeness = 'complete', status = {}) {
  const source = Array.from(values || []);
  const { offset, limit } = pageOf(page);
  const items = source.slice(offset, offset + limit);
  return {
    value:items,
    page:{
      offset,
      limit,
      returned:items.length,
      total:completeness === 'complete' ? source.length : null,
      next:offset + items.length < source.length ? offset + items.length : null,
    },
    status:{ ...status, completeness, paged:true },
  };
}

// #10273 (audit-9993-search-continuation): the listing uses a display name,
// while the result annotation can contain the original (mangled) spelling.
// Match either, once per target, before the region's result cap.
function matchingLabel(symbols, target, called, filter) {
  const raw = symbols.nameAt(target);
  const shown = raw ? prettyName(raw) || raw
    : (called || symbols.isFunctionStart?.(target) ? 'sub_' : 'loc_') + target.toString(16).toUpperCase();
  const normalize = name => name.toLowerCase().replace(/\s+/g, ' ').trim();
  if (filter.rawLabel) {
    return raw && normalize(shown) === filter.label && normalize(raw) === filter.rawLabel
      ? shown + ' ; ' + raw : null;
  }
  const matches = name => {
    const key = normalize(name);
    if (!filter.mnemonic) return key.includes(filter.label);
    return key.startsWith(filter.label) || (key.startsWith('_') && key.slice(1).startsWith(filter.label));
  };
  if (matches(shown)) return shown;
  return raw && raw !== shown && matches(raw) ? shown + ' ; ' + raw : null;
}

async function displayedLabelPage(app, region, from, filter, query, page, options) {
  const { signal } = options;
  throwIfAborted(signal);
  const program = await app.ensureProgram({ signal, priority:'user-visible' });
  throwIfAborted(signal);
  const coverage = program?.graphCompleteness;
  if (!coverage?.supported || !program.callFrom || !program.callTo || !app.symbols?.nameAt) {
    return filter.includeDecoder ? null : unsupportedPage(null, page, 'program-index-unavailable');
  }
  const start = BigInt(region.vmAddr);
  const end = start + BigInt(region.size);
  const lower = start + from;
  const covered = program.regions?.some(r => r.id === region.id && BigInt(r.vmAddr) === start && BigInt(r.size) === BigInt(region.size));
  if (!covered) return filter.includeDecoder ? null : unsupportedPage(null, page, 'program-index-region-unavailable');
  const calls = new Map(), branches = new Map();
  const rows = new Map();
  const first = program.callSiteLowerBound?.(lower) ?? 0;
  const stop = program.callSiteLowerBound?.(end) ?? program.callCount;
  const cap = 1000;
  let capped = false, partial = !coverage.callsComplete;
  for (let i = first; i < stop; ++i) {
    if (i > first && (i - first) % 16384 === 0) {
      options.onProgress?.({done:i-first,all:stop-first,hits:rows.size});
      await new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: yield between display batches
      throwIfAborted(signal);
    }
    const site = program.callFrom[i];
    if (site < lower || site + 4n > end) continue;
    // Resolved indirect calls have a register operand, not a displayed name.
    const kind = program.callKind ? program.callKind[i] : 0;
    const mn = kind === 0 || kind === 'direct' ? 'bl' : kind === 1 || kind === 'tail' ? 'b' : null;
    if (!mn || (filter.mnemonic && filter.mnemonic !== mn)) continue;
    const target = program.callTo[i];
    if (filter.target != null && filter.target !== target) continue;
    const labels = mn === 'bl' ? calls : branches;
    if (!labels.has(target)) {
      if (labels.size === 16384) labels.clear();
      labels.set(target, matchingLabel(app.symbols, target, mn === 'bl', filter));
    }
    const label = labels.get(target);
    if (!label || rows.has(site)) continue;
    if (rows.size === cap) { capped = true; break; }
    const byteOff = Number(site - start);
    rows.set(site, {addr:site, byteOff, row:byteOff / 4, text:mn + ' ' + label});
  }
  // A fragment like "ld" can occur both in an instruction and in a name.
  // Keep raw hits, deduplicate by site and apply pagination after the union.
  if (filter.includeDecoder && typeof app.backend?.search === 'function') {
    const decoded = await requestWithSignal(app.backend.search(query, options.onProgress), signal);
    throwIfAborted(signal);
    if (decoded?.unsupported && !rows.size) return unsupportedPage(null, page, decoded.unsupportedReason ?? 'search-kind-unsupported');
    partial ||= !!(decoded?.cancelled || decoded?.unsupported);
    capped ||= !!decoded?.capped;
    for (const hit of decoded?.results || []) {
      const site = addressOf(hit.addr);
      if (site != null && site >= lower && site + 4n <= end && !rows.has(site)) rows.set(site, hit);
    }
  }
  const hits = [...rows.values()].sort((a,b) => a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0);
  if (capped || hits.length > cap) return paged(hits.slice(0, cap), page, 'truncated', {reason:'search-result-cap'});
  return partial ? paged(hits, page, 'partial', {
    reason:program.queryIncompleteReason || 'program-analysis-incomplete',
  }) : paged(hits, page);
}

function artifactVersions(app) {
  const value = app?.analysisArtifactVersions ?? app?.artifactVersions;
  const versions = isPlainObject(value) ? { ...value } : {};
  // Function topology is an internal semantic identity, not caller data. A
  // downstream topology refinement (B1a) bumps it, so a pre-refinement query or
  // summary snapshot becomes stale without the byte/analysis epoch moving. The
  // reserved value always wins over a caller-provided one.
  const revision = app?.symbols?.functionTopologyRevision;
  if (Number.isSafeInteger(revision) && revision >= 0) {
    versions.functionTopology = { revision };
  }
  const patchVersion = app?.patches?.version;
  const patchSize = app?.patches?.size;
  if (Number.isSafeInteger(patchVersion) && patchVersion >= 0) {
    versions.patches = {
      version: patchVersion,
      size: Number.isSafeInteger(patchSize) && patchSize >= 0 ? patchSize : 0,
    };
  }
  return versions;
}

function currentInfo(app) { return storeValue(app, 'fileInfo'); }
function validSliceIndex(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return -1;
}
function currentSlice(app) {
  const index = validSliceIndex(storeValue(app, 'sliceIndex'));
  return index !== null && index >= 0 ? currentInfo(app)?.slices?.[index] ?? null : null;
}
function architectureOf(app) {
  const value = storeValue(app, 'architecture') ?? storeValue(app, 'capability')?.architecture ?? currentSlice(app)?.capability?.architecture ?? '';
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function formatOf(app) {
  const value = app?.backend?.formatId ?? currentInfo(app)?.formatId ?? '';
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
// REG-MACHO-OBJECT-BRANCH26: The current ARM64 decompiler lowers raw
// instruction operands (BL self / ADRP with an unlinked page), not Mach-O
// relocation identities. Do not emit invented self-edges, calls or addresses.
// Keep linked images and object functions without code relocations available.
function objectFunctionRelocations(app, id) {
  const info = currentSlice(app)?.info;
  if (info?.filetype !== 1 || !supportsArm64SemanticAnalysis(architectureOf(app))) return null;
  const incomplete = info.objectRelocationsComplete === false;
  if (!incomplete && !info.relocations?.length) return null;
  const range = rangeFor(app, id);
  if (!range.ok) return null;
  if (incomplete) return { info, range, relocations: [] };
  const relocations = [];
  for (const r of info.relocations) {
    if (r.address >= range.start && r.address < range.end
        && (range.region.section == null || r.section === range.region.section)
        && (range.region.segment == null || r.segment === range.region.segment)) {
      relocations.push(r);
      if (relocations.length > 16) break;
    }
  }
  return relocations.length ? { info, range, relocations } : null;
}

// REG-ARM64-LINKED-STACK-ARGS: register evidence cannot establish arity
// when an incoming argument could be loaded from the caller's stack.
// A fixed private frame may be addressed by SP or the canonical saved
// X29. Account for every byte, including the width of scalar FP spills.
export function hasOnlyLocalStackAccess(insns) {
  const head = insns[0]?.word >>> 0;
  const frame = ((head & 0xffc003ff) >>> 0) === 0xd10003ff ? (head >>> 10) & 4095 : 0;
  if (frame && (frame % 16 || !insns.at(-1)?.isReturn ||
      insns.at(-2)?.word !== 0x910003ff + (frame << 10))) return false;
  const fp = frame - 16;
  const savedPair = fp >= 0 && fp <= 504 &&
    insns[1]?.word === 0xa9007bfd + ((fp / 8) << 15) &&
    insns[2]?.word === 0x910003fd + (fp << 10) &&
    insns.at(-3)?.word === 0xa9407bfd + ((fp / 8) << 15);
  for (let j = 0; j < insns.length; ++j) {
    const ins = insns[j], word = ins.word >>> 0;
    if (frame && (j === 0 || j === insns.length - 2)) continue;
    if (savedPair && (j === 1 || j === 2 || j === insns.length - 3)) continue;
    if (ins.writes?.some(r => r === 'sp' || r === 'x29')) return false;
    const usesFp = ins.reads?.includes('x29') || ins.memory?.base === 'x29';
    if (!usesFp && !ins.reads?.includes('sp') && !ins.memory?.stack && ins.memory?.base !== 'sp') continue;
    if (!frame || (usesFp && !savedPair)) return false;
    const base = (word >>> 5) & 31;
    if (base !== (usesFp ? 29 : 31)) return false;
    // Exclude Q accesses (size == 0, opc >= 2), register offsets, and
    // writeback. The offset of LDUR/STUR is a signed nine-bit byte count.
    if ((word & 0x04800000) === 0x04800000) return false;
    const size = 1 << (word >>> 30);
    let offset;
    if ((word & 0x3b000000) === 0x39000000) offset = ((word >>> 10) & 4095) * size;
    else if ((word & 0x3b200c00) === 0x38000000) offset = (word << 11) >> 23;
    else return false;
    if (usesFp) offset += fp;
    if (offset < 0 || offset + size > (savedPair ? fp : frame)) return false;
  }
  return true;
}

export function machOObjectDecompileRequiresLink(app, id) {
  return objectFunctionRelocations(app, id) != null;
}

// REG-MACHO-OBJECT-LOCAL-BL: raw mode admits proven same-section calls.
// The optional symbolic view also handles a checked subset of imports
// and local cstrings. Reject the entire projection on any unsupported
// relocation. Keep viewer bytes, project patches and call graph unchanged.
async function localBranchProjection(app, scope, options) {
  const { info, range, relocations } = scope;
  const backend = app?.backend, gen = backend?.gen, symbolIndex = app?.symbols;
  const symGen = symbolIndex?.gen, userPatches = app?.patches, patchVersion = userPatches?.version;
  const signal = options.signal;
  const { region, start, end } = range;
  const seen = new Set();
  if (info.objectRelocationsComplete !== true || info.truncated || info.is64 !== true
      || architectureOf(app) !== 'arm64' || app?.patches?.size > 0 || !backend?.readAt
      || !region.section || !region.segment || typeof region.fileOffset !== 'bigint'
      || relocations.length > 16
      || ['fileBytes', 'bytes', 'sections', 'readBytes', 'readByte', 'relocations', 'ir'].some((key) => options[key] != null)) return null;
  const stillCurrent = () => app.backend === backend && backend.gen === gen
    && currentSlice(app)?.info === info && app.symbols === symbolIndex && symbolIndex?.gen === symGen
    && app?.patches === userPatches && userPatches?.version === patchVersion && !(userPatches?.size > 0);
  const patches = new PatchSet();
  // REG-OBJECT-DISPLAY: external BL #0 is a symbolic import, never a
  // self-call. Reserve disjoint tokens outside the object only in the
  // private display model. No linkage addresses enter the program index.
  const imports = new Map();
  const pages = new Map();
  const pageRegisters = new Map();
  const display = options.allowLinkedStorageDisplay === true;
  const symbolic = display && relocations.some(r => r.undefinedImport);
  if (symbolic && (info.segments?.some(s => s.vmaddr + s.vmsize >= 0x4000000n) ||
      end >= 0x4000000n || !info.segments?.length || info.dataInCode?.length)) return null;
  for (const r of relocations) {
    if (!symbolic || r.type !== 3 || typeof r.stringTarget !== 'bigint') continue;
    const pair = relocations.find(other => other.address === r.address + 4n &&
      other.type === 4 && other.stringTarget === r.stringTarget && other.symbolIndex === r.symbolIndex);
    if (!pair || !r.pcrel || pair.pcrel || r.stringTarget >= 0x4000000n) return null;
    pages.set(r.address, r);
    pages.set(pair.address, r);
  }

  for (const r of [...relocations].sort((a,b) => a.address < b.address ? -1 : 1)) {
    const from = r.address;
    let to = r.localTarget;
    const page = pages.get(from);
    const external = symbolic && r.undefinedImport && /^_[A-Za-z_]\w{0,126}$/.test(r.symbol);
    if (external) {
      to = 0x4000000n + BigInt(r.symbolIndex) * 4n;
      if (to >= 0x8000000n) return null;
      imports.set(to, r.symbol);
    }
    const vmEnd = region.vmAddr + region.size;
    if (typeof from !== 'bigint' || from < start || (from & 3n) !== 0n || from + 4n > end ||
        seen.has(from) || r.length !== 2 || r.extern !== true) return null;
    if (!page && (r.type !== 2 || r.pcrel !== true || typeof to !== 'bigint'
        // The current native call-name/prototype bridge does not accept VA 0.
        // Do not publish its sub_0/guessed-argument rendering for that case.
        || to === 0n
        || (to & 3n) !== 0n
        || (!external && (to < region.vmAddr || to + 4n > vmEnd || (to >= start && to < end)
        || symbolIndex?.nameAt?.(to) !== r.symbol
        || symbolIndex?.functionAt?.(to)?.start !== to)))) return null;
    const delta = page ? 0n : to - from;
    if (delta < -(1n << 27n) || delta >= (1n << 27n)) return null;
    seen.add(from);
    const fileOffset = region.fileOffset + from - region.vmAddr;
    throwIfAborted(signal);
    const read = await backend.readAt(from, 4, false, { signal });
    throwIfAborted(signal);
    if (!stillCurrent() || !read?.found || read.fileOffset !== fileOffset || read.region !== region.name
        || !(read.bytes instanceof Uint8Array) || read.bytes.length !== 4) return null;
    const word = new DataView(read.bytes.buffer, read.bytes.byteOffset, 4).getUint32(0, true);
    let replacement, lines;
    if (page) {
      // Only an adjacent, zero-addend ADRP Xd / ADD Xd,Xd,#0.
      const rd = word & 31;
      if (rd === 31) return null;
      if (r.type === 3) {
        if (word !== 0x90000000 + rd) return null;
        pageRegisters.set(page, rd);
        lines = [`adrp x${rd}, #0x${(r.stringTarget & ~4095n).toString(16)}`];
        const pagesDelta = Number(BigInt.asUintN(21, (r.stringTarget >> 12n) - (from >> 12n)));
        replacement = word | ((pagesDelta & 3) << 29) | ((pagesDelta >>> 2) << 5);
      } else {
        if (pageRegisters.get(page) !== rd || word !== 0x91000000 + 33 * rd) return null;
        lines = [`add x${rd}, x${rd}, #${r.stringTarget & 4095n}`];
        replacement = word | (Number(r.stringTarget & 4095n) << 10);
      }
    } else {
      if (word !== 0x94000000) return null;
      replacement = word | Number(BigInt.asUintN(26, delta >> 2n));
    }
    const projected = new Uint8Array(4);
    new DataView(projected.buffer).setUint32(0, replacement, true);
    patches.add(fileOffset, read.bytes, projected, { addr:from, lines });
  }
  return { range, backend:patchedBackendFor(backend, patches, [region]), stillCurrent, imports };
}

function executableRegion(app, address) {
  if (typeof app?.executableRegionFor === 'function') {
    try { return app.executableRegionFor(BigInt(address)); } catch { return null; }
  }
  const a = BigInt(address);
  return (storeValue(app, 'regions') || []).find((region) => {
    try { return region?.exec === true && a >= BigInt(region.vmAddr) && a < BigInt(region.vmAddr) + BigInt(region.size); }
    catch { return false; }
  }) ?? null;
}

function rangeFor(app, id) {
  const address = addressOf(id);
  if (address == null) return { ok:false, reason:'function-address-invalid' };
  if (typeof app?.validatedFunctionRange === 'function') {
    try {
      const live = app.validatedFunctionRange(address);
      if (live?.ok) {
        const fn = live.function ?? app?.symbols?.functionAt?.(address) ?? null;
        return fn?.end == null && live.complete !== false
          ? { ...live, complete:false, reason:live.reason || 'function-end-unproven' }
          : live;
      }
      if (live) return live;
    } catch { recordFallback('app-adapter:catch_L1290'); /* derive below */ }
  }
  const fn = app?.symbols?.functionAt?.(address);
  if (!fn) return { ok:false, reason:'function-symbol-missing' };
  const region = executableRegion(app, fn.start);
  if (!region) return { ok:false, reason:'function-start-not-executable', function:fn };
  if (fn.end == null) {
    const loaderWindow = app?.symbols?.functionAnalysisWindow?.(fn.start) ?? null;
    const windowEnd = loaderWindow?.end ?? null;
    const regionEnd = BigInt(region.vmAddr) + BigInt(region.size);
    if (windowEnd == null || windowEnd <= fn.start || windowEnd > regionEnd) {
      return { ok:false, reason:'function-end-unproven', function:fn, region };
    }
    return {
      ok:true, start:BigInt(fn.start), end:BigInt(windowEnd), region, function:fn,
      complete:false, reason:'function-end-unproven',
      provenance:'elf-loader-contract+section-analysis-window',
      analysisWindow:loaderWindow,
    };
  }
  const regionEnd = BigInt(region.vmAddr) + BigInt(region.size);
  let end = BigInt(fn.end);
  if (end <= fn.start) return { ok:false, reason:'invalid-function-range', function:fn, region };
  const crossed = end > regionEnd;
  if (crossed) end = regionEnd;
  return {
    ok:true, start:BigInt(fn.start), end, region, function:fn,
    complete:!crossed,
    reason:crossed ? 'symbol-range-crosses-executable-region' : null,
    provenance:'executable-region+proven-function-extent',
  };
}

function semanticIR(value) { return value?.pipeline?.semanticIr ?? value?.semanticAnalysis?.pipeline?.semanticIr ?? value?.semanticIR ?? null; }
function semanticCFG(value) { return value?.pipeline?.cfg ?? value?.semanticAnalysis?.pipeline?.cfg ?? value?.cfg ?? null; }

function normalizePlatform(value) {
  if (typeof value !== 'string') return null;
  const p = value.trim().toLowerCase();
  if (!p) return null;
  if (p.includes('windows') || p === 'win32') return 'windows';
  if (p.includes('linux')) return 'linux';
  if (p.includes('freebsd')) return 'freebsd';
  if (p.includes('netbsd')) return 'netbsd';
  if (p.includes('openbsd')) return 'openbsd';
  if (p.includes('solaris')) return 'solaris';
  if (p.includes('system v') || p === 'sysv' || p.includes('unix')) return 'unix';
  return p;
}

const EMPTY_DESCRIPTOR_METADATA = Object.freeze({});
function descriptorMetadata(app) {
  const slice = currentSlice(app);
  const descriptor = slice?.info?.descriptor ?? slice?.descriptor ?? currentInfo(app)?.productDescriptor ?? app?.backend?.platformInfo?.productDescriptor;
  return descriptor?.formatMetadata ?? EMPTY_DESCRIPTOR_METADATA;
}

// The legacy ARM64 model keeps this callback for presentation consumers, but
// callbacks are not query values: AnalysisQueryAPI must be able to detach and
// freeze every published result. The lookup is reconstructed only on the
// app-owned presentation sidecar below, never published through the query API.
/** The message code (js/ui/primitives.js) for a function that the engine did not turn into C. */
function engineRejectionReason(error, model) {
  if (error.operation === 'wasm_rejected' && entryIsNotCode(model)) return 'arm64-display-data';
  if (error.limit) return 'arm64-display-limit';
  return error.operation === 'wasm_rejected' ? 'arm64-display-rejected' : 'arm64-engine-failed';
}

function cloneableLegacyModel(model) {
  if (!model || typeof model !== 'object' || typeof model.blockOfRow !== 'function') return model;
  const { blockOfRow: _blockOfRow, ...data } = model;
  return data;
}

// ── Public decompile DTO ────────────────────────────────────────────────────
// The decompile query publishes an explicit *presentation* schema. The
// decompiler's internal analysis state is deliberately not part of that
// contract:
//   * it is producer-owned state — compatibility models and analysis contexts
//     can carry live row/address/symbol callbacks — so publishing it hands
//     consumers a handle on live analysis state, and
//   * it is deeply recursive and unbounded, so publishing it made the query
//     envelope's structuredClone()/deepFreezeTree() overflow the stack on large
//     functions even when the decompilation itself succeeded.
// Rendered navigation only needs `lines` + `renderProvenance`, which are
// published here, and the control-flow graph is served by `cfg()`. The
// dedicated `semanticIR()` query serves the canonical Semantic IR v2
// (`pipeline.semanticIr`), which carries no runtime observer and therefore
// crosses the clone boundary. The ARM64 legacy compatibility IR is also
// clone-safe after the IR-ownership repair, but that route still does not
// publish it through `semanticIR()`; decompile keeps every internal IR private.
export const DECOMPILE_DTO_SCHEMA = 'analysis-query-decompile-presentation-v1';

// The published schema and the never-published producer state are exported as
// frozen *arrays*: frozen documentation a consumer can read, never a mutable
// runtime authority. `Object.freeze(new Set(...))` would still allow `.add()` /
// `.delete()`, so a consumer could silently reclassify an internal field as
// publishable. Lookup below uses module-private Sets derived from these arrays
// at module evaluation time, so no consumer can change what `publish()` does.
// The two field lists live in a leaf module so the decompile worker can
// project its result with exactly the same schema (js/platform/decompile-rpc.js).
export { DECOMPILE_PUBLIC_FIELDS, DECOMPILE_INTERNAL_FIELDS };

const DECOMPILE_PUBLIC_FIELD_SET = new Set(DECOMPILE_PUBLIC_FIELDS);
const DECOMPILE_INTERNAL_FIELD_SET = new Set(DECOMPILE_INTERNAL_FIELDS);

// structuredClone() overflows the stack at a nesting depth far below what the
// internal analysis graph reaches. Published presentation data is shallow by
// construction (measured <= 8 for rendered lines and the origin ledger), so a
// field deeper than this is withheld with an explicit availability marker
// instead of overflowing the query envelope.
const DECOMPILE_MAX_PUBLISHED_DEPTH = 64;

// Iterative on purpose: the value being inspected can itself be deep, and a
// recursive walk would reintroduce the stack overflow this boundary exists to
// prevent. SharedArrayBuffer is unclonable and therefore reported as such.
function containsUnclonableValue(root) {
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === 'function' || typeof node === 'symbol') return true;
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (typeof SharedArrayBuffer !== 'undefined' && node instanceof SharedArrayBuffer) return true;
    if (node instanceof ArrayBuffer || ArrayBuffer.isView(node) || node instanceof Date) continue;
    if (node instanceof Map) { for (const [key, value] of node) stack.push(key, value); continue; }
    if (node instanceof Set) { for (const value of node) stack.push(value); continue; }
    for (const key of Object.keys(node)) stack.push(node[key]);
  }
  return false;
}

function exceedsPublishedDepthBudget(root) {
  const stack = [[root, 1]];
  const seen = new Set();
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (depth > DECOMPILE_MAX_PUBLISHED_DEPTH) return true;
    if (node instanceof ArrayBuffer || ArrayBuffer.isView(node) || node instanceof Date) continue;
    if (node instanceof Map) { for (const [key, value] of node) stack.push([key, depth + 1], [value, depth + 1]); continue; }
    if (node instanceof Set) { for (const value of node) stack.push([value, depth + 1]); continue; }
    for (const key of Object.keys(node)) stack.push([node[key], depth + 1]);
  }
  return false;
}

// Projects a producer decompiler result onto the explicit public schema.
// Returns the published value plus the fields the projection had to give up:
//   * `withheld`   — public fields too deep to cross the clone boundary,
//   * `unexpected` — fields the schema does not know at all (producer drift).
// Neither list is ever a silent drop: both are reported on `status.projection`
// with a non-`complete` completeness, and neither is published.
function publicDecompilerProjection(value) {
  if (value == null || typeof value !== 'object') return { value, withheld:[], unexpected:[] };

  // Unknown fields are outside the schema. Dropping an unclonable value there
  // would silently turn a producer error into an apparently complete result, so
  // those keep failing closed; the declared internal fields are the only place
  // a live observer is allowed to live. A cloneable unknown field is not
  // published either — it is reported as schema drift, so a producer that adds
  // a new field cannot look like a complete result under the old schema.
  let keys;
  try {
    keys = Object.keys(value);
  } catch { throw new TypeError('analysis-query-value-unclonable'); }
  const unexpected = [];
  for (const key of keys) {
    if (DECOMPILE_PUBLIC_FIELD_SET.has(key) || DECOMPILE_INTERNAL_FIELD_SET.has(key)) continue;
    let unclonable;
    try { unclonable = containsUnclonableValue(value[key]); }
    catch { unclonable = true; }
    if (unclonable) throw new TypeError('analysis-query-value-unclonable');
    unexpected.push(key);
  }
  unexpected.sort();

  const projection = {};
  const withheld = [];
  for (const key of DECOMPILE_PUBLIC_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const field = value[key];
    if (field === undefined) continue;
    let bounded = false;
    try { bounded = exceedsPublishedDepthBudget(field); }
    catch { bounded = true; }
    if (bounded) withheld.push(key);
    else projection[key] = field;
  }
  // The only ctx-derived public scalar: the count of instructions the semantic
  // pipeline could not model. It is a number, so it crosses the boundary safely.
  if (projection.unknownInstructions === undefined) {
    const unknownInstructions = value.ctx?.unknownInstructions;
    if (typeof unknownInstructions === 'number' && Number.isSafeInteger(unknownInstructions) && unknownInstructions >= 0) {
      projection.unknownInstructions = unknownInstructions;
    }
  }
  return { value:projection, withheld, unexpected };
}

function legacyPresentationModel(model) {
  if (!model || typeof model !== 'object' || typeof model.blockOfRow === 'function') return model;
  if (!Array.isArray(model.semantic)) return model;
  const presentation = {
    ...model,
    blockOfRow: (row) => model.semantic.find((block) => row >= block.startRow && row <= block.endRow) || null,
  };
  return Object.freeze(presentation);
}

function presentationMatchesSelection(app, start) {
  if (typeof app?.symbols?.functionAt !== 'function') return true;
  const row = storeValue(app, 'selectedRow');
  if (typeof row !== 'number' || !Number.isSafeInteger(row) || row < 0) return true;
  if (typeof app?.viewer?.rowAddress !== 'function') return true;
  let selected;
  try { selected = BigInt(app.viewer.rowAddress(row)); } catch { return true; }
  let selectedFunction;
  let targetFunction;
  try {
    selectedFunction = app.symbols.functionAt(selected);
    targetFunction = app.symbols.functionAt(BigInt(start));
  } catch { return true; }
  if (selectedFunction?.start == null || targetFunction?.start == null) return true;
  try { return BigInt(selectedFunction.start) === BigInt(targetFunction.start); } catch { return true; }
}

function applyLegacyPresentation(app, value) {
  if (!value?.model) return;
  const start = value.startAddr ?? value.startAddress ?? value.model?.startAddress;
  if (start == null) return;
  const region = executableRegion(app, start);
  if (!region) return;
  if (!presentationMatchesSelection(app, start)) return;
  const model = legacyPresentationModel(value.model);
  app.semantic = { regionId:region.id, model, result:value };
  if (storeValue(app, 'currentRegion') === region) {
    try { app.viewer?.setBlockOverlay?.(region.id, buildOverlay(model), model); } catch { recordFallback('app-adapter:catch_L1544'); /* presentation only */ }
  }
}

function installRoutes(app, directFetch) {
  if (!app) return;
  if (typeof directFetch === 'function' && !app._fetchFunctionModel?.[QUERY_ROUTED_FETCH]) {
    const routedFunctionModel = async function routedFunctionModel(id, options = {}) {
      if (!app.analysisQueries) return directFetch(addressOf(id) ?? id, options);
      const snapshot = await app.analysisQueries.snapshot(options);
      const result = await app.analysisQueries.function(snapshot, id, options);
      if (result.completeness === 'unsupported' || result.value == null) {
        const error = new Error('analysis-query-function-unavailable');
        error.code = 'ANALYSIS_QUERY_FUNCTION_UNAVAILABLE';
        throw error;
      }
      return result.value;
    };
    Object.defineProperty(routedFunctionModel, QUERY_ROUTED_FETCH, { value:directFetch });
    app._fetchFunctionModel = routedFunctionModel;
  }
  const UI_PRESENTATION_INNER = Symbol.for('hex.uiPresentationInner');
  const original = app.analyzeFunctionAt;
  const inner = original?.[UI_PRESENTATION_INNER] ?? original;
  if (typeof inner === 'function' && !inner?.[QUERY_ROUTED_ANALYZE]) {
    const routedAnalyzeFunctionAt = async function routedAnalyzeFunctionAt(id, options = {}) {
      if (!app.analysisQueries) return inner.call(app, id, options);
      const snapshot = await app.analysisQueries.snapshot(options);
      const result = await app.analysisQueries.function(snapshot, id, options);
      if (result.completeness === 'unsupported' || result.value == null) return null;
      applyLegacyPresentation(app, result.value);
      return result.value;
    };
    Object.defineProperty(routedAnalyzeFunctionAt, QUERY_ROUTED_ANALYZE, { value:inner.bind(app) });
    app.analyzeFunctionAt = routedAnalyzeFunctionAt;
    if (typeof app._reinstallPresentationWrapper === 'function') {
      app._reinstallPresentationWrapper();
    }
  }
}

// REG-SELREF (decompile-engine-field): read only complete slot candidates.
// The IR call snapshot decides whether X1 actually loads a selector.
// REG-SELREF-BATCH: functions with >32 addressRefs (strings, globals, classrefs,
// selrefs) used to stop at the first 32 refs before checking section kinds,
// dropping later __objc_selrefs and leaving calls as unk_... in pseudo-C.
const MAX_OBJC_SLOT_CANDIDATES = 512;
const MAX_WASM_OBJC_SLOTS = 32;
export async function objcSlotsForDisplay(app, model, signal) {
  const file = app?.backend?.file ?? storeValue(app, 'file');
  const slice = Number(storeValue(app, 'sliceIndex') ?? 0);
  if (typeof file?.slice !== 'function' || !Number.isSafeInteger(slice) || slice < 0 ||
      !Array.isArray(model?.addressRefs)) return null;
  if (!model.calls?.length && model.instructions?.at(-1)?.mn !== 'b') return null;
  const addresses = new Set();
  for (const ref of model.addressRefs) {
    if (typeof ref?.addr === 'bigint' && !ref.value?.partial && !ref.value?.page)
      addresses.add(ref.addr);
    if (addresses.size >= MAX_OBJC_SLOT_CANDIDATES) break;
  }
  if (!addresses.size) return null;
  try {
    const slots = await loadDataSlots(file, slice, addresses, {signal});
    throwIfAborted(signal);
    // Leave oversized and unaligned entries as ordinary memory loads.
    // Prioritize selector slots ahead of CFStrings within the 32-slot WASM cap.
    const selectors = [];
    const cfstrings = [];
    for (const slot of slots.values()) {
      if ((slot.address & 7n) || slot.name.length >= 128) continue;
      if (slot.kind === 'selector') selectors.push(slot);
      else if (slot.kind === 'cfstring') cfstrings.push(slot);
    }
    return [...selectors, ...cfstrings].slice(0, MAX_WASM_OBJC_SLOTS);
  } catch (error) {
    throwIfAborted(signal);
    if (error?.name === 'AbortError') throw error;
    return null;
  }
}

// REG-OBJC-CLASS-ABI (decompile-engine-field): a mutable classref may
// change. Use its initial owner only to locate a declaration, never to
// replace the loaded receiver. Require consensus across all recorded
// implementations and protocol declarations for the selector.
export function objcClassCallAbi(app, owner, selector) {
  const index = app?.objcRuntime ?? app?.objcModel?.runtimeIndex;
  const entries = index?.methodsBySelector?.get?.('+:' + selector);
  if (!Array.isArray(entries) || !entries.length || entries.length > 64) return null;
  const matches = entries.filter(m => m.className === owner);
  if (matches.length !== 1) return null;
  const m = matches[0];
  if (m.source !== 'class' || !m.classMethod || m.selector !== selector || m.imp == null) return null;
  // PR #10250, review 5089299723: gather the linked IMP and all
  // selector records for the engine. Only WASM decides their ABI.
  const imps = index.methodsByIMP?.get?.(String(m.imp));
  if (!['arm64','arm64e','aarch64'].includes(app?.store?.get?.('architecture')) ||
      !Array.isArray(imps) || imps.length !== 1 || imps[0]?.raw?.implementationProven !== true ||
      String(imps[0].imp) !== String(m.imp) || imps[0].raw.name !== '+[' + owner + ' ' + selector + ']') return null;
  const records = [];
  for (const sign of ['+:','-:']) {
    for (const table of [index.methodsBySelector, index.protocolRequirementsBySelector]) {
      const list = table?.get?.(sign + selector);
      if (list == null) continue;
      if (!Array.isArray(list) || list.length > 64) return null;
      records.push(...list);
    }
  }
  return wasmObjcClassCallAbi(selector, imps[0].types, records);
}

async function linkedObjcClassCalls(app, model, signal) {
  if (typeof model.startAddress !== 'bigint' || !Array.isArray(model.instructions) ||
      model.instructions.length > 256 || !Array.isArray(model.calls)) return [];
  const index = app?.objcRuntime ?? app?.objcModel?.runtimeIndex;
  const candidates = new Map();
  for (const call of model.calls) {
    if (!call?.selector || call.indirect || call.name !== '_objc_msgSend$' + call.selector ||
        call.args?.[0]?.value?.kind !== 'loaded' || typeof call.target !== 'bigint' ||
        !index?.methodsBySelector?.has?.('+:' + call.selector)) continue;
    candidates.set(call.target, call);
    if (candidates.size > 8) return [];
  }
  if (!candidates.size) return [];
  const file = app?.backend?.file ?? storeValue(app, 'file');
  const slice = Number(storeValue(app, 'sliceIndex') ?? 0);
  if (!file?.slice || !Number.isSafeInteger(slice) || slice < 0) return [];
  const words = extractArm64Words(model.instructions);
  if (!words || words.length < 3) return [];
  try {
    const links = await loadObjcClassCalls(file, slice, model.startAddress, [...candidates.keys()], words, signal);
    throwIfAborted(signal);
    const calls = [];
    for (const [target, linked] of links) {
      const call = candidates.get(target);
      if (linked.selector !== call.selector) continue;
      const abi = objcClassCallAbi(app, linked.receiver, linked.selector);
      if (abi) calls.push({...abi, target, symbol:call.name, words, stub:linked.stub});
    }
    return calls;
  } catch (error) {
    throwIfAborted(signal);
    if (error?.name === 'AbortError' || error?.code === 'AUTO_WASM_REQUIRED') throw error;
    return [];
  }
}

export function createAppAnalysisQueryAdapter(app) {
  const existingFetch = typeof app?._fetchFunctionModel === 'function' ? app._fetchFunctionModel : null;
  const directFetch = existingFetch?.[QUERY_ROUTED_FETCH] ?? (existingFetch ? existingFetch.bind(app) : null);
  let metadataKey = null;
  let metadataTask = null;

  const metadataSummary = () => {
    const epoch = identityGeneration(
      app?.backend?.gen ?? app?.analysisEpoch ?? 0,
      'analysis-query-epoch-invalid',
    );
    const binaryId = typeof app?.backend?.binaryId === 'string' ? app.backend.binaryId : '';
    const rawSlice = storeValue(app, 'sliceIndex');
    const sliceIndex = rawSlice == null || rawSlice === -1
      ? -1
      : (typeof rawSlice === 'number' && Number.isSafeInteger(rawSlice) && rawSlice >= 0 ? rawSlice : -1);
    const key = `${epoch}:${binaryId}|slice:${sliceIndex}`;
    if (metadataKey === key && metadataTask) return metadataTask;
    if (typeof app?.backend?.binaryMetadata !== 'function') {
      metadataKey = key;
      metadataTask = Promise.resolve(null);
      return metadataTask;
    }
    let raw;
    try {
      raw = app.backend.binaryMetadata('summary');
    } catch {
      return Promise.resolve(null);
    }
    metadataKey = key;
    const task = Promise.resolve(raw).catch(() => {
      if (metadataTask === task) {
        metadataKey = null;
        metadataTask = null;
      }
      return null;
    });
    metadataTask = task;
    return task;
  };

  const abiFor = async (architecture) => {
    const descriptor = descriptorMetadata(app);
    const metadata = await metadataSummary();
    const rawExplicit = descriptor.abi ?? metadata?.summary?.abi ?? metadata?.metadata?.abi ?? null;
    const explicit = typeof rawExplicit === 'string' && rawExplicit.trim() ? rawExplicit.trim() : null;
    const rawBits = descriptor.bits ?? metadata?.summary?.bits;
    const bits = rawBits == null ? 64 : (typeof rawBits === 'number' && Number.isSafeInteger(rawBits) && rawBits > 0 ? rawBits : null);
    let platform = normalizePlatform(descriptor.platform ?? metadata?.summary?.platform);
    if (architecture === 'riscv64') {
      if (rawExplicit != null && !explicit) return { supported:false, reason:'riscv-explicit-abi-invalid' };
      if (explicit) {
        const plugin = resolveABIPlugin({ architecture, platform:platform ?? 'unix', abiId:explicit });
        return plugin?.supported ? { supported:true, abiId:plugin.id, platform:platform ?? 'unix', evidence:'explicit' } : { supported:false, reason:'riscv-explicit-abi-unsupported' };
      }
      if (bits == null) return { supported:false, reason:'riscv-bits-invalid' };
      const flags = metadata?.metadata?.flags;
      if (flags == null) return { supported:false, reason:'riscv-elf-flags-unavailable' };
      const selected = riscvAbiFromElfFlags(flags, { bits });
      return selected?.supported && selected.abiId
        ? { supported:true, abiId:selected.abiId, platform:platform ?? 'unix', evidence:'elf-e-flags' }
        : { supported:false, reason:selected?.reason || 'riscv-abi-unproven' };
    }
    if (architecture === 'x86_64') {
      if (rawExplicit != null && !explicit) return { supported:false, reason:'x86-64-explicit-abi-invalid' };
      platform ??= formatOf(app) === 'pe' ? 'windows' : formatOf(app) === 'elf' ? 'unix' : null;
      const plugin = resolveABIPlugin({ architecture, platform, ...(explicit ? { abiId:explicit } : {}) });
      return plugin?.supported ? { supported:true, abiId:plugin.id, platform:platform ?? 'unknown', evidence:explicit ? 'explicit' : 'format-platform' } : { supported:false, reason:'x86-64-abi-unproven' };
    }
    return { supported:false, reason:`semantic-function-unsupported-architecture:${architecture || 'unknown'}` };
  };

  const produceFunction = async (id, options = {}, localProjection = null) => {
    const range = rangeFor(app, id);
    if (!range.ok) return unsupported(id, range.reason || 'function-range-unavailable');
    if (localProjection && (!localProjection.stillCurrent() || range.start !== localProjection.range.start
        || range.end !== localProjection.range.end || range.region.id !== localProjection.range.region.id)) {
      return unsupported(id, 'macho-object-relocations-unapplied');
    }
    const architecture = architectureOf(app);
    const symbols = app?.symbols;
    const name = symbols?.nameAt?.(range.start) ?? symbols?.label?.(range.start) ?? null;

    if (supportsArm64SemanticAnalysis(architecture)) {
      if (!app?.backend || !range.region || !storeValue(app, 'canDisassemble') || !symbols?.functionCount) return unsupported(id, 'arm64-function-producer-unavailable');
      const alignment = Number(storeValue(app, 'instructionAlignment') ?? storeValue(app, 'capability')?.instructionAlignment ?? 4);
      if (alignment !== 4) return unsupported(id, 'arm64-legacy-producer-requires-4-byte-instructions');
      // BigInt division floors, so an unaligned function start would silently
      // analyze the preceding instruction row and publish it as the canonical
      // result for the unaligned address. Match `App.analyzeFunctionAt()` and
      // fail closed instead (#4969).
      const delta = range.start - BigInt(range.region.vmAddr);
      if (delta < 0n || delta % 4n !== 0n) return unsupported(id, 'arm64-function-start-unaligned');
      // Legacy row indices are JavaScript numbers end to end. A row index
      // beyond MAX_SAFE_INTEGER silently rounds to a neighboring instruction
      // row, so the producer would analyze and publish a different function
      // than the one requested (#5062); such ranges must fail closed.
      const rowOffset = delta / 4n;
      const endRowExact = (range.end - BigInt(range.region.vmAddr) + 3n) / 4n - 1n;
      const maxRowExact = BigInt(range.region.size) / 4n - 1n;
      const MAX_ROW = BigInt(Number.MAX_SAFE_INTEGER);
      if (rowOffset > MAX_ROW || endRowExact > MAX_ROW || maxRowExact > MAX_ROW) {
        return unsupported(id, 'function-row-index-unrepresentable');
      }
      if (maxRowExact < 0n) return unsupported(id, 'function-range-empty');
      const startRow = Number(rowOffset);
      const maxRow = Number(maxRowExact);
      const endRow = Math.min(Number(endRowExact), maxRow);
      if (startRow < 0 || endRow < startRow) return unsupported(id, 'function-range-empty');
      const effectiveBackend = localProjection?.backend
        ?? patchedBackendFor(app.backend, app.patches, storeValue(app, 'regions') ?? [range.region]);
      const value = await analyzeFunctionCached(effectiveBackend, range.region, startRow, endRow, symbols, options.onProgress, { ...options, architecture });
      if (localProjection && !localProjection.stillCurrent()) return unsupported(id, 'macho-object-relocations-unapplied');
      let effectiveModel = value?.model ?? null;
      let effectiveEndAddress = range.end;
      let effectiveComplete = range.complete !== false;
      let effectiveReason = value?.truncated ? 'analysis-budget' : range.reason || null;
      let effectiveProvenance = range.provenance;
      let provenEnd = undefined;
      if (!value?.truncated && range.complete === false && range.reason === 'function-end-unproven' && effectiveModel) {
        const proof = proveFunctionEnd(effectiveModel, range, symbols);
        if (proof.proven) {
          effectiveModel = trimModelToProvenEnd(effectiveModel, proof.provenEnd);
          effectiveEndAddress = proof.provenEnd;
          effectiveComplete = true;
          effectiveReason = null;
          effectiveProvenance = proof.provenance;
          provenEnd = proof.provenEnd;
        }
      }
      // REG-LARGE-FUNCTION-WORDS (tests/decompiler/large-function.test.mjs):
      // prove the end from every instruction, not from the shorter model.
      const { tailInstructions, ...analysed } = value ?? {};
      let codeEndProven = false;
      if (tailInstructions?.length && effectiveModel?.codeWords) {
        codeEndProven = range.complete !== false;
        const proof = codeEndProven ? null : proveFunctionEnd({ ...effectiveModel, truncated:false,
          instructions:effectiveModel.instructions.concat(tailInstructions) }, range, symbols);
        if (proof?.proven) {
          codeEndProven = true;
          const codeRows = Number((proof.provenEnd - range.start) / 4n);
          effectiveModel = { ...effectiveModel, codeRows, codeWords:effectiveModel.codeWords.slice(0, codeRows) };
        }
      }
      const completeness = value?.truncated ? 'truncated' : !effectiveComplete ? 'partial' : 'complete';
      const queryValue = effectiveModel
        ? {
            ...analysed,
            ...(codeEndProven ? { codeEndProven } : {}),
            ...(provenEnd != null ? { endRow: effectiveModel.endRow, endAddr: provenEnd - 4n } : {}),
            model: cloneableLegacyModel(effectiveModel),
          }
        : value;
      const enriched = {
        ...queryValue, functionId:functionId(range.start), architectureId:architecture,
        startAddress:range.start, endAddress:effectiveEndAddress, name,
        completeness:{
          complete:completeness === 'complete',
          reason:effectiveReason,
          provenance:effectiveProvenance,
          ...(provenEnd != null ? { provenEnd } : {}),
          regionId:range.region.id,
        },
      };
      return wrap(enriched, completeness, { reason:enriched.completeness.reason, architecture, producer:'legacy-arm64-compatibility' });
    }

    if (!['x86_64', 'riscv64'].includes(architecture) || typeof app?.backend?.analyzeSemanticFunction !== 'function') {
      return unsupported(id, `function-analysis-unsupported-architecture:${architecture || 'unknown'}`);
    }
    const span = range.end - range.start;
    if (span <= 0n) return unsupported(id, 'function-range-empty');
    const budgeted = span > BigInt(X86_SEMANTIC_FUNCTION_MAX_DECODE_BYTES);
    const length = Number(budgeted ? BigInt(X86_SEMANTIC_FUNCTION_MAX_DECODE_BYTES) : span);
    const abi = await abiFor(architecture);
    if (!abi.supported) return unsupported(id, abi.reason);
    const rawSliceIndex = storeValue(app, 'sliceIndex');
    const validatedSlice = validSliceIndex(rawSliceIndex);
    if (rawSliceIndex != null && (validatedSlice === null || validatedSlice < 0)) {
      return unsupported(id, 'invalid-slice-index');
    }
    const sliceIndex = validatedSlice !== null && validatedSlice >= 0 ? validatedSlice : 0;
    const requestedCompleteness = budgeted || range.complete === false ? 'partial' : 'complete';
    const canonical = await app.backend.analyzeSemanticFunction({
      address:range.start, length, architecture, abiId:abi.abiId, platform:abi.platform, sliceIndex,
      name:name ?? undefined, functionPrototype:queryFunctionPrototype(app, range.start, options),
      dwarfTypes:symbols?.dwarfTypes?.size ? symbols.allDwarfTypes() : null,
      functionDwarfTypes:symbols?.functionDwarfTypesAt?.(range.start) ?? null,
      dwarfGlobals:symbols?.dwarfGlobals?.size ? symbols.allDwarfGlobals() : null,
      completeness:requestedCompleteness, signal:options.signal ?? null,
      onIdentityProgress:options.onIdentityProgress ?? options.onProgress,
    });
    const completeness = budgeted ? 'truncated' : range.complete === false ? 'partial' : completenessOf(canonical);
    return wrap({
      ...canonical, functionId:functionId(range.start), startAddress:range.start,
      endAddress:range.start + BigInt(length), requestedEndAddress:range.end, name,
      truncated:budgeted, complete:completeness === 'complete',
    }, completeness, {
      reason:budgeted ? 'semantic-function-decode-budget' : range.reason || null,
      architecture, abiId:abi.abiId, abiEvidence:abi.evidence, producer:'canonical-semantic-function',
    });
  };

  const loadFunction = async (id, options = {}) => {
    if (typeof app?.analyzeFunction === 'function') {
      const value = await app.analyzeFunction(id, options);
      if (value != null) return wrap(value);
    }
    if (directFetch) {
      const value = await directFetch(addressOf(id) ?? id, options);
      if (value != null) return wrap(value);
    }
    return produceFunction(id, options);
  };

  // REG-ELF-DIRECT-INPUTS (#10101): a non-returning caller can fall
  // back to semantic JS. Its live x1/x2 may still contain earlier arguments.
  // Intersect the callee's observed GP inputs with this site's preparation.
  // This is display evidence, never a declaration or a recompile prototype.
  async function linkedCallInputs(model, signal) {
    const insns = model?.instructions;
    if (formatOf(app) !== 'elf' || architectureOf(app) !== 'arm64' ||
        !insns?.length || insns.length > 4096 || !insns.some(i => i.isCall)) return null;
    const entries = Object.create(null);
    const seen = new Set();
    for (const ins of insns) {
      if (seen.size >= 16) break;
      const target = ins.callTarget;
      if (ins.word >>> 26 !== 0x25 || typeof target !== 'bigint' || target <= 0n ||
          target !== ins.address + BigInt((ins.word << 6) >> 6) * 4n || seen.has(target) ||
          hasUserFunctionPrototype(app?.notes?.types, target)) continue;
      const range = rangeFor(app, target);
      if (!range.ok || range.start !== target || range.end - target > 1024n) continue;
      seen.add(target);
      const result = await loadFunction(target, { signal });
      const m = result?.value?.model;
      const args = m?.argRegs;
      if (m && !m.truncated && m.instructions?.[0]?.address === target &&
          m.instructions.length <= 256 && Array.isArray(args) && args.length <= 8 &&
          args.every((reg, i) => reg === i) && hasOnlyLocalStackAccess(m.instructions) &&
          !m.instructions.some(i => i.unknownMnemonic || i.data || i.parseError)) {
        const onlyRet = m.instructions.length === 1 && m.instructions[0].word === 0xd65f03c0;
        const proto = app.symbols.functionPrototypeAt?.(target);
        // An empty GP mask can also describe a floating-point function.
        // Admit single-block scalar leaves only, with contiguous S registers
        // read before their first write. Do not mix banks or include stack args.
        const leaf = m.instructions.at(-1)?.isReturn && !m.instructions.slice(0, -1).some(i => i.isBranch || i.isCall);
        const written = new Set(), floats = new Set();
        let mixed = false;
        for (const i of m.instructions) {
          for (const reg of i.reads ?? []) {
            if (written.has(reg) || !/^v[0-7]$/.test(reg)) continue;
            if (i.ops?.some(o => o.text === 's' + reg[1])) floats.add(Number(reg[1]));
            else mixed = true;
          }
          for (const reg of i.writes ?? []) written.add(reg);
        }
        if (mixed || (floats.size && (args.length || !leaf ||
            ![...floats].sort().every((n, i) => n === i)))) continue;
        // REG-ELF-RET-LOW (#10101): MOV W0,#250; BL empty; ADD W1,W1,W1,SXTB
        // does not consume W0. A RET alone also fits void empty(void).
        // The hint is per target, so require matching use at every site in
        // this caller. preparedInputs still verifies the preceding X0 write.
        let arity = args.length + floats.size;
        if (onlyRet) {
          let bits = 0;
          for (const [index, call] of insns.entries()) {
            if (call.callTarget !== target) continue;
            if (typeof call.address !== 'bigint' || call.word >>> 26 !== 0x25) { bits = 0; break; }
            const width = signedLowReturnWidth(offset => {
              const pc = call.address + BigInt(offset) * 4n;
              const next = insns[index + offset];
              return next?.address === pc && !next.data && !next.unknownMnemonic && !next.parseError ? next.word : null;
            });
            if (!width || (bits && bits !== width)) { bits = 0; break; }
            bits = width;
          }
          if (!bits) continue;
          arity = 1;
        }
        if ((arity || (leaf && written.has('x0') && !m.instructions.some(i => i.reads?.includes('sp')))) &&
            (!proto || proto.params?.length === arity)) {
          entries[target.toString()] = { arity, fp:floats.size !== 0 };
        }
      }
    }
    return entries;
  }

  const isCxxMangledSymbol = (sym) =>
    typeof sym === 'string' && (/^_?_Z/.test(sym) || sym.startsWith('?'));

  // Shared by ordinary decompilation and explicit member-only recovery. The
  // same IR and canonical producer establish every published binary fact.
  const projectCxxFunction = async (result, id, options = {}) => {
    const address=addressOf(id)??result?.value?.startAddr??result?.value?.startAddress;
    const returnsValue=(result?.value?.setsReturnValue??result?.value?.model?.facts?.setsReturnValue)===true?true:undefined;
    let projectionIr=null,cxxEvidence=null;
    if(result?.value?.model&&supportsArm64SemanticAnalysis(architectureOf(app))){
      const entry=ensureCxxEvidenceProviderForApp(app);
      if(entry){
        if(entry.__settled===undefined){
          entry.__settled=false;
          entry.buildPromise.then(()=>{entry.__settled=true;},()=>{entry.__settled=true;});
        }
        const isLargeBinary = (app?.symbols?.funcs?.length ?? 0) > 4000;
        // Small binaries always wait for the C++ index: it is cheap there, and
        // skipping it made the same function decompile differently depending
        // on timing (a non-mangled method lost its vtable-proven receiver type).
        // Large binaries keep the non-blocking path.
        const shouldAwaitCxx = options.awaitCxxIndex === true || entry.__settled === true || !isLargeBinary;
        if(!shouldAwaitCxx) return { projectionIr: null, cxxEvidence: null };
        const builtIndex=await entry.buildPromise;
        throwIfAborted(options.signal);
        if(cxxMemberIndexForApp(app)!==entry.provider.memberIndex())throw new Error('C++ recovery binding changed');
        if(builtIndex&&!builtIndex.empty){
          let addrBig = null; try { addrBig = address != null ? BigInt(address) : null; } catch { addrBig = null; }
          const addrKey = addrBig != null ? addrBig.toString() : null;
          const fnSymName = addrBig == null ? null : app?.symbols?.nameAt?.(addrBig);
          const indexedSymName = builtIndex.symbolNameFor?.(addrBig) ?? null;
          const isCxxCandidate = addrKey != null && (
            Boolean(builtIndex.bySlotAddress?.has(addrKey)) ||
            Boolean(builtIndex.symbolOwners?.has(addrKey)) ||
            Boolean(builtIndex.typedArguments?.has(addrKey)) ||
            isCxxMangledSymbol(indexedSymName) ||
            isCxxMangledSymbol(fnSymName)
          );
          if(isCxxCandidate){
            // REG-CXX-DEMAND-IR (arm64-engine-policy): _Z13test_cpp_rttiv has no receiver to bind.
            try {
              cxxEvidence=entry.provider.projectForFunction({
                functionAddress:addrBig, functionName:fnSymName, enableTypedArguments:options.typedArgumentRecovery===true,
                get ir() {
                  const opts = architectureDecompilerOptions(app, result.value.model, result.value, options);
                  projectionIr = irFor(result.value.model, { ...opts, ...(returnsValue ? {returnsValue} : {}),
                    symbolFor:a=>app?.symbols?.nameAt?.(a)??null });
                  return projectionIr;
                },
              });
            } catch { cxxEvidence=null; }
          } else {
            try {
              entry.provider.projectForFunction({functionAddress:addrBig,
                functionName:fnSymName,ir:null,
                enableTypedArguments:options.typedArgumentRecovery===true});
            } catch { cxxEvidence=null; }
          }
        } else {
          try {
            const addrBig = address != null ? BigInt(address) : null;
            entry.provider.projectForFunction({functionAddress:addrBig,
              functionName:addrBig==null?null:app?.symbols?.nameAt?.(addrBig),ir:null,
              enableTypedArguments:options.typedArgumentRecovery===true});
          } catch { cxxEvidence=null; }
        }
      }
    }
    return {address,returnsValue,projectionIr,cxxEvidence};
  };

  const codeSymbolName = (selectedName, target) => resolveCodeSymbolName(selectedName, target, app);

  const adapter = {
    async currentIdentity(options = {}) {
      if (options.signal?.aborted) {
        throw abortError(options.signal);
      }
      const fileInfo = currentInfo(app);
      const project = storeValue(app, 'project') ?? app?.workspace?.project ?? app?.project ?? null;
      let binaryId = app?.backend?.binaryId ?? fileInfo?.binaryId ?? fileInfo?.sha256 ?? fileInfo?.hash ?? project?.binaryHash ?? project?.binary?.hash ?? null;
      if (options.scopedSourceIdentity === true) {
        // Scoped queries never force a full-file hash and do not treat a
        // display/project hash as proof of the current source's contents.
        const local = scopedImmutableSourceIdentity(app, app?.backend?.file ?? storeValue(app, 'file'));
        if (!local) {
          const error = new Error('scoped-analysis-disabled-or-source-unavailable');
          error.code = 'ANALYSIS_QUERY_SCOPED_SOURCE_UNAVAILABLE';
          throw error;
        }
        const verified = app?.backend?.binaryId;
        binaryId = typeof verified === 'string' && /^bin_sha256_[0-9a-f]{64}$/.test(verified) ? verified : local;
      }
      if (!binaryId && typeof app?.backend?.ensureBinaryId === 'function') {
        try { binaryId = await app.backend.ensureBinaryId({ signal:options.signal ?? null, onProgress:options.onIdentityProgress ?? options.onProgress }); }
        catch (error) { if (options.signal?.aborted || error?.name === 'AbortError' || error?.stale) throw error; }
      }
      if (!binaryId && typeof app?.ensureAnalysisIdentity === 'function') {
        try { binaryId = await app.ensureAnalysisIdentity(); } catch { recordFallback('app-adapter:catch_L1871'); /* fail below */ }
      }
      if (typeof binaryId !== 'string' || binaryId.trim() === '') {
        const error = new Error('analysis-query-binary-unbound');
        error.code = 'ANALYSIS_QUERY_BINARY_UNBOUND';
        throw error;
      }
      const projectRevision = project?.revision ?? app?.projectRevision ?? app?.workspace?.bindingRevision ?? 0;
      const analysisEpoch = app?.backend?.gen ?? app?.analysisEpoch ?? 0;
      return { binaryId:binaryId.trim(), projectRevision:identityGeneration(projectRevision, 'analysis-query-project-revision-invalid'), artifactVersions:artifactVersions(app), analysisEpoch:identityGeneration(analysisEpoch, 'analysis-query-epoch-invalid') };
    },

    async binaryInfo(snapshot) {
      const info = currentInfo(app);
      const slice = currentSlice(app);
      const value = {
        binaryId:snapshot.binaryId, name:info?.name ?? storeValue(app, 'file')?.name ?? null,
        size:info?.size ?? storeValue(app, 'file')?.size ?? null,
        formatId:formatOf(app) || (info?.format ?? null), architecture:architectureOf(app) || null,
        sliceIndex:(() => {
          const validatedSlice = validSliceIndex(storeValue(app, 'sliceIndex'));
          return validatedSlice !== null && validatedSlice >= 0 ? validatedSlice : -1;
        })(),
        capability:storeValue(app, 'capability') ?? slice?.capability ?? info?.capability ?? null,
        regions:(storeValue(app, 'regions') || []).map((r) => ({ id:r.id, name:r.name ?? null, section:r.section ?? null, vmAddr:r.vmAddr, size:r.size, exec:r.exec === true, read:r.read === true, write:r.write === true })),
      };
      return wrap(value, info ? 'complete' : 'partial', { reason:info ? null : 'file-info-unavailable' });
    },

    async functions(_snapshot, query = {}, page = {}, options = {}) {
      const symbols = app?.symbols;
      if (!symbols?.funcs) return unsupported(null, 'function-index-unavailable');
      const rawNeedle = query.text ?? query.name ?? '';
      if (typeof rawNeedle !== 'string') return unsupported(null, 'function-query-text-invalid');
      const needle = rawNeedle.trim().toLowerCase();
      const exactName = query.exactName === true;
      const hasAddress = Object.prototype.hasOwnProperty.call(query, 'address') && query.address != null;
      const exactAddress = addressOf(query.address);
      if (hasAddress && (exactAddress == null || exactAddress < 0n)) {
        return unsupported(null, 'function-query-address-invalid');
      }
      const { offset, limit } = pageOf(page);
      const count = Math.min(symbols.funcs.length, MAX_FUNCTION_SCAN);
      const indexComplete = symbols.functionStartsComplete === true && count === symbols.funcs.length;
      const abortIfNeeded = () => {
        if (options.signal?.aborted) throw options.signal.reason ?? Object.assign(new Error('AbortError'), { name:'AbortError' });
      };
      const rowAt = (address, name = symbols.nameAt?.(address) ?? null) => {
        const fn = symbols.functionAt?.(address);
        return { id:functionId(address), address, name, end:fn?.end ?? null, size:fn?.end != null ? fn.end - address : null, evidence:symbols.functionEvidence?.(address) ?? null };
      };

      if (exactAddress == null && !needle) {
        const start = Math.min(offset, count);
        const end = Math.min(count, start + limit);
        const rows = [];
        for (let i = start; i < end; i++) {
          abortIfNeeded();
          const address = BigInt(symbols.funcs[i]);
          rows.push(rowAt(address));
        }
        return {
          value:rows,
          page:{ offset, limit, returned:rows.length, total:indexComplete ? count : null, next:end < count ? end : null },
          status:{ completeness:indexComplete ? 'complete' : 'partial', paged:true, reason:indexComplete ? null : count < symbols.funcs.length ? 'function-scan-budget' : discoveryIncompleteReason(symbols) },
        };
      }

      const rows = [];
      let matched = 0;
      let hasMore = false;
      let exhausted = true;
      for (let i = 0; i < count; i++) {
        abortIfNeeded();
        const address = BigInt(symbols.funcs[i]);
        const name = symbols.nameAt?.(address) ?? null;
        if (exactAddress != null && address !== exactAddress) continue;
        if (needle && (exactName
          ? String(name ?? '').toLowerCase() !== needle
          : !String(name ?? '').toLowerCase().includes(needle) && !address.toString(16).includes(needle.replace(/^0x/, '')))) continue;
        if (matched++ < offset) continue;
        if (rows.length >= limit) {
          hasMore = true;
          exhausted = false;
          break;
        }
        rows.push(rowAt(address, name));
        if (exactAddress != null) break;
      }
      const scanComplete = exhausted && count === symbols.funcs.length;
      const complete = indexComplete && scanComplete;
      return {
        value:rows,
        page:{ offset, limit, returned:rows.length, total:complete ? matched : null, next:hasMore ? offset + rows.length : null },
        status:{ completeness:complete ? 'complete' : 'partial', paged:true, reason:complete ? null : count < symbols.funcs.length ? 'function-scan-budget' : !scanComplete ? 'function-filter-page-bounded' : discoveryIncompleteReason(symbols) },
      };
    },

    async functionById(_snapshot, id, options = {}) { return loadFunction(id, options); },

    async instructions(_snapshot, range, page = {}, options = {}) {
      const request = range && typeof range === 'object' ? range : { functionId:range };
      let start = addressOf(request.start ?? request.address);
      let end = addressOf(request.end);
      // A functionId projection must inherit the function-range completeness:
      // `ok:true` means a safe bounded window exists, not that the whole
      // function body was proven (#5996). An explicit caller-supplied
      // {start,end} range keeps the read-completeness contract of that range.
      let rangeComplete = true;
      let rangeReason = null;
      if (start == null && request.functionId != null) {
        const fnRange = rangeFor(app, request.functionId);
        if (!fnRange.ok) return unsupported(request.functionId, fnRange.reason);
        start = fnRange.start;
        end = fnRange.end;
        rangeComplete = fnRange.complete !== false;
        rangeReason = fnRange.reason ?? null;
      }
      if (start == null) return unsupported(null, 'instruction-range-start-required');
      const rawLength = request.length ?? (end == null ? 4096 : end - start);
      let length = positiveSafeIntegerScalar(rawLength);
      if (length == null) return unsupported(null, 'instruction-range-invalid');
      const truncated = length > 1024 * 1024;
      length = Math.min(length, 1024 * 1024);
      const effectiveBackend = patchedBackendFor(app?.backend, app?.patches, storeValue(app, 'regions'));
      if (typeof effectiveBackend?.disassembleAt === 'function') {
        const decoded = await effectiveBackend.disassembleAt(start, { architecture:architectureOf(app), length, signal:options.signal ?? null });
        if (decoded?.supported && decoded?.found) {
          const rows = (decoded.instructions || []).map((insn, i) => ({ id:insn.instructionId ?? `${functionId(insn.address ?? start)}:${i}`, address:insn.address == null ? null : BigInt(insn.address), size:Number(insn.length ?? insn.size ?? 0), mnemonic:String(insn.mnemonic ?? insn.instructionFamily ?? ''), operands:String(insn.opStr ?? insn.operands ?? ''), raw:insn }));
          const shortRead = decoded.readComplete === false;
          const completeness = truncated ? 'truncated' : shortRead ? 'truncated' : !rangeComplete ? 'partial' : 'complete';
          return paged(
            rows,
            page,
            completeness,
            { reason:truncated ? 'instruction-read-budget' : shortRead ? 'instruction-read-short' : rangeReason },
          );
        }
      }
      const result = await loadFunction(request.functionId ?? start, options);
      const rows = result?.value?.model?.instructions;
      return rows ? paged(rows, page, result.status?.completeness ?? completenessOf(result.value)) : unsupported(request.functionId ?? start, 'instruction-producer-unavailable');
    },

    async semanticIR(_snapshot, id, options = {}) {
      if (typeof app?.getSemanticIR === 'function') {
        const value = await app.getSemanticIR(id, options);
        if (value != null) return wrap(value);
      }
      const result = await loadFunction(id, options);
      const value = semanticIR(result?.value);
      return value == null ? unsupported(id, result?.value ? 'semantic-ir-v2-unavailable' : 'function-producer-unavailable') : wrap(value, result.status?.completeness);
    },

    async cfg(_snapshot, id, options = {}) {
      if (typeof app?.getCFG === 'function') {
        const value = await app.getCFG(id, options);
        if (value != null) return wrap(value);
      }
      const result = await loadFunction(id, options);
      const value = semanticCFG(result?.value);
      if (value != null) return wrap(value, result.status?.completeness);
      if (!options.autoWasm && architectureOf(app) === 'x86_64') {
        const range = rangeFor(app, id);
        if (range.ok && range.end > range.start && (range.end - range.start) <= BigInt(X86_64_DECOMPILE_MAX_BYTES)) {
          const backend = patchedBackendFor(app.backend, app.patches, storeValue(app, 'regions') ?? [range.region]);
          const decoded = await backend?.disassembleAt?.(range.start, {
            architecture:'x86_64', length:Number(range.end - range.start), signal:options.signal,
          });
          throwIfAborted(options.signal);
          const insts = Array.isArray(decoded?.instructions) ? decoded.instructions : [];
          if (decoded?.supported === true && decoded.found === true && insts.length > 0) {
            const addrToIdx = new Map();
            for (let i = 0; i < insts.length; i += 1) {
              if (typeof insts[i]?.address === 'bigint') addrToIdx.set(insts[i].address, i);
            }
            const parseTarget = (ins) => {
              if (typeof ins?.branchTarget === 'bigint') return ins.branchTarget;
              if (typeof ins?.target === 'bigint') return ins.target;
              const ops = String(ins?.operands || ins?.opStr || '').trim();
              const m = /^(?:0x)?([0-9a-f]+)$/i.exec(ops);
              if (m) { try { return BigInt('0x' + m[1]); } catch { recordFallback('app-adapter:x86_64_cfg_target_parse'); return null; } }
              return null;
            };
            const isJcc = (mn) => /^(?:j(?!mp$)[a-z]+|loop(?:ne|nz|e|z)?)$/i.test(mn);
            const isJmp = (mn) => /^jmp$/i.test(mn);
            const isTerm = (mn) => /^(ret|retn|retq|iret|iretq|ud2|hlt)$/i.test(mn);
            const leaders = new Set([0]);
            for (let i = 0; i < insts.length; i += 1) {
              const mn = String(insts[i]?.mnemonic || '').trim().toLowerCase();
              if (isJcc(mn) || isJmp(mn)) {
                const t = parseTarget(insts[i]);
                if (t != null && addrToIdx.has(t)) leaders.add(addrToIdx.get(t));
                if (i + 1 < insts.length) leaders.add(i + 1);
              } else if (isTerm(mn)) {
                if (i + 1 < insts.length) leaders.add(i + 1);
              }
            }
            const sortedLeaders = Array.from(leaders).sort((a, b) => a - b);
            const blocks = [];
            const idxToBlockId = new Map();
            for (let bi = 0; bi < sortedLeaders.length; bi += 1) {
              const startIdx = sortedLeaders[bi];
              const endIdx = (bi + 1 < sortedLeaders.length) ? sortedLeaders[bi + 1] : insts.length;
              const startAddr = typeof insts[startIdx]?.address === 'bigint' ? insts[startIdx].address : BigInt(startIdx);
              const bid = `bb_${startAddr.toString(16)}`;
              idxToBlockId.set(startIdx, bid);
              blocks.push({
                id: bid,
                startAddress: startAddr,
                address: startAddr,
                insts: insts.slice(startIdx, endIdx),
              });
            }
            const edges = [];
            for (let bi = 0; bi < sortedLeaders.length; bi += 1) {
              const startIdx = sortedLeaders[bi];
              const endIdx = (bi + 1 < sortedLeaders.length) ? sortedLeaders[bi + 1] : insts.length;
              const fromId = idxToBlockId.get(startIdx);
              const lastIns = insts[endIdx - 1];
              const mn = String(lastIns?.mnemonic || '').trim().toLowerCase();
              const fallId = (endIdx < insts.length) ? idxToBlockId.get(endIdx) : null;
              if (isJcc(mn)) {
                const t = parseTarget(lastIns);
                const tIdx = t != null ? addrToIdx.get(t) : undefined;
                if (tIdx != null && idxToBlockId.has(tIdx)) {
                  edges.push({ from: fromId, to: idxToBlockId.get(tIdx), kind: tIdx <= startIdx ? 'back' : 'conditional-true' });
                }
                if (fallId) edges.push({ from: fromId, to: fallId, kind: 'conditional-false' });
              } else if (isJmp(mn)) {
                const t = parseTarget(lastIns);
                const tIdx = t != null ? addrToIdx.get(t) : undefined;
                if (tIdx != null && idxToBlockId.has(tIdx)) {
                  edges.push({ from: fromId, to: idxToBlockId.get(tIdx), kind: tIdx <= startIdx ? 'back' : 'jump' });
                }
              } else if (!isTerm(mn) && fallId) {
                edges.push({ from: fromId, to: fallId, kind: 'fallthrough' });
              }
            }
            return wrap({ entryBlockId: blocks[0].id, blocks, edges, architecture: 'x86_64' }, 'partial');
          }
        }
      }
      return unsupported(id, result?.value ? 'cfg-unavailable' : 'function-producer-unavailable');
    },

    async callers(_snapshot, id, page = {}, options = {}) {
      const address = addressOf(id);
      if (address == null || typeof app?.ensureProgram !== 'function') return unsupported(id, 'program-index-unavailable');
      const program = await app.ensureProgram({ signal:options.signal ?? null, onProgress:options.onProgress, priority:options.priority, budget:options.budget });
      if (!program?.callersOf) return unsupported(id, 'program-index-unavailable');
      if (program.graphCompleteness && (!program.graphCompleteness.supported || program.graphCompleteness.unsupported)) {
        return unsupported(id, program.queryIncompleteReason || program.graphCompleteness.reasons?.[0] || 'unsupported-program-analysis');
      }
      if (program.unsupported) {
        return unsupported(id, program.queryIncompleteReason || 'unsupported-program-analysis');
      }
      const { offset, limit } = pageOf(page);
      // MAX_PAGE bounds a single page (via pageOf), never the cumulative
      // offset: the producer only serves a leading prefix, so reaching an
      // offset beyond MAX_PAGE requires fetching the full prefix.
      const cumulativeLimit = cumulativePageLimit(offset, limit);
      if (cumulativeLimit == null) return unsupportedPage(id, page, 'page-range-overflow');
      const source = program.callersOf(address, cumulativeLimit);
      const sourceRows = Array.from(source || []);
      const queryLimited = source?.queryLimited === true;
      const result = paged(
        sourceRows,
        page,
        source?.complete === false || queryLimited ? 'partial' : 'complete',
        { reason:source?.incompleteReason ?? (queryLimited ? 'query-limit' : null) },
      );
      if (source?.queryLimited === true && result.page.next == null) {
        // A capped producer may expose one empty boundary page at exactly its
        // current prefix length. Advance once so offset=5000 does not repeat
        // itself, but stop when the producer's entire prefix is already below
        // the requested offset: there is no evidence for another page and an
        // unconditional cursor would create an infinite empty continuation.
        const canProbeBeyondPrefix = sourceRows.length >= result.page.offset;
        if (canProbeBeyondPrefix) {
          const next = nextPageOffset(
            result.page.offset,
            result.page.returned > 0 ? result.page.returned : result.page.limit,
          );
          if (next != null) result.page.next = next;
        }
      }
      return result;
    },

    async callees(_snapshot, id, page = {}, options = {}) {
      const range = rangeFor(app, id);
      if (!range.ok || typeof app?.ensureProgram !== 'function') return unsupported(id, range.reason || 'program-index-unavailable');
      const program = await app.ensureProgram({ signal:options.signal ?? null, onProgress:options.onProgress, priority:options.priority, budget:options.budget });
      if (!program?.calleesOf) return unsupported(id, 'program-index-unavailable');
      if (program.graphCompleteness && (!program.graphCompleteness.supported || program.graphCompleteness.unsupported)) {
        return unsupported(id, program.queryIncompleteReason || program.graphCompleteness.reasons?.[0] || 'unsupported-program-analysis');
      }
      if (program.unsupported) {
        return unsupported(id, program.queryIncompleteReason || 'unsupported-program-analysis');
      }
      const { offset, limit } = pageOf(page);
      const cumulativeLimit = cumulativePageLimit(offset, limit);
      if (cumulativeLimit == null) return unsupportedPage(id, page, 'page-range-overflow');
      const source = program.calleesOf(range.start, range.end, cumulativeLimit);
      const sourceRows = Array.from(source || []);
      // The scan only covers the validated range; an unproven function extent
      // (analysis window or region clip) keeps the query partial (#5991).
      const rangeIncomplete = range.complete === false;
      const queryLimited = source?.queryLimited === true;
      const reason = source?.incompleteReason ?? (queryLimited ? 'query-limit' : (rangeIncomplete ? (range.reason ?? 'function-extent-unproven') : null));
      const result = paged(sourceRows, page, source?.complete === false || queryLimited || rangeIncomplete ? 'partial' : 'complete', { reason });
      if (queryLimited && result.page.next == null) {
        const canProbeBeyondPrefix = sourceRows.length >= result.page.offset;
        if (canProbeBeyondPrefix) {
          const next = nextPageOffset(
            result.page.offset,
            result.page.returned > 0 ? result.page.returned : result.page.limit,
          );
          if (next != null) result.page.next = next;
        }
      }
      return result;
    },

    async xrefs(_snapshot, id, page = {}, options = {}) {
      const address = addressOf(id);
      if (address == null) return unsupported(id, 'program-index-unavailable');
      // REG-CALLS-TABLE (issue-3882-analysis-query-xrefs-continuation.test.mjs):
      // keep table slots visible even behind a full page of code sites, without
      // starting another code scan when the published call index is partial.
      const tablesOnly = page?.dataPointersOnly === true;
      let program;
      if (tablesOnly) {
        if (typeof app?.backend?.dataReferencesTo !== 'function') return unsupportedPage(id, page, 'data-references-unavailable');
        program = {};
      } else {
        if (typeof app?.ensureProgram !== 'function') return unsupported(id, 'program-index-unavailable');
        program = await app.ensureProgram({ signal:options.signal ?? null, onProgress:options.onProgress, priority:options.priority, budget:options.budget });
        if (!program) return unsupported(id, 'program-index-unavailable');
        if (program.graphCompleteness && (!program.graphCompleteness.supported || program.graphCompleteness.unsupported)) {
          return unsupported(id, program.queryIncompleteReason || program.graphCompleteness.reasons?.[0] || 'unsupported-program-analysis');
        }
        if (program.unsupported) {
          return unsupported(id, program.queryIncompleteReason || 'unsupported-program-analysis');
        }
      }
      const { offset, limit } = pageOf(page);
      const cap = cumulativePageLimit(offset, limit);
      if (cap == null) return unsupportedPage(id, page, 'page-range-overflow');
      const { rows, queryLimited, complete, reason, pointersAvailable, pointerScanFailed } =
        await programXrefRows(app, program, address, cap, options.signal, options.autoWasm, !tablesOnly);
      // REG-CALLS-TABLE (#10217): warn about a failed lookup in the Calls
      // card, but stay quiet when this file has no data-reference provider.
      if (tablesOnly && !pointersAvailable) {
        return unsupportedPage(id, page, pointerScanFailed ? 'data-references-failed' : 'data-references-unavailable');
      }
      const result = paged(rows, page, complete ? 'complete' : 'partial', {
        reason,
        ...(tablesOnly ? { scope:'data-pointers' } : {}),
        ...(queryLimited ? { truncationReason:'query-limit' } : {}),
      });
      if (queryLimited && result.page.next == null && rows.length >= result.page.offset) {
        const next = nextPageOffset(
          result.page.offset,
          result.page.returned > 0 ? result.page.returned : result.page.limit,
        );
        if (next != null) result.page.next = next;
      }
      return result;
    },

    async types(_snapshot, scope, _page = {}, options = {}) {
      if (typeof app?.getTypes === 'function') {
        const value = await app.getTypes(scope, options);
        if (value != null) return wrap(value);
      }
      const id = scope?.functionId ?? scope?.address ?? scope;
      const result = await loadFunction(id, options);
      const model = result?.value?.model;
      return model ? wrap(inferFunctionTypes(app, model), result.status?.completeness, { inference:true }) : unsupported(id, 'typed-function-projection-unavailable');
    },

    async evidence(_snapshot, query = {}, page = {}, options = {}) {
      const rawTarget = query?.functionId ?? query?.address ?? null;
      const targetAddress = addressOf(rawTarget);
      // Only a canonical address or an explicitly allowed string identity may
      // select evidence. A structured value must never coerce through String()
      // into another function's id, and an explicitly invalid target fails
      // closed instead of scanning unfiltered or loading garbage.
      const targetId = targetAddress != null ? functionId(targetAddress)
        : (typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : null);
      if (rawTarget != null && targetAddress == null && targetId == null) {
        return unsupported(rawTarget, 'evidence-target-invalid');
      }
      if (typeof app?.getEvidence === 'function') {
        const providerQuery = { ...query };
        delete providerQuery.functionId;
        delete providerQuery.address;
        if (targetId != null) providerQuery.functionId = targetId;
        const value = await app.getEvidence(providerQuery, options);
        return value == null ? unsupported(targetId, 'evidence-store-unavailable') : paged(Array.isArray(value) ? value : [value], page);
      }

      const rows = [];
      const deep = app?.autoReport?.report?.deep || [];
      if (targetAddress == null && targetId == null) {
        rows.push(...deep);
      } else {
        for (const item of deep) {
          const itemAddr = addressOf(item?.functionId ?? item?.address ?? item?.addr ?? item?.startAddress);
          const itemFnId = typeof item?.functionId === 'string' && item.functionId.trim() ? item.functionId.trim()
            : (itemAddr != null ? functionId(itemAddr) : null);
          if ((targetAddress != null && itemAddr != null && itemAddr === targetAddress) ||
              (targetId != null && itemFnId === targetId)) {
            rows.push(item);
          }
        }
      }

      let decompilerCompleteness = 'complete';
      if (targetAddress != null || targetId != null) {
        const result = await loadFunction(rawTarget, options);
        const functionCompleteness = completenessOf(result, 'complete');
        if (functionCompleteness !== 'unsupported') decompilerCompleteness = functionCompleteness;
        for (const evidence of result?.value?.decompiler?.evidence || []) {
          rows.push({ kind:'decompiler', functionId:targetId ?? rawTarget, evidence });
        }
        if (!rows.length && result?.status?.completeness === 'unsupported') {
          return unsupported(rawTarget, result.status.reason || 'function-range-unavailable');
        }
      }

      if (!rows.length && targetAddress != null) {
        const range = rangeFor(app, targetAddress);
        if (!range.ok) return unsupported(rawTarget, range.reason || 'function-range-unavailable');
      }

      const autoTruncated = app?.autoReport?.report?.truncated === true;
      const completeness = decompilerCompleteness !== 'complete' ? decompilerCompleteness : (autoTruncated ? 'partial' : 'complete');
      return rows.length ? paged(rows, page, completeness) : unsupported(rawTarget, 'evidence-store-unavailable');
    },

    async cxxMembers(_snapshot, id, options = {}) {
      if(!supportsArm64SemanticAnalysis(architectureOf(app)))return unsupported(id,'cxx-member-producer-unsupported-architecture');
      const result=await loadFunction(id,options);
      if(!result?.value?.model)return unsupported(id,'cxx-member-ir-unavailable');
      const {cxxEvidence}=await projectCxxFunction(result,id,options);
      return wrap({schema:'analysis-query-cxx-members/v1',projected:cxxEvidence!=null,
        memberCount:cxxEvidence?.members?.length??0,projectionStatus:cxxEvidence?.status??'unproven'},
        result.status?.completeness,{reason:result.status?.reason??null});
    },

    async decompile(_snapshot, id, options = {}) {
      const displayNotes = app?.notes, displayGeneration = app?.backend?.gen;
      const displayFile = app?.store?.get?.('fileInfo'), displaySlice = app?.store?.get?.('sliceIndex');
      const objectScope = objectFunctionRelocations(app, id);
      let localProjection = null;
      if (objectScope) {
        try { localProjection = await localBranchProjection(app, objectScope, options); }
        catch (error) {
          if (options.signal?.aborted || error?.name === 'AbortError') throw error;
          recordFallback('app-adapter:macho-local-branch-projection-failed');
        }
        if (!localProjection) return unsupported(id, 'macho-object-relocations-unapplied');
      }
      // Every producer result crosses the same explicit DTO boundary, so the
      // canonical semantic path, an app-owned getDecompile() and the legacy
      // ARM64 decompiler cannot drift apart.
      let displayDeclaration = null;
      const publish = (value, completeness = null, status = {}) => {
        // Include projections returned directly by app.getDecompile as well as
        // cached models. Export/translation-unit callers never opt into display.
        if (options.globalDataDisplay === true && displayNotes && app?.notes === displayNotes
            && app?.backend?.gen === displayGeneration && app?.store?.get?.('fileInfo') === displayFile
            && app?.store?.get?.('sliceIndex') === displaySlice && !options.signal?.aborted) {
          const displayAddr = addressOf(id);
          if (displayAddr != null) value = displayCachedFunctionName(value, displayAddr,
            app.notes, app?.symbols?.originalExact?.(displayAddr)?.name);
        }
        const { value:published, withheld, unexpected } = publicDecompilerProjection(
          displayDeclaration?.types ? objcDisplaySignature(value, displayDeclaration) : standalonePointerView(value),
        );
        const valueCompleteness = completenessOf(value, 'complete');
        const baseCompleteness = completeness != null
          ? weakestCompleteness([completeness, valueCompleteness])
          : valueCompleteness;
        const lossReasons = Array.isArray(value?.lossReasons) && value.lossReasons.length > 0
          ? value.lossReasons.slice()
          : null;
        const enrichedStatus = lossReasons
          ? { ...status, lossReasons, ...(!status.reason ? { reason: lossReasons[0] } : {}) }
          : status;
        if (!withheld.length && !unexpected.length) return wrap(published, baseCompleteness, enrichedStatus);
        // Every field the projection gave up is an explicit availability loss
        // reported with the schema and the field names, never a silent drop.
        // A withheld deep field is `truncated`; an unknown field is schema
        // drift, so the published value is a `partial` projection of it.
        const truncated = withheld.length > 0;
        const projectionCompleteness = truncated ? 'truncated' : 'partial';
        const combinedCompleteness = weakestCompleteness([baseCompleteness, projectionCompleteness]);
        return wrap(published, combinedCompleteness, {
          ...enrichedStatus,
          reason:enrichedStatus.reason ?? (truncated ? 'decompile-projection-withheld' : 'decompile-projection-schema-drift'),
          projection:{ schema:DECOMPILE_DTO_SCHEMA, withheld, unexpected },
        });
      };
      // REG-ARM64-QUERY-AUTO (decompile-engine-field): a manual JS
      // preview is not proof the automatic ARM64 producer ran. Keep the
      // strict path separate at both cache levels and at the worker boundary.
      // REG-ARM64-ENGINE-ONLY: stale simpleDecompiler requests must
      // not bypass an engine rejection or publish a second cache entry.
      const engineOnly = engineRequired(app);
      const strictQuery = options.autoWasm === true &&
        (supportsArm64SemanticAnalysis(architectureOf(app)) || architectureOf(app) === 'aarch64');
      const nativeOnly = strictQuery || engineOnly;
      if (!nativeOnly && !localProjection && typeof app?.getDecompile === 'function') {
        const value = await app.getDecompile(id, options);
        if (value != null) return publish(value);
      }
      // REG-X86-DISPLAY (tests/decompiler/x86_64-wasm-coverage.test.mjs).
      // "add" at 0x1129 has a one-byte push at 0x112d. Preserve the decoder's
      // variable boundaries and let only the native emitter consume the bytes.
      // This interactive projection does not replace semantic IR or export.
      if (options.globalDataDisplay === true && architectureOf(app) === 'x86_64' &&
          (options.autoWasm || getEngineMode(options) !== 'js')) {
        const range = rangeFor(app, id);
        if (!range.ok || range.complete === false) return unsupported(id, range.reason || 'function-end-unproven');
        const length = range.end - range.start;
        if (length <= 0n || length > BigInt(X86_64_DECOMPILE_MAX_BYTES)) return unsupported(id, 'x86-display-limit');
        const metadata = await metadataSummary();
        throwIfAborted(options.signal);
        const descriptor = descriptorMetadata(app);
        // x32 pointers and unresolved ELF object relocations have different
        // meanings from a linked LP64 image, even for identical instructions.
        const format = formatOf(app);
        const linkedElf = format === 'elf' && [2, 3].includes(metadata?.metadata?.type ?? descriptor.type);
        if ((descriptor.bits ?? metadata?.summary?.bits) !== 64 || (!linkedElf && format !== 'pe')) {
          return unsupported(id, 'x86-display-image');
        }
        const abi = await abiFor('x86_64');
        throwIfAborted(options.signal);
        if (!['sysv-amd64', 'microsoft-x64'].includes(abi.abiId)) return unsupported(id, 'x86-display-image');
        const backend = patchedBackendFor(app.backend, app.patches, storeValue(app, 'regions') ?? [range.region]);
        const decoded = await backend?.disassembleAt?.(range.start, {
          architecture:'x86_64', length:Number(length), signal:options.signal,
        });
        throwIfAborted(options.signal);
        const instructions = decoded?.instructions;
        const last = Array.isArray(instructions) ? instructions.at(-1) : null;
        // A decoded prefix ending before the final RET is not the function.
        // extractX86_64Bytes checks continuity between these endpoints.
        if (decoded?.supported !== true || decoded.found !== true || decoded.readComplete !== true ||
            !last?.rawBytes?.length || instructions[0]?.address !== range.start ||
            typeof last.address !== 'bigint' || last.address + BigInt(last.rawBytes.length) !== range.end) {
          return unsupported(id, 'x86-display-decode');
        }
        const cachedFileBytes = await ensureFileBytesForApp(app, options);
        throwIfAborted(options.signal);
        const imageOptions = imageDecompilerOptions(
          app,
          null,
          cachedFileBytes ? { ...options, fileBytes:options.fileBytes ?? cachedFileBytes } : options,
        );
        try {
          const output = await decompileOffThread({ arch:'x86_64', instructions }, {
            ...imageOptions,
            addr:range.start,
            name:app.symbols?.nameAt?.(range.start) || '',
            symbolFor:(a) => app?.symbols?.nameAt?.(a) ?? null,
            abiId:abi.abiId,
            _engine:options._engine,
            autoWasm:true,
          }, { signal:options.signal });
          return publish(output, 'partial', { reason:'x86-display-experimental' });
        } catch (error) {
          if (error?.code === 'AUTO_WASM_REQUIRED' && !options.autoWasm) return unsupported(id, 'x86-display-decode');
          throw error;
        }
      }
      const startPatchVersion = app?.patches?.version ?? 0;
      const startPatchSize = app?.patches?.size ?? 0;
      const result = localProjection ? await produceFunction(id, options, localProjection) : await loadFunction(id, options);
      const functionCompleteness = result?.value?.completeness;
      const functionStatus = {
        reason:result?.status?.reason ?? functionCompleteness?.reason ?? null,
        ...(functionCompleteness?.provenance != null ? { provenance:functionCompleteness.provenance } : {}),
      };
      const storageDisplay = options.allowLinkedStorageDisplay === true;
      // REG-GLOBAL-DISPLAY-CACHE: text for the interactive view, with externs in
      // place of the bytes that a translation unit needs. It is deliberately not
      // a DECOMPILER_QUERY_OPTION_KEYS entry: translationUnit() forwards those,
      // and its cache key must never match a display result.
      const globalDisplay = options.globalDataDisplay === true;
      // Explicit bytes (including the short alias) can name a different ELF
      // to the one indexed by app.symbols. Do not reuse its DWARF or cached C.
      const externalImage = options.fileBytes != null || options.bytes != null;
      const requestedObjcSyntax = options.objcSyntax != null ? normalizeObjcSyntax(options.objcSyntax) : null;
      const address = addressOf(id) ?? result?.value?.startAddr ?? result?.value?.startAddress ?? null;
      const cachedDecompiler = result?.value?.decompiler ?? null;
      const functionPrototype = queryFunctionPrototype(app, address, options);
      if (globalDisplay && !functionPrototype && !startPatchSize && address != null && requestedObjcSyntax !== 'c') {
        displayDeclaration = objcDeclaration(app, address, {allowReturnOnly:true});
      }
      // REG-OBJC-VOID-IMP (global-data-display.test.mjs): a cached integer
      // signature can predate the method index. Only a unique, verified IMP
      // matching the selected function may supply this display-only ABI.
      // A display alias is not the identity of a verified IMP. Keep the name
      // selected before the user override for compilation, then apply only the
      // display label in publish(). Do not infer a method from an alias.
      const selectedName = address == null ? null : app?.symbols?.nameAt?.(address);
      const names = app?.notes?.names;
      const displayAlias = !!(displayDeclaration && selectedName && names instanceof Map && names.get(String(address)) === selectedName);
      const analysisName = displayAlias
        ? app?.symbols?.recoveredNames?.get(address) || app?.symbols?.originalExact?.(address)?.name : selectedName;
      const renamedIMP = displayAlias && analysisName === displayDeclaration.name;
      const objcVoidMethod = displayDeclaration?.encoding === 'v16@0:8'
        && typeof displayDeclaration.name === 'string' && /^[-+]\[[^\s\[\]]+ [A-Za-z_$][\w$]*\]$/.test(displayDeclaration.name)
        && result?.value?.model?.startAddress === address
        && displayDeclaration.name === analysisName
        && !hasUserFuncNotesOverlay(app?.notes, address);
      let rebuildCacheMeta = null;
      // REG-OBJC-DISPATCH: an earlier machine-width projection may
      // predate the IMP index (decompile-engine-field.test.mjs).
      // #10212 (decompile-engine-field): renaming a3 on setValue:
      // changes its spelling only. Keep the verified IMP return and X2
      // while respecting explicit type overrides.
      const methodName = globalDisplay && address != null && !startPatchSize && requestedObjcSyntax !== 'c' &&
        result?.value?.model?.startAddress === address && !hasUserFuncNotesOverlay({types:app?.notes?.types}, address)
        ? analysisName : null;
      const voidTwoRegisterMethod = displayDeclaration?.returnType === 'void' && displayDeclaration.types?.length === 2;
      const methodDisplay = /^[-+]\[.+ .+\]$/.test(methodName ?? '');
      if (
        cachedDecompiler
        && !externalImage
        && !nativeOnly
        && !methodDisplay
        && (
          requestedObjcSyntax == null
          || normalizeObjcSyntax(cachedDecompiler.objcSyntax) === requestedObjcSyntax
          || !result.value.model
        )
      ) {
        // A machine-width-only preview is opt-in and never a translation-unit
        // producer. Give it its own cache key alongside the default C result.
        const wantsStorageDisplay = storageDisplay
          && result.value.model && cachedDecompiler.lossReasons?.includes('unknown-call-arguments');
        const wantsGlobalDisplay = globalDisplay && result.value.model
          && result?.status?.producer !== 'canonical-semantic-function'
          && (cachedDecompiler.engine === 'js' || /\bunk_|__hex_unk_/.test(String(cachedDecompiler.pseudocode ?? '')));
        if (!objcVoidMethod && !wantsStorageDisplay && !wantsGlobalDisplay && !shouldBypassCachedDecompiler(app, result, address, cachedDecompiler)) {
          // REG-DISPLAY-RENAME (decompile-engine-field): restored notes can
          // rename a callee while its caller still has a cached, exportable body.
          const aliases = globalDisplay && displayAliases({
            globalDataDisplay:true, addr:address, name:cachedDecompiler.name, notes:app?.notes,
            originalNameAt:a => app?.symbols?.originalExact?.(a)?.name,
          }, result.value.model);
          return publish(aliases ? aliases.project(cachedDecompiler) : cachedDecompiler,
            result.status?.completeness, functionStatus);
        }
        const liveEpoch = app?._livePropagationEpoch ?? 0;
        const symGen = app?.symbols?.gen ?? 0;
        const projRev = app?.projectRevision ?? 0;
        const protoSig = prototypeSignatureKey(functionPrototype);
        const objcSyntaxKey = requestedObjcSyntax ?? 'default';
        const queryOptsKey = (storageDisplay ? 'linked-storage-display|' : '') + (globalDisplay ? 'global-data-display|' : '')
          + (objcVoidMethod ? 'objc-void|' : '') + decompilerQueryOptionsKey(options);
        const cxxKey = cxxIndexCacheKey(app, options);
        const notesKey = notesOverlayCacheKey(app?.notes);
        const cachedRebuild = rebuiltDecompilerByCached.get(cachedDecompiler);
        if (
          cachedRebuild
          && cachedRebuild.epoch === liveEpoch
          && cachedRebuild.symGen === symGen
          && cachedRebuild.projRev === projRev
          && cachedRebuild.patchVersion === startPatchVersion
          && cachedRebuild.patchSize === startPatchSize
          && cachedRebuild.protoSig === protoSig
          && cachedRebuild.objcSyntax === objcSyntaxKey
          && cachedRebuild.queryOptsKey === queryOptsKey
          && cachedRebuild.cxxKey === cxxKey
          && cachedRebuild.notesKey === notesKey
        ) {
          return publish(cachedRebuild.projection, result.status?.completeness, functionStatus);
        }
        rebuildCacheMeta = { epoch: liveEpoch, symGen, projRev, patchVersion: startPatchVersion, patchSize: startPatchSize, protoSig, objcSyntax: objcSyntaxKey, queryOptsKey, cxxKey, notesKey };
      }
      if (!result?.value?.model) return unsupported(id, result?.status?.reason || 'decompiler-projection-unavailable');
      // Only positive return evidence is forwarded: `false` would force a void
      // return, while an absent fact must leave return inference to the IR.
      const returnsValue = (result.value.setsReturnValue ?? result.value.model?.facts?.setsReturnValue) === true ? true : undefined;
      let cxxEvidence = options.cxxEvidence ?? null;
      let projectionIr = null;
      if (!cxxEvidence && supportsArm64SemanticAnalysis(architectureOf(app))) {
        ({projectionIr,cxxEvidence}=await projectCxxFunction(result,id,options));
      }
      const cachedFileBytes = await ensureFileBytesForApp(app, options);
      throwIfAborted(options.signal);
      const imageOptions = imageDecompilerOptions(
        app,
        result.value.model,
        cachedFileBytes ? { ...options, fileBytes:options.fileBytes ?? cachedFileBytes } : options,
      );
      const archOptions = architectureDecompilerOptions(app, result.value.model, result.value, options);
      const dwarfTypes = app?.symbols?.dwarfTypes?.size ? app.symbols.allDwarfTypes() : null;
      const functionDwarfTypes = address == null ? null : (app?.symbols?.functionDwarfTypesAt?.(address) ?? null);
      const dwarfGlobals = app?.symbols?.dwarfGlobals?.size ? app.symbols.allDwarfGlobals() : null;
      const postCxxKey = cxxIndexCacheKey(app, options);
      if (rebuildCacheMeta) rebuildCacheMeta.cxxKey = postCxxKey;
      const notesKey = notesOverlayCacheKey(app?.notes);
      // REG-OBJC-CLASS-ABI: metadata may arrive after the first display.
      // Distinguish the verified signature without disabling the result cache.
      const classCalls = methodDisplay && displayDeclaration?.name === methodName &&
          !startPatchSize && !options.ir && !options.fileBytes && !functionPrototype &&
          !result.value.model.functionPrototype && requestedObjcSyntax !== 'c' && formatOf(app) === 'macho'
        ? await linkedObjcClassCalls(app, result.value.model, options.signal) : [];
      const classCallKey = classCalls.map(c => [c.target, c.symbol, c.argCount, c.returnType].join('/')).join(',');
      const cacheKey = address != null && !options.cxxEvidence && !options.ir && !options.fileBytes
        ? `${app?.backend?.gen ?? 0}|${app?.symbols?.gen ?? 0}|${app?.projectRevision ?? 0}|${app?._livePropagationEpoch ?? 0}|${notesKey}|${startPatchVersion}:${startPatchSize}|${address}|${requestedObjcSyntax ?? ''}|${prototypeSignatureKey(functionPrototype)}|${decompilerQueryOptionsKey(options)}|${storageDisplay}|${globalDisplay}|${strictQuery}|${engineOnly}|${displayDeclaration?.encoding ?? ''}|${objcVoidMethod}|${classCallKey}|${postCxxKey}`
        : null;
      // #10212 (decompile-engine-field): plain Maps have no revision.
      // A cached IMP from before a rename must not hide the new spelling.
      const unversionedNotes = displayDeclaration && app?.notes?._revCounter == null &&
        hasUserFuncNotesOverlay(app?.notes, address);
      const decCache = app && !externalImage && !unversionedNotes ? (app.__hexDecompileCache ||= new Map()) : null;
      if (cacheKey && decCache?.has(cacheKey)) {
        const cached = decCache.get(cacheKey);
        decCache.delete(cacheKey);
        decCache.set(cacheKey, cached);
        return cached;
      }
      const symbolBounds = symbolBoundsForDecompile(app?.symbols);
      const fpDisplay = globalDisplay && !externalImage && options.ir == null;
      const dwarfLinkedGpCalls = (storageDisplay || fpDisplay) && startPatchSize === 0
        ? linkedDwarfCallEvidence(app, address, result.value.model.instructions, storageDisplay, fpDisplay) : null;
      const callInputs = storageDisplay && startPatchSize === 0
        ? await linkedCallInputs(result.value.model, options.signal) : null;
      const objcDisplaySlots = globalDisplay && !startPatchSize && !options.fileBytes && !options.ir &&
          (!voidTwoRegisterMethod || objcVoidMethod) && requestedObjcSyntax !== 'c' && formatOf(app) === 'macho'
        ? await objcSlotsForDisplay(app, result.value.model, options.signal) : null;
      // #10212 (decompile-engine-field): an untouched D0 in update:
      // is not evidence for X2. Propagate the verified return independently
      // and only forward arguments for a complete GP declaration.
      const objcMethod = methodDisplay && displayDeclaration?.name === methodName &&
          !result.value.model.functionPrototype && !options.ir && !options.fileBytes
        ? {returnType:displayDeclaration.returnType, gpArgs:displayDeclaration.types ? displayDeclaration.types.length - 2 : 0,
           voidReceiver:displayDeclaration.encoding === 'v16@0:8'}
        : null;
      if (objcMethod && classCalls.length === 1) objcMethod.classCall = classCalls[0];
      if (objcMethod && classCalls.length > 1) objcMethod.classCalls = classCalls;
      const displayModel = objcDisplaySlots?.length || objcMethod
        ? {...result.value.model, objcDisplaySlots, objcMethod} : result.value.model;
      const cppDisplay = nativeOnly && projectionIr && cxxEvidence
        ? nativeCppDisplay(cxxEvidence, projectionIr, address) : null;
      if (nativeOnly && projectionIr) cxxEvidence = cppDisplay?.evidence ?? null;
      const codeName = renamedIMP && objcMethod ? analysisName : codeSymbolName(selectedName, address);
      let analysisNotes = app?.notes;
      if (renamedIMP && objcMethod) {
        const remaining = new Map(names);
        remaining.delete(String(address));
        analysisNotes = Object.create(analysisNotes, {names:{value:remaining, enumerable:true}});
      }
      let projection;
      try {
        projection = await decompileOffThread(displayModel, {
        ...(strictQuery ? { autoWasm:true } : {}),
        ...(callInputs ? { linkedCallInputs:callInputs } : {}),
        ...imageOptions,
        ...archOptions,
        ...decompilerOptionsFromQuery(options),
        ...(storageDisplay ? { allowLinkedStorageDisplay:true } : {}),
        ...(globalDisplay ? { globalDataDisplay:true } : {}),
        ...(engineOnly ? { engineOnly:true } : {}),
        ...(objcVoidMethod ? { objcVoidMethod:true } : {}),
        ...(dwarfLinkedGpCalls ? { dwarfLinkedGpCalls } : {}),
        ...(requestedObjcSyntax != null ? { objcSyntax: requestedObjcSyntax } : {}),
        name:codeName,
        addr:address,
        // REG-MACHO-IMPORT-MARKER (tests/reg-macho-object-branch26.test.mjs):
        // _score_at_ab_x is a symbolic import. Escaping its temporary token
        // leaks a synthetic address and invalidates the relocation projection.
        // REG-REJECTED-CALL-ALIAS (tests/decompiler/decompile-engine-field.test.mjs):
        // A rejected bogus@GLIBC_2.17 must resolve to sub_20000, never bogus().
        symbolFor:(a)=>localProjection?.imports.get(a) ?? codeSymbolName(app?.symbols?.nameAt?.(a) ?? null, a),
        primaryNameLimitForCalls:true,
        ...(symbolBounds ? { symbols: symbolBounds } : {}),
        allowGeneralObjcWasm: true,
        ...(analysisNotes ? { notes:analysisNotes } : {}),
        ...(functionPrototype ? { functionPrototype } : {}),
        ...(dwarfTypes ? { dwarfTypes } : {}),
        ...(functionDwarfTypes ? { functionDwarfTypes } : {}),
        ...(dwarfGlobals ? { dwarfGlobals } : {}),
        ...(returnsValue ? { returnsValue } : {}),
        // REG-ARM64-ENGINE-ONLY: `ir` asks for the JavaScript renderer. The engine
        // lifts the function itself and takes the receiver from the evidence.
        ...(cxxEvidence && projectionIr && !nativeOnly ? { ir:projectionIr } : {}),
        ...(cxxEvidence ? { cxxEvidence } : {}),
      }, {
        signal:options.signal ?? null,
        // A slow JS-fallback decompile runs in a worker so the page stays
        // responsive; `symbols` is the table behind `symbolFor` above. The
        // worker rebuilds symbolFor from that table and notes, so a local
        // projection's import names (looked up first above) keep the call on
        // the main thread (REG-DECOMPILE-OFFTHREAD-LOCAL-IMPORTS).
        offThreadFallback: localProjection?.imports?.size ? null : { symbols:app?.symbols ?? null },
      });
      } catch (error) {
        if (!engineOnly || error?.code !== 'AUTO_WASM_REQUIRED') throw error;
        const reason = engineRejectionReason(error, result.value.model);
        if (options.autoWasm) throw Object.assign(error, { displayReason:reason });
        return unsupported(id, reason);
      }
      const patchChangedDuringAwait = (app?.patches?.version ?? 0) !== startPatchVersion || (app?.patches?.size ?? 0) !== startPatchSize;
      if (patchChangedDuringAwait && !options._patchRetry && !options.fileBytes && !options.ir && !options.cxxEvidence) {
        return adapter.decompile(_snapshot, id, { ...options, _patchRetry: true });
      }
      if (!patchChangedDuringAwait && cachedDecompiler && rebuildCacheMeta) {
        rebuiltDecompilerByCached.set(cachedDecompiler, { ...rebuildCacheMeta, projection });
      }
      if (localProjection && !localProjection.stillCurrent()) return unsupported(id, 'macho-object-relocations-unapplied');
      if (localProjection?.imports.size) {
        if (!projection?.pseudocode || [...localProjection.imports].some(([token, symbol]) =>
          !new RegExp('\\b_*' + symbol.slice(1) + '\\s*\\(').test(projection.pseudocode) ||
          projection.pseudocode.toLowerCase().includes(token.toString(16)))) {
          return unsupported(id, 'macho-object-relocations-unapplied');
        }
        functionStatus.reason = 'macho-object-symbolic-imports';
      }
      // REG-LARGE-FUNCTION-WORDS (tests/decompiler/large-function.test.mjs): the
      // budget cut the instruction model, not the words that the engine read.
      let bodyCompleteness = result.status?.completeness;
      if (projection?.wholeFunction === true && functionStatus.reason === 'analysis-budget') {
        const proven = result.value.codeEndProven === true;
        bodyCompleteness = proven ? 'complete' : 'partial';
        functionStatus.reason = proven ? null : 'function-end-unproven';
      }
      const publishedResult = publish(annotateCppDisplay(projection, cppDisplay), localProjection?.imports.size ? 'partial' : bodyCompleteness, functionStatus);
      if (!patchChangedDuringAwait && cacheKey && decCache) {
        if (decCache.size >= 32) decCache.delete(decCache.keys().next().value);
        decCache.set(cacheKey, publishedResult);
      }
      return publishedResult;
    },

    async translationUnit(_snapshot, ids, options = {}) {
      if (!Array.isArray(ids) || ids.length === 0) return unsupported(null, 'translation-unit-function-list-required');
      // Keep this query bounded. A whole-program export should use a future
      // streaming/export owner rather than making one query clone unbounded.
      if (ids.length > 256) return unsupported(null, 'translation-unit-function-limit');

      const symbolFor = (addr) => {
        if (addr == null) return null;
        try {
          const parsed = BigInt(addr);
          return codeSymbolName(app?.symbols?.nameAt?.(parsed) ?? app?.symbols?.label?.(parsed) ?? null, parsed);
        } catch {
          return null;
        }
      };

      const cachedFileBytes = await ensureFileBytesForApp(app, options);
      throwIfAborted(options.signal);
      // REG-ARM64-STRICT-CACHE: a saved display body carries no proof that
      // the native engine accepted the model with the requested options.
      const engineOnly = engineRequired(app);
      const appArchitecture = normalizeArchitectureId(architectureOf(app))
        ?? architectureDecompilerOptions(app, null).architectureId;
      const requestedArchitecture = normalizeArchitectureId(options.architectureId ?? options.architecture ?? options.arch);
      const functions = [];
      const completenesses = [];
      let functionReason = null;
      for (const id of ids) {
        throwIfAborted(options.signal);
        if (machOObjectDecompileRequiresLink(app, id)) return unsupported(id, 'macho-object-relocations-unapplied');
        const result = await loadFunction(id, options);
        if (result?.status?.completeness === 'unsupported' || result?.value == null) {
          return unsupported(id, result?.status?.reason || 'translation-unit-function-unavailable');
        }
        const loadedCompleteness = result?.status?.completeness ?? completenessOf(result.value, 'complete');
        completenesses.push(loadedCompleteness);
        if (loadedCompleteness !== 'complete' && !functionReason) {
          functionReason = result?.status?.reason ?? result?.value?.completeness?.reason ?? null;
        }
        const address = addressOf(id) ?? result.value.startAddr ?? result.value.startAddress ?? null;
        const name = address == null ? null : symbolFor(address);
        const requestedObjcSyntax = options.objcSyntax != null ? normalizeObjcSyntax(options.objcSyntax) : 'c';
        // REG-ARM64-STRICT-TU-ARCH (#10308, audit-entry-tu-fixes.test.mjs):
        // the adapter also supports an app without a store architecture.
        // Its actual function model/backend can identify ARM64; a stale JS
        // body must not become authoritative merely because the UI store is
        // absent. A conflicting explicit override is not a downgrade path.
        const model = result.value.model;
        const modelArchitecture = normalizeArchitectureId(model?.architectureId ?? model?.architecture ?? model?.arch);
        const producerArchitecture = architectureDecompilerOptions(app, model, result.value).architectureId;
        const architectureWitnesses = [appArchitecture, modelArchitecture, producerArchitecture, requestedArchitecture].filter(Boolean);
        const strictQuery = options.autoWasm === true && architectureWitnesses.some(supportsArm64SemanticAnalysis);
        // REG-ARM64-STRICT-TU-ABI (#10308): ARM64 family membership is
        // not an ABI witness. arm64_32 has 4-byte pointers; LP64 and arm64e
        // have 8-byte pointers. Decline an incompatible explicit override
        // before it can publish a complete body for the wrong data model.
        if ((engineOnly || strictQuery) &&
            (architectureWitnesses.some(arch => !supportsArm64SemanticAnalysis(arch)) ||
             new Set(architectureWitnesses.map(arch => resolvePointerBytes(arch))).size > 1)) {
          return unsupported(id, 'translation-unit-architecture-conflict');
        }
        if ((engineOnly || strictQuery) && !result.value.model) {
          return unsupported(id, 'translation-unit-function-unavailable');
        }
        const cachedDecompiler = engineOnly || strictQuery ? null : result.value.decompiler ?? null;
        const functionPrototype = queryFunctionPrototype(app, address, options);
        let tuRebuildCacheMeta = null;
        let producer = null;
        if (
          cachedDecompiler
          && (
            normalizeObjcSyntax(cachedDecompiler.objcSyntax) === requestedObjcSyntax
            || !result.value.model
          )
        ) {
          if (!shouldBypassCachedDecompiler(app, result, address, cachedDecompiler)) {
            producer = cachedDecompiler;
          } else {
            const liveEpoch = app?._livePropagationEpoch ?? 0;
            const symGen = app?.symbols?.gen ?? 0;
            const projRev = app?.projectRevision ?? 0;
            const tuPatchVersion = app?.patches?.version ?? 0;
            const tuPatchSize = app?.patches?.size ?? 0;
            const protoSig = prototypeSignatureKey(functionPrototype);
            const queryOptsKey = decompilerQueryOptionsKey(options);
            const cachedRebuild = rebuiltDecompilerByCached.get(cachedDecompiler);
            // REG-TU-REDUCED-PRODUCER (review, Dec 2026): decompile() caches the
            // result it published here, and an off-thread fallback result is
            // reduced to the published fields (no ir/types/ctx). Reusing it as
            // the producer made the packager silently lose declarations and
            // provenance. Expected: rebuild a full producer instead. Test:
            // tests/platform/decompile-offthread-fallback.test.mjs
            // ("a translation unit never reuses a reduced off-thread result").
            if (
              cachedRebuild
              && !isReducedDecompileResult(cachedRebuild.projection)
              && cachedRebuild.epoch === liveEpoch
              && cachedRebuild.symGen === symGen
              && cachedRebuild.projRev === projRev
              && cachedRebuild.patchVersion === tuPatchVersion
              && cachedRebuild.patchSize === tuPatchSize
              && cachedRebuild.protoSig === protoSig
              && cachedRebuild.objcSyntax === requestedObjcSyntax
              && cachedRebuild.queryOptsKey === queryOptsKey
            ) {
              producer = cachedRebuild.projection;
            } else {
              tuRebuildCacheMeta = { epoch: liveEpoch, symGen, projRev, patchVersion: tuPatchVersion, patchSize: tuPatchSize, protoSig, objcSyntax: requestedObjcSyntax, queryOptsKey };
            }
          }
        }
        if (!producer && result.value.model) {
          // Only positive return evidence is forwarded: `false` would force a void
          // return, while an absent fact must leave return inference to the IR.
          const returnsValue = (result.value.setsReturnValue ?? result.value.model?.facts?.setsReturnValue) === true ? true : undefined;
          // #10308 (arm64-engine-policy.test.mjs): the display receiver
          // Player* has no verified C layout/declaration. In a compile-oriented
          // strict TU, use the native producer's C memory operands, not a
          // display-only overlay. Single-function C++ presentation is unchanged.
          const strictUnit = engineOnly || strictQuery;
          let cxxEvidence = strictUnit ? null : options.cxxEvidence ?? null;
          let projectionIr = null;
          if (!strictUnit && !cxxEvidence && supportsArm64SemanticAnalysis(architectureOf(app))) {
            const entry = ensureCxxEvidenceProviderForApp(app);
            if (entry) {
              const builtIndex = await entry.buildPromise;
              throwIfAborted(options.signal);
              if (cxxMemberIndexForApp(app) !== entry.provider.memberIndex()) {
                throw new Error('C++ recovery binding changed');
              }
              let addrBig = null;
              try { addrBig = address != null ? BigInt(address) : null; } catch { addrBig = null; }
              const addrKey = addrBig != null ? addrBig.toString() : null;
              const indexedSymName = builtIndex && !builtIndex.empty ? (builtIndex.symbolNameFor?.(addrBig) ?? null) : null;
              const isCxxCandidate = Boolean(builtIndex && !builtIndex.empty && addrKey != null && (
                Boolean(builtIndex.bySlotAddress?.has(addrKey)) ||
                Boolean(builtIndex.symbolOwners?.has(addrKey)) ||
                Boolean(builtIndex.typedArguments?.has(addrKey)) ||
                isCxxMangledSymbol(indexedSymName) ||
                isCxxMangledSymbol(name)
              ));
              if (isCxxCandidate) {
                try {
                  projectionIr = irFor(result.value.model, { ...architectureDecompilerOptions(app, result.value.model, result.value, options), ...(returnsValue ? { returnsValue } : {}), symbolFor });
                  cxxEvidence = entry.provider.projectForFunction({
                    functionAddress: addrBig,
                    functionName: name,
                    ir: projectionIr,
                  });
                } catch {
                  cxxEvidence = null;
                }
              }
            }
          }
          const imageOptions = imageDecompilerOptions(
            app,
            result.value.model,
            cachedFileBytes ? { ...options, fileBytes:options.fileBytes ?? cachedFileBytes } : options,
          );
          const archOptions = architectureDecompilerOptions(app, result.value.model, result.value, options);
          const dwarfTypes = app?.symbols?.dwarfTypes?.size ? app.symbols.allDwarfTypes() : null;
          const functionDwarfTypes = address == null ? null : (app?.symbols?.functionDwarfTypesAt?.(address) ?? null);
          const dwarfGlobals = app?.symbols?.dwarfGlobals?.size ? app.symbols.allDwarfGlobals() : null;
          const symbolBounds = symbolBoundsForDecompile(app?.symbols);
          try {
            producer = await decompileOffThread(result.value.model, {
            ...(strictQuery ? { autoWasm:true } : {}),
            ...imageOptions,
            ...archOptions,
            ...decompilerOptionsFromQuery(options),
            objcSyntax: requestedObjcSyntax,
            name,
            addr:address,
            symbolFor,
            ...(symbolBounds ? { symbols: symbolBounds } : {}),
            allowGeneralObjcWasm: true,
            ...(functionPrototype ? { functionPrototype } : {}),
            ...(dwarfTypes ? { dwarfTypes } : {}),
            ...(functionDwarfTypes ? { functionDwarfTypes } : {}),
            ...(dwarfGlobals ? { dwarfGlobals } : {}),
            ...(returnsValue ? { returnsValue } : {}),
            // #10308: a strict TU producer must never receive a JS IR.
            ...(engineOnly ? { engineOnly } : !strictQuery && projectionIr ? { ir:projectionIr } : {}),
            ...(cxxEvidence ? { cxxEvidence } : {}),
          });
          } catch (error) {
            if (!engineOnly || error?.code !== 'AUTO_WASM_REQUIRED') throw error;
            const reason = engineRejectionReason(error, result.value.model);
            if (options.autoWasm) throw Object.assign(error, { displayReason:reason });
            return unsupported(id, reason);
          }
          if (cachedDecompiler && tuRebuildCacheMeta) {
            rebuiltDecompilerByCached.set(cachedDecompiler, { ...tuRebuildCacheMeta, projection: producer });
          }
        }
        producer ??= result.value;
        const producerCompleteness = completenessOf(producer, 'complete');
        completenesses.push(producerCompleteness);
        if (producerCompleteness !== 'complete' && !functionReason) {
          functionReason = producer?.status?.reason ?? producer?.completeness?.reason ?? producer?.reason ?? (Array.isArray(producer?.lossReasons) && producer.lossReasons.length > 0 ? producer.lossReasons[0] : null);
        }
        const pseudocode = producer?.pseudocode ?? producer?.text ?? producer?.code ?? null;
        if (typeof pseudocode !== 'string' || !pseudocode.trim()) {
          return unsupported(id, 'translation-unit-pseudocode-unavailable');
        }
        functions.push({
          functionId:result.value.functionId ?? id,
          address:result.value.startAddress ?? result.value.startAddr ?? address,
          name:result.value.name ?? name,
          signature:producer.signature ?? null,
          pseudocode,
          lossReasons:producer.lossReasons ?? producer.status?.lossReasons ?? [],
          // These remain internal to the producer; the packager consumes them
          // and publishes only declarations/provenance, never the analysis graph.
          ir:producer.ir ?? result.value.ir ?? null,
          semanticIR:producer.semanticIR ?? result.value.semanticIR ?? null,
          types:producer.types ?? result.value.types ?? null,
          locationTypes:producer.locationTypes ?? result.value.locationTypes ?? null,
          ctx:producer.ctx ?? result.value.ctx ?? null,
          globalEvidence:mergeGlobalEvidence(result.value.globalEvidence, producer.globalEvidence),
          // REG-ELF-IMAGE-OWNER: a first-match display merge can hide
          // contradictory storage bounds. Retain both inputs for validation.
          ...(options.imageZeroFillProvider === true ? {imageGlobalEvidence:[
            ...normalizeGlobalEvidenceEntries(result.value.globalEvidence),
            ...normalizeGlobalEvidenceEntries(producer.globalEvidence),
          ]} : {}),
        });
      }

      const unit = buildCTranslationUnit(functions, {
        symbolFor,
        ...(options.imageZeroFillProvider === true ? {
          imageZeroFillProvider:true, _engine:options._engine,
          // REG-ELF-IMAGE-OWNER: a display override can hide a relocation
          // present in the actual snapshot. Only attest the snapshot bytes.
          fileBytes:options.fileBytes == null && options.bytes == null ? cachedFileBytes : null,
          autoWasm:options.autoWasm, engineOnly:engineRequired(app) || options.engineOnly,
        } : {}),
      });
      const completeness = weakestCompleteness([...completenesses, unit.completeness]);
      const reason = unit.reason ?? (completeness !== 'complete' ? functionReason : null);
      const publishedUnit = completeness === unit.completeness && reason === unit.reason
        ? unit
        : { ...unit, completeness, reason };
      return wrap(publishedUnit, completeness, { reason, schema:unit.schema });
    },

    async search(_snapshot, query, page = {}, options = {}) {
      if (typeof app?.querySearch === 'function') {
        const value = await app.querySearch(query, options);
        if (value?.unsupported === true || value?.status?.completeness === 'unsupported'
          || value?.completeness === 'unsupported') {
          return unsupportedPage(null, page,
            value?.reason ?? value?.unsupportedReason ?? value?.status?.reason ?? 'search-kind-unsupported');
        }
        return paged(Array.isArray(value) ? value : value?.results || [], page, completenessOf(value));
      }
      if (query?.kind === 'asm' && typeof app?.ensureProgram === 'function' && supportsArm64SemanticAnalysis(architectureOf(app))) {
        const match = instructionLabelQuery(query.query);
        const region = match && storeValue(app, 'regions')?.find(r => r.id === query.regionId);
        const from = addressOf(query.from ?? 0);
        if (region?.exec && region.vmAddr != null && region.size > 0n && region.size <= Number.MAX_SAFE_INTEGER
            && from != null && from >= 0n && from % 4n === 0n) {
          const result = await displayedLabelPage(app, region, from, match, query, page, options);
          if (result) return result;
        }
      }
      if (!query || typeof query !== 'object' || typeof app?.backend?.search !== 'function') return unsupported(null, 'typed-search-producer-unavailable');
      throwIfAborted(options.signal);
      const request = app.backend.search(query, options.onProgress);
      const value = await requestWithSignal(request, options.signal);
      // An explicit backend `unsupported` must survive the query boundary:
      // "the backend cannot run this search" is not a complete empty result
      // (#5840, #5833).
      if (value?.unsupported === true) return unsupportedPage(null, page, value?.unsupportedReason ?? 'search-kind-unsupported');
      return paged(value?.results || [], page, value?.cancelled ? 'partial' : value?.capped ? 'truncated' : 'complete', { reason:value?.cancelled ? 'cancelled' : value?.capped ? 'search-result-cap' : null });
    },

    async causalPath(_snapshot, source, sink, options = {}) {
      return typeof app?.queryCausalPath === 'function' ? wrap(await app.queryCausalPath(source, sink, options)) : unsupported(source?.functionId ?? source ?? null, 'causal-path-producer-unavailable');
    },
  };

  // This opt-in branch is deliberately lazy. Existing query methods and the
  // default decoder/decompiler path retain their prior owners and behavior.
  const scopedMethods = ['taskIdiomView', 'inspectConditionalModel', 'checkLoopInvariant', 'asyncEventOrder', 'portableIntegerChecks', 'demandQuery', 'investigateDemand', 'demandInvestigationFrontier', 'resumeDemandQuery', 'explainDemandResult', 'replayDemandResult', 'blockCaptures', 'investigationFrontier', 'typeEvidence', 'interproceduralQuery', 'abiInputBindings', 'abiPlacementEvidence', 'explainTransformChain', 'runtimeObservations', 'scopedCapabilities', 'semanticQuery', 'resumeSemanticQuery', 'dispatchTargets',
    'applePointerView', 'appleMetadataView', 'knowledgeMatches', 'objectMemory', 'rangeValueCatalog', 'callGraphSlice', 'resumeCallGraphSlice', 'referenceSlice', 'replayReferenceSlice', 'refineValueFacts', 'summarySlice', 'resumeSummarySlice', 'proofSlice', 'replayProof', 'cancelScopedQuery'];
  for (const method of scopedMethods) adapter[method] = async (snapshot, request = {}, options = {}) => {
    if (!scopedAnalysisHost(app)?.configuration.enabled) return unsupported(null, 'scoped-analysis-disabled');
    const { dispatchScopedAppQuery } = await import('./scoped-app.js');
    return dispatchScopedAppQuery(app, snapshot, method, request, options, {
      file: () => storeValue(app, 'file'), architecture: () => architectureOf(app), format: () => formatOf(app),
      sliceIndex: () => validSliceIndex(storeValue(app, 'sliceIndex')),
      artifactVersions: () => artifactVersions(app), metadata: () => descriptorMetadata(app),
      regions: () => storeValue(app, 'regions'),
      capability: () => storeValue(app, 'capability') ?? currentSlice(app)?.capability ?? currentInfo(app)?.capability,
      projectRevision: () => identityGeneration((storeValue(app, 'project') ?? app?.workspace?.project ?? app?.project)?.revision
        ?? app?.projectRevision ?? app?.workspace?.bindingRevision ?? 0, 'analysis-query-project-revision-invalid'),
      rangeFor: (id) => rangeFor(app, id),
    });
  };

  installRoutes(app, directFetch);
  return adapter;
}
