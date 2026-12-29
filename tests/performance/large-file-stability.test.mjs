import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { asByteSource, openBinarySource } from '../../js/binary/index.js';
import { parseSourceRanges } from '../../js/binary/source-reader.js';
import { readBoundedRange } from '../../js/binary/source.js';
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
  const partial = await prefetchELFRanges(source, bytes.subarray(0, 16), { maxReads: 4 });
  assert.deepEqual(partial.map(r => [r.offset, r.bytes.length]), [[0n, 16], [0n, 64], [64n, 56]]);
  assert.equal(reads, 2, 'header and program table fit, the 4096-page section table must not start');
  const image = await openBinarySource(makeElf64Fixture(), { source: { maxReadLength: 32 } });
  assert.equal(image.imports[0].name, 'puts', 'valid split metadata must still decode');
});

for (const [maxReads, maxCachedBytes, phoff = 0x40] of [[1, 2048], [2, 2048], [3, 1024], [2, 2048, 0xc0]]) {
  test(`REG-ELF-PREFIX-WINDOW e_phoff=${phoff} with ${maxReads} read budget and ${maxCachedBytes} cache bytes`, async () => {
    const bytes = makeElf64Fixture();
    if (phoff !== 0x40) {
      bytes.copyWithin(phoff, 0x40, 0x40 + 56);
      bytes.fill(0, 0x40, 0x40 + 56);
      new DataView(bytes.buffer).setBigUint64(32, BigInt(phoff), true);
    }
    const reads = [];
    const source = asByteSource({
      size: bytes.length, maxReadLength: 1024,
      async read(offset, length) {
        reads.push([offset, length]);
        return bytes.slice(Number(offset), Number(offset) + length);
      },
    });
    const image = await openBinarySource(source, { ranges: { maxCachedBytes, maxReads } });
    assert.equal(image.imports[0].name, 'puts');
    const stats = image.metadata.sourceReads;
    assert.ok(stats.requests <= maxReads);
    assert.ok(stats.cachedBytes <= maxCachedBytes);
    assert.equal(stats.cacheBudgetExhausted, false);
    assert.equal(reads.length, 1 + maxReads + stats.requests, 'one probe, bounded prefetch and one parser budget');
    assert.ok(reads.every(([, length]) => length <= 1024));
    if (phoff === 0xc0) {
      assert.deepEqual(reads[2], [0xc0n, 56]);
      assert.equal(reads[3][0], 0xf8n, 'read from the gap after the program header');
    }
  });
}

test('REG-ELF-WHOLE-GAP fills the smaller gap on the second miss with e_phoff=0x600', async () => {
  const bytes = new Uint8Array(2048);
  bytes.set(makeElf64Fixture());
  bytes.copyWithin(0x600, 0x40, 0x40 + 56);
  bytes.fill(0, 0x40, 0x40 + 56);
  new DataView(bytes.buffer).setBigUint64(32, 0x600n, true);
  const reads = [];
  const image = await openBinarySource({
    size: bytes.length, maxReadLength: 1024,
    async read(offset, length) {
      reads.push([offset, length]);
      return bytes.slice(Number(offset), Number(offset) + length);
    },
  }, { ranges: { maxReads: 2, maxCachedBytes: 2048 } });
  assert.equal(image.imports[0]?.name, 'puts');
  assert.equal(image.metadata.sourceReads.cacheBudgetExhausted, false);
  assert.equal(image.metadata.sourceReads.requests, 2);
  assert.ok(image.metadata.sourceReads.cachedBytes <= 2048);
  assert.deepEqual(reads.slice(-2), [
    [0x280n, 0x600 - 0x280], // start at the miss and stop at the cached program header
    [0x40n, 0x280 - 0x40], // the entire remaining gap fits
  ]);
});

test('REG-ELF-READ-AHEAD a partial seed cannot displace the last byte of a requested window', async () => {
  const bytes = new Uint8Array(0x2000);
  bytes[0x67f] = 42;
  const source = asByteSource(bytes, { maxReadLength: 1024 });
  const image = await parseSourceRanges(source, sparse => {
    sparse.viewAt(0x280n, 4);
    const last = sparse.subarray(0x67fn, 0x680n)[0];
    return { last, metadata: {}, attachSource() {} };
  }, {}, {
    initial: [{ offset: 0xc0n, bytes: bytes.slice(0xc0, 0xf8) }],
    partialPrefetch: { offset: 0x280n, length: 384, readAhead: 0 }, maxReads: 1, maxCachedBytes: 2048,
  });
  assert.equal(image.last, 42);
  assert.equal(image.metadata.sourceReads.requests, 1);
});

