import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const WASM_PATH = path.join(REPO_ROOT, 'wasm/hex_engine.wasm');
const MAX_WASM_BYTES = 64 * 1024 * 1024;

function makeArm64Fn(wordCount) {
  const words = [0xa9bf7bfd, 0x910003fd];
  while (words.length + 16 < wordCount) {
    for (let k = 0; k < 12; k += 1) words.push(0x91000400);
    words.push(0xb4000060, 0x91000800, 0x91000c00, 0x91000400);
  }
  while (words.length + 2 < wordCount) words.push(0x91000400);
  words.push(0xa8c17bfd, 0xd65f03c0);
  return new Uint32Array(words);
}

function makeDiamondEarlyExitCfg(diamonds) {
  // Construct `diamonds` consecutive conditional branches that either skip 1 add or fall through,
  // exercising ir_structurer's AST-node & byte-budget cap + region_mark reclaim.
  const words = [0xa9bf7bfd, 0x910003fd];
  for (let i = 0; i < diamonds; i += 1) {
    words.push(0xf100041f); // subs xzr, x0, #1
    words.push(0x54000040); // b.eq +8 (skip 1 add)
    words.push(0x91000400); // add x0, x0, #1
    words.push(0xb4000040); // cbz x0, +8
    words.push(0x91000800); // add x0, x0, #2
  }
  words.push(0xa8c17bfd, 0xd65f03c0);
  return new Uint32Array(words);
}

function makeDenseEmitRetryFn() {
  // 344-word (<= 512) function whose structured C + AST + linemap exceeds the
  // 1 MiB fixed emit arena, exercising the cold-start outlier retry onto the
  // 4 MiB dynamic emit arena even after a 36 MiB scratch lease is already active.
  const words = [0xa9bf7bfd, 0x910003fd];
  for (let k = 0; k < 80; k += 1) {
    words.push(0x4c402000, 0x4c002000);
  }
  for (let c = 0; c < 6; c += 1) {
    for (let i = 0; i < 10; i += 1) {
      words.push(0xdac00000, 0xf9000020, i + 2 < 10 ? 0xb4000082 : 0x91000400);
    }
  }
  words.push(0xa8c17bfd, 0xd65f03c0);
  return new Uint32Array(words);
}

function instantiateFreshWasm() {
  const mod = new WebAssembly.Module(fs.readFileSync(WASM_PATH));
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  assert.equal(ex.hex_engine_init(), 0);
  return ex;
}

test('WO-5: 8192-word function and alternating small/large calls stay 0 OOM and <= 64 MiB', () => {
  const smallWords = makeArm64Fn(16);
  const medWords = makeArm64Fn(512);
  const largeWords = makeArm64Fn(8192);

  const ex = instantiateFreshWasm();
  const runOne = (words, baseAddr) => {
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(words.byteLength);
    assert.ok(ptr > 0, 'scratch alloc must succeed');
    new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
    const rc = ex.hex_engine_decompile_arm64(ptr, words.length, baseAddr, 0, 0, 0);
    assert.equal(rc, 0, `expected HEX_OK for wc=${words.length}, got ${rc}`);
    assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES, 'WASM memory must stay <= 64 MiB');
    const tp = ex.hex_engine_decompile_get_text_ptr();
    const tl = ex.hex_engine_decompile_get_text_len();
    assert.ok(tp > 0 && tl > 0, 'decompiled text must be non-empty');
    return crypto.createHash('sha256').update(new Uint8Array(ex.memory.buffer, tp, tl)).digest('hex');
  };

  const refSmall = runOne(smallWords, 0x100000000n);
  const refMed = runOne(medWords, 0x100004000n);
  const refLarge = runOne(largeWords, 0x100010000n);
  const memAfterWarmup = ex.memory.buffer.byteLength;

  // Alternating small <-> 8192-word <-> medium stress loop (zero extra memory growth)
  for (let i = 0; i < 15; i += 1) {
    assert.equal(runOne(smallWords, 0x100000000n), refSmall);
    assert.equal(runOne(largeWords, 0x100010000n), refLarge);
    assert.equal(runOne(medWords, 0x100004000n), refMed);
  }
  assert.equal(
    ex.memory.buffer.byteLength,
    memAfterWarmup,
    'WASM linear memory must remain completely flat after warmup across alternating calls',
  );
});

