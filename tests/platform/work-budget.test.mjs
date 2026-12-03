import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkBudget, AbortError, UNLIMITED } from '../../js/platform/work-budget.js';
import { createSlowReporter } from '../../js/platform/slow-report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORK_BUDGET_SRC = fs.readFileSync(
  path.resolve(__dirname, '../../js/platform/work-budget.js'),
  'utf8',
);

test('work-budget.js never reads any wall clock', () => {
  assert.doesNotMatch(WORK_BUDGET_SRC, /\bDate\.now\s*\(/);
  assert.doesNotMatch(WORK_BUDGET_SRC, /\bperformance\.now\s*\(/);
  assert.doesNotMatch(WORK_BUDGET_SRC, /\bnew\s+Date\s*\(/);
  assert.doesNotMatch(WORK_BUDGET_SRC, /\bsetTimeout\s*\(/);
});

test('WorkBudget exact boundary: spend returns true up to units, false beyond', () => {
  const b = new WorkBudget({ units: 3 });
  assert.equal(b.used, 0);
  assert.equal(b.remaining, 3);
  assert.equal(b.exhausted, false);

  assert.equal(b.spend(1), true);
  assert.equal(b.used, 1);
  assert.equal(b.remaining, 2);
  assert.equal(b.exhausted, false);

  assert.equal(b.spend(2), true);
  assert.equal(b.used, 3);
  assert.equal(b.remaining, 0);
  assert.equal(b.exhausted, true);

  assert.equal(b.spend(1), false);
  assert.equal(b.used, 4);
  assert.equal(b.remaining, 0);
  assert.equal(b.exhausted, true);

  assert.deepEqual(b.toJSON(), { units: 3, used: 4, exhausted: true });
});

test('WorkBudget child caps at min(parent.remaining, units) and propagates spend to parent', () => {
  const parent = new WorkBudget({ units: 10 });
  assert.equal(parent.spend(3), true); // remaining = 7

  const c1 = parent.child(4); // cap = min(7, 4) = 4
  assert.equal(c1.remaining, 4);
  assert.equal(c1.spend(2), true);
  assert.equal(c1.used, 2);
  assert.equal(parent.used, 5);
  assert.equal(parent.remaining, 5);

  const c2 = parent.child(20); // cap = min(5, 20) = 5
  assert.equal(c2.remaining, 5);
  assert.equal(c2.spend(5), true);
  assert.equal(parent.exhausted, true);
  assert.equal(c2.exhausted, true);
  // Parent exhaustion also exhausts sibling child c1
  assert.equal(c1.exhausted, true);
  assert.equal(c1.remaining, 0);
  assert.equal(c1.spend(1), false);
});

test('WorkBudget AbortSignal throws AbortError on spend and throwIfAborted', () => {
  const ac = new AbortController();
  const parent = new WorkBudget({ units: 100, signal: ac.signal });
  const child = parent.child(50);

  assert.equal(parent.spend(1), true);
  assert.equal(child.spend(1), true);

  ac.abort('user-switched-function');

  assert.throws(
    () => parent.throwIfAborted(),
    (err) => err instanceof AbortError && err.name === 'AbortError' && err.reason === 'user-switched-function',
  );
  assert.throws(
    () => child.spend(1),
    (err) => err instanceof AbortError && err.reason === 'user-switched-function',
  );
});

test('UNLIMITED singleton is frozen and safely spendable', () => {
  assert.equal(Object.isFrozen(UNLIMITED), true);
  assert.equal(UNLIMITED.exhausted, false);
  assert.equal(UNLIMITED.remaining, Infinity);
  assert.equal(UNLIMITED.spend(1000), true);
  assert.deepEqual(UNLIMITED.toJSON(), { units: Infinity, used: 0, exhausted: false });
});

test('WorkBudget handles zero and negative units safely', () => {
  const zero = new WorkBudget({ units: 0 });
  assert.equal(zero.exhausted, true);
  assert.equal(zero.spend(1), false);

  const neg = new WorkBudget({ units: -5 });
  assert.equal(neg.exhausted, true);
  assert.equal(neg.remaining, 0);
  assert.equal(neg.spend(1), false);
});

test('createSlowReporter records slow operations without altering return values', async () => {
  const seen = [];
  const reporter = createSlowReporter({ thresholdMs: 0, onSlow: (e) => seen.push(e) });
  const syncVal = reporter.measure('sync-op', () => 42);
  assert.equal(syncVal, 42);
  const asyncVal = await reporter.measureAsync('async-op', async () => 'ok');
  assert.equal(asyncVal, 'ok');
  assert.equal(reporter.getReports().length, 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].label, 'sync-op');
  reporter.clear();
  assert.equal(reporter.getReports().length, 0);
});
