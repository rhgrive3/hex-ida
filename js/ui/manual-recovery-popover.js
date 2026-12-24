import { bindPopoverDialogFocus } from './dialog-focus.js';
/*
 * Track 10 (§15): Contextual Manual Recovery Popover.
 *
 * Supports Authority Level 0 manual overrides:
 *   1. Manual Segments (`ManualSegmentMap`: UNDEF/CODE/DATA_U8..U64/STR/ALIGN)
 *   2. Discontiguous Function Chunks (`FuncChunkTable`: attach / detach)
 *   3. Custom ABI (`__usercall` / `__userpurge` `CustomAbiSpec`)
 *   4. Stack Slot Overrides (`HexStackSlotOverride`: forceSplit / forceMerge)
 *   5. Shifted Pointers (`__shifted(T, delta)` / `HEX_CONTAINER_OF`)
 *
 * Pure ESM, zero external runtime dependencies, strictly XSS-safe DOM
 * construction (`textContent` only, never `innerHTML`).
 */

import { pick } from '../i18n.js';
import { canonicalPhysicalReg } from './type-edit-popover.js';

export const MANUAL_SEG_KINDS = Object.freeze({
  UNDEF: 0,
  CODE: 1,
  DATA_U8: 2,
  DATA_U16: 3,
  DATA_U32: 4,
  DATA_U64: 5,
  STR: 6,
  ALIGN: 7,
});

export const MANUAL_SEG_LABELS = Object.freeze([
  'UNDEF (U)',
  'CODE (C)',
  'DATA_U8 (D1)',
  'DATA_U16 (D2)',
  'DATA_U32 (D4)',
  'DATA_U64 (D8)',
  'STR (A)',
  'ALIGN',
]);

export const ABI_LOC_KINDS = Object.freeze({
  NONE: 0,
  GPR: 1,
  FPR_SIMD: 2,
  GPR_PAIR: 3,
  FPR_PAIR: 4,
  STACK: 5,
});

export const RECOVERY_TABS = Object.freeze([
  'segment',
  'chunk',
  'abi',
  'stack',
  'shifted',
]);

export const MAX_MANUAL_SEGMENTS = 8192;
export const MAX_CUSTOM_ABI_ARGS = 12;
export const DEFAULT_UNDO_LIMIT = 50;

const VALID_ARM64_GP_RE = /^[xw](?:[0-9]|[12][0-9]|30)$/i;
const VALID_ARM64_FP_RE = /^[vqdshb](?:[0-9]|[12][0-9]|3[01])$/i;
const VALID_X64_GP_RE = /^(?:r(?:ax|bx|cx|dx|si|di|bp|8|9|1[0-5])|e(?:ax|bx|cx|dx|si|di|bp))$/i;
const VALID_X64_FP_RE = /^xmm(?:[0-9]|1[0-5])$/i;
const VALID_STACK_ARG_RE = /^(?:0x[0-9a-f]+|\d+)\[(?:sp|rsp|esp)\]$/i;
const FORBIDDEN_REG_RE = /^(?:sp|rsp|esp|xzr|wzr)$/i;
const C_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseVa(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) ? BigInt(value) : null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!/^(?:0x[0-9a-f]+|\d+)$/i.test(s)) return null;
  try {
    const big = BigInt(s);
    return big >= 0n ? big : null;
  } catch {
    return null;
  }
}

function toHexVa(big) {
  return `0x${BigInt(big).toString(16)}`;
}

/* ── Validators (Fail-Closed per §15) ────────────────────────── */

// #9993: form fields and restored entries must use the same integer grammar.
// Number() alone accepts booleans, blanks and lists as valid integer inputs.
function strictSafeInt(value) {
  let n;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!/^-?(?:0x[0-9a-f]+|[0-9]+)$/i.test(s)) return NaN;
    n = s.startsWith('-') ? -Number(s.slice(1)) : Number(s);
  } else if (typeof value === 'bigint' || typeof value === 'number') {
    n = Number(value);
  } else {
    return NaN;
  }
  return Number.isSafeInteger(n) ? n : NaN;
}

export function validateManualSegment(entry, options = {}) {
  const arch = String(options.arch ?? 'arm64').toLowerCase();
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['Manual segment must be an object'], normalized: null };
  }
  const startNum = parseVa(entry.startVa);
  if (startNum == null) errors.push('startVa must be a non-negative integer or hex VA');
  // Match ManualSegmentMap's legacy size alias, but store only canonical byteLen.
  const byteLen = strictSafeInt(entry.byteLen === undefined ? entry.size : entry.byteLen);
  if (!Number.isSafeInteger(byteLen) || byteLen < 1) errors.push('byteLen must be an integer >= 1');
  const kind = strictSafeInt(entry.kind);
  if (!Number.isSafeInteger(kind) || kind < 0 || kind > 7) errors.push('kind must be between 0 (UNDEF) and 7 (ALIGN)');

  // §15.1 Fail-Closed ARM64 4-byte alignment requirement for CODE segments
  if (kind === MANUAL_SEG_KINDS.CODE && arch.startsWith('arm64')) {
    if (startNum != null && startNum % 4n !== 0n) {
      errors.push('ARM64 CODE segment startVa must be 4-byte aligned');
    }
    if (Number.isSafeInteger(byteLen) && byteLen % 4 !== 0) {
      errors.push('ARM64 CODE segment byteLen must be a multiple of 4');
    }
  }

  const normalized = errors.length === 0 ? {
    startVa: toHexVa(startNum),
    byteLen,
    kind,
    elemSize: Number.isSafeInteger(entry.elemSize) ? entry.elemSize : (kind === 1 ? 4 : 1),
    strEncoding: Number.isSafeInteger(entry.strEncoding) ? entry.strEncoding : 0,
    alignPow2: Number.isSafeInteger(entry.alignPow2) ? entry.alignPow2 : 0,
    flags: Number.isSafeInteger(entry.flags) ? entry.flags : 0,
    offsetBaseRel: Number.isSafeInteger(entry.offsetBaseRel) ? entry.offsetBaseRel : 0,
  } : null;

  return { valid: errors.length === 0, errors, normalized };
}

