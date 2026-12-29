import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteView } from '../js/binary/reader.js';
import { createMachOMetadataBudget } from '../js/binary/macho-budget.js';
import { parseChainedBindingSites } from '../js/binary/macho-dyld.js';
import { applyMachOIndirectSymbols } from '../js/binary/macho-indirect-symbols.js';

/** One __DATA segment with a chained bind at its first byte. */
function chained({ pageCount = 1, size = 0x1000n, fileSize = 0x1000n, used = 0 } = {}) {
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
  const budget = createMachOMetadataBudget(image);
  budget.take({ records:used }, 'function-starts');
  const imports = [{ name:'_target', sites:[] }];
  const status = parseChainedBindingSites(new ByteView(bytes), { offset:0, size:0x80 }, image, imports, [segment], budget);
  return { status, image, sites:imports[0].sites };
}

test('REG-MACHO-LARGE-IMAGE: a million function and unwind rows leave room for the pointer chains', () => {
  const { status, image, sites } = chained({ used:1_010_411 });
  assert.equal(status?.bindingSitesComplete, true);
  assert.equal(sites.length, 1);
  assert.equal(image.metadata.machoMetadata.complete, true);
  // A hostile file still ends at a fixed limit, and says so.
  const hostile = chained({ used:1_500_000 });
  assert.equal(hostile.image.metadata.machoMetadata.complete, false);
  assert.equal(hostile.sites.length, 0);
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
