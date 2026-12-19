import assert from 'node:assert/strict';
import test from 'node:test';

import { parseOperands } from '../../js/arm64.js';
import { ARM64_ARCHITECTURE } from '../../js/targets/architecture/index.js';

const BASE_ADDRESS = 0x2000n;
let seq = 0;

function bytes32(word) {
  const value = Number(word) >>> 0;
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24);
}

function lift(mnemonic, operands, extra = {}) {
  const instructionId = `arm64-encoding-word-coherence-${++seq}`;
  return ARM64_ARCHITECTURE.liftExact({
    instructionId,
    address: BASE_ADDRESS,
    mnemonic,
    operands,
    ops: parseOperands(operands),
    mode: 'a64',
    origin: { instructionIds: [instructionId] },
    ...extra,
  });
}

function liftWithWord(word, mnemonic, operands, extra = {}) {
  return lift(mnemonic, operands, {
    word: word >>> 0,
    rawBytes: bytes32(word),
    ...extra,
  });
}

test('contradictory RET word paired with ADD decode fails closed as partial', () => {
  const res = liftWithWord(0xd65f03c0, 'add', 'x0, x1, x2');
  assert.equal(res?.completeness, 'partial');
  assert.equal(res?.unknownEffects?.reason, 'arm64-instruction-word-decode-mismatch');
  assert.equal(res?.operations.length, 0);
});

test('cross-family and opcode contradictions fail closed without false exact', () => {
  const contradictions = [
    ['RET word vs ADD', 0xd65f03c0, 'add', 'x0, x1, x2'],
    ['B word vs MOV', 0x14000001, 'mov', 'x0, x1'],
    ['LDR word vs STR', 0xf9400020, 'str', 'x0, [x1]'],
    ['STR word vs LDR', 0xf9000020, 'ldr', 'x0, [x1]'],
    ['CMP imm word vs FCMP', 0x7100003f, 'fcmp', 'd0, d1'],
    ['FCMP word vs CMP', 0x1e612000, 'cmp', 'w1, #0'],
    ['FCMP word vs ADD GP', 0x1e612000, 'add', 'x0, x1, x2'],
    ['B.EQ word vs B.NE', 0x54000060, 'b.ne', '#0x200c'],
    ['NOP word vs ADD', 0xd503201f, 'add', 'x0, x1, x2'],
    ['ADD word vs SUB', 0x8b020020, 'sub', 'x0, x1, x2'],
    ['ADD word vs RET', 0x8b020020, 'ret', ''],
    ['LDP word vs STP', 0xa94007e0, 'stp', 'x0, x1, [sp]'],
    ['STP word vs LDP', 0xa90007e0, 'ldp', 'x0, x1, [sp]'],
    ['Unallocated word vs ADD', 0x02000000, 'add', 'x0, x1, x2'],
  ];

  for (const [label, word, mnemonic, operands] of contradictions) {
    const res = liftWithWord(word, mnemonic, operands);
    assert.equal(res?.completeness, 'partial', `${label}: expected partial, got ${res?.completeness}`);
    assert.equal(res?.unknownEffects?.reason, 'arm64-instruction-word-decode-mismatch', label);
    const substantiveOps = (res?.operations ?? []).filter((op) => {
      if (op?.kind === 'register-write' && op?.register?.registerId === 'pstate.btype') return false;
      if (op?.kind === 'register-read' && op?.register?.registerId === 'sys:spsel') return false;
      return true;
    });
    assert.equal(substantiveOps.length, 0, `${label}: partial result must not emit substantive operations`);
  }
});

test('malformed or mutually contradictory word/rawBytes evidence fails closed', () => {
  const badEvidenceCases = [
    ['word vs rawBytes mismatch', { word: 0x8b020020, rawBytes: bytes32(0xd65f03c0) }],
    ['short rawBytes', { rawBytes: Uint8Array.of(0x20, 0x00, 0x02) }],
    ['long rawBytes', { rawBytes: Uint8Array.of(0x20, 0x00, 0x02, 0x8b, 0x00) }],
    ['negative word', { word: -1 }],
    ['out-of-range word', { word: 0x1_0000_0000 }],
    ['non-numeric word', { word: '0x8b020020' }],
  ];

  for (const [label, extra] of badEvidenceCases) {
    const res = lift('add', 'x0, x1, x2', extra);
    assert.equal(res?.completeness, 'partial', `${label}: expected partial`);
    assert.equal(res?.unknownEffects?.reason, 'arm64-instruction-word-evidence-invalid', label);
  }
});