export function validateFuncChunk(entry, options = {}) {
  const arch = String(options.arch ?? 'arm64').toLowerCase();
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['Function chunk must be an object'], normalized: null };
  }
  const funcVaNum = parseVa(entry.funcVa ?? entry.parentVa);
  const startNum = parseVa(entry.startVa);
  const endNum = parseVa(entry.endVa);
  if (funcVaNum == null) errors.push('funcVa must be a valid VA');
  if (startNum == null) errors.push('startVa must be a valid VA');
  if (endNum == null) errors.push('endVa must be a valid VA');
  if (startNum != null && endNum != null && endNum <= startNum) {
    errors.push('endVa must be strictly greater than startVa');
  }
  if (arch.startsWith('arm64')) {
    if (startNum != null && startNum % 4n !== 0n) errors.push('ARM64 chunk startVa must be 4-byte aligned');
    if (endNum != null && endNum % 4n !== 0n) errors.push('ARM64 chunk endVa must be 4-byte aligned');
  }

  const normalized = errors.length === 0 ? {
    funcVa: toHexVa(funcVaNum),
    startVa: toHexVa(startNum),
    endVa: toHexVa(endNum),
    chunkOrd: Number.isSafeInteger(entry.chunkOrd) && entry.chunkOrd >= 0 ? entry.chunkOrd : 1,
    detached: Boolean(entry.detached),
    flags: Number.isSafeInteger(entry.flags) ? entry.flags : 1, // bit0 = manual
  } : null;

  return { valid: errors.length === 0, errors, normalized };
}

