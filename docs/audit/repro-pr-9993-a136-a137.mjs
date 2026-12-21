// A136/A137: synthetic graph only. Run from repository root, or pass a local fixture root.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const path = resolve(process.argv[2] ?? '.', 'js/analysis/types/core/dirty-cone.js');
const { DirtyConeIndex } = await import(pathToFileURL(path));
const g = new DirtyConeIndex();
const glob = va => g.computeDirtyCone({ kind: 'global', va }).ordered;
for (const key of [16, 16.9, 16n, '16', ' 0x10 ']) {
  g.addGlobalRef(key, 'bean');
  assert.deepEqual(glob(16n), ['bean']);
  g.removeGlobalRef(' 16 ', 'bean');
  assert.deepEqual(glob(key), []);
}
g.addGlobalRef(' item-16 ', 'pear');
assert.deepEqual(glob('item-16'), ['pear']);
assert.deepEqual(glob(16), []);
const ids = [0, 0n, '', 'pear'];
const group = { kind: 'multi', seeds: [ids, ids] };
assert.deepEqual(g.computeDirtyCone(group, { maxNodes: NaN, syncBudget: -1 }).syncWave, ids);
assert.deepEqual(g.computeDirtyCone(group, { budget: 2.75 }).ordered, [0, 0n]);
assert.equal(g.computeDirtyCone(group, { maxNodes: 0 }).truncated, true);
g.addCallEdge(0, 1);
g.addCallEdge(1, 0);
g.addCallEdge(1, 2);
g.addCallEdge(3, 1);
g.addCallEdge(1, 1);
g.setPolymorphic(1);
assert.deepEqual(g.computeDirtyCone(0).blockedByPolymorphic, [1]);
assert.equal(g.computeDirtyCone(0, { stopAtPolymorphic: false }).totalCount, 4);
g.addStructRef(0, 1);
g.addGlobalRef('0x10', 1);
g.setPinMask(1, 4);
const affected = g.invalidateAddressRange(10, 20, [
  {id: 'left', startVa: 0, endVa: 10}, {id: 'right', startVa: 20, endVa: 32},
  {id: 'empty', startVa: 14, endVa: 14}, {id: 'bad', startVa: 18, endVa: 17},
  {funcId: 1, start_va: 9, end_va: 11},
]);
assert.deepEqual(affected, [1]);
assert.equal(g.callersOf.size + g.calleesOf.size + g.structRefs.size + g.pinMasks.size + g.polymorphicFuncs.size, 0);
assert.deepEqual(glob(16n), []);
assert.deepEqual(glob('item-16'), ['pear']);

// Independent shortest-path oracle: all directed non-self edges on 4 vertices.
// Floyd–Warshall with forward/reverse distances, never direction changes mid-path.
let cases = 0;
function check(n, hasEdge, blocked) {
  const graph = new DirtyConeIndex();
  const dist = Array.from({length:n}, (_, i) => Array.from({length:n}, (_, j) => i === j ? 0 : Infinity));
  if (blocked != null) graph.setPolymorphic(blocked);
  for (let i = 0; i < n; ++i) for (let j = 0; j < n; ++j) {
    if (i === j || !hasEdge()) continue;
    graph.addCallEdge(i, j);
    if (i !== blocked && j !== blocked) dist[i][j] = 1;
  }
  for (let k = 0; k < n; ++k) for (let i = 0; i < n; ++i) for (let j = 0; j < n; ++j) {
    dist[i][j] = Math.min(dist[i][j], dist[i][k] + dist[k][j]);
  }
  for (const [up,down] of [[3,3], [0,2], [1,0], [1,3], [3,1]]) {
    const options = { maxUpstreamDepth:up, maxDownstreamDepth:down, syncBudget:2 };
    const cone = graph.computeDirtyCone(0, options);
    const min = new Map();
    for (let i = 0; i < n; ++i) {
      const a = dist[i][0] <= up ? dist[i][0] : Infinity;
      const b = dist[0][i] <= down ? dist[0][i] : Infinity;
      if (!Number.isFinite(Math.min(a,b))) continue;
      min.set(i, Math.min(a,b));
      assert.equal(cone.distances.get(i), min.get(i));
      if (a !== b) assert.equal(cone.meta.get(i).dir, a < b ? 'upstream' : 'downstream');
    }
    assert.equal(cone.totalCount, min.size);
    assert.equal(new Set(cone.ordered).size, min.size);
    assert.deepEqual(cone.ordered.map(i => min.get(i)), [...min.values()].sort((a,b) => a-b));
    assert.deepEqual(cone.syncWave.concat(cone.asyncWave), cone.ordered);
    assert.ok(cone.blockedByPolymorphic.length <= 1);
    const cap = Math.max(1, min.size - 1);
    const limited = graph.computeDirtyCone(0, { ...options, maxNodes:cap });
    assert.deepEqual(limited.ordered, cone.ordered.slice(0, cap));
    assert.equal(limited.truncated, cap < min.size);
    cases += 1;
  }
}
for (let mask = 0; mask < 4096; ++mask) {
  let cursor = 0;
  check(4, () => mask & (1 << cursor++), null);
}
let state = 613;
for (let i = 0; i < 512; ++i) {
  check(9, () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) < 0x40000000, i % 2 ? 8 : null);
}
console.log('A136/137: identity, invalidation and', cases, 'distance/cap pairs passed');
