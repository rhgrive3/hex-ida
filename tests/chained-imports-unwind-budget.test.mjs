// REG-CHAINED-IMPORTS-UNWIND-BUDGET: 249,727 unwind records of an intact 44 MB
// app used up the shared metadata budget, all 2,843 chained imports were
// dropped and the reader was told the import table is incomplete.
import assert from 'node:assert/strict';
import test from 'node:test';
import { machOPointersCut } from '../js/binary/macho-budget.js';
import { parseSourceRanges } from '../js/binary/source-reader.js';
import { MemoryByteSource } from '../js/binary/source.js';
import { parseMachO } from '../js/binary/macho.js';
import { openBinary, openBinarySource, auditBinary, functionSeed, mergeFunctionSeeds } from '../js/binary/index.js';
import { BASE, buildObjcImage } from './helpers/objc-macho-image.mjs';

const { bytes } = buildObjcImage({ unwindPages: 8 });

test('the fixture is complete under the default limits', () => {
  const image = parseMachO(bytes);
  assert.equal(image.metadata.compactUnwind.recovered, 128);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.equal(image.imports.length, 4);
});

test('unwind entries cannot spend the budget of the chained import names', () => {
  const image = parseMachO(bytes, { metadataLimits: { records: 60 } });
  assert.equal(image.metadata.compactUnwind.partialReason, 'metadata-budget');
  assert.equal(image.metadata.chainedFixups.importsComplete, true);
  assert.deepEqual(image.imports.map((entry) => entry.name).slice(0, 2), ['_OBJC_CLASS_$_NSString', '___CFConstantStringClassReference']);
  // What really is missing is still reported.
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
  assert.ok(image.warnings.some((warning) => /shared metadata budget/.test(warning)));
  assert.ok(!image.warnings.some((warning) => /import table is incomplete/.test(warning)));
});

// REG-MACHO-DENSE-CHAINS: like battlecats, a format-6 chain in __DATA_CONST
// consumes the old shared record limit before dyld reaches __DATA class refs.
// Use rebases to model the combined record load of the largest observed image
// (~1.01M), without allocating hundreds of thousands of function objects.
function denseChains(pages = 494, withInitializer = false) {
  const page = 0x4000;
  const first = withInitializer ? 2 * page : page;
  const data = first + pages * page, link = data + page;
  const file = new Uint8Array(link + page);
  const v = new DataView(file.buffer);
  const u16 = (at, n) => v.setUint16(at, n, true);
  const u32 = (at, n) => v.setUint32(at, n, true);
  const u64 = (at, n) => v.setBigUint64(at, BigInt(n), true);
  const text = (at, s) => file.set(Buffer.from(s), at);
  let p = 32;
  function segment(name, off, size, prot, section) {
    const length = section ? 152 : 72;
    u32(p, 0x19); u32(p + 4, length); text(p + 8, name);
    u64(p + 24, BASE + BigInt(off)); u64(p + 32, size);
    u64(p + 40, off); u64(p + 48, size); u32(p + 56, prot); u32(p + 60, prot);
    if (section) {
      u32(p + 64, 1);
      text(p + 72, section); text(p + 88, name);
      u64(p + 104, BASE + BigInt(off)); u64(p + 112, size); u32(p + 120, off);
    }
    p += length;
  }
  segment('__TEXT', 0, first, 5, withInitializer ? '__init_offsets' : null);
  if (withInitializer) {
    // Place a late-read initializer outside both the header and chain pages.
    const section = p - 80, offset = page + 0x100;
    u64(section + 32, BASE + BigInt(offset)); u64(section + 40, 4);
    u32(section + 48, offset); u32(section + 64, 0x16);
    u32(offset, 0x800); u32(0x800, 0xd65f03c0);
  }
  segment('__DATA_CONST', first, pages * page, 3, '__const');
  segment('__DATA', data, page, 3, '__objc_classrefs');
  segment('__LINKEDIT', link, page, 1);
  u32(p, 0xc); u32(p + 4, 56); u32(p + 8, 24); text(p + 24, '/usr/lib/libobjc.A.dylib');
  p += 56;
  u32(p, 0x80000034); u32(p + 4, 16); u32(p + 8, link); u32(p + 12, 0x600);
  p += 16;
  // Undefined nlist entries must acquire sites only through matching binds.
  const symtab = link + 0x600, strtab = symtab + 3 * 16;
  [2, 24, symtab, 3, strtab, 64].forEach((n, i) => u32(p + i * 4, n));
  [0xfeedfacf, 0x0100000c, 0, 2, 7, p + 24 - 32].forEach((n, i) => u32(i * 4, n));

  const starts = link + 32, imports = link + 0x500, symbols = imports + 12;
  [0, 32, imports - link, symbols - link, 3, 1, 0].forEach((n, i) => u32(link + i * 4, n));
  u32(starts, 4);
  function chain(segmentIndex, relative, off, count) {
    u32(starts + 4 + segmentIndex * 4, relative);
    const at = starts + relative;
    u32(at, 22 + count * 2); u16(at + 4, page); u16(at + 6, 6);
    u64(at + 8, off); u16(at + 20, count); // Each page starts at offset zero.
  }
  chain(1, 24, first, pages);
  chain(2, 24 + 24 + pages * 2, data, 1);
  let pool = 1;
  ['_early', '_OBJC_CLASS_$_Late', '_unused'].forEach((name, i) => {
    const entry = symtab + i * 16;
    u32(entry, pool); file[entry + 4] = 1; u16(entry + 6, 1 << 8);
    text(strtab + pool, name);
    u32(imports + i * 4, (pool << 9) | 1);
    text(symbols + pool, name); pool += name.length + 1;
  });
  const next = 2n << 51n, bind = 1n << 63n;
  for (let off = first; off < data; off += 8) {
    u64(off, ((off + 8) % page ? next : 0n) | 0x800n);
  }
  u64(first, bind | next);
  u64(data, bind | 1n);
  u64(data + 8, bind | 2n); // Looks like a bind but is past the chain terminator.
  return { file, first: BigInt(first), last: BigInt(data) };
}