function classifyAbiLocation(locStr) {
  const s = typeof locStr === 'string' ? locStr.trim() : '';
  if (!s) return { ok: false, error: 'Empty ABI location' };
  if (FORBIDDEN_REG_RE.test(s)) return { ok: false, error: `Forbidden ABI register: ${s}` };
  if (VALID_STACK_ARG_RE.test(s)) {
    const m = s.match(/^(0x[0-9a-f]+|\d+)\[/i);
    const spOffset = Number.parseInt(m[1], 0);
    if (spOffset < 0 || spOffset > 4096) return { ok: false, error: `Stack offset out of range (0..4096): ${spOffset}` };
    return { ok: true, locKind: ABI_LOC_KINDS.STACK, reg: null, spOffset };
  }
  if (s.includes(':')) {
    const parts = s.split(':').map((p) => p.trim());
    if (parts.length !== 2) return { ok: false, error: `Invalid register pair: ${s}` };
    const [hi, lo] = parts;
    if (!hi || !lo || canonicalPhysicalReg(hi) === canonicalPhysicalReg(lo)) {
      return { ok: false, error: `Invalid register pair: ${s}` };
    }
    const isGpPair = (VALID_ARM64_GP_RE.test(hi) && VALID_ARM64_GP_RE.test(lo))
      || (VALID_X64_GP_RE.test(hi) && VALID_X64_GP_RE.test(lo));
    const isFpPair = (VALID_ARM64_FP_RE.test(hi) && VALID_ARM64_FP_RE.test(lo))
      || (VALID_X64_FP_RE.test(hi) && VALID_X64_FP_RE.test(lo));
    if (isGpPair) return { ok: true, locKind: ABI_LOC_KINDS.GPR_PAIR, reg: `${hi.toLowerCase()}:${lo.toLowerCase()}`, regs: [hi.toLowerCase(), lo.toLowerCase()] };
    if (isFpPair) return { ok: true, locKind: ABI_LOC_KINDS.FPR_PAIR, reg: `${hi.toLowerCase()}:${lo.toLowerCase()}`, regs: [hi.toLowerCase(), lo.toLowerCase()] };
    return { ok: false, error: `Invalid register pair: ${s}` };
  }
  if (VALID_ARM64_GP_RE.test(s) || VALID_X64_GP_RE.test(s)) {
    return { ok: true, locKind: ABI_LOC_KINDS.GPR, reg: s.toLowerCase(), regs: [s.toLowerCase()] };
  }
  if (VALID_ARM64_FP_RE.test(s) || VALID_X64_FP_RE.test(s)) {
    return { ok: true, locKind: ABI_LOC_KINDS.FPR_SIMD, reg: s.toLowerCase(), regs: [s.toLowerCase()] };
  }
  return { ok: false, error: `Unknown ABI location: ${s}` };
}

/**
 * Parses IDA-style `__usercall` / `__userpurge` declaration:
 * e.g. `int64_t __usercall f@<x0>(void *ctx@<x20>, uint64_t key@<0x10[sp]>)`
 */
export function parseUsercallSignature(decl) {
  const text = String(decl ?? '').trim();
  const m = text.match(/^(.+?)\s+(__usercall|__userpurge)\s+([A-Za-z_][A-Za-z0-9_]*)(?:@<([^<>]+)>)?\s*\((.*?)\)\s*(?:__purge\s*\(\s*(0x[0-9a-fA-F]+|\d+)\s*\))?$/);
  if (!m) {
    return { ok: false, error: 'Expected format: ret_type __usercall|__userpurge name@<ret_reg>(type arg@<loc>, ...)' };
  }
  const retType = m[1].trim();
  const cc = m[2];
  const name = m[3];
  const retLoc = m[4] ? m[4].trim() : null;
  const argsStr = m[5].trim();
  const spPurgeBytes = m[6] ? Number.parseInt(m[6], 0) : 0;

  const args = [];
  if (argsStr && argsStr !== 'void') {
    const rawParts = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < argsStr.length; i += 1) {
      const ch = argsStr[i];
      if (ch === '(' || ch === '[') depth += 1;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        rawParts.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    rawParts.push(cur.trim());
    for (const part of rawParts) {
      if (!part) return { ok: false, error: 'Empty argument in usercall signature' };
      const am = part.match(/^(.+?)@<([^<>]+)>$/);
      if (!am) return { ok: false, error: `Argument missing @<loc>: ${part}` };
      args.push({ decl: am[1].trim(), loc: am[2].trim() });
    }
  }
  return { ok: true, retType, cc, name, retLoc, args, spPurgeBytes };
}

export function validateCustomAbi(spec) {
  const errors = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { valid: false, errors: ['Custom ABI spec must be an object'], normalized: null };
  }

  let working = { ...spec };
  if (typeof spec.signature === 'string' && spec.signature.trim()) {
    const parsed = parseUsercallSignature(spec.signature);
    if (!parsed.ok) {
      return { valid: false, errors: [parsed.error], normalized: null };
    }
    working = {
      ...working,
      cc: parsed.cc,
      retType: parsed.retType,
      retLoc: parsed.retLoc,
      args: parsed.args,
      spPurgeBytes: parsed.spPurgeBytes,
    };
  }

  const funcVaNum = parseVa(working.funcVa);
  if (funcVaNum == null) errors.push('funcVa must be a valid VA');

  const spPurgeBytes = working.spPurgeBytes === undefined ? 0 : strictSafeInt(working.spPurgeBytes);
  if (!Number.isSafeInteger(spPurgeBytes) || spPurgeBytes < 0 || spPurgeBytes % 16 !== 0) {
    errors.push('spPurgeBytes must be a non-negative 16-byte aligned integer');
  }

  let retLocInfo = { locKind: ABI_LOC_KINDS.NONE, reg: null };
  if (working.retLoc) {
    const rc = classifyAbiLocation(working.retLoc);
    if (!rc.ok) errors.push(`Return location: ${rc.error}`);
    else retLocInfo = rc;
  }

  if (working.args !== undefined && !Array.isArray(working.args)) {
    errors.push('Custom ABI args must be an array');
  }
  const args = Array.isArray(working.args) ? working.args : [];
  if (args.length > MAX_CUSTOM_ABI_ARGS) {
    errors.push(`Custom ABI supports at most ${MAX_CUSTOM_ABI_ARGS} arguments (got ${args.length})`);
  }

  const seenRegs = new Set();
  const normalizedArgs = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const loc = typeof a === 'string' ? a : a?.loc;
    const lc = classifyAbiLocation(loc);
    if (!lc.ok) {
      errors.push(`arg[${i}]: ${lc.error}`);
      continue;
    }
    if (Array.isArray(lc.regs)) {
      for (const r of lc.regs) {
        const key = canonicalPhysicalReg(r);
        if (seenRegs.has(key)) errors.push(`Duplicate physical register across arguments: ${r}`);
        seenRegs.add(key);
      }
    }
    normalizedArgs.push({
      decl: String(a?.decl ?? a?.type ?? 'uint64_t'),
      loc: String(loc).trim(),
      locKind: lc.locKind,
      spOffset: lc.spOffset ?? 0,
    });
  }

  const normalized = errors.length === 0 ? {
    funcVa: toHexVa(funcVaNum),
    cc: working.cc === '__userpurge' ? '__userpurge' : '__usercall',
    retType: String(working.retType ?? 'void'),
    retLoc: working.retLoc ? String(working.retLoc).trim() : null,
    retLocKind: retLocInfo.locKind,
    spPurgeBytes,
    args: normalizedArgs,
    argCount: normalizedArgs.length,
    signature: typeof spec.signature === 'string' ? spec.signature.trim() : null,
  } : null;

  return { valid: errors.length === 0, errors, normalized };
}

