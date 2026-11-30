import test from 'node:test';
import assert from 'node:assert/strict';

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
  const res = promoteStackSlots(body, 1);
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
  const res = promoteStackSlots(body, 1);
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
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should recognize string-line declarations with kind=stmt');
  const code = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(code, /__hex_stack_frame|\bstack_ptr\b|stack_buf/);
  assert.match(code, /local_frame_/);
});
