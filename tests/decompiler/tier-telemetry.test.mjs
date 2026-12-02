import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../../wasm/hex_engine.wasm');

// Must match HexDecompTier in cpp/src/engine_runtime.hpp.
const HEX_DECOMP_TIER = Object.freeze({
  NONE: -1,
  T0_RESIDENT_IR: 0,
  PASS_BASE: 1,
  SIMPLE: 1,
  MEMORY: 2,
  BRANCH_LOOP: 3,
  FP_ATOMIC: 4,
  CALLS: 5,
  FRAME_BL: 6,
  FRAME_VCALL: 7,
  FRAME_BRANCH_BL: 8,
  FRAME_MULTICALL: 9,
  OBJC: 10,
  UDF_TAIL: 11,
  GLOBAL_THUNK: 12,
  IR_PIPELINE: 13,
  GENERAL: 14,
});

const HEX_OK = 0;
const HEX_ERR_INVALID_ARG = 1;
const HEX_ERR_RESOURCE_LIMIT = 3;

const HEX_EMIT_FLAG_NONE = 0;
const HEX_EMIT_FLAG_JS_PARITY = 1;
const HEX_EMIT_FLAG_DISABLE_IR_PIPELINE = 2;

let cachedExports = null;

async function loadWasmExports() {
  if (cachedExports) return cachedExports;
  const bytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  cachedExports = instance.exports;
  return cachedExports;
}

function runDecompile(ex, words, { baseAddr = 0x1000n, funcName = 'sub_1000', emitFlags = HEX_EMIT_FLAG_NONE } = {}) {
  ex.hex_engine_scratch_reset();
  let codePtr = 0;
  if (words.length > 0) {
    codePtr = ex.hex_engine_scratch_alloc(words.length * 4);
    assert.notEqual(codePtr, 0, 'codePtr alloc failed');
    const dv = new DataView(ex.memory.buffer);
    for (let i = 0; i < words.length; i += 1) {
      dv.setUint32(codePtr + i * 4, words[i] >>> 0, true);
    }
  }

  let namePtr = 0;
  let nameLen = 0;
  if (funcName != null && funcName.length > 0) {
    const nameBytes = new TextEncoder().encode(funcName);
    nameLen = nameBytes.length;
    namePtr = ex.hex_engine_scratch_alloc(nameLen + 1);
    assert.notEqual(namePtr, 0, 'namePtr alloc failed');
    const u8 = new Uint8Array(ex.memory.buffer);
    u8.set(nameBytes, namePtr);
    u8[namePtr + nameLen] = 0;
  }

  const status = ex.hex_engine_decompile_arm64(
    codePtr,
    words.length,
    BigInt(baseAddr),
    namePtr,
    nameLen,
    emitFlags >>> 0,
  );
  const tier = ex.hex_engine_decompile_last_tier();
  const ptr = ex.hex_engine_decompile_get_text_ptr();
  const len = ex.hex_engine_decompile_get_text_len();
  const rawBytes = len > 0
    ? new Uint8Array(ex.memory.buffer, ptr, len).slice()
    : new Uint8Array(0);
  const text = new TextDecoder().decode(rawBytes);
  return { status, tier, rawBytes, text };
}

test('hex_engine_decompile_last_tier export exists and initializes to NONE (-1)', async () => {
  const ex = await loadWasmExports();
  assert.equal(typeof ex.hex_engine_decompile_last_tier, 'function');
  assert.equal(ex.hex_engine_init(), HEX_OK);
  assert.equal(ex.hex_engine_decompile_last_tier(), HEX_DECOMP_TIER.NONE);
});

test('T0 resident IR path reports HEX_DECOMP_TIER_T0_RESIDENT_IR (0)', async () => {
  const ex = await loadWasmExports();
  // add x0, x0, x1 ; ret
  const words = [0x8B010000, 0xD65F03C0];
  const res = runDecompile(ex, words, { baseAddr: 0x1000n, funcName: 'add_u64' });
  assert.equal(res.status, HEX_OK);
  assert.equal(res.tier, HEX_DECOMP_TIER.T0_RESIDENT_IR);
  assert.ok(res.rawBytes.length > 0);
});

