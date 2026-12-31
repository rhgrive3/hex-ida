import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { interactiveQuery, waitForInteractive } from '../js/analysis/interactive-priority.js';

import {
  planProgramChunks,
  planShapeChunks,
  routeCrossChunkForwardTargets,
  mergeChunkProgramScans,
  mergeChunkShapeScans,
  computeWaveConcurrency,
  PROGRAM_INDEX_BUDGET_BYTES,
  MAX_SHAPE_EVENTS,
} from '../js/scan-planner.js';
import { ScanWorkerPool } from '../js/scan-pool.js';
import { mergeProgramScans } from '../js/program.js';
import { classifyInsn, decodeRegUsage, INSN_CLASS } from '../js/analysis/arm64-insn-bits.js';
import { inferArm64Abi } from '../js/analysis/wasm-abi-scanner.js';
import { executableByteCoverage } from '../js/analysis/discovery/executable-coverage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const JS_DIR = path.join(ROOT, 'js');

/* ── ARM64 Instruction Encoders ─────────────────────────────── */

const NOP = 0xd503201f;
const RET = 0xd65f03c0;
const BRK_0 = 0xd4200000;
const SVC_0 = 0xd4000001;
const UDF_0 = 0x00000000;
const BICS_WZR_W0_W0 = 0x6a20001f;   // __crossBinaryExactKind -> LOGIC
const EXTR_W0_W0_W0_0 = 0x13800000;  // __crossBinaryExactKind -> SHIFT
const SCVTF_FIX_S0_W0 = 0x1e000000;  // __crossBinaryExactKind -> FCONV
const SVE_ADD_Z0 = 0x04000000;       // __crossBinaryExactKind -> ARITH
const LDADD_X1_X0_X2 = 0xf8200041;   // LSE atomic RMW at [x2]
const CAS_X0_X1_X2 = 0xc8a07c41;     // CAS atomic RMW at [x2]

function encAdrp(rd, pc, targetPage) {
  const immPages = (BigInt(targetPage) - (BigInt(pc) & ~0xfffn)) >> 12n;
  const immlo = Number(immPages & 3n);
  const immhi = Number((immPages >> 2n) & 0x7ffffn);
  return (0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 31)) >>> 0;
}

function encAdr(rd, pc, target) {
  const delta = BigInt(target) - BigInt(pc);
  const immlo = Number(delta & 3n);
  const immhi = Number((delta >> 2n) & 0x7ffffn);
  return (0x10000000 | (immlo << 29) | (immhi << 5) | (rd & 31)) >>> 0;
}

function encAddImm64(rd, rn, imm12, shift12 = 0) {
  return (0x91000000 | ((shift12 ? 1 : 0) << 22) | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

function encSubImm32(rd, rn, imm12) {
  return (0x51000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

function encAddImm32(rd, rn, imm12) {
  return (0x11000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

function encSubReg32(rd, rn, rm) {
  return (0x4b000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

function encLdrUoff64(rt, rn, byteOff) {
  return (0xf9400000 | (((byteOff >>> 3) & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31)) >>> 0;
}

function encLdrUoff32(rt, rn, byteOff) {
  return (0xb9400000 | (((byteOff >>> 2) & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31)) >>> 0;
}

function encStrUoff32(rt, rn, byteOff) {
  return (0xb9000000 | (((byteOff >>> 2) & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31)) >>> 0;
}

function encLdp64(rt, rt2, rn, byteOff) {
  const imm7 = ((byteOff >> 3) & 0x7f);
  return (0xa9400000 | (imm7 << 15) | ((rt2 & 31) << 10) | ((rn & 31) << 5) | (rt & 31)) >>> 0;
}

function encBl(pc, target) {
  const imm26 = Number(((BigInt(target) - BigInt(pc)) >> 2n) & 0x3ffffffn);
  return (0x94000000 | imm26) >>> 0;
}

function encB(pc, target) {
  const imm26 = Number(((BigInt(target) - BigInt(pc)) >> 2n) & 0x3ffffffn);
  return (0x14000000 | imm26) >>> 0;
}

function encBcond(pc, target, cond = 1) {
  const imm19 = Number(((BigInt(target) - BigInt(pc)) >> 2n) & 0x7ffffn);
  return (0x54000000 | (imm19 << 5) | (cond & 0xf)) >>> 0;
}

function encCbz64(rt, pc, target) {
  const imm19 = Number(((BigInt(target) - BigInt(pc)) >> 2n) & 0x7ffffn);
  return (0xb4000000 | (imm19 << 5) | (rt & 31)) >>> 0;
}

function encTbz(rt, bit, pc, target) {
  const imm14 = Number(((BigInt(target) - BigInt(pc)) >> 2n) & 0x3fffn);
  return (0x36000000 | (((bit >> 5) & 1) << 31) | ((bit & 31) << 19) | (imm14 << 5) | (rt & 31)) >>> 0;
}

function encLdrLit64(rt, pc, target) {
  const imm19 = Number(((BigInt(target) - BigInt(pc)) >> 2n) & 0x7ffffn);
  return (0x58000000 | (imm19 << 5) | (rt & 31)) >>> 0;
}

function encMovReg64(rd, rm) {
  return (0xaa0003e0 | ((rm & 31) << 16) | (rd & 31)) >>> 0;
}

function encBicClamp32(rd, rn) {
  // bic Wd, Wn, Wn, asr #31
  return (0x0aa07c00 | ((rn & 31) << 16) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

/* ── File & VM Classic Worker Harnesses ─────────────────────── */

function makeFileFromBytes(name, bytes) {
  const raw = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return {
    name,
    size: raw.length,
    slice(start, end) {
      const a = Math.max(0, Number(start || 0));
      const b = Math.min(raw.length, end == null ? raw.length : Number(end));
      const part = raw.subarray(a, b);
      return {
        arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength),
      };
    },
  };
}

function wordsToBytes(words, endian = 'little') {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  const le = endian !== 'big';
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, le);
  }
  return out;
}

/**
 * Isolated VM-loaded classic legacy worker (`js/worker.js` or standalone `js/worker-legacy.js`).
 */
function createClassicLegacyWorker({ standalone = false } = {}) {
  const pending = new Map();
  let seq = 1;
  const epoch = 1;
  const entryFile = path.join(JS_DIR, standalone ? 'worker-legacy.js' : 'worker.js');

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    performance,
    TextDecoder,
    TextEncoder,
    URL,
    AbortController,
    AbortSignal,
    BigInt,
    BigUint64Array,
    BigInt64Array,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    WeakSet,
    WeakMap,
    Promise,
    Error,
    TypeError,
    RangeError,
    location: { href: pathToFileURL(entryFile).href },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);

  function loadClassic(filePath) {
    if (/capstone\.js$/.test(filePath)) {
      vm.runInContext('globalThis.MCapstone = null;', ctx);
      return;
    }
    const src = fs.readFileSync(filePath, 'utf8');
    vm.runInContext(src, ctx, { filename: filePath });
  }

  sandbox.importScripts = (...paths) => {
    for (const rel of paths) {
      loadClassic(path.resolve(JS_DIR, rel));
    }
  };

  sandbox.postMessage = (msg) => {
    if (!msg || msg.id == null) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.t === 'ok') entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'worker request failed'));
  };

  loadClassic(entryFile);

  function call(t, payload = {}) {
    const id = seq++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sandbox.onmessage({ data: { t, id, epoch, ...payload } });
    });
  }

  return {
    ctx,
    sandbox,
    call,
    evalInContext: (code) => vm.runInContext(code, ctx),
  };
}

/**
 * Isolated VM-loaded classic `js/scan-worker.js` implementing the Web Worker
 * interface (`postMessage`, `onmessage`, `onerror`, `terminate`) so it can be
 * driven directly by `ScanWorkerPool`!
 */
function createVmScanWorker() {
  const entryFile = path.join(JS_DIR, 'scan-worker.js');
  let terminated = false;
  const workerHandle = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(msg) {
      if (terminated) return;
      queueMicrotask(() => {
        if (terminated) return;
        try {
          sandbox.onmessage?.({ data: msg });
        } catch (err) {
          workerHandle.onerror?.({ message: err?.message || String(err), error: err });
        }
      });
    },
    terminate() {
      terminated = true;
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    performance,
    TextDecoder,
    TextEncoder,
    URL,
    BigInt,
    BigUint64Array,
    BigInt64Array,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    WeakSet,
    WeakMap,
    Promise,
    Error,
    TypeError,
    RangeError,
    location: { href: pathToFileURL(entryFile).href },
    postMessage(msg) {
      if (terminated) return;
      queueMicrotask(() => {
        if (terminated) return;
        workerHandle.onmessage?.({ data: msg });
      });
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  sandbox.importScripts = (...paths) => {
    for (const rel of paths) {
      const full = path.resolve(JS_DIR, rel);
      const src = fs.readFileSync(full, 'utf8');
      vm.runInContext(src, ctx, { filename: full });
    }
  };
  const src = fs.readFileSync(entryFile, 'utf8');
  vm.runInContext(src, ctx, { filename: entryFile });

  workerHandle.ctx = ctx;
  workerHandle.HexScanCore = sandbox.HexScanCore;
  return workerHandle;
}

/**
 * Helper to execute the full parallel `scanProgram` pipeline (plan -> Stage 1 ->
 * routeCrossChunkForwardTargets -> Stage 2 -> mergeChunkProgramScans) using real
 * VM-loaded `js/scan-worker.js` instances inside `ScanWorkerPool`.
 */
async function runParallelScanProgram({
  file,
  region,
  functionStarts,
  stringRanges = [],
  maxWorkers = 4,
  parallelThresholdBytes = 64,
  explicitChunks = null,
  callLimit,
  refLimit,
  kindLimit,
  chunkBudgetBytes = PROGRAM_INDEX_BUDGET_BYTES,
}) {
  const chunks = explicitChunks || planProgramChunks({
    region,
    functionStarts,
    maxWorkers,
    isMobile: false,
    parallelThresholdBytes,
  });
  assert.ok(chunks.length >= 2, `Expected >=2 chunks, got ${chunks.length}`);

  const pool = new ScanWorkerPool({
    maxWorkers,
    idleTimeoutMs: 50,
    workerFactory: createVmScanWorker,
  });

  try {
    const stage1Results = await Promise.all(chunks.map((chunk) => pool.runTask({
      t: 'scanStage1',
      epoch: 1,
      requestId: 1,
      payload: {
        file,
        region,
        chunkIndex: chunk.chunkIndex,
        chunkStart: chunk.chunkStart,
        chunkEnd: chunk.chunkEnd,
        functionStarts: chunk.functionStarts,
      },
    })));

    const incomingByChunk = routeCrossChunkForwardTargets(chunks, stage1Results);

    const words = Math.floor(Number(region.size) / 4);
    const globalCallCap = callLimit == null ? 8_000_000 : callLimit;
    const globalRefCap = refLimit == null ? 8_000_000 : refLimit;
    const globalKindCap = kindLimit == null ? 16 * 1024 * 1024 : kindLimit;

    const kinds = new Uint8Array(Math.min(words, globalKindCap));
    const stage2Results = [];
    let callsSoFar = 0;
    let refsSoFar = 0;

    // Ascending-order dispatch matching Backend wave semantics.
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const s1 = stage1Results[i];
      const res = await pool.runTask({
        t: 'scanProgramChunk',
        epoch: 1,
        requestId: 2,
        payload: {
          file,
          region,
          chunkIndex: chunk.chunkIndex,
          chunkStart: chunk.chunkStart,
          chunkEnd: chunk.chunkEnd,
          functionStarts: chunk.functionStarts,
          incomingForwardTargets: incomingByChunk[i],
          loopKillAddrs: s1.loopKillAddrs,
          loopKillMasks: s1.loopKillMasks,
          stringRanges,
          callLimit: Math.max(0, globalCallCap - callsSoFar),
          refLimit: Math.max(0, globalRefCap - refsSoFar),
          globalKindCap,
          chunkBudgetBytes,
        },
      });
      if (res.kinds && res.kinds.length > 0) {
        const take = Math.min(res.kinds.length, Math.max(0, kinds.length - chunk.wordBase));
        if (take > 0) kinds.set(res.kinds.subarray(0, take), chunk.wordBase);
        res.kinds = null;
      }
      stage2Results.push(res);
      callsSoFar += res.callCount;
      refsSoFar += res.refCount;
    }

    const merged = mergeChunkProgramScans({
      region,
      chunks,
      chunkResults: stage2Results,
      kinds,
      callLimit,
      refLimit,
      kindLimit,
      memoryBudgetBytes: PROGRAM_INDEX_BUDGET_BYTES,
    });

    return { chunks, stage1Results, incomingByChunk, stage2Results, merged };
  } finally {
    pool.dispose();
  }
}

/**
 * Helper to execute the full parallel `valueShapes` pipeline using real
 * VM-loaded `js/scan-worker.js` instances inside `ScanWorkerPool`.
 */
async function runParallelValueShapes({
  file,
  region,
  maxWorkers = 4,
  parallelThresholdBytes = 64,
  maxEvents = MAX_SHAPE_EVENTS,
}) {
  const chunks = await planShapeChunks({
    file,
    region,
    maxWorkers,
    isMobile: false,
    parallelThresholdBytes,
  });
  assert.ok(chunks.length >= 2, `Expected >=2 shape chunks, got ${chunks.length}`);

  const pool = new ScanWorkerPool({
    maxWorkers,
    idleTimeoutMs: 50,
    workerFactory: createVmScanWorker,
  });

  try {
    const chunkResults = [];
    let eventsSoFar = 0;
    for (const chunk of chunks) {
      if (eventsSoFar >= maxEvents) break;
      const res = await pool.runTask({
        t: 'scanShapesChunk',
        epoch: 1,
        requestId: 10,
        payload: {
          file,
          region,
          chunkIndex: chunk.chunkIndex,
          chunkStart: chunk.chunkStart,
          chunkEnd: chunk.chunkEnd,
          shapeLimit: Math.max(0, maxEvents - eventsSoFar),
        },
      });
      chunkResults.push(res);
      eventsSoFar += res.count;
    }
    const merged = mergeChunkShapeScans({ region, chunkResults, maxEvents });
    return { chunks, chunkResults, merged };
  } finally {
    pool.dispose();
  }
}

function assertProgramScansBitExact(actual, expected, label) {
  assert.equal(actual.words, expected.words, `${label}: words`);
  assert.equal(actual.callCount, expected.callCount, `${label}: callCount`);
  assert.equal(actual.refCount, expected.refCount, `${label}: refCount`);
  assert.equal(actual.kindsCovered, expected.kindsCovered, `${label}: kindsCovered`);
  assert.equal(actual.callsCapped, expected.callsCapped, `${label}: callsCapped`);
  assert.equal(actual.refsCapped, expected.refsCapped, `${label}: refsCapped`);
  assert.equal(actual.complete, expected.complete, `${label}: complete`);
  assert.equal(actual.truncated, expected.truncated, `${label}: truncated`);
  assert.equal(actual.truncationReason, expected.truncationReason, `${label}: truncationReason`);
  // Normalize cross-realm VM arrays via Array.from before deepStrictEqual.
  assert.deepEqual(Array.from(actual.completeness.reasons), Array.from(expected.completeness.reasons), `${label}: completeness.reasons`);
  assert.equal(actual.completeness.complete, expected.completeness.complete, `${label}: completeness.complete`);

  assert.deepEqual(Array.from(actual.callFrom.subarray(0, actual.callCount)), Array.from(expected.callFrom.subarray(0, expected.callCount)), `${label}: callFrom`);
  assert.deepEqual(Array.from(actual.callTo.subarray(0, actual.callCount)), Array.from(expected.callTo.subarray(0, expected.callCount)), `${label}: callTo`);
  assert.deepEqual(Array.from(actual.refFrom.subarray(0, actual.refCount)), Array.from(expected.refFrom.subarray(0, expected.refCount)), `${label}: refFrom`);
  assert.deepEqual(Array.from(actual.refTo.subarray(0, actual.refCount)), Array.from(expected.refTo.subarray(0, expected.refCount)), `${label}: refTo`);
  assert.deepEqual(Array.from(actual.refKind.subarray(0, actual.refCount)), Array.from(expected.refKind.subarray(0, expected.refCount)), `${label}: refKind`);
  assert.deepEqual(Array.from(actual.kinds), Array.from(expected.kinds), `${label}: kinds`);
}

function assertValueShapesBitExact(actual, expected, label) {
  assert.equal(actual.count, expected.count, `${label}: count`);
  assert.equal(actual.capped, expected.capped, `${label}: capped`);
  for (const field of ['addr', 'disp', 'size', 'flags', 'amtKind', 'amtDisp', 'span', 'amtSize', 'amtSpan']) {
    assert.deepEqual(
      Array.from(actual[field].subarray(0, actual.count)),
      Array.from(expected[field].subarray(0, expected.count)),
      `${label}: ${field}`,
    );
  }
}

/* ── Synthetic ARM64 Fixture Builder for §3.1.1 ─────────────── */

function buildComprehensiveArm64Fixture() {
  const TOTAL_WORDS = 12_000;
  const VM_BASE = 0x100000000n;
  const CSTRING_VM = 0x100020000n;
  const CSTRING_SIZE = 0x1000n;
  const DATA_VM = 0x100030000n;

  const words = new Uint32Array(TOTAL_WORDS).fill(NOP);
  const pcOf = (idx) => VM_BASE + BigInt(idx * 4);
  const put = (idx, w) => { words[idx] = w >>> 0; };

  // Notice: NO functionStart at 0 so Chunk 0 begins with `currentFunctionStart == null`!
  const fnChunk0Body = 200; // Function inside Chunk 0 containing >4,096-insn ADRP pair
  const fnChunk1Start = 4500;
  const fnChunk2Start = 7000;
  const fnChunk3Start = 9500;

  // Unlisted forward targets inside [7000..9500) targeted by cross-chunk jumps from Chunk 0:
  const chunk2TargetBl = 7020;
  const chunk2TargetB = 7040;
  const chunk2TargetBcond = 7060;

  // --- Chunk 0 [0 .. 200): currentFunctionStart == null ---
  // 1) Chunk 0 backward conditional loop (B.NE) with clobbered base where currentFunctionStart == null:
  put(4, encAdrp(0, pcOf(4), DATA_VM));
  put(5, NOP);
  put(6, encAddImm64(1, 0, 0x20));                  // loop1: add x1, x0, #0x20 (x0 killed by loop!)
  put(7, encMovReg64(0, 2));                        // mov x0, x2 (clobbers x0)
  put(8, encBcond(pcOf(8), pcOf(6), 1));            // b.ne loop1

  // 2) Chunk 0 backward CBZ loop with clobbered base:
  put(12, encAdrp(3, pcOf(12), DATA_VM));
  put(13, NOP);
  put(14, encAddImm64(4, 3, 0x30));                 // loop2: add x4, x3, #0x30 (x3 killed!)
  put(15, encMovReg64(3, 5));
  put(16, encCbz64(6, pcOf(16), pcOf(14)));         // cbz x6, loop2

  // 3) #2117 unconditional backward B loop kill (reset AFTER edgeTargets.get(pc)):
  put(20, encAdrp(7, pcOf(20), DATA_VM));
  put(21, NOP);
  put(22, encAddImm64(8, 7, 0x40));                 // loop3: add x8, x7, #0x40 (x7 killed by B!)
  put(23, encMovReg64(7, 9));
  put(24, encB(pcOf(24), pcOf(22)));                // b loop3

  // 4) Backward loop with UNCHANGED base (provenance must survive):
  put(28, encAdrp(10, pcOf(28), DATA_VM));
  put(29, NOP);
  put(30, encAddImm64(11, 10, 0x50));               // loop4: add x11, x10, #0x50 (x10 unchanged -> KEEP ref)
  put(31, encBcond(pcOf(31), pcOf(30), 1));         // b.ne loop4

  // 5) Backward loop with SAME-VALUE rematerialization (provenance must survive):
  put(36, encAdrp(12, pcOf(36), DATA_VM));
  put(37, encAddImm64(12, 12, 0x60));
  put(38, encAddImm64(13, 12, 0x10));               // loop5: add x13, x12, #0x10 (-> DATA_VM + 0x70)
  put(39, encAdrp(12, pcOf(39), DATA_VM));
  put(40, encAddImm64(12, 12, 0x60));
  put(41, encBcond(pcOf(41), pcOf(38), 1));         // b.ne loop5

  // 6) Cross-chunk forward BL, B, and B.cond from Chunk 0 into Chunk 2 (skipping Chunk 1!):
  put(50, encBl(pcOf(50), pcOf(chunk2TargetBl)));
  put(51, encBcond(pcOf(51), pcOf(chunk2TargetBcond), 1));
  put(52, encB(pcOf(52), pcOf(chunk2TargetB)));

  // 7) All 5 __crossBinaryExactKind encodings + LDR literal + TBZ + SVC + BRK + RET:
  put(60, UDF_0);                                   // TRAP
  put(61, BICS_WZR_W0_W0);                          // LOGIC
  put(62, EXTR_W0_W0_W0_0);                         // SHIFT
  put(63, SCVTF_FIX_S0_W0);                         // FCONV
  put(64, SVE_ADD_Z0);                              // ARITH
  put(65, encLdrLit64(14, pcOf(65), pcOf(67)));     // LITERAL -> canonical LOAD (+ ref to pcOf(67))
  put(66, encTbz(14, 3, pcOf(66), pcOf(70)));       // CONDBR
  put(67, SVC_0);                                   // SYS
  put(68, BRK_0);                                   // TRAP
  put(69, RET);                                     // RET

  // --- [200 .. 4500): > 4,096-instruction ADRP -> ADD / LDR pair ---
  put(fnChunk0Body, encAdrp(20, pcOf(fnChunk0Body), DATA_VM));
  // 4,200 NOPs between word 200 and word 4401!
  put(4401, encAddImm64(21, 20, 0x80));             // >4,096 insns after ADRP -> DATA_VM + 0x80
  put(4402, encLdrUoff64(22, 20, 0x100));           // >4,096 insns after ADRP -> DATA_VM + 0x100
  put(4403, RET);

  // --- [4500 .. 7000): Supplemental memoryAccess string-ref filter & local loop ---
  put(fnChunk1Start, encAdrp(8, pcOf(fnChunk1Start), CSTRING_VM));
  put(fnChunk1Start + 1, encAddImm64(8, 8, 0x10));              // canonical ADD into __cstring -> KEEP
  put(fnChunk1Start + 2, encLdrUoff64(9, 8, 0x20));             // canonical LDR into __cstring -> KEEP
  put(fnChunk1Start + 3, encLdp64(0, 1, 8, 0x10));              // supplemental LDP into __cstring -> FILTERED!
  put(fnChunk1Start + 4, encAdrp(10, pcOf(fnChunk1Start + 4), DATA_VM));
  put(fnChunk1Start + 5, encAddImm64(10, 10, 0x20));
  put(fnChunk1Start + 6, encLdp64(2, 3, 10, 0x10));             // supplemental LDP into DATA_VM -> KEEP!
  put(fnChunk1Start + 7, encAdrp(2, pcOf(fnChunk1Start + 7), CSTRING_VM));
  put(fnChunk1Start + 8, encAddImm64(2, 2, 0x40));
  put(fnChunk1Start + 9, LDADD_X1_X0_X2);                       // supplemental LDADD into __cstring -> FILTERED!
  put(fnChunk1Start + 20, encAdrp(11, pcOf(fnChunk1Start + 20), DATA_VM));
  put(fnChunk1Start + 21, NOP);
  put(fnChunk1Start + 22, encAddImm64(12, 11, 0x90));           // loop in Chunk 1 (x11 killed)
  put(fnChunk1Start + 23, encMovReg64(11, 13));
  put(fnChunk1Start + 24, encBcond(pcOf(fnChunk1Start + 24), pcOf(fnChunk1Start + 22), 1));
  put(fnChunk1Start + 25, RET);

  // --- [7000 .. 9500): Incoming cross-chunk forward targets from Chunk 0 ---
  put(fnChunk2Start, encAdrp(19, pcOf(fnChunk2Start), DATA_VM));
  put(fnChunk2Start + 1, encAddImm64(0, 19, 0x10));             // before target -> KEEP ref
  put(chunk2TargetBl, encAddImm64(1, 19, 0x20));                // BL target -> x19 killed!
  put(chunk2TargetBl + 2, encAdrp(19, pcOf(chunk2TargetBl + 2), DATA_VM));
  put(chunk2TargetB, encAddImm64(2, 19, 0x30));                 // B target -> x19 killed!
  put(chunk2TargetB + 2, encAdrp(19, pcOf(chunk2TargetB + 2), DATA_VM));
  put(chunk2TargetBcond, encAddImm64(3, 19, 0x40));             // B.cond target -> x19 killed!
  put(chunk2TargetBcond + 1, RET);

  // --- [9500 .. 12000): Calls, refs, and mixed kinds ---
  put(fnChunk3Start, encAdrp(4, pcOf(fnChunk3Start), DATA_VM));
  put(fnChunk3Start + 1, encAddImm64(4, 4, 0x200));
  put(fnChunk3Start + 2, encBl(pcOf(fnChunk3Start + 2), pcOf(fnChunk1Start)));
  put(fnChunk3Start + 3, encBl(pcOf(fnChunk3Start + 3), pcOf(fnChunk2Start)));
  put(fnChunk3Start + 4, CAS_X0_X1_X2);
  put(fnChunk3Start + 5, RET);

  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('comprehensive-arm64.bin', bytes);
  const region = {
    id: 'text_0',
    name: '__TEXT,__text',
    section: '__text',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: VM_BASE,
    size: BigInt(bytes.length),
    exec: true,
    zerofill: false,
  };
  const cstringRegion = {
    id: 'cstring_0',
    name: '__TEXT,__cstring',
    section: '__cstring',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: CSTRING_VM,
    size: CSTRING_SIZE,
    exec: false,
    zerofill: false,
  };

  // Include both aligned functionStarts AND unaligned entries inside chunks!
  const functionStarts = [
    pcOf(fnChunk0Body),
    pcOf(100) + 2n,               // unaligned inside Chunk 0 (before fnChunk0Body)
    pcOf(fnChunk1Start),
    pcOf(fnChunk1Start + 50) + 2n, // unaligned inside Chunk 1
    pcOf(fnChunk2Start),
    pcOf(fnChunk2Start + 100) + 1n, // unaligned inside Chunk 2
    pcOf(fnChunk3Start),
    pcOf(fnChunk3Start + 50) + 3n, // unaligned inside Chunk 3
  ];

  // Explicit 4-chunk partition matching the 4 function boundaries for Chunk j -> Chunk j+2 testing!
  const explicit4Chunks = [
    [0, fnChunk1Start * 4],
    [fnChunk1Start * 4, fnChunk2Start * 4],
    [fnChunk2Start * 4, fnChunk3Start * 4],
    [fnChunk3Start * 4, TOTAL_WORDS * 4],
  ].map(([chunkStart, chunkEnd], chunkIndex) => {
    const startVm = VM_BASE + BigInt(chunkStart);
    const endVm = VM_BASE + BigInt(chunkEnd);
    return {
      chunkIndex,
      chunkStart,
      chunkEnd,
      startVm,
      endVm,
      wordBase: Math.floor(chunkStart / 4),
      words: Math.floor((chunkEnd - chunkStart) / 4),
      functionStarts: BigUint64Array.from(functionStarts.filter((a) => a >= startVm && a < endVm)),
    };
  });

  return {
    bytes,
    file,
    region,
    cstringRegion,
    functionStarts,
    explicit4Chunks,
    indices: {
      fnChunk0Body,
      fnChunk1Start,
      fnChunk2Start,
      fnChunk3Start,
      chunk2TargetBl,
      chunk2TargetB,
      chunk2TargetBcond,
      pcOf,
    },
    DATA_VM,
    CSTRING_VM,
  };
}

/**
 * Configures a VM classic worker with the given file, regions, and slice metadata.
 */
async function setupWorkerWithRegions(worker, { file, regions, functionStarts = [] }) {
  await worker.call('open', { file });
  await worker.call('setRegions', { regions });
  const sliceObj = {
    name: 'arm64',
    offset: 0n,
    size: BigInt(file.size),
    regions,
    functionStarts,
  };
  worker.sandbox.__testSlice = sliceObj;
  worker.evalInContext('slices = [globalThis.__testSlice]; delete globalThis.__testSlice;');
}

/* ── 1. Multi-chunk scanProgram bit-exactness vs single-worker baseline ── */

test('B-005: PC-relative writes to XZR do not emit references or change known SP', async () => {
  const words = new Uint32Array([
    0x9000001f, 0x910043e1, 0x1000001f, 0x90000002,
    0x9100405f, 0x9000001f, 0x910023e1, RET,
  ]);
  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('zero-register.bin', bytes);
  const region = {
    id:'text', section:'__text', segment:'__TEXT', fileOffset:0n,
    vmAddr:0x1000n, size:BigInt(bytes.length), exec:true, zerofill:false,
  };
  const worker = createClassicLegacyWorker({ standalone:true });
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  const legacy = await worker.call('scanProgram', { regionId:region.id });
  const { HexScanCore:core } = createVmScanWorker();
  const current = await core.scanProgramChunk({ file, region, chunkStart:0, chunkEnd:bytes.length });
  for (const scan of [legacy, current]) {
    assert.deepEqual(Array.from(scan.refFrom), [0x1010n, 0x1018n]);
    assert.deepEqual(Array.from(scan.refTo), [0x1010n, 0x1018n]);
  }
  const loopWords = [0x9000001f, 0x17ffffff]; // ADRP XZR; B to first instruction
  const loopBytes = wordsToBytes(loopWords);
  const loopFile = makeFileFromBytes('zero-register-loop.bin', loopBytes);
  const loop = await core.scanStage1Chunk({
    file:loopFile, region:{ ...region, size:BigInt(loopBytes.length) },
    chunkStart:0, chunkEnd:loopBytes.length,
  });
  assert.deepEqual(Array.from(loop.loopKillMasks), []);
  // ARM64-R2-D6-001. The immediate can be shifted by 12. Zero is an identity.
  for (const [word, expected] of [[0x91000421, [2]], [0x91400421, [2]], [0x91000021, []]]) {
    const bytes = wordsToBytes([word, 0x17ffffff]);
    const pass = await core.scanStage1Chunk({
      file:makeFileFromBytes('self-add.bin', bytes), region:{ ...region, size:BigInt(bytes.length) },
      chunkStart:0, chunkEnd:bytes.length,
    });
    assert.deepEqual(Array.from(pass.loopKillMasks), expected);
  }
});

test('REG-LOOP-FIRST-ADD: retain first-visit ADD and LDRB without losing the back-edge kill', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, page = 0x8000n;
  const start = encAdrp(10, base, page), materialize = encAddImm64(10, 10, 0x80);
  const step = encAddImm64(10, 10, 1), load = 0x39400141; // LDRB W1,[X10]
  const header = base + 16n, branch = base + 28n;
  const prefix = [[base + 4n, page + 0x80n, 0]];
  const firstVisit = [...prefix, [header, page + 0x81n, 0], [header + 4n, page + 0x81n, 1]];
  for (const [label, init, before, edge, expected, target] of [
    ['materialized', materialize, NOP, encBcond, firstVisit, page + 0x81n],
    ['bare ADRP', NOP, NOP, encB, [], page + 1n],
    ['replaced by ADRP', materialize, start, encBcond, prefix, page + 1n],
    ['lane overwrite', materialize, 0x4e183c0a, encB, prefix, page + 0x81n], // MOV X10,V0.D[1]
  ]) {
    // PRFM must never get an xref for the incremented loop pointer.
    const words = [start, init, before, NOP, step, load, 0xf9800140, edge(branch, header), RET];
    const file = makeFileFromBytes('loop.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    const check = scan => assert.deepEqual(Array.from(scan.refFrom, (from, i) =>
      [from, scan.refTo[i], scan.refKind[i]]), expected, label);
    for (const engine of [undefined, bridge]) {
      const ctx = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base], bridge:engine };
      const { loopKillAddrs, loopKillMasks } = await core.scanStage1Chunk(ctx);
      assert.deepEqual(Array.from(loopKillAddrs), [header], label);
      assert.deepEqual(Array.from(loopKillMasks), [(1 << 10) | (1 << 1)], label);
      check(await core.scanProgramChunk({ ...ctx, loopKillAddrs, loopKillMasks }));
    }
    const worker = createClassicLegacyWorker();
    await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
    check(await worker.call('scanProgram', { regionId:region.id }));
    const checkHits = hits => assert.deepEqual(Array.from(hits.results, hit => [hit.addr, hit.kind]),
      expected === firstVisit ? [[header, 'address'], [header + 4n, 'load']] : [], label);
    checkHits(await worker.call('xrefs', { regionId:region.id, target }));

    // Hosts loading the loop layer without scan-core still need the self-ADD
    // kill. Exercise the raw classic findXrefs with that actual prepass.
    const raw = createClassicLegacyWorker({ standalone:true });
    raw.sandbox.importScripts('./worker-loop-unconditional-fix.js');
    await setupWorkerWithRegions(raw, { file, regions:[region], functionStarts:[base] });
    const { entries } = await raw.sandbox.__backwardLoopEntryKills(region, null, 1);
    assert.deepEqual(Array.from(entries.get(header)), [1, 10], label);
    checkHits(await raw.sandbox.findXrefs({ regionId:region.id, target, epoch:1 }, region, entries));
  }
});

test('REG-LOOP-FIRST-ADD: a counted loop cannot use the first step as its exit address', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, page = 0x8000n, header = base + 12n, branch = base + 24n;
  const add = base + 16n, exit = base + 28n;
  const cbnz = rt => encCbz64(rt, branch, header) ^ 0x81000000; // CBNZ Wt,header
  const load = 0x3940012b, nextByte = 0x3840154b, decrement = 0xf100054a;
  const materialize = [encAdrp(9, base, page), encAddImm64(9, 9, 0x100)];
  const count = 0xd280006a; // MOV X10,#3
  for (const [label, first, before, edge, sites, prefix = [...materialize, count]] of [
    ['three iterations', load, decrement, encBcond(branch, header), [add]],
    ['adjacent materialization', load, decrement, encBcond(branch, header), [add], [count, ...materialize]],
    ['adjacent ADR', load, decrement, encBcond(branch, header), [add],
      [NOP, count, encAdr(9, base + 8n, page + 0x100n)]],
    ['loaded byte', load, nextByte, cbnz(11), [add, exit]],
    ['different register', load, nextByte, cbnz(10), [add]],
    ['skip increment', 0x3500006a, decrement, encBcond(branch, header), []], // CBNZ W10,+12
  ]) {
    const words = [...prefix, first, encAddImm64(9, 9, 0x10), before, edge, 0x3940012c, RET]; // LDRB W12,[X9]
    const file = makeFileFromBytes('exit.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    const target = page + 0x110n;
    const check = scan => {
      assert.deepEqual(Array.from(scan.refFrom).filter((_, i) => scan.refTo[i] === target), sites, label);
    };
    for (const engine of [undefined, bridge]) {
      const ctx = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base], bridge:engine };
      const { loopKillAddrs, loopKillMasks } = await core.scanStage1Chunk(ctx);
      check(await core.scanProgramChunk({ ...ctx, loopKillAddrs, loopKillMasks }));
    }
    const worker = createClassicLegacyWorker();
    await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
    check(await worker.call('scanProgram', { regionId:region.id }));
    const hits = await worker.call('xrefs', { regionId:region.id, target });
    assert.deepEqual(Array.from(hits.results, hit => hit.addr), sites.filter(site => site === add), '#289 clears on all control boundaries');
  }
});

