import test from 'node:test';
import assert from 'node:assert/strict';
import { collectInvestigationRtti } from '../js/analysis/investigation-rtti.js';
import { relocatedPointerAt, writeRelocatedPointers } from '../js/binary/relocated-slots.js';
import { readVtable } from '../js/rtti.js';
import { loaderTruth } from './helpers/loader-truth.mjs';
import { openedApp } from './helpers/loader-app.mjs';
import { workerClient } from './helpers/performance-worker.mjs';

// REG-ELF-RELOCATED-DATA. mini.cpp declares Base{~Base, area}, Other{weight}
// and Shape : Base, Other. The files store 0 in their vtable words.
for (const name of ['a64-bti.so', 'x64.so', 'arm.so', 'i386.so', 'rv64.so']) {
  test(`C++ classes and bases are recovered from relocated data in ${name}`, async () => {
    const app = await openedApp(loaderTruth(name));
    const { rtti } = await collectInvestigationRtti(app, { symbols:app.symbols });
    const byName = new Map((rtti?.classes || []).map((c) => [c.className, c]));
    assert.deepEqual([...byName.keys()].sort(), ['Base', 'Other', 'Shape']);
    assert.deepEqual(byName.get('Shape').baseClassNames.sort(), ['Base', 'Other']);
    const area = app.symbols.nameAt(byName.get('Shape')._eagerMethods.find((m) => m.slotIndex === 2).fnVa);
    assert.equal(area, '_ZN5Shape4areaEi');
  });
}

test('the worker answers pointer reads with the relocated target or the import name', async () => {
  const bytes = loaderTruth('x64.so');
  const { image, symbols } = await openedApp(bytes);
  const vtable = image.symbols.find((s) => s.name === '_ZTV5Shape').address;
  const client = await workerClient(new URL('../js/platform/worker.js?relocated', import.meta.url));
  try {
    await client.request({ t:'open', file:{ size:bytes.length, read:async (offset, length) => bytes.slice(Number(offset), Number(offset) + length) } });
    const read = async (address, length) => (await client.request({ t:'readAt', addr:address, len:length })).bytes;
    assert.equal(new DataView((await read(vtable + 16n, 8)).slice().buffer).getBigUint64(0, true), 0n, 'the hex view keeps the file bytes');
    const resolvePointer = async (raw, { address }) => {
      const target = await client.request({ t:'resolvePointer', raw, address });
      return target != null ? target : { binding:await client.request({ t:'resolvePointer', raw, address, importName:true }) };
    };
    const table = await readVtable(read, vtable, symbols, 64, { pointerBits:64, architecture:'x86_64', resolvePointer });
    // Truth: `llvm-readelf -r x64.so` for 0x3348..0x3360. Clang aliases
    // Shape's complete destructor to Base's, so slot 0 is one shared address.
    const at = (symbol) => image.symbols.find((s) => s.name === symbol && s.source !== 'elf-plt-structure').address;
    assert.deepEqual(table.slots.map((s) => s.addr), ['_ZN4BaseD2Ev', '_ZN5ShapeD0Ev', '_ZN5Shape4areaEi', '_ZN5Shape6weightEv'].map(at));
    assert.equal(symbols.nameAt(table.typeinfo), '_ZTI5Shape');
    const personality = image.relocations.find((r) => r.symbol === '__gxx_personality_v0');
    assert.equal(await client.request({ t:'resolvePointer', raw:0n, address:personality.address }), null);
    assert.equal(await client.request({ t:'resolvePointer', raw:0n, address:personality.address, importName:true }), '__gxx_personality_v0');
  } finally { await client.close?.(); }
});

test('slot rewriting is bounded and adds an in-place addend once', () => {
  const slots = { addresses:new BigUint64Array([0x100n, 0x106n]), values:new BigUint64Array([0x2000n, 0x3000n]), inPlace:new Uint8Array([1, 0]), bytes:4, littleEndian:true };
  const file = new Uint8Array(8); file[0] = 4;
  const loaded = file.slice();
  writeRelocatedPointers(loaded, 0x100n, slots, file);
  writeRelocatedPointers(loaded, 0x100n, slots, file);
  assert.equal(new DataView(loaded.buffer).getUint32(0, true), 0x2004);
  assert.deepEqual([...loaded.subarray(4)], [0, 0, 0, 0], 'a slot crossing the end is left alone');
  assert.equal(relocatedPointerAt(slots, 0x100n, 4n), 0x2004n);
  assert.equal(relocatedPointerAt(slots, 0x101n), null);
  writeRelocatedPointers(new Uint8Array(2), 0x100n, slots);
});
