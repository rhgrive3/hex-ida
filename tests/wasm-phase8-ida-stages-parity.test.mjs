import test from 'node:test';
import assert from 'node:assert/strict';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { getWasmCallCount, getFallbackCount, resetAllTelemetry } from '../js/core/hex-engine-bridge.js';
import {
  frameSlotRefMatchesWasm,
  frameClassifyLineWasm,
  ptrScanSpansWasm,
  namesScanHexFlagsWasm,
  namesIsSafePtrHexWasm,
} from '../js/decompiler/ida-stages-wasm-bridge.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';

function withEngineMode(mode, fn) {
  const prev = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

function runBoth(fn) {
  const jsRes = withEngineMode('js', () => {
    resetAllTelemetry();
    return fn();
  });
  let calls = {};
  let fallbacks = 0;
  const wasmRes = withEngineMode('wasm', () => {
    resetAllTelemetry();
    const r = fn();
    calls = {
      ida_webs: getWasmCallCount('ida_webs') + getWasmCallCount('ida_webs_full') + getWasmCallCount('ida_style_full'),
      ida_frame: getWasmCallCount('ida_frame') + getWasmCallCount('ida_frame_drop_full') + getWasmCallCount('ida_frame_promote_full') + getWasmCallCount('ida_style_full'),
      ida_pointers: getWasmCallCount('ida_pointers') + getWasmCallCount('ida_pointers_full') + getWasmCallCount('ida_style_full'),
      ida_names: getWasmCallCount('ida_names'),
    };
    fallbacks = getFallbackCount('ida_webs') + getFallbackCount('ida_frame')
      + getFallbackCount('ida_pointers') + getFallbackCount('ida_names');
    return r;
  });
  return { jsRes, wasmRes, calls, fallbacks };
}

test('Phase 8 WASM exports are present on hex_engine.wasm', () => {
  const ex = getHexEngineExports();
  assert.ok(ex);
  for (const name of [
    'hex_webs_run_rd',
    'hex_webs_run_liveness_adj',
    'hex_frame_classify_line',
    'hex_frame_slot_ref_matches',
    'hex_ptr_scan_spans',
    'hex_names_scan_hex_flags',
    'hex_names_is_safe_ptr_hex',
  ]) {
    assert.equal(typeof ex[name], 'function', `missing export ${name}`);
  }
});

test('Phase 8 parity: ida-names scanHexFlags & isSafePointerHexContext', () => {
  withEngineMode('wasm', () => {
    assert.equal(namesScanHexFlagsWasm('x = 123;'), 0);
    assert.equal(namesScanHexFlagsWasm('x = 0x41;'), 1 | 2);
    assert.equal(namesScanHexFlagsWasm('x = 0x7F;'), 1); // 0x7F is NOT printable
    assert.equal(namesScanHexFlagsWasm('x = 0x80000000;'), 1 | 4 | 8);
    assert.equal(namesScanHexFlagsWasm('x = 0x4142434445464748;'), 1 | 4 | 16);
    assert.equal(namesScanHexFlagsWasm('x = 0x7FFFFFFFFFFFFFFF;'), 1 | 4 | 8 | 16);
    assert.equal(namesScanHexFlagsWasm('sub_0x41();'), 0);

    const line = 'x = 0x10002000;';
    assert.equal(namesIsSafePtrHexWasm(line, 4, 14), true);
    const arith = 'x += 0x10002000;';
    assert.equal(namesIsSafePtrHexWasm(arith, 5, 15), false);
    const ret = 'return 0x10002000;';
    assert.equal(namesIsSafePtrHexWasm(ret, 7, 17), true);
    const cmp = 'if (p == 0x10002000)';
    assert.equal(namesIsSafePtrHexWasm(cmp, 9, 19), true);
  });
});

test('Phase 8 parity: ida-pointers ptrScanSpansWasm', () => {
  withEngineMode('wasm', () => {
    const code = 'v1 = *(uint32_t *)((uintptr_t)p + 4) + *(const char *)q;';
    const spans = ptrScanSpansWasm(code, (t) => t);
    assert.equal(spans.length, 2);
    assert.equal(spans[0].kind, 'deref');
    assert.equal(spans[0].rawType, 'uint32_t');
    assert.equal(spans[0].operand, '((uintptr_t)p + 4)');
    assert.equal(spans[0].parenthesized, true);
    assert.equal(spans[1].kind, 'deref');
    assert.equal(spans[1].rawType, 'const char');
    assert.equal(spans[1].isConst, true);
    assert.equal(spans[1].operand, 'q');
    // foo(int *) must NOT match as a cast
    assert.equal(ptrScanSpansWasm('foo(int *)x;', (t) => t).length, 0);
  });
});

test('Phase 8 parity: ida-frame slotRefMatches & classifyLine', () => {
  withEngineMode('wasm', () => {
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(sp) + 0x18);', 'sp', 24), true);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(sp) + 24);', 'sp', 24), true);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)(uintptr_t)sp;', 'sp', 0), true);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(x29) + 16);', 'sp', 16), false);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(x29) + 16);', 'x29', 16), true);
    assert.ok((frameClassifyLineWasm('sp = sp - 32;') & (1 << 3)) !== 0);
    assert.ok((frameClassifyLineWasm('if (x0 == 0) {') & (1 << 4)) !== 0);
  });
});

