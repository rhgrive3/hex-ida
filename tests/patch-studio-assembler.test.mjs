// Patch Studio — ARM64 patch assembler coverage, PatchSet enable/disable,
// patched-row display and patch files.
//
// Every vector below was produced by llvm-mc (-triple=aarch64 -mattr=+v8.3a
// -show-encoding). Pseudo-instruction expansions (mov of a constant that
// needs movz + movk) were checked word by word against llvm-mc as well.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assemble, PatchSet, patchedInstructionDisplay, patchWordTexts, patchSourceStatements, hexOf,
} from '../js/patch.js';
import { encodeBitmaskImmediate } from '../js/patch-arm64-asm.js';
import { buildPatchFile, serializePatchFile, parsePatchFile, formatPatchList } from '../js/patch-files.js';
import { patchQuickActions, buildPatchInput, planPatchPreview, editorSeedText, instructionKind } from '../js/ui/patch-studio-model.js';
import { setLang } from '../js/i18n.js';

const LLVM_VECTORS_AT_0x100000 = [
  // REG-SCALAR-FP. Clang 18 -cc1as -triple aarch64 -show-encoding.
  ["fmov s0, #1.0", "00 10 2e 1e"],
  ["fmov d31, #-1.5", "1f 10 7f 1e"],
  ["fmov s9, #0.0", "e9 03 27 1e"],
  ["fmov d8, #0.0", "e8 03 67 9e"],
  ["fmov d12, d21", "ac 42 60 1e"],
  ["fmov s4, s9", "24 41 20 1e"],
  ["fmov x12, d25", "2c 03 66 9e"],
  ["fmov d9, x15", "e9 01 67 9e"],
  ["fmov w19, s23", "f3 02 26 1e"],
  ["fmov s30, w29", "be 03 27 1e"],
  ["fadd s0, s1, s2", "20 28 22 1e"],
  ["fadd d18, d8, d0", "12 29 60 1e"],
  ["fmul s22, s27, s31", "76 0b 3f 1e"],
  ["fmul d7, d1, d15", "27 08 6f 1e"],
  ["fcmp d7, d22", "e0 20 76 1e"],
  ["fcmp s31, #0.0", "e8 23 20 1e"],
  ["fcmp d30, #0.0", "c8 23 60 1e"],
  ["scvtf s7, w18", "47 02 22 1e"],
  ["scvtf d9, x12", "89 01 62 9e"],
  ["scvtf s0, x0", "00 00 22 9e"],
  ["scvtf d31, w7", "ff 00 62 1e"],
  ["fcvtzs w4, s5", "a4 00 38 1e"],
  ["fcvtzs x30, d31", "fe 03 78 9e"],
  ["fcvtzs x0, s0", "00 00 38 9e"],
  ["fcvtzs w23, d9", "37 01 78 1e"],
  ["scvtf d3, w9, #8", "23 e1 42 1e"],
  ["fcvtzs x0, s2, #64", "40 00 18 9e"],
  ["scvtf s3, s9", "23 d9 21 5e"],
  ["fcvtzs d2, d4", "82 b8 e1 5e"],
  ["fcvtzs s2, s9, #32", "22 fd 20 5f"],
  ["scvtf d3, d9, #13", "23 e5 73 5f"],
  ["add x0, x1, #16", "20 40 00 91"],
  ["add w3, w4, #4095", "83 fc 3f 11"],
  ["add x0, sp, #0x10", "e0 43 00 91"],
  ["add sp, sp, #0x20", "ff 83 00 91"],
  ["sub sp, sp, #0x40", "ff 03 01 d1"],
  ["add x0, x1, #0x1000", "20 04 40 91"],
  ["add x0, x1, #1, lsl #12", "20 04 40 91"],
  ["add x0, x1, #-8", "20 20 00 d1"],
  ["sub x2, x3, #-8", "62 20 00 91"],
  ["adds x0, x1, #1", "20 04 00 b1"],
  ["subs w0, w1, #2", "20 08 00 71"],
  ["add x0, x1, x2", "20 00 02 8b"],
  ["add x0, x1, x2, lsl #3", "20 0c 02 8b"],
  ["sub w0, w1, w2, asr #4", "20 10 82 4b"],
  ["adds x5, x6, x7, lsr #1", "c5 04 47 ab"],
  ["subs x0, x1, x2", "20 00 02 eb"],
  ["add x0, sp, x1", "e0 63 21 8b"],
  ["add sp, sp, x1", "ff 63 21 8b"],
  ["add x0, x1, w2, uxtw", "20 40 22 8b"],
  ["add x0, x1, w2, sxtw #2", "20 c8 22 8b"],
  ["add w0, wsp, w1", "e0 43 21 0b"],
  ["sub x0, sp, x2, lsl #2", "e0 6b 22 cb"],
  ["cmp x0, #5", "1f 14 00 f1"],
  ["cmp w0, #0", "1f 00 00 71"],
  ["cmp x0, x1", "1f 00 01 eb"],
  ["cmp w2, w3, lsl #2", "5f 08 03 6b"],
  ["cmp sp, #16", "ff 43 00 f1"],
  ["cmp x0, #-1", "1f 04 00 b1"],
  ["cmn x1, #3", "3f 0c 00 b1"],
  ["cmn w1, w2", "3f 00 02 2b"],
  ["neg x0, x1", "e0 03 01 cb"],
  ["neg w0, w1, lsl #2", "e0 0b 01 4b"],
  ["negs x0, x1", "e0 03 01 eb"],
  ["and x0, x1, #0xff", "20 1c 40 92"],
  ["and w0, w1, #0xffff", "20 3c 00 12"],
  ["orr x0, x1, #1", "20 00 40 b2"],
  ["eor w0, w1, #0x80000000", "20 00 01 52"],
  ["ands x0, x1, #0xf0", "20 0c 7c f2"],
  ["tst x0, #1", "1f 00 40 f2"],
  ["tst w0, #0x10", "1f 00 1c 72"],
  ["tst x0, x1", "1f 00 01 ea"],
  ["and x0, x1, x2", "20 00 02 8a"],
  ["orr w0, w1, w2, lsl #3", "20 0c 02 2a"],
  ["eor x0, x1, x2, ror #8", "20 20 c2 ca"],
  ["bic x0, x1, x2", "20 00 22 8a"],
  ["orn w0, w1, w2", "20 00 22 2a"],
  ["eon x0, x1, x2", "20 00 22 ca"],
  ["bics w0, w1, w2", "20 00 22 6a"],
  ["mvn x0, x1", "e0 03 21 aa"],
  ["mvn w0, w1, lsl #1", "e0 07 21 2a"],
  ["and sp, x1, #0xf", "3f 0c 40 92"],
  ["lsl x0, x1, #3", "20 f0 7d d3"],
  ["lsl w0, w1, #31", "20 00 01 53"],
  ["lsr x0, x1, #63", "20 fc 7f d3"],
  ["asr w0, w1, #3", "20 7c 03 13"],
  ["ror x0, x1, #7", "20 1c c1 93"],
  ["lsl x0, x1, x2", "20 20 c2 9a"],
  ["lsr w0, w1, w2", "20 24 c2 1a"],
  ["asr x0, x1, x2", "20 28 c2 9a"],
  ["ror w0, w1, w2", "20 2c c2 1a"],
  ["uxtb w0, w1", "20 1c 00 53"],
  ["uxth w0, w1", "20 3c 00 53"],
  ["sxtb x0, w1", "20 1c 40 93"],
  ["sxtb w0, w1", "20 1c 00 13"],
  ["sxth x0, w1", "20 3c 40 93"],
  ["sxtw x0, w1", "20 7c 40 93"],
  ["ubfx x0, x1, #4, #8", "20 2c 44 d3"],
  ["sbfx w0, w1, #1, #3", "20 0c 01 13"],
  ["bfi x0, x1, #8, #4", "20 0c 78 b3"],
  ["bfxil w0, w1, #2, #5", "20 18 02 33"],
  ["ubfiz x0, x1, #3, #5", "20 10 7d d3"],
  ["sbfiz w0, w1, #2, #4", "20 0c 1e 13"],
  ["bfc x0, #4, #8", "e0 1f 7c b3"],
  ["csel x0, x1, x2, eq", "20 00 82 9a"],
  ["csel w0, w1, w2, lt", "20 b0 82 1a"],
  ["csinc x0, x1, x2, ne", "20 14 82 9a"],
  ["csinv w0, w1, w2, hi", "20 80 82 5a"],
  ["csneg x0, x1, x2, ge", "20 a4 82 da"],
  ["cset w0, eq", "e0 17 9f 1a"],
  ["cset x0, lo", "e0 27 9f 9a"],
  ["csetm w0, ne", "e0 03 9f 5a"],
  ["cinc x0, x1, eq", "20 14 81 9a"],
  ["cinv w0, w1, gt", "20 d0 81 5a"],
  ["cneg x0, x1, mi", "20 54 81 da"],
  ["ccmp x0, x1, #0, ne", "00 10 41 fa"],
  ["ccmp w0, #5, #4, eq", "04 08 45 7a"],
  ["ccmn x0, #1, #2, lt", "02 b8 41 ba"],
  ["mul x0, x1, x2", "20 7c 02 9b"],
  ["mul w0, w1, w2", "20 7c 02 1b"],
  ["madd x0, x1, x2, x3", "20 0c 02 9b"],
  ["msub w0, w1, w2, w3", "20 8c 02 1b"],
  ["mneg x0, x1, x2", "20 fc 02 9b"],
  ["smull x0, w1, w2", "20 7c 22 9b"],
  ["umull x0, w1, w2", "20 7c a2 9b"],
  ["smaddl x0, w1, w2, x3", "20 0c 22 9b"],
  ["umsubl x0, w1, w2, x3", "20 8c a2 9b"],
  ["smulh x0, x1, x2", "20 7c 42 9b"],
  ["umulh x0, x1, x2", "20 7c c2 9b"],
  ["sdiv x0, x1, x2", "20 0c c2 9a"],
  ["udiv w0, w1, w2", "20 08 c2 1a"],
  ["movk x0, #0x1234, lsl #16", "80 46 a2 f2"],
  ["movk w0, #0xffff", "e0 ff 9f 72"],
  ["movk x9, #1, lsl #48", "29 00 e0 f2"],
  ["br x16", "00 02 1f d6"],
  ["blr x8", "00 01 3f d6"],
  ["braaz x16", "1f 0a 1f d6"],
  ["blraaz x8", "1f 09 3f d6"],
  ["svc #0x80", "01 10 00 d4"],
  ["udf #0", "00 00 00 00"],
  ["hvc #1", "22 00 00 d4"],
  ["dmb ish", "bf 3b 03 d5"],
  ["dsb sy", "9f 3f 03 d5"],
  ["isb", "df 3f 03 d5"],
  ["yield", "3f 20 03 d5"],
  ["paciasp", "3f 23 03 d5"],
  ["pacibsp", "7f 23 03 d5"],
  ["autiasp", "bf 23 03 d5"],
  ["autibsp", "ff 23 03 d5"],
  ["retaa", "ff 0b 5f d6"],
  ["retab", "ff 0f 5f d6"],
  ["xpaclri", "ff 20 03 d5"],
  ["ldr x0, [sp, #8]", "e0 07 40 f9"],
  ["ldr x0, [x1]", "20 00 40 f9"],
  ["ldr w0, [x1, #4]", "20 04 40 b9"],
  ["ldr x0, [x1, #32760]", "20 fc 7f f9"],
  ["ldr x0, [x1, #-8]", "20 80 5f f8"],
  ["ldr x0, [x1, #3]", "20 30 40 f8"],
  ["ldr x0, [x1, #8]!", "20 8c 40 f8"],
  ["ldr x0, [x1], #16", "20 04 41 f8"],
  ["ldr w0, [x1, #-4]!", "20 cc 5f b8"],
  ["str x0, [sp, #16]", "e0 0b 00 f9"],
  ["str w1, [x2]", "41 00 00 b9"],
  ["str x0, [sp, #-16]!", "e0 0f 1f f8"],
  ["str x0, [x1], #-8", "20 84 1f f8"],
  ["ldrb w0, [x1, #1]", "20 04 40 39"],
  ["strb w0, [x1, #4095]", "20 fc 3f 39"],
  ["ldrh w0, [x1, #2]", "20 04 40 79"],
  ["strh w0, [x1, #-2]", "20 e0 1f 78"],
  ["ldrsb x0, [x1]", "20 00 80 39"],
  ["ldrsb w0, [x1, #3]", "20 0c c0 39"],
  ["ldrsh x0, [x1, #4]", "20 08 80 79"],
  ["ldrsh w0, [x1]", "20 00 c0 79"],
  ["ldrsw x0, [x1, #8]", "20 08 80 b9"],
  ["ldr x0, [x1, x2]", "20 68 62 f8"],
  ["ldr x0, [x1, x2, lsl #3]", "20 78 62 f8"],
  ["ldr w0, [x1, w2, uxtw #2]", "20 58 62 b8"],
  ["ldr w0, [x1, w2, sxtw]", "20 c8 62 b8"],
  ["ldrb w0, [x1, x2]", "20 68 62 38"],
  ["str x0, [x1, x2, lsl #3]", "20 78 22 f8"],
  ["ldr s0, [x1, #4]", "20 04 40 bd"],
  ["ldr d0, [sp, #8]", "e0 07 40 fd"],
  ["ldr q0, [x1, #16]", "20 04 c0 3d"],
  ["str q0, [sp, #32]", "e0 0b 80 3d"],
  ["str d1, [x1]", "21 00 00 fd"],
  ["ldr b0, [x1]", "20 00 40 3d"],
  ["ldr h0, [x1, #2]", "20 04 40 7d"],
  ["ldur x0, [x1, #-8]", "20 80 5f f8"],
  ["ldur w0, [x1, #1]", "20 10 40 b8"],
  ["stur x0, [x29, #-16]", "a0 03 1f f8"],
  ["ldurb w0, [x1, #-1]", "20 f0 5f 38"],
  ["ldursw x0, [x1, #-4]", "20 c0 9f b8"],
  ["ldp x29, x30, [sp], #16", "fd 7b c1 a8"],
  ["ldp x0, x1, [x2, #16]", "40 04 41 a9"],
  ["stp x29, x30, [sp, #-16]!", "fd 7b bf a9"],
  ["stp w0, w1, [sp, #8]", "e0 07 01 29"],
  ["stp x19, x20, [sp, #-32]!", "f3 53 be a9"],
  ["ldp q0, q1, [x0, #32]", "00 04 41 ad"],
  ["ldp d8, d9, [sp, #16]", "e8 27 41 6d"],
  ["stp s0, s1, [x1]", "20 04 00 2d"],
  ["ldpsw x0, x1, [x2, #8]", "40 04 41 69"],
  ["mov x0, #0x12345678", "00 cf 8a d2 80 46 a2 f2"],
  ["mov w0, #0x12345678", "00 cf 8a 52 80 46 a2 72"],
  ["mov x0, #0xffffffff", "e0 7f 40 b2"],
  ["mov w0, #0xffff0000", "e0 ff bf 52"],
  ["mov x0, #0x10000", "20 00 a0 d2"],
  ["mov x0, #0xff00ff00ff00ff00", "e0 9f 08 b2"],
  ["mov x0, #-0x12345", "80 68 84 92 c0 ff bf f2"],
  ["mov x0, #0x123456789abcdef0", "00 de 9b d2 80 57 b3 f2 00 cf ca f2 80 46 e2 f2"],
  ["mov w0, #-2", "20 00 80 12"],
];