export function validateStackSlotOverride(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['Stack slot override must be an object'], normalized: null };
  }
  const funcVaNum = parseVa(entry.funcVa ?? '0x0');
  if (funcVaNum == null) errors.push('funcVa must be a valid VA');
  const spOffset = strictSafeInt(entry.spOffset);
  if (!Number.isSafeInteger(spOffset)) errors.push('spOffset must be a safe integer');
  const byteSize = strictSafeInt(entry.byteSize);
  if (!Number.isSafeInteger(byteSize) || byteSize < 1) errors.push('byteSize must be an integer >= 1');
  const arrayLen = entry.arrayLen === undefined ? 0 : strictSafeInt(entry.arrayLen);
  if (!Number.isSafeInteger(arrayLen) || arrayLen < 0) errors.push('arrayLen must be >= 0');
  if (entry.forceSplit && entry.forceMerge) {
    errors.push('forceSplit and forceMerge cannot both be enabled');
  }
  const typeStr = String(entry.type ?? '').trim();
  if (!typeStr || /[<>]/.test(typeStr)) {
    errors.push('type must be a valid non-empty C type without < or >');
  }

  const normalized = errors.length === 0 ? {
    funcVa: toHexVa(funcVaNum),
    spOffset,
    byteSize,
    type: typeStr,
    arrayLen,
    name: entry.name ? String(entry.name).trim() : null,
    forceSplit: Boolean(entry.forceSplit),
    forceMerge: Boolean(entry.forceMerge),
    noRegPromote: Boolean(entry.noRegPromote),
    fpRel: Boolean(entry.fpRel) || ((Number(entry.slotFlags ?? 0) & 8) !== 0),
  } : null;

  return { valid: errors.length === 0, errors, normalized };
}

export function formatShiftedPtrPreviews(entry) {
  const deltaHex = entry.shiftOffset < 0
    ? `-0x${Math.abs(entry.shiftOffset).toString(16)}`
    : `0x${entry.shiftOffset.toString(16)}`;
  const pathA = `${entry.parentType} *__shifted(${entry.parentType}, ${deltaHex}) ${entry.varKey}`;
  const pathB = `HEX_CONTAINER_OF(${entry.varKey}, ${entry.parentType}, ${deltaHex})`;
  return { pathA, pathB };
}

export function validateShiftedPtr(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['Shifted pointer spec must be an object'], normalized: null };
  }
  const funcVaNum = parseVa(entry.funcVa ?? '0x0');
  if (funcVaNum == null) errors.push('funcVa must be a valid VA');
  const varKey = String(entry.varKey ?? '').trim();
  if (!varKey || /[<>]/.test(varKey)) errors.push('varKey must be a non-empty variable key (e.g. arg:0, loc:sp+0x20)');
  const parentType = String(entry.parentType ?? '').trim();
  if (!C_IDENT_RE.test(parentType)) errors.push('parentType must be a valid C struct/type identifier');
  const shiftOffset = strictSafeInt(entry.shiftOffset);
  if (!Number.isSafeInteger(shiftOffset)) errors.push('shiftOffset must be a safe integer');
  if (shiftOffset === 0 && entry.allowZeroShift !== true) errors.push('shiftOffset must be non-zero');

  const normalized = errors.length === 0 ? {
    funcVa: toHexVa(funcVaNum),
    varKey,
    parentType,
    shiftOffset,
    ...(entry.allowZeroShift === true ? { allowZeroShift: true } : {}),
    memberOff: Number.isSafeInteger(entry.memberOff) ? entry.memberOff : 0,
    memberName: entry.memberName ? String(entry.memberName).trim() : null,
    preferContainerOf: entry.preferContainerOf !== false,
    allowNegOffset: Boolean(entry.allowNegOffset),
    ...formatShiftedPtrPreviews({ varKey, parentType, shiftOffset }),
  } : null;

  return { valid: errors.length === 0, errors, normalized };
}

/* ── Controller ──────────────────────────────────────────────── */