test('dense chained rebases preserve late binds without inventing adjacent sites', () => {
  const { file, first, last } = denseChains();
  const limited = parseMachO(file, { metadataLimits: { records: 250_000 } });
  assert.equal(limited.metadata.machoMetadata.used.records, 250_000);
  assert.ok(limited.metadata.machoMetadata.reasons.includes('budget:chained-pointer:records'));
  assert.equal(limited.metadata.chainedFixups.bindingSitesComplete, false);
  assert.equal(machOPointersCut(limited), true);
  assert.deepEqual(limited.imports.map(i => i.sites.length), [1, 0, 0]);

  const image = openBinary(file);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.equal(image.metadata.chainedFixups.bindingSites, 2);
  assert.ok(image.metadata.machoMetadata.used.estimatedHeapBytes >= Number(last - first) / 8 * 32,
    'the five retained pointer columns occupy at least 32 bytes per slot');
  assert.ok(image.imports.every(i => i.source === 'symbol-table'));
  assert.deepEqual(image.imports.map(i => [i.name, i.sites.map(s => [s.kind, s.offset, s.address])]), [
    ['_early', [['chained-bind', first, BASE + first]]],
    ['_OBJC_CLASS_$_Late', [['chained-bind', last, BASE + last]]],
    ['_unused', []],
  ]);
  assert.equal(auditBinary(image).errors, 0);
});


// REG-MACHO-DENSE-CHAINS: page reads must not replay the pointer prefix.
test('source-backed chain decoding needs bounded passes as the page count grows', async () => {
  for (const pages of [8, 64]) {
    const { file, first, last } = denseChains(pages, true);
    const pageSize = 0x4000;
    // Every charged pointer checks cancellation. Count across all passes,
    // including discarded budgets, so a second walk cannot look like one.
    let checks = 0;
    const { signal } = new AbortController();
    Object.defineProperty(signal, 'aborted', { get() { checks++; return false; } });
    const image = await openBinarySource(file, { signal, ranges: {
      pageSize, maxPageSize: pageSize, maxReads: pages + 4, maxParserPasses: 6,
    } });
    const { sourceReads, chainedFixups } = image.metadata;
    assert.ok(sourceReads.parserPasses <= 6);
    const pointers = pages * pageSize / 8;
    assert.ok(checks >= pointers && checks < pointers * 1.5, `${checks} checks for ${pointers} pointers`);
    assert.ok(sourceReads.requests >= pages);
    assert.ok(sourceReads.largestRead <= pageSize);
    assert.equal(chainedFixups.bindingSitesComplete, true);
    assert.deepEqual(image.imports.map(i => i.sites.map(s => s.offset)), [[first], [last], []]);
    assert.equal(auditBinary(image).errors, 0);
  }
});

function fatContainer(thin, trailer = 0) {
  const offset = 0x4000;
  const file = new Uint8Array(offset + thin.length + trailer);
  const view = new DataView(file.buffer);
  [0xcafebabe, 1, 0x0100000c, 0, offset, thin.length, 14].forEach((value, i) => view.setUint32(i * 4, value));
  file.set(thin, offset);
  return file;
}

test('PR #10239 direct sparse FAT parsing charges work from a discarded slice', async () => {
  const { file } = denseChains(4);
  const fat = fatContainer(file, 1);
  const used = parseMachO(file).metadata.machoMetadata.used.operations;
  const image = await parseSourceRanges(new MemoryByteSource(fat), sparse => {
    const parsed = parseMachO(sparse);
    // Reading a trailer outside the selected slice forces one more parser pass.
    sparse.subarray(fat.length - 1);
    return parsed;
  }, {}, { initial:[{ offset:0n, bytes:fat.subarray(0, -1) }] });
  assert.ok(used > 0);
  assert.equal(image.metadata.sourceReads.parserPasses, 2);
  assert.equal(image.metadata.sourceReads.replayedOperations, used);
  assert.equal(image.metadata.machoMetadata.used.operations, 2 * used);
});

for (const fat of [false, true]) for (const nested of [false, true]) {
  test(`PR #10239 ${nested ? 'multi-level' : 'single'} sparse ${fat ? 'FAT' : 'thin'} slices share only their own open's replay budget`, async () => {
    const { file } = denseChains(4);
    const payload = fat ? fatContainer(file) : file;
    const source = new Uint8Array(32 + payload.length + 1);
    source.set(payload, 32);
    const shared = Object.freeze(new MemoryByteSource(source));
    const used = parseMachO(payload).metadata.machoMetadata.used.operations;
    assert.equal(used, 8_356);
    const operations = 16_711;
    assert.equal(2 * used, operations + 1, 'the second pass would exceed the limit by one');
    let retained;
    const open = (initial, limit) => parseSourceRanges(shared, (sparse, options) => {
      const slice = nested
        ? sparse.subarray(16, source.length - 1).subarray(16)
        : sparse.subarray(32, source.length - 1);
      if (limit === operations) retained = slice;
      const parsed = parseMachO(slice, options);
      sparse.subarray(source.length - 1); // Force a restart after the full parse.
      return parsed;
    }, { metadataLimits:{ operations:limit } }, { initial });

    // Exercise both the single-chunk view and the copy across adjacent chunks.
    const whole = [{ offset:0n, bytes:source.subarray(0, -1) }];
    const split = [{ offset:0n, bytes:source.subarray(0, 64) }, { offset:64n, bytes:source.subarray(64, -1) }];
    const [limited, complete] = await Promise.all([open(whole, operations), open(split, 2 * used)]);
    for (const image of [limited, complete]) {
      assert.equal(image.metadata.sourceReads.parserPasses, 2);
      assert.equal(image.metadata.sourceReads.replayedOperations, used);
    }
    assert.equal(limited.metadata.machoMetadata.used.operations, operations);
    assert.ok(limited.metadata.machoMetadata.reasons.some(reason => reason.endsWith(':operations')));
    assert.equal(complete.metadata.machoMetadata.used.operations, 2 * used);
    assert.equal(complete.metadata.machoMetadata.complete, true);
    assert.equal(parseMachO(retained).metadata.machoMetadata.used.operations, used,
      'a resident parse after the open has an independent budget');
  });
}

