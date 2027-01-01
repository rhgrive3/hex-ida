import test from 'node:test';
import assert from 'node:assert/strict';
import { openBinarySource, auditBinary } from '../js/binary/index.js';
import { ByteView } from '../js/binary/reader.js';
import { MACHO_METADATA_LIMITS, MACHO_POINTER_RECORDS, createMachOMetadataBudget, machOPointersCut } from '../js/binary/macho-budget.js';
import { parseChainedBindingSites } from '../js/binary/macho-dyld.js';
import { applyMachOIndirectSymbols } from '../js/binary/macho-indirect-symbols.js';
import { workerClient } from './helpers/performance-worker.mjs';

/** One __DATA segment with a chained bind at its first byte. */
function chained({ pageCount = 1, size = 0x1000n, fileSize = 0x1000n, used = 0, records } = {}) {
  const bytes = new Uint8Array(0x100 + 0x3000), view = new DataView(bytes.buffer);
  const starts = 0x1c, record = starts + 8;
  view.setUint32(4, starts, true);
  view.setUint32(starts, 1, true);
  view.setUint32(starts + 4, 8, true);
  view.setUint32(record, 22 + pageCount * 2, true);
  view.setUint16(record + 4, 0x1000, true);
  view.setUint16(record + 6, 2, true); // DYLD_CHAINED_PTR_64
  view.setBigUint64(record + 8, 0x1000n, true);
  view.setUint16(record + 20, pageCount, true);
  for (let i = 1; i < pageCount; ++i) view.setUint16(record + 22 + i * 2, 0xffff, true);
  view.setBigUint64(0x100, 1n << 63n, true);
  const segment = { name:'__DATA', address:0x2000n, size, fileOffset:0x100n, fileSize };
  const image = {
    imageBase:0x1000n, segments:[segment], metadata:{ chainedFixups:{ complete:true } }, warnings:[],
    addressToOffset:a => a >= 0x2000n && a < 0x2000n + fileSize ? 0x100n + a - 0x2000n : null,
  };
  const budget = createMachOMetadataBudget(image, { limits:{ records } });
  budget.take({ records:used }, 'function-starts');
  const imports = [{ name:'_target', sites:[] }];
  const status = parseChainedBindingSites(new ByteView(bytes), { offset:0, size:0x80 }, image, imports, [segment], budget);
  return { status, image, sites:imports[0].sites };
}

test('REG-MACHO-LARGE-IMAGE: a million function and unwind rows leave room for the pointer chains', () => {
  const { status, image, sites } = chained({ used:1_012_405, records:MACHO_POINTER_RECORDS });
  assert.equal(status?.bindingSitesComplete, true);
  assert.equal(sites.length, 1);
  assert.equal(image.metadata.machoMetadata.complete, true);
  // A hostile file still ends at a fixed limit, and says so.
  const hostile = chained({ used:MACHO_POINTER_RECORDS, records:MACHO_POINTER_RECORDS });
  assert.equal(hostile.image.metadata.machoMetadata.complete, false);
  assert.equal(hostile.sites.length, 0);
});

/** Exhaust the shared budget with function starts or dense rebases before the final bind. */
function largeImage(dense = false, reverseStarts = false) {
  // __DATA has the 64 KiB read window of its own.
  const count = reverseStarts ? 2 : dense ? 430_000 : MACHO_METADATA_LIMITS.records + 100;
  const chainPage = 0x4000, pages = dense ? 270 : 4;
  const page = pages * chainPage, base = 0x100000000n;
  const alignment = dense ? chainPage : page;
  const text = Math.ceil((0x1000 + count * 4) / alignment) * alignment, data = text, link = data + page;
  const starts = link, fixups = link + Math.ceil(count / 8) * 8 + 8;
  const payload = reverseStarts ? 0x2200 : dense ? 0x300 : 0x80, size = fixups + payload;
  const bytes = new Uint8Array(size), view = new DataView(bytes.buffer), ascii = new TextEncoder();
  const u32 = (at, ...values) => values.forEach((v, i) => view.setUint32(at + i * 4, v, true));
  const u64 = (at, ...values) => values.forEach((v, i) => view.setBigUint64(at + i * 8, BigInt(v), true));
  u32(0, 0xfeedfacf, 0x0100000c, 0, 2, 6, 72 * 3 + 80 + 32 + 56);
  let at = 32;
  const segment = (name, from, length, perms, section) => {
    u32(at, 0x19, section ? 152 : 72); bytes.set(ascii.encode(name), at + 8);
    u64(at + 24, base + BigInt(from), length, from, length); u32(at + 56, perms, perms, section ? 1 : 0, 0);
    if (section) {
      bytes.set(ascii.encode('__text'), at + 72); bytes.set(ascii.encode(name), at + 88);
      u64(at + 104, base + 0x1000n, count * 4); u32(at + 120, 0x1000, 2, 0, 0, 0x80000400);
    }
    at += section ? 152 : 72;
  };
  segment('__TEXT', 0, text, 5, true);
  segment('__DATA', data, page, 3);
  segment('__LINKEDIT', link, size - link, 1);
  u32(at, 0x26, 16, starts, count + (dense ? 2 : 1)); u32(at + 16, 0x80000034, 16, fixups, payload);
  u32(at + 32, 0xc, 56, 24, 0, 0, 0); bytes.set(ascii.encode('/usr/lib/libSystem.B.dylib'), at + 56);
  view.setUint16(starts, 0x2080, true); // the first function is at 0x1000
  bytes.fill(4, starts + 2, starts + 1 + count);
  const chains = dense ? 0x1c : 0x20, imports = reverseStarts ? 0x2100 : dense ? 0x280 : 0x60;
  u32(fixups, 0, chains, imports, imports + 4, 1, 1, 0);
  u32(fixups + chains, 3, 0, 16, 0);
  const seg = fixups + chains + 16;
  u32(seg, 22 + pages * 2);
  view.setUint16(seg + 4, chainPage, true);
  view.setUint16(seg + 6, dense ? 6 : 2, true);
  u64(seg + 8, data);
  view.setUint16(seg + 20, pages, true);
  u32(fixups + imports, 1 | 1 << 9); bytes.set(ascii.encode('_target'), fixups + imports + 5);
  if (dense) {
    for (let off = 0x1000; off < 0x1000 + count * 4; off += 4) u32(off, 0xd65f03c0);
    const late = link - 8, bind = 1n << 63n;
    for (let off = data; off < late; off += 8) {
      view.setBigUint64(off, 0x1000n | ((off + 8) % chainPage ? 2n << 51n : 0n), true);
    }
    u64(late, bind);
    return { bytes, base, late, bind };
  }
  for (let i = 1; i < pages; ++i) view.setUint16(seg + 22 + i * 2, 0xffff, true);
  if (reverseStarts) {
    // Two pages with reverse-ordered starts exceed both operation budgets
    // by shifting the site table. Keep a valid bind in the first page.
    const pool = seg + 22;
    u32(seg, 22 + (pages + 4096) * 2);
    for (let i = 0; i < 2; i++) {
      const first = pages + i * 2048;
      view.setUint16(pool + (i + 1) * 2, 0x8000 | first, true);
      for (let j = 0; j < 2048; j++) {
        view.setUint16(pool + (first + j) * 2, j === 2047 ? 0x8000 : (2047 - j) * 8, true);
      }
    }
  }
  const words = [base + 0x1000n | 2n << 51n, 1n << 63n];
  u64(data, ...words);
  return { bytes, data, page, words, base };
}

test('REG-MACHO-LARGE-IMAGE: opening leaves cut pointer chains unread, the first pointer lookup reads them', async () => {
  const { bytes, data, page, words, base } = largeImage(), reads = [];
  const client = await workerClient();
  try {
    await client.request({ t:'open', file:{ size:bytes.length, read:async (offset, length) => {
      reads.push([Number(offset), length]);
      return bytes.subarray(Number(offset), Number(offset) + length);
    } } });
    const opened = await client.request({ t:'metadata', kind:'summary' });
    assert.equal(opened.metadata.chainedFixups.bindingSitesComplete, false, JSON.stringify(opened.metadata.machoMetadata?.reasons));
    const dataReads = () => reads.filter(([offset, length]) => offset < data + page && offset + length > data).length;
    assert.equal(dataReads(), 0, 'opening does not read the chains');
    const address = base + BigInt(data);
    // Several lookups at once share one read of the file.
    const [target, ...names] = await Promise.all([
      client.request({ t:'resolvePointer', raw:words[0], address }),
      client.request({ t:'resolvePointer', raw:words[1], address:address + 8n, importName:true }),
      client.request({ t:'resolvePointer', raw:words[1] + 1n, address:address + 8n, importName:true }),
    ]);
    assert.equal(target, base + 0x1000n);
    assert.deepEqual(names, ['_target', null]);
    // REG-POINTER-ROUND-TRIPS: a block answers from the same complete chains.
    const block = await client.request({ t:'resolvePointers', addresses:BigUint64Array.of(address, address + 8n), raws:BigUint64Array.of(words[0], words[1]) });
    assert.deepEqual([[...block.resolved], block.targets[0], block.imports], [[1, 0], base + 0x1000n, [[1, '_target']]]);
    assert.equal((await client.request({ t:'metadata', kind:'summary' })).metadata.chainedFixups.bindingSitesComplete, false);
    assert.equal(dataReads(), 1);
  } finally { client.close(); }
});

test('PR #10239: retry resource cutoffs only for incomplete chains', () => {
  function cut(reason, bindingSitesComplete = false) {
    return machOPointersCut({ format:'macho', metadata:{
      chainedFixups:{ bindingSitesComplete }, machoMetadata:{ reasons:[reason] },
    } });
  }
  for (const limit of Object.keys(MACHO_METADATA_LIMITS)) {
    if (limit === 'wallClockMs') continue;
    assert.equal(cut('budget:chained-pointer:' + limit), true);
    assert.equal(cut('budget:chained-pointer:' + limit, true), false);
  }
  for (const reason of ['budget:aborted', 'budget:wall-clock', 'invalid-or-truncated-payload']) {
    assert.equal(cut(reason), false);
  }
});

