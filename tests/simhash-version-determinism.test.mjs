import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_JS_SIMHASH_VERSION,
  fingerprintArm64Func,
  simhashHamming64,
  matchFingerprints,
} from '../js/analysis/wasm-func-fingerprint.js';
import { initHexEngineWasmAsync } from '../js/core/hex-engine-bridge.js';

function packWords(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) {
    view.setUint32(i * 4, words[i] >>> 0, true);
  }
  return bytes;
}

function makeMockWasmExports({ versionExport }) {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 8 });
  let cursor = 65536;
  const ex = {
    memory,
    hex_engine_scratch_reset() {
      cursor = 65536;
    },
    hex_engine_scratch_alloc(bytes) {
      const aligned = (cursor + 7) & ~7;
      cursor = aligned + (bytes >>> 0);
      return aligned;
    },
    hex_fingerprint_arm64_func(_inPtr, len, outPtr) {
      const dv = new DataView(memory.buffer, outPtr, 64);
      dv.setUint32(0, 0x11223344, true);
      dv.setUint32(4, 0x55667788, true);
      dv.setUint32(8, len >>> 2, true);
      dv.setUint32(12, 1, true);
      return 1;
    },
  };
  if (versionExport !== undefined) {
    ex.hex_fingerprint_simhash_version = () => versionExport;
  }
  return ex;
}

test('JS engine mode is 100% deterministic regardless of prior WASM loads or instance switches', async () => {
  const bytes = packWords([0xa9bf7bfd, 0x910003fd, 0x91000400, 0x94000010, 0xa8c17bfd, 0xd65f03c0]);

  // 1. Pure JS call before any WASM is loaded
  const jsPure = fingerprintArm64Func(bytes, { engine: 'js' });
  assert.equal(jsPure.engine, 'js');
  assert.equal(jsPure.valid, true);
  assert.equal(jsPure.simhashVersion, DEFAULT_JS_SIMHASH_VERSION);

  // 2. Load the bundled WASM (legacy or regenerated) and compare its version.
  await initHexEngineWasmAsync();
  const wasmReal = fingerprintArm64Func(bytes, { engine: 'wasm' });
  assert.equal(wasmReal.engine, 'wasm');
  assert.ok([0, 1].includes(wasmReal.simhashVersion));
  const jsMatching = fingerprintArm64Func(bytes, { engine: 'js', simhashVersion: wasmReal.simhashVersion });
  assert.equal(wasmReal.simhash, jsMatching.simhash);

  const jsAfterRealWasm = fingerprintArm64Func(bytes, { engine: 'js' });
  assert.equal(jsAfterRealWasm.simhash, jsPure.simhash);
  assert.equal(jsAfterRealWasm.simhashVersion, jsPure.simhashVersion);

  // 3. Load mock v1 WASM (hex_fingerprint_simhash_version() === 2)
  const mockV1 = makeMockWasmExports({ versionExport: 2 });
  const wasmMockV1 = fingerprintArm64Func(bytes, { engine: 'wasm', wasmExports: mockV1 });
  assert.equal(wasmMockV1.engine, 'wasm');
  assert.equal(wasmMockV1.simhashVersion, 1);

  const failingV1 = makeMockWasmExports({ versionExport: 2 });
  failingV1.hex_fingerprint_arm64_func = () => 0;
  const fallbackV1 = fingerprintArm64Func(bytes, { engine: 'wasm', wasmExports: failingV1 });
  assert.equal(fallbackV1.engine, 'js');
  assert.equal(fallbackV1.simhashVersion, 1);
  assert.equal(fallbackV1.simhash, fingerprintArm64Func(bytes, { engine: 'js', simhashVersion: 1 }).simhash);

  // JS mode MUST NOT change after v1 WASM was loaded!
  const jsAfterMockV1 = fingerprintArm64Func(bytes, { engine: 'js' });
  assert.equal(jsAfterMockV1.simhash, jsPure.simhash);
  assert.equal(jsAfterMockV1.simhashVersion, jsPure.simhashVersion);

  // 4. Switch back to mock v0 WASM (no version export) and verify JS mode is still identical
  const mockV0 = makeMockWasmExports({ versionExport: undefined });
  const wasmMockV0 = fingerprintArm64Func(bytes, { engine: 'wasm', wasmExports: mockV0 });
  assert.equal(wasmMockV0.simhashVersion, 0);

  const jsAfterSwitch = fingerprintArm64Func(bytes, { engine: 'js' });
  assert.equal(jsAfterSwitch.simhash, jsPure.simhash);
  assert.equal(jsAfterSwitch.simhashVersion, jsPure.simhashVersion);
});

test('Explicit simhashVersion 0 and 1 produce distinct deterministic hashes and expose simhashVersion', () => {
  const bytes = packWords([0x91000400, 0x8b010000, 0xf9400020, 0xd65f03c0]);

  const fpV0 = fingerprintArm64Func(bytes, { engine: 'js', simhashVersion: 0 });
  const fpV1 = fingerprintArm64Func(bytes, { engine: 'js', simhashVersion: 1 });
  assert.equal(fpV0.simhashVersion, 0);
  assert.equal(fpV1.simhashVersion, 1);
  assert.notEqual(fpV0.simhash, fpV1.simhash);

  // Invalid / unsupportedArch also expose simhashVersion
  const fpBadArch = fingerprintArm64Func(bytes, { arch: 'x86_64', simhashVersion: 1 });
  assert.equal(fpBadArch.valid, false);
  assert.equal(fpBadArch.unsupportedArch, true);
  assert.equal(fpBadArch.simhashVersion, 1);

  const fpShort = fingerprintArm64Func(new Uint8Array([1, 2]), { simhashVersion: 1 });
  assert.equal(fpShort.valid, false);
  assert.equal(fpShort.simhashVersion, 1);

  assert.throws(() => fingerprintArm64Func(bytes, { engine: 'js', simhashVersion: 99 }), RangeError);
});

test('simhashHamming64 and matchFingerprints reject mismatched simhashVersion', () => {
  const bytesA = packWords([0x91000400, 0xd65f03c0]);
  const bytesB = packWords([0x91000800, 0xd65f03c0]);
  const a0 = fingerprintArm64Func(bytesA, { engine: 'js', simhashVersion: 0 });
  const b0 = fingerprintArm64Func(bytesB, { engine: 'js', simhashVersion: 0 });
  const b1 = fingerprintArm64Func(bytesB, { engine: 'js', simhashVersion: 1 });

  // Matching versions succeed
  assert.equal(typeof simhashHamming64(a0, b0), 'number');
  const mOk = matchFingerprints(a0, [a0, b0], { engine: 'js', maxHamming: 64 });
  assert.equal(mOk.simhashVersion, 0);
  assert.equal(mOk.matches.length, 2);

  // Mismatched versions throw
  assert.throws(() => simhashHamming64(a0, b1), /version mismatch/i);
  assert.throws(() => simhashHamming64(a0, b0, { simhashVersion: 1 }), /version mismatch/i);
  assert.throws(() => matchFingerprints(a0, [a0, b1], { engine: 'js' }), /version mismatch/i);
  assert.throws(() => matchFingerprints(a0, [b0], { engine: 'js', simhashVersion: 1 }), /version mismatch/i);
});
