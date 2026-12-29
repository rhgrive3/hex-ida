import test from 'node:test';
import assert from 'node:assert/strict';
import { liftX86IntegerEffects } from '../js/targets/architecture/x86_64/effects/integer.js';
import { x86RegisterOperand } from '../js/targets/architecture/x86_64/effects/common.js';
import { matchArm64CxxThunk } from '../js/targets/architecture/arm64/thunk-patterns.js';
import { sliceIntraArm64 } from '../js/targets/architecture/arm64/intra-slice-arm64.js';
import { arm64CodeBytes } from '../js/targets/architecture/arm64/adapter-common.js';
import { normalizeArm64Prologue } from '../js/targets/architecture/arm64/hexsig-norm.js';
import { evalArm64Deobf } from '../js/targets/architecture/arm64/deobf-eval-arm64.js';

function packU32LE(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

test('ARM64 adapters read unsigned words within the supplied byte view and skip partial tails', () => {
  // SUB X0, X0, #4 followed by B #-8, with a misaligned view and three trailing bytes.
  const words = packU32LE([0xd1001000, 0x17fffffe]);
  const view = Uint8Array.of(0xff, ...words, 0xc0, 0x03, 0x5f, 0xd6).subarray(1, 12);
  assert.equal(arm64CodeBytes(view), view);
  assert.deepEqual(arm64CodeBytes([...words]), words);
  assert.equal(arm64CodeBytes(null).length, 0);
  assert.deepEqual(normalizeArm64Prologue(view), normalizeArm64Prologue(words));
  assert.equal(matchArm64CxxThunk(view, 0x1000n).targetVa, 0xffcn);
  assert.equal(matchArm64CxxThunk(view.subarray(0, 7), 0x1000n), null);
  assert.deepEqual(sliceIntraArm64(view).edges.map(e => e.srcPort), ['x0']);
  assert.equal(evalArm64Deobf(view, { maxSteps:8 }).stepsUsed, 2);
  assert.equal(evalArm64Deobf(packU32LE([0x54000020])).opaquePredicates[0].result, 'unknown');
});

test('R21-T02-1: x86-64 ROL/ROR with (count & 0x1F) != 0 and (count % width) == 0 updates CF/OF and is not a NOP', () => {
  const al = x86RegisterOperand('al');
  const ax = x86RegisterOperand('ax');

  const rolAl8 = liftX86IntegerEffects({
    id: 1,
    instructionId: 'x86:rol:al:8',
    address: 0x1000n,
    length: 3,
    rawBytes: Uint8Array.from([0xc0, 0xc0, 0x08]),
    instructionFamily: 'rol',
    detailStatus: 'complete',
    detail: { operands: [al, { type: 'immediate', value: 8n, widthBits: 8 }] },
  });
  assert.equal(rolAl8.completeness, 'exact-with-intrinsic');
  assert.notEqual(rolAl8.metadata?.destinationWrite, false);
  assert.ok(rolAl8.operations.some((op) => op.kind === 'flag-write' && op.flag?.flagId === 'RFLAGS.CF'));
  assert.ok(rolAl8.operations.some((op) => op.kind === 'flag-write' && op.flag?.flagId === 'RFLAGS.OF'));

  const rorAx16 = liftX86IntegerEffects({
    id: 2,
    instructionId: 'x86:ror:ax:16',
    address: 0x1004n,
    length: 4,
    rawBytes: Uint8Array.from([0x66, 0xc1, 0xc8, 0x10]),
    instructionFamily: 'ror',
    detailStatus: 'complete',
    detail: { operands: [ax, { type: 'immediate', value: 16n, widthBits: 16 }] },
  });
  assert.equal(rorAx16.completeness, 'exact-with-intrinsic');
  assert.notEqual(rorAx16.metadata?.destinationWrite, false);

  // True architectural NOP: (32 & 0x1f) === 0
  const rolAl32 = liftX86IntegerEffects({
    id: 3,
    instructionId: 'x86:rol:al:32',
    address: 0x1008n,
    length: 3,
    rawBytes: Uint8Array.from([0xc0, 0xc0, 0x20]),
    instructionFamily: 'rol',
    detailStatus: 'complete',
    detail: { operands: [al, { type: 'immediate', value: 32n, widthBits: 8 }] },
  });
  assert.equal(rolAl32.completeness, 'exact');
  assert.equal(rolAl32.metadata?.destinationWrite, false);
  assert.equal(rolAl32.metadata?.flagsPreserved, true);
});

test('R21-T02-2: matchArm64CxxThunk rejects XZR (rt=31) / X0 (rt=0) aliasing and preserves valid virtual thunks', () => {
  // LDR XZR, [X0] (0xf940001f); LDR X16, [SP, #8] (0xf94007f0); ADD X0, X0, X16 (0x8b100000); B +16 (0x14000004)
  const spAliasFalse = packU32LE([0xf940001f, 0xf94007f0, 0x8b100000, 0x14000004]);
  assert.equal(matchArm64CxxThunk(spAliasFalse, 0x1000n), null);

  // LDR X0, [X0] (0xf9400000) clobbers X0 before vcall offset load
  const x0ClobberFalse = packU32LE([0xf9400000, 0xf9400410, 0x8b100000, 0x14000004]);
  assert.equal(matchArm64CxxThunk(x0ClobberFalse, 0x1000n), null);

  // LDR X16, [X0] (0xf9400010); LDR XZR, [X16, #8] (0xf940061f); ADD X0, X0, XZR (0x8b1f0000); B +16 (0x14000004)
  const xzrOffsetFalse = packU32LE([0xf9400010, 0xf940061f, 0x8b1f0000, 0x14000004]);
  assert.equal(matchArm64CxxThunk(xzrOffsetFalse, 0x1000n), null);

  // Valid virtual thunk: LDR X16, [X0] (0xf9400010); LDR X16, [X16, #8] (0xf9400610); ADD X0, X0, X16 (0x8b100000); B +16 (0x14000004)
  const validVirtual = packU32LE([0xf9400010, 0xf9400610, 0x8b100000, 0x14000004]);
  const matched = matchArm64CxxThunk(validVirtual, 0x1000n);
  assert.ok(matched, 'valid virtual thunk must still match');
  assert.equal(matched.kind, 2);
  assert.equal(matched.vcallOffset, 8);
});

test('R21-T04-1: sliceIntraArm64 rejects unallocated MOVZ hw>=2, Add/Sub shift=3, and 32-bit shifted imm6>=32', () => {
  // ADD X0, X1, #1 (0x91000420) followed by UNALLOCATED 32-bit MOVZ W0, #0, LSL #32 (0x52c00000)
  const movzInvalid = packU32LE([0x91000420, 0x52c00000]);
  const resMovz = sliceIntraArm64(movzInvalid, 0x1000n, 'x0', 'backward');
  assert.deepEqual(resMovz.boundaryPorts, ['x1']);

  // UNALLOCATED ADD X0, X1, X2, shift=3 #0 (0x8bc20020)
  const addShift3 = packU32LE([0x8bc20020]);
  const resAdd = sliceIntraArm64(addShift3, 0x1000n, 'x0', 'backward');
  assert.equal(resAdd.edges.length, 0);
  assert.deepEqual(resAdd.boundaryPorts, ['x0']);

  // UNALLOCATED 32-bit AND W0, W1, W2, LSL #32 (0x0a028020)
  const and32Imm32 = packU32LE([0x0a028020]);
  const resAnd32 = sliceIntraArm64(and32Imm32, 0x1000n, 'x0', 'backward');
  assert.equal(resAnd32.edges.length, 0);
  assert.deepEqual(resAnd32.boundaryPorts, ['x0']);

  // Valid control: 32-bit MOVZ W0, #1, LSL #16 (0x52a00020) and 64-bit AND X0, X1, X2, LSL #32 (0x8a028020)
  const validMovz = packU32LE([0x91000420, 0x52a00020]);
  const resValidMovz = sliceIntraArm64(validMovz, 0x1000n, 'x0', 'backward');
  assert.deepEqual(resValidMovz.boundaryPorts, []);

  const validAnd64 = packU32LE([0x8a028020]);
  const resValidAnd64 = sliceIntraArm64(validAnd64, 0x1000n, 'x0', 'backward');
  assert.equal(resValidAnd64.edges.length, 2);
});