function relocatedElfFixture(shstrtab, dynsym) {
  const bytes = new Uint8Array(0x2000);
  bytes.set(makeElf64Fixture());
  const dv = new DataView(bytes.buffer);
  bytes.copyWithin(0xc0, 0x40, 0x40 + 56);
  bytes.fill(0, 0x40, 0x40 + 56);
  dv.setBigUint64(32, 0xc0n, true);
  for (const [index, offset] of [[5, shstrtab], [3, dynsym]]) {
    const section = 0x280 + index * 64;
    const start = Number(dv.getBigUint64(section + 24, true));
    if (start === offset) continue;
    const length = Number(dv.getBigUint64(section + 32, true));
    bytes.copyWithin(offset, start, start + length);
    bytes.fill(0, start, start + length);
    dv.setBigUint64(section + 24, BigInt(offset), true);
  }
  return bytes;
}

test('REG-ELF-READ-AHEAD leaves cache for the next table after a short prefetch', async () => {
  const image = await openBinarySource(relocatedElfFixture(0x520, 0x160), {
    source: { maxReadLength: 800 }, ranges: { maxReads: 2, maxCachedBytes: 1024 },
  });
  assert.equal(image.imports[0]?.name, 'puts');
  assert.ok(image.metadata.sourceReads.cachedBytes <= 1024);
  assert.equal(image.metadata.sourceReads.cacheBudgetExhausted, false);
});

test('REG-ELF-READ-AHEAD preserves the section name table and distant dynamic symbols', async () => {
  const bytes = relocatedElfFixture(0x520, 0x1000);
  const reads = [];
  const image = await openBinarySource({
    size: bytes.length, maxReadLength: 1024,
    async read(offset, length) {
      reads.push([Number(offset), length]);
      return bytes.slice(Number(offset), Number(offset) + length);
    },
  }, { ranges: { maxReads: 2, maxCachedBytes: 2048 } });
  assert.equal(image.imports[0]?.name, 'puts');
  const stats = image.metadata.sourceReads;
  assert.equal(stats.cacheBudgetExhausted, false);
  assert.ok(stats.requests <= 2 && stats.cachedBytes <= 2048);
  assert.ok(reads.length <= 5 && reads.every(([, length]) => length <= 1024));
  assert.ok(reads.some(([start, length]) => start <= 0x280 && start + length >= 0x520 + 42),
    'section headers and .shstrtab must fit in one read');
});

test('REG-ELF-PREFETCH-PARTIAL preserves a split section table at EOF for the fallback parser', async () => {
  const bytes = makeElf64Fixture();
  const size = 128n << 20n;
  const table = size - 384n;
  new DataView(bytes.buffer).setBigUint64(40, table, true);
  const reads = [];
  const source = asByteSource({
    size, maxReadLength: 256,
    async read(offset, length) {
      reads.push([offset, length]);
      const block = new Uint8Array(length);
      if (offset < 0x280n) block.set(bytes.subarray(Number(offset), Math.min(0x280, Number(offset) + length)));
      if (offset + BigInt(length) > table) {
        const delta = Number(offset - table);
        block.set(bytes.subarray(0x280 + Math.max(0, delta), 0x280 + delta + length), Math.max(0, -delta));
      }
      return block;
    },
  });
  const partial = await prefetchELFRanges(source, bytes.subarray(0, 16), { maxReads: 4 });
  assert.deepEqual(reads, [[0n, 64], [64n, 56], [table, 256], [table + 256n, 128]]);
  assert.deepEqual(partial.at(-1), { offset: table, bytes: bytes.slice(0x280, 0x280 + 384) });
  reads.length = 0;
  const image = await openBinarySource(source, { ranges: { maxReads: 4 } });
  assert.equal(image.imports[0].name, 'puts');
  assert.ok(image.metadata.sourceReads.requests <= 4);
  assert.equal(reads.length, 1 + 4 + image.metadata.sourceReads.requests);
  assert.ok(image.metadata.sourceReads.cachedBytes <= 64 * 1024 * 1024);
  assert.equal(reads.filter(([off]) => off >= table).length, 2, 'no second fetch of the section table');
});

