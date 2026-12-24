// REG-AUDIT-CALL-CONSERVATION: the audit invariant itself, on small texts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCallConservation, callKey, countCalls, executableText } from '../scripts/call-conservation.mjs';

const A = 0x1000n;
const run = (calls, rawText, finalText) => auditCallConservation({ calls, rawText, finalText });

test('a message missing from the shown text is a display loss, with its counts', () => {
  const calls = [{ target: A, symbol: '_objc_msgSend$setSdkPackage:' }, { target: A, symbol: '_objc_msgSend$setSdkPackage:' }];
  const raw = 'x0_8 = [x20 setSdkPackage:x19];\nx0_9 = [x21 setSdkPackage:x19];';
  assert.deepEqual(run(calls, raw, '[v5 setSdkPackage:v2];').lostInDisplay,
    [{ key: 'setSdkPackage', kind: 'selector', asm: 2, raw: 2, final: 1 }]);
  assert.deepEqual(run(calls, raw, '[v5 setSdkPackage:v2];\n[v6 setSdkPackage:v2];').lostInDisplay, []);
});

test('a call that the decompiler text never had is not blamed on the display', () => {
  const r = run([{ target: 0x10184A124n }], 'return a1;', 'return a1;');
  assert.deepEqual(r.lostInDisplay, []);
  assert.deepEqual(r.lostBeforeDisplay, [{ key: 'sub_10184A124', kind: 'function', asm: 1, raw: 0, final: 0 }]);
});

test('prototypes, signatures, comments and strings are not calls', () => {
  const raw = 'uint64 sub_1000 (__HEX_ANY_ARGS);\nextern uint64 sub_1000(uint64);\nuint64 sub_1000(uint64 a1)\n{\n/* sub_1000() */\nx = f("sub_1000()"); // sub_1000()\n}';
  assert.equal(countCalls(executableText(raw), { kind: 'function', key: 'sub_1000' }), 0);
  assert.equal(countCalls(executableText('if (sub_1000(a1))\n{\nreturn sub_1000(1);\n}'), { kind: 'function', key: 'sub_1000' }), 2);
  assert.equal(countCalls('sub_1003b8f58(a1);', { kind: 'function', key: 'sub_1003B8F58' }), 1);
  assert.equal(countCalls('sub_10001(a1);', { kind: 'function', key: 'sub_1000' }), 0);
});

test('operator delete counts in every spelling, apart from operator delete[]', () => {
  const key = callKey(A, '__ZdlPv');
  assert.equal(countCalls('operator delete(p);\n_ZdlPv(p);\noperator_delete(p);\noperator delete[](p);', key), 3);
});

test('only the documented folds are excused', () => {
  for (const s of ['_objc_retain_x20', '_objc_release', '_swift_release', '_swift_errorRelease', '___stack_chk_fail']) assert.equal(callKey(A, s).kind, 'folded', s);
  for (const s of ['_malloc', '_objc_alloc', '_objc_setProperty', '_objc_autoreleasePoolPush', '_objc_retainBlock', '_swift_retain_n', '_swift_allocObject', '_abort']) assert.equal(callKey(A, s).kind, 'function', s);
  const r = run([{ target: A, symbol: '_abort' }, { target: A, symbol: '_objc_release' }], 'abort();\nobjc_release(x);', '');
  assert.equal(r.folded, 1);
  assert.equal(r.lostInDisplay.length, 1);
});

// REG-UNSHOWN-LANDING-PAD: sub_100495F90 of bainary-test. The engine ends its
// text at `ret`; the pad behind it releases a shared_ptr and resumes.
test('clean-up code with calls that the output leaves out is counted', async () => {
  const { unshownEntryBlocks } = await import('../js/decompile.js');
  const insn = (row, extra = {}) => ({ row, address: 0x1000n + BigInt(row * 4), ...extra });
  const instructions = [
    insn(0), insn(1, { isReturn: true }),
    insn(2), insn(3, { isBranch: true, isConditional: true, branchTarget: 0x1014n }),
    insn(4, { isCall: true }), insn(5), insn(6, { isCall: true }),
  ];
  const basicBlocks = [[0, 1], [2, 3], [4], [5, 6]].map((rows) => ({ rows, startRow: rows[0] }));
  const shown = (...rows) => rows.map((row) => ({ source: { addresses: [0x1000n + BigInt(row * 4)] } }));
  assert.equal(unshownEntryBlocks({ instructions, basicBlocks }, shown(0, 1)), 1);
  assert.equal(unshownEntryBlocks({ instructions, basicBlocks }, shown(0, 1, 2, 4, 6)), 0, 'shown code is not reported');
  const resumeOnly = instructions.map((item) => (item.row === 4 ? insn(4) : item));
  assert.equal(unshownEntryBlocks({ instructions: resumeOnly, basicBlocks }, shown(0, 1)), 0, 'a pad that only resumes is not reported');
});
