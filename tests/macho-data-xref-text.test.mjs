/**
 * REG-DATA-XREF-TEXT: references to a text that code only reaches through data.
 *
 * bainary-test holds its class names, selectors, @"text" and type strings at any
 * byte address. References showed nothing for them and called that complete.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMachOSlots } from '../js/chained.js';
import { programXrefRows } from '../js/analysis/query/app-adapter.js';

const BASE = 0x100000000n, DATA = 0x4000, FIXUPS = 0x8000;
const at = offset => BASE + BigInt(offset);

/** One __TEXT and one __DATA_CONST segment; `slots` maps a data offset to its target, in one format-6 chain. */
function image({ sections, slots = {}, words = {}, chained = true }) {
  const file = new Uint8Array(0x9000), dv = new DataView(file.buffer);
  const put32 = (p, ...values) => values.forEach((v, i) => dv.setUint32(p + i * 4, v, true));
  const put64 = (p, ...values) => values.forEach((v, i) => dv.setBigUint64(p + i * 8, BigInt(v), true));
  const text = (p, value) => file.set(new TextEncoder().encode(value), p);
  put32(0, 0xfeedfacf, 0x0100000c, 0, 2, 3);
  let p = 32;
  for (const [name, start] of [['__TEXT', 0], ['__DATA_CONST', DATA]]) {
    const own = sections.filter(s => s.segment === name), size = 72 + 80 * own.length;
    put32(p, 0x19, size); text(p + 8, name);
    put64(p + 24, at(start), 0x4000, start, 0x4000);
    put32(p + 64, own.length);
    own.forEach((s, i) => {
      const q = p + 72 + 80 * i;
      text(q, s.name); text(q + 16, name);
      put64(q + 32, at(s.start), s.size);
      put32(q + 48, s.zerofill ? 0 : s.start, 0, 0, 0, s.zerofill ? 1 : 0);
    });
    p += size;
  }
  put32(p, chained ? 0x80000034 : 0x26, 16, FIXUPS, 0x80);
  put32(20, p + 16 - 32);
  put32(FIXUPS, 0, 28, 80, 80, 0, 1, 0, 2, 0, 24);
  const S = FIXUPS + 52, offsets = Object.keys(slots).map(Number).sort((a, b) => a - b);
  put32(S, 24); dv.setUint16(S + 4, 0x4000, true); dv.setUint16(S + 6, 6, true);
  put64(S + 8, DATA); dv.setUint16(S + 20, 1, true);
  dv.setUint16(S + 22, offsets.length ? offsets[0] - DATA : 0xffff, true);
  offsets.forEach((offset, i) => {
    const next = i + 1 < offsets.length ? BigInt((offsets[i + 1] - offset) / 4) : 0n;
    put64(offset, next << 51n | slots[offset] - BASE);
  });
  for (const [offset, value] of Object.entries(words)) dv.setInt32(Number(offset), value, true);
  return new Blob([file]);
}
const odd = at(0x1017);

async function inBothModes(run) {
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const mode of ['auto', 'js']) { globalThis.HEX_ENGINE = mode; await run(mode); }
  } finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous; }
}

test('REG-DATA-XREF-TEXT: string objects, selector slots, class data and method lists lead to an unaligned text', async () => {
  const file = image({
    sections:[
      { segment:'__TEXT', name:'__cstring', start:0x1000, size:0x100 },
      { segment:'__TEXT', name:'__objc_methlist', start:0x2000, size:32 },
      { segment:'__DATA_CONST', name:'__cfstring', start:DATA, size:64 },
      { segment:'__DATA_CONST', name:'__objc_const', start:DATA + 0x100, size:32 },
      { segment:'__DATA_CONST', name:'__objc_selrefs', start:DATA + 0x200, size:16 },
      { segment:'__DATA_CONST', name:'__bss', start:DATA + 0x300, size:64, zerofill:true },
    ],
    slots:{ [DATA + 16]:odd, [DATA + 48]:odd + 1n, [DATA + 0x108]:odd, [DATA + 0x208]:odd },
    // One relative method list of two entries: name, types, implementation.
    words:{ 0x2000:0x8000000c | 0, 0x2004:2, 0x200c:0x1017 - 0x200c, 0x2018:0x1018 - 0x2018 },
  });
  await inBothModes(async mode => {
    const slots = await openMachOSlots(file);
    assert.deepEqual(await slots.dataReferencesTo(odd, 10), {
      sites:[0x200c, DATA + 16, DATA + 0x108, DATA + 0x208].map(at),
      objects:[{ address:at(DATA), role:'string-object' }, { address:at(DATA + 0x208), role:'selector' }],
      complete:true,
    }, mode);
    // A neighbour one byte further keeps its own references.
    assert.deepEqual((await slots.dataReferencesTo(odd + 1n, 10)).sites, [at(0x2018), at(DATA + 48)], mode);
    assert.deepEqual(await slots.dataReferencesTo(odd + 2n, 10), { sites:[], complete:true }, mode);
  });
});

