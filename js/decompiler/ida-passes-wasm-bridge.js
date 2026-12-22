/**
 * Thin WASM marshaling bridge for Phase 3 IDA-style & IDA-expr hot kernels.
 * INV-005 compliant: ZERO imports from js/targets/architecture/.
 */

import { getWasmExports as sharedGetWasmExports } from './ida-stages-wasm-bridge.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';

export const HEX_IDA_EXPR_IS_TYPE_NAME        = 1 << 0;
export const HEX_IDA_EXPR_IS_FUNC_PTR_TYPE    = 1 << 1;
export const HEX_IDA_EXPR_HAS_INDIRECT_CALL   = 1 << 2;
export const HEX_IDA_EXPR_IS_PURE             = 1 << 3;
export const HEX_IDA_EXPR_IS_ATOM             = 1 << 4;
export const HEX_IDA_EXPR_IS_POSTFIX          = 1 << 5;
export const HEX_IDA_EXPR_IS_UNARY            = 1 << 6;
export const HEX_IDA_EXPR_IS_PTR_NARROW_GUARD = 1 << 7;
export const HEX_IDA_EXPR_READS_MEMORY        = 1 << 8;
export const HEX_IDA_INT_SIGNED               = 1 << 8;

export const HEX_IDA_SUBST_SKIP_MEMBER = 1 << 0;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder(), NON_ASCII_WS_RE = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/, nameBytes = new Map(), encodeName = (s) => nameBytes.get(s) ?? (nameBytes.size > 65536 && nameBytes.clear(), nameBytes.set(s, textEncoder.encode(s)).get(s)); // reuse local-name bytes

const getWasmExports = (opts = null, exportName = 'hex_ida_classify_expr') => sharedGetWasmExports('ida_passes', exportName, opts);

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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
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
    if (bytes.length > 1024) {
      recordFallback('ida_passes:len_limit');
      return undefined;
    }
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

