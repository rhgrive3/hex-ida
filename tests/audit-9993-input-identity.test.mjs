import assert from 'node:assert/strict';
import test from 'node:test';
import { setSyncAddress, syncAddressFor, nodeIndexForAddress } from '../js/ui/view-sync.js';
import { decompilerSourceAddresses, decompilerSourceRows, indexDecompilerInstructions } from '../js/decompiler/provenance.js';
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

function slot(id, key, offset) {
  return { id, kind: 'local', reg: 'tmp', stackSlot: { key, offset }, def: { op: 'load' }, uses: [] };
}

test('audit batch 4: signed stack offsets have distinct names, invalid offsets fall back, and duplicate names get suffixes', () => {
  const values = [slot(1, 'positive', 16), slot(2, 'negative', '-16'), slot(3, 'invalid', 'dynamic'),
    slot(4, 'duplicate', 16n), slot(5, 'other', 12.5), slot(6, 'unsafe', Number.MAX_SAFE_INTEGER + 1)];
  const { groups } = recoverHighVariables({ values }, {});
  assert.deepEqual(groups.map(g => g.name),
    ['local_10', 'local_neg_10', 'local_3', 'local_10_2', 'local_5', 'local_6']);
  assert.deepEqual(groups.map(g => g.nameConfidence), [0.82, 0.82, 0.45, 0.82, 0.45, 0.45]);
});

test('audit batch 4: a known type upgrades the same slot, but an unknown type cannot replace it', () => {
  const unknown = { kind: 'unknown', name: 'unresolved_hint' };
  const u32 = { kind: 'integer', bits: 32, name: 'uint32_t' };
  const values = [slot(1, 'same', 24), slot(2, 'same', 24), slot(3, 'same', 24), slot(4, 'other', 32)];
  const types = { values: new Map([[1, unknown], [2, u32], [3, unknown], [4, unknown]]) };
  const { groups, valueToGroup } = recoverHighVariables({ values }, types);
  assert.equal(groups[0].type, u32);
  assert.equal(groups[1].type, unknown);
  assert.equal(valueToGroup.get(1), valueToGroup.get(2));
  assert.equal(valueToGroup.get(2), valueToGroup.get(3));
  assert.notEqual(valueToGroup.get(3), valueToGroup.get(4));
});

test('audit batch 4: incompatible concrete types on a reused slot remain distinct', () => {
  const values = [slot(1, 'same', 24), slot(2, 'same', 24)];
  const types = { values: new Map([
    [1, { kind: 'integer', bits: 32, name: 'uint32_t' }],
    [2, { kind: 'pointer', bits: 64, name: 'void *' }],
  ]) };
  const { groups, valueToGroup } = recoverHighVariables({ values }, types);
  assert.equal(groups.length, 2);
  assert.notEqual(valueToGroup.get(1), valueToGroup.get(2));
});

test('#10172: the classic assembly view matches exact addresses before relative rows', () => {
  const a = { address: 0x1000042d0n, row: 180 };
  const b = { address: 0x1000042d4n, row: 181 };
  const lookup = indexDecompilerInstructions([a, b]);
  assert.deepEqual(lookup({ source: { addresses: [b.address, a.address], rows: [1, 0] } }), [a, b]);
  assert.deepEqual(lookup({ addr: String(b.address), row: a.row }), [b]);
  assert.deepEqual(lookup({ addr: 0x200n, row: a.row }), []);
  assert.deepEqual(lookup({ addr: 2 ** 53, row: a.row }), []);
  assert.deepEqual(lookup({ row: a.row }), [a]);
  assert.deepEqual(indexDecompilerInstructions([a, { ...a }])({ addr: a.address }), []);
});
