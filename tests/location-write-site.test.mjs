import assert from 'node:assert/strict';
import test from 'node:test';
import { writeSites } from '../js/pinpoint/location-function.js';

const program = { functionStartOf: (addr) => addr & ~0xfffn };

test('REG-LOCATION-WRITE-SITE a proven register-offset write is listed once with its function', () => {
  const update = { store: { address: 0x1010n } };
  const found = writeSites({ sites: [], updates: [update, update] }, program, null);
  assert.deepEqual(found.map((s) => [s.addr, s.first, s.stores]), [[0x1000n, 0x1010n, 1]]);
});

test('REG-LOCATION-WRITE-SITE scanned writers are kept and never repeated', () => {
  const sites = [{ addr: 0x1000n, first: 0x100cn, addrs: [0x100cn, 0x1010n], loads: 1, stores: 1 }];
  assert.equal(writeSites({ sites, updates: [{ store: { address: 0x1010n } }] }, program, null), sites);
  assert.deepEqual(writeSites({ sites, updates: [{ store: { address: 0x2010n } }] }, program, null).map((s) => s.addr),
    [0x1000n, 0x2000n]);
  // The function reads the value elsewhere: it stays one row and now writes.
  const reader = { addr: 0x1000n, first: 0x100cn, addrs: [0x100cn], loads: 1, stores: 0 };
  const [only, ...rest] = writeSites({ sites: [reader], updates: [{ store: { address: 0x1010n } }] }, program, null);
  assert.deepEqual([only.stores, only.loads, only.firstStore, rest.length], [1, 1, 0x1010n, 0]);
  assert.deepEqual(writeSites(null, program, null), []);
});

test('REG-LOCATION-RANGE-ONLY keeps distinct writes without guessing their function', () => {
  const updates = [0x1010n, 0x1014n].map((address) => ({ store: { address } }));
  const ranges = { functionRange: (start) => ({ start, end: start + 0x40n }) };
  const sites = writeSites({ updates }, ranges, null);
  assert.deepEqual(sites.map((s) => [s.addr, s.firstStore, s.stores]),
    [[null, 0x1010n, 1], [null, 0x1014n, 1]]);
  const broken = { functionStartOf() { throw new Error('lookup failed'); } };
  assert.throws(() => writeSites({ updates }, broken, null), /lookup failed/);
});
