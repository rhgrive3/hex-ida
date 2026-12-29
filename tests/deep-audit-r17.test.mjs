import test from 'node:test';
import assert from 'node:assert/strict';

import {
  initHexEngineWasmAsync,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';
import {
  INSN_CLASS,
  classifyInsn,
  decodeRegUsage,
} from '../js/analysis/arm64-insn-bits.js';
import { fingerprintArm64Func } from '../js/analysis/wasm-func-fingerprint.js';
import { inferArm64Abi } from '../js/analysis/wasm-abi-scanner.js';
import { hasArm64PrologueHint } from '../js/analysis/signature/hexsig-auto-scanner.js';

function packWords(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i++) {
    view.setUint32(i * 4, words[i] >>> 0, true);
  }
  return bytes;
}

test('R17-T09-1: A4 preserves original CMP operands for local and cross-block consumers across a clobber', async () => {
  await initHexEngineWasmAsync();

  // #9903: SSA captures the original operands directly. Both branches
  // and CSEL must use the pre-ADD X0, while both sums use the new X0.
  const unfusedMixed = Uint32Array.from([
    0xd5033fbf, // dmb sy
    0xeb01001f, // cmp x0, x1
    0x91000400, // add x0, x0, #1 (clobbers x0)
    0x9a84b062, // csel x2, x3, x4, lt
    0x5400006c, // b.gt +12 (idx 7)
    0x8b020000, // add x0, x0, x2
    0xd65f03c0, // ret
    0x54000040, // b.eq +8 (idx 9)
    0xd65f03c0, // ret
    0xd2800540, // mov x0, #42
    0xd65f03c0, // ret
  ]);
  const outMixed = wasmDecompileArm64Function({
    words: unfusedMixed,
    baseAddr: 0x100000n,
    funcName: 'fn_r17_a4_unfused',
  });
  assert.ok(outMixed && typeof outMixed.pseudocode === 'string');
  assert.equal(outMixed.emitterId, 1);
  assert.match(outMixed.pseudocode, /int64_t a1, int64_t a2,/);
  assert.match(outMixed.pseudocode, /v2 = \(uint64_t\)a1 \+ 1;\s+if \(a1 > a2\) \{/);
  assert.match(outMixed.pseudocode, /if \(\(uint64_t\)a1 == \(uint64_t\)a2\) \{\s+return 42;\s+\}\s+return v2;/);
  assert.match(outMixed.pseudocode, /else \{\s+return \(uint64_t\)v2 \+ \(uint64_t\)\(a1 < a2 \? a4 : a5\);/);
  assert.doesNotMatch(outMixed.pseudocode, /__hex_nzcv|__cc_0/);

  // Pure A4: both branches consume the same CMP, with no intervening write.
  const pureA4 = Uint32Array.from([
    0xd5033fbf, // dmb sy
    0xeb01001f, // cmp x0, x1
    0x5400006a, // b.ge +12 (idx 5)
    0xd2800020, // mov x0, #1
    0xd65f03c0, // ret
    0x54000060, // b.eq +12 (idx 8)
    0xd2800040, // mov x0, #2
    0xd65f03c0, // ret
    0xd2800060, // mov x0, #3
    0xd65f03c0, // ret
  ]);
  const outPure = wasmDecompileArm64Function({
    words: pureA4,
    baseAddr: 0x100000n,
    funcName: 'fn_r17_a4_pure',
  });
  assert.ok(outPure && typeof outPure.pseudocode === 'string');
  assert.equal(outPure.emitterId, 1);
  assert.match(outPure.pseudocode, /int64_t a1, int64_t a2\)/);
  assert.match(outPure.pseudocode, /if \(a1 >= a2\) \{\s+if \(\(uint64_t\)a1 == \(uint64_t\)a2\) \{\s+return 3;\s+\}\s+return 2;\s+\} else \{\s+return 1;/);
  assert.equal(
    outPure.pseudocode.includes('__hex_nzcv'),
    false,
    `pure A4 case must keep __hex_nzcv eliminated, got:\n${outPure.pseudocode}`
  );
});

test('R17-T01-1: hasArm64PrologueHint detects BTI and SUB SP, SP, #imm without signed-Int32 mismatch, and rejects MTE SUBG', () => {
  // BTI c (0xd503245f), BTI j (0xd503249f), BTI jc (0xd50324df)
  assert.equal(hasArm64PrologueHint(packWords([0xd503245f])), true, 'BTI c must match');
  assert.equal(hasArm64PrologueHint(packWords([0xd503249f])), true, 'BTI j must match');
  assert.equal(hasArm64PrologueHint(packWords([0xd50324df])), true, 'BTI jc must match');
  // SUB SP, SP, #0x20 (0xd10083ff) and SUB SP, SP, #1, LSL #12 (0xd14007ff)
  assert.equal(hasArm64PrologueHint(packWords([0xd10083ff])), true, 'SUB SP, SP, #0x20 must match');
  assert.equal(hasArm64PrologueHint(packWords([0xd14007ff])), true, 'SUB SP, SP, #0x1000 must match');
  // MTE SUBG SP, SP, #0, #0 (bit 23 == 1: 0xd18003ff) must NOT match SUB SP
  assert.equal(hasArm64PrologueHint(packWords([0xd18003ff])), false, 'MTE SUBG must not match');
  // NOP (0xd503201f) must NOT match
  assert.equal(hasArm64PrologueHint(packWords([0xd503201f])), false, 'NOP must not match');
});

test('R17-T03-1 & R17-T03-2: reject unallocated LDNPSW/STNPSW (mode==0, opc==1) and Move Wide (opc==1 / 32-bit hw>=2) with WASM<->JS parity while preserving STGP', async () => {
  await initHexEngineWasmAsync();

  // Unallocated no-allocate pair opc=1, V=0, mode=0: LDNPSW (0x68400440) and STNPSW (0x68000440)
  for (const w of [0x68400440, 0x68000440]) {
    assert.equal(classifyInsn(w), INSN_CLASS.OTHER, `0x${w.toString(16)} must be OTHER`);
    const u = decodeRegUsage(w);
    assert.equal(u.gpRead, 0);
    assert.equal(u.gpWrite, 0);
    assert.equal(u.retWriteKind, 0);

    const bytes = packWords([w, 0xd65f03c0]);
    const abiWasm = inferArm64Abi(bytes, { engine: 'wasm' });
    const abiJs = inferArm64Abi(bytes, { engine: 'js' });
    assert.equal(abiWasm.gpArgMask, 0);
    assert.equal(abiWasm.retKind, 0);
    assert.equal(abiJs.gpArgMask, abiWasm.gpArgMask);
    assert.equal(abiJs.retKind, abiWasm.retKind);

    const fpWasm = fingerprintArm64Func(bytes, { engine: 'wasm' });
    const fpJs = fingerprintArm64Func(bytes, { engine: 'js', simhashVersion: fpWasm.simhashVersion });
    assert.equal(fpWasm.simhash, fpJs.simhash);
  }

  // Valid ARMv8.5-MTE STGP x0, x1, [x2, #16] (0x69008440) and LDPSW x0, x1, [x2] (0x69400440) must be preserved
  assert.equal(classifyInsn(0x69008440), INSN_CLASS.STORE, 'STGP must remain STORE');
  assert.equal(classifyInsn(0x69400440), INSN_CLASS.LOAD, 'LDPSW must remain LOAD');
  const uLdpsw = decodeRegUsage(0x69400440);
  assert.equal(uLdpsw.gpWrite, (1 << 0) | (1 << 1));

  // Unallocated Move Wide Immediate: opc=1 (0x32800000, 0xB2800000) and 32-bit hw>=2 (0x52C00000, 0x12E00000)
  for (const w of [0x32800000, 0xB2800000, 0x52C00000, 0x12E00000]) {
    const u = decodeRegUsage(w);
    assert.equal(u.gpWrite, 0, `0x${w.toString(16)} must not write GPR`);
    assert.equal(u.gpRead, 0, `0x${w.toString(16)} must not read GPR`);
    assert.equal(u.retWriteKind, 0, `0x${w.toString(16)} retWriteKind must be 0`);

    const bytes = packWords([w, 0xd65f03c0]);
    const abiWasm = inferArm64Abi(bytes, { engine: 'wasm' });
    const abiJs = inferArm64Abi(bytes, { engine: 'js' });
    assert.equal(abiWasm.retKind, 0);
    assert.equal(abiJs.retKind, abiWasm.retKind);
  }

  // Valid MOVZ w0, #1 (0x52800020) and MOVZ x0, #1, LSL #32 (0xD2C00020) must be preserved
  assert.equal(decodeRegUsage(0x52800020).gpWrite, 1);
  assert.equal(decodeRegUsage(0xD2C00020).gpWrite, 1);
});
