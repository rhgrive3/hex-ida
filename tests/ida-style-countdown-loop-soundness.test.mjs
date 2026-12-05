import test from 'node:test';
import assert from 'node:assert/strict';
import { idaStyleText } from '../js/decompiler/ida-style.js';

test('preserves do-while on uint32_t UINT32_MAX wraparound v = x + 1', () => {
  const input = [
    'typedef __UINT32_TYPE__ uint32_t;',
    'int f(uint32_t x)',
    '{',
    '    uint32_t v;',
    '    if (x < 1) return 0;',
    '    v = x + 1;',
    '    do {',
    '        x = x + 1;',
    '        v -= 1;',
    '    } while (v >= 1);',
    '    return (int)x;',
    '}',
  ].join('\n');

  const { code } = idaStyleText(input);
  assert.match(code, /\bdo\b/);
  assert.doesNotMatch(code, /\bfor\s*\(/);
});

test('preserves do-while on signed/unsigned mismatch between guard and counter', () => {
  const input = [
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'uint32_t f_mismatch(uint32_t x)',
    '{',
    '    int32_t v;',
    '    if (x < 1) return 0;',
    '    v = (int32_t)x;',
    '    do {',
    '        x = x + 1;',
    '        v -= 1;',
    '    } while ((int32_t)v >= 1);',
    '    return x;',
    '}',
  ].join('\n');

  const { code } = idaStyleText(input);
  assert.match(code, /\bdo\b/);
  assert.doesNotMatch(code, /\bfor\s*\(/);
});

test('preserves do-while when loop counter address &v is taken in function', () => {
  const input = [
    'typedef __INT32_TYPE__ int32_t;',
    'void bump(int32_t *p);',
    'int f_alias(int32_t x)',
    '{',
    '    int32_t v;',
    '    if (x < 1) return 0;',
    '    v = x;',
    '    do {',
    '        bump(&v);',
    '        v -= 1;',
    '    } while (v >= 1);',
    '    return 1;',
    '}',
  ].join('\n');

  const { code } = idaStyleText(input);
  assert.match(code, /\bdo\b/);
  assert.doesNotMatch(code, /\bfor\s*\(/);
});

test('preserves do-while when guard has side-effecting function call', () => {
  const input = [
    'typedef __INT32_TYPE__ int32_t;',
    'int32_t foo(void);',
    'int f_side_effect(int32_t x)',
    '{',
    '    int32_t v;',
    '    if (foo() > 0) return 0;',
    '    v = x;',
    '    do {',
    '        x += 1;',
    '        v -= 1;',
    '    } while (v >= 1);',
    '    return x;',
    '}',
  ].join('\n');

  const { code } = idaStyleText(input);
  assert.match(code, /\bdo\b/);
  assert.doesNotMatch(code, /\bfor\s*\(/);
});

test('structures clean provable countdown loop without wraparound', () => {
  const input = [
    'typedef __UINT32_TYPE__ uint32_t;',
    'uint32_t f_clean(uint32_t x)',
    '{',
    '    uint32_t acc = 0;',
    '    uint32_t v;',
    '    if (x < 1) return 0;',
    '    v = x;',
    '    do {',
    '        acc += v;',
    '        v -= 1;',
    '    } while (v >= 1);',
    '    return acc;',
    '}',
  ].join('\n');

  const { code } = idaStyleText(input);
  assert.match(code, /for\s*\(\s*v = x;\s*v >= 1;\s*v -= 1\s*\)/);
  assert.doesNotMatch(code, /\bdo\b/);
});


test('preserves unsigned countdown compared with a negative literal', () => {
  const input = [
    'typedef __UINT32_TYPE__ uint32_t;',
    'uint32_t f(uint32_t x)',
    '{',
    '    uint32_t v;',
    '    uint32_t acc = 0;',
    '    if (x < 1) return 0;',
    '    v = x;',
    '    do {',
    '        acc += v;',
    '        v -= 1;',
    '    } while (v > -1);',
    '    return acc;',
    '}',
  ].join('\n');
  const { code } = idaStyleText(input);
  assert.match(code, /\bdo\b/);
  assert.doesNotMatch(code, /\bfor\s*\(/);
});
