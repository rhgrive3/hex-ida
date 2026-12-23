import test from 'node:test';
import assert from 'node:assert/strict';

import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';

const HEX_OK = 0;
const HEX_ERR_UNSUPPORTED = 4;
const HEX_EMIT_FLAG_NONE = 0;
const HEX_EMIT_FLAG_JS_PARITY = 1;
const HEX_EMIT_FLAG_DISABLE_IR_PIPELINE = 2;
const HEX_EMIT_FLAG_SWIFT_ABI = 16;
const HEX_EMIT_FLAG_RECOMPILE_C = 1 << 9;

const TIER = {
  NONE: -1,
  T0_RESIDENT_IR: 0,
  PASS_SIMPLE: 1,
  PASS_MEMORY: 2,
  PASS_BRANCH_LOOP: 3,
  PASS_FP_ATOMIC: 4,
  PASS_CALLS: 5,
  PASS_FRAME_BL: 6,
  PASS_FRAME_VCALL: 7,
  PASS_FRAME_BRANCH_BL: 8,
  PASS_FRAME_MULTICALL: 9,
  PASS_OBJC: 10,
  PASS_UDF_TAIL: 11,
  PASS_GLOBAL_THUNK: 12,
  PASS_IR_PIPELINE: 13,
  PASS_GENERAL: 14,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function decompile(ex, words, { base = 0x1000n, name = 'f', flags = HEX_EMIT_FLAG_NONE } = {}) {
  ex.hex_engine_scratch_reset();
  const wordsPtr = ex.hex_engine_scratch_alloc(words.length * 4 || 4);
  const view = new Uint32Array(ex.memory.buffer, wordsPtr, words.length);
  for (let i = 0; i < words.length; i += 1) view[i] = words[i] >>> 0;

  const nameBytes = textEncoder.encode(name);
  const namePtr = nameBytes.length > 0 ? ex.hex_engine_scratch_alloc(nameBytes.length) : 0;
  if (nameBytes.length > 0) {
    new Uint8Array(ex.memory.buffer, namePtr, nameBytes.length).set(nameBytes);
  }

  const status = ex.hex_engine_decompile_arm64(
    wordsPtr,
    words.length,
    BigInt(base),
    namePtr,
    nameBytes.length,
    flags,
  );
  const tier = ex.hex_engine_decompile_last_tier();
  const textPtr = ex.hex_engine_decompile_get_text_ptr();
  const textLen = ex.hex_engine_decompile_get_text_len();
  const text =
    status === HEX_OK && textPtr && textLen > 0
      ? textDecoder.decode(new Uint8Array(ex.memory.buffer, textPtr, textLen))
      : '';
  return { status, tier, text };
}

test('hex_engine_decompile_last_tier export exists and initializes to NONE (-1)', () => {
  const ex = getHexEngineExports();
  assert.equal(typeof ex.hex_engine_decompile_last_tier, 'function');
  ex.hex_engine_init();
  assert.equal(ex.hex_engine_decompile_last_tier(), TIER.NONE);
});

test('tier telemetry reports unified PASS_IR_PIPELINE (13) across all ARM64 categories after Phase 6b cutover', () => {
  const ex = getHexEngineExports();
  ex.hex_engine_init();

  const cases = [
    {
      label: 'arith_straightline',
      words: [0x0b010000, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'simple_ret',
      words: [0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'memory',
      words: [0xb9400000, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'branch_loop',
      words: [0xf100001f, 0x54000060, 0x91000400, 0x14000002, 0xd1000400, 0xd65f03c0],
      base: 0x100cn,
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'fp_atomic',
      words: [0x1e612800, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'calls',
      words: [0xa9bf7bfd, 0x910003fd, 0x94000010, 0xa8c17bfd, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'frame_bl',
      words: [0xa9bf7bfd, 0x910003fd, 0x90000000, 0x91152000, 0x9400002e, 0xa8c17bfd, 0xd65f03c0],
      base: 0x100000400n,
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'frame_vcall',
      words: [0xa9bf7bfd, 0x910003fd, 0xf9400008, 0x528000e1, 0xf9400108, 0xd63f0100, 0xa8c17bfd, 0xd65f03c0],
      base: 0x4000n,
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'objc',
      words: [0xd10043ff, 0xaa0003e8, 0xb9000fe8, 0xaa0103e8, 0xb9000be8, 0x52800540, 0x910043ff, 0xd65f03c0],
      name: '-[Foo count]',
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'udf_tail',
      words: [0x91000400, 0xd65f03c0, 0x00000000],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'global_thunk',
      words: [0x90000000, 0x91004000, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'ir_pipeline',
      words: [0xb4000060, 0x52800020, 0xd65f03c0, 0x52800040, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'ir_pipeline_swift_abi',
      words: [0xf9400a80, 0xd65f03c0],
      flags: HEX_EMIT_FLAG_JS_PARITY | HEX_EMIT_FLAG_SWIFT_ABI,
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      // sdiv x0, x0, x1; cmp x0, x1; csel x0, x0, x1, eq; ret
      // Explicit NZCV flag definition before csel so IR v2 validator admits clean C.
      // (ARM64 division edge-case semantics such as div-by-zero / signed overflow are verified separately.)
      label: 'mixed_general_ops',
      words: [0x9ac10c00, 0xeb01001f, 0x9a810000, 0xd65f03c0],
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
    {
      label: 'js_parity_noop_on_arm64',
      words: [0x52800640, 0x1100f000, 0xd65f03c0],
      flags: HEX_EMIT_FLAG_JS_PARITY,
      expectedTier: TIER.PASS_IR_PIPELINE,
    },
  ];

  for (const c of cases) {
    const r1 = decompile(ex, c.words, c);
    const r2 = decompile(ex, c.words, c);
    assert.equal(r1.status, HEX_OK, `${c.label}: expected HEX_OK`);
    assert.equal(r1.tier, c.expectedTier, `${c.label}: unexpected tier`);
    assert.equal(r2.status, r1.status, `${c.label}: deterministic status`);
    assert.equal(r2.tier, r1.tier, `${c.label}: deterministic tier`);
    assert.equal(r2.text, r1.text, `${c.label}: deterministic output text`);
  }
});

test('tier telemetry resets to NONE (-1) on invalid input and when IR pipeline is disabled', () => {
  const ex = getHexEngineExports();
  ex.hex_engine_init();

  // First succeed on unified IR pipeline.
  const ok = decompile(ex, [0x0b010000, 0xd65f03c0]);
  assert.equal(ok.status, HEX_OK);
  assert.equal(ok.tier, TIER.PASS_IR_PIPELINE);

  // word_count == 0 -> error and tier reset to NONE.
  const zero = decompile(ex, []);
  assert.notEqual(zero.status, HEX_OK);
  assert.equal(zero.tier, TIER.NONE);

  // Succeed again with JS_PARITY (no-op on ARM64), then verify unsupported svc resets tier to NONE.
  const ok2 = decompile(ex, [0x52800640, 0x1100f000, 0xd65f03c0], { flags: HEX_EMIT_FLAG_JS_PARITY });
  assert.equal(ok2.status, HEX_OK);
  assert.equal(ok2.tier, TIER.PASS_IR_PIPELINE);

  // Recompile stays fail-closed; Display may show SVC as a marked unresolved call.
  const unsup = decompile(ex, [0xd4000001, 0xd65f03c0], { flags: HEX_EMIT_FLAG_RECOMPILE_C });
  assert.notEqual(unsup.status, HEX_OK);
  assert.equal(unsup.tier, TIER.NONE);

  // DISABLE_IR_PIPELINE has no legacy fallback after Phase 6b retirement -> unsupported & NONE.
  const noIr = decompile(ex, [0xb4000060, 0x52800020, 0xd65f03c0, 0x52800040, 0xd65f03c0], {
    flags: HEX_EMIT_FLAG_DISABLE_IR_PIPELINE,
  });
  assert.notEqual(noIr.status, HEX_OK);
  assert.equal(noIr.tier, TIER.NONE);
});

test('tier telemetry fails closed when csel reads NZCV flags with no reaching definition', () => {
  const ex = getHexEngineExports();
  ex.hex_engine_init();

  // sdiv x0, x0, x1; csel x0, x0, x1, eq; ret
  // No flag-setting instruction precedes csel, so the condition has no reaching definition.
  // The fail-closed IR v2 validator must reject this rather than returning broken/undeclared C as HEX_OK.
  const res = decompile(ex, [0x9ac10c00, 0x9a810000, 0xd65f03c0]);
  assert.notEqual(res.status, HEX_OK, 'undefined NZCV flag read must not return HEX_OK');
  assert.equal(res.status, HEX_ERR_UNSUPPORTED, 'undefined NZCV flag read must fail closed with HEX_ERR_UNSUPPORTED');
  assert.equal(res.tier, TIER.NONE, 'rejected decompilation must reset tier telemetry to NONE (-1)');
  assert.equal(res.text, '', 'rejected decompilation must not emit broken C text');
});
