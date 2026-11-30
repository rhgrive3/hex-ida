/**
 * Thin WASM marshaling bridge for Phase 3 IDA-style & IDA-expr hot kernels.
 * INV-005 compliant: ZERO imports from js/targets/architecture/.
 */

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';

export const HEX_IDA_EXPR_IS_TYPE_NAME        = 1 << 0;
export const HEX_IDA_EXPR_IS_FUNC_PTR_TYPE    = 1 << 1;
export const HEX_IDA_EXPR_HAS_INDIRECT_CALL   = 1 << 2;
export const HEX_IDA_EXPR_IS_PURE             = 1 << 3;
export const HEX_IDA_EXPR_IS_ATOM             = 1 << 4;
export const HEX_IDA_EXPR_IS_POSTFIX          = 1 << 5;
export const HEX_IDA_EXPR_IS_UNARY            = 1 << 6;
export const HEX_IDA_EXPR_IS_PTR_NARROW_GUARD = 1 << 7;

export const HEX_IDA_SUBST_SKIP_MEMBER = 1 << 0;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWasmExports(opts = null, exportName = 'hex_ida_classify_expr') {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback('ida_passes:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('ida_passes:wasm_unavailable');
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex[exportName] !== 'function' || !ex.memory) {
    recordFallback('ida_passes:wasm_unavailable');
    return null;
  }
  return ex;
}

export function magicDivisorWasm(M, S, kind, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_magic_divisor');
  if (!ex) return undefined;
  try {
    const mBig = BigInt(M);
    const sBig = BigInt(S);
    if (sBig < 32n || sBig > 63n || mBig <= 1n || mBig > 0xFFFFFFFFFFFFFFFFn) {
      recordWasmCall('ida_passes');
      return null;
    }
    const res = ex.hex_ida_magic_divisor(mBig, Number(sBig) >>> 0, kind === 'unsigned' ? 1 : 0) >>> 0;
    recordWasmCall('ida_passes');
    return res === 0 ? null : BigInt(res);
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return undefined;
  }
}