test('WO-5: ir_structurer diamond CFG respects AST byte budget and never OOMs', () => {
  const diamondWords = makeDiamondEarlyExitCfg(60);
  const ex = instantiateFreshWasm();
  ex.hex_engine_scratch_reset();
  const ptr = ex.hex_engine_scratch_alloc(diamondWords.byteLength);
  assert.ok(ptr > 0);
  new Uint32Array(ex.memory.buffer, ptr, diamondWords.length).set(diamondWords);
  const rc = ex.hex_engine_decompile_arm64(ptr, diamondWords.length, 0x100020000n, 0, 0, 0);
  assert.equal(rc, 0, `diamond CFG must succeed without OOM, got ${rc}`);
  assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES);
});

test('WO-5: type_arena and decompiler PageBroker are strictly disjoint in both init orders', () => {
  const largeWords = makeArm64Fn(4096);

  // Order A: type_arena initialized & written BEFORE large decompile
  {
    const ex = instantiateFreshWasm();
    assert.equal(ex.hex_type_arena_init(), 0);
    const slotOff = ex.hex_type_arena_alloc_slot(0, 4096);
    assert.ok(slotOff > 0, 'type_arena slot 0 allocation must succeed');
    const sentinel = new Uint8Array(256);
    for (let i = 0; i < sentinel.length; i += 1) sentinel[i] = (i * 37 + 13) & 0xff;
    new Uint8Array(ex.memory.buffer, slotOff, sentinel.length).set(sentinel);

    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(largeWords.byteLength);
    new Uint32Array(ex.memory.buffer, ptr, largeWords.length).set(largeWords);
    assert.equal(ex.hex_engine_decompile_arm64(ptr, largeWords.length, 0x100030000n, 0, 0, 0), 0);
    assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES);

    const after = new Uint8Array(ex.memory.buffer, slotOff, sentinel.length);
    assert.deepEqual(after, sentinel, 'type_arena slot bytes must remain untouched after large decompile');
  }

  // Order B: 1024-word decompile (initializes broker) -> type_arena init & write -> 4096-word upgrade (re-anchor)
  {
    const midBrokerWords = makeArm64Fn(1024);
    const ex = instantiateFreshWasm();
    ex.hex_engine_scratch_reset();
    const p1 = ex.hex_engine_scratch_alloc(midBrokerWords.byteLength);
    new Uint32Array(ex.memory.buffer, p1, midBrokerWords.length).set(midBrokerWords);
    assert.equal(ex.hex_engine_decompile_arm64(p1, midBrokerWords.length, 0x100031000n, 0, 0, 0), 0);

    assert.equal(ex.hex_type_arena_init(), 0);
    const slotOff = ex.hex_type_arena_alloc_slot(0, 4096);
    assert.ok(slotOff > 0);
    const sentinel = new Uint8Array(256);
    for (let i = 0; i < sentinel.length; i += 1) sentinel[i] = (i * 53 + 7) & 0xff;
    new Uint8Array(ex.memory.buffer, slotOff, sentinel.length).set(sentinel);

    ex.hex_engine_scratch_reset();
    const p2 = ex.hex_engine_scratch_alloc(largeWords.byteLength);
    new Uint32Array(ex.memory.buffer, p2, largeWords.length).set(largeWords);
    assert.equal(ex.hex_engine_decompile_arm64(p2, largeWords.length, 0x100032000n, 0, 0, 0), 0);
    assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES);

    const after = new Uint8Array(ex.memory.buffer, slotOff, sentinel.length);
    assert.deepEqual(after, sentinel, 'type_arena slot bytes must remain untouched after broker re-anchor');
  }
});

