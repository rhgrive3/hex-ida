/** REG-ABORT-LISTENER-CHURN: one native listener per signal, not one per read. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { onSignalAbort } from '../../js/analysis/producer-wait.js';
import { RangeReader } from '../../js/bytesource/range-reader.js';

function counted(controller = new AbortController()) {
  const { signal } = controller, counts = { added:0, live:0 };
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args) => { counts.added++; counts.live++; add(...args); };
  signal.removeEventListener = (...args) => { counts.live--; remove(...args); };
  return { controller, signal, counts };
}
const turn = () => new Promise(resolve => setTimeout(resolve, 5));

test('1,000 page reads under one signal share a listener and release it', async () => {
  const { signal, counts } = counted();
  const reader = new RangeReader({ size:1000 * 4096, readRaw:async (_, length) => new Uint8Array(length) },
    { pageSize:4096, maxCachedBytes:4096 });
  for (let i = 0; i < 1000; i++) await reader.read(i * 4096, 16, { signal });
  assert.ok(counts.added <= 20, `${counts.added} listeners for 1,000 reads`);
  await turn();
  assert.equal(counts.live, 0, 'nothing may stay on a signal that outlives the reads');
});

test('an abort reaches every waiting read, and only those', async () => {
  const { controller, signal } = counted();
  const seen = [];
  onSignalAbort(signal, () => seen.push('released'))();
  let releaseThird = () => {};
  onSignalAbort(signal, () => { seen.push('first'); releaseThird(); });
  onSignalAbort(signal, () => seen.push('second'));
  releaseThird = onSignalAbort(signal, () => seen.push('third'));
  controller.abort();
  assert.deepEqual(seen, ['first', 'second']);
  onSignalAbort(signal, () => seen.push('late'));
  assert.deepEqual(seen, ['first', 'second', 'late']);
});

test('aborting a pending page read rejects it and cancels its producer', async () => {
  const { controller, signal } = counted();
  let producer;
  const reader = new RangeReader({ size:8192, readRaw:(_, __, inner) => new Promise((resolve, reject) => {
    producer = inner;
    inner.addEventListener('abort', () => reject(inner.reason), { once:true });
  }) }, { pageSize:4096 });
  const pending = reader.read(0, 16, { signal });
  await turn();
  controller.abort(new Error('closed'));
  await assert.rejects(pending, { reason:'aborted' });
  assert.equal(producer.aborted, true);
});
