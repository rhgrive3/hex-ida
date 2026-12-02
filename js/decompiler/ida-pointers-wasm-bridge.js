// Phase 13: 1-shot WASM bridge for full `ida-pointers.js` (`rewritePointers`).
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

const HEX_PTR_IN_BLANK   = 1 << 0;
const HEX_PTR_IN_REMOVED = 1 << 1;
const HEX_PTR_IN_IS_SIG  = 1 << 2;

const HEX_PTR_OPT_FALLBACK_STRUCT = 1 << 0;
const HEX_PTR_OPT_REEXECUTABLE    = 1 << 1;
const HEX_PTR_OPT_INFER_STRUCTS   = 1 << 2;

const IN_REC_SIZE     = 16;
const SPAN_SIZE       = 8;
const GLOBAL_STR_SIZE = 16;
const EDIT_SIZE       = 12;
const ARGS_SIZE       = 80;
const TYPEDEF_CAP     = 16384;
const SCRATCH_BUDGET  = 1_300_000;
const U64_MAX         = 0xFFFFFFFFFFFFFFFFn;

const GLOBAL_REF_RE = /&global_([0-9A-Fa-f]+)\b/g;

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
 * 1-shot WASM execution of `rewritePointers(recs, options)`.
 * Strict non-destructive contract: NEVER mutates input `recs` or its element objects.
 * Returns:
 *   - new record array when modified (with optional `_inferredTypedefs` string property)
 *   - `null` when unchanged or unrecognised function shape
 *   - `undefined` when WASM is disabled/unavailable/OOM -> caller falls back to JS
 */
