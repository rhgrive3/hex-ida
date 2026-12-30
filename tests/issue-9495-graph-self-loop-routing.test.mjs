import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutNodes, routeEdges } from '../js/graph-routing.js';

function crossesInterior(a, b, rect) {
  const left = rect.x, right = rect.x + rect.w, top = rect.y, bottom = rect.y + rect.h;
  if (a.x === b.x) {
    if (!(a.x > left && a.x < right)) return false;
    const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y);
    return Math.max(lo, top) < Math.min(hi, bottom);
  }
  if (a.y === b.y) {
    if (!(a.y > top && a.y < bottom)) return false;
    const lo = Math.min(a.x, b.x), hi = Math.max(a.x, b.x);
    return Math.max(lo, left) < Math.min(hi, right);
  }
  return false;
}

test('#9495 call self-loop stays out of DAG rank propagation and node interior', () => {
  const nodes = [{ id: 'A', title: 'FuncA', lines: ['sub_1000'] }];
  const edges = [{ from: 'A', to: 'A', kind: 'call' }];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const layout = layoutNodes(nodes, edges, byId);
  const rect = layout.pos.get('A');
  assert.equal(rect.rank, 0);
  const route = routeEdges(edges, layout)[0];
  assert.equal(route.external, true);
  for (let i = 1; i < route.points.length; i++) {
    assert.equal(crossesInterior(route.points[i - 1], route.points[i], rect), false,
      `segment ${i - 1} crosses self node interior`);
  }
});

// REG-FLOW-ENTRY-TOP: the control flow of sub_100025110 (bainary-test-small).
// The first loop is entered in the middle: 14C jumps to its header 16C, and the
// increment 160 above it falls through into the header.
function layout(ids, list, entry = ids[0]) {
  const nodes = ids.map(id => ({ id, lines:['nop'], kind:id === entry ? 'entry' : '' }));
  const edges = list.map(([from, to, kind = 'jump']) => ({ from, to, kind }));
  const result = layoutNodes(nodes, edges, new Map(nodes.map(n => [n.id, n])));
  return { ...result, edges, at:id => result.rank.get(id) };
}
const BLOCKS = ['110', '14C', '160', '16C', '174', '1D8', '1DC', '25C', '26C', '278', '284', '298', '2B0', '564'];
const FLOW = [
  ['110', '1D8', 'true'], ['110', '14C', 'false'], ['14C', '16C'],
  ['160', '1DC', 'true'], ['160', '16C', 'false'], ['16C', '160', 'back'], ['16C', '174', 'false'], ['174', '160', 'back'],
  ['1D8', '1DC'], ['1DC', '278', 'true'], ['1DC', '25C', 'false'], ['25C', '278', 'true'], ['25C', '26C', 'false'], ['26C', '278'],
  ['278', '564', 'true'], ['278', '284', 'false'], ['284', '2B0'], ['298', '564', 'true'], ['298', '2B0', 'false'], ['2B0', '298', 'back'],
];

for (const [name, flow] of [['tagged', FLOW], ['untagged', FLOW.map(([a, b]) => [a, b])]]) {
  test(`a loop entered in the middle leaves the entry alone in the first row (${name} jumps)`, () => {
    const g = layout(BLOCKS, flow);
    assert.deepEqual(g.rows.get(0), ['110']);
    for (const [above, below] of [['110', '14C'], ['14C', '16C'], ['16C', '174'], ['174', '160'], ['160', '1DC'],
      ['1DC', '25C'], ['25C', '26C'], ['26C', '278'], ['278', '284'], ['284', '2B0'], ['2B0', '298'], ['298', '564']]) {
      assert.ok(g.at(above) < g.at(below), `${above} is above ${below}`);
    }
    assert.equal(routeEdges(g.edges, g).length, g.edges.length, 'every edge is still drawn');
  });
}

test('ordinary graphs keep their rows', () => {
  const diamond = layout(['a', 'b', 'c', 'd'], [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['d', 'a', 'back']]);
  assert.deepEqual([...diamond.rows.values()], [['a'], ['b', 'c'], ['d']]);
  // A call graph has no entry: a caller stays above the function that also calls it back.
  const calls = layout(['f', 'caller', 'callee'], [['caller', 'f'], ['f', 'callee'], ['f', 'caller', 'back']], null);
  assert.deepEqual(['caller', 'f', 'callee'].map(calls.at), [0, 1, 2]);
  const orphan = layout(['a', 'b', 'x'], [['a', 'b'], ['x', 'a']]);
  assert.ok(orphan.rows.get(0).includes('a'), 'unreachable code that jumps to the entry does not push it down');
  const loose = layout(['a', 'b', 'x', 'y'], [['a', 'b'], ['x', 'y'], ['y', 'x']]);
  assert.deepEqual(['a', 'b', 'x', 'y'].map(loose.at), [0, 1, 0, 1], 'an unreachable loop still gets rows');
});


test('a tagged bridge to a later visual group does not strand its nodes on the first row', () => {
  const ids = ['start', 'left', 'right', 'third', 'fourth'];
  const g = layout(ids, [
    ['start', 'left', 'back'], ['left', 'right'], ['right', 'left'],
    ['right', 'third', 'back'], ['third', 'fourth'], ['fourth', 'third'],
  ]);
  assert.deepEqual(ids.map(g.at), [0, 1, 2, 3, 4]);
  assert.deepEqual(g.rows.get(0), ['start']);
  assert.equal(routeEdges(g.edges, g).length, g.edges.length);
});

test('an unnecessary tagged edge leaves already connected visual rows unchanged', () => {
  const ids = ['start', 'left', 'right', 'finish'];
  const forward = [['start', 'left'], ['start', 'right'], ['left', 'finish'], ['right', 'finish']];
  const g = layout(ids, [...forward, ['left', 'right', 'back']]);
  assert.deepEqual(ids.map(g.at), ids.map(layout(ids, forward).at));
  assert.deepEqual(g.rows.get(0), ['start']);
  assert.equal(routeEdges(g.edges, g).length, g.edges.length);
});
