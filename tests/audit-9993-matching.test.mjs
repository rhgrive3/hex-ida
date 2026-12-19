// PR #9993 B8 row 400. Tiny label-only graphs; ordering cannot coerce
// distinct Map keys or influence the score of the winning assignment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { solveCandidateMatching } from '../js/recognition/bounded-matching.js';

function* permutations(items) {
  if (!items.length) yield [];
  for (const [index, item] of items.entries()) {
    const rest = items.filter((_, k) => k !== index);
    for (const tail of permutations(rest)) yield [item, ...tail];
  }
}

for (const side of ['i', 'j']) {
  test('equal scores on mixed ' + side + ' labels give the same exact endpoint in every order', () => {
    for (const ids of permutations([1, 1n, '1', 'a'])) {
      const edges = ids.map(id => ({ i: 'L', j: 'R', [side]: id, confidence: 0.5 }));
      const result = solveCandidateMatching(edges);
      assert.equal(result.selected.length, 1);
      assert.equal(result.selected[0][side], 1);
      assert.equal(result.selected[0], edges.find(edge => edge[side] === 1));
    }
  });
}

test('distinct typed labels survive with exact numeric and lexical order', () => {
  const ids = [1, 1n, 2n, 10, 9007199254740992, 9007199254740993n, '1', '10', '2'];
  const edges = ids.map(id => ({ i: id, j: id, confidence: 0.75 }));
  for (const order of [edges, edges.slice().reverse(), [...edges.slice(4), ...edges.slice(0, 4)]]) {
    const result = solveCandidateMatching(order);
    assert.deepEqual(result.selected, edges);
    assert.ok(result.selected.every((edge, n) => edge === edges[n]));
    assert.equal(result.truncatedComponents.length, 0);
  }
});

test('weights take priority and duplicate equal endpoints keep the first edge', () => {
  const edges = [
    { i: 1, j: 'A', confidence: 0.5 }, { i: 1n, j: 'A', confidence: 0.75 },
    { i: 1, j: 'B', confidence: 0.875 }, { i: 1n, j: 'B', confidence: 0.5 },
  ];
  for (const order of permutations(edges)) {
    assert.deepEqual(solveCandidateMatching(order).selected, [edges[2], edges[1]]);
  }
  const copy = { ...edges[0] };
  assert.equal(solveCandidateMatching([copy, edges[0]]).selected[0], copy);
  assert.equal(solveCandidateMatching([edges[0], copy]).selected[0], edges[0]);
});
