import assert from 'node:assert/strict';
import test from 'node:test';
import { setSyncAddress, syncAddressFor, nodeIndexForAddress } from '../js/ui/view-sync.js';
import { decompilerSourceAddresses, decompilerSourceRows } from '../js/decompiler/provenance.js';
import { recoverHighVariables } from '../js/decompiler/types/high-variables.js';
import { buildPatchInput } from '../js/ui/patch-studio-model.js';

test('#9993: graph sync refuses negative function and non-address text', () => {
  const app = {};
  setSyncAddress(app, '0x1000', '4100');
  assert.equal(syncAddressFor(app, 4096), 4100n);
  for (const invalid of [-1n, -1, '-1', '+4096', '0b1000000000000', '0o10000', 2 ** 53]) {
    setSyncAddress(app, invalid, 4104n);
    assert.equal(syncAddressFor(app, 4096), 4100n);
    assert.equal(syncAddressFor(app, invalid), null);
  }
  assert.equal(nodeIndexForAddress([{addr:-2n}], -1n), -1);
  assert.equal(nodeIndexForAddress([{addr:0n},{addr:16n}], '0X10'), 1);
});

test('#9993: exact source addresses refuse rounded numbers and coercible objects', () => {
  const exact = 9007199254740993n;
  assert.deepEqual(decompilerSourceAddresses({source:{addresses:[2 ** 53, exact, String(exact), [12], false, ' ', 4, -1n]}}), [-1n, 4n, exact]);
});

test('#9993: source rows refuse rounded or object-coerced identities', () => {
  assert.deepEqual(decompilerSourceRows({source:{rows:[2 ** 53, 9007199254740993n, '9007199254740993', [12], false, ' ', '7', 4n, 4, '4']}}), [4,7]);
});

test('#9993: unsafe stack offset does not create a high-confidence stack name', () => {
  const make = (offset) => recoverHighVariables({values:[{id:1,kind:'local',reg:'tmp',stackSlot:{key:'slot',offset},def:{op:'load'},uses:[]}]},{}).groups[0];
  assert.equal(make(2 ** 53).nameEvidence, 'conservative local');
  assert.equal(make(9007199254740993n).name, 'local_20000000000001');
  assert.equal(make(-16).name, 'local_neg_10');
  assert.equal(make('0x10').name, 'local_10');
});

test('#9993: each separate hex token must contain complete bytes', () => {
  const opts = {alignment:1};
  for (const input of ['a b','0x1 0x2','123 456']) assert.equal(buildPatchInput('hex',input,0n,opts).ok,false);
  for (const input of ['12 34','0x12,0x34','1234']) {
    const result = buildPatchInput('hex',input,0n,opts);
    assert.equal(result.ok,true);
    assert.deepEqual(Array.from(result.bytes),[0x12,0x34]);
  }
});
