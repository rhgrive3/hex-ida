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
function image({ sections, slots = {}, words = {} }) {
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
  put32(p, 0x80000034, 16, FIXUPS, 0x80);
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
      { segment:'__TEXT', name:'__objc_methlist', start:0x2000, size:20 },
      { segment:'__DATA_CONST', name:'__cfstring', start:DATA, size:64 },
      { segment:'__DATA_CONST', name:'__objc_const', start:DATA + 0x100, size:32 },
      { segment:'__DATA_CONST', name:'__objc_selrefs', start:DATA + 0x200, size:16 },
      { segment:'__DATA_CONST', name:'__bss', start:DATA + 0x300, size:64, zerofill:true },
    ],
    slots:{ [DATA + 16]:odd, [DATA + 48]:odd + 1n, [DATA + 0x108]:odd, [DATA + 0x208]:odd },
    words:{ 0x200c:0x1017 - 0x200c, 0x2010:0x1018 - 0x2010 },
  });
  await inBothModes(async mode => {
    const slots = await openMachOSlots(file);
    assert.deepEqual(await slots.dataReferencesTo(odd, 10), {
      sites:[0x200c, DATA + 16, DATA + 0x108, DATA + 0x208].map(at),
      objects:[{ address:at(DATA), role:'string-object' }, { address:at(DATA + 0x208), role:'selector' }],
      complete:true,
    }, mode);
    // A neighbour one byte further keeps its own references.
    assert.deepEqual((await slots.dataReferencesTo(odd + 1n, 10)).sites, [at(0x2010), at(DATA + 48)], mode);
    assert.deepEqual(await slots.dataReferencesTo(odd + 2n, 10), { sites:[], complete:true }, mode);
  });
});

test('REG-DATA-XREF-TEXT: the instruction that uses the string object or the selector stub is listed', async () => {
  const text = 0x5017n, object = 0x9000n, slot = 0x9100n, stub = 0x3020n;
  const app = {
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