test('Phase 8 end-to-end idaStyleText parity hits webs, pointers, names, frame with 0 diffs', () => {
  const fn = [
    'uint64 sub_8000(uint64 a1, uint64 a2) {',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    sp = sp - 32;',
    '    *(uint64 *)((uintptr_t)(sp) + 16) = a1;',
    '    x8 = *(uint32_t *)((uintptr_t)a2 + 4);',
    '    x9 = x8 + 0x41;',
    '    x8 = *(uint64 *)((uintptr_t)(sp) + 16);',
    '    x8 = x8 + x9;',
    '    sp = sp + 32;',
    '    return x8;',
    '}',
  ].join('\n');
  const r = runBoth(() => idaStyleText(fn));
  assert.deepEqual(r.wasmRes, r.jsRes);
  assert.ok((r.calls.ida_webs || 0) + (r.calls.ida_style_full || 0) >= 1, `expected ida_webs or ida_style_full >= 1, got ${JSON.stringify(r.calls)}`);
  assert.ok(r.calls.ida_pointers >= 1, `expected ida_pointers >= 1, got ${JSON.stringify(r.calls)}`);
  assert.ok(r.calls.ida_names >= 1, `expected ida_names >= 1, got ${JSON.stringify(r.calls)}`);
  assert.equal(r.fallbacks, 0);
});

test('Phase 8 cross-review regressions: quoted parens, strict slotRefRe, and literal overflow', () => {
  withEngineMode('wasm', () => {
    // Lane 3: match_paren must ignore parentheses inside string/char literals
    const quoted = 'v1 = (const char *)(foo(")") + 1);';
    const spans = ptrScanSpansWasm(quoted, (t) => t);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].kind, 'cast');
    assert.equal(spans[0].operand, '(foo(")") + 1)');

    // Lane 2: strict slotRefRe parity
    // Branch 2 rejects trailing + or -
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)sp + 8);', 'sp', 0), false);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)sp - 8);', 'sp', 0), false);
    // Branch 1 requires closing paren and exact ((uintptr_t)(BASE) + LIT)
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(sp) + 0x18 + 4);', 'sp', 24), false);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)(uintptr_t)(sp);', 'sp', 0), false);
    // Negative 64-bit wraparound offset in [2^64-65536, 2^64-1] matches negative offset
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(x29) + 0xFFFFFFFFFFFFFFF0ULL);', 'x29', -16), true);
    // Mid-range 64-bit literal [2^63, 2^64-65536) and >64-bit overflow must NOT falsely match
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(sp) + 0x8000000000000000);', 'sp', 0), false);
    assert.equal(frameSlotRefMatchesWasm('x8 = *(uint64 *)((uintptr_t)(sp) + 0x10000000000000000);', 'sp', 0), false);
  });
});
