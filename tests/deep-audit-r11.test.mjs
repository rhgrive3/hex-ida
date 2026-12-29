import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../wasm/hex_engine.wasm');

const HEX_ASM_ISLAND_NONE = 0;
const HEX_ASM_ISLAND_PAC = 7;
const HEX_ASM_FLAG_CLOBBERS_MEM = 1 << 0;
const HEX_ASM_FLAG_SIDE_EFFECT = 1 << 4;
// R11-T03-1: calls write LR and may clobber the volatile x0..x18 set.
const CALL_WRITES = (1 << 30) | ((1 << 19) - 1);

const wasmBytes = fs.readFileSync(WASM_PATH);
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const ex = wasmInstance.exports;
if (typeof ex.hex_runtime_init === 'function') ex.hex_runtime_init();

function classifyAsmIsland(word, va = 0x10000n) {
  ex.hex_engine_scratch_reset();
  const outPtr = ex.hex_engine_scratch_alloc(32) >>> 0;
  assert.ok(outPtr > 0, 'scratch alloc for HexAsmIslandEntry failed');
  const retKind = ex.hex_asm_island_classify(va, word >>> 0, outPtr) >>> 0;
  const dv = new DataView(ex.memory.buffer, outPtr, 32);
  const entry = {
    insn_va: dv.getBigUint64(0x00, true),
    raw_word: dv.getUint32(0x08, true),
    kind: dv.getUint32(0x0c, true),
    reg_read_mask: dv.getUint32(0x10, true),
    reg_write_mask: dv.getUint32(0x14, true),
    flags: dv.getUint32(0x18, true),
  };
  assert.equal(retKind, entry.kind);
  return entry;
}

function runProgramScanChunk(words, rangeStart = 0x10000n, flags = 0) {
  ex.hex_engine_scratch_reset();
  const n = words.length;
  const maxCalls = 16;
  const maxRefs = 16;
  const wordsPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
  const kindsPtr = ex.hex_engine_scratch_alloc(Math.max(8, n)) >>> 0;
  const callFromPtr = ex.hex_engine_scratch_alloc(maxCalls * 8) >>> 0;
  const callToPtr = ex.hex_engine_scratch_alloc(maxCalls * 8) >>> 0;
  const refFromPtr = ex.hex_engine_scratch_alloc(maxRefs * 8) >>> 0;
  const refToPtr = ex.hex_engine_scratch_alloc(maxRefs * 8) >>> 0;
  const refKindPtr = ex.hex_engine_scratch_alloc(Math.max(8, maxRefs)) >>> 0;
  const countsPtr = ex.hex_engine_scratch_alloc(8) >>> 0;

  const dvWords = new DataView(ex.memory.buffer, wordsPtr, n * 4);
  for (let i = 0; i < n; i++) dvWords.setUint32(i * 4, words[i] >>> 0, true);

  const initRc = ex.hex_arm64_program_scan_init(
    Number(rangeStart & 0xffffffffn) >>> 0,
    Number((rangeStart >> 32n) & 0xffffffffn) >>> 0,
    n,
    flags,
  );
  assert.equal(initRc, 0, 'hex_arm64_program_scan_init must succeed');

  const scanRc = ex.hex_arm64_program_scan_chunk(
    wordsPtr,
    n,
    kindsPtr,
    callFromPtr,
    callToPtr,
    maxCalls,
    refFromPtr,
    refToPtr,
    refKindPtr,
    maxRefs,
    countsPtr,
  );
  assert.equal(scanRc, 0, 'hex_arm64_program_scan_chunk must succeed');

  const dvCounts = new DataView(ex.memory.buffer, countsPtr, 8);
  const nCalls = dvCounts.getUint32(0, true);
  const nRefs = dvCounts.getUint32(4, true);

  const refs = [];
  const dvRefFrom = new DataView(ex.memory.buffer, refFromPtr, nRefs * 8);
  const dvRefTo = new DataView(ex.memory.buffer, refToPtr, nRefs * 8);
  const u8RefKind = new Uint8Array(ex.memory.buffer, refKindPtr, nRefs);
  for (let i = 0; i < nRefs; i++) {
    refs.push({
      from: dvRefFrom.getBigUint64(i * 8, true),
      to: dvRefTo.getBigUint64(i * 8, true),
      kind: u8RefKind[i],
    });
  }
  return { nCalls, nRefs, refs };
}

