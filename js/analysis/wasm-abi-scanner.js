/**
 * ARM64 ABI argument, return-type, and stack-frame inference engine.
 * WASM-accelerated via `hex_infer_arm64_abi_v2` (with v1 `hex_infer_arm64_abi`
 * compatibility fallback) and 1:1 parity JS fallback.
 */
import { tryEnsureWasmMemoryCapacity } from '../core/wasm-page-broker.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';
import {
  readU32LE,
  isRet,
  isStpFpLr,
  decodeSubSpImm,
  decodeRegUsage,
} from './arm64-insn-bits.js';

export const SCRATCH_CHUNK_MAX = 960 * 1024; // 960 KiB (inside 1.5 MiB WASM scratch arena with output headroom)

export const ABI_RET_KIND = Object.freeze({
  VOID: 0,
  I32: 1,
  I64: 2,
  F32: 3,
  F64: 4,
});

/** Little-endian ASCII "ABI2" magic for `hex_infer_arm64_abi_v2` output header. */
export const ABI_V2_MAGIC = 0x32494241;
export const ABI_V2_VERSION = 2;
export const ABI_V2_HEADER_BYTES = 56;
export const ABI_V2_ARG_ENTRY_BYTES = 8;
export const ABI_V2_OUT_BUFFER_BYTES = 256;

export const ABI_V2_RET_CLASS = Object.freeze({
  VOID: 0,
  GPR1: 1,
  GPR2: 2,
  FP_SCALAR: 3,
  HFA_HVA: 4,
  HFA: 4,
  HVA: 4,
  SRET_X8: 5,
  SRET: 5,
  SWIFT_MULTI: 6,
});

export const ABI_V2_ARG_CLASS = Object.freeze({
  GPR: 0,
  FPR: 1,
  STACK: 2,
});

export const ABI_V2_COMPLETENESS_CODE = Object.freeze({
  COMPLETE: 0,
  EXACT: 0,
  PARTIAL: 1,
  TRUNCATED: 2,
  UNKNOWN: 255,
});

export const ABI_V2_COMPLETENESS = Object.freeze({
  UNKNOWN: 'unknown',
  EXACT: 'exact',
  PARTIAL: 'partial',
  TRUNCATED: 'truncated',
});

const COMPLETENESS_BY_CODE = Object.freeze([
  ABI_V2_COMPLETENESS.EXACT,
  ABI_V2_COMPLETENESS.PARTIAL,
  ABI_V2_COMPLETENESS.TRUNCATED,
]);

const MAX_PASS_A_INSNS = 128;
const MAX_FUNC_INSNS = 4096;
const MAX_RET_LOOKBACK = 8;
const OUT_STRUCT_BYTES = 24;

/**
 * Decode numeric v2 completeness code to canonical string state.
 * Unknown codes fail closed to `'unknown'`.
 * @param {number} code
 * @returns {'unknown'|'exact'|'partial'|'truncated'}
 */
export function decodeAbiCompleteness(code) {
  if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code < COMPLETENESS_BY_CODE.length) {
    return COMPLETENESS_BY_CODE[code];
  }
  return ABI_V2_COMPLETENESS.UNKNOWN;
}

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return null;
}

function isArm64Arch(arch) {
  if (arch == null || arch === '') return true;
  const norm = String(arch).trim().toLowerCase();
  if (!norm) return true;
  return norm === 'arm64' || norm === 'aarch64' || norm === 'arm64e' || norm === 'arm64_32';
}

function makeEmptyResult({ engine = 'js', truncated = false, unsupportedArch = false } = {}) {
  return {
    valid: false,
    gpArgMask: 0,
    fpArgMask: 0,
    gpPtrMask: 0,
    gpArgCount: 0,
    fpArgCount: 0,
    retKind: 0,
    hasFrame: false,
    hasThis: false,
    hasX8Sret: false,
    stackFrameBytes: 0,
    insnScanned: 0,
    engine,
    truncated,
    unsupportedArch,
  };
}