const hex = (r) => [...r.bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');

test('assembler matches llvm-mc for every extended instruction form', () => {
  assert.ok(LLVM_VECTORS_AT_0x100000.length >= 170);
  for (const [text, want] of LLVM_VECTORS_AT_0x100000) {
    const out = assemble(text, 0x100000n);
    assert.equal(out.error, undefined, `${text}: ${out.error}`);
    assert.equal(hex(out), want, text);
    assert.equal(out.lines.length, out.bytes.length / 4, `${text}: one display line per word`);
  }
});

test('pc-relative forms (adr / adrp / literal loads / symbols) match llvm-mc', () => {
  const pc = 0x100000n;
  const cases = [
    ['adr x0, 0x100010', '80 00 00 10'], ['adr x1, 0xfff00', '01 f8 ff 10'], ['adr x2, 0x100003', '02 00 00 70'],
    ['adrp x8, 0x105000', '28 00 00 b0'], ['adrp x8, 0x105abc', '28 00 00 b0'], ['adrp x0, 0xf000', '60 f8 ff f0'],
    ['ldr x0, 0x100020', '00 01 00 58'], ['ldr w1, 0xffffc', 'e1 ff ff 18'], ['ldrsw x2, 0x100100', '02 08 00 98'],
    ['ldr s0, 0x100008', '40 00 00 1c'], ['ldr d1, 0x100008', '41 00 00 5c'], ['ldr q2, 0x100010', '82 00 00 9c'],
  ];
  for (const [text, want] of cases) assert.equal(hex(assemble(text, pc)), want, text);
  const syms = { _Foo: 0x100400n, _objc_msgSend: 0x1ffffcn };
  const resolveSymbol = (name) => syms[name] ?? null;
  assert.equal(hex(assemble('bl _Foo', pc, { resolveSymbol })), '00 01 00 94');
  assert.equal(hex(assemble('b _Foo+0x10', pc, { resolveSymbol })), '04 01 00 14');
  assert.equal(assemble('bl _objc_msgSend', pc, { resolveSymbol }).lines[0], 'bl _objc_msgSend', 'symbol case is preserved');
  assert.ok(assemble('bl _Missing', pc, { resolveSymbol }).error, 'unknown symbols fail closed');
});

test('mov of any constant expands exactly like movz/movn/orr + movk', () => {
  const m = assemble('mov x0, #0x123456789abcdef0', 0n);
  assert.deepEqual(m.lines, ['movz x0, #0xdef0', 'movk x0, #0x9abc, lsl #16', 'movk x0, #0x5678, lsl #32', 'movk x0, #0x1234, lsl #48']);
  assert.equal(hex(m), '00 de 9b d2 80 57 b3 f2 00 cf ca f2 80 46 e2 f2');
  assert.deepEqual(assemble('mov x0, #-0x12345', 0n).lines, ['movn x0, #0x2344', 'movk x0, #0xfffe, lsl #16']);
  assert.deepEqual(assemble('mov w0, #0xff00ff00', 0n).lines, ['orr w0, wzr, #0xff00ff00']);
  // the historical small-range encodings are unchanged
  assert.equal(hex(assemble('mov x0, #1', 0n)), '20 00 80 d2');
  assert.equal(hex(assemble('mov x0, #-1', 0n)), '00 00 80 92');
  assert.ok(assemble('mov w0, #0x100000000', 0n).error, 'out-of-width constants fail closed');
  assert.ok(assemble('movz x0, #0x10000', 0n).error, 'movz keeps its strict 16-bit range');
});

test('invalid operands fail closed with a message instead of a guessed encoding', () => {
  for (const text of [
    'add x0, w1, #1', 'add xzr, x1, #1', 'add x0, x1, #0x1001', 'and x0, x1, #0', 'and x0, x1, #0x12345',
    'ldr x0, [x1, #0x8001]', 'ldr w0, [w1]', 'ldp x0, x1, [sp, #4]', 'stp x0, w1, [sp]', 'ldrb x0, [x1]',
    'cset w0, al', 'csel w0, w1, x2, eq', 'lsl x0, x1, #64', 'ubfx x0, x1, #60, #8', 'smull w0, w1, w2',
    'fmul d0, s1, d2', 'fadd q0, q1, q2', 'fmul d1, d2', 'fmul s0, s1, s2, lsl #1',
    'fcmp d0, #1.0', 'fcmp s0, d1', 'scvtf s1, sp', 'fcvtzs s1, d0', 'scvtf s1, w2, #33',
    'fcvtzs x1, d1, #0', 'fmov s1, #250.0', 'fmov s1, #1.1', 'fmov s0, x1', 'fmov s0, #-0.0',
    'br sp', 'svc #0x10000', 'dmb bogus', 'ldur x0, [x1, #300]', 'ldr x0, [x1, x2, lsl #2]', 'frobnicate x0',
  ]) {
    const out = assemble(text, 0n);
    assert.ok(out.error, `${text} must be rejected`);
    assert.equal(out.bytes, undefined, text);
  }
  const multi = assemble('nop\nadd x0, x1, #0x1001', 0n);
  assert.equal(multi.line, 1, 'multi-line errors report the failing statement');
  assert.ok(multi.errorEn);
});

test('statements split on ; and newlines, // comments are ignored', () => {
  assert.deepEqual(patchSourceStatements('mov w0, #1 // result\n ret ; nop'), ['mov w0, #1', 'ret', 'nop']);
  const out = assemble('mov w0, #1 // yes\nret', 0x1000n);
  assert.deepEqual(out.lines, ['mov w0, #1', 'ret']);
  assert.deepEqual(out.sources, [0, 1]);
});

test('bitmask immediate encoder rejects all-zero / all-one and round-trips llvm samples', () => {
  assert.equal(encodeBitmaskImmediate(0n, 64), null);
  assert.equal(encodeBitmaskImmediate(-1n, 64), null);
  assert.equal(encodeBitmaskImmediate(0xffffffffn, 32), null);
  assert.deepEqual(encodeBitmaskImmediate(0xffn, 64), { n: 1, immr: 0, imms: 7 });
  assert.deepEqual(encodeBitmaskImmediate(0x80000000n, 32), { n: 0, immr: 1, imms: 0 });
});

test('PatchSet parks and re-enables patches; export / emulation only see enabled ones', async () => {
  const ps = new PatchSet();
  ps.add(0n, [1, 2, 3, 4], [5, 6, 7, 8], { addr: 0x1000n, text: 'nop' });
  ps.add(8n, [1, 1, 1, 1], [9, 9, 9, 9], { addr: 0x1008n });
  assert.equal(ps.size, 2);
  const v0 = ps.version;
  assert.equal(ps.setEnabled(0n, false), true);
  assert.ok(ps.version > v0, 'mutations advance the version');
  assert.equal(ps.size, 1);
  assert.equal(ps.totalSize, 2);
  assert.equal(ps.isEnabled(0n), false);
  assert.deepEqual(ps.list().map((p) => p.offset), [8n]);
  assert.deepEqual(ps.listAll().map((p) => [p.offset, p.enabled]), [[0n, false], [8n, true]]);
  const file = new Blob([new Uint8Array([1, 2, 3, 4, 0, 0, 0, 0, 1, 1, 1, 1])]);
  const out = new Uint8Array(await (await ps.apply(file)).arrayBuffer());
  assert.deepEqual([...out], [1, 2, 3, 4, 0, 0, 0, 0, 9, 9, 9, 9], 'disabled patch is not exported');
  // an enabled patch now overlapping blocks re-enabling
  ps.add(2n, [3, 4], [0, 0], {});
  assert.throws(() => ps.setEnabled(0n, true), /overlaps/);
  ps.remove(2n);
  assert.equal(ps.setEnabled(0n, true), true);
  assert.equal(ps.size, 2);
  // re-staging at the same offset replaces a parked patch instead of duplicating it
  ps.setEnabled(0n, false);
  ps.add(0n, [1, 2, 3, 4], [4, 3, 2, 1], {});
  assert.equal(ps.totalSize, 2);
  ps.addDisabled(16n, [1], [2], { addr: 0x2000n });
  assert.equal(ps.anyAt(16n).after[0], 2);
  assert.equal(ps.at(16n), null);
  ps.clear();
  assert.equal(ps.totalSize, 0);
});

test('patched rows show the staged instruction, cached per PatchSet version', () => {
  const ps = new PatchSet();
  const built = assemble('mov x0, #0x12345678; ret', 0x1000n);
  ps.add(0x40n, new Uint8Array(12), built.bytes, { addr: 0x1000n, text: built.lines.join('; '), lines: built.lines });
  assert.deepEqual(patchedInstructionDisplay(ps, 0x1000n), { mn: 'movz', ops: 'x0, #0x5678', bytes: built.bytes.subarray(0, 4), first: true, offset: 0x40n });
  assert.equal(patchedInstructionDisplay(ps, 0x1008n).mn, 'ret');
  assert.equal(patchedInstructionDisplay(ps, 0x100cn), null);
  ps.setEnabled(0x40n, false);
  assert.equal(patchedInstructionDisplay(ps, 0x1000n), null, 'parked patches are not drawn as patched');
  // hex patches without text fall back to decoding, then to .inst
  const raw = new PatchSet();
  raw.add(0n, [0, 0, 0, 0, 0, 0, 0, 0], [0x1f, 0x20, 0x03, 0xd5, 0x78, 0x56, 0x34, 0x12], { addr: 0x2000n, text: '1F2003D5 78563412' });
  assert.deepEqual(patchWordTexts(raw.list()[0]), [{ mn: 'nop', ops: '' }, { mn: '.inst', ops: '0x12345678' }]);
});

test('patch files round-trip, validate strictly, and print an offset list', () => {
  const entries = [
    { offset: 0x4000n, addr: 0x100004000n, before: new Uint8Array([0, 0, 0x80, 0x52]), after: new Uint8Array([0x1f, 0x20, 0x03, 0xd5]), text: 'nop', enabled: true },
    { offset: 0x4010n, addr: 0x100004010n, before: new Uint8Array([1, 2, 3, 4]), after: new Uint8Array([5, 6, 7, 8]), text: null, source: 'x', enabled: false },
  ];
  const doc = buildPatchFile(entries, { fileName: 'App', fileSize: 0x8000, architecture: 'arm64' });
  assert.equal(doc.format, 'hex-patches');
  assert.equal(doc.patches[0].before, '00008052');
  const parsed = parsePatchFile(serializePatchFile(entries, { fileName: 'App' }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].offset, 0x4000n);
  assert.equal(parsed.entries[0].addr, 0x100004000n);
  assert.deepEqual([...parsed.entries[0].after], [0x1f, 0x20, 0x03, 0xd5]);
  assert.equal(parsed.entries[1].enabled, false);
  assert.equal(parsePatchFile('{').ok, false);
  assert.equal(parsePatchFile('{"format":"other"}').ok, false);
  assert.equal(parsePatchFile(JSON.stringify({ format: 'hex-patches', version: 1, patches: [{ offset: '0x1', before: '00', after: '0000' }] })).ok, false, 'length mismatch fails closed');
  assert.equal(parsePatchFile(JSON.stringify({ format: 'hex-patches', version: 1, patches: [{ offset: '-1', before: '00', after: '00' }] })).ok, false);
  assert.equal(parsePatchFile(JSON.stringify({ format: 'hex-patches', version: 2, patches: [] })).ok, false);
  const listing = formatPatchList(entries, { imageBase: 0x100000000n });
  assert.equal(listing, '0x4000  0x100004000  rva=0x4000  1F2003D5  // nop\n0x4010  0x100004010  rva=0x4010  05060708  (disabled)\n');
});

test('quick actions offer Never / Always / Invert for conditional branches and skip-call for calls', () => {
  setLang('en');
  try {
    const bcond = patchQuickActions({ mnemonic: 'b.eq', operands: '#0x1010' }, { addr: 0x1000n });
    assert.deepEqual(bcond.map((a) => a.id), ['invert', 'always', 'nop']);
    assert.equal(bcond[0].text, 'b.ne 0x1010');
    assert.equal(bcond[2].label, 'Never branch (nop)');
    assert.deepEqual(patchQuickActions({ mnemonic: 'cbz', operands: 'w0, #0x1010' }, {}).map((a) => a.text).slice(0, 2), ['cbnz w0, 0x1010', 'b 0x1010']);
    assert.equal(patchQuickActions({ mnemonic: 'tbnz', operands: 'x1, #35, #0x1008' }, {})[0].text, 'tbz x1, #35, 0x1008');
    const call = patchQuickActions({ mnemonic: 'bl', operands: '#0x2000' }, {});
    assert.deepEqual(call.map((a) => a.id), ['nop', 'ret0', 'ret1', 'retNeg1']);
    assert.equal(call[0].label, 'Skip this call (nop)');
    const start = patchQuickActions({ mnemonic: 'stp', operands: 'x29, x30, [sp, #-16]!' }, { availableBytes: 8, atFunctionStart: true });
    assert.deepEqual(start.map((a) => a.id), ['nop', 'always_true', 'always_false', 'always_neg1', 'always_void']);
    assert.equal(patchQuickActions({ mnemonic: 'mov', operands: 'w0, #0' }, {})[0].id, 'nop', 'nop is the first action for ordinary instructions');
    for (const a of [...bcond, ...call, ...start]) if (!a.hex) assert.equal(assemble(a.text, 0x1000n).error, undefined, a.text);
    assert.equal(instructionKind('retab'), 'return');
    assert.equal(patchQuickActions({ mnemonic: 'nop' }, { arch: 'x86_64', atFunctionStart: true })[0].text, '90');
  } finally {
    setLang('ja');
  }
});

test('editor model: live build, hex mode alignment, preview rows and warnings', () => {
  setLang('en');
  try {
    const asm = buildPatchInput('asm', 'mov w0, #1\nret', 0x1000n);
    assert.equal(asm.ok, true);
    assert.equal(asm.bytes.length, 8);
    const bad = buildPatchInput('asm', 'mov w0, #1\nadd x0, x1, #0x1001', 0x1000n);
    assert.equal(bad.ok, false);
    assert.equal(bad.line, 1);
    assert.match(bad.error, /^Instruction 2/);
    assert.equal(buildPatchInput('asm', '  ', 0x1000n).empty, true);
    assert.equal(buildPatchInput('hex', '1F 20 03', 0x1000n).ok, false);
    const h = buildPatchInput('hex', '1F2003D5 C0035FD6', 0x1000n);
    assert.deepEqual(h.lines, ['nop', 'ret']);
    const plan = planPatchPreview({
      addr: 0x1000n, bytes: asm.bytes, lines: asm.lines,
      originals: [{ mnemonic: 'pacibsp', operands: '' }, { mnemonic: 'stp', operands: 'x29, x30, [sp, #-16]!' }],
      availableBytes: 4,
    });
    assert.deepEqual(plan.rows.map((r) => [r.before, r.after, r.hex]), [['pacibsp', 'mov w0, #1', '20 00 80 52'], ['stp x29, x30, [sp, #-16]!', 'ret', 'C0 03 5F D6']]);
    const levels = plan.warnings.map((w) => w.level);
    assert.deepEqual(levels, ['info', 'danger', 'warn'], 'multi-word overwrite, past function end, PAC removal');
    assert.equal(editorSeedText({ mnemonic: 'b.eq', operands: '#0x10' }, null), 'b.eq #0x10');
    assert.equal(editorSeedText(null, { source: 'mov w0, #1 // keep', lines: ['mov w0, #1'] }), 'mov w0, #1 // keep');
    assert.equal(editorSeedText(null, { text: 'mov w0, #1; ret' }), 'mov w0, #1\nret');
    assert.equal(hexOf(h.bytes), '1F 20 03 D5 C0 03 5F D6');
  } finally {
    setLang('ja');
  }
});

test('syntax help: completions (common first), forms, hex detection and Japanese explanations', async () => {
  const { arm64SyntaxHelp } = await import('../js/patch-arm64-asm.js');
  const { looksLikeHexInput, explainPatchLine } = await import('../js/ui/patch-studio-model.js');
  assert.deepEqual(arm64SyntaxHelp('cs').completions.slice(0, 2), ['cset', 'csel']);
  assert.deepEqual(arm64SyntaxHelp('ad').completions, ['add', 'adrp', 'adr', 'adds']);
  assert.equal(arm64SyntaxHelp('ldr x0').forms[0][0], 'ldr Xt, [Xn, #8]');
  assert.equal(arm64SyntaxHelp('b.e').forms.length, 1);
  assert.deepEqual(arm64SyntaxHelp('mov x0, #1 // c').completions, []);
  assert.equal(looksLikeHexInput('1F2003D5'), true);
  assert.equal(looksLikeHexInput('1f 20 03 d5'), true);
  assert.equal(looksLikeHexInput('0x1F,0x20,0x03,0xD5'), true);
  assert.equal(looksLikeHexInput('bead'), false);
  assert.equal(looksLikeHexInput('add'), false);
  setLang('ja');
  assert.match(explainPatchLine('cset w0, eq'), /等しいとき/);
  assert.equal(explainPatchLine('.inst 0x1'), '');
});