// REG-MACHO-REPLAY-WORK: __DATA_CONST exceeds the cache, so staging is
// declined. Previously 28 passes spent 561,783 checks but reported 43,148.
for (const pages of [16, 32, 64]) for (const fat of [false, true]) {
  test(`unstaged chained fixups share one operation limit across source restarts (${pages} pages, ${fat ? 'FAT' : 'thin'})`, async () => {
    const { file } = denseChains(pages, true);
    const pageSize = 0x4000, operations = 50_000;
    const { signal } = new AbortController();
    let checks = 0;
    Object.defineProperty(signal, 'aborted', { get() { checks++; return false; } });
    const image = await openBinarySource(fat ? fatContainer(file) : file, {
      signal, metadataLimits: { operations },
      ranges: { pageSize, maxPageSize: pageSize, maxCachedBytes: Math.min(pages - 1, 23) * pageSize },
    });
    const { sourceReads, machoMetadata, chainedFixups } = image.metadata;
    if (fat) assert.equal(image.metadata.fat.selected.offset, 0x4000n);
    assert.ok(sourceReads.parserPasses > 2);
    assert.ok(sourceReads.replayedOperations > 0 && sourceReads.replayedOperations < operations);
    assert.ok(checks > 0 && checks <= operations, `${checks} checks across ${sourceReads.parserPasses} passes`);
    assert.equal(machoMetadata.used.operations, operations);
    assert.ok(machoMetadata.reasons.includes('budget:chained-pointer:operations'));
    assert.equal(chainedFixups.bindingSitesComplete, false);
    assert.equal(machOPointersCut(image), true);
    assert.deepEqual(image.imports.map(i => i.sites.length), [1, 0, 0]);
    assert.equal(auditBinary(image).errors, 0);
  });
}

test('source restarts charge replayed operations but discard temporary site storage', async () => {
  const { file } = denseChains(4, true);
  const resident = openBinary(file);
  const { used } = resident.metadata.machoMetadata;
  const image = await openBinarySource(file, {
    metadataLimits: { estimatedHeapBytes: used.estimatedHeapBytes },
    ranges: { pageSize: 0x4000, prefetch: false },
  });
  const { sourceReads, machoMetadata, chainedFixups } = image.metadata;
  assert.ok(sourceReads.replayedOperations >= 4 * 0x4000 / 8);
  assert.deepEqual(machoMetadata.used, { ...used, operations: used.operations + sourceReads.replayedOperations });
  assert.equal(chainedFixups.bindingSitesComplete, true);
  assert.deepEqual(image.imports, resident.imports);
});

test('PR #10239: disordered exports and sorted audits avoid per-function hash tables', () => {
  const image = parseMachO(bytes);
  const seeds = Array.from({ length:512 }, (_, i) =>
    functionSeed(BASE + BigInt(i * 4), { source:'function_starts', confidence:0.99 }));
  // More than 16 descending runs, including equal-ranked aliases at one address.
  for (let i = 63; i >= 0; i--) {
    seeds.push(functionSeed(seeds[i].address, { source:'export', name:'export' + i }));
  }
  seeds.push(functionSeed(BASE, { source:'export', name:'alias' }));
  const reference = mergeFunctionSeeds(seeds);
  const NativeMap = Map, NativeSet = Set;
  let maxMap = 0, maxSet = 0;
  // Measure index cardinality synchronously, independent of GC timing.
  try {
    globalThis.Map = class extends NativeMap {
      set(k, v) { super.set(k, v); maxMap = Math.max(maxMap, this.size); return this; }
    };
    globalThis.Set = class extends NativeSet {
      add(k) { super.add(k); maxSet = Math.max(maxSet, this.size); return this; }
    };
    image.functions = mergeFunctionSeeds(seeds, { _consumeOwnedSeeds:true });
    auditBinary(image);
  } finally {
    globalThis.Map = NativeMap;
    globalThis.Set = NativeSet;
  }
  assert.deepEqual(image.functions, reference);
  assert.equal(image.functions[0].name, 'export0');
  assert.ok(maxMap < reference.length, 'merge must not index every start');
  assert.ok(maxSet < reference.length, 'audit must not index every start');
  const [a, b] = image.functions;
  for (const rows of [[a, a, b], [a, b, a], [b, a, b, a]]) {
    image.functions = rows;
    const result = auditBinary(image);
    assert.equal(result.issues.filter(i => i.code === 'duplicate-function').length, rows.length - 2);
    assert.equal(result.errors, rows.length - 2);
  }
});

