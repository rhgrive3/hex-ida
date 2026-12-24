// WASM bridge for ida-layout.js polishLayout (Phase 14 full-body migration).
// Strictly INV-005 compliant: imports only from ../core/.

import { recordBridgeFailure, resetScratchSafe } from '../core/wasm-scratch.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

const IN_REC_SIZE = 28;
const OUT_REC_SIZE = 32;
const ARGS_SIZE = 60;
const SCRATCH_BUDGET = 1_300_000;

const HEX_LAYOUT_IN_BLANK = 1 << 0;
const HEX_LAYOUT_IN_REMOVED = 1 << 1;

const HEX_LAYOUT_KIND_NONE = 0;
const HEX_LAYOUT_KIND_SIG = 1;
const HEX_LAYOUT_KIND_DECL = 2;
const HEX_LAYOUT_KIND_BLANK = 3;
const HEX_LAYOUT_KIND_OTHER = 4;

const HEX_LAYOUT_OPT_HAS_BODY_INDENT = 1 << 0;
const HEX_LAYOUT_OPT_ELIDE_BRACES = 1 << 1;
const HEX_LAYOUT_OPT_FOLD_DECL_INIT = 1 << 2;
const HEX_LAYOUT_OPT_SORT_DECLS = 1 << 3;
const HEX_LAYOUT_OPT_GROUP_INIT_DECLS = 1 << 4;
const HEX_LAYOUT_OPT_ALIGN_COMMENTS = 1 << 5;

const HEX_LAYOUT_OUT_BLANK = 1 << 0;
const HEX_LAYOUT_OUT_SET_KIND_DECL = 1 << 1;
const HEX_LAYOUT_OUT_KEEP_CODE = 1 << 2;
const HEX_LAYOUT_OUT_KEEP_CMT = 1 << 3;

const EMPTY_LITS = Object.freeze([]);

function encodeKind(kind) {
  if (kind == null) return HEX_LAYOUT_KIND_NONE;
  if (kind === 'sig') return HEX_LAYOUT_KIND_SIG;
  if (kind === 'decl') return HEX_LAYOUT_KIND_DECL;
  if (kind === 'blank') return HEX_LAYOUT_KIND_BLANK;
  return HEX_LAYOUT_KIND_OTHER;
}

/**
 * 1-shot WASM execution of polishLayout(recs, options).
 *
 * Returns:
 *   - Rec[]     on WASM success with changes (non-destructive new array)
 *   - null      on WASM success with no changes / bail
 *   - undefined when WASM is disabled, unavailable, or falls back safely
 */
