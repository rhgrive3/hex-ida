import assert from 'node:assert/strict';
import test from 'node:test';
import { foldAutoShapes, autoShapeIndex } from '../js/analysis/auto-shapes-wasm.js';
import { foldShapes, byGoal, evidenceFor } from '../js/shapes.js';

test('object identity, transfers, clamps, duplicate sites, opposite roles and truncated scans', () => {
  let seed = 4567;
  const random = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (const count of [0,1,9,250,1200,8500]) {
    const rows = f => Array.from({length:count}, f);
    const scan = {
      count, capped:count>1000,
      addr:rows(() => (1n << 63n) + BigInt(random(343))), disp:rows(() => random(61)*4),
      size:rows(() => [2,4,8][random(3)]), flags:rows(() => random(31)), amtKind:rows(() => random(4)),
      amtDisp:rows(() => random(45)*4), span:rows(() => random(330)), amtSpan:rows(() => random(230)),
      amtSize:rows(() => [2,4,8][random(3)]),
      baseIdentity:rows(() => [undefined, 'Foo', 'Bar', 0xffffffffn][random(4)]),
      amtBaseIdentity:rows(() => [null, 'Foo', 'Bar'][random(3)]),
    };
    const expected = foldShapes(scan), actual = foldAutoShapes(scan);
    assert.deepEqual(Array.from(actual),Array.from(expected));
    const index = autoShapeIndex(actual);
    for (const id of ['attack','damage','hp','stamina','money','score','cooldown','item','level','other']) {
      assert.deepEqual(index.byGoal(id,64),byGoal(expected,id,64),id+' seeds for '+count);
      for (let offset = 0; offset < 260; offset+=4) {
        assert.deepEqual(index.evidence(offset,id),evidenceFor(expected,offset,id),id+' at '+offset+' for '+count);
      }
    }
  }
});