test('#10239 sparse chains keep six demand reads available', async () => {
  const { file, first } = denseChains(1);
  new DataView(file.buffer).setBigUint64(Number(first), 0x800n, true);
  const image = await openBinarySource(file, { ranges:{ pageSize:4096, maxPageSize:4096, maxReads:6 } });
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.ok(image.metadata.sourceReads.requests <= 6);
  assert.deepEqual(image.imports.map(i => i.sites.length), [0, 1, 0]);
});

test('REG-MACHO-SPARSE-LINK: a 70 MiB LINKEDIT does not force a replay per chain page', async () => {
  const { file, last } = denseChains(64);
  const link = Number(last) + 0x4000, length = 70n * 1024n * 1024n;
  const view = new DataView(file.buffer), cmd = 32 + 72 + 2 * 152;
  view.setBigUint64(cmd + 32, length, true);
  view.setBigUint64(cmd + 48, length, true);
  const source = { size:BigInt(link) + length, read(offset, size) {
    const out = new Uint8Array(size);
    out.set(file.subarray(Number(offset), Number(offset) + size));
    return out;
  } };
  const image = await openBinarySource(source, { ranges:{ pageSize:0x4000, maxParserPasses:10 } });
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.equal(image.imports[1].sites[0].offset, last);
  assert.ok(image.metadata.sourceReads.totalRequestedBytes < 2 * 1024 * 1024);
});

test('REG-MACHO-POINTER-PASS: 1,050,624 rebases can grow the site columns before the last bind', async () => {
  const { file, last } = denseChains(513);
  const image = await openBinarySource(file, { pointersOnly:true });
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true, image.metadata.machoMetadata.reasons.join());
  assert.equal(image.imports[1].sites[0].offset, last);
  const limited = parseMachO(file, { pointersOnly:true, metadataLimits:{ estimatedHeapBytes:4096 } });
  assert.equal(limited.metadata.chainedFixups.bindingSitesComplete, false);
  assert.ok(limited.metadata.machoMetadata.reasons.some(reason => reason.endsWith(':estimatedHeapBytes')));
});

test('REG-MACHO-POINTER-PASS: unrelated nlist rows cannot starve a pointer-only pass', () => {
  const { file, last } = denseChains(1);
  const view = new DataView(file.buffer);
  const cmd = 32 + view.getUint32(20, true) - 24;
  view.setUint32(cmd + 12, 400, true);
  const image = parseMachO(file, { pointersOnly:true, metadataLimits:{ objects:200 } });
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.equal(image.imports[1].sites[0].offset, last);
  assert.equal(image.symbols.length, 0);
});

test('REG-MACHO-CACHE-CUT: missing chain pages are partial and never plain addresses', async () => {
  const { file, last } = denseChains(4);
  const { resolveMachOPointer, describeMachOPointerSite } = await import('../js/binary/macho-dyld.js');
  const image = await openBinarySource(file, { ranges:{ pageSize:0x4000, maxCachedBytes:0x9000, prefetch:false } });
  assert.equal(image.metadata.sourceReads.cacheBudgetExhausted, true);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
  assert.equal(machOPointersCut(image), true);
  assert.equal(resolveMachOPointer(image, BASE + 8n, { address:BASE + last }), null);
  assert.equal(describeMachOPointerSite(image, BASE + 8n, BASE + last).status, 'incomplete-owned-page');
});

test('REG-MACHO-CHAIN-FAILURE: an invalid bind ordinal reaches aggregate metadata', () => {
  const { file, last } = denseChains(1);
  new DataView(file.buffer).setBigUint64(Number(last), (1n << 63n) | 5n, true);
  const image = parseMachO(file);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
  assert.equal(image.metadata.chainedFixups.bindingSiteFailures, 1);
  assert.equal(image.metadata.machoMetadata.complete, false);
  assert.ok(image.metadata.machoMetadata.reasons.includes('chained-fixups:bindings-incomplete'));
});

test('REG-MACHO-SPARSE-SYMBOLS: bounded nlist prefetch avoids replaying 4,096 rows', async () => {
  const file = new Uint8Array(0x20000), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24].forEach((v, i) => view.setUint32(i * 4, v, true));
  [2, 24, 0x4000, 4096, 0x18000, 8].forEach((v, i) => view.setUint32(32 + i * 4, v, true));
  file.set(Buffer.from('_last'), 0x18001);
  const last = 0x4000 + 4095 * 16;
  view.setUint32(last, 1, true);
  file[last + 4] = 1;
  const image = await openBinarySource(file, { ranges:{ pageSize:4096, maxParserPasses:5 } });
  assert.equal(image.metadata.machoMetadata.complete, true);
  assert.equal(image.imports[0].name, '_last');
  assert.ok(image.metadata.sourceReads.largestRead <= 4096);
});

