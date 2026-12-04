import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AbortError, UNLIMITED, WorkBudget } from '../../js/platform/work-budget.js';
import { createSlowReporter } from '../../js/platform/slow-report.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE_PATH = path.join(REPO_ROOT, 'js/platform/work-budget.js');

test('exact boundary: spending up to units succeeds, one more fails', () => {
  const b = new WorkBudget({ units: 3 });
  assert.equal(b.exhausted, false);
  assert.equal(b.remaining, 3);
  assert.equal(b.spend(), true);
  assert.equal(b.spend(2), true);
  assert.equal(b.used, 3);
  assert.equal(b.remaining, 0);
  assert.equal(b.exhausted, true, 'used === units is exhausted');
  assert.equal(b.spend(0), false, 'spend(0) returns false when already exhausted');
  assert.equal(b.spend(), false, 'used > units returns false');
  assert.equal(b.used, 4, 'a failed spend is still counted');
  assert.equal(b.remaining, 0);
  assert.equal(b.spend(0), false, 'still over the cap');
});

test('zero units is exhausted from the start, spend(0) and spend(1) both return false', () => {
  const b = new WorkBudget({ units: 0 });
  assert.equal(b.exhausted, true);
  assert.equal(b.spend(0), false);
  assert.equal(b.spend(1), false);
});

test('default budget is unlimited and units are floored', () => {
  const b = new WorkBudget();
  assert.equal(b.units, Infinity);
  assert.equal(b.spend(0), true);
  assert.equal(b.spend(1e9), true);
  assert.equal(b.exhausted, false);
  assert.equal(b.remaining, Infinity);
  assert.equal(new WorkBudget({ units: 2.9 }).units, 2);
  assert.equal(new WorkBudget({ units: null }).units, Infinity);
});

test('invalid units and costs are rejected (fail closed)', () => {
  assert.throws(() => new WorkBudget({ units: -1 }), RangeError);
  assert.throws(() => new WorkBudget({ units: Number.NaN }), RangeError);
  assert.throws(() => new WorkBudget({ units: '5' }), RangeError);
  const b = new WorkBudget({ units: 5 });
  assert.throws(() => b.spend(-1), RangeError);
  assert.throws(() => b.spend(Number.NaN), RangeError);
  assert.throws(() => b.spend(Infinity), RangeError);
  assert.throws(() => b.spend(-Infinity), RangeError);
  assert.equal(b.used, 0, 'rejected costs are not counted');
});

test('child is capped by its own units and by the parent remaining', () => {
  const parent = new WorkBudget({ units: 10 });
  parent.spend(6);
  const big = parent.child(100);
  assert.equal(big.units, 4, 'capped by parent remaining');
  const small = parent.child(2);
  assert.equal(small.units, 2, 'capped by its own units');
  const all = parent.child();
  assert.equal(all.units, 4, 'child() takes all remaining');

  assert.equal(small.spend(2), true);
  assert.equal(parent.used, 8, 'child spend counts into parent');
  assert.equal(small.exhausted, true);
  assert.equal(small.spend(0), false, 'exhausted child spend(0) returns false');
  assert.equal(small.spend(), false, 'child over its own cap');
  assert.equal(small.used, 3, 'caller retains the failed attempt for diagnostics');
  assert.equal(parent.used, 8, 'rejected child cost is not paid by its parent');
  assert.equal(all.spend(2), true, 'sibling can still use the remaining units');
  assert.equal(parent.exhausted, true);
});

test('parent exhaustion propagates to children and _parent constructor option works', () => {
  const parent = new WorkBudget({ units: 5 });
  const a = parent.child(5);
  const b = new WorkBudget({ units: 5, _parent: parent });
  assert.equal(a.spend(5), true);
  assert.equal(parent.exhausted, true);
  assert.equal(b.used, 0);
  assert.equal(b.exhausted, true, 'sibling sees the exhausted parent');
  assert.equal(b.remaining, 0);
  assert.equal(b.spend(0), false, 'spend(0) fails when parent is exhausted');
  assert.equal(b.spend(), false, 'spend fails because the parent is exhausted');
  assert.equal(parent.used, 5, 'the failed charge does not overrun the ancestor');
  const grandchild = b.child(3);
  assert.equal(grandchild.units, 0);
  assert.equal(grandchild.exhausted, true);
});

test('grandchild spend counts through every ancestor', () => {
  const root = new WorkBudget({ units: 100 });
  const mid = root.child(50);
  const leaf = mid.child(10);
  assert.equal(leaf.spend(7), true);
  assert.deepEqual([leaf.used, mid.used, root.used], [7, 7, 7]);
  assert.equal(root.spend(3), true);
  assert.deepEqual([leaf.used, mid.used, root.used], [7, 7, 10], 'parent spend does not count into children');
});

