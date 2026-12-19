import assert from 'node:assert/strict';
import { callArgumentIndices } from '../js/decompiler/call-prototypes.js';

for (const [arity, expected] of [
  [0, []],
  [3, [0, 1, 2]],
  [8, [0, 1, 2, 3, 4, 5, 6, 7]],
]) assert.deepEqual(callArgumentIndices({ override: { arity } }), expected);

for (const arity of [-1, 9, 1.5, NaN, Infinity, '3', true, [3], { valueOf() { return 3; } }]) {
  assert.equal(callArgumentIndices({ override: { arity } }), null, `malformed arity must not become exact: ${String(arity)}`);
}

assert.deepEqual(
  callArgumentIndices({ override: { arity: '3' }, modelCall: { api: { args: [{}, {}] } } }),
  [0, 1],
  'malformed recovered arity must fall through to existing fixed API evidence',
);
assert.deepEqual(callArgumentIndices({ override: { arity: [3] }, name: 'memcpy' }), [0, 1, 2]);
assert.deepEqual(callArgumentIndices({ name: 'malloc' }), [0]);

// A larger source signature may have stack arguments, but these indexes
// describe only X0..X7. A nine-argument hint is not proof of exactly eight.
const regs = [0, 1, 2, 3, 4, 5, 6, 7];
assert.deepEqual(callArgumentIndices({ defaultCallArgs: 8 }), regs);
assert.equal(callArgumentIndices({ defaultCallArgs: 9 }), null);
assert.deepEqual(callArgumentIndices({ override: { arity: 9 }, name: 'puts' }), [0]);
assert.deepEqual(callArgumentIndices({
  override: { arity: 9 }, modelCall: { api: { args: [{}, {}] } },
}), [0, 1]);
assert.equal(callArgumentIndices({ modelCall: { args: regs } }), null, 'live registers are not arity evidence');

console.log('issue-3811 regression: PASS');