test('matching instruction words and canonical ARM64 aliases remain exact', () => {
  const coherentCases = [
    ['ADD x0, x1, x2', 0x8b020020, 'add', 'x0, x1, x2'],
    ['RET', 0xd65f03c0, 'ret', ''],
    ['RET x30', 0xd65f03c0, 'ret', 'x30'],
    ['CMP w1, #0', 0x7100003f, 'cmp', 'w1, #0'],
    ['SUBS wzr, w1, #0', 0x7100003f, 'subs', 'wzr, w1, #0'],
    ['CMN x0, x1', 0xab01001f, 'cmn', 'x0, x1'],
    ['ADDS xzr, x0, x1', 0xab01001f, 'adds', 'xzr, x0, x1'],
    ['TST x0, x1', 0xea01001f, 'tst', 'x0, x1'],
    ['ANDS xzr, x0, x1', 0xea01001f, 'ands', 'xzr, x0, x1'],
    ['MOV x0, x1 (ORR alias)', 0xaa0103e0, 'mov', 'x0, x1'],
    ['ORR x0, xzr, x1', 0xaa0103e0, 'orr', 'x0, xzr, x1'],
    ['MOV sp, x0 (ADD imm alias)', 0x9100001f, 'mov', 'sp, x0'],
    ['ADD sp, x0, #0', 0x9100001f, 'add', 'sp, x0, #0'],
    ['MOV w0, #1 (MOVZ alias)', 0x52800020, 'mov', 'w0, #1'],
    ['MOVZ w0, #1', 0x52800020, 'movz', 'w0, #1'],
    ['NEG x0, x1 (SUB alias)', 0xcb0103e0, 'neg', 'x0, x1'],
    ['SUB x0, xzr, x1', 0xcb0103e0, 'sub', 'x0, xzr, x1'],
    ['MVN x0, x1 (ORN alias)', 0xaa2103e0, 'mvn', 'x0, x1'],
    ['ORN x0, xzr, x1', 0xaa2103e0, 'orn', 'x0, xzr, x1'],
    ['MUL x0, x1, x2 (MADD alias)', 0x9b027c20, 'mul', 'x0, x1, x2'],
    ['MADD x0, x1, x2, xzr', 0x9b027c20, 'madd', 'x0, x1, x2, xzr'],
    ['CSET x0, eq (CSINC alias)', 0x9a9f17e0, 'cset', 'x0, eq'],
    ['CSINC x0, xzr, xzr, ne', 0x9a9f17e0, 'csinc', 'x0, xzr, xzr, ne'],
    ['B.HS #0x200c', 0x54000062, 'b.hs', '#0x200c'],
    ['B.CS #0x200c', 0x54000062, 'b.cs', '#0x200c'],
    ['B.LO #0x200c', 0x54000063, 'b.lo', '#0x200c'],
    ['B.CC #0x200c', 0x54000063, 'b.cc', '#0x200c'],
    ['LSL x0, x1, #1 (UBFM alias)', 0xd37ff820, 'lsl', 'x0, x1, #1'],
    ['UBFM x0, x1, #63, #62', 0xd37ff820, 'ubfm', 'x0, x1, #63, #62'],
    ['FCMP d0, d1', 0x1e612000, 'fcmp', 'd0, d1', 'exact-with-intrinsic'],
    ['LDR x0, [x1]', 0xf9400020, 'ldr', 'x0, [x1]'],
    ['STR x0, [x1]', 0xf9000020, 'str', 'x0, [x1]'],
    ['NOP', 0xd503201f, 'nop', ''],
  ];

  for (const [label, word, mnemonic, operands, expected = 'exact'] of coherentCases) {
    const res = liftWithWord(word, mnemonic, operands);
    assert.equal(res?.completeness, expected, `${label}: expected ${expected}, got ${res?.completeness} (${res?.unknownEffects?.reason ?? ''})`);
  }
});

test('synthetic records without word or rawBytes preserve exact lifting', () => {
  const add = lift('add', 'x0, x1, x2');
  const ret = lift('ret', '');
  assert.equal(add?.completeness, 'exact');
  assert.equal(ret?.completeness, 'exact');
  assert.equal(ret?.controlEffect?.kind, 'return');
});
