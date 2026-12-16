// PR #9993 ledger rows 439 (B4), 441 (B7), 442 (B8): js/semantics/ssa/value-slice.js.
// Stable regression IDs PR9993-B4-439, PR9993-B7-441, PR9993-B8-442.
// Each test pins one historical hunk against the production computeIntraSsaSlice.
// The numeric-string budget case failed on PR #9993 head 96872f0d (maxNodes '2'
// was ignored and the 6-node chain was sliced whole); every other case pins
// behaviour the historical base lacked and the PR head retains.
import assert from 'node:assert/strict';
import test from 'node:test';
import { computeIntraSsaSlice, MAX_INTRA_SSA_NODES } from '../../js/semantics/ssa/value-slice.js';

function chain(length) {
  // v0 -> n1 -> v1 -> ... -> v{length}
  return { nodes: Array.from({ length }, (_, i) => ({ id: `n${i + 1}`, op: 'add', dst: `v${i + 1}`, srcs: [`v${i}`] })) };
}

test('PR9993-B4-439/B7-441/B8-442: numeric and non-numeric maxNodes budgets', () => {
  const ssa = chain(6);
  const twoAsString = computeIntraSsaSlice(ssa, 'v6', { maxNodes: '2' });
  assert.equal(twoAsString.nodes.length, 2, 'numeric-string budget must be honoured, not widened to the hard maximum');
  assert.equal(twoAsString.truncated, true);
  const two = computeIntraSsaSlice(ssa, 'v6', { maxNodes: 2 });
  assert.deepEqual(twoAsString.nodes.map((n) => n.id), two.nodes.map((n) => n.id));
  assert.equal(computeIntraSsaSlice(ssa, 'v6', { maxNodes: 2.9 }).nodes.length, 2);
  for (const unbounded of [Number.NaN, undefined, null, 'many', Number.POSITIVE_INFINITY]) {
    const slice = computeIntraSsaSlice(ssa, 'v6', { maxNodes: unbounded });
    assert.equal(slice.nodes.length, 6, `maxNodes=${String(unbounded)} must fall back to the hard default`);
    assert.equal(slice.truncated, false);
  }
  assert.equal(computeIntraSsaSlice(ssa, 'v6', { maxNodes: 0 }).nodes.length, 1, 'budget is clamped to at least one node');
  assert.ok(MAX_INTRA_SSA_NODES >= 6);
});

test('PR9993-B8-442: a slice that fits the budget exactly is not reported truncated', () => {
  const exact = computeIntraSsaSlice(chain(3), 'v3', { maxNodes: 3 });
  assert.equal(exact.nodes.length, 3);
  assert.equal(exact.truncated, false);
  assert.deepEqual(exact.boundaryInputs, ['v0']);
  const forward = computeIntraSsaSlice(chain(3), 'v0', { direction: 'forward', maxNodes: 3 });
  assert.equal(forward.nodes.length, 3);
  assert.equal(forward.truncated, false);
});

test('PR9993-B4-439: malformed node slots and duplicate sources', () => {
  const ssa = { nodes: [null, 7, { id: 'n1', op: 'mul', dst: 'v1', srcs: ['v0', 'v0'] }, { id: 'n2', op: 'neg', dst: 'v2', srcs: ['v1'] }] };
  const forward = computeIntraSsaSlice(ssa, 'v0', { direction: 'forward' });
  assert.deepEqual(forward.nodes.map((n) => n.id), ['n1', 'n2']);
  assert.equal(forward.edges.filter((e) => e.nodeId === 'n1').length, 1, 'x*x must yield one forward edge, not two');
  const backward = computeIntraSsaSlice({ nodes: [null], phis: [null, { id: 'p', dst: 'v1', incoming: [{ value: 'v0' }] }] }, 'v1');
  assert.deepEqual(backward.boundaryInputs, ['v0']);
});

test('PR9993-B7-441: canonical definitions/uses schema and valueId phi incoming', () => {
  const ssa = {
    definitions: [
      { definitionId: 'd_a', valueId: 'a', kind: 'definition', sourceEntityId: 'node_add', blockId: 'b0' },
      { definitionId: 'd_phi', valueId: 'p', kind: 'phi', incoming: [{ valueId: 'a' }, { valueId: 'arg1' }], blockId: 'b1' },
    ],
    uses: [
      { valueId: 'arg0', sourceEntityId: 'node_add', blockId: 'b0' },
      { valueId: 'p', sourceEntityId: 'node_ret', blockId: 'b1' },
    ],
  };
  const backward = computeIntraSsaSlice(ssa, 'p');
  assert.deepEqual(backward.nodes.map((n) => n.id).sort(), ['d_a', 'd_phi']);
  assert.deepEqual(backward.boundaryInputs.slice().sort(), ['arg0', 'arg1']);
  const forward = computeIntraSsaSlice(ssa, 'arg0', { direction: 'forward' });
  assert.deepEqual(forward.nodes.map((n) => n.id), ['d_a', 'd_phi', 'node_ret']);
  const phiOnly = computeIntraSsaSlice({ phis: [{ id: 'q', dst: 'v9', incoming: [{ valueId: 'v1' }, { valueId: 'v2' }] }] }, 'v9');
  assert.deepEqual(phiOnly.boundaryInputs.slice().sort(), ['v1', 'v2']);
});
