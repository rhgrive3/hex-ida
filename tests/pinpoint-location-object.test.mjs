// REG-LOCATION-OBJECT. "+0x28" in two functions can be two different things.
// In flare the size of a std::map (+0x28) was "likely" the attack, damage, item
// and cooldown value at once. Without a known owner it stays a candidate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';
import { __investigationInternalsForTests } from '../js/analysis/investigation-service.js';
import { createAutoControl } from '../js/analysis/auto-control-wasm.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { decide, evidence, fuse, objectUnknown, pinStrength, VERDICT } from '../js/evidence.js';
import { goalFromPreset } from '../js/goals.js';
import { missingText } from '../js/narrate.js';
import { pinpointLocation } from '../js/pinpoint.js';

const { beats } = __investigationInternalsForTests;
const row = (mn, ops, word) => ({ mn, ops, word });
// self += 1 at +disp; with `other`, the object is the first argument instead.
const body = (disp, other = false) => [...(other ? [row('mov', 'x19, x1', 0xaa0103f3)] : []),
  row('ldr', `w8, [${other ? 'x19' : 'x0'}, #${disp}]`, (other ? 0xb9400268 : 0xb9400008) + disp / 4 * 1024),
  row('add', 'w8, w8, #1', 0x11000508),
  row('str', `w8, [${other ? 'x19' : 'x0'}, #${disp}]`, (other ? 0xb9000268 : 0xb9000008) + disp / 4 * 1024),
  row('cmp', 'w8, #50', 0x7100c91f), row('ret', '', 0xd65f03c0)];
const goal = goalFromPreset('damage');
/** @param places [{ owner, disp, other }], one function each */
function locate(autoWasm, places) {
  const at = addr => places[Number(addr - 0x100001000n) / 0x1000];
  const owner = addr => at(addr).owner ? { className: at(addr).owner, sel: 'hit' } : null;
  return pinpointLocation({ goal, autoWasm, autoEvidence,
    ranked: places.map((_, i) => ({ addr: 0x100001000n + BigInt(i) * 0x1000n, name: null, reasons: [],
      strings: [{ text: 'damage', addr: 0x9000n, users: 1, score: 1 }] })),
    fields: { ownerOf: owner, ownersOf: a => [owner(a)].filter(Boolean), classInfo: () => null },
    shapeIndex: autoWasm ? { byGoal: () => [], evidence: () => null } : undefined,
    analyze: async addr => (await handlePinpointWorkerMessage({ id: 1, addr, options: { autoVerify: autoWasm },
      rows: body(at(addr).disp, at(addr).other) })).result.model });
}
const unknown = pin => {
  assert.ok(pin.top.fusion.probability >= 0.85, `would otherwise be likely: ${pin.top.fusion.probability}`);
  assert.equal(pin.verdict, VERDICT.AMBIGUOUS);
  assert.equal(pin.top.objectUnknown, true);
  assert.ok(pin.missing.includes('need-object-identity'));
};

for (const autoWasm of [false, true]) {
  const engine = autoWasm ? 'automatic' : 'manual';
  test(`${engine}: an offset in an unknown object is never likely`, async () => {
    const pin = await locate(autoWasm, [{ disp: 40 }, { disp: 40 }]);
    assert.equal(pin.top.offset, 40n);
    unknown(pin);
    assert.ok(missingText('need-object-identity'));
  });

  test(`${engine}: the same offset of self in a known class can be likely`, async () => {
    const pin = await locate(autoWasm, [{ owner: 'Fighter', disp: 40 }, { owner: 'Fighter', disp: 40 }]);
    assert.equal(pin.top.className, 'Fighter');
    assert.equal(pin.verdict, VERDICT.LIKELY);
    assert.ok(!pin.missing.includes('need-object-identity'));
  });

  test(`${engine}: a method that changes its argument does not change its own class`, async () => {
    const pin = await locate(autoWasm, [{ owner: 'Fighter', disp: 40, other: true }, { owner: 'Fighter', disp: 40, other: true }]);
    assert.equal(pin.top.className, null);
    unknown(pin);
  });

  test(`${engine}: evidence from an unknown object does not take the name of a class`, async () => {
    for (const places of [[{ owner: 'AppDelegate', disp: 40 }, { disp: 40 }], [{ disp: 40 }, { owner: 'AppDelegate', disp: 40 }]]) {
      const pin = await locate(autoWasm, places);
      assert.equal(pin.universe, 1);
      unknown(pin);
    }
  });

  test(`${engine}: a known place goes before a stronger unknown one`, async () => {
    const pin = await locate(autoWasm, [{ disp: 40 }, { disp: 40 }, { disp: 40 },
      { owner: 'Fighter', disp: 48 }, { owner: 'Fighter', disp: 48 }]);
    assert.equal(pin.top.className, 'Fighter');
    assert.equal(pin.runnerUp.offset, 40n);
    assert.ok(pin.runnerUp.fusion.probability > pin.top.fusion.probability);
    assert.equal(pin.verdict, VERDICT.AMBIGUOUS);
  });
}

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
    // The manual search compares the same way.
    assert.equal(beats(code(p), place), kind === 'function');
    assert.equal(beats(place, code(p)), kind === 'location');
  }
});