function popcountU32(v) {
  let x = v >>> 0;
  let c = 0;
  while (x !== 0) {
    x = (x & (x - 1)) >>> 0;
    c += 1;
  }
  return c;
}

function normalizeEngineOpts(opts) {
  if (!opts || typeof opts !== 'object') return null;
  if (opts._engine != null) return opts;
  if (opts.engine != null) return { ...opts, _engine: opts.engine };
  return opts;
}

function hasAbiWasmExport(ex) {
  if (!ex || typeof ex !== 'object') return false;
  return typeof ex.hex_infer_arm64_abi_v2 === 'function' || typeof ex.hex_infer_arm64_abi === 'function';
}

function getWasmExports(opts) {
  const modeOpts = normalizeEngineOpts(opts);
  if (getEngineMode(modeOpts) === 'js') {
    recordFallback('abi_scanner:wasm_disabled');
    return null;
  }
  if (opts && hasAbiWasmExport(opts.wasmExports)) {
    return opts.wasmExports;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('abi_scanner:no_bulk_memory');
    return null;
  }
  try {
    const ex = getHexEngineExports(modeOpts);
    if (!hasAbiWasmExport(ex)) {
      recordFallback('abi_scanner:exports_missing');
      return null;
    }
    return ex;
  } catch {
    recordFallback('abi_scanner:init_error');
    return null;
  }
}

function allocWasmBuffers(ex, codeLen, outBytes = OUT_STRUCT_BYTES) {
  if (typeof ex.hex_engine_scratch_alloc === 'function' && typeof ex.hex_engine_scratch_reset === 'function') {
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(codeLen) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outBytes) >>> 0;
    if (!inPtr || !outPtr) return null;
    return { inPtr, outPtr };
  }
  if (ex.__heap_base != null && ex.memory && ex.memory.buffer) {
    const rawBase = typeof ex.__heap_base === 'object' ? ex.__heap_base.value : Number(ex.__heap_base);
    if (!Number.isFinite(rawBase) || rawBase < 0) return null;
    const inPtr = (((rawBase >>> 0) + 7) & ~7) >>> 0;
    const outPtr = ((inPtr + codeLen + 7) & ~7) >>> 0;
    const needed = outPtr + outBytes;
    if (needed > ex.memory.buffer.byteLength) {
      if (!tryEnsureWasmMemoryCapacity(ex.memory, needed, 'wasm-abi-scanner')) {
        return null;
      }
    }
    if (needed > ex.memory.buffer.byteLength) return null;
    return { inPtr, outPtr };
  }
  return null;
}

/**
 * Decode a `hex_infer_arm64_abi_v2` binary output struct from WASM linear memory.
 *
 * Wire layout (little-endian, matches C++ `HexArm64AbiScanV2` 56-byte struct + optional 8-byte arg descriptors):
 *   +0x00 u32 magic              (0x32494241 = "ABI2")
 *   +0x04 u32 version            (2)
 *   +0x08 u32 size               (total written bytes, >= 56)
 *   +0x0C u32 gp_arg_mask
 *   +0x10 u32 fp_arg_mask
 *   +0x14 u32 gp_ptr_mask
 *   +0x18 u32 fp_ret_mask
 *   +0x1C u32 gp_ret_mask
 *   +0x20 u32 stack_frame_bytes
 *   +0x24 u32 stack_arg_bytes
 *   +0x28 u32 insn_scanned
 *   +0x2C u32 total_insns
 *   +0x30 u8  ret_kind
 *   +0x31 u8  ret_class          (ABI_V2_RET_CLASS)
 *   +0x32 u8  flags              (bit0=hasFrame, bit1=hasThis, bit2=hasX8Sret, bit3=hasSwiftSelf, bit4=hasSwiftError, bit5=hasSwiftAsync)
 *   +0x33 u8  gp_arg_count
 *   +0x34 u8  fp_arg_count
 *   +0x35 u8  variadic_evidence
 *   +0x36 u8  completeness       (ABI_V2_COMPLETENESS_CODE: 0=complete/exact, 1=partial, 2=truncated)
 *   +0x37 u8  reserved
 *   +0x38 [optional trailing 8B arg descriptors when size > 56]
 *
 * @param {ArrayBuffer} buffer
 * @param {number} byteOffset
 * @param {{ truncated?: boolean, maxBytes?: number }} [opts]
 * @returns {Record<string, any> | null}
 */
