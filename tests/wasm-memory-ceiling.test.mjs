/**
 * REG-MEMORY-CEILING-80: the linear memory ceiling of the unified engine is
 * 80 MiB (1,280 pages). It is declared once for the linker, once for C++ and
 * once for JavaScript. When they disagree, a broker either refuses memory the
 * module has, or asks for pages the module can never grow to.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HEX_ENGINE_MAX_MEMORY_BYTES } from '../scripts/build-wasm.mjs';
import { DEFAULT_MOBILE_SOFT_LIMIT_BYTES, WASM_MAX_MEMORY_BYTES } from '../js/core/wasm-page-broker.js';
import { getHexEngineExports, getHexEngineWasmModule, resetHexEngineForTest } from '../js/core/hex-engine-wasm.js';
import { readWasmMemoryLimits } from '../tools/docs/gen-facts.mjs';

const source = path => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const ceiling = 1280 * 65536;

test('linker, C++ and JavaScript declare the same ceiling', () => {
  assert.equal(HEX_ENGINE_MAX_MEMORY_BYTES, ceiling);
  assert.equal(WASM_MAX_MEMORY_BYTES, ceiling);
  assert.equal(DEFAULT_MOBILE_SOFT_LIMIT_BYTES, ceiling);
  const [, mib] = /#define HEX_WASM_MAX_MEMORY_BYTES \((\d+)u \* 1024u \* 1024u\)/
    .exec(source('cpp/include/hex_runtime_profile.hpp'));
  assert.equal(Number(mib) * 1024 * 1024, ceiling);
  assert.match(source('docs/generated/FACTS.md'), /Linear memory ceiling: \*\*1,280 pages \(80 MiB\)\*\*/);
});

test('the built engine carries the ceiling, can reach it and refuses to pass it', () => {
  const limits = readWasmMemoryLimits(fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url)));
  assert.equal(limits.max, 1280);
  resetHexEngineForTest();
  const { memory } = getHexEngineExports({ _engine:'wasm' });
  try {
    memory.grow(limits.max - memory.buffer.byteLength / 65536);
    assert.equal(memory.buffer.byteLength, ceiling);
    assert.throws(() => memory.grow(1), RangeError);
  } finally {
    // The grown instance would otherwise stay with every later test.
    resetHexEngineForTest();
  }
  assert.ok(getHexEngineExports({ _engine:'wasm' }).memory.buffer.byteLength < ceiling);
});

test('the desktop type arena never takes the memory of a large decompilation', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports({ _engine:'wasm' });
  const status = ex.hex_set_runtime_profile(1);
  const words = new Uint32Array(2048).fill(0xd503201f);
  words[2047] = 0xd65f03c0;
  assert.equal(ex.hex_type_arena_init?.() ?? 0, 0);
  ex.hex_engine_scratch_reset();
  const ptr = ex.hex_engine_scratch_alloc(words.byteLength);
  new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
  assert.equal(ex.hex_engine_decompile_arm64(ptr, words.length, 0x10000n, 0, 0, 0), 0,
    'profile switch status ' + status);
  resetHexEngineForTest();
});

