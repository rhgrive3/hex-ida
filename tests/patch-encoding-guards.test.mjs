/*
 * REG-PATCH-UNPREDICTABLE: words and refusals checked against llvm-mc 18
 * (-triple=aarch64 -mattr=+v8.5a), not against the assembler's own output.
 *
 * Failing input: `clrex` became 0xD503305F, which is not CLREX, and forms the
 * architecture calls UNPREDICTABLE (`ldp x0, x0, [x3]`) were staged as bytes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assemble, hexOf } from '../js/patch.js';

const hex = (text) => {
  const built = assemble(text, 0x100000000n);
  return built.error ? null : hexOf(built.bytes).replaceAll(' ', '').toLowerCase();
};

test('clrex is the word the architecture defines', () => {
  assert.equal(hex('clrex'), '5f3f03d5');
});

test('forms with an unpredictable result are refused in both languages', () => {
  for (const [text, reason] of [
    ['ldp x0, x0, [x3]', /x0.*twice/], ['ldp w5, w5, [sp, #8]', /twice/], ['ldp q0, q0, [x1]', /twice/],
    ['ldpsw x1, x1, [x2]', /twice/], ['str w30, [x30], #12', /writeback/], ['ldr x1, [x1, #8]!', /writeback/],
    ['ldrh w1, [x1], #3', /writeback/], ['ldrsw x1, [x1], #64', /writeback/],
    ['stp w1, w17, [x1], #16', /writeback/], ['stp x17, x1, [x1, #16]!', /writeback/], ['ldp x0, x1, [x0], #16', /writeback/],
  ]) {
    const built = assemble(text, 0x100000000n);
    assert.ok(built.error, text);
    assert.match(built.errorEn, reason, text);
    assert.match(built.error, /CPU 次第/, text);
    assert.equal(built.bytes, undefined, text);
  }
});

test('the neighbouring valid forms still assemble', () => {
  for (const [text, word] of [
    ['ldp x0, x1, [x0]', '000440a9'], ['stp x0, x0, [x1]', '200000a9'], ['ldr x1, [x1, #8]', '210440f9'],
    ['str q1, [x1], #16', '2104813c'], ['str xzr, [sp, #-16]!', 'ff0f1ff8'], ['stp xzr, xzr, [sp, #-16]!', 'ff7fbfa9'],
    ['ldp x29, x30, [sp], #16', 'fd7bc1a8'],
  ]) assert.equal(hex(text), word, text);
});

test('a constant that needs several instructions loads exactly that constant', () => {
  const load = (text) => {
    const { bytes } = assemble(text, 0n);
    const view = new DataView(bytes.buffer);
    let value = 0n;
    for (let at = 0; at < bytes.length; at += 4) {
      const w = view.getUint32(at, true);
      const shift = BigInt((w >>> 21) & 3) * 16n, imm = BigInt((w >>> 5) & 0xffff) << shift;
      const kind = (w >>> 23) & 0xff, mask = w >>> 31 ? (1n << 64n) - 1n : (1n << 32n) - 1n;
      if ((kind & 0xff) === 0xa5) value = imm;                                  // movz
      else if ((kind & 0xff) === 0x25) value = ~imm & mask;                     // movn
      else if ((kind & 0xff) === 0xe5) value = (value & ~(0xffffn << shift)) | imm; // movk
      else return null;
    }
    return value;
  };
  for (const n of [65536n, 70001n, 999999n, 0x12345678n, 0x7ffe1234n]) {
    assert.equal(load(`mov w1, #${n}`), n, String(n));
    assert.equal(load(`mov x1, #${n}`), n, String(n));
  }
  assert.equal(load('mov x3, #0x123456789abcdef1'), 0x123456789abcdef1n);
  assert.equal(load('mov w3, #-1000000'), BigInt.asUintN(32, -1000000n));
});