export function createManualRecoveryPopoverController(options = {}) {
  const arch = String(options.arch ?? 'arm64');
  const undoLimit = Number.isSafeInteger(options.undoLimit) && options.undoLimit > 0
    ? options.undoLimit
    : DEFAULT_UNDO_LIMIT;
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;

  let state = {
    open: false,
    activeTab: 'segment',
    manualSegments: [],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: [],
    shiftedPtrs: [],
    lastError: null,
    revision: 0,
  };

  const undoStack = [];
  const redoStack = [];
  const listeners = new Set();

  function cloneCollections(src) {
    return {
      manualSegments: src.manualSegments.map((x) => ({ ...x })),
      funcChunks: src.funcChunks.map((x) => ({ ...x })),
      customAbis: src.customAbis.map((x) => ({ ...x, args: (x.args ?? []).map((a) => ({ ...a })) })),
      stackSlotOverrides: src.stackSlotOverrides.map((x) => ({ ...x })),
      shiftedPtrs: src.shiftedPtrs.map((x) => ({ ...x })),
    };
  }

  function emit() {
    const snap = getState();
    for (const fn of listeners) fn(snap);
  }

  function applyMutation(mutator) {
    const before = cloneCollections(state);
    const next = cloneCollections(state);
    mutator(next);
    const after = cloneCollections(next);
    undoStack.push({ before, after });
    while (undoStack.length > undoLimit) undoStack.shift();
    redoStack.length = 0;
    state = {
      ...state,
      ...after,
      lastError: null,
      revision: state.revision + 1,
    };
    if (onChange) onChange(exportState(), { source: 'mutation' });
    emit();
  }

  function getState() {
    return Object.freeze({
      open: state.open,
      activeTab: state.activeTab,
      manualSegments: Object.freeze(state.manualSegments.map((x) => Object.freeze({ ...x }))),
      funcChunks: Object.freeze(state.funcChunks.map((x) => Object.freeze({ ...x }))),
      customAbis: Object.freeze(state.customAbis.map((x) => Object.freeze({
        ...x,
        args: Object.freeze(x.args.map((a) => Object.freeze({ ...a }))),
      }))),
      stackSlotOverrides: Object.freeze(state.stackSlotOverrides.map((x) => Object.freeze({ ...x }))),
      shiftedPtrs: Object.freeze(state.shiftedPtrs.map((x) => Object.freeze({ ...x }))),
      lastError: state.lastError,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      revision: state.revision,
    });
  }

  function open(tab = 'segment') {
    state = { ...state, open: true, activeTab: RECOVERY_TABS.includes(tab) ? tab : 'segment', lastError: null };
    emit();
    return getState();
  }

  function close() {
    state = { ...state, open: false };
    emit();
    return getState();
  }

  function setTab(tab) {
    if (!RECOVERY_TABS.includes(tab)) return getState();
    state = { ...state, activeTab: tab, lastError: null };
    emit();
    return getState();
  }

  function fail(errors) {
    state = { ...state, lastError: errors.join('; ') };
    emit();
    return { ok: false, errors };
  }

  function addOrUpdateManualSegment(entry) {
    const res = validateManualSegment(entry, { arch });
    if (!res.valid) return fail(res.errors);
    const newStart = parseVa(res.normalized.startVa);
    const newEnd = newStart + BigInt(res.normalized.byteLen);
    const overlaps = state.manualSegments.some((s) => {
      if (s.startVa === res.normalized.startVa) return false;
      const sStart = parseVa(s.startVa);
      if (sStart == null) return false;
      const sEnd = sStart + BigInt(s.byteLen);
      return newStart < sEnd && sStart < newEnd;
    });
    if (overlaps) {
      return fail([`Manual segment overlaps an existing segment: ${res.normalized.startVa}`]);
    }
    const exists = state.manualSegments.some((s) => s.startVa === res.normalized.startVa);
    if (!exists && state.manualSegments.length >= MAX_MANUAL_SEGMENTS) {
      return fail([`Manual segment limit reached (${MAX_MANUAL_SEGMENTS})`]);
    }
    applyMutation((c) => {
      const idx = c.manualSegments.findIndex((s) => s.startVa === res.normalized.startVa);
      if (idx >= 0) c.manualSegments[idx] = res.normalized;
      else c.manualSegments.push(res.normalized);
      c.manualSegments.sort((a, b) => { const av = parseVa(a.startVa) ?? 0n; const bv = parseVa(b.startVa) ?? 0n; return av < bv ? -1 : (av > bv ? 1 : 0); });
    });
    return { ok: true, entry: res.normalized };
  }

  function removeManualSegment(startVa) {
    const parsed = parseVa(startVa);
    if (parsed == null) return fail(['startVa must be a valid VA']);
    const normVa = toHexVa(parsed);
    if (!state.manualSegments.some((s) => s.startVa === normVa)) return { ok: true, changed: false };
    applyMutation((c) => {
      c.manualSegments = c.manualSegments.filter((s) => s.startVa !== normVa);
    });
    return { ok: true, changed: true };
  }

  function addOrUpdateFuncChunk(entry) {
    const res = validateFuncChunk(entry, { arch });
    if (!res.valid) return fail(res.errors);
    applyMutation((c) => {
      const idx = c.funcChunks.findIndex((x) => x.funcVa === res.normalized.funcVa && x.startVa === res.normalized.startVa);
      if (idx >= 0) c.funcChunks[idx] = res.normalized;
      else c.funcChunks.push(res.normalized);
    });
    return { ok: true, entry: res.normalized };
  }

  function detachFuncChunk(funcVa, startVa) {
    const parsedFunc = parseVa(funcVa);
    const parsedStart = parseVa(startVa);
    if (parsedFunc == null || parsedStart == null) return fail(['funcVa and startVa must be valid VAs']);
    const fVa = toHexVa(parsedFunc);
    const sVa = toHexVa(parsedStart);
    const idx = state.funcChunks.findIndex((x) => x.funcVa === fVa && x.startVa === sVa);
    if (idx < 0 || state.funcChunks[idx].detached) return { ok: true, changed: false };
    applyMutation((c) => {
      c.funcChunks[idx].detached = true;
    });
    return { ok: true, changed: true };
  }

  function setCustomAbi(spec) {
    const res = validateCustomAbi(spec);
    if (!res.valid) return fail(res.errors);
    applyMutation((c) => {
      const idx = c.customAbis.findIndex((a) => a.funcVa === res.normalized.funcVa);
      if (idx >= 0) c.customAbis[idx] = res.normalized;
      else c.customAbis.push(res.normalized);
    });
    return { ok: true, entry: res.normalized };
  }

  function removeCustomAbi(funcVa) {
    const parsed = parseVa(funcVa);
    if (parsed == null) return fail(['funcVa must be a valid VA']);
    const fVa = toHexVa(parsed);
    if (!state.customAbis.some((a) => a.funcVa === fVa)) return { ok: true, changed: false };
    applyMutation((c) => {
      c.customAbis = c.customAbis.filter((a) => a.funcVa !== fVa);
    });
    return { ok: true, changed: true };
  }

  function setStackSlotOverride(entry) {
    const res = validateStackSlotOverride(entry);
    if (!res.valid) return fail(res.errors);
    applyMutation((c) => {
      // AUDIT-T02-STACK-FP-REL: C++ keys stack overrides by (fn_va, fp_rel, sp_offset),
      // checking both explicit fpRel and HEX_STACK_FLAG_FP_REL (bit 3 = 8).
      // Regression: tests/audit-t02-export-overlay.test.mjs
      const isFpRel = (o) => Boolean(o?.fpRel) || ((Number(o?.slotFlags ?? 0) & 8) !== 0);
      const idx = c.stackSlotOverrides.findIndex(
        (s) => s.funcVa === res.normalized.funcVa
          && isFpRel(s) === isFpRel(res.normalized)
          && s.spOffset === res.normalized.spOffset,
      );
      if (idx >= 0) c.stackSlotOverrides[idx] = res.normalized;
      else c.stackSlotOverrides.push(res.normalized);
    });
    return { ok: true, entry: res.normalized };
  }

  function setShiftedPtr(entry) {
    const res = validateShiftedPtr(entry);
    if (!res.valid) return fail(res.errors);
    applyMutation((c) => {
      const idx = c.shiftedPtrs.findIndex(
        (p) => p.funcVa === res.normalized.funcVa && p.varKey === res.normalized.varKey,
      );
      if (idx >= 0) c.shiftedPtrs[idx] = res.normalized;
      else c.shiftedPtrs.push(res.normalized);
    });
    return { ok: true, entry: res.normalized };
  }

  function undo() {
    if (undoStack.length === 0) return { ok: false, reason: 'nothing_to_undo' };
    const tx = undoStack.pop();
    redoStack.push(tx);
    state = { ...state, ...cloneCollections(tx.before), lastError: null, revision: state.revision + 1 };
    if (onChange) onChange(exportState(), { source: 'undo' });
    emit();
    return { ok: true };
  }

  function redo() {
    if (redoStack.length === 0) return { ok: false, reason: 'nothing_to_redo' };
    const tx = redoStack.pop();
    undoStack.push(tx);
    state = { ...state, ...cloneCollections(tx.after), lastError: null, revision: state.revision + 1 };
    if (onChange) onChange(exportState(), { source: 'redo' });
    emit();
    return { ok: true };
  }

  function exportState() {
    return cloneCollections(state);
  }

  function loadState(snapshot = {}) {
    const src = snapshot && typeof snapshot === 'object' ? snapshot : {};
    undoStack.length = 0;
    redoStack.length = 0;
    const validSegs = [];
    if (Array.isArray(src.manualSegments)) {
      for (const item of src.manualSegments) {
        const v = validateManualSegment(item, { arch });
        if (v.valid) validSegs.push(v.normalized);
      }
    }
    const validChunks = [];
    if (Array.isArray(src.funcChunks)) {
      for (const item of src.funcChunks) {
        const v = validateFuncChunk(item, { arch });
        if (v.valid) validChunks.push(v.normalized);
      }
    }
    const validAbis = [];
    if (Array.isArray(src.customAbis)) {
      for (const item of src.customAbis) {
        const v = validateCustomAbi(item);
        if (v.valid) validAbis.push(v.normalized);
      }
    }
    const validSlots = [];
    if (Array.isArray(src.stackSlotOverrides)) {
      for (const item of src.stackSlotOverrides) {
        const v = validateStackSlotOverride(item);
        if (v.valid) validSlots.push(v.normalized);
      }
    }
    const validShifted = [];
    if (Array.isArray(src.shiftedPtrs)) {
      for (const item of src.shiftedPtrs) {
        const v = validateShiftedPtr(item);
        if (v.valid) validShifted.push(v.normalized);
      }
    }
    state = {
      ...state,
      manualSegments: validSegs,
      funcChunks: validChunks,
      customAbis: validAbis,
      stackSlotOverrides: validSlots,
      shiftedPtrs: validShifted,
      lastError: null,
      revision: state.revision + 1,
    };
    emit();
    return getState();
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    open,
    close,
    setTab,
    addOrUpdateManualSegment,
    removeManualSegment,
    addOrUpdateFuncChunk,
    detachFuncChunk,
    setCustomAbi,
    removeCustomAbi,
    setStackSlotOverride,
    setShiftedPtr,
    undo,
    redo,
    exportState,
    loadState,
    getState,
    subscribe,
  };
}