test('REG-MACHO-POINTER-DIAGNOSTICS: a stale raw word is a failure, a real bind is not', async () => {
  const { resolveMachOPointer, describeMachOPointerSite } = await import('../js/binary/macho-dyld.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const { file, last } = denseChains(1);
  const image = parseMachO(file), address = BASE + last, word = 1n << 63n | 1n;
  const count = () => getFallbackCount('macho-pointer:stale-raw-word');
  const before = count();
  assert.equal(resolveMachOPointer(image, word, { address }), null);
  assert.equal(count(), before);
  assert.equal(resolveMachOPointer(image, word + 1n, { address }), null);
  assert.equal(count(), before + 1);
  const invalid = getFallbackCount('macho-pointer:invalid-input');
  assert.equal(describeMachOPointerSite(image, 'garbage', address), null);
  assert.equal(getFallbackCount('macho-pointer:invalid-input'), invalid + 1);
});

test('REG-MACHO-UNWIND-CUT: exhausting the source cache cannot leave compact unwind complete', async () => {
  const { bytes } = buildObjcImage({ chained:false, unwindPages:8 });
  const image = await openBinarySource(bytes, { ranges:{ pageSize:1024, maxCachedBytes:2048, prefetch:false } });
  assert.ok(image.metadata.machoMetadata.reasons.includes('compact-unwind:source-cache-budget'));
  assert.equal(image.metadata.compactUnwind.complete, false);
  assert.equal(image.metadata.compactUnwind.partialReason, 'source-cache-budget');
});

test('REG-MACHO-STRING-CUT: a one-row string scan keeps the cap on its rows', async () => {
  const image = await openBinarySource(bytes, { strings:{ limit:1, includeExecutable:true } });
  assert.equal(image.metadata.sourceStrings.capped, true);
  assert.equal(image.metadata.sourceStrings.complete, false);
  assert.equal(image.strings.complete, false);
  assert.equal(image.strings.truncationReason, 'result-limit');
});

test('REG-T3-PREFETCH: a failed speculative tail read preserves earlier spans and retries only demanded bytes', async () => {
  const table = 0x4000;
  const file = new Uint8Array(table + 65536), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24, 0, 0, 2, 24, 0x100, 1, table, 65536].forEach((v,i) => view.setUint32(i*4, v, true));
  view.setUint32(0x100, 1, true);
  file[0x104] = 1;
  file.set(Buffer.from('_only'), table+1);
  const ranges = { pageSize:4096 };
  const reads = [];
  const source = (failAt, error) => ({ size:BigInt(file.length), read(offset,n) {
    const at = Number(offset);
    reads.push(at);
    if (at >= failAt) throw error;
    return file.slice(at, at+n);
  } });
  const demand = await openBinarySource(source(table+4096, new DOMException('unused tail', 'AbortError')), { ranges });
  assert.equal(demand.imports[0].name, '_only');
  assert.equal(demand.metadata.machoMetadata.complete, true);
  assert.equal(reads.filter(at => at > table).length, 0);
  // Explicitly permit a tail request to exercise the failure and abort paths.
  reads.length = 0;
  ranges.maxSpeculativeReads = 1;
  const image = await openBinarySource(source(table+4096, new Error('unused tail')), { ranges });
  assert.equal(image.imports[0].name, '_only');
  assert.equal(image.metadata.machoMetadata.complete, true);
  assert.equal(reads.filter(at => at === table).length, 1);
  assert.equal(reads.filter(at => at > table).length, 1);
  await assert.rejects(openBinarySource(source(table, new Error('required bytes')), { ranges }), /required bytes/);
  await assert.rejects(openBinarySource(source(table+4096, new DOMException('stop', 'AbortError')), { ranges }), { name:'AbortError' });
});

test('REG-T3-CHAIN-PREFIX: preserve completed pages and no-chain segments before a source cutoff', async () => {
  const { resolveMachOPointer, describeMachOPointerSite } = await import('../js/binary/macho-dyld.js');
  for (const maxCachedBytes of [0x9000, 0xc010]) {
    const { file, first, last } = denseChains(2);
    new DataView(file.buffer).setBigUint64(Number(first), 0x800n, true);
    const image = await openBinarySource(file, { ranges:{ pageSize:0x4000, maxCachedBytes, prefetch:false } });
    const raw = BASE + 8n;
    assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
    assert.equal(resolveMachOPointer(image, raw, { address:BASE + first + 8n }), raw, 'ordinary word in completed page');
    assert.equal(describeMachOPointerSite(image, raw, BASE + first).coverage.complete, true);
    assert.equal(resolveMachOPointer(image, raw, { address:BASE + 0x100n }), raw, 'no fixups in __TEXT');
    assert.equal(image.metadata.chainedFixups.bindingSitesPartialReason, 'source-cache-budget');
    assert.equal(describeMachOPointerSite(image, raw, BASE + first + 0x4000n).coverage.complete, maxCachedBytes === 0xc010);
    assert.equal(resolveMachOPointer(image, raw, { address:BASE + last }), null, 'unrecovered page');
    assert.equal(resolveMachOPointer(image, raw, { address:BASE + last + 0x4000n }), raw, 'no fixups in __LINKEDIT');
  }
});

