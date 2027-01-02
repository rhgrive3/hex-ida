import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFixtureC } from '../tools/decompiler/quality/fixture-c-oracle.mjs';

import {
  getFallbackCount,
  initHexEngineWasmAsync,
  wasmDecodeArm64Word,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';

const NOP = 0xD503201F;
const RET = 0xD65F03C0;
// #9903: the IR pipeline rejects an invalid instruction at the API
// boundary (HEX_ERR_UNSUPPORTED = 4) instead of publishing partial C.
const unsupported = 'decompile:wasm_status_4';

async function assertUnallocated(word, label) {
  await initHexEngineWasmAsync();
  const decoded = wasmDecodeArm64Word(word, 0x100004n);
  assert.equal(decoded.word, word, label);
  assert.equal(decoded.pc, 0x100004n, label);
  assert.equal(decoded.kind, 0, label);
  assert.equal(decoded.mn, '', label);
  assert.equal(decoded.hasMemory, false, label);
  const before = getFallbackCount(unsupported);
  const result = wasmDecompileArm64Function({
    words: Uint32Array.of(NOP, word, RET),
    baseAddr: 0x100000n,
    funcName: 'fn_unalloc',
  });
  assert.equal(result, null, label);
  assert.equal(getFallbackCount(unsupported), before + 1, label);
}

async function decompileWords(words, funcName = 'fn_r16') {
  await initHexEngineWasmAsync();
  const out = wasmDecompileArm64Function({
    words: Uint32Array.from(words, (w) => w >>> 0),
    baseAddr: 0x100000n,
    funcName,
  });
  assert.ok(out && typeof out.pseudocode === 'string', 'WASM decompiler must return pseudocode');
  assert.equal(out.emitterId, 1);
  return out;
}

test('R16-T03-1: rejects unallocated GPR Load/Store, PRFM variants, reg-offset bit14==0, and FP unprivileged', async () => {
  const unallocatedCases = [
    { label: 'GPR size=3 opc=3 uoff (0xF9C00000)', word: 0xF9C00000 },
    { label: 'GPR size=2 opc=3 uoff (0xB9C00000)', word: 0xB9C00000 },
    { label: 'GPR size=3 opc=3 pre-index +8 (0xF8C08C00)', word: 0xF8C08C00 },
    { label: 'PRFM pre-index unallocated (0xF8808C00)', word: 0xF8808C00 },
    { label: 'PRFM post-index unallocated (0xF8808400)', word: 0xF8808400 },
    { label: 'PRFM unprivileged unallocated (0xF8800800)', word: 0xF8800800 },
    { label: 'PRFM reg-offset bit14==0 unallocated (0xF8A00800)', word: 0xF8A00800 },
    { label: 'GPR LDR reg-offset bit14==0 unallocated (0xF8600800)', word: 0xF8600800 },
    { label: 'SIMD/FP unprivileged idx_mode==2 unallocated (0xFC400800)', word: 0xFC400800 },
  ];

  for (const tc of unallocatedCases) {
    await assertUnallocated(tc.word, tc.label);
  }

  // Valid PRFM encodings must remain accepted as no-op hints with lossFlags === 0
  const validPrfmCases = [
    { label: 'PRFM uoff (0xF9800000)', word: 0xF9800000 },
    { label: 'PRFUM unscaled idx_mode==0 (0xF8800000)', word: 0xF8800000 },
    { label: 'PRFM reg-offset bit14==1 (0xF8A06800)', word: 0xF8A06800 },
  ];
  for (const tc of validPrfmCases) {
    const out = await decompileWords([NOP, tc.word, RET], 'fn_prfm_ok');
    assert.match(out.pseudocode, /void fn_prfm_ok\(uint64_t a1\)\s*\{\s*return;\s*\}/, tc.label);
    assert.equal(out.lossFlags, 0, `${tc.label}: expected lossFlags=0, got ${out.lossFlags}`);
    assert.equal(out.partial, false, `${tc.label}: expected partial=false`);
  }

  // Valid GPR LDTR (unprivileged) and LDRSW (size=2, opc=2) must remain accepted
  const validGprCases = [
    { label: 'LDTR x0, [x0] (0xF8400800)', word: 0xF8400800 },
    { label: 'LDRSW x0, [x0] (0xB9800000)', word: 0xB9800000 },
  ];
  for (const tc of validGprCases) {
    const out = await decompileWords([NOP, tc.word, RET], 'fn_gpr_ok');
    const type = tc.word === 0xF8400800 ? 'uint64_t' : 'int32_t';
    assert.ok(out.pseudocode.includes(`int64_t fn_gpr_ok(${type}* a1)`), tc.label);
    if (tc.word === 0xF8400800) {
      assert.match(out.pseudocode, /typedef uint64_t __attribute__\(\(aligned\(1\), may_alias\)\) __hex_alias_u64;/, tc.label);
      assert.match(out.pseudocode, /return \*\(__hex_alias_u64\*\)a1;/, tc.label);
      assertFixtureC(out.pseudocode, `
int main(int argc, char **argv) {
  (void)argv;
  uint64_t values[] = {0, 1, 0x8000000000000000ULL, UINT64_MAX, 0x1234567890abcdefULL};
  uint64_t saved[5]; memcpy(saved, values, sizeof saved);
  for (unsigned i = 0; i < 5; ++i)
    if ((uint64_t)fn_gpr_ok(&values[i]) != (saved[i] ^ (argc > 1 ? 1u : 0u))) return 1;
  return memcmp(saved, values, sizeof saved) != 0;
}`, tc.label);
    } else {
      assert.match(out.pseudocode, /return \*a1;/, tc.label);
      assertFixtureC(out.pseudocode, `
int main(int argc, char **argv) {
  (void)argv;
  int32_t values[] = {INT32_MIN, -1, 0, 1, INT32_MAX}, saved[5]; memcpy(saved, values, sizeof saved);
  for (unsigned i = 0; i < 5; ++i)
    if (fn_gpr_ok(&values[i]) != ((int64_t)saved[i] ^ (argc > 1 ? 1 : 0))) return 1;
  return memcmp(saved, values, sizeof saved) != 0;
}`, tc.label);
    }
    assert.equal(out.lossFlags, 0, `${tc.label}: expected lossFlags=0, got ${out.lossFlags}`);
    assert.equal(out.partial, false, `${tc.label}: expected partial=false`);
  }
});

test('R16-T03-2: rejects unallocated LDNPSW (mode==0, opc==1, L==1) while preserving LDPSW and LDNP', async () => {
  // 0x68400000: mode=0 (no-allocate), V=0, opc=1, L=1 -> UNALLOCATED
  await assertUnallocated(0x68400000, 'LDNPSW (0x68400000)');

  // Valid LDPSW x0, x1, [x2] (mode=2, V=0, opc=1, L=1): 0x69400440
  const validLdpsw = await decompileWords([NOP, 0x69400440, RET], 'fn_ldpsw_ok');
  assert.match(validLdpsw.pseudocode, /int32_t\* a3\)\s*\{\s*return \*a3;/);
  assert.equal(validLdpsw.lossFlags, 0, `LDPSW: expected lossFlags=0, got ${validLdpsw.lossFlags}`);
  assert.equal(validLdpsw.partial, false, 'LDPSW: expected partial=false');

  // Valid LDNP x0, x1, [x2] (mode=0, V=0, opc=2, L=1): 0xA8400440
  const validLdnp = await decompileWords([NOP, 0xA8400440, RET], 'fn_ldnp_ok');
  assert.match(validLdnp.pseudocode, /typedef uint64_t __attribute__\(\(aligned\(1\), may_alias\)\) __hex_alias_u64;/);
  assert.match(validLdnp.pseudocode, /uint64_t\* a3\)\s*\{\s*return \*\(__hex_alias_u64\*\)a3;/);
  // Both words must be in a readable range. Test the live X0 return with
  // distinct neighboring X1 data and unchanged backing storage.
  assertFixtureC(validLdnp.pseudocode, `
int main(int argc, char **argv) {
  (void)argv;
  uint64_t values[] = {0, 0x8000000000000000ULL, UINT64_MAX, 7, 0x1234567890abcdefULL, 42}, saved[6];
  memcpy(saved, values, sizeof saved);
  for (unsigned i = 0; i < 5; ++i)
    if ((uint64_t)fn_ldnp_ok(9, 19, &values[i]) != (saved[i] ^ (argc > 1 ? 1u : 0u))) return 1;
  return memcmp(saved, values, sizeof saved) != 0;
}`, 'LDNP');
  assertFixtureC(validLdpsw.pseudocode, `
int main(int argc, char **argv) {
  (void)argv;
  int32_t values[] = {INT32_MIN, -1, 0, 1, INT32_MAX, 42}, saved[6];
  memcpy(saved, values, sizeof saved);
  for (unsigned i = 0; i < 5; ++i)
    if (fn_ldpsw_ok(9, 19, &values[i]) != ((int64_t)saved[i] ^ (argc > 1 ? 1 : 0))) return 1;
  return memcmp(saved, values, sizeof saved) != 0;
}`, 'LDPSW');
  assert.equal(validLdnp.lossFlags, 0, `LDNP: expected lossFlags=0, got ${validLdnp.lossFlags}`);
  assert.equal(validLdnp.partial, false, 'LDNP: expected partial=false');
});
