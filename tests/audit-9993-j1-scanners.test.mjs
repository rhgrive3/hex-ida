// PR #9993 lane J1 regressions for js/analysis scanner rows whose historical
// audit hunks were missing from the consolidated branch.
import assert from 'node:assert/strict';
import test from 'node:test';

import { inferArm64Abi } from '../js/analysis/wasm-abi-scanner.js';
import { getHexEngineExports, initHexEngineWasmAsync } from '../js/core/hex-engine-wasm.js';

const words = (list) => new Uint8Array(new Uint32Array(list).buffer);

// PR9993-B7-189: the v1 WASM ABI export (hex_infer_arm64_abi) silently caps a
// body at 4096 instructions. Input: 5000 instruction body (nop..., ret) through
// the real v1 export only. Expected: truncated === true and insnScanned 4096.
// The unmodified PR head reported truncated:false, i.e. a complete scan.
test('PR9993-B7-189: v1 WASM ABI fallback reports the 4096-instruction cap as truncated', async () => {
  await initHexEngineWasmAsync();
  const real = getHexEngineExports();
  assert.equal(typeof real?.hex_infer_arm64_abi, 'function', 'committed engine exports the v1 ABI scanner');
  const v1Only = {
    memory: real.memory,
    hex_infer_arm64_abi: real.hex_infer_arm64_abi,
    hex_engine_scratch_alloc: real.hex_engine_scratch_alloc,
    hex_engine_scratch_reset: real.hex_engine_scratch_reset,
  };
  const body = new Array(5000).fill(0xd503201f);
  body[body.length - 1] = 0xd65f03c0;
  const long = inferArm64Abi(words(body), { arch: 'arm64', wasmExports: v1Only });
  assert.equal(long.engine, 'wasm');
  assert.equal(long.insnScanned, 4096);
  assert.equal(long.truncated, true);

  // Negative control: exactly 4096 instructions is a complete scan.
  const exact = inferArm64Abi(words(body.slice(0, 4095).concat(0xd65f03c0)), { arch: 'arm64', wasmExports: v1Only });
  assert.equal(exact.engine, 'wasm');
  assert.equal(exact.insnScanned, 4096);
  assert.equal(exact.truncated, false);

  // The JS engine already agrees for both lengths.
  assert.equal(inferArm64Abi(words(body), { arch: 'arm64', engine: 'js' }).truncated, true);
  assert.equal(inferArm64Abi(words(body.slice(0, 4095).concat(0xd65f03c0)), { arch: 'arm64', engine: 'js' }).truncated, false);
});
