/**
 * ARM64 Read-Modify-Write (+ Clamp) field scanner.
 * WASM-accelerated via `hex_scan_arm64_rmw_fields` with 1:1 JS fallback parity.
 */
import { autoMerge, RMW } from './auto-scan-merge.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { isRetiredEngine, withScannerScratch } from '../core/wasm-scratch.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';
import { scanArm64RmwCore } from './arm64-insn-bits.js';

const SCRATCH_CHUNK_MAX = 1152 * 1024;
const OVERLAP = 128; // multiple of 8 (32 ARM64 instructions)
const SAFE_MAX_OUT = 262144;
const CHUNK_MAX_OUT = 16384; // 320KB/chunk (16384 * 20B)
const MAX_BISECT_DEPTH = 12;
const DEFAULT_MAX_OUT = 65536;
const RMW_HIT_BYTES = 20;

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return null;
}

function isArm64Arch(arch) {
  if (arch == null || arch === '') return true;
  const norm = String(arch).trim().toLowerCase();
  return norm === '' || norm === 'arm64' || norm === 'aarch64' || norm === 'arm64e' || norm === 'arm64_32';
}

function normalizeEngineOpts(opts) {
  if (!opts || typeof opts !== 'object') return null;
  if (opts.engine != null && opts._engine == null) {
    return { ...opts, _engine: opts.engine };
  }
  return opts;
}