test('REG-SPLIT-RANGE validates numeric offsets, lengths and EOF before any page read', async () => {
  const reads = [];
  const source = asByteSource({
    size: 4n, maxReadLength: 2,
    async read(offset, length) {
      reads.push([offset, length]);
      return Uint8Array.of(1, 2, 3, 4).slice(Number(offset), Number(offset) + length);
    },
  });
  for (const [offset, length] of [[0n, 2.5], [1n, 4], [0n, 2 ** 40], [-1, 4], [0.5, 3]]) {
    await assert.rejects(readBoundedRange(source, offset, length), { code: 'BYTE_SOURCE_RANGE_ERROR' });
    assert.deepEqual(reads, []);
  }
  assert.deepEqual(await readBoundedRange(source, 0, 4), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(reads, [[0n, 2], [2n, 2]]);
  assert.deepEqual(await readBoundedRange(source, 1n, 3n), Uint8Array.of(2, 3, 4));
});

test('REG-ELF-DYNAMIC prefetch ignores unrelated tags and preserves the first DT_STRTAB', async t => {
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
  // Observe the peak entries of the BigInt-keyed dynamic table, independently
  // of the returned ranges (which were identical with 32,766 retained tags).
  const set = Map.prototype.set;
  let peak = 0;
  const spy = t.mock.method(Map.prototype, 'set', function (key, value) {
    set.call(this, key, value);
    if (typeof key === 'bigint') peak = Math.max(peak, this.size);
    return this;
  });
  let ranges;
  try {
    ranges = await prefetchELFRanges(asByteSource(bytes), bytes.subarray(0, 16));
  } finally {
    spy.mock.restore();
  }
  assert.equal(peak, 2, 'only DT_STRTAB and DT_STRSZ should be retained');
  assert.ok(ranges.some(r => r.offset === BigInt(strings) && r.bytes.length === 12));
  assert.ok(!ranges.some(r => r.offset === BigInt(strings + 64)));
});

function variableOrSharedViews() {
  return [
    new Uint8Array(new SharedArrayBuffer(5)),
    new Uint8Array(new SharedArrayBuffer(5, { maxByteLength: 1024 })),
    new Uint8Array(new ArrayBuffer(5, { maxByteLength: 1024 })),
  ];
}

function checkWorkerSnapshot(view, stored) {
  view.fill(0);
  if (view.buffer.growable) view.buffer.grow(1024);
  if (view.buffer.resizable) view.buffer.resize(1024);
  assert.ok(stored.buffer instanceof ArrayBuffer);
  assert.equal(stored.buffer.resizable, false);
  assert.equal(stored.buffer.byteLength, 5);
  assert.deepEqual([...stored], [7, 7, 7, 7, 7]);
}

function captureWorkerLoads() {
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
  return { client, get received() { return received; } };
}

for (const [kind, tag, expected] of [
  ['DataView', 'BinaryWindow', [2, 3]],
  ['Uint16Array', 'DataView', [52, 120]],
]) {
  test(`REG-WORKER-VIEW-BRAND loads ${kind} tagged ${tag} by its internal type`, async () => {
    const capture = captureWorkerLoads();
    try {
      const input = kind === 'DataView'
        ? new DataView(Uint8Array.of(1, 2, 3, 4).buffer, 1, 2)
        : Uint16Array.of(0x1234, 0x5678);
      Object.defineProperty(input, Symbol.toStringTag, { value: tag });
      assert.equal((await capture.client.loadBinary('tagged', input)).ok, true);
      assert.deepEqual([...capture.received], expected);
      assert.equal(input.buffer.detached, false);
    } finally {
      await capture.client.dispose();
    }
  });
}

test('REG-WORKER-FOREIGN-U8 copies a foreign view spanning a local ArrayBuffer', async () => {
  const capture = captureWorkerLoads();
  try {
    const buffer = Uint8Array.of(1, 2, 3, 4).buffer;
    const input = runInNewContext('new Uint8Array(buffer)', { buffer });
    assert.equal(input instanceof Uint8Array, false);
    assert.equal(input.buffer, buffer);
    assert.equal((await capture.client.loadBinary('foreign-u8', input)).ok, true);
    assert.deepEqual([...capture.received], [1, 2, 3, 4]);
    assert.equal(buffer.detached, false);
    input.fill(0);
    assert.deepEqual([...capture.received], [1, 2, 3, 4]);
  } finally {
    await capture.client.dispose();
  }
});

test('REG-WORKER-BYTE-WINDOW transfers only the selected bytes without detaching their parent', async () => {
  const capture = captureWorkerLoads();
  const { client } = capture;
  try {
    for (const view of variableOrSharedViews()) {
      assert.equal((await client.loadBinary('shared', view.fill(7))).ok, true);
      checkWorkerSnapshot(view, capture.received);
    }
    for (const retainForRespawn of [false, true]) {
      const words = Uint16Array.of(0x1234, 0x5678);
      assert.equal((await client.loadBinary('words', words, { retainForRespawn })).ok, true);
      assert.deepEqual([...capture.received], [52, 120]);
      assert.equal(words.buffer.detached, false);
      assert.deepEqual([...words], [0x1234, 0x5678]);
    }
    const data = new DataView(Uint8Array.of(1, 2, 3, 4).buffer, 1, 2);
    assert.equal((await client.loadBinary('data', data)).ok, true);
    assert.deepEqual([...capture.received], [2, 3]);
    assert.equal(data.buffer.detached, false);
    const foreign = runInNewContext('new DataView(Uint8Array.of(1, 2, 3, 4).buffer, 1, 2)');
    assert.equal(foreign instanceof DataView, false);
    assert.equal((await client.loadBinary('foreign', foreign)).ok, true);
    assert.deepEqual([...capture.received], [2, 3]);
    assert.equal(capture.received.buffer.byteLength, 2);
    assert.equal(foreign.buffer.detached, false);
    const raw = Uint8Array.of(6, 7).buffer;
    assert.equal((await client.loadBinary('raw', raw)).ok, true);
    assert.equal(raw.detached, true);
    assert.deepEqual([...capture.received], [6, 7]);
    const whole = Uint8Array.of(4, 5);
    assert.equal((await client.loadBinary('whole', whole)).ok, true);
    assert.equal(whole.buffer.detached, true);
    assert.deepEqual([...capture.received], [4, 5]);
    const parent = new Uint8Array(1024 * 1024);
    parent.set([7, 8, 9], 100);
    for (const offset of [100, 0]) {
      const view = parent.subarray(offset, offset + 3);
      assert.equal((await client.loadBinary('window', view)).ok, true);
      assert.equal(parent.byteLength, 1024 * 1024);
      assert.deepEqual(capture.received, view);
      assert.equal(capture.received.buffer.byteLength, 3);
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
    for (const view of variableOrSharedViews()) {
      await dispatcher.handleMessage({ type: 'call', id: replies.length + 1, method: 'binary.load',
        args: { bytes: view.fill(7) } });
      assert.equal(replies.at(-1).ok, true);
      checkWorkerSnapshot(view, getStoredBinary('default'));
      assert.equal(getBinaryStoreStats().bytes, 5);
    }
  } finally {
    clearBinaryStore();
  }
});

test('REG-WORKER-LOAD-ACK reports the stored length when a shared view grows during the copy', async () => {
  const shared = new SharedArrayBuffer(5, { maxByteLength: 1024 });
  // Make the race deterministic by growing just after the admission length
  // was captured, while constructing the fixed-length source window.
  class GrowingView extends Uint8Array {
    get byteOffset() {
      shared.grow(1024);
      return super.byteOffset;
    }
  }
  const bytes = new GrowingView(shared).fill(7);
  const replies = [];
  const dispatcher = createWorkerMessageDispatcher(msg => replies.push(msg));
  clearBinaryStore();
  try {
    await dispatcher.handleMessage({ type: 'call', id: 1, method: 'binary.load', args: { bytes } });
    assert.equal(replies[0].ok, true);
    assert.equal(bytes.byteLength, 1024);
    assert.equal(getStoredBinary('default').byteLength, 5);
    assert.equal(getBinaryStoreStats().bytes, 5);
    assert.equal(replies[0].value.byteLength, 5);
  } finally {
    clearBinaryStore();
  }
});

test('REG-WO5-B1 caps RSS and simultaneous heap plus ArrayBuffer samples independently', async () => {
  const { MemoryPeaks } = await import('../../tools/perf/large-binary-memory.mjs');
  const peaks = new MemoryPeaks();
  const mib = 1024 * 1024;
  const size = 128 * mib;
  const limit = 384 * mib;
  peaks.sample({ heapUsed: 300 * mib, arrayBuffers: 60 * mib });
  peaks.sample({ heapUsed: 84 * mib, arrayBuffers: 300 * mib });
  assert.equal(peaks.sampledPeakCombinedBytes, limit, 'separate peaks must not be added');
  assert.equal(peaks.passesB1(size, limit), true);
  assert.equal(peaks.passesB1(size, limit + 1), false);
  peaks.sample({ heapUsed: 184 * mib, arrayBuffers: 200 * mib + 1 });
  peaks.sample({ heapUsed: 1, arrayBuffers: 1 });
  assert.equal(peaks.sampledPeakCombinedBytes, limit + 1);
  assert.equal(peaks.passesB1(size, limit), false);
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

test('#10239 zero read-ahead pending string table leaves room for ELF symbols', async () => {
  const bytes = new Uint8Array(0x3000);
  bytes.set(makeElf64Fixture());
  bytes.copyWithin(0x520, 0x220, 0x220 + 42);
  bytes.fill(0, 0x220, 0x220 + 42);
  new DataView(bytes.buffer).setBigUint64(0x280 + 5 * 64 + 24, 0x520n, true);
  const image = await openBinarySource(asByteSource(bytes, {maxReadLength:800}),
    { ranges:{ maxReads:3, maxCachedBytes:1536 } });
  assert.equal(image.imports[0]?.name, 'puts');
  assert.ok(image.symbols.some(s => s.name === 'myfunc'));
  assert.equal(image.metadata.sourceReads.cacheBudgetExhausted, false);
});