test('REG-DATA-XREF-TEXT: relative tables of an image without chained fixups are searched too', async () => {
  const list = { segment:'__TEXT', name:'__objc_methlist', start:0x2000, size:32 };
  const words = { 0x2000:0x8000000c | 0, 0x2004:2, 0x200c:0x1017 - 0x200c, 0x2018:0x1018 - 0x2018 };
  const file = extra => image({ sections:[list, ...extra], words, chained:false });
  await inBothModes(async mode => {
    // Pointers in __DATA are rebased by older opcodes, which this search does not follow.
    const some = await openMachOSlots(file([{ segment:'__DATA_CONST', name:'__objc_const', start:DATA, size:32 }]));
    assert.deepEqual(await some.dataReferencesTo(odd, 10), { sites:[at(0x200c)], complete:false }, mode);
    const all = await openMachOSlots(file([]));
    assert.deepEqual(await all.dataReferencesTo(odd, 10), { sites:[at(0x200c)], complete:true }, mode);
    assert.deepEqual(await all.dataReferencesTo(odd + 2n, 10), { sites:[], complete:true }, mode);
  });
});

test('REG-DATA-XREF-TEXT: the instruction that uses the string object or the selector stub is listed', async () => {
  const text = 0x5017n, object = 0x9000n, slot = 0x9100n, stub = 0x3018n;
  const app = {
    symbols:{ functionStartAt:a => a === stub + 4n ? stub : null },
    store:{ get:key => key === 'regions' ? [{ section:'__objc_stubs', vmAddr:0x3000n, size:0x100n }] : null },
    backend:{ dataReferencesTo:async () => ({ sites:[object + 16n, slot], complete:true,
      objects:[{ address:object, role:'string-object' }, { address:slot, role:'selector' }] }) },
  };
  const program = {
    refSitesTo:address => address === object ? [{ site:0x2004n, kind:'adrp' }] : address === slot ? [{ site:stub + 4n }] : [],
    callSitesTo:address => address === stub ? [{ site:0x2040n, caller:0x2000n }, { site:0x2080n, caller:0x2070n }] : [],
  };
  const { rows, complete } = await programXrefRows(app, program, text, 10);
  assert.equal(complete, true);
  assert.deepEqual(rows.map(r => [r.kind, r.site, r.via]), [
    ['reference', 0x2004n, 'string-object'], ['call', 0x2040n, 'selector'], ['call', 0x2080n, 'selector'],
    ['data-pointer', object + 16n, undefined], ['data-pointer', slot, undefined],
  ]);
});

test('REG-DATA-XREF-TEXT: counts, sizes and flags of a table are not pointers', async () => {
  const P = 0x2000, words = {
    // A field descriptor of a class with 12-byte records and one field.
    [P]:0x1017 - P, [P + 4]:0, [P + 8]:0x000c0001, [P + 12]:1, [P + 16]:2, [P + 20]:0x1100 - (P + 20), [P + 24]:0x1018 - (P + 24),
  };
  const table = extra => image({ sections:[{ segment:'__TEXT', name:'__swift5_fieldmd', start:P, size:28 }], words:{ ...words, ...extra } });
  await inBothModes(async mode => {
    const slots = await openMachOSlots(table());
    assert.deepEqual((await slots.dataReferencesTo(at(0x1017), 10)).sites, [at(P)], mode);
    assert.deepEqual((await slots.dataReferencesTo(at(0x1018), 10)).sites, [at(P + 24)], mode);
    // The record count at +12 and the flags at +16 point just behind themselves.
    for (const offset of [P + 13, P + 18, P + 4]) assert.deepEqual(await slots.dataReferencesTo(at(offset), 10), { sites:[], complete:true }, mode);
    // An unknown layout proves nothing, and says so.
    const odd = await openMachOSlots(table({ [P + 8]:0x00100001 }));
    assert.deepEqual(await odd.dataReferencesTo(at(0x1017), 10), { sites:[], complete:false }, mode);
  });
});

test('REG-DATA-XREF-TEXT: the name field of a Swift context descriptor counts, the same word elsewhere does not', async () => {
  for (const name of ['__constg_swiftt', '__const']) {
    const file = flags => image({ sections:[{ segment:'__TEXT', name, start:0x2000, size:16 }],
      words:{ 0x2000:flags, 0x2008:0x1017 - 0x2008 } });
    await inBothModes(async mode => {
      assert.deepEqual((await (await openMachOSlots(file(0x80000050 | 0))).dataReferencesTo(at(0x1017), 10)).sites, [at(0x2008)], mode);
      // Such a word may be another field, so the search is not complete.
      assert.deepEqual(await (await openMachOSlots(file(0x12345))).dataReferencesTo(at(0x1017), 10), { sites:[], complete:false }, mode);
      // { 0, 77, distance } is no module: a module has no parent.
      const plain = image({ sections:[{ segment:'__TEXT', name, start:0x2000, size:16 }], words:{ 0x2004:77, 0x2008:0x1017 - 0x2008 } });
      assert.deepEqual((await (await openMachOSlots(plain)).dataReferencesTo(at(0x1017), 10)).sites, [], mode);
    });
  }
});