function resolveWasmExports(opts, engineOpts) {
  if (getEngineMode(engineOpts) === 'js') {
    recordFallback('rmw_scanner:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('rmw_scanner:no_bulk_memory');
    return null;
  }
  try {
    const ex = opts && opts.wasmExports ? opts.wasmExports : getHexEngineExports(engineOpts);
    if (
      !ex
      || isRetiredEngine(ex)
      || !ex.memory
      || !(ex.memory.buffer instanceof ArrayBuffer)
      || typeof ex.hex_scan_arm64_rmw_fields !== 'function'
      || typeof ex.hex_engine_scratch_alloc !== 'function'
      || typeof ex.hex_engine_scratch_reset !== 'function'
    ) {
      recordFallback('rmw_scanner:exports_missing');
      return null;
    }
    return ex;
  } catch {
    recordFallback('rmw_scanner:init_error');
    return null;
  }
}

function resolveChunkSize(chunkSize) {
  if (Number.isFinite(chunkSize) && chunkSize > 0) {
    const aligned = Math.floor(chunkSize) & ~3;
    return Math.min(SCRATCH_CHUNK_MAX, Math.max(16, aligned));
  }
  return SCRATCH_CHUNK_MAX;
}

function popcount8(v) {
  let x = v & 0xFF;
  let c = 0;
  while (x) {
    x &= (x - 1);
    c++;
  }
  return c;
}

function makeOverlapKey(loadOff, storeOff) {
  const delta = storeOff - loadOff;
  if (delta >= 0 && delta < 128) {
    return loadOff * 128 + delta;
  }
  return `${loadOff}:${storeOff}`;
}

function insertBoundaryHit(target, seen, rec) {
  const key = makeOverlapKey(rec.loadOff, rec.storeOff);
  const prevIdx = seen.get(key);
  if (prevIdx !== undefined) {
    const prev = target[prevIdx];
    if (popcount8(rec.flags) > popcount8(prev.flags) || (!prev.clamped && rec.clamped)) {
      target[prevIdx] = rec;
    }
    return;
  }
  seen.set(key, target.length);
  target.push(rec);
}

function mergeChunkHits(target, seen, chunkHits, chunkStart, dedupLeft, dedupRight) {
  for (let i = 0; i < chunkHits.length; i++) {
    const h = chunkHits[i];
    const loadOff = h.loadOff + chunkStart;
    const storeOff = h.storeOff + chunkStart;
    const rec = {
      loadOff,
      storeOff,
      arithOff: h.arithOff + chunkStart,
      disp: h.disp,
      baseReg: h.baseReg,
      opKind: h.opKind,
      clamped: h.clamped,
      isFloat: h.isFloat,
      width: h.width,
      flags: h.flags,
    };
    if (!seen || (loadOff >= dedupLeft && storeOff < dedupRight)) {
      target.push(rec);
    } else {
      insertBoundaryHit(target, seen, rec);
    }
  }
}

function decodeAndMergeWasmHits(buffer, outPtr, count, chunkStart, dedupLeft, dedupRight, target, seen) {
  if (count === 0) return;
  const u32 = new Uint32Array(buffer, outPtr, count * 5);
  const i32 = new Int32Array(buffer, outPtr, count * 5);
  const u8 = new Uint8Array(buffer, outPtr, count * RMW_HIT_BYTES);
  for (let i = 0; i < count; i++) {
    const wIdx = i * 5;
    const bIdx = i * RMW_HIT_BYTES;
    const loadOff = u32[wIdx] + chunkStart;
    const storeOff = u32[wIdx + 1] + chunkStart;
    const disp = i32[wIdx + 2];
    const baseReg = u8[bIdx + 12];
    const opKind = u8[bIdx + 13];
    const flags = u8[bIdx + 14];
    const width = u8[bIdx + 15];
    const arithOff = u32[wIdx + 4] + chunkStart;
    const rec = {
      loadOff,
      storeOff,
      arithOff,
      disp,
      baseReg,
      opKind,
      clamped: (flags & 1) !== 0,
      isFloat: (flags & 2) !== 0,
      width,
      flags,
    };
    if (!seen || (loadOff >= dedupLeft && storeOff < dedupRight)) {
      target.push(rec);
    } else {
      insertBoundaryHit(target, seen, rec);
    }
  }
}

function runChunkedScan(u8, maxOut, effChunkSize, scanChunk, autoWasm=false) {
  let hits = [];
  const seen = autoWasm ? null : new Map();
  let truncated = false;

  const effOverlap = effChunkSize > OVERLAP
    ? OVERLAP
    : Math.max(4, Math.min(OVERLAP, (effChunkSize - 4) & ~3));
  const alignMask = ~3;
  const minBisectLen = Math.max((effOverlap * 4) & alignMask, 256);
  const chunkMaxOut = Math.min(CHUNK_MAX_OUT, maxOut + 1);

  function scanRange(start, end, depth, leftOverlap, rightOverlap) {
    const chunkLen = end - start;
    if (chunkLen < 4) return true;

    const dedupLeft = start + leftOverlap;
    const dedupRight = end - rightOverlap;
    const chunk = u8.subarray(start, end);
    const mid = (start + Math.floor(chunkLen / 2)) & alignMask;
    const leftEnd = Math.min(end, (mid + effOverlap) & alignMask);
    const rightStart = Math.max(start, (mid - effOverlap) & alignMask);
    const canBisect = chunkMaxOut === CHUNK_MAX_OUT
      && depth < MAX_BISECT_DEPTH
      && chunkLen > minBisectLen
      && leftEnd < end
      && rightStart > start;
    const count = scanChunk(chunk, chunkMaxOut, start, dedupLeft, dedupRight, hits, seen, canBisect);
    if (count < 0) {
      return false;
    }

    if (canBisect && count >= CHUNK_MAX_OUT) {
      const bisectOverlap = leftEnd - rightStart;
      if (!scanRange(start, leftEnd, depth + 1, leftOverlap, bisectOverlap)) return false;
      if (!scanRange(rightStart, end, depth + 1, bisectOverlap, rightOverlap)) return false;
      return true;
    }

    if (count >= chunkMaxOut) {
      truncated = true;
    }
    return true;
  }

  let chunkStart = 0;
  while (chunkStart < u8.length) {
    const chunkEnd = Math.min(u8.length, chunkStart + effChunkSize);
    const chunkLen = chunkEnd - chunkStart;
    if (chunkLen < 4) break;

    const leftOverlap = chunkStart > 0 ? effOverlap : 0;
    const rightOverlap = chunkEnd < u8.length ? effOverlap : 0;
    if (!scanRange(chunkStart, chunkEnd, 0, leftOverlap, rightOverlap)) {
      return null;
    }
    if (chunkEnd >= u8.length) break;
    chunkStart = chunkEnd - effOverlap;
  }

  if (autoWasm) hits = autoMerge(hits, RMW);
  else hits.sort((a, b) => (a.loadOff - b.loadOff) || (a.storeOff - b.storeOff));
  if (hits.length > maxOut) {
    hits.length = maxOut;
    truncated = true;
  }

  return { hits, truncated };
}

export function scanArm64RmwFields(bytes, opts = {}) {
  const {
    arch = 'arm64',
    maxOut: rawMaxOut = DEFAULT_MAX_OUT,
    chunkSize,
  } = opts || {};

  if (!isArm64Arch(arch)) {
    return { hits: [], engine: 'js', truncated: false, unsupportedArch: true };
  }

  const maxOut = (rawMaxOut != null && rawMaxOut !== '' && Number.isFinite(Number(rawMaxOut)))
    ? Math.max(0, Math.min(SAFE_MAX_OUT, Math.floor(Number(rawMaxOut))))
    : DEFAULT_MAX_OUT;

  const u8 = toU8(bytes);
  if (!u8 || u8.length < 4 || maxOut === 0) {
    return { hits: [], engine: 'js', truncated: false, unsupportedArch: false };
  }

  const effChunkSize = resolveChunkSize(chunkSize);
  const engineOpts = normalizeEngineOpts(opts);
  const ex = resolveWasmExports(opts, engineOpts);

  if (ex) {
    try {
      const wasmResult = runChunkedScan(u8, maxOut, effChunkSize, (chunk, chunkMaxOut, start, dedupLeft, dedupRight, target, seen, canBisect) => {
        return withScannerScratch(ex, 'rmw_scanner', () => {
          const inPtr = ex.hex_engine_scratch_alloc(chunk.length) >>> 0;
          const outPtr = ex.hex_engine_scratch_alloc(chunkMaxOut * RMW_HIT_BYTES) >>> 0;
          if (inPtr === 0 || outPtr === 0) {
            recordFallback('rmw_scanner:oom');
            return -1;
          }
          new Uint8Array(ex.memory.buffer, inPtr, chunk.length).set(chunk);
          const count = ex.hex_scan_arm64_rmw_fields(inPtr, chunk.length, outPtr, chunkMaxOut) >>> 0;
          if (!(canBisect && count >= CHUNK_MAX_OUT)) {
            decodeAndMergeWasmHits(ex.memory.buffer, outPtr, count, start, dedupLeft, dedupRight, target, seen);
          }
          return count;
        });
      }, opts.autoWasm);

      if (wasmResult !== null) {
        recordWasmCall('rmw_scanner');
        return {
          hits: wasmResult.hits,
          engine: 'wasm',
          truncated: wasmResult.truncated,
          unsupportedArch: false,
        };
      }
    } catch {
      recordFallback('rmw_scanner:scan_failed');
    }
  }

  if (opts?.autoWasm) autoWasmRequired('rmw_scanner', 'hex_scan_arm64_rmw_fields');
  const jsResult = runChunkedScan(u8, maxOut, effChunkSize, (chunk, chunkMaxOut, start, dedupLeft, dedupRight, target, seen, canBisect) => {
    const chunkHits = scanArm64RmwCore(chunk, chunkMaxOut, true).hits;
    if (!(canBisect && chunkHits.length >= CHUNK_MAX_OUT)) {
      mergeChunkHits(target, seen, chunkHits, start, dedupLeft, dedupRight);
    }
    return chunkHits.length;
  });

  return {
    hits: jsResult.hits,
    engine: 'js',
    truncated: jsResult.truncated,
    unsupportedArch: false,
  };
}
