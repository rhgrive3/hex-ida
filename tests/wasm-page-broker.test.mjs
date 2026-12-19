import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WasmPageBroker,
  getPageBroker,
  WASM_PAGE_BYTES,
  ensureWasmMemoryCapacity,
  tryEnsureWasmMemoryCapacity,
} from '../js/core/wasm-page-broker.js';
import { scanWasmMemoryGrow } from '../tools/validation/wasm-memory-access.mjs';

test('WasmPageBroker grows memory, increments generation, and refreshes views after detachment', () => {
  const mem = new WebAssembly.Memory({ initial: 1, maximum: 8 });
  const broker = new WasmPageBroker(mem, { heapBase: 1024, softLimitBytes: 8 * WASM_PAGE_BYTES });
  assert.equal(broker.generation, 0);

  const lease1 = broker.acquire(16, 'first');
  const staleView = lease1.u8();
  staleView[0] = 0xAB;

  // Trigger a grow that detaches the previous ArrayBuffer.
  const lease2 = broker.acquire(WASM_PAGE_BYTES + 64, 'second');
  assert.equal(broker.generation, 1);
  assert.equal(staleView.byteLength, 0, 'old TypedArray must be detached after grow');
  // Re-acquiring view through lease1 sees the live buffer and preserved byte!
  assert.equal(lease1.u8()[0], 0xAB);

  lease2.u8()[0] = 0xCD;
  assert.equal(lease2.u8()[0], 0xCD);

  lease1.release();
  lease2.release();
  assert.equal(broker.activeLeaseCount, 0);
  assert.throws(() => lease1.u8(), (err) => err?.code === 'WASM_LEASE_RELEASED');
});

test('WasmPageBroker enforces softLimitBytes and surfaces structured grow errors', () => {
  const mem = new WebAssembly.Memory({ initial: 1, maximum: 2 });
  const broker = new WasmPageBroker(mem, { softLimitBytes: 2 * WASM_PAGE_BYTES });

  assert.throws(
    () => broker.ensureCapacity(3 * WASM_PAGE_BYTES, 'over-soft-limit'),
    (err) => err?.code === 'WASM_MEMORY_SOFT_LIMIT',
  );
  assert.equal(tryEnsureWasmMemoryCapacity(mem, 100 * WASM_PAGE_BYTES, 'over-max'), false);

  // Within soft limit and max -> succeeds
  const buf = ensureWasmMemoryCapacity(mem, 2 * WASM_PAGE_BYTES, 'within-max');
  assert.ok(buf.byteLength >= 2 * WASM_PAGE_BYTES);
});

test('#9993 an implicit lease base preserves pages present before the first lease', () => {
  for (const [initial, reserved] of [[3, 3], [1, 3], [0, 0]]) {
    const mem = new WebAssembly.Memory({ initial, maximum: 5 });
    const broker = getPageBroker(mem);
    ensureWasmMemoryCapacity(mem, reserved * WASM_PAGE_BYTES, 'module');
    if (reserved) new Uint8Array(mem.buffer).fill(0x4d);

    const first = broker.acquire(8);
    assert.equal(first.ptr, Math.max(1, reserved) * WASM_PAGE_BYTES);
    first.u8().fill(0x2a);
    assert.ok(new Uint8Array(mem.buffer, 0, reserved * WASM_PAGE_BYTES).every(b => b === 0x4d));
    const generation = broker.generation;
    first.release();
    const reused = broker.acquire(8);
    assert.equal(reused.ptr, first.ptr);
    assert.equal(broker.generation, generation, 'reusing the tail must not grow memory again');
    reused.release();
  }
});

test('#9993 explicit base after capacity-only access and active lease high-water mark', () => {
  const mem = new WebAssembly.Memory({ initial: 3, maximum: 3 });
  ensureWasmMemoryCapacity(mem, 3 * WASM_PAGE_BYTES);
  const broker = getPageBroker(mem, { heapBase: WASM_PAGE_BYTES + 1 });
  const first = broker.acquire(12);
  assert.equal(first.ptr, WASM_PAGE_BYTES + 8);
  const second = broker.acquire(8, 'second', 32);
  const last = broker.acquire(24);
  second.u8().fill(1);
  first.release();
  last.release();
  const tail = broker.acquire(24);
  assert.equal(tail.ptr, last.ptr);
  assert.deepEqual(second.u8(), new Uint8Array(8).fill(1));
  assert.equal(getPageBroker(mem, { heapBase: 2 * WASM_PAGE_BYTES }), broker);
  tail.release();
  const higher = broker.acquire(8);
  assert.equal(higher.ptr, 2 * WASM_PAGE_BYTES);
  second.release();
  higher.release();
  const after = getPageBroker(mem, { heapBase: WASM_PAGE_BYTES }).acquire(8);
  assert.equal(after.ptr, 2 * WASM_PAGE_BYTES, 'a lower request must not undo the raised floor');
  after.release();
  assert.equal(broker.activeLeaseCount, 0);
  assert.equal(broker.generation, 0);
});

test('wasm-memory-access lint passes on repo and rejects unauthorized memory.grow()', () => {
  const repoResult = scanWasmMemoryGrow();
  assert.equal(repoResult.violations.length, 0, JSON.stringify(repoResult.violations));
  assert.ok(repoResult.checkedFiles > 1000);

  // Synthetic negative test (EP-008)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-wasm-mem-lint-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'js', 'analysis'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'js', 'analysis', 'bad-caller.js'),
      'export function bad(ex) { ex.memory.grow(1); }\n',
      'utf8',
    );
    const badResult = scanWasmMemoryGrow(tmpDir);
    assert.equal(badResult.violations.length, 1);
    assert.equal(badResult.violations[0].file, 'js/analysis/bad-caller.js');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
