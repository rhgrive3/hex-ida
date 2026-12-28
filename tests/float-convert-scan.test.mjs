import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCountdowns, collectStateKeys } from '../js/analysis/state-key-wasm.js';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { FILLER, Program, STATE, helper, inlineKey, op } from './helpers/state-key-program.mjs';

/* Instructions whose destination is easy to misread. Both scanners
 * (state_key_scan.cpp, member_scan.cpp) decode them on their own, so every
 * case runs through both. */

const scvtf = (d, n) => (0x1e220000 | n << 5 | d) >>> 0, ucvtf = (d, n) => (0x1e230000 | n << 5 | d) >>> 0;
const fmovToS = (d, n) => (0x1e270000 | n << 5 | d) >>> 0, fcvtzs = (d, n) => (0x1e380000 | n << 5 | d) >>> 0;
const fadd = (d, n, m) => (0x1e202800 | m << 16 | n << 5 | d) >>> 0;
const fcmpe0 = n => (0x1e202018 | n << 5) >>> 0, fcmp = (n, m) => (0x1e202000 | m << 16 | n << 5) >>> 0;
const fccmp = (n, m, flags) => (0x1e200400 | m << 16 | n << 5 | flags) >>> 0;
const fmov = (d, n) => (0x1e204000 | n << 5 | d) >>> 0, backNe = words => (0x54000001 | (-words & 0x7ffff) << 5) >>> 0;
const mrs = d => (0xd53bd040 | d) >>> 0;                              // tpidr_el0
const addw = (d, n, m) => (0x0b000000 | m << 16 | n << 5 | d) >>> 0;
const ldadd = (s, t, n) => (0xb8200000 | s << 16 | n << 5 | t) >>> 0, swp = (s, t, n) => (0xb8208000 | s << 16 | n << 5 | t) >>> 0;
const ldclr = (s, t, n) => (0xb8201000 | s << 16 | n << 5 | t) >>> 0, cas = (s, t, n) => (0x88a07c00 | s << 16 | n << 5 | t) >>> 0;
const subSpX = m => (0xcb2063ff | m << 16) >>> 0;                      // sub sp, sp, xM
const ADD = 1, CONSTANT = 4, OTHER = 8;

const program = build => { const p = new Program(); helper(p); build(p); return p.build(); };
/** The writes that member_scan sees in one function: [offset, how] */
async function writes(...code) {
  const index = await collectFieldLabels(program(p => p.fn('f', code, op.ret)));
  assert.ok(index);
  return Array.from({ length:index.writes.count }, (_, i) => {
    const { view } = index.writes, at = i * 32;
    return [Number(view.getBigUint64(at, true)), view.getUint8(at + 29) & 15];
  });
}
/** Which functions are recognized as a shared or private countdown. */
async function countdowns(build) {
  const input = program(build);
  return (await collectCountdowns(input)).rows.map(row => input.name(row.addr));
}
/** How each function uses the saved field at 0x100. */
async function uses(build) {
  const input = program(p => build(p.saver('save', FILLER)));
  const { items } = await collectStateKeys(input);
  return Object.fromEntries((items.find(i => i.key === 'alpha')?.uses ?? []).filter(u => !u.serializer).map(u => [input.name(u.addr), u]));
}

test('REG-FLOAT-CONVERT: a conversion to a vector register does not replace a general one', async () => {
  for (const convert of [scvtf, ucvtf, fmovToS]) {
    assert.deepEqual(await writes(op.ldrw(8, 0, 0x30), addw(8, 8, 1), convert(0, 8), op.strw(8, 0, 0x30)), [[0x30, ADD]]);
    const used = await uses(p => p.fn('earn', op.adrp(8, STATE), op.ldrw(9, 8, 0x100), op.addw(9, 9, 1), convert(8, 9), op.strw(9, 8, 0x100), op.ret));
    assert.equal(used.earn.updates, true);
  }
});

test('REG-FLOAT-CONVERT: a value changed in floating point is still an update', async () => {
  assert.deepEqual(await writes(op.ldrw(8, 0, 0x30), scvtf(1, 8), fadd(1, 1, 0), fcvtzs(8, 1), op.strw(8, 0, 0x30)), [[0x30, ADD]]);
  // The old value of S1 is gone.
  assert.deepEqual((await writes(op.ldrs(1, 0, 0x40), fadd(1, 1, 0), scvtf(1, 2), op.strs(1, 0, 0x40))).filter(([, how]) => how), []);
  const tick = (...replace) => p => p.fn('tick', op.adrp(8, STATE), op.ldrs(1, 8, 0x200), op.fsub(1, 1, 0), replace, op.strs(1, 8, 0x200), op.fcmp0(1), op.ret);
  assert.deepEqual(await countdowns(tick()), ['tick']);
  for (const convert of [scvtf, ucvtf, fmovToS]) assert.deepEqual(await countdowns(tick(convert(1, 9))), []);
  // Converting to a general register leaves S0, the elapsed time, alone.
  assert.deepEqual(await countdowns(p => p.fn('tick', op.adrp(8, STATE), op.ldrs(1, 8, 0x200), fcvtzs(0, 1), op.fsub(1, 1, 0), op.strs(1, 8, 0x200), op.fcmp0(1), op.ret)), ['tick']);
});