test('PR #10239: a default heap cutoff still permits lazy lookup of the final verified bind', async () => {
  const { bytes, base, late, bind } = largeImage(true);
  const file = { size:bytes.length, read:async (offset, length) => bytes.subarray(Number(offset), Number(offset) + length) };
  const pointers = await openBinarySource(file, {
    pointersOnly:true, metadataLimits:{ records:MACHO_POINTER_RECORDS },
    ranges:{ pageSize:65536, maxPageSize:2097152, maxCachedBytes:67108864, maxReads:4096 },
  });
  assert.equal(pointers.metadata.chainedFixups.bindingSitesComplete, true);
  assert.deepEqual(pointers.imports.map(i => [i.name, i.sites.length]), [['_target', 1]]);
  assert.equal(auditBinary(pointers).errors, 0);

  const client = await workerClient(new URL('../js/platform/worker.js?heap-cut', import.meta.url));
  try {
    await client.request({ t:'open', file });
    const { metadata } = await client.request({ t:'metadata', kind:'summary' });
    assert.equal(metadata.chainedFixups.bindingSitesComplete, false);
    assert.ok(metadata.machoMetadata.reasons.includes('budget:chained-site-storage:estimatedHeapBytes'));
    const lookup = { t:'resolvePointer', address:base + BigInt(late), importName:true };
    assert.equal(await client.request({ ...lookup, raw:bind }), '_target');
    assert.equal(await client.request({ ...lookup, raw:bind + 1n }), null);
    const after = await client.request({ t:'metadata', kind:'summary' });
    assert.deepEqual(after.metadata.machoMetadata, metadata.machoMetadata);
    assert.equal(after.metadata.chainedFixups.bindingSitesComplete, false);
  } finally { client.close(); }
});

test('REG-CHAINED-ZERO-FILL: only a page with file bytes can be missing from the chain table', () => {
  const zeroFill = chained({ size:0x3000n, fileSize:0x1000n });
  assert.deepEqual([zeroFill.status.bindingSitesComplete, zeroFill.sites.length], [true, 1]);
  assert.deepEqual(zeroFill.image.warnings, []);
  // The second page is stored in the file: whether it holds fixups is unknown.
  for (const fileSize of [0x1001n, 0x2000n, 0x3000n]) {
    const omitted = chained({ size:0x3000n, fileSize });
    assert.equal(omitted.status.bindingSitesComplete, false, String(fileSize));
    assert.ok(omitted.status.bindingSiteReasons.some(reason => /page_count/.test(reason)), String(fileSize));
  }
});

test('REG-INDIRECT-NAMELESS: thousands of stripped names keep the shared budget usable', () => {
  const count = 3000, tableAt = 0x100, symbolsAt = tableAt + count * 4 + 4, stringsAt = symbolsAt + (count + 1) * 16;
  const bytes = new Uint8Array(stringsAt + 16), view = new DataView(bytes.buffer);
  [0xfeedfacf, 0x0100000c, 0, 2, 2, 24 + 80].forEach((v, i) => view.setUint32(i * 4, v, true));
  [2, 24, symbolsAt, count + 1, stringsAt, 16].forEach((v, i) => view.setUint32(0x20 + i * 4, v, true));
  view.setUint32(0x38, 0xb, true); view.setUint32(0x3c, 80, true);
  view.setUint32(0x38 + 56, tableAt, true); view.setUint32(0x38 + 60, count + 1, true);
  for (let i = 0; i <= count; ++i) {
    view.setUint32(tableAt + i * 4, i, true);
    bytes[symbolsAt + i * 16 + 4] = 1; // external, undefined
  }
  view.setUint32(symbolsAt + count * 16, 1, true); // only the last one has a name
  bytes.set(new TextEncoder().encode('_named'), stringsAt + 1);
  const named = { name:'_named', ordinal:0, weak:false, sites:[] };
  const image = {
    bits:64, imports:[named], warnings:[], metadata:{},
    sections:[{ name:'__got', segment:'__DATA', flags:6, address:0x1000n, size:BigInt((count + 1) * 8), fileOffset:0x1000n, reserved1:0, reserved2:0 }],
  };
  applyMachOIndirectSymbols(bytes, image);
  assert.deepEqual(image.warnings, [
    'Mach-O indirect symbol index 0 has no usable LC_SYMTAB record',
    `Mach-O has ${count} indirect symbol entries without a usable LC_SYMTAB record`,
  ]);
  assert.equal(named.sites.length, 1, 'the entry behind them is read');
  assert.equal(image.metadata.indirectSymbols.complete, false, 'missing names stay a stated gap');
  assert.ok(!image.metadata.machoMetadata.reasons.some(reason => reason.startsWith('budget:')));
});

test('REG-MACHO-RETRY: a transient chain read failure cannot pin the cut image', async () => {
  const { bytes, base, data, words } = largeImage();
  const client = await workerClient(new URL('../js/platform/worker.js?chain-retry', import.meta.url));
  let attempts = 0, available = false;
  try {
    await client.request({ t:'open', file:{ size:bytes.length, read(offset, length) {
      if (Number(offset) <= data && Number(offset) + length > data) {
        attempts++;
        if (!available) throw new Error('temporary read failure');
      }
      return bytes.subarray(Number(offset), Number(offset) + length);
    } } });
    const address = base + BigInt(data);
    const { createPointerWindowResolver } = await import('../js/apple/pointer-window.js');
    let failed;
    const resolver = createPointerWindowResolver({
      read:async () => bytes.subarray(data, data+16),
      async resolveMany(request) {
        const reply = await client.request({ t:'resolvePointers', ...request });
        failed ??= reply;
        available = true;
        return reply;
      },
      resolveOne:(raw, { address }) => client.request({ t:'resolvePointer', raw, address }),
    });
    assert.equal(await resolver.resolve(words[0], { address }), base + 0x1000n);
    assert.equal(failed.resolved[0], 0);
    assert.equal(await client.request({ t:'resolvePointer', raw:words[0], address }), base + 0x1000n);
    assert.equal(attempts, 3, 'speculation, demand and one successful retry');
    assert.equal(failed.complete, false);
    assert.ok(failed.reasons.includes('pointer-chains-error'));
    const { fixture } = await import('./scpa/helpers.mjs');
    const request = { ...fixture(), snapshotId:'snap', binaryId:'binary-scpa-test', sliceId:'slice-arm64', storageAddress:String(address) };
    const scoped = await client.request({ t:'scopedApplePointer', sliceIndex:0, request });
    assert.equal(scoped.pointer?.status, 'recorded-site', 'scoped reads see improved chain coverage after retry');
    assert.equal(scoped.pointer.decoded.target, base + 0x1000n);
    assert.equal(attempts, 3);
    const page = await client.request({ t:'metadata', kind:'functions', limit:1 });
    assert.equal(page.complete, false);
    assert.ok(page.reasons.some(reason => reason.startsWith('budget:')));
  } finally { client.close(); }
});

test('REG-MACHO-READ-STATUS: a clipped read retains bytes and reports the missing suffix', async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?partial-read', import.meta.url));
  try {
    await client.open(machoBytes(Uint8Array.of(1, 2, 3)));
    const result = await client.request({ t:'readAt', addr:105n, len:4 });
    assert.deepEqual([...result.bytes], [2, 3]);
    assert.equal(result.complete, false);
    assert.equal(result.truncationReason, 'range-end');
    assert.equal(result.requestedBytes, 4);
    const exact = await client.request({ t:'readAt', addr:105n, len:2 });
    assert.equal(exact.complete, true);
  } finally { client.close(); }
});

function universal(...slices) {
  let next = 0x4000;
  const offsets = slices.map(bytes => {
    const at = next;
    next += Math.ceil(bytes.length / 0x4000) * 0x4000;
    return at;
  });
  const file = new Uint8Array(next), view = new DataView(file.buffer);
  view.setUint32(0, 0xcafebabe);
  view.setUint32(4, slices.length);
  slices.forEach((bytes, i) => {
    const subtype = slices.length > 1 ? [2, 0, 1][i] : 0;
    [0x0100000c, subtype, offsets[i], bytes.length, 14].forEach((v, j) => view.setUint32(8 + 20 * i + j * 4, v));
    file.set(bytes, offsets[i]);
    view.setUint32(offsets[i] + 8, subtype, true);
  });
  return file;
}

for (const fallback of [false, true]) test('REG-T3-FAT-READ: readAt uses container coordinates for ' + (fallback ? 'mapping fallback' : 'descriptor'), async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const thin = machoBytes(Uint8Array.of(10, 20, 30, 40));
  const v = new DataView(thin.buffer);
  v.setBigUint64(80, 107n, true); // last byte belongs to the file, outside the mapping
  const bytes = universal(thin);
  const client = await workerClient(new URL('../js/platform/worker.js?fat-read-' + fallback, import.meta.url));
  try {
    const opened = await client.request({ t:'open', file:{ size:bytes.length, read:(off,n) => bytes.slice(Number(off), Number(off)+n) } });
    const region = opened.slices[0].regions[0];
    if (fallback) await client.request({ t:'setRegions', regions:[{ ...region, size:0n }] });
    const result = await client.request({ t:'readAt', addr:105n, len:2 });
    assert.deepEqual([...result.bytes], [20, 30]);
    assert.equal(result.fileOffset, 0x4000n + 105n);
    assert.equal(result.region, fallback ? null : '__DATA');
    assert.equal(result.complete, true);
    const clipped = await client.request({ t:'readAt', addr:105n, len:4 });
    assert.deepEqual([...clipped.bytes], [20, 30]);
    assert.equal(clipped.complete, false);
  } finally { client.close(); }
});

test('REG-T3-POINTER-WAITERS: cancellation detaches one caller while the other finishes the same chain read', async () => {
  const { bytes, base, data, words } = largeImage();
  const client = await workerClient(new URL('../js/platform/worker.js?pointer-waiters', import.meta.url));
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let reads = 0;
  try {
    await client.request({ t:'open', file:{ size:bytes.length, async read(off, n) {
      if (Number(off) <= data && Number(off)+n > data) {
        reads++;
        entered.resolve();
        await gate.promise;
      }
      return bytes.subarray(Number(off), Number(off)+n);
    } } });
    const query = { t:'resolvePointer', raw:words[0], address:base + BigInt(data) };
    const first = assert.rejects(client.request({ ...query, id:2 }), /cancel|abort/i);
    const second = client.request({ ...query, id:3 });
    await entered.promise;
    await self.onmessage({ data:{ t:'cancel', epoch:1, requestId:2 } });
    gate.resolve();
    await first;
    assert.equal(await second, base + 0x1000n);
    assert.equal(reads, 1);
  } finally { gate.resolve(); client.close(); }
});