test('specialized passes report exact kPasses[i] tier IDs (simple, memory, objc, global_thunk)', async () => {
  const ex = await loadWasmExports();

  // kPasses[0] = simple (tier 1): bare ret
  {
    const res = runDecompile(ex, [0xD65F03C0], {
      baseAddr: 0x21029Cn,
      funcName: '_start',
    });
    assert.equal(res.status, HEX_OK);
    assert.equal(res.tier, HEX_DECOMP_TIER.SIMPLE);
    assert.ok(res.text.includes('return;'));
  }

  // kPasses[1] = memory (tier 2): ldr x9, [x0] ; str x9, [x1] ; ret
  {
    const res = runDecompile(ex, [0xF9400009, 0xF9000029, 0xD65F03C0], {
      baseAddr: 0x1034n,
      funcName: 'copy_word',
    });
    assert.equal(res.status, HEX_OK);
    assert.equal(res.tier, HEX_DECOMP_TIER.MEMORY);
    assert.ok(res.text.includes('copy_word'));
  }

  // kPasses[9] = objc (tier 10): -[Foo count]
  {
    const objcWords = [
      0xD10043FF, 0xAA0003E8, 0xB9000FE8, 0xAA0103E8,
      0xB9000BE8, 0xB9400FE8, 0x90000009, 0xB9800129,
      0x8B090108, 0xB9400100, 0x910043FF, 0xD65F03C0,
    ];
    const res = runDecompile(ex, objcWords, {
      baseAddr: 0x20n,
      funcName: '-[Foo count]',
    });
    assert.equal(res.status, HEX_OK);
    assert.equal(res.tier, HEX_DECOMP_TIER.OBJC);
    assert.ok(res.text.includes('-[Foo count]'));
  }

  // kPasses[11] = global_thunk (tier 12): adrp x0, #0x101651000 ; add x0, x0, #0x5b0 ; ret
  {
    const adrp = (0x90000000 | ((0x13f1 & 3) << 29) | (((0x13f1 >>> 2) & 0x7ffff) << 5)) >>> 0;
    const add = (0x91000000 | (0x5b0 << 10)) >>> 0;
    const ret = 0xD65F03C0;
    const res = runDecompile(ex, [adrp, add, ret], {
      baseAddr: 0x1002606d0n,
      funcName: 'sub_1002606d0',
    });
    assert.equal(res.status, HEX_OK);
    assert.equal(res.tier, HEX_DECOMP_TIER.GLOBAL_THUNK);
    assert.ok(res.text.includes('global_1016515B0'));
  }
});

test('ir_pipeline (tier 13) and general (tier 14) report exact tier IDs', async () => {
  const ex = await loadWasmExports();
  // ADD X0, X0, #1 ; SDIV X0, X0, X1 ; ADD X0, X0, #2 ; RET
  const sdivWords = [0x91000400, 0x9AC10C00, 0x91000800, 0xD65F03C0];

  // With HEX_EMIT_FLAG_NONE, arm64_ir_pipeline handles SDIV64.
  const irRes = runDecompile(ex, sdivWords, {
    baseAddr: 0x2000n,
    funcName: 'sdiv_ir',
    emitFlags: HEX_EMIT_FLAG_NONE,
  });
  assert.equal(irRes.status, HEX_OK);
  assert.equal(irRes.tier, HEX_DECOMP_TIER.IR_PIPELINE);

  // With HEX_EMIT_FLAG_DISABLE_IR_PIPELINE, the same input falls through to arm64_general_emit.
  const genFlagRes = runDecompile(ex, sdivWords, {
    baseAddr: 0x2000n,
    funcName: 'sdiv_gen_flag',
    emitFlags: HEX_EMIT_FLAG_DISABLE_IR_PIPELINE,
  });
  assert.equal(genFlagRes.status, HEX_OK);
  assert.equal(genFlagRes.tier, HEX_DECOMP_TIER.GENERAL);

  // With HEX_EMIT_FLAG_JS_PARITY (without SWIFT_ABI), ir_pipeline is skipped -> general.
  const genParityRes = runDecompile(ex, sdivWords, {
    baseAddr: 0x2000n,
    funcName: 'sdiv_gen_parity',
    emitFlags: HEX_EMIT_FLAG_JS_PARITY,
  });
  assert.equal(genParityRes.status, HEX_OK);
  assert.equal(genParityRes.tier, HEX_DECOMP_TIER.GENERAL);

  // >512 words exceeds ir_pipeline max_words (512) even with emitFlags=0 -> general.
  const longWords = new Array(520).fill(0xD503201F); // NOPs
  longWords[518] = 0x8B010000; // add x0, x0, x1
  longWords[519] = 0xD65F03C0; // ret
  const genLongRes = runDecompile(ex, longWords, {
    baseAddr: 0x4000n,
    funcName: 'long_general',
    emitFlags: HEX_EMIT_FLAG_NONE,
  });
  assert.equal(genLongRes.status, HEX_OK);
  assert.equal(genLongRes.tier, HEX_DECOMP_TIER.GENERAL);
});

