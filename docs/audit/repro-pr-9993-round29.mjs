import assert from 'node:assert/strict';
import { WasmPageBroker } from '../../js/core/wasm-page-broker.js';

const memory = new WebAssembly.Memory({ initial: 1, maximum: 5 });
const broker = new WasmPageBroker(memory, { heapBase: 65536 });
let cases = 0;
for (let align = 1; align <= 65536; align *= 2) {
  for (let offset = 0; offset < 17; offset++) {
    for (const bytes of [0, 0.01, 1, 3, 3.5, 4, 5, 7.9, 9]) {
      const pad = broker.acquire(offset, 'pad', 1);
      const lease = broker.acquire(bytes, 'test', align);
      const start = 65536 + offset;
      const ptr = start + ((align - start % align) % align);
      assert.equal(lease.ptr, ptr);
      assert.equal(lease.len, Math.ceil(bytes));
      assert.equal(lease.u8().byteOffset, ptr);
      assert.equal(lease.dataView().byteLength, Math.ceil(bytes));
      if (ptr % 4) {
        assert.throws(() => lease.u32(), { code: 'WASM_MEMORY_UNALIGNED', tag: 'test' });
      } else {
        assert.equal(lease.u32().length, Math.floor(Math.ceil(bytes) / 4));
      }
      pad.release();
      lease.release();
      assert.equal(broker.activeLeaseCount, 0);
      cases++;
    }
  }
}
for (const bytes of [-0.1, -1, NaN, Infinity, -Infinity]) {
  assert.throws(() => broker.acquire(bytes), { code: 'WASM_MEMORY_INVALID_SIZE' });
}
for (const a of [0, -1, 1.5, 3, 65537, 131072, 2 ** 31, 2 ** 32, NaN, Infinity, '4']) {
  assert.throws(() => broker.acquire(1, 'test', a), { code: 'WASM_MEMORY_INVALID_ALIGN' });
}
assert.equal(broker.activeLeaseCount, 0);
const live = broker.acquire(4);
live.u32()[0] = 123;
const generation = broker.generation;
memory.grow(1);
assert.equal(live.u32()[0], 123);
assert.equal(live.buffer(), memory.buffer);
assert.equal(broker.generation, generation + 1);
live.release();

// Address arithmetic only. No 4 GiB buffer or simulated typed views.
const large = { buffer: { byteLength: 2 ** 32 }, grow() { assert.fail(); } };
const high = new WasmPageBroker(large, { heapBase: 0x7ffffff8 });
high.acquire(9);
assert.equal(high.acquire(1, 'high', 65536).ptr, 0x80010000);
const end = new WasmPageBroker(large, { heapBase: 0xfffffff8 });
for (const bytes of [8, 2 ** 32, 2 ** 53]) {
  assert.throws(() => end.acquire(bytes), { code: 'WASM_MEMORY_OVERFLOW' });
}
assert.throws(() => end.acquire(1, 'align', 16), { code: 'WASM_MEMORY_OVERFLOW' });
assert.equal(end.acquire(7).ptr, 0xfffffff8);
assert.equal(end.acquire(0, 'last', 1).ptr, 0xffffffff);
assert.equal(cases, 2601);
console.log(cases, 'lease cases plus invalid inputs, growth and address boundaries passed');
