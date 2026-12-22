/*
 * REG-FINDING-TO-CODE: which instruction a finding leads to.
 *
 * Failing input: the sample's HP finding (BattleManager._hp, no address) had
 * no way to the code although its evidence names 0x1000004AC in applyDamage:.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { findingCodeSite } from '../../js/ui/finding-site.js';

const FN = 0x100000490n;
const OTHER = 0x100000440n;
const ownerStart = (a) => (a >= FN && a < 0x1000004e0n ? FN : a >= OTHER && a < 0x100000450n ? OTHER : null);
const at = (claim) => findingCodeSite(claim, { ownerStart });
const field = (top) => ({ address: null, source: { top: { kind: 'field', ...top } } });

test('a field opens the update that confirmed it', () => {
  assert.deepEqual(at(field({ sites: [{ addr: FN, loads: 1, stores: 2, rmw: [{ store: { address: 0x1000004acn } }] }] })), { address: 0x1000004acn, functionStart: FN });
  assert.deepEqual(at(field({ evidence: [{ code: 'access-verified', detail: { addr: FN, stores: 1 } }, { code: 'rmw-verified', detail: { addr: FN, address: 0x1000004acn } }] })), { address: 0x1000004acn, functionStart: FN });
});

test('a write is preferred to a read, and a restored report may hold text addresses', () => {
  assert.equal(at(field({ evidence: [{ code: 'getter-verified', detail: { addr: OTHER } }, { code: 'setter-verified', detail: { addr: FN } }] })).functionStart, FN);
  assert.equal(at(field({ sites: [{ addr: OTHER, loads: 1, stores: 0 }, { addr: '0x100000490', stores: 1 }] })).functionStart, FN);
});

test('a function opens at its recorded update, or at its start', () => {
  const evidence = [{ code: 'fn-field-rmw-clamped', detail: { fields: [{ loadAddr: 0x10000049cn, storeAddr: 0x1000004acn }] } }];
  assert.deepEqual(at({ address: FN, source: { top: { kind: 'function', evidence } } }), { address: 0x1000004acn, functionStart: FN });
  assert.deepEqual(at({ address: FN, source: {} }), { address: FN, functionStart: FN });
});

test('an address is never borrowed or guessed', () => {
  // The update lies in another function than the one it is recorded for.
  assert.equal(at(field({ sites: [{ addr: OTHER, stores: 1, rmw: [{ store: { address: 0x1000004acn } }] }] })), null);
  assert.deepEqual(at({ address: OTHER, source: { top: { kind: 'function', evidence: [{ code: 'fn-field-rmw', detail: { fields: [{ storeAddr: 0x1000004acn }] } }] } } }), { address: OTHER, functionStart: OTHER });
  // Outside every known function, no evidence, and a ranked alternative only.
  assert.equal(at(field({ sites: [{ addr: 0x5000n, stores: 1 }] })), null);
  assert.equal(at({ address: null, source: { top: { kind: 'field' }, best: { addr: FN } } }), null);
  assert.equal(at({ address: null, source: { top: { kind: 'field', sites: [{ addr: -1 }, { addr: 'x' }, null] } } }), null);
  assert.equal(at({ address: null, source: null }), null);
});
