/**
 * HEX-SIG & ARM64 Structural Matching JS <-> WASM Bridge (WASM-first, fail-closed).
 *
 * All heavy instruction normalization, landing-pad stripping, HSIG1 matching,
 * ARM64 structural feature extraction, and integer-only structural scoring run
 * inside wasm/hex_engine.wasm. Every batch call enforces <= 128 KiB scratch
 * framing and resets the WASM scratch arena in a try/finally block.
 */
import { isRetiredEngine, recordBridgeFailure, resetScratchSafe } from './wasm-scratch.js';
import * as wasmModuleApi from './hex-engine-wasm.js';
import { recordWasmCall, recordFallback } from './wasm-telemetry.js';

const DOMAIN = 'hexsig';
const HEX_OK = 0;

export const HEX_SIG_ARCH_ARM64 = 1;
export const HEX_SIG_ARCH_X64 = 2;

export const HEX_SIG_FLAG_NONE = 0;
export const HEX_SIG_FLAG_CROSS_TOOLCHAIN = 1 << 0;
export const HEX_SIG_FLAG_STRIP_LANDING_PADS = 1 << 1;
export const HEX_SIG_FLAG_SHORT_STUB_GUARD = 1 << 2;
export const HEX_SIG_FLAG_HASH_PREFILTER = 1 << 3;

export const HEX_SIG_MATCH_NONE = 0;
export const HEX_SIG_MATCH_PROLOGUE = 1;
export const HEX_SIG_MATCH_FULL = 2;
export const HEX_SIG_MATCH_AMBIGUOUS = 3;

export const HEX_SIG_CAND_MATCH_NONE = 0;
export const HEX_SIG_CAND_MATCH_FULL = 1;
export const HEX_SIG_CAND_MATCH_PROLOGUE = 2;
export const HEX_SIG_CAND_MATCH_TAIL_ONLY = 3;
export const HEX_SIG_CAND_MATCH_VERSION_MASKED = 4;

export const HEX_STRUCT_PASS_NONE = 0;
export const HEX_STRUCT_PASS_STRING = 1;
export const HEX_STRUCT_PASS_SYSCALL = 2;
export const HEX_STRUCT_PASS_SEQ20 = 3;
export const HEX_STRUCT_PASS_CALLGRAPH = 4;
export const HEX_STRUCT_PASS_HSIG_VERIFY = 5;

export const HEX_STRUCT_CAND_HAS_REC = 1 << 0;

export const HEX_STRUCT_GROUP_NONE = 0;
export const HEX_STRUCT_GROUP_PASS = 1;
export const HEX_STRUCT_GROUP_AMBIGUOUS = 2;

const SIZEOF_MATCH_RESULT = 32;
const SIZEOF_CANDIDATE = 16;
const SIZEOF_BATCH_REQ = 16;
const SIZEOF_STRUCT_REQ = 16;
const SIZEOF_STRUCT_FEAT = 160;
const SIZEOF_SCORE_CAND = 88;
const SIZEOF_SCORE_OUT = 16;
const SIZEOF_GROUP_RESULT = 16;
const MAX_BATCH_REQS = 256;
const MAX_SCRATCH_BATCH_BYTES = 128 * 1024;
const MAX_RODATA_VAS_PER_BATCH = 2048;

function noteFallback(reason, err = undefined, ex = null) {
  const key = `${DOMAIN}:${reason}`;
  if (ex) recordBridgeFailure(ex, key, err);
  else recordFallback(key, err);
  return null;
}

function getExportsSafe() {
  if (!wasmModuleApi || typeof wasmModuleApi.getHexEngineExports !== 'function') {
    return noteFallback('loader_unavailable');
  }
  try {
    const ex = wasmModuleApi.getHexEngineExports();
    return ex && !isRetiredEngine(ex) ? ex : null;
  } catch {
    return noteFallback('loader_failed');
  }
}

export async function ensureHexSigWasmReady() {
  if (typeof wasmModuleApi.initHexEngineWasmAsync === 'function') {
    try {
      await wasmModuleApi.initHexEngineWasmAsync();
    } catch {
      noteFallback('init_failed');
    }
  }
  return getExportsSafe() !== null;
}

