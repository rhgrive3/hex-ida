import test from 'node:test';
import assert from 'node:assert/strict';

import { promoteStackSlotsWasm } from '../js/decompiler/ida-frame-wasm-bridge.js';
import { promoteStackSlots } from '../js/decompiler/ida-frame.js';

function makeRecs(lines) {
  return lines.map((line) => {
    const cmtIdx = line.indexOf('//');
    const rawCode = cmtIdx >= 0 ? line.slice(0, cmtIdx) : line;
    const cmt = cmtIdx >= 0 ? line.slice(cmtIdx).trim() : '';
    const trimmed = rawCode.trim();
    const indent = Math.floor(/^ */.exec(line)[0].length / 4);
    const kind = /^(?:uint|int|float|double|unsigned)\w*\s+\w+/.test(trimmed) ? 'decl' : 'stmt';
    return { code: trimmed, indent, kind, blank: !trimmed, removed: false, lits: [], cmt };
  });
}

// REG-FRAME-ALIASES: HexFrameInRec carries code and declaration flags,
// but no // x29 metadata. Check the original renamed records in manual JS
// and compare every promoted line with WASM before register renaming.
function checkRenamedFrame(body, fp, lr) {
  const names = new Map([['stack_ptr', 'sp'], [fp, 'x29'], [lr, 'x30']]);
  const physical = code => code.replace(/\b\w+\b/g, name => names.get(name) ?? name);
  const raw = makeRecs(body.map(r => '    '.repeat(r.indent) + physical(r.code)));
  const native = promoteStackSlotsWasm(structuredClone(raw), 1);
  assert.ok(native, 'WASM must promote the physical frame');
  assert.deepEqual(promoteStackSlots(raw, 1), native);
  assert.equal(promoteStackSlotsWasm(body, 1), null, 'do not guess renamed frame pointers without metadata');
  const renamed = promoteStackSlots(body, 1, { _engine: 'js' });
  assert.ok(renamed);
  assert.deepEqual(renamed.map(r => physical(r.code)), native.map(r => r.code));
  return renamed;
}

test('promotes __hex_state switch when case 0u carries tokenized comment placeholder (__hexlit0__)', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x29 = 0;',
    '    uint64 x30 = 0;',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u: __hexlit0__',
    '            sp = sp - 48;',
    '            *(uint64 *)(uintptr_t)sp = x29;',
    '            *(uint64 *)((uintptr_t)(sp) + 8) = x30;',
    '            x29 = sp;',
    '            *(uint32_t *)((uintptr_t)(sp) + 28) = (uint32_t)x0;',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u: __hexlit1__',
    '            x0 = *(uint32_t *)((uintptr_t)(sp) + 28);',
    '            x29 = *(uint64 *)(uintptr_t)sp;',
    '            x30 = *(uint64 *)((uintptr_t)(sp) + 8);',
    '            sp = sp + 48;',
    '            return (int32_t)x0;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote __hex_state switch with tokenized case 0u comment');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /local_frame_/);
});

test('promotes Allman-style switch (__hex_state) without same-line opening brace', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu)',
    '    {',
    '        switch (__hex_state)',
    '        {',
    '        case 0u: __hexlit0__',
    '            sp -= 32;',
    '            *(uint32_t *)((uintptr_t)sp + 12) = (uint32_t)x0;',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u: __hexlit1__',
    '            x0 = *(uint32_t *)((uintptr_t)sp + 12);',
    '            sp += 32;',
    '            return (int32_t)x0;',
    '        }',
    '    }',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote Allman-style switch(__hex_state) with compound sp -= / += adjustments');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /local_frame_/);
});

test('still bails on re-entrant case 0u with tokenized comment placeholder', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u: __hexlit0__',
    '            sp = sp - 32;',
    '            *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u: __hexlit1__',
    '            __hex_state = 0u;',
    '            break;',
    '        }',
    '    }',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 're-entrant case 0u must still bail');
});