test('REG-LOOP-FIRST-ADD: a forward conditional branch may skip the first increment', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, page = 0x8000n, header = base + 12n;
  const call = encBl(header, base + 0x100n), load = 0x3940026a; // LDRB W10,[X19]
  const ldrb = 0x3940012c, cmp = 0x6b0c017f; // LDRB W12,[X9]; CMP W11,W12
  for (const [label, previous, branch, canStep, setup = 0x5280006a] of [
    ['MOV W10,#3 then NOP', NOP, 0x3500004a, false], // CBNZ W10,+8
    ['fresh byte', load, 0x3500004a, true],
    ['other register', load, 0x3500004b, false],
    ['direct call result', call, 0x34000040, true], // CBZ W0,+8
    ['unrelated to call', call, 0xb4000041, false], // CBZ X1,+8
    ['indirect call', 0xd63f0100, 0x34000040, false],
    ['MOV W11,#3 then TBNZ W11,#0', NOP, 0x3700004b, false, 0x5280006b],
    ['B.NE on fresh byte', cmp, 0x54000041, true, ldrb],
    ['B.EQ swapped operands', 0x6b0b019f, 0x54000040, true, ldrb],
    ['unrelated load', cmp, 0x54000041, false, load],
    ['identical operands', 0x6b0c019f, 0x54000040, false, ldrb],
    ['shifted operand', cmp | 0x400, 0x54000041, false, ldrb],
    ['zero register', 0x6b0c03ff, 0x54000041, false, ldrb],
    ['different condition', cmp, 0x54000042, false, ldrb],
  ]) {
    const words = [encAdrp(19, base, page), encAddImm64(19, 19, 0x100), setup,
      previous, branch, encAddImm64(19, 19, 0x10), encBcond(base + 24n, header), RET];
    const file = makeFileFromBytes('skip.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    for (const engine of [undefined, bridge]) {
      const ctx = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base], bridge:engine };
      const { loopKillAddrs, loopKillMasks } = await core.scanStage1Chunk(ctx);
      assert.ok(loopKillMasks[0] & (1 << 19), label);
      const scan = await core.scanProgramChunk({ ...ctx, loopKillAddrs, loopKillMasks });
      assert.equal(Array.from(scan.refTo).includes(page + 0x110n), canStep, label);
    }
  }
});

test('#10205: B.NE cannot fall through when CMP requires a byte or halfword to exceed its range', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, page = 0x8000n;
  const byte = 0x3940012c, half = 0x7940012c, cmp = 0x6b0c017f; // LDR[B/H] W12,[X9]; CMP W11,W12
  const mov256 = 0x5280200b, mov65536 = 0x52a0002b;
  for (const [label, prefix, load, canStep, compare = cmp, branch = 0x54000041] of [
    ['byte against 256', [mov256], byte, false],
    ['byte against 255', [0x52801feb], byte, true],
    ['swapped operands', [mov256, NOP], byte, false, 0x6b0b019f],
    ['B.EQ can fall through', [mov256], byte, true, cmp, 0x54000040],
    ['halfword against 256', [mov256], half, true],
    ['halfword against 65536', [mov65536], half, false],
    ['whole word', [mov65536], 0xb940012c, true],
    ['MOVN X11,#0', [0x9280000b], byte, false],
    ['MOVZ X11,#1,LSL #32', [0xd2c0002b], byte, true],
    ['MOVK replaces low half', [mov256, 0x7280002b], byte, true],
    ['MOVK sets bit 16', [0x72a0002b], half, false],
    ['sixth prior instruction', [mov256, NOP, NOP, NOP, NOP, NOP], byte, false],
    ['post-indexed byte', [mov256], 0x3840152c, false],
    ['comparison uses updated base', [mov256], 0x385ff56c, true], // [X11],#-1 yields 255
  ]) {
    const header = base + BigInt((prefix.length + 2) * 4);
    const words = [encAdrp(10, base, page), encAddImm64(10, 10, 128), ...prefix,
      load, compare, branch, encAddImm64(10, 10, 16), 0x710005ad, encBcond(header + 20n, header), RET];
    const file = makeFileFromBytes('compare.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    for (const engine of [undefined, bridge]) {
      const ctx = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base], bridge:engine };
      const { loopKillAddrs, loopKillMasks } = await core.scanStage1Chunk(ctx);
      const scan = await core.scanProgramChunk({ ...ctx, loopKillAddrs, loopKillMasks });
      assert.equal(Array.from(scan.refTo).includes(page + 144n), canStep, label);
    }
  }
});