export function hexsigStripArm64LandingPads(codeBytes, maxSkip = 2) {
  if (!(codeBytes instanceof Uint8Array) || codeBytes.length < 8) return 0;
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_strip_arm64_landing_pads !== 'function') {
    noteFallback('wasm_unavailable');
    return 0;
  }
  const len = Math.min(codeBytes.length, 64);
  try {
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(len) >>> 0;
    if (!ptr) {
      noteFallback('scratch_oom');
      return 0;
    }
    new Uint8Array(ex.memory.buffer, ptr, len).set(codeBytes.subarray(0, len));
    const skipped = ex.hex_hexsig_strip_arm64_landing_pads(ptr, len, maxSkip >>> 0) >>> 0;
    recordWasmCall(DOMAIN);
    return skipped;
  } catch (err) {
    noteFallback('wasm_exception', err, ex);
    return 0;
  } finally {
    resetScratchSafe(ex, DOMAIN);
  }
}

export function hexsigNormalizeArm64Ex(codeBytes, flags = HEX_SIG_FLAG_CROSS_TOOLCHAIN) {
  if (!(codeBytes instanceof Uint8Array) || codeBytes.length < 4) return null;
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_normalize_arm64_ex !== 'function') {
    return noteFallback('wasm_unavailable');
  }
  const len = Math.min(codeBytes.length, 64);
  try {
    ex.hex_engine_scratch_reset();
    const codePtr = ex.hex_engine_scratch_alloc(len) >>> 0;
    const normPtr = ex.hex_engine_scratch_alloc(32) >>> 0;
    const maskPtr = ex.hex_engine_scratch_alloc(32) >>> 0;
    const hashPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
    if (!codePtr || !normPtr || !maskPtr || !hashPtr) {
      return noteFallback('scratch_oom');
    }
    new Uint8Array(ex.memory.buffer, codePtr, len).set(codeBytes.subarray(0, len));
    const st = ex.hex_hexsig_normalize_arm64_ex(codePtr, len, flags >>> 0, normPtr, maskPtr, hashPtr);
    if (st !== HEX_OK) {
      return noteFallback(`status_${st}`);
    }
    const buf = ex.memory.buffer;
    const norm = new Uint8Array(buf, normPtr, 32).slice();
    const mask = new Uint8Array(buf, maskPtr, 32).slice();
    const dv = new DataView(buf, hashPtr, 8);
    const hash64 = dv.getBigUint64(0, true);
    recordWasmCall(DOMAIN);
    return { norm, mask, hash64 };
  } catch (err) {
    return noteFallback('wasm_exception', err, ex);
  } finally {
    resetScratchSafe(ex, DOMAIN);
  }
}

function validateHexSigPackHeader(packBytes) {
  const MAX_PACK_BYTES = 224 * 1024;
  if (!(packBytes instanceof Uint8Array) || packBytes.length < 32 || packBytes.length > MAX_PACK_BYTES) {
    return false;
  }
  if (packBytes[0] !== 0x48 || packBytes[1] !== 0x53 || packBytes[2] !== 0x49 || packBytes[3] !== 0x47) {
    return false;
  }
  const dv = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
  const version = dv.getUint16(0x04, true);
  const archMask = dv.getUint16(0x06, true);
  const entryCount = dv.getUint32(0x08, true);
  const entriesOff = dv.getUint32(0x0c, true);
  const strPoolOff = dv.getUint32(0x10, true);
  const strPoolLen = dv.getUint32(0x14, true);
  const totalSize = dv.getUint32(0x18, true);
  const expectedCrc = dv.getUint32(0x1c, true);
  if (version !== 1 && version !== 2) return false;
  if (archMask === 0 || (archMask & ~(HEX_SIG_ARCH_ARM64 | HEX_SIG_ARCH_X64)) !== 0) return false;
  if (totalSize !== packBytes.length) return false;
  if (entriesOff < 32 || (entriesOff & 7) !== 0 || entriesOff > packBytes.length) return false;
  const entriesEnd = entriesOff + entryCount * 96;
  if (entriesEnd > packBytes.length) return false;
  if (strPoolOff < entriesEnd || strPoolOff > packBytes.length) return false;
  if (strPoolLen > packBytes.length - strPoolOff) return false;
  // FNV-1a 32-bit checksum with bytes +0x1C..+0x1F zeroed
  let h = 0x811c9dc5;
  for (let i = 0; i < packBytes.length; i++) {
    const b = (i >= 0x1c && i < 0x20) ? 0 : packBytes[i];
    h = Math.imul(h ^ b, 0x01000193) >>> 0;
  }
  return h === expectedCrc;
}

