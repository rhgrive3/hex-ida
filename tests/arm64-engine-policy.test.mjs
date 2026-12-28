/** REG-ARM64-ENGINE-ONLY: one engine-backed producer serves ARM64 screens and automatic analysis. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { engineRequired, requestUsesEngine } from '../js/core/hex-engine-bridge.js';

const app = architecture => ({ engineOnly:true, store:{ get:key => key === 'architecture' ? architecture : null } });
function inMode(mode, run) {
  const previous = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try { return run(); }
  finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous; }
}

test('REG-ARM64-ENGINE-ONLY: arm64 and arm64e always use the engine, even when a caller says otherwise', () => {
  for (const mode of ['auto', 'wasm']) inMode(mode, () => {
    for (const name of ['arm64', 'arm64e', 'ARM64']) {
      assert.equal(engineRequired(app(name)), true);
      for (const options of [undefined, {}, () => {}, { autoWasm:false }]) assert.equal(requestUsesEngine(app(name), options), true);
    }
  });
});

test('REG-ARM64-ENGINE-ONLY: other architectures and the explicit JavaScript mode keep their own choice', () => {
  for (const name of ['x86_64', 'riscv64', 'arm', 'arm64_32', 'unknown', null, undefined]) {
    assert.equal(engineRequired(app(name)), false);
    assert.equal(requestUsesEngine(app(name), {}), false);
    assert.equal(requestUsesEngine(app(name), { autoWasm:true }), true);
  }
  inMode('js', () => assert.equal(requestUsesEngine(app('arm64'), {}), false));
  assert.equal(engineRequired(null), false);
  assert.equal(engineRequired({ ...app('arm64'), engineOnly:undefined }), false);
});
