// REG-VERIFY-TIME-SHARE. Automatic goals share one allowance of checks.
// The Battle Cats used up 48 quick checks before the damage goal had one.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pinpointFunction, pinpoint, pinpointWorkerStartup } from '../js/pinpoint.js';
import { goalFromPreset } from '../js/goals.js';

const goal = goalFromPreset('damage');
/** Asks for `count` different functions, four per goal, as an automatic run does. */
async function run(count, analyze, shapes = new Map(), options = {}) {
  for (let at = 0; at < count; at += 4) {
    const ranked = Array.from({ length: 4 }, (_, i) => ({ addr: BigInt(0x1000 + 64 * (at + i)), name: null,
      reasons: [{ code: 'string-ref', points: 20 }], strings: [{ text: 'damage', addr: 0x9000n, users: 1, score: 1 }] }));
    await pinpointFunction({ goal, ranked, shapes, analyze, budget: { left: 12 }, functionCount: 1000, ...options });
  }
}

test('480 quick checks are available to the goals of one run', async () => {
  const opened = new Set();
  await run(480, async addr => { opened.add(addr); return { instructions: [] }; });
  assert.equal(opened.size, 480);
});

test('an analyzer that uses its whole time limit is stopped after 54 functions', async () => {
  const opened = new Set(), now = Date.now;
  let clock = now();
  Date.now = () => clock;
  try {
    await run(120, async addr => { opened.add(addr); clock += 1501; return { instructions: [] }; });
  } finally { Date.now = now; }
  assert.equal(opened.size, 54);
});

test('the speed of the machine does not decide how many functions are checked', async () => {
  const opened = new Set(), now = Date.now;
  let clock = now();
  Date.now = () => clock;
  try {
    await run(480, async addr => { opened.add(addr); clock += 400; return { instructions: [] }; });
  } finally { Date.now = now; }
  assert.equal(opened.size, 480);
});

test('an explicit limit still counts functions, not the timeouts of others', async () => {
  const opened = new Set(), shapes = new Map(), now = Date.now;
  let clock = now();
  const analyze = async addr => { opened.add(addr); clock += 1501; return { instructions: [] }; };
  Date.now = () => clock;
  try {
    await run(4, analyze, shapes);
    assert.equal(opened.size, 4);
    await run(40, analyze, shapes, { maxPinpointAnalyses: 20 });
  } finally { Date.now = now; }
  assert.equal(opened.size, 20);
});

const ranked = Array.from({ length: 4 }, (_, i) => ({ addr: BigInt(0x4000 + 64*i), name: null,
  reasons: [{ code: 'string-ref', points: 20 }], strings: [{ text: 'damage', addr: 0x9000n, users: 1, score: 1 }] }));

test('REG-PIN-TOTAL: successful sub-timeout checks share one deadline across goals and manual stages', async () => {
  const now = Date.now;
  let clock = now(), calls = 0;
  Date.now = () => clock;
  const analyze = async () => { ++calls; clock += 1400; return { instructions: [] }; };
  try {
    const options = { goal, ranked, analyze, totalBudgetMs: 2000, shapes: new Map(), functionCount: 1000 };
    const result = await pinpointFunction(options);
    assert.equal(calls, 2);
    assert.equal(result.checked, 1, 'late evidence is discarded');
    assert.equal(result.partial, true);
    assert.equal(result.budgetExhausted, true);
    assert.equal(result.completeness.complete, false);
    assert.ok(result.missing.includes('total-budget-exceeded'));
    assert.equal(result.budgetExceeded.at(-1).reason, 'total-budget-exceeded');
    const next = await pinpointFunction({ ...options, ranked: [{ ...ranked[0], addr: 0x9000n }] });
    assert.equal(next.partialReason, 'total-budget-exceeded');
    assert.equal(calls, 2);
    const manual = await pinpoint({ goal, ranked, analyze, maxTotalMs: 2000, functionCount: 1000 });
    assert.equal(calls, 4);
    assert.equal(manual.partial, true);
    assert.equal(manual.budgetExhausted, true);
    assert.equal(manual.function, null);
    const fresh = await pinpointFunction({ ...options, shapes: new Map(), ranked: [ranked[0]] });
    assert.equal(calls, 5);
    assert.equal(fresh.partial, false);
  } finally { Date.now = now; }
});

test('REG-PIN-TOTAL: cancel a pending analysis and release startup even if it ignores the signal', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  for (const startup of [false, true]) {
    let reason, cancelled = 0, started;
    const entered = new Promise(resolve => { started = resolve; });
    const hang = (_addr, _end, { signal }) => {
      signal.addEventListener('abort', () => { reason = signal.reason; });
      started();
      const promise = new Promise(() => {});
      promise.cancel = () => { ++cancelled; };
      return promise;
    };
    const analyze = startup ? () => assert.fail('expired startup launched verification') : hang;
    if (startup) pinpointWorkerStartup.set(analyze, hang);
    const pending = pinpointFunction({ goal, ranked: [ranked[0]], analyze, totalBudgetMs: 20,
      perFunctionBudgetMs: 250, functionCount: 1000 });
    await entered;
    t.mock.timers.tick(19);
    assert.equal(reason, undefined);
    t.mock.timers.tick(1);
    assert.equal(reason, 'total-budget-exceeded');
    await Promise.resolve();
    t.mock.timers.tick(1);
    const result = await pending;
    assert.equal(result.partialReason, reason);
    if (!startup) assert.equal(cancelled, 1);
  }
});

test('REG-PIN-TOTAL: an external abort remains distinct from exhaustion', async () => {
  const parent = new AbortController();
  const analyze = async () => { parent.abort('user-cancel'); return null; };
  const result = await pinpointFunction({ goal, ranked, analyze, totalBudgetMs: 1000, signal: parent.signal });
  assert.notEqual(result.partialReason, 'total-budget-exceeded');
  assert.ok(!result.budgetExhausted);
});

test('REG-PIN-TOTAL: elapsed time between goals counts and the burst limit is bounded', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const [requested, limit] of [[undefined, 240000], [Number.MAX_SAFE_INTEGER, 600000], [0.5, 1]]) {
    const opts = { goal, shapes: new Map(), ranked: [], totalBudgetMs: requested };
    await pinpointFunction(opts);
    t.mock.timers.tick(limit - 1);
    assert.ok(!(await pinpointFunction(opts)).budgetExhausted);
    t.mock.timers.tick(1);
    const expired = await pinpointFunction(opts);
    assert.equal(expired.partialReason, 'total-budget-exceeded');
    assert.equal(expired.budgetExceeded[0].budgetMs, limit);
  }
});