test('REG-T3-POINTER-ENTRY: import-only and scoped projections report the same stale raw word once', async () => {
  const { machOPointerImport, describeMachOPointerSite } = await import('../js/binary/macho-dyld.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const { file, last } = denseChains(1);
  const image = parseMachO(file), address = BASE + last, word = (1n << 63n) | 1n;
  const count = () => getFallbackCount('macho-pointer:stale-raw-word');
  const before = count();
  assert.equal(machOPointerImport(image, word, { address }), '_OBJC_CLASS_$_Late');
  assert.equal(count(), before);
  assert.equal(machOPointerImport(image, word + 1n, { address }), null);
  assert.equal(count(), before + 1);
  assert.equal(describeMachOPointerSite(image, word + 1n, address).status, 'stale-raw-word');
  assert.equal(count(), before + 2);
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?batch-telemetry', import.meta.url));
  try {
    await client.open(file);
    const batch = await client.request({ t:'resolvePointers', addresses:BigUint64Array.of(address, address),
      raws:BigUint64Array.of(word, word + 1n) });
    assert.deepEqual(batch.imports, [[0, '_OBJC_CLASS_$_Late']]);
    assert.equal(count(), before + 3, 'one stale row, one counter increment');
  } finally { client.close(); }
});

test('REG-T3-POINTER-ENTRY: ambiguous sites and interrupted pages reach both diagnostic consumers', async () => {
  const { machOPointerImport, describeMachOPointerSite } = await import('../js/binary/macho-dyld.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const { file, last } = denseChains(1);
  const v = new DataView(file.buffer), starts = Number(last) + 0x4000 + 32;
  const record = starts + v.getUint32(starts + 12, true);
  v.setUint32(record, 28, true);
  v.setUint16(record + 22, 0x8001, true);
  v.setUint16(record + 24, 0, true);
  v.setUint16(record + 26, 0x8000, true); // both starts point at the same bind
  const image = parseMachO(file);
  for (const [status, address] of [['ambiguous-recorded-site', BASE + last], ['incomplete-owned-page', BASE + last + 8n]]) {
    const count = () => getFallbackCount('macho-pointer:' + status);
    const before = count(), raw = v.getBigUint64(Number(address - BASE), true);
    assert.equal(machOPointerImport(image, raw, { address }), null);
    assert.equal(count(), before + 1);
    assert.equal(describeMachOPointerSite(image, raw, address).status, status);
    assert.equal(count(), before + 2);
  }
});

test('REG-T3-LAST-PASS: an unused N_STAB string table cannot consume the final parser pass', async () => {
  const table = 0x4000, file = new Uint8Array(table + 65536), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24, 0, 0, 2, 24, 0x100, 1, table, 65536].forEach((v,i) => view.setUint32(i*4, v, true));
  file[0x104] = 0xe0; // N_STAB, no symbol name required
  for (const prefetch of [false, true]) {
    let speculative = 0;
    const source = { size:BigInt(file.length), read(offset,n) {
      if (offset >= BigInt(table)) { speculative++; throw new Error('unused string table'); }
      return file.slice(Number(offset), Number(offset)+n);
    } };
    const image = await openBinarySource(source, { ranges:{ pageSize:4096, maxParserPasses:2, prefetch } });
    assert.equal(image.metadata.machoMetadata.complete, true);
    assert.equal(image.metadata.sourceReads.parserPasses, 2);
    assert.equal(speculative, 0);
  }
});

test('REG-T3-ZERO-WORD: zero at a recorded bind reports one stale word per lookup', async () => {
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const client = await workerClient(new URL('../js/platform/worker.js?zero-stale', import.meta.url));
  const address = BASE + 0x4100n, count = () => getFallbackCount('macho-pointer:stale-raw-word');
  try {
    await client.open(bytes);
    const before = count(), raw = new DataView(bytes.buffer).getBigUint64(0x4100, true);
    assert.equal(await client.request({ t:'resolvePointer', address, raw, importName:true }), '_OBJC_CLASS_$_NSString');
    assert.equal(count(), before);
    for (const importName of [true, false]) {
      assert.equal(await client.request({ t:'resolvePointer', address, raw:0n, importName }), null);
      assert.equal(count(), before + (importName ? 1 : 2));
    }
    const batch = await client.request({ t:'resolvePointers', addresses:BigUint64Array.of(address, address, BASE + 8n),
      raws:BigUint64Array.of(0n, raw, 0n) });
    assert.deepEqual([...batch.resolved], [0, 0, 0]);
    assert.deepEqual(batch.imports, [[1, '_OBJC_CLASS_$_NSString']]);
    assert.equal(count(), before + 3);
  } finally { client.close(); }
});

test('REG-T3-ZERO-WORD: zero cannot bypass incomplete page ownership', async () => {
  const { resolveMachOPointer } = await import('../js/binary/macho-dyld.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const { file, last } = denseChains(4);
  const image = await openBinarySource(file, { ranges:{ pageSize:0x4000, maxCachedBytes:0x9000, prefetch:false } });
  const count = () => getFallbackCount('macho-pointer:incomplete-owned-page'), before = count();
  assert.equal(resolveMachOPointer(image, 0n, { address:BASE + 8n }), null);
  assert.equal(count(), before);
  assert.equal(resolveMachOPointer(image, 0n, { address:BASE + last }), null);
  assert.equal(count(), before + 1);
});

for (const reject of [false, true]) test('REG-T3-DEMAND-FIRST: three passes suffice with an unused ' + (reject ? 'unreadable' : 'readable') + ' string table', async () => {
  const table = 0x10000, file = new Uint8Array(table + 65536), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24, 0, 0, 2, 24, 0x8000, 1, table, 65536].forEach((v,i) => view.setUint32(i*4, v, true));
  file[0x8004] = 0xe0; // N_STAB, the name is never read
  for (const prefetch of [false, true]) {
    const reads = [];
    const source = { size:BigInt(file.length), read(offset,n) {
      reads.push(Number(offset));
      if (reject && offset >= BigInt(table)) throw new Error('unused tail');
      return file.slice(Number(offset), Number(offset)+n);
    } };
    const image = await openBinarySource(source, { ranges:{ pageSize:4096, maxParserPasses:3, prefetch } });
    assert.equal(image.metadata.machoMetadata.complete, true);
    assert.equal(image.metadata.sourceReads.parserPasses, 3);
    assert.equal(reads.filter(off => off >= 0x8000)[0], 0x8004, 'required n_type byte in nlist is fetched first');
  }
});

for (const reject of [false, true]) test('REG-T3-DISJOINT-HINT: four nlist pages keep their read budget with an unused ' + (reject ? 'failing' : 'readable') + ' string table', async () => {
  const table = 0x10000, file = new Uint8Array(table + 65536), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24, 0, 0, 2, 24, 0x8000, 1024, table, 65536].forEach((v,i) => view.setUint32(i*4, v, true));
  for (let i = 0; i < 1024; i++) file[0x8004 + i*16] = 0xe0; // N_STAB
  for (const prefetch of [false, true]) {
    const reads = [];
    const source = { size:BigInt(file.length), read(offset,n) {
      reads.push(Number(offset));
      if (reject && offset >= 0x1f000n) throw new Error('unused tail');
      return file.slice(Number(offset), Number(offset)+n);
    } };
    const image = await openBinarySource(source, { ranges:{ pageSize:4096, maxReads:20, maxParserPasses:6, prefetch } });
    assert.equal(image.metadata.machoMetadata.complete, true);
    assert.equal(image.metadata.sourceReads.parserPasses, 6);
    assert.equal(image.metadata.sourceReads.requests, 5);
    assert.ok(reads.every(off => off < table));
  }
});

