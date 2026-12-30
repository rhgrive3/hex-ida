import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryByteSource } from '../js/binary/source.js';
import { parseMachOSource, clearMachOSourceCache, __machoSourceCacheForTests } from '../js/binary/macho-source-cache.js';
import { parseMachOSource as parseMachOSourceRaw } from '../js/binary/source-loaders.js';

function fatFixture() {
  const bytes = new Uint8Array(0x9000), dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0xcafebabe, false); dv.setUint32(4, 2, false);
  const CPU_ARM64 = 0x0100000c;
  const writeFat = (p, subtype, off) => {
    dv.setUint32(p, CPU_ARM64, false); dv.setUint32(p + 4, subtype, false);
    dv.setUint32(p + 8, off, false); dv.setUint32(p + 12, 32, false); dv.setUint32(p + 16, 14, false);
  };
  writeFat(8, 2, 0x4000); writeFat(28, 0, 0x8000);
  const writeThin = (off, subtype) => {
    dv.setUint32(off, 0xfeedfacf, true);
    dv.setInt32(off + 4, CPU_ARM64, true); dv.setInt32(off + 8, subtype, true);
    dv.setUint32(off + 12, 2, true); dv.setUint32(off + 16, 0, true);
    dv.setUint32(off + 20, 0, true); dv.setUint32(off + 24, 0, true); dv.setUint32(off + 28, 0, true);
  };
  writeThin(0x4000, 2); writeThin(0x8000, 0);
  return bytes;
}

const RANGES = { pageSize: 64 * 1024, maxPageSize: 2 * 1024 * 1024, maxCachedBytes: 16 * 1024 * 1024, maxReads: 4096 };

function countedSource(bytes) {
  const memory = new MemoryByteSource(bytes);
  let reads = 0;
  return {
    size: memory.size,
    maxReadLength: memory.maxReadLength,
    revision: 'v1',
    get reads() { return reads; },
    read(offset, length, options) {
      reads++;
      return memory.read(offset, length, options);
    },
  };
}

test('#9993 string options distinguish cycles from shared references and ordinary text', () => {
  const key = strings => __machoSourceCacheForTests.cacheKey({ sliceIndex: 1, strings });
  const item = { label: '日本語', index: 12n };
  const shared = [item, item];
  const options = { groups: [shared, shared], signal: new AbortController().signal, onProgress() {} };
  const expanded = { groups: [[{ ...item }, { ...item }], [{ ...item }, { ...item }]] };
  assert.equal(key(options), key(expanded), 'siblings are not back-edges');
  assert.notEqual(key({ item }), key({ item: { ...item, index: '12' } }));
  const loop = { children: [] };
  loop.children.push(loop);
  const serialized = key({ loop });
  assert.equal(serialized, key({ loop: structuredClone(loop) }));
  assert.notEqual(serialized, key({ loop: { children: ['[Circular]'] } }));
  assert.notEqual(serialized, key({ loop: { children: [{ nonPrimitive: '[Circular]' }] } }));
  assert.notEqual(serialized, key({ loop: { children: [['ref', 1]] } }), 'caller array is not a back-edge');
  const childLoop = { children: [] };
  childLoop.children.push(childLoop.children);
  assert.notEqual(serialized, key({ loop: childLoop }), 'back-edges to different ancestors are distinct');
  assert.notEqual(key({ index: 12n }), key({ index: { nonPrimitive: '12' } }));
  assert.notEqual(key({ index: 12n }), key({ index: ['bigint', '12'] }));
  assert.equal(loop.children[0], loop, 'serialization must not mutate caller data');
});

test('#9993 lookalike option records do not reuse a cyclic parse', async () => {
  const source = countedSource(fatFixture());
  const read = groups => parseMachOSource(source, { sliceIndex: 1, ranges: RANGES, strings: { groups } });
  const cyclic = [];
  cyclic.push(cyclic);
  await read(cyclic);
  const initial = source.reads;
  assert.ok(initial > 0);
  await read([{ nonPrimitive: '[Circular]' }]);
  assert.equal(source.reads, initial * 2, 'ordinary data needs its own parse');
  await read(structuredClone(cyclic));
  await read([{ nonPrimitive: '[Circular]' }]);
  assert.equal(source.reads, initial * 2, 'both equivalent inputs should hit their own cached parse');
});