test('invalid inputs reset tier to HEX_DECOMP_TIER_NONE (-1) without leaking prior tier', async () => {
  const ex = await loadWasmExports();

  // First succeed on T0 so g_last_decomp_tier is non-NONE.
  const okRes = runDecompile(ex, [0x8B010000, 0xD65F03C0], { baseAddr: 0x1000n, funcName: 'seed_ok' });
  assert.equal(okRes.status, HEX_OK);
  assert.equal(okRes.tier, HEX_DECOMP_TIER.T0_RESIDENT_IR);

  // 0 words -> HEX_ERR_INVALID_ARG and tier reset to NONE.
  const zeroRes = runDecompile(ex, [], { baseAddr: 0x1000n, funcName: 'empty_fn' });
  assert.equal(zeroRes.status, HEX_ERR_INVALID_ARG);
  assert.equal(zeroRes.tier, HEX_DECOMP_TIER.NONE);
  assert.equal(zeroRes.rawBytes.length, 0);

  // Seed again with a specialized pass (simple), then pass null words ptr with non-zero count.
  const okSimple = runDecompile(ex, [0xD65F03C0], { baseAddr: 0x2000n, funcName: '_start' });
  assert.equal(okSimple.status, HEX_OK);
  assert.equal(okSimple.tier, HEX_DECOMP_TIER.SIMPLE);

  const nullPtrRc = ex.hex_engine_decompile_arm64(0, 1, 0x2000n, 0, 0, HEX_EMIT_FLAG_NONE);
  assert.equal(nullPtrRc, HEX_ERR_INVALID_ARG);
  assert.equal(ex.hex_engine_decompile_last_tier(), HEX_DECOMP_TIER.NONE);

  // Seed again, then exceed HEX_ENGINE_MAX_DECOMP_WORDS (8192) -> HEX_ERR_RESOURCE_LIMIT + NONE.
  const okAgain = runDecompile(ex, [0x8B010000, 0xD65F03C0], { baseAddr: 0x1000n, funcName: 'seed_ok2' });
  assert.equal(okAgain.status, HEX_OK);
  assert.equal(okAgain.tier, HEX_DECOMP_TIER.T0_RESIDENT_IR);

  ex.hex_engine_scratch_reset();
  const validPtr = ex.hex_engine_scratch_alloc(16);
  const overLimitRc = ex.hex_engine_decompile_arm64(validPtr, 8193, 0x1000n, 0, 0, HEX_EMIT_FLAG_NONE);
  assert.equal(overLimitRc, HEX_ERR_RESOURCE_LIMIT);
  assert.equal(ex.hex_engine_decompile_last_tier(), HEX_DECOMP_TIER.NONE);
});

test('identical inputs run twice produce byte-identical output and identical tier IDs', async () => {
  const ex = await loadWasmExports();
  const cases = [
    {
      name: 'T0',
      words: [0x8B010000, 0xD65F03C0],
      opts: { baseAddr: 0x1000n, funcName: 'det_t0', emitFlags: HEX_EMIT_FLAG_NONE },
      expectedTier: HEX_DECOMP_TIER.T0_RESIDENT_IR,
    },
    {
      name: 'memory',
      words: [0xF9400009, 0xF9000029, 0xD65F03C0],
      opts: { baseAddr: 0x1034n, funcName: 'copy_word', emitFlags: HEX_EMIT_FLAG_NONE },
      expectedTier: HEX_DECOMP_TIER.MEMORY,
    },
    {
      name: 'ir_pipeline',
      words: [0x91000400, 0x9AC10C00, 0x91000800, 0xD65F03C0],
      opts: { baseAddr: 0x2000n, funcName: 'det_ir', emitFlags: HEX_EMIT_FLAG_NONE },
      expectedTier: HEX_DECOMP_TIER.IR_PIPELINE,
    },
    {
      name: 'general',
      words: [0x91000400, 0x9AC10C00, 0x91000800, 0xD65F03C0],
      opts: { baseAddr: 0x2000n, funcName: 'det_gen', emitFlags: HEX_EMIT_FLAG_DISABLE_IR_PIPELINE },
      expectedTier: HEX_DECOMP_TIER.GENERAL,
    },
  ];

  for (const tc of cases) {
    const r1 = runDecompile(ex, tc.words, tc.opts);
    const r2 = runDecompile(ex, tc.words, tc.opts);
    assert.equal(r1.status, HEX_OK, `${tc.name} run 1 status`);
    assert.equal(r2.status, HEX_OK, `${tc.name} run 2 status`);
    assert.equal(r1.tier, tc.expectedTier, `${tc.name} run 1 tier`);
    assert.equal(r2.tier, r1.tier, `${tc.name} run 2 tier mismatch`);
    assert.deepEqual(r2.rawBytes, r1.rawBytes, `${tc.name} output bytes must be identical across runs`);
  }
});