test('#10205: PRFM may use the adjacent initial pointer but never its increment', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, page = 0x8000n, header = base + 12n, prfm = 0xf9800140;
  const init = [encAdrp(10, base, page), encAddImm64(10, 10, 128)];
  for (const [prefix, sites] of [
    [[NOP, ...init], [base + 8n, header]],
    [[...init, NOP], [base + 4n]],
  ]) {
    const words = [...prefix, prfm, encAddImm64(10, 10, 16), prfm, encBcond(header + 12n, header), RET];
    const file = makeFileFromBytes('prefetch.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    const check = scan => assert.deepEqual(Array.from(scan.refFrom), [...sites, header + 4n]);
    for (const engine of [undefined, bridge]) {
      const ctx = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base], bridge:engine };
      const { loopKillAddrs, loopKillMasks } = await core.scanStage1Chunk(ctx);
      check(await core.scanProgramChunk({ ...ctx, loopKillAddrs, loopKillMasks }));
    }
    const worker = createClassicLegacyWorker();
    await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
    check(await worker.call('scanProgram', { regionId:region.id }));
    const hits = await worker.call('xrefs', { regionId:region.id, target:page + 128n });
    assert.deepEqual(Array.from(hits.results, hit => hit.addr), sites);
  }
});

test('#10205: an inner loop may preserve an untouched outer pointer for its first increment', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, page = 0x8000n;
  const step = encAddImm64(10, 10, 16), inner = encAddImm64(12, 12, 1);
  for (const [label, outerWord, innerWord, expectedSites] of [
    ['outer pointer untouched', NOP, inner, [base + 4n, base + 20n]],
    ['inner loop also changes X10', NOP, step, [base + 4n]],
    ['derived before inner loop', step, inner, [base + 4n, base + 8n]],
  ]) {
    const words = [encAdrp(10, base, page), encAddImm64(10, 10, 0x100),
      outerWord, innerWord, encBcond(base + 16n, base + 12n), step,
      encBcond(base + 24n, base + 8n), step, RET];
    const file = makeFileFromBytes('nested.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    const check = scan => assert.deepEqual(Array.from(scan.refFrom), expectedSites, label);
    for (const engine of [undefined, bridge]) {
      const ctx = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base], bridge:engine };
      const { loopKillAddrs, loopKillMasks } = await core.scanStage1Chunk(ctx);
      assert.deepEqual(Array.from(loopKillAddrs).sort((a,b) => Number(a-b)), [base + 8n, base + 12n], label);
      check(await core.scanProgramChunk({ ...ctx, loopKillAddrs, loopKillMasks }));
    }
    const worker = createClassicLegacyWorker();
    await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
    check(await worker.call('scanProgram', { regionId:region.id }));
  }
});

test('REG-LOOP-FIRST-ADD: derived fallback retains its original window and never becomes primary', () => {
  const { AddressProvenance, Words } = createClassicLegacyWorker().sandbox;
  const p = AddressProvenance.create({ rangeStart:0n, pairWindow:4, entryKills:[[12n, [0]]] });
  const step = rd => Words.pairedOffset(encAddImm64(rd, 0, 1));
  const fallback = { allowEntryFallback:true };
  p.note(0, 0x1000n, 0);
  assert.equal(p.resolvePair(step(0), 1), 0x1001n);
  p.note(1, 0x2000n, 2);
  p.enter(12n);
  assert.equal(p.resolvePair(step(0), 3), 0x1002n);
  assert.equal(p.resolvePair(step(1), 4), 0x1003n);
  for (const reg of [0, 1]) {
    assert.equal(p.base(reg, 5), null, 'derived fallback must replace any previous primary value');
    assert.equal(p.base(reg, 5, fallback), 0x1002n + BigInt(reg));
    assert.equal(p.base(reg, 6, fallback), null, 'the last primary ADD was at index 1');
  }
  assert.equal(p.resolvePair(step(0), 6), null);
});

test('1.1 multi-chunk scanProgram bit-exactness vs single-worker baseline (planProgramChunks + 4-chunk j->j+2 routing + all §3.1 fixtures)', async () => {
  const fx = buildComprehensiveArm64Fixture();
  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, {
    file: fx.file,
    regions: [fx.region, fx.cstringRegion],
    functionStarts: fx.functionStarts,
  });

  const baseline = await worker.call('scanProgram', { regionId: fx.region.id });
  const meta = await worker.call('getScanMeta', { regionId: fx.region.id });

  // A) Verify planProgramChunks splits ONLY on 4-byte aligned candidates while
  //    preserving ALL [chunkStartVm, chunkEndVm) entries (including unaligned ones)!
  const planned = await runParallelScanProgram({
    file: fx.file,
    region: meta.region,
    functionStarts: meta.functionStarts,
    stringRanges: meta.stringRanges,
    maxWorkers: 4,
    parallelThresholdBytes: 1024,
  });
  for (const chunk of planned.chunks) {
    assert.equal(chunk.chunkStart % 4, 0, 'chunkStart must be 4-byte aligned');
    assert.equal(chunk.chunkEnd % 4, 0, 'chunkEnd must be 4-byte aligned');
  }
  const preservedUnaligned = planned.chunks
    .flatMap((c) => Array.from(c.functionStarts))
    .filter((a) => ((a - fx.region.vmAddr) & 3n) !== 0n);
  assert.equal(preservedUnaligned.length, 4, 'all 4 unaligned functionStarts must be preserved in chunk payloads');
  assertProgramScansBitExact(planned.merged, baseline, 'planned multi-chunk scanProgram');

  // B) Verify 4-chunk execution where Chunk 0 jumps directly into Chunk 2 (skipping Chunk 1!)
  //    via BL, B, AND B.cond (routeCrossChunkForwardTargets j -> j+2):
  const { incomingByChunk, merged } = await runParallelScanProgram({
    file: fx.file,
    region: meta.region,
    functionStarts: meta.functionStarts,
    stringRanges: meta.stringRanges,
    explicitChunks: fx.explicit4Chunks,
    maxWorkers: 4,
  });

  const incomingChunk1 = Array.from(incomingByChunk[1]);
  const incomingChunk2 = Array.from(incomingByChunk[2]);
  assert.equal(incomingChunk1.length, 0, 'Chunk 1 must not receive Chunk 0 -> Chunk 2 forward targets');
  assert.deepEqual(incomingChunk2, [
    fx.indices.pcOf(fx.indices.chunk2TargetBl),
    fx.indices.pcOf(fx.indices.chunk2TargetB),
    fx.indices.pcOf(fx.indices.chunk2TargetBcond),
  ], 'Chunk 2 must receive all 3 cross-chunk forward targets (BL, B, B.cond) from Chunk 0');

  // Verify >4,096-instruction ADRP -> ADD/LDR pair was resolved in BOTH baseline and parallel!
  const refPairs = Array.from({ length: merged.refCount }, (_, i) => [merged.refFrom[i], merged.refTo[i], merged.refKind[i]]);
  assert.ok(
    refPairs.some(([from, to, kind]) => from === fx.indices.pcOf(4401) && to === fx.DATA_VM + 0x80n && kind === 0),
    'ADRP->ADD >4,096 insns apart must be resolved',
  );
  assert.ok(
    refPairs.some(([from, to, kind]) => from === fx.indices.pcOf(4402) && to === fx.DATA_VM + 0x100n && kind === 1),
    'ADRP->LDR >4,096 insns apart must be resolved',
  );

  // Verify Chunk 0 backward loops (B.NE, CBZ, #2117 unconditional B) killed clobbered bases,
  // while unchanged & rematerialized loops survived:
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(6)), 'Chunk 0 B.NE clobber with currentFunctionStart==null must kill x0');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(14)), 'Chunk 0 CBZ clobber must kill x3');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(22)), '#2117 unconditional backward B clobber must kill x7');
  assert.ok(refPairs.some(([from, to]) => from === fx.indices.pcOf(30) && to === fx.DATA_VM + 0x50n), 'unchanged loop base must survive');
  assert.ok(refPairs.some(([from, to]) => from === fx.indices.pcOf(38) && to === fx.DATA_VM + 0x70n), 'same-value rematerialized loop base must survive');

  // Verify cross-chunk forward targets invalidated x19 in Chunk 2:
  assert.ok(refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.fnChunk2Start + 1)), 'pre-target x19 ref must exist');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.chunk2TargetBl)), 'BL forward target from Chunk 0 must kill x19');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.chunk2TargetB)), 'B forward target from Chunk 0 must kill x19');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.chunk2TargetBcond)), 'B.cond forward target from Chunk 0 must kill x19');

  // Verify supplemental string-ref filter: LDP & LDADD to __cstring dropped, LDP to DATA_VM kept, canonical ADD/LDR to __cstring kept:
  assert.ok(refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.fnChunk1Start + 1)), 'canonical ADD to __cstring must be kept');
  assert.ok(refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.fnChunk1Start + 2)), 'canonical LDR to __cstring must be kept');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.fnChunk1Start + 3)), 'supplemental LDP to __cstring must be filtered');
  assert.ok(refPairs.some(([from, to]) => from === fx.indices.pcOf(fx.indices.fnChunk1Start + 6) && to === fx.DATA_VM + 0x30n), 'supplemental LDP to non-string DATA_VM must be kept');
  assert.ok(!refPairs.some(([from]) => from === fx.indices.pcOf(fx.indices.fnChunk1Start + 9)), 'supplemental LDADD to __cstring must be filtered');

  // Verify all 5 __crossBinaryExactKind encodings + LDR literal -> LOAD:
  const K = worker.sandbox.Words.KIND;
  assert.equal(merged.kinds[60], K.TRAP, 'UDF #0 -> TRAP');
  assert.equal(merged.kinds[61], K.LOGIC, 'BICS WZR -> LOGIC');
  assert.equal(merged.kinds[62], K.SHIFT, 'EXTR/ROR -> SHIFT');
  assert.equal(merged.kinds[63], K.FCONV, 'fixed-point SCVTF -> FCONV');
  assert.equal(merged.kinds[64], K.ARITH, 'SVE predicated ADD -> ARITH');
  assert.equal(merged.kinds[65], K.LOAD, 'LDR literal -> canonical LOAD');

  // Full bit-exact comparison against single-worker baseline!
  assertProgramScansBitExact(merged, baseline, '4-chunk j->j+2 scanProgram');
});

test('1.2 straddling-chunk kindLimit dual indexing parity (chunkWordBase + localIndex vs localIndex)', async () => {
  const fx = buildComprehensiveArm64Fixture();
  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, {
    file: fx.file,
    regions: [fx.region, fx.cstringRegion],
    functionStarts: fx.functionStarts,
  });

  // Chunk 1 spans wordBase=4500..7000; choose kindLimit=5000 right in the middle of Chunk 1!
  const kindLimit = 5000;
  const baseline = await worker.call('scanProgram', { regionId: fx.region.id, kindLimit });
  const meta = await worker.call('getScanMeta', { regionId: fx.region.id });
  const { merged } = await runParallelScanProgram({
    file: fx.file,
    region: meta.region,
    functionStarts: meta.functionStarts,
    stringRanges: meta.stringRanges,
    explicitChunks: fx.explicit4Chunks,
    maxWorkers: 4,
    kindLimit,
  });

  assert.equal(merged.kinds.length, kindLimit);
  assert.equal(merged.kindsCovered, kindLimit);
  assert.equal(merged.complete, false);
  assert.equal(merged.truncationReason, 'kind-stat-budget');
  assertProgramScansBitExact(merged, baseline, 'straddling kindLimit');
});

test('1.3 supplemental memoryAccess uint64 wraparound (BigInt.asUintN(64, full)) string-ref filter parity', async () => {
  // Place code near the top of 64-bit address space so ADR produces 0xfffffffffffffff0n,
  // and LDP [x8, #0x20] computes full = 0x10000000000000010n -> BigInt.asUintN(64, full) = 0x10n,
  // which lands inside __cstring at [0x0n, 0x100n)!
  const VM_BASE = 0xfffffffffffff000n;
  const words = new Uint32Array(256).fill(NOP);
  const pcOf = (i) => VM_BASE + BigInt(i * 4);
  words[0] = encAdr(8, pcOf(0), 0xfffffffffffffff0n);
  words[1] = encLdp64(0, 1, 8, 0x20);   // wraps to 0x10n (inside __cstring -> FILTERED!)
  words[2] = encLdp64(2, 3, 8, 0x120);  // wraps to 0x110n (outside __cstring -> KEPT!)
  words[3] = RET;
  words[128] = encAdr(8, pcOf(128), 0xfffffffffffffff0n);
  words[129] = encLdp64(0, 1, 8, 0x20);  // wraps to 0x10n -> FILTERED
  words[130] = encLdp64(2, 3, 8, 0x120); // wraps to 0x110n -> KEPT
  words[131] = RET;

  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('wrap64.bin', bytes);
  const region = {
    id: 'text_wrap',
    section: '__text',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: VM_BASE,
    size: BigInt(bytes.length),
    exec: true,
    zerofill: false,
  };
  const cstringRegion = {
    id: 'cstring_low',
    section: '__cstring',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: 0n,
    size: 0x100n,
    exec: false,
    zerofill: false,
  };

  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, {
    file,
    regions: [region, cstringRegion],
    functionStarts: [pcOf(0), pcOf(128)],
  });

  const baseline = await worker.call('scanProgram', { regionId: region.id });
  const meta = await worker.call('getScanMeta', { regionId: region.id });
  const { merged } = await runParallelScanProgram({
    file,
    region: meta.region,
    functionStarts: meta.functionStarts,
    stringRanges: meta.stringRanges,
    maxWorkers: 2,
    parallelThresholdBytes: 64,
  });

  const refFroms = Array.from(merged.refFrom);
  assert.ok(!refFroms.includes(pcOf(1)), 'wrapped LDP targeting [0x0n, 0x100n) __cstring must be filtered');
  assert.ok(refFroms.includes(pcOf(2)), 'wrapped LDP targeting 0x110n outside __cstring must be kept');
  assert.ok(!refFroms.includes(pcOf(129)), 'chunk 1 wrapped LDP targeting __cstring must be filtered');
  assert.ok(refFroms.includes(pcOf(130)), 'chunk 1 wrapped LDP outside __cstring must be kept');
  assertProgramScansBitExact(merged, baseline, 'uint64 wraparound string-ref filter');
});

test('1.4 standalone worker-legacy.js keeps 0B canonical-kind inlining gated when worker-kind-fix.js is not loaded', async () => {
  const words = new Uint32Array([
    UDF_0,
    BICS_WZR_W0_W0,
    EXTR_W0_W0_W0_0,
    SCVTF_FIX_S0_W0,
    SVE_ADD_Z0,
    encLdrLit64(0, 0x1000n + 20n, 0x1000n + 28n),
    RET,
    NOP,
  ]);
  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('kind-gate.bin', bytes);
  const region = {
    id: 'text_kind',
    section: '__text',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: 0x1000n,
    size: BigInt(bytes.length),
    exec: true,
    zerofill: false,
  };

  const standaloneWorker = createClassicLegacyWorker({ standalone: true });
  await setupWorkerWithRegions(standaloneWorker, { file, regions: [region] });
  const standaloneScan = await standaloneWorker.call('scanProgram', { regionId: region.id });

  const fullWorker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(fullWorker, { file, regions: [region] });
  const fullScan = await fullWorker.call('scanProgram', { regionId: region.id });

  const K = standaloneWorker.sandbox.Words.KIND;
  assert.equal(standaloneScan.kinds[5], K.LITERAL, 'standalone worker-legacy.js must preserve KIND.LITERAL');
  assert.equal(fullScan.kinds[5], K.LOAD, 'full worker.js must canonicalize LITERAL -> LOAD');
  assert.equal(fullScan.kinds[0], K.TRAP, 'full worker.js must canonicalize UDF #0 -> TRAP');
  assert.equal(fullScan.kinds[1], K.LOGIC, 'full worker.js must canonicalize BICS WZR -> LOGIC');
  assert.equal(fullScan.kinds[2], K.SHIFT, 'full worker.js must canonicalize EXTR -> SHIFT');
  assert.equal(fullScan.kinds[3], K.FCONV, 'full worker.js must canonicalize fixed-point SCVTF -> FCONV');
  assert.equal(fullScan.kinds[4], K.ARITH, 'full worker.js must canonicalize SVE ADD -> ARITH');
  assert.equal(standaloneScan.kinds[0], K.TRAP, 'standalone worker-legacy.js classifies UDF #0 natively as KIND.TRAP');
  assert.notEqual(standaloneScan.kinds[1], K.LOGIC, 'standalone worker-legacy.js must NOT apply __crossBinaryExactKind to BICS WZR');
  assert.notEqual(standaloneScan.kinds[2], K.SHIFT, 'standalone worker-legacy.js must NOT apply __crossBinaryExactKind to EXTR');
  assert.notEqual(standaloneScan.kinds[4], K.ARITH, 'standalone worker-legacy.js must NOT apply __crossBinaryExactKind to SVE ADD');
});

test('1.5 dataInCode ranges skipped in scanProgram (with unaligned span reason) and preserved in valueShapes', async () => {
  const VM_BASE = 0x10000n;
  const words = new Uint32Array(64).fill(NOP);
  const pcOf = (i) => VM_BASE + BigInt(i * 4);
  words[0] = encBl(pcOf(0), pcOf(20));
  words[8] = encBl(pcOf(8), pcOf(20));
  words[9] = encLdrUoff32(8, 19, 0x20);
  words[10] = encSubImm32(8, 8, 1);
  words[11] = encStrUoff32(8, 19, 0x20);
  words[12] = RET;
  words[20] = encBl(pcOf(20), pcOf(30));
  words[21] = encLdrUoff32(9, 19, 0x40);
  words[22] = encAddImm32(9, 9, 5);
  words[23] = encStrUoff32(9, 19, 0x40);
  words[24] = RET;

  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('dic.bin', bytes);
  const region = {
    id: 'text_dic',
    section: '__text',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: VM_BASE,
    size: BigInt(bytes.length),
    exec: true,
    zerofill: false,
    dataInCode: [
      { address: pcOf(8), length: 20 },
      { address: pcOf(13) + 2n, length: 2 },
    ],
  };

  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, { file, regions: [region], functionStarts: [pcOf(0), pcOf(20)] });

  const meta = await worker.call('getScanMeta', { regionId: region.id });
  assert.equal(meta.hasDataInCode, true, 'getScanMeta must flag hasDataInCode: true');

  const scan = await worker.call('scanProgram', { regionId: region.id });
  const callFroms = Array.from(scan.callFrom);
  assert.ok(callFroms.includes(pcOf(0)), 'code before dataInCode must be scanned');
  assert.ok(!callFroms.includes(pcOf(8)), 'BL inside dataInCode must be skipped');
  assert.ok(callFroms.includes(pcOf(20)), 'code after dataInCode must be scanned');
  assert.ok(
    scan.completeness.reasons.includes('aarch64-code-span-not-word-aligned'),
    'sub-4-byte code span must report aarch64-code-span-not-word-aligned',
  );

  const baselineShapes = await worker.call('valueShapes', { regionId: region.id });
  const { merged: parallelShapes } = await runParallelValueShapes({
    file,
    region: meta.region,
    maxWorkers: 2,
    parallelThresholdBytes: 64,
  });
  assert.deepEqual(
    Array.from(baselineShapes.addr),
    [pcOf(11), pcOf(23)],
    'valueShapes must preserve events inside dataInCode',
  );
  assertValueShapesBitExact(parallelShapes, baselineShapes, 'valueShapes with dataInCode');
});

