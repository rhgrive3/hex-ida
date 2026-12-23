import test from 'node:test';
import assert from 'node:assert/strict';

import { dropStackProtector, promoteStackSlots } from '../js/decompiler/ida-frame.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import {
  resetAllTelemetry,
  getWasmCallCounts,
  getFallbackCounts,
} from '../js/core/wasm-telemetry.js';

function mkBody(lines, baseIndent = 1) {
  return lines.map((line) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = baseIndent + Math.floor(m[1].length / 2);
    const code = m[2];
    return {
      indent,
      code,
      lits: [],
      cmt: '',
      kind: /^(?:uint8_t\s+__hex_stack_frame|uint64\s+sp\s*=|uint|int|float|double|char|size_t|uintptr_t)\b/.test(code) ? 'decl' : 'stmt',
      blank: code.length === 0,
      removed: false,
    };
  });
}

function normRecs(arr) {
  if (arr == null) return null;
  return arr.map((r) => {
    const o = { indent: r.indent, code: r.code, cmt: r.cmt ?? '', kind: r.kind, blank: !!r.blank, removed: !!r.removed };
    if ('frameSlot' in r) o.frameSlot = r.frameSlot;
    return o;
  });
}

function assertDropParity(lines) {
  const bJs = mkBody(lines);
  const bWasm = mkBody(lines);

  resetAllTelemetry();
  const rJs = dropStackProtector(bJs, { _engine: 'js' });

  resetAllTelemetry();
  const rWasm = dropStackProtector(bWasm, { _engine: 'wasm' });
  const calls = getWasmCallCounts();
  const fallbacks = getFallbackCounts();

  assert.deepEqual(normRecs(rWasm), normRecs(rJs), 'dropStackProtector output mismatch (WASM vs JS)');
  return { rWasm, calls, fallbacks };
}

function assertPromoteParity(lines, bodyIndent = 1) {
  const bJs = mkBody(lines, bodyIndent);
  const bWasm = mkBody(lines, bodyIndent);

  resetAllTelemetry();
  const rJs = promoteStackSlots(bJs, bodyIndent, { _engine: 'js' });

  resetAllTelemetry();
  const rWasm = promoteStackSlots(bWasm, bodyIndent, { _engine: 'wasm' });
  const calls = getWasmCallCounts();
  const fallbacks = getFallbackCounts();

  assert.deepEqual(normRecs(rWasm), normRecs(rJs), 'promoteStackSlots output mismatch (WASM vs JS)');
  assert.deepEqual(normRecs(bWasm), normRecs(bJs), 'promoteStackSlots in-place body mutation mismatch (WASM vs JS)');
  return { rWasm, calls, fallbacks };
}

test('Phase 12 parity: dropStackProtector Patterns A/B/C/D/E and prologue canary drop', () => {
  // Pattern A + prologue canary store
  {
    const { rWasm, calls, fallbacks } = assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 0x28) = x8;',
      'x0 = do_work(x0);',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 0x28);',
      'x9 = x9 - x8;',
      'if (x9 != 0) {',
      '  __stack_chk_fail();',
      '  return 0;',
      '}',
      'return x0;',
    ]);
    assert.ok(rWasm !== null);
    assert.equal(calls.ida_frame_drop_full, 1);
    assert.equal(Object.keys(fallbacks).filter((k) => k.startsWith('ida_frame_')).length, 0);
  }

  // Pattern C (inverted if == 0 { epilogue } __stack_chk_fail())
  {
    const { rWasm, calls } = assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 24) = x8;',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 24);',
      'if ((x9 ^ x8) == 0) {',
      '  x0 = 42;',
      '  return x0;',
      '}',
      '__stack_chk_fail();',
    ]);
    assert.ok(rWasm !== null);
    assert.equal(calls.ida_frame_drop_full, 1);
  }

  // Pattern D (goto L_chk)
  {
    const { rWasm, calls } = assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 16) = x8;',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 16);',
      'if (x9 != x8) goto L_fail;',
      'return 0;',
      'L_fail:',
      '  __stack_chk_fail();',
    ]);
    assert.ok(rWasm !== null);
    assert.equal(calls.ida_frame_drop_full, 1);
  }
});

