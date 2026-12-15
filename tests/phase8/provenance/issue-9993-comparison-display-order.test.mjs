import assert from 'node:assert/strict';
import test from 'node:test';
import { MK, OP } from '../../../js/ir.js';
import { projectSemanticViews, semanticViewTransitionExpected } from '../../../js/decompiler/semantic-views.js';

// Artificial display values only: "label" and "second" are two exact views
// of the same value. The comparison's other input is deliberately unrelated.
function chosen(sequence, { detached = false, right = false } = {}) {
  const first = { id:1, bits:16, uses:[] };
  const copy = id => ({ id, bits:16, uses:[], def:{ op:OP.MOV, sub:'copy', args:[{ value:first }] } });
  const second = copy(2), label = copy(3), other = { id:4, bits:16, uses:[] };
  const inputs = right ? [other, label] : [label, other];
  const comparison = { block:0, op:OP.CMP, args:inputs.map(value => ({ value })) };
  const instructions = sequence.map(([name, row], index) => {
    const item = name === 'compare' ? comparison : { block:0, args:[] };
    item.id = index + 1;
    item.row = row;
    if (name === 'call') item.op = OP.CALL;
    else if (name === 'unknown') item.op = OP.UNKNOWN;
    else if (name !== 'compare') {
      item.op = OP.STORE;
      item.loc = { kind:name === 'unresolved' ? MK.UNKNOWN : MK.STACK, key:'fruit' };
      item.args = [{ value:name === 'second' ? second : name === 'empty' ? null : first }];
    }
    for (const {value} of item.args) value?.uses.push(item);
    return item;
  });
  const insts = detached ? instructions.filter(entry => entry !== comparison) : instructions;
  const ir = { instructions, values:[first, second, label, other], blocks:[{ id:0, insts }] };
  projectSemanticViews(ir);
  const selected = comparison.args[right ? 1 : 0].value;
  assert.equal(comparison.args[right ? 0 : 1].value, other);
  assert.equal(semanticViewTransitionExpected(ir, comparison), selected !== label);
  assert.deepEqual(ir.values.filter(v => v.uses.includes(comparison)), [selected, other]);
  return [selected.id, comparison.extra?.committedStoreRow ?? null];
}

test('#9993 B265: display numbers do not reorder a comparison within its block', () => {
  for (const right of [false, true]) {
    for (const row of [1, 5, 8]) {
      assert.deepEqual(chosen([['first',row], ['compare',5]], {right}), [1,row]);
      assert.deepEqual(chosen([['compare',5], ['first',row]], {right}), [3,null]);
    }
    assert.deepEqual(chosen([['first',3], ['second',1], ['compare',5]], {right}), [2,1]);
    assert.deepEqual(chosen([['first',null], ['compare',5]], {right}), [3,null]);
    assert.deepEqual(chosen([['first',2], ['compare',null]], {right}), [3,null]);
  }
});

test('#9993 B265: only intervening display barriers prevent adoption', () => {
  for (const name of ['call','unknown','unresolved','empty']) {
    for (const row of [1, 4, 5, 8, null]) {
      const obstacle = [name,row];
      assert.deepEqual(chosen([obstacle, ['first',2], ['compare',5]]), [1,2]);
      assert.deepEqual(chosen([['first',2], obstacle, ['compare',5]]), [3,null]);
      assert.deepEqual(chosen([['first',2], ['compare',5], obstacle]), [1,2]);
    }
  }
});

test('#9993 B265: detached labels fall back to the strict interval of display rows', () => {
  const outside = sequence => chosen(sequence, { detached:true });
  assert.deepEqual(outside([['compare',5], ['first',2]]), [1,2]);
  assert.deepEqual(outside([['first',5], ['compare',5]]), [3,null]);
  assert.deepEqual(outside([['first',2], ['call',4], ['compare',5]]), [3,null]);
  assert.deepEqual(outside([['first',2], ['call',2], ['compare',5]]), [1,2]);
  assert.deepEqual(outside([['first',4], ['second',2], ['compare',5]]), [3,null]);
});
