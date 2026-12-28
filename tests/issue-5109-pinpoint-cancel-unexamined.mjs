import assert from 'node:assert/strict';
import { autoAnalyze } from '../js/auto.js';
import { GOALS } from '../js/goals.js';

const fakeProgram = {
  functionRange: (addr) => ({ start: addr, end: addr + 4n }),
  statsOf: () => ({ total: 1, numeric: 0, store: 0, load: 0, cmp: 0 }),
  callCountOf: () => 0,
  functionsReferencing: () => Object.assign([], { complete: true }),
  callCount: 0, refCount: 0, statsComplete: true, callsCapped: false, refsCapped: false,
};
const fakeSymbols = {
  functionCount: 2, funcs: [0x1000n, 0x2000n],
  functionAt: (a) => ({ start: a, end: a + 4n }), nameAt: () => null,
};

// #10223: pacing polls cancellation within each pass. Count completed
// goals instead of polls so this exercises the first pinpoint iteration.
const progress = [];
let cancel = false;
const report = await autoAnalyze({
  strings: [], program: fakeProgram, symbols: fakeSymbols,
  region: { vmAddr: 0x1000n, size: 0x2000n },
  deepLimit: 0, isCancelled: () => cancel, analyze: async () => null,
  onProgress({ phase, done, all }) {
    if (phase !== 'goals') return;
    assert.equal(all, GOALS.length);
    progress.push(done);
    if (done === all) cancel = true;
  },
});

assert.deepEqual(progress, Array.from({ length: GOALS.length + 1 }, (_, i) => i));

assert.ok(report.notes.includes('pin-cancelled'), 'pinpoint loop must record pin-cancelled');
assert.equal(report.unexamined.length, GOALS.length,
  'cancelled pinpoint must record every remaining goal as unexamined');
assert.deepEqual(report.unexamined.map((g) => g.id).sort(), GOALS.map((g) => g.id).sort(),
  'unexamined set must equal the full goal order when cancel hits the first pinpoint iteration');
assert.equal(report.stats.goalsExamined, 0,
  'goalsExamined must count only goals actually pinpointed, not cancelled-away ones');

// REG-AUTO-GOAL-COVERAGE: with 12 candidates per preset, the old shared
// limit stopped the default run before the final preset reached verification.
const funcs = Array.from({ length: 12 }, (_, i) => 0x1000n + BigInt(i * 16));
const inputs = {
  strings: GOALS.map(({ ja, en }, i) => ({ addr: 0x8000n + BigInt(i * 256), text: ja + ' ' + en })),
  program: {
    ...fakeProgram,
    functionsReferencing: () => Object.assign(funcs.map(addr => ({ addr, site: addr })), { complete: true }),
    callersOf: () => [], calleesOf: () => [], refsFrom: () => [],
  },
  symbols: { ...fakeSymbols, funcs, functionCount: funcs.length },
  region: { vmAddr: 0x1000n, size: 0x2000n },
  analyze: async () => null,
  deepLimit: 0,
};
let ranking = false;
const early = await autoAnalyze({
  ...inputs,
  onProgress({ phase }) { if (phase === 'goals') ranking = true; },
  isCancelled: () => ranking,
});
assert.ok(early.notes.includes('cancelled'));
assert.ok(!early.notes.includes('pin-cancelled'));

const dense = await autoAnalyze(inputs);
assert.equal(dense.goals.length, GOALS.length);
assert.deepEqual(dense.unexamined.map(g => g.id), []);
assert.equal(dense.stats.goalsExamined, GOALS.length);
assert.equal(dense.stats.pinpointModes.location, GOALS.length);
assert.equal(dense.stats.pinpointModes.function, GOALS.length);
assert.ok(dense.stats.pinpointUsed > 360, 'exercise work beyond the former shared limit');
assert.equal(dense.stats.pinpointBudget, GOALS.length * 24);
assert.ok(dense.stats.pinpointUsed <= dense.stats.pinpointBudget);

const override = await autoAnalyze({ ...inputs, pinpointPerGoal: 1000 });
assert.equal(override.stats.pinpointBudget, dense.stats.pinpointBudget);

const limited = await autoAnalyze({ ...inputs, pinpointBudget: 1 });
assert.equal(limited.stats.pinpointUsed, 1);
assert.equal(limited.stats.goalsExamined, 1);
assert.equal(limited.unexamined.length, GOALS.length - 1);

console.log('issue #5109 and default pinpoint coverage: PASS');
