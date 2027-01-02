// WASM bridge for ida-style.js idaStyleCore (Phase 15 full-body migration).

import { typedefIndexWasm } from './ida-batch-wasm.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { isRetiredEngine, recordBridgeFailure, resetScratchSafe } from '../core/wasm-scratch.js';
import { detectIndentUnit, foldedDeclSource, formatFinalLine, lineIndent, lineText, mergeSourceObjects } from './ida-style-lines.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';

// REG-WASM-OPTIONAL-STYLE: the ARM64 emitter has already produced a
// complete result and source map. Only the optional formatting transaction
// may decline. Missing exports, traps and ABI failures are still errors.
export class NativeStyleDeclined extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

// Struct byte sizes from cpp/include/hex_ida_style.hpp
const LIT_SPAN_SIZE = 8;
const KV_SIZE = 16;
const IN_REC_SIZE = 28;
const OUT_REC_SIZE = 32;
const OUT_META_SIZE = 48;
const DWARF_VAR_SIZE = 32;
const ARGS_SIZE = 156;
const OUT_TYPEDEF_CAP = 32768;
const SCRATCH_BUDGET = 1_300_000;

// DWARF frame var constants (matching cpp/include/hex_ida_frame.hpp)
const HEX_FRAME_DWARF_BASE_CFA = 0;
const HEX_FRAME_DWARF_BASE_SP_POST = 1;
const HEX_FRAME_DWARF_BASE_FP = 2;
const HEX_FRAME_DWARF_IS_ARRAY = 1 << 0;
const HEX_FRAME_DWARF_IS_STRUCT = 1 << 1;
const HEX_FRAME_DWARF_IS_SIGNED = 1 << 2;
const HEX_FRAME_DWARF_IS_PTR = 1 << 3;

// Execution phase masks
const HEX_STYLE_PHASE_PRE_NAMES = 1 << 0;
const HEX_STYLE_PHASE_POST_NAMES = 1 << 1;

// Option flags
const HEX_STYLE_OPT_REEXECUTABLE = 1 << 0;
const HEX_STYLE_OPT_HIDE_PRELUDE = 1 << 1;
const HEX_STYLE_OPT_STRUCTURE = 1 << 2;
const HEX_STYLE_OPT_PROMOTE_FRAME = 1 << 3;
const HEX_STYLE_OPT_SPLIT_VARS = 1 << 4;
const HEX_STYLE_OPT_TIDY_EXPR = 1 << 5;
const HEX_STYLE_OPT_ALLMAN_BRACES = 1 << 6;
const HEX_STYLE_OPT_NEON_DUP = 1 << 7;
const HEX_STYLE_OPT_SKIP_FLATTEN_ELSE = 1 << 8;
const HEX_STYLE_OPT_ALIGN_COMMENTS = 1 << 9;
const HEX_STYLE_OPT_ELIDE_BRACES = 1 << 10;
const HEX_STYLE_OPT_FOLD_DECL_INIT = 1 << 11;
const HEX_STYLE_OPT_SORT_DECLS = 1 << 12;
const HEX_STYLE_OPT_GROUP_INIT_DECLS = 1 << 13;
const HEX_STYLE_OPT_HAS_BODY_INDENT = 1 << 14;
const HEX_STYLE_OPT_INPUT_PREMASKED = 1 << 15;
const HEX_STYLE_OPT_CAN_SKIP_NAMES = 1 << 16;
const HEX_STYLE_OPT_HAS_WORK_BUDGET = 1 << 17;
const HEX_STYLE_OPT_INFER_STRUCTS = 1 << 18;

// Record kind codes
const HEX_STYLE_KIND_NONE = 0;
const HEX_STYLE_KIND_SIG = 1;
const HEX_STYLE_KIND_DECL = 2;
const HEX_STYLE_KIND_STMT = 3;
const HEX_STYLE_KIND_BLANK = 4;
const HEX_STYLE_KIND_COMMENT = 5;
const HEX_STYLE_KIND_LABEL = 6;

// Record flags
const HEX_STYLE_REC_BLANK = 1 << 0;
const HEX_STYLE_REC_SYNTHETIC = 1 << 1;
const HEX_STYLE_REC_IS_DECL = 1 << 2;
const HEX_STYLE_REC_KEEP_CODE = 1 << 3;
const HEX_STYLE_REC_KEEP_CMT = 1 << 4;
const HEX_STYLE_REC_KEEP_LITS = 1 << 5;

// Output metadata flags
const HEX_STYLE_OUT_COMPLETED_ALL = 1 << 0;
const HEX_STYLE_OUT_OVER_BUDGET = 1 << 1;

const CUSTOM_STAGE_NAMES = Object.freeze([
  'structureLoops',
  'rewritePointers',
  'annotateNames',
  'polishLayout',
]);

function encodeKind(kind) {
  if (kind === 'sig') return HEX_STYLE_KIND_SIG;
  if (kind === 'decl') return HEX_STYLE_KIND_DECL;
  if (kind === 'stmt') return HEX_STYLE_KIND_STMT;
  if (kind === 'blank') return HEX_STYLE_KIND_BLANK;
  if (kind === 'comment') return HEX_STYLE_KIND_COMMENT;
  if (kind === 'label') return HEX_STYLE_KIND_LABEL;
  return HEX_STYLE_KIND_NONE;
}

function decodeKind(code) {
  switch (code) {
    case HEX_STYLE_KIND_SIG: return 'sig';
    case HEX_STYLE_KIND_DECL: return 'decl';
    case HEX_STYLE_KIND_STMT: return 'stmt';
    case HEX_STYLE_KIND_BLANK: return 'blank';
    case HEX_STYLE_KIND_COMMENT: return 'comment';
    case HEX_STYLE_KIND_LABEL: return 'label';
    default: return null;
  }
}

function hasCustomStageHook(options) {
  if (!options || typeof options !== 'object') return false;
  const stages = options.stages && typeof options.stages === 'object' ? options.stages : null;
  for (let i = 0; i < CUSTOM_STAGE_NAMES.length; i++) {
    const name = CUSTOM_STAGE_NAMES[i];
    if (stages && typeof stages[name] === 'function') return true;
    if (typeof options[name] === 'function') return true;
  }
  return false;
}

