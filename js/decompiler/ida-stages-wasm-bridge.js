// Phase 8: WASM bridge for `ida-webs.js`, `ida-frame.js`, `ida-pointers.js`, `ida-names.js`.
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, invalidateHexEngineInstanceOnTrap, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

export const HEX_PTR_SPAN_DEREF  = 1 << 0;
export const HEX_PTR_SPAN_CONST  = 1 << 1;
export const HEX_PTR_SPAN_PARENS = 1 << 2;

export const HEX_WEBS_NODE_REMOVED = 1 << 0;
export const HEX_WEBS_NODE_IS_FOR  = 1 << 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function getWasmExports(domain, exportName, opts = null, requireScratch = false) {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback(`${domain}:wasm_disabled`);
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback(`${domain}:wasm_unavailable`);
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex[exportName] !== 'function' || !ex.memory
      || (requireScratch && (typeof ex.hex_engine_scratch_alloc !== 'function'
        || typeof ex.hex_engine_scratch_reset !== 'function'))) {
    recordFallback(`${domain}:wasm_unavailable`);
    return null;
  }
  return ex;
}

// ----------------------------------------------------------------------------
// 1. ida-webs.js: Reaching Definitions & Backward Liveness + Interference
// ----------------------------------------------------------------------------

export function websRunRdWasm({
  N, V, W, entryId, rpoNoEntry, preds, nodes, nodeDefId, defVar, varMask, IN, OUT, maxIters = 250,
}, opts = null) {
  const ex = getWasmExports('ida_webs', 'hex_webs_run_rd', opts);
  if (!ex) return null;
  try {
    const rpoLen = rpoNoEntry.length;
    const predOff = new Uint32Array(N + 1);
    const succOff = new Uint32Array(N + 1);
    for (let i = 0; i < N; i++) {
      predOff[i + 1] = predOff[i] + preds[i].length;
      succOff[i + 1] = succOff[i] + nodes[i].succ.length;
    }
    const predIds = new Uint32Array(predOff[N]);
    const succIds = new Uint32Array(succOff[N]);
    for (let i = 0; i < N; i++) {
      const ps = preds[i];
      for (let j = 0, p = predOff[i]; j < ps.length; j++, p++) predIds[p] = ps[j].id;
      const ss = nodes[i].succ;
      for (let j = 0, s = succOff[i]; j < ss.length; j++, s++) succIds[s] = ss[j].id;
    }
    const rpoArr = new Uint32Array(rpoLen);
    for (let i = 0; i < rpoLen; i++) rpoArr[i] = rpoNoEntry[i].id;

    const D = defVar.length;
    for (let i = 0; i < N; i++) {
      const d = nodeDefId[i];
      if (d >= 0 && (d >= D || (d >>> 5) >= W)) {
        recordFallback('ida_webs:invalid_def_id');
        return null;
      }
    }
    ex.hex_engine_scratch_reset();
    const rpoPtr = ex.hex_engine_scratch_alloc(Math.max(rpoLen * 4, 4)) >>> 0;
    const predOffPtr = ex.hex_engine_scratch_alloc((N + 1) * 4) >>> 0;
    const predIdsPtr = ex.hex_engine_scratch_alloc(Math.max(predIds.length * 4, 4)) >>> 0;
    const succOffPtr = ex.hex_engine_scratch_alloc((N + 1) * 4) >>> 0;
    const succIdsPtr = ex.hex_engine_scratch_alloc(Math.max(succIds.length * 4, 4)) >>> 0;
    const nodeDefPtr = ex.hex_engine_scratch_alloc(N * 4) >>> 0;
    const defVarPtr = ex.hex_engine_scratch_alloc(Math.max(D * 4, 4)) >>> 0;
    const varMaskPtr = ex.hex_engine_scratch_alloc(Math.max(V * W * 4, 4)) >>> 0;
    const inPtr = ex.hex_engine_scratch_alloc(N * W * 4) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(N * W * 4) >>> 0;
    const argsPtr = ex.hex_engine_scratch_alloc(68) >>> 0;
    if (!rpoPtr || !predOffPtr || !predIdsPtr || !succOffPtr || !succIdsPtr ||
        !nodeDefPtr || !defVarPtr || !varMaskPtr || !inPtr || !outPtr || !argsPtr) {
      recordFallback('ida_webs:oom');
      return null;
    }

    const buf = ex.memory.buffer;
    if (rpoLen > 0) new Uint32Array(buf, rpoPtr, rpoLen).set(rpoArr);
    new Uint32Array(buf, predOffPtr, N + 1).set(predOff);
    if (predIds.length > 0) new Uint32Array(buf, predIdsPtr, predIds.length).set(predIds);
    new Uint32Array(buf, succOffPtr, N + 1).set(succOff);
    if (succIds.length > 0) new Uint32Array(buf, succIdsPtr, succIds.length).set(succIds);
    new Int32Array(buf, nodeDefPtr, N).set(nodeDefId);
    if (D > 0) {
      const dvArr = new Uint32Array(buf, defVarPtr, D);
      for (let i = 0; i < D; i++) dvArr[i] = defVar[i];
    }
    if (V * W > 0) new Uint32Array(buf, varMaskPtr, V * W).set(varMask);

    const adv = new DataView(buf, argsPtr, 68);
    adv.setUint32(0, N >>> 0, true);
    adv.setUint32(4, V >>> 0, true);
    adv.setUint32(8, W >>> 0, true);
    adv.setUint32(12, entryId >>> 0, true);
    adv.setUint32(16, rpoLen >>> 0, true);
    adv.setUint32(20, maxIters >>> 0, true);
    adv.setUint32(24, rpoPtr, true);
    adv.setUint32(28, predOffPtr, true);
    adv.setUint32(32, predIdsPtr, true);
    adv.setUint32(36, succOffPtr, true);
    adv.setUint32(40, succIdsPtr, true);
    adv.setUint32(44, nodeDefPtr, true);
    adv.setUint32(48, defVarPtr, true);
    adv.setUint32(52, varMaskPtr, true);
    adv.setUint32(56, inPtr, true);
    adv.setUint32(60, outPtr, true);
    adv.setUint32(64, D >>> 0, true);

    const rc = ex.hex_webs_run_rd(argsPtr);
    if (rc < 0) {
      recordFallback(`ida_webs:rd_rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_webs');
    const outBuf = ex.memory.buffer;
    IN.set(new Uint32Array(outBuf, inPtr, N * W));
    OUT.set(new Uint32Array(outBuf, outPtr, N * W));
    return rc; // 0 converged, 1 not converged -> bail()
  } catch (err) {
    if (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) {
      invalidateHexEngineInstanceOnTrap();
    }
    recordFallback('ida_webs:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function websRunLivenessAdjWasm({
  N, K, Ww, po, rpoNoEntry, preds, nodes, removedNode, nodeDefW, nodeSkipSrc, nodeUseWs,
  liveIn, liveOut, adj, maxIters = 250,
}, opts = null) {
  const ex = getWasmExports('ida_webs', 'hex_webs_run_liveness_adj', opts);
  if (!ex) return null;
  try {
    const poLen = po.length;
    const rpoLen = rpoNoEntry.length;
    const predOff = new Uint32Array(N + 1);
    const succOff = new Uint32Array(N + 1);
    const useOff = new Uint32Array(N + 1);
    const nodeFlags = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      predOff[i + 1] = predOff[i] + preds[i].length;
      succOff[i + 1] = succOff[i] + nodes[i].succ.length;
      useOff[i + 1] = useOff[i] + nodeUseWs[i].length;
      let fl = 0;
      if (removedNode[i]) fl |= HEX_WEBS_NODE_REMOVED;
      if (nodes[i].kind === 'for') fl |= HEX_WEBS_NODE_IS_FOR;
      nodeFlags[i] = fl;
    }
    const predIds = new Uint32Array(predOff[N]);
    const succIds = new Uint32Array(succOff[N]);
    const useWs = new Uint32Array(useOff[N]);
    for (let i = 0; i < N; i++) {
      const ps = preds[i];
      for (let j = 0, p = predOff[i]; j < ps.length; j++, p++) predIds[p] = ps[j].id;
      const ss = nodes[i].succ;
      for (let j = 0, s = succOff[i]; j < ss.length; j++, s++) succIds[s] = ss[j].id;
      const us = nodeUseWs[i];
      for (let j = 0, u = useOff[i]; j < us.length; j++, u++) useWs[u] = us[j];
    }
    const poArr = new Uint32Array(poLen);
    for (let i = 0; i < poLen; i++) poArr[i] = po[i].id;
    const rpoArr = new Uint32Array(rpoLen);
    for (let i = 0; i < rpoLen; i++) rpoArr[i] = rpoNoEntry[i].id;

    ex.hex_engine_scratch_reset();
    const poPtr = ex.hex_engine_scratch_alloc(Math.max(poLen * 4, 4)) >>> 0;
    const rpoPtr = ex.hex_engine_scratch_alloc(Math.max(rpoLen * 4, 4)) >>> 0;
    const predOffPtr = ex.hex_engine_scratch_alloc((N + 1) * 4) >>> 0;
    const predIdsPtr = ex.hex_engine_scratch_alloc(Math.max(predIds.length * 4, 4)) >>> 0;
    const succOffPtr = ex.hex_engine_scratch_alloc((N + 1) * 4) >>> 0;
    const succIdsPtr = ex.hex_engine_scratch_alloc(Math.max(succIds.length * 4, 4)) >>> 0;
    const flagsPtr = ex.hex_engine_scratch_alloc(N) >>> 0;
    const defWPtr = ex.hex_engine_scratch_alloc(N * 4) >>> 0;
    const skipPtr = ex.hex_engine_scratch_alloc(N * 4) >>> 0;
    const useOffPtr = ex.hex_engine_scratch_alloc((N + 1) * 4) >>> 0;
    const useWsPtr = ex.hex_engine_scratch_alloc(Math.max(useWs.length * 4, 4)) >>> 0;
    const liveInPtr = ex.hex_engine_scratch_alloc(N * Ww * 4) >>> 0;
    const liveOutPtr = ex.hex_engine_scratch_alloc(N * Ww * 4) >>> 0;
    const adjPtr = ex.hex_engine_scratch_alloc(K * Ww * 4) >>> 0;
    const argsPtr = ex.hex_engine_scratch_alloc(80) >>> 0;
    if (!poPtr || !rpoPtr || !predOffPtr || !predIdsPtr || !succOffPtr || !succIdsPtr ||
        !flagsPtr || !defWPtr || !skipPtr || !useOffPtr || !useWsPtr ||
        !liveInPtr || !liveOutPtr || !adjPtr || !argsPtr) {
      recordFallback('ida_webs:oom');
      return null;
    }

    const buf = ex.memory.buffer;
    if (poLen > 0) new Uint32Array(buf, poPtr, poLen).set(poArr);
    if (rpoLen > 0) new Uint32Array(buf, rpoPtr, rpoLen).set(rpoArr);
    new Uint32Array(buf, predOffPtr, N + 1).set(predOff);
    if (predIds.length > 0) new Uint32Array(buf, predIdsPtr, predIds.length).set(predIds);
    new Uint32Array(buf, succOffPtr, N + 1).set(succOff);
    if (succIds.length > 0) new Uint32Array(buf, succIdsPtr, succIds.length).set(succIds);
    new Uint8Array(buf, flagsPtr, N).set(nodeFlags);
    new Int32Array(buf, defWPtr, N).set(nodeDefW);
    new Int32Array(buf, skipPtr, N).set(nodeSkipSrc);
    new Uint32Array(buf, useOffPtr, N + 1).set(useOff);
    if (useWs.length > 0) new Uint32Array(buf, useWsPtr, useWs.length).set(useWs);

    const adv = new DataView(buf, argsPtr, 80);
    adv.setUint32(0, N >>> 0, true);
    adv.setUint32(4, K >>> 0, true);
    adv.setUint32(8, Ww >>> 0, true);
    adv.setUint32(12, poLen >>> 0, true);
    adv.setUint32(16, rpoLen >>> 0, true);
    adv.setUint32(20, maxIters >>> 0, true);
    adv.setUint32(24, poPtr, true);
    adv.setUint32(28, rpoPtr, true);
    adv.setUint32(32, predOffPtr, true);
    adv.setUint32(36, predIdsPtr, true);
    adv.setUint32(40, succOffPtr, true);
    adv.setUint32(44, succIdsPtr, true);
    adv.setUint32(48, flagsPtr, true);
    adv.setUint32(52, defWPtr, true);
    adv.setUint32(56, skipPtr, true);
    adv.setUint32(60, useOffPtr, true);
    adv.setUint32(64, useWsPtr, true);
    adv.setUint32(68, liveInPtr, true);
    adv.setUint32(72, liveOutPtr, true);
    adv.setUint32(76, adjPtr, true);

    const rc = ex.hex_webs_run_liveness_adj(argsPtr);
    if (rc < 0) {
      recordFallback(`ida_webs:live_rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_webs');
    const outBuf = ex.memory.buffer;
    liveIn.set(new Uint32Array(outBuf, liveInPtr, N * Ww));
    liveOut.set(new Uint32Array(outBuf, liveOutPtr, N * Ww));
    if (rc === 0) {
      adj.set(new Uint32Array(outBuf, adjPtr, K * Ww));
    }
    return rc; // 0 converged, 1 not converged -> break
  } catch (err) {
    recordFallback('ida_webs:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

// ----------------------------------------------------------------------------
// 2. ida-frame.js: Slot Reference Matcher & Line Classifier
// ----------------------------------------------------------------------------

export function frameSlotRefMatchesWasm(code, base, off, opts = null) {
  const ex = getWasmExports('ida_frame', 'hex_frame_slot_ref_matches', opts);
  if (!ex) return null;
  if (base !== 'sp' && base !== 'x29') return null;
  const INT64_MIN = -(1n << 63n);
  const INT64_MAX = (1n << 63n) - 1n;
  let offBig;
  if (typeof off === 'bigint') {
    if (off < INT64_MIN || off > INT64_MAX) return null;
    offBig = off;
  } else if (typeof off === 'number' && Number.isFinite(off)) {
    const truncated = BigInt(Math.trunc(off));
    if (truncated < INT64_MIN || truncated > INT64_MAX) return null;
    offBig = truncated;
  } else {
    return null;
  }
  const s = String(code ?? '');
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    if (!ptr) {
      recordFallback('ida_frame:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const hit = ex.hex_frame_slot_ref_matches(ptr, bytes.length >>> 0, base === 'x29' ? 1 : 0, offBig) >>> 0;
    recordWasmCall('ida_frame');
    return hit !== 0;
  } catch (err) {
    recordFallback('ida_frame:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function frameClassifyLineWasm(code, opts = null) {
  const ex = getWasmExports('ida_frame', 'hex_frame_classify_line', opts);
  if (!ex) return null;
  const s = String(code ?? '');
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    if (!ptr) {
      recordFallback('ida_frame:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const mask = ex.hex_frame_classify_line(ptr, bytes.length >>> 0) >>> 0;
    recordWasmCall('ida_frame');
    return mask;
  } catch (err) {
    recordFallback('ida_frame:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

// ----------------------------------------------------------------------------
// 3. ida-pointers.js: Deref & Cast Span Scanner
// ----------------------------------------------------------------------------

export function ptrScanSpansWasm(code, elemTypeFn, opts = null) {
  const ex = getWasmExports('ida_pointers', 'hex_ptr_scan_spans', opts);
  if (!ex) return null;
  const s = String(code ?? '');
  if (!s.includes('*')) {
    recordWasmCall('ida_pointers');
    return [];
  }
  try {
    const bytes = textEncoder.encode(s);
    // Only use fast ASCII path (UTF-16 offsets == UTF-8 byte offsets); fallback cleanly on non-ASCII.
    if (bytes.length !== s.length) {
      recordFallback('ida_pointers:non_ascii');
      return null;
    }
    const maxSpans = Math.min(Math.max(bytes.length >> 2, 16), 2048);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(bytes.length) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(maxSpans * 20) >>> 0;
    if (!inPtr || !outPtr) {
      recordFallback('ida_pointers:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const rc = ex.hex_ptr_scan_spans(inPtr, bytes.length >>> 0, outPtr, maxSpans >>> 0);
    if (rc < 0) {
      recordFallback(`ida_pointers:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_pointers');
    if (rc === 0) return [];
    const dv = new DataView(ex.memory.buffer, outPtr, rc * 20);
    const rawSpans = new Array(rc);
    for (let i = 0; i < rc; i++) {
      const base = i * 20;
      const start = dv.getUint32(base, true);
      const end = dv.getUint32(base + 4, true);
      const opStart = dv.getUint32(base + 8, true);
      const typeOff = dv.getUint32(base + 12, true);
      const typeLen = dv.getUint16(base + 16, true);
      if (opStart < typeOff || (opStart - typeOff) > 0xFFFF) {
        recordFallback('ida_pointers:type_len_overflow');
        return null;
      }
      const flags = dv.getUint8(base + 19);
      const rawType = s.slice(typeOff, typeOff + typeLen).replace(/\s+/g, ' ').trim();
      rawSpans[i] = {
        kind: (flags & HEX_PTR_SPAN_DEREF) ? 'deref' : 'cast',
        start,
        end,
        opStart,
        opEnd: end,
        rawType,
        isConst: (flags & HEX_PTR_SPAN_CONST) !== 0,
        operand: s.slice(opStart, end),
        parenthesized: (flags & HEX_PTR_SPAN_PARENS) !== 0,
      };
    }
    const spans = new Array(rc);
    for (let i = 0; i < rc; i++) {
      const rs = rawSpans[i];
      spans[i] = { ...rs, elem: elemTypeFn(rs.rawType) };
    }
    return spans;
  } catch (err) {
    recordFallback('ida_pointers:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

// ----------------------------------------------------------------------------
// 4. ida-names.js: Hex Flag Scanner & Safe Pointer Hex Context
// ----------------------------------------------------------------------------

export function namesScanHexFlagsWasm(code, opts = null) {
  const ex = getWasmExports('ida_names', 'hex_names_scan_hex_flags', opts);
  if (!ex) return null;
  const s = String(code ?? '');
  if (!s.includes('0x') && !s.includes('0X')) {
    recordWasmCall('ida_names');
    return 0;
  }
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(bytes.length) >>> 0;
    if (!ptr) {
      recordFallback('ida_names:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const flags = ex.hex_names_scan_hex_flags(ptr, bytes.length >>> 0) >>> 0;
    recordWasmCall('ida_names');
    return flags;
  } catch (err) {
    recordFallback('ida_names:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function namesIsSafePtrHexWasm(code, start, end, opts = null) {
  const ex = getWasmExports('ida_names', 'hex_names_is_safe_ptr_hex', opts);
  if (!ex) return null;
  const s = String(code ?? '');
  try {
    const bytes = textEncoder.encode(s);
    if (bytes.length !== s.length) {
      recordFallback('ida_names:non_ascii');
      return null;
    }
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    if (!ptr) {
      recordFallback('ida_names:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < 0 || start > bytes.length || end > bytes.length) {
      recordFallback('ida_names:bounds_range');
      return null;
    }
    const ok = ex.hex_names_is_safe_ptr_hex(ptr, bytes.length >>> 0, start >>> 0, end >>> 0) >>> 0;
    recordWasmCall('ida_names');
    return ok !== 0;
  } catch (err) {
    recordFallback('ida_names:wasm_exception', err);
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}
