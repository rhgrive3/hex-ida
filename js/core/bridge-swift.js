/**
 * Swift 5 Metadata Method Resolver JS <-> WASM Bridge (WASM-first, fail-closed).
 *
 * Delegates ARM64 3-mode thunk/wrapper unwrapping and vtable label resolution
 * to wasm/hex_engine.wasm with <= 128 KiB scratch framing and fail-closed
 * telemetry under domain `swift_metadata`.
 */
import { isRetiredEngine, recordBridgeFailure, resetScratchSafe } from './wasm-scratch.js';
import * as wasmModuleApi from './hex-engine-wasm.js';
import { recordWasmCall, recordFallback } from './wasm-telemetry.js';

const DOMAIN = 'swift_metadata';

export const SWIFT_THUNK_MODE_WITNESS = 0;
export const SWIFT_THUNK_MODE_DEINIT = 1;
export const SWIFT_THUNK_MODE_INIT = 2;

export const SWIFT_ARCH_FLAG_ARM64_32 = 1 << 0;
export const SWIFT_ARCH_FLAG_ALLOW_UNVERIFIED_STUB = 1 << 1;

const MAX_THUNK_BATCH = 1024;
const MAX_VTABLE_BATCH = 2048;
const MAX_STUB_RANGES = 1024;
const MAX_SCRATCH_BATCH_BYTES = 128 * 1024;
const SIZEOF_THUNK_REQ = 24;
const SIZEOF_THUNK_OUT = 16;
const SIZEOF_STUB_RANGE = 16;
const SIZEOF_VTABLE_REC = 8;

function noteFallback(reason, err = undefined, ex = null) {
  const key = `${DOMAIN}:${reason}`;
  if (ex) recordBridgeFailure(ex, key, err);
  else recordFallback(key, err);
  return null;
}

function getExportsSafe() {
  if (!wasmModuleApi || typeof wasmModuleApi.getHexEngineExports !== 'function') {
    return null;
  }
  try {
    return wasmModuleApi.getHexEngineExports() || null;
  } catch {
    return null;
  }
}

export async function ensureSwiftWasmReady() {
  if (typeof wasmModuleApi.initHexEngineWasmAsync === 'function') {
    try {
      await wasmModuleApi.initHexEngineWasmAsync();
    } catch {
      /* fail-closed below */
    }
  }
  return getExportsSafe() !== null;
}

export async function swiftUnwrapArm64ThunkBatch(codeBuf, reqs, stubRanges = [], archFlags = 0) {
  if (!(codeBuf instanceof Uint8Array) || !Array.isArray(reqs) || reqs.length === 0) {
    return [];
  }
  await ensureSwiftWasmReady();
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_swift_unwrap_arm64_thunk_batch !== 'function') {
    return noteFallback('wasm_unavailable');
  }

  const normalizedStubs = [];
  if (Array.isArray(stubRanges)) {
    for (const r of stubRanges) {
      if (!r) continue;
      const start = r.start != null ? BigInt(r.start) : (r.vmAddr != null ? BigInt(r.vmAddr) : null);
      const end = r.end != null
        ? BigInt(r.end)
        : (start != null && r.size != null ? start + BigInt(r.size) : null);
      if (start != null && end != null && end > start) {
        normalizedStubs.push({ start, end });
      }
    }
  }
  const stubCount = Math.min(normalizedStubs.length, MAX_STUB_RANGES);
  const stubBytes = stubCount * SIZEOF_STUB_RANGE;

  const allOut = [];
  let cursor = 0;

  while (cursor < reqs.length) {
    const batch = [];
    let batchCodeBytes = 0;

    while (cursor < reqs.length && batch.length < MAX_THUNK_BATCH) {
      const r = reqs[cursor];
      const len = Math.min(64, Math.max(0, Number(r.codeLen) | 0));
      const projected =
        batchCodeBytes + len +
        (batch.length + 1) * (SIZEOF_THUNK_REQ + SIZEOF_THUNK_OUT) +
        stubBytes + 64;
      if (batch.length > 0 && projected > MAX_SCRATCH_BATCH_BYTES) break;
      let thunkVa;
      try {
        thunkVa = BigInt(r.thunkVa);
      } catch {
        return null;
      }
      batch.push({
        thunkVa,
        codeOff: r.codeOff | 0,
        codeLen: len,
        mode: (r.mode | 0) >>> 0,
      });
      batchCodeBytes += len;
      cursor += 1;
    }

    const n = batch.length;
    const allocCode = Math.max(4, batchCodeBytes);

    try {
      ex.hex_engine_scratch_reset();
      const codePtr = ex.hex_engine_scratch_alloc(allocCode) >>> 0;
      const reqsPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_THUNK_REQ) >>> 0;
      const stubsPtr = stubBytes > 0 ? (ex.hex_engine_scratch_alloc(stubBytes) >>> 0) : 0;
      const outPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_THUNK_OUT) >>> 0;
      if (!codePtr || !reqsPtr || !outPtr || (stubBytes > 0 && !stubsPtr)) {
        return noteFallback('scratch_oom');
      }

      const buf = ex.memory.buffer;
      const memU8 = new Uint8Array(buf);
      const reqDv = new DataView(buf, reqsPtr, n * SIZEOF_THUNK_REQ);
      let writeOff = 0;
      for (let i = 0; i < n; i++) {
        const r = batch[i];
        const srcStart = Math.max(0, Math.min(codeBuf.length, r.codeOff));
        const srcEnd = Math.max(srcStart, Math.min(codeBuf.length, srcStart + r.codeLen));
        const actualLen = srcEnd - srcStart;
        if (actualLen > 0) {
          memU8.set(codeBuf.subarray(srcStart, srcEnd), codePtr + writeOff);
        }
        const roff = i * SIZEOF_THUNK_REQ;
        reqDv.setBigUint64(roff + 0, r.thunkVa, true);
        reqDv.setUint32(roff + 8, writeOff, true);
        reqDv.setUint32(roff + 12, actualLen, true);
        reqDv.setUint32(roff + 16, r.mode, true);
        reqDv.setUint32(roff + 20, 0, true);
        writeOff += actualLen;
      }

      if (stubCount > 0) {
        const stubDv = new DataView(buf, stubsPtr, stubBytes);
        for (let s = 0; s < stubCount; s++) {
          const soff = s * SIZEOF_STUB_RANGE;
          stubDv.setBigUint64(soff + 0, normalizedStubs[s].start, true);
          stubDv.setBigUint64(soff + 8, normalizedStubs[s].end, true);
        }
      }

      const done = ex.hex_swift_unwrap_arm64_thunk_batch(
        codePtr,
        writeOff,
        reqsPtr,
        n,
        stubsPtr,
        stubCount,
        archFlags >>> 0,
        outPtr,
        n,
      ) >>> 0;

      const outDv = new DataView(ex.memory.buffer, outPtr, n * SIZEOF_THUNK_OUT);
      for (let i = 0; i < done; i++) {
        const o = i * SIZEOF_THUNK_OUT;
        const valid = outDv.getUint32(o + 0, true) !== 0;
        const reason = outDv.getUint32(o + 4, true);
        const targetLo = BigInt(outDv.getUint32(o + 8, true));
        const targetHi = BigInt(outDv.getUint32(o + 12, true));
        const targetVa = targetLo | (targetHi << 32n);
        allOut.push({ valid, reason, targetVa: valid ? targetVa : null });
      }
      recordWasmCall(DOMAIN);
    } catch (err) {
      return noteFallback('wasm_exception', err, ex);
    } finally {
      resetScratchSafe(ex, DOMAIN);
    }
    // #10139: a cleanup trap also ends the batch before the next WASM call.
    if (isRetiredEngine(ex)) return null;
  }

  return allOut;
}

