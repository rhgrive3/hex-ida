// REG-LOADER-VTABLES. Truth: the _ZTV symbols (address and size) and the
// declarations in mini.cpp and abstract.cpp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectInvestigationRtti } from '../js/analysis/investigation-rtti.js';
import { loaderVtables, mergeLoaderVtables } from '../js/analysis/cxx/loader-vtables.js';
import { loaderTruth } from './helpers/loader-truth.mjs';
import { openedApp } from './helpers/loader-app.mjs';

const slotsOf = async (name) => {
  const { rtti } = await collectInvestigationRtti(await openedApp(loaderTruth(name)), {});
  return Object.fromEntries((rtti?.classes ?? []).map((c) => [c.className, (c._eagerMethods ?? []).map((m) => m.slotIndex)]));
};

for (const name of ['a64-bti.so', 'arm.so', 'i386.so', 'x64.so', 'rv64.so', 'm64.dylib', 'mx64.dylib']) {
  test(`every virtual function of ${name} is found, also a single one`, async () => {
    assert.deepEqual(await slotsOf(name), { Base:[0, 1, 2], Other:[0], Shape:[0, 1, 2, 3, 0] });
  });
}

test('REG-LOADER-VTABLES-REL one corrected pointer does not hide the relative words', async () => {
  assert.deepEqual(await slotsOf('i386-hook.so'), { One:[0] });
});

test('an abstract class with zero destructor slots is a class', async () => {
  assert.deepEqual(await slotsOf('x64-gcc-abstract.so'), { Task:[], Timer:[0], Alarm:[0, 1, 2, 3] });
});

test('a table ends before the typeinfo object that follows a pure virtual function', async () => {
  assert.deepEqual(await slotsOf('m64-abstract.dylib'), { Task:[0, 1], Timer:[0], Alarm:[0, 1, 2, 3] });
});

const words = (...values) => {
  const bytes = new Uint8Array(values.length * 8);
  values.forEach((value, i) => new DataView(bytes.buffer).setBigUint64(i * 8, BigInt.asUintN(64, value), true));
  return bytes;
};
const options = {
  textLo:0x1000n, textHi:0x2000n, width:8, imageBase:0n, maxOut:16,
  cxxRuntimeSlots:{ typeinfos:BigUint64Array.of(0x5000n), bodyless:BigUint64Array.of(0x4010n) },
};

test('a pointer to a typeinfo object without a function after it is not a table', () => {
  assert.deepEqual(loaderVtables(words(0n, 0x5000n, 0x6000n, 0n), 0x4000n, { ...options, cxxRuntimeSlots:{ typeinfos:BigUint64Array.of(0x5000n), bodyless:new BigUint64Array() } }), []);
  assert.deepEqual(loaderVtables(words(0x30n, 0x5000n, 0x1000n), 0x4000n, options), [], 'the offset to the top is never positive');
  assert.deepEqual(loaderVtables(words(0n, 0x5000n), 0x4000n, options), [], 'the section ends');
});

test('zero words count only when a function follows them', () => {
  const [table] = loaderVtables(words(0n, 0x5000n, 0n, 0x1000n, 0n, 0n), 0x4100n, options);
  assert.equal(table.entryCount, 2);
  assert.equal(loaderVtables(words(0n, 0x5000n, 0x1000n, 0n, 0x5000n, 0x1000n), 0x4100n, options).length, 2);
});

test('loader tables replace the scanned runs they overlap and keep the others', () => {
  const table = (vtableOff, entryCount, from) => ({ vtableOff, entryCount, from });
  const merged = mergeLoaderVtables([table(0, 2, 'scan'), table(24, 2, 'scan'), table(80, 3, 'scan')],
    [table(16, 3, 'loader'), table(48, 1, 'loader'), table(200, 1, 'loader')], 8);
  assert.deepEqual(merged.map((t) => [t.vtableOff, t.from]), [[0, 'scan'], [16, 'loader'], [48, 'loader'], [80, 'scan'], [200, 'loader']]);
});