export function rewritePointersWasm(recs, options = null) {
  const ex = getWasmExports(options, 'hex_pointers_rewrite', 'ida_pointers_full');
  if (!ex) return undefined;
  if (!Array.isArray(recs) || recs.length === 0) return null;

  const n = recs.length;
  const codeBytes = new Array(n);
  const litSpans = []; // { bytes }
  const recLitMeta = new Array(n); // { start, count }
  let textLen = 0;
  let litTextLen = 0;

  const stringAt = options && typeof options.stringAt === 'function' ? options.stringAt : null;
  const globalSeen = stringAt ? new Set() : null;
  const globalEntries = []; // { addr: BigInt, bytes: Uint8Array }

  for (let i = 0; i < n; i++) {
    const r = recs[i];
    if (!r || r.blank || r.removed) {
      codeBytes[i] = null;
      recLitMeta[i] = { start: 0, count: 0 };
      continue;
    }
    const codeStr = String(r.code ?? '');
    if (codeStr.length > 0) {
      const b = textEncoder.encode(codeStr);
      codeBytes[i] = b;
      textLen += b.length;
    } else {
      codeBytes[i] = null;
    }

    if (Array.isArray(r.lits) && r.lits.length > 0) {
      if (r.lits.length > 0xFFFF) {
        recordFallback('ida_pointers_full:lit_count_range');
        return undefined;
      }
      const start = litSpans.length;
      for (let j = 0; j < r.lits.length; j++) {
        const s = typeof r.lits[j] === 'string' ? r.lits[j] : '';
        const lb = s.length > 0 ? textEncoder.encode(s) : null;
        litSpans.push(lb);
        if (lb) litTextLen += lb.length;
      }
      recLitMeta[i] = { start, count: r.lits.length };
    } else {
      recLitMeta[i] = { start: 0, count: 0 };
    }

    if (stringAt && (codeStr.includes('global_') || codeStr.includes('0x') || codeStr.includes('0X'))) {
      const addrRe = /&?\s*global_([0-9A-Fa-f]+)\b|\b0[xX]([0-9A-Fa-f]{3,16})[uUlL]*\b/g;
      let m;
      while ((m = addrRe.exec(codeStr)) !== null) {
        const hexStr = m[1] || m[2];
        let addr;
        try {
          addr = BigInt(`0x${hexStr}`);
        } catch {
          continue;
        }
        if (addr > U64_MAX) {
          if (m[1]) {
            recordFallback('ida_pointers_full:global_addr_range');
            return undefined;
          }
          continue;
        }
        if (globalSeen.has(addr)) continue;
        globalSeen.add(addr);
        let resolved = null;
        try {
          resolved = stringAt(addr);
        } catch {
          resolved = null;
        }
        if (typeof resolved === 'string') {
          const jb = textEncoder.encode(JSON.stringify(resolved));
          globalEntries.push({ addr, bytes: jb });
          litTextLen += jb.length;
        }
      }
    }
  }

  const litCount = litSpans.length;
  const globalCount = globalEntries.length;
  const outEditsCap = Math.max(n + 8, 64);
  const inferStructs = options?.inferStructs === true;
  const outTypedefCap = inferStructs ? TYPEDEF_CAP : 0;

  const fixedNeed = ARGS_SIZE + 64 + textLen + n * IN_REC_SIZE +
                    litTextLen + litCount * SPAN_SIZE +
                    (globalCount > 0 ? globalCount * GLOBAL_STR_SIZE + 8 : 0) +
                    outEditsCap * EDIT_SIZE + outTypedefCap + 24 + 512;
  if (fixedNeed >= SCRATCH_BUDGET) {
    recordFallback('ida_pointers_full:scratch_budget');
    return undefined;
  }
  const outStrCap = Math.min(SCRATCH_BUDGET - fixedNeed, Math.max(textLen * 3 + 16384, 65536));

  ex.hex_engine_scratch_reset();
  try {
    const argsPtr = ex.hex_engine_scratch_alloc(ARGS_SIZE) >>> 0;
    const textPtr = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const recsPtr = ex.hex_engine_scratch_alloc(n * IN_REC_SIZE) >>> 0;
    const litTextPtr = litTextLen > 0 ? (ex.hex_engine_scratch_alloc(litTextLen) >>> 0) : 0;
    const litsPtr = litCount > 0 ? (ex.hex_engine_scratch_alloc(litCount * SPAN_SIZE) >>> 0) : 0;
    let globPtr = 0;
    if (globalCount > 0) {
      const rawGlob = ex.hex_engine_scratch_alloc(globalCount * GLOBAL_STR_SIZE + 8) >>> 0;
      if (!rawGlob) {
        recordFallback('ida_pointers_full:scratch_oom');
        return undefined;
      }
      globPtr = ((rawGlob + 7) & ~7) >>> 0;
    }
    const outEditsPtr = ex.hex_engine_scratch_alloc(outEditsCap * EDIT_SIZE) >>> 0;
    const outStrPtr = ex.hex_engine_scratch_alloc(outStrCap) >>> 0;
    const outTypedefPtr = outTypedefCap > 0 ? (ex.hex_engine_scratch_alloc(outTypedefCap) >>> 0) : 0;
    const scalarsPtr = ex.hex_engine_scratch_alloc(12) >>> 0;

    if (!argsPtr || (textLen > 0 && !textPtr) || !recsPtr ||
        (litTextLen > 0 && !litTextPtr) || (litCount > 0 && !litsPtr) ||
        !outEditsPtr || !outStrPtr || (outTypedefCap > 0 && !outTypedefPtr) || !scalarsPtr) {
      recordFallback('ida_pointers_full:scratch_oom');
      return undefined;
    }

    const mem = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);

    let textOff = 0;
    for (let i = 0; i < n; i++) {
      const r = recs[i];
      const base = recsPtr + i * IN_REC_SIZE;
      const b = codeBytes[i];
      let flags = 0;
      if (!r || r.blank) flags |= HEX_PTR_IN_BLANK;
      if (r && r.removed) flags |= HEX_PTR_IN_REMOVED;
      if (r && r.kind === 'sig') flags |= HEX_PTR_IN_IS_SIG;
      if (b && b.length > 0) {
        mem.set(b, textPtr + textOff);
        dv.setUint32(base + 0, textOff, true);
        dv.setUint32(base + 4, b.length, true);
        textOff += b.length;
      } else {
        dv.setUint32(base + 0, textOff, true);
        dv.setUint32(base + 4, 0, true);
      }
      dv.setUint32(base + 8, recLitMeta[i].start, true);
      dv.setUint16(base + 12, recLitMeta[i].count, true);
      dv.setUint8(base + 14, flags);
      dv.setUint8(base + 15, 0);
    }

    let litOff = 0;
    for (let i = 0; i < litCount; i++) {
      const b = litSpans[i];
      const base = litsPtr + i * SPAN_SIZE;
      if (b && b.length > 0) {
        mem.set(b, litTextPtr + litOff);
        dv.setUint32(base + 0, litOff, true);
        dv.setUint32(base + 4, b.length, true);
        litOff += b.length;
      } else {
        dv.setUint32(base + 0, litOff, true);
        dv.setUint32(base + 4, 0, true);
      }
    }

    for (let i = 0; i < globalCount; i++) {
      const g = globalEntries[i];
      const base = globPtr + i * GLOBAL_STR_SIZE;
      mem.set(g.bytes, litTextPtr + litOff);
      dv.setBigUint64(base + 0, g.addr, true);
      dv.setUint32(base + 8, litOff, true);
      dv.setUint32(base + 12, g.bytes.length, true);
      litOff += g.bytes.length;
    }

    let optFlags = 0;
    if (options?.fallbackStructPtrs !== false) optFlags |= HEX_PTR_OPT_FALLBACK_STRUCT;
    if (options?.reexecutable === true) optFlags |= HEX_PTR_OPT_REEXECUTABLE;
    if (inferStructs) optFlags |= HEX_PTR_OPT_INFER_STRUCTS;

    // Zero-initialize output scalars
    dv.setUint32(scalarsPtr + 0, 0, true);
    dv.setUint32(scalarsPtr + 4, 0, true);
    dv.setUint32(scalarsPtr + 8, 0, true);

    dv.setUint32(argsPtr + 0x00, textPtr, true);
    dv.setUint32(argsPtr + 0x04, textLen, true);
    dv.setUint32(argsPtr + 0x08, recsPtr, true);
    dv.setUint32(argsPtr + 0x0C, n, true);
    dv.setUint32(argsPtr + 0x10, litTextPtr, true);
    dv.setUint32(argsPtr + 0x14, litTextLen, true);
    dv.setUint32(argsPtr + 0x18, litsPtr, true);
    dv.setUint32(argsPtr + 0x1C, litCount, true);
    dv.setUint32(argsPtr + 0x20, globPtr, true);
    dv.setUint32(argsPtr + 0x24, globalCount, true);
    dv.setUint32(argsPtr + 0x28, optFlags, true);
    dv.setUint32(argsPtr + 0x2C, outEditsPtr, true);
    dv.setUint32(argsPtr + 0x30, outEditsCap, true);
    dv.setUint32(argsPtr + 0x34, outStrPtr, true);
    dv.setUint32(argsPtr + 0x38, outStrCap, true);
    dv.setUint32(argsPtr + 0x3C, scalarsPtr, true);
    dv.setUint32(argsPtr + 0x40, scalarsPtr + 4, true);
    dv.setUint32(argsPtr + 0x44, outTypedefPtr, true);
    dv.setUint32(argsPtr + 0x48, outTypedefCap, true);
    dv.setUint32(argsPtr + 0x4C, outTypedefPtr ? (scalarsPtr + 8) : 0, true);

    const rc = ex.hex_pointers_rewrite(argsPtr) | 0;
    if (rc < 0) {
      recordFallback(`ida_pointers_full:rc_${rc}`);
      return undefined;
    }
    if (rc === 0) {
      recordWasmCall('ida_pointers_full');
      return null;
    }

    const memAfter = new Uint8Array(ex.memory.buffer);
    const dvAfter = new DataView(ex.memory.buffer);
    const editCount = dvAfter.getUint32(scalarsPtr, true);
    const outStrLen = dvAfter.getUint32(scalarsPtr + 4, true);
    const outTypedefLen = outTypedefPtr ? dvAfter.getUint32(scalarsPtr + 8, true) : 0;

    if (editCount > outEditsCap || outStrLen > outStrCap || outTypedefLen > outTypedefCap) {
      recordFallback('ida_pointers_full:invalid_counts');
      return undefined;
    }
    if (editCount === 0) {
      recordWasmCall('ida_pointers_full');
      return null;
    }

    // Validate all edits before allocating/returning
    for (let i = 0; i < editCount; i++) {
      const base = outEditsPtr + i * EDIT_SIZE;
      const recIdx = dvAfter.getUint32(base + 0, true);
      const sOff = dvAfter.getUint32(base + 4, true);
      const sLen = dvAfter.getUint32(base + 8, true);
      if (recIdx >= n || sOff > outStrLen || sLen > outStrLen - sOff) {
        recordFallback('ida_pointers_full:invalid_edit');
        return undefined;
      }
    }

    const outRecs = recs.slice();
    for (let i = 0; i < editCount; i++) {
      const base = outEditsPtr + i * EDIT_SIZE;
      const recIdx = dvAfter.getUint32(base + 0, true);
      const sOff = dvAfter.getUint32(base + 4, true);
      const sLen = dvAfter.getUint32(base + 8, true);
      const newCode = textDecoder.decode(memAfter.subarray(outStrPtr + sOff, outStrPtr + sOff + sLen));
      outRecs[recIdx] = { ...outRecs[recIdx], code: newCode };
    }

    if (outTypedefPtr && outTypedefLen > 0) {
      const typedefText = textDecoder.decode(memAfter.subarray(outTypedefPtr, outTypedefPtr + outTypedefLen));
      if (typedefText) {
        outRecs._inferredTypedefs = typedefText;
        if (Array.isArray(options?._outInferredTypedefs)) {
          options._outInferredTypedefs.push(typedefText);
        }
      }
    }

    recordWasmCall('ida_pointers_full');
    return outRecs;
  } catch (err) {
    recordFallback(`ida_pointers_full:exception_${err?.name || 'error'}`);
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}
