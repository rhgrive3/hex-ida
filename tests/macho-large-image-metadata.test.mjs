import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteView } from '../js/binary/reader.js';
import { MACHO_METADATA_LIMITS, MACHO_POINTER_RECORDS, createMachOMetadataBudget } from '../js/binary/macho-budget.js';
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

/** More functions than the record limit, then one rebase and one bind in __DATA. */
function largeImage() {
  // __DATA has the 64 KiB read window of its own.
  const count = MACHO_METADATA_LIMITS.records + 100, page = 0x10000, base = 0x100000000n;
  const text = Math.ceil((0x1000 + count * 4) / page) * page, data = text, link = data + page;
  const starts = link, fixups = link + Math.ceil(count / 8) * 8 + 8, size = fixups + 0x80;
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
  u32(at, 0x26, 16, starts, count + 1); u32(at + 16, 0x80000034, 16, fixups, 0x80);
  u32(at + 32, 0xc, 56, 24, 0, 0, 0); bytes.set(ascii.encode('/usr/lib/libSystem.B.dylib'), at + 56);
  view.setUint16(starts, 0x2080, true); // the first function is at 0x1000
  bytes.fill(4, starts + 2, starts + 1 + count);
  u32(fixups, 0, 0x20, 0x60, 0x64, 1, 1, 0);
  u32(fixups + 0x20, 3, 0, 0x10, 0);
  u32(fixups + 0x30, 30); view.setUint16(fixups + 0x34, page / 4, true); view.setUint16(fixups + 0x36, 2, true);
  u64(fixups + 0x38, data); u32(fixups + 0x40, 0); view.setUint16(fixups + 0x44, 4, true);
  for (let i = 1; i < 4; ++i) view.setUint16(fixups + 0x46 + i * 2, 0xffff, true);
  u32(fixups + 0x60, 1 | 1 << 9); bytes.set(ascii.encode('_target'), fixups + 0x65);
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