function encodeGlobalTypes(globalTypes) {
  const entries = [];
  if (globalTypes instanceof Map) {
    for (const [k, v] of globalTypes.entries()) {
      if (typeof k === 'string' && typeof v === 'string' && k.length > 0 && v.length > 0) {
        entries.push([encoder.encode(k), encoder.encode(v)]);
      }
    }
  } else if (globalTypes && typeof globalTypes === 'object') {
    const keys = Object.keys(globalTypes);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = globalTypes[k];
      if (typeof v === 'string' && k.length > 0 && v.length > 0) {
        entries.push([encoder.encode(k), encoder.encode(v)]);
      }
    }
  }
  let kvBufLen = 0;
  for (let i = 0; i < entries.length; i++) {
    kvBufLen += entries[i][0].length + entries[i][1].length;
  }
  return { entries, kvBufLen };
}

function encodeDwarfStackVars(dwarfStackVars) {
  const entries = [];
  let strBufLen = 0;
  if (!Array.isArray(dwarfStackVars) || dwarfStackVars.length === 0) {
    return { entries, strBufLen };
  }
  for (let i = 0; i < dwarfStackVars.length; i++) {
    const v = dwarfStackVars[i];
    if (!v || typeof v !== 'object') continue;
    const byteSize = Number(v.byteSize);
    if (!Number.isFinite(byteSize) || byteSize <= 0) continue;
    const offset = Number(v.offset);
    if (!Number.isFinite(offset)) continue;
    const elemSize = Number.isFinite(Number(v.elemSize)) && Number(v.elemSize) > 0
      ? Math.trunc(Number(v.elemSize)) >>> 0
      : (Math.trunc(byteSize) >>> 0);
    const nameStr = typeof v.name === 'string' ? v.name : '';
    const typeStr = typeof v.cType === 'string' ? v.cType : (typeof v.type === 'string' ? v.type : '');
    const nameBytes = nameStr ? encoder.encode(nameStr) : new Uint8Array(0);
    const typeBytes = typeStr ? encoder.encode(typeStr) : new Uint8Array(0);
    let baseKind = HEX_FRAME_DWARF_BASE_CFA;
    if (v.base === 'sp_post' || v.baseKind === HEX_FRAME_DWARF_BASE_SP_POST) baseKind = HEX_FRAME_DWARF_BASE_SP_POST;
    else if (v.base === 'fp' || v.baseKind === HEX_FRAME_DWARF_BASE_FP) baseKind = HEX_FRAME_DWARF_BASE_FP;
    let flags = 0;
    const kind = typeof v.kind === 'string' ? v.kind : '';
    if (kind === 'array' || Boolean(v.isArray) || (Array.isArray(v.dims) && v.dims.length > 0)) flags |= HEX_FRAME_DWARF_IS_ARRAY;
    if (kind === 'struct' || Boolean(v.isStruct) || Boolean(v.structName)) flags |= HEX_FRAME_DWARF_IS_STRUCT;
    if (v.isSigned === true) flags |= HEX_FRAME_DWARF_IS_SIGNED;
    if (kind === 'pointer' || Boolean(v.isPtr)) flags |= HEX_FRAME_DWARF_IS_PTR;
    entries.push({
      offset: Math.trunc(offset) | 0,
      byteSize: Math.trunc(byteSize) >>> 0,
      elemSize,
      nameBytes,
      typeBytes,
      baseKind,
      flags,
    });
    strBufLen += nameBytes.length + typeBytes.length;
  }
  return { entries, strBufLen };
}

function buildBaseOptFlags(options) {
  const reexecutable = Boolean(options && options.reexecutable === true);
  let flags = 0;
  if (reexecutable) flags |= HEX_STYLE_OPT_REEXECUTABLE;
  if (!reexecutable && (!options || options.hideCompilePrelude !== false)) {
    flags |= HEX_STYLE_OPT_HIDE_PRELUDE;
  }
  if (!options || options.structure !== false) flags |= HEX_STYLE_OPT_STRUCTURE;
  if (!options || options.promoteFrame !== false) flags |= HEX_STYLE_OPT_PROMOTE_FRAME;
  if (!options || options.splitVariables !== false) flags |= HEX_STYLE_OPT_SPLIT_VARS;
  if (!options || options.tidyExpressions !== false) flags |= HEX_STYLE_OPT_TIDY_EXPR;
  if (!options || options.allmanBraces !== false) flags |= HEX_STYLE_OPT_ALLMAN_BRACES;
  if (options && options.neonDup) flags |= HEX_STYLE_OPT_NEON_DUP;
  if (options && options.skipFlattenElse) flags |= HEX_STYLE_OPT_SKIP_FLATTEN_ELSE;
  if (options && options.alignComments === true) flags |= HEX_STYLE_OPT_ALIGN_COMMENTS;
  if (!options || options.inferStructs !== false) flags |= HEX_STYLE_OPT_INFER_STRUCTS;

  const elideBraces = !options || options.elideBraces !== false;
  if (elideBraces) flags |= HEX_STYLE_OPT_ELIDE_BRACES;
  const foldDeclInit = (options && options.foldDeclInit !== undefined)
    ? Boolean(options.foldDeclInit)
    : elideBraces;
  if (foldDeclInit) flags |= HEX_STYLE_OPT_FOLD_DECL_INIT;
  const sortDecls = (options && options.sortDecls !== undefined)
    ? Boolean(options.sortDecls)
    : elideBraces;
  if (sortDecls) flags |= HEX_STYLE_OPT_SORT_DECLS;
  const groupInitDecls = (options && options.groupInitDecls !== undefined)
    ? Boolean(options.groupInitDecls)
    : elideBraces;
  if (groupInitDecls) flags |= HEX_STYLE_OPT_GROUP_INIT_DECLS;

  let bodyIndent = 0;
  if (options && Number.isInteger(options.bodyIndent)) {
    flags |= HEX_STYLE_OPT_HAS_BODY_INDENT;
    bodyIndent = options.bodyIndent | 0;
  }

  let workBudget = 400000;
  if (options && Number.isFinite(options.workBudget)) {
    flags |= HEX_STYLE_OPT_HAS_WORK_BUDGET;
    workBudget = Math.max(0, Math.min(0xFFFFFFFF, Math.trunc(options.workBudget))) >>> 0;
  }
  const maxVarsPerLine = (options && Number.isInteger(options.maxVarsPerLine) && options.maxVarsPerLine >= 1)
    ? (Math.min(0xFFFFFFFF, options.maxVarsPerLine) >>> 0)
    : 6;

  return { flags, bodyIndent, workBudget, maxVarsPerLine, reexecutable };
}

