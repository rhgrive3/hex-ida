/**
 * ARM64 Jump-Table Scanner (WASM-accelerated with 1:1 JS fallback).
 *
 * Scans ARM64 instruction streams for `br Xn` indirect jumps and performs a
 * bounded backward dataflow/pattern scan (up to 24 instructions) to recover
 * bounds checks (`cmp` + `b.hi`/`b.hs`), indexed table loads, relative target
 * additions, and PC-relative table virtual addresses (`adrp`+`add` / `adr`).
 */
import { autoMerge, JUMP } from './auto-scan-merge.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { ensureWasmMemoryCapacity } from '../core/wasm-page-broker.js';
import { isRetiredEngine, withScannerScratch } from '../core/wasm-scratch.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';
import {
  readU32LE,
  isCallOrRet,
  decodeBrReg,
  decodeRegOffsetLoad,
  decodeArithAddSub,
  decodeCmpImm,
  decodeBHiHs,
  decodeAdrp,
  decodeAdr,
  decodeAddImm,
  decodeRegUsage,
} from './arm64-insn-bits.js';

const SCRATCH_CHUNK_MAX = 1280 * 1024;
const OVERLAP = 128; // 8-byte aligned, 32 ARM64 instructions (> 24 + 4 lookback)
const SAFE_MAX_OUT = 262144;
const CHUNK_MAX_OUT = 8192; // 192KB/chunk (8192 * 24B)
const MAX_BISECT_DEPTH = 12;
const DEFAULT_MAX_OUT = 16384;
const RECORD_BYTES = 24;
const MAX_LOOKBACK_INSNS = 24;
const MAX_CMP_LOOKBACK_INSNS = 4;
const NO_CMP_OFF = 0xFFFFFFFF;
const UNKNOWN_REG = 0xFF;

const FLAG_HAS_BOUNDS = 1;
const FLAG_RELATIVE_ADD = 2;
const FLAG_HAS_TABLE_VA = 4;

const ARM64_ARCHES = new Set(['arm64', 'aarch64', 'arm64e']);

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return null;
}

