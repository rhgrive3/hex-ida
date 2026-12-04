import test from 'node:test';
import assert from 'node:assert/strict';
import { pagedReader } from '../../../js/objc-legacy.js';

const PAGE = 65536;
const data = new Uint8Array(PAGE * 2).fill(17);
data.set([65, 0, 66, 67], PAGE - 2);
const read = async (addr, len) => data.slice(Number(addr), Number(addr) + len);

test('cached string terminator must not truncate a subsequent binary read', async () => {
  const get = pagedReader(read);
  await get(0n, 1);
  const text = await get(BigInt(PAGE - 2), 4, true);
  assert.equal(text[0], 65);
  assert.equal(text[1], 0);
  assert.deepEqual(await get(BigInt(PAGE - 2), 4, 'bytes'), Uint8Array.of(65, 0, 66, 67));
  assert.deepEqual(await get(BigInt(PAGE - 2), 4), Uint8Array.of(65, 0, 66, 67));
});

test('strict and soft reads preserve distinct EOF contracts with warm cache', async () => {
  const get = pagedReader(read);
  await get(BigInt(PAGE), 1);
  assert.equal(await get(BigInt(data.length - 2), 4), null);
  assert.deepEqual(await get(BigInt(data.length - 2), 4, 'bytes'), Uint8Array.of(17, 17));
  assert.equal(await get(BigInt(data.length - 2), 4), null);
});

test('cancel during cross-page read cannot publish partial or cached bytes', async () => {
  const controller = new AbortController();
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const get = pagedReader(async (addr, len) => {
    if (addr >= BigInt(PAGE)) { start(); await gate; }
    return read(addr, len);
  }, PAGE, 2, { signal: controller.signal });
  await get(0n, 1);
  const pending = get(BigInt(PAGE - 2), 4, 'bytes');
  await started;
  controller.abort();
  release();
  assert.equal(await pending, null);
  assert.equal(await get(0n, 1), null);
});