/* ── 2. valueShapes bit-exactness vs single-worker baseline ─── */

test('2.1 valueShapes bit-exactness: BL;RET forgetAll pAmtKind clear, callee-saved x19 across BL, clamp & atomic RMW', async () => {
  const VM_BASE = 0x200000n;
  const words = new Uint32Array(512).fill(NOP);
  const pcOf = (i) => VM_BASE + BigInt(i * 4);

  words[10] = encLdrUoff32(19, 20, 0x10);
  words[11] = encBl(pcOf(11), pcOf(300));
  words[12] = encSubReg32(19, 19, 0);
  words[13] = encBicClamp32(19, 19);
  words[14] = encStrUoff32(19, 20, 0x10);
  words[254] = encBl(pcOf(254), pcOf(300));
  words[255] = RET;

  words[256] = encLdrUoff32(8, 19, 0x20);
  words[257] = encSubReg32(8, 8, 0);
  words[258] = encStrUoff32(8, 19, 0x20);
  words[260] = encLdrUoff32(8, 21, 0x30);
  words[261] = encLdrUoff32(9, 22, 0x08);
  words[262] = encSubReg32(8, 8, 9);
  words[263] = encStrUoff32(8, 21, 0x30);
  words[264] = LDADD_X1_X0_X2;
  words[265] = RET;

  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('shapes-bl-ret.bin', bytes);
  const region = {
    id: 'text_shapes',
    section: '__text',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: VM_BASE,
    size: BigInt(bytes.length),
    exec: true,
    zerofill: false,
  };

  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, { file, regions: [region] });
  const baseline = await worker.call('valueShapes', { regionId: region.id });
  const { chunks, merged } = await runParallelValueShapes({
    file,
    region,
    maxWorkers: 2,
    parallelThresholdBytes: 64,
  });

  assert.equal(chunks[1].chunkStart, 256 * 4, 'chunk 1 must snap immediately after BL; RET');
  assert.equal(merged.count, 4, 'should record all 4 shape events');
  assert.equal(merged.amtKind[0], 3, 'event 0 after BL (no RET) must have AMT_CALL (3)');
  assert.equal(merged.amtKind[1], 0, 'event 1 after BL; RET must have AMT_NONE (0), no pAmtKind bleed');
  assertValueShapesBitExact(merged, baseline, 'valueShapes BL;RET + callee-saved');
});

test('2.2 valueShapes with non-zero region.fileOffset (fat Mach-O slice) reads at fileOffset + winStart..winEnd', async () => {
  const FILE_OFFSET = 0x4000;
  const SLICE_WORDS = 512;
  const SLICE_BYTES = SLICE_WORDS * 4;
  const VM_BASE = 0x100004000n;

  const whole = new Uint8Array(FILE_OFFSET + SLICE_BYTES);
  const dvPrefix = new DataView(whole.buffer, 0, FILE_OFFSET);
  for (let off = 0; off < FILE_OFFSET; off += 4) dvPrefix.setUint32(off, RET, true);

  const sliceWords = new Uint32Array(SLICE_WORDS).fill(NOP);
  sliceWords[10] = encLdrUoff32(8, 19, 0x10);
  sliceWords[11] = encAddImm32(8, 8, 4);
  sliceWords[12] = encStrUoff32(8, 19, 0x10);
  sliceWords[200] = RET;
  sliceWords[300] = encLdrUoff32(9, 20, 0x24);
  sliceWords[301] = encSubImm32(9, 9, 2);
  sliceWords[302] = encStrUoff32(9, 20, 0x24);
  sliceWords[303] = RET;
  whole.set(wordsToBytes(sliceWords), FILE_OFFSET);

  const file = makeFileFromBytes('fat-slice-shapes.bin', whole);
  const region = {
    id: 'fat_text',
    section: '__text',
    segment: '__TEXT',
    fileOffset: BigInt(FILE_OFFSET),
    vmAddr: VM_BASE,
    size: BigInt(SLICE_BYTES),
    exec: true,
    zerofill: false,
  };

  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, { file, regions: [region] });
  const baseline = await worker.call('valueShapes', { regionId: region.id });
  const { chunks, merged } = await runParallelValueShapes({
    file,
    region,
    maxWorkers: 2,
    parallelThresholdBytes: 64,
  });

  assert.equal(chunks[1].chunkStart, 201 * 4, 'planShapeChunks must snap to word 201 using region.fileOffset');
  assert.equal(merged.count, 2);
  assertValueShapesBitExact(merged, baseline, 'valueShapes non-zero fileOffset');
});

test('2.3 valueShapes chunk boundary with no RET/B/BR in 64 KiB window merges/dedups cleanly', async () => {
  const SIZE_BYTES = 256 * 1024;
  const WORDS = SIZE_BYTES / 4;
  const allNops = new Uint32Array(WORDS).fill(NOP);
  const region = {
    id: 'no_term',
    section: '__text',
    segment: '__TEXT',
    fileOffset: 0n,
    vmAddr: 0x300000n,
    size: BigInt(SIZE_BYTES),
    exec: true,
    zerofill: false,
  };

  const emptyChunks = await planShapeChunks({
    file: makeFileFromBytes('no-term.bin', wordsToBytes(allNops)),
    region,
    maxWorkers: 4,
    isMobile: false,
    parallelThresholdBytes: 64,
  });
  assert.deepEqual(emptyChunks, [], 'no RET/B/BR in any 64 KiB window must return []');

  const VIRTUAL_SIZE = 36 * 1024 * 1024;
  const virtualFile = {
    name: 'virtual-36m.bin',
    size: VIRTUAL_SIZE,
    slice(start, end) {
      const a = Number(start);
      const b = Number(end);
      const len = Math.max(0, b - a);
      const buf = new Uint8Array(len);
      const dv = new DataView(buf.buffer);
      for (let off = 0; off + 4 <= len; off += 4) dv.setUint32(off, NOP, true);
      const retOff = 24 * 1024 * 1024 - 8;
      if (retOff >= a && retOff + 4 <= b) {
        dv.setUint32(retOff - a, RET, true);
      }
      return { arrayBuffer: async () => buf.buffer };
    },
  };
  const virtualRegion = { ...region, size: BigInt(VIRTUAL_SIZE) };
  const partialChunks = await planShapeChunks({
    file: virtualFile,
    region: virtualRegion,
    maxWorkers: 4,
    isMobile: false,
    parallelThresholdBytes: 16 * 1024 * 1024,
  });

  assert.equal(partialChunks.length, 2, 'missing terminator at split 1 must merge cleanly into 2 valid chunks');
  assert.equal(partialChunks[0].chunkStart, 0);
  assert.equal(partialChunks[0].chunkEnd, 24 * 1024 * 1024 - 4);
  assert.equal(partialChunks[1].chunkStart, partialChunks[0].chunkEnd);
  assert.equal(partialChunks[1].chunkEnd, VIRTUAL_SIZE);
  for (const c of partialChunks) {
    assert.ok(c.chunkEnd > c.chunkStart, 'no zero-length chunks');
  }
});

test('2.4 MAX_SHAPE_EVENTS capping semantics (totalEvents >= maxEvents || anyChunkCapped)', async () => {
  const region = { id: 'cap_shapes', vmAddr: 0x1000n, size: 1024n, fileOffset: 0n };
  const makeChunk = (chunkIndex, count, capped = false) => ({
    chunkIndex,
    count,
    capped,
    addr: new BigUint64Array(count).map((_, i) => 0x1000n + BigInt(chunkIndex * 100 + i * 4)),
    disp: new Int32Array(count).fill(0x20),
    size: new Uint8Array(count).fill(4),
    flags: new Uint8Array(count).fill(1),
    amtKind: new Uint8Array(count).fill(2),
    amtDisp: new Int32Array(count).fill(0),
    span: new Int32Array(count).fill(0x20),
    amtSize: new Uint8Array(count).fill(0),
    amtSpan: new Int32Array(count).fill(0),
  });

  const below = mergeChunkShapeScans({ region, chunkResults: [makeChunk(0, 4), makeChunk(1, 5)], maxEvents: 10 });
  assert.equal(below.count, 9);
  assert.equal(below.capped, false, 'totalEvents < maxEvents with no chunk capped must not be capped');

  const exact = mergeChunkShapeScans({ region, chunkResults: [makeChunk(0, 5), makeChunk(1, 5)], maxEvents: 10 });
  assert.equal(exact.count, 10);
  assert.equal(exact.capped, true, 'totalEvents === maxEvents must set capped: true (>= semantics)');

  const over = mergeChunkShapeScans({ region, chunkResults: [makeChunk(0, 6), makeChunk(1, 6)], maxEvents: 10 });
  assert.equal(over.count, 10);
  assert.equal(over.capped, true, 'totalEvents > maxEvents must clamp count and set capped: true');

  const chunkFlagged = mergeChunkShapeScans({ region, chunkResults: [makeChunk(0, 3, true), makeChunk(1, 2, false)], maxEvents: 10 });
  assert.equal(chunkFlagged.count, 5);
  assert.equal(chunkFlagged.capped, true, 'anyChunkCapped must propagate capped: true');
});

/* ── 3. Budget, cap semantics, and zero-copy mergeProgramScans ── */

test('3.1 budgetCapped triggers fail-fast without conflating with callsLimitCapped/refsLimitCapped', async () => {
  const vmWorker = createVmScanWorker();
  const { HexScanCore } = vmWorker;
  const VM_BASE = 0x400000n;
  const WORDS = 512;
  const words = new Uint32Array(WORDS);
  for (let i = 0; i < WORDS; i++) {
    words[i] = encBl(VM_BASE + BigInt(i * 4), VM_BASE + BigInt(((i + 1) % WORDS) * 4));
  }
  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('budget-cap.bin', bytes);
  const region = { id: 'text_budget', vmAddr: VM_BASE, size: BigInt(bytes.length), fileOffset: 0n };

  const budgetRes = await HexScanCore.scanProgramChunk({
    file,
    region,
    chunkIndex: 0,
    chunkStart: 0,
    chunkEnd: bytes.length,
    functionStarts: [],
    globalKindCap: WORDS,
    callLimit: 10_000,
    refLimit: 10_000,
    chunkBudgetBytes: 512 + 600,
  });
  assert.equal(budgetRes.budgetCapped, true, 'tight chunkBudgetBytes must set budgetCapped: true');
  assert.equal(budgetRes.callsLimitCapped, false, 'budget exhaustion must NOT conflate with callsLimitCapped');
  assert.equal(budgetRes.refsLimitCapped, false, 'budget exhaustion must NOT conflate with refsLimitCapped');

  const zeroLimitRes = await HexScanCore.scanProgramChunk({
    file,
    region,
    chunkIndex: 0,
    chunkStart: 0,
    chunkEnd: bytes.length,
    functionStarts: [],
    globalKindCap: WORDS,
    callLimit: 0,
    refLimit: 10_000,
    chunkBudgetBytes: PROGRAM_INDEX_BUDGET_BYTES,
  });
  assert.equal(zeroLimitRes.callCount, 0);
  assert.equal(zeroLimitRes.callsLimitCapped, true, 'callLimit === 0 with calls present must set callsLimitCapped: true');
  assert.equal(zeroLimitRes.budgetCapped, false, 'callLimit === 0 must NOT set budgetCapped');

  assert.equal(computeWaveConcurrency({ remainingBudget: 100 * 1024 * 1024, maxWaveWorkers: 4, isMobile: false }), 4);
  assert.equal(computeWaveConcurrency({ remainingBudget: 60 * 1024 * 1024, maxWaveWorkers: 4, isMobile: false }), 2);
  assert.equal(computeWaveConcurrency({ remainingBudget: 30 * 1024 * 1024, maxWaveWorkers: 4, isMobile: false }), 1);
  assert.equal(computeWaveConcurrency({ remainingBudget: 50 * 1024 * 1024, maxWaveWorkers: 2, isMobile: true }), 2);
  assert.equal(computeWaveConcurrency({ remainingBudget: 30 * 1024 * 1024, maxWaveWorkers: 2, isMobile: true }), 1);
  assert.equal(computeWaveConcurrency({ remainingBudget: 100 * 1024 * 1024, maxWaveWorkers: 4, hidden: true }), 1);

  vmWorker.terminate();
});

test('3.2 strict > check for callsCapped and refsCapped at exact limit vs limit + 1', async () => {
  const VM_BASE = 0x500000n;
  const words = new Uint32Array(256).fill(NOP);
  const pcOf = (i) => VM_BASE + BigInt(i * 4);
  words[0] = encBl(pcOf(0), pcOf(128));
  words[1] = encBl(pcOf(1), pcOf(128));
  words[2] = encBl(pcOf(2), pcOf(128));
  words[3] = encAdr(0, pcOf(3), pcOf(200));
  words[4] = encAdr(1, pcOf(4), pcOf(204));
  words[5] = RET;

  words[128] = encBl(pcOf(128), pcOf(0));
  words[129] = encBl(pcOf(129), pcOf(0));
  words[130] = encBl(pcOf(130), pcOf(0));
  words[131] = encAdr(2, pcOf(131), pcOf(208));
  words[132] = encAdr(3, pcOf(132), pcOf(212));
  words[133] = RET;

  const bytes = wordsToBytes(words);
  const file = makeFileFromBytes('exact-caps.bin', bytes);
  const region = { id: 'text_caps', section: '__text', segment: '__TEXT', fileOffset: 0n, vmAddr: VM_BASE, size: BigInt(bytes.length), exec: true, zerofill: false };
  const functionStarts = [pcOf(0), pcOf(128)];

  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, { file, regions: [region], functionStarts });

  const baseExact = await worker.call('scanProgram', { regionId: region.id, callLimit: 6, refLimit: 4 });
  const parExact = (await runParallelScanProgram({
    file, region, functionStarts, maxWorkers: 2, parallelThresholdBytes: 64, callLimit: 6, refLimit: 4,
  })).merged;
  assert.equal(parExact.callCount, 6);
  assert.equal(parExact.refCount, 4);
  assert.equal(parExact.callsCapped, false, 'totalCalls === callLimit must NOT be callsCapped');
  assert.equal(parExact.refsCapped, false, 'totalRefs === refLimit must NOT be refsCapped');
  assert.equal(parExact.complete, true);
  assertProgramScansBitExact(parExact, baseExact, 'exact limit (not capped)');

  const baseOver = await worker.call('scanProgram', { regionId: region.id, callLimit: 5, refLimit: 3 });
  const parOver = (await runParallelScanProgram({
    file, region, functionStarts, maxWorkers: 2, parallelThresholdBytes: 64, callLimit: 5, refLimit: 3,
  })).merged;
  assert.equal(parOver.callCount, 5);
  assert.equal(parOver.refCount, 3);
  assert.equal(parOver.callsCapped, true, 'totalCalls === callLimit + 1 MUST set callsCapped');
  assert.equal(parOver.refsCapped, true, 'totalRefs === refLimit + 1 MUST set refsCapped');
  assert.equal(parOver.complete, false);
  assertProgramScansBitExact(parOver, baseOver, 'limit + 1 (capped)');
});

test('3.3 zero-copy mergeProgramScans fast path + cross-realm vm TypedArray & plain JS array parity', () => {
  const callFrom = new BigUint64Array([0x1000n, 0x1004n]);
  const callTo = new BigUint64Array([0x2000n, 0x2004n]);
  const refFrom = new BigUint64Array([0x1008n, 0x100cn, 0x9999n]);
  const refTo = new BigUint64Array([0x3000n, 0x3004n, 0x9999n]);
  const refKind = new Uint8Array([0, 1, 9]);
  const kinds = new Uint8Array([19, 19, 2, 5]);
  const sameRealmScan = {
    regionId: 'r0',
    vmAddr: 0x1000n,
    words: 4,
    callFrom,
    callTo,
    callCount: 2,
    refFrom,
    refTo,
    refKind,
    refCount: 2,
    kinds,
    kindsCovered: 4,
    complete: true,
  };

  const mergedFast = mergeProgramScans([sameRealmScan]);
  assert.strictEqual(mergedFast.callFrom, callFrom, 'exact-length callFrom must be zero-copy identical reference');
  assert.strictEqual(mergedFast.callTo, callTo, 'exact-length callTo must be zero-copy identical reference');
  assert.strictEqual(mergedFast.refFrom.buffer, refFrom.buffer, 'trimmed refFrom must be zero-copy subarray');
  assert.equal(mergedFast.refFrom.length, 2);
  assert.strictEqual(mergedFast.refTo.buffer, refTo.buffer, 'trimmed refTo must be zero-copy subarray');
  assert.strictEqual(mergedFast.refKind.buffer, refKind.buffer, 'trimmed refKind must be zero-copy subarray');
  assert.strictEqual(mergedFast.kindRegions[0].kinds, kinds, 'exact-length kinds must be zero-copy identical reference');

  const crossRealm = vm.runInNewContext(`({
    regionId: 'r0',
    vmAddr: 0x1000n,
    words: 4,
    callFrom: new BigUint64Array([0x1000n, 0x1004n]),
    callTo: new BigUint64Array([0x2000n, 0x2004n]),
    callCount: 2,
    refFrom: new BigUint64Array([0x1008n, 0x100cn, 0x9999n]),
    refTo: new BigUint64Array([0x3000n, 0x3004n, 0x9999n]),
    refKind: new Uint8Array([0, 1, 9]),
    refCount: 2,
    kinds: new Uint8Array([19, 19, 2, 5]),
    kindsCovered: 4,
    complete: true,
  })`);
  assert.equal(crossRealm.callFrom instanceof BigUint64Array, false, 'precondition: vm TypedArray is cross-realm');

  const mergedCross = mergeProgramScans([crossRealm]);
  assert.ok(mergedCross.callFrom instanceof BigUint64Array, 'cross-realm merge must produce main-realm BigUint64Array');
  assert.ok(mergedCross.refKind instanceof Uint8Array, 'cross-realm merge must produce main-realm Uint8Array');
  assert.ok(mergedCross.kindRegions[0].kinds instanceof Uint8Array, 'cross-realm kinds must produce main-realm Uint8Array');
  assert.deepEqual(Array.from(mergedCross.callFrom), Array.from(mergedFast.callFrom));
  assert.deepEqual(Array.from(mergedCross.callTo), Array.from(mergedFast.callTo));
  assert.deepEqual(Array.from(mergedCross.refFrom), Array.from(mergedFast.refFrom));
  assert.deepEqual(Array.from(mergedCross.refTo), Array.from(mergedFast.refTo));
  assert.deepEqual(Array.from(mergedCross.refKind), Array.from(mergedFast.refKind));
  assert.deepEqual(Array.from(mergedCross.kindRegions[0].kinds), Array.from(mergedFast.kindRegions[0].kinds));

  const plainScan = {
    regionId: 'r0',
    vmAddr: 0x1000n,
    words: 4,
    callFrom: [0x1000n, 0x1004n],
    callTo: [0x2000n, 0x2004n],
    callCount: 2,
    refFrom: [0x1008n, 0x100cn],
    refTo: [0x3000n, 0x3004n],
    refKind: [0, 1],
    refCount: 2,
    kinds: [19, 19, 2, 5],
    kindsCovered: 4,
    complete: true,
  };
  const mergedPlain = mergeProgramScans([plainScan]);
  assert.deepEqual(Array.from(mergedPlain.callFrom), Array.from(mergedFast.callFrom));
  assert.deepEqual(Array.from(mergedPlain.refTo), Array.from(mergedFast.refTo));
  assert.deepEqual(Array.from(mergedPlain.kindRegions[0].kinds), Array.from(mergedFast.kindRegions[0].kinds));
});

/* ── 4. classifyExecutableCoverage equivalence ──────────────── */