/* ── Safe DOM View Renderer ──────────────────────────────────── */

let nextRecoveryPanelId = 0;

export function renderManualRecoveryPopover(controller, options = {}) {
  const doc = options.document ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('renderManualRecoveryPopover requires a document with createElement');
  }

  const ac = new AbortController();
  const { signal } = ac;

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  };

  const root = el('div', 'hex-popover hex-manual-recovery-popover');
  root.setAttribute('role', 'dialog');
  // R2-G-05: keep focus inside the dialog and restore its actual opener.
  // Regression: tests/ui/accessibility.mjs.
  const dialogFocus = bindPopoverDialogFocus(root, doc, {
    signal, managedFocus: options.managedFocus, restoreFocus: options.restoreFocus,
  });
  root.setAttribute('data-popover', 'manual-recovery');
  root.setAttribute('aria-label', pick('手動復元の上書き設定', 'Manual Recovery Overrides'));

  const header = el('div', 'hex-popover-header');
  header.appendChild(el('span', 'hex-popover-title', pick('手動で復元', 'Manual Recovery')));
  const closeBtn = el('button', 'hex-popover-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', pick('閉じる', 'Close'));
  let destroyed = false;
  let closedNotified = false;
  let wasOpen = Boolean(controller.getState().open);
  let destroy = () => {};
  const notifyClosed = () => {
    if (closedNotified) return;
    closedNotified = true;
    destroy();
    if (typeof options.onClose === 'function') options.onClose();
  };
  closeBtn.addEventListener('click', () => {
    controller.close();
    notifyClosed();
  }, { signal });
  root.addEventListener('keydown', (ev) => {
    if (ev?.isComposing || ev?.keyCode === 229) return;
    if (ev?.key === 'Escape' && !ev.defaultPrevented) {
      ev.preventDefault?.();
      controller.close();
      notifyClosed();
    }
  }, { signal });
  header.appendChild(closeBtn);

  const tabBar = el('div', 'hex-recovery-tabs');
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', pick('復元の種類', 'Recovery category'));
  const panel = el('div', 'hex-recovery-panel');
  panel.id = `hex-recovery-panel-${++nextRecoveryPanelId}`;
  panel.setAttribute('role', 'tabpanel');
  const tabLabels = {
    segment: pick('セグメント', 'Segments (C/D/U)'),
    chunk: pick('関数チャンク', 'Func Chunks'),
    abi: pick('カスタム ABI', 'Custom ABI'),
    stack: pick('スタックスロット', 'Stack Slots'),
    shifted: pick('シフトポインタ', 'Shifted Ptrs'),
  };
  const categories = el('select', 'hex-recovery-picker');
  categories.setAttribute('aria-label', pick('復元する項目', 'Recovery category'));
  categories.addEventListener('change', () => controller.setTab(categories.value), { signal });
  const tabBtns = new Map();
  for (const tab of RECOVERY_TABS) {
    const btn = el('button', 'hex-recovery-tab', tabLabels[tab]);
    btn.type = 'button';
    btn.setAttribute('data-tab', tab);
    btn.id = panel.id + '-tab-' + tab;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-controls', panel.id);
    btn.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      const index = RECOVERY_TABS.indexOf(tab);
      let next = index;
      if (event.key === 'ArrowRight') next = (index + 1) % RECOVERY_TABS.length;
      else if (event.key === 'ArrowLeft') next = (index + RECOVERY_TABS.length - 1) % RECOVERY_TABS.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = RECOVERY_TABS.length - 1;
      else return;
      event.preventDefault();
      controller.setTab(RECOVERY_TABS[next]);
      tabBtns.get(RECOVERY_TABS[next])?.focus?.();
    }, { signal });
    btn.addEventListener('click', () => controller.setTab(tab), { signal });
    const option = el('option', '', tabLabels[tab]);
    option.value = tab;
    categories.appendChild(option);
    tabBar.appendChild(btn);
    tabBtns.set(tab, btn);
  }

  const errorBanner = el('div', 'hex-recovery-error', '');
  errorBanner.setAttribute('data-role', 'error-banner');

  const segmentForm = el('form', 'hex-recovery-segment-form');
  segmentForm.setAttribute('data-role', 'segment-form');
  const startVaInput = el('input', 'hex-recovery-input');
  startVaInput.type = 'text';
  startVaInput.placeholder = '0x100000000';
  startVaInput.value = String(options.targetVa ?? '');
  startVaInput.setAttribute('aria-label', pick('開始アドレス (VA)', 'Start VA'));
  const byteLenInput = el('input', 'hex-recovery-input');
  byteLenInput.type = 'number';
  byteLenInput.min = '1';
  byteLenInput.value = '4';
  byteLenInput.setAttribute('aria-label', pick('バイト長', 'Byte length'));
  const kindSelect = el('select', 'hex-recovery-select');
  kindSelect.setAttribute('aria-label', pick('種別', 'Kind'));
  MANUAL_SEG_LABELS.forEach((labelText, idx) => {
    const opt = el('option', null, labelText);
    opt.value = String(idx);
    if (idx === MANUAL_SEG_KINDS.CODE) opt.selected = true;
    kindSelect.appendChild(opt);
  });
  const addSegBtn = el('button', 'hex-recovery-add', pick('追加', 'Add'));
  addSegBtn.type = 'submit';
  for (const [control, label] of [
    [startVaInput, pick('開始アドレス', 'Address')],
    [byteLenInput, pick('バイト数', 'Bytes')],
    [kindSelect, pick('種別', 'Kind')],
  ]) {
    const field = el('label', 'hex-recovery-field', label);
    field.appendChild(control);
    segmentForm.appendChild(field);
  }
  segmentForm.appendChild(addSegBtn);
  segmentForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    controller.addOrUpdateManualSegment({
      startVa: startVaInput.value.trim(),
      byteLen: byteLenInput.value,
      kind: kindSelect.value,
    });
  }, { signal });

  const listEl = el('ul', 'hex-recovery-entry-list');
  listEl.setAttribute('data-role', 'entry-list');

  const footer = el('div', 'hex-popover-actions');
  const undoBtn = el('button', 'hex-btn-undo', pick('元に戻す', 'Undo'));
  undoBtn.type = 'button';
  undoBtn.addEventListener('click', () => controller.undo(), { signal });
  const redoBtn = el('button', 'hex-btn-redo', pick('やり直し', 'Redo'));
  redoBtn.type = 'button';
  redoBtn.addEventListener('click', () => controller.redo(), { signal });
  footer.appendChild(undoBtn);
  footer.appendChild(redoBtn);

  root.appendChild(header);
  root.appendChild(categories);
  root.appendChild(tabBar);
  root.appendChild(errorBanner);
  panel.appendChild(segmentForm);
  panel.appendChild(listEl);
  root.appendChild(panel);
  root.appendChild(footer);

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function sync(snap) {
    root.setAttribute('data-open', snap.open ? 'true' : 'false');
    root.setAttribute('data-active-tab', snap.activeTab);
    categories.value = snap.activeTab;
    for (const [tab, btn] of tabBtns.entries()) {
      const selected = tab === snap.activeTab;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
      if (selected) panel.setAttribute('aria-labelledby', btn.id);
    }
    errorBanner.textContent = snap.lastError ?? '';
    undoBtn.disabled = !snap.canUndo;
    redoBtn.disabled = !snap.canRedo;

    segmentForm.hidden = snap.activeTab !== 'segment';
    clearChildren(listEl);
    let items = [];
    if (snap.activeTab === 'segment') {
      items = snap.manualSegments.map((s) => `${s.startVa} (+${s.byteLen}B) [${MANUAL_SEG_LABELS[s.kind] ?? s.kind}]`);
    } else if (snap.activeTab === 'chunk') {
      items = snap.funcChunks.map((c) => `${c.funcVa}: [${c.startVa}, ${c.endVa})${c.detached ? ' (detached)' : ''}`);
    } else if (snap.activeTab === 'abi') {
      items = snap.customAbis.map((a) => `${a.funcVa}: ${a.cc} ${a.retType}${a.retLoc ? `@<${a.retLoc}>` : ''} (${a.argCount} args)`);
    } else if (snap.activeTab === 'stack') {
      items = snap.stackSlotOverrides.map((s) => `${s.funcVa} ${s.fpRel ? 'fp' : 'sp'}${s.spOffset >= 0 ? '+' : ''}${s.spOffset}: ${s.type} (${s.byteSize}B)${s.name ? ` ${s.name}` : ''}`);
    } else if (snap.activeTab === 'shifted') {
      items = snap.shiftedPtrs.map((p) => `${p.funcVa}: ${p.pathA} | C11: ${p.pathB}`);
    }

    if (items.length === 0) {
      const emptyMsg = snap.activeTab === 'segment'
        ? pick('追加したセグメントはありません。', 'No manual segment overrides yet. Add one using the form above.')
        : pick('読み込んだ設定はありません。ここでは閲覧のみ可能です。', 'Interactive editing for this tab is not yet available (only imported overrides are shown).');
      listEl.appendChild(el('li', 'hex-recovery-empty', emptyMsg));
    } else {
      for (const line of items) {
        listEl.appendChild(el('li', 'hex-recovery-entry', line));
      }
    }
    if (wasOpen && !snap.open) {
      wasOpen = false;
      notifyClosed();
    } else {
      const shouldFocus = !wasOpen && snap.open;
      wasOpen = Boolean(snap.open);
      if (shouldFocus) dialogFocus.open();
    }
  }

  sync(controller.getState());
  const unsubscribe = controller.subscribe(sync);
  if (
    options.container
    && typeof options.container.appendChild === 'function'
    && !root.isConnected
    && root.parentNode !== options.container
  ) {
    options.container.appendChild(root);
  }
  destroy = () => {
    if (destroyed) return;
    destroyed = true;
    unsubscribe();
    ac.abort();
    dialogFocus.close();
  };
  dialogFocus.open();
  return {
    element: root,
    destroy,
    sync: () => sync(controller.getState()),
  };
}