function invokeStyleCoreOnce(ex, params) {
  const {
    inRecs,
    phaseMask,
    optFlags,
    workBudget,
    initialWork,
    maxVarsPerLine,
    bodyIndent,
    inSigIdx,
    inOpenIdx,
    inCloseIdx,
    kvEncoded,
    dwarfEncoded = null,
    captureTypedefs = false,
    floatNamesBytes,
    premasked,
  } = params;

  const recCount = inRecs.length;
  const codeBytesArr = new Array(recCount);
  const cmtBytesArr = new Array(recCount);
  const litStarts = new Uint32Array(recCount);
  const litCounts = new Uint16Array(recCount);
  const litBytesList = [];
  let textLen = 0;
  let litsBufLen = 0;

  for (let i = 0; i < recCount; i++) {
    const r = inRecs[i];
    const cb = encoder.encode(r.code);
    const mb = r.cmt ? encoder.encode(r.cmt) : null;
    codeBytesArr[i] = cb;
    cmtBytesArr[i] = mb;
    textLen += cb.length + (mb ? mb.length : 0);

    if (premasked && Array.isArray(r.lits) && r.lits.length > 0) {
      if (r.lits.length > 0xFFFF) {
        return { status: 'fallback', reason: 'ida_style_full:lit_count_overflow' };
      }
      litStarts[i] = litBytesList.length;
      litCounts[i] = r.lits.length;
      for (let k = 0; k < r.lits.length; k++) {
        const lb = encoder.encode(typeof r.lits[k] === 'string' ? r.lits[k] : '');
        litBytesList.push(lb);
        litsBufLen += lb.length;
      }
    }
  }

  const litSpanCount = litBytesList.length;
  const kvCount = kvEncoded.entries.length;
  const kvBufLen = kvEncoded.kvBufLen;
  const dwarfCount = dwarfEncoded ? dwarfEncoded.entries.length : 0;
  const dwarfStrLen = dwarfEncoded ? dwarfEncoded.strBufLen : 0;
  const outTypedefCap = captureTypedefs ? OUT_TYPEDEF_CAP : 0;
  const floatNamesLen = floatNamesBytes ? floatNamesBytes.length : 0;

  const outRecsCap = Math.max(recCount * 2 + 128, 256);
  const outLitSpansCap = Math.max(litSpanCount * 2 + recCount + 64, 256);
  const fixedNeed =
    textLen +
    recCount * IN_REC_SIZE +
    litsBufLen +
    litSpanCount * LIT_SPAN_SIZE +
    kvBufLen +
    kvCount * KV_SIZE +
    dwarfStrLen +
    dwarfCount * DWARF_VAR_SIZE +
    outTypedefCap +
    (captureTypedefs ? 4 : 0) +
    floatNamesLen +
    outRecsCap * OUT_REC_SIZE +
    outLitSpansCap * LIT_SPAN_SIZE +
    OUT_META_SIZE +
    ARGS_SIZE +
    256;

  if (fixedNeed >= SCRATCH_BUDGET) {
    return { status: 'fallback', reason: 'ida_style_full:scratch_budget' };
  }

  const remaining = SCRATCH_BUDGET - fixedNeed;
  const outLitsBufCap = Math.min(Math.floor(remaining / 4), Math.max(litsBufLen * 2 + 16384, 32768));
  const outStrCap = remaining - outLitsBufCap;
  if (outStrCap < 1024 || outLitsBufCap < 256) {
    return { status: 'fallback', reason: 'ida_style_full:scratch_budget' };
  }

  try {
    ex.hex_engine_scratch_reset();
    const pText = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const pRecs = ex.hex_engine_scratch_alloc(recCount * IN_REC_SIZE) >>> 0;
    const pLitsBuf = litsBufLen > 0 ? (ex.hex_engine_scratch_alloc(litsBufLen) >>> 0) : 0;
    const pLitSpans = litSpanCount > 0 ? (ex.hex_engine_scratch_alloc(litSpanCount * LIT_SPAN_SIZE) >>> 0) : 0;
    const pKvBuf = kvBufLen > 0 ? (ex.hex_engine_scratch_alloc(kvBufLen) >>> 0) : 0;
    const pKv = kvCount > 0 ? (ex.hex_engine_scratch_alloc(kvCount * KV_SIZE) >>> 0) : 0;
    const pDwarfStr = dwarfStrLen > 0 ? (ex.hex_engine_scratch_alloc(dwarfStrLen) >>> 0) : 0;
    const pDwarfVars = dwarfCount > 0 ? (ex.hex_engine_scratch_alloc(dwarfCount * DWARF_VAR_SIZE) >>> 0) : 0;
    const pFloatNames = floatNamesLen > 0 ? (ex.hex_engine_scratch_alloc(floatNamesLen) >>> 0) : 0;

    const pOutRecs = ex.hex_engine_scratch_alloc(outRecsCap * OUT_REC_SIZE) >>> 0;
    const pOutStr = ex.hex_engine_scratch_alloc(outStrCap) >>> 0;
    const pOutLitSpans = ex.hex_engine_scratch_alloc(outLitSpansCap * LIT_SPAN_SIZE) >>> 0;
    const pOutLitsBuf = ex.hex_engine_scratch_alloc(outLitsBufCap) >>> 0;
    const pOutTypedefBuf = outTypedefCap > 0 ? (ex.hex_engine_scratch_alloc(outTypedefCap) >>> 0) : 0;
    const pOutTypedefLen = captureTypedefs ? (ex.hex_engine_scratch_alloc(4) >>> 0) : 0;
    const pOutMeta = ex.hex_engine_scratch_alloc(OUT_META_SIZE) >>> 0;
    const pArgs = ex.hex_engine_scratch_alloc(ARGS_SIZE) >>> 0;

    if (!pRecs || !pOutRecs || !pOutStr || !pOutLitSpans || !pOutLitsBuf || !pOutMeta || !pArgs ||
        (textLen > 0 && !pText) ||
        (litsBufLen > 0 && !pLitsBuf) ||
        (litSpanCount > 0 && !pLitSpans) ||
        (kvBufLen > 0 && !pKvBuf) ||
        (kvCount > 0 && !pKv) ||
        (dwarfStrLen > 0 && !pDwarfStr) ||
        (dwarfCount > 0 && !pDwarfVars) ||
        (outTypedefCap > 0 && !pOutTypedefBuf) ||
        (captureTypedefs && !pOutTypedefLen) ||
        (floatNamesLen > 0 && !pFloatNames)) {
      return { status: 'fallback', reason: 'ida_style_full:scratch_alloc' };
    }

    const memU8 = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);

    let textOff = 0;
    for (let i = 0; i < recCount; i++) {
      const r = inRecs[i];
      const cb = codeBytesArr[i];
      const mb = cmtBytesArr[i];
      const codeOff = textOff;
      if (cb.length > 0) {
        memU8.set(cb, pText + textOff);
        textOff += cb.length;
      }
      const cmtOff = textOff;
      const cmtLen = mb ? mb.length : 0;
      if (mb && cmtLen > 0) {
        memU8.set(mb, pText + textOff);
        textOff += cmtLen;
      }

      const base = pRecs + i * IN_REC_SIZE;
      dv.setUint32(base + 0x00, codeOff, true);
      dv.setUint32(base + 0x04, cb.length, true);
      dv.setUint32(base + 0x08, cmtOff, true);
      dv.setUint32(base + 0x0C, cmtLen, true);
      if (!Number.isInteger(r.indent) || r.indent < -0x80000000 || r.indent > 0x7FFFFFFF) {
        return { status: 'fallback', reason: 'ida_style_full:indent_range' };
      }
      dv.setInt32(base + 0x10, r.indent, true);
      dv.setUint32(base + 0x14, litStarts[i], true);
      dv.setUint16(base + 0x18, litCounts[i], true);
      dv.setUint8(base + 0x1A, r.kindCode & 0xFF);
      dv.setUint8(base + 0x1B, r.recFlags & 0xFF);
    }

    if (litSpanCount > 0) {
      let lOff = 0;
      for (let k = 0; k < litSpanCount; k++) {
        const lb = litBytesList[k];
        if (lb.length > 0) {
          memU8.set(lb, pLitsBuf + lOff);
        }
        const spBase = pLitSpans + k * LIT_SPAN_SIZE;
        dv.setUint32(spBase + 0x00, lOff, true);
        dv.setUint32(spBase + 0x04, lb.length, true);
        lOff += lb.length;
      }
    }

    if (kvCount > 0) {
      let kOff = 0;
      for (let i = 0; i < kvCount; i++) {
        const [kb, vb] = kvEncoded.entries[i];
        const keyOff = kOff;
        memU8.set(kb, pKvBuf + kOff);
        kOff += kb.length;
        const valOff = kOff;
        memU8.set(vb, pKvBuf + kOff);
        kOff += vb.length;
        const kvBase = pKv + i * KV_SIZE;
        dv.setUint32(kvBase + 0x00, keyOff, true);
        dv.setUint32(kvBase + 0x04, kb.length, true);
        dv.setUint32(kvBase + 0x08, valOff, true);
        dv.setUint32(kvBase + 0x0C, vb.length, true);
      }
    }

    if (dwarfCount > 0) {
      let dOff = 0;
      for (let i = 0; i < dwarfCount; i++) {
        const d = dwarfEncoded.entries[i];
        const nameOff = dOff;
        if (d.nameBytes.length > 0) {
          memU8.set(d.nameBytes, pDwarfStr + dOff);
          dOff += d.nameBytes.length;
        }
        const typeOff = dOff;
        if (d.typeBytes.length > 0) {
          memU8.set(d.typeBytes, pDwarfStr + dOff);
          dOff += d.typeBytes.length;
        }
        const dBase = pDwarfVars + i * DWARF_VAR_SIZE;
        dv.setInt32(dBase + 0x00, d.offset | 0, true);
        dv.setUint32(dBase + 0x04, d.byteSize >>> 0, true);
        dv.setUint32(dBase + 0x08, d.elemSize >>> 0, true);
        dv.setUint32(dBase + 0x0C, nameOff >>> 0, true);
        dv.setUint32(dBase + 0x10, d.nameBytes.length >>> 0, true);
        dv.setUint32(dBase + 0x14, typeOff >>> 0, true);
        dv.setUint32(dBase + 0x18, d.typeBytes.length >>> 0, true);
        dv.setUint8(dBase + 0x1C, d.baseKind & 0xFF);
        dv.setUint8(dBase + 0x1D, d.flags & 0xFF);
        dv.setUint16(dBase + 0x1E, 0, true);
      }
    }

    if (floatNamesLen > 0) {
      memU8.set(floatNamesBytes, pFloatNames);
    }

    // Zero output metadata before call
    for (let off = 0; off < OUT_META_SIZE; off += 4) {
      dv.setUint32(pOutMeta + off, 0, true);
    }
    if (pOutTypedefLen) {
      dv.setUint32(pOutTypedefLen, 0, true);
    }

    // Pack HexStyleArgs (156B)
    dv.setUint32(pArgs + 0x00, pText, true);
    dv.setUint32(pArgs + 0x04, textLen >>> 0, true);
    dv.setUint32(pArgs + 0x08, pRecs, true);
    dv.setUint32(pArgs + 0x0C, recCount >>> 0, true);
    dv.setUint32(pArgs + 0x10, pLitsBuf, true);
    dv.setUint32(pArgs + 0x14, litsBufLen >>> 0, true);
    dv.setUint32(pArgs + 0x18, pLitSpans, true);
    dv.setUint32(pArgs + 0x1C, litSpanCount >>> 0, true);
    dv.setUint32(pArgs + 0x20, pKvBuf, true);
    dv.setUint32(pArgs + 0x24, kvBufLen >>> 0, true);
    dv.setUint32(pArgs + 0x28, pKv, true);
    dv.setUint32(pArgs + 0x2C, kvCount >>> 0, true);
    dv.setUint32(pArgs + 0x30, pFloatNames, true);
    dv.setUint32(pArgs + 0x34, floatNamesLen >>> 0, true);

    dv.setUint32(pArgs + 0x38, phaseMask >>> 0, true);
    dv.setUint32(pArgs + 0x3C, optFlags >>> 0, true);
    dv.setUint32(pArgs + 0x40, workBudget >>> 0, true);
    dv.setUint32(pArgs + 0x44, initialWork >>> 0, true);
    dv.setUint32(pArgs + 0x48, maxVarsPerLine >>> 0, true);
    dv.setInt32(pArgs + 0x4C, bodyIndent | 0, true);
    dv.setInt32(pArgs + 0x50, inSigIdx | 0, true);
    dv.setInt32(pArgs + 0x54, inOpenIdx | 0, true);
    dv.setInt32(pArgs + 0x58, inCloseIdx | 0, true);

    dv.setUint32(pArgs + 0x5C, pOutRecs, true);
    dv.setUint32(pArgs + 0x60, outRecsCap >>> 0, true);
    dv.setUint32(pArgs + 0x64, pOutStr, true);
    dv.setUint32(pArgs + 0x68, outStrCap >>> 0, true);
    dv.setUint32(pArgs + 0x6C, pOutLitSpans, true);
    dv.setUint32(pArgs + 0x70, outLitSpansCap >>> 0, true);
    dv.setUint32(pArgs + 0x74, pOutLitsBuf, true);
    dv.setUint32(pArgs + 0x78, outLitsBufCap >>> 0, true);
    dv.setUint32(pArgs + 0x7C, pOutMeta, true);
    dv.setUint32(pArgs + 0x80, pDwarfStr, true);
    dv.setUint32(pArgs + 0x84, dwarfStrLen >>> 0, true);
    dv.setUint32(pArgs + 0x88, pDwarfVars, true);
    dv.setUint32(pArgs + 0x8C, dwarfCount >>> 0, true);
    dv.setUint32(pArgs + 0x90, pOutTypedefBuf, true);
    dv.setUint32(pArgs + 0x94, outTypedefCap >>> 0, true);
    dv.setUint32(pArgs + 0x98, pOutTypedefLen, true);

    const rc = ex.hex_ida_style_core(pArgs) | 0;
    if (rc < 0) {
      return { status: 'fallback', reason: `ida_style_full:rc_${rc}` };
    }
    if (rc === 0) {
      return { status: 'unchanged' };
    }

    // Re-fetch memory buffer after WASM call (guard against memory.grow)
    const outBuf = ex.memory.buffer;
    const outDv = new DataView(outBuf);
    const outU8 = new Uint8Array(outBuf);

    const outRecCount = outDv.getUint32(pOutMeta + 0x00, true);
    const outStrLen = outDv.getUint32(pOutMeta + 0x04, true);
    const outLitSpanCount = outDv.getUint32(pOutMeta + 0x08, true);
    const outLitsBufLen = outDv.getUint32(pOutMeta + 0x0C, true);
    const outWorkUsed = outDv.getUint32(pOutMeta + 0x10, true);
    const outBodyIndent = outDv.getInt32(pOutMeta + 0x14, true);
    const outSigIdx = outDv.getInt32(pOutMeta + 0x18, true);
    const outOpenIdx = outDv.getInt32(pOutMeta + 0x1C, true);
    const outCloseIdx = outDv.getInt32(pOutMeta + 0x20, true);
    const outFloatOff = outDv.getUint32(pOutMeta + 0x24, true);
    const outFloatLen = outDv.getUint32(pOutMeta + 0x28, true);
    const outFlags = outDv.getUint32(pOutMeta + 0x2C, true);

    if (outRecCount > outRecsCap || outStrLen > outStrCap ||
        outLitSpanCount > outLitSpansCap || outLitsBufLen > outLitsBufCap) {
      return { status: 'fallback', reason: 'ida_style_full:meta_bounds' };
    }
    if (outFloatLen > 0 && (outFloatOff > outStrLen || outFloatLen > outStrLen - outFloatOff)) {
      return { status: 'fallback', reason: 'ida_style_full:float_bounds' };
    }
    if (outSigIdx < -1 || outSigIdx >= outRecCount ||
        outOpenIdx < -1 || outOpenIdx >= outRecCount ||
        outCloseIdx < -1 || outCloseIdx >= outRecCount) {
      return { status: 'fallback', reason: 'ida_style_full:idx_bounds' };
    }

    // Post-validate all output records and literal spans before materializing JS objects
    for (let i = 0; i < outRecCount; i++) {
      const base = pOutRecs + i * OUT_REC_SIZE;
      const srcIdx = outDv.getInt32(base + 0x00, true);
      const codeOff = outDv.getUint32(base + 0x08, true);
      const codeLen = outDv.getUint32(base + 0x0C, true);
      const cmtOff = outDv.getUint32(base + 0x10, true);
      const cmtLen = outDv.getUint32(base + 0x14, true);
      const litStart = outDv.getUint32(base + 0x18, true);
      const litCount = outDv.getUint16(base + 0x1C, true);
      const flags = outDv.getUint8(base + 0x1F);

      if (srcIdx < -1 || srcIdx >= recCount) {
        return { status: 'fallback', reason: 'ida_style_full:src_idx' };
      }
      const srcRec = srcIdx >= 0 ? inRecs[srcIdx] : null;
      const keepCode = (flags & HEX_STYLE_REC_KEEP_CODE) !== 0 && srcRec !== null;
      const keepCmt = (flags & HEX_STYLE_REC_KEEP_CMT) !== 0 && srcRec !== null;
      const keepLits = (flags & HEX_STYLE_REC_KEEP_LITS) !== 0 && srcRec !== null && Array.isArray(srcRec.lits);
      if (!keepCode && codeLen > 0) {
        if (codeOff > outStrLen || codeLen > outStrLen - codeOff) {
          return { status: 'fallback', reason: 'ida_style_full:code_bounds' };
        }
      }
      if (!keepCmt && cmtLen > 0) {
        if (cmtOff > outStrLen || cmtLen > outStrLen - cmtOff) {
          return { status: 'fallback', reason: 'ida_style_full:cmt_bounds' };
        }
      }
      if (!keepLits && litCount > 0) {
        if (litStart > outLitSpanCount || litCount > outLitSpanCount - litStart) {
          return { status: 'fallback', reason: 'ida_style_full:lit_span_bounds' };
        }
        for (let k = 0; k < litCount; k++) {
          const spBase = pOutLitSpans + (litStart + k) * LIT_SPAN_SIZE;
          const lo = outDv.getUint32(spBase + 0x00, true);
          const ll = outDv.getUint32(spBase + 0x04, true);
          if (lo > outLitsBufLen || ll > outLitsBufLen - lo) {
            return { status: 'fallback', reason: 'ida_style_full:lit_buf_bounds' };
          }
        }
      }
    }

    const decodedRecs = new Array(outRecCount);
    for (let i = 0; i < outRecCount; i++) {
      const base = pOutRecs + i * OUT_REC_SIZE;
      const srcIdx = outDv.getInt32(base + 0x00, true);
      const indent = outDv.getInt32(base + 0x04, true);
      const codeOff = outDv.getUint32(base + 0x08, true);
      const codeLen = outDv.getUint32(base + 0x0C, true);
      const cmtOff = outDv.getUint32(base + 0x10, true);
      const cmtLen = outDv.getUint32(base + 0x14, true);
      const litStart = outDv.getUint32(base + 0x18, true);
      const litCount = outDv.getUint16(base + 0x1C, true);
      const kindCode = outDv.getUint8(base + 0x1E);
      const flags = outDv.getUint8(base + 0x1F);

      const srcRec = srcIdx >= 0 ? inRecs[srcIdx] : null;
      const blank = (flags & HEX_STYLE_REC_BLANK) !== 0;

      let code;
      if ((flags & HEX_STYLE_REC_KEEP_CODE) !== 0 && srcRec) {
        code = srcRec.code;
      } else {
        code = codeLen > 0
          ? decoder.decode(outU8.subarray(pOutStr + codeOff, pOutStr + codeOff + codeLen))
          : '';
      }

      let cmt;
      if ((flags & HEX_STYLE_REC_KEEP_CMT) !== 0 && srcRec) {
        cmt = srcRec.cmt;
      } else {
        cmt = cmtLen > 0
          ? decoder.decode(outU8.subarray(pOutStr + cmtOff, pOutStr + cmtOff + cmtLen))
          : '';
      }

      let lits;
      if ((flags & HEX_STYLE_REC_KEEP_LITS) !== 0 && srcRec && Array.isArray(srcRec.lits)) {
        lits = srcRec.lits.slice();
      } else if (litCount > 0) {
        lits = new Array(litCount);
        for (let k = 0; k < litCount; k++) {
          const spBase = pOutLitSpans + (litStart + k) * LIT_SPAN_SIZE;
          const lo = outDv.getUint32(spBase + 0x00, true);
          const ll = outDv.getUint32(spBase + 0x04, true);
          lits[k] = ll > 0
            ? decoder.decode(outU8.subarray(pOutLitsBuf + lo, pOutLitsBuf + lo + ll))
            : '';
        }
      } else {
        lits = [];
      }

      decodedRecs[i] = {
        src: srcRec ? (decodeKind(kindCode) === 'decl' && srcRec.kind !== 'decl'
          ? foldedDeclSource(null, srcRec.src) : srcRec.src) : null,
        _srcIdx: srcIdx,
        indent,
        code,
        cmt,
        lits,
        kind: decodeKind(kindCode) ?? (srcRec ? srcRec.kind : null),
        kindCode,
        blank,
        _isDecl: (flags & HEX_STYLE_REC_IS_DECL) !== 0,
        _synthetic: (flags & HEX_STYLE_REC_SYNTHETIC) !== 0,
      };
    }

    const outFloatNamesBytes = outFloatLen > 0
      ? outU8.slice(pOutStr + outFloatOff, pOutStr + outFloatOff + outFloatLen)
      : null;

    let outTypedefsText = '';
    if (captureTypedefs && pOutTypedefLen && pOutTypedefBuf) {
      const tdLen = outDv.getUint32(pOutTypedefLen, true);
      if (tdLen > 0 && tdLen <= outTypedefCap) {
        outTypedefsText = decoder.decode(outU8.subarray(pOutTypedefBuf, pOutTypedefBuf + tdLen));
      }
    }

    return {
      status: 'ok',
      recs: decodedRecs,
      meta: {
        outWorkUsed,
        outBodyIndent,
        outSigIdx,
        outOpenIdx,
        outCloseIdx,
        outFlags,
        outFloatNamesBytes,
        outTypedefsText,
      },
    };
  } catch (err) {
    recordBridgeFailure(ex, 'ida_style_full:exception', err);
    return { status: 'failed' };
  } finally {
    resetScratchSafe(ex, 'ida_style_full');
  }
}

