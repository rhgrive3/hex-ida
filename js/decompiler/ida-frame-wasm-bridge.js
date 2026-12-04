// Phase 12 + Prompt 3: 1-shot WASM bridge for full `ida-frame.js` (`dropStackProtector` & `promoteStackSlots`).
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

const HEX_FRAME_IN_BLANK   = 1 << 0;
const HEX_FRAME_IN_REMOVED = 1 << 1;
const HEX_FRAME_IN_IS_DECL = 1 << 2;

const HEX_FRAME_ACT_KEEP   = 0;
const HEX_FRAME_ACT_DROP   = 1;
const HEX_FRAME_ACT_DEDENT = 2;

const HEX_FRAME_EF_CODE    = 1 << 0;
const HEX_FRAME_EF_REMOVED = 1 << 1;
const HEX_FRAME_EF_OMIT    = 1 << 2;

const HEX_FRAME_DECL_HAS_SLOT = 1 << 0;

// Prompt 3 ABI extensions (cpp/include/hex_ida_frame.hpp)
const HEX_FRAME_OPT_REEXECUTABLE = 1 << 0;

const HEX_FRAME_DWARF_BASE_CFA     = 0;
const HEX_FRAME_DWARF_BASE_SP_POST = 1;
const HEX_FRAME_DWARF_BASE_FP      = 2;

const HEX_FRAME_DWARF_IS_ARRAY     = 1 << 0;
const HEX_FRAME_DWARF_IS_STRUCT    = 1 << 1;
const HEX_FRAME_DWARF_IS_SIGNED    = 1 << 2;
const HEX_FRAME_DWARF_IS_PTR       = 1 << 3;

const IN_REC_SIZE       = 12;
const DROP_ARGS_SIZE    = 24;
const EDIT_SIZE         = 16;
const DECL_SIZE         = 24;
const DWARF_VAR_SIZE    = 32;
const PROMOTE_ARGS_SIZE = 84;
const SCRATCH_BUDGET    = 1_300_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWasmExports(opts, fnName, tag) {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback(`${tag}:wasm_disabled`);
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback(`${tag}:wasm_unavailable`);
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex[fnName] !== 'function' || !ex.memory ||
      typeof ex.hex_engine_scratch_alloc !== 'function' ||
      typeof ex.hex_engine_scratch_reset !== 'function') {
    recordFallback(`${tag}:wasm_unavailable`);
    return null;
  }
  return ex;
}

/**
 * Normalize and pre-encode `opts.dwarfStackVars` into POD records + UTF-8 string pool
 * matching `HexFrameDwarfVar` (32B, align 4).
 */
