// REG-VERIFY-TIME-SHARE. Automatic goals share one allowance of checks.
// The Battle Cats used up 48 quick checks before the damage goal had one.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pinpointFunction } from '../js/pinpoint.js';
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
