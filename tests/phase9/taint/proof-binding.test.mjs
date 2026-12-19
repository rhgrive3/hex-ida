import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDeobfuscationCandidate, isAdoptableCandidate, expr as E } from '../../../js/symbolic/index.js';
import { identity } from './fixtures.mjs';
// #10091, Stage 1 job 155805917488: under parallel load a scheduling
// delay exhausted the 120 ms live budget before the scope assertions.
// Use bounded deterministic evaluation for binding. The delayed-clock
// regression below exercises the live rejection path on the same input.
const request = (before, after, extra = {}) => ({ candidateId: 'scoped', beforeValueId: 'before', afterValueId: 'after',
  before, after, identity, deterministic: true, memoryObservables: [], effectObservables: [], ...extra });

test('a valid conditional proof cannot be consumed as unconditional equivalence', async () => {
  const x = E.createFreshSymbol(E.bvSort(3), 'conditional-input'), zero = E.createBv(3, 0n);
  const condition = E.createCompare('eq', x, zero), preconditions = [condition];
  const result = await verifyDeobfuscationCandidate(request(x, zero, { preconditions }));
  assert.equal(result.eligible, true, result.reason);
  assert.equal(isAdoptableCandidate(result), false);
  assert.equal(isAdoptableCandidate(result, { preconditions: [condition] }), true);
  assert.equal(isAdoptableCandidate(result, { preconditions: [E.createCompare('eq', x, E.createBv(3, 1n))] }), false);
  assert.equal(E.evaluateExpr(x, { [x.symbolId]: 1n }).value, 1n); // Independent refutation without the condition.
  preconditions.length = 0;
  assert.equal(isAdoptableCandidate(result, { preconditions }), false);
  assert.equal(isAdoptableCandidate(result, { preconditions: [condition] }), true);
});

test('#10091 scheduler delay cannot change proof scope, and live deadlines reject the same request', async () => {
  const x = E.createFreshSymbol(E.bvSort(3), 'delayed-input'), zero = E.createBv(3, 0n);
  const preconditions = [E.createCompare('eq', x, zero)];
  const delayedClock = () => {
    let started = false;
    return () => {
      if (started) return 121;
      started = true;
      return 0;
    };
  };
  const bound = await verifyDeobfuscationCandidate(request(x, zero, { preconditions, now: delayedClock() }));
  assert.equal(bound.eligible, true, bound.reason);
  assert.equal(isAdoptableCandidate(bound), false);
  assert.equal(isAdoptableCandidate(bound, { preconditions }), true);

  const live = await verifyDeobfuscationCandidate(request(x, zero, {
    preconditions, deterministic: false, now: delayedClock(),
  }));
  assert.equal(live.reason, 'deadline');
  assert.equal(live.eligible, false);
  assert.equal(isAdoptableCandidate(live, { preconditions }), false);
});

test('renamed-input proofs require the exact current correspondence at consumption', async () => {
  const x = E.createFreshSymbol(E.bvSort(3), 'before-input'), y = E.createFreshSymbol(E.bvSort(3), 'after-input');
  const inputs = [{ before: x.symbolId, after: y.symbolId }];
  const result = await verifyDeobfuscationCandidate(request(x, y, { correspondence: { inputs } }));
  assert.equal(result.eligible, true, result.reason);
  assert.equal(isAdoptableCandidate(result), false);
  assert.equal(isAdoptableCandidate(result, { correspondence: { inputs } }), true);
  inputs[0].after = x.symbolId;
  assert.equal(isAdoptableCandidate(result, { correspondence: { inputs } }), false);
});

test('unconditional identity-mapped pure proofs retain the existing consumption API', async () => {
  const x = E.createFreshSymbol(E.bvSort(3), 'unconditional-input');
  const result = await verifyDeobfuscationCandidate(request(E.createBinary('xor', x, x), E.createBv(3, 0n)));
  assert.equal(result.eligible, true, result.reason);
  assert.equal(isAdoptableCandidate(result), true);
  assert.equal(isAdoptableCandidate(result, { preconditions: [E.createBool(true)] }), false);
});