test('promotes compound sp -= / += adjustments and paren-free ((uintptr_t)sp + C) dereferences', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 v2 = 0; // x29',
    '    uint64 v3 = 0; // x30',
    '    sp -= 0x70;',
    '    *(uint64 *)((uintptr_t)sp + 96) = v2;',
    '    *(uint64 *)((uintptr_t)sp + 0x68) = v3;',
    '    v2 = sp + 96;',
    '    *(uint32_t *)((uintptr_t)v2 - 20) = (uint32_t)5;',
    '    *(uint32_t *)((uintptr_t)sp + 44) = (uint32_t)7;',
    '    v1 = *(uint32_t *)((uintptr_t)v2 - 20) + *(uint32_t *)((uintptr_t)sp + 44);',
    '    sp += 0x70;',
    '    return v1;',
  ]);
  const res = checkRenamedFrame(body, 'v2', 'v3');
  assert.ok(res, 'should promote compound sp adjustments and renamed x29 frame pointer');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b|stack_buf/);
  assert.match(code, /local_frame_/);
});

test('promotes renamed stack_ptr and clean-view (stack_ptr + C) / (v2 - C) dereferences', () => {
  const body = makeRecs([
    '    uint64 v6 = 0, v8 = 0; // x9, x29',
    '    unsigned int v9 = 0; // w30',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 stack_ptr = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    stack_ptr -= 64;',
    '    *(uint64 *)(stack_ptr + 48) = v8;',
    '    *(uint64 *)(stack_ptr + 56) = v9;',
    '    v8 = stack_ptr + 48;',
    '    *(uint32_t *)(v8 - 8) = v1;',
    '    *(uint32_t *)(stack_ptr + 20) = 42;',
    '    v6 = *(uint32_t *)(v8 - 8) + *(uint32_t *)(stack_ptr + 20);',
    '    stack_ptr += 64;',
    '    return v6;',
  ]);
  const res = checkRenamedFrame(body, 'v8', 'v9');
  assert.ok(res, 'should promote renamed stack_ptr with multi-decl // x29 frame pointer');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bstack_ptr\b|stack_buf/);
  assert.match(code, /local_frame_/);
});

test('promotes scalar slots around bounded memcpy buffer with compound sp -= and paren-free derefs', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 v3 = 0; // x29',
    '    uint64 v4 = 0; // x30',
    '    sp -= 80;',
    '    *(uint64 *)((uintptr_t)sp + 64) = v3;',
    '    *(uint64 *)((uintptr_t)sp + 72) = v4;',
    '    v3 = sp + 64;',
    '    *(uint32_t *)((uintptr_t)v3 - 8) = v1;',
    '    v1 = (uint64)(uintptr_t)memcpy((void *)(uintptr_t)(sp + 8), (const void *)(uintptr_t)&global_2B18, 48);',
    '    *(uint32_t *)((uintptr_t)sp + 4) = 0;',
    '    v2 = *(uint32_t *)((uintptr_t)((sp + 8) + ((uint64_t)*(int32_t *)((uintptr_t)sp + 4) << 4)));',
    '    *(uint32_t *)((uintptr_t)v3 - 4) = v2 + *(uint32_t *)((uintptr_t)v3 - 8);',
    '    return *(uint32_t *)((uintptr_t)v3 - 4);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote scalar slots and stack_buf without __hex_stack_frame');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /stack_buf/);
  assert.match(code, /local_frame_/);
});

test('still bails on dynamic compound stack pointer adjustment (alloca / VLA)', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 stack_ptr = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    stack_ptr -= 32;',
    '    stack_ptr -= v1;',
    '    *(uint32_t *)(stack_ptr + 8) = 1;',
    '    return *(uint32_t *)(stack_ptr + 8);',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 'dynamic stack_ptr -= v1 must still bail');
});

test('recognizes renamed frame pointer declarations when rec.kind is stmt (string-line idaStyleLines input)', () => {
  const body = makeRecs([
    '    uint64 v2 = 0; // x29',
    '    unsigned int v3 = 0; // w30',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 stack_ptr = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    stack_ptr -= 0x70;',
    '    *(uint64 *)(stack_ptr + 96) = v2;',
    '    *(uint64 *)(stack_ptr + 0x68) = v3;',
    '    v2 = stack_ptr + 96;',
    '    *(uint32_t *)(v2 - 20) = 5;',
    '    *(uint32_t *)(stack_ptr + 44) = 7;',
    '    v1 = *(uint32_t *)(v2 - 20) + *(uint32_t *)(stack_ptr + 44);',
    '    return v1;',
  ]).map((r) => ({ ...r, kind: 'stmt' }));
  const res = checkRenamedFrame(body, 'v2', 'v3');
  assert.ok(res, 'should recognize string-line declarations with kind=stmt');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bstack_ptr\b|stack_buf/);
  assert.match(code, /local_frame_/);
});