test('Phase 12 parity: promoteStackSlots scalar slots, x29 fp, local alias, bounded calls, subRegions, typed stack_buf', () => {
  // Isolated scalar slots + x29 frame pointer
  {
    const { rWasm, calls, fallbacks } = assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 48;',
      '*(uint64 *)((uintptr_t)(sp) + 32) = x29;',
      'x29 = sp + 32;',
      '*(uint32_t *)((uintptr_t)(x29) - 4) = (uint32_t)x0;',
      'x8 = *(uint32_t *)((uintptr_t)(x29) - 4);',
      'x29 = *(uint64 *)((uintptr_t)(sp) + 32);',
      'sp = sp + 48;',
      'return (int32_t)x8;',
    ]);
    assert.ok(rWasm !== null);
    assert.equal(calls.ida_frame_promote_full, 1);
    assert.equal(Object.keys(fallbacks).filter((k) => k.startsWith('ida_frame_')).length, 0);
  }

  // Sub-region split: bounded setsockopt int + byte-oriented bind buffer
  {
    const { rWasm, calls } = assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 32;',
      '*(uint32_t *)((uintptr_t)(sp) + 4) = 1;',
      'x0 = sp + 4;',
      'x4 = 4;',
      'x3 = x0;',
      'x0 = setsockopt(x5, 1, 2, x3, x4);',
      'x0 = sp + 16;',
      'x2 = 16;',
      'x1 = 0;',
      'x0 = (uint64)(uintptr_t)memset((void *)(uintptr_t)x0, (int)x1, (size_t)x2);',
      '*(uint16_t *)((uintptr_t)(sp) + 16) = 2;',
      'x0 = bind(x5, sp + 16, 16);',
      'sp = sp + 32;',
      'return (int32_t)x0;',
    ]);
    assert.ok(rWasm !== null);
    assert.equal(calls.ida_frame_promote_full, 1);
  }

  // Typed stack_buf + dynamic scaled indexing + two-step pre-shifted alias
  {
    const { rWasm, calls } = assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 32;',
      '*(uint32_t *)(uintptr_t)sp = 10;',
      '*(uint32_t *)((uintptr_t)(sp) + 4) = 20;',
      'x2 = x1 << 2;',
      'x3 = sp;',
      'x0 = *(uint32_t *)((uintptr_t)(x3) + x2);',
      'sp = sp + 32;',
      'return (int32_t)x0;',
    ]);
    assert.ok(rWasm !== null);
    assert.equal(calls.ida_frame_promote_full, 1);
  }

  // Bail case: zero mutations
  {
    const { rWasm, calls } = assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 32;',
      'x0 = sp + 8;',
      'x1 = x0 - 4;',
      '*(uint32_t *)(uintptr_t)x1 = 1;',
      'sp = sp + 32;',
      'return 0;',
    ]);
    assert.equal(rWasm, null);
    assert.equal(calls.ida_frame_promote_full, 1);
  }

  // Blank/removed record identifier collision avoidance (`used` scan)
  {
    const lines = [
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 16;',
      '*(uint32_t *)((uintptr_t)(sp) + 4) = 7;',
      'x0 = *(uint32_t *)((uintptr_t)(sp) + 4);',
      'sp = sp + 16;',
      'return (int32_t)x0;',
    ];
    const bJs = mkBody(lines, 1);
    const bWasm = mkBody(lines, 1);
    // Inject a removed record containing `local_frame_4`
    bJs.push({ indent: 1, code: 'local_frame_4 = 0;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: true });
    bWasm.push({ indent: 1, code: 'local_frame_4 = 0;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: true });
    const rJs = promoteStackSlots(bJs, 1, { _engine: 'js' });
    const rWasm = promoteStackSlots(bWasm, 1, { _engine: 'wasm' });
    assert.deepEqual(normRecs(rWasm), normRecs(rJs));
    assert.ok(rWasm.some((r) => r.code.includes('local_frame_4_')));
  }
});

test('Phase 12 parity: end-to-end idaStyleText WASM vs JS exact match with telemetry', () => {
  const sample = [
    'int64_t demo_fn(uint64_t x0, uint64_t x1) {',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    sp = sp - 48;',
    '    *(uint64 *)((uintptr_t)(sp) + 40) = x8;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;',
    '    x9 = *(uint32_t *)((uintptr_t)(sp) + 12);',
    '    x0 = x9 + x1;',
    '    x9 = *(uint64 *)((uintptr_t)(sp) + 40);',
    '    if ((x9 ^ x8) != 0) {',
    '      __stack_chk_fail();',
    '    }',
    '    sp = sp + 48;',
    '    return (int64_t)x0;',
    '}',
  ].join('\n');

  const jsOut = idaStyleText(sample, { _engine: 'js' });
  resetAllTelemetry();
  const wasmOut = idaStyleText(sample, { _engine: 'wasm' });
  const c = getWasmCallCounts();
  const f = getFallbackCounts();

  assert.deepEqual(wasmOut, jsOut);
  assert.ok(((c.ida_frame_drop_full || 0) + (c.ida_style_full || 0)) >= 1, `expected ida_frame_drop_full >= 1, got ${JSON.stringify(c)}`);
  assert.ok(((c.ida_frame_promote_full || 0) + (c.ida_style_full || 0)) >= 1, `expected ida_frame_promote_full >= 1, got ${JSON.stringify(c)}`);
  for (const [k, v] of Object.entries(f)) {
    if (k.startsWith('ida_frame_') && v > 0) {
      assert.fail(`Unexpected Phase 12 fallback: ${k}=${v}`);
    }
  }
});

test('Phase 12 parity Round 2 regressions: Patterns B/D/E, return __stack_chk_fail, multi-stmt dead, live reg, Wave 4-7', () => {
  // Pattern B (braceless if) + return (int)__stack_chk_fail()
  {
    const { rWasm } = assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 0x20) = x8;',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 0x20);',
      'if (x9 != x8)',
      '  return (int)__stack_chk_fail((void)0);',
      'return 0;',
    ]);
    assert.ok(rWasm !== null);
  }

  // Pattern D: 2-line if/goto + if (v == 0) return before L_chk + multi-stmt after chk fail (must NOT drop side_effect)
  {
    assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 16) = x8;',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 16);',
      'if (x9 != x8)',
      '  goto L_chk;',
      'return 1;',
      'L_chk:',
      '  __stack_chk_fail();',
      '  return 0; side_effect();',
    ]);
    assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 16) = x8;',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 16);',
      'if (x9 == x8)',
      '  return 1;',
      'L_chk2:',
      '  __stack_chk_fail();',
    ]);
  }

  // Pattern E (if/else branch tail fallthrough to __stack_chk_fail)
  {
    const { rWasm } = assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 24) = x8;',
      'if (x0 != 0) {',
      '  x9 = *(uint64 *)((uintptr_t)(sp) + 24);',
      '  if (x9 == x8) {',
      '    return 1;',
      '  }',
      '} else {',
      '  x9 = *(uint64 *)((uintptr_t)(sp) + 24);',
      '  if (x9 == x8)',
      '    return 2;',
      '}',
      '__stack_chk_fail();',
    ]);
    assert.ok(rWasm !== null);
  }

  // Negative case: live canary register after check must keep load
  {
    assertDropParity([
      '*(uint64 *)((uintptr_t)(sp) + 24) = x8;',
      'x9 = *(uint64 *)((uintptr_t)(sp) + 24);',
      'if (x9 != 0) {',
      '  __stack_chk_fail();',
      '}',
      'return x9;',
    ]);
  }

  // sp &= -16 must bail cleanly (0 mutations)
  {
    const { rWasm } = assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 32;',
      'sp &= -16;',
      '*(uint32_t *)((uintptr_t)(sp) + 4) = 1;',
      'sp = sp + 32;',
      'return 0;',
    ]);
    assert.equal(rWasm, null);
  }

  // &*(uint32_t *)((uintptr_t)(sp) + (i << 2) + 4) + unscaled dynamic deref
  {
    assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 32;',
      '*(uint32_t *)(uintptr_t)sp = 1;',
      '*(uint32_t *)((uintptr_t)(sp) + 4) = 2;',
      'x0 = *(uint32_t *)((uintptr_t)(sp) + (x1 << 2) + 1);',
      'sp = sp + 32;',
      'return (int32_t)x0;',
    ]);
  }

  // Unaligned base padding (sp + 31 -> uint32_t stack_buf[9])
  {
    assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 64;',
      '*(uint8_t *)((uintptr_t)(sp) + 31) = 65;',
      '*(uint32_t *)((uintptr_t)(sp) + 32) = 5;',
      '*(uint32_t *)((uintptr_t)(sp) + 36) = 6;',
      '*(uint32_t *)((uintptr_t)(sp) + 40) = 7;',
      'x0 = sp + 31;',
      'use_ptr(x0);',
      'sp = sp + 64;',
      'return 0;',
    ]);
  }

  // Byte-oriented fread/stat/gettimeofday parity
  {
    assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 48;',
      '*(uint32_t *)((uintptr_t)(sp) + 32) = 9;',
      'x0 = sp + 8;',
      'x1 = fread(x0, 4, 4, x5);',
      'x0 = *(uint32_t *)((uintptr_t)(sp) + 32);',
      'sp = sp + 48;',
      'return (int32_t)x0;',
    ]);
  }

  // Unified 4/8-byte scoring (64-bit dominant with 4-mod-8 dword)
  {
    assertPromoteParity([
      'uint8_t __hex_stack_frame[4096] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'sp = sp - 48;',
      '*(uint64 *)(uintptr_t)sp = x0;',
      '*(uint64 *)((uintptr_t)(sp) + 8) = x1;',
      '*(uint64 *)((uintptr_t)(sp) + 16) = x2;',
      '*(uint32_t *)((uintptr_t)(sp) + 44) = 7;',
      'use_buf(sp);',
      'sp = sp + 48;',
      'return 0;',
    ]);
  }
});

test('REG-FRAME-VALUE-OFFSET: a constant after a load acts on the value, never on the frame address', () => {
  const slot = '*(uint32_t *)(uintptr_t)(sp - 52)';
  for (const delta of ['+ 1', '- 4']) {
    const { rWasm, calls } = assertPromoteParity([
      'uint8_t __hex_stack_frame[65536] = {0};',
      'uint64 sp = (uintptr_t)(__hex_stack_frame + 4096);',
      slot + ' = 0;',
      slot + ' = ' + slot + ' ' + delta + ';',
      'return *(uint32_t *)(uintptr_t)((sp - 64) + 12);',
    ]);
    assert.ok(rWasm);
    const code = rWasm.filter(r => !r.removed).map(r => r.code).join('\n');
    assert.match(code, /^(\w+(?:\[0\])?) = \1 [+-] [14];$/m, code);
    assert.ok(code.includes(' ' + delta + ';'), code);
    assert.ok(calls.ida_frame_promote_full);
  }
});
