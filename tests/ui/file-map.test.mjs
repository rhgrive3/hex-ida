/*
 * REG-WORKBENCH-FRAME: the map of the code. Its columns must name the function
 * their first byte belongs to, also above 2^53 and for starts outside the region.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { floorIndex, mapColumns } from '../../js/ui/file-map.js';

const columns = (starts, from, size, width) => [...mapColumns({ starts: BigUint64Array.from(starts), from, size, width })];

test('each column shows the function that holds its first byte', () => {
  assert.deepEqual(columns([0x100n, 0x120n, 0x180n], 0x100n, 0x100n, 8), [0, 1, 1, 1, 2, 2, 2, 2]);
});

test('bytes before the first function belong to none, even after another section', () => {
  assert.deepEqual(columns([0x10n, 0x140n], 0x100n, 0x80n, 4), [-1, -1, 1, 1]);
});

test('addresses above 2^53 are not rounded', () => {
  const base = 0xffff_fff0_0000_0000n;
  assert.deepEqual(columns([base, base + 3n], base, 4n, 4), [0, 0, 0, 1]);
});

test('no functions, no room and no bytes draw nothing', () => {
  assert.deepEqual(columns([], 0n, 16n, 3), [-1, -1, -1]);
  assert.deepEqual(columns([0n], 0n, 16n, 0), []);
  assert.deepEqual(columns([0n], 0n, 0n, 2), [-1, -1]);
  assert.equal(floorIndex([], 1n), -1);
});

test('the cost follows the width, not the number of functions', () => {
  let reads = 0;
  const count = 1_000_000;
  const starts = new Proxy({ length: count }, { get: (target, key) => (key === 'length' ? count : (reads++, BigInt(Number(key)) * 16n)) });
  mapColumns({ starts, from: 0n, size: BigInt(count) * 16n, width: 1000 });
  assert.ok(reads <= 1001 * 21, String(reads));
});