test('REG-T3-HINT-ALLOWANCE: one short name cannot spend the remaining nlist reads on unused strings', async () => {
  const table = 0x10000, file = new Uint8Array(table + 65536), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24, 0, 0, 2, 24, 0x8000, 1024, table, 65536].forEach((v,i) => view.setUint32(i*4, v, true));
  for (let i = 1; i < 1024; i++) file[0x8004 + i*16] = 0xe0;
  view.setUint32(0x8000, 1, true);
  file[0x8004] = 1;
  file.set(Buffer.from('_only'),table+1);
  const image = await openBinarySource(file, { ranges:{ pageSize:4096, maxReads:21, maxParserPasses:9 } });
  assert.equal(image.metadata.machoMetadata.complete, true);
  assert.equal(image.imports[0].name, '_only');
  assert.ok(image.metadata.sourceReads.requests <= 8);
});

test('REG-T3-READ-RESERVE: seven reads suffice for _only and 1,023 N_STAB rows', async () => {
  const table = 0x10000, file = new Uint8Array(table + 65536), view = new DataView(file.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 24, 0, 0, 2, 24, 0x8000, 1024, table, 65536].forEach((v,i) => view.setUint32(i*4, v, true));
  for (let i = 1; i < 1024; i++) file[0x8004 + i*16] = 0xe0;
  view.setUint32(0x8000, 1, true);
  file[0x8004] = 1;
  file.set(Buffer.from('_only'),table+1);
  for (const prefetch of [false, true]) {
    const reads = [];
    const source = { size:BigInt(file.length), read(off,n) {
      reads.push(Number(off));
      return file.slice(Number(off), Number(off)+n);
    } };
    const image = await openBinarySource(source, { ranges:{ pageSize:4096, maxReads:7, maxParserPasses:8, prefetch } });
    assert.equal(image.metadata.machoMetadata.complete, true);
    assert.equal(image.imports[0].name, '_only');
    assert.equal(image.metadata.sourceReads.requests, 7);
    assert.equal(image.metadata.sourceReads.parserPasses, 8);
    assert.ok(reads.every(off => off < 0x11000));
  }
});

for (const records of [2066,2067]) test('REG-T3-INIT-ORDER: binds and terminator take priority over init offsets at records=' + records, async () => {
  const { file, last } = denseChains(1,true);
  const view = new DataView(file.buffer);
  const section = 32 + 152 * 2 + 72; // __DATA section, leave its chained bind at offset zero intact
  const term = Number(last) + 16;
  view.setBigUint64(section + 32, BASE + BigInt(term), true);
  view.setBigUint64(section + 40, 8n, true);
  view.setUint32(section + 48, term, true);
  view.setUint32(section + 64, 0xa, true);
  view.setBigUint64(term, BASE + 0x804n, true);
  view.setUint32(0x804, 0xd65f03c0, true);
  const options = { metadataLimits:{ records } };
  for (const image of [parseMachO(file,options), await openBinarySource(file, { ...options, ranges:{ pageSize:0x4000 } })]) {
    assert.equal(image.metadata.chainedFixups.bindingSites, 2);
    assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
    assert.deepEqual(image.imports.map(i => i.sites.length), [1,1,0]);
    if (records === 2067) {
      assert.equal(image.metadata.terminators?.[0]?.address, BASE + 0x804n);
      assert.equal(image.metadata.terminators[0].valid, true);
    }
    assert.equal(image.metadata.initializers?.length ?? 0, 0);
    assert.equal(image.metadata.machoMetadata.complete, false);
  }
});

for (const mode of ['rejected','read limit','cache limit']) test('REG-T3-OPTIONAL-INIT: preserve two binds when the unused slot at 0x4100 meets a ' + mode, async () => {
  const { file, last } = denseChains(1,true);
  const view = new DataView(file.buffer);
  const section = 32 + 152 * 2 + 72, slot = Number(last) + 16;
  view.setBigUint64(section + 32, BASE + BigInt(slot), true);
  view.setBigUint64(section + 40, 8n, true);
  view.setUint32(section + 48, slot, true);
  view.setUint32(section + 64, 0x9, true); // S_MOD_INIT_FUNC_POINTERS
  view.setBigUint64(slot, BASE + 0x804n, true);
  view.setUint32(0x804, 0xd65f03c0, true);
  const pageSize = 0x4000;
  let probes = 0;
  const source = { size:BigInt(file.length), read(off,n) {
    const start = Number(off);
    if (start <= 0x4100 && start+n > 0x4100) {
      probes++;
      if (mode === 'rejected') throw new Error('unused initializer page');
    }
    return file.slice(start,start+n);
  } };
  const ranges = { pageSize };
  if (mode === 'read limit') ranges.maxReads = 4;
  if (mode === 'cache limit') ranges.maxCachedBytes = 4*pageSize + 16;
  const image = await openBinarySource(source, { metadataLimits:{ records:2066 }, ranges });
  assert.equal(image.metadata.chainedFixups.bindingSites, 2);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.deepEqual(image.imports.map(i => i.sites.length), [1,1,0]);
  assert.equal(image.metadata.initializers?.length ?? 0, 0);
  assert.equal(image.metadata.machoMetadata.complete, false);
  assert.equal(probes, mode === 'rejected' ? 1 : 0);
});