function encodeDwarfStackVars(rawVars) {
  if (!Array.isArray(rawVars) || rawVars.length === 0) {
    return { entries: [], strLen: 0 };
  }
  const entries = [];
  let strLen = 0;
  for (let i = 0; i < rawVars.length; i++) {
    const v = rawVars[i];
    if (!v || typeof v !== 'object') continue;
    const offset = Number(v.offset);
    const byteSize = Number(v.byteSize);
    if (!Number.isFinite(offset) || !Number.isFinite(byteSize) || byteSize <= 0 || byteSize > 65536) {
      continue;
    }
    const rawElem = Number(v.elemSize);
    const elemSize = Number.isFinite(rawElem) && rawElem > 0 && rawElem <= byteSize ? rawElem : byteSize;

    const baseStr = typeof v.base === 'string' ? v.base : '';
    let baseKind = HEX_FRAME_DWARF_BASE_CFA;
    if (v.baseKind === HEX_FRAME_DWARF_BASE_SP_POST || baseStr === 'sp_post') {
      baseKind = HEX_FRAME_DWARF_BASE_SP_POST;
    } else if (v.baseKind === HEX_FRAME_DWARF_BASE_FP || baseStr === 'fp') {
      baseKind = HEX_FRAME_DWARF_BASE_FP;
    }

    let flags = 0;
    const kind = typeof v.kind === 'string' ? v.kind : '';
    if (kind === 'array' || Boolean(v.isArray) || (Array.isArray(v.dims) && v.dims.length > 0)) flags |= HEX_FRAME_DWARF_IS_ARRAY;
    if (kind === 'struct' || Boolean(v.isStruct) || Boolean(v.structName)) flags |= HEX_FRAME_DWARF_IS_STRUCT;
    if (v.isSigned === true) flags |= HEX_FRAME_DWARF_IS_SIGNED;
    if (kind === 'pointer' || Boolean(v.isPtr)) flags |= HEX_FRAME_DWARF_IS_PTR;

    const nameStr = typeof v.name === 'string' ? v.name : '';
    const typeStr = typeof v.cType === 'string' && v.cType
      ? v.cType
      : (typeof v.type === 'string' ? v.type : '');
    const nameBytes = nameStr.length > 0 ? textEncoder.encode(nameStr) : null;
    const typeBytes = typeStr.length > 0 ? textEncoder.encode(typeStr) : null;
    const nameOff = strLen;
    const nameLen = nameBytes ? nameBytes.length : 0;
    strLen += nameLen;
    const typeOff = strLen;
    const typeLen = typeBytes ? typeBytes.length : 0;
    strLen += typeLen;

    if (!Number.isInteger(offset) || offset < -0x80000000 || offset > 0x7FFFFFFF ||
        !Number.isInteger(byteSize) || byteSize < 0 || byteSize > 0xFFFFFFFF ||
        !Number.isInteger(elemSize) || elemSize < 0 || elemSize > 0xFFFFFFFF) {
      return null;
    }
    entries.push({
      offset,
      byteSize,
      elemSize,
      nameOff,
      nameLen,
      nameBytes,
      typeOff,
      typeLen,
      typeBytes,
      baseKind,
      flags,
    });
  }
  return { entries, strLen };
}

/**
 * 1-shot WASM execution of `dropStackProtector(body)`.
 * Returns:
 *   - new array on modification
 *   - `null` on no-op
 *   - `undefined` when WASM is disabled/unavailable/OOM -> caller falls back to JS
 */