export function decodeArm64AbiV2Buffer(buffer, byteOffset, { truncated = false, maxBytes = ABI_V2_OUT_BUFFER_BYTES } = {}) {
  if (!(buffer instanceof ArrayBuffer)) return null;
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset + ABI_V2_HEADER_BYTES > buffer.byteLength) {
    return null;
  }

  const effMaxBytes = Number.isFinite(maxBytes) && maxBytes >= 0
    ? Math.floor(maxBytes)
    : ABI_V2_OUT_BUFFER_BYTES;
  const availBytes = Math.min(effMaxBytes, buffer.byteLength - byteOffset);
  if (!Number.isFinite(availBytes) || availBytes < ABI_V2_HEADER_BYTES) return null;

  const dv = new DataView(buffer, byteOffset, availBytes);
  const magic = dv.getUint32(0x00, true);
  const version = dv.getUint32(0x04, true);
  const size = dv.getUint32(0x08, true);

  if (magic !== ABI_V2_MAGIC || version !== ABI_V2_VERSION) return null;
  if (size < ABI_V2_HEADER_BYTES || size > availBytes) return null;

  const gpArgMask = dv.getUint32(0x0C, true);
  const fpArgMask = dv.getUint32(0x10, true);
  const gpPtrMask = dv.getUint32(0x14, true);
  const fpRetMask = dv.getUint32(0x18, true);
  const gpRetMask = dv.getUint32(0x1C, true);
  const stackFrameBytes = dv.getUint32(0x20, true);
  const stackArgBytes = dv.getUint32(0x24, true);
  const insnScanned = dv.getUint32(0x28, true);
  const totalInsns = dv.getUint32(0x2C, true);

  const retKind = dv.getUint8(0x30);
  const retClass = dv.getUint8(0x31);
  const flags = dv.getUint8(0x32);
  const gpArgCount = dv.getUint8(0x33);
  const fpArgCount = dv.getUint8(0x34);
  const variadicEvidence = dv.getUint8(0x35);
  const rawCompleteness = decodeAbiCompleteness(dv.getUint8(0x36));

  const trailingArgCount = Math.floor((size - ABI_V2_HEADER_BYTES) / ABI_V2_ARG_ENTRY_BYTES);
  /** @type {Array<{ argClass: number, widthBytes: number, extKind: number, regIndex: number, stackOffset: number }>} */
  const args = [];
  for (let i = 0; i < trailingArgCount; i += 1) {
    const off = ABI_V2_HEADER_BYTES + i * ABI_V2_ARG_ENTRY_BYTES;
    args.push({
      argClass: dv.getUint8(off),
      widthBytes: dv.getUint8(off + 1),
      extKind: dv.getUint8(off + 2),
      regIndex: dv.getUint8(off + 3),
      stackOffset: dv.getUint32(off + 4, true),
    });
  }

  const effectiveTruncated = Boolean(truncated) || rawCompleteness === ABI_V2_COMPLETENESS.TRUNCATED;
  const completeness = effectiveTruncated
    ? ABI_V2_COMPLETENESS.TRUNCATED
    : rawCompleteness;

  return {
    valid: true,
    abiVersion: 2,
    magic,
    version,
    size,
    gpArgMask,
    fpArgMask,
    gpPtrMask,
    fpRetMask,
    gpRetMask,
    gpArgCount,
    fpArgCount,
    retKind,
    retClass,
    hasFrame: (flags & 1) !== 0,
    hasThis: (flags & 2) !== 0,
    hasX8Sret: (flags & 4) !== 0,
    hasSwiftSelf: (flags & 8) !== 0,
    hasSwiftError: (flags & 16) !== 0,
    hasSwiftAsync: (flags & 32) !== 0,
    stackFrameBytes,
    stackArgBytes,
    insnScanned,
    totalInsns,
    variadicEvidence,
    completeness,
    args,
    engine: 'wasm',
    truncated: effectiveTruncated,
    unsupportedArch: false,
  };
}

