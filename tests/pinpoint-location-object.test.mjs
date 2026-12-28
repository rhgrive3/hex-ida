// REG-LOCATION-OBJECT. "+0x28" in two functions can be two different things.
// In flare the size of a std::map (+0x28) was "likely" the attack, damage, item
// and cooldown value at once. Without a known owner it stays a candidate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';
import { createAutoControl } from '../js/analysis/auto-control-wasm.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { decide, evidence, fuse, objectUnknown, pinStrength, VERDICT } from '../js/evidence.js';
import { goalFromPreset } from '../js/goals.js';
import { missingText } from '../js/narrate.js';
import { pinpointLocation } from '../js/pinpoint.js';

const rows = [['ldr', 'w8, [x19, #40]', 0xb9402a68], ['add', 'w8, w8, #1', 0x11000508],
  ['str', 'w8, [x19, #40]', 0xb9002a68], ['cmp', 'w8, #50', 0x7100c91f], ['ret', '', 0xd65f03c0]]
  .map(([mn, ops, word]) => ({ mn, ops, word }));
const goal = goalFromPreset('damage');
const ranked = [0x100001000n, 0x100002000n].map(addr => ({ addr, name: null, reasons: [],
  strings: [{ text: 'damage', addr: 0x9000n, users: 1, score: 1 }] }));
const locate = (autoWasm, fields = null) => pinpointLocation({ goal, ranked, fields, autoWasm, autoEvidence,
  shapeIndex: autoWasm ? { byGoal: () => [], evidence: () => null } : undefined,
  analyze: async addr => (await handlePinpointWorkerMessage({ id: 1, addr, options: { autoVerify: autoWasm }, rows })).result.model });

for (const autoWasm of [false, true]) test(`an offset in an unknown object is never likely, autoWasm=${autoWasm}`, async () => {
  const pin = await locate(autoWasm);
  assert.equal(pin.top.offset, 40n);
  assert.ok(pin.top.fusion.probability >= 0.85, 'would otherwise be likely');
  assert.equal(pin.verdict, VERDICT.AMBIGUOUS);
  assert.equal(pin.top.objectUnknown, true);
  assert.ok(pin.missing.includes('need-object-identity'));
  assert.ok(missingText('need-object-identity'));
});

for (const autoWasm of [false, true]) test(`the same offset in a known class can be likely, autoWasm=${autoWasm}`, async () => {
  const owner = { className: 'Fighter', sel: 'hit' };
  const pin = await locate(autoWasm, { ownerOf: () => owner, ownersOf: () => [owner], classInfo: () => null });
  assert.equal(pin.top.className, 'Fighter');
  assert.equal(pin.verdict, VERDICT.LIKELY);
  assert.ok(!pin.missing.includes('need-object-identity'));
});

test('a drain read from the instructions still counts without a name', () => {
  assert.equal(objectUnknown({ evidence: [evidence('loc-rmw'), evidence('loc-shared')] }, null), true);
  assert.equal(objectUnknown({ evidence: [evidence('loc-drain-verified')] }, null), false);
  assert.equal(objectUnknown({ evidence: [evidence('loc-rmw')] }, 'Fighter'), false);
});

test('the manual and automatic decisions agree', () => {
  const items = ['loc-rmw', 'loc-arith', 'loc-guard', 'loc-in-goal-fn', 'loc-shared', 'loc-size'].map(c => evidence(c, 1));
  const opts = { candidates: 2, absent: 12 }, options = { maxVerdict: VERDICT.LIKELY, objectUnknown: true };
  const manual = decide([{ fusion: fuse(items, opts) }], options);
  const automatic = autoEvidence.decide([{ fusion: autoEvidence.fuse(items, opts) }], options);
  assert.equal(automatic.verdict, manual.verdict);
  assert.deepEqual(automatic.missing, manual.missing);
  assert.equal(decide([{ fusion: fuse([], opts) }], options).verdict, VERDICT.NONE);
});

test('a function that handles the goal goes before such an offset', () => {
  const place = { kind: 'location', verdict: 'ambiguous',
    top: { objectUnknown: true, fusion: { identifying: 1, verified: 1, probability: 0.98 } } };
  const code = p => ({ kind: 'function', verdict: 'ambiguous',
    top: { fusion: { identifying: 1, verified: 0, probability: p } } });
  const best = pin => {
    const control = createAutoControl({ analyze() {} }, 1);
    control.order([], { goals: [], stats: {} });
    const next = control.begin([1]);
    assert.equal(next().mode, 'location');
    assert.equal(next(place, 0).mode, 'function');
    return next(pin, 0).best;
  };
  for (const [p, kind] of [[0.97, 'function'], [0.36, 'function'], [0.2, 'location']]) {
    assert.equal(best(code(p)).kind, kind);
    assert.equal(pinStrength(code(p)) > pinStrength(place), kind === 'function');
  }
});