// REG-STYLE-ENGINE-ONLY (tests/style-engine-only.test.mjs): on ARM64 the
// screen styled one of 200 functions of a 44 MB app again in JavaScript,
// because the engine had run out of space for it. It now shows the engine's
// own text, as the worker already did.
// A failure of the engine declines too. It is not a matter of room, so it has
// its own reason and stays in the telemetry.
export function engineOnlyStyle(options) {
  if (options?.engineOnly !== true) return false;
  // REG-ARM64-RENDERER-BOUNDARY: HEX_ENGINE=js may disable the
  // engine, but cannot opt the screen into the standalone JS style API.
  return typeof options._engine !== 'string' || options._engine.trim().toLowerCase() !== 'js';
}

// REG-ARM64-RENDERER-BOUNDARY (wasm-first-migration.test.mjs).
// A refused layout or cleanup of ADD W0,W0,#1; RET previously ran a
// JS pass under engineOnly. Apply the style core's policy to its batches.
export function requiresNativeStyle(options) {
  return options?.autoWasm || engineOnlyStyle(options);
}

/** The answer when the engine did not style the function: declined, or `undefined` for the JavaScript pass. */
function unstyled(options, reason) {
  const noRoom = reason === 'ida_style_full:rc_-2' || reason === 'ida_style_full:scratch_budget';
  if (noRoom && requiresNativeStyle(options)) throw new NativeStyleDeclined('arena-limit');
  if (reason) recordFallback(reason);
  if (engineOnlyStyle(options)) throw new NativeStyleDeclined('engine-error');
  return undefined;
}