export function hexsigMountPack(packBytes) {
  if (!validateHexSigPackHeader(packBytes)) {
    return noteFallback('invalid_pack');
  }
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_mount !== 'function' || typeof ex.hex_type_arena_alloc_slot !== 'function') {
    return noteFallback('wasm_unavailable');
  }
  const canStageInScratch =
    typeof ex.hex_engine_scratch_reset === 'function' &&
    typeof ex.hex_engine_scratch_alloc === 'function';
  if (canStageInScratch) {
    let mounted = false;
    try {
      ex.hex_engine_scratch_reset();
      const stagePtr = ex.hex_engine_scratch_alloc(packBytes.length) >>> 0;
      if (stagePtr) {
        new Uint8Array(ex.memory.buffer, stagePtr, packBytes.length).set(packBytes);
        const st = ex.hex_hexsig_mount(stagePtr, packBytes.length);
        if (st !== HEX_OK) {
          return noteFallback(`mount_status_${st}`);
        }
        mounted = true;
      }
    } catch (err) {
      return noteFallback('wasm_exception', err, ex);
    } finally {
      resetScratchSafe(ex, DOMAIN);
    }
    // #10139: a cleanup trap also ends the batch before the next WASM call.
    if (isRetiredEngine(ex)) return null;
    if (mounted) {
      recordWasmCall(DOMAIN);
      return true;
    }
  }
  try {
    if (typeof ex.hex_type_arena_reset_slot === 'function') {
      ex.hex_type_arena_reset_slot(4);
    }
    const dst = ex.hex_type_arena_alloc_slot(4, packBytes.length) >>> 0;
    if (!dst) {
      return noteFallback('slot4_oom');
    }
    new Uint8Array(ex.memory.buffer, dst, packBytes.length).set(packBytes);
    const st = ex.hex_hexsig_mount(dst, packBytes.length);
    if (st !== HEX_OK) {
      return noteFallback(`mount_status_${st}`);
    }
    recordWasmCall(DOMAIN);
    return true;
  } catch (err) {
    return noteFallback('wasm_exception', err, ex);
  }
}

