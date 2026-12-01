import assert from 'node:assert/strict';
import test from 'node:test';
import '../js/words.js';

const W = globalThis.Words;

test('issue #9485: Rm-qualified PAC branches and calls are classified correctly', () => {
  // ARM64e Unconditional branch (register) with PAC (Z=1, op2=11111, A=1):
  //   BLRAA Xn, Xm: 1101011 1 001 11111 000010 Rn Rm (0xd73f0800 | (Rn<<5) | Rm)
  //   BLRAB Xn, Xm: 1101011 1 001 11111 000011 Rn Rm (0xd73f0c00 | (Rn<<5) | Rm)
  //   BRAA  Xn, Xm: 1101011 1 000 11111 000010 Rn Rm (0xd71f0800 | (Rn<<5) | Rm)
  //   BRAB  Xn, Xm: 1101011 1 000 11111 000011 Rn Rm (0xd71f0c00 | (Rn<<5) | Rm)

  // BLRAA X16, X0 (Rn=16, Rm=0) -> 0xd73f0a00
  const blraa_x16_x0 = 0xd73f0a00;
  assert.equal(W.isIndirectCall(blraa_x16_x0), true, 'BLRAA with Rm=0 should be indirect call');
  assert.equal(W.KIND_NAME[W.classifyWord(blraa_x16_x0)], 'INDCALL');

  // BLRAB X16, X1 (Rn=16, Rm=1) -> 0xd73f0e01
  const blrab_x16_x1 = 0xd73f0e01;
  assert.equal(W.isIndirectCall(blrab_x16_x1), true, 'BLRAB with Rm=1 should be indirect call');
  assert.equal(W.KIND_NAME[W.classifyWord(blrab_x16_x1)], 'INDCALL');

  // BRAA X16, X0 (Rn=16, Rm=0) -> 0xd71f0a00
  const braa_x16_x0 = 0xd71f0a00;
  assert.equal(W.isBr(braa_x16_x0), true, 'BRAA with Rm=0 should be branch');
  assert.equal(W.KIND_NAME[W.classifyWord(braa_x16_x0)], 'BRANCH');

  // BRAB X16, X2 (Rn=16, Rm=2) -> 0xd71f0e02
  const brab_x16_x2 = 0xd71f0e02;
  assert.equal(W.isBr(brab_x16_x2), true, 'BRAB with Rm=2 should be branch');
  assert.equal(W.KIND_NAME[W.classifyWord(brab_x16_x2)], 'BRANCH');
});