test('4.1a classifyExecutableCoverage matches contiguous readBytes oracle across unaligned seam, !hit hole, fat regionIds & EOF short read', async () => {
  const fileBytes = new Uint8Array(0x4c);
  const slice1Contiguous = wordsToBytes([NOP, 0, RET, NOP, RET, 0, NOP, RET, NOP], 'little');
  fileBytes.set(slice1Contiguous, 0x00);
  fileBytes.set(wordsToBytes([NOP, RET], 'little'), 0x40);
  fileBytes.set(wordsToBytes([NOP], 'little'), 0x48);

  const file = makeFileFromBytes('coverage-seam.bin', fileBytes);
  const regions = [
    { id: 'regA', vmAddr: 0x1000n, size: 0x0en, fileOffset: 0x00n, exec: true, zerofill: false },
    { id: 'regB', vmAddr: 0x100en, size: 0x16n, fileOffset: 0x0en, exec: true, zerofill: false },
    { id: 'regC', vmAddr: 0x2000n, size: 0x08n, fileOffset: 0x40n, exec: true, zerofill: false },
    { id: 'regD', vmAddr: 0x3000n, size: 0x10n, fileOffset: 0x48n, exec: true, zerofill: false },
  ];

  const contiguousReadBytes = async (addr, lenBig) => {
    const len = Number(lenBig);
    const out = new Uint8Array(len);
    let written = 0;
    let cur = BigInt(addr);
    while (written < len) {
      const r = regions.find((reg) => cur >= reg.vmAddr && cur < reg.vmAddr + reg.size);
      if (!r) return out.subarray(0, written);
      const avail = Number(r.vmAddr + r.size - cur);
      const take = Math.min(len - written, avail);
      const fOff = Number(r.fileOffset + (cur - r.vmAddr));
      if (fOff >= fileBytes.length) return out.subarray(0, written);
      const readable = Math.min(take, fileBytes.length - fOff);
      out.set(fileBytes.subarray(fOff, fOff + readable), written);
      written += readable;
      cur += BigInt(readable);
      if (readable < take) return out.subarray(0, written);
    }
    return out;
  };

  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, { file, regions });

  // Unaligned head [0x1001n..0x1004n) and unaligned tail [0x1020n..0x1023n) spanning the unaligned seam at 0x100en:
  const functions = [0x1000n, 0x1023n];
  const functionEnds = [0x1001n, 0x1024n];

  const oracleCov = await executableByteCoverage({
    regions,
    functions,
    functionEnds,
    architecture: 'arm64',
    endian: 'little',
    readBytes: contiguousReadBytes,
  });

  const workerCov = await executableByteCoverage({
    regions,
    functions,
    functionEnds,
    architecture: 'arm64',
    endian: 'little',
    classifyGaps: ({ gaps, endian }) => worker.call('classifyExecutableCoverage', {
      gaps,
      regionIds: regions.map((r) => r.id),
      endian,
    }),
  });

  assert.deepEqual(workerCov, oracleCov, 'worker classifyExecutableCoverage must match contiguous oracle bit-for-bit');
  assert.ok(
    workerCov.unclassified.some((s) => s.start <= 0x100cn && s.end >= 0x1010n && s.class === 'padding'),
    'unaligned seam 4-byte stitched NOP must be classified as padding',
  );

  // Missing-region `!hit` monotonic alignment:
  const holeRes = await worker.call('classifyExecutableCoverage', {
    gaps: [{ start: 0x1800n, end: 0x2008n }],
    regionIds: ['regC'],
    endian: 'little',
  });
  assert.deepEqual(Array.from(holeRes.spans, (x) => ({ start: x.start, end: x.end, class: x.class })), [
    { start: 0x1800n, end: 0x2000n, class: 'unknown' },
    { start: 0x2000n, end: 0x2004n, class: 'padding' },
    { start: 0x2004n, end: 0x2008n, class: 'unknown' },
  ]);

  // Fat-Mach-O multi-slice regionIds isolation:
  const fatBytes = new Uint8Array(16);
  fatBytes.set(wordsToBytes([NOP, NOP], 'little'), 0);
  fatBytes.set(wordsToBytes([RET, RET], 'little'), 8);
  const fatFile = makeFileFromBytes('fat-cov.bin', fatBytes);
  const fatRegions = [
    { id: 's0_text', vmAddr: 0x5000n, size: 8n, fileOffset: 0n, exec: true, zerofill: false },
    { id: 's1_text', vmAddr: 0x5000n, size: 8n, fileOffset: 8n, exec: true, zerofill: false },
  ];
  await setupWorkerWithRegions(worker, { file: fatFile, regions: fatRegions });
  const s1Cov = await worker.call('classifyExecutableCoverage', {
    gaps: [{ start: 0x5000n, end: 0x5008n }],
    regionIds: ['s1_text'],
    endian: 'little',
  });
  assert.deepEqual(Array.from(s1Cov.spans, (x) => ({ start: x.start, end: x.end, class: x.class })), [{ start: 0x5000n, end: 0x5008n, class: 'unknown' }], 'regionIds must isolate slice 1');

  // Empty gaps: classifyGaps must NOT be called.
  let classifyCalls = 0;
  const fullCov = await executableByteCoverage({
    regions: [fatRegions[0]],
    functions: [0x5000n],
    functionEnds: [0x5008n],
    architecture: 'arm64',
    classifyGaps: () => { classifyCalls++; return { spans: [] }; },
  });
  assert.equal(classifyCalls, 0, 'classifyGaps must be skipped when gaps.length === 0');
  assert.equal(fullCov.unclassified.length, 0);
});

test('4.1b sub-4-byte gap [0x1001n, 0x1003n) parity between readBytes oracle and worker classifyExecutableCoverage', async () => {
  const raw = wordsToBytes([NOP, RET], 'little');
  const file = makeFileFromBytes('sub4-gap.bin', raw);
  const regions = [{ id: 'r_sub4', vmAddr: 0x1000n, size: 8n, fileOffset: 0n, exec: true, zerofill: false }];
  const worker = createClassicLegacyWorker({ standalone: false });
  await setupWorkerWithRegions(worker, { file, regions });

  const functions = [0x1000n, 0x1003n];
  const functionEnds = [0x1001n, 0x1008n];

  const oracleCov = await executableByteCoverage({
    regions,
    functions,
    functionEnds,
    architecture: 'arm64',
    endian: 'little',
    readBytes: async (addr, len) => raw.subarray(Number(addr - 0x1000n), Number(addr - 0x1000n) + Number(len)),
  });

  const workerCov = await executableByteCoverage({
    regions,
    functions,
    functionEnds,
    architecture: 'arm64',
    endian: 'little',
    classifyGaps: ({ gaps, endian }) => worker.call('classifyExecutableCoverage', {
      gaps,
      regionIds: ['r_sub4'],
      endian,
    }),
  });

  assert.deepEqual(workerCov.unclassified, [{ start: 0x1001n, end: 0x1003n, class: 'unknown' }]);
  assert.deepEqual(oracleCov.unclassified, workerCov.unclassified, 'sub-4-byte gap must emit one single unknown span without duplication');
});

test('4.2 classifyExecutableCoverage arm64e (little-endian) and aarch64_be (big-endian) equivalence', async () => {
  const leBytes = wordsToBytes([NOP, 0, RET, NOP], 'little');
  const beBytes = wordsToBytes([NOP, 0, RET, NOP], 'big');

  for (const { arch, endian, raw } of [
    { arch: 'arm64e', endian: 'little', raw: leBytes },
    { arch: 'aarch64_be', endian: 'big', raw: beBytes },
  ]) {
    const file = makeFileFromBytes(`cov-${arch}.bin`, raw);
    const regions = [
      { id: `${arch}_a`, vmAddr: 0x1000n, size: 6n, fileOffset: 0n, exec: true, zerofill: false },
      { id: `${arch}_b`, vmAddr: 0x1006n, size: 10n, fileOffset: 6n, exec: true, zerofill: false },
    ];
    const worker = createClassicLegacyWorker({ standalone: false });
    await setupWorkerWithRegions(worker, { file, regions });

    const oracle = await executableByteCoverage({
      regions,
      architecture: arch,
      endian,
      readBytes: async (addr, len) => raw.subarray(Number(addr - 0x1000n), Number(addr - 0x1000n) + Number(len)),
    });
    const viaWorker = await executableByteCoverage({
      regions,
      architecture: arch,
      endian,
      classifyGaps: ({ gaps, endian: e }) => worker.call('classifyExecutableCoverage', {
        gaps,
        regionIds: regions.map((r) => r.id),
        endian: e,
      }),
    });

    assert.deepEqual(viaWorker, oracle, `${arch} (${endian}) must match oracle`);
    assert.deepEqual(viaWorker.unclassified, [
      { start: 0x1000n, end: 0x1008n, class: 'padding' },
      { start: 0x1008n, end: 0x100cn, class: 'unknown' },
      { start: 0x100cn, end: 0x1010n, class: 'padding' },
    ], `${arch} (${endian}) exact span classes`);
  }
});

test('4.3 classifyExecutableCoverage AbortSignal, cancelled result, StaleRequestError, and Unknown-request fallback', async () => {
  const raw = wordsToBytes([NOP, RET], 'little');
  const regions = [{ id: 'r', vmAddr: 0x1000n, size: 8n, fileOffset: 0n, exec: true, zerofill: false }];
  let readBytesCalls = 0;
  const readBytes = async (addr, len) => {
    readBytesCalls++;
    return raw.subarray(Number(addr - 0x1000n), Number(addr - 0x1000n) + Number(len));
  };

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => executableByteCoverage({
      regions,
      architecture: 'arm64',
      signal: ac.signal,
      readBytes,
      classifyGaps: () => { throw new Error('should not be called'); },
    }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(readBytesCalls, 0);

  await assert.rejects(
    () => executableByteCoverage({
      regions,
      architecture: 'arm64',
      readBytes,
      classifyGaps: async () => ({ spans: [], cancelled: true }),
    }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(readBytesCalls, 0);

  const staleErr = Object.assign(new Error('Stale analysis request.'), { name: 'StaleRequestError', stale: true });
  await assert.rejects(
    () => executableByteCoverage({
      regions,
      architecture: 'arm64',
      readBytes,
      classifyGaps: async () => { throw staleErr; },
    }),
    (err) => err === staleErr && err.stale === true,
  );
  assert.equal(readBytesCalls, 0);

  const fallbackCov = await executableByteCoverage({
    regions,
    architecture: 'arm64',
    readBytes,
    classifyGaps: async () => { throw new Error('Unknown request: classifyExecutableCoverage'); },
  });
  assert.ok(readBytesCalls > 0, 'Unknown request must fall back to readBytes');
  assert.deepEqual(fallbackCov.unclassified, [
    { start: 0x1000n, end: 0x1004n, class: 'padding' },
    { start: 0x1004n, end: 0x1008n, class: 'unknown' },
  ]);
});

test('3.4 Backend.scanProgram Stage 2 budgetCapped and >96 MiB clampedBytes fail-fast fallback to legacy worker', async () => {
  const { Backend } = await import('../js/backend.js');
  const region = { id: 'text', vmAddr: 0x100000n, fileOffset: 0n, size: 1024n, name: '__text' };
  const fnStarts = new BigUint64Array([0x100000n, 0x100200n]);
  const raw = new ArrayBuffer(1024);
  const fakeFile = {
    size: 1024,
    slice(start, end) {
      return { arrayBuffer: async () => raw.slice(Number(start), Number(end)) };
    },
  };

  class LocalMockWorker {
    constructor(onPost) {
      this.onPost = onPost;
      this.sent = [];
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      if (this.terminated) return;
      this.sent.push(msg);
      if (this.onPost) this.onPost(this, msg);
    }
    emit(data) {
      if (this.terminated || !this.onmessage) return;
      this.onmessage({ data });
    }
    terminate() { this.terminated = true; }
  }

  for (const mode of ['budgetCapped', 'clampedBytesExceed96MiB']) {
    const scanWorkers = [];
    let legacyFallbackCalls = 0;
    const b = new Backend({
      parallelScanThresholdBytes: 256,
      scanWorkerFactory: () => {
        const w = new LocalMockWorker((worker, msg) => {
          if (msg.t === 'scanStage1') {
            queueMicrotask(() => worker.emit({
              t: 'res', ok: true, id: msg.id, result: {
                chunkIndex: msg.chunkIndex,
                crossChunkForwardTargets: new BigUint64Array(0),
                loopKillAddrs: new BigUint64Array(0),
                loopKillMasks: new Uint32Array(0),
              },
            }));
          } else if (msg.t === 'scanProgramChunk') {
            if (msg.chunkIndex === 0) {
              queueMicrotask(() => worker.emit({
                t: 'res', ok: true, id: msg.id, result: {
                  chunkIndex: 0,
                  callFrom: new BigUint64Array(0),
                  callTo: new BigUint64Array(0),
                  refFrom: new BigUint64Array(0),
                  refTo: new BigUint64Array(0),
                  refKind: new Uint8Array(0),
                  kinds: new Uint8Array(Math.floor((msg.chunkEnd - msg.chunkStart) / 4)),
                  callCount: mode === 'clampedBytesExceed96MiB' ? 7_000_000 : 1,
                  refCount: 0,
                  budgetCapped: mode === 'budgetCapped',
                  callsLimitCapped: false,
                  refsLimitCapped: false,
                },
              }));
            }
          }
        });
        scanWorkers.push(w);
        return w;
      },
    });
    b.formatId = 'macho';
    b._activeMachArchitecture = 'arm64';
    b.file = fakeFile;
    b.legacyWorker = new LocalMockWorker((worker, msg) => {
      if (msg.t === 'getScanMeta') {
        worker.emit({
          t: 'ok', id: msg.id, epoch: msg.epoch,
          result: { region, functionStarts: fnStarts, stringRanges: [], hasDataInCode: false },
        });
      } else if (msg.t === 'scanProgram') {
        legacyFallbackCalls++;
        worker.emit({
          t: 'ok', id: msg.id, epoch: msg.epoch,
          result: { regionId: 'text', fromLegacyFallback: mode, callFrom: new BigUint64Array(0) },
        });
      }
    });

    const res = await b.scanProgram('text');
    assert.equal(legacyFallbackCalls, 1, `${mode} must trigger single-worker legacy fallback`);
    assert.equal(res.fromLegacyFallback, mode);
    assert.ok(scanWorkers.some((w) => w.sent.some((m) => m.t === 'cancel')), `${mode} must cancel remaining in-flight wave job`);
    assert.equal(b.pending.size, 0);
    b.dispose();
  }
});

test('5.1 guessFunctions bit-exactness: __addressBitmap.forEach parity, cached vs uncached metadata/dataPointers/unwind, and cancelled cache hygiene', async () => {
  const worker = createClassicLegacyWorker({ standalone: false });

  // Part A: __addressBitmap.forEach parity against dense scan (27 words, not divisible by 8)
  const region = { id: 'text', vmAddr: 0x100004000n, fileOffset: 0n, size: 108n, exec: true, name: '__text' };
  const bm = worker.sandbox.__addressBitmap(region);
  const expectedAddrs = [
    0x100004000n,
    0x100004004n,
    0x10000401cn,
    0x100004020n,
    0x100004044n,
    0x100004068n,
  ];
  for (const a of expectedAddrs) bm.add(a);

  const viaForEach = [];
  bm.forEach((a) => viaForEach.push(a));
  const viaDense = [];
  for (let off = 0n; off < region.size; off += 4n) {
    const a = region.vmAddr + off;
    if (bm.has(a)) viaDense.push(a);
  }
  assert.deepEqual(viaForEach, expectedAddrs);
  assert.deepEqual(viaForEach, viaDense, '__addressBitmap.forEach must match dense scan bit-for-bit');

  // Part B: guessFunctions cached (requestId != null) vs uncached (requestId == null) with __const data pointers + cancelled cache hygiene
  const codeWords = new Uint32Array(128);
  codeWords[0] = 0xa9bf7bfd; // STP x29, x30, [sp, #-16]!
  codeWords[1] = 0x9400003f; // BL +63 words -> index 64 (0x100004100)
  codeWords[2] = 0xa8c17bfd; // LDP x29, x30, [sp], #16
  codeWords[3] = 0xd65f03c0; // RET
  codeWords[64] = 0xa9bf7bfd;
  codeWords[65] = 0xd503201f;
  codeWords[66] = 0xa8c17bfd;
  codeWords[67] = 0xd65f03c0;
  codeWords[96] = 0xa9bf7bfd; // Discovered via __const data pointer
  codeWords[97] = 0xd503201f;
  codeWords[98] = 0xa8c17bfd;
  codeWords[99] = 0xd65f03c0;

  const totalBytes = 544;
  const backing = new ArrayBuffer(totalBytes);
  new Uint8Array(backing, 0, 512).set(new Uint8Array(codeWords.buffer));
  const dv = new DataView(backing);
  dv.setBigUint64(512, 0x100004180n, true);
  dv.setBigUint64(520, 0x100004000n, true);
  dv.setBigUint64(528, 0xdeadbeefn, true);

  const syntheticFile = {
    size: totalBytes,
    slice(startOff, endOff) {
      return { arrayBuffer: async () => backing.slice(Number(startOff), Number(endOff)) };
    },
  };
  const textRegion = { id: 'r_text', sliceIndex: 0, vmAddr: 0x100004000n, fileOffset: 0n, size: 512n, exec: true, name: '__TEXT,__text', segment: '__TEXT', section: '__text' };
  const constRegion = { id: 'r_const', sliceIndex: 0, vmAddr: 0x100008000n, fileOffset: 512n, size: 32n, exec: false, name: '__DATA_CONST,__const', segment: '__DATA_CONST', section: '__const' };
  const slice = {
    index: 0,
    fileOffset: 0n,
    textBase: 0x100004000n,
    info: { textVM: 0x100004000n },
    regions: [textRegion, constRegion],
    sections: [{ segname: '__TEXT', sectname: '__text', addr: 0x100004000n, offset: 0n, size: 512n }, { segname: '__DATA_CONST', sectname: '__const', addr: 0x100008000n, offset: 512n, size: 32n }],
    symbols: [],
    functionStarts: [],
    dataInCode: [],
  };

  worker.sandbox.__testFile = syntheticFile;
  worker.sandbox.__testSlice = slice;
  worker.evalInContext(`
    file = globalThis.__testFile;
    fileSize = BigInt(file.size);
    slices = [globalThis.__testSlice];
    regions = new Map(globalThis.__testSlice.regions.map((r) => [r.id, r]));
    currentEpoch = 1;
    delete globalThis.__testFile;
    delete globalThis.__testSlice;
  `);

  const uncached = await worker.call('guessFunctions', { regionId: 'r_text', limit: 1000, requestId: null, epoch: 1 });
  const cached1 = await worker.call('guessFunctions', { regionId: 'r_text', limit: 1000, requestId: 101, epoch: 1 });
  const cached2 = await worker.call('guessFunctions', { regionId: 'r_text', limit: 1000, requestId: 102, epoch: 1 });

  assert.deepEqual(cached1.starts, uncached.starts, 'cached guessFunctions starts must be bit-exact with uncached');
  assert.deepEqual(cached2.starts, uncached.starts, 'second cached guessFunctions call must remain bit-exact');
  assert.equal(cached1.truncated, uncached.truncated);
  assert.deepEqual(cached1.completeness, uncached.completeness);
  assert.ok(
    uncached.starts.includes(0x100004000n) && uncached.starts.includes(0x100004100n) && uncached.starts.includes(0x100004180n),
    'all 3 functions including __const pointer target must be discovered',
  );

  // Cancelled run hygiene: pre-cancel requestId 103 on a fresh slice and verify no partial dataPointers/unwind cache is persisted
  const freshSlice = { ...slice, regions: [textRegion, constRegion] };
  worker.sandbox.__testSlice = freshSlice;
  worker.evalInContext(`
    slices = [globalThis.__testSlice];
    cancelledRequests.add('1:103');
    delete globalThis.__testSlice;
  `);
  await worker.call('guessFunctions', { regionId: 'r_text', limit: 1000, requestId: 103, epoch: 1 });
  const metaCache = worker.evalInContext('__metaReadCacheByReq');
  assert.equal(metaCache.has('1:103'), false, 'cancelled guessFunctions must clean up its request cache entry');
  assert.equal(freshSlice.__validCache?.dataPointers, undefined, 'cancelled guessFunctions must not cache partial dataPointers');
  assert.equal(freshSlice.__validCache?.unwind, undefined, 'cancelled guessFunctions must not cache partial unwind');
});

test('REG-SCAN-BATCH: parallel ARM64 scans use real WASM and match the JS chunk contract', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const current = typeof getHexEngineExports()?.hex_arm64_value_shapes === 'function';
  const enabled = bridge.getEngineMode() !== 'js';
  const count = enabled && current ? () => bridge.getWasmCallCount('program_scan')
    : () => bridge.getFallbackCount(enabled ? 'program_scan:parallel_unavailable' : 'program_scan:wasm_disabled');
  const { file, region, explicit4Chunks:chunks, cstringRegion } = buildComprehensiveArm64Fixture();
  const { HexScanCore:core } = createVmScanWorker();
  const first = await Promise.all(chunks.map(c => core.scanStage1Chunk({ ...c, words:undefined, file, region })));
  const incoming = routeCrossChunkForwardTargets(chunks, first);
  const before = count();
  const decoded = bridge.getWasmCallCount('arm64_decode');
  for (const c of chunks) {
    const i = c.chunkIndex;
    assert.deepEqual(await core.scanStage1Chunk({ ...c, words:undefined, file, region, bridge }), first[i]);
    const opts = { ...c, words:undefined, file, region, incomingForwardTargets:incoming[i],
      loopKillAddrs:first[i].loopKillAddrs, loopKillMasks:first[i].loopKillMasks,
      stringRanges:[{ start:cstringRegion.vmAddr, end:cstringRegion.vmAddr + cstringRegion.size }] };
    for (const limits of [{}, { callLimit:0, refLimit:1, globalKindCap:4501 }, { chunkBudgetBytes:16 }]) {
      const baseline = await core.scanProgramChunk({ ...opts, ...limits });
      const result = await core.scanProgramChunk({ ...opts, ...limits, bridge });
      assert.deepEqual(result, baseline);
    }
  }
  assert.ok(count() >= before + chunks.length);
  assert.equal(bridge.getWasmCallCount('arm64_decode') - decoded, enabled ? chunks.length : 0);
});

test('REG-SCAN-BATCH: shape state across batches, REV, field pairs, caps and atomics', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const current = typeof getHexEngineExports()?.hex_arm64_value_shapes === 'function';
  const enabled = bridge.getEngineMode() !== 'js';
  const count = domain => enabled && current ? bridge.getWasmCallCount(domain)
    : bridge.getFallbackCount(domain + (enabled ? ':wasm_unavailable' : ':wasm_disabled'));
  const words = Array(16383).fill(NOP);
  // First load crosses the batch boundary. REV must not propagate scaling.
  words.push(0xb9400e68, 0x11000508, 0xb9000e68, RET,
    0xb9400e68, 0x5ac00919, 0x11030339, 0x5ac00b28, 0xb9000e68,
    LDADD_X1_X0_X2, CAS_X0_X1_X2, 0xa9400440, 0xf8408440, 0xf81f8040);
  const file = makeFileFromBytes('test', wordsToBytes(words));
  const region = { id:1, vmAddr:0x100000000n, fileOffset:0n, size:BigInt(file.size), section:'__text' };
  const opts = { file, region, chunkStart:0, chunkEnd:file.size };
  const { HexScanCore:core } = createVmScanWorker();
  const before = count('value_shapes');
  const expected = await core.scanValueShapesChunk(opts);
  assert.equal(expected.count, 3);
  for (const shapeLimit of [0, 1, 2, 3, 10]) {
    assert.deepEqual(await core.scanValueShapesChunk({ ...opts, shapeLimit, bridge }),
      await core.scanValueShapesChunk({ ...opts, shapeLimit }));
  }
  assert.ok(count('value_shapes') > before);
  let attempts = 0;
  const broken = { VALUE_SCAN_WORDS:16384, wasmScanArm64Values() {
    return ++attempts === 1 ? new Int32Array(9) : null;
  } };
  assert.deepEqual(await core.scanValueShapesChunk({ ...opts, bridge:broken }), expected);
  assert.equal(attempts, 2);
  const worker = createClassicLegacyWorker();
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  const call = limit => worker.call('fieldAccess', { regionId:region.id, limit,
    offsets:[0, 8, 12, -8, 1024].map(offset => ({ offset, size:0 })) });
  worker.sandbox.Words.setWasmBridge({});
  const all = await call(50), limited = await call(1);
  assert.ok(all.groups['0'].some(a => a.atomic && a.rmw));
  assert.ok(all.groups['8'].length && all.groups['-8'].length);
  assert.equal(limited.capped, true);
  worker.sandbox.Words.setWasmBridge(bridge);
  const initial = count('field_accesses');
  assert.deepEqual(await call(50), all);
  assert.deepEqual(await call(1), limited);
  assert.ok(count('field_accesses') > initial);
});

test('REG-SCAN-BATCH: release failed or cancelled sessions and discard partial results', async () => {
  const { HexScanCore:core } = createVmScanWorker();
  const { file, region, explicit4Chunks:[chunk] } = buildComprehensiveArm64Fixture();
  const opts = { ...chunk, words:undefined, file, region };
  let disposed = 0, retries = 0;
  const bridge = {
    wasmCreateArm64ProgramScanSession:() => ({
      scanChunk(words, n, emit) {
        emit(new Uint8Array(n), [region.vmAddr], [0n], 1, [], [], [], 0);
        throw new Error('simulated scan failure');
      },
      dispose() { disposed++; },
    }),
    recordFallback() { retries++; },
  };
  assert.deepEqual(await core.scanProgramChunk({ ...opts, bridge }), await core.scanProgramChunk(opts));
  assert.equal(retries, 1);
  assert.equal((await core.scanProgramChunk({ ...opts, bridge, isCancelled:() => true })).cancelled, true);
  assert.equal(disposed, 2);
  await assert.rejects(core.scanProgramChunk({ ...opts, bridge, incomingForwardTargets:[{}] }),
    /address-provenance-boundary-address-invalid/);
  assert.equal(disposed, 2, 'invalid boundary must not enter the native scanner');
});

test('PR #10197: a RETAASPPC label is an address xref and creates no loop edge', async () => {
  const base = 0x1000n, target = base + 8n;
  const words = [encB(base, target), encLdrLit64(1, base + 4n, target), encMovReg64(2, 3), 0x5500003f];
  const file = makeFileFromBytes('ret-label.bin', wordsToBytes(words));
  const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
  for (const standalone of [true, false]) {
    const worker = createClassicLegacyWorker({ standalone });
    await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
    const hits = await worker.call('xrefs', { regionId:region.id, target });
    assert.deepEqual(Array.from(hits.results, hit => [hit.addr, hit.kind]), [
      [base, 'branch'], [base + 4n, 'load'], [base + 12n, 'address'],
    ]);
    // Also exercise the prepass without scan-core.js. A false back edge
    // to the MOV would invalidate x2 at the authentication label.
    if (standalone) worker.sandbox.importScripts('./worker-loop-unconditional-fix.js');
    const pass = await worker.sandbox.__backwardLoopEntryKills(region, 99, 1);
    assert.equal(pass.cancelled, false);
    assert.equal(pass.entries.size, 0);
  }
});

test('REG-PRFM-PRFOP: prefetch emits an address reference without writing the matching GP register', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x1000n, a = 0x5000n, b = 0x9000n;
  const prfm = 0xf9800020; // PRFM PLDL1KEEP, [x1] encodes prfop=0, not x0.
  const words = [encAdrp(0, base, a), encAdrp(1, base + 4n, b), prfm, encLdrUoff64(2, 0, 8),
    encBcond(base + 16n, base + 8n), RET];
  const file = makeFileFromBytes('prfm.bin', wordsToBytes(words));
  const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
  const opts = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base] };
  function check(result, label) {
    assert.deepEqual(Array.from(result.refTo), [b, a + 8n], label);
    assert.deepEqual(Array.from(result.refFrom), [base + 8n, base + 12n], label);
    assert.deepEqual(Array.from(result.refKind), [0, 1], label);
  }
  for (const engine of [undefined, bridge]) {
    const ctx = { ...opts, bridge:engine };
    check(await core.scanProgramChunk(ctx), engine ? 'bridge' : 'JS fallback');
    const pass = await core.scanStage1Chunk(ctx);
    assert.ok(Array.from(pass.loopKillMasks).every(mask => !(mask & 1)), 'PRFM does not kill x0 at loop entry');
    assert.ok(Array.from(pass.loopKillMasks).some(mask => mask & 4), 'a real LDR still kills x2');
  }
  for (const standalone of [true, false]) {
    const worker = createClassicLegacyWorker({ standalone });
    await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
    check(await worker.call('scanProgram', { regionId:region.id }), standalone ? 'legacy' : 'classic');
    const hits = await worker.call('xrefs', { regionId:region.id, target:a + 8n, epoch:1 });
    assert.deepEqual(Array.from(hits.results, hit => hit.addr), [base + 12n], standalone ? 'legacy' : 'classic');
  }
});

