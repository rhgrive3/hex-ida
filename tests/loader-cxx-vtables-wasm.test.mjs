// REG-LOADER-VTABLES-WASM. The engine must give what the manual twin gives,
// over page borders too, and automatic analysis must not decide in JavaScript.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loaderVtables, mergeLoaderVtables } from '../js/analysis/cxx/loader-vtables.js';
import { loaderVtablesWasm, mergeLoaderVtablesWasm } from '../js/analysis/cxx/loader-vtables-wasm.js';
import { scanVtables } from '../js/analysis/wasm-vtable-scanner.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const VA = 0x400000n, TEXT_LO = 0x1000n, TEXT_HI = 0x2000n, IMAGE = 0x100000n;
let seed = 7;
const random = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
const column = (values) => BigUint64Array.from([...new Set(values)]).sort();

/** Random words that look like tables, typeinfo objects and their neighbours. */
function section(width, count, mode) {
  const words = new BigUint64Array(count), typeinfos = [], bodyless = [], slots = [];
  const infos = Array.from({ length:40 }, () => VA + BigInt(random(count) * width));
  for (const info of infos) typeinfos.push(info);
  const top = width === 8 ? 64 : 32;
  for (let i = 0; i < count; i += 1) {
    const kind = random(12);
    const code = TEXT_LO + BigInt(random(0x1000)), info = infos[random(infos.length)];
    words[i] = kind < 4 ? code : kind < 6 ? info : kind < 9 ? 0n : kind === 9 ? BigInt.asUintN(top, -BigInt(random(64))) : BigInt(random(0x800000));
    if (width === 8 && mode === 'chained' && kind < 6 && random(2)) words[i] = (words[i] - IMAGE) & 0xfffffffffn;
    if (width === 8 && mode === 'chained' && random(4) === 0) words[i] |= BigInt(random(4096)) << 51n;
    if (random(20) === 0) bodyless.push(VA + BigInt(i * width));
    // As in a REL library, some pointers have no correction record.
    if (kind < 6 ? random(4) : random(9) === 0) slots.push(i);
  }
  const bytes = new Uint8Array(count * width + random(width)), view = new DataView(bytes.buffer);
  words.forEach((word, i) => { if (width === 8) view.setBigUint64(i * 8, word, true); else view.setUint32(i * 4, Number(word & 0xffffffffn), true); });
  const addresses = BigUint64Array.from(slots, (i) => VA + BigInt(i * width));
  const relocatedSlots = { addresses, values:BigUint64Array.from(slots, (i) => words[i]), inPlace:new Uint8Array(slots.length),
    bytes:width, littleEndian:true, imported:column(bodyless.filter((_, i) => i % 2)) };
  const cxxRuntimeSlots = { typeinfos:column(typeinfos), bodyless:column(bodyless) };
  return { bytes, options:{ textLo:TEXT_LO, textHi:TEXT_HI, imageBase:mode === 'chained' ? IMAGE : 0n, width, maxOut:65536,
    ...(mode === 'chained' ? { cxxRuntimeSlots } : mode === 'static' ? { relocatedSlots } : { relocatedSlots, cxxRuntimeSlots }) } };
}

for (const mode of ['chained', 'imported', 'static']) for (const width of [8, 4]) {
  test(`the engine and the manual twin agree: ${mode}, ${width * 8} bits`, () => {
    let found = 0;
    for (const count of [3, 60, 700, 5000, 5000, 400000]) {
      const { bytes, options } = section(width, count, mode);
      const expected = loaderVtables(bytes, VA, options);
      const actual = loaderVtablesWasm(bytes, VA, options, true);
      assert.deepEqual(actual.tables, expected);
      found += expected.length;
      const some = loaderVtablesWasm(bytes, VA, { ...options, maxOut:5 }, true);
      assert.deepEqual(some.tables, expected.slice(0, 5));
      assert.equal(some.truncated, expected.length >= 5);
    }
    assert.ok(found > 100, `${found} tables`);
  });
}