function isArm64Arch(arch) {
  const norm = String(arch ?? 'arm64').trim().toLowerCase();
  return ARM64_ARCHES.has(norm);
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

function resolveWasmExports(opts) {
  const reqEngine = opts?.engine != null ? String(opts.engine).trim().toLowerCase() : null;
  if (reqEngine === 'js') {
    recordFallback('jumptable_scanner:wasm_disabled');
    return null;
  }
  if (
    opts?.wasmExports
    && !isRetiredEngine(opts.wasmExports)
    && typeof opts.wasmExports.hex_scan_arm64_jumptables === 'function'
    && opts.wasmExports.memory
  ) {
    return opts.wasmExports;
  }
  if (isRetiredEngine(opts?.wasmExports)) {
    recordFallback('jumptable_scanner:engine_retired');
    return null;
  }
  if (reqEngine !== 'wasm' && getEngineMode(opts) === 'js') {
    recordFallback('jumptable_scanner:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('jumptable_scanner:no_bulk_memory');
    return null;
  }
  try {
    const ex = getHexEngineExports(reqEngine ? { _engine: reqEngine } : null);
    if (!ex || isRetiredEngine(ex) || typeof ex.hex_scan_arm64_jumptables !== 'function' || !ex.memory) {
      recordFallback('jumptable_scanner:exports_missing');
      return null;
    }
    return ex;
  } catch {
    recordFallback('jumptable_scanner:init_error');
    return null;
  }
}

function scanChunkWasm(ex, chunkBytes, chunkTextVa, chunkMaxOut) {
  const chunkLen = chunkBytes.length;
  const outBytes = chunkMaxOut * RECORD_BYTES;
  let inPtr = 0;
  let outPtr = 0;
  const hasScratch = typeof ex.hex_engine_scratch_reset === 'function' && typeof ex.hex_engine_scratch_alloc === 'function';

  return withScannerScratch(ex, 'jumptable_scanner', () => {
    if (hasScratch) {
      inPtr = ex.hex_engine_scratch_alloc(chunkLen) >>> 0;
      outPtr = ex.hex_engine_scratch_alloc(outBytes) >>> 0;
      if (!inPtr || !outPtr) {
        throw new Error('scratch_alloc_failed');
      }
    } else {
      const rawBase = (typeof ex.__heap_base === 'object' && ex.__heap_base !== null)
        ? Number(ex.__heap_base.value)
        : Number(ex.__heap_base ?? 65536);
      inPtr = ((rawBase + 7) & ~7) >>> 0;
      outPtr = ((inPtr + chunkLen + 7) & ~7) >>> 0;
      const needed = outPtr + outBytes;
      if (needed > ex.memory.buffer.byteLength) {
        ensureWasmMemoryCapacity(ex.memory, needed, 'wasm-jumptable-scanner');
      }
    }

    new Uint8Array(ex.memory.buffer, inPtr, chunkLen).set(chunkBytes);
    const vaLo = Number(chunkTextVa & 0xFFFFFFFFn) >>> 0;
    const vaHi = Number((chunkTextVa >> 32n) & 0xFFFFFFFFn) >>> 0;
    const count = ex.hex_scan_arm64_jumptables(inPtr, chunkLen, vaLo, vaHi, outPtr, chunkMaxOut) >>> 0;

    const dv = new DataView(ex.memory.buffer, outPtr, count * RECORD_BYTES);
    const results = new Array(count);
    for (let i = 0; i < count; i++) {
      const base = i * RECORD_BYTES;
      const brOff = dv.getUint32(base + 0, true);
      const cmpOff = dv.getUint32(base + 4, true);
      const entryCount = dv.getUint32(base + 8, true);
      const tableVaLo = dv.getUint32(base + 12, true);
      const tableVaHi = dv.getUint32(base + 16, true);
      const elemWidth = dv.getUint8(base + 20);
      const indexReg = dv.getUint8(base + 21);
      const targetReg = dv.getUint8(base + 22);
      const flags = dv.getUint8(base + 23);
      results[i] = {
        brOff,
        cmpOff,
        entryCount,
        tableVa: BigInt(tableVaLo) | (BigInt(tableVaHi) << 32n),
        elemWidth,
        indexReg,
        targetReg,
        hasBounds: (flags & FLAG_HAS_BOUNDS) !== 0,
        relativeAdd: (flags & FLAG_RELATIVE_ADD) !== 0,
        hasTableVa: (flags & FLAG_HAS_TABLE_VA) !== 0,
        flags,
      };
    }
    return results;
  });
}

function extractAddShift(w) {
  w = w >>> 0;
  if (((w & 0x1F200000) >>> 0) === 0x0B000000 && ((w >>> 22) & 3) === 0) {
    return (w >>> 10) & 0x3F;
  }
  if (((w & 0x1FE00000) >>> 0) === 0x0B200000) {
    return (w >>> 10) & 0x7;
  }
  return 0;
}

function setsNzcvFlags(w) {
  w = w >>> 0;
  if (((w & 0x3F800000) >>> 0) === 0x31000000) return true;
  if (((w & 0x3F000000) >>> 0) === 0x2B000000) return true;
  if (((w & 0x7F800000) >>> 0) === 0x72000000 || ((w & 0x7F000000) >>> 0) === 0x6A000000) return true;
  if (((w & 0x3FE0FC00) >>> 0) === 0x3A000000) return true;
  if (((w & 0x3FE00000) >>> 0) === 0x3A400000) return true;
  if (((w & 0xFF20FC07) >>> 0) === 0x1E202000) return true;
  return false;
}

function indexCopyOrExtendSrc(w, targetReg) {
  w = w >>> 0;
  // MOV reg alias: ORR Xd/Wd, XZR/WZR, Xm/Wm (shift=0, imm6=0)
  if (((w & 0x7FE0FFE0) >>> 0) === 0x2A0003E0 && (w & 31) === targetReg) {
    const src = (w >>> 16) & 31;
    return src < 31 ? src : -1;
  }
  // UBFM / SBFM (UXTB/UXTH/UXTW/SXTB/SXTH/SXTW/LSL/LSR/ASR imm)
  if (((w & 0x1F800000) >>> 0) === 0x13000000 && (w & 31) === targetReg) {
    const src = (w >>> 5) & 31;
    return src < 31 ? src : -1;
  }
  return -1;
}

function scanChunkJs(chunkBytes, chunkTextVa, chunkMaxOut) {
  const limit = chunkBytes.length & ~3;
  const results = [];

  for (let off = 0; off < limit && results.length < chunkMaxOut; off += 4) {
    const w = readU32LE(chunkBytes, off);
    const target = decodeBrReg(w);
    if (target < 0 || target === 30) continue;

    const curReg = target;
    let curClobbered = false;
    let hasRelAdd = false;
    let addRn = UNKNOWN_REG;
    let addRm = UNKNOWN_REG;
    let addShift = 0;

    let hasBasePendingAdd = false;
    let basePendingAddImm = 0;
    let baseAdrpReg = UNKNOWN_REG;
    let hasBaseVa = false;
    let baseVa = 0n;

    let hasLoad = false;
    let tableReg = UNKNOWN_REG;
    let indexReg = UNKNOWN_REG;
    let indexClobbered = false;
    let elemWidth = 0;

    let hasPendingAdd = false;
    let pendingAddImm = 0;
    let tableAdrpReg = UNKNOWN_REG;
    let hasTableVa = false;
    let tableVa = 0n;

    let hasBounds = false;
    let cmpOff = NO_CMP_OFF;
    let entryCount = 0;

    let flags = 0;

    for (let step = 1; step <= MAX_LOOKBACK_INSNS; step++) {
      const deltaBytes = step * 4;
      if (off < deltaBytes) break;
      const insnOff = off - deltaBytes;
      const iw = readU32LE(chunkBytes, insnOff);
      if (isCallOrRet(iw)) break;

      // 1. Relative jump-table target add: add Xcur, Xrn, Xrm [, lsl/ext #shift]
      if (!hasLoad && !hasRelAdd && !curClobbered) {
        const arith = decodeArithAddSub(iw);
        if (arith && !arith.isSub && !arith.isFloat && arith.hasRm && arith.rd === curReg) {
          hasRelAdd = true;
          addRn = arith.rn;
          addRm = arith.rm;
          addShift = extractAddShift(iw);
          flags |= FLAG_RELATIVE_ADD;
          continue;
        }
      }

      // 2. Indexed table load: ldr/ldrsw/ldrh/ldrb Rt, [Rn, Rm, ...]
      if (!hasLoad && !curClobbered) {
        const ro = decodeRegOffsetLoad(iw);
        if (ro) {
          const rtMatch = (!hasRelAdd && ro.rt === curReg) ||
            (hasRelAdd && ((addRn !== UNKNOWN_REG && ro.rt === addRn) ||
                           (addRm !== UNKNOWN_REG && ro.rt === addRm)));
          if (rtMatch) {
            hasLoad = true;
            tableReg = ro.rn;
            indexReg = ro.rm;
            elemWidth = ro.width;
            tableAdrpReg = tableReg;
            if (hasRelAdd) {
              if (ro.rt === addRn) addRn = UNKNOWN_REG;
              if (ro.rt === addRm) addRm = UNKNOWN_REG;
            }
            continue;
          }
        }
      }

      // 2b. Relative base VA resolution for addRn / addRm (computed jump table without load)
      if (hasRelAdd && !hasLoad && !hasBaseVa) {
        const candBaseReg = baseAdrpReg !== UNKNOWN_REG ? baseAdrpReg : UNKNOWN_REG;
        if (!hasBasePendingAdd) {
          const addImmB = decodeAddImm(iw);
          if (addImmB && ((addRn !== UNKNOWN_REG && addImmB.rd === addRn) ||
                          (addRm !== UNKNOWN_REG && addImmB.rd === addRm))) {
            hasBasePendingAdd = true;
            basePendingAddImm = addImmB.imm;
            baseAdrpReg = addImmB.rn;
            if (addImmB.rd === addRn) addRn = UNKNOWN_REG;
            if (addImmB.rd === addRm) addRm = UNKNOWN_REG;
            continue;
          }
        }

        const adrpB = decodeAdrp(iw);
        if (adrpB) {
          const matchB = (candBaseReg !== UNKNOWN_REG && adrpB.rd === candBaseReg) ||
            (!hasBasePendingAdd &&
              ((addRn !== UNKNOWN_REG && adrpB.rd === addRn) ||
               (addRm !== UNKNOWN_REG && adrpB.rd === addRm)));
          if (matchB) {
            const pc = BigInt.asUintN(64, chunkTextVa + BigInt(insnOff));
            const addOff = hasBasePendingAdd ? BigInt(basePendingAddImm) : 0n;
            baseVa = BigInt.asUintN(64, (pc & ~0xFFFn) + adrpB.pageDelta + addOff);
            hasBaseVa = true;
            if (adrpB.rd === addRn) addRn = UNKNOWN_REG;
            if (adrpB.rd === addRm) addRm = UNKNOWN_REG;
            baseAdrpReg = UNKNOWN_REG;
            continue;
          }
        }

        const adrB = decodeAdr(iw);
        if (adrB) {
          const matchB = (candBaseReg !== UNKNOWN_REG && adrB.rd === candBaseReg) ||
            (!hasBasePendingAdd &&
              ((addRn !== UNKNOWN_REG && adrB.rd === addRn) ||
               (addRm !== UNKNOWN_REG && adrB.rd === addRm)));
          if (matchB) {
            const pc = BigInt.asUintN(64, chunkTextVa + BigInt(insnOff));
            const addOff = hasBasePendingAdd ? BigInt(basePendingAddImm) : 0n;
            baseVa = BigInt.asUintN(64, pc + adrB.delta + addOff);
            hasBaseVa = true;
            if (adrB.rd === addRn) addRn = UNKNOWN_REG;
            if (adrB.rd === addRm) addRm = UNKNOWN_REG;
            baseAdrpReg = UNKNOWN_REG;
            continue;
          }
        }
      }

      // 3. Table base VA resolution: (adrp + add_imm) or standalone adrp / adr
      if (hasLoad && !hasTableVa && tableAdrpReg !== UNKNOWN_REG) {
        if (!hasPendingAdd) {
          const addImm = decodeAddImm(iw);
          if (addImm && addImm.rd === tableReg) {
            hasPendingAdd = true;
            pendingAddImm = addImm.imm;
            tableAdrpReg = addImm.rn;
            continue;
          }
        }

        const adrp = decodeAdrp(iw);
        if (adrp && adrp.rd === tableAdrpReg) {
          const pc = BigInt.asUintN(64, chunkTextVa + BigInt(insnOff));
          const addOff = hasPendingAdd ? BigInt(pendingAddImm) : 0n;
          tableVa = BigInt.asUintN(64, (pc & ~0xFFFn) + adrp.pageDelta + addOff);
          hasTableVa = true;
          flags |= FLAG_HAS_TABLE_VA;
          if (hasRelAdd && !hasBaseVa && (tableReg === addRn || tableReg === addRm)) {
            baseVa = tableVa;
            hasBaseVa = true;
            if (tableReg === addRn) addRn = UNKNOWN_REG;
            if (tableReg === addRm) addRm = UNKNOWN_REG;
          }
          continue;
        }

        const adr = decodeAdr(iw);
        if (adr && adr.rd === tableAdrpReg) {
          const pc = BigInt.asUintN(64, chunkTextVa + BigInt(insnOff));
          const addOff = hasPendingAdd ? BigInt(pendingAddImm) : 0n;
          tableVa = BigInt.asUintN(64, pc + adr.delta + addOff);
          hasTableVa = true;
          flags |= FLAG_HAS_TABLE_VA;
          if (hasRelAdd && !hasBaseVa && (tableReg === addRn || tableReg === addRm)) {
            baseVa = tableVa;
            hasBaseVa = true;
            if (tableReg === addRn) addRn = UNKNOWN_REG;
            if (tableReg === addRm) addRm = UNKNOWN_REG;
          }
          continue;
        }
      }

      // 4. Bounds check: cmp X/Windex, #imm followed within 1..4 insns by b.hi / b.hs
      if (!hasBounds && !indexClobbered) {
        const bCond = decodeBHiHs(iw);
        if (bCond) {
          const expectedIdx =
            indexReg !== UNKNOWN_REG ? indexReg
            : (hasRelAdd && hasBaseVa) ? (addRm !== UNKNOWN_REG ? addRm : addRn)
            : UNKNOWN_REG;
          for (let k = 1; k <= MAX_CMP_LOOKBACK_INSNS; k++) {
            const cmpDelta = k * 4;
            if (insnOff < cmpDelta) break;
            const cmpInsnOff = insnOff - cmpDelta;
            const cw = readU32LE(chunkBytes, cmpInsnOff);
            if (isCallOrRet(cw)) break;
            const cmp = decodeCmpImm(cw);
            if (cmp) {
              const cmpRegOk =
                expectedIdx !== UNKNOWN_REG
                  ? cmp.rn === expectedIdx
                  : (hasRelAdd && !hasLoad)
                    ? ((addRn !== UNKNOWN_REG && cmp.rn === addRn) ||
                       (addRm !== UNKNOWN_REG && cmp.rn === addRm))
                    : true;
              if (cmpRegOk) {
                const ec = bCond.isHi ? (cmp.imm + 1) : cmp.imm;
                if (ec >= 2 && ec <= 4097) {
                  hasBounds = true;
                  cmpOff = cmpInsnOff;
                  entryCount = ec;
                  if (indexReg === UNKNOWN_REG) {
                    indexReg = cmp.rn;
                  }
                  flags |= FLAG_HAS_BOUNDS;
                }
              }
              break;
            }
            if (setsNzcvFlags(cw)) break;
          }
          continue;
        }
      }

      // 5. Clobber tracking for active lookback registers
      const ru = decodeRegUsage(iw);
      const gw = ru.gpWrite >>> 0;
      if (gw !== 0) {
        if (!hasLoad && !hasRelAdd && curReg < 31 && ((gw >>> curReg) & 1) !== 0) {
          curClobbered = true;
          break;
        }
        if (hasRelAdd && !hasLoad) {
          if (addRn < 31 && ((gw >>> addRn) & 1) !== 0) {
            const srcR = indexCopyOrExtendSrc(iw, addRn);
            addRn = srcR >= 0 ? srcR : UNKNOWN_REG;
          }
          if (addRm < 31 && ((gw >>> addRm) & 1) !== 0) {
            const srcR = indexCopyOrExtendSrc(iw, addRm);
            addRm = srcR >= 0 ? srcR : UNKNOWN_REG;
          }
          if (baseAdrpReg < 31 && ((gw >>> baseAdrpReg) & 1) !== 0) {
            baseAdrpReg = UNKNOWN_REG;
          }
        }
        if (hasLoad && !hasTableVa && tableAdrpReg < 31 && ((gw >>> tableAdrpReg) & 1) !== 0) {
          tableAdrpReg = UNKNOWN_REG;
        }
        if (hasLoad && !hasBounds && indexReg < 31 && ((gw >>> indexReg) & 1) !== 0) {
          const srcR = indexCopyOrExtendSrc(iw, indexReg);
          if (srcR >= 0) {
            indexReg = srcR;
          } else {
            indexClobbered = true;
          }
        }
      }
    }

    // Fallback for computed jump tables (adr/adrp base + shifted add + br without memory load)
    if (!hasLoad && hasRelAdd && hasBaseVa) {
      tableVa = baseVa;
      hasTableVa = true;
      flags |= FLAG_HAS_TABLE_VA;
      if (elemWidth === 0 && addShift > 0 && addShift <= 4) {
        elemWidth = 1 << addShift;
      }
      if (indexReg === UNKNOWN_REG) {
        if (addRm !== UNKNOWN_REG) indexReg = addRm;
        else if (addRn !== UNKNOWN_REG) indexReg = addRn;
      }
    }

    // 6. Require table/load evidence (never emit false positives when ONLY hasBounds is true)
    if (!hasLoad && !hasTableVa) continue;

    results.push({
      brOff: off,
      cmpOff: hasBounds ? cmpOff : NO_CMP_OFF,
      entryCount: hasBounds ? entryCount : 0,
      tableVa: hasTableVa ? tableVa : 0n,
      elemWidth,
      indexReg,
      targetReg: target,
      hasBounds,
      relativeAdd: hasRelAdd,
      hasTableVa,
      flags,
    });
  }

  return results;
}

function runChunkedScan(u8, baseTextVa, maxOut, effectiveChunkSize, scanChunkFn, autoWasm=false) {
  const byBrOff = new Map();
  const raw = autoWasm ? [] : null;
  let truncated = false;
  const effOverlap = effectiveChunkSize > OVERLAP
    ? OVERLAP
    : Math.max(4, Math.min(OVERLAP, (effectiveChunkSize - 4) & ~3));
  const alignMask = ~3;
  const minBisectLen = Math.max((effOverlap * 4) & alignMask, 256);
  const chunkMaxOut = Math.min(CHUNK_MAX_OUT, maxOut + 1);

  function scanRange(start, end, depth) {
    const alignedLen = (end - start) & alignMask;
    if (alignedLen < 4) return;
    const alignedEnd = start + alignedLen;

    const chunkSlice = u8.subarray(start, alignedEnd);
    const chunkTextVa = BigInt.asUintN(64, baseTextVa + BigInt(start));
    const chunkHits = scanChunkFn(chunkSlice, chunkTextVa, chunkMaxOut);

    if (chunkMaxOut === CHUNK_MAX_OUT && chunkHits.length >= CHUNK_MAX_OUT) {
      const mid = (start + Math.floor(alignedLen / 2)) & alignMask;
      const leftEnd = Math.min(alignedEnd, (mid + effOverlap) & alignMask);
      const rightStart = Math.max(start, (mid - effOverlap) & alignMask);
      if (depth < MAX_BISECT_DEPTH && alignedLen > minBisectLen && leftEnd < alignedEnd && rightStart > start) {
        scanRange(start, leftEnd, depth + 1);
        scanRange(rightStart, alignedEnd, depth + 1);
        return;
      }
    }

    if (chunkHits.length >= chunkMaxOut) {
      truncated = true;
    }

    for (let i = 0; i < chunkHits.length; i++) {
      const h = chunkHits[i];
      const absBrOff = start + h.brOff;
      const absCmpOff = h.cmpOff === NO_CMP_OFF ? NO_CMP_OFF : (start + h.cmpOff);
      const merged = {
        brOff: absBrOff,
        cmpOff: absCmpOff,
        entryCount: h.entryCount,
        tableVa: h.tableVa,
        elemWidth: h.elemWidth,
        indexReg: h.indexReg,
        targetReg: h.targetReg,
        hasBounds: h.hasBounds,
        relativeAdd: h.relativeAdd,
        hasTableVa: h.hasTableVa,
        flags: h.flags,
      };
      if (raw) { raw.push(merged); continue; }
      const prev = byBrOff.get(absBrOff);
      if (!prev || popcount8(merged.flags) > popcount8(prev.flags)) {
        byBrOff.set(absBrOff, merged);
      }
    }
  }

  let chunkStart = 0;
  while (chunkStart < u8.length) {
    const chunkEnd = Math.min(u8.length, chunkStart + effectiveChunkSize);
    const alignedLen = (chunkEnd - chunkStart) & alignMask;
    if (alignedLen < 4) break;

    scanRange(chunkStart, chunkStart + alignedLen, 0);

    if (chunkEnd >= u8.length) break;
    chunkStart = chunkEnd - effOverlap;
  }

  const tables = raw ? autoMerge(raw, JUMP) : Array.from(byBrOff.values()).sort((a, b) => a.brOff - b.brOff);
  if (tables.length > maxOut) {
    tables.length = maxOut;
    truncated = true;
  }
  return { tables, truncated };
}

export function scanArm64JumpTables(bytes, opts = {}) {
  const {
    textVa = 0n,
    arch = 'arm64',
    maxOut: rawMaxOut = DEFAULT_MAX_OUT,
    chunkSize,
  } = opts || {};

  if (!isArm64Arch(arch)) {
    return { tables: [], engine: 'js', truncated: false, unsupportedArch: true };
  }

  const u8 = toU8(bytes);
  const maxOutVal = (rawMaxOut != null && rawMaxOut !== '' && Number.isFinite(Number(rawMaxOut)))
    ? Math.max(0, Math.min(SAFE_MAX_OUT, Math.floor(Number(rawMaxOut))))
    : DEFAULT_MAX_OUT;
  const ex = resolveWasmExports(opts);

  if (!u8 || u8.length < 4 || maxOutVal === 0) {
    return {
      tables: [],
      engine: ex ? 'wasm' : 'js',
      truncated: false,
      unsupportedArch: false,
    };
  }

  let baseTextVa;
  try {
    if (textVa == null) {
      baseTextVa = 0n;
    } else if (typeof textVa === 'bigint') {
      baseTextVa = BigInt.asUintN(64, textVa);
    } else if (typeof textVa === 'number') {
      if (!Number.isSafeInteger(textVa)) throw new RangeError('invalid-text-va');
      baseTextVa = BigInt.asUintN(64, BigInt(textVa));
    } else if (typeof textVa === 'string' && textVa.trim() !== '') {
      baseTextVa = BigInt.asUintN(64, BigInt(textVa.trim()));
    } else {
      throw new TypeError('invalid-text-va');
    }
  } catch {
    return {
      tables: [],
      engine: ex ? 'wasm' : 'js',
      truncated: false,
      unsupportedArch: false,
    };
  }
  let effectiveChunkSize = SCRATCH_CHUNK_MAX;
  if (chunkSize != null && Number.isFinite(Number(chunkSize))) {
    const requested = Math.floor(Number(chunkSize)) & ~3;
    effectiveChunkSize = Math.min(SCRATCH_CHUNK_MAX, Math.max(OVERLAP + 4, requested));
  }

  if (ex) {
    try {
      const { tables, truncated } = runChunkedScan(
        u8,
        baseTextVa,
        maxOutVal,
        effectiveChunkSize,
        (slice, va, limit) => scanChunkWasm(ex, slice, va, limit),
        opts.autoWasm,
      );
      recordWasmCall('jumptable_scanner');
      return { tables, engine: 'wasm', truncated, unsupportedArch: false };
    } catch {
      recordFallback('jumptable_scanner:scan_failed');
    }
  }
  if (opts.autoWasm) autoWasmRequired('jumptable_scanner', 'scan');

  const { tables, truncated } = runChunkedScan(
    u8,
    baseTextVa,
    maxOutVal,
    effectiveChunkSize,
    scanChunkJs,
  );
  return { tables, engine: 'js', truncated, unsupportedArch: false };
}