/**
 * Full-body WASM execution of idaStyleCore(lines, options) with optional 2-phase
 * handoff for JS `stringAt` / `annotateNames` callbacks.
 *
 * Returns:
 *   - Array<string|object>  on WASM success with transformed lines
 *   - null                  on WASM success with no changes / not a function
 *   - undefined             when WASM is disabled, unavailable, custom hooks exist,
 *                           or safe fallback to JS idaStyleCore is triggered
 */
export function idaStyleCoreWasm(lines, options = null, callbacks = null) {
  const rawMode = (options && options._engine !== undefined) ? options._engine : getEngineMode();
  const mode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : 'auto';
  if (mode === 'js') {
    recordFallback('ida_style_full:wasm_disabled');
    return undefined;
  }
  if (hasCustomStageHook(options)) {
    return undefined;
  }
  if (!isWasmBulkMemorySupported()) {
    return unstyled(options, 'ida_style_full:wasm_unavailable');
  }

  const ex = getHexEngineExports(options);
  if (!ex || typeof ex.hex_ida_style_core !== 'function' ||
      typeof ex.hex_engine_scratch_alloc !== 'function' ||
      typeof ex.hex_engine_scratch_reset !== 'function' ||
      !ex.memory) {
    return unstyled(options, 'ida_style_full:wasm_unavailable');
  }

  if (!Array.isArray(lines) || lines.length === 0) return null;

  // Match JS ida-style.js:3840 (non-string object item.text throws inside post-tidy and bails out cleanly).
  for (let i = 0; i < lines.length; i++) {
    const it = lines[i];
    if (it !== null && typeof it === 'object' && it.text != null && typeof it.text !== 'string') {
      return null;
    }
  }
  const usesObjects = lines.some((x) => x !== null && typeof x === 'object');
  const indentUnit = usesObjects ? 4 : detectIndentUnit(lines);
  const inRecs1 = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const item = lines[i];
    const text = lineText(item);
    const indent = lineIndent(item, text, indentUnit);
    const kindStr = (item && typeof item === 'object' && typeof item.kind === 'string') ? item.kind : null;
    const blank = (kindStr === 'blank') || text.trim() === '';
    inRecs1[i] = {
      src: item,
      indent,
      code: text,
      cmt: '',
      lits: null,
      kind: kindStr,
      kindCode: encodeKind(kindStr),
      recFlags: blank ? HEX_STYLE_REC_BLANK : 0,
    };
  }

  const kvEncoded = encodeGlobalTypes(options && options.globalTypes);
  const dwarfStackVars = options?.dwarfStackVars ?? options?.functionDwarfTypes?.stackVars ?? null;
  const dwarfEncoded = encodeDwarfStackVars(dwarfStackVars);
  const { flags: baseFlags, bodyIndent, workBudget, maxVarsPerLine, reexecutable } = buildBaseOptFlags(options);
  const hasStringAt = !reexecutable && typeof options?.stringAt === 'function';
  const call1Flags = hasStringAt ? baseFlags : (baseFlags | HEX_STYLE_OPT_CAN_SKIP_NAMES);

  const attachInferredTypedefs = (finalLines, typedefsText) => {
    if (!typedefsText || !typedefsText.trim()) return finalLines;
    if (options && Array.isArray(options._outInferredTypedefs)) {
      options._outInferredTypedefs.push(typedefsText);
    }
    const tdLines = typedefsText.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')
      .map((ln) => formatFinalLine(null, 0, ln, '', 'decl', ln.trim() === '', usesObjects));
    // Insert right before the function signature (after #include/typedef compile prelude) so stdint types are in scope.
    const native=typedefIndexWasm(finalLines,options);
    if (native==null && requiresNativeStyle(options)) autoWasmRequired('ida_typedefs','hex_ida_cleanup');
    let insertAt = native ?? 0;
    const CTRL_HEAD_RE = /^(?:if|else\s+if|while|for|switch)\s*\(/;
    if (native==null) for (let i = 1; i < finalLines.length; i++) {
      const rawCur = lineText(finalLines[i]);
      const rawPrev = lineText(finalLines[i - 1]);
      const t = rawCur.trim();
      const prev = rawPrev.trim();
      if (t === '{' && !/^\s/.test(rawCur) && !/^\s/.test(rawPrev) && /\)\s*$/.test(prev) && !CTRL_HEAD_RE.test(prev)) {
        insertAt = i - 1;
        break;
      }
    }
    if (insertAt > 0) {
      return [...finalLines.slice(0, insertAt), ...tdLines, ...finalLines.slice(insertAt)];
    }
    return [...tdLines, ...finalLines];
  };

  // Call 1: PRE_NAMES (auto-chains POST_NAMES in-WASM when CAN_SKIP_NAMES and names stage is skippable)
  const res1 = invokeStyleCoreOnce(ex, {
    inRecs: inRecs1,
    phaseMask: HEX_STYLE_PHASE_PRE_NAMES,
    optFlags: call1Flags,
    workBudget,
    initialWork: 0,
    maxVarsPerLine,
    bodyIndent,
    inSigIdx: -1,
    inOpenIdx: -1,
    inCloseIdx: -1,
    kvEncoded,
    dwarfEncoded,
    captureTypedefs: true,
    floatNamesBytes: null,
    premasked: false,
  });

  if (res1.status === 'failed') return unstyled(options);
  if (res1.status === 'fallback') {
    return unstyled(options, res1.reason);
  }
  if (res1.status === 'unchanged') {
    recordWasmCall('ida_style_full');
    return null;
  }

  const { recs: recs1, meta: meta1 } = res1;
  const inferredTypedefsText = meta1.outTypedefsText || '';

  /** @param {any[]} recs @param {any[]} baseRecs */
  const collectExtraSrcsPerRec = (recs, baseRecs) => {
    const extras = new Array(recs.length).fill(null);
    if (!usesObjects) return extras;
    // REG-LINE-MAP-OPERANDS: `int v2 = a1[8];` has the source of an assignment
    // from further down. A line that is still shown was not merged into another.
    const shown = new Set(recs.map((r) => r._srcIdx));
    let prevIdx = -1;
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      const curIdx = Number.isInteger(r._srcIdx) ? r._srcIdx : -1;
      let extra = null;
      if (curIdx > prevIdx + 1 && prevIdx >= 0 && curIdx < baseRecs.length) {
        const origRec = baseRecs[curIdx];
        if (origRec && r.kind !== 'decl' && r.code !== origRec.code) {
          for (let k = prevIdx + 1; k < curIdx; k++) {
            if (shown.has(k)) continue;
            const skipped = baseRecs[k];
            const isBlank = Boolean(skipped && (skipped.blank || (skipped.recFlags & HEX_STYLE_REC_BLANK)));
            if (skipped && !isBlank && skipped.kind !== 'decl' && skipped.src && typeof skipped.src === 'object') {
              if (!extra) extra = [];
              extra.push(skipped.src);
            }
          }
        }
      }
      if (curIdx >= 0) prevIdx = curIdx;
      extras[i] = extra;
    }
    return extras;
  };

  /** @param {any[]} recs @param {any[]} baseRecs */
  const collectMergedSrcs = (recs, baseRecs) => {
    const extras = collectExtraSrcsPerRec(recs, baseRecs);
    const out = new Array(recs.length);
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      out[i] = formatFinalLine(r.src, r.indent, r.code, r.cmt, r.kind, r.blank, usesObjects, extras[i]);
    }
    return out;
  };

  // Fast 1-shot completion: WASM already ran POST_NAMES + polishLayout + unmask
  if ((meta1.outFlags & HEX_STYLE_OUT_COMPLETED_ALL) !== 0) {
    const finalLines = collectMergedSrcs(recs1, inRecs1);
    recordWasmCall('ida_style_full');
    return attachInferredTypedefs(finalLines, inferredTypedefsText);
  }

  // Carry Phase 1 merged provenance into recs1 before Phase 2 re-indexes into inRecs2.
  if (usesObjects) {
    const phase1Extras = collectExtraSrcsPerRec(recs1, inRecs1);
    for (let i = 0; i < recs1.length; i++) {
      if (phase1Extras[i] && recs1[i].src && typeof recs1[i].src === 'object') {
        recs1[i] = { ...recs1[i], src: mergeSourceObjects(recs1[i].src, phase1Extras[i]) };
      }
    }
  }

  // 2-phase path: run JS stringAt and/or annotateNames on the body slice, then Call 2 (POST_NAMES)
  const sigIdx = meta1.outSigIdx;
  const openIdx = meta1.outOpenIdx;
  const closeIdx = meta1.outCloseIdx;
  if (sigIdx < 0 || openIdx <= sigIdx || closeIdx <= openIdx || closeIdx >= recs1.length) {
    return unstyled(options, 'ida_style_full:phase_split_bounds');
  }

  const prefix = recs1.slice(0, openIdx + 1);
  let body = recs1.slice(openIdx + 1, closeIdx);
  const suffix = recs1.slice(closeIdx);
  const sigRec = prefix[sigIdx];
  const resolvedBodyIndent = meta1.outBodyIndent;
  const overBudget = (meta1.outFlags & HEX_STYLE_OUT_OVER_BUDGET) !== 0;

  if (hasStringAt && callbacks && typeof callbacks.applyStringAt === 'function') {
    try {
      const nextBody = callbacks.applyStringAt(body, options);
      if (Array.isArray(nextBody)) body = nextBody;
    } catch {
      return unstyled(options, 'ida_style_full:stringAt_exception');
    }
  }

  if (!overBudget && callbacks && typeof callbacks.runAnnotateNames === 'function') {
    try {
      const nextBody = callbacks.runAnnotateNames({
        recs: body,
        sigRec,
        bodyIndent: resolvedBodyIndent,
        options,
      });
      if (Array.isArray(nextBody)) body = nextBody;
    } catch {
      return unstyled(options, 'ida_style_full:annotateNames_exception');
    }
  }

  const combined = new Array(prefix.length + body.length + suffix.length);
  let w = 0;
  for (let i = 0; i < prefix.length; i++) combined[w++] = prefix[i];
  for (let i = 0; i < body.length; i++) combined[w++] = body[i];
  for (let i = 0; i < suffix.length; i++) combined[w++] = suffix[i];

  const inRecs2 = new Array(combined.length);
  for (let i = 0; i < combined.length; i++) {
    const r = combined[i];
    let recFlags = 0;
    if (r.blank) recFlags |= HEX_STYLE_REC_BLANK;
    if (r._synthetic) recFlags |= HEX_STYLE_REC_SYNTHETIC;
    if (r._isDecl) recFlags |= HEX_STYLE_REC_IS_DECL;
    inRecs2[i] = {
      src: r.src ?? null,
      indent: Number.isInteger(r.indent) ? (r.indent | 0) : 0,
      code: typeof r.code === 'string' ? r.code : '',
      cmt: typeof r.cmt === 'string' ? r.cmt : '',
      lits: Array.isArray(r.lits) ? r.lits : [],
      blank: Boolean(r.blank),
      kind: typeof r.kind === 'string' ? r.kind : null,
      kindCode: encodeKind(r.kind),
      recFlags,
    };
  }

  const call2Flags = (baseFlags | HEX_STYLE_OPT_INPUT_PREMASKED | HEX_STYLE_OPT_HAS_BODY_INDENT) >>> 0;
  if (isRetiredEngine(ex)) return unstyled(options);
  const res2 = invokeStyleCoreOnce(ex, {
    inRecs: inRecs2,
    phaseMask: HEX_STYLE_PHASE_POST_NAMES,
    optFlags: call2Flags,
    workBudget,
    initialWork: meta1.outWorkUsed,
    maxVarsPerLine,
    bodyIndent: resolvedBodyIndent,
    inSigIdx: sigIdx,
    inOpenIdx: openIdx,
    inCloseIdx: prefix.length + body.length,
    kvEncoded,
    dwarfEncoded: null,
    captureTypedefs: false,
    floatNamesBytes: meta1.outFloatNamesBytes,
    premasked: true,
  });

  if (res2.status === 'failed') return unstyled(options);
  if (res2.status === 'fallback') {
    return unstyled(options, res2.reason);
  }
  if (res2.status === 'unchanged') {
    recordWasmCall('ida_style_full');
    return null;
  }

  const finalLines = collectMergedSrcs(res2.recs, inRecs2);
  recordWasmCall('ida_style_full');
  return attachInferredTypedefs(finalLines, inferredTypedefsText);
}