test('REG-SHAPE-STORE: PRFM and SIMD stores cannot write back an incremented GPR', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x4000n;
  const words = [
    encLdrUoff64(0, 1, 0), encAddImm64(0, 0, 1),
    0xf9800020, // prfm pldl1keep, [x1]
    0xf8800020, // prfum pldl1keep, [x1]
    0xfd000020, // str d0, [x1]
    0xf9000020, // str x0, [x1]
    RET,
  ];
  const file = makeFileFromBytes('writes.bin', wordsToBytes(words));
  const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
  const check = result => {
    assert.equal(result.count, 1);
    assert.deepEqual(Array.from(result.addr), [base + 20n]);
    assert.deepEqual(Array.from(result.flags), [2]);
  };
  for (const engine of [undefined, bridge]) {
    check(await core.scanValueShapesChunk({ file, region, chunkStart:0, chunkEnd:file.size, bridge:engine }));
  }
  const worker = createClassicLegacyWorker();
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  check(await worker.call('valueShapes', { regionId:region.id }));
});

// PR #10197. Mirror test_arm64_decode_native.cpp in the explicit JS scanner.
function checkUsage(word, expected) {
  assert.deepEqual(decodeRegUsage(word), {
    gpRead:0, gpWrite:0, gpBaseRead:0, fpRead:0, fpWrite:0, retWriteKind:0,
    isCall:false, isRet:false, isBranch:false, ...expected,
  }, '0x' + word.toString(16));
}

test('REG-FP-USAGE includes the addend, both FCSEL inputs and scalar half precision', () => {
  for (const type of [0, 1, 2, 3]) {
    for (const base of [0x1f020c20, 0x1f228c20, 0x1f220c20, 0x1f028c20, 0x1e220c20, 0x1e222820, 0x1e228820]) {
      checkUsage(base | (type << 22), type === 2 ? {} : {
        fpRead:(base >>> 24) === 0x1f ? 14 : 6, fpWrite:1, retWriteKind:type === 1 ? 4 : 3,
      });
    }
  }
  checkUsage(0x1ee0c020, { fpRead:2, fpWrite:1, retWriteKind:3 }); // FABS H0,H1
  checkUsage(0x1ee22020, { fpRead:6 }); // FCMP H1,H2
  checkUsage(0x1eee1000, { fpWrite:1, retWriteKind:3 }); // FMOV H0,#1.0
  for (const w of [0x1e229820, 0x1e26c020, 0x1ee84020]) checkUsage(w, {}); // reserved opcodes
});

test('REG-NEON-USAGE wraps register lists and preserves old lanes only on partial loads', () => {
  checkUsage(0x4c864bff, { gpRead:64, fpRead:0x80000003 }); // ST3 V31,V0,V1,[SP],X6
  checkUsage(0x4cc64bff, { gpRead:64, fpWrite:0x80000003, retWriteKind:4 });
  checkUsage(0x0c402c5f, { gpRead:4, gpBaseRead:4, fpWrite:0x80000007, retWriteKind:4 }); // LD1, four 1D
  checkUsage(0x4de3905f, { gpRead:12, gpBaseRead:4, gpWrite:4,
    fpRead:0x80000001, fpWrite:0x80000001, retWriteKind:4 }); // LD2 lane
  checkUsage(0x0dbf345f, { gpRead:4, gpBaseRead:4, gpWrite:4, fpRead:0x80000007 }); // ST4 lane
  checkUsage(0x0dfeebff, { gpRead:1 << 30, fpWrite:0x80000007, retWriteKind:4 }); // LD4R
  for (const w of [0x0c001000, 0x0c004c00, 0x0d00e000, 0x0d404400, 0x0d409400, 0x0d40d000]) {
    checkUsage(w, {});
    assert.equal(classifyInsn(w), INSN_CLASS.OTHER);
  }
});

test('REG-OFFSET-USAGE distinguishes base, index and GP or vector data', () => {
  const addr = { gpRead:12, gpBaseRead:4 }; // [X2, X3]
  checkUsage(0x3ca37840, { ...addr, fpRead:1 }); // STR Q0
  checkUsage(0x3ce37840, { ...addr, fpWrite:1, retWriteKind:4 }); // LDR Q0
  checkUsage(0xbc636840, { ...addr, fpWrite:1, retWriteKind:3 }); // LDR S0
  checkUsage(0xfc636840, { ...addr, fpWrite:1, retWriteKind:4 }); // LDR D0
  checkUsage(0x3cff6be0, { fpWrite:1, retWriteKind:4 }); // LDR Q0,[SP,XZR]
  checkUsage(0xf8237840, { gpRead:13, gpBaseRead:4 }); // STR X0
  checkUsage(0xb8a36840, { ...addr, gpWrite:1, retWriteKind:2 }); // LDRSW X0
  for (const w of [0x3ca33840, 0x7ce37840, 0xf8a37840, 0xb8e37840]) checkUsage(w, {}); // option, scale, PRFM, opc
});

test('REG-ABI-USAGE tracks incoming arguments and only the address base as a pointer', () => {
  const code = wordsToBytes([0x4c864bff, 0x1f020c20, 0x3ca37840, RET]);
  const abi = inferArm64Abi(code, { engine:'js' });
  assert.equal(abi.engine, 'js');
  assert.equal(abi.fpArgMask, 15); // ST3 reads V0,V1 and FMADD reads V1,V2,V3
  assert.equal(abi.gpArgMask, 76); // X2,X3,X6
  assert.equal(abi.gpPtrMask, 4);
  assert.equal(abi.retKind, 3);
});

test('REG-FP-GP: only a GPR destination kills a tracked GPR with the same register number', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x3000n, target = 0x8008n;
  for (const [label, word, keepsBase] of [
    ['fmov d0, #1.0', 0x1e6e1000, true], ['scvtf d0, x2', 0x9e620040, true],
    ['fmov d0, x2', 0x9e670040, true], ['ldr d0, literal', 0x5c000080, true],
    ['fcvtzs x0, d2', 0x9e780040, false], ['fmov x0, d2', 0x9e660040, false],
    ['mov x0, v0.d[1]', 0x4e183c00, false], ['umov w0, v1.b[0]', 0x0e013c20, false],
    ['smov x0, v1.s[0]', 0x4e042c20, false], ['smov w0, v1.h[0]', 0x0e022c20, false],
    ['ins v0.d[1], x1', 0x4e181c20, true],
    ['ldr x0, literal', 0x58000080, false],
  ]) {
    const words = [encAdrp(0, base, target), word, encLdrUoff64(1, 0, 8),
      encBcond(base + 12n, base + 4n), RET];
    const file = makeFileFromBytes('registers.bin', wordsToBytes(words));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    const opts = { file, region, chunkStart:0, chunkEnd:file.size, functionStarts:[base] };
    const check = result => assert.equal(Array.from(result.refTo).includes(target), keepsBase, label);
    for (const engine of [undefined, bridge]) {
      const ctx = { ...opts, bridge:engine };
      check(await core.scanProgramChunk(ctx));
      const pass = await core.scanStage1Chunk(ctx);
      assert.equal(Array.from(pass.loopKillMasks).some(mask => mask & 1), !keepsBase, label);
      assert.ok(Array.from(pass.loopKillMasks).some(mask => mask & 2), label);
    }
    for (const standalone of [true, false]) {
      const worker = createClassicLegacyWorker({ standalone });
      await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[base] });
      check(await worker.call('scanProgram', { regionId:region.id }));
      const hits = await worker.call('xrefs', { regionId:region.id, target });
      assert.deepEqual(Array.from(hits.results, hit => hit.addr), keepsBase ? [base + 8n] : [], label);
    }
  }
});

test('REG-SHAPE-LR: BL and BLR clobber x30 but preserve x19 across a call', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const { HexScanCore:core } = createVmScanWorker();
  const base = 0x4000n;
  for (const call of [0x94000001, 0xd63f0100]) {
    const file = makeFileFromBytes('call.bin', wordsToBytes([
      encLdrUoff32(30, 20, 4), encAddImm32(30, 30, 1),
      encLdrUoff32(19, 20, 8), encAddImm32(19, 19, 1), call,
      encStrUoff32(30, 20, 4), encStrUoff32(19, 20, 8), RET,
    ]));
    const region = { id:'code', vmAddr:base, fileOffset:0n, size:BigInt(file.size), exec:true, section:'__text' };
    const check = result => assert.deepEqual(Array.from(result.addr), [base + 24n]);
    for (const engine of [undefined, bridge]) {
      check(await core.scanValueShapesChunk({ file, region, chunkStart:0, chunkEnd:file.size, bridge:engine }));
    }
    const worker = createClassicLegacyWorker();
    await setupWorkerWithRegions(worker, { file, regions:[region] });
    check(await worker.call('valueShapes', { regionId:region.id }));
  }
});