test('#9993 shared options reuse cache across calls, not across source or revision changes', async () => {
  const first = countedSource(fatFixture());
  const second = countedSource(fatFixture());
  const read = (source, groups) => parseMachOSource(source, { sliceIndex: 1, ranges: RANGES, strings: { groups } });
  const shared = { label: 'same' };
  const a = await read(first, [shared, shared]);
  const initial = first.reads;
  assert.ok(initial > 0);
  const b = await read(first, [{ ...shared }, { ...shared }]);
  assert.equal(first.reads, initial);
  assert.notEqual(a, b);
  assert.equal(b.metadata.fat.selected.offset, 0x8000n);
  await read(second, [shared, shared]);
  assert.equal(second.reads, initial);
  first.revision = 'v2';
  await read(first, [shared, shared]);
  assert.equal(first.reads, initial * 2);
  clearMachOSourceCache(first);
  await read(first, [shared, shared]);
  await read(second, [shared, shared]);
  assert.equal(first.reads, initial * 3);
  assert.equal(second.reads, initial, 'clearing one source must not evict its neighbor');
});

test('#2516 selected FAT slice parse is single-flight across analysis and pointer consumers', async () => {
  const bytes = fatFixture();
  const wrapped = countedSource(bytes);
  const workerOptions = { sliceIndex: 1, ranges: RANGES };

  const first = parseMachOSource(wrapped, { ...workerOptions });
  const second = parseMachOSource(wrapped, { ...workerOptions });
  assert.notEqual(first, second, 'distinct consumer promises are returned');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.metadata.fat.selected.offset, 0x8000n);
  assert.equal(b.metadata.fat.selected.offset, 0x8000n);

  const third = await parseMachOSource(wrapped, { ...workerOptions });
  assert.equal(third.metadata.fat.selected.offset, 0x8000n);

  const probe = countedSource(bytes);
  await parseMachOSourceRaw(probe, workerOptions);
  assert.ok(probe.reads > 0);
  assert.equal(wrapped.reads, probe.reads, 'three requests must cost exactly one uncached read sequence');
  clearMachOSourceCache(wrapped);
});

test('#2516 pointer-resolution cancellation does not destroy the shared slice parse', async () => {
  const bytes = fatFixture();
  const source = new MemoryByteSource(bytes);
  clearMachOSourceCache(source);
  const options = { sliceIndex: 1, ranges: RANGES };

  const producer = parseMachOSource(source, { ...options });
  const image = await producer;

  const victim = new AbortController();
  const cancelled = parseMachOSource(source, { ...options, signal: victim.signal });
  victim.abort();
  await assert.rejects(cancelled, (error) => error?.name === 'AbortError' || /cancelled/i.test(String(error?.message)));

  const survivor = await parseMachOSource(source, { ...options });
  assert.equal(survivor.metadata.fat.selected.offset, 0x8000n);
  clearMachOSourceCache(source);
});

test('#2516 platform worker routes slice analysis/pointer work through the shared cache', () => {
  const worker = fs.readFileSync(new URL('../js/platform/worker.js', import.meta.url), 'utf8');
  // parseMachOSource must be the shared-cache wrapper (macho-source-cache.js,
  // also re-exported by binary/index.js), never the raw source-loaders parser.
  assert.match(worker, /import \{[^}]*\bparseMachOSource\b[^}]*\} from '\.\.\/binary\/(?:index|macho-source-cache)\.js'/);
  assert.match(worker, /parseMachOSource/);
  assert.doesNotMatch(worker, /import \{[^}]*\bparseMachOSource\b[^}]*\} from '\.\.\/binary\/source-loaders\.js'/);
  assert.match(worker, /pointerImages/);
  const chained = fs.readFileSync(new URL('../js/chained.js', import.meta.url), 'utf8');
  assert.match(chained, /parseImage/);
});

test('REG-MACHO-RETRY: a budget-stopped selected slice shares work only while in flight', async () => {
  const bytes = fatFixture(), view = new DataView(bytes.buffer);
  view.setUint32(28 + 12, 40);
  view.setUint32(0x8010, 1, true);
  view.setUint32(0x8014, 8, true);
  view.setUint32(0x8020, 0x1b, true);
  view.setUint32(0x8024, 8, true);
  const source = countedSource(bytes);
  const parse = () => parseMachOSource(source, { sliceIndex:1, metadataLimits:{ records:0 } });
  const [a, b] = await Promise.all([parse(), parse()]);
  assert.equal(a.metadata.machoMetadata.complete, false);
  assert.deepEqual(a.metadata.machoMetadata, b.metadata.machoMetadata);
  const reads = source.reads;
  await parse();
  assert.equal(source.reads, reads * 2);
});