test('REG-T3-SCOPED-SLICE: a partial secondary slice keeps its recorded sites without an implicit reparse', async () => {
  const { fixture } = await import('./scpa/helpers.mjs');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const { buildObjcImage, BASE } = await import('./helpers/objc-macho-image.mjs');
  const { bytes:other } = buildObjcImage({ unwindPages:1 });
  const view = new DataView(other.buffer);
  const section = Buffer.from(other).indexOf('__unwind_info');
  view.setUint32(view.getUint32(section + 48, true), 99, true); // invalid unwind version, intact chain
  const file = universal(machoBytes(Uint8Array.of(1)), other);
  const client = await workerClient(new URL('../js/platform/worker.js?scoped-slice', import.meta.url));
  let reads = 0;
  try {
    await client.request({ t:'open', file:{ size:file.length, read(off,n) { reads++; return file.slice(Number(off),Number(off)+n); } } });
    const { metadata } = await client.request({ t:'metadata', kind:'summary', sliceIndex:1 });
    assert.equal(metadata.machoMetadata.complete, false);
    assert.equal(metadata.chainedFixups.bindingSitesComplete, true);
    const request = { ...fixture(), snapshotId:'snap', binaryId:'binary-scpa-test', sliceId:'slice-arm64', storageAddress:String(BASE + 0x4100n) };
    const before = reads;
    const result = await client.request({ t:'scopedApplePointer', sliceIndex:1, request });
    assert.equal(result.pointer?.status, 'recorded-site', result.reason);
    assert.equal(result.pointer.decoded.bind, true);
    assert.equal(result.workerCost.used.bytesRead, 8);
    assert.equal(reads, before);
    await client.request({ t:'open', epoch:2, file:{ size:file.length, read:(off,n) => file.slice(Number(off),Number(off)+n) } });
    assert.equal((await client.request({ t:'scopedApplePointer', epoch:2, sliceIndex:1, request })).reason, 'current-macho-slice-owner-unavailable');
  } finally { client.close(); }
});

for (const descriptor of [false, true]) test('REG-T3-VM-RUN: FAT read stops at __bss via ' + (descriptor ? 'descriptor' : 'fallback'), async () => {
  const thin = new Uint8Array(0x108), view = new DataView(thin.buffer);
  const u32 = (at, n) => view.setUint32(at, n, true);
  const u64 = (at, n) => view.setBigUint64(at, BigInt(n), true);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 152, 0, 0, 0x19, 152].forEach((n, i) => u32(i * 4, n));
  thin.set(Buffer.from('__DATA'), 40);
  u64(56, 0x1000); u64(64, 8); u64(72, 0x100); u64(80, 8);
  u32(88, 3); u32(92, 3); u32(96, 1);
  thin.set(Buffer.from('__bss'), 104); thin.set(Buffer.from('__DATA'), 120);
  u64(136, 0x1004); u64(144, 4); u32(168, 1); // S_ZEROFILL
  thin.set([11, 22, 33, 44, 55, 66, 77, 88], 0x100);
  const bytes = universal(thin);
  const image = await openBinarySource(bytes);
  assert.deepEqual([...await image.readVirtualAsync(0x1002n, 4)], [33, 44, 0, 0]);
  const client = await workerClient(new URL('../js/platform/worker.js?zero-fill-' + descriptor, import.meta.url));
  try {
    await client.open(bytes);
    if (descriptor) await client.request({ t:'setRegions', regions:[
      { id:'data', name:'__DATA', kind:'segment', fileOffset:0x4100n, vmAddr:0x1000n, size:8n },
    ] });
    const row = await client.request({ t:'readAt', addr:0x1002n, len:4 });
    assert.deepEqual([...row.bytes], [33, 44]);
    assert.equal(row.region, descriptor ? '__DATA' : null);
    assert.equal(row.fileOffset, 0x4102n);
    assert.equal(row.complete, false);
    assert.equal(row.truncationReason, 'range-end');
    assert.equal((await client.request({ t:'readAt', addr:0x1004n, len:2 })).found, false);
    assert.equal((await client.request({ t:'readAt', addr:0x1002n, len:2 })).complete, true);
  } finally { client.close(); }
});

test('REG-T3-PRIMARY-COVERAGE: two partial FAT slices cannot displace recovered primary sites', async () => {
  const { fixture } = await import('./scpa/helpers.mjs');
  const { buildObjcImage } = await import('./helpers/objc-macho-image.mjs');
  const { bytes, base, data, words } = largeImage();
  const { bytes:other } = buildObjcImage({ unwindPages:1 });
  const v = new DataView(other.buffer);
  v.setUint32(v.getUint32(Buffer.from(other).indexOf('__unwind_info') + 48, true), 99, true);
  const file = universal(bytes, other, other), address = base + BigInt(data);
  const client = await workerClient(new URL('../js/platform/worker.js?primary-coverage', import.meta.url));
  try {
    await client.open(file);
    const numeric = () => client.request({ t:'resolvePointer', sliceIndex:0, address, raw:words[0] });
    const request = { ...fixture(), snapshotId:'snap', binaryId:'binary-scpa-test', sliceId:'slice-arm64', storageAddress:String(address) };
    const scoped = () => client.request({ t:'scopedApplePointer', sliceIndex:0, request });
    assert.equal(await numeric(), base + 0x1000n);
    assert.equal((await scoped()).pointer.status, 'recorded-site');
    for (const sliceIndex of [1, 2]) {
      const { metadata } = await client.request({ t:'metadata', kind:'summary', sliceIndex });
      assert.equal(metadata.machoMetadata.complete, false);
      assert.equal(metadata.chainedFixups.bindingSitesComplete, true);
    }
    const retained = await scoped();
    assert.equal(retained.pointer.status, 'recorded-site');
    assert.equal(retained.pointer.decoded.target, base + 0x1000n);
    assert.equal(retained.workerCost.used.bytesRead, 8);
    assert.equal(await numeric(), base + 0x1000n);
    assert.equal((await scoped()).pointer.status, 'recorded-site');
  } finally { client.close(); }
});

test('REG-T3-REGISTERED-FAT: chunk and readAt use the slice owning the registered region', async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const file = universal(machoBytes(Uint8Array.of(92, 92)), machoBytes(Uint8Array.of(91, 91)));
  const view = new DataView(file.buffer);
  // Select arm64e at 0x8000, then register the arm64 region at 0x4000.
  for (const [i, subtype] of [0, 2].entries()) {
    view.setUint32(12 + i * 20, subtype);
    view.setUint32(0x4000 * (i+1) + 8, subtype, true);
  }
  const client = await workerClient(new URL('../js/platform/worker.js?registered-owner', import.meta.url));
  try {
    const opened = await client.request({ t:'open', file:{ size:file.length, read:(off,n) => file.slice(Number(off),Number(off)+n) } });
    assert.equal(opened.platform.selectedSliceIndex, 1);
    const region = { ...opened.slices[0].regions[0], vmAddr:104n, size:2n, fileOffset:0x4068n };
    const register = fileOffset => client.request({ t:'setRegions', regions:[{ ...region, fileOffset }] });
    const read = () => client.request({ t:'readAt', addr:104n, len:2 });
    await register(region.fileOffset);
    const chunk = await client.request({ t:'chunk', regionId:region.id, chunk:0 });
    assert.deepEqual([...chunk.bytes], [92, 92]);
    const result = await read();
    assert.deepEqual(result.bytes, chunk.bytes);
    assert.equal(result.fileOffset, region.fileOffset);
    assert.equal(result.complete, true);
    for (const off of [0x1068n, 0x4067n]) {
      await register(off);
      assert.equal((await read()).found, false, 'padding and mismatched VM ownership are unproven');
    }
    await register(0x8068n);
    assert.deepEqual([...(await read()).bytes], [91, 91]);
  } finally { client.close(); }
});

test('REG-T3-READ-PAGE: backend read-ahead projects coverage onto each fresh and cached page', async () => {
  const { Backend } = await import('../js/backend.js');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?read-ahead-coverage', import.meta.url));
  const page = 65536, file = machoBytes(new Uint8Array(2 * page - 104 - 2));
  const backend = new Backend();
  let calls = 0;
  try {
    await client.open(file);
    backend.call = (t, msg) => { calls++; return client.request({ t, ...msg }); };
    const read = addr => backend.readAt(addr, page, false, { readAhead:true });
    const check = (result, size, reason) => {
      assert.equal(result.bytes.length, size);
      assert.equal(result.requestedBytes, page);
      assert.equal(result.complete, size === page);
      assert.equal(result.truncated, size < page);
      assert.equal(result.truncationReason, reason);
    };
    check(await read(BigInt(page)), page - 2, 'range-end');
    check(await read(BigInt(page)), page - 2, 'range-end');
    check(await read(0n), page, null);
    assert.equal(calls, 1);
  } finally { backend.dispose(); client.close(); }
});

test('REG-T3-LEGACY-READ: default Mach-O worker returns exact and clipped file coverage', async () => {
  const { NodeBackend } = await import('./harness.mjs');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const bytes = machoBytes(Uint8Array.of(1, 2, 3));
  const backend = new NodeBackend();
  await backend.open(new Blob([bytes]));
  for (const len of [4, 2]) {
    const result = await backend.readAt(105n, len, false);
    assert.deepEqual([...result.bytes], [2, 3]);
    assert.equal(result.requestedBytes, len);
    assert.equal(result.complete, len === 2);
    assert.equal(result.truncated, len > 2);
    assert.equal(result.truncationReason, len > 2 ? 'range-end' : null);
  }
});

test('REG-T3-REGION-CACHE: registration invalidates complete read-ahead pages from the default FAT slice', async () => {
  const { Backend } = await import('../js/backend.js');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const page = 65536, file = universal(...[92, 91].map(value => machoBytes(new Uint8Array(page).fill(value))));
  const view = new DataView(file.buffer);
  for (const [i, subtype] of [0, 2].entries()) {
    view.setUint32(12 + i * 20, subtype);
    view.setUint32([0x4000, 0x18000][i] + 8, subtype, true);
  }
  const backend = new Backend();
  const client = await workerClient(new URL('../js/platform/worker.js?registered-page', import.meta.url));
  try {
    const opened = await client.request({ t:'open', file:{ size:file.length, read:(off,n) => file.slice(Number(off),Number(off)+n) } });
    backend.call = (t,msg) => client.request({ t, ...msg });
    backend._callTo = (_,t,msg) => backend.call(t,msg);
    const read = () => backend.readAt(0n, page, false, { readAhead:true });
    const old = await read();
    assert.equal(old.fileOffset, 0x18000n);
    assert.equal(old.bytes[104], 91);
    const region = { ...opened.slices[0].regions[0], fileOffset:0x4000n };
    await backend.registerRegions([region]);
    const chunk = await client.request({ t:'chunk', regionId:region.id, chunk:0 });
    const direct = await backend.readAt(0n, page, false);
    assert.equal(chunk.bytes[104], 92);
    assert.equal(direct.bytes[104], 92);
    for (const result of [await read(), await read()]) {
      assert.equal(result.bytes[104], 92);
      assert.equal(result.fileOffset, 0x4000n);
      assert.equal(result.complete, true);
    }
  } finally { backend.dispose(); client.close(); }
});

