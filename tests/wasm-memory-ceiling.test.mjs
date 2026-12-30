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
import { getHexEngineExports, resetHexEngineForTest } from '../js/core/hex-engine-wasm.js';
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
