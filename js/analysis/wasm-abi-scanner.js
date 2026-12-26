/**
 * ARM64 ABI argument, return-type, and stack-frame inference engine.
 * WASM-accelerated via `hex_infer_arm64_abi_v2` (with v1 `hex_infer_arm64_abi`
 * compatibility fallback) and 1:1 parity JS fallback.
 */
import { tryEnsureWasmMemoryCapacity } from '../core/wasm-page-broker.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { isRetiredEngine, withScannerScratch } from '../core/wasm-scratch.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';
import {
  readU32LE,
  isRet,
  isStpFpLr,
  decodeSubSpImm,
  decodeAddImm,
  decodeImmMem,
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
const MAX_RET_LOOKBACK = 32;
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
  if (!ex || typeof ex !== 'object' || isRetiredEngine(ex)) return false;
  return typeof ex.hex_infer_arm64_abi_v2 === 'function' || typeof ex.hex_infer_arm64_abi === 'function';
}

function getWasmExports(opts) {
  const modeOpts = normalizeEngineOpts(opts);
  if (getEngineMode(modeOpts) === 'js') {
    recordFallback('abi_scanner:wasm_disabled');
    return null;
  }
  if (isRetiredEngine(opts?.wasmExports)) {
    recordFallback('abi_scanner:engine_retired');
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

function decodeLdpStpStackDispJs(w) {
  if (((w & 0x3A000000) >>> 0) !== 0x28000000) return null;
  const opc = (w >>> 30) & 3;
  const isFp = ((w >>> 26) & 1) !== 0;
  const mode = (w >>> 23) & 3;
  if (opc === 3 || (!isFp && opc === 1 && mode === 0)) return null;
  const isLoad = ((w >>> 22) & 1) !== 0;
  const rn = (w >>> 5) & 31;
  const rt = w & 31;
  const rt2 = (w >>> 10) & 31;
  // PR #10197 (tests/wasm-abi-scanner.test.mjs): 0x69bf0fe2 allocates
  // 32 bytes. STGP scales by a 16-byte granule, LDPSW still uses words.
  const isStgp = !isFp && opc === 1 && !isLoad;
  const elemBytes = isFp ? (4 << opc) : (opc === 2 || isStgp ? 8 : 4);
  const pairBytes = elemBytes * 2;
  let imm7 = (w >>> 15) & 0x7F;
  if (imm7 & 0x40) imm7 |= ~0x7F;
  const disp = imm7 * (isStgp ? 16 : elemBytes);
  return { isLoad, isFp, rn, rt, rt2, disp, pairBytes, mode };
}

function inferArm64AbiJs(u8, outerTruncated) {
  const rawTotalInsns = u8.length >>> 2;
  const insnTruncated = rawTotalInsns > MAX_FUNC_INSNS;
  const insnScanned = insnTruncated ? MAX_FUNC_INSNS : rawTotalInsns;
  const passALimit = Math.min(insnScanned, MAX_PASS_A_INSNS);

  let gpArgMask = 0;
  let fpArgMask = 0;
  let gpPtrMask = 0;
  let writtenGp = 0;
  let writtenFp = 0;
  let stackFrameBytes = 0;
  let stackArgBytes = 0;
  // PR #10197 (tests/wasm-abi-scanner.test.mjs): keep live depths below
  // entry SP separate from total allocation. After SUB #16 and LDR [SP],#16
  // a load from [SP] reads caller data while the frame size stays 16.
  let spDepth = 0;
  let fpDepth = null;
  let gpSavedToStack = 0;
  let fpSavedToStack = 0;
  let hasFrame = false;
  let hasX8Sret = false;
  let hasSwiftSelf = false;
  let hasSwiftError = false;
  let hasSwiftAsync = false;
  let variadicEvidence = 0;

  const recordStackArgLoad = (baseReg, disp, width) => {
    const depth = baseReg === 31 ? spDepth : baseReg === 29 ? fpDepth : null;
    if (depth === null) return;
    const rel = disp - depth;
    if (rel >= 0 && rel <= 0xFFFFFFFF - width) {
      stackArgBytes = Math.max(stackArgBytes, rel + width);
    }
  };

  for (let i = 0; i < passALimit; i += 1) {
    const w = readU32LE(u8, i * 4);
    if (isStpFpLr(w)) {
      hasFrame = true;
    }
    const subBytes = decodeSubSpImm(w);
    if (subBytes >= 0) {
      stackFrameBytes = (stackFrameBytes + subBytes) >>> 0;
      spDepth += subBytes;
    }

    const add = (w >>> 31) ? decodeAddImm(w) : null;
    if (add && add.rd === 31 && add.rn === 31) {
      spDepth -= add.imm;
    } else if (add && add.rd < 31 && add.rd !== 29) {
      if ((add.rn === 31 && spDepth > 0 && add.imm >= spDepth) ||
          (add.rn === 29 && fpDepth !== null && add.imm >= fpDepth)) {
        variadicEvidence |= 0x01;
      }
    }

    let calleeSaveSpillMask = 0;
    const mem = decodeImmMem(w);
    if (mem) {
      if (mem.isStore && mem.rn === 31 && mem.idxMode === 3 && mem.disp < 0) {
        stackFrameBytes = (stackFrameBytes - mem.disp) >>> 0;
      }
      if (!mem.isStore) {
        const effDisp = mem.isPostIndex ? 0 : mem.disp;
        recordStackArgLoad(mem.rn, effDisp, mem.width);
      } else if (mem.rn === 31 || (mem.rn === 29 && hasFrame)) {
        if (!mem.isFloat && mem.rt < 8 && (writtenGp & (1 << mem.rt)) === 0) {
          gpSavedToStack = (gpSavedToStack | (1 << mem.rt)) >>> 0;
        } else if (!mem.isFloat && mem.rt >= 19 && mem.rt <= 28) {
          calleeSaveSpillMask = (calleeSaveSpillMask | (1 << mem.rt)) >>> 0;
        } else if (mem.isFloat && mem.rt < 8 && (writtenFp & (1 << mem.rt)) === 0) {
          fpSavedToStack = (fpSavedToStack | (1 << mem.rt)) >>> 0;
        }
      }
      if (mem.rn === 31 && mem.writeback) spDepth -= mem.disp;
    } else {
      const ldp = decodeLdpStpStackDispJs(w);
      if (ldp) {
        if (!ldp.isLoad && ldp.rn === 31 && ldp.mode === 3 && ldp.disp < 0) {
          stackFrameBytes = (stackFrameBytes - ldp.disp) >>> 0;
        }
        if (ldp.isLoad) {
          const effDisp = ldp.mode === 1 ? 0 : ldp.disp;
          recordStackArgLoad(ldp.rn, effDisp, ldp.pairBytes);
        } else if (ldp.rn === 31 || (ldp.rn === 29 && hasFrame)) {
          if (!ldp.isFp) {
            if (ldp.rt < 8 && (writtenGp & (1 << ldp.rt)) === 0) gpSavedToStack = (gpSavedToStack | (1 << ldp.rt)) >>> 0;
            if (ldp.rt2 < 8 && (writtenGp & (1 << ldp.rt2)) === 0) gpSavedToStack = (gpSavedToStack | (1 << ldp.rt2)) >>> 0;
            if (ldp.rt >= 19 && ldp.rt <= 28) calleeSaveSpillMask = (calleeSaveSpillMask | (1 << ldp.rt)) >>> 0;
            if (ldp.rt2 >= 19 && ldp.rt2 <= 28) calleeSaveSpillMask = (calleeSaveSpillMask | (1 << ldp.rt2)) >>> 0;
          } else {
            if (ldp.rt < 8 && (writtenFp & (1 << ldp.rt)) === 0) fpSavedToStack = (fpSavedToStack | (1 << ldp.rt)) >>> 0;
            if (ldp.rt2 < 8 && (writtenFp & (1 << ldp.rt2)) === 0) fpSavedToStack = (fpSavedToStack | (1 << ldp.rt2)) >>> 0;
          }
        }
        if (ldp.rn === 31 && (ldp.mode === 1 || ldp.mode === 3)) spDepth -= ldp.disp;
      }
    }

    const ru = decodeRegUsage(w);
    // PR #10197 (tests/wasm-abi-scanner.test.mjs): FP+16 is local after
    // STP #-32 and MOV X29,SP. Saving or clobbering X29 proves no offset.
    if (add && add.rd === 29 && add.rn === 31) {
      fpDepth = spDepth - add.imm;
    } else if (ru.gpWrite & (1 << 29)) {
      fpDepth = null;
    }

    const liveGpRead = (ru.gpRead & (~writtenGp >>> 0)) >>> 0;
    const liveFpRead = (ru.fpRead & (~writtenFp >>> 0)) >>> 0;
    const liveGpBase = (ru.gpBaseRead & (~writtenGp >>> 0)) >>> 0;
    const swiftLiveRead = (liveGpRead & (~calleeSaveSpillMask >>> 0)) >>> 0;

    gpArgMask = (gpArgMask | (liveGpRead & 0xFF)) >>> 0;
    fpArgMask = (fpArgMask | (liveFpRead & 0xFF)) >>> 0;
    gpPtrMask = (gpPtrMask | (liveGpBase & 0xFF)) >>> 0;
    if ((liveGpBase & (1 << 8)) !== 0) hasX8Sret = true;
    if ((swiftLiveRead & (1 << 20)) !== 0) hasSwiftSelf = true;
    if ((swiftLiveRead & (1 << 21)) !== 0) hasSwiftError = true;
    if ((swiftLiveRead & (1 << 22)) !== 0) hasSwiftAsync = true;

    writtenGp = (writtenGp | ru.gpWrite) >>> 0;
    writtenFp = (writtenFp | ru.fpWrite) >>> 0;

    if (ru.isCall || ru.isRet || ru.isBranch) {
      break;
    }
  }

  if (popcountU32(gpSavedToStack) >= 4) variadicEvidence |= 0x02;
  if (popcountU32(fpSavedToStack) >= 4) variadicEvidence |= 0x04;

  let retKind = 0;
  let gpRetMask = 0;
  let fpRetMask = 0;
  let retSiteCount = 0;
  let swiftTuple = false;
  for (let i = 0; i < insnScanned; i += 1) {
    const w = readU32LE(u8, i * 4);
    if (!isRet(w)) continue;
    retSiteCount += 1;

    let pathRetKind = 0;
    let pathGpRet = 0;
    let pathFpRet = 0;
    for (let step = 0; step < MAX_RET_LOOKBACK && i > step; step += 1) {
      const j = i - 1 - step;
      const pw = readU32LE(u8, j * 4);
      const pru = decodeRegUsage(pw);
      if (pru.isCall || pru.isRet || pru.isBranch) {
        break;
      }
      pathGpRet = (pathGpRet | (pru.gpWrite & 0x0F)) >>> 0;
      pathFpRet = (pathFpRet | (pru.fpWrite & 0x0F)) >>> 0;
      if (pathRetKind === 0 && pru.retWriteKind !== 0) {
        pathRetKind = pru.retWriteKind;
      }
    }
    // PR #10197 (tests/wasm-abi-scanner.test.mjs): X2 may be scratch.
    // X2; RET; X1; X0; RET is GPR2 even though the union includes X0..X2.
    if ((pathGpRet & 0x07) === 0x07) swiftTuple = true;
    gpRetMask = (gpRetMask | pathGpRet) >>> 0;
    fpRetMask = (fpRetMask | pathFpRet) >>> 0;
    if (pathRetKind > retKind) {
      retKind = pathRetKind;
    }
  }

  // PR #10197 (tests/wasm-abi-scanner.test.mjs): 0xf8200101 uses X8 as
  // a base, so the wire class is SRET_X8 (5), distinct from SWIFT_MULTI (6).
  /** @type {(typeof ABI_V2_RET_CLASS)[keyof typeof ABI_V2_RET_CLASS]} */
  let retClass = ABI_V2_RET_CLASS.VOID;
  if (hasX8Sret) retClass = ABI_V2_RET_CLASS.SRET_X8;
  else if (popcountU32(fpRetMask & 0x0F) >= 2) retClass = ABI_V2_RET_CLASS.HFA_HVA;
  else if ((fpRetMask & 0x01) !== 0 &&
           (retKind === ABI_RET_KIND.F32 || retKind === ABI_RET_KIND.F64 || (gpRetMask & 0x01) === 0)) {
    retClass = ABI_V2_RET_CLASS.FP_SCALAR;
  } else if (swiftTuple) retClass = ABI_V2_RET_CLASS.SWIFT_MULTI;
  else if ((gpRetMask & 0x03) === 0x03) retClass = ABI_V2_RET_CLASS.GPR2;
  else if ((gpRetMask & 0x01) !== 0) retClass = ABI_V2_RET_CLASS.GPR1;

  const effectiveTruncated = Boolean(outerTruncated) || insnTruncated;
  const completeness = effectiveTruncated
    ? ABI_V2_COMPLETENESS.TRUNCATED
    : (retSiteCount === 0 ? ABI_V2_COMPLETENESS.PARTIAL : ABI_V2_COMPLETENESS.EXACT);
  const hasThis = (gpPtrMask & 1) !== 0;

  return {
    valid: true,
    abiVersion: 2,
    magic: ABI_V2_MAGIC,
    version: ABI_V2_VERSION,
    size: ABI_V2_HEADER_BYTES,
    gpArgMask,
    fpArgMask,
    gpPtrMask,
    fpRetMask,
    gpRetMask,
    gpArgCount: popcountU32(gpArgMask),
    fpArgCount: popcountU32(fpArgMask),
    retKind,
    retClass,
    hasFrame,
    hasThis,
    hasX8Sret,
    hasSwiftSelf,
    hasSwiftError,
    hasSwiftAsync,
    stackFrameBytes,
    stackArgBytes,
    insnScanned,
    totalInsns: rawTotalInsns,
    variadicEvidence,
    completeness,
    args: [],
    engine: 'js',
    truncated: effectiveTruncated,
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

  // PR9993-B7-189: the engines cap a body at MAX_FUNC_INSNS (4096) as well as
  // at the scratch window. The v1 export does not report that cap, so a 5000
  // instruction body returned truncated:false; it must be truncated:true
  // (v2/JS already agree). Regression: tests/audit-9993-j1-scanners.test.mjs.
  const truncated = raw.length > SCRATCH_CHUNK_MAX || (raw.length >>> 2) > MAX_FUNC_INSNS;
  const u8 = raw.length > SCRATCH_CHUNK_MAX ? raw.subarray(0, SCRATCH_CHUNK_MAX) : raw;

  const ex = getWasmExports(opts);
  if (ex && ex.memory && ex.memory.buffer) {
    if (typeof ex.hex_infer_arm64_abi_v2 === 'function') {
      try {
        const decoded = withScannerScratch(ex, 'abi_scanner', () => {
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
              if (decoded) return decoded;
              recordFallback('abi_scanner:v2_invalid_header');
            } else {
              recordFallback('abi_scanner:v2_returned_zero');
            }
          } else {
            recordFallback('abi_scanner:v2_scratch_alloc_failed');
          }
          return null;
        }, 'abi_scanner:v2_wasm_exception');
        if (decoded) {
          recordWasmCall('abi_scanner_v2');
          return decoded;
        }
      } catch {
        recordFallback('abi_scanner:v2_scan_failed');
      }
    }

    if (!isRetiredEngine(ex) && typeof ex.hex_infer_arm64_abi === 'function') {
      try {
        const decoded = withScannerScratch(ex, 'abi_scanner', () => {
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
          return null;
        });
        if (decoded) {
          recordWasmCall('abi_scanner');
          return decoded;
        }
      } catch {
        recordFallback('abi_scanner:scan_failed');
      }
    }
  }

  if (opts?.autoWasm) autoWasmRequired('abi_scanner', 'hex_infer_arm64_abi');
  return inferArm64AbiJs(u8, truncated);
}