test('REG-COUNTDOWN-COMPARE: both compares with zero end a countdown, and neither writes a register', async () => {
  // S8 and S9 are written once, so they keep their values at the loop head.
  const loop = compare => p => p.fn('tick', op.adrp(19, STATE), op.ldrs(8, 19, 0x200), fmov(9, 0), compare,
    op.fsub(1, 8, 9), op.strs(1, 19, 0x200), op.fcmp0(1), backNe(3), op.ret);
  for (const compare of [op.nop, op.fcmp0(8), fcmpe0(8), fcmp(8, 9), fccmp(8, 9, 8)]) assert.deepEqual(await countdowns(loop(compare)), ['tick']);
  const end = compare => p => p.fn('tick', op.adrp(8, STATE), op.ldrs(1, 8, 0x200), op.fsub(1, 1, 0), op.strs(1, 8, 0x200), compare, op.ret);
  assert.deepEqual(await countdowns(end(op.fcmp0(1))), ['tick']);
  assert.deepEqual(await countdowns(end(fcmpe0(1))), ['tick']);
  assert.deepEqual(await countdowns(end(fcmp(1, 2))), [], 'compared with another value');
  // FCCMP with flags 1 is no write of S1 either.
  assert.deepEqual(await writes(op.ldrs(1, 0, 0x40), fadd(1, 1, 0), fccmp(2, 3, 1), op.strs(1, 0, 0x40)), [[0x40, ADD]]);
  assert.deepEqual(await writes(op.ldrs(8, 0, 0x40), fadd(8, 8, 0), op.fcmp0(2), op.strs(8, 0, 0x40)), [[0x40, ADD]]);
});

test('REG-SYSTEM-READ: reading a system register replaces the general one', async () => {
  assert.deepEqual(await writes(op.mov(8, 0), mrs(8), op.ldrw(9, 8, 0x30), addw(9, 9, 1), op.strw(9, 8, 0x30)), []);
  const used = await uses(p => p.fn('other', op.adrp(8, STATE), mrs(8), op.ldrw(9, 8, 0x100), op.addw(9, 9, 1), op.strw(9, 8, 0x100), op.ret)
    .bump('earn', 0x100));
  assert.deepEqual(Object.keys(used), ['earn']);
});

test('REG-ATOMIC-EXCHANGE: only an atomic addition adds', async () => {
  const at = op.add(9, 0, 0x30), how = async (...code) => (await writes(at, code)).map(([, h]) => h);
  assert.deepEqual(await how(ldadd(1, 8, 9)), [ADD]);
  assert.deepEqual(await how(op.movw(1, 1), ldadd(1, 8, 9)), [CONSTANT]);
  assert.deepEqual(await how(ldclr(1, 8, 9)), [OTHER]);
  assert.deepEqual((await how(swp(1, 8, 9))).filter(Boolean), []);
  assert.deepEqual(await how(op.movw(1, 1), swp(1, 8, 9)), [], 'storing a constant');
  assert.deepEqual((await how(cas(2, 1, 9))).filter(Boolean), []);
  // value = load; value + n; compare and swap
  assert.deepEqual(await how(op.ldrw(8, 9, 0), addw(10, 8, 1), cas(8, 10, 9)), [ADD]);
  const field = [op.adrp(8, STATE), op.add(8, 8, 0x100)];
  const used = await uses(p => p.fn('add', field, ldadd(1, 9, 8), op.ret).fn('reset', field, op.movw(1, 0), swp(1, 9, 8), op.ret));
  assert.equal(used.add.points, 56);
  assert.equal(used.reset.points, 18);
});

test('REG-STACK-MOVE: a key built before the stack moved is not at the same place after it', async () => {
  const pairs = move => p => p.fn('store', op.subSp(0x40), FILLER.map(([key, offset]) => [
    p.field(offset), inlineKey(key).slice(0, -1), move, op.add(0, 31, 0x10), op.bl('helper')]), op.addSp(0x40), op.ret).bump('earn', ...FILLER.map(([, offset]) => offset));
  const keys = async move => (await collectStateKeys(program(pairs(move)))).items.length;
  assert.equal(await keys(op.nop), FILLER.length);
  assert.equal(await keys(subSpX(12)), 0);
  assert.equal(await keys((0x927ae800 | 12 << 5 | 31) >>> 0), 0, 'and sp, x12, #-64');
});

