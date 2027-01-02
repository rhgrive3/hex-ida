import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFixtureC } from '../tools/decompiler/quality/fixture-c-oracle.mjs';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  initHexEngineWasmAsync,
  wasmDecompileArm64Function,
  wasmDecodeArm64Word,
  wasmCreateArm64ProgramScanSession,
} from '../js/core/hex-engine-bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'js', 'words.js'), 'utf8'), { filename: 'js/words.js' });
const { KIND, classifyWord, memoryAccess } = globalThis.Words;

test('R19-T05-1: SUB SP by -1024 stores at entry SP + 1024 without a wrapped frame', async () => {
  await initHexEngineWasmAsync();
  // MOVZ X9, #0xFFFF, LSL #48
  // MOVK X9, #0xFFFF, LSL #32
  // MOVK X9, #0xFFFF, LSL #16
  // MOVK X9, #0xFC00
  // SUB SP, SP, X9, UXTX #0
  // STR X0, [SP]
  // ADD SP, SP, X9, UXTX #0
  // RET
  const words = new Uint32Array([
    0xd2ffffe9,
    0xf2dfffe9,
    0xf2bfffe9,
    0xf29f8009,
    0xcb2963ff,
    0xf90003e0,
    0x8b2963ff,
    0xd65f03c0,
  ]);
  const res = wasmDecompileArm64Function({
    words,
    baseAddr: 0x1000n,
    funcName: 'test_overflow_frame',
  });
  assert.ok(res && typeof res.pseudocode === 'string', 'expected decompilation result');
  assert.doesNotMatch(
    res.pseudocode,
    /__hex_stack_frame\s*\[\s*0\s*\]/,
    `must never emit zero-length __hex_stack_frame[0]:\n${res.pseudocode}`,
  );
  // #9903: the IR pipeline addresses entry SP directly. X9 is -1024,
  // so the STR must still target the caller's SP + 0x400, even though
  // the old emitter's bounded synthetic frame no longer exists.
  assert.equal(res.emitterId, 1);
  assert.equal(res.lossFlags, 0);
  assert.doesNotMatch(res.pseudocode, /__hex_stack_frame/);
  assert.match(res.pseudocode, /^void test_overflow_frame\(uint64_t a1, void\* in_sp\)$/m);
  assert.match(res.pseudocode, /^    __builtin_memcpy\(\(void\*\)\(\(uint8_t\*\)in_sp \+ 0x400\), &\(uint64_t\)\{a1\}, sizeof\(uint64_t\)\);$/m);
  assertFixtureC(res.pseudocode, `
int main(int argc, char **argv) {
  (void)argv;
  const uint64_t values[] = {0, 1, UINT64_MAX, 0x8000000000000000ULL, 0x1234567890abcdefULL};
  // Entry SP is 16-byte aligned. Compare the entire modeled caller
  // buffer, not only the eight bytes expected to change.
  for (unsigned i = 0; i < sizeof values / sizeof values[0]; ++i) {
    _Alignas(16) unsigned char actual[1056], expected[1056];
    memset(actual, 0xa5, sizeof actual); memcpy(expected, actual, sizeof actual);
    uint64_t want = values[i] ^ (argc > 1 ? 1u : 0u);
    memcpy(expected + 1024, &want, 8);
    test_overflow_frame(values[i], actual);
    if (memcmp(actual, expected, sizeof actual)) return 1;
  }
  return 0;
}`, 'stack store +1024');
});

