import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkBudget } from '../../../js/platform/work-budget.js';

test('parent/child/sibling budget admission matches integer reference model', () => {
  let count = 0;
  for (let r = 1; r <= 10; r++) for (let a = 1; a <= r; a++) for (let b = 1; b <= a; b++)
    for (let c = 0; c <= r + 1; c++) for (let d = 0; d <= r + 1; d++) {
      const root = new WorkBudget({ units: r });
      const branch = root.child(a), leaf = branch.child(b), sibling = root.child(r);
      const accepted = c <= b;
      assert.equal(leaf.spend(c), accepted);
      assert.equal(root.used, accepted ? c : 0);
      assert.equal(branch.used, accepted ? c : 0);
      const left = r - root.used;
      const siblingAccepted = d === 0 ? left > 0 : d <= left;
      assert.equal(sibling.spend(d), siblingAccepted);
      assert.equal(root.used, (accepted ? c : 0) + (siblingAccepted ? d : 0));
      count++;
    }
  assert.equal(count, 21879);
});
test('aborted descendant cannot charge any ancestor', () => {
  const ac = new AbortController();
  const parent = new WorkBudget({ units: 5, signal: ac.signal });
  const leaf = parent.child();
  ac.abort('test');
  assert.throws(() => leaf.spend(1), { name: 'AbortError' });
  assert.equal(parent.used, 0);
  assert.equal(leaf.used, 0);
});
