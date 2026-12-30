/*
 * REG-PATCH-HAZARDS / REG-PATCH-RANGE: an edit that breaks the code around it.
 *
 * Failing input: battlecats 0x10000BAC8. `mov w1, #999999` at 0x10000BB04 also
 * replaced the `add sp, sp, #0x10` after it, and one-tap nop on the first line
 * removed `sub sp, sp, #0x10`. Both were staged without a warning.
 * The function below has the same shape. Words are from llvm-mc 18.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assemble } from '../js/patch.js';
import { SymbolIndex } from '../js/symbols.js';
import { editedFunction, instructionWords, loadPatchContext, patchHazards, stackStateAt, startsFunction } from '../js/ui/patch-hazards.js';
import { buildPatchInput, planPatchPreview } from '../js/ui/patch-studio-model.js';
import { valueProducer } from '../js/ui/value-producer.js';

const START = 0x10000bac8n;
const code = (lines, at = START) => {
  const built = assemble(lines.join('\n'), at);
  assert.equal(built.error, undefined);
  return built.bytes;
};
// A leaf that adds to a value and hands it on with a tail call.
const LEAF = ['sub sp, sp, #0x10', 'mov x8, #0', 'str wzr, [sp, #0xc]', 'cmp x8, #4', 'b.ne 0x10000bad4',
  'ldr w8, [sp, #0xc]', 'add w1, w8, w1', 'add sp, sp, #0x10', 'b 0x10000b8bc'];
const at = (index, start = START) => start + BigInt(index * 4);
const context = (lines, start = START) => ({ start, end: at(lines.length, start), words: instructionWords(code(lines, start)) });
const check = (lines, index, text) => {
  const input = buildPatchInput('asm', text, at(index));
  assert.ok(input.ok, text);
  return patchHazards({ addr: at(index), bytes: input.bytes, context: context(lines), statements: input.statements, lost: lines.slice(index) });
};
const dangers = (lines, index, text) => check(lines, index, text).filter((h) => h.level === 'danger').map((h) => h.code);

test('ordinary value edits raise nothing', () => {
  for (const text of ['add w1, w8, #5', 'mov w1, #100', 'nop', 'sub w1, w8, w1', 'add w1, w8, w1, lsl #1']) assert.deepEqual(check(LEAF, 6, text), [], text);
  assert.deepEqual(check(LEAF, 0, 'mov w0, #1; ret'), []);
  assert.deepEqual(check(LEAF, 0, 'mov x0, #999999; ret'), [], 'the rest of the function is not reached');
  assert.deepEqual(check(LEAF, 0, 'ret'), []);
  assert.deepEqual(check(LEAF, 4, 'nop'), []);
  assert.deepEqual(check(LEAF, 4, 'b 0x10000bad4'), []);
});

test('a constant that grows over the next instruction names what is lost', () => {
  assert.deepEqual(dangers(LEAF, 6, 'mov w1, #999999'), ['expanded', 'stack']);
  const [first] = check(LEAF, 6, 'mov w1, #999999');
  assert.match(first.text, /add sp, sp, #0x10/);
  assert.match(first.text, /#983040, #1048576/);
  assert.deepEqual(check(LEAF, 1, 'mov x8, #0; str wzr, [sp, #0xc]'), []);
});

test('the stack pointer and the way out are protected', () => {
  assert.deepEqual(dangers(LEAF, 0, 'nop'), ['stack']);
  assert.deepEqual(dangers(LEAF, 0, 'sub sp, sp, #0x20'), ['stack']);
  assert.deepEqual(dangers(LEAF, 7, 'nop'), ['stack']);
  assert.deepEqual(dangers(LEAF, 8, 'nop'), ['falls-through']);
  assert.deepEqual(dangers(LEAF, 8, 'bl 0x10000b8bc'), ['falls-through', 'return-address']);
  assert.deepEqual(dangers(LEAF, 8, 'b 0x10000b000'), []);
  assert.deepEqual(dangers(LEAF, 8, 'ret'), []);
  assert.deepEqual(dangers(LEAF, 5, 'mov w0, #1; ret'), ['leaves-frame']);
  assert.deepEqual(dangers(LEAF, 5, 'add sp, sp, #0x10; ret'), []);
  assert.deepEqual(dangers(LEAF, 5, 'bl 0x10000b8bc'), ['return-address']);
  assert.deepEqual(dangers(LEAF, 8, 'mov w0, #1; ret'), ['past-end']);
  assert.deepEqual(dangers(LEAF, 2, 'nop; nop'), ['jumped-into']);
});

test('a saved return address allows a call, and a pair is one stack move', () => {
  const FRAME = ['stp x29, x30, [sp, #-0x20]!', 'mov x29, sp', 'cbz x0, 0x10000badc', 'ldr w0, [x0]', 'nop', 'ldp x29, x30, [sp], #0x20', 'ret'];
  assert.deepEqual(dangers(FRAME, 4, 'bl 0x10000b8bc'), []);
  assert.deepEqual(dangers(FRAME, 5, 'nop'), ['stack']);
  assert.deepEqual(dangers(FRAME, 6, 'nop'), ['falls-through']);
  const words = context(FRAME).words;
  assert.deepEqual(stackStateAt(words, 4), { depth: 0x20, saved: true });
  assert.deepEqual(stackStateAt(words, 6), { depth: 0, saved: false });
});

test('half of a mov + movk constant is not the typed value', () => {
  const PAIR = ['mov w1, #0x423f', 'movk w1, #0xf, lsl #16', 'str w1, [x0]', 'ret'];
  assert.deepEqual(dangers(PAIR, 0, 'mov w1, #5'), ['half-constant']);
  assert.deepEqual(dangers(PAIR, 0, 'mov w1, #5; nop'), []);
  assert.deepEqual(dangers(PAIR, 0, 'mov w1, #70001'), ['expanded']);
});

// PR #10261, comment 5094964307: `mov w1, #0xff00ff` is one `orr w1, wzr, #imm`.
// The movk that stays behind it makes the value 0xf00ff, and nothing said so.
test('a constant that assembles to orr is checked against the movk after it', () => {
  const PAIR = ['mov w1, #0x423f', 'movk w1, #0xf, lsl #16', 'str w1, [x0]', 'ret'];
  assert.equal(instructionWords(code(['mov w1, #0xff00ff']))[0], 0x32009fe1, 'orr w1, wzr, #0xff00ff');
  assert.deepEqual(dangers(PAIR, 0, 'mov w1, #0xff00ff'), ['half-constant']);
  assert.deepEqual(dangers(['mov w1, #0xff00ff', ...PAIR.slice(1)], 0, 'mov w1, #5'), ['half-constant']);
  assert.deepEqual(check(PAIR, 0, 'mov w2, #0xff00ff'), []);
  assert.deepEqual(check(PAIR, 0, 'orr w1, w2, #0xff00ff'), [], 'not a constant');
});

// PR #10261, comment 5094964296: a save or reload of x30 that does not move sp
// could be removed without a question. Most frames above 0x200 bytes and many
// small ones look like this.
test('the saved return address of a frame is protected', () => {
  const FRAME = ['sub sp, sp, #0x20', 'stp x29, x30, [sp, #0x10]', 'cbz x0, 0x10000bae0', 'bl 0x10000b8bc', 'nop', 'nop',
    'ldp x29, x30, [sp, #0x10]', 'add sp, sp, #0x20', 'ret'];
  assert.deepEqual(dangers(FRAME, 1, 'nop'), ['return-address']);
  assert.deepEqual(dangers(FRAME, 1, 'stp x29, x30, [sp]'), ['return-address'], 'another place than the reload');
  assert.deepEqual(dangers(FRAME, 6, 'nop'), ['return-address']);
  assert.deepEqual(dangers(FRAME, 6, 'ldp x29, x30, [sp]'), ['return-address']);
  assert.deepEqual(dangers(FRAME, 4, 'add sp, sp, #0x20; ret'), ['return-address'], 'leaves after a call without the reload');
  const SINGLE = ['sub sp, sp, #0x10', 'str x30, [sp, #8]', 'bl 0x10000b8bc', 'ldr x30, [sp, #8]', 'add sp, sp, #0x10', 'ret'];
  assert.deepEqual(dangers(SINGLE, 1, 'nop'), ['return-address']);
  assert.deepEqual(dangers(SINGLE, 3, 'nop'), ['return-address']);
  // Without a known function the replaced bytes are enough.
  assert.deepEqual(patchHazards({ addr: START, bytes: code(['nop']), original: code(['str x30, [sp, #8]']) }).map((h) => h.code), ['return-address']);
  // The same places are kept, x30 was not overwritten yet, or another way out reloads it.
  assert.deepEqual(dangers(FRAME, 1, 'str x30, [sp, #0x18]'), ['frame-pointer'], 'x30 is kept, x29 is not');
  assert.deepEqual(dangers(SINGLE.with(1, 'stp x29, x30, [sp]'), 1, 'str x30, [sp, #8]'), []);
  assert.deepEqual(dangers(FRAME, 2, 'add sp, sp, #0x20; ret'), []);
  assert.deepEqual(dangers([...FRAME.slice(0, 6), 'ldp x29, x30, [sp, #0x10]', 'add sp, sp, #0x20', 'ret', 'ldp x29, x30, [sp, #0x10]', 'add sp, sp, #0x20', 'ret'], 6, 'b 0x10000baec'), []);
  for (const index of [3, 4, 5]) assert.deepEqual(dangers(FRAME, index, 'mov w0, #1'), [], String(index));
});

// PR #10261, comments 5095447880, 5095447887 and 5095447883: looking only at the
// edited lines missed three ways to return with the wrong x30.
test('every path out of the function returns to its caller', () => {
  const SINGLE = ['sub sp, sp, #0x10', 'str x30, [sp, #8]', 'bl 0x10000b8bc', 'ldr x30, [sp, #8]', 'add sp, sp, #0x10', 'ret'];
  assert.deepEqual(dangers(SINGLE, 3, 'b 0x10000bad8'), ['return-address'], 'a branch past the reload');
  assert.deepEqual(dangers(SINGLE, 1, 'b 0x10000bad0'), ['return-address'], 'a branch past the save');
  assert.deepEqual(dangers(SINGLE, 2, 'b 0x10000bad4'), []);

  const JOIN = ['sub sp, sp, #0x10', 'str x30, [sp, #8]', 'cbnz x0, 0x10000bad8', 'b 0x10000badc', 'bl 0x10000b8bc', 'nop', 'nop',
    'ldr x30, [sp, #8]', 'add sp, sp, #0x10', 'ret'];
  assert.deepEqual(dangers(JOIN, 5, 'add sp, sp, #0x10; ret'), ['return-address'], 'only one of the two paths made a call');
  assert.deepEqual(dangers(JOIN.with(2, 'cbz x0, 0x10000bad8'), 5, 'add sp, sp, #0x10; ret'), ['return-address']);
  assert.deepEqual(dangers(JOIN.with(4, 'nop'), 5, 'add sp, sp, #0x10; ret'), [], 'neither path made one');

  const PAIR = ['sub sp, sp, #0x20', 'stp x29, x30, [sp, #0x10]', 'bl 0x10000b8bc', 'nop', 'nop', 'nop',
    'ldp x29, x30, [sp, #0x10]', 'add sp, sp, #0x20', 'ret'];
  assert.deepEqual(dangers(PAIR, 3, 'ldr x30, [sp, #0x10]; add sp, sp, #0x20; ret'), ['return-address'], 'that is where x29 was saved');
  assert.deepEqual(dangers(PAIR, 3, 'ldr x30, [sp, #0x18]; add sp, sp, #0x20; ret'), []);
  assert.deepEqual(dangers(PAIR, 3, 'ldp x29, x30, [sp, #0x10]; add sp, sp, #0x20; ret'), []);
  assert.deepEqual(dangers(PAIR, 3, 'add sp, sp, #0x10; ldp x29, x30, [sp], #0x10; ret'), [], 'the same place after sp moved');
});

test('the return address is followed through jump tables, loops and frame pointers', () => {
  // The cases behind br are reached only by it, and so is the way out.
  const TABLE = ['stp x29, x30, [sp, #-0x10]!', 'mov x29, sp', 'bl 0x10000b8bc', 'br x8', 'nop', 'b 0x10000bae4', 'nop',
    'ldp x29, x30, [sp], #0x10', 'ret'];
  assert.deepEqual(dangers(TABLE, 6, 'ret'), ['return-address']);
  assert.deepEqual(dangers(TABLE, 7, 'ldp x29, x20, [sp], #0x10'), ['return-address']);
  assert.deepEqual(dangers(TABLE, 0, 'stp x29, x20, [sp, #-0x10]!'), ['return-address']);
  assert.deepEqual(dangers(TABLE, 4, 'mov w0, #1'), []);
  // A tail call through a register needs x30 as well.
  const TAIL = ['str x30, [sp, #-0x10]!', 'bl 0x10000b8bc', 'ldr x30, [sp], #0x10', 'br x1'];
  assert.deepEqual(dangers(TAIL, 2, 'ldr x20, [sp], #0x10'), ['return-address']);
  const LOOP = ['str x30, [sp, #-0x10]!', 'bl 0x10000b8bc', 'cbnz w0, 0x10000bacc', 'ldr x30, [sp], #0x10', 'ret'];
  assert.deepEqual(dangers(LOOP, 2, 'nop'), []);
  assert.deepEqual(dangers(LOOP, 2, 'cbnz w0, 0x10000bad8'), ['return-address'], 'the new target is behind the reload');
  // sp is put back from x29 after an allocation of unknown size.
  const ALLOCA = ['stp x29, x30, [sp, #-0x10]!', 'mov x29, sp', 'mov x9, sp', 'sub x9, x9, x0', 'mov sp, x9', 'bl 0x10000b8bc',
    'mov sp, x29', 'ldp x29, x30, [sp], #0x10', 'ret'];
  assert.deepEqual(dangers(ALLOCA, 5, 'nop'), []);
  assert.deepEqual(dangers(ALLOCA, 7, 'ldp x29, x20, [sp], #0x10'), ['return-address']);
});

test('code behind an exception, x29, and a store over the saved place', () => {
  // battlecats, function at file offset 0x4d68: the only way out is in a handler.
  const THROWS = ['stp x20, x19, [sp, #-0x20]!', 'stp x29, x30, [sp, #0x10]', 'add x29, sp, #0x10', 'bl 0x10000b8bc', 'brk #1',
    'bl 0x10000b8bc', 'ldp x29, x30, [sp, #0x10]', 'ldp x20, x19, [sp], #0x20', 'ret'];
  assert.deepEqual(dangers(THROWS, 1, 'nop'), ['return-address']);
  assert.deepEqual(dangers(THROWS, 6, 'nop'), ['return-address']);
  assert.deepEqual(dangers(THROWS, 5, 'nop'), []);
  // battlecats 0xfd8c: the ret behind the removed branch is not used any more.
  const EARLY = ['cbz x0, 0x10000bae0', 'stp x29, x30, [sp, #-0x10]!', 'mov x29, sp', 'bl 0x10000b8bc', 'ldp x29, x30, [sp], #0x10', 'ret', 'ret'];
  assert.deepEqual(dangers(EARLY, 0, 'nop'), []);
  // battlecats 0x7c04: no call on this path, so only x29 is lost.
  const QUIET = ['stp x20, x19, [sp, #-0x20]!', 'stp x29, x30, [sp, #0x10]', 'add x29, sp, #0x10', 'cbz x0, 0x10000bae0', 'bl 0x10000b8bc', 'nop',
    'ldp x29, x30, [sp, #0x10]', 'ldp x20, x19, [sp], #0x20', 'ret'];
  assert.deepEqual(dangers(QUIET.with(4, 'nop'), 6, 'nop'), ['frame-pointer']);
  assert.deepEqual(dangers(QUIET, 2, 'nop'), []);
  // Objective-C code marks calls with `mov x29, x29`, which restores nothing.
  assert.deepEqual(dangers(QUIET.with(4, 'nop').with(5, 'mov x29, x29'), 6, 'nop'), ['frame-pointer']);
  assert.deepEqual(dangers(QUIET.with(3, 'mov x29, x29').with(4, 'nop'), 6, 'nop'), ['frame-pointer']);
  // YWP, file offset 0x1abbb94: the listed start is inside a function, so the save is not here.
  const PART = ['bl 0x10000b8bc', 'ldr x0, [sp, #8]', 'ldp x29, x30, [sp, #0x60]', 'add sp, sp, #0x70', 'ret'];
  assert.deepEqual(dangers(PART, 2, 'nop'), ['return-address']);
  assert.deepEqual(dangers(PART, 2, 'ldp x29, x30, [sp, #0x50]'), ['return-address']);
  assert.deepEqual(dangers(PART, 1, 'mov x0, #1'), []);
  assert.deepEqual(dangers(PART, 0, 'nop'), []);
  const LOCAL = ['sub sp, sp, #0x30', 'stp x29, x30, [sp, #0x20]', 'str w0, [sp, #0x1c]', 'bl 0x10000b8bc', 'ldp x29, x30, [sp, #0x20]', 'add sp, sp, #0x30', 'ret'];
  assert.deepEqual(dangers(LOCAL, 2, 'str w0, [sp, #0x28]'), ['return-address']);
  assert.deepEqual(dangers(LOCAL, 2, 'str w0, [sp, #0x2c]'), ['return-address']);
  assert.deepEqual(dangers(LOCAL, 2, 'str q0, [sp, #0x20]'), ['return-address']);
  assert.deepEqual(dangers(LOCAL, 2, 'str x0, [sp, #0x20]'), ['frame-pointer'], 'the place of x29');
  assert.deepEqual(dangers(LOCAL, 2, 'stp x0, x1, [sp, #0x10]'), []);
  assert.deepEqual(dangers(LOCAL, 2, 'str x0, [sp, #0x18]'), []);
  assert.deepEqual(dangers(LOCAL, 2, 'ldr w0, [sp, #0x28]'), []);
});

test('a movk that repeats the typed value changes nothing', () => {
  const PAIR = ['mov w1, #0x423f', 'movk w1, #0xf, lsl #16', 'str w1, [x0]', 'ret'];
  assert.equal(instructionWords(code(['mov w1, #0xf0000'])).length, 1);
  assert.deepEqual(check(PAIR, 0, 'mov w1, #0xf0000'), []);
  assert.deepEqual(dangers(PAIR, 0, 'mov w1, #0xe0000'), ['half-constant']);
  // PR #10261, comment 5095492131: the movk after the repeating one counts too.
  const THREE = ['mov x1, #0x1234', 'movk x1, #0xf, lsl #16', 'movk x1, #1, lsl #32', 'ret'];
  assert.deepEqual(dangers(THREE, 0, 'mov x1, #0xf0000'), ['half-constant'], 'the value becomes 0x1000f0000');
  assert.match(check(THREE, 0, 'mov x1, #0xf0000')[0].text, /#0x1, lsl #32/, 'names the movk that changes it');
  assert.deepEqual(check(THREE, 0, 'mov w1, #0xf0000'), [], 'w1 holds what was typed');
  assert.deepEqual(check(THREE.with(2, 'movk x2, #1, lsl #32'), 0, 'mov x1, #0xf0000'), []);
  // Review of 41c0edc75: a movk of the W register clears the upper half.
  assert.deepEqual(dangers(['mov x1, #0x1234', 'movk w1, #0, lsl #16', 'ret'], 0, 'mov x1, #0x100000000'), ['half-constant']);
});

// PR #10261, comment 5095492126: any value moved into x30 counted as a reload.
test('a value moved into x30 has to be the return address', () => {
  const SINGLE = ['sub sp, sp, #0x10', 'str x30, [sp, #8]', 'bl 0x10000b8bc', 'ldr x30, [sp, #8]', 'add sp, sp, #0x10', 'ret'];
  assert.deepEqual(dangers(SINGLE, 3, 'mov x30, x0'), ['return-address']);
  assert.deepEqual(dangers(SINGLE, 3, 'ldr x30, [x0]'), ['return-address']);
  assert.deepEqual(dangers(SINGLE, 3, 'mov x30, #0'), ['return-address']);
  assert.deepEqual(dangers(SINGLE, 3, 'ldr w30, [sp, #8]'), ['return-address']);
  // YWP, function at file offset 0x188bb18: Swift keeps x30 in x1 around an outlined call.
  const OUTLINED = ['sub sp, sp, #0x20', 'stp x29, x30, [sp, #0x10]', 'bl 0x10000b8bc', 'ldp x29, x30, [sp, #0x10]', 'mov x1, x30', 'bl 0x10000b8bc',
    'mov x30, x1', 'add sp, sp, #0x20', 'b 0x10000b8bc'];
  assert.deepEqual(dangers(OUTLINED, 3, 'nop'), ['return-address']);
  assert.deepEqual(dangers(OUTLINED, 4, 'nop'), ['return-address']);
  assert.deepEqual(dangers(OUTLINED, 6, 'nop'), ['return-address']);
  assert.deepEqual(dangers(OUTLINED, 6, 'mov x30, x2'), ['return-address']);
  assert.deepEqual(dangers(OUTLINED, 5, 'mov x1, #5'), ['return-address'], 'the copy is overwritten');
  assert.deepEqual(dangers(OUTLINED, 5, 'mov x2, x1'), []);
  assert.deepEqual(dangers(OUTLINED, 2, 'nop'), []);
});

test('without a known function only the edit itself is judged', () => {
  const original = code(['add sp, sp, #0x10'], START);
  const hazards = patchHazards({ addr: START, bytes: code(['nop']), original });
  assert.deepEqual(hazards.map((h) => h.code), ['stack']);
  assert.deepEqual(patchHazards({ addr: START, bytes: code(['nop']) }), []);
});

test('the preview shows the hazards to both editors', () => {
  const plan = planPatchPreview({ addr: at(7), bytes: code(['nop']), lines: ['nop'], originals: [{ mnemonic: 'add', operands: 'sp, sp, #0x10' }], context: context(LEAF) });
  assert.deepEqual(plan.warnings.map((w) => w.level), ['danger']);
});

test('the function is found without a declared end', async () => {
  const next = START + 0x40n;
  const symbols = new SymbolIndex({ funcs: new BigUint64Array([START, next]) });
  assert.equal(symbols.functionAt(at(6)), null, 'the condition this guards');
  assert.deepEqual(editedFunction(symbols, at(6)), { start: START, end: next });
  assert.equal(startsFunction(symbols, START), true);
  assert.equal(startsFunction(symbols, at(6)), false);
  assert.equal(startsFunction(null, at(6)), true, 'no function table: nothing to compare with');
  const file = new Uint8Array(0x40);
  file.set(code(LEAF));
  const staged = [{ addr: at(6), offset: 24n, after: code(['nop']) }, { addr: START, offset: 0n, after: code(['nop']) }];
  const app = { symbols, patches: { list: () => staged }, store: { get: () => [] }, backend: { readAt: async () => ({ found: true, bytes: file }) } };
  const loaded = await loadPatchContext(app, at(6));
  assert.equal(loaded.words[0], 0xd503201f, 'other staged edits count');
  assert.equal(loaded.words[6], instructionWords(code(LEAF))[6], 'the edit being replaced does not');
});

test('the instruction that calculates a stored value', () => {
  const words = (lines) => instructionWords(code(lines));
  assert.equal(valueProducer(words(LEAF), 8, 1), 6);
  assert.equal(valueProducer(words(['ldr w8, [x0, #8]', 'add w8, w8, #1', 'str w8, [x0, #8]', 'ret']), 2), 1);
  assert.equal(valueProducer(words(['add w9, w8, w1', 'mov w1, w9', 'mov x0, x20', 'bl 0x10000b8bc']), 3, 1), 0);
  assert.equal(valueProducer(words(['mov w1, #0x423f', 'movk w1, #0xf, lsl #16', 'str w1, [x0]']), 2), 0);
  assert.equal(valueProducer(words(['fadd s0, s1, s0', 'fcmp s0, s2', 'str s0, [x0]']), 2), 0);
  // A parameter, a load, a call result and a joining path are not calculated here.
  assert.equal(valueProducer(words(['nop', 'str w1, [x0]']), 1), -1);
  assert.equal(valueProducer(words(['ldr w1, [x2]', 'str w1, [x0]']), 1), -1);
  assert.equal(valueProducer(words(['add w1, w1, #1', 'bl 0x10000b8bc', 'str w1, [x0]']), 2), -1);
  assert.equal(valueProducer(words(['cbz x0, 0x10000bad0', 'add w1, w1, #1', 'str w1, [x0]', 'ret']), 2), -1);
});