test('a spend rejected by an ancestor never charges an intermediate budget', () => {
  const root = new WorkBudget({ units: 4 });
  const parent = root.child();
  const leaf = parent.child();
  root.spend(3);
  assert.equal(leaf.spend(2), false);
  assert.deepEqual([root.used, parent.used, leaf.used], [3, 0, 2]);
  assert.equal(parent.child().spend(), true);
  assert.deepEqual([root.used, parent.used], [4, 1]);
});

test('a fractional child charge uses the same arithmetic as a direct parent charge', () => {
  const root = new WorkBudget({ units: 1 });
  const child = root.child();
  assert.equal(root.spend(0.9), true);
  assert.equal(child.spend(0.1), true);
  assert.equal(root.used, 1);
  assert.equal(child.used, 0.1);
});

test('abort: spend and throwIfAborted throw AbortError with the reason; child shares the signal', () => {
  const ac = new AbortController();
  const b = new WorkBudget({ units: 100, signal: ac.signal });
  const c = b.child(10);
  assert.equal(c.signal, ac.signal);
  b.throwIfAborted();
  assert.equal(b.spend(), true);
  ac.abort('user-cancel');
  for (const budget of [b, c]) {
    assert.throws(() => budget.spend(), (err) => {
      assert.ok(err instanceof AbortError);
      assert.equal(err.name, 'AbortError');
      assert.equal(err.message, 'aborted');
      assert.equal(err.reason, 'user-cancel');
      return true;
    });
    assert.throws(() => budget.throwIfAborted(), AbortError);
  }
  assert.equal(b.used, 1, 'aborted spend is not counted');
  assert.equal(c.used, 0);
});

test('abort is checked even when the budget is unlimited or exhausted', () => {
  const ac = new AbortController();
  const b = new WorkBudget({ units: 0, signal: ac.signal });
  ac.abort();
  assert.throws(() => b.spend(0), AbortError);
});

test('toJSON reports units, used, exhausted; Infinity becomes null', () => {
  const b = new WorkBudget({ units: 2 });
  b.spend(3);
  assert.deepEqual(b.toJSON(), { units: 2, used: 3, exhausted: true });
  assert.equal(JSON.stringify(b), '{"units":2,"used":3,"exhausted":true}');
  const u = new WorkBudget();
  u.spend(4);
  assert.deepEqual(u.toJSON(), { units: null, used: 4, exhausted: false });
  assert.equal(JSON.stringify({ budget: u }), '{"budget":{"units":null,"used":4,"exhausted":false}}');
});

test('UNLIMITED is frozen, shared and never counts; its children count normally', () => {
  assert.ok(Object.isFrozen(UNLIMITED));
  assert.equal(UNLIMITED.spend(1000), true);
  assert.equal(UNLIMITED.used, 0);
  assert.equal(UNLIMITED.exhausted, false);
  assert.deepEqual(UNLIMITED.toJSON(), { units: null, used: 0, exhausted: false });
  const c = UNLIMITED.child(2);
  assert.equal(c.spend(2), true);
  assert.equal(c.spend(), false);
  assert.equal(c.used, 3);
  assert.equal(UNLIMITED.used, 0);
});

test('WO-3 compatibility: maxUnits alias, limit getter, trySpend', () => {
  const b = new WorkBudget({ maxUnits: 10 });
  assert.equal(b.limit, 10);
  assert.equal(b.remaining, 10);
  assert.equal(b.trySpend(4), true);
  assert.equal(b.remaining, 6);
  assert.equal(b.trySpend(7), false);
  assert.equal(b.exhausted, true);
  assert.equal(b.remaining, 0);
  assert.equal(new WorkBudget({ units: 3, maxUnits: 9 }).units, 3, 'units wins over maxUnits');
});

test('determinism: same spends give the same JSON', () => {
  const run = () => {
    const root = new WorkBudget({ units: 17 });
    const kid = root.child(5);
    for (let i = 0; i < 9; i++) kid.spend(1);
    root.spend(4);
    return JSON.stringify([root, kid]);
  };
  assert.equal(run(), run());
  assert.equal(run(), '[{"units":17,"used":9,"exhausted":false},{"units":5,"used":9,"exhausted":true}]');
});

test('source never reads a clock or schedules timers', () => {
  const src = fs.readFileSync(SOURCE_PATH, 'utf8');
  for (const re of [/\bDate\.now\b/, /\bperformance\.now\b/, /\bnew\s+Date\b/, /\bsetTimeout\b/, /\bsetInterval\b/, /\bimport\s*\(/, /^\s*import\s/m]) {
    assert.equal(re.test(src), false, `work-budget.js must not contain ${re}`);
  }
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