export function polishLayoutWasm(recs, options = null) {
  const rawMode = (options && options._engine !== undefined) ? options._engine : getEngineMode();
  const mode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : 'auto';
  if (mode === 'js') {
    recordFallback('ida_layout_full:wasm_disabled');
    return undefined;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('ida_layout_full:wasm_unavailable');
    return undefined;
  }

  const ex = getHexEngineExports(options);
  if (!ex || typeof ex.hex_layout_polish !== 'function' ||
      typeof ex.hex_engine_scratch_alloc !== 'function' ||
      typeof ex.hex_engine_scratch_reset !== 'function' ||
      !ex.memory) {
    recordFallback('ida_layout_full:wasm_unavailable');
    return undefined;
  }

  if (!Array.isArray(recs) || recs.length < 3) return null;
  const recCount = recs.length;
  for (let i = 0; i < recCount; i++) {
    if (!recs[i] || typeof recs[i] !== 'object') return null;
  }

  // Encode text_buf (code + cmt) and lit_utf16_lens[]
  const codeBytesArr = new Array(recCount);
  const cmtBytesArr = new Array(recCount);
  const litStarts = new Uint32Array(recCount);
  const litCounts = new Uint16Array(recCount);
  const litLensList = [];
  let textLen = 0;

  for (let i = 0; i < recCount; i++) {
    const r = recs[i];
    const codeStr = typeof r.code === 'string' ? r.code : '';
    const cmtStr = typeof r.cmt === 'string' ? r.cmt : '';
    const cb = encoder.encode(codeStr);
    const mb = encoder.encode(cmtStr);
    codeBytesArr[i] = cb;
    cmtBytesArr[i] = mb;
    textLen += cb.length + mb.length;

    const lits = Array.isArray(r.lits) ? r.lits : null;
    if (lits && lits.length > 0) {
      if (lits.length > 0xFFFF) {
        recordFallback('ida_layout_full:lit_count_overflow');
        return undefined;
      }
      litStarts[i] = litLensList.length;
      litCounts[i] = lits.length;
      for (let k = 0; k < lits.length; k++) {
        const s = lits[k];
        litLensList.push(typeof s === 'string' ? s.length : 0);
      }
    }
  }

  const litCount = litLensList.length;
  const outRecsCap = Math.max(recCount * 2 + 16, 64);
  const fixedNeed =
    textLen +
    recCount * IN_REC_SIZE +
    litCount * 4 +
    outRecsCap * OUT_REC_SIZE +
    ARGS_SIZE +
    64;

  if (fixedNeed >= SCRATCH_BUDGET) {
    recordFallback('ida_layout_full:scratch_budget');
    return undefined;
  }
  const outStrCap = Math.min(SCRATCH_BUDGET - fixedNeed, Math.max(textLen * 3 + 16384, 65536));

  // Resolve options identically to polishLayoutInner
  let optFlags = 0;
  let bodyIndent = 0;
  if (options && Number.isInteger(options.bodyIndent)) {
    if (options.bodyIndent < -0x80000000 || options.bodyIndent > 0x7FFFFFFF) {
      recordFallback('ida_layout_full:indent_range');
      return undefined;
    }
    optFlags |= HEX_LAYOUT_OPT_HAS_BODY_INDENT;
    bodyIndent = options.bodyIndent;
  }
  if (options && Number.isInteger(options.maxVarsPerLine) && options.maxVarsPerLine > 0xFFFFFFFF) {
    recordFallback('ida_layout_full:max_vars_range');
    return undefined;
  }
  const maxVarsPerLine = (options && Number.isInteger(options.maxVarsPerLine) && options.maxVarsPerLine >= 1)
    ? options.maxVarsPerLine
    : 4;
  const elideBraces = Boolean(options && options.elideBraces);
  if (elideBraces) optFlags |= HEX_LAYOUT_OPT_ELIDE_BRACES;
  const foldDeclInit = (options && options.foldDeclInit !== undefined) ? Boolean(options.foldDeclInit) : elideBraces;
  if (foldDeclInit) optFlags |= HEX_LAYOUT_OPT_FOLD_DECL_INIT;
  const sortDecls = (options && options.sortDecls !== undefined) ? Boolean(options.sortDecls) : elideBraces;
  if (sortDecls) optFlags |= HEX_LAYOUT_OPT_SORT_DECLS;
  const groupInitDecls = (options && options.groupInitDecls !== undefined) ? Boolean(options.groupInitDecls) : elideBraces;
  if (groupInitDecls) optFlags |= HEX_LAYOUT_OPT_GROUP_INIT_DECLS;
  const alignComments = !(options && options.alignComments === false);
  if (alignComments) optFlags |= HEX_LAYOUT_OPT_ALIGN_COMMENTS;

  try {
    ex.hex_engine_scratch_reset();
    const pText = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const pRecs = ex.hex_engine_scratch_alloc(recCount * IN_REC_SIZE) >>> 0;
    const pLits = litCount > 0 ? (ex.hex_engine_scratch_alloc(litCount * 4) >>> 0) : 0;
    const pOutRecs = ex.hex_engine_scratch_alloc(outRecsCap * OUT_REC_SIZE) >>> 0;
    const pOutStr = ex.hex_engine_scratch_alloc(outStrCap) >>> 0;
    const pOutRecCount = ex.hex_engine_scratch_alloc(4) >>> 0;
    const pOutStrLen = ex.hex_engine_scratch_alloc(4) >>> 0;
    const pArgs = ex.hex_engine_scratch_alloc(ARGS_SIZE) >>> 0;

    if (!pRecs || !pOutRecs || !pOutStr || !pOutRecCount || !pOutStrLen || !pArgs ||
        (textLen > 0 && !pText) || (litCount > 0 && !pLits)) {
      recordFallback('ida_layout_full:scratch_alloc');
      return undefined;
    }

    const memU8 = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);

    let off = 0;
    for (let i = 0; i < recCount; i++) {
      const r = recs[i];
      const cb = codeBytesArr[i];
      const mb = cmtBytesArr[i];
      const codeOff = off;
      if (cb.length > 0) {
        memU8.set(cb, pText + off);
        off += cb.length;
      }
      const cmtOff = off;
      if (mb.length > 0) {
        memU8.set(mb, pText + off);
        off += mb.length;
      }

      const base = pRecs + i * IN_REC_SIZE;
      dv.setUint32(base + 0x00, codeOff, true);
      dv.setUint32(base + 0x04, cb.length, true);
      dv.setUint32(base + 0x08, cmtOff, true);
      dv.setUint32(base + 0x0C, mb.length, true);
      const rInd = Number.isInteger(r.indent) ? r.indent : 0;
      if (rInd < -0x80000000 || rInd > 0x7FFFFFFF) {
        recordFallback('ida_layout_full:indent_range');
        return undefined;
      }
      dv.setInt32(base + 0x10, rInd, true);
      dv.setUint32(base + 0x14, litStarts[i], true);
      dv.setUint16(base + 0x18, litCounts[i], true);
      dv.setUint8(base + 0x1A, encodeKind(r.kind));
      let flags = 0;
      if (r.blank) flags |= HEX_LAYOUT_IN_BLANK;
      if (r.removed) flags |= HEX_LAYOUT_IN_REMOVED;
      dv.setUint8(base + 0x1B, flags);
    }

    for (let k = 0; k < litCount; k++) {
      dv.setUint32(pLits + k * 4, litLensList[k] >>> 0, true);
    }

    dv.setUint32(pArgs + 0x00, pText, true);
    dv.setUint32(pArgs + 0x04, textLen, true);
    dv.setUint32(pArgs + 0x08, pRecs, true);
    dv.setUint32(pArgs + 0x0C, recCount, true);
    dv.setUint32(pArgs + 0x10, pLits, true);
    dv.setUint32(pArgs + 0x14, litCount, true);
    dv.setInt32(pArgs + 0x18, bodyIndent, true);
    dv.setUint32(pArgs + 0x1C, maxVarsPerLine, true);
    dv.setUint32(pArgs + 0x20, optFlags >>> 0, true);
    dv.setUint32(pArgs + 0x24, pOutRecs, true);
    dv.setUint32(pArgs + 0x28, outRecsCap, true);
    dv.setUint32(pArgs + 0x2C, pOutStr, true);
    dv.setUint32(pArgs + 0x30, outStrCap, true);
    dv.setUint32(pArgs + 0x34, pOutRecCount, true);
    dv.setUint32(pArgs + 0x38, pOutStrLen, true);

    const rc = ex.hex_layout_polish(pArgs);
    if (rc < 0) {
      recordFallback(`ida_layout_full:rc_${rc}`);
      return undefined;
    }
    if (rc === 0) {
      recordWasmCall('ida_layout_full');
      return null;
    }

    // Re-fetch memory buffer after WASM call (guard against memory.grow)
    const outBuf = ex.memory.buffer;
    const outDv = new DataView(outBuf);
    const outU8 = new Uint8Array(outBuf);

    const outRecCount = outDv.getUint32(pOutRecCount, true);
    const outStrLen = outDv.getUint32(pOutStrLen, true);
    if (outRecCount > outRecsCap || outStrLen > outStrCap) {
      recordFallback('ida_layout_full:bounds');
      return undefined;
    }

    // Post-validate all output records before allocating/recording telemetry
    for (let i = 0; i < outRecCount; i++) {
      const base = pOutRecs + i * OUT_REC_SIZE;
      const srcIdx = outDv.getInt32(base + 0x00, true);
      const litsSrcIdx = outDv.getInt32(base + 0x04, true);
      const codeOff = outDv.getUint32(base + 0x0C, true);
      const codeLen = outDv.getUint32(base + 0x10, true);
      const cmtOff = outDv.getUint32(base + 0x14, true);
      const cmtLen = outDv.getUint32(base + 0x18, true);
      const flags = outDv.getUint8(base + 0x1C);
      if (srcIdx < -1 || srcIdx >= recCount) {
        recordFallback('ida_layout_full:src_idx');
        return undefined;
      }
      if (litsSrcIdx < -1 || litsSrcIdx >= recCount) {
        recordFallback('ida_layout_full:lits_src_idx');
        return undefined;
      }
      if ((flags & HEX_LAYOUT_OUT_KEEP_CODE) === 0 && codeLen > 0) {
        if (codeOff > outStrLen || codeLen > outStrLen - codeOff) {
          recordFallback('ida_layout_full:code_bounds');
          return undefined;
        }
      }
      if ((flags & HEX_LAYOUT_OUT_KEEP_CMT) === 0 && cmtLen > 0) {
        if (cmtOff > outStrLen || cmtLen > outStrLen - cmtOff) {
          recordFallback('ida_layout_full:cmt_bounds');
          return undefined;
        }
      }
    }

    const result = new Array(outRecCount);
    for (let i = 0; i < outRecCount; i++) {
      const base = pOutRecs + i * OUT_REC_SIZE;
      const srcIdx = outDv.getInt32(base + 0x00, true);
      const litsSrcIdx = outDv.getInt32(base + 0x04, true);
      const indent = outDv.getInt32(base + 0x08, true);
      const codeOff = outDv.getUint32(base + 0x0C, true);
      const codeLen = outDv.getUint32(base + 0x10, true);
      const cmtOff = outDv.getUint32(base + 0x14, true);
      const cmtLen = outDv.getUint32(base + 0x18, true);
      const flags = outDv.getUint8(base + 0x1C);

      if (srcIdx < 0) {
        result[i] = {
          src: null,
          indent,
          code: '',
          lits: [],
          cmt: '',
          kind: 'blank',
          blank: true,
        };
        continue;
      }

      const orig = recs[srcIdx];
      let code;
      if ((flags & HEX_LAYOUT_OUT_KEEP_CODE) !== 0) {
        code = typeof orig.code === 'string' ? orig.code : '';
      } else {
        code = codeLen > 0 ? decoder.decode(outU8.subarray(pOutStr + codeOff, pOutStr + codeOff + codeLen)) : '';
      }

      let cmt;
      if ((flags & HEX_LAYOUT_OUT_KEEP_CMT) !== 0) {
        cmt = typeof orig.cmt === 'string' ? orig.cmt : '';
      } else {
        cmt = cmtLen > 0 ? decoder.decode(outU8.subarray(pOutStr + cmtOff, pOutStr + cmtOff + cmtLen)) : '';
      }

      const litsSource = litsSrcIdx >= 0 ? recs[litsSrcIdx] : orig;
      const lits = Array.isArray(litsSource.lits) && litsSource.lits.length > 0
        ? litsSource.lits.slice()
        : EMPTY_LITS;

      const nextRec = {
        ...orig,
        // REG-LINE-MAP-OPERANDS: the engine names another record only when it
        // merged that assignment into this declaration (foldedDeclSource in
        // ida-style-lines.js; this adapter imports from ../core/ only).
        src: litsSource !== orig && litsSource.src && typeof litsSource.src === 'object'
          ? { ...litsSource.src, kind: orig.src?.kind ?? 'decl' } : orig.src,
        indent,
        code,
        cmt,
        lits,
        blank: (flags & HEX_LAYOUT_OUT_BLANK) !== 0,
      };
      if ((flags & HEX_LAYOUT_OUT_SET_KIND_DECL) !== 0 && nextRec.kind == null) {
        nextRec.kind = 'decl';
      }
      result[i] = nextRec;
    }

    recordWasmCall('ida_layout_full');
    return result;
  } catch (err) {
    recordBridgeFailure(ex, 'ida_layout_full:exception', err);
    return undefined;
  } finally {
    resetScratchSafe(ex, 'ida_layout_full');
  }
}
