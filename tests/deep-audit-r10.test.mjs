import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_PATH = path.join(ROOT, 'wasm/hex_engine.wasm');

const wasmBytes = fs.readFileSync(WASM_PATH);
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const ex = wasmInstance.exports;
const mem = ex.memory;

let heapPtr = (ex.get_heap_base() + 15) & ~15;
function alloc(size, align = 8) {
  heapPtr = (heapPtr + (align - 1)) & ~(align - 1);
  const ptr = heapPtr;
  heapPtr += size;
  if (heapPtr > mem.buffer.byteLength) {
    const pages = Math.ceil((heapPtr - mem.buffer.byteLength) / 65536);
    mem.grow(pages);
  }
  return ptr;
}

const HEX_ARM64_KIND_OTHER = 0;
const HEX_ARM64_KIND_LOAD = 14;
const HEX_ARM64_KIND_STORE = 15;

function decodeMemAccess(word) {
  const ptr = alloc(48, 8);
  new Uint8Array(mem.buffer, ptr, 48).fill(0);
  const ret = ex.hex_arm64_memory_access(word >>> 0, ptr);
  const u8 = new Uint8Array(mem.buffer, ptr, 48);
  return {
    ret,
    valid: u8[0],
    load: u8[1],
    store: u8[2],
    vector: u8[6],
    prefetch: u8[7],
    gp_dest: u8[8],
    indexed: u8[11],
    size: u8[17],
    element_size: u8[18],
  };
}

test('WASM module has zero external imports', () => {
  assert.deepEqual(WebAssembly.Module.imports(wasmModule), []);
});

test('R10-T01-1: PRFM (register), PRFUM, PRFM (imm) and unallocated single-register transfers', () => {
  // PRFM (register): 0xF8A16800 (size=3, V=0, opc=2, option=011)
  assert.equal(ex.hex_arm64_classify_word(0xF8A16800), HEX_ARM64_KIND_OTHER);
  const prfmReg = decodeMemAccess(0xF8A16800);
  assert.equal(prfmReg.ret, 1);
  assert.equal(prfmReg.valid, 1);
  assert.equal(prfmReg.prefetch, 1);
  assert.equal(prfmReg.load, 0);
  assert.equal(prfmReg.store, 0);
  assert.equal(prfmReg.gp_dest, 0);
  assert.equal(prfmReg.indexed, 1);

  // PRFUM (unscaled, kind=0): 0xF8800000
  assert.equal(ex.hex_arm64_classify_word(0xF8800000), HEX_ARM64_KIND_OTHER);
  const prfum = decodeMemAccess(0xF8800000);
  assert.equal(prfum.ret, 1);
  assert.equal(prfum.valid, 1);
  assert.equal(prfum.prefetch, 1);
  assert.equal(prfum.load, 0);
  assert.equal(prfum.store, 0);
  assert.equal(prfum.gp_dest, 0);

  // PRFM (immediate): 0xF9800000
  assert.equal(ex.hex_arm64_classify_word(0xF9800000), HEX_ARM64_KIND_OTHER);
  const prfmImm = decodeMemAccess(0xF9800000);
  assert.equal(prfmImm.ret, 1);
  assert.equal(prfmImm.valid, 1);
  assert.equal(prfmImm.prefetch, 1);
  assert.equal(prfmImm.load, 0);
  assert.equal(prfmImm.store, 0);
  assert.equal(prfmImm.gp_dest, 0);

  // Unallocated encodings across all 3 single-register transfer forms
  const unallocatedWords = [
    0xF8610802, // register-offset option=000 (bit 14 == 0)
    0xFC817802, // unscaled SIMD scale=7 (> 4)
    0xFD800000, // unsigned-offset SIMD scale=7 (> 4)
    0xFC816800, // register-offset SIMD scale=7 (> 4)
    0xF9C00000, // unsigned-offset integer v=0, size=3, opc=3
    0xB9C00000, // unsigned-offset integer v=0, size=2, opc=3
    0xF8C00000, // unscaled integer v=0, size=3, opc=3
    0xF8E16800, // register-offset integer v=0, size=3, opc=3
    0xF8800C00, // pre-index (kind=3) with prefetch bits (v=0, size=3, opc=2)
    0xF8800400, // post-index (kind=1) with prefetch bits (v=0, size=3, opc=2)
  ];
  for (const w of unallocatedWords) {
    assert.equal(
      ex.hex_arm64_classify_word(w),
      HEX_ARM64_KIND_OTHER,
      `0x${w.toString(16)} should classify as OTHER`,
    );
    const m = decodeMemAccess(w);
    assert.equal(m.ret, 0, `0x${w.toString(16)} should be rejected by hex_arm64_memory_access`);
    assert.equal(m.valid, 0);
  }

  // Valid instructions must NOT be mis-rejected
  // LDRSW X0, [X0] (unsigned offset: size=2, V=0, opc=2)
  assert.equal(ex.hex_arm64_classify_word(0xB9800000), HEX_ARM64_KIND_LOAD);
  const ldrsw = decodeMemAccess(0xB9800000);
  assert.equal(ldrsw.ret, 1);
  assert.equal(ldrsw.load, 1);
  assert.equal(ldrsw.prefetch, 0);
  assert.equal(ldrsw.size, 4);

  // LDURSW X0, [X0] (unscaled: size=2, V=0, opc=2, kind=0)
  assert.equal(ex.hex_arm64_classify_word(0xB8800000), HEX_ARM64_KIND_LOAD);
  const ldursw = decodeMemAccess(0xB8800000);
  assert.equal(ldursw.ret, 1);
  assert.equal(ldursw.load, 1);
  assert.equal(ldursw.size, 4);

  // LDR Q0, [X0] (unsigned offset: size=0, V=1, opc=3 -> scale=4 -> 16 bytes)
  assert.equal(ex.hex_arm64_classify_word(0x3DC00000), HEX_ARM64_KIND_LOAD);
  const ldrq = decodeMemAccess(0x3DC00000);
  assert.equal(ldrq.ret, 1);
  assert.equal(ldrq.load, 1);
  assert.equal(ldrq.vector, 1);
  assert.equal(ldrq.size, 16);

  // STR X0, [X1, X2, LSL #3] (register-offset, valid option=011)
  assert.equal(ex.hex_arm64_classify_word(0xF8227820), HEX_ARM64_KIND_STORE);
  const strReg = decodeMemAccess(0xF8227820);
  assert.equal(strReg.ret, 1);
  assert.equal(strReg.store, 1);
  assert.equal(strReg.size, 8);
});