export function hexsigMatchBatch(
  codeBuf,
  reqs,
  arch = HEX_SIG_ARCH_ARM64,
  flags = HEX_SIG_FLAG_CROSS_TOOLCHAIN | HEX_SIG_FLAG_STRIP_LANDING_PADS | HEX_SIG_FLAG_SHORT_STUB_GUARD | HEX_SIG_FLAG_HASH_PREFILTER,
  minConfidence = 0,
) {
  if (!(codeBuf instanceof Uint8Array) || !Array.isArray(reqs) || reqs.length === 0) {
    return [];
  }
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_match_batch !== 'function') {
    return noteFallback('wasm_unavailable');
  }

  const allResults = [];
  let cursor = 0;

  while (cursor < reqs.length) {
    // Frame sub-batch to fit <= 128 KiB scratch budget and <= 256 reqs
    const batchReqs = [];
    let batchCodeBytes = 0;
    while (cursor < reqs.length && batchReqs.length < MAX_BATCH_REQS) {
      const r = reqs[cursor];
      const len = Math.max(0, Number(r.codeLen) | 0);
      const projected =
        batchCodeBytes + len +
        (batchReqs.length + 1) * (SIZEOF_BATCH_REQ + SIZEOF_MATCH_RESULT) + 64;
      if (batchReqs.length > 0 && projected > MAX_SCRATCH_BATCH_BYTES) break;
      const maxSingleLen = MAX_SCRATCH_BATCH_BYTES - 1024;
      if (len > maxSingleLen) {
        // Preserve maximum scratch-safe window so tail-CRC verification remains intact.
        batchReqs.push({ codeOff: r.codeOff | 0, codeLen: maxSingleLen, funcSize: r.funcSize >>> 0 });
        batchCodeBytes += maxSingleLen;
      } else {
        batchReqs.push({ codeOff: r.codeOff | 0, codeLen: len, funcSize: r.funcSize >>> 0 });
        batchCodeBytes += len;
      }
      cursor += 1;
    }

    const n = batchReqs.length;
    const allocCodeLen = Math.max(4, batchCodeBytes);
    try {
      ex.hex_engine_scratch_reset();
      const codePtr = ex.hex_engine_scratch_alloc(allocCodeLen) >>> 0;
      const reqsPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_BATCH_REQ) >>> 0;
      const outPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_MATCH_RESULT) >>> 0;
      if (!codePtr || !reqsPtr || !outPtr) {
        return noteFallback('scratch_oom');
      }

      const memU8 = new Uint8Array(ex.memory.buffer);
      const reqDv = new DataView(ex.memory.buffer, reqsPtr, n * SIZEOF_BATCH_REQ);
      let writeOff = 0;
      for (let i = 0; i < n; i++) {
        const r = batchReqs[i];
        const srcStart = Math.max(0, Math.min(codeBuf.length, r.codeOff));
        const srcEnd = Math.max(srcStart, Math.min(codeBuf.length, srcStart + r.codeLen));
        const actualLen = srcEnd - srcStart;
        if (actualLen > 0) {
          memU8.set(codeBuf.subarray(srcStart, srcEnd), codePtr + writeOff);
        }
        const roff = i * SIZEOF_BATCH_REQ;
        reqDv.setUint32(roff + 0, writeOff, true);
        reqDv.setUint32(roff + 4, actualLen, true);
        reqDv.setUint32(roff + 8, r.funcSize >>> 0, true);
        reqDv.setUint32(roff + 12, 0, true);
        writeOff += actualLen;
      }

      const done = ex.hex_hexsig_match_batch(
        codePtr,
        writeOff,
        reqsPtr,
        n,
        arch >>> 0,
        flags >>> 0,
        minConfidence >>> 0,
        outPtr,
      ) >>> 0;
      if (done !== n) {
        return noteFallback('batch_incomplete');
      }
      if (n > 0 && done === 0) {
        return noteFallback('not_mounted');
      }

      const outDv = new DataView(ex.memory.buffer, outPtr, n * SIZEOF_MATCH_RESULT);
      for (let i = 0; i < done; i++) {
        const o = i * SIZEOF_MATCH_RESULT;
        allResults.push({
          queryHash64: outDv.getBigUint64(o + 0, true),
          entryIndex: outDv.getUint32(o + 8, true),
          nameOff: outDv.getUint32(o + 12, true),
          nameLen: outDv.getUint16(o + 16, true),
          libId: outDv.getUint16(o + 18, true),
          confidence: outDv.getUint16(o + 20, true),
          runnerUpConf: outDv.getUint16(o + 22, true),
          matchedBits: outDv.getUint16(o + 24, true),
          tailCrc16Actual: outDv.getUint16(o + 26, true),
          status: outDv.getUint8(o + 28),
          tailCrcMatched: outDv.getUint8(o + 29) !== 0,
          candidateCount: outDv.getUint16(o + 30, true),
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

  return allResults;
}

export function hexsigExtractArm64StructFeaturesBatch(
  codeBuf,
  reqs,
  rodataLo = 0n,
  rodataHi = 0n,
) {
  if (!(codeBuf instanceof Uint8Array) || !Array.isArray(reqs) || reqs.length === 0) {
    return [];
  }
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_extract_arm64_struct_features_batch !== 'function') {
    return noteFallback('wasm_unavailable');
  }

  const rLo = BigInt(rodataLo);
  const rHi = BigInt(rodataHi);
  const roLoLo = Number(rLo & 0xffffffffn) >>> 0;
  const roLoHi = Number((rLo >> 32n) & 0xffffffffn) >>> 0;
  const roHiLo = Number(rHi & 0xffffffffn) >>> 0;
  const roHiHi = Number((rHi >> 32n) & 0xffffffffn) >>> 0;

  const allFeats = [];
  let cursor = 0;

  while (cursor < reqs.length) {
    const batchReqs = [];
    let batchCodeBytes = 0;
    const maxRodataThisBatch = 512;
    const rodataBufBytes = maxRodataThisBatch * 8;

    while (cursor < reqs.length && batchReqs.length < MAX_BATCH_REQS) {
      const r = reqs[cursor];
      const clampedLen = Math.min(16384, Math.max(0, Number(r.codeLen) | 0));
      const projected =
        batchCodeBytes + clampedLen +
        (batchReqs.length + 1) * (SIZEOF_STRUCT_REQ + SIZEOF_STRUCT_FEAT) +
        rodataBufBytes + 64;
      if (batchReqs.length > 0 && projected > MAX_SCRATCH_BATCH_BYTES) break;
      batchReqs.push({
        funcVa: BigInt(r.funcVa),
        codeOff: r.codeOff | 0,
        codeLen: clampedLen,
      });
      batchCodeBytes += clampedLen;
      cursor += 1;
    }

    const n = batchReqs.length;
    const allocCodeLen = Math.max(4, batchCodeBytes);
    const maxVas = Math.min(MAX_RODATA_VAS_PER_BATCH, maxRodataThisBatch);

    try {
      ex.hex_engine_scratch_reset();
      const codePtr = ex.hex_engine_scratch_alloc(allocCodeLen) >>> 0;
      const reqsPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_STRUCT_REQ) >>> 0;
      const featsPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_STRUCT_FEAT) >>> 0;
      const rodataPtr = ex.hex_engine_scratch_alloc(maxVas * 8) >>> 0;
      const totalPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
      if (!codePtr || !reqsPtr || !featsPtr || !rodataPtr || !totalPtr) {
        return noteFallback('scratch_oom');
      }

      const memU8 = new Uint8Array(ex.memory.buffer);
      const reqDv = new DataView(ex.memory.buffer, reqsPtr, n * SIZEOF_STRUCT_REQ);
      let writeOff = 0;
      for (let i = 0; i < n; i++) {
        const r = batchReqs[i];
        const srcStart = Math.max(0, Math.min(codeBuf.length, r.codeOff));
        const srcEnd = Math.max(srcStart, Math.min(codeBuf.length, srcStart + r.codeLen));
        const actualLen = srcEnd - srcStart;
        if (actualLen > 0) {
          memU8.set(codeBuf.subarray(srcStart, srcEnd), codePtr + writeOff);
        }
        const roff = i * SIZEOF_STRUCT_REQ;
        reqDv.setBigUint64(roff + 0, r.funcVa, true);
        reqDv.setUint32(roff + 8, writeOff, true);
        reqDv.setUint32(roff + 12, actualLen, true);
        writeOff += actualLen;
      }

      const done = ex.hex_hexsig_extract_arm64_struct_features_batch(
        codePtr,
        writeOff,
        reqsPtr,
        n,
        roLoLo,
        roLoHi,
        roHiLo,
        roHiHi,
        featsPtr,
        rodataPtr,
        maxVas,
        totalPtr,
      ) >>> 0;
      if (done !== n) {
        return noteFallback('extract_incomplete');
      }

      const buf = ex.memory.buffer;
      const fDv = new DataView(buf, featsPtr, n * SIZEOF_STRUCT_FEAT);
      const roDv = new DataView(buf, rodataPtr, maxVas * 8);

      for (let i = 0; i < done; i++) {
        const base = i * SIZEOF_STRUCT_FEAT;
        const hist = new Uint32Array(16);
        for (let b = 0; b < 16; b++) {
          hist[b] = fDv.getUint32(base + b * 4, true);
        }
        const effectiveInsns = fDv.getUint32(base + 0x40, true);
        const seq20Len = fDv.getUint8(base + 0x88);
        const syscallCount = fDv.getUint8(base + 0x89);
        const constCount = fDv.getUint8(base + 0x8a);
        const syscalls = [];
        for (let s = 0; s < syscallCount && s < 8; s++) {
          syscalls.push(fDv.getUint16(base + 0x44 + s * 2, true));
        }
        const consts = [];
        for (let c = 0; c < constCount && c < 16; c++) {
          consts.push(fDv.getUint16(base + 0x54 + c * 2, true));
        }
        let seq20 = '';
        for (let q = 0; q < seq20Len && q < 20; q++) {
          seq20 += fDv.getUint8(base + 0x74 + q).toString(16);
        }
        const roOff = fDv.getUint32(base + 0x8c, true);
        const roCnt = fDv.getUint32(base + 0x90, true);
        const rodataVas = [];
        for (let k = 0; k < roCnt && (roOff + k) < maxVas; k++) {
          rodataVas.push(roDv.getBigUint64((roOff + k) * 8, true));
        }
        allFeats.push({
          effectiveInsns,
          hist,
          syscalls,
          consts,
          seq20,
          rodataVas,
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

  return allFeats;
}

export function hexsigScoreStructBatch(fnHist16, fnN, cands, minMarginX1000 = 120) {
  if (!fnHist16 || !Array.isArray(cands) || cands.length === 0) {
    return {
      scores: [],
      group: { bestIdx: 0xffffffff, bestScoreX1000: 0, marginX1000: 0, status: HEX_STRUCT_GROUP_NONE },
    };
  }
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_score_struct_batch !== 'function') {
    return noteFallback('wasm_unavailable');
  }

  const allScores = [];
  let bestIdx = 0xffffffff;
  let bestScore = 0;
  let secondScore = 0;
  let passCount = 0;

  for (let offset = 0; offset < cands.length; offset += MAX_BATCH_REQS) {
    const n = Math.min(cands.length - offset, MAX_BATCH_REQS);
    try {
      ex.hex_engine_scratch_reset();
      const histPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
      const candsPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_SCORE_CAND) >>> 0;
      const scoresPtr = ex.hex_engine_scratch_alloc(n * SIZEOF_SCORE_OUT) >>> 0;
      const groupPtr = ex.hex_engine_scratch_alloc(SIZEOF_GROUP_RESULT) >>> 0;
      if (!histPtr || !candsPtr || !scoresPtr || !groupPtr) {
        return noteFallback('scratch_oom');
      }

      const buf = ex.memory.buffer;
      const hView = new Uint32Array(buf, histPtr, 16);
      for (let b = 0; b < 16; b++) {
        hView[b] = (fnHist16[b] || 0) >>> 0;
      }

      const cDv = new DataView(buf, candsPtr, n * SIZEOF_SCORE_CAND);
      for (let i = 0; i < n; i++) {
        const c = cands[offset + i];
        const base = i * SIZEOF_SCORE_CAND;
        const ch = c.candHist || [];
        for (let b = 0; b < 16; b++) {
          cDv.setUint32(base + b * 4, (ch[b] || 0) >>> 0, true);
        }
        cDv.setUint32(base + 0x40, (c.candN || 0) >>> 0, true);
        cDv.setUint16(base + 0x44, (c.sharedCallees || 0) & 0xffff, true);
        cDv.setUint16(base + 0x46, (c.sharedCallers || 0) & 0xffff, true);
        cDv.setUint16(base + 0x48, (c.unionEdges || 0) & 0xffff, true);
        cDv.setUint16(base + 0x4a, (c.minNeighborDeg ?? 0xffff) & 0xffff, true);
        cDv.setUint8(base + 0x4c, (c.constHits || 0) & 0xff);
        cDv.setUint8(base + 0x4d, c.sysHit ? 1 : 0);
        cDv.setUint8(base + 0x4e, c.isAnchorNeighbor ? 1 : 0);
        cDv.setUint8(base + 0x4f, (c.passMode || 0) & 0xff);
        cDv.setUint16(base + 0x50, (c.strLen || 0) & 0xffff, true);
        cDv.setUint16(base + 0x52, (c.candFlags || 0) & 0xffff, true);
        cDv.setUint32(base + 0x54, 0, true);
      }

      const safeMinMargin = Math.max(0, Number.isFinite(Number(minMarginX1000)) ? Math.trunc(Number(minMarginX1000)) : 0) >>> 0;
      const done = ex.hex_hexsig_score_struct_batch(
        histPtr,
        (fnN || 0) >>> 0,
        candsPtr,
        n,
        safeMinMargin,
        scoresPtr,
        groupPtr,
      ) >>> 0;
      if (done !== n) {
        return noteFallback('score_incomplete');
      }

      const outBuf = ex.memory.buffer;
      const sDv = new DataView(outBuf, scoresPtr, n * SIZEOF_SCORE_OUT);
      for (let i = 0; i < done; i++) {
        const o = i * SIZEOF_SCORE_OUT;
        const passed = sDv.getUint32(o + 0, true) !== 0;
        const scoreX1000 = sDv.getUint32(o + 4, true);
        const cosX1000 = sDv.getUint32(o + 8, true);
        const sizeSimX1000 = sDv.getUint32(o + 12, true);
        allScores.push({ passed, scoreX1000, cosX1000, sizeSimX1000 });
        if (cands.length > MAX_BATCH_REQS && passed) {
          passCount += 1;
          if (bestIdx === 0xffffffff || scoreX1000 > bestScore) {
            if (bestIdx !== 0xffffffff) secondScore = bestScore;
            bestScore = scoreX1000;
            bestIdx = offset + i;
          } else if (scoreX1000 > secondScore) {
            secondScore = scoreX1000;
          }
        }
      }
      recordWasmCall(DOMAIN);
      if (cands.length <= MAX_BATCH_REQS) {
        const gDv = new DataView(outBuf, groupPtr, SIZEOF_GROUP_RESULT);
        return {
          scores: allScores,
          group: {
            bestIdx: gDv.getUint32(0, true),
            bestScoreX1000: gDv.getUint32(4, true),
            marginX1000: gDv.getUint32(8, true),
            status: gDv.getUint32(12, true),
          },
        };
      }
    } catch (err) {
      return noteFallback('wasm_exception', err, ex);
    } finally {
      resetScratchSafe(ex, DOMAIN);
    }
    // #10139: a cleanup trap also ends the batch before the next WASM call.
    if (isRetiredEngine(ex)) return null;
  }

  let status = HEX_STRUCT_GROUP_NONE;
  let marginX1000 = 0;
  if (bestIdx !== 0xffffffff) {
    marginX1000 = passCount > 1 && bestScore >= secondScore ? (bestScore - secondScore) : bestScore;
    const safeMinMarginFinal = Math.max(0, Number.isFinite(Number(minMarginX1000)) ? Math.trunc(Number(minMarginX1000)) : 0) >>> 0;
    status = (passCount > 1 && marginX1000 < safeMinMarginFinal)
      ? HEX_STRUCT_GROUP_AMBIGUOUS
      : HEX_STRUCT_GROUP_PASS;
  }
  return {
    scores: allScores,
    group: { bestIdx, bestScoreX1000: bestScore, marginX1000, status },
  };
}

export function hexsigMatchFnCandidates(
  codeBytes,
  {
    funcSize = 0,
    arch = HEX_SIG_ARCH_ARM64,
    flags = HEX_SIG_FLAG_CROSS_TOOLCHAIN | HEX_SIG_FLAG_STRIP_LANDING_PADS | HEX_SIG_FLAG_SHORT_STUB_GUARD | HEX_SIG_FLAG_HASH_PREFILTER,
    minConfidence = 0,
    maxCandidates = 8,
  } = {},
) {
  if (!(codeBytes instanceof Uint8Array) || codeBytes.length < 4) return [];
  const ex = getExportsSafe();
  if (!ex || typeof ex.hex_hexsig_match_fn_candidates !== 'function') {
    return noteFallback('wasm_unavailable');
  }
  const len = Math.min(codeBytes.length, MAX_SCRATCH_BATCH_BYTES - 1024);
  const cap = Math.max(1, Math.min(8, maxCandidates | 0));
  try {
    ex.hex_engine_scratch_reset();
    const codePtr = ex.hex_engine_scratch_alloc(len) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(cap * SIZEOF_CANDIDATE) >>> 0;
    if (!codePtr || !outPtr) {
      return noteFallback('scratch_oom');
    }
    new Uint8Array(ex.memory.buffer, codePtr, len).set(codeBytes.subarray(0, len));
    const count = ex.hex_hexsig_match_fn_candidates(
      codePtr,
      len >>> 0,
      (funcSize >>> 0),
      arch >>> 0,
      flags >>> 0,
      minConfidence >>> 0,
      cap >>> 0,
      outPtr,
      cap >>> 0,
    ) >>> 0;
    if (count === 0xffffffff) {
      return noteFallback('match_candidates_err');
    }
    const n = Math.min(count, cap);
    const dv = new DataView(ex.memory.buffer, outPtr, n * SIZEOF_CANDIDATE);
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * SIZEOF_CANDIDATE;
      out[i] = {
        nameOff: dv.getUint32(o + 0, true),
        nameLen: dv.getUint32(o + 4, true),
        confidence: dv.getUint16(o + 8, true),
        matchKind: dv.getUint8(o + 10),
        prologueLen: dv.getUint8(o + 11),
        entryIndex: dv.getUint32(o + 12, true),
      };
    }
    recordWasmCall(DOMAIN);
    return out;
  } catch (err) {
    return noteFallback('wasm_exception', err, ex);
  } finally {
    resetScratchSafe(ex, DOMAIN);
  }
}
