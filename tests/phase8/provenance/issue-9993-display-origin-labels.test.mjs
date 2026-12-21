import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRenderProvenance, validateRenderProvenance } from '../../../js/decompiler/phase8/render-provenance.js';

const show = (item, reasons = []) => validateRenderProvenance({
  version:1, entities:{ apple:item }, ledger:[], reasons,
});
const row = { entityKey:'apple', origins:{ addresses:[] }, complete:true, reasons:[] };

test('#9993 B257: the display history sorts numeric origin labels and keeps a precise duplicate', () => {
  for (const addresses of [[10, 2n, 3, 10n, 2], [2, 10n, 10, 3, 2n]]) {
    const origin = { addresses, rows:[1], ir:[], ssaDefs:[], ssaUses:[] };
    const map = buildRenderProvenance({
      snapshotId:'fruit',
      result:{
        semantic:true, ir:{ values:[], blocks:[] },
        lines:[{ kind:'stmt', text:'Apple', source:origin }],
        phase8Projection:{ version:1, transformCount:1, transforms:[
          { kind:'rewrite', before:'Pear', after:'Apple', proof:'display fixture', origin, targets:[] },
        ] },
      },
    });
    assert.deepEqual(map.ledger[0].origin.addresses, [2n, 3, 10n]);
    assert.equal(validateRenderProvenance(map).state, 'complete');
  }
});

test('#9993 B257: absent origins are not an explicitly empty origin list', () => {
  assert.equal(show(row).state, 'complete');
  const { origins, ...withoutOrigins } = row;
  for (const item of [withoutOrigins, { ...row, origins:null }, { ...row, origins:{} },
    { ...row, origins:{ addresses:'fruit' } }]) {
    const status = show(item);
    assert.equal(status.state, 'incomplete');
    assert.deepEqual(status.reasons, ['invalid-entity-origins']);
    assert.equal(status.entityStates[0].entityKey, row.entityKey);
  }
});

test('#9993 B257: reason captions are not split into characters or discarded with the row', () => {
  for (const reasons of ['apple', 1, {}]) {
    assert.deepEqual(show(row, reasons).reasons, ['invalid-reasons']);
    const status = show({ ...row, complete:false, reasons });
    assert.equal(status.state, 'incomplete');
    assert.deepEqual(status.reasons, ['invalid-entity-reasons', 'provenance-loss']);
    assert.deepEqual(status.entityStates, [{ entityKey:'apple', complete:false, reasons:[] }]);
  }
  const valid = show({ ...row, complete:false, reasons:['fruit'] }, ['pear']);
  assert.deepEqual(valid.reasons, ['pear', 'provenance-loss', 'fruit']);
  assert.deepEqual(valid.entityStates[0].reasons, ['fruit']);
});

test('#9993 B257: a missing display row retains its place without claiming completeness', () => {
  for (const item of [null, [], 'pear', 1]) {
    const status = show(item);
    assert.equal(status.state, 'incomplete');
    assert.deepEqual(status.reasons, ['invalid-entity']);
    assert.deepEqual(status.entityStates, [{ entityKey:null, complete:false, reasons:[] }]);
  }
});