test('REG-WASM-PROFILE: both tiers and broker overrides respect the unified linker ceiling', async () => {
  const { DEFAULT_DESKTOP_SOFT_LIMIT_BYTES, getPageBroker } = await import('../js/core/wasm-page-broker.js');
  const { getRuntimeProfile } = await import('../js/core/budgets/runtime-profile.js');
  assert.equal(DEFAULT_DESKTOP_SOFT_LIMIT_BYTES, ceiling);
  const limits = readWasmMemoryLimits(fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url)));
  for (const tier of ['mobile', 'desktop']) {
    const profile = getRuntimeProfile(tier);
    assert.equal(profile.wasm.maxLinearBytes, ceiling);
    assert.equal(profile.wasm.initialMemoryBytes, limits.initial * 65536);
    assert.equal(profile.wasm.typeArenaMaxBytes, (tier === 'mobile' ? 18 : 48) * 1024 ** 2);
    assert.equal(profile.cppLimits.type_arena_max_bytes, profile.wasm.typeArenaMaxBytes);
  }
  const memory = getHexEngineExports({ _engine: 'wasm' }).memory;
  memory.grow(1);
  for (const tier of ['mobile', 'desktop']) {
    assert.equal(getRuntimeProfile(tier).wasm.initialMemoryBytes, limits.initial * 65536,
      'profile must not confuse dynamic arena growth with the declared minimum');
  }
  const options = { softLimitBytes: 256 * 1024 ** 2 };
  const broker = getPageBroker(memory, options);
  assert.equal(broker.softLimitBytes, ceiling);
  broker.setSoftLimitBytes(65536);
  assert.equal(getPageBroker(memory, options).softLimitBytes, ceiling);
  broker.setSoftLimitBytes(ceiling + 1);
  assert.equal(broker.softLimitBytes, ceiling);
  assert.throws(() => broker.ensureCapacity(ceiling + 1), { code: 'WASM_MEMORY_SOFT_LIMIT' });
  resetHexEngineForTest();
});