test('REG-INT-COMPARE: a conditional integer compare writes flags, not a register', async () => {
  const cmp = (n, imm) => (0x7100001f | imm << 10 | n << 5) >>> 0;
  const ccmp = (n, imm, flags) => (0x7a400800 | imm << 16 | n << 5 | flags) >>> 0;         // CCMP Wn, #imm, #flags, EQ
  const ccmn = (n, m, flags) => (0x3a400000 | m << 16 | n << 5 | flags) >>> 0;             // CCMN Wn, Wm, #flags, EQ
  for (const compare of [ccmp(1, 3, 0), ccmn(1, 3, 0), ccmp(1, 3, 8), ccmn(1, 3, 8)]) {
    // #0 is no write of X0, the object; #8 none of X8, the value.
    assert.deepEqual(await writes(op.ldrw(8, 0, 0x30), cmp(3, 5), compare, addw(8, 8, 2), op.strw(8, 0, 0x30)), [[0x30, ADD]]);
    const used = await uses(p => p.fn('earn', op.adrp(0, STATE), op.ldrw(8, 0, 0x100), cmp(1, 5), compare, op.addw(8, 8, 1), op.strw(8, 0, 0x100), op.ret));
    assert.equal(used.earn?.updates, true);
  }
});

test('REG-INDEXED-BASE: an address moved by a register is another place', async () => {
  const ld1 = post => post ? 0x4cc97800 : 0x4c407800;                                      // ld1 {v0.4s}, [x0], x9 | [x0]
  const code = post => [ld1(post), op.ldrw(8, 0, 0x30), addw(8, 8, 1), op.strw(8, 0, 0x30)];
  assert.deepEqual(await writes(code(false)), [[0x30, ADD]]);
  assert.deepEqual(await writes(code(true)), []);
  const used = post => uses(p => p.fn('earn', op.adrp(0, STATE), ld1(post), op.ldrw(8, 0, 0x100), op.addw(8, 8, 1), op.strw(8, 0, 0x100), op.ret));
  assert.equal((await used(false)).earn?.updates, true);
  assert.equal((await used(true)).earn, undefined);
});

test('REG-FLOAT-RESTORE: an early exit does not erase a value kept in a saved float register', async () => {
  const restore = 0xfd4003e8, b = words => (0x14000000 | words & 0x03ffffff) >>> 0;         // ldr d8, [sp]
  // S8 is loaded once, the early exit restores the caller's, and a loop head uses it.
  const loop = exit => [op.ldrs(8, 0, 0x30), op.mov(19, 0), op.cbz(1, 3), exit, op.ret,
    fadd(1, 8, 0), op.strs(1, 19, 0x30), backNe(2), op.ret];
  for (const exit of [op.nop, restore]) assert.deepEqual(await writes(loop(exit)), [[0x30, ADD]], `${exit}`);
  const tick = exit => p => p.fn('tick', op.adrp(19, STATE), op.ldrs(8, 19, 0x200), op.cbz(1, 3), exit, b(4),
    op.fsub(1, 8, 0), op.strs(1, 19, 0x200), op.fcmp0(1), op.ret);
  for (const exit of [op.nop, restore]) assert.deepEqual(await countdowns(tick(exit)), ['tick'], `${exit}`);
});

test('REG-ATOMIC-EXCHANGE: a pair exchange stores the registers it is given', async () => {
  const casp = (s, t, n, x) => (0x08207c00 | (x ? 0x40000000 : 0) | s << 16 | n << 5 | t) >>> 0;
  assert.deepEqual(await writes(casp(2, 4, 0, false)), [[0, 0], [4, 0]]);
  assert.deepEqual(await writes(casp(2, 4, 0, true)), []);
});

test('REG-FLOAT-CONVERT: an integer converted inside a vector register is still followed', async () => {
  const scvtfS = (d, n) => (0x5e21d800 | n << 5 | d) >>> 0, ucvtfS = (d, n) => (0x7e21d800 | n << 5 | d) >>> 0;
  for (const convert of [scvtfS, ucvtfS]) {
    assert.deepEqual(await writes(op.ldrs(1, 0, 0x30), convert(1, 1), fadd(1, 1, 0), fcvtzs(8, 1), op.strw(8, 0, 0x30)), [[0x30, ADD]]);
  }
});

test('REG-STACK-MOVE: a base spilled before the stack moved is not read back after it', async () => {
  const used = (...move) => uses(p => p.fn('set', op.subSp(0x40), op.adrp(8, STATE), op.str(8, 31, 8), move, op.ldr(0, 31, 8), op.strw(1, 0, 0x100), op.ret));
  assert.equal((await used()).set?.writes, true);
  assert.equal((await used(subSpX(9))).set, undefined);
});

test('REG-STATE-KEY-PARTIAL: more forward branches than the table are reported by both scanners', async () => {
  // Each branch has a target of its own behind the last one.
  const wide = n => p => p.fn('wide', Array.from({ length:n }, () => op.cbz(1, n)), new Array(n).fill(op.nop), op.ret);
  for (const [n, complete] of [[48, true], [49, false]]) {
    assert.equal((await collectFieldLabels(program(wide(n)))).complete, complete, `labels ${n}`);
    assert.equal((await collectStateKeys(program(p => wide(n)(p.saver('save', FILLER))))).complete, complete, `keys ${n}`);
  }
});