test('promotes void function with two-stage epilogue and FP callee-saved reloads without explicit return', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x19 = 0;',
    '    uint64 x29 = 0;',
    '    uint64 x30 = 0;',
    '    double d8 = 0.0;',
    '    sp = sp - 64;',
    '    *(uint64 *)(uintptr_t)sp = x29;',
    '    *(uint64 *)((uintptr_t)(sp) + 8) = x30;',
    '    *(uint64 *)((uintptr_t)(sp) + 16) = x19;',
    '    *(double *)((uintptr_t)(sp) + 24) = d8;',
    '    sp = sp - 0x200;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 42;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 0x200;',
    '    d8 = *(double *)((uintptr_t)(sp) + 24);',
    '    x19 = *(uint64 *)((uintptr_t)(sp) + 16);',
    '    x29 = *(uint64 *)(uintptr_t)sp;',
    '    x30 = *(uint64 *)((uintptr_t)(sp) + 8);',
    '    sp = sp + 64;',
    '    (void)(x0);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote void function with two-stage epilogue and FP reloads');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /local_frame_/);
});

test('promotes no-op sp save/restore across loop and emits _Alignas(16) for bitwise stack pointer OR', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x10 = 0;',
    '    uint64 x29 = 0;',
    '    sp = sp - 32;',
    '    *(uint64 *)(uintptr_t)sp = x29;',
    '    sp = sp - 0x100;',
    '    x0 = sp;',
    '    x10 = sp;',
    '    x10 = x10 | 4;',
    '    do {',
    '        *(uint32_t *)((uintptr_t)(x10) - 4) = (uint32_t)x8;',
    '        x10 = x10 + 8;',
    '        x8 = x8 + 4;',
    '    } while (x8 != 16);',
    '    x1 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '    sp = x0;',
    '    sp = sp + 0x100;',
    '    x29 = *(uint64 *)(uintptr_t)sp;',
    '    sp = sp + 32;',
    '    (void)(x1);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote no-op sp save/restore with bitwise | 4 pointer op');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /_Alignas\(16\)\s+uint8_t\s+stack_buf\[\d+\]\s*=\s*\{0\};/);
});

test('promotes shrink-wrapped goto function with epilogue sp = x29 frame-pointer restore', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x0 = arg0;',
    '    uint64 x29 = 0;',
    '    uint64 x30 = 0;',
    '    if (x0 == 0) {',
    '        return 0;',
    '    }',
    '    sp = sp - 32;',
    '    *(uint64 *)(uintptr_t)sp = x29;',
    '    *(uint64 *)((uintptr_t)(sp) + 8) = x30;',
    '    x29 = sp;',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;',
    '    if (x0 > 10) goto L_done;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = 10;',
    'L_done:',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 12);',
    '    sp = x29;',
    '    x29 = *(uint64 *)(uintptr_t)sp;',
    '    x30 = *(uint64 *)((uintptr_t)(sp) + 8);',
    '    sp = sp + 32;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote shrink-wrapped goto function with epilogue sp = x29');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /local_frame_/);
});

test('promotes escape-only leaf stack buffer without direct constant-offset accesses', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    sp = sp - 64;',
    '    x9 = sp;',
    '    do {',
    '        *(uint32_t *)((uintptr_t)(x9) + x8) = (uint32_t)x8;',
    '        x8 = x8 + 4;',
    '    } while (x8 != 64);',
    '    sp = sp + 64;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote escape-only leaf stack buffer');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bsp\b/);
  assert.match(code, /stack_buf/);
});

test('still bails on genuine dynamic VLA/alloca with sp = x8 followed by sp = x29', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x0 = arg0;',
    '    uint64 x8 = 0;',
    '    uint64 x29 = 0;',
    '    sp = sp - 16;',
    '    *(uint64 *)(uintptr_t)sp = x29;',
    '    x29 = sp;',
    '    x8 = sp;',
    '    x8 = x8 - x0;',
    '    sp = x8;',
    '    *(uint32_t *)(uintptr_t)x8 = 1;',
    '    sp = x29;',
    '    x29 = *(uint64 *)(uintptr_t)sp;',
    '    sp = sp + 16;',
    '    return 1;',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 'genuine dynamic VLA/alloca must still bail');
});