test('REG-T3-OPTIONAL-INIT: retry a required initializer on demand after a transient early failure', async () => {
  const { file } = denseChains(1,true);
  let attempts = 0;
  const source = { size:BigInt(file.length), read(off,n) {
    const start = Number(off);
    if (start <= 0x4100 && start+n > 0x4100 && ++attempts === 1) throw new Error('transient initializer failure');
    return file.slice(start,start+n);
  } };
  const image = await openBinarySource(source, { ranges:{ pageSize:0x4000 } });
  assert.equal(attempts, 2);
  assert.equal(image.metadata.initializers[0].address, BASE + 0x800n);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
});

for (const kind of [0xa,0x9]) test('REG-T3-LIFECYCLE-RESERVE: the fifth read must reach the ' + (kind === 0xa ? 'terminator' : 'constructor') + ' at 0x4200', async () => {
  const { file } = denseChains(1,true);
  const view = new DataView(file.buffer), section = 32 + 152;
  const commandSize = view.getUint32(20,true);
  file.copyWithin(section + 80, section, 32 + commandSize);
  file.fill(0,section,section + 80);
  view.setUint32(20,commandSize + 80,true);
  view.setUint32(36,232,true);
  view.setUint32(32 + 64,2,true);
  file.set(Buffer.from(kind === 0xa ? '__mod_term_func' : '__mod_init_func'),section);
  file.set(Buffer.from('__TEXT'),section+16);
  view.setBigUint64(section + 32, BASE + 0x4200n,true);
  view.setBigUint64(section + 40,8n,true);
  view.setUint32(section + 48,0x4200,true);
  view.setUint32(section + 64,kind,true);
  view.setBigUint64(0x4200,BASE + 0x804n,true);
  view.setUint32(0x804,0xd65f03c0,true);
  const reads = [];
  const source = { size:BigInt(file.length), read(off,n) {
    reads.push(Number(off));
    if (off === 0x4100n && n === 4) throw new Error('unused initializer probe');
    return file.slice(Number(off),Number(off)+n);
  } };
  const image = await openBinarySource(source, { metadataLimits:{ records:2067 }, ranges:{ pageSize:0x4000, maxReads:5 } });
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete,true);
  assert.equal(image.metadata.chainedFixups.bindingSites,2);
  const entries = kind === 0xa ? image.metadata.terminators : image.metadata.initializers;
  assert.equal(entries[0].address,BASE + 0x804n);
  assert.equal(entries[0].valid,true);
  assert.equal(image.metadata.sourceReads.requests,5);
  assert.ok(!reads.includes(0x4100));
});

test('REG-POINTER-REPLAY: pointer lookup never replays dense chains for a distant indirect symbol table', async () => {
  const { file, last } = denseChains(8, true);
  const table = file.length, bytes = new Uint8Array(table + 0x4000);
  bytes.set(file);
  const view = new DataView(bytes.buffer);
  const word = (at, value) => view.setUint32(at, value, true);
  // One indirect pointer in the existing first section and a separate LC_DYSYMTAB.
  const section = 32 + 72, commands = view.getUint32(20, true), at = 32 + commands;
  word(section + 40, 8);
  word(section + 64, 6);
  word(16, 8);
  word(20, commands + 80);
  word(at, 0xb);
  word(at + 4, 80);
  word(at + 56, table);
  word(at + 60, 1);
  const reads = [];
  const source = { size:bytes.length, read:async (offset, length) => {
    reads.push(Number(offset) + length);
    return bytes.slice(Number(offset), Number(offset) + length);
  } };
  const ranges = { pageSize:0x4000, maxPageSize:0x4000 };
  const pointers = await openBinarySource(source, { pointersOnly:true, ranges });
  assert.ok(reads.every(end => end <= table), 'the unrelated table was fetched after the chain walk');
  assert.equal(pointers.metadata.chainedFixups.bindingSitesComplete, true);
  assert.ok(pointers.metadata.sourceReads.replayedOperations < 8 * 2048);
  const { machOPointerImport } = await import('../js/binary/macho-dyld.js');
  const raw = view.getBigUint64(Number(last), true);
  assert.equal(machOPointerImport(pointers, raw, { address:BASE + last }), '_OBJC_CLASS_$_Late');
  assert.equal(machOPointerImport(pointers, raw + 1n, { address:BASE + last }), null);
  const full = await openBinarySource(source, { ranges });
  assert.ok(reads.some(end => end > table));
  assert.equal(full.metadata.indirectSymbols.records, 1);
  assert.equal(full.metadata.indirectSymbols.complete, true);
});

test('REG-POINTER-REPLAY: only the full open reads thread-local initializer slots', () => {
  const { file, last } = denseChains(1, true);
  const view = new DataView(file.buffer);
  const section = 32 + 72;
  view.setUint32(section + 40, 8, true);
  view.setUint32(section + 64, 0x15, true);
  view.setBigUint64(0x4100, BASE + 0x800n, true);
  const pointers = parseMachO(file, { pointersOnly:true });
  assert.equal(pointers.metadata.tlvInitializers, undefined);
  assert.equal(pointers.imports[1].sites[0].offset, last);
  const full = parseMachO(file);
  assert.equal(full.metadata.tlvInitializers.length, 1);
  assert.equal(full.metadata.tlvInitializers[0].raw, BASE + 0x800n);
});