function decodePairedOffset(word) {
  ex.hex_engine_scratch_reset();
  const outPtr = ex.hex_engine_scratch_alloc(16) >>> 0;
  assert.ok(outPtr > 0, 'scratch alloc for HexArm64PairedOffset failed');
  const rc = ex.hex_arm64_paired_offset(word >>> 0, outPtr);
  const dv = new DataView(ex.memory.buffer, outPtr, 16);
  return {
    rc,
    valid: dv.getUint8(0),
    rn: dv.getUint8(1),
    rd: dv.getUint8(2),
    load: dv.getUint8(3),
    store: dv.getUint8(4),
    prefetch: dv.getUint8(5),
    gp_dest: dv.getUint8(6),
    imm: dv.getBigUint64(8, true),
  };
}

describe('Round 11 WASM build & regression tests', () => {
  it('wasm/hex_engine.wasm has zero external imports', () => {
    assert.equal(WebAssembly.Module.imports(wasmModule).length, 0);
  });

  describe('R11-T03-1: ARMv8.3-PAuth branch/call classification in asm_island.cpp', () => {
    it('classifies BRAAZ/BRABZ/BLRAAZ/BLRABZ across Rn = X7, X8, X16, X30', () => {
      const variants = [
        { name: 'BRAAZ', base: 0xd61f081f, link: false },
        { name: 'BRABZ', base: 0xd61f0c1f, link: false },
        { name: 'BLRAAZ', base: 0xd63f081f, link: true },
        { name: 'BLRABZ', base: 0xd63f0c1f, link: true },
      ];
      for (const { name, base, link } of variants) {
        for (const rn of [7, 8, 16, 30]) {
          const word = (base | (rn << 5)) >>> 0;
          const e = classifyAsmIsland(word);
          assert.equal(e.kind, HEX_ASM_ISLAND_PAC, `${name} X${rn} (0x${word.toString(16)}) must be PAC`);
          assert.equal(e.reg_read_mask, (1 << rn) >>> 0, `${name} X${rn} reg_read_mask`);
          assert.equal(e.reg_write_mask, link ? CALL_WRITES : 0, `${name} X${rn} reg_write_mask`);
          assert.equal(
            e.flags,
            HEX_ASM_FLAG_SIDE_EFFECT | (link ? HEX_ASM_FLAG_CLOBBERS_MEM : 0),
            `${name} X${rn} flags`,
          );
        }
      }
    });

    it('classifies BRAA/BRAB/BLRAA/BLRAB across (X16, X17), (X8, SP), (X30, X16)', () => {
      const variants = [
        { name: 'BRAA', base: 0xd71f0800, link: false },
        { name: 'BRAB', base: 0xd71f0c00, link: false },
        { name: 'BLRAA', base: 0xd73f0800, link: true },
        { name: 'BLRAB', base: 0xd73f0c00, link: true },
      ];
      const pairs = [
        [16, 17],
        [8, 31], // SP as modifier
        [30, 16],
      ];
      for (const { name, base, link } of variants) {
        for (const [rn, rm] of pairs) {
          const word = (base | (rn << 5) | rm) >>> 0;
          const e = classifyAsmIsland(word);
          assert.equal(e.kind, HEX_ASM_ISLAND_PAC, `${name} X${rn}, X${rm} must be PAC`);
          assert.equal(e.reg_read_mask, ((1 << rn) | (1 << rm)) >>> 0, `${name} X${rn}, X${rm} reg_read_mask`);
          assert.equal(e.reg_write_mask, link ? CALL_WRITES : 0, `${name} X${rn}, X${rm} reg_write_mask`);
          assert.equal(
            e.flags,
            HEX_ASM_FLAG_SIDE_EFFECT | (link ? HEX_ASM_FLAG_CLOBBERS_MEM : 0),
            `${name} X${rn}, X${rm} flags`,
          );
        }
      }
    });

    it('does not misclassify non-PAuth indirect branches or invalid BRAAZ low-5-bit encodings', () => {
      const nonPacWords = [
        0xd61f0200, // BR X16
        0xd63f0200, // BLR X16
        0xd61f0800, // BRAAZ bit 4..0 == 0 != 0x1F (unallocated)
        0xd61f0a1e, // BRAAZ X16 with bit 4..0 == 0x1E != 0x1F
        0xd63f0a00, // BLRAAZ X16 with bit 4..0 == 0 != 0x1F
      ];
      for (const word of nonPacWords) {
        const e = classifyAsmIsland(word);
        assert.equal(e.kind, HEX_ASM_ISLAND_NONE, `0x${word.toString(16)} must remain HEX_ASM_ISLAND_NONE`);
      }
    });
  });

  describe('R11-T03-2: unsigned-offset unallocated validation in arm64_program_scan and arm64_decode', () => {
    const ADRP_X0_0 = 0x90000000;
    const ADD_X0_X0_16 = 0x91004000;
    const UNALLOC_SIMD_RT0 = 0xfd800400; // v=1, size=3, opc=2 (scale=7 > 4), rn=0, rt=0
    const UNALLOC_SIMD_RT1 = 0xfd800401; // v=1, size=3, opc=2 (scale=7 > 4), rn=0, rt=1
    const UNALLOC_INT_RT0 = 0xf9c00400; // v=0, size=3, opc=3, rn=0, rt=0
    const UNALLOC_INT_RT1 = 0xf9c00401; // v=0, size=3, opc=3, rn=0, rt=1
    const LDR_X1_X0_8 = 0xf9400401;
    const STR_X1_X0_8 = 0xf9000401;
    const PRFM_PLDL1KEEP_X0_8 = 0xf9800400;

    it('emits zero bogus xrefs for unallocated SIMD/int unsigned-offset words after ADRP', () => {
      for (const bad of [UNALLOC_SIMD_RT0, UNALLOC_SIMD_RT1, UNALLOC_INT_RT0, UNALLOC_INT_RT1]) {
        const res = runProgramScanChunk([ADRP_X0_0, bad]);
        assert.equal(res.nRefs, 0, `ADRP + 0x${bad.toString(16)} must emit 0 xrefs`);
      }
    });

    it('preserves ADRP page tracking across rt=1 unallocated words so following ADD emits expected xref', () => {
      for (const bad of [UNALLOC_SIMD_RT1, UNALLOC_INT_RT1]) {
        const res = runProgramScanChunk([ADRP_X0_0, bad, ADD_X0_X0_16], 0x10000n);
        assert.equal(res.nRefs, 1, `ADRP + 0x${bad.toString(16)} + ADD must emit exactly 1 xref`);
        assert.equal(res.refs[0].from, 0x10008n);
        assert.equal(res.refs[0].to, 0x10010n);
      }
    });

    it('continues emitting expected xrefs for valid LDR, STR, and PRFM after ADRP', () => {
      const ldrRes = runProgramScanChunk([ADRP_X0_0, LDR_X1_X0_8], 0x10000n);
      assert.equal(ldrRes.nRefs, 1);
      assert.equal(ldrRes.refs[0].from, 0x10004n);
      assert.equal(ldrRes.refs[0].to, 0x10008n);

      const strRes = runProgramScanChunk([ADRP_X0_0, STR_X1_X0_8], 0x10000n);
      assert.equal(strRes.nRefs, 1);
      assert.equal(strRes.refs[0].from, 0x10004n);
      assert.equal(strRes.refs[0].to, 0x10008n);

      const prfmRes = runProgramScanChunk([ADRP_X0_0, PRFM_PLDL1KEEP_X0_8], 0x10000n);
      assert.equal(prfmRes.nRefs, 1);
      assert.equal(prfmRes.refs[0].from, 0x10004n);
      assert.equal(prfmRes.refs[0].to, 0x10008n);
    });

    it('rejects unallocated SIMD/int unsigned-offset words in hex_arm64_paired_offset while accepting LDR and PRFM', () => {
      assert.equal(decodePairedOffset(UNALLOC_SIMD_RT0).rc, 0);
      assert.equal(decodePairedOffset(UNALLOC_INT_RT0).rc, 0);

      const ldr = decodePairedOffset(LDR_X1_X0_8);
      assert.equal(ldr.rc, 1);
      assert.equal(ldr.valid, 1);
      assert.equal(ldr.load, 1);
      assert.equal(ldr.store, 0);
      assert.equal(ldr.prefetch, 0);
      assert.equal(ldr.imm, 8n);

      const prfm = decodePairedOffset(PRFM_PLDL1KEEP_X0_8);
      assert.equal(prfm.rc, 1);
      assert.equal(prfm.valid, 1);
      assert.equal(prfm.load, 0);
      assert.equal(prfm.store, 0);
      assert.equal(prfm.prefetch, 1);
      assert.equal(prfm.imm, 8n);
    });
  });
});