test('R19-T01-1 / R19-T03-1 / R19-T01-2 / R19-T03-2 / R19-T03-3: JS Words, WASM decode, and WASM program scan parity', async () => {
  await initHexEngineWasmAsync();

  const rejected = [
    { name: 'unallocated STNGP (index=0, V=0, opc=1, L=0)', word: 0x68000000 },
    { name: 'unallocated LDNPSW (index=0, V=0, opc=1, L=1)', word: 0x68400000 },
    { name: 'unallocated SIMD/FP unprivileged load (V=1, kind=2)', word: 0xfc400800 },
    { name: 'unallocated SIMD/FP unprivileged store (V=1, kind=2)', word: 0x3c000800 },
    { name: 'unallocated ADD/SUB imm bit23=1', word: 0x11800000 },
    { name: 'unallocated Move Wide opc=1', word: 0x32800000 },
    { name: 'unallocated 32-bit MOVZ hw=2', word: 0x52c00000 },
  ];

  for (const { name, word } of rejected) {
    assert.equal(classifyWord(word), KIND.OTHER, `JS classifyWord should reject ${name}`);
    assert.equal(memoryAccess(word), null, `JS memoryAccess should reject ${name}`);
    const decoded = wasmDecodeArm64Word(word, 0x1000n);
    assert.equal(decoded.kind, KIND.OTHER, `WASM decode kind should reject ${name}`);
    assert.equal(decoded.hasMemory, false, `WASM decode hasMemory should be false for ${name}`);
  }

  const valid = [
    { name: 'valid MTE STGP (index=2, V=0, opc=1, L=0)', word: 0x690007e0, kind: KIND.STORE, mem: true },
    { name: 'valid LDPSW (index=2, V=0, opc=1, L=1)', word: 0x694007e0, kind: KIND.LOAD, mem: true },
    { name: 'valid SIMD STNP D (index=0, V=1, opc=1, L=0)', word: 0x6c0003e0, kind: KIND.STORE, mem: true },
    { name: 'valid SIMD LDNP D (index=0, V=1, opc=1, L=1)', word: 0x6c4003e0, kind: KIND.LOAD, mem: true },
    { name: 'valid GPR LDTR (V=0, kind=2)', word: 0xf8400800, kind: KIND.LOAD, mem: true },
    { name: 'valid ADD W0, W0, #1', word: 0x11000400, kind: KIND.ARITH, mem: false },
    { name: 'valid MOV W0, #1', word: 0x52800020, kind: KIND.MOVIMM, mem: false },
    { name: 'valid MOVZ X0, #1, LSL #32', word: 0xd2c00020, kind: KIND.MOVIMM, mem: false },
  ];

  for (const { name, word, kind, mem } of valid) {
    assert.equal(classifyWord(word), kind, `JS classifyWord mismatch for ${name}`);
    assert.equal(memoryAccess(word) !== null, mem, `JS memoryAccess mismatch for ${name}`);
    const decoded = wasmDecodeArm64Word(word, 0x1000n);
    assert.equal(decoded.kind, kind, `WASM decode kind mismatch for ${name}`);
    assert.equal(Boolean(decoded.hasMemory), mem, `WASM decode hasMemory mismatch for ${name}`);
  }

  // Verify arm64_program_scan.cpp inline classifier matches JS & WASM decode
  const allCases = [
    ...rejected.map((c) => ({ ...c, kind: KIND.OTHER })),
    ...valid,
  ];
  const wordsU32 = new Uint32Array(allCases.map((c) => c.word >>> 0));
  const sess = wasmCreateArm64ProgramScanSession({
    rangeStart: 0x1000n,
    totalWords: allCases.length,
  });
  assert.ok(sess, 'expected wasmCreateArm64ProgramScanSession to initialize');
  const observedKinds = [];
  try {
    sess.scanChunk(wordsU32, allCases.length, (kinds) => {
      for (let i = 0; i < kinds.length; i += 1) observedKinds.push(kinds[i]);
    });
  } finally {
    sess.dispose();
  }
  assert.equal(observedKinds.length, allCases.length);
  for (let i = 0; i < allCases.length; i += 1) {
    assert.equal(
      observedKinds[i],
      allCases[i].kind,
      `arm64_program_scan.cpp kind mismatch for ${allCases[i].name}`,
    );
  }
});