function inferArm64AbiJs(u8, truncated) {
  const totalInsns = Math.min(u8.length >>> 2, MAX_FUNC_INSNS);
  const passALimit = Math.min(totalInsns, MAX_PASS_A_INSNS);

  let gpArgMask = 0;
  let fpArgMask = 0;
  let gpPtrMask = 0;
  let writtenGp = 0;
  let writtenFp = 0;
  let stackFrameBytes = 0;
  let hasFrame = false;
  let hasX8Sret = false;

  for (let i = 0; i < passALimit; i += 1) {
    const w = readU32LE(u8, i * 4);
    if (isStpFpLr(w)) {
      hasFrame = true;
    }
    const subBytes = decodeSubSpImm(w);
    if (subBytes >= 0) {
      stackFrameBytes = (stackFrameBytes + subBytes) >>> 0;
    }

    const ru = decodeRegUsage(w);
    const liveGpRead = (ru.gpRead & (~writtenGp >>> 0)) >>> 0;
    const liveFpRead = (ru.fpRead & (~writtenFp >>> 0)) >>> 0;
    const liveGpBase = (ru.gpBaseRead & (~writtenGp >>> 0)) >>> 0;

    gpArgMask = (gpArgMask | (liveGpRead & 0xFF)) >>> 0;
    fpArgMask = (fpArgMask | (liveFpRead & 0xFF)) >>> 0;
    gpPtrMask = (gpPtrMask | (liveGpBase & 0xFF)) >>> 0;
    if ((liveGpBase & (1 << 8)) !== 0) {
      hasX8Sret = true;
    }

    writtenGp = (writtenGp | ru.gpWrite) >>> 0;
    writtenFp = (writtenFp | ru.fpWrite) >>> 0;

    if (ru.isCall || ru.isRet || ru.isBranch) {
      break;
    }
  }

  let retKind = 0;
  for (let i = 0; i < totalInsns; i += 1) {
    const w = readU32LE(u8, i * 4);
    if (!isRet(w)) continue;

    let pathRetKind = 0;
    for (let step = 0; step < MAX_RET_LOOKBACK && i > step; step += 1) {
      const j = i - 1 - step;
      const pw = readU32LE(u8, j * 4);
      const pru = decodeRegUsage(pw);
      if (pru.isCall || pru.isRet || pru.isBranch) {
        break;
      }
      if (pru.retWriteKind !== 0) {
        pathRetKind = pru.retWriteKind;
        break;
      }
    }
    if (pathRetKind > retKind) {
      retKind = pathRetKind;
    }
  }

  const hasThis = (gpPtrMask & 1) !== 0;
  return {
    valid: true,
    gpArgMask,
    fpArgMask,
    gpPtrMask,
    gpArgCount: popcountU32(gpArgMask),
    fpArgCount: popcountU32(fpArgMask),
    retKind,
    hasFrame,
    hasThis,
    hasX8Sret,
    stackFrameBytes,
    insnScanned: totalInsns,
    engine: 'js',
    truncated,
    unsupportedArch: false,
  };
}

/**
 * Infer ARM64 ABI signature (argument masks, pointer/this detection, x8 sret,
 * return type, stack frame) from raw machine code bytes.
 * Uses `hex_infer_arm64_abi_v2` when exported by WASM, falling back cleanly
 * to v1 (`hex_infer_arm64_abi`, 24B output) and JS parity fallback.
 * @param {any} bytes
 * @param {any} [opts]
 */