test('REG-DATA-XREF-TEXT: pages follow each other when code and slots are in opposite order', async () => {
  const objects = Array.from({ length:6 }, (_, i) => ({ address:0x9000n + BigInt(i * 8), role:'class' }));
  const app = { store:{ get:() => null }, backend:{ dataReferencesTo:async (target, slice, limit) => ({
    sites:objects.slice(0, limit).map(o => o.address), objects:objects.slice(0, limit), complete:objects.length <= limit, queryLimited:objects.length > limit }) } };
  const program = { callSitesTo:() => [], refSitesTo:address => {
    const i = objects.findIndex(o => o.address === address);
    return i < 0 ? [] : [{ site:0x5000n - BigInt(i * 0x100) }];
  } };
  const seen = [];
  for (let offset = 0; offset < 12; offset += 2) {
    const { rows } = await programXrefRows(app, program, 0x7000n, offset + 2);
    seen.push(...rows.slice(offset, offset + 2).map(r => r.site));
  }
  assert.deepEqual(seen, [0x4b00n, 0x4c00n, 0x4d00n, 0x4e00n, 0x4f00n, 0x5000n, ...objects.map(o => o.address)]);
});

test('REG-DATA-XREF-TEXT: a selector load outside a known stub start is shown as itself', async () => {
  const slot = 0x9100n, site = 0x3010n;
  const app = { store:{ get:key => key === 'regions' ? [{ section:'__objc_stubs', vmAddr:0x3000n, size:0x100n }] : null },
    backend:{ dataReferencesTo:async () => ({ sites:[slot], complete:true, objects:[{ address:slot, role:'selector' }] }) } };
  const program = { refSitesTo:a => a === slot ? [{ site }] : [], callSitesTo:a => a === 0x5017n ? [] : [{ site:0x2040n }] };
  for (const start of [null, 0x3000n]) {
    const { rows } = await programXrefRows({ ...app, symbols:{ functionStartAt:() => start } }, program, 0x5017n, 10);
    assert.deepEqual(rows.map(r => [r.kind, r.site]), [['reference', site], ['data-pointer', slot]]);
  }
});

test('REG-DATA-XREF-TEXT: plain pointers of older rebase opcodes are no proof of absence', async () => {
  const file = new Uint8Array(await image({ sections:[{ segment:'__DATA_CONST', name:'__objc_const', start:DATA, size:16n }] }).arrayBuffer());
  const dv = new DataView(file.buffer);
  for (let p = 32, end = 32 + dv.getUint32(20, true); p < end; p += dv.getUint32(p + 4, true))
    if (dv.getUint32(p, true) === 0x80000034) dv.setUint32(p, 0x26, true);
  const slots = await openMachOSlots(new Blob([file]));
  assert.deepEqual(await slots.dataReferencesTo(odd, 10), { sites:[], complete:false });
});

test('REG-DATA-XREF-PAGE: a later stub with earlier sites does not displace page one on continuation', async () => {
  const stub = 0x3000n, slot = 0x9100n;
  const app = {
    symbols:{ functionStartAt:site => site },
    store:{ get:key => key === 'regions' ? [{ section:'__objc_stubs', vmAddr:stub, size:64n }] : null },
    backend:{ dataReferencesTo:async () => ({ sites:[], objects:[{ address:slot, role:'selector' }] }) },
  };
  const program = {
    refSitesTo:a => a === slot ? [{ site:stub }, { site:stub + 32n }] : [],
    callSitesTo:(a, limit) => {
      if (a === stub + 32n) return [{ site:0x1000n }];
      if (a !== stub) return [];
      const calls = Array.from({ length:Math.min(5001, limit) }, (_, i) => ({ site:0x4000n + 4n * BigInt(i) }));
      calls.queryLimited = limit < 5001;
      return calls;
    },
  };
  const first = await programXrefRows(app, program, 0x7000n, 5000);
  const last = await programXrefRows(app, program, 0x7000n, 5002);
  assert.equal(first.queryLimited, true);
  assert.equal(first.rows[0].site, 0x1000n);
  assert.deepEqual(first.rows, last.rows.slice(0, 5000));
  assert.deepEqual(last.rows.slice(5000).map(r => r.site), [0x4000n + 4999n * 4n, 0x4000n + 5000n * 4n]);
  assert.equal(last.queryLimited, false);
  assert.equal(last.complete, true);
});