test('REG-T3-REGION-CACHE: late reads started before or during registration cannot seed the new map', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend(), old = Promise.withResolvers(), registering = Promise.withResolvers();
  const page = value => ({ found:true, bytes:new Uint8Array(65536).fill(value) });
  const read = () => backend.readAt(0n, 65536, false, { readAhead:true });
  try {
    backend._callTo = () => registering.promise;
    backend.call = () => old.promise;
    const before = assert.rejects(read(), { name:'StaleRequestError' });
    const swap = backend.registerRegions([]);
    const during = assert.rejects(read(), { name:'StaleRequestError' });
    registering.resolve();
    await swap;
    backend.call = async () => page(92);
    old.resolve(page(91));
    await Promise.all([before, during]);
    assert.equal((await read()).bytes[104], 92);
  } finally { backend.dispose(); }
});

test('REG-T3-EMPTY-PAGE: a found legacy region starting at EOF projects an uncached empty page', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  let calls = 0;
  try {
    backend.call = async (_, { len }) => {
      calls++;
      return { found:true, fileOffset:32n, bytes:new Uint8Array(), requestedBytes:len,
        truncated:true, complete:false, truncationReason:'range-end' };
    };
    for (const readAhead of [false, true, true]) {
      const result = await backend.readAt(0n, 65536, false, { readAhead });
      assert.equal(result.bytes.length, 0);
      assert.equal(result.requestedBytes, 65536);
      assert.equal(result.truncationReason, 'range-end');
      assert.equal(result.complete, false);
      assert.equal(result.truncated, true);
    }
    assert.equal(calls, 3);
  } finally { backend.dispose(); }
});

for (const ahead of [true,false]) for (const legacy of [false,true]) for (const peerFails of [false,true]) {
  const id = ahead ? 'REG-T3-REGION-EPOCH' : 'REG-T3-DIRECT-REGION';
  test(id + ': ' + (legacy ? 'legacy' : 'platform') + ' stale page during ' + (peerFails ? 'peer failure' : 'slice change'), async () => {
    const { Backend } = await import('../js/backend.js');
    const { machoBytes } = await import('./helpers/performance-worker.mjs');
    const file = universal(...[92,91].map(value => machoBytes(new Uint8Array(65536).fill(value))));
    const backend = new Backend(), gate = Promise.withResolvers(), entered = Promise.withResolvers();
    let registered;
    const region = fileOffset => ({ ...registered, vmAddr:0n, fileOffset, size:65536n });
    const active = legacy ? 'legacy' : 'platform';
    let client, register, direct;
    try {
      if (legacy) {
        const { NodeBackend } = await import('./harness.mjs');
        const worker = new NodeBackend();
        registered = (await worker.open(new Blob([file]))).slices[0].regions[0];
        direct = () => worker.readAt(0n,ahead ? 65536 : 256,false);
        register = async regions => {
          const post = globalThis.postMessage, replies = [];
          try {
            globalThis.postMessage = msg => replies.push(msg);
            await self.onmessage({ data:{ t:'setRegions', id:90001, regions } });
            assert.equal(replies.at(-1)?.t, 'ok', replies.at(-1)?.error);
          } finally { globalThis.postMessage = post; }
        };
      } else {
        client = await workerClient(new URL('../js/platform/worker.js?region-epoch-' + ahead + '-' + peerFails, import.meta.url));
        registered = (await client.request({ t:'open', file:{ size:file.length, read:(off,n) => file.slice(Number(off),Number(off)+n) } })).slices[0].regions[0];
        direct = () => client.request({ t:'readAt', addr:0n, len:ahead ? 65536 : 256 });
        register = regions => client.request({ t:'setRegions', regions });
      }
      await register([region(0x18000n)]);
      assert.equal((await direct()).bytes[104], 91);
      backend.formatId = 'macho';
      backend._engineWorker = () => active; // Match the real route exercised by direct() below.
      backend.call = async () => {
        const response = await direct();
        if (!peerFails) { entered.resolve(); await gate.promise; }
        return response;
      };
      backend._callTo = async (route,_,{ regions }) => {
        if (route !== active) {
          if (peerFails) throw new Error('peer failed');
          return;
        }
        if (peerFails) { entered.resolve(); await gate.promise; }
        await register(regions);
      };
      const read = () => ahead ? backend.readAt(0n,65536,false,{ readAhead:true }) : backend.readAt(0n,256,false);
      if (peerFails) {
        let settled = false;
        const registration = assert.rejects(backend.registerRegions([region(0x4000n)]), /peer failed/).then(() => { settled = true; });
        await entered.promise;
        await new Promise(resolve => setImmediate(resolve));
        const early = settled;
        const during = await Promise.allSettled([read()]);
        gate.resolve();
        await registration;
        assert.equal(early, false, 'must wait for the surviving worker');
        assert.equal(during[0].reason?.name, 'StaleRequestError');
      } else {
        const delayed = read();
        await entered.promise;
        await backend.registerRegions([region(0x4000n)]);
        gate.resolve();
        await assert.rejects(delayed, { name:'StaleRequestError' });
      }
      assert.equal((await direct()).bytes[104],92);
      assert.equal((await read()).bytes[104],92);
      assert.equal((await read()).bytes[104],92);
    } finally { gate.resolve(); backend.dispose(); client?.close(); }
  });
}

test('REG-T3-REGION-EPOCH: reject cached hits and short-block fallbacks across map changes', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend(), started = Promise.withResolvers(), held = Promise.withResolvers();
  const block = { found:true, bytes:new Uint8Array(65536).fill(91) };
  const read = addr => backend.readAt(addr,65536,false,{ readAhead:true });
  try {
    backend._callTo = async () => ({ ok:true });
    backend.call = async (_, { addr }) => {
      if (addr === 0n) return block;
      started.resolve();
      return held.promise;
    };
    await read(0n);
    const fallback = read(65536n);
    await started.promise;
    const hit = read(0n);
    const change = backend.registerRegions([]);
    held.resolve(block);
    const results = await Promise.allSettled([hit,fallback]);
    await change;
    assert.deepEqual(results.map(r => r.reason?.name), ['StaleRequestError','StaleRequestError']);
  } finally { held.resolve(block); backend.dispose(); }
});

test('REG-T3-DIRECT-REGION: direct text reads preserve request ID, cancellation and map ownership', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  try {
    const requests = [];
    backend.call = (_, message) => {
      assert.equal(message.text, true);
      const request = Promise.withResolvers();
      requests.push(request);
      request.promise.requestId = requests.length;
      request.promise.cancel = () => { request.reject(new Error('cancelled')); return true; };
      return request.promise;
    };
    backend._callTo = async () => ({ ok:true });
    const read = () => backend.readAt(0n,256,true,{ readAhead:true });
    const cancelled = read();
    assert.equal(cancelled.requestId, 1);
    assert.equal(cancelled.cancel(), true);
    await assert.rejects(cancelled, /cancelled/);
    const stale = read();
    assert.equal(stale.requestId, 2);
    await backend.registerRegions([]);
    requests[1].resolve({ found:true, complete:true, text:'old slice' });
    await assert.rejects(stale, { name:'StaleRequestError' });
  } finally { backend.dispose(); }
});

for (const failed of ['legacy','platform']) test('REG-T3-REMAP-OWNER: reject stale ' + failed + ' reads until the route confirms the map', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  const offsets = new Map(), calls = [];
  let rejectDelivery = false;
  backend.formatId = 'macho';
  const route = name => { backend.formatId = name === 'legacy' ? 'macho' : 'elf'; };
  backend._callTo = async (name, type, payload) => {
    if (type === 'setRegions') {
      if (rejectDelivery && name === failed) throw new Error('worker missed map');
      offsets.set(name,payload.regions[0].fileOffset);
      return { ok:true };
    }
    assert.equal(type,'readAt');
    calls.push(name);
    const fileOffset = offsets.get(name);
    return { found:true, fileOffset, bytes:new Uint8Array(payload.len).fill(fileOffset === 0x4000n ? 92 : 91), complete:true };
  };
  const read = ahead => backend.readAt(0n,ahead ? 65536 : 256,false,{ readAhead:ahead });
  try {
    await backend.registerRegions([{ fileOffset:0x18000n }]);
    assert.equal((await read(true)).bytes[104],91);
    rejectDelivery = true;
    await assert.rejects(backend.registerRegions([{ fileOffset:0x4000n }]), /worker missed map/);
    route(failed === 'platform' ? 'legacy' : 'platform');
    for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[104],92);
    route(failed);
    assert.equal(offsets.get(failed),0x18000n);
    const before = calls.length;
    for (const ahead of [false,true]) await assert.rejects(read(ahead), { name:'StaleRequestError' });
    assert.equal(calls.length,before);
    rejectDelivery = false;
    route('legacy');
    await backend.registerRegions([{ fileOffset:0x4000n }]);
    route(failed);
    for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[104],92);
  } finally { backend.dispose(); }
});

test('REG-T3-REMAP-OWNER: an older acknowledgement cannot certify a newer failed registration', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend(), old = Promise.withResolvers();
  backend.formatId = 'elf';
  backend._callTo = (name,type,{regions}) => {
    if (type === 'readAt') return Promise.resolve({ found:true, bytes:Uint8Array.of(92) });
    return regions[0].id === 'old' ? old.promise : Promise.reject(new Error('missed update'));
  };
  try {
    const pending = backend.registerRegions([{ id:'old' }]);
    await assert.rejects(backend.registerRegions([{ id:'new' }]), /missed update/);
    old.resolve({ ok:true });
    await pending;
    await assert.rejects(backend.readAt(0n,1,false),{ name:'StaleRequestError' });
    backend.transportEpoch++;
    backend.file = new Blob([Uint8Array.of(92)]);
    assert.equal((await backend.readAt(0n,1,false)).bytes[0],92);
  } finally { old.resolve(); backend.dispose(); }
});

