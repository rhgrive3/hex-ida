import assert from 'node:assert/strict';
import test from 'node:test';
import { asByteSource, openBinarySource } from '../../js/binary/index.js';
import { prefetchELFRanges } from '../../js/binary/elf-prefetch.js';
import { createEngineClient } from '../../js/platform/engine-worker-client.js';
import {
  clearBinaryStore, createWorkerMessageDispatcher, getBinaryStoreStats, getStoredBinary,
} from '../../js/platform/engine-worker.js';
import { makeElf64Fixture } from '../universal-binary.mjs';

test('REG-ELF-PREFETCH-READS counts physical reads before fetching a split table', async () => {
  const bytes = makeElf64Fixture();
  new DataView(bytes.buffer).setUint16(60, 4096, true);
  let reads = 0;
  const source = asByteSource({
    size: 128n << 20n,
    maxReadLength: 64,
    async read(offset, length) {
      reads++;
      const block = new Uint8Array(length);
      block.set(bytes.subarray(Number(offset), Number(offset) + length));
      return block;
    },
  });
  await assert.rejects(prefetchELFRanges(source, bytes.subarray(0, 16), { maxReads: 4 }),
    /ELF prefetch read budget exceeded/);
  assert.equal(reads, 2, 'header and program table fit, the 4096-page section table must not start');
  const image = await openBinarySource(makeElf64Fixture(), { source: { maxReadLength: 32 } });
  assert.equal(image.imports[0].name, 'puts', 'valid split metadata must still decode');
});

test('REG-ELF-DYNAMIC prefetch ignores unrelated tags and preserves the first DT_STRTAB', async () => {
  const bytes = new Uint8Array(2 ** 20);
  bytes.set(makeElf64Fixture().subarray(0, 120));
  const dv = new DataView(bytes.buffer);
  dv.setBigUint64(40, 0n, true);
  dv.setUint16(60, 0, true);
  dv.setUint16(62, 0, true);
  dv.setUint16(56, 2, true);
  // Extend PT_LOAD and add a second program header for PT_DYNAMIC.
  dv.setBigUint64(96, BigInt(bytes.length - 256), true);
  dv.setUint32(120, 2, true);
  dv.setBigUint64(128, 256n, true);
  dv.setBigUint64(152, 32768n * 16n, true);
  for (let i = 0; i < 32764; i++) dv.setBigUint64(256 + i * 16, BigInt(100 + i), true);
  const strings = bytes.length - 256;
  const va = 0x401000n + BigInt(strings - 256);
  let pos = 256 + 32764 * 16;
  for (const [tag, value] of [[5n, va], [5n, va + 64n], [10n, 12n]]) {
    dv.setBigUint64(pos, tag, true);
    dv.setBigUint64(pos + 8, value, true);
    pos += 16;
  }
  const ranges = await prefetchELFRanges(asByteSource(bytes), bytes.subarray(0, 16));
  assert.ok(ranges.some(r => r.offset === BigInt(strings) && r.bytes.length === 12));
  assert.ok(!ranges.some(r => r.offset === BigInt(strings + 64)));
});

test('REG-WORKER-BYTE-WINDOW transfers only the selected bytes without detaching their parent', async () => {
  let received;
  const client = createEngineClient({ workerFactory: () => {
    let reply;
    return {
      onMessage(fn) { reply = fn; },
      onError() {},
      terminate() {},
      postMessage(msg, transfer) {
        received = structuredClone(msg, { transfer }).args.bytes;
        reply({ type: 'result', id: msg.id, ok: true });
      },
    };
  } });
  try {
    const parent = new Uint8Array(1024 * 1024);
    parent.set([7, 8, 9], 100);
    for (const offset of [100, 0]) {
      const view = parent.subarray(offset, offset + 3);
      assert.equal((await client.loadBinary('window', view)).ok, true);
      assert.equal(parent.byteLength, 1024 * 1024);
      assert.deepEqual(received, view);
      assert.equal(received.buffer.byteLength, 3);
    }
  } finally {
    await client.dispose();
  }
});

test('REG-WORKER-BYTE-WINDOW direct loads cannot pin unaccounted backing stores', async () => {
  const replies = [];
  const dispatcher = createWorkerMessageDispatcher(msg => replies.push(msg));
  clearBinaryStore();
  try {
    const parent = new Uint8Array(1024 * 1024);
    parent.set([1, 2, 3], 8);
    const bytes = new DataView(parent.buffer, 8, 3);
    await dispatcher.handleMessage({ type: 'call', id: 1, method: 'binary.load', args: { bytes } });
    assert.equal(replies[0].ok, true);
    const stored = getStoredBinary('default');
    assert.deepEqual([...stored], [1, 2, 3]);
    assert.equal(stored.buffer.byteLength, getBinaryStoreStats().bytes);
    const whole = Uint8Array.of(4, 5);
    await dispatcher.handleMessage({ type: 'call', id: 2, method: 'binary.load', args: { bytes: whole } });
    assert.equal(getStoredBinary('default').buffer, whole.buffer, 'whole buffers stay zero-copy');
  } finally {
    clearBinaryStore();
  }
});

test('large sparse loaders, bounded malformed headers and WASM reopen after cancellation', async () => {
  const { stressLargeFiles } = await import('../../tools/perf/large-binary-memory.mjs');
  const { cases } = await stressLargeFiles({ count: 1024, cycles: 2 });
  assert.equal(cases.length, 11);
  const [complete, first, second, reopened] = cases.slice(-4);
  assert.equal(complete.strings, 1024);
  assert.ok(first.bytesRead < complete.bytesRead);
  assert.equal(second.bytesRead, first.bytesRead);
  assert.equal(reopened.calls, 1024);
  assert.equal(reopened.bytesRead, complete.bytesRead);
});
