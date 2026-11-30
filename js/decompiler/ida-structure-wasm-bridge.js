// Phase 6: WASM bridge for `ida-structure.js` hot kernels.
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

export const HEX_STRUCT_NEG_FORCE_FLOAT   = 1 << 0;
export const HEX_STRUCT_NEG_HAS_CUSTOM_CB = 1 << 1;

export const HEX_CFG_TERM_NONE = 0;
export const HEX_CFG_TERM_GOTO = 1;
export const HEX_CFG_TERM_IF   = 2;
export const HEX_CFG_TERM_END  = 3;

export const HEX_CFG_BLK_EMPTY_ITEMS      = 1 << 0;
export const HEX_CFG_BLK_COND_SIDE_EFFECT = 1 << 1;
export const HEX_CFG_BLK_THREADED_TO_GOTO = 1 << 2;
export const HEX_CFG_FLAG_THREAD_JUMPS    = 1 << 0;

const CMP_OP_STR = [null, '==', '!=', '<', '<=', '>', '>='];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWasmExports(opts = null, exportName = 'hex_struct_negate_cond') {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback('ida_structure:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('ida_structure:wasm_unavailable');
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex[exportName] !== 'function' || !ex.memory) {
    recordFallback('ida_structure:wasm_unavailable');
    return null;
  }
  return ex;
}