export function matchMagicDivisionWasm(expanded, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_match_magic_division');
  if (!ex) return undefined;
  const s = String(expanded ?? '');
  if (!s) {
    recordWasmCall('ida_passes');
    return null;
  }
  if (s.length > 1024) {
    recordFallback('ida_passes:len_limit');
    return undefined;
  }
  try {
    const bytes = textEncoder.encode(s);
    const outCap = Math.max(bytes.length + 64, 128);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!inPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return undefined;
    }
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const rc = ex.hex_ida_match_magic_division(inPtr, bytes.length, outPtr, outCap, lenPtr);
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return undefined;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return null;
    const outLen = new DataView(ex.memory.buffer).getUint32(lenPtr, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function classifyExprWasm(expr, mask, opts = null) {
  const ex = getWasmExports(opts);
  if (!ex) return null;
  const s = String(expr ?? '');
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    if (!ptr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const res = ex.hex_ida_classify_expr(ptr, bytes.length, mask >>> 0) >>> 0;
    recordWasmCall('ida_passes');
    return res;
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function countIdentWasm(code, name, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_count_ident');
  if (!ex) return null;
  const c = String(code ?? '');
  const n = String(name ?? '');
  if (!n || !c.includes(n)) {
    recordWasmCall('ida_passes');
    return 0;
  }
  try {
    const cb = textEncoder.encode(c);
    const nb = textEncoder.encode(n);
    ex.hex_engine_scratch_reset();
    const cp = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const np = ex.hex_engine_scratch_alloc(Math.max(nb.length, 1)) >>> 0;
    if (!cp || !np) {
      recordFallback('ida_passes:oom');
      return null;
    }
    const mem = new Uint8Array(ex.memory.buffer);
    mem.set(cb, cp);
    mem.set(nb, np);
    const res = ex.hex_ida_count_ident(cp, cb.length, np, nb.length) >>> 0;
    recordWasmCall('ida_passes');
    return res;
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function writesAnywhereWasm(code, name, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_writes_anywhere');
  if (!ex) return null;
  const c = String(code ?? '');
  const n = String(name ?? '');
  if (!n || !c.includes(n)) {
    recordWasmCall('ida_passes');
    return false;
  }
  try {
    const cb = textEncoder.encode(c);
    const nb = textEncoder.encode(n);
    ex.hex_engine_scratch_reset();
    const cp = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const np = ex.hex_engine_scratch_alloc(Math.max(nb.length, 1)) >>> 0;
    if (!cp || !np) {
      recordFallback('ida_passes:oom');
      return null;
    }
    const mem = new Uint8Array(ex.memory.buffer);
    mem.set(cb, cp);
    mem.set(nb, np);
    const res = ex.hex_ida_writes_anywhere(cp, cb.length, np, nb.length) !== 0;
    recordWasmCall('ida_passes');
    return res;
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function replaceIdentsWasm(code, map, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_subst_ident');
  if (!ex) return null;
  if (!code || !map || map.size === 0) return code;
  try {
    const cb = textEncoder.encode(code);
    const pairCount = map.size;
    const encPairs = new Array(pairCount);
    let pairsBytes = 0;
    let maxGrowth = 1;
    let idx = 0;
    for (const [from, to] of map.entries()) {
      const fb = textEncoder.encode(String(from));
      const tb = textEncoder.encode(String(to));
      encPairs[idx++] = [fb, tb];
      pairsBytes += fb.length + tb.length;
      if (fb.length > 0) {
        const g = Math.ceil(tb.length / fb.length);
        if (g > maxGrowth) maxGrowth = g;
      }
    }
    const outCap = Math.min(512 * 1024, Math.max(cb.length * maxGrowth + 256, 512));
    ex.hex_engine_scratch_reset();
    const codePtr = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const pairsBufPtr = ex.hex_engine_scratch_alloc(Math.max(pairsBytes, 1)) >>> 0;
    const pairsArrPtr = ex.hex_engine_scratch_alloc(pairCount * 16) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!codePtr || !pairsBufPtr || !pairsArrPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    const mem = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);
    mem.set(cb, codePtr);
    let off = 0;
    for (let i = 0; i < pairCount; i++) {
      const [fb, tb] = encPairs[i];
      const fOff = off;
      if (fb.length > 0) mem.set(fb, pairsBufPtr + off);
      off += fb.length;
      const tOff = off;
      if (tb.length > 0) mem.set(tb, pairsBufPtr + off);
      off += tb.length;
      const base = pairsArrPtr + i * 16;
      dv.setUint32(base + 0, fOff, true);
      dv.setUint32(base + 4, fb.length, true);
      dv.setUint32(base + 8, tOff, true);
      dv.setUint32(base + 12, tb.length, true);
    }
    const rc = ex.hex_ida_subst_ident(
      codePtr, cb.length,
      pairsBufPtr, pairsBytes,
      pairsArrPtr, pairCount,
      HEX_IDA_SUBST_SKIP_MEMBER,
      outPtr, outCap, lenPtr,
    );
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return code;
    const outLen = new DataView(ex.memory.buffer).getUint32(lenPtr, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function dropRedundantParensWasm(code, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_drop_redundant_parens');
  if (!ex) return null;
  const s = String(code ?? '');
  if (!s.includes('(')) {
    recordWasmCall('ida_passes');
    return s;
  }
  try {
    const cb = textEncoder.encode(s);
    const outCap = cb.length + 1;
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!inPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, inPtr, cb.length).set(cb);
    const rc = ex.hex_ida_drop_redundant_parens(inPtr, cb.length, outPtr, outCap, lenPtr);
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer).getUint32(lenPtr, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function simplifyNegationsWasm(code, hasFloatVar, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_simplify_negations');
  if (!ex) return null;
  const s = String(code ?? '');
  if (hasFloatVar || !s.includes('!(')) {
    recordWasmCall('ida_passes');
    return s;
  }
  try {
    const cb = textEncoder.encode(s);
    const outCap = Math.max(cb.length * 2 + 64, 256);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!inPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, inPtr, cb.length).set(cb);
    const rc = ex.hex_ida_simplify_negations(inPtr, cb.length, hasFloatVar ? 1 : 0, outPtr, outCap, lenPtr);
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer).getUint32(lenPtr, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch {
    recordFallback('ida_passes:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}