test('WO-5: production JS bridge (wasmDecompileArm64Function) handles WASM memory.grow detachment and output retention', () => {
  const smallWords = makeArm64Fn(16);
  const largeWords = makeArm64Fn(8192);

  const r1 = wasmDecompileArm64Function({ words: smallWords, baseAddr: 0x100040000n, funcName: 'bridge_small' });
  assert.ok(r1 && r1.pseudocode.includes('bridge_small'));
  const r2 = wasmDecompileArm64Function({ words: largeWords, baseAddr: 0x100050000n, funcName: 'bridge_large_8192' });
  assert.ok(r2 && r2.pseudocode.includes('bridge_large_8192'));
  assert.ok(r2.pseudocode.split('\n').length > 100);

  // Verify output retention & determinism across repeated alternating bridge calls
  const refSmall = r1.pseudocode;
  const refLarge = r2.pseudocode;
  for (let i = 0; i < 5; i += 1) {
    const s = wasmDecompileArm64Function({ words: smallWords, baseAddr: 0x100040000n, funcName: 'bridge_small' });
    const l = wasmDecompileArm64Function({ words: largeWords, baseAddr: 0x100050000n, funcName: 'bridge_large_8192' });
    assert.equal(s?.pseudocode, refSmall);
    assert.equal(l?.pseudocode, refLarge);
  }
  const ex = getHexEngineExports();
  assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES);
});

test('WO-5: <=512-word shared-scratch tier avoids premature PageBroker growth and retries >1MiB emit cleanly cold or warm', () => {
  const medWords = makeArm64Fn(512);
  const denseMed = makeDenseEmitRetryFn();
  const largeWords = makeArm64Fn(4096);
  const runOn = (ex, words, baseAddr) => {
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(words.byteLength);
    assert.ok(ptr > 0);
    new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
    const rc = ex.hex_engine_decompile_arm64(ptr, words.length, baseAddr, 0, 0, 1);
    assert.equal(rc, 0, `expected HEX_OK for wc=${words.length}, got ${rc}`);
    assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES);
    const tp = ex.hex_engine_decompile_get_text_ptr();
    const tl = ex.hex_engine_decompile_get_text_len();
    assert.ok(tp > 0 && tl > 0);
    return crypto.createHash('sha256').update(new Uint8Array(ex.memory.buffer, tp, tl)).digest('hex');
  };

  // A normal <=512-word function must stay on the 8 MiB shared scratch reservation
  // rather than prematurely committing a 6 MiB PageBroker lease (~24.7 MiB).
  const medEx = instantiateFreshWasm();
  runOn(medEx, medWords, 0x10000n);
  assert.ok(
    medEx.memory.buffer.byteLength < 16 * 1024 * 1024,
    `expected <=512-word function to stay under 16 MiB on shared scratch, got ${medEx.memory.buffer.byteLength} B`,
  );

  // Warm/cold parity for a <=512-word >1 MiB emit outlier: on the shared-scratch
  // tier this exercises the 4 MiB dynamic-emit retry both cold and after a 4096-word
  // warmup (with zero extra linear-memory growth on the warm instance). The standalone
  // emit-below-cap retry predicate (36 MiB scratch + 1 MiB emit) is unit-tested in
  // cpp/tests/test_engine_runtime_native.cpp.
  const coldEx = instantiateFreshWasm();
  const coldHash = runOn(coldEx, denseMed, 0x10000n);

  const warmEx = instantiateFreshWasm();
  runOn(warmEx, largeWords, 0x20000n);
  const memAfterLarge = warmEx.memory.buffer.byteLength;
  const warmHash = runOn(warmEx, denseMed, 0x10000n);
  assert.equal(warmHash, coldHash, 'warm-instance output must match cold-instance output byte-for-byte');
  assert.equal(warmEx.memory.buffer.byteLength, memAfterLarge, 'retry must reuse existing leases with zero extra growth');
});
