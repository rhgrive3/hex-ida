import assert from 'node:assert/strict';
import test from 'node:test';
import { DirtyConeIndex } from '../../js/analysis/types/core/dirty-cone.js';

test('#9993 dirty cone searches both directions independently and visits each function once', () => {
  const cone = new DirtyConeIndex();
  for (const [a, b] of [['root','joint'],['joint','root'],['joint','child'],['parent','joint'],
    ['opaque','root'],['root','opaque']]) cone.addCallEdge(a, b);
  cone.setPolymorphic('opaque');
  const r = cone.computeDirtyCone('root', { maxNodes: 4, syncBudget: 2 });
  assert.deepEqual(r.ordered, ['root','joint','parent','child']);
  assert.deepEqual(r.syncWave, ['root','joint']);
  assert.deepEqual(r.asyncWave, ['parent','child']);
  assert.deepEqual(r.blockedByPolymorphic, ['opaque']);
  assert.equal(r.distances.get('child'), 2);
  assert.equal(r.truncated, false);
});

test('#9993 dirty cone uses exact global IDs and removes all edges for overlapping ranges only', () => {
  const cone = new DirtyConeIndex();
  const big = 9007199254740993n;
  cone.addGlobalRef('0x20000000000001', 'edit');
  cone.addGlobalRef(big, 'keep');
  cone.removeGlobalRef(big.toString(), 'keep');
  assert.deepEqual(cone.computeDirtyCone({ kind: 'global', va: big }).ordered, ['edit']);
  assert.deepEqual(cone.computeDirtyCone({ kind: 'global', va: big - 1n }).ordered, []);
  cone.addCallEdge('before','edit');
  cone.addCallEdge('edit','after');
  cone.addStructRef(7,'edit');
  cone.addStructRef(7,'keep');
  cone.setPinMask('edit', 1);
  cone.setPolymorphic('edit');
  const ranges = [
    { funcId: 'before', startVa: 0n, endVa: 4n },
    { funcId: 'edit', startVa: 4n, endVa: 16n },
    { funcId: 'after', startVa: 16n, endVa: 20n },
  ];
  assert.deepEqual(cone.invalidateAddressRange(8n,8n,ranges), []);
  assert.deepEqual(cone.invalidateAddressRange(16n,4n,ranges), []);
  assert.deepEqual(cone.invalidateAddressRange(4n,16n,ranges), ['edit']);
  assert.deepEqual(cone.computeDirtyCone({ kind: 'global', va: big }).ordered, []);
  assert.deepEqual(cone.computeDirtyCone({ kind: 'struct', structId: 7 }).ordered, ['keep']);
  assert.deepEqual(cone.computeDirtyCone('before').ordered, ['before']);
  assert.deepEqual(cone.computeDirtyCone('after').ordered, ['after']);
  assert.equal(cone.pinMasks.has('edit'), false);
  assert.equal(cone.polymorphicFuncs.has('edit'), false);
});
