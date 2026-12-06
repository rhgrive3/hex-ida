import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSN_CLASS,
  classifyInsn,
  decodeRegUsage,
} from '../js/analysis/arm64-insn-bits.js';
import { initHexEngineWasmAsync } from '../js/core/hex-engine-bridge.js';
import { fingerprintArm64Func } from '../js/analysis/wasm-func-fingerprint.js';
import { inferArm64Abi } from '../js/analysis/wasm-abi-scanner.js';

function packWords(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i++) {
    view.setUint32(i * 4, words[i] >>> 0, true);
  }
  return bytes;
}

test('R14-T03-1: classifyInsn & decodeRegUsage reject ARMv8-A unallocated Load/Store Pair opc===3', () => {
  // opc=3 (bits 31:30 = 11) is UNALLOCATED across integer (V=0) and SIMD/FP (V=1), load and store
  const unallocated = [
    0xE9400420, // opc=3, V=0, L=1, Rn=1, Rt2=1, Rt=0
    0xE9000420, // opc=3, V=0, L=0, Rn=1, Rt2=1, Rt=0
    0xED400420, // opc=3, V=1, L=1, Rn=1, Rt2=1, Rt=0
    0xED000420, // opc=3, V=1, L=0, Rn=1, Rt2=1, Rt=0
  ];
  for (const w of unallocated) {
    assert.equal(classifyInsn(w), INSN_CLASS.OTHER, `0x${w.toString(16)} must be OTHER`);
    const u = decodeRegUsage(w);
    assert.equal(u.gpRead, 0, `0x${w.toString(16)} gpRead must be 0`);
    assert.equal(u.gpWrite, 0, `0x${w.toString(16)} gpWrite must be 0`);
    assert.equal(u.fpRead, 0, `0x${w.toString(16)} fpRead must be 0`);
    assert.equal(u.fpWrite, 0, `0x${w.toString(16)} fpWrite must be 0`);
    assert.equal(u.gpBaseRead, 0, `0x${w.toString(16)} gpBaseRead must be 0`);
    assert.equal(u.retWriteKind, 0, `0x${w.toString(16)} retWriteKind must be 0`);
  }
});

test('R14-T03-1: valid LDP/STP/LDPSW/FP-pair encodings (opc=0,1,2) remain classified accurately', () => {
  // LDP X0, X1, [X2] -> opc=2, V=0, L=1, Rn=2, Rt2=1, Rt=0
  const ldpX = 0xA9400440;
  assert.equal(classifyInsn(ldpX), INSN_CLASS.LOAD);
  const uLdpX = decodeRegUsage(ldpX);
  assert.equal(uLdpX.gpRead, 1 << 2);
  assert.equal(uLdpX.gpWrite, (1 << 0) | (1 << 1));
  assert.equal(uLdpX.gpBaseRead, 1 << 2);

  // STP W0, W1, [X2] -> opc=0, V=0, L=0
  const stpW = 0x29000440;
  assert.equal(classifyInsn(stpW), INSN_CLASS.STORE);
  const uStpW = decodeRegUsage(stpW);
  assert.equal(uStpW.gpRead, (1 << 0) | (1 << 1) | (1 << 2));
  assert.equal(uStpW.gpWrite, 0);

  // LDPSW X0, X1, [X2] -> opc=1, V=0, L=1
  const ldpsw = 0x69400440;
  assert.equal(classifyInsn(ldpsw), INSN_CLASS.LOAD);
  assert.equal(decodeRegUsage(ldpsw).gpWrite, (1 << 0) | (1 << 1));

  // LDP D0, D1, [X2] -> opc=1, V=1, L=1
  const ldpD = 0x6D400440;
  assert.equal(classifyInsn(ldpD), INSN_CLASS.LOAD);
  const uLdpD = decodeRegUsage(ldpD);
  assert.equal(uLdpD.fpWrite, (1 << 0) | (1 << 1));
  assert.equal(uLdpD.gpBaseRead, 1 << 2);
});

test('R14-T03-1: WASM C++ abi_param_scanner & func_fingerprint parity on unallocated opc===3 pair words', async () => {
  await initHexEngineWasmAsync();
  // Function body: [unallocated opc=3 integer pair load writing X0/X1 from X2], RET
  const bytesUnalloc = packWords([0xE9400440, 0xD65F03C0]);
  // Function body: [valid LDP X0, X1, [X2]], RET
  const bytesValid = packWords([0xA9400440, 0xD65F03C0]);

  const abiUnallocWasm = inferArm64Abi(bytesUnalloc, { engine: 'wasm' });
  const abiUnallocJs = inferArm64Abi(bytesUnalloc, { engine: 'js' });
  const abiValidWasm = inferArm64Abi(bytesValid, { engine: 'wasm' });
  const abiValidJs = inferArm64Abi(bytesValid, { engine: 'js' });

  assert.equal(abiUnallocWasm.engine, 'wasm');
  assert.equal(abiValidWasm.engine, 'wasm');
  // Unallocated opc=3 must NOT mark X2 as read param or X0 as return write (WASM & JS parity)
  assert.equal(abiUnallocWasm.gpArgMask, 0);
  assert.equal(abiUnallocWasm.retKind, 0);
  assert.equal(abiUnallocJs.gpArgMask, 0);
  assert.equal(abiUnallocJs.retKind, 0);
  // Valid LDP X0, X1, [X2] MUST mark X2 (bit 2) as GP param and X0 as return (WASM & JS parity)
  assert.equal(abiValidWasm.gpArgMask & (1 << 2), 1 << 2);
  assert.notEqual(abiValidWasm.retKind, 0);
  assert.equal(abiValidJs.gpArgMask, abiValidWasm.gpArgMask);
  assert.equal(abiValidJs.retKind, abiValidWasm.retKind);

  // Fingerprint histogram: unallocated opc=3 must NOT increment LOAD bucket (WASM & JS parity)
  const fpUnallocWasm = fingerprintArm64Func(bytesUnalloc, { engine: 'wasm' });
  const fpUnallocJs = fingerprintArm64Func(bytesUnalloc, { engine: 'js', simhashVersion: fpUnallocWasm.simhashVersion });
  const fpValidWasm = fingerprintArm64Func(bytesValid, { engine: 'wasm' });
  assert.equal(fpUnallocWasm.engine, 'wasm');
  assert.equal(fpUnallocWasm.simhash, fpUnallocJs.simhash);
  assert.notEqual(fpUnallocWasm.simhash, fpValidWasm.simhash);
});