for (const kind of ['symbols','chains']) test('REG-T3-FAT-LAYOUT: alternate read clips at __bss without accessing ' + kind, async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const thin = new Uint8Array(0x40000), view = new DataView(thin.buffer);
  const u32 = (at,n) => view.setUint32(at,n,true);
  const u64 = (at,n) => view.setBigUint64(at,BigInt(n),true);
  const command = kind === 'symbols' ? [2,24,0x20000,1,0x21000,16] : [0x80000034,16,0x20000,128];
  [0xfeedfacf,0x0100000c,0,2,2,152+command.length*4,0,0,0x19,152].forEach((n,i) => u32(i*4,n));
  thin.set(Buffer.from('__DATA'),40);
  u64(56,0x100); u64(64,8); u64(72,0x100); u64(80,8);
  u32(88,3); u32(92,3); u32(96,1);
  thin.set(Buffer.from('__bss'),104); thin.set(Buffer.from('__DATA'),120);
  u64(136,0x104); u64(144,4); u32(168,1);
  command.forEach((n,i) => u32(184+i*4,n));
  thin.set([92,93,94,95,96,97,98,99],0x100);
  const bytes = universal(thin,machoBytes(Uint8Array.of(91)));
  const fat = new DataView(bytes.buffer);
  fat.setUint32(12,0); fat.setUint32(0x4008,0,true);
  fat.setUint32(32,2); fat.setUint32(0x44008,2,true);
  const client = await workerClient(new URL('../js/platform/worker.js?layout-' + kind, import.meta.url));
  let rejected = 0;
  try {
    const opened = await client.request({ t:'open', file:{ size:bytes.length, read(off,n) {
      if (Number(off) <= 0x24000 && Number(off)+n > 0x24000) {
        rejected++;
        throw new Error('unavailable ' + kind);
      }
      return bytes.slice(Number(off),Number(off)+n);
    } } });
    assert.equal(opened.platform.selectedSliceIndex,1);
    const region = { ...opened.slices[0].regions[0], vmAddr:0x100n, size:8n, fileOffset:0x4100n };
    await client.request({ t:'setRegions', regions:[region] });
    const chunk = await client.request({ t:'chunk', regionId:region.id, chunk:0 });
    assert.deepEqual([...chunk.bytes.slice(0,4)],[92,93,94,95]);
    for (const len of [4,8]) {
      const result = await client.request({ t:'readAt', addr:0x100n, len });
      assert.deepEqual([...result.bytes],[92,93,94,95]);
      assert.equal(result.fileOffset,0x4100n);
      assert.equal(result.complete,len === 4);
    }
    assert.equal((await client.request({ t:'readAt', addr:0x104n, len:1 })).found,false);
    assert.equal(rejected,0);
    await assert.rejects(client.request({ t:'metadata', kind:'summary', sliceIndex:0 }),/unavailable/);
    assert.ok(rejected > 0,'layout reads cannot impersonate a full metadata parse');
  } finally { client.close(); }
});

// Model the wire protocol so Backend records each actual participant and
// verifies its commit acknowledgement even when the map itself is synthetic.
function remapPorts(backend, handle) {
  for (const name of ['legacy','platform']) {
    backend[name + 'Worker'] = {
      async postMessage(message) {
        const { id, epoch, t, openOutcome, openRequestId } = message;
        if (id == null) return;
        try {
          const result = openOutcome === 'commit' ? { openRequestId } : await handle(name,t,message);
          this.onmessage?.({ data:{ t:'ok', id, epoch, result } });
        } catch (error) {
          this.onmessage?.({ data:{ t:'err', id, epoch, error:error.message } });
        }
      },
    };
  }
}

for (const ahead of [false,true]) test('REG-T3-REMAP-ROLLBACK: failed open retains split map for ' + (ahead ? 'read-ahead' : 'direct reads'), async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend(), attempt = Promise.withResolvers();
  const offsets = new Map();
  let failOpen = false, missed = false;
  remapPorts(backend, async (name, type, payload) => {
    if (type === 'open') return failOpen ? attempt.promise : { formatId:'macho', slices:[] };
    if (type === 'setRegions') {
      if (missed && name === 'legacy') throw new Error('missed registration');
      offsets.set(backend.transportEpoch + name,payload.regions[0].fileOffset);
      return { ok:true };
    }
    assert.equal(type,'readAt');
    const fileOffset = offsets.get(backend.transportEpoch + name);
    return { found:true, fileOffset, bytes:new Uint8Array(payload.len).fill(fileOffset === 0x18000n ? 91 : 92), complete:true };
  });
  const read = () => backend.readAt(0n,ahead ? 65536 : 256,false,{ readAhead:ahead });
  const register = fileOffset => backend.registerRegions([{ vmAddr:0n, size:65536n, fileOffset }]);
  try {
    await backend.open(Uint8Array.of(0xcf,0xfa,0xed,0xfe));
    const epoch = backend.transportEpoch;
    await register(0x18000n);
    assert.equal((await read()).bytes[104],91);
    missed = true;
    await assert.rejects(register(0x4000n),/missed registration/);
    await assert.rejects(read(),{ name:'StaleRequestError' });
    missed = false;
    failOpen = true;
    const opening = backend.open(Uint8Array.of(0x7f,0x45,0x4c,0x46));
    assert.notEqual(backend.transportEpoch,epoch);
    await register(0x4000n);
    attempt.reject(new Error('ELF open failed'));
    await assert.rejects(opening,/ELF open failed/);
    assert.equal(backend.transportEpoch,epoch);
    assert.equal(offsets.get(epoch + 'legacy'),0x18000n);
    assert.equal(offsets.get(epoch + 'platform'),0x4000n);
    await assert.rejects(read(),{ name:'StaleRequestError' });
    await register(0x4000n);
    assert.equal((await read()).bytes[104],92);
  } finally { attempt.resolve(); backend.dispose(); }
});

for (const bss of [false,true]) test('REG-T3-ELF-REMAP: setRegions moves ' + (bss ? 'zero-fill' : 'file-backed') + ' VA to offset 0x2000', async () => {
  // ELF64 PT_LOAD has four initialized bytes followed by four zero-fill bytes.
  const bytes = new Uint8Array(0x2004), view = new DataView(bytes.buffer);
  bytes.set([0x7f,0x45,0x4c,0x46,2,1,1]);
  const u16 = (at,n) => view.setUint16(at,n,true);
  const u32 = (at,n) => view.setUint32(at,n,true);
  const u64 = (at,n) => view.setBigUint64(at,BigInt(n),true);
  u16(16,2); u16(18,62); u32(20,1); u64(24,0x400000); u64(32,64);
  u16(52,64); u16(54,56); u16(56,1); u16(58,64);
  u32(64,1); u32(68,5); u64(72,0x1000); u64(80,0x400000);
  u64(88,0x400000); u64(96,4); u64(104,8); u64(112,0x1000);
  bytes.fill(91,0x1000,0x1004);
  bytes.set([92,93,94,95],0x2000);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-remap-' + bss, import.meta.url));
  try {
    const opened = await client.request({ t:'open', file:{ size:bytes.length,
      read:(off,n) => bytes.slice(Number(off),Number(off)+n) } });
    assert.equal(opened.formatId,'elf');
    const addr = bss ? 0x400004n : 0x400000n;
    const read = () => client.request({ t:'readAt', addr, len:4 });
    const before = await read();
    if (bss) assert.equal(before.found,false);
    else assert.deepEqual([...before.bytes],[91,91,91,91]);
    const region = { ...opened.slices[0].regions[0], vmAddr:addr, fileOffset:0x2000n, size:4n };
    await client.request({ t:'setRegions', regions:[region] });
    const chunk = await client.request({ t:'chunk', regionId:region.id, chunk:0 });
    assert.deepEqual([...chunk.bytes],[92,93,94,95]);
    const after = await read();
    assert.equal(after.found,true);
    assert.deepEqual([...after.bytes],[92,93,94,95]);
    assert.equal(after.fileOffset,0x2000n);
    assert.equal(after.complete,true);
  } finally { client.close(); }
});

test('REG-T3-REMAP-ROLLBACK: cached read-ahead cannot escape the failed open', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend(), attempt = Promise.withResolvers();
  backend.formatId = 'macho';
  remapPorts(backend, async (name,type,payload) => {
    if (type === 'open') return attempt.promise;
    if (type === 'setRegions') return { ok:true };
    assert.equal(type,'readAt');
    return { found:true, bytes:new Uint8Array(payload.len).fill(backend.transportEpoch ? 92 : 91), complete:true };
  });
  const read = () => backend.readAt(0n,65536,false,{ readAhead:true });
  try {
    await backend.registerRegions([{ fileOffset:0x18000n }]);
    assert.equal((await read()).bytes[104],91);
    const opening = backend.open(Uint8Array.of(0x7f,0x45,0x4c,0x46));
    await backend.registerRegions([{ fileOffset:0x4000n }]);
    await assert.rejects(read(),{ name:'StaleRequestError' });
    const call = backend.call;
    const openingToken = backend._opening;
    backend.call = (type,payload) => call.call(backend,type,payload,null,null,{ opening:openingToken });
    assert.equal((await read()).bytes[104],92);
    backend.call = call;
    attempt.reject(new Error('ELF open failed'));
    await assert.rejects(opening,/ELF open failed/);
    assert.equal((await read()).bytes[104],91);
  } finally { attempt.resolve(); backend.dispose(); }
});

test('REG-T3-ELF-REMAP: canonical thin Mach-O descriptor still stops at __bss', async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const bytes = machoBytes(new Uint8Array(88)), view = new DataView(bytes.buffer);
  view.setUint32(20,152,true); view.setUint32(36,152,true); view.setUint32(96,1,true);
  bytes.set(Buffer.from('__bss'),104); bytes.set(Buffer.from('__DATA'),120);
  view.setBigUint64(136,188n,true); view.setBigUint64(144,4n,true); view.setUint32(168,1,true);
  bytes.set([92,93,94,95,96,97,98,99],184);
  const client = await workerClient(new URL('../js/platform/worker.js?thin-bss', import.meta.url));
  try {
    await client.open(bytes);
    await client.request({ t:'setRegions', regions:[
      { id:'data', name:'__DATA', kind:'segment', fileOffset:0n, vmAddr:0n, size:192n },
    ] });
    const read = await client.request({ t:'readAt', addr:184n, len:8 });
    assert.deepEqual([...read.bytes],[92,93,94,95]);
    assert.equal(read.complete,false);
    assert.equal((await client.request({ t:'readAt', addr:188n, len:4 })).found,false);
  } finally { client.close(); }
});

