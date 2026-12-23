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
