import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WasmPageBroker,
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