function stagedRemap(backend, file = Uint8Array.of(0xcf,0xfa,0xed,0xfe)) {
  let firstPlatformOpen = true;
  const opened = Promise.withResolvers(), delivery = Promise.withResolvers();
  const offsets = new Map([['legacy',0x18000n],['platform',0x18000n]]);
  backend.formatId = 'macho';
  remapPorts(backend, async (name,type,payload) => {
    if (type === 'open') {
      if (name === 'legacy') return { slices:[] };
      if (!firstPlatformOpen) return { formatId:'macho', slices:[] };
      firstPlatformOpen = false;
      return opened.promise;
    }
    if (type === 'setRegions') {
      if (name === 'legacy') await delivery.promise;
      offsets.set(name,payload.regions[0].fileOffset);
      return { ok:true };
    }
    assert.equal(type,'readAt');
    const fileOffset = offsets.get(name);
    return { found:true, fileOffset, bytes:new Uint8Array(payload.len).fill(fileOffset === 0x4000n ? 92 : 91), complete:true };
  });
  const opening = backend.open(file);
  const registration = backend.registerRegions([{ vmAddr:0n, size:65536n, fileOffset:0x4000n }]);
  return { opened, delivery, offsets, opening, registration };
}

for (const ahead of [false,true]) test('REG-T3-REMAP-COMMIT: staged split map survives commit for ' + (ahead ? 'read-ahead' : 'direct reads'), async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  const read = () => backend.readAt(0n,ahead ? 65536 : 256,false,{ readAhead:ahead });
  try {
    const staged = stagedRemap(backend);
    staged.delivery.reject(new Error('legacy missed map'));
    await assert.rejects(staged.registration,/legacy missed map/);
    assert.equal(staged.offsets.get('legacy'),0x18000n);
    assert.equal(staged.offsets.get('platform'),0x4000n);
    await assert.rejects(read(),{ name:'StaleRequestError' });
    staged.opened.resolve({ formatId:'macho', slices:[] });
    await staged.opening;
    assert.equal(backend.formatId,'macho');
    await assert.rejects(read(),{ name:'StaleRequestError' });
  } finally { backend.dispose(); }
});

test('REG-T3-REMAP-COMMIT: registration in flight at commit remains pending until delivery', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  const staged = stagedRemap(backend);
  try {
    staged.opened.resolve({ formatId:'macho', slices:[] });
    await staged.opening;
    await assert.rejects(backend.readAt(0n,256,false),{ name:'StaleRequestError' });
    staged.delivery.resolve();
    await staged.registration;
    assert.equal((await backend.readAt(0n,256,false)).bytes[104],92);
  } finally { staged.delivery.resolve(); backend.dispose(); }
});

test('REG-T3-REMAP-COMMIT: a rollback and immediate epoch reuse cannot adopt a failed map', async () => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  try {
    const staged = stagedRemap(backend, Uint8Array.of(0x7f,0x45,0x4c,0x46));
    const epoch = backend.transportEpoch;
    staged.delivery.reject(new Error('legacy missed map'));
    await assert.rejects(staged.registration,/legacy missed map/);
    staged.opened.reject(Object.assign(new Error('open failed'),{ formatId:'elf' }));
    await assert.rejects(staged.opening,/open failed/);
    // No intervening read or registration can clear the abandoned state.
    await backend.open(Uint8Array.of(0xcf,0xfa,0xed,0xfe));
    assert.equal(backend.transportEpoch,epoch);
    for (const ahead of [false,true]) {
      const row = await backend.readAt(0n,ahead ? 65536 : 256,false,{ readAhead:ahead });
      assert.equal(row.bytes[104],91);
    }
  } finally { backend.dispose(); }
});

test('REG-T3-SHIFTED-BSS: shifted thin Mach-O read stops at VA 188', async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const bytes = machoBytes(new Uint8Array(96)), view = new DataView(bytes.buffer);
  view.setUint32(20,152,true); view.setUint32(36,152,true); view.setUint32(96,1,true);
  bytes.set(Buffer.from('__bss'),104); bytes.set(Buffer.from('__DATA'),120);
  view.setBigUint64(136,188n,true); view.setBigUint64(144,4n,true); view.setUint32(168,1,true);
  bytes.fill(91,184,188);
  bytes.set([92,93,94,95,96,97,98,99],192);
  const client = await workerClient(new URL('../js/platform/worker.js?thin-shifted-bss',import.meta.url));
  try {
    const opened = await client.request({ t:'open', file:{ size:bytes.length,
      read:(off,n) => bytes.slice(Number(off),Number(off)+n) } });
    const segment = opened.slices[0].regions.find(r => r.kind === 'segment' && r.vmAddr === 0n);
    assert.ok(segment);
    const region = { ...segment, vmAddr:184n, fileOffset:192n, size:8n };
    await client.request({ t:'setRegions', regions:[region] });
    const row = await client.request({ t:'readAt', addr:184n, len:8 });
    assert.equal(row.fileOffset,192n);
    assert.deepEqual([...row.bytes],[92,93,94,95]);
    assert.equal(row.complete,false);
    assert.equal(row.truncated,true);
    assert.equal(row.truncationReason,'range-end');
    assert.equal((await client.request({ t:'readAt', addr:188n, len:4 })).found,false);
    assert.equal((await client.request({ t:'readAt', addr:184n, len:4 })).complete,true);
  } finally { client.close(); }
});

for (const fails of [false,true]) test('REG-T3-LATE-REGISTRATION: real legacy ' + (fails ? 'failure' : 'acknowledgement') + ' after commit', async () => {
  const { Backend } = await import('../js/backend.js');
  const { ProductNodeWorker } = await import('../tools/validation/public-benchmark/node-worker.mjs');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const bytes = universal(...[92,91].map(value => machoBytes(new Uint8Array(65536).fill(value))));
  const file = new File([bytes],'two-slices');
  const backend = new Backend();
  const legacy = new ProductNodeWorker(new URL('../js/worker.js',import.meta.url));
  const platform = new ProductNodeWorker(new URL('../js/platform/worker.js',import.meta.url),{ type:'module' });
  backend.legacyWorker = legacy;
  backend.platformWorker = platform;
  try {
    await backend.open(file);
    const regions = fileOffset => [backend.legacyInfo,backend.platformInfo].map(info => ({
      ...info.slices[0].regions[0], vmAddr:0n, size:65536n, fileOffset,
    }));
    // Delay only delivery to the backend. Both workers execute the real
    // open, remap and read handlers, with normal pending request IDs.
    const deliver = legacy.onmessage;
    const holdReply = () => {
      const held = Promise.withResolvers();
      legacy.onmessage = event => {
        if (event.data.t !== 'ok' && event.data.t !== 'err') return deliver(event);
        legacy.onmessage = deliver;
        held.resolve(event);
      };
      return held.promise;
    };
    const staged = holdReply();
    const opening = backend.open(file);
    const openReply = await staged;
    assert.equal(openReply.data.t,'ok');
    await backend.registerRegions(regions(0x18000n));
    const raw = name => backend._callTo(name,'readAt',{ addr:0n, len:256, text:false },null,null,{ opening:backend._opening });
    assert.equal((await raw('legacy')).bytes[104],91);
    const held = holdReply();
    const remap = regions(0x4000n);
    // The platform ignores a null descriptor. Legacy rejects it before
    // applying the remap, producing an actual error reply to hold.
    if (fails) remap.unshift(null);
    const registration = Promise.allSettled([backend.registerRegions(remap)]);
    const reply = await held;
    assert.equal(reply.data.t,fails ? 'err' : 'ok');
    deliver(openReply);
    await opening;
    assert.equal((await raw('legacy')).bytes[104],fails ? 91 : 92);
    assert.equal((await raw('platform')).bytes[104],92);
    const read = ahead => backend.readAt(0n,ahead ? 65536 : 256,false,{ readAhead:ahead });
    for (const ahead of [false,true]) await assert.rejects(read(ahead),{ name:'StaleRequestError' });
    deliver(reply);
    const [result] = await registration;
    assert.equal(backend.pending.has(reply.data.id),false);
    if (fails) {
      assert.equal(result.status,'rejected');
      assert.equal(result.reason.message,reply.data.error);
      for (const ahead of [false,true]) await assert.rejects(read(ahead),{ name:'StaleRequestError' });
      await backend.registerRegions(regions(0x4000n));
    } else assert.equal(result.status,'fulfilled');
    for (const ahead of [false,true]) {
      const page = await read(ahead);
      assert.equal(page.bytes[104],92);
      assert.equal(page.complete,true);
    }
  } finally {
    backend.dispose();
    await Promise.all([legacy.terminate(),platform.terminate()]);
  }
});

for (const section of [true,false]) test('REG-T3-UNMAPPED-BSS: read from VA 182 stops at ' + (section ? '__bss' : 'segment zero-fill') + ' at 188', async () => {
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const bytes = machoBytes(new Uint8Array(96)), view = new DataView(bytes.buffer);
  const u64 = (at,n) => view.setBigUint64(at,BigInt(n),true);
  u64(56,184); u64(64,8); u64(72,184); u64(80,section ? 8 : 4);
  if (section) {
    view.setUint32(20,152,true); view.setUint32(36,152,true); view.setUint32(96,1,true);
    bytes.set(Buffer.from('__bss'),104); bytes.set(Buffer.from('__DATA'),120);
    u64(136,188); u64(144,4); view.setUint32(168,1,true);
  }
  bytes.set([92,93,94,95,96,97,98,99],192);
  const client = await workerClient(new URL('../js/platform/worker.js?outside-bss-' + section,import.meta.url));
  try {
    const opened = await client.request({ t:'open', file:{ size:bytes.length,
      read:(off,n) => bytes.slice(Number(off),Number(off)+n) } });
    const segment = opened.slices[0].regions.find(r => r.kind === 'segment' && r.vmAddr === 184n);
    assert.ok(segment);
    const region = { ...segment, vmAddr:182n, fileOffset:192n, size:8n };
    await client.request({ t:'setRegions', regions:[region,{ ...region, id:'unrelated', vmAddr:400n }] });
    const read = (addr,len) => client.request({ t:'readAt', addr, len });
    const unrelated = await read(400n,8);
    assert.equal(unrelated.complete,true);
    assert.deepEqual([...unrelated.bytes],[92,93,94,95,96,97,98,99]);
    assert.equal((await read(188n,2)).found,false);
    const row = await read(182n,8);
    assert.deepEqual([...row.bytes],[92,93,94,95,96,97]);
    assert.equal(row.fileOffset,192n);
    assert.equal(row.complete,false);
    assert.equal(row.truncated,true);
    assert.equal(row.truncationReason,'range-end');
    assert.equal((await read(182n,6)).complete,true);
  } finally { client.close(); }
});