function runSparseSwitch(insns) {
  const codeLen = insns.length * 4;
  const codePtr = alloc(codeLen, 4);
  const plansPtr = alloc(48 * 8, 8);
  const casesPtr = alloc(24 * 32, 8);
  const planCntPtr = alloc(4, 4);
  const caseCntPtr = alloc(4, 4);
  const dv = new DataView(mem.buffer, codePtr, codeLen);
  for (let i = 0; i < insns.length; i++) dv.setUint32(i * 4, insns[i] >>> 0, true);
  const status = ex.hex_sparse_switch_detect(
    codePtr, codeLen, 0x100004000n,
    plansPtr, 8, casesPtr, 32,
    planCntPtr, caseCntPtr,
  );
  assert.equal(status, 0);
  const planCount = new DataView(mem.buffer, planCntPtr, 4).getUint32(0, true);
  const caseCount = new DataView(mem.buffer, caseCntPtr, 4).getUint32(0, true);
  const caseValues = [];
  for (let i = 0; i < caseCount; i++) {
    caseValues.push(new DataView(mem.buffer, casesPtr + i * 24, 24).getBigInt64(0, true));
  }
  return { planCount, caseCount, caseValues };
}

const encCmpImm32 = (rn, imm12) => (0x7100001F | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5)) >>> 0;
const encCmpReg64 = (rn, rm) => (0xEB00001F | ((rm & 31) << 16) | ((rn & 31) << 5)) >>> 0;
const encBCond = (cond, offWords) => (0x54000000 | ((offWords & 0x7ffff) << 5) | (cond & 0xf)) >>> 0;
const encRet = () => 0xD65F03C0;

test('R10-T01-2: 32-bit MOVK zero-extends upper 32 bits and unallocated 32-bit hw>=2 is rejected', () => {
  // Case A: MOVZ X1, #0x1234, LSL #32 (0xD2C24681) followed by 32-bit MOVK W1, #0x0042 (0x72800841).
  // Architectural semantics: writing W1 zeroes bits [63:32], so X1 == 0x42 (66n), not 0x123400000042n.
  const movk32Insns = [
    0xD2C24681,           // MOVZ X1, #0x1234, LSL #32
    0x72800841,           // MOVK W1, #0x0042 (sf=0, hw=0) -> zeroes upper 32 bits
    encCmpReg64(0, 1),    // CMP X0, X1
    encBCond(0, 10),      // B.EQ target1
    encCmpImm32(0, 100),  // CMP W0, #100
    encBCond(0, 12),      // B.EQ target2
    encCmpImm32(0, 200),  // CMP W0, #200
    encBCond(0, 14),      // B.EQ target3
    encRet(),
  ];
  const resA = runSparseSwitch(movk32Insns);
  assert.equal(resA.planCount, 1);
  assert.deepEqual(resA.caseValues, [0x42n, 100n, 200n]);

  // Case B: Unallocated 32-bit MOVZ with hw=2 (0x52C00021: sf=0, opc=2, hw=2, imm16=1, rd=1).
  // Must NOT be decoded as a constant 0x100000000n.
  const unallocMovzInsns = [
    0x52C00021,           // UNALLOCATED 32-bit MOVZ W1, #1, LSL #32 (hw=2)
    encCmpReg64(0, 1),    // CMP X0, X1
    encBCond(0, 10),      // B.EQ target1
    encCmpImm32(0, 100),  // CMP W0, #100
    encBCond(0, 12),      // B.EQ target2
    encCmpImm32(0, 200),  // CMP W0, #200
    encBCond(0, 14),      // B.EQ target3
    encRet(),
  ];
  const resB = runSparseSwitch(unallocMovzInsns);
  assert.ok(
    !resB.caseValues.includes(0x100000000n),
    `unallocated 32-bit MOVZ hw=2 must not produce 0x100000000n (got ${resB.caseValues})`,
  );
});

test('R10-T06-1: run-gate-e-live.mjs throws explicit gate-e-live-git-head-failed when git cannot run', () => {
  const scriptPath = path.join(ROOT, 'tools/validation/public-benchmark/run-gate-e-live.mjs');
  const r = spawnSync(
    process.execPath,
    [scriptPath, '--reexec', path.join(ROOT, 'nonexistent-reexec.json')],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PATH: '' },
    },
  );
  assert.notEqual(r.status, 0, 'run-gate-e-live.mjs should fail when git is unavailable');
  assert.match(r.stderr, /gate-e-live-git-head-failed/, `expected explicit error, got stderr: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /Cannot read properties of null/);
});