export function dropStackProtectorWasm(body, opts = null) {
  const ex = getWasmExports(opts, 'hex_frame_drop_protector', 'ida_frame_drop_full');
  if (!ex) return undefined;
  if (!Array.isArray(body) || body.length === 0) return null;

  const n = body.length;
  const codeBytes = new Array(n);
  let textLen = 0;
  for (let i = 0; i < n; i++) {
    const r = body[i];
    if (!r || r.blank || r.removed) {
      codeBytes[i] = null;
      continue;
    }
    const ind = r.indent ?? 0;
    if (ind < 0 || ind > 0xFFFF) {
      recordFallback('ida_frame_drop_full:indent_range');
      return undefined;
    }
    const b = textEncoder.encode(String(r.code ?? ''));
    codeBytes[i] = b;
    textLen += b.length;
  }

  const fixedNeed = DROP_ARGS_SIZE + 16 + textLen + n * IN_REC_SIZE + n + 256;
  if (fixedNeed >= SCRATCH_BUDGET) {
    recordFallback('ida_frame_drop_full:scratch_budget');
    return undefined;
  }

  ex.hex_engine_scratch_reset();
  try {
    const argsPtr = ex.hex_engine_scratch_alloc(DROP_ARGS_SIZE) >>> 0;
    const textPtr = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const recsPtr = ex.hex_engine_scratch_alloc(n * IN_REC_SIZE) >>> 0;
    const outActPtr = ex.hex_engine_scratch_alloc(n) >>> 0;
    if (!argsPtr || (textLen > 0 && !textPtr) || !recsPtr || !outActPtr) {
      recordFallback('ida_frame_drop_full:scratch_oom');
      return undefined;
    }

    const mem = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);

    let off = 0;
    for (let i = 0; i < n; i++) {
      const r = body[i];
      const base = recsPtr + i * IN_REC_SIZE;
      const b = codeBytes[i];
      let flags = 0;
      if (!r || r.blank) flags |= HEX_FRAME_IN_BLANK;
      if (r && r.removed) flags |= HEX_FRAME_IN_REMOVED;
      if (r && r.kind === 'decl') flags |= HEX_FRAME_IN_IS_DECL;
      if (b && b.length > 0) {
        mem.set(b, textPtr + off);
        dv.setUint32(base + 0, off, true);
        dv.setUint32(base + 4, b.length, true);
        off += b.length;
      } else {
        dv.setUint32(base + 0, off, true);
        dv.setUint32(base + 4, 0, true);
      }
      dv.setUint16(base + 8, (r && r.indent) ? (r.indent & 0xFFFF) : 0, true);
      dv.setUint8(base + 10, flags);
      dv.setUint8(base + 11, 0);
    }

    dv.setUint32(argsPtr + 0x00, textPtr, true);
    dv.setUint32(argsPtr + 0x04, textLen, true);
    dv.setUint32(argsPtr + 0x08, recsPtr, true);
    dv.setUint32(argsPtr + 0x0C, n, true);
    dv.setUint32(argsPtr + 0x10, outActPtr, true);
    dv.setUint32(argsPtr + 0x14, n, true);

    const rc = ex.hex_frame_drop_protector(argsPtr) | 0;
    if (rc < 0) {
      recordFallback(`ida_frame_drop_full:rc_${rc}`);
      return undefined;
    }
    if (rc === 0) {
      recordWasmCall('ida_frame_drop_full');
      return null;
    }

    const memAfter = new Uint8Array(ex.memory.buffer);
    for (let i = 0; i < n; i++) {
      const act = memAfter[outActPtr + i];
      if (act > HEX_FRAME_ACT_DEDENT) {
        recordFallback('ida_frame_drop_full:invalid_action');
        return undefined;
      }
    }

    const out = [];
    for (let i = 0; i < n; i++) {
      const act = memAfter[outActPtr + i];
      if (act === HEX_FRAME_ACT_DROP) continue;
      const r = body[i];
      if (act === HEX_FRAME_ACT_DEDENT) {
        out.push({ ...r, indent: Math.max(0, r.indent - 1) });
      } else {
        out.push(r);
      }
    }
    recordWasmCall('ida_frame_drop_full');
    return out;
  } catch (err) {
    recordFallback(`ida_frame_drop_full:exception_${err?.name || 'error'}`);
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

/**
 * 1-shot WASM execution of `promoteStackSlots(body, bodyIndent, opts)`.
 * Packs the 84-byte `HexFramePromoteArgs` (including optional 32-byte `HexFrameDwarfVar[]`
 * and `opt_flags`).
 * Returns:
 *   - new array on promotion (with matching in-place edits to `body` records)
 *   - `null` on no-op / clean bail (zero mutations to `body`)
 *   - `undefined` when WASM is disabled/unavailable/OOM -> caller falls back to JS
 */
export function promoteStackSlotsWasm(body, bodyIndent = 0, opts = null) {
  const ex = getWasmExports(opts, 'hex_frame_promote', 'ida_frame_promote_full');
  if (!ex) return undefined;
  if (!Array.isArray(body) || body.length === 0) return null;
  if (bodyIndent < 0 || bodyIndent > 0xFFFF) {
    recordFallback('ida_frame_promote_full:indent_range');
    return undefined;
  }

  const n = body.length;
  const codeBytes = new Array(n);
  let textLen = 0;
  for (let i = 0; i < n; i++) {
    const r = body[i];
    if (r && !r.blank && !r.removed) {
      const ind = r.indent ?? 0;
      if (ind < 0 || ind > 0xFFFF) {
        recordFallback('ida_frame_promote_full:indent_range');
        return undefined;
      }
    }
    // Encode code even for blank/removed records so `used` identifier scan matches JS 100%
    const s = r && r.code != null ? String(r.code) : '';
    if (s.length > 0) {
      const b = textEncoder.encode(s);
      codeBytes[i] = b;
      textLen += b.length;
    } else {
      codeBytes[i] = null;
    }
  }

  const rawDwarfVars = opts?.dwarfStackVars ?? opts?.functionDwarfTypes?.stackVars ?? null;
  const { entries: dwarfEntries, strLen: dwarfStrLen } = encodeDwarfStackVars(rawDwarfVars);
  const dwarfCount = dwarfEntries.length;
  const optFlags = opts?.reexecutable ? HEX_FRAME_OPT_REEXECUTABLE : 0;

  const outEditsCap = Math.max(n + 16, 64);
  const outDeclsCap = Math.max(n + dwarfCount + 32, 96);
  const fixedNeed = PROMOTE_ARGS_SIZE + 32 + textLen + n * IN_REC_SIZE +
                    dwarfStrLen + dwarfCount * DWARF_VAR_SIZE +
                    outEditsCap * EDIT_SIZE + outDeclsCap * DECL_SIZE + 20 + 512;
  if (fixedNeed >= SCRATCH_BUDGET) {
    recordFallback('ida_frame_promote_full:scratch_budget');
    return undefined;
  }
  const outStrCap = Math.min(SCRATCH_BUDGET - fixedNeed, Math.max(textLen * 3 + 16384, 65536));

  ex.hex_engine_scratch_reset();
  try {
    const argsPtr = ex.hex_engine_scratch_alloc(PROMOTE_ARGS_SIZE) >>> 0;
    const textPtr = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const recsPtr = ex.hex_engine_scratch_alloc(n * IN_REC_SIZE) >>> 0;
    const dwarfStrPtr = dwarfStrLen > 0 ? (ex.hex_engine_scratch_alloc(dwarfStrLen) >>> 0) : 0;
    const dwarfVarsPtr = dwarfCount > 0 ? (ex.hex_engine_scratch_alloc(dwarfCount * DWARF_VAR_SIZE) >>> 0) : 0;
    const outEditsPtr = ex.hex_engine_scratch_alloc(outEditsCap * EDIT_SIZE) >>> 0;
    const outDeclsPtr = ex.hex_engine_scratch_alloc(outDeclsCap * DECL_SIZE) >>> 0;
    const outStrPtr = ex.hex_engine_scratch_alloc(outStrCap) >>> 0;
    const scalarsPtr = ex.hex_engine_scratch_alloc(20) >>> 0;
    if (!argsPtr || (textLen > 0 && !textPtr) || !recsPtr ||
        (dwarfStrLen > 0 && !dwarfStrPtr) || (dwarfCount > 0 && !dwarfVarsPtr) ||
        !outEditsPtr || !outDeclsPtr || !outStrPtr || !scalarsPtr) {
      recordFallback('ida_frame_promote_full:scratch_oom');
      return undefined;
    }

    const mem = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);

    let off = 0;
    for (let i = 0; i < n; i++) {
      const r = body[i];
      const base = recsPtr + i * IN_REC_SIZE;
      const b = codeBytes[i];
      let flags = 0;
      if (!r || r.blank) flags |= HEX_FRAME_IN_BLANK;
      if (r && r.removed) flags |= HEX_FRAME_IN_REMOVED;
      if (r && r.kind === 'decl') flags |= HEX_FRAME_IN_IS_DECL;
      if (b && b.length > 0) {
        mem.set(b, textPtr + off);
        dv.setUint32(base + 0, off, true);
        dv.setUint32(base + 4, b.length, true);
        off += b.length;
      } else {
        dv.setUint32(base + 0, off, true);
        dv.setUint32(base + 4, 0, true);
      }
      dv.setUint16(base + 8, (r && r.indent) ? (r.indent & 0xFFFF) : 0, true);
      dv.setUint8(base + 10, flags);
      dv.setUint8(base + 11, 0);
    }

    // Pack optional HexFrameDwarfVar[dwarfCount] (32B each) + dwarf_str_buf
    for (let i = 0; i < dwarfCount; i++) {
      const e = dwarfEntries[i];
      if (e.nameBytes) mem.set(e.nameBytes, dwarfStrPtr + e.nameOff);
      if (e.typeBytes) mem.set(e.typeBytes, dwarfStrPtr + e.typeOff);
      const base = dwarfVarsPtr + i * DWARF_VAR_SIZE;
      dv.setInt32(base + 0x00, e.offset, true);
      dv.setUint32(base + 0x04, e.byteSize, true);
      dv.setUint32(base + 0x08, e.elemSize, true);
      dv.setUint32(base + 0x0C, e.nameOff, true);
      dv.setUint32(base + 0x10, e.nameLen, true);
      dv.setUint32(base + 0x14, e.typeOff, true);
      dv.setUint32(base + 0x18, e.typeLen, true);
      dv.setUint8(base + 0x1C, e.baseKind);
      dv.setUint8(base + 0x1D, e.flags);
      dv.setUint8(base + 0x1E, 0);
      dv.setUint8(base + 0x1F, 0);
    }

    const outEditCountPtr = scalarsPtr + 0;
    const outDeclCountPtr = scalarsPtr + 4;
    const outStrLenPtr    = scalarsPtr + 8;
    const outSpAtPtr      = scalarsPtr + 12;
    const outSpLeftPtr    = scalarsPtr + 16;

    // Pack HexFramePromoteArgs (84B)
    dv.setUint32(argsPtr + 0x00, textPtr, true);
    dv.setUint32(argsPtr + 0x04, textLen, true);
    dv.setUint32(argsPtr + 0x08, recsPtr, true);
    dv.setUint32(argsPtr + 0x0C, n, true);
    dv.setUint32(argsPtr + 0x10, bodyIndent >>> 0, true);
    dv.setUint32(argsPtr + 0x14, outEditsPtr, true);
    dv.setUint32(argsPtr + 0x18, outEditsCap, true);
    dv.setUint32(argsPtr + 0x1C, outDeclsPtr, true);
    dv.setUint32(argsPtr + 0x20, outDeclsCap, true);
    dv.setUint32(argsPtr + 0x24, outStrPtr, true);
    dv.setUint32(argsPtr + 0x28, outStrCap, true);
    dv.setUint32(argsPtr + 0x2C, outEditCountPtr, true);
    dv.setUint32(argsPtr + 0x30, outDeclCountPtr, true);
    dv.setUint32(argsPtr + 0x34, outStrLenPtr, true);
    dv.setUint32(argsPtr + 0x38, outSpAtPtr, true);
    dv.setUint32(argsPtr + 0x3C, outSpLeftPtr, true);
    dv.setUint32(argsPtr + 0x40, dwarfStrPtr, true);
    dv.setUint32(argsPtr + 0x44, dwarfStrLen >>> 0, true);
    dv.setUint32(argsPtr + 0x48, dwarfVarsPtr, true);
    dv.setUint32(argsPtr + 0x4C, dwarfCount >>> 0, true);
    dv.setUint32(argsPtr + 0x50, optFlags >>> 0, true);

    const rc = ex.hex_frame_promote(argsPtr) | 0;
    if (rc < 0) {
      recordFallback(`ida_frame_promote_full:rc_${rc}`);
      return undefined;
    }
    if (rc === 0) {
      recordWasmCall('ida_frame_promote_full');
      return null;
    }

    const memAfter = new Uint8Array(ex.memory.buffer);
    const dvAfter = new DataView(ex.memory.buffer);
    const editCount = dvAfter.getUint32(outEditCountPtr, true);
    const declCount = dvAfter.getUint32(outDeclCountPtr, true);
    const strLen    = dvAfter.getUint32(outStrLenPtr, true);
    const spAt      = dvAfter.getUint32(outSpAtPtr, true);
    const spLeft    = dvAfter.getUint32(outSpLeftPtr, true);

    if (editCount > outEditsCap || declCount > outDeclsCap || strLen > outStrCap ||
        spAt >= n || spLeft > 1) {
      recordFallback('ida_frame_promote_full:corrupt_counts');
      return undefined;
    }

    const decodedEdits = new Array(editCount);
    for (let i = 0; i < editCount; i++) {
      const base = outEditsPtr + i * EDIT_SIZE;
      const recIdx = dvAfter.getUint32(base + 0x00, true);
      const sOff   = dvAfter.getUint32(base + 0x04, true);
      const sLen   = dvAfter.getUint32(base + 0x08, true);
      const eFlags = dvAfter.getUint8(base + 0x0C);
      if (recIdx >= n) {
        recordFallback('ida_frame_promote_full:corrupt_edit_idx');
        return undefined;
      }
      let newCode = null;
      if (eFlags & HEX_FRAME_EF_CODE) {
        if (sOff > strLen || sLen > strLen - sOff) {
          recordFallback('ida_frame_promote_full:corrupt_edit_str');
          return undefined;
        }
        newCode = textDecoder.decode(memAfter.subarray(outStrPtr + sOff, outStrPtr + sOff + sLen));
      }
      decodedEdits[i] = { recIdx, eFlags, newCode };
    }

    const ref = body[spAt];
    const decls = new Array(declCount);
    for (let i = 0; i < declCount; i++) {
      const base = outDeclsPtr + i * DECL_SIZE;
      const cOff      = dvAfter.getUint32(base + 0x00, true);
      const cLen      = dvAfter.getUint32(base + 0x04, true);
      const cmOff     = dvAfter.getUint32(base + 0x08, true);
      const cmLen     = dvAfter.getUint32(base + 0x0C, true);
      const frameSlot = dvAfter.getInt32(base + 0x10, true);
      const dFlags    = dvAfter.getUint8(base + 0x14);
      if (cOff > strLen || cLen > strLen - cOff || cmOff > strLen || cmLen > strLen - cmOff) {
        recordFallback('ida_frame_promote_full:corrupt_decl_str');
        return undefined;
      }
      const codeStr = textDecoder.decode(memAfter.subarray(outStrPtr + cOff, outStrPtr + cOff + cLen));
      const cmtStr = cmLen > 0
        ? textDecoder.decode(memAfter.subarray(outStrPtr + cmOff, outStrPtr + cmOff + cmLen))
        : '';
      const dObj = {
        ...ref,
        code: codeStr,
        lits: [],
        cmt: cmtStr,
        kind: 'decl',
        indent: bodyIndent,
        blank: false,
      };
      if (dFlags & HEX_FRAME_DECL_HAS_SLOT) dObj.frameSlot = frameSlot;
      decls[i] = dObj;
    }

    // All outputs validated -> apply edits & build final body array
    const omitSet = new Set();
    for (let i = 0; i < editCount; i++) {
      const ed = decodedEdits[i];
      if (ed.eFlags & HEX_FRAME_EF_CODE) body[ed.recIdx].code = ed.newCode;
      if (ed.eFlags & HEX_FRAME_EF_REMOVED) body[ed.recIdx].removed = true;
      if (ed.eFlags & HEX_FRAME_EF_OMIT) omitSet.add(ed.recIdx);
    }

    const out = [];
    for (let i = 0; i < n; i++) {
      const r = body[i];
      if (i === spAt) {
        if (spLeft) out.push(r);
        for (let d = 0; d < declCount; d++) out.push(decls[d]);
        continue;
      }
      if (r.removed || omitSet.has(i)) continue;
      out.push(r);
    }
    recordWasmCall('ida_frame_promote_full');
    return out;
  } catch (err) {
    recordFallback(`ida_frame_promote_full:exception_${err?.name || 'error'}`);
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}