test('REG-FIELD-CAP: field descriptor writes stay within the supplied event capacity', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  // Source PRs can still be running the previously published engine.
  if (!ex?.hex_arm64_field_accesses) return;
  ex.hex_engine_scratch_reset();
  try {
    const input = ex.hex_engine_scratch_alloc(8);
    const output = ex.hex_engine_scratch_alloc(32);
    assert.ok(input && output);
    new Uint32Array(ex.memory.buffer, input, 2).fill(encLdrUoff32(1, 2, 4));
    const words = new Uint32Array(ex.memory.buffer, output, 8);
    words.fill(0xfeedface);
    // Omitted i32 argument in an older JS bridge becomes zero in WASM.
    assert.equal(ex.hex_arm64_field_accesses(input, 2, output), -1);
    assert.equal(ex.hex_arm64_field_accesses(input, 2, output, 3), -1);
    assert.ok(words.every(x => x === 0xfeedface));
    assert.equal(ex.hex_arm64_field_accesses(input, 2, output, 1), 1);
    assert.deepEqual(Array.from(words.subarray(0, 3)), [0, 4, 4]);
    assert.ok(words.subarray(4).every(x => x === 0xfeedface));
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('REG-AUTO-FIELD native worker selects pair widths, signed offsets and per-slot RMW limits without JS replay', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const release = await import('../js/core/scan-worker-bridge.js');
  const worker = createClassicLegacyWorker();
  const words = Array(16382).fill(NOP);
  words.push(LDADD_X1_X0_X2, encLdp64(0, 1, 2, 0), CAS_X0_X1_X2,
    0xf8408440, 0xf81f8040, encLdrUoff32(0, 2, 12), encLdp64(0, 1, 2, 8));
  const file = makeFileFromBytes('fields', wordsToBytes(words));
  const region = { id:1, vmAddr:0xf000000000000000n, fileOffset:0n, size:BigInt(file.size), section:'__text' };
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  function call(autoWasm, limit, width) {
    return worker.call('fieldAccess', { regionId:region.id, autoWasm, limit,
      offsets:[{offset:0n,size:width},{offset:0n,size:4},{offset:8n,size:8},{offset:12,size:4},
        {offset:-8,size:8},{offset:16,size:4},{offset:1n<<32n,size:8}] });
  }
  worker.sandbox.Words.setWasmBridge({});
  await assert.rejects(call(true,10,0), /AUTO_WASM_REQUIRED/);
  // C9-006: rejected input is independent of the worker engine and packet format.
  for (const limit of [-1, -Infinity]) {
    await assert.rejects(call(false,limit,0), { message: 'field-access-limit-negative' });
    await assert.rejects(call(true,limit,0), { message: 'field-access-limit-negative' });
    await assert.rejects(worker.call('fieldAccess', {regionId:1, offset:0n, autoWasm:true, fieldPacket:1, limit}),
      { message: 'field-access-limit-negative' });
  }
  if (bridge.getEngineMode() === 'js') return;
  const before = bridge.getWasmCallCount('field_access_matches');
  for (const [limit,width] of [[1,0],[2,8],[20,16],[20,4],[0,0],[1.5,0],[undefined,0]]) {
    worker.sandbox.Words.setWasmBridge({});
    const manual = await call(false,limit,width);
    worker.sandbox.Words.setWasmBridge({ ...release, wasmScanArm64Values() { throw new Error('JS collector invoked'); } });
    const auto = await call(true,limit,width);
    assert.deepEqual(auto,manual);
    assert.equal(auto.groups['4294967296'].length,0);
  }
  assert.ok(bridge.getWasmCallCount('field_access_matches') > before);
  let batches = 0;
  worker.sandbox.Words.setWasmBridge({ ...bridge, wasmScanArm64FieldMatches(...args) {
    return ++batches === 3 ? null : bridge.wasmScanArm64FieldMatches(...args);
  } });
  await assert.rejects(call(true,10,0), /AUTO_WASM_REQUIRED/);
  assert.equal(batches,3);
});

test('REG-FIELD-STREAM: automatic verification streams beyond the reusable prefix and keeps bounded scans hot', async () => {
  const bridge = await import('../js/core/scan-worker-bridge.js');
  const worker = createClassicLegacyWorker();
  const mb = 1024 * 1024;
  const words = new Uint32Array(6 * mb / 4 + 1).fill(NOP);
  const rows = [0, 4 * mb / 4 - 1, 4 * mb / 4, words.length - 1];
  for (const i of rows) words[i] = encLdrUoff32(0, 2, 12);
  const file = makeFileFromBytes('stream', new Uint8Array(words.buffer));
  const reads = [];
  const slice = file.slice;
  file.slice = (a, b) => { reads.push([a, b]); return slice(a, b); };
  const region = { id:1, vmAddr:0x1000n, fileOffset:0n, size:BigInt(file.size), section:'__text' };
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  worker.sandbox.Words.setWasmBridge(bridge);
  const query = { regionId:1, offset:12n, size:4, autoWasm:true };
  if (bridge.getEngineMode() === 'js') {
    await assert.rejects(worker.call('fieldAccess', query), /AUTO_WASM_REQUIRED/);
  } else {
    const full = await worker.call('fieldAccess', query);
    assert.equal(full.complete, true);
    assert.deepEqual(Array.from(full.results, hit => hit.row), rows);
    assert.deepEqual(reads.filter(([a]) => a >= 4 * mb),
      [[4 * mb, 5 * mb], [5 * mb, 6 * mb], [6 * mb, file.size]]);
    reads.length = 0;
    // Advance both readers together, with each physical read pending
    // until the next turn. Identical in-flight reads must still coalesce.
    worker.sandbox.yieldToQueue = async () => {};
    file.slice = (a, b) => ({
      async arrayBuffer() {
        reads.push([a, b]);
        await new Promise(setImmediate);
        return slice(a, b).arrayBuffer();
      },
    });
    const [again, concurrent] = await Promise.all([worker.call('fieldAccess', query), worker.call('fieldAccess', query)]);
    assert.deepEqual(again, full);
    assert.deepEqual(concurrent, full);
    assert.deepEqual(reads, [[4 * mb, 5 * mb], [5 * mb, 6 * mb], [6 * mb, file.size]]);
    reads.length = 0;
    const capped = await worker.call('fieldAccess', { ...query, limit:2 });
    assert.equal(capped.capped, true);
    assert.deepEqual(Array.from(capped.results, hit => hit.row), rows.slice(0, 2));
    assert.deepEqual(reads, []);
    assert.deepEqual(await worker.call('fieldAccess', { ...query, autoWasm:false }), full);
    assert.ok(reads.length && reads.every(([a, b]) => b - a <= mb / 4));

    // A virtual source can differ from the open file even beyond the cache.
    worker.sandbox.readRange = async (_offset, length) => new Uint8Array(length);
    const virtual = await worker.call('fieldAccess', query);
    assert.equal(virtual.complete, true);
    assert.equal(virtual.results.length, 0);
  }
});

test('REG-FIELD-STREAM: cancellation during the final automatic read discards that window', async () => {
  const bridge = await import('../js/core/scan-worker-bridge.js');
  const worker = createClassicLegacyWorker({standalone:true});
  const tail = 4 * 1024 * 1024;
  const words = new Uint32Array(tail / 4 + 1).fill(NOP);
  words[words.length - 1] = encLdrUoff32(0, 2, 12);
  const file = makeFileFromBytes('cancel', new Uint8Array(words.buffer));
  const region = { id:1, vmAddr:0x1000n, fileOffset:0n, size:BigInt(file.size), section:'__text' };
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  worker.sandbox.Words.setWasmBridge(bridge);
  const slice = file.slice;
  file.slice = (a, b) => ({
    async arrayBuffer() {
      if (a === tail) await worker.sandbox.onmessage({data:{t:'cancel',epoch:1}});
      return slice(a, b).arrayBuffer();
    },
  });
  const result = worker.call('fieldAccess', { requestId:3, regionId:1, offset:12n, size:4, autoWasm:true, fieldPacket:1 });
  if (bridge.getEngineMode() === 'js') {
    await assert.rejects(result, /AUTO_WASM_REQUIRED/);
  } else {
    const packet = await result;
    assert.equal(packet.cancelled, true);
    assert.equal(packet.complete, false);
    assert.equal(packet.capped, false);
    assert.equal(packet.pages.length, 0);
  }
});

test('REG-FIELD-PACKET: automatic field pages carry native group positions across RMW and block boundaries', async () => {
  const release = await import('../js/core/scan-worker-bridge.js');
  const { Backend } = await import('../js/backend.js');
  const worker = createClassicLegacyWorker();
  const words = new Uint32Array(16387).fill(NOP);
  words[0] = LDADD_X1_X0_X2;
  words.set([LDADD_X1_X0_X2, encLdp64(0,1,2,0), 0xf81f8040], 16384);
  const file = makeFileFromBytes('packets', new Uint8Array(words.buffer));
  const region = { id:1, vmAddr:0xffff000000000000n, fileOffset:0n, size:BigInt(file.size), section:'__text' };
  await setupWorkerWithRegions(worker, {file,regions:[region]});
  const offsets = [{offset:-8n,size:8},{offset:8n,size:8},{offset:0n,size:8},
    {offset:0n,size:1},{offset:1n<<32n,size:8}];
  worker.sandbox.Words.setWasmBridge({});
  const manual = await worker.call('fieldAccess', {regionId:1,offsets});
  worker.sandbox.Words.setWasmBridge(release);
  let packet;
  const backend = Object.create(Backend.prototype);
  backend.call = async (name, args) => {
    assert.equal(args.fieldPacket, 1);
    packet = await worker.call(name,args);
    assert.equal(packet.groups, undefined);
    return structuredClone(packet);
  };
  if (release.getEngineMode() === 'js') {
    await assert.rejects(backend.fieldAccessMany(1,offsets,true), {code:'AUTO_WASM_REQUIRED'});
    return;
  }
  const actual = await backend.fieldAccessMany(1,offsets,true);
  assert.deepEqual([...actual], Object.entries(structuredClone(manual.groups)));
  assert.equal(packet.pages.length,2);
  assert.equal(packet.pages[1].hits[0] >>> 16,2);
  packet.pages[1].hits[0] &= 65535;
  backend.call = async () => structuredClone(packet);
  await assert.rejects(backend.fieldAccessMany(1,offsets,true), {code:'AUTO_WASM_REQUIRED'});
});

test('REG-INTERACTIVE-GRAPH: the classic worker services reads before resuming the same WASM scan', async () => {
  const worker = createClassicLegacyWorker();
  worker.sandbox.__HEX_ENGINE_BRIDGE__ = await import('../js/core/hex-engine-bridge.js');
  const code = new Uint32Array(3 * 65536).fill(0xd503201f);
  for (let i = 0; i < code.length; i += 32) code.set([0x94000002, 0x10000001], i);
  const file = makeFileFromBytes('preempt.bin', new Uint8Array(code.buffer));
  const region = {
    id:'text', section:'__text', segment:'__TEXT', fileOffset:0n,
    vmAddr:0x1000n, size:BigInt(file.size), exec:true, zerofill:false,
  };
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  const request = { regionId:region.id, autoWasm:true };
  const expected = await worker.call('scanProgram', request);
  const signal = (paused, epoch = 1) => worker.sandbox.onmessage({ data:{ t:'indexPriority', paused, epoch } });
  const ready = Promise.withResolvers(), progress = [];
  const post = worker.sandbox.postMessage;
  worker.sandbox.postMessage = msg => {
    if (msg.t === 'scanProgress') {
      progress.push(msg.done);
      if (progress.length === 1) { signal(true); ready.resolve(); }
    }
    post(msg);
  };
  const indexing = worker.call('scanProgram', { ...request, analysisPriority:'background' });
  await Promise.race([ready.promise, indexing.then(() => assert.fail('scan never yielded'))]);
  try {
    await signal(false, 0); // a delayed resume for the previous file
    const read = await worker.call('readAt', { addr:region.vmAddr, len:8 });
    assert.deepEqual([...read.bytes], [...new Uint8Array(code.buffer, 0, 8)]);
    assert.deepEqual(progress, [256 * 1024]);
  } finally {
    await signal(false);
  }
  const resumed = await indexing;
  assert.deepEqual(progress, [256 * 1024, 512 * 1024, file.size]);
  assert.deepEqual(resumed, expected);
  assert.equal(resumed.callCount, code.length / 32);
  assert.equal(resumed.refCount, code.length / 32);
});

test('REG-INTERACTIVE-GRAPH: small interactive scans avoid a parked legacy WASM session', async t => {
  const { Backend } = await import('../js/backend.js');
  const bridge = await import('../js/core/scan-worker-bridge.js');
  const words = new Uint32Array([0x94000002, 0x10000001, RET]);
  const file = makeFileFromBytes('small.bin', new Uint8Array(words.buffer));
  const region = { id:'text', section:'__text', vmAddr:0x1000n, fileOffset:0n, size:BigInt(file.size), exec:true };
  const backend = new Backend({ scanWorkerFactory:() => {
    const worker = createVmScanWorker();
    worker.ctx.Words.setWasmBridge(bridge);
    return worker;
  } });
  t.after(() => backend.dispose());
  const started = Promise.withResolvers();
  backend.file = file;
  backend.formatId = 'macho';
  backend._activeMachArchitecture = 'arm64';
  backend.legacyWorker = {
    terminate() {},
    postMessage(msg) {
      const reply = result => this.onmessage({ data:{ t:'ok', id:msg.id, epoch:msg.epoch, result } });
      if (msg.t === 'getScanMeta') reply({ region, functionStarts:[region.vmAddr], stringRanges:[] });
      if (msg.t === 'scanProgram') {
        if (msg.analysisPriority === 'background') started.resolve(reply);
        else throw new Error('the paused session still owns this worker');
      }
    },
  };
  const background = backend.scanProgram(region.id, null, { analysisPriority:'background', autoWasm:true });
  const finish = await started.promise;
  backend.setIndexPriority(true);
  try {
    for (const analysisPriority of ['interactive', 'user-visible', undefined]) {
      const result = await backend.scanProgram(region.id, null, { analysisPriority, autoWasm:true });
      assert.equal(result.callCount, 1);
      assert.equal(result.callTo[0], 0x1008n);
      assert.equal(result.refCount, 1);
      assert.equal(result.refTo[0], 0x1004n);
    }
  } finally {
    backend.setIndexPriority(false);
    finish({ ok:true });
    assert.deepEqual(await background, { ok:true });
  }
});

async function localGraphWorker(bridge, guessFunctions) {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const worker = createClassicLegacyWorker();
  worker.sandbox.__HEX_ENGINE_BRIDGE__ = bridge;
  worker.sandbox.Words.setWasmBridge(bridge);
  const words = new Uint32Array(2 * 65536).fill(NOP);
  words.set([NOP, 0x97ffffff, RET]);
  const file = makeFileFromBytes('local.bin', new Uint8Array(words.buffer));
  const target = 0x1000n;
  const region = { id:'text', section:'__text', vmAddr:target, fileOffset:0n, size:BigInt(file.size), exec:true };
  await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[target] });
  const requests = [];
  const app = {
    backend:{
      gen:1, binaryId:'local', guessFunctions,
      setIndexPriority:paused => worker.sandbox.onmessage({ data:{ t:'indexPriority', paused, epoch:1 } }),
      scanProgram(regionId, _report, limits) {
        requests.push(limits);
        return worker.call('scanProgram', { regionId, ...limits });
      },
    },
    store:new Map([['architecture','arm64'], ['regions',[region]], ['currentRegion',region]]),
    programRegions:() => [region], codeRegion:() => region, executableRegionFor:() => region,
    symbols:{ gen:0, funcs:[target], functionCount:1, functionAt:() => ({ start:target, end:target + 12n }) },
  };
  const api = installDemandDrivenAnalysis(app);
  return { app, api, worker, target, requests, snapshot:await api.snapshot() };
}

test('REG-LOCAL-PRIORITY: Calls never waits for the same-region classic scan it paused', async () => {
  const { app, api, worker, target, requests, snapshot } = await localGraphWorker(await import('../js/core/hex-engine-bridge.js'));
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const read = worker.sandbox.readScanBlock;
  worker.sandbox.readScanBlock = async (...args) => {
    worker.sandbox.readScanBlock = read;
    started.resolve();
    await release.promise;
    return read(...args);
  };
  const refs = api.xrefs(snapshot, target, {}, { priority:'background', autoWasm:true });
  await Promise.race([started.promise, refs.then(() => assert.fail('expected a background read'))]);
  const local = app.localCallGraph(target, { autoWasm:true });
  assert.deepEqual(requests.map(request => request.analysisPriority), ['background', 'interactive']);
  release.resolve();
  const [calls, xrefs] = await Promise.all([local, refs]);
  assert.equal(calls.program.callCount, 1);
  assert.deepEqual(xrefs.value.map(row => row.site), [target + 4n]);
});

test('REG-LOCAL-WASM: automatic Calls and xrefs cannot reuse manual region or graph caches', async () => {
  const { app, api, target, requests, snapshot } = await localGraphWorker({});
  const strict = { autoWasm:true };
  await assert.rejects(app.localCallGraph(target, strict), /AUTO_WASM_REQUIRED: branches/);
  const manual = await app.localCallGraph(target, { autoWasm:false });
  assert.equal(manual.program.callCount, 1);
  await assert.rejects(app.localCallGraph(target, strict), /AUTO_WASM_REQUIRED: branches/);
  await assert.rejects(api.xrefs(snapshot, target, {}, strict), /AUTO_WASM_REQUIRED: branches/);
  assert.equal(await app.localCallGraph(target, { autoWasm:false }), manual);
  assert.deepEqual(requests.map(request => !!request.autoWasm), [true, false, true, true]);
});

// Run the actual Calls tab against the installed producers and classic worker.
// Stub only the surrounding workspace and DOM, observing both graph renders.
async function renderClassicCalls(app, addr) {
  const priority = await import('../js/analysis/interactive-priority.js');
  const src = fs.readFileSync(path.join(JS_DIR, 'ui/product-base.js'), 'utf8');
  const body = src.slice(src.indexOf('let callDepth = 1;'), src.indexOf('const renderEvidence = (res) => {'));
  const signal = new AbortController().signal, rendered = [], hints = [];
  const h = (_tag, cls, textContent) => {
    const node = { dataset:{}, children:[], textContent, classList:{ add() {} },
      append(...items) { this.children.push(...items); }, prepend() {}, setAttribute() {} };
    if (cls === 'ui-hint') hints.push(node);
    return node;
  };
  const render = vm.runInNewContext(body + '\nrenderCalls', {
    ...priority, app, addr, content:{ replaceChildren() {} }, text:(_ja,en) => en,
    tabRenderScope:{ spawn:() => signal }, viewCurrent:() => true, routeSignal:signal,
    h, card:() => ({ root:h(), body:h() }), uiButton:h, loadingState:h, listRow:h,
    callGraph:program => { rendered.push(program); return { nodes:[], edges:[] }; },
    findEntryPaths:() => ({ paths:[], complete:true }), functionName:() => 'main',
    safeBigInt:BigInt, addressText:String, callSubtitle:(_app, a) => String(a), disposeGraphWraps() {}, trackGraphWrap:node => node,
    graphViewKey:() => 'calls', renderGraph:h, graphLegend:h,
  });
  await render();
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].callCount, 1);
  const hint = hints.find(node => node.textContent?.includes('Indexing is in progress'));
  assert.ok(hint);
  return { rendered, hint };
}

test('REG-CALLS-MODE: manual classic indexing previews and refreshes in explicit JS mode', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const previous = globalThis.HEX_ENGINE;
  t.after(() => {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  });
  globalThis.HEX_ENGINE = 'js';
  const discovery = Promise.withResolvers();
  const { app, worker, target, requests } = await localGraphWorker({}, () => discovery.promise);
  worker.sandbox.HEX_ENGINE = 'js';
  installSharedAppArtifacts(app);
  const indexing = app.ensureProgram({ autoWasm:false });
  assert.ok(app.programBusy);
  const { rendered } = await renderClassicCalls(app, target);
  discovery.resolve({ starts:[], complete:true });
  const full = await indexing;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(full.__hexAutoWasm, false);
  assert.deepEqual(requests.map(request => !!request.autoWasm), [false, false]);
  assert.equal(rendered.length, 2);
  assert.equal(rendered[1], full);
});

