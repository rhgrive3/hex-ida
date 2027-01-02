/** REG-ARM64-ENGINE-ONLY: one engine-backed producer serves ARM64 screens and automatic analysis. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFixtureC } from '../tools/decompiler/quality/fixture-c-oracle.mjs';
import { App } from '../js/app.js';
import { onSignalAbort } from '../js/analysis/producer-wait.js';
import { installDemandDrivenAnalysis } from '../js/analysis/demand-driven-runtime.js';
import { fieldAccessAcrossExecutableRegions } from '../js/analysis/field-access-artifact.js';
import { engineRequired, requestUsesEngine } from '../js/core/hex-engine-bridge.js';

const app0 = architecture => ({ engineOnly:true, store:{ get:key => key === 'architecture' ? architecture : null } });
function inMode(mode, run) {
  const previous = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try { return run(); }
  finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous; }
}

test('REG-ARM64-ENGINE-ONLY: arm64 and arm64e always use the engine, even when a caller says otherwise', () => {
  for (const mode of ['auto', 'wasm', 'js']) inMode(mode, () => {
    for (const name of ['arm64', 'arm64e', 'ARM64']) {
      assert.equal(engineRequired(app0(name)), true);
      for (const options of [undefined, {}, () => {}, { autoWasm:false }]) assert.equal(requestUsesEngine(app0(name), options), true);
    }
  });
});

test('REG-ARM64-ENGINE-ONLY: other architectures and opt-out embedders keep their own choice', () => {
  for (const name of ['x86_64', 'riscv64', 'arm', 'arm64_32', 'unknown', null, undefined]) {
    assert.equal(engineRequired(app0(name)), false);
    assert.equal(requestUsesEngine(app0(name), {}), false);
    assert.equal(requestUsesEngine(app0(name), { autoWasm:true }), true);
  }
  inMode('js', () => assert.equal(requestUsesEngine(app0('arm64'), {}), true));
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
  } }, codeRegion:() => ({ id:1 }), programRegions:() => [{ id:1 }] };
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

test('REG-ARM64-ENGINE-ONLY: a rejected function retains the same reason even for a legacy manual request', async () => {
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
  // REG-ARM64-QUERY-AUTO: an automatic query wins over a stale manual option.
  await assert.rejects(show(true, { simpleDecompiler:true, autoWasm:true }), {code:'AUTO_WASM_REQUIRED'});
  assert.equal(js(), before);
  const legacy = await show(true, { simpleDecompiler:true });
  assert.equal(legacy.value, null);
  assert.equal(legacy.status.reason, rejected.status.reason);
  assert.equal(js(), before);
  assert.ok((await show(false)).value?.pseudocode, 'an embedder without the flag keeps the renderer');
  assert.equal(js(), before + 1);
});

test('REG-CRYPTO-SHARED: a scan that could not read is asked again', async () => {
  let fail = true;
  const bytes = new Uint8Array(4096);
  bytes.set([0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76], 256); // AES S-box
  const regions = [{ id:'c', vmAddr:0n, fileOffset:0n, size:4096n }];
  const file = { size:4096, slice(a, b) { if (fail) throw new Error('read'); return new Blob([bytes.subarray(a, b)]); } };
  const state = { backend:{ gen:1, file }, store:{ get:key => key === 'regions' ? regions : null } };
  const scan = () => App.prototype.ensureCryptoScan.call(state, true);
  assert.equal((await scan()).constants.length, 0);
  fail = false;
  assert.equal((await scan()).constants.length, 1);
});

test('REG-ARM64-ENGINE-ONLY: the old shape screen uses the engine scan', async () => {
  const app = { ...app0('arm64'), backend:{ gen:1, valueShapes() { throw new Error('manual scan'); } }, symbols:{ gen:1 },
    ensureAutoShapes:async () => 'engine' };
  installDemandDrivenAnalysis(app);
  assert.equal(await app.ensureShapes(), 'engine');
});

test('REG-ARM64-ENGINE-ONLY: C++ receiver evidence does not select the JavaScript renderer', async () => {
  const { createAppAnalysisQueryAdapter } = await import('../js/analysis/query/app-adapter.js');
  const { getFallbackCounts } = await import('../js/core/wasm-telemetry.js');
  const { buildSemanticModel } = await import('../js/blocks.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const { AnalysisQueryAPI } = await import('../js/analysis/query/api.js');
  const base = 0x10000n, name = '_ZNK6Player5getHPEv', words = [0xb9400800, 0xd65f03c0]; // ldr w0,[x0,#8]; ret
  const raw = words.map((word, row) => ({ row, address:base + BigInt(row * 4), mn:row ? 'ret' : 'ldr', ops:row ? '' : 'w0, [x0, #8]', word }));
  const model = Object.assign(buildSemanticModel(raw, { startRow:0, endRow:1, addr:base, arch:'arm64', name,
    rowOfAddress:a => raw.find(r => r.address === BigInt(a))?.row ?? null, addrOfRow:row => raw[row]?.address ?? null, symbolFor:() => null }), { arch:'arm64', name });
  raw.forEach((r, i) => { model.instructions[i].word = r.word; });
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter({ engineOnly:true,
    store:{ get:key => key === 'architecture' ? 'arm64' : key === 'regions' ? [] : null },
    symbols:new SymbolIndex({ addrs:BigUint64Array.of(base), names:[name] }),
    backend:{ gen:1, file:{ size:0 }, readAt:async () => null, binaryId:`bin_sha256_${'b'.repeat(64)}`, formatId:'macho',
      platformInfo:{ capability:{ architecture:'arm64' } } },
    analyzeFunction:async () => ({ model, startAddress:base, completeness:{ complete:true } }) }));
  const before = getFallbackCounts()['decompile_result:js'] || 0;
  const shown = await api.decompile(await api.snapshot(), base, { globalDataDisplay:true });
  // REG-ARM64-CXX-DISPLAY: Player* needs the 32-bit element cast so
  // index 2 still denotes the original LDR W0 at byte offset 8.
  assert.equal(shown.value.wasmAccelerated, true);
  assert.match(shown.value.pseudocode, /Player\s*\*\s*this\b/);
  assert.match(shown.value.pseudocode, /return \(\(uint32_t\*\)this\)\[2\] \/\* at this->field_0x8 \*\/;/);
  assert.equal(getFallbackCounts()['decompile_result:js'] || 0, before);
  const unit = await api.translationUnit(await api.snapshot(), [base], {});
  assert.match(unit.value.source, /return/);
  assert.equal(unit.value.functions[0].syntaxOnly, false);
  assert.equal(unit.status.completeness,'complete');
  assert.doesNotMatch(unit.value.source,/Player\s*\*|__builtin_trap/);
  assertFixtureC(unit.value.source, `
int main(int argc,char **argv){
  (void)argv;
  uint32_t words[3]={17,23,0};
  const uint32_t inputs[]={0,1,UINT32_MAX,UINT32_C(0x80000000)};
  for(size_t i=0;i<sizeof(inputs)/sizeof(inputs[0]);++i){
    words[2]=inputs[i];
    if(ZNK6Player5getHPEv(words)!=(inputs[i]^(argc>1)))return 1;
    if(words[0]!=17||words[1]!=23||words[2]!=inputs[i])return 1;
  }
  return 0;
}`,'receiver TU reads byte offset 8');
  assert.equal(getFallbackCounts()['decompile_result:js'] || 0, before);
});

test('REG-ARM64-ENGINE-ONLY: the field screen asks the engine, and never reuses rows of the manual mode', async () => {
  const seen = [];
  const backend = { analysisEpoch:1, fieldAccess:params => { seen.push(params.autoWasm === true); return Promise.resolve({ results:[], complete:true }); } };
  const region = { id:'c', exec:true, size:8n }, state = name => ({ ...app0(name), backend, codeRegion:() => region });
  const open = (app, regions = [region]) => fieldAccessAcrossExecutableRegions({ ...app,
    store:{ get:key => key === 'regions' ? regions : app.store.get(key) } }, 32, 4);
  await open(state('x86_64'));
  await open(state('arm64e'));
  await open(state('arm64e'));
  assert.deepEqual(seen, [false, true]);
});

test('REG-SHAPES-REGIONS: value changes in every code section are found', async () => {
  // sub w8,w8,#1 between LDR and STR of [x0,#32], once per section.
  const scan = (addr, disp) => ({ count:1, capped:false, cancelled:false, addr:BigUint64Array.of(addr), disp:Int32Array.of(disp),
    size:Uint8Array.of(4), flags:Uint8Array.of(1), amtKind:Uint8Array.of(1), amtDisp:Int32Array.of(0), span:Int32Array.of(64),
    amtSize:Uint8Array.of(0), amtSpan:Int32Array.of(0) });
  const run = async (scans) => {
    const regions = scans.map((_, id) => ({ id, vmAddr:BigInt(id) << 16n }));
    return App.prototype.ensureAutoShapes.call({ codeRegion:() => regions[1] ?? regions[0], programRegions:() => regions,
      backend:{ gen:1, valueShapes:id => Promise.resolve(scans[id]) } });
  };
  const both = await run([scan(0x10n, 32), scan(0x10010n, 48)]);
  assert.deepEqual([...both.values()].filter(e => e.key.startsWith('target:')).map(e => e.offset).sort(), [32, 48]);
  assert.equal(both.complete, true);
  assert.equal((await run([scan(0x10n, 32), { ...scan(0x10010n, 48), capped:true }])).complete, false);
  assert.equal((await run([scan(0x10n, 32), { count:0, complete:false }])).complete, false);
});

test('one abort callback that throws does not silence the others', async () => {
  const controller = new AbortController(), errors = [];
  let called = 0;
  const own = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.once('uncaughtException', error => errors.push(error.message));
  onSignalAbort(controller.signal, () => { throw new Error('first'); });
  onSignalAbort(controller.signal, () => { called++; });
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 5));
  for (const listener of own) process.on('uncaughtException', listener);
  assert.deepEqual([called, errors], [1, ['first']]);
});

test('REG-CXX-DEMAND-IR: a free function uses native IR without building a second receiver IR', async () => {
  const { createAppAnalysisQueryAdapter } = await import('../js/analysis/query/app-adapter.js');
  const { buildSemanticModel } = await import('../js/blocks.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const base = 0x10000n, free = '_Z13test_cpp_rttiv', member = '_ZNK6Player5getHPEv';
  const raw = [
    {row:0, address:base, mn:'ldr', ops:'w0, [x0, #8]', word:0xb9400800},
    {row:1, address:base + 4n, mn:'ret', ops:'', word:0xd65f03c0},
  ];
  const model = buildSemanticModel(raw, {startRow:0, endRow:1, addr:base, arch:'arm64',
    rowOfAddress:a => raw.find(r => r.address === BigInt(a))?.row ?? null,
    addrOfRow:row => raw[row]?.address ?? null, symbolFor:() => null});
  raw.forEach((r, i) => { model.instructions[i].word = r.word; });
  let probes = 0;
  // The public irFor facade reads this property on entry, even for a raw model.
  Object.defineProperty(model, 'compat', { get() { probes++; return undefined; } });
  const index = name => new SymbolIndex({addrs:BigUint64Array.of(base), names:[name]});
  const app = { ...app0('arm64'), symbols:index(free),
    backend:{gen:1, file:{size:0}, readAt:async () => null},
    analyzeFunction:async () => ({model, startAddress:base, completeness:{complete:true}}) };
  const adapter = createAppAnalysisQueryAdapter(app);
  const show = signal => adapter.decompile(null, base, {globalDataDisplay:true, signal});
  const first = await show();
  assert.equal(first.value.wasmAccelerated, true);
  assert.match(first.value.pseudocode, /return /);
  assert.doesNotMatch(first.value.pseudocode, /this/);
  assert.equal(probes, 0);
  assert.deepEqual(await show(), first);
  assert.equal(probes, 0);
  app.symbols = index(member);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(show(controller.signal), {name:'AbortError'});
  assert.equal(probes, 0);
  const proven = await show();
  assert.match(proven.value.pseudocode, /Player\s*\*\s*this\b/);
  assert.match(proven.value.pseudocode, /this->field_0x8/);
  assert.ok(probes > 0, 'a proven method still requires the actual IR');
});

test('REG-CXX-DEMAND-IR: only a proven receiver can select a compatibility TU producer', async () => {
  const { createAppAnalysisQueryAdapter, cxxMemberIndexForApp } = await import('../js/analysis/query/app-adapter.js');
  const { getFallbackCounts, getWasmCallCount } = await import('../js/core/wasm-telemetry.js');
  const { buildSemanticModel } = await import('../js/blocks.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  // Free, unproven nested name, const member with unavailable IR, proven const member.
  const names = ['_Z13test_cpp_rttiv', '_ZN6Player5getHPEv', '_ZNK6Player5emptyEv', '_ZNK6Player5getHPEv'];
  const addrs = names.map((_, i) => 0x10000n + BigInt(i * 8));
  const probes = [0, 0, 0, 0], factReads = [0, 0, 0, 0];
  const models = addrs.map((addr, i) => {
    const raw = [
      i === 2 ? {row:0, address:addr, mn:'mov', ops:'w0, #1', word:0x52800020}
        : {row:0, address:addr, mn:'ldr', ops:'w0, [x0, #8]', word:0xb9400800},
      {row:1, address:addr + 4n, mn:'ret', ops:'', word:0xd65f03c0},
    ];
    const model = buildSemanticModel(raw, {startRow:0, endRow:1, addr, arch:'arm64',
      rowOfAddress:a => raw.find(r => r.address === BigInt(a))?.row ?? null,
      addrOfRow:row => raw[row]?.address ?? null, symbolFor:() => null});
    raw.forEach((r, j) => { model.instructions[j].word = r.word; });
    const facts = model.facts;
    model.facts = { ...facts, get setsReturnValue() {
      factReads[i]++;
      return facts?.setsReturnValue;
    } };
    Object.defineProperty(model, 'compat', { get() {
      probes[i]++;
      if (i === 2) throw new Error('compatibility IR unavailable');
      return undefined;
    } });
    return model;
  });
  const app = { ...app0('arm64'), symbols:new SymbolIndex({addrs:BigUint64Array.from(addrs), names}),
    backend:{gen:1, file:{size:0}, readAt:async () => null},
    analyzeFunction:async addr => ({model:models[addrs.indexOf(BigInt(addr))],
      startAddress:BigInt(addr), completeness:{complete:true}}) };
  const adapter = createAppAnalysisQueryAdapter(app);
  const fallback = key => getFallbackCounts()[key] ?? 0;
  for (const mode of ['compat', 'automatic', 'interactive']) {
    app.engineOnly = mode === 'interactive';
    probes.fill(0);
    factReads.fill(0);
    const native = getWasmCallCount('decompile_result_wasm');
    const js = fallback('decompile_result:js'), explicit = fallback('decompile:explicit_js_ir');
    const unit = await adapter.translationUnit(null, addrs, {autoWasm:mode === 'automatic'});
    const compat = mode === 'compat';
    assert.deepEqual(factReads, [1, 1, 1, 1], mode);
    assert.deepEqual(probes, compat ? [0, 0, 1, 1] : [0, 0, 0, 0], mode);
    assert.equal(getWasmCallCount('decompile_result_wasm') - native, compat ? 3 : 4);
    assert.equal(fallback('decompile_result:js') - js, compat ? 1 : 0);
    assert.equal(fallback('decompile:explicit_js_ir') - explicit, compat ? 1 : 0);
    assert.equal(unit.status.completeness, 'complete');
    assert.equal(unit.value.functions.length, 4);
    for (const fn of unit.value.functions) assert.equal(fn.syntaxOnly, false);
    const source = unit.value.source;
    assert.doesNotMatch(source, /__builtin_trap/);
    if (compat) {
      assert.equal(cxxMemberIndexForApp(app).fieldCount, 1);
      assert.match(source, /ZNK6Player5getHPEv\(Player\s*\*\s*this\)/);
      assert.match(source, /this->field_0x8/);
      assertFixtureC(source, `
int main(int argc, char **argv) {
  (void)argv;
  uint32_t words[3] = {17, 23, UINT32_C(0xfedcba98)};
  uint32_t expected = words[2] ^ (argc > 1);
  if (Z13test_cpp_rttiv(words) != expected || ZN6Player5getHPEv(words) != expected) return 1;
  return ZNK6Player5emptyEv() != 1;
}`, 'mixed TU preserves a 32-bit load at offset 8 and a constant without X0');
    } else {
      assert.doesNotMatch(source, /Player\s*\*|\bthis\b/);
    }
  }
});

test('REG-CXX-DEMAND-IR: an empty C++ index needs no display name or receiver IR', async () => {
  const { createAppAnalysisQueryAdapter } = await import('../js/analysis/query/app-adapter.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const addr = 0x10000n;
  const symbols = new SymbolIndex({addrs:BigUint64Array.of(addr), names:['plain']});
  let lookups = 0;
  symbols.nameAt = () => { lookups++; throw new Error('display lookup unavailable'); };
  const adapter = createAppAnalysisQueryAdapter({ ...app0('arm64'), symbols,
    backend:{gen:1, file:{size:0}, readAt:async () => null},
    analyzeFunction:async () => ({model:{instructions:[]}, startAddress:addr}) });
  const result = await adapter.cxxMembers(null, addr);
  assert.equal(result.value.projected, false);
  assert.equal(result.value.memberCount, 0);
  assert.equal(result.value.projectionStatus, 'unproven');
  assert.equal(lookups, 0);
});