export function findTopComparisonWasm(expr, opts = null) {
  const ex = getWasmExports(opts, 'hex_struct_find_top_cmp');
  if (!ex) return undefined;
  const s = String(expr ?? '');
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
    if (!ptr || !outPtr) {
      recordFallback('ida_structure:oom');
      return undefined;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const rc = ex.hex_struct_find_top_cmp(ptr, bytes.length >>> 0, outPtr);
    if (rc < 0) {
      recordFallback(`ida_structure:rc_${rc}`);
      return undefined;
    }
    recordWasmCall('ida_structure');
    if (rc === 0) return null;
    const dv = new DataView(ex.memory.buffer, outPtr, 8);
    const opOff = dv.getUint32(0, true);
    const opCode = dv.getUint8(5);
    const op = CMP_OP_STR[opCode] ?? null;
    if (!op) return null;
    // Only ASCII offsets match UTF-16 directly; if non-ASCII bytes precede opOff, decode prefix.
    const k = bytes.length === s.length
      ? opOff
      : textDecoder.decode(new Uint8Array(ex.memory.buffer, ptr, opOff)).length;
    return { k, op };
  } catch {
    recordFallback('ida_structure:wasm_exception');
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function negateConditionWasm(cond, isFloat, customNegate = null, opts = null) {
  const ex = getWasmExports(opts, 'hex_struct_negate_cond');
  if (!ex) return null;
  const s = String(cond ?? '');
  try {
    // Pre-check JS custom `isFloat` predicate on identifiers in `cond` so custom float sets work 1:1.
    let forceFloat = false;
    if (typeof isFloat === 'function') {
      const re = /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g;
      let m;
      while ((m = re.exec(s)) !== null) {
        if (isFloat(m[0])) {
          forceFloat = true;
          break;
        }
      }
    }
    const bytes = textEncoder.encode(s);
    const outCap = Math.max(bytes.length + 16, 128);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!inPtr || !outPtr || !lenPtr) {
      recordFallback('ida_structure:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const flags = (forceFloat ? HEX_STRUCT_NEG_FORCE_FLOAT : 0) |
                  (typeof customNegate === 'function' ? HEX_STRUCT_NEG_HAS_CUSTOM_CB : 0);
    const rc = ex.hex_struct_negate_cond(
      inPtr, bytes.length >>> 0,
      0, 0,
      flags >>> 0,
      outPtr, outCap >>> 0, lenPtr
    );
    if (rc < 0) {
      recordFallback(`ida_structure:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_structure');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer, lenPtr, 4).getUint32(0, true);
    const outStr = textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
    if (rc === 2 && typeof customNegate === 'function') {
      return customNegate(outStr);
    }
    return outStr;
  } catch {
    recordFallback('ida_structure:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function analyseCfgWasm(blocks, entry, hasSideEffectCondFn, opts = null) {
  const ex = getWasmExports(opts, 'hex_struct_analyse_cfg');
  if (!ex || !Array.isArray(blocks) || blocks.length === 0) return null;
  const n = blocks.length;
  const sideEffects = hasSideEffectCondFn ? new Uint8Array(n) : null;
  if (sideEffects) {
    for (let i = 0; i < n; i++) {
      const term = blocks[i].term;
      if (term && term.t === 'if' && hasSideEffectCondFn(term.cond)) sideEffects[i] = 1;
    }
  }
  try {
    ex.hex_engine_scratch_reset();
    const blkPtr = ex.hex_engine_scratch_alloc(n * 12) >>> 0;
    const rpoPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const rpoIdxPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const idomPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const tinPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const toutPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const ioPtr = ex.hex_engine_scratch_alloc(44) >>> 0;
    if (!blkPtr || !rpoPtr || !rpoIdxPtr || !idomPtr || !tinPtr || !toutPtr || !ioPtr) {
      recordFallback('ida_structure:oom');
      return null;
    }
    const buf = ex.memory.buffer;
    const bdv = new DataView(buf, blkPtr, n * 12);
    for (let i = 0; i < n; i++) {
      const b = blocks[i];
      const base = i * 12;
      let tk = HEX_CFG_TERM_NONE;
      let s0 = -1;
      let s1 = -1;
      let fl = b.items.length === 0 ? HEX_CFG_BLK_EMPTY_ITEMS : 0;
      const term = b.term;
      if (term) {
        if (term.t === 'goto') {
          tk = HEX_CFG_TERM_GOTO;
          s0 = term.to;
        } else if (term.t === 'if') {
          tk = HEX_CFG_TERM_IF;
          s0 = term.a;
          s1 = term.b;
          if (sideEffects && sideEffects[i]) {
            fl |= HEX_CFG_BLK_COND_SIDE_EFFECT;
          }
        } else if (term.t === 'end') {
          tk = HEX_CFG_TERM_END;
        }
      }
      bdv.setInt32(base, s0, true);
      bdv.setInt32(base + 4, s1, true);
      bdv.setUint8(base + 8, tk);
      bdv.setUint8(base + 9, fl);
      bdv.setUint16(base + 10, 0, true);
    }
    const idv = new DataView(buf, ioPtr, 44);
    idv.setUint32(0, blkPtr, true);
    idv.setUint32(4, n >>> 0, true);
    idv.setInt32(8, entry | 0, true);
    idv.setUint32(12, HEX_CFG_FLAG_THREAD_JUMPS, true);
    idv.setUint32(16, rpoPtr, true);
    idv.setUint32(20, rpoIdxPtr, true);
    idv.setUint32(24, idomPtr, true);
    idv.setUint32(28, tinPtr, true);
    idv.setUint32(32, toutPtr, true);
    idv.setUint32(36, 0, true);
    idv.setUint32(40, 0, true);

    const rc = ex.hex_struct_analyse_cfg(ioPtr);
    if (rc !== 0) {
      recordFallback(`ida_structure:cfg_rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_structure');

    const outBuf = ex.memory.buffer;
    const outIo = new DataView(outBuf, ioPtr, 44);
    const outEntry = outIo.getInt32(8, true);
    const rpoCount = outIo.getUint32(36, true);
    const reducible = outIo.getUint8(40) !== 0;

    // Apply threaded jumps back onto JS blocks (matching JS `threadJumps`)
    const outBdv = new DataView(outBuf, blkPtr, n * 12);
    for (let i = 0; i < n; i++) {
      const b = blocks[i];
      if (!b.term) continue;
      const base = i * 12;
      const s0 = outBdv.getInt32(base, true);
      const s1 = outBdv.getInt32(base + 4, true);
      const fl = outBdv.getUint8(base + 9);
      if (b.term.t === 'goto') {
        b.term.to = s0;
      } else if (b.term.t === 'if') {
        if (fl & HEX_CFG_BLK_THREADED_TO_GOTO) {
          b.term = { t: 'goto', to: s0 };
        } else {
          b.term.a = s0;
          b.term.b = s1;
        }
      }
    }

    // Copy typed arrays out of scratch memory before scratch_reset()
    const rpo = Array.from(new Int32Array(outBuf, rpoPtr, rpoCount));
    const index = new Int32Array(new Int32Array(outBuf, rpoIdxPtr, n));
    const idom = new Int32Array(new Int32Array(outBuf, idomPtr, n));
    const tin = new Int32Array(new Int32Array(outBuf, tinPtr, n));
    const tout = new Int32Array(new Int32Array(outBuf, toutPtr, n));

    const preds = new Array(n);
    const children = new Array(n);
    for (let i = 0; i < rpoCount; i++) {
      const id = rpo[i];
      preds[id] = [];
      children[id] = [];
    }
    for (let i = 0; i < rpoCount; i++) {
      const id = rpo[i];
      const t = blocks[id].term;
      if (t?.t === 'goto') preds[t.to].push(id);
      else if (t?.t === 'if') { preds[t.a].push(id); preds[t.b].push(id); }
      if (id !== outEntry) children[idom[id]].push(id);
    }
    const dominates = (a, b) => tin[a] <= tin[b] && tout[b] <= tout[a];
    const backEdge = (u, v) => index[v] <= index[u] && tin[v] <= tin[u] && tout[u] <= tout[v];
    return {
      entry: outEntry,
      graph: { rpo, index, preds, idom, children, dominates, reducible, backEdge },
    };
  } catch {
    recordFallback('ida_structure:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}