test('REG-T3-ACK-ORDER: registration delivery permutations with both worker transports', async t => {
  const { Backend } = await import('../js/backend.js');
  const { ProductNodeWorker } = await import('../tools/validation/public-benchmark/node-worker.mjs');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const file = new File([universal(...[92,91].map(value => machoBytes(new Uint8Array(65536).fill(value))))],'ack-order');
  const backend = new Backend();
  const legacy = backend.legacyWorker = new ProductNodeWorker(new URL('../js/worker.js',import.meta.url));
  const platform = backend.platformWorker = new ProductNodeWorker(new URL('../js/platform/worker.js',import.meta.url),{ type:'module' });
  const regions = offset => [backend.legacyInfo,backend.platformInfo].map(info => ({
    ...info.slices[0].regions[0], vmAddr:0n, size:65536n, fileOffset:offset,
  }));
  // Neither _callTo nor a worker handler is replaced. Hold only the
  // terminal message after the worker has processed the request.
  function hold(worker) {
    const deliver = worker.onmessage;
    return new Promise(resolve => {
      worker.onmessage = event => {
        if (!['ok','err'].includes(event.data.t)) return deliver(event);
        worker.onmessage = deliver;
        resolve({ ...event.data, release:() => deliver(event) });
      };
    });
  }
  async function stage() {
    const held = Promise.all([hold(legacy),hold(platform)]);
    const done = Promise.allSettled([backend.open(file)]);
    const [reply,peer] = await held;
    assert.equal(reply.t,'ok');
    assert.equal(peer.t,'ok');
    peer.release();
    return { reply, done, epoch:backend.transportEpoch };
  }
  async function commit(open) {
    open.reply.release();
    assert.equal((await open.done)[0].status,'fulfilled');
  }
  const read = ahead => backend.readAt(0n,ahead ? 65536 : 256,false,{ readAhead:ahead });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  // L/P identify legacy/platform. Each digit is an issued generation.
  // The failures column names the route which rejects that generation.
  const orders = [
    ['older success before commit', '--', 'P1 L2 P2 L1 commit'],
    ['older success after commit', '--', 'P1 P2 L2 commit L1 L1'],
    ['three generations across commit', 'LP-', 'L3 P3 P1 commit L2 L1 P2'],
    ['latest legacy failure', '-L', 'P1 L2 commit P2 L1'],
    ['latest platform failure', '-P', 'L1 P2 commit L2 P1'],
    ['late success after rollback', '--', 'P1 L2 rollback P2 L1'],
    ['rollback then reuse before old success', '--', 'P1 P2 reuse L2 L1'],
    ['rollback then reuse before old failure', 'LP-', 'L2 P1 reuse L1 P2 P3 L3'],
    ['supersession', '--', 'L1 P2 supersede P1 L2'],
    ['dispose while opening', '--', 'P1 L2 dispose L1 P2'],
  ];
  try {
    await t.test('REG-OPEN-REGION-EPOCH: commit carries only its registrations, slice changes retire both', async () => {
      await backend.open(file);
      const open = await stage();
      const token = backend._opening;
      const pendingRead = hold(legacy);
      const probe = backend._callTo('legacy','readAt',{ addr:0n, len:256, text:false },null,null,{ opening:token });
      const stale = assert.rejects(probe,{ name:'StaleRequestError' });
      const readReply = await pendingRead;
      assert.equal(readReply.t,'ok');
      const held = Promise.all([hold(legacy),hold(platform)]);
      const registered = Promise.allSettled([backend.registerRegions(regions(0x4000n))]);
      const replies = await held;
      const map = backend._resolveRegionState();
      await commit(open);
      await stale;
      assert.equal(backend._opening,null);
      assert.equal(backend._resolveRegionState(),map);
      assert.equal(backend.pending.has(readReply.id),false);
      readReply.release();
      for (const reply of replies) {
        const pending = backend.pending.get(reply.id);
        assert.equal(pending?.regionOpening,token);
        assert.equal(pending.uiEpoch,backend.gen);
        assert.equal(pending.transportEpoch,backend.transportEpoch);
        reply.release();
      }
      assert.deepEqual(await registered,[{ status:'fulfilled', value:{ ok:true } }]);
      for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[104],92);
      const delayed = Promise.all([hold(legacy),hold(platform)]);
      const cancelled = assert.rejects(backend.registerRegions(regions(0x18000n)),{ name:'StaleRequestError' });
      const old = await delayed;
      backend.advanceEpoch();
      await cancelled;
      for (const reply of old) reply.release();
      assert.equal(map.pending,0);
      assert.equal(backend.pending.size,0);
      for (const ahead of [false,true]) await assert.rejects(read(ahead),{ name:'StaleRequestError' });
    });
    for (const rollback of [false,true]) await t.test('REG-COMMITTED-REMAP: outstanding confirmations at ' + (rollback ? 'rollback' : 'replacement commit'), async () => {
      await backend.open(file);
      const held = Promise.all([hold(legacy),hold(platform)]);
      const registered = Promise.allSettled([backend.registerRegions(regions(0x4000n))]);
      const [l,p] = await held;
      const previous = backend._resolveRegionState();
      const open = await stage();
      await backend.registerRegions(regions(0x18000n));
      const next = backend._resolveRegionState();
      assert.notEqual(previous,next);
      l.release();
      await tick();
      assert.equal(previous.confirmed.get('legacy'),1);
      assert.equal(previous.pending,1);
      assert.equal(backend.pending.has(p.id),true);
      for (const ahead of [false,true]) await assert.rejects(read(ahead),{ name:'StaleRequestError' });
      if (rollback) {
        assert.equal(backend.cancel(open.reply.id),true);
        assert.equal((await open.done)[0].status,'rejected');
        assert.equal(backend._resolveRegionState(),previous);
        assert.equal(backend.pending.has(p.id),true);
        for (const ahead of [false,true]) await assert.rejects(read(ahead),{ name:'StaleRequestError' });
        p.release();
        assert.deepEqual(await registered,[{ status:'fulfilled', value:{ ok:true } }]);
        assert.equal(previous.confirmed.get('platform'),1);
      } else {
        await commit(open);
        assert.equal(backend._resolveRegionState(),next);
        assert.equal(backend.pending.has(p.id),false);
        p.release();
        assert.equal((await registered)[0].reason?.name,'StaleRequestError');
        assert.equal(previous.confirmed.has('platform'),false);
      }
      for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[104],rollback ? 92 : 91);
      assert.equal(previous.pending,0);
      assert.equal(backend.pending.size,0);
    });
    for (const [name,failures,order] of orders) await t.test(name, async () => {
      await backend.open(file);
      await backend.registerRegions(regions(0x18000n));
      const open = await stage();
      const replies = new Map(), jobs = [], sent = new Set();
      for (let i = 1; i <= failures.length; ++i) {
        const remap = regions(i === failures.length ? 0x4000n : 0x18000n);
        // A null entry fails legacy before application. An invalid size
        // fails platform's staged index before it replaces the old map.
        if (failures[i-1] === 'L') remap.unshift(null);
        if (failures[i-1] === 'P') remap.push({ id:'invalid', vmAddr:1n, size:'invalid', fileOffset:0n });
        const held = Promise.all([hold(legacy),hold(platform)]);
        jobs.push(Promise.allSettled([backend.registerRegions(remap)]));
        const [l,p] = await held;
        for (const [route,reply] of [['L',l],['P',p]]) {
          assert.equal(reply.t,failures[i-1] === route ? 'err' : 'ok');
          replies.set(route+i,reply);
        }
      }
      const map = backend._resolveRegionState();
      let abandoned = false, replacement = null, leaked = [], retired;
      const highest = { L:0, P:0 };
      for (const action of order.split(' ')) {
        if (action === 'commit') await commit(open);
        else if (replies.has(action)) {
          const reply = replies.get(action);
          reply.release();
          sent.add(action);
          if (!abandoned && reply.t === 'ok') highest[action[0]] = Math.max(highest[action[0]],Number(action[1]));
        } else {
          abandoned = true;
          retired = new Map(map.confirmed);
          if (action === 'dispose') backend.dispose();
          else if (action === 'supersede') replacement = await stage();
          else assert.equal(backend.cancel(open.reply.id),true);
          assert.equal((await open.done)[0].status,'rejected');
          leaked = [...replies.values()].filter(r => backend.pending.has(r.id)).map(r => r.id);
          if (action === 'reuse') {
            replacement = await stage();
            assert.equal(replacement.epoch,open.epoch);
          }
          if (replacement) await backend.registerRegions(regions(0x18000n));
        }
        await tick();
        if (abandoned) {
          assert.equal(map.pending,0,'abandoned registrations settle without a reply');
          assert.deepEqual(map.confirmed,retired,'late replies cannot update the retired state');
          if (!backend.disposed) {
            const live = backend._resolveRegionState();
            assert.notEqual(live,map);
            assert.equal(live.pending,0);
            assert.equal(live.generation,1);
            assert.equal(live.confirmed.get('legacy'),1);
            assert.equal(live.confirmed.get('platform'),1);
          }
          continue;
        }
        const waiting = jobs.filter((_,i) => !sent.has('L'+(i+1)) || !sent.has('P'+(i+1))).length;
        assert.equal(map.pending,waiting,action);
        assert.equal(backend._resolveRegionState(),map);
        for (const [key,route] of [['L','legacy'],['P','platform']]) {
          assert.equal(map.confirmed.get(route) ?? 0,highest[key],action+' '+route);
          // Exercise both routes through normal readAt dispatch.
          backend.formatId = key === 'L' ? 'macho' : 'elf';
          for (const ahead of [false,true]) {
            if (backend._opening && !waiting && highest[key] === failures.length) {
              const probe = await backend._callTo(route,'readAt',{ addr:0n, len:ahead ? 65536 : 256, text:false },
                null,null,{ opening:backend._opening });
              assert.equal(probe.bytes[104],92);
            }
            if (backend._opening || waiting || highest[key] !== failures.length) await assert.rejects(read(ahead),{ name:'StaleRequestError' });
            else assert.equal((await read(ahead)).bytes[104],92);
          }
          backend.formatId = 'macho';
        }
      }
      if (replacement) await commit(replacement);
      assert.deepEqual(leaked,[],'retire abandoned IDs before any late reply or epoch reuse');
      for (const [i,job] of jobs.entries()) {
        const [result] = await job;
        if (abandoned) assert.equal(result.reason?.name,'StaleRequestError');
        else assert.equal(result.status,failures[i] === '-' ? 'fulfilled' : 'rejected');
      }
      assert.equal(map.pending,0);
      assert.equal(backend.pending.size,0);
      if (abandoned && !backend.disposed) {
        assert.notEqual(backend._resolveRegionState(),map);
        for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[104],91);
      }
    });
  } finally {
    backend.dispose();
    await Promise.all([legacy.terminate(),platform.terminate()]);
  }
});