async function assertCallsRetry(priority) {
  const { installSharedAppArtifacts, ensureCurrentProgram } = await import('../js/analysis/shared-app-artifacts.js');
  const { app, target, requests } = await localGraphWorker(await import('../js/core/hex-engine-bridge.js'),
    async () => ({ starts:[], complete:true }));
  installSharedAppArtifacts(app);
  const scan = app.backend.scanProgram;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let attempts = 0;
  app.backend.scanProgram = async (...args) => {
    if (args[2].analysisPriority === (priority ?? 'user-visible') && ++attempts === 1) {
      started.resolve();
      await release.promise;
    }
    return scan(...args);
  };
  const options = priority ? { autoWasm:true, priority } : {};
  const first = ensureCurrentProgram(app, options);
  await started.promise;
  const controller = new AbortController();
  const second = ensureCurrentProgram(app, { ...options, signal:controller.signal });
  const { rendered, hint } = await renderClassicCalls(app, target);
  controller.abort();
  await assert.rejects(second, { name:'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(hint.textContent, /Indexing is in progress/);
  app.symbols.gen++;
  release.resolve();
  const full = await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  if (priority) assert.deepEqual(requests.map(request => request.autoWasm), [true, true, true]);
  else assert.deepEqual(requests.map(request => [request.analysisPriority, request.autoWasm]), [
    ['interactive', false], ['user-visible', undefined], ['user-visible', undefined],
  ]);
  assert.equal(rendered.length, 2);
  assert.equal(rendered[1], full);
  assert.equal(full.gen, app.symbols.gen);
}

test('REG-CALLS-JOIN: aborting the second waiter leaves Calls subscribed to the first waiter’s retry',
  () => assertCallsRetry('background'));
test('REG-CALLS-JOIN: manual requests without priority retain their originating retry',
  () => assertCallsRetry());

test('REG-CALLS-OVERLAP: a successful manual preview refresh never joins newer unavailable automatic work', async () => {
  const { installSharedAppArtifacts, ensureCurrentProgram } = await import('../js/analysis/shared-app-artifacts.js');
  const manual = Promise.withResolvers(), automatic = Promise.withResolvers();
  const { app, target, requests } = await localGraphWorker({}, (_id, _limit, _progress, options) =>
    options.autoWasm ? automatic.promise : manual.promise);
  const { Backend } = await import('../js/backend.js');
  app.backend._scanProgram = app.backend.scanProgram;
  app.backend.scanProgram = Backend.prototype.scanProgram;
  installSharedAppArtifacts(app);
  const first = app.ensureProgram({ autoWasm:false });
  const { rendered } = await renderClassicCalls(app, target);
  const next = ensureCurrentProgram(app, { autoWasm:true, priority:'background' });
  const newer = app.programBusy;
  manual.resolve({ starts:[], complete:true });
  const full = await first;
  assert.equal(app.programBusy, newer);
  assert.equal(full.__hexAutoWasm, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rendered.length, 2);
  assert.equal(rendered[1], full);
  automatic.resolve({ starts:[], complete:true });
  await assert.rejects(next, error => {
    assert.equal(error.code, 'AUTO_WASM_REQUIRED');
    assert.match(error.cause.message, /AUTO_WASM_REQUIRED: branches/);
    return true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(request => !!request.autoWasm), [false, false, true]);
  assert.equal(rendered.length, 2);
});

for (const cancelled of [0, 1]) {
  test(`REG-CALLS-OVERLAP: automatic retry retains its own preview when waiter ${cancelled + 1} cancels behind a manual scan`, async () => {
    const { installSharedAppArtifacts, ensureCurrentProgram } = await import('../js/analysis/shared-app-artifacts.js');
    const { app, target } = await localGraphWorker(await import('../js/core/hex-engine-bridge.js'),
      async () => ({ starts:[], complete:true }));
    installSharedAppArtifacts(app);
    const scan = app.backend.scanProgram;
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const manualStarted = Promise.withResolvers(), manualRelease = Promise.withResolvers();
    let attempts = 0;
    app.backend.scanProgram = async (...args) => {
      const limits = args[2];
      if (!limits.autoWasm) {
        manualStarted.resolve();
        await manualRelease.promise;
      } else if (limits.analysisPriority === 'background' && ++attempts === 1) {
        started.resolve();
        await release.promise;
      }
      return scan(...args);
    };
    const controllers = [new AbortController(), new AbortController()];
    const start = index => ensureCurrentProgram(app, {
      autoWasm:true, priority:'background', signal:controllers[index].signal,
    });
    const first = start(0);
    await started.promise;
    const { rendered, hint } = await renderClassicCalls(app, target);
    const manual = app.ensureProgram({ autoWasm:false });
    await manualStarted.promise;
    const manualProducer = app.programBusy;
    const waiters = [first, start(1)];
    assert.equal(app.programBusy, manualProducer);
    controllers[cancelled].abort();
    await assert.rejects(waiters[cancelled], { name:'AbortError' });
    app.symbols.gen++;
    release.resolve();
    const full = await waiters[1 - cancelled];
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 2);
    assert.equal(full.__hexAutoWasm, true);
    assert.equal(full.gen, app.symbols.gen);
    assert.doesNotMatch(hint.textContent, /unavailable/);
    assert.equal(rendered.length, 2);
    assert.equal(rendered[1], full);
    manualRelease.resolve();
    await assert.rejects(manual, /stale shared program symbols/);
    assert.equal(app.program, full);
  });
}

test('REG-INDEX-EARLY: pre-cancelled scan tasks release the pause and active job id', async () => {
  const worker = createVmScanWorker();
  const { ctx, HexScanCore:core } = worker;
  const resets = [];
  ctx.HexScanCore = { ...core, setIndexPaused(value) { resets.push(value); core.setIndexPaused(value); } };
  ctx.onmessage({ data:{ t:'cancel', requestId:9, epoch:1 } });
  await ctx.handleTask({ t:'scanProgram', background:true, id:41, requestId:9, epoch:1 });
  assert.deepEqual(resets, [false]);
  assert.equal(vm.runInContext('activeJobsById.size', ctx), 0);
});

test('REG-INDEX-OWNER: cancelling the last parked legacy request frees the next scan without releasing a peer',
  () => cancelParkedScans(false));
test('REG-INDEX-LEASE: cancelling both parked scans preserves the backend pause until resume',
  () => cancelParkedScans(true));

async function cancelParkedScans(leased) {
  const { worker } = await localGraphWorker(await import('../js/core/hex-engine-bridge.js'));
  const core = worker.sandbox.HexScanCore;
  const post = data => worker.sandbox.onmessage({ data:{ epoch:1, ...data } });
  const entered = Promise.withResolvers();
  let checkpoints = 0;
  worker.sandbox.HexScanCore = { ...core, scanStage1Chunk(options) {
    if (++checkpoints === 2) entered.resolve();
    return core.scanStage1Chunk(options);
  } };
  if (leased) await post({ t:'indexPriority', paused:true });
  else core.setIndexPaused(true);
  const scan = id => post({ t:'scanProgram', regionId:'text', analysisPriority:'background', id, requestId:id });
  const a = scan(51), b = scan(52);
  await entered.promise;
  await post({ t:'cancel', requestId:51 });
  await a;
  let released = false;
  const probe = core.indexCheckpoint().then(() => { released = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, false);
  await post({ t:'cancel', requestId:52 });
  await b;
  if (leased) {
    await tick();
    assert.equal(released, false);
    await post({ t:'indexPriority', paused:false });
  }
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(released, true); }
  finally { core.setIndexPaused(false); await probe; }
  const result = await worker.call('scanProgram', { regionId:'text', analysisPriority:'background' });
  assert.equal(result.callCount, 1);
}

test('REG-INDEX-COVERAGE: foreground classification ignores the index pause and reads full blocks', async () => {
  const { worker, target } = await localGraphWorker(await import('../js/core/hex-engine-bridge.js'));
  const { sandbox } = worker;
  const reads = [], read = sandbox.readScanBlock;
  let checks = 0;
  sandbox.HexScanCore = { ...sandbox.HexScanCore, async indexCheckpoint() { checks++; } };
  sandbox.readScanBlock = (offset, length) => { reads.push(length); return read(offset, length); };
  const request = { regionIds:['text'], gaps:[{ start:target, end:target + 524288n }] };
  const fast = await worker.call('classifyExecutableCoverage', request);
  assert.equal(checks, 0);
  assert.deepEqual(reads.splice(0), [524288]);
  const staged = await worker.call('classifyExecutableCoverage', { ...request, analysisPriority:'background' });
  assert.deepEqual(staged, fast);
  assert.equal(checks, 2);
  assert.deepEqual(reads, [262144, 262144]);
});

async function discoveryWorker() {
  const worker = createClassicLegacyWorker();
  const bridge = await import('../js/core/hex-engine-bridge.js');
  worker.sandbox.__HEX_ENGINE_BRIDGE__ = bridge;
  worker.sandbox.Words.setWasmBridge(bridge);
  const file = makeFileFromBytes('discovery.bin', wordsToBytes([0x94000002, RET, 0xa9bf7bfd, 0x910003fd, RET, NOP]));
  const region = { id:'text', section:'__text', vmAddr:0x1000n, fileOffset:0n, size:BigInt(file.size), exec:true };
  await setupWorkerWithRegions(worker, { file, regions:[region], functionStarts:[region.vmAddr] });
  return { worker, file, region };
}

test('REG-INDEX-EVIDENCE: automatic foreground discovery bypasses both legacy and evidence checkpoints', async () => {
  const { worker } = await discoveryWorker();
  let checks = 0;
  const { sandbox } = worker;
  sandbox.HexScanCore = { ...sandbox.HexScanCore, async indexCheckpoint() { checks++; } };
  const req = { regionId:'text', autoWasm:true, limit:50 };
  const foreground = await worker.call('guessFunctions', req);
  assert.equal(checks, 0);
  const background = await worker.call('guessFunctions', { ...req, analysisPriority:'background' });
  assert.ok(checks >= 3, 'block, discovery batch and evidence page all cooperated');
  assert.deepEqual(background, foreground);
});

test('REG-INDEX-OWNER: final progress can park a completing scan, discovery or coverage request', async () => {
  const { worker, target } = await localGraphWorker(await import('../js/core/hex-engine-bridge.js'));
  const { sandbox } = worker;
  const core = sandbox.HexScanCore, post = sandbox.postMessage;
  sandbox.postMessage = msg => {
    if (msg.t === 'ok') core.setIndexPaused(true);
    post(msg);
  };
  for (const t of ['scanProgram', 'guessFunctions', 'classifyExecutableCoverage']) {
    await worker.call(t, { regionId:'text', gaps:[{ start:target, end:target + 8n }], analysisPriority:'background' });
    let released = false;
    const probe = core.indexCheckpoint().then(() => { released = true; });
    await new Promise(resolve => setImmediate(resolve));
    try { assert.equal(released, true, t); }
    finally { core.setIndexPaused(false); await probe; }
  }
});

async function legacyIndexBackend(t) {
  const { Backend } = await import('../js/backend.js');
  const { worker, file, region } = await discoveryWorker();
  const { sandbox } = worker;
  const backend = new Backend();
  backend.transportEpoch = 1;
  backend.file = file;
  backend.formatId = 'macho';
  const sent = [], tasks = new Map();
  backend.legacyWorker = {
    postMessage(data) {
      sent.push(data);
      const task = sandbox.onmessage({ data });
      if (data.id != null) tasks.set(data.id, task);
    },
    terminate() {},
  };
  sandbox.postMessage = data => backend.legacyWorker.onmessage({ data });
  t.after(() => backend.dispose());
  const coverage = () => backend.classifyExecutableCoverage({
    architecture:'arm64', analysisPriority:'background', regionIds:[region.id],
    gaps:[{ start:region.vmAddr, end:region.vmAddr + 8n }],
  });
  return { worker, region, sandbox, backend, sent, tasks, coverage };
}

for (const outcome of ['complete', 'cancel']) {
  test(`REG-INDEX-LEASE: ${outcome} the last read while a foreground lease owns the next pause`, async t => {
    const { sandbox, backend, tasks, coverage } = await legacyIndexBackend(t);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const read = sandbox.readScanBlock;
    let reads = 0;
    sandbox.readScanBlock = async (...args) => {
      if (++reads === 1) {
        entered.resolve();
        await release.promise;
      }
      return read(...args);
    };
    const first = coverage();
    await entered.promise;
    const gate = Promise.withResolvers();
    const lease = interactiveQuery({ backend }, {}, () => gate.promise);
    let resumed = false;
    const resume = waitForInteractive({ backend }).then(() => { resumed = true; });
    if (outcome === 'cancel') {
      first.cancel();
      await assert.rejects(first, { name:'AbortError' });
    }
    release.resolve();
    if (outcome === 'complete') await first;
    await tasks.get(first.requestId);
    const second = coverage();
    await tick();
    try {
      assert.equal(backend._indexPaused, true);
      assert.equal(resumed, false);
      assert.equal(reads, 1, 'second request must stay at its checkpoint');
    } finally {
      gate.resolve();
      await Promise.all([lease, resume, second]);
    }
    assert.equal(reads, 2);
  });
}

for (const stage of ['guessFunctions', 'classifyExecutableCoverage']) {
  test(`REG-DISCOVERY-LEASE: foreground automatic discovery bypasses ${stage} parked on the same region`,
    t => discoverDuringPause(t, stage));
}

async function discoverDuringPause(t, stage) {
  const { backend, sandbox, region, sent } = await legacyIndexBackend(t);
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const app = {
    backend, symbols:new SymbolIndex(), programRegions:() => [region],
    store:new Map([['regions',[region]], ['architecture','arm64'], ['currentRegion',region]]),
  };
  installDemandDrivenAnalysis(app);
  const parked = Promise.withResolvers(), gate = Promise.withResolvers();
  const core = sandbox.HexScanCore;
  const pause = () => interactiveQuery(app, {}, () => gate.promise);
  let lease = stage === 'guessFunctions' ? pause() : null;
  sandbox.HexScanCore = { ...core, indexCheckpoint(cancelled) {
    if (sent.at(-1).t === stage) {
      lease ??= pause();
      parked.resolve();
    }
    return core.indexCheckpoint(cancelled);
  } };
  const background = app.ensureFunctions(region, { priority:'background', autoWasm:true });
  await parked.promise;
  const options = { priority:'user-visible', autoWasm:true };
  const controller = new AbortController();
  const leaving = app.ensureFunctions(region, { ...options, signal:controller.signal });
  const visible = app.ensureFunctions(region, options);
  controller.abort();
  await assert.rejects(leaving, { name:'AbortError' });
  let published;
  try {
    assert.equal(sent.filter(msg => msg.t === 'guessFunctions').length, 2);
    assert.equal(await visible, app.symbols);
    assert.equal(backend._indexPaused, true);
    published = app.symbols.functionDiscovery;
    assert.equal(published.complete, true);
    assert.equal(published.autoWasm, true);
  } finally {
    gate.resolve();
    await Promise.all([lease, background, visible]);
  }
  assert.equal(app.symbols.functionDiscovery, published, 'late background work must preserve the completed discovery');
}

test('REG-INDEX-RESTORE: failed legacy open releases its pause before reporting and resyncs the restored epoch', async t => {
  const { worker, sandbox, backend, sent, coverage } = await legacyIndexBackend(t);
  backend.platformWorker = {
    postMessage({ t, id, epoch }) {
      if (t === 'open') this.onmessage({ data:{ t:'ok', id, epoch, result:{ formatId:'macho' } } });
    },
    terminate() {},
  };
  const entered = Promise.withResolvers(), read = Promise.withResolvers(), failed = Promise.withResolvers();
  const post = sandbox.postMessage;
  sandbox.postMessage = data => {
    if (data.t === 'err' && data.epoch === 2) failed.resolve(data);
    else post(data);
  };
  const opening = backend.open({ name:'broken.bin', size:1, slice() {
    return { arrayBuffer() { entered.resolve(); return read.promise; } };
  } });
  await entered.promise;
  backend.setIndexPriority(true);
  read.reject(new Error('failed read'));
  const error = await failed.promise;
  assert.equal(worker.evalInContext('currentEpoch'), 1);
  backend.setIndexPriority(false); // still addressed to epoch 2
  let restored = false;
  const probe = sandbox.HexScanCore.indexCheckpoint().then(() => { restored = true; });
  await tick();
  const releasedBeforeError = restored;
  post(error);
  await assert.rejects(opening, /failed read/);
  assert.equal(backend.transportEpoch, 1);
  assert.equal(backend._indexPaused, false);
  assert.equal(releasedBeforeError, true);
  assert.deepEqual(sent.filter(msg => msg.t === 'indexPriority').at(-1), { t:'indexPriority', epoch:1, paused:false });
  await probe;
  assert.ok((await coverage()).spans.length > 0);
});

test('#10217: interactive metadata-aware scans preserve a parked WASM cursor and suppress non-code calls', async () => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const worker = createClassicLegacyWorker();
  worker.sandbox.__HEX_ENGINE_BRIDGE__ = bridge;
  const code = new Uint32Array([0x94000000, 0x94000002, 0x94000001, RET]);
  const file = makeFileFromBytes('objects.bin', new Uint8Array(code.buffer));
  const region = { id:'text', section:'__text', segment:'__TEXT', fileOffset:0n,
    vmAddr:0x1000n, size:BigInt(file.size), exec:true, zerofill:false,
    dataInCode:[{ address:0x1004n, length:4 }] };
  await setupWorkerWithRegions(worker, { file, regions:[region] });
  worker.evalInContext(`slices[0].info = { filetype:1, isArm64:true, relocations:[
    { type:2, pcrel:true, length:2, section:'__text', segment:'__TEXT', address:0x1000n }
  ] };`);
  const request = { regionId:region.id, autoWasm:true, analysisPriority:'interactive' };
  const meta = await worker.call('getScanMeta', { regionId:region.id });
  assert.ok(meta.hasDataInCode && meta.hasObjectBranchRelocations);
  const expected = await worker.call('scanProgram', request);
  assert.deepEqual([...expected.callFrom], [0x1008n]);
  const options = { rangeStart:0x4000n, totalWords:2 };
  const parked = bridge.wasmCreateArm64ProgramScanSession(options);
  assert.ok(parked);
  try {
    parked.scanChunk(new Uint32Array([NOP]), 1, () => {});
    for (let i = 0; i < 2; ++i) assert.deepEqual(await worker.call('scanProgram', request), expected);
    assert.equal(bridge.wasmCreateArm64ProgramScanSession(options), null);
    const from = [];
    parked.scanChunk(new Uint32Array([0x94000000]), 1, (_, sites, to, count) => from.push(...sites.slice(0, count)));
    assert.deepEqual(from, [0x4004n]);
  } finally { parked.dispose(); }
});

test('REG-PAC-PROVENANCE: classic serial and chunk scans drop PAC-clobbered page bases', async () => {
  const base = 0x1000n, page = 0x5000n;
  const { HexScanCore: core } = createVmScanWorker();
  for (const [reg, op, keep] of [[17, 0xd503211f, false], [30, 0xd50320ff, false],
    [1, 0xdac10041, false], [17, 0xdac10041, true], [17, NOP, true]]) {
    const bytes = wordsToBytes([encAdrp(reg, base, page), op, encLdrUoff64(0, reg, 8), RET]);
    const file = makeFileFromBytes('pac-page.bin', bytes);
    const region = { id: 'code', vmAddr: base, fileOffset: 0n, size: BigInt(bytes.length), exec: true, section: '__text' };
    const worker = createClassicLegacyWorker({ standalone: true });
    await setupWorkerWithRegions(worker, { file, regions: [region] });
    const serial = await worker.call('scanProgram', { regionId: region.id });
    const chunk = await core.scanProgramChunk({ file, region, chunkStart: 0, chunkEnd: bytes.length });
    for (const result of [serial, chunk]) assert.deepEqual(Array.from(result.refTo), keep ? [0x5008n] : [], op.toString(16));
  }
});

test('REG-PAC-PROVENANCE: PACIA1716 in a backward loop kills X17 at entry', async () => {
  const base = 0x1000n, page = 0x5000n;
  const { HexScanCore: core } = createVmScanWorker();
  const bytes = wordsToBytes([encAdrp(17, base, page), encLdrUoff64(0, 17, 8), 0xd503211f,
    encLdrUoff64(0, 17, 16), encBcond(base + 16n, base + 4n), RET]);
  const file = makeFileFromBytes('pac-loop.bin', bytes);
  const region = { id: 'code', vmAddr: base, fileOffset: 0n, size: BigInt(bytes.length), exec: true, section: '__text' };
  const ctx = { file, region, chunkStart: 0, chunkEnd: bytes.length, functionStarts: [base] };
  const pass = await core.scanStage1Chunk(ctx);
  assert.deepEqual(Array.from(pass.loopKillAddrs), [base + 4n]);
  assert.deepEqual(Array.from(pass.loopKillMasks), [1 | (1 << 17)]);
  const scan = await core.scanProgramChunk({ ...ctx, loopKillAddrs: pass.loopKillAddrs, loopKillMasks: pass.loopKillMasks });
  // #6225 permits the adjacent bare page on the first visit. The
  // second load after PACIA1716 must have no reference even on that visit.
  assert.deepEqual(Array.from(scan.refFrom), [base + 4n]);
  assert.deepEqual(Array.from(scan.refTo), [page + 8n]);
  assert.deepEqual(Array.from(scan.refTo.slice(1)), []);
});
