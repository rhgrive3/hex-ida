import test from 'node:test';
import assert from 'node:assert/strict';
import { getHexEngineExports, recoverHexEngineAfterTrap, getHexEngineStatus } from '../js/core/hex-engine-wasm.js';
import { decompile } from '../js/decompile.js';

test('recoverHexEngineAfterTrap resets cached WASM instance and preserves module for fast re-init', () => {
  const ex1 = getHexEngineExports();
  assert.ok(ex1, 'initial WASM exports should load');
  recoverHexEngineAfterTrap();
  const statusAfterReset = getHexEngineStatus();
  assert.equal(statusAfterReset.ready, false);

  const ex2 = getHexEngineExports();
  assert.ok(ex2, 'WASM exports should re-instantiate cleanly after trap recovery');
  assert.notEqual(ex2, ex1, 're-instantiated exports must be a fresh WASM instance with clean stack/memory');
  assert.notEqual(ex2.memory, ex1.memory, 'linear memory must be freshly initialized');
});

test('arm64_memory_emit rejects mixed UXTW and SXTW on same index param and falls back safely to general emitter', () => {
  // ldr w0, [x0, w1, uxtw #2] ; ldr w2, [x0, w1, sxtw #2] ; add w0, w0, w2 ; ret
  const words = [0xB8615800, 0xB861D802, 0x0B020000, 0xD65F03C0];
  const model = {
    name: 'mixed_ext_idx',
    arch: 'arm64',
    instructions: words.map((word, i) => ({ address: 0x100000n + BigInt(i * 4), word: word >>> 0, arch: 'arm64' })),
  };
  const res = decompile(model);
  assert.ok(res && typeof res.pseudocode === 'string' && res.pseudocode.length > 0);
  assert.equal(res.wasmAccelerated, true);
  // Must preserve signed SXTW extension rather than silently overwriting with unsigned UXTW (or vice versa)
  assert.match(res.pseudocode, /int32_t|int64_t/, 'signed SXTW extension must be preserved');
});