test('REG-COMMITTED-REMAP: a truncated ELF cannot strand a pending Mach-O registration', async () => {
  const { Backend } = await import('../js/backend.js');
  const { ProductNodeWorker } = await import('../tools/validation/public-benchmark/node-worker.mjs');
  const { machoBytes } = await import('./helpers/performance-worker.mjs');
  const binary = machoBytes(new Uint8Array(65536).fill(91));
  binary[120] = 92;
  const file = new File([binary],'committed.macho');
  const badElf = new File([Uint8Array.of(0x7f,0x45,0x4c,0x46,2,1,1,0,...new Uint8Array(8))],'broken.elf');
  const backend = new Backend();
  const legacy = backend.legacyWorker = new ProductNodeWorker(new URL('../js/worker.js',import.meta.url));
  const platform = backend.platformWorker = new ProductNodeWorker(new URL('../js/platform/worker.js',import.meta.url),{ type:'module' });
  try {
    await backend.open(file);
    const epoch = backend.transportEpoch;
    const read = ahead => backend.readAt(104n,ahead ? 65536 : 1,false,{ readAhead:ahead });
    for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[0],91);
    const regions = [backend.legacyInfo,backend.platformInfo].map(info => ({
      ...info.slices[0].regions[0], fileOffset:16n, size:65536n,
    }));
    const registration = backend.registerRegions(regions);
    const replacement = backend.open(badElf);
    const [registered,opened] = await Promise.allSettled([registration,replacement]);
    assert.equal(opened.status,'rejected');
    assert.match(opened.reason.message,/read outside file/);
    assert.equal(backend.file,file);
    assert.equal(backend.transportEpoch,epoch);
    assert.equal((await backend.call('readAt',{ addr:104n, len:1 })).bytes[0],92);
    for (const ahead of [false,true]) assert.equal((await read(ahead)).bytes[0],92);
    assert.deepEqual(registered,{ status:'fulfilled', value:{ ok:true } });
    const map = backend._resolveRegionState();
    assert.equal(map.pending,0);
    for (const route of ['legacy','platform']) assert.equal(map.confirmed.get(route),map.generation);
    assert.equal(backend.pending.size,0);
  } finally {
    backend.dispose();
    await Promise.all([legacy.terminate(),platform.terminate()]);
  }
});

test('REG-OBJC-IMPORT-PASS: share a cut pointer pass only within one import scan', async () => {
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const attempts = () => getFallbackCount('platform-worker:pointer_chains_incomplete');
  const { bytes, data, words, base } = largeImage(false, true);
  const client = await workerClient(new URL('../js/platform/worker.js?import-pass', import.meta.url));
  const open = () => client.request({ t:'open', file:{ size:bytes.length,
    read:async (offset, length) => bytes.subarray(Number(offset), Number(offset) + length) } });
  const bind = { t:'resolvePointer', importName:true, address:base + BigInt(data + 8), raw:words[1], sliceIndex:0, importPass:7 };
  try {
    await open();
    const before = attempts();
    assert.equal(await client.request(bind), '_target');
    assert.equal(attempts(), before + 1);
    assert.equal(await client.request({ ...bind, raw:bind.raw + 1n }), null);
    assert.equal(await client.request({ ...bind, address:bind.address + 0xc000n }), null);
    assert.equal(await client.request(bind), '_target');
    assert.equal(attempts(), before + 1, 'stale or missing words must not restart this pass');
    await client.request({ t:'releaseImportPass', importPass:9 });
    assert.equal(await client.request(bind), '_target');
    assert.equal(attempts(), before + 1);
    await client.request({ t:'releaseImportPass', importPass:7 });
    assert.equal(await client.request(bind), '_target');
    assert.equal(attempts(), before + 2);
    assert.equal(await client.request({ ...bind, importPass:8 }), '_target');
    assert.equal(attempts(), before + 3);
    assert.equal(await client.request({ ...bind, importPass:undefined }), '_target');
    assert.equal(attempts(), before + 4);
    await open();
    assert.equal(await client.request({ ...bind, importPass:8 }), '_target');
    assert.equal(attempts(), before + 5);
  } finally { client.close(); }
});

test('REG-OBJC-IMPORT-PASS: cancellation releases one scan and stale replies cannot cross a file switch', async t => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  t.after(() => backend.dispose());
  const messages = [];
  let cancelled = 0;
  backend._callTo = (worker, operation, payload) => {
    assert.equal(worker, 'platform');
    const task = Promise.withResolvers();
    messages.push({ operation, ...payload, ...task });
    if (operation === 'releaseImportPass') task.resolve(null);
    task.promise.cancel = () => { cancelled++; };
    return task.promise;
  };
  const controller = new AbortController();
  const pass = backend.beginPointerImportPass(0, controller.signal);
  const first = pass.lookup(1n, 2n);
  messages[0].resolve('_target');
  assert.equal(await first, '_target');
  const pending = pass.lookup(3n, 4n);
  controller.abort();
  await assert.rejects(pending, { name:'AbortError' });
  assert.equal(cancelled, 1);
  messages[1].resolve('_late');
  pass.release();
  pass.release();
  await assert.rejects(pass.lookup(1n, 2n), { name:'AbortError' });
  assert.deepEqual(messages.map(m => m.operation), ['resolvePointer','resolvePointer','releaseImportPass']);
  assert.deepEqual(messages.map(m => m.importPass), Array(3).fill(messages[0].importPass));
  const other = backend.beginPointerImportPass(0);
  const old = other.lookup(1n, 2n);
  assert.notEqual(messages[3].importPass, messages[0].importPass);
  backend.advanceEpoch();
  messages[3].resolve('_stale');
  await assert.rejects(old, { stale:true });
  other.release();
});

test('REG-SWIFT-POINTER-PASS: partial windows and individual words share one bounded traversal', async () => {
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const attempts = () => getFallbackCount('platform-worker:pointer_chains_incomplete');
  const { bytes, data, words, base } = largeImage(false, true);
  const client = await workerClient(new URL('../js/platform/worker.js?swift-pass', import.meta.url));
  const address = base + BigInt(data);
  const batch = { t:'resolvePointers', sliceIndex:0, swiftPass:17,
    addresses:BigUint64Array.of(address, address+8n, address+0xc000n), raws:BigUint64Array.of(...words, words[1]) };
  const one = { t:'resolvePointer', sliceIndex:0, swiftPass:17, address, raw:words[0] };
  try {
    await client.request({ t:'open', file:{ size:bytes.length,
      read:async (offset, length) => bytes.subarray(Number(offset), Number(offset)+length) } });
    const before = attempts();
    const first = await client.request(batch);
    assert.equal(first.complete, false);
    assert.equal(first.partial, true);
    assert.ok(first.reasons.includes('pointer-chains-incomplete'));
    assert.deepEqual([...first.resolved], [1,0,0]);
    assert.deepEqual(first.imports, [[1,'_target']]);
    assert.equal(await client.request(one), base+0x1000n);
    const bind = { ...one, address:address+8n, raw:words[1], importName:true };
    assert.equal(await client.request(bind), '_target');
    assert.equal(await client.request({ ...bind, raw:words[1]+1n }), null);
    assert.equal(await client.request({ ...bind, address:address+0xc000n }), null);
    const retry = await client.request(batch);
    assert.deepEqual(retry, first);
    assert.equal(attempts(), before+1, 'do not walk the same budget-cut chains per word');
    const objc = { ...bind, swiftPass:undefined, importPass:99 };
    assert.equal(await client.request(objc), '_target');
    await client.request({ t:'releaseImportPass', importPass:17 });
    assert.equal(await client.request(objc), '_target');
    assert.equal(attempts(), before+1, 'ending Swift does not invalidate the active import scan');
    assert.equal(await client.request({ ...one, swiftPass:18 }), base+0x1000n);
    assert.equal(attempts(), before+2);
    assert.equal(await client.request({ ...one, swiftPass:undefined }), base+0x1000n);
    assert.equal(attempts(), before+3, 'unscoped calls must still retry');
    await self.onmessage({ data:{ t:'cancel', epoch:1, requestId:123 } });
    await self.onmessage({ data:{ t:'cancel', epoch:0 } });
    assert.equal(await client.request({ ...one, swiftPass:18 }), base+0x1000n);
    assert.equal(attempts(), before+3, 'unrelated cancellations leave the scope alive');
    await self.onmessage({ data:{ t:'cancel', epoch:1 } });
    assert.equal(await client.request({ ...one, swiftPass:18 }), base+0x1000n);
    assert.equal(attempts(), before+4, 'a transport cancellation retires the scope even before a new open');
  } finally { client.close(); }
});

test('REG-SWIFT-POINTER-PASS: cancel outstanding windows and reject stale individual words', async t => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend(), messages = [];
  t.after(() => backend.dispose());
  let cancelled = 0;
  backend._callTo = (route, operation, payload) => {
    assert.equal(route, 'platform');
    const task = Promise.withResolvers();
    task.promise.cancel = () => { cancelled++; };
    messages.push({ ...task, operation, ...payload });
    if (operation === 'releaseImportPass') task.resolve(null);
    return task.promise;
  };
  const controller = new AbortController();
  const pass = backend.beginSwiftPointerPass(2, controller.signal);
  const word = pass.importOne(1n, { address:2n });
  messages[0].resolve('_name');
  assert.equal(await word, '_name');
  const pending = pass.resolveMany({ addresses:BigUint64Array.of(2n), raws:BigUint64Array.of(1n) });
  controller.abort();
  await assert.rejects(pending, { name:'AbortError' });
  messages[1].resolve(null);
  pass.release();
  pass.release();
  assert.equal(cancelled, 1);
  assert.deepEqual(messages.map(m=>m.operation), ['resolvePointer','resolvePointers','releaseImportPass']);
  assert.equal(messages[0].importName, true);
  assert.equal(messages[1].sliceIndex, 2);
  assert.equal(messages[0].swiftPass, messages[1].swiftPass);
  assert.equal(messages[2].importPass, messages[1].swiftPass);
  const other = backend.beginSwiftPointerPass(2);
  const old = other.resolveOne(1n, { address:2n });
  assert.notEqual(messages[3].swiftPass, messages[0].swiftPass);
  backend.advanceEpoch();
  messages[3].resolve(7n);
  await assert.rejects(old, { stale:true, name:'AbortError' });
  other.release();
});
