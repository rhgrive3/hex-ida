/** REG-ARM64-ENGINE-ONLY: one engine-backed producer serves ARM64 screens and automatic analysis. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { installDemandDrivenAnalysis } from '../js/analysis/demand-driven-runtime.js';
import { engineRequired, requestUsesEngine } from '../js/core/hex-engine-bridge.js';

const app0 = architecture => ({ engineOnly:true, store:{ get:key => key === 'architecture' ? architecture : null } });
function inMode(mode, run) {
  const previous = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try { return run(); }
  finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous; }
}

test('REG-ARM64-ENGINE-ONLY: arm64 and arm64e always use the engine, even when a caller says otherwise', () => {
  for (const mode of ['auto', 'wasm']) inMode(mode, () => {
    for (const name of ['arm64', 'arm64e', 'ARM64']) {
      assert.equal(engineRequired(app0(name)), true);
      for (const options of [undefined, {}, () => {}, { autoWasm:false }]) assert.equal(requestUsesEngine(app0(name), options), true);
    }
  });
});

test('REG-ARM64-ENGINE-ONLY: other architectures and the explicit JavaScript mode keep their own choice', () => {
  for (const name of ['x86_64', 'riscv64', 'arm', 'arm64_32', 'unknown', null, undefined]) {
    assert.equal(engineRequired(app0(name)), false);
    assert.equal(requestUsesEngine(app0(name), {}), false);
    assert.equal(requestUsesEngine(app0(name), { autoWasm:true }), true);
  }
  inMode('js', () => assert.equal(requestUsesEngine(app0('arm64'), {}), false));
  assert.equal(engineRequired(null), false);
  assert.equal(engineRequired({ ...app0('arm64'), engineOnly:undefined }), false);
});

test('REG-CRYPTO-SHARED: questions about one file share one scan for cipher constants', async () => {
  let reads = 0;
  const regions = [{ id:'c', vmAddr:0n, fileOffset:0n, size:4096n }];
  const file = { size:4096, slice(a, b) { reads++; return new Blob([new Uint8Array(b - a)]); } };
  const state = { backend:{ gen:1, file }, store:{ get:key => key === 'regions' ? regions : null } };
  const scan = () => App.prototype.ensureCryptoScan.call(state, true);
  const [a, b] = await Promise.all([scan(), scan()]);
  const first = reads;
  assert.ok(first > 0);
  assert.equal(a, b);
  assert.equal(await scan(), a);
  assert.equal(reads, first);
  state.backend.gen++;
  await scan();
  assert.ok(reads > first, 'another file is scanned');
});

test('REG-SHAPES-CANCEL: a cancelled question stops its scan of the code', async () => {
  let cancelled = 0, open = 0;
  const state = { backend:{ gen:1, valueShapes() {
    open++;
    return Object.assign(new Promise(() => {}), { cancel() { cancelled++; } });
  } }, codeRegion:() => ({ id:1 }) };
  for (let i = 0; i < 3; ++i) {
    const controller = new AbortController();
    const wait = App.prototype.ensureAutoShapes.call(state, null, controller.signal);
    while (open <= i) await new Promise(resolve => setTimeout(resolve, 1));
    controller.abort();
    await assert.rejects(wait);
  }
  assert.deepEqual([open, cancelled], [3, 3]);
});

test('REG-RECOGNITION-MODE: the automatic report never takes a recognition of the manual mode', async () => {
  const modes = [];
  const app = { ...app0('x86_64'), backend:{ gen:1 }, symbols:{ gen:1, functionCount:0 }, recognition:null,
    async ensureRecognition(options = {}) {
      modes.push(options.autoWasm === true);
      return this.recognition = { gen:1, native:options.autoWasm === true };
    } };
  installDemandDrivenAnalysis(app);
  assert.equal((await app.ensureRecognition({})).native, false);
  assert.equal((await app.ensureRecognition({ autoWasm:true })).native, true);
  // The strict result answers a plain request as well.
  assert.equal((await app.ensureRecognition({})).native, true);
  assert.deepEqual(modes, [false, true]);
  const product = { ...app0('arm64e'), backend:{ gen:1 }, symbols:{ gen:1, functionCount:0 }, recognition:null,
    async ensureRecognition(options = {}) { return this.recognition = { gen:1, native:options.autoWasm === true }; } };
  installDemandDrivenAnalysis(product);
  assert.equal((await product.ensureRecognition({})).native, true);
});