// #10308: the profile is descriptive only. A worker which has not imported
// the shared bridge must not load an engine just to invent an initial size.
test('REG-WASM-LAYOUT: detached budget, shared package, private memory, then reset', async () => {
  const { execFileSync } = await import('node:child_process');
  const { initial } = readWasmMemoryLimits(fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url)));
  const observations = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { getRuntimeProfile } from './js/core/budgets/runtime-profile.js';
    const read = () => getRuntimeProfile('mobile').wasm.initialMemoryBytes;
    const result = [read()];
    const scratch = await import('./js/core/wasm-scratch.js');
    const loader = await import('./js/core/hex-engine-wasm.js');
    const ex = loader.getHexEngineExports({_engine:'wasm'});
    result.push(read(), ex.memory.buffer.byteLength);
    ex.memory.grow(1);
    const privateEx = scratch.createPrivateEngine(loader.getHexEngineWasmModule());
    privateEx.memory.grow(2);
    result.push(read(), ex.memory.buffer.byteLength, privateEx.memory.buffer.byteLength);
    loader.resetHexEngineForTest();
    result.push(read());
    console.log(JSON.stringify(result));
  `], { cwd: new URL('../', import.meta.url), encoding:'utf8' }));
  const bytes = initial * 65536;
  assert.deepEqual(observations, [null, bytes, bytes, bytes, bytes + 65536, bytes + 131072, bytes]);
});

test('REG-WASM-LAYOUT: reject ambiguous or truncated memory descriptors', async () => {
  const { declaredEngineMemoryBytes } = await import('../js/core/wasm-telemetry.js');
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const probe = (...section) => declaredEngineMemoryBytes(Uint8Array.from([...header, ...section]));
  assert.equal(probe(5, 3, 1, 0, 0), 0);
  assert.equal(probe(5, 5, 1, 1, 0xb3, 1, 0), null, 'maximum below minimum');
  assert.equal(probe(5, 4, 2, 0, 1, 1), null, 'multiple memories');
  assert.equal(probe(5, 3, 1, 2, 1), null, 'non-unified shared memory');
  assert.equal(probe(5, 3, 1, 0, 0x80), null, 'truncated LEB');
  assert.equal(probe(5, 0x80, 0x80, 0x80, 0x80, 0x10), null, 'length overflows u32');
  assert.equal(probe(2, 1, 1, 5, 3, 1, 0, 1), null, 'unexpected imported memory provenance');
});

test('REG-WASM-LAYOUT: generated loader reports only the selected module’s verified minimum', async () => {
  const { renderHexEngineLoader } = await import('../scripts/build-wasm.mjs');
  // Small validated ABI fixture: one memory, version 65536, successful init.
  const fixture = Buffer.from('AGFzbQEAAAABBQFgAAF/AwMCAAAFAwEAAQcxAwZtZW1vcnkCABJoZXhfZW5naW5lX3ZlcnNpb24AAA9oZXhfZW5naW5lX2luaXQAAQoNAgYAQYCABAsEAEEACw==','base64');
  const at = fixture.indexOf(Buffer.from([5, 3, 1, 0, 1])) + 4;
  assert.ok(at > 4);
  const sized = n => { const b = Buffer.from(fixture); b[at] = n; return b; };
  const telemetry = new URL('../js/core/wasm-telemetry.js', import.meta.url).href;
  const source = renderHexEngineLoader(sized(2).toString('base64'))
    .replace("'./wasm-telemetry.js'", JSON.stringify(telemetry));
  const e = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const descriptors = ['__HEX_ENGINE_WASM_MODULE__','__HEX_ENGINE_WASM_BYTES__','fetch','location','atob']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  const read = () => e.getHexEngineInitialMemoryBytes();
  const opt = {_engine:'wasm'};
  try {
    // #10308: the generated metadata is available even before a decoder
    // exists. A selected module must still override the bundled layout.
    const decoder = globalThis.atob;
    globalThis.atob = undefined;
    assert.equal(e.HEX_ENGINE_INITIAL_MEMORY_BYTES, 2 * 65536);
    assert.equal(read(), 2 * 65536);
    globalThis.atob = decoder;
    // build-userscript.mjs removes the inline bytes from its workers.
    const strippedSource = source.replace(sized(2).toString('base64'), '');
    const worker = await import('data:text/javascript;base64,' + Buffer.from(strippedSource).toString('base64'));
    assert.equal(worker.HEX_ENGINE_WASM_BASE64, '');
    assert.equal(worker.getHexEngineInitialMemoryBytes(), null, 'no package or verified injection');
    const selectedBytes = sized(3);
    globalThis.__HEX_ENGINE_WASM_BYTES__ = selectedBytes;
    assert.equal(read(), null, 'unverified injected input is not a published module');
    const ex = await e.initHexEngineWasmAsync(opt);
    const selected = e.getHexEngineWasmModule();
    selectedBytes[at] = 7;
    ex.memory.grow(2);
    assert.equal(read(), 3 * 65536, 'neither outside byte mutation nor growth changes the declaration');
    e.resetHexEngineForTest();
    delete globalThis.__HEX_ENGINE_WASM_BYTES__;
    globalThis.__HEX_ENGINE_WASM_MODULE__ = selected;
    assert.ok(e.getHexEngineExports(opt));
    assert.equal(read(), 3 * 65536, 'same proven module identity');
    e.resetHexEngineForTest();
    globalThis.__HEX_ENGINE_WASM_MODULE__ = new WebAssembly.Module(sized(4));
    assert.ok(e.getHexEngineExports(opt));
    assert.equal(read(), null, 'opaque foreign module is not the previous module or package');
    e.resetHexEngineForTest();
    delete globalThis.__HEX_ENGINE_WASM_MODULE__;
    assert.equal(read(), 2 * 65536);
    globalThis.location = {protocol:'https:'};
    globalThis.fetch = async () => new Response(sized(5), { headers:{'content-type':'application/wasm'} });
    assert.ok(await e.preloadHexEngineWasm('https://example.invalid/fixture.wasm', opt));
    for (let tick = 0; tick < 20 && read() == null; tick++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(read(), 5 * 65536, 'metadata belongs to the fetched response, not embedded bytes');
    e.resetHexEngineForTest();
    assert.equal(read(), 2 * 65536, 'drop old streamed source on reset');
  } finally {
    e.resetHexEngineForTest();
    for (const [key, d] of descriptors) {
      if (d) Object.defineProperty(globalThis, key, d);
      else delete globalThis[key];
    }
  }
});

test('REG-WASM-PROFILE: private engine and standalone memory keep distinct limits', async () => {
  const { createPrivateEngine } = await import('../js/core/wasm-scratch.js');
  const { getPageBroker } = await import('../js/core/wasm-page-broker.js');
  const options = { softLimitBytes: 256 * 1024 ** 2 };
  getHexEngineExports({ _engine: 'wasm' });
  const { memory } = createPrivateEngine(getHexEngineWasmModule());
  resetHexEngineForTest();
  const broker = getPageBroker(memory, options);
  assert.equal(broker.softLimitBytes, ceiling);
  broker.setSoftLimitBytes(ceiling + 1);
  assert.throws(() => broker.ensureCapacity(ceiling + 1), { code: 'WASM_MEMORY_SOFT_LIMIT' });
  const standalone = getPageBroker(new WebAssembly.Memory({ initial: 1 }), options);
  assert.equal(standalone.softLimitBytes, options.softLimitBytes);
  standalone.setSoftLimitBytes(ceiling + 1);
  assert.equal(standalone.softLimitBytes, ceiling + 1);
});

test('REG-WASM-OWNER: production C++ broker clamps WASM only, including profile changes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join, delimiter } = await import('node:path');
  const dir = fs.mkdtempSync(join(tmpdir(), 'hex-broker-'));
  const env = { ...process.env, PATH: ['/usr/lib/llvm-18/bin', process.env.PATH].join(delimiter) };
  const cpp = `
    #include "page_broker.hpp"
    static hex::core::PageBroker broker;
    #ifdef __wasm__
    extern "C" __attribute__((export_name("pages"))) unsigned pages(unsigned mode) {
      if (broker.init_wasm(HEX_PROFILE_DESKTOP) != HEX_OK) return 0;
      if (mode == 1) return broker.capacity_pages();
      if (mode == 2 && broker.set_profile(HEX_PROFILE_MOBILE, 256u << 20) != HEX_OK) return 0;
      if (mode == 3 && broker.set_soft_limit_bytes(256u << 20) != HEX_OK) return 0;
      if (mode == 4 && broker.set_soft_limit_bytes(65536) != HEX_OK) return 0;
      return broker.soft_limit_pages();
    }
    #else
    int main() {
      alignas(65536) static unsigned char backing[65536];
      if (broker.init_native(backing, sizeof(backing), HEX_PROFILE_DESKTOP) != HEX_OK) return 1;
      return broker.soft_limit_bytes() == (256u << 20) ? 0 : 2;
    }
    #endif
  `;
  const build = (file, flags) => execFileSync('clang++', [
    '-std=c++20', '-Oz', '-Icpp/include', '-Icpp/src/core', ...flags,
    'cpp/src/core/page_broker.cpp', '-x', 'c++', '-', '-o', join(dir, file),
  ], { cwd: new URL('../', import.meta.url), env, input: cpp });
  try {
    build('native', []);
    execFileSync(join(dir, 'native'));
    build('probe.wasm', ['--target=wasm32', '-nostdlib', '-ffreestanding', '-mbulk-memory',
      '-Wl,--no-entry', '-Wl,--max-memory=' + ceiling]);
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(join(dir, 'probe.wasm')));
    assert.deepEqual([0, 1, 2, 3, 4].map(mode => instance.exports.pages(mode)),
      [1280, 1280, 1280, 1280, 1], 'desktop default, capacity, profile, setter, smaller limit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REG-WASM-OWNER: oversized callgraph override is rejected before growth', async () => {
  const { analyzeCallGraphMetrics } = await import('../js/analysis/wasm-callgraph-metrics.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const before = getFallbackCount('callgraph:exceeds_max_wasm_bytes');
  const ex = { memory: new WebAssembly.Memory({ initial: 1, maximum: 1 }), __heap_base: 8,
    hex_callgraph_scratch_bytes: () => ceiling, hex_analyze_callgraph: () => 0 };
  const result = analyzeCallGraphMetrics(2, [0], [1], {
    engine: 'wasm', wasmExports: ex, maxWasmBytes: 128 * 1024 ** 2,
  });
  assert.equal(result.engine, 'js');
  assert.equal(getFallbackCount('callgraph:exceeds_max_wasm_bytes'), before + 1);
});