export async function swiftResolveVtableLabelsBatch(methods) {
  if (!Array.isArray(methods) || methods.length === 0) return [];
  await ensureSwiftWasmReady();
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_swift_resolve_vtable_labels_batch !== 'function') {
    return noteFallback('wasm_unavailable');
  }

  const allOut = [];
  let cursor = 0;
  let initOffset = 0;
  while (cursor < methods.length) {
    const n = Math.min(methods.length - cursor, MAX_VTABLE_BATCH);
    const bytes = n * SIZEOF_VTABLE_REC;
    try {
      ex.hex_engine_scratch_reset();
      const inPtr = ex.hex_engine_scratch_alloc(bytes) >>> 0;
      const outPtr = ex.hex_engine_scratch_alloc(bytes) >>> 0;
      if (!inPtr || !outPtr) {
        return noteFallback('scratch_oom');
      }
      const inDv = new DataView(ex.memory.buffer, inPtr, bytes);
      for (let i = 0; i < n; i++) {
        const m = methods[cursor + i];
        const o = i * SIZEOF_VTABLE_REC;
        inDv.setUint32(o + 0, (m?.flags ?? 0) >>> 0, true);
        inDv.setUint32(o + 4, (m?.index ?? (cursor + i)) >>> 0, true);
      }
      const done = ex.hex_swift_resolve_vtable_labels_batch(inPtr, n, outPtr, n) >>> 0;
      const outDv = new DataView(ex.memory.buffer, outPtr, bytes);
      let batchInits = 0;
      for (let i = 0; i < done; i++) {
        const o = i * SIZEOF_VTABLE_REC;
        const labelKind = outDv.getUint16(o + 0, true);
        const fieldIdx = outDv.getUint16(o + 2, true);
        const rawInitOrdinal = outDv.getUint16(o + 4, true);
        const isInit = rawInitOrdinal !== 0xffff;
        const initOrdinal = isInit ? Math.min(0xfffe, rawInitOrdinal + initOffset) : 0xffff;
        if (isInit) batchInits += 1;
        const flags = outDv.getUint16(o + 6, true);
        allOut.push({
          labelKind,
          fieldIdx,
          initOrdinal,
          isInstance: (flags & 1) !== 0,
          isDynamic: (flags & 2) !== 0,
          isAsync: (flags & 4) !== 0,
        });
      }
      initOffset += batchInits;
      recordWasmCall(DOMAIN);
    } catch (err) {
      return noteFallback('wasm_exception', err, ex);
    } finally {
      resetScratchSafe(ex, DOMAIN);
    }
    // #10139: a cleanup trap also ends the batch before the next WASM call.
    if (isRetiredEngine(ex)) return null;
    cursor += n;
  }

  return allOut;
}