export function inferArm64Abi(bytes, opts = {}) {
  const arch = opts && (opts.arch ?? opts.architecture);
  if (!isArm64Arch(arch)) {
    return makeEmptyResult({ engine: 'js', truncated: false, unsupportedArch: true });
  }

  const raw = toU8(bytes);
  if (!raw || raw.length < 4) {
    return makeEmptyResult({ engine: 'js', truncated: false, unsupportedArch: false });
  }

  const truncated = raw.length > SCRATCH_CHUNK_MAX;
  const u8 = truncated ? raw.subarray(0, SCRATCH_CHUNK_MAX) : raw;

  const ex = getWasmExports(opts);
  if (ex && ex.memory && ex.memory.buffer) {
    if (typeof ex.hex_infer_arm64_abi_v2 === 'function') {
      try {
        const bufs = allocWasmBuffers(ex, u8.length, ABI_V2_OUT_BUFFER_BYTES);
        if (bufs) {
          new Uint8Array(ex.memory.buffer, bufs.inPtr, u8.length).set(u8);
          const ok = ex.hex_infer_arm64_abi_v2(
            bufs.inPtr,
            u8.length,
            bufs.outPtr,
            ABI_V2_OUT_BUFFER_BYTES,
          ) >>> 0;
          if (ok !== 0) {
            const decoded = decodeArm64AbiV2Buffer(ex.memory.buffer, bufs.outPtr, {
              truncated,
              maxBytes: ABI_V2_OUT_BUFFER_BYTES,
            });
            if (decoded) {
              recordWasmCall('abi_scanner_v2');
              return decoded;
            }
            recordFallback('abi_scanner:v2_invalid_header');
          } else {
            recordFallback('abi_scanner:v2_returned_zero');
          }
        } else {
          recordFallback('abi_scanner:v2_scratch_alloc_failed');
        }
      } catch {
        recordFallback('abi_scanner:v2_wasm_exception');
      } finally {
        if (typeof ex.hex_engine_scratch_reset === 'function') ex.hex_engine_scratch_reset();
      }
    }

    if (typeof ex.hex_infer_arm64_abi === 'function') {
      try {
        const bufs = allocWasmBuffers(ex, u8.length, OUT_STRUCT_BYTES);
        if (bufs) {
          new Uint8Array(ex.memory.buffer, bufs.inPtr, u8.length).set(u8);
          const ok = ex.hex_infer_arm64_abi(bufs.inPtr, u8.length, bufs.outPtr) >>> 0;
          if (ok === 1) {
            const dv = new DataView(ex.memory.buffer, bufs.outPtr, OUT_STRUCT_BYTES);
            const gpArgMask = dv.getUint32(0, true);
            const fpArgMask = dv.getUint32(4, true);
            const gpPtrMask = dv.getUint32(8, true);
            const retKind = dv.getUint8(12);
            const flags = dv.getUint8(13);
            const gpArgCount = dv.getUint8(14);
            const fpArgCount = dv.getUint8(15);
            const stackFrameBytes = dv.getUint32(16, true);
            const insnScanned = dv.getUint32(20, true);
            recordWasmCall('abi_scanner');
            return {
              valid: true,
              gpArgMask,
              fpArgMask,
              gpPtrMask,
              gpArgCount,
              fpArgCount,
              retKind,
              hasFrame: (flags & 1) !== 0,
              hasThis: (flags & 2) !== 0,
              hasX8Sret: (flags & 4) !== 0,
              stackFrameBytes,
              insnScanned,
              engine: 'wasm',
              truncated,
              unsupportedArch: false,
            };
          }
          recordFallback('abi_scanner:wasm_returned_zero');
        } else {
          recordFallback('abi_scanner:scratch_alloc_failed');
        }
      } catch {
        recordFallback('abi_scanner:wasm_exception');
      } finally {
        if (typeof ex.hex_engine_scratch_reset === 'function') ex.hex_engine_scratch_reset();
      }
    }
  }

  return inferArm64AbiJs(u8, truncated);
}
