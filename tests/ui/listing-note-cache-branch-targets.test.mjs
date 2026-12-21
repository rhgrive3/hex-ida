// The 解説 note cache on a disassembly chunk must follow the known branch
// targets. A note's text depends on whether its operand is a branch target,
// and computing another row's note can add targets (it merges this chunk's
// and its neighbours' targets into the region set). REG-LISTING-NOTE-CACHE-
// TARGET-GROWTH (review of the per-row note cache, Dec 2026): the cache used
// to adopt the grown set size after each miss, so a note cached before the
// growth in the same paint was served stale on every later frame.
import assert from 'node:assert/strict';
import test from 'node:test';

import { CodeViewer } from '../../js/viewer.js';

function fakeViewer() {
  const ctx = { gen: 1 };
  const targets = new Set();
  const viewer = {
    _regionBranchTargets: targets,
    _cfgBranchTargets: null,
    _program: null,
    _noteEpoch: 0,
    noteStyle: 'plain',
    computed: [],
    _explainCtx: () => ctx,
    _noteFor(row, idx) {
      this.computed.push(idx);
      // Computing row 1 discovers that 0x40 is a branch target.
      if (idx === 1) targets.add('64');
      return idx === 0 ? (targets.has('64') ? 'jumps to a label' : 'jumps to an address') : `note ${idx}`;
    },
  };
  return viewer;
}

const noteFor = (viewer, asmEntry, idx) => CodeViewer.prototype._cachedNoteFor.call(
  viewer, idx, 'arm64', BigInt(idx * 4), 'b', '#0x40', { asmEntry, idx },
);

test('a note cached before the branch targets grew is recomputed on the next paint', () => {
  const viewer = fakeViewer();
  const asmEntry = {};
  // First paint: row 0, then row 1 (which grows the target set).
  assert.equal(noteFor(viewer, asmEntry, 0), 'jumps to an address');
  noteFor(viewer, asmEntry, 1);
  // Next paint: row 0 must now see 0x40 as a branch target.
  assert.equal(noteFor(viewer, asmEntry, 0), 'jumps to a label');
});

test('with stable branch targets the notes come from the cache', () => {
  const viewer = fakeViewer();
  const asmEntry = {};
  noteFor(viewer, asmEntry, 0);
  noteFor(viewer, asmEntry, 1);
  noteFor(viewer, asmEntry, 0);
  noteFor(viewer, asmEntry, 1);
  const computedBefore = viewer.computed.length;
  for (let frame = 0; frame < 3; frame++) {
    assert.equal(noteFor(viewer, asmEntry, 0), 'jumps to a label');
    assert.equal(noteFor(viewer, asmEntry, 1), 'note 1');
  }
  assert.equal(viewer.computed.length, computedBefore, 'no recomputation once the targets settled');
});