const SIZEOF_ACCESSOR_REQ = 24;
const SIZEOF_ACCESSOR_RES = 24;

export async function swiftInspectMetadataAccessorBatch(codeBuf, reqs) {
  if (!(codeBuf instanceof Uint8Array) || !Array.isArray(reqs) || reqs.length === 0) {
    return [];
  }
  await ensureSwiftWasmReady();
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_swift_inspect_metadata_accessor_batch !== 'function') {
    return noteFallback('wasm_unavailable');
  }

  const allOut = [];
  let cursor = 0;

  while (cursor < reqs.length) {
    const batch = [];
    let batchCodeBytes = 0;

    while (cursor < reqs.length && batch.length < MAX_THUNK_BATCH) {
      const r = reqs[cursor];
      const len = Math.min(64, Math.max(0, Number(r.codeLen) | 0));
      const projected =
        batchCodeBytes + len +
        (batch.length + 1) * (SIZEOF_ACCESSOR_REQ + SIZEOF_ACCESSOR_RES) +
        64;
      if (batch.length > 0 && projected > MAX_SCRATCH_BATCH_BYTES) break;
      let accessorVa;
      let descriptorVa;
      try {
        accessorVa = BigInt(r.accessorVa);
        descriptorVa = r.descriptorVa != null ? BigInt(r.descriptorVa) : 0n;
      } catch {
        return null;
      }
      batch.push({
        accessorVa,
        codeOff: r.codeOff | 0,
        codeLen: len,
        descriptorVa,
      });
      batchCodeBytes += len;
      cursor += 1;
    }

    const n = batch.length;
    const allocCode = Math.max(4, batchCodeBytes);

    try {
      ex.hex_engine_scratch_reset();
      const codePtr = ex.hex_engine_scratch_alloc(allocCode) >>> 0;
      const reqsPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_ACCESSOR_REQ) >>> 0;
      const outPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_ACCESSOR_RES) >>> 0;
      if (!codePtr || !reqsPtr || !outPtr) {
        return noteFallback('scratch_oom');
      }

      const buf = ex.memory.buffer;
      const memU8 = new Uint8Array(buf);
      const reqDv = new DataView(buf, reqsPtr, n * SIZEOF_ACCESSOR_REQ);
      let writeOff = 0;
      for (let i = 0; i < n; i++) {
        const r = batch[i];
        const srcStart = Math.max(0, Math.min(codeBuf.length, r.codeOff));
        const srcEnd = Math.max(srcStart, Math.min(codeBuf.length, srcStart + r.codeLen));
        const actualLen = srcEnd - srcStart;
        if (actualLen > 0) {
          memU8.set(codeBuf.subarray(srcStart, srcEnd), codePtr + writeOff);
        }
        const roff = i * SIZEOF_ACCESSOR_REQ;
        reqDv.setBigUint64(roff + 0, r.accessorVa, true);
        reqDv.setUint32(roff + 8, writeOff, true);
        reqDv.setUint32(roff + 12, actualLen, true);
        reqDv.setBigUint64(roff + 16, r.descriptorVa, true);
        writeOff += actualLen;
      }

      const done = ex.hex_swift_inspect_metadata_accessor_batch(
        codePtr,
        writeOff,
        reqsPtr,
        n,
        outPtr,
        n,
      ) >>> 0;
      if (done === 0xffffffff) {
        return noteFallback('wasm_invalid_result');
      }

      const outDv = new DataView(ex.memory.buffer, outPtr, n * SIZEOF_ACCESSOR_RES);
      for (let i = 0; i < done; i++) {
        const o = i * SIZEOF_ACCESSOR_RES;
        const staticMetadataVa = outDv.getBigUint64(o + 0, true);
        const genericInstantiatorVa = outDv.getBigUint64(o + 8, true);
        const kindFlags = outDv.getUint32(o + 16, true);
        const staticMetadataFound = (kindFlags & 1) !== 0 && staticMetadataVa !== 0n;
        const genericInstantiatorFound = (kindFlags & 2) !== 0 && genericInstantiatorVa !== 0n;
        allOut.push({
          staticMetadataFound,
          staticMetadataVa: staticMetadataFound ? staticMetadataVa : null,
          genericInstantiatorFound,
          genericInstantiatorVa: genericInstantiatorFound ? genericInstantiatorVa : null,
          hasObjcOptSelf: (kindFlags & 4) !== 0,
          kindFlags,
        });
      }
      recordWasmCall(DOMAIN);
    } catch (err) {
      return noteFallback('wasm_exception', err, ex);
    } finally {
      resetScratchSafe(ex, DOMAIN);
    }
    // #10139: a cleanup trap also ends the batch before the next WASM call.
    if (isRetiredEngine(ex)) return null;
  }

  return allOut;
}
