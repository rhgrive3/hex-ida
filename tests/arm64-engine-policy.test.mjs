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

test('REG-ARM64-ENGINE-ONLY: a function that the engine rejects is named, and shown in JavaScript only on request', async () => {
  const { createAppAnalysisQueryAdapter } = await import('../js/analysis/query/app-adapter.js');
  const { getFallbackCounts } = await import('../js/core/wasm-telemetry.js');
  const { buildSemanticModel } = await import('../js/blocks.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const { AnalysisQueryAPI } = await import('../js/analysis/query/api.js');
  const base = 0x10000n, words = [0xffffffff, 0xfffffffe, 0xfffffffd, 0xd65f03c0]; // data, then ret
  const model = () => {
    const raw = words.map((word, row) => ({ row, address:base + BigInt(row * 4), mn:row === 3 ? 'ret' : 'udf', ops:'', word }));
    const built = buildSemanticModel(raw, { startRow:0, endRow:3, addr:base, arch:'arm64', name:'sub_10000',
      rowOfAddress:a => raw.find(r => r.address === BigInt(a))?.row ?? null, addrOfRow:row => raw[row]?.address ?? null, symbolFor:() => null });
    raw.forEach((r, i) => { if (built.instructions?.[i]) built.instructions[i].word = r.word; });
    return Object.assign(built, { arch:'arm64', name:'sub_10000' });
  };
  const make = engineOnly => new AnalysisQueryAPI(createAppAnalysisQueryAdapter({ ...app0('arm64'), engineOnly,
    symbols:new SymbolIndex({ addrs:BigUint64Array.of(base), names:['sub_10000'] }),
    backend:{ gen:1, binaryId:`bin_sha256_${'a'.repeat(64)}`, formatId:'elf', platformInfo:{ capability:{ architecture:'arm64' } } },
    analyzeFunction:async () => ({ model:model(), startAddress:base, completeness:{ complete:true } }) }));
  const show = async (engineOnly, options) => {
    const api = make(engineOnly);
    return api.decompile(await api.snapshot(), base, { globalDataDisplay:true, ...options });
  };
  const js = () => getFallbackCounts()['decompile_result:js'] || 0;
  const before = js();
  const rejected = await show(true);
  assert.equal(rejected.value, null);
  assert.equal(rejected.status.reason, 'arm64-display-rejected');
  assert.equal(js(), before);
  assert.ok((await show(true, { simpleDecompiler:true })).value?.pseudocode);
  assert.equal(js(), before + 1);
  assert.ok((await show(false)).value?.pseudocode, 'an embedder without the flag keeps the renderer');
});