test('a table that crosses pages stays whole, and an endless one is cut and reported', () => {
  const options = { textLo:TEXT_LO, textHi:TEXT_HI, imageBase:0n, width:8, maxOut:64, cxxRuntimeSlots:{ typeinfos:BigUint64Array.of(0x5000n), bodyless:new BigUint64Array() } };
  const build = (words, at, entries) => {
    const all = new BigUint64Array(words);
    all[at] = 0x5000n; all.fill(TEXT_LO, at + 1, at + 1 + entries);
    return new Uint8Array(all.buffer);
  };
  for (const [at, entries] of [[131070, 9], [131071, 9], [131072, 9], [131060, 200000]]) {
    const bytes = build(400000, at, entries);
    assert.deepEqual(loaderVtablesWasm(bytes, VA, options, true), { tables:loaderVtables(bytes, VA, options), truncated:false });
  }
  const cut = loaderVtablesWasm(build(900000, 1, 890000), VA, options, true);
  assert.equal(cut.tables.length, 1);
  assert.equal(cut.truncated, true);
});

test('merging pages of scanned runs with loader tables equals one merge', () => {
  const rows = (count, step, from) => {
    const out = [];
    for (let i = 0, off = 0; i < count; i += 1) {
      off += 8 * random(step);
      const table = { vtableOff:off, entryCount:1 + random(5), encoding:from === 'scan' && !random(5) ? 'relative32' : 'absolute', from };
      out.push(table);
      off += 8 * table.entryCount;
    }
    return out;
  };
  for (const [a, b] of [[0, 9], [9, 0], [300, 300], [150000, 40000], [40000, 150000]]) {
    const scanned = rows(a, 6, 'scan'), known = rows(b, 9, 'loader');
    const expected = mergeLoaderVtables(scanned, known, 8), actual = mergeLoaderVtablesWasm(scanned, known, 8, true);
    assert.equal(actual.length, expected.length);
    assert.ok(actual.every((table, i) => table === expected[i]));
  }
});

test('the reported engine is the one that decided', () => {
  const { bytes, options } = section(8, 700, 'imported');
  const input = { ...options, ptrSize:8, dataVa:VA };
  const auto = scanVtables(bytes, { ...input, autoWasm:true }), manual = scanVtables(bytes, { ...input, engine:'js' });
  assert.equal(auto.engine, 'wasm');
  assert.equal(manual.engine, 'js');
  assert.deepEqual(auto.vtables, manual.vtables);
});

test('automatic analysis fails closed when the engine rejects the columns', () => {
  const { bytes, options } = section(8, 60, 'imported');
  const cxxRuntimeSlots = { ...options.cxxRuntimeSlots, typeinfos:options.cxxRuntimeSlots.typeinfos.slice().reverse() };
  const input = { ...options, cxxRuntimeSlots, ptrSize:8, dataVa:VA };
  assert.throws(() => scanVtables(bytes, { ...input, autoWasm:true }), { code:'AUTO_WASM_REQUIRED' });
  assert.equal(scanVtables(bytes, input).engine, 'js');
});

test('a packet with a wrong size, width or column order is refused', () => {
  const ex = getHexEngineExports(), size = 64 + 8 + 16 + 32;
  const ptr = ex.hex_engine_scratch_alloc(size) >>> 0;
  try {
    const head = new Uint32Array(ex.memory.buffer, ptr, 16);
    head.set([16, 8, 2, 1]);
    assert.equal(ex.hex_loader_vtables(ptr, size, 0, 0, 1, 0), 0);
    assert.notEqual(ex.hex_loader_vtables(ptr, size - 8, 0, 0, 1, 0), 0);
    assert.notEqual(ex.hex_loader_vtables(ptr + 4, size, 0, 0, 1, 0), 0);
    assert.notEqual(ex.hex_loader_vtables(ptr, size, 0, 0xffffffff, 1, 0), 0);
    assert.notEqual(ex.hex_loader_vtables(ptr, size, 1, 0xffffffff, 0xffffffff, 0), 0);
    assert.notEqual(ex.hex_loader_vtables(ptr, size, 2, 0, 0, 0), 0);
    head[1] = 6;
    assert.notEqual(ex.hex_loader_vtables(ptr, size, 0, 0, 1, 0), 0);
  } finally { ex.hex_engine_scratch_reset(); }
});