export function replaceIdentsWasm(code, map, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_subst_ident');
  if (!ex) return null;
  if (!code || !map || map.size === 0) return code;
  if (map.size > 16) {
    map = new Map([...new Set(String(code).match(/\w+/g))].filter((word) => map.has(word)).map((word) => [word, map.get(word)]));
    if (map.size === 0) return code;
  }
  try {
    const cb = textEncoder.encode(code);
    const pairCount = map.size;
    const encPairs = [];
    let pairsBytes = 0;
    let maxGrowth = 1;
    for (const [from, to] of map.entries()) {
      const fb = textEncoder.encode(String(from));
      const tb = textEncoder.encode(String(to));
      encPairs.push([fb, tb]);
      pairsBytes += fb.length + tb.length;
      if (fb.length > 0) maxGrowth = Math.max(maxGrowth, Math.ceil(tb.length / fb.length));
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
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
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}

// ============================================================================
// Phase 5: intInfo, sameType, parseAssign, bareCall, mask/unmask,
//          foldConstTernaries, simplifyStatement
// ============================================================================

export function intInfoWasm(type, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_int_info');
  if (!ex) return null;
  const s = String(type ?? '');
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    if (!ptr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const res = ex.hex_ida_int_info(ptr, bytes.length >>> 0) >>> 0;
    recordWasmCall('ida_passes');
    return res;
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function sameTypeWasm(a, b, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_same_type');
  if (!ex) return null;
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  try {
    const ba = textEncoder.encode(sa);
    const bb = textEncoder.encode(sb);
    ex.hex_engine_scratch_reset();
    const pa = ex.hex_engine_scratch_alloc(Math.max(ba.length, 1)) >>> 0;
    const pb = ex.hex_engine_scratch_alloc(Math.max(bb.length, 1)) >>> 0;
    if (!pa || !pb) {
      recordFallback('ida_passes:oom');
      return null;
    }
    const mem = new Uint8Array(ex.memory.buffer);
    if (ba.length > 0) mem.set(ba, pa);
    if (bb.length > 0) mem.set(bb, pb);
    const res = ex.hex_ida_same_type(pa, ba.length >>> 0, pb, bb.length >>> 0) >>> 0;
    recordWasmCall('ida_passes');
    return res !== 0;
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function parseAssignWasm(code, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_parse_assign');
  if (!ex) return undefined;
  const s = String(code ?? '');
  if (!s.endsWith(';') || !s.includes('=')) {
    recordWasmCall('ida_passes');
    return null;
  }
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const spanPtr = ex.hex_engine_scratch_alloc(16) >>> 0;
    if (!ptr || !spanPtr) {
      recordFallback('ida_passes:oom');
      return undefined;
    }
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const hit = ex.hex_ida_parse_assign(ptr, bytes.length >>> 0, spanPtr) >>> 0;
    recordWasmCall('ida_passes');
    if (hit === 0) return null;
    const dv = new DataView(ex.memory.buffer, spanPtr, 16);
    const lhsOff = dv.getUint32(0, true);
    const lhsLen = dv.getUint32(4, true);
    const rhsOff = dv.getUint32(8, true);
    const rhsLen = dv.getUint32(12, true);
    const mem = new Uint8Array(ex.memory.buffer);
    return {
      lhs: textDecoder.decode(mem.subarray(ptr + lhsOff, ptr + lhsOff + lhsLen)),
      rhs: textDecoder.decode(mem.subarray(ptr + rhsOff, ptr + rhsOff + rhsLen)),
    };
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function bareCallWasm(expr, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_bare_call');
  if (!ex) return undefined;
  const s = String(expr ?? '');
  if (!s.includes('(')) {
    recordWasmCall('ida_passes');
    return null;
  }
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const spanPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
    if (!ptr || !spanPtr) {
      recordFallback('ida_passes:oom');
      return undefined;
    }
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const hit = ex.hex_ida_bare_call(ptr, bytes.length >>> 0, spanPtr) >>> 0;
    recordWasmCall('ida_passes');
    if (hit === 0) return null;
    const dv = new DataView(ex.memory.buffer, spanPtr, 8);
    const off = dv.getUint32(0, true);
    const len = dv.getUint32(4, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, ptr + off, len));
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function maskWasm(text, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_mask');
  if (!ex) return null;
  const s = String(text ?? '');
  if (NON_ASCII_WS_RE.test(s)) {
    recordFallback('ida_passes:non_ascii_ws');
    return null;
  }
  if (!s.includes('"') && !s.includes("'") && !s.includes('//') && !s.includes('/*')) {
    recordWasmCall('ida_passes');
    return { code: s.trim(), lits: [], cmt: '' };
  }
  try {
    const bytes = textEncoder.encode(s);
    const outCodeCap = Math.max(bytes.length * 4 + 64, 256);
    const maxLits = Math.min(256, Math.max(16, bytes.length));
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outCodePtr = ex.hex_engine_scratch_alloc(outCodeCap) >>> 0;
    const outLitsPtr = ex.hex_engine_scratch_alloc(maxLits * 8) >>> 0;
    const metaPtr = ex.hex_engine_scratch_alloc(16) >>> 0;
    if (!inPtr || !outCodePtr || !outLitsPtr || !metaPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const rc = ex.hex_ida_mask(inPtr, bytes.length >>> 0, outCodePtr, outCodeCap >>> 0, outLitsPtr, maxLits >>> 0, metaPtr);
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return { code: s.trim(), lits: [], cmt: '' };
    const buf = ex.memory.buffer;
    const mem = new Uint8Array(buf);
    const metaDv = new DataView(buf, metaPtr, 16);
    const codeLen = metaDv.getUint32(0, true);
    const litCount = metaDv.getUint32(4, true);
    const cmtOff = metaDv.getUint32(8, true);
    const cmtLen = metaDv.getUint32(12, true);
    const code = textDecoder.decode(mem.subarray(outCodePtr, outCodePtr + codeLen)).trim();
    const lits = new Array(litCount);
    const litsDv = new DataView(buf, outLitsPtr, litCount * 8);
    for (let i = 0; i < litCount; i++) {
      const off = litsDv.getUint32(i * 8, true);
      const len = litsDv.getUint32(i * 8 + 4, true);
      lits[i] = textDecoder.decode(mem.subarray(inPtr + off, inPtr + off + len));
    }
    const cmt = cmtLen > 0 ? textDecoder.decode(mem.subarray(inPtr + cmtOff, inPtr + cmtOff + cmtLen)) : '';
    return { code, lits, cmt };
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function unmaskWasm(code, lits, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_unmask');
  if (!ex) return null;
  const s = String(code ?? '');
  if (!s.includes('__hexlit')) {
    recordWasmCall('ida_passes');
    return s;
  }
  try {
    const cb = textEncoder.encode(s);
    const litArr = Array.isArray(lits) ? lits : [];
    const encodedLits = litArr.map((l) => textEncoder.encode(String(l ?? '')));
    let litsTotal = 0;
    let maxLitLen = 0;
    for (const lb of encodedLits) {
      litsTotal += lb.length;
      if (lb.length > maxLitLen) maxLitLen = lb.length;
    }
    const outCap = Math.min(512 * 1024, Math.max(cb.length + litsTotal * 2 + 256, cb.length + maxLitLen * 4 + 256));
    ex.hex_engine_scratch_reset();
    const codePtr = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const litsBufPtr = ex.hex_engine_scratch_alloc(Math.max(litsTotal, 1)) >>> 0;
    const spansPtr = ex.hex_engine_scratch_alloc(Math.max(encodedLits.length * 8, 8)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!codePtr || !litsBufPtr || !spansPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    const buf = ex.memory.buffer;
    const mem = new Uint8Array(buf);
    mem.set(cb, codePtr);
    const dv = new DataView(buf, spansPtr, Math.max(encodedLits.length * 8, 8));
    let off = 0;
    for (let i = 0; i < encodedLits.length; i++) {
      const lb = encodedLits[i];
      if (lb.length > 0) mem.set(lb, litsBufPtr + off);
      dv.setUint32(i * 8, off, true);
      dv.setUint32(i * 8 + 4, lb.length, true);
      off += lb.length;
    }
    const rc = ex.hex_ida_unmask(
      codePtr, cb.length >>> 0,
      litsBufPtr, litsTotal >>> 0,
      spansPtr, encodedLits.length >>> 0,
      outPtr, outCap >>> 0, lenPtr
    );
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer, lenPtr, 4).getUint32(0, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function foldConstTernariesWasm(code, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_fold_const_ternaries');
  if (!ex) return null;
  const s = String(code ?? '');
  if (!s.includes('?')) {
    recordWasmCall('ida_passes');
    return s;
  }
  try {
    const cb = textEncoder.encode(s);
    const outCap = Math.max(cb.length + 64, 256);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!inPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, inPtr, cb.length).set(cb);
    const rc = ex.hex_ida_fold_const_ternaries(inPtr, cb.length >>> 0, outPtr, outCap >>> 0, lenPtr);
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer, lenPtr, 4).getUint32(0, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

const JS_INT_TYPE_PACKED = new Map([
  ['uint8', 8], ['uint8_t', 8], ['unsigned __int8', 8], ['_BYTE', 8], ['unsigned char', 8],
  ['int8', 8 | 256], ['int8_t', 8 | 256], ['__int8', 8 | 256], ['signed char', 8 | 256], ['char', 8 | 256],
  ['uint16', 16], ['uint16_t', 16], ['unsigned __int16', 16], ['_WORD', 16], ['unsigned short', 16],
  ['int16', 16 | 256], ['int16_t', 16 | 256], ['__int16', 16 | 256], ['short', 16 | 256],
  ['uint32', 32], ['uint32_t', 32], ['unsigned int', 32], ['_DWORD', 32], ['unsigned __int32', 32],
  ['int32', 32 | 256], ['int32_t', 32 | 256], ['int', 32 | 256], ['__int32', 32 | 256],
  ['uint64', 64], ['uint64_t', 64], ['uintptr_t', 64], ['size_t', 64], ['unsigned __int64', 64],
  ['_QWORD', 64], ['unsigned long', 64], ['unsigned long long', 64],
  ['int64', 64 | 256], ['int64_t', 64 | 256], ['intptr_t', 64 | 256], ['__int64', 64 | 256],
  ['long', 64 | 256], ['long long', 64 | 256],
  ['uint128', 128], ['unsigned __int128', 128], ['_OWORD', 128],
  ['int128', 128 | 256], ['__int128', 128 | 256],
]);

function packIntInfoFast(t) {
  if (!t) return 0;
  const s = String(t).replace(/\s+/g, ' ').trim();
  return JS_INT_TYPE_PACKED.get(s) ?? 0;
}

export function simplifyStatementWasm(code, ctx, opts = null) {
  const ex = getWasmExports(opts, 'hex_ida_simplify_statement');
  if (!ex) return null;
  const s = String(code ?? '');
  if (!s.endsWith(';')) {
    recordWasmCall('ida_passes');
    return s;
  }
  try {
    const cb = textEncoder.encode(s);
    const entries = [];
    let namesTotal = 0;
    if (ctx && ctx.types && typeof ctx.types.entries === 'function') {
      for (const [k, v] of ctx.types.entries()) {
        const kb = encodeName(String(k));
        if (kb.length > 0xFFFF) { recordFallback('ida_passes:name_len_overflow'); return null; }
        const ii = packIntInfoFast(v);
        const isFloat = v === 'float' || v === 'double';
        entries.push({ kb, ii, isFloat });
        namesTotal += kb.length;
      }
    }
    const outCap = Math.max(cb.length + 64, 256);
    ex.hex_engine_scratch_reset();
    const codePtr = ex.hex_engine_scratch_alloc(Math.max(cb.length, 1)) >>> 0;
    const namesPtr = ex.hex_engine_scratch_alloc(Math.max(namesTotal, 1)) >>> 0;
    const varsPtr = ex.hex_engine_scratch_alloc(Math.max(entries.length * 8, 8)) >>> 0;
    const ctxPtr = ex.hex_engine_scratch_alloc(24) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!codePtr || !namesPtr || !varsPtr || !ctxPtr || !outPtr || !lenPtr) {
      recordFallback('ida_passes:oom');
      return null;
    }
    const buf = ex.memory.buffer;
    const mem = new Uint8Array(buf);
    mem.set(cb, codePtr);
    const vdv = new DataView(buf, varsPtr, Math.max(entries.length * 8, 8));
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].kb.length > 0xFFFF) {
        recordFallback('ida_passes:var_name_too_long');
        return null;
      }
    }
    let off = 0;
    for (let i = 0; i < entries.length; i++) {
      const { kb, ii, isFloat } = entries[i];
      if (kb.length > 0xFFFF) {
        recordFallback('ida_passes:var_name_too_long');
        return null;
      }
      if (kb.length > 0) mem.set(kb, namesPtr + off);
      vdv.setUint32(i * 8, off, true);
      vdv.setUint16(i * 8 + 4, kb.length, true);
      vdv.setUint8(i * 8 + 6, ii & 0xFF);
      const flags = (ii ? 1 : 0) | ((ii & 256) ? 2 : 0) | (isFloat ? 4 : 0);
      vdv.setUint8(i * 8 + 7, flags);
      off += kb.length;
    }
    const cdv = new DataView(buf, ctxPtr, 24);
    cdv.setUint32(0, namesPtr, true);
    cdv.setUint32(4, namesTotal >>> 0, true);
    cdv.setUint32(8, varsPtr, true);
    cdv.setUint32(12, entries.length >>> 0, true);
    cdv.setUint32(16, packIntInfoFast(ctx && ctx.ret) >>> 0, true);
    cdv.setUint32(20, ((ctx && ctx.reexecutable) ? 1 : 0) | ((ctx && ctx.ret) ? 2 : 0), true);

    const rc = ex.hex_ida_simplify_statement(codePtr, cb.length >>> 0, ctxPtr, outPtr, outCap >>> 0, lenPtr);
    if (rc < 0) {
      recordFallback(`ida_passes:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_passes');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer, lenPtr, 4).getUint32(0, true);
    return textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
  } catch (err) {
    recordFallback('ida_passes:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}
