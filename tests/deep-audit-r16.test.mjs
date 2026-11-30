import test from 'node:test';
import assert from 'node:assert/strict';

import {
  initHexEngineWasmAsync,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';

const NOP = 0xD503201F;
const RET = 0xD65F03C0;
const LOSS_UNSUPPORTED_INSN = 8;

async function decompileWords(words, funcName = 'fn_r16') {
  await initHexEngineWasmAsync();
  const out = wasmDecompileArm64Function({
    words: Uint32Array.from(words, (w) => w >>> 0),
    baseAddr: 0x100000n,
    funcName,
  });
  assert.ok(out && typeof out.pseudocode === 'string', 'WASM decompiler must return pseudocode');
  return out;
}

test('R16-T03-1: rejects unallocated GPR Load/Store, PRFM variants, reg-offset bit14==0, and FP unprivileged', async () => {
  const unallocatedCases = [
    { label: 'GPR size=3 opc=3 uoff (0xF9C00000)', word: 0xF9C00000, hex: '0xF9C00000' },
    { label: 'GPR size=2 opc=3 uoff (0xB9C00000)', word: 0xB9C00000, hex: '0xB9C00000' },
    { label: 'GPR size=3 opc=3 pre-index +8 (0xF8C08C00)', word: 0xF8C08C00, hex: '0xF8C08C00' },
    { label: 'PRFM pre-index unallocated (0xF8808C00)', word: 0xF8808C00, hex: '0xF8808C00' },
    { label: 'PRFM post-index unallocated (0xF8808400)', word: 0xF8808400, hex: '0xF8808400' },
    { label: 'PRFM unprivileged unallocated (0xF8800800)', word: 0xF8800800, hex: '0xF8800800' },
    { label: 'PRFM reg-offset bit14==0 unallocated (0xF8A00800)', word: 0xF8A00800, hex: '0xF8A00800' },
    { label: 'GPR LDR reg-offset bit14==0 unallocated (0xF8600800)', word: 0xF8600800, hex: '0xF8600800' },
    { label: 'SIMD/FP unprivileged idx_mode==2 unallocated (0xFC400800)', word: 0xFC400800, hex: '0xFC400800' },
  ];

  for (const tc of unallocatedCases) {
    const out = await decompileWords([NOP, tc.word, RET], 'fn_unalloc');
    assert.equal(
      (out.lossFlags & LOSS_UNSUPPORTED_INSN) !== 0,
      true,
      `${tc.label}: expected kLossUnsupportedInsn (8), got lossFlags=${out.lossFlags}, pseudocode=\n${out.pseudocode}`
    );
    assert.equal(out.partial, true, `${tc.label}: expected partial=true`);
    assert.match(
      out.pseudocode,
      new RegExp(`arm64 insn ${tc.hex}`, 'i'),
      `${tc.label}: expected fallback comment for ${tc.hex}, got:\n${out.pseudocode}`
    );
  }

  // Valid PRFM encodings must remain accepted as no-op hints with lossFlags === 0
  const validPrfmCases = [
    { label: 'PRFM uoff (0xF9800000)', word: 0xF9800000 },
    { label: 'PRFUM unscaled idx_mode==0 (0xF8800000)', word: 0xF8800000 },
    { label: 'PRFM reg-offset bit14==1 (0xF8A06800)', word: 0xF8A06800 },
  ];
  for (const tc of validPrfmCases) {
    const out = await decompileWords([NOP, tc.word, RET], 'fn_prfm_ok');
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
    assert.equal(out.lossFlags, 0, `${tc.label}: expected lossFlags=0, got ${out.lossFlags}`);
    assert.equal(out.partial, false, `${tc.label}: expected partial=false`);
  }
});

test('R16-T03-2: rejects unallocated LDNPSW (mode==0, opc==1, L==1) while preserving LDPSW and LDNP', async () => {
  // 0x68400000: mode=0 (no-allocate), V=0, opc=1, L=1 -> UNALLOCATED
  const unalloc = await decompileWords([NOP, 0x68400000, RET], 'fn_ldnpsw_unalloc');
  assert.equal(
    (unalloc.lossFlags & LOSS_UNSUPPORTED_INSN) !== 0,
    true,
    `0x68400000: expected kLossUnsupportedInsn (8), got lossFlags=${unalloc.lossFlags}, pseudocode=\n${unalloc.pseudocode}`
  );
  assert.equal(unalloc.partial, true, '0x68400000: expected partial=true');
  assert.match(unalloc.pseudocode, /arm64 insn 0x68400000/i);

  // Valid LDPSW x0, x1, [x2] (mode=2, V=0, opc=1, L=1): 0x69400440
  const validLdpsw = await decompileWords([NOP, 0x69400440, RET], 'fn_ldpsw_ok');
  assert.equal(validLdpsw.lossFlags, 0, `LDPSW: expected lossFlags=0, got ${validLdpsw.lossFlags}`);
  assert.equal(validLdpsw.partial, false, 'LDPSW: expected partial=false');

  // Valid LDNP x0, x1, [x2] (mode=0, V=0, opc=2, L=1): 0xA8400440
  const validLdnp = await decompileWords([NOP, 0xA8400440, RET], 'fn_ldnp_ok');
  assert.equal(validLdnp.lossFlags, 0, `LDNP: expected lossFlags=0, got ${validLdnp.lossFlags}`);
  assert.equal(validLdnp.partial, false, 'LDNP: expected partial=false');
});
