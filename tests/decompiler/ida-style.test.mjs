import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { idaStyleLines, idaStyleText, liftReexecutableLines, liftReexecutableText } from '../../js/decompiler/ida-style.js';
import { formatCleanViewLines } from '../../js/decompiler/clean-view.js';
import { rewritePointers } from '../../js/decompiler/ida-pointers.js';
import { idaStyleCoreWasm } from '../../js/decompiler/ida-style-wasm-bridge.js';

const body = (text) => idaStyleText(text).code;

const FIND = `#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC optimize("no-strict-aliasing")
#endif
#include <stdbool.h>
/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */
typedef __UINT64_TYPE__ uint64;
typedef __UINT32_TYPE__ uint32_t;
typedef __UINTPTR_TYPE__ uintptr_t;
uint64 find(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x8 = 0;
    if (x0 == 0) return x0;
    do {
        x8 = *(uint32_t *)(uintptr_t)x0;
        if ((uint32_t)x8 == (uint32_t)x1) return x0;
        x0 = *(uint64 *)((uintptr_t)(x0) + 8);
    } while (x0 != 0);
    return x0;
}`;

test('IDA style hides the compile prelude and reads like Hex-Rays', () => {
  assert.equal(body(FIND), `_DWORD *find(_DWORD *a1, unsigned int a2)
{
    if ( a1 == 0 )
        return a1;
    do
    {
        if ( *a1 == a2 )
            return a1;
        a1 = (_DWORD *)*((_QWORD *)a1 + 1);
    }
    while ( a1 != 0 );
    return a1;
}`);
});

test('IDA style keeps line metadata and the decompiler line kind for provenance', () => {
  const lines = FIND.split('\n').map((text, i) => ({
    kind: /^uint64 find/.test(text) ? 'sig' : /^#|typedef|\/\*/.test(text) ? 'decl' : /^\s*(if|do|\}|\{)/.test(text) ? 'ctrl' : 'stmt',
    indent: Math.floor(/^ */.exec(text)[0].length / 4),
    text: text.trim(),
    row: i,
    _origIdx: i,
  }));
  const { lines: out, applied } = idaStyleLines(lines);
  assert.equal(applied, true);
  const load = out.find((l) => l.text === 'a1 = (_DWORD *)*((_QWORD *)a1 + 1);');
  assert.ok(load, 'load line survives');
  assert.equal(load._origIdx, 17);
  assert.equal(load.kind, 'stmt');
  const ret = out.find((l) => l.text === 'return a1;' && l.indent === 2);
  assert.equal(ret.kind, 'ctrl', 'split one-liner keeps the source line kind');
  assert.equal(ret._origIdx, 13);
});

test('B248 display keeps the assignment width for out-of-range integer literals', () => {
  const render = (type, literal, use) => idaStyleText([
    'int64_t row(uint32_t a1)', '{', '    ' + type + ' v1;',
    '    v1 = ' + literal + ';', '    return ' + use + ';', '}',
  ].join('\n'), { _engine: 'js', ptrArrayPass: false }).code;
  for (const [type, name, outside, inside] of [
    ['uint8_t', 'unsigned __int8', ['256', '-1', '0x100', '0400'], ['0', '255', '0377']],
    ['int8_t', '__int8', ['-0x81', '128'], ['-0x80', '127']],
    ['uint16_t', 'unsigned __int16', ['-1', '65536'], ['0', '65535']],
    ['int16_t', '__int16', ['-32769', '32768'], ['-32768', '32767']],
    ['uint32_t', 'unsigned int', ['-1', '4294967296U'], ['0', '4294967295']],
    ['int32_t', 'int', ['-2147483649', '2147483648'], ['-2147483648', '2147483647']],
  ]) {
    for (const use of ['v1', 'v1 == 0']) {
      for (const literal of outside) {
        const text = render(type, literal, use);
        assert.ok(text.includes(name + ' v1 = ' + literal + ';'), text);
        assert.ok(text.includes('return ' + use + ';'), text);
      }
      for (const literal of inside) {
        const text = render(type, literal, use);
        assert.ok(text.includes('return ' + use.replace('v1', literal) + ';'), text);
      }
    }
  }
  assert.match(render('uint8_t', '256', 'v1 + 1'), /unsigned __int8 v1 = 256;\s+return v1 \+ 1;/);
});

test('B248 display leaves ordinary names, explicit casts and untyped values intact', () => {
  const render = (code) => idaStyleText(code, { _engine: 'js', ptrArrayPass: false }).code;
  const row = 'int row(uint32_t a1)\n{\n    uint8_t v1;\n    v1 = a1;\n    return v1 + 1;\n}';
  assert.match(render(row), /unsigned __int8 v1 = a1;\s+return v1 \+ 1;/);
  assert.match(render(row.replace('= a1;', '= (uint8_t)(a1 + 1);')), /return \(unsigned __int8\)\(a1 \+ 1\) \+ 1;/);
  const sameReturn = row.replace('int row', 'uint8_t row').replace('= a1;', '= 256;').replace('v1 + 1;', 'v1;');
  assert.match(render(sameReturn), /return 256;/);
  assert.equal(render('int row(void)\n{\n    v1 = 256;\n    return v1 + 1;\n}'),
    'int row(void)\n{\n    v1 = 256;\n    return v1 + 1;\n}');
});

test('B248 display preserves both known conversions for integer literal casts', () => {
  const render = (type, rhs, use, parameter = false) => {
    const source = [
      'int64_t row(' + (parameter ? type + ' v1' : 'uint32_t a1') + ')', '{',
      ...(parameter ? [] : ['    ' + type + ' v1;']),
      '    v1 = ' + rhs + ';', '    return ' + use + ';', '}',
    ].join('\n');
    return idaStyleText(source, { _engine: 'js', ptrArrayPass: false }).code;
  };
  assert.match(render('uint8_t', '(uint16_t)256', 'v1 + 1'),
    /unsigned __int8 v1 = 256;\s+return v1 \+ 1;/);
  assert.match(render('uint8_t', '(uint16_t) (256)', 'v1', true),
    /v1 = 256;\s+return v1;/);
  assert.match(render('uint16_t', '(int8_t)255', 'v1'),
    /unsigned __int16 v1 = \(__int8\)255;\s+return v1;/);
  // The explicit conversion already fits. Do not add a needless local.
  assert.match(render('uint16_t', '(uint8_t)256', 'v1'),
    /return \(unsigned __int8\)256;/);
  assert.match(render('uint8_t', '(uint8_t)256', 'v1 + 1'),
    /return \(unsigned __int8\)256 \+ 1;/);
  assert.match(render('uint8_t', '(Label)256', 'v1 + 1'),
    /unsigned __int8 v1 = \(Label\)256;\s+return v1 \+ 1;/);
});

test('B248 display keeps an integer local or parameter before a wider return', () => {
  const render = (type, srcType, expr, ret = 'int64_t', param = false, local = 'v1') => {
    const text = [
      ret + ' row(' + srcType + ' a1' + (param ? ', ' + type + ' v1' : '') + ')', '{',
      ...(param ? [] : ['    ' + type + ' v1;']),
      '    v1 = ' + expr + ';', '    return v1;', '}',
    ].join('\n').replace(/\bv1\b/g, local);
    return idaStyleText(text, { _engine: 'js', ptrArrayPass: false }).code;
  };
  for (const rhs of ['a1', '(a1)', '(uint16_t) (a1)', '((uint16_t)((a1)))']) {
    assert.match(render('uint8_t', 'uint32_t', rhs), /unsigned __int8 v1 = a1;\s+return v1;/);
  }
  assert.match(render('uint8_t', 'uint32_t', 'a1', 'int64_t', true), /v1 = a1;\s+return v1;/);
  assert.match(render('uint8_t', 'uint32_t', 'a1', 'int64_t', false, 'v8'),
    /unsigned __int8 v1 = a1;\s+return v1;/);
  assert.match(render('uint16_t', 'int8_t', 'a1'), /unsigned __int16 v1 = a1;\s+return v1;/);
  assert.match(render('uint16_t', 'uint32_t', '(int8_t)a1'),
    /unsigned __int16 v1 = \(__int8\)a1;\s+return v1;/);
  assert.match(render('int32_t', 'uint32_t', 'a1'), /int v1 = a1;\s+return v1;/);
  assert.match(render('uint32_t', 'uint32_t', '(int32_t)a1'), /unsigned int v1 = a1;\s+return v1;/);
  const noted = 'int64_t row(uint32_t a1)\n{\n    uint8_t v1;\n    v1 = a1; // note\n    return v1;\n}';
  assert.match(idaStyleText(noted, { _engine: 'js', ptrArrayPass: false }).code,
    /unsigned __int8 v1 = a1; \/\/ note\s+return v1;/);
  // The intermediate value already fits, or the return applies the same conversion.
  assert.match(render('int16_t', 'int8_t', 'a1'), /return a1;/);
  assert.match(render('int16_t', 'uint8_t', 'a1'), /return a1;/);
  assert.match(render('uint8_t', 'uint32_t', 'a1', 'uint8_t'), /return a1;/);
  assert.match(render('uint8_t', 'uint32_t', '(uint8_t)a1'), /return \(unsigned __int8\)a1;/);
});

test('B248 display keeps the cast and only merges compatible quoted notes', () => {
  const render = (note) => idaStyleText([
    'int f(int name)', '{', '    short temp;', '    temp = label("東京"); // 東　側',
    '    return temp;' + note, '}',
  ].join('\n'), { _engine: 'js', ptrArrayPass: false }).code;
  const single = render('');
  assert.match(single, /return \(short\)label\("東京"\); \/\/ 東　側/);
  assert.equal(single.match(/東　側/g)?.length, 1);
  assert.equal(render(' // 東　側'), single);
  const distinct = render(' // 入口');
  assert.match(distinct, /temp = label\("東京"\); \/\/ 東　側\s+return temp; \/\/ 入口/);
  assert.equal(distinct.match(/東　側/g)?.length, 1);
});

test('B248 display keeps the conversion of an expression before a wider return', () => {
  const render = (rhs, type = 'uint8_t', ret = 'int64_t', param = false) => {
    const text = [
      ret + ' row(uint32_t a1' + (param ? ', ' + type + ' v1' : '') + ')', '{',
      ...(param ? [] : ['    ' + type + ' v1;']),
      '    v1 = ' + rhs + ';', '    return v1;', '}',
    ].join('\n');
    const options = { _engine: 'js', ptrArrayPass: false };
    const shown = idaStyleText(text, options).code;
    const rows = text.split('\n').map((line, i) => ({
      text: line.trim(), indent: line.startsWith('    ') ? 1 : 0, row: i, _origIdx: i,
    }));
    const fromLines = idaStyleLines(rows, options).lines.map(line => line.text).join(' ');
    assert.equal(fromLines.replace(/\s+/g, ' '), shown.replace(/\s+/g, ' '));
    return shown;
  };
  // At a1 = 255, returning the sum directly would show 256 instead of 0.
  for (const rhs of ['a1 + 1', '(uint8_t)(a1) + (1)', '(uint8_t)(a1 + 1)']) {
    assert.match(render(rhs), /return \(unsigned __int8\)\(a1 \+ 1\);/);
  }
  assert.match(render('a1 + 0'), /return \(unsigned __int8\)a1;/);
  assert.match(render('(a1)-2'), /return \(unsigned __int8\)\(a1 - 2\);/);
  assert.match(render('a1 ? 257 : 3'), /return \(unsigned __int8\)\(a1 \? 257 : 3\);/);
  assert.match(render('a1 + 1', 'int16_t', 'int64_t', true), /return \(__int16\)\(a1 \+ 1\);/);
  for (const ret of ['long long', 'unsigned long long']) {
    assert.match(render('(a1)-200', 'uint8_t', ret), /return \(unsigned __int8\)\(a1 - 200\);/);
  }
  assert.match(render('a1 | 256', 'int32_t'), /return \(int\)\(a1 \| 256\);/);
  assert.match(render('a1 + 1', 'unsigned char'), /return \(unsigned char\)\(a1 \+ 1\);/);
  assert.match(render('a1 + 1', 'short'), /return \(short\)\(a1 \+ 1\);/);
  assert.match(render('a1 + 1', '_BYTE'), /return \(_BYTE\)\(a1 \+ 1\);/);
  const call = render('helper(a1)');
  assert.match(call, /return \(unsigned __int8\)helper\(a1\);/);
  assert.equal(call.match(/\bhelper\b/g)?.length, 1);
  // Keep the simpler spelling when the value already fits or the return
  // itself applies the conversion. Do not infer a width from a made-up name.
  assert.match(render('a1 != 0'), /return a1 != 0;/);
  assert.match(render('a1 + 1', 'uint8_t', 'uint8_t'), /return a1 \+ 1;/);
  assert.match(render('a1 + 1', 'uint8_t', 'Title32'), /return a1 \+ 1;/);
  const noted = 'int64_t row(uint32_t a1)\n{\n    uint8_t v1;\n    v1 = a1 + 1; // 幅\n    return v1; // 値\n}';
  assert.match(idaStyleText(noted, { _engine: 'js', ptrArrayPass: false }).code,
    /unsigned __int8 v1 = a1 \+ 1; \/\/ 幅\s+return v1; \/\/ 値/);
});

test('B248 display rechecks a signed expression after inlining a named copy', () => {
  const text = [
    'uint64_t row(uint32_t a1, uint32_t a2)', '{',
    '    int8_t v1;', '    uint16_t v2;',
    '    v1 = (int8_t)((a1 + a2) & 255);', '    v2 = v1;',
    '    return v2;', '}',
  ].join('\n');
  // 127 + 1 becomes -128 and then 65408, not a direct cast to uint64_t.
  assert.match(idaStyleText(text, { _engine: 'js', ptrArrayPass: false }).code,
    /return \(unsigned __int16\)\(\(__int8\)\(\(a1 \+ a2\) & 255\)\);/);
});

test('B248 display keeps assignment after unsigned negation', () => {
  const render = (rhs, type = 'uint8_t', use = 'return v1;') => {
    const text = [
      'int64_t row(uint32_t a1)', '{', '    ' + type + ' v1;',
      '    v1 = ' + rhs + ';', '    ' + use, '}',
    ].join('\n');
    return idaStyleText(text, { _engine: 'js', ptrArrayPass: false }).code;
  };
  for (const rhs of ['-1U', '-1UL', '-1lu', '-1LLU', '-0x80000000']) {
    assert.match(render(rhs), /unsigned __int8 v1 = -\w+;\s+return v1;/);
    assert.match(render(rhs, 'uint8_t', 'return v1 + 1;'), /unsigned __int8 v1 = -\w+;\s+return v1 \+ 1;/);
  }
  assert.match(render('-0x80000000', 'int32_t'), /int v1 = -0x80000000;\s+return v1;/);
  assert.match(render('-0x7f', 'int8_t'), /return -0x7f;/);
  assert.match(render('-0U'), /return -0;/);
});

test('IDA style folds return copies, literal casts and sign-bit tests', () => {
  const out = body(`int classify(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0, x9 = 0;
    x8 = 1;
    x9 = 0xFFFFFFFF;
    x8 = (uint32_t)(((uint32_t)x0 <= 0x64) ? x8 : (x8 + 1ULL));
    x8 = (uint32_t)(((uint32_t)x0 == 0) ? 0ULL : x8);
    x0 = (uint32_t)((((uint32_t)x0 & 0x80000000) != 0) ? x9 : x8);
    return (int32_t)x0;
}`);
  // a1 is only read through 32-bit casts, so it is shown as `int a1` (as IDA does)
  assert.match(out, /^int classify\(int a1\)$/m);
  assert.match(out, /return a1 < 0 \? 0xFFFFFFFF : /);
  assert.match(out, /\(unsigned int\)a1 <= 100 \? 1 : 2/);
  assert.doesNotMatch(out, /\bx[0-9]+\b|uintptr_t/);
});

test('IDA style removes callee-saved spills and dead register copies', () => {
  const out = body(`uint64 freeall(uint64 a1)
{
    uint64 local_sp_0 = 0;
    uint64 local_sp_8 = 0;
    uint64 local_sp_10 = 0;
    uint64 x0 = a1;
    uint64 x19 = 0;
    uint64 x29 = 0, x30 = 0;
    if (x0 == 0) return x0;
    local_sp_0 = x29;
    local_sp_8 = x30;
    local_sp_10 = x19;
    do {
        x19 = *(uint64 *)((uintptr_t)(x0) + 8);
        free((void *)x0);
        x0 = x19;
    } while (x19 != 0);
    x19 = local_sp_10;
    x29 = local_sp_0;
    x30 = local_sp_8;
    return x0;
}`);
  assert.doesNotMatch(out, /local_sp|x29|x30|\/\/ x19\b.*\n.*\/\/ x29/);
  assert.match(out, /^_QWORD \*freeall\(_QWORD \*a1\)$/m);
  assert.match(out, /v1 = (?:\(_QWORD \*\))?a1\[1\];\n\s+free\((?:\(void \*\))?a1\);\n\s+a1 = (?:\(_QWORD \*\))?v1;/);
});

test('IDA style never drops the parentheses that decide precedence', () => {
  const out = body(`int f(uint64 a1, uint64 a2)
{
    uint32_t __hex_nzcv = 0;
    uint64 x0 = a1;
    uint64 x8 = 0;
    __hex_nzcv = (uint32_t)a2;
    x8 = (uint32_t)(((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) ? x0 : (x0 + 1ULL));
    return (int32_t)x8;
}`);
  assert.match(out, /\(\(\w+ >> 3u\) & 1u\) == \(\w+ & 1u\) \?/);
});

test('IDA style never renames the register inside a hex literal or rewrites an opaque write', () => {
  const out = body(`int f(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x2 = 0;
    uint64 x8 = 0;
    x2 = 7;
    x8 = x0 + 0x8;
    if (x8 != 0) { x2 = 1; x0 = x8 + x2; }
    return (int32_t)x0 + (int32_t)x2;
}`);
  assert.match(out, /\+ 0x8\b/);
  assert.doesNotMatch(out, /^\s*\d+ = /m, 'a literal must never become an assignment target');
});

test('IDA style returns the input unchanged when it cannot find a function', () => {
  const lines = ['int x;', 'garbage ( {'];
  const { lines: out, applied } = idaStyleLines(lines);
  assert.equal(applied, false);
  assert.deepEqual(out, lines);
});

test('IDA style composes with the Clean View passes', () => {
  const lines = FIND.split('\n');
  const base = formatCleanViewLines(lines).lines;
  assert.ok(!base.join('\n').includes('_DWORD'), 'Clean View itself stays unchanged');
  const on = idaStyleLines(base);
  assert.equal(on.applied, true);
  assert.ok(on.lines.join('\n').includes('_DWORD'));
});

test('IDA style types a dereferenced integer as a pointer only when every use allows it', () => {
  const out = body(`int f(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    x8 = *(uint32_t *)((uintptr_t)(x0) + 4) + *(uint32_t *)((uintptr_t)(x0) + 12);
    x8 = x8 + *(uint32_t *)((uintptr_t)(a2) + 4) + a2;
    return (int32_t)x8;
}`);
  assert.match(out, /^int f\(_DWORD \*a1, unsigned __int64 a2\)$/m, 'a2 is also used as a number, so it stays an integer');
  assert.match(out, /a1\[1\] \+ a1\[3\]/);
  assert.match(out, /\*\(_DWORD \*\)\(a2 \+ 4\)/);
});

test('IDA style is deterministic', () => {
  assert.equal(body(FIND), body(FIND));
});

// Behavioural proof: the IDA-style text, compiled with IDA's type names,
// computes exactly what the faithful text computes.
const IDA_DEFS = `#define __int8 char
#define __int16 short
#define __int64 long long
typedef unsigned char _BYTE; typedef unsigned short _WORD; typedef unsigned int _DWORD; typedef unsigned long long _QWORD; typedef unsigned __int128 _OWORD;
static inline unsigned __int128 vaddq_u32(unsigned __int128 a, unsigned __int128 b) { unsigned __int128 r = 0; for (int k = 0; k < 4; ++k) r |= (unsigned __int128)(unsigned int)((unsigned int)(a >> (k * 32)) + (unsigned int)(b >> (k * 32))) << (k * 32); return r; }
static inline unsigned int vaddvq_u32(unsigned __int128 a) { unsigned int s = 0; for (int k = 0; k < 4; ++k) s += (unsigned int)(a >> (k * 32)); return s; }
`;
const PRELUDE = `#include <stddef.h>
typedef __UINT64_TYPE__ uint64;
typedef __UINT32_TYPE__ uint32_t;
typedef __INT32_TYPE__ int32_t;
typedef __UINT64_TYPE__ uint64_t;
typedef __UINTPTR_TYPE__ uintptr_t;
typedef unsigned __int128 uint128;
`;
const SUM = `int sum(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x8 = 0, x9 = 0, x10 = 0, x11 = 0;
    uint128 q0 = 0;
    uint128 q1 = 0;
    uint128 q2 = 0;
    uint128 q3 = 0;
    if ((int32_t)x1 < 1) { x8 = (uint32_t)(0ULL); x0 = (uint32_t)(x8); return (int32_t)x0; }
    x9 = (uint32_t)(x1);
    if (!((uint32_t)x1 >= 8)) {
        x10 = 0ULL;
        x8 = (uint32_t)(0ULL);
    } else {
        q0 = 0;
        q1 = 0;
        x10 = x9 & 0x7FFFFFF8;
        x8 = x0 + 16;
        x11 = x10;
        do {
            q2 = *(uint128 *)((uintptr_t)(x8) - 16);
            q3 = *(uint128 *)(uintptr_t)x8;
            x11 = x11 - 8;
            x8 = x8 + 32;
            { uint128 __vr = 0; for (int __k = 0; __k < 4; ++__k) { uint32_t __a = (uint32_t)(q2 >> (__k * 32)), __b = (uint32_t)(q0 >> (__k * 32)); __vr |= (uint128)(uint32_t)(__a + __b) << (__k * 32); } q0 = __vr; }
            { uint128 __vr = 0; for (int __k = 0; __k < 4; ++__k) { uint32_t __a = (uint32_t)(q3 >> (__k * 32)), __b = (uint32_t)(q1 >> (__k * 32)); __vr |= (uint128)(uint32_t)(__a + __b) << (__k * 32); } q1 = __vr; }
        } while (x11 != 0);
        { uint128 __vr = 0; for (int __k = 0; __k < 4; ++__k) { uint32_t __a = (uint32_t)(q1 >> (__k * 32)), __b = (uint32_t)(q0 >> (__k * 32)); __vr |= (uint128)(uint32_t)(__a + __b) << (__k * 32); } q0 = __vr; }
        { uint32_t __acc = (uint32_t)q0; for (int __k = 1; __k < 4; ++__k) { uint32_t __v = (uint32_t)(q0 >> (__k * 32)); __acc = (uint32_t)(__acc + __v); } q0 = (uint128)(uint32_t)__acc; }
        x8 = (uint64)(uint32_t)q0;
        if (x10 == x9) { x0 = (uint32_t)(x8); return (int32_t)x0; }
    }
    x11 = x0 + ((uint64_t)x10 << 2);
    x9 = x9 - x10;
    do {
        x10 = *(uint32_t *)(uintptr_t)x11;
        x11 = x11 + 4;
        x9 = x9 - 1;
        x8 = (uint32_t)(x10 + (uint32_t)x8);
    } while (x9 != 0);
    x0 = (uint32_t)(x8);
    return (int32_t)x0;
}`;

test('IDA-style text compiles and behaves exactly like the faithful text', { timeout: 60000 }, (t) => {
  const probe = spawnSync('clang', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('host clang unavailable');
  const ida = idaStyleText(SUM).code;
  assert.match(ida, /vaddvq_u32\(vaddq_u32\(/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-style-'));
  try {
    const driver = `#include <stdio.h>
int sum(unsigned long long, unsigned long long);
int main(void) { static int a[64]; for (int i = 0; i < 64; i++) a[i] = i * 7 - 100;
  for (int n = 0; n <= 40; n++) printf("%d\\n", sum((unsigned long long)a, (unsigned long long)n));
  printf("%d\\n", sum((unsigned long long)a, 0xFFFFFFFF00000005ULL)); return 0; }
`;
    fs.writeFileSync(path.join(dir, 'driver.c'), driver);
    fs.writeFileSync(path.join(dir, 'raw.c'), PRELUDE + SUM + '\n');
    fs.writeFileSync(path.join(dir, 'ida.c'), PRELUDE + IDA_DEFS + ida + '\n');
    const outputs = [];
    for (const v of ['raw', 'ida']) {
      const exe = path.join(dir, v);
      const cc = spawnSync('clang', ['-O0', '-w', '-o', exe, path.join(dir, 'driver.c'), path.join(dir, `${v}.c`)], { encoding: 'utf8' });
      assert.equal(cc.status, 0, `${v} must compile: ${cc.stderr}`);
      const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 20000 });
      assert.equal(run.status, 0, `${v} must run`);
      outputs.push(run.stdout);
    }
    assert.equal(outputs[1], outputs[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('magic-number division is recovered only when the magic is exact', async () => {
  const { magicDivisor, matchMagicDivision } = await import('../../js/decompiler/ida-style.js');
  assert.equal(magicDivisor(0x66666667n, 34n, 'signed'), 10n);
  assert.equal(magicDivisor(0x55555556n, 32n, 'signed'), 3n);
  assert.equal(magicDivisor(0xCCCCCCCDn, 35n, 'unsigned'), 10n);
  assert.equal(magicDivisor(0x66666666n, 34n, 'signed'), null, 'an inexact magic is rejected');
  assert.equal(matchMagicDivision('(uint32_t)((uint64)((int64_t)((int64_t)(int32_t)x8 * (int64_t)0x66666667) >> 34) + (uint32_t)(((int64_t)(int32_t)x8 * (int64_t)0x66666667) >> 63))'), '(uint32_t)((int32_t)x8 / 10)');
  assert.equal(matchMagicDivision('(uint32_t)((int32_t)((uint64)((int64_t)(int32_t)x2 * (int64_t)0x66666667) >> 32) >> 2) - (uint32_t)((int32_t)x2 >> 31)'), '(uint32_t)((int32_t)x2 / 10)');
  assert.equal(matchMagicDivision('(uint32_t)((uint32_t)x8 * (uint32_t)0x66666667 >> 34)'), null, 'a signed magic on an unsigned operand is not a division');
});

test('IDA style folds a multi-statement division and a constant-guarded quotient', () => {
  const out = body(`int loop_while(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0, x9 = 0, x10 = 0, x11 = 0;
    if ((uint32_t)x0 == 0) { x0 = 1; return (int32_t)x0; }
    x9 = 0x6667;
    x8 = (uint32_t)(x0);
    x0 = (uint32_t)(0ULL);
    x9 = (x9 & 0xFFFFULL) | 0x66660000ULL;
    do {
        x10 = (uint64)((int64_t)(int32_t)x8 * (int64_t)(int32_t)x9);
        x0 = (uint32_t)(x0 + 1);
        x11 = x10 >> 63;
        x10 = (uint64)((int64_t)x10 >> 34);
        x10 = (uint32_t)(x10 + (uint32_t)x11);
        x11 = (uint32_t)(x8 + 9);
        x8 = (uint32_t)(x10);
    } while ((uint32_t)x11 > 18);
    return (int32_t)x0;
}`);
  assert.match(out, /(?:\(int\))?v\d+ \/=? 10/);
  assert.doesNotMatch(out, /0x66666667|>> 34|>> 63/);
  assert.match(body(`int g(uint64 a1)
{
    return (int32_t)((uint32_t)10 != 0 ? (uint32_t)((int32_t)a1 / 10) : 0);
}`), /return a1 \/ 10;|return \(unsigned int\)\(a1 \/ 10\);/);
});

test('IDA style rewrites each function of a translation unit on its own and names helpers', () => {
  const unit = `static uint64 sub_105B0(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    if (x0 == 0) return x0;
    do {
        x8 = *(uint32_t *)(uintptr_t)x0;
        if ((uint32_t)x8 == (uint32_t)a2) return x0;
        x0 = *(uint64 *)((uintptr_t)(x0) + 8);
    } while (x0 != 0);
    return x0;
}
#ifndef __HEX_UNUSED
#define __HEX_UNUSED
#endif
int start(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    x8 = x0;
    x0 = sub_105B0(x8, 3);
    return (int32_t)x0;
}`;
  const names = new Map([[0x105B0n, 'find']]);
  const { lines, applied } = idaStyleLines(unit.split('\n'), { symbolFor: (a) => names.get(a) ?? null, hideHelpers: false });
  const out = lines.join('\n');
  assert.equal(applied, true);
  assert.match(out, /^static _DWORD \*find\(_DWORD \*a1, unsigned int a2\)$/m);
  assert.doesNotMatch(out, /#ifndef|#define/, 'compile-only lines between functions are hidden');
  assert.match(out, /^int start\(unsigned __int64 a1\)$/m);
  assert.match(out, /find\(\(_DWORD \*\)a1, 3\)/, 'the caller keeps its own a1 and passes a typed pointer');
  assert.equal((out.match(/\{$/gm) || []).length, (out.match(/^\s*\}$/gm) || []).length);
});

test('the legacy decompile sheet passes the binary to the decompiler', () => {
  const src = fs.readFileSync(new URL('../../js/tools-base.js', import.meta.url), 'utf8');
  const start = src.indexOf('export async function showDecompiler(app, addr)');
  const surface = src.slice(start, src.indexOf('function paintCode(', start));
  assert.match(surface, /imageDecompilerOptionsForApp\(app, res\.model\)/, 'callee arity needs the callee bytes');
  assert.match(surface, /\.\.\.imageOptions,/);
});

test('a compare chain on one value becomes a switch, but never around a break', () => {
  const chain = (extra) => `int f(uint64 a1)
{
    uint32_t v1;
    uint32_t v2;
    v2 = a1;
    if (v2 == 1) {
        v1 = 100;${extra}
    } else {
        if (v2 == 2) {
            v1 = 200;
        } else {
            if (v2 == 3) {
                return 7;
            } else {
                v1 = 0;
            }
        }
    }
    return (int32_t)v1;
}`;
  const out = body(chain(''));
  assert.match(out, /switch \( (?:a1|v2) \)\n\s+\{\n\s+case 1:\n\s+(?:return 100;|v1 = 100;\n\s+break;)\n\s+case 2:/);
  assert.match(out, /case 3:\n\s+return 7;\n\s+default:/, 'no break after a return');
  assert.match(out, /default:\n\s+(?:return 0;|v1 = 0;\n\s+break;)/);
  // a `break` inside an arm would bind to the switch instead of the loop: keep the ifs
  const looped = body(`int g(uint64 a1)
{
    uint32_t v1;
    do {
        if ((uint32_t)a1 == 1) {
            break;
        } else if ((uint32_t)a1 == 2) {
            v1 = 2;
        } else if ((uint32_t)a1 == 3) {
            v1 = 3;
        }
        a1 = a1 - 1;
    } while (a1 != 0);
    return (int32_t)v1;
}`);
  assert.doesNotMatch(looped, /switch/);
});

test('condition flags become comparisons, capturing operands that change before the test', () => {
  const out = body(`int s_digits(uint64 a1)
{
    uint32_t __hex_nzcv = 0;
    uint64 x0 = a1;
    uint64 x8 = 0, x9 = 0, x10 = 0;
    if ((uint32_t)x0 < 10) { x0 = 1; return (int32_t)x0; }
    x9 = 0xCCCD;
    x8 = (uint32_t)(x0);
    x0 = 1;
    x9 = (x9 & 0xFFFFULL) | 0xCCCC0000ULL;
    do {
        x10 = ((uint64_t)(uint32_t)x8 * (uint64_t)(uint32_t)x9);
        { uint32_t __ca = (uint32_t)x8, __cb = (uint32_t)99; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u); }
        x0 = (uint32_t)(x0 + 1);
        x10 = x10 >> 35;
        x8 = (uint32_t)(x10);
    } while (((__hex_nzcv & 2u) != 0u) && ((__hex_nzcv & 4u) == 0u));
    return (int32_t)x0;
}`);
  assert.doesNotMatch(out, /__hex_nzcv|__ca|__cr/);
  assert.match(out, /(v\d+) = v\d+;[\s\S]*(?:\/ 10\);|\/= 10;)[\s\S]*while \( \1 > 99 \);/, 'the compared value is captured before x8 changes');
});

test('flags stay untouched when a reader can be reached from two producers', () => {
  const out = body(`int f(uint64 a1, uint64 a2)
{
    uint32_t __hex_nzcv = 0;
    uint64 x0 = a1;
    if ((uint32_t)a2 == 0) {
        { uint32_t __ca = (uint32_t)x0, __cb = (uint32_t)1; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u); }
    } else {
        { uint32_t __ca = (uint32_t)x0, __cb = (uint32_t)2; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u); }
    }
    if (((__hex_nzcv & 4u) != 0u)) { return 1; }
    return 0;
}`);
  assert.match(out, /__hex_nzcv/);
});

test('nested one-line blocks expand into structured lines', () => {
  const out = body(`int g(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    if ((uint32_t)x0 > 3) { x8 = 1; if ((uint32_t)x0 > 9) { x8 = 2; } { x0 = x8; return (int32_t)x0; } }
    return 0;
}`);
  assert.doesNotMatch(out, /\{.*\{/, 'no nested one-line braces remain');
  assert.match(out, /if \( a1 (?:>|<=) 3 \)/);
  assert.match(out, /(?:if \( a1 > 9 \)\n\s+v1 = 2;|return a1 > 9 \? 2 : 1;)/);
  assert.equal((out.match(/\{$/gm) || []).length, (out.match(/^\s*\}$/gm) || []).length);
});

test('helper bodies before the function being read fold into one line', () => {
  const unit = `static uint64 sub_10610(uint64 a1)
{
    return a1;
}
int start(uint64 a1)
{
    uint64 x0 = a1;
    x0 = sub_10610(x0);
    return (int32_t)x0;
}`;
  const out = idaStyleLines(unit.split('\n'), { symbolFor: (a) => (a === 0x10610n ? 'push' : null) }).lines.join('\n');
  assert.match(out, /^\/\/ helper functions shown on their own pages: push$/m);
  assert.doesNotMatch(out, /^static/m);
  assert.match(out, /return (?:\(int\))?push\(a1\);/);
});

/* ── structured state machines, stack slots, typed casts, one variable per value ── */

const SM_PRELUDE = `typedef __UINT64_TYPE__ uint64;
typedef __UINT32_TYPE__ uint32_t;
typedef __INT32_TYPE__ int32_t;
typedef __UINT8_TYPE__ uint8_t;
typedef __UINTPTR_TYPE__ uintptr_t;
`;
const SM_SUM = `int sum_to(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x1 = 0;
    uint64 x8 = 0;
    unsigned int __hex_state = 0u;
    while (__hex_state != 0xFFFFFFFFu) {
        switch (__hex_state) {
        case 0u: /* entry 0x100 */
            x8 = 0;
            x1 = 0;
            if ((int32_t)x0 <= 0) { __hex_state = 2u; break; }
            __hex_state = 1u; break;
        case 1u: /* block 0x110 */
            x8 = (uint32_t)(x8 + x1);
            x1 = x1 + 1;
            if ((uint32_t)x1 != (uint32_t)x0) { __hex_state = 1u; break; }
            __hex_state = 2u; break;
        case 2u: /* block 0x120 */
            x0 = (uint32_t)(x8);
            return (int32_t)x0;
        default:
            __hex_state = 0xFFFFFFFFu;
            break;
        }
    }
    return (int32_t)x0;
}`;

test('the state-machine fallback reads as if / do-while, and behaves the same', (t) => {
  const out = body(SM_PRELUDE + SM_SUM);
  assert.doesNotMatch(out, /__hex_state|switch|case/);
  assert.match(out, /do\n\s*\{[\s\S]*\}\n\s*while \( /);
  const probe = spawnSync('clang', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('host clang unavailable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-sm-'));
  try {
    const driver = `#include <stdio.h>\nint sum_to(unsigned long long);\nint main(void) { for (int n = -3; n < 40; n++) printf("%d\\n", sum_to((unsigned long long)(long long)n)); return 0; }\n`;
    fs.writeFileSync(path.join(dir, 'driver.c'), driver);
    fs.writeFileSync(path.join(dir, 'raw.c'), SM_PRELUDE + SM_SUM + '\n');
    fs.writeFileSync(path.join(dir, 'ida.c'), SM_PRELUDE + IDA_DEFS + idaStyleText(SM_PRELUDE + SM_SUM, { hideCompilePrelude: false }).code + '\n');
    const outputs = [];
    for (const v of ['raw', 'ida']) {
      const exe = path.join(dir, v);
      const cc = spawnSync('clang', ['-O0', '-w', '-o', exe, path.join(dir, 'driver.c'), path.join(dir, `${v}.c`)], { encoding: 'utf8' });
      assert.equal(cc.status, 0, `${v} must compile: ${cc.stderr}`);
      outputs.push(spawnSync(exe, [], { encoding: 'utf8', timeout: 20000 }).stdout);
    }
    assert.equal(outputs[1], outputs[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a store that a break skips past is never treated as dead', () => {
  const out = body(`${SM_PRELUDE}int f(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x1 = 0;
    uint64 x2 = 0;
    while (1) {
        x2 = x1;
        x1 = 0;
        if ((uint32_t)x0 > 11) { break; }
        x1 = x2 + 1;
        if ((uint32_t)x1 > 5) { break; }
    }
    return (int32_t)x1;
}`);
  // the `x1 = 0` before the first break is what f returns on that path
  assert.match(out, /= 0;\n\s*if \( [^)]*> 11 \)\n\s*break;/);
});

const FRAME = `${SM_PRELUDE}int frame_demo(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x8 = 0;
    uint64 x29 = 0, x30 = 0;
    sp = sp - 32;
    *(uint64 *)((uintptr_t)(sp) + 16) = x29;
    *(uint64 *)((uintptr_t)(sp) + 24) = x30;
    x29 = sp + 16;
    *(uint32_t *)((uintptr_t)(x29) - 4) = (uint32_t)x0;
    x8 = *(uint32_t *)((uintptr_t)(x29) - 4);
    x8 = (uint32_t)(x8 + 1);
    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)x8;
    x0 = *(uint32_t *)((uintptr_t)(sp) + 8);
    x29 = *(uint64 *)((uintptr_t)(sp) + 16);
    x30 = *(uint64 *)((uintptr_t)(sp) + 24);
    sp = sp + 32;
    return (int32_t)x0;
}`;

test('stack slots become locals and the emulated frame goes away', () => {
  const out = body(FRAME);
  assert.doesNotMatch(out, /__hex_stack_frame|\bsp\b/);
  assert.match(out, /return a1 \+ 1;|return \(int\)\(a1 \+ 1\);|= a1 \+ 1;/);
});

test('a buffer whose address leaves the function stays memory, as one local array', () => {
  const out = body(`${SM_PRELUDE}extern uint64 fill(uint64);
int buf_demo(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x8 = 0;
    sp = sp - 48;
    x0 = sp + 16;
    x0 = fill(x0);
    x8 = *(uint32_t *)((uintptr_t)(sp) + 20);
    sp = sp + 48;
    return (int32_t)x8;
}`);
  assert.match(out, /(?:unsigned __int8 stack_buf\[32\]|(?:unsigned )?int stack_buf\[8\]) = \{0\}; \/\/ \[sp\+0x10\]/);
  assert.match(out, /stack_buf(?:\[1\]| \+ 4)/);
  assert.doesNotMatch(out, /__hex_stack_frame/);
});

test('a stack-protector check is not shown', () => {
  const out = body(`${SM_PRELUDE}extern uint64 __stack_chk_guard;
extern uint64 __stack_chk_fail(uint64);
#define global_1FE8 ((uint64)(uintptr_t)&__stack_chk_guard)
int guarded(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x1 = 0, x2 = 0, x3 = 0;
    sp = sp - 32;
    x2 = global_1FE8;
    x3 = *(uint64 *)(uintptr_t)x2;
    *(uint64 *)((uintptr_t)(sp) + 24) = x3;
    x0 = (uint32_t)(x0 + 7);
    x1 = global_1FE8;
    x3 = *(uint64 *)((uintptr_t)(sp) + 24);
    x2 = *(uint64 *)(uintptr_t)x1;
    x3 = x3 - x2;
    if (x3 != 0) { x0 = __stack_chk_fail(x0); }
    sp = sp + 32;
    return (int32_t)x0;
}`);
  assert.doesNotMatch(out, /__stack_chk|global_1FE8|\bsp\b/);
});

test('typed casts: only casts that keep the value go, a 128-bit shift keeps its width', () => {
  const out = body(`${SM_PRELUDE}typedef unsigned __int128 uint128;
int mix(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x2 = 0;
    uint128 q0 = 0;
    x2 = (uint32_t)(x0 + (uint32_t)x1);
    x2 = x2 * 3;
    q0 = ((uint128)0x100000001ULL << 64) | (uint128)0x100000001ULL;
    *(uint128 *)(uintptr_t)x1 = q0;
    x1 = (uint64_t)(uint32_t)x0 * (uint64_t)(uint32_t)0xCCCCCCCDULL;
    x1 = x1 >> 35;
    return (int32_t)(x2 + x1);
}`);
  assert.match(out, /\(unsigned __int128\)0x100000001ULL << 64/, 'the shift must stay 128 bits wide');
  // the 64-bit product is shifted before it is cut to 32 bits
  // (`a * b >> 35` already parses as `(a * b) >> 35`; redundant parentheses
  // may be dropped by the noise pass.)
  assert.match(out, /\(\(unsigned __int64\)a1 \* [^;]*\) >> 35|\(\(unsigned __int64\)a1 \* [^;>()]* >> 35\)/);
});

test('a reused register becomes one variable per value', () => {
  const out = body(`${SM_PRELUDE}extern uint64 open_it(uint64);
extern uint64 count_it(uint64);
int reuse(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x19 = 0;
    x0 = open_it(x0);
    x19 = x0;
    x0 = count_it(x19);
    x0 = (uint32_t)(x0 + 1);
    x0 = (uint32_t)(x0 + (uint32_t)x19);
    return (int32_t)x0;
}`);
  // the opened handle keeps its own variable; the count is another value
  const handle = /(v\d+) = open_it\(a1\);/.exec(out)?.[1];
  assert.ok(handle, out);
  assert.match(out, new RegExp(String.raw`count_it\(${handle}\)`));
  assert.match(out, new RegExp(String.raw`unsigned __int64 ${handle}; // x`));
  assert.notEqual(handle, /(v\d+) = \(unsigned int\)\(count_it/.exec(out)?.[1]);
});

test('a size argument of a library call is never read as a string', () => {
  const out = idaStyleText(`${SM_PRELUDE}#include <stdlib.h>
uint64 alloc(void)
{
    uint64 x0 = 0;
    x0 = (uint64)(uintptr_t)malloc((size_t)0x320);
    return x0;
}`, { stringAt: (a) => (String(a).includes('320') ? 't\\t' : null) }).code;
  assert.match(out, /malloc\((?:\(size_t\))?0x320\)/);
  assert.doesNotMatch(out, /"t/);
});

test('a standard POSIX call gets its real argument count, with its declaration', () => {
  const src = `${SM_PRELUDE}extern uint64 fork(uint64, uint64);
extern uint64 unlink(uint64, uint64, uint64);
int spawn(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x1 = 2;
    uint64 x2 = 0;
    x0 = unlink(x0, x1, x2);
    x0 = fork(x0, x1);
    return (int32_t)x0;
}`;
  const full = idaStyleText(src, { hideCompilePrelude: false }).code;
  assert.match(full, /extern uint64 fork\(void\);/);
  assert.match(full, /extern uint64 unlink\(uint64\);/);
  assert.match(body(src), /unlink\(a1\);[\s\S]*return (?:\(int\))?fork\(\);/);
});

test('a local that only holds a FILE pointer is a FILE pointer', () => {
  const out = body(`${SM_PRELUDE}#include <stdio.h>
int first(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x19 = 0;
    x0 = (uint64)(uintptr_t)fopen((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x0);
    if (x0 == 0) {
        return -1;
    }
    x19 = x0;
    x0 = (uint64)(int64_t)fgetc((FILE *)(uintptr_t)x19);
    fclose((FILE *)(uintptr_t)x19);
    return (int32_t)x0;
}`);
  assert.match(out, /FILE \*v\d+; \/\/ x/);
  assert.match(out, /fclose\(v\d+\);/);
});

test('liftReexecutableText merges parameter copies, renames locals, and preserves standard C and prelude', () => {
  const { code, applied } = liftReexecutableText(FIND);
  assert.equal(applied, true);
  // Compile prelude preserved verbatim
  assert.match(code, /^#if defined\(__GNUC__\) && !defined\(__clang__\)$/m);
  assert.match(code, /^#pragma GCC optimize\("no-strict-aliasing"\)$/m);
  assert.match(code, /^#include <stdbool\.h>$/m);
  assert.match(code, /^typedef __UINT64_TYPE__ uint64;$/m);
  // Exact ABI signature preserved (no pointer retyping, no parameter narrowing)
  assert.match(code, /^uint64 find\(uint64 a1, uint64 a2\)$/m);
  // Parameter copies merged and locals renamed to v1..vN with standard C types
  assert.doesNotMatch(code, /^\s*(?:uint64 x\d+|double d\d+|uint128 q\d+) = /m);
  assert.match(code, /^\s*uint32_t v1; \/\/ x8$/m);
  // Standard C pointer casts; no IDA-only types. Since #9874 the reexecutable contract strips the
  // redundant `(uintptr_t)` in `(T *)(uintptr_t)x` when x is a 64-bit integer (an explicit
  // same-width int->ptr cast is strict-C11 clean on LP64; see tests/wasm-refine-metrics.test.mjs
  // "Lane 1"), and `+ 8` on a uint64 load becomes element-typed indexing.
  assert.match(code, /^\s*v1 = \*\(uint32_t \*\)a1;$/m);
  assert.match(code, /^\s*a1 = \(\(uint64 \*\)a1\)\[1\];$/m);
  // Every int->ptr conversion stays an explicit cast (no implicit conversion, no bare deref of an int)
  assert.doesNotMatch(code, /\*\s*a1\b(?!\))/);
  assert.doesNotMatch(code, /_DWORD|_QWORD|__int64|unsigned __int8/);
});

test('liftReexecutableText preserves static helpers, inter-function prelude, (uintptr_t) casts, and avoids NEON intrinsics', () => {
  const unit = `#include <stdlib.h>
typedef __UINT64_TYPE__ uint64;
typedef __UINT32_TYPE__ uint32_t;
typedef __UINTPTR_TYPE__ uintptr_t;
typedef unsigned __int128 uint128;
static uint64 helper_add(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    x8 = *(uint32_t *)(uintptr_t)x0;
    return (uint32_t)(x8 + 1);
}
#ifndef __HEX_UNUSED
#define __HEX_UNUSED
#endif
static uint64 global_flag = 0ULL;
uint64 main_fn(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    uint128 q0 = 0;
    uint128 q1 = 0;
    x8 = (uint64)(uintptr_t)malloc((size_t)x0);
    { uint128 __vr = 0; for (int __k = 0; __k < 4; ++__k) { uint32_t __a = (uint32_t)(q0 >> (__k * 32)), __b = (uint32_t)(q1 >> (__k * 32)); __vr |= (uint128)(uint32_t)(__a + __b) << (__k * 32); } q0 = __vr; }
    x0 = helper_add(x8) + (uint64)(uint32_t)q0 + global_flag;
    return x0;
}`;
  const { code, applied } = liftReexecutableText(unit);
  assert.equal(applied, true);
  assert.match(code, /^static uint64 helper_add\(uint64 a1\)$/m);
  assert.match(code, /^#ifndef __HEX_UNUSED$/m);
  assert.match(code, /^static uint64 global_flag = 0ULL;$/m);
  assert.match(code, /^uint64 main_fn\(uint64 a1\)$/m);
  // ptr->int conversion keeps `(uintptr_t)`; the outer `(uint64)` and the same-width `(size_t)`
  // argument cast are redundant on LP64 and are folded (#9874 Lane 2).
  assert.match(code, /^\s*v1 = \(uintptr_t\)malloc\(a1\);$/m);
  assert.doesNotMatch(code, /helper functions shown on their own pages/);
  assert.doesNotMatch(code, /vaddq_u32|vaddvq_u32/);
  assert.doesNotMatch(code, /^\s*(?:uint64 x\d+|double d\d+|uint128 q\d+) = /m);
});

test('liftReexecutableLines preserves line object metadata (row, addr, kind, indent)', () => {
  const lines = FIND.split('\n').map((text, i) => ({
    kind: /^uint64 find/.test(text) ? 'sig' : /^#|typedef|\/\*/.test(text) ? 'decl' : /^\s*(if|do|\}|\{)/.test(text) ? 'ctrl' : 'stmt',
    indent: Math.floor(/^ */.exec(text)[0].length / 4),
    text: text.trim(),
    row: i,
    addr: 0x1000n + BigInt(i * 4),
    _origIdx: i,
  }));
  const { lines: out, applied } = liftReexecutableLines(lines);
  assert.equal(applied, true);
  const sig = out.find((l) => l.text === 'uint64 find(uint64 a1, uint64 a2)');
  assert.ok(sig, 'signature line survives with exact ABI');
  assert.equal(sig.kind, 'sig');
  const load = out.find((l) => l.text === 'v1 = *(uint32_t *)a1;');
  assert.ok(load, 'dereference line keeps an explicit standard C pointer cast');
  assert.equal(load.kind, 'stmt');
  assert.equal(typeof load.row, 'number');
  assert.equal(typeof load.addr, 'bigint');
});

test('deadAfter preserves loop-counter updates before if-continue followed by return', () => {
  const src = `int loop_scan(uint64 a1, uint64 a2, uint64 a3, uint64 a4)
{
    uint32_t local_sp_28 = 0;
    uint32_t local_sp_2c = 0;
    uint64 x0 = 0;
    uint64 x1 = 0;
    while ( 1 )
    {
        if ( (int32_t)local_sp_2c >= (int32_t)a3 )
            break;
        if ( (int32_t)local_sp_28 >= (int32_t)a4 )
            break;
        x1 = *(uint32_t *)((uintptr_t)a1 + ((int64_t)(int32_t)local_sp_2c << 2));
        x0 = *(uint32_t *)((uintptr_t)a2 + ((int64_t)(int32_t)local_sp_28 << 2));
        if ( (uint32_t)x1 == (uint32_t)x0 )
        {
            x0 = (uint32_t)(local_sp_2c + 1);
            local_sp_2c = (uint32_t)x0;
            x0 = (uint32_t)(local_sp_28 + 1);
            local_sp_28 = (uint32_t)x0;
            if ( (uint32_t)local_sp_28 != (uint32_t)a4 )
            {
                continue;
            }
            return 1;
        }
        local_sp_2c = (uint32_t)((local_sp_2c - local_sp_28) + 1);
        local_sp_28 = 0;
    }
    return 0;
}`;
  const { code: out } = liftReexecutableText(src);
  assert.match(out, /v\d+\s*=\s*(?:\(uint32_t\))?\(v\d+\s*\+\s*1\);|\+\+v\d+;/, 'loop counter increment must not be elided before if-continue');
  // Both counters must be updated in the equality branch before continue
  const eqBlock = out.slice(out.indexOf('=='), out.indexOf('return 1;'));
  const updates = eqBlock.match(/(?:v\d+\s*=\s*|\+\+v\d+)/g) || [];
  assert.ok(updates.length >= 2, `expected both loop counter updates preserved before continue, got: ${eqBlock}`);
});

test('liftReexecutableText preserves multi-statement lines in dead-store, constant-prop, and parameter-copy passes', () => {
  // 1. Dead store on a multi-statement line must not delete the trailing return
  const deadMulti = `uint64 f_dead_multi(uint64 a1)
{
    uint64 x1 = 0;
    x1 = 1; return 42;
}`;
  const out1 = liftReexecutableText(deadMulti).code;
  assert.match(out1, /return 42;/, `trailing return on multi-statement line must be preserved, got:
${out1}`);

  // 2. Constant propagation must not substitute an old constant into the second statement of a multi-statement line
  const propMulti = `uint64 f_prop_multi(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x2 = 0;
    x2 = 36;
    x2 = 0; foo(x2);
    return x0;
}`;
  const out2 = liftReexecutableText(propMulti).code;
  assert.doesNotMatch(out2, /foo\(36\)/, `constant propagation must not corrupt foo(x2) after x2 = 0 on same line, got:
${out2}`);
  assert.match(out2, /foo\(v\d+\)/, `foo() must still read the overwritten local, got:
${out2}`);

  // 3. mergeParameterCopies must not clobber a1 when a multi-statement void-call line writes x0 = 0
  const paramMulti = `uint64 f_param_multi(uint64 a1)
{
    uint64 x0 = a1;
    qsort((void *)(uintptr_t)x0, 4, 8, 0); x0 = 0;
    return a1 + x0;
}`;
  const out3 = liftReexecutableText(paramMulti).code;
  assert.doesNotMatch(out3, /;\s*a1\s*=\s*0;/, `parameter a1 must not be overwritten by x0 = 0 on multi-statement line, got:
${out3}`);
  assert.match(out3, /return a1 \+ v\d+;/, `return must still add original a1 and zeroed local, got:
${out3}`);
});

test('liftReexecutableText does not hoist global_XXXX reads across calls or memory writes', () => {
  const src = `uint64 f_global_read(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x1 = 0;
    x1 = global_20040;
    mutate_global();
    return x1;
}`;
  const { code: out } = liftReexecutableText(src);
  assert.match(out, /v\d+\s*=\s*global_20040;/, `global read before call must stay before call, got:
${out}`);
  assert.match(out, /return v\d+;/, `return must use saved local rather than post-call global_20040, got:
${out}`);
});

test('liftReexecutableText preserves qsort size and comparator arguments when emitted before qsort', () => {
  const src = `uint64 func0(uint64 a1, uint64 a2)
{
    uint64 local_sp_0 = 0;
    uint64 local_sp_8 = 0;
    uint32_t local_sp_14 = 0;
    uint64 local_sp_18 = 0;
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x2 = 0;
    uint64 x3 = 0;
    uint64 x29 = 0, x30 = 0;
    local_sp_0 = x29;
    local_sp_8 = x30;
    local_sp_18 = x0;
    local_sp_14 = (uint32_t)x1;
    x3 = (uintptr_t)(&sub_814);
    x2 = 36;
    x1 = local_sp_14;
    x0 = local_sp_18;
    qsort((void *)(uintptr_t)x0, (size_t)x1, (size_t)x2, (int (*)(const void *, const void *))(uintptr_t)x3);
    x29 = local_sp_0;
    x30 = local_sp_8;
    return x0;
}`;
  const { code: out } = liftReexecutableText(src);
  // Conserving the exact uintptr_t assignment is valid when its rank
  // family differs from uint64. Check comparator provenance and actually
  // sort 36-byte records instead of requiring unsafe cross-type inlining.
  const call = out.match(/^\s*qsort\([^;]+;/m)?.[0];
  assert.ok(call && /36/.test(call),out);
  if (!call.includes('&sub_814')) {
    const saved = /\buint64\s+(\w+)\s*=\s*\(uintptr_t\)&sub_814;/.exec(out);
    assert.ok(saved && new RegExp('\\b'+saved[1]+'\\b').test(call),out);
    assert.doesNotMatch(out.slice(saved.index+saved[0].length,out.indexOf(call)),new RegExp('\\b'+saved[1]+'\\s*='),out);
  }
  const cc=['clang','gcc'].find(bin=>spawnSync(bin,['--version'],{timeout:3000}).status===0);
  assert.ok(cc);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-qsort-provenance-'));
  try {
    const exe=path.join(dir,'check');
    const source=`#include <stdint.h>
#include <stdlib.h>
typedef __UINT64_TYPE__ uint64;
struct rec36 { uint32_t key; unsigned char padding[32]; };
_Static_assert(sizeof(struct rec36)==36,"record stride");
static int sub_814(const void *a,const void *b) {
    const struct rec36 *l=a,*r=b;
    return (l->key>r->key)-(l->key<r->key);
}
${out}
int main(void) {
    struct rec36 v[4]={{.key=42},{.key=UINT32_MAX},{.key=0},{.key=3}};
    if(func0((uintptr_t)v,4)!=(uintptr_t)v) return 1;
    if(v[0].key!=0 || v[1].key!=3 || v[2].key!=42 || v[3].key!=UINT32_MAX) return 2;
    return 0;
}`;
    for(const opt of ['-O0','-O2']) {
      const built=spawnSync(cc,['-std=gnu11',opt,'-x','c','-','-o',exe],{input:source,encoding:'utf8'});
      assert.equal(built.status,0,built.stderr+'\n'+out);
      const run=spawnSync(exe,[],{encoding:'utf8'});
      assert.equal(run.status,0,run.stderr+'\n'+out);
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('eliminateDeadAndNops keeps braces balanced when removing unreachable blocks after return', () => {
  const countBraces = (code) => ({
    open: (code.match(/\{/g) || []).length,
    close: (code.match(/\}/g) || []).length,
  });

  // 1. Unreachable `if (...) { ... }` and trailing `return` after an unconditional `return`
  const afterReturn = `int mean2_like(uint64 a1, uint64 a2, uint64 a3, uint64 a4)
{
    uint64 x0 = a1;
    uint64 x2 = a3;
    uint64 x3 = a4;
    if ((int32_t)a3 <= (int32_t)a1) {
        if (x3 != 0)
            *(uint32_t *)(uintptr_t)x3 = (uint32_t)0x989680;
        return (int32_t)x2;
    }
    return (int32_t)x0;
    if (x3 != 0) {
        x0 = 0x989680;
        *(uint32_t *)(uintptr_t)x3 = (uint32_t)x0;
    }
    x0 = (uint32_t)(x2);
    return (int32_t)x0;
}`;
  for (const out of [liftReexecutableText(afterReturn).code, idaStyleText(afterReturn).code]) {
    const b = countBraces(out);
    assert.equal(b.open, b.close, `braces must stay balanced:\n${out}`);
    assert.doesNotMatch(out, /^([ \t]*)return[^;]*;\n\1\}\n\1return/m, `no orphaned closing brace between returns:\n${out}`);
  }

  // 2. Unreachable `if (...) { ... }` inside a switch case before the next case
  const inSwitch = `int switch_dead(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x1 = a2;
    unsigned int __hex_state = 0u;
    while ( __hex_state != 0xFFFFFFFFu )
    {
        switch ( __hex_state )
        {
        case 0u:
            if ( (uint32_t)x0 == 0 )
            {
                if ( (uint32_t)x1 == 0 )
                {
                    return 3;
                    if ( x1 != 0 )
                    {
                        *(uint32_t *)(uintptr_t)x1 = 1;
                    }
                    return 2;
                }
                __hex_state = 1u;
                break;
            }
            return 1;
        case 1u:
            return 4;
        default:
            __hex_state = 0xFFFFFFFFu;
            break;
        }
    }
    return 0;
}`;
  const swOut = liftReexecutableText(inSwitch).code;
  const swBraces = countBraces(swOut);
  assert.equal(swBraces.open, swBraces.close, `switch braces must stay balanced:\n${swOut}`);
  assert.doesNotMatch(swOut, /return 3;\n\s*\}\n\s*return 2;/, `dead block in switch case must be removed cleanly:\n${swOut}`);

  // 3. Unreachable `if (...) { ... }` containing a jump target label must not be partially stripped
  const withLabel = `int label_in_dead(uint64 a1)
{
    uint64 x0 = a1;
    if ((int32_t)x0 > 0)
        goto L_target;
    return 0;
    if (x0 != 0) {
    L_target:
        x0 = 42;
    }
    return (int32_t)x0;
}`;
  const lblOut = liftReexecutableText(withLabel).code;
  const lblBraces = countBraces(lblOut);
  assert.equal(lblBraces.open, lblBraces.close, `braces must stay balanced when dead block has label:\n${lblOut}`);
  assert.match(lblOut, /L_target:/);
});


test('display only: binary search does not gain repeated break lines when lifting an else', () => {
  // Clang -O2 AArch64 binary search, projected through the native raw printer.
  const raw = `#include <stdint.h>
uint32_t search(uint32_t* a1, int32_t a2, uint32_t a3)
{
    uint32_t v1, t1, t2, t4;
    int32_t t5, t6, t7, a3_i32 = a3, t3 = a2 - 1u;
    
    if ( a2 < 1 )
        v1 = 0xFFFFFFFF; // UINT32_MAX
    else {
        t1 = t3;
        t2 = 0;
        while ( 1 ) {
            t4 = (t1 + t2) >> 1;
            t5 = a1[t4];
            if ( t5 == a3 ) {
                v1 = t4;
                break;
            } else {
                t6 = t5 > a3_i32 ? t2 : t4 + 1;
                t7 = t5 > a3_i32 ? t4 - 1 : t1;
                if ( t6 <= t7 ) {
                    t1 = t7;
                    t2 = t6;
                    continue;
                } else {
                    v1 = 0xFFFFFFFF; // UINT32_MAX
                    break;
                }
                break;
            }
            break;
        }
    }
    return v1;
}
`;
  const display = idaStyleText(raw).code;
  assert.doesNotMatch(display, /(?:^ +break;\n){2,}/m);
  assert.equal((display.match(/^ +break;/gm) || []).length, 2);
  assert.match(display, /continue;/);
  assert.match(display, /return v1;/);
  const annotated = raw.replace(/^( {12}break;)$/m, '$1 // loop terminator with note');
  assert.match(idaStyleText(annotated).code, /break; \/\/ loop terminator with note/);
  const strict = idaStyleText(raw, { reexecutable: true }).code;
  assert.match(strict, /break;/);
});

// REG-IDA-CALL-ARGUMENT-LOSS: native temporary folding must not turn
// a fail-closed call into a visually definite zero-argument call.
test('IDA style keeps call-argument loss markers when folding a temporary', () => {
  const call = (fn, args) => `uint64 fn(void)
{
    uint64 call_1;
    call_1 = ${fn}(${args});
    return call_1;
}`;
  for (const _engine of ['wasm', 'js']) {
    const render = (text) => idaStyleText(text, { _engine }).code;
    assert.match(render(call('opaque_call', '/* arguments unknown */')),
      /opaque_call\(\/\* arguments unknown \*\/\)/);
    assert.match(render(call('opaque_call', '7 /* , additional arguments unknown */')),
      /opaque_call\(7 \/\* , additional arguments unknown \*\/\)/);
    assert.match(render(call('opaque_call', '7 /* , varargs unknown */')),
      /opaque_call\(7 \/\* , varargs unknown \*\/\)/);
    const zero = render(call('zero', ''));
    assert.match(zero, /return zero\(\);/);
    assert.doesNotMatch(zero, /unknown/);
    // The same characters inside a real string do not mark an unknown ABI.
    assert.match(render(call('takes_text', '"/* arguments unknown */"')),
      /return takes_text\("\/\* arguments unknown \*\/"\);/);
  }
});

test('REG-IDA-ELSE-BREAK: pruning alone marks a long function as changed', () => {
  const input = ['void f(void)', '{', '    // ' + 'a'.repeat(32769),
    '    while (1)', '    {', '        break;', '        break;', '    }', '}'].join('\n');
  const display = idaStyleText(input, { _engine:'js', ptrArrayPass:false });
  assert.equal(display.applied, true);
  assert.equal(display.code.match(/break;/g)?.length, 1);
});

test('REG-IDA-DECL-INIT-READ: a local read by a declaration keeps its assignment', () => {
  for (const [value, read] of [['frame.local_90', /t2 = frame\.local_90;/], ['&frame.local_88', /t2 = &frame\.local_88;/], ['sub_1(a1)', /t2 = sub_1\(a1\);/]]) {
    const input = `uint64_t sub_2(uint64_t a1)
{
    void* t2;
    uint64_t t3;
    struct stack_frame {
        uint8_t local_90[8];
        uint64_t local_88;
    } frame;

    t2 = ${value};
    hex_s_1 *s_t2 = (hex_s_1 *)t2;
    s_t2->f0 = a1;
    t3 = sub_1(t2);
    return t3 + s_t2->f8;
}`;
    // The declaration is the only reader when the call does not pass t2.
    for (const [_engine, text] of ['wasm', 'js'].flatMap((e) => [[e, input], [e, input.replace('sub_1(t2)', 'sub_1(a1)')]])) {
      const { code } = idaStyleText(text, { _engine });
      assert.match(code, read);
      assert.ok(code.search(read) < code.search(/s_t2 = /), code);
    }
  }
  // The parameter homes were dropped, so the sum of the arguments printed as 0.
  const frame = `uint64 frame_local_sum(uint64 x0, uint64 x1)
{
    uint8_t __hex_stack_frame[64] = { 0 };
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    sp = sp - 32;
    *(uint64 *)((uintptr_t)(sp) + 8) = x0;
    *(uint64 *)((uintptr_t)(sp) + 16) = x1;
    uint64 x8 = *(uint64 *)((uintptr_t)(sp) + 8);
    uint64 x9 = *(uint64 *)((uintptr_t)(sp) + 16);
    sp = sp + 32;
    return x8 + x9;
}`;
  for (const _engine of ['wasm', 'js']) assert.match(idaStyleText(frame, { _engine }).code, /v1 = x0, v2 = x1;/);
});

test('REG-IDA-FNPTR-CAST-PARENS: a function pointer cast to an unknown return type keeps its parentheses', () => {
  for (const _engine of ['wasm', 'js']) {
    for (const type of ['hex_ret_gp2_t (*)(uint64_t)', 'name_t (*)(void*, uint64_t*)']) {
      const text = `uint64_t f(uint64_t a1)\n{\n    hex_ret_gp2_t __ret_1;\n    void* v22;\n    v22 = *(void**)a1;\n    __ret_1 = ((${type})v22)(a1);\n    return __ret_1.r0;\n}`;
      const { code } = liftReexecutableText(text, { _engine });
      const call = code.split('\n').find((line) => line.includes('__ret_1 ='));
      assert.ok(call.replaceAll(' ', '').includes(`((${type})`.replaceAll(' ', '')), `${_engine}: ${call}`);
    }
  }
});

test('readable comparison rewrites never turn a hex floating literal into decimal', () => {
  // Authored comparison table. Values hit radix, signed exponent, no-dot,
  // and length variants as well as normal decimal/hex-integer controls.
  const input = [
    'int comparison_fixture(float a1, double a2, unsigned a3)',
    '{',
    '    if (a1 < 0x1.25p+2f) return 1;',
    '    if (a1 >= 0X1.8P-2F) return 2;',
    '    if (a2 != 0x1p+2) return 3;',
    '    if (a2 <= 0X1P-2) return 4;',
    '    if (a1 == 3.125f) return 5;',
    '    if (a2 > 1.25e+2) return 6;',
    '    if (a2 < 0x1.p+2) return 7;',
    '    if (a2 > 0xabc.defp+13) return 8;',
    '    if (a1 == 0x.4p-2f) return 9;',
    '    if (a2 == 0x2.0p0L) return 10;',
    '    return a3 < 0x22;',
    '}',
  ].join('\n');
  // Force nested tokenizer and formatting adapters off as well: this
  // test must exercise JS even before the generated WASM is rebuilt.
  const previous = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  let transformed, twice;
  try {
    transformed = liftReexecutableText(input, { _engine:'js' });
    twice = liftReexecutableText(transformed.code, { _engine:'js' });
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
  assert.equal(transformed.applied, true);
  assert.equal(twice.code, transformed.code);
  for (const literal of ['0x1.25p+2f', '0X1.8P-2F', '0x1p+2', '0X1P-2', '3.125f', '1.25e+2',
    '0x1.p+2', '0xabc.defp+13', '0x.4p-2f', '0x2.0p0L']) {
    assert.ok(transformed.code.includes(literal), 'the original full token should be preserved: ' + literal);
  }
  assert.match(transformed.code, /a3 < 34\b/);
  const cc = ['clang','gcc'].find(bin => spawnSync(bin, ['--version'], { timeout:3000 }).status === 0);
  assert.ok(cc, 'a local C compiler is required to validate emitted syntax');
  const result = spawnSync(cc, ['-std=c11','-pedantic-errors','-fsyntax-only','-x','c','-'],
    { input:transformed.code + '\n', encoding:'utf8', timeout:5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('REG-FP-DECL-LIST: a relational float test keeps its result for NaN whatever declares the operand', () => {
  // !(b > a) and b <= a differ when either is NaN. The operand is typed by the
  // second name of a declaration list, by an indexed initializer (what a second
  // pass over styled output sees), by a float * element, or by a plain local.
  const bodies = {
    list: ['float v54, v55;', 'v54 = a1[5];', 'v55 = a1[6];', 'note(v54); note(v54); note(v55); note(v55);', 'if ( !(v55 > v54) ) {', 'note(1.0f);', '}'],
    indexed: ['float v1 = a1[5], v2 = a1[6];', 'note(v1); note(v1); note(v2); note(v2);', 'if ( !(v2 > v1) ) {', 'note(1.0f);', '}'],
    element: ['if ( !(a1[6] > a1[5]) ) {', 'note(1.0f);', '}'],
    pointee: ['if ( !(*a2 >= a2[1]) ) {', 'note(1.0f);', '}'],
    looped: ['float v1, v2;', 'int n;', 'n = 0;', 'while ( 1 ) {', 'v1 = a1[n];', 'v2 = a1[n + 1];', 'if ( !(v2 > v1) ) {', 'break;', '}', 'n = n + 1;', '}', 'note((float)n);'],
  };
  const cc = ['clang','gcc'].find(bin => spawnSync(bin, ['--version'], { timeout:3000 }).status === 0);
  assert.ok(cc, 'a local C compiler is required to run the emitted comparisons');
  const sources = [], calls = [];
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const engine of ['js', previous]) {
      if (engine === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = engine;
      for (const [name, lines] of Object.entries(bodies)) {
        const text = `void fixture(float *a1, double *a2)\n{\n${lines.map((x) => '    ' + x).join('\n')}\n}`;
        const styled = idaStyleText(text, engine === 'js' ? { _engine:'js' } : {});
        assert.equal(styled.applied, true, name);
        const id = `${name}_${engine === 'js' ? 'js' : 'auto'}`;
        sources.push(text.replace('fixture', `raw_${id}`), styled.code.replace('fixture', `styled_${id}`));
        calls.push(`check(raw_${id}, styled_${id})`);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
  const program = `#include <math.h>
#include <string.h>
static float seen[2][32]; static int count, side;
static void note(float v) { if (count < 32) seen[side][count++] = v; }
${sources.join('\n')}
static int check(void (*raw)(float *, double *), void (*styled)(float *, double *)) {
  static const float v[4] = { 0.0f, 1.0f, -1.0f, NAN };
  for (int i = 0; i < 4; ++i) for (int j = 0; j < 4; ++j) {
    float a[8] = { 0, 1, 2, 3, 4, v[i], v[j], NAN }; double b[2] = { v[i], v[j] };
    memset(seen, 0, sizeof seen);
    side = 0; count = 0; raw(a, b); int n = count;
    side = 1; count = 0; styled(a, b);
    if (n != count || memcmp(seen[0], seen[1], sizeof seen[0])) return 1;
  }
  return 0;
}
int main(void) { return ${calls.map((c, i) => `(${c} ? ${i + 1} : 0)`).reduce((l, r) => `(${l} ?: ${r})`)}; }
`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-style-nan-'));
  try {
    const exe = path.join(dir, 'check');
    const built = spawnSync(cc, ['-std=gnu11', '-w', '-O1', '-x', 'c', '-o', exe, '-', '-lm'], { input:program, encoding:'utf8' });
    assert.equal(built.status, 0, built.stderr + program);
    const ran = spawnSync(exe, [], { timeout:5000 });
    assert.equal(ran.status, 0, `${calls[ran.status - 1]}\n${program}`);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('folding a braced false arm keeps an interior jump target even on a multi-statement line', () => {
  const original = [
    'int check(int x)', '{', '    if (x) goto target;', '    x += 1;',
    '    if (1 == 0)', '    {', '        x += 4;', '        x += 3; target: return 8;', '    }',
    '    else', '    {', '        x += 10;', '        x += 20;', '    }', '    return x;', '}',
  ].join('\n');
  const styled = idaStyleText(original, { _engine: 'js' }).code;
  assert.match(styled, /\btarget\s*:/, 'a taken goto still owns this target');
  const cc = ['cc', 'clang', 'gcc'].find(bin => spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-layout-label-'));
  try {
    const exe = path.join(dir, 'check');
    const program = styled + '\nint main(void){return check(0) != 31 || check(1) != 8;}\n';
    const built = spawnSync(cc, ['-std=c11', '-x', 'c', '-', '-o', exe], { input: program, encoding:'utf8' });
    assert.equal(built.status, 0, built.stderr);
    assert.equal(spawnSync(exe, [], { timeout:3000 }).status, 0);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('JS styling preserves unordered compares through qualified and long double pointers', () => {
  const previous = globalThis.HEX_ENGINE;
  const variants = [
    ['volatile float *', 'float'], ['float *const', 'float'], ['long double *', 'long double'],
    ['float const *restrict', 'float'], ['const volatile long double *', 'long double'],
    ['double volatile *const', 'double'], ['float *', 'float'], ['double long *', 'long double'],
  ];
  const functions = [], calls = [];
  try {
    globalThis.HEX_ENGINE = 'js';
    for (const [i, [param, scalar]] of variants.entries()) {
      const name = 'case' + i;
      const src = 'int ' + name + '(' + param + ' a1)\n{\n    if (!(a1[1] > a1[0])) return 2;\n    return 3;\n}';
      const native = name + '_raw';
      const r = idaStyleText(src, { _engine:'js' });
      assert.ok(r.applied, param);
      functions.push(src.replace(name, native), r.code);
      calls.push('{ ' + scalar + ' a[3] = {NAN, 1, 2}; if (' + native + '(a) != ' + name + '(a) || '
        + native + '(a+1) != ' + name + '(a+1)) return ' + (i+1) + '; }');
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
  const cc = ['cc', 'clang', 'gcc'].find(bin => spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-fp-qual-'));
  try {
    const exe = path.join(dir, 'check');
    const program = '#include <math.h>\n' + functions.join('\n') + '\nint main(void){\n' + calls.join('\n') + '\nreturn 0;}\n';
    const built = spawnSync(cc, ['-std=c11', '-O1', '-x', 'c', '-', '-o', exe], { input:program, encoding:'utf8' });
    assert.equal(built.status, 0, built.stderr);
    assert.equal(spawnSync(exe, [], { timeout:3000 }).status, 0);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('a braced false condition cannot widen the live scope or erase inline annotations', () => {
  const src = [
    'int local_scope(int x)', '{', '    if (1 == 0)', '    {',
    '        x++; /* keep inline note */ x++;', '        x += 3;', '    }',
    '    else', '    {', '        x++; int x = 8;', '        x++;', '    }', '    return x;', '}',
  ].join('\n');
  const result = idaStyleText(src, { _engine:'js' });
  assert.ok(result.applied);
  assert.match(result.code, /\/\* keep inline note \*\//);
  const cc = ['cc', 'clang', 'gcc'].find(bin => spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-layout-scope-'));
  try {
    const exe = path.join(dir, 'check');
    const program = result.code + '\nint main(void){return local_scope(5) != 6 || local_scope(-1) != 0;}\n';
    const built = spawnSync(cc, ['-std=c11', '-x','c','-', '-o',exe], { input:program, encoding:'utf8' });
    assert.equal(built.status, 0, built.stderr);
    assert.equal(spawnSync(exe, [], { timeout:3000 }).status, 0);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('splitting and reordering declarations does not give two registers to the wrong variable', () => {
  const text = [
    'int f(int val, int a)', '{', '    int p = val, base = a; // x0, x21',
    '    base = g(3);', '    return base + p;', '}',
  ].join('\n');
  for (const options of [{}, { _engine:'js' }]) {
    const out = idaStyleText(text, options);
    assert.ok(out.applied);
    // Keep the annotation only if the original owner/order still exists in one record.
    const annotations = out.code.split('\n').filter(line => /\/\/\s*x0,\s*x21/.test(line));
    assert.ok(annotations.every(line => /\bp\s*=\s*val\s*,\s*base\s*=\s*a\s*;/.test(line)), out.code);
    assert.match(out.code, /return\b/);
  }
});

test('folding a cast under a subscript leaves no parentheses around the pointer', () => {
  const text = `void f(unsigned __int64 a1, unsigned __int64 t2)
{
    unsigned __int64 i, sum;
    float t5, t7;
    sum = t2;
    i = 0;
    t7 = 0.0f;
loc_1:
    t5 = ((float *)sum)[3];
    if ( g(t5, t5) < 7 )
    {
        ++i;
        sum = sum + 8;
        t7 = t7 + t5;
        goto loc_1;
    }
    ((float *)a1)[94] = *(float *)sum + t7;
}`;
  for (const options of [{}, { _engine:'js' }]) {
    const code = idaStyleText(text, options).code;
    assert.match(code, /float \*sum/);
    assert.match(code, /t5 = sum\[3\]/);
  }
});

test('subscript cast folding retains the call before a bracketed result', () => {
  const variants = [
    ['choose ((float *)sum)[3]', 9],
    ['choose /* keep call annotation */ ((float *)sum)[3]', 9],
    ['(*fp) ((float *)sum)[3]', 9],
    ['table[0] ((float *)sum)[3]', 9],
    ['((float *)sum)[3]', 4],
  ];
  const functions = [], calls = [];
  for (const [i, [expr, expected]] of variants.entries()) {
    const name = 'indexed_call_' + i;
    const raw = ['void ' + name + '(unsigned __int64 a1, unsigned __int64 t2)', '{',
      '    unsigned __int64 i, sum;', '    float t5, t7;',
      '    sum = t2;', '    i = 0;', '    t7 = 0.0f;', 'loc_1:', '    t5 = ' + expr + ';',
      '    if ( observe(t5, t5) < 7 )', '    {', '        ++i;',
      '        sum = sum + 8;', '        t7 = t7 + t5;', '        goto loc_1;', '    }',
      '    ((float *)a1)[94] = *(float *)sum + t7;', '}'].join('\n');
    const recs = raw.split('\n').map(line => ({
      code: line.trim(), indent: (line.length - line.trimStart().length) / 4, cmt:'', lits:[],
    }));
    const standalone = rewritePointers(recs, { _engine:'js' }) ?? recs;
    const styled = idaStyleText(raw, { _engine:'js' });
    assert.ok(styled.applied);
    const paths = [standalone.map(r => r.code).join('\n'), styled.code];
    for (const [k, code] of paths.entries()) {
      if (i < variants.length-1) {
        assert.match(code, /(?:choose|\(\*fp\)|table\[0\])(?:\s|\/\*[^*]*\*\/)*\(\s*sum\s*\)\s*\[3\]/, code);
      } else {
        assert.match(code, /t5\s*=\s*sum\[3\]/, code);
      }
      if (i === 1) assert.match(code, /\/\* keep call annotation \*\//);
      const variant = name + '_' + k;
      functions.push(code.replace(name, variant));
      calls.push('observed = 0; ' + variant + '(out, in); if (observed != ' + expected + ') return ' + (i+1) + ';');
    }
  }
  const cc = ['cc','clang','gcc'].find(bin => spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-indexed-call-'));
  try {
    const exe = path.join(dir, 'check');
    const program = '#include <stdint.h>\n#define __int64 long long\nstatic float observed, picked[]={6,7,8,9};\n'
      + 'static float *choose(float *p) { (void)p; return picked; }\n'
      + 'static float *(*fp)(float *) = choose, *(*table[])(float *) = {choose};\n'
      + 'static int observe(float a, float b) { (void)b; observed=a; return 7; }\n'
      + functions.join('\n') + '\nint main(void){float in[]={1,2,3,4},out[95]={0};\n' + calls.join('\n') + '\nreturn 0;}\n';
    const built = spawnSync(cc, ['-std=gnu11','-O2','-x','c','-','-o',exe], { input:program, encoding:'utf8' });
    assert.equal(built.status, 0, built.stderr);
    assert.equal(spawnSync(exe, [], { timeout:3000 }).status, 0);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});


test('typed subscript casts preserve direct and indirect call boundaries through comments', () => {
  const variants = [
    ['return ((float *)p)[3];', 4],
    ['return((float *)p)[3];', 4],
    ['return choose((float *)p)[3];', 9],
    ['return choose ((float *)p)[3];', 9],
    ['return choose /* note */ ((float *)p)[3];', 9],
    ['return choose/**/((float *)p)[3];', 9],
    ['return (*choose) ((float *)p)[3];', 9],
    ['return (*choose) /* note */ ((float *)p)[3];', 9],
    ['return choices[0] ((float *)p)[3];', 9],
    ['return 0 || ((float *)p)[3];', 1],
    ['return ((float *)p)[0] < ((float *)p)[1];', 1],
    ['return n > ((float *)p)[1];', 1],
    ['return (int)(*p) /* keep postfix */ ++;', 1, 2],
    ['return café((float *)p)[3];', 9],
    ['return 描画 ((float *)p)[3];', 9],
  ];
  const functions = [], checks = [];
  for (const [i, [expr, expected, after = 1]] of variants.entries()) {
    const name = 'typed_index_' + i;
    const raw = ['float ' + name + '(float *p, int n)', '{', '    ' + expr, '}'].join('\n');
    const recs = raw.split('\n').map(line => ({
      code: line.trim(), indent: line.startsWith(' ') ? 1 : 0, cmt:'', lits:[],
    }));
    const standalone = rewritePointers(recs, { _engine:'js' }) ?? recs;
    const previous = globalThis.HEX_ENGINE;
    let styled;
    try {
      globalThis.HEX_ENGINE = 'js';
      styled = idaStyleText(raw, { _engine:'js' });
    } finally {
      if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
    }
    assert.ok(styled.applied);
    const paths = [standalone.map(r => r.code).join('\n'), styled.code];
    for (const [k, code] of paths.entries()) {
      if (i === 0 || i === 10) assert.match(code, /return p\[/, code);
      if (i === 11) assert.match(code, /n\s*>\s*p\[1\]/, code);
      if (expr.includes('/*')) assert.ok(code.includes(expr.match(/\/\*.*?\*\//)[0]), code);
      const variant = name + '_' + k;
      functions.push(code.replace(name, variant));
      checks.push('p[0] = 1; if (' + variant + '(p, 4) != ' + expected + ' || p[0] != ' + after + ') return ' + (i+1) + ';');
    }
  }
  const cc = ['cc','clang','gcc'].find(bin => spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-typed-indexed-call-'));
  try {
    const exe = path.join(dir, 'check');
    const program = 'static float locations[] = {6,7,8,9};\n'
      + 'static float *target(float *p) { (void)p; return locations; }\n'
      + 'static float *café(float *p) { return target(p); }\n'
      + 'static float *描画(float *p) { return target(p); }\n'
      + 'static float *(*choose)(float *) = target, *(*choices[])(float *) = {target};\n'
      + functions.join('\n') + '\nint main(void){float p[]={1,2,3,4};\n' + checks.join('\n') + '\nreturn 0;}\n';
    for (const level of ['-O0','-O2']) {
      const built = spawnSync(cc, ['-std=c11',level,'-Werror=int-conversion','-x','c','-','-o',exe], { input:program, encoding:'utf8' });
      assert.equal(built.status, 0, built.stderr);
      assert.equal(spawnSync(exe, [], { timeout:3000 }).status, 0);
    }
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('REG-FP-ARRAY-FNPTR-AND-LDOUBLE: preserves NaN compares through array/fn-ptr and explicit casts on decimal long double', async () => {
  const { isFloatOperandType, floatDeclaratorNames } = await import('../../js/decompiler/ida-structure.js');
  const { tidyExpressions } = await import('../../js/decompiler/ida-expr.js');
  for (const t of ['float[4]', 'double[]', 'float (*)[4]', 'float (*)(int)', 'double (*[2])(void)']) {
    assert.equal(isFloatOperandType(t), true, `expected float operand type: ${t}`);
  }
  assert.deepEqual(floatDeclaratorNames('double (*row)[4];'), ['row']);
  assert.deepEqual(floatDeclaratorNames('float (*fp)(void);'), ['fp']);
  assert.deepEqual(floatDeclaratorNames('float (*fns[2])(int);'), ['fns']);
  assert.deepEqual(floatDeclaratorNames('const double (* const p)(float);'), ['p']);

  const styled = idaStyleText([
    'int f(double (*row)[4], float (*fp)(int), float (*fns[2])(int), int i, float x) {',
    '  if (!(row[0][1] > (double)x)) return 1;',
    '  if (!(fp(i) > 0.0f)) return 2;',
    '  if (!(fns[i](i) <= x)) return 3;',
    '  return 0;',
    '}',
  ].join('\n'), { useWasm: false });
  assert.match(styled.code, /!\s*\(\s*row\[0\]\[1\]\s*>\s*\(double\)x\s*\)/);
  assert.match(styled.code, /!\s*\(\s*fp\(i\)\s*>\s*0\.0f\s*\)/);
  assert.match(styled.code, /!\s*\(\s*fns\[i\]\(i\)\s*<=\s*x\s*\)/);

  for (const lit of ['1.0L', '1.1L', '0.1l', '1e5L']) {
    const recs = [{ kind: 'stmt', code: `return (double)${lit} == ${lit};`, removed: false, blank: false }];
    tidyExpressions({ recs, declRecs: [], params: new Map(), ret: 'int', sigRec: { code: 'int f(void)' }, useWasm: false });
    assert.equal(recs[0].code, `return (double)${lit} == ${lit};`, `cast stripped for ${lit}`);
  }
});

test('#10223: negated FP pointer comparisons with integer bounds preserve unordered results', () => {
  // NaN makes !(x > 0) true but x <= 0 false. No other float operand
  // should be necessary for the parameter to protect the comparison.
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const engine of ['js', 'wasm']) {
      globalThis.HEX_ENGINE = engine;
      for (const type of ['double', 'int']) {
        const styled = idaStyleText([
          `int f(${type} (*row)[4], ${type}(* const fp)(int), ${type} (*fns[2])(int), ${type} values[], int i) {`,
          '  if (!(row[0][1] > 0)) return 1;',
          '  if (!(fp(i) > 0)) return 2;',
          '  if (!(fns[i](i) > 0)) return 3;',
          '  if (!(values[i] > 0)) return 4;',
          '  return 0;',
          '}',
        ].join('\n'), { _engine: engine });
        assert.equal(styled.applied, true);
        const compact = styled.code.replace(/\s/g, '');
        for (const operand of ['row[0][1]', 'fp(i)', 'fns[i](i)', 'values[i]']) {
          const expected = type === 'int' ? `${operand}<=0` : `!(${operand}>0)`;
          assert.ok(compact.includes(expected), `${engine}: ${styled.code}`);
        }
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
});

test('IDA lexical scans distinguish complete groups, quoted delimiters and identifiers', async () => {
  const lex = await import('../../js/decompiler/ida-style-lex.js');
  assert.equal(lex.stripOuterParens(' (( (a) + (b) )) '), '(a) + (b)');
  assert.equal(lex.stripOuterParens('((x)'), '((x)');
  assert.equal(lex.stripOuterParens('(x))'), '(x))');
  assert.equal(lex.stripOuterParens('(f)(x)'), '(f)(x)');
  assert.equal(lex.matchParenBackward('x(y(z))', 6), 1);
  assert.equal(lex.matchParenBackward('x(y))', 4), -1);
  const raw = '(")", (x))';
  assert.equal(lex.matchParen(raw, 0), 2);
  assert.equal(lex.matchParenQuoted(raw, 0), raw.length - 1);
  assert.equal(lex.matchParenQuoted('("unterminated)', 0), -1);
  assert.equal(lex.containsIdentToken('v1 + v_ + _v', 'v'), false);
  assert.equal(lex.containsIdentToken('v1 + (v)', 'v'), true);
  assert.equal(lex.containsIdentToken('v1', ''), false);
});

test('JS display and re-executable cast passes match 12a004e0 for the same inputs', () => {
  const opts = { _engine: 'js', ptrArrayPass: false };
  const cases = [
    [
      'uint32_t sum(uint32_t x, uint32_t y)\n{\n    uint32_t a = (uint32_t)((x + y));\n    return (uint32_t)((a << 2));\n}',
      'unsigned int sum(unsigned int x, unsigned int y)\n{\n    unsigned int a = x + y;\n\n    return a << 2;\n}',
      'uint32_t sum(uint32_t x, uint32_t y)\n{\n    uint32_t a = x + y;\n\n    return a << 2;\n}',
    ],
    [
      'uint64_t add(uint64_t x, uint64_t y)\n{\n    uint64_t z = (uint64_t)(x * y);\n    return (uint64_t)(z + 1ULL);\n}',
      'unsigned __int64 add(unsigned __int64 x, unsigned __int64 y)\n{\n    unsigned __int64 z = x * y;\n\n    return z + 1;\n}',
      'uint64_t add(uint64_t x, uint64_t y)\n{\n    uint64_t z = x * y;\n\n    return z + 1ULL;\n}',
    ],
    [
      'uint64_t copy(uint64_t ptr, uint64_t src, uint32_t n)\n{\n    memcpy((void *)ptr, (const void *)src, (size_t)((n * 2)));\n    return ptr;\n}',
      'void *copy(void *ptr, void *src, unsigned int n)\n{\n    memcpy(ptr, src, n * 2);\n    return ptr;\n}',
      '#include <string.h>\nuint64_t copy(uint64_t ptr, uint64_t src, uint32_t n)\n{\n    memcpy((void *)ptr, (const void *)src, n * 2);\n    return ptr;\n}',
    ],
  ];
  for (const [source, display, reexecutable] of cases) {
    assert.deepEqual(idaStyleText(source, opts), { code: display, applied: true });
    assert.deepEqual(liftReexecutableText(source, opts), { code: reexecutable, applied: true });
  }
});


// REG-IDA-FORWARD-CONVERSION: an assignment is a conversion, not textual
// substitution. In particular u32 -> u64 before a shift changes definedness.
test('REG-IDA-FORWARD-CONVERSION: preserve integer assignment types across forward substitution', () => {
  const fixtures = [
    ['u8', 'uint32_t', 'uint32_t', 'uint8_t', 'a1 + 1', 'x'],
    ['u8cast', 'uint32_t', 'uint32_t', 'uint8_t', '(uint8_t)a1 + 1', 'x'],
    ['u16', 'uint32_t', 'uint32_t', 'uint16_t', 'a1 + 1', 'x >> 8'],
    ['widen', 'uint64_t', 'uint32_t', 'uint64_t', 'a1 + 1', 'x << 34'],
    ['signshift', 'uint32_t', 'int32_t', 'uint32_t', 'a1 | 1', 'x >> 1'],
    ['signextend', 'int64_t', 'uint32_t', 'int32_t', 'a1 | 1', 'x'],
    ['u8multiply', 'uint32_t', 'uint32_t', 'uint8_t', 'a1 + 1', '(uint32_t)x * 3'],
    ['u8cond', 'uint32_t', 'uint32_t', 'uint8_t', 'a1 + 1', 'x == 0'],
    ['cast', 'uint64_t', 'uint64_t', 'uint32_t', '(uint32_t)a1', 'x + 1'],
    ['u32', 'uint64_t', 'uint64_t', 'uint32_t', 'a1 + 1', 'x'],
    ['same', 'uint32_t', 'uint32_t', 'uint32_t', 'a1', 'x + 1'],
    ['same_add', 'uint32_t', 'uint32_t', 'uint32_t', 'a1 + 1', 'x + 1'],
    ['same_sadd', 'int64_t', 'int32_t', 'int32_t', 'a1 / 2 + 1', 'x'],
    ['same_u64', 'uint64_t', 'uint64_t', 'uint64_t', 'a1 + 4294967296ULL', 'x << 34'],
    ['mixed_literal', 'uint64_t', 'uint32_t', 'uint64_t', 'a1 + 2147483648', 'x << 34'],
    ['signed_boolean', 'int64_t', 'uint64_t', 'int32_t', 'a1 > 0x80000000ULL', 'x'],
    ['narrow_call_arg', 'uint64_t', 'uint32_t', 'uint64_t', '(uint32_t)(a1 + 1)', 'x << 34'],
  ];
  const cc = ['clang', 'gcc'].find(bin => spawnSync(bin, ['--version'], {timeout:3000}).status === 0);
  assert.ok(cc, 'a C compiler is required to verify actual results');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-forward-conversion-'));
  try {
    for (const [mode, options] of [['js', {_engine:'js', useWasm:false}], ['native', {autoWasm:true}]]) {
      const sources = [], checks = [];
      for (const [name, ret, src, dst, init, expr] of fixtures) {
        const raw = `${ret} raw_${name}(${src} a1)
{
    ${dst} x;
    x = ${init};
    return ${expr};
}`;
        const styled = liftReexecutableText(raw.replace('raw_', 'styled_'), options).code;
        sources.push(raw, styled);
        checks.push(`if (raw_${name}((${src})n) != styled_${name}((${src})n)) { fprintf(stderr, "${name}: %llu\\n", (unsigned long long)n); return 1; }`);
      }
      // Exact load and direct declared call types restore safe folding,
      // including widening only *after* the uint32_t arithmetic evaluates.
      const rawLoad = `uint32_t raw_load(uint32_t *a1)
{
    uint32_t v1;
    v1 = *a1;
    return v1 + 1;
}`;
      const rawCall = `extern uint32_t forward_supply(uint32_t);
uint32_t raw_call(uint32_t a1)
{
    uint32_t x;
    x = forward_supply(a1);
    return x;
}`;
      const rawWide = `extern uint32_t forward_supply(uint32_t);
uint64_t raw_call_wide(uint32_t a1)
{
    uint64_t x;
    x = forward_supply(a1);
    return x << 34;
}`;
      const styledLoad=liftReexecutableText(rawLoad.replace('raw_','styled_'),options).code;
      const styledCall=liftReexecutableText(rawCall.replace('raw_','styled_'),options).code;
      const styledWide=liftReexecutableText(rawWide.replace('raw_','styled_'),options).code;
      assert.match(styledLoad,/return [^;]*(?:\*a1|a1\[0\])[^;]*;/,mode+": "+styledLoad);
      assert.match(styledCall,/return forward_supply\(a1\);/,mode+": "+styledCall);
      sources.push('uint32_t forward_supply(uint32_t a) { return a ^ UINT32_C(0x12345678); }',rawLoad,styledLoad,rawCall,styledCall,rawWide,styledWide);
      checks.push('uint32_t loaded = (uint32_t)n; if (raw_load(&loaded) != styled_load(&loaded)) return 2;',
        'if (raw_call((uint32_t)n) != styled_call((uint32_t)n)) return 3;',
        'if (raw_call_wide((uint32_t)n) != styled_call_wide((uint32_t)n)) return 4;');
      const source = `#include <stdint.h>
#include <stdio.h>
${sources.join('\n')}
int main(void) {
  const uint64_t edges[] = {0, 1, 127, 128, 254, 255, 256, 65534, 65535, 65536, 0x7fffffff, 0x80000000, 0xffffffff, 0x100000000ULL, UINT64_MAX};
  uint64_t state = 0x12345678;
  for (unsigned i=0; i<10015; ++i) {
    state ^= state << 13; state ^= state >> 7; state ^= state << 17;
    uint64_t n = i<15 ? edges[i] : state;
    ${checks.join('\n')}
  }
  return 0;
}`;
      for (const opt of ['-O0', '-O2']) {
        const exe = path.join(dir, mode + opt);
        const built = spawnSync(cc, ['-std=gnu11', opt, '-fsanitize=undefined', '-fno-sanitize-recover=undefined', '-x', 'c', '-', '-o', exe], {input:source, encoding:'utf8'});
        assert.equal(built.status, 0, built.stderr);
        const run = spawnSync(exe, [], {encoding:'utf8'});
        assert.equal(run.status, 0, mode + opt + ': ' + run.stderr);
      }
    }
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

// REG-IDA-FORWARD-SCOPE (#10314): outer uint64_t a1 is shadowed by
// uint32_t a1. At a2=UINT32_MAX-1, inlining a1+1 into the return before
// converting to x's uint64_t changes 4294967296 to 0. A sign shadow is
// independent: the uint32_t conversion before right shift must stay.
test('REG-IDA-FORWARD-SCOPE: keep conversions with nested shadowed bindings', () => {
  const wide = `uint64_t orig_wide(uint64_t a1, uint32_t a2)
{
    uint64_t x;
    {
        uint32_t a1;
        a1 = a2;
        x = a1 + 1;
        return x + 1;
    }
}`;
  const sign = `uint32_t orig_sign(uint32_t a1, int32_t a2)
{
    uint32_t x;
    {
        int32_t a1;
        a1 = a2;
        x = a1 | 1;
        return x >> 1;
    }
}`;
  // #10314: the inner declaration can be at the same indentation as
  // the outer one. At UINT32_MAX, bypassing the narrowing produces 2^32+1.
  const flat = `uint64_t orig_flat(uint64_t a1)
{
    uint64_t z;
    {
    uint32_t z;
    z = a1 + 1;
    return z + 1;
    }
}`;
  const inFor = `uint64_t orig_for(uint64_t a1, uint32_t a2)
{
    uint64_t x;
    for (uint32_t a1 = a2; a1 == a2; ++a1) {
        x = a1 + 1;
        return x + 1;
    }
    return 0;
}`;
  const cc = ['clang','gcc'].find(bin=>spawnSync(bin,['--version'],{timeout:3000}).status===0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hex-forward-scope-'));
  try {
    for (const [mode,render] of [
      ['js',raw=>liftReexecutableText(raw,{_engine:'js',useWasm:false}).code],
      // Direct native style core exercises the scoped map; the ordinary
      // product may decline this specialized shape before reaching WASM.
      ['native',raw=>idaStyleCoreWasm(raw.split('\n'),{_engine:'wasm',reexecutable:true})?.join('\n')],
    ]) {
      const outputs = [wide,sign,inFor,flat].map(raw=>render(raw.replace('orig_','styled_')));
      assert.ok(outputs.every(x=>typeof x==='string'&&x.length>0),mode);
      const src = '#include <stdint.h>\n'+[wide,sign,inFor,flat,...outputs].join('\n')+`
int main(void) {
    const uint32_t a[] = {0,1,2,0x7fffffffu,0x80000000u,0xfffffffdu,0xfffffffeu,0xffffffffu};
    if (styled_wide(0,0xfffffffeu) != UINT64_C(4294967296)) return 1;
    for (unsigned i=0;i<sizeof(a)/sizeof(a[0]);++i) {
        if (orig_wide(0,a[i]) != styled_wide(0,a[i])) return 2;
        if (orig_sign(0,(int32_t)a[i]) != styled_sign(0,(int32_t)a[i])) return 3;
        if (orig_for(0,a[i]) != styled_for(0,a[i])) return 4;
        if (orig_flat(a[i]) != styled_flat(a[i])) return 5;
    }
    return 0;
}`;
      for (const opt of ['-O0','-O2']) {
        const exe = path.join(dir,mode+opt);
        const built = spawnSync(cc,['-std=c11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined','-x','c','-','-o',exe],{input:src,encoding:'utf8'});
        assert.equal(built.status,0,built.stderr+'\n'+src);
        const run = spawnSync(exe,[],{encoding:'utf8'});
        assert.equal(run.status,0,mode+opt+': '+run.stderr+'\n'+outputs.join('\n'));
      }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

// REG-IDA-FORWARD-TYPE-OBSERVABLE (#10314): an equal bit width does not
// imply C type identity. Mandatory volatile evaluation must not move into
// the skipped arm of &&, even when the expression has type int.
test('REG-IDA-FORWARD-TYPE-OBSERVABLE: preserve rank identity and mandatory loads', () => {
  const raw = [
    `int raw_not(volatile unsigned int *p, int gate)
{
    int x;
    x = !*p;
    return gate && x;
}`,
    `int raw_compare(volatile unsigned int *p, int gate)
{
    int x;
    x = *p != 0;
    return gate && x;
}`,
    `int raw_rank(long long a)
{
    long x;
    x = a + 1;
    return _Generic(x, long:1, long long:2);
}`,
    `extern int forward_effect(void);
unsigned long raw_size(void)
{
    int x;
    x = forward_effect();
    return sizeof(x);
}`,
    `extern int forward_effect(void);
int raw_constant(void)
{
    int x;
    x = forward_effect();
    return __builtin_constant_p(x);
}`,
    `extern int forward_effect(void);
int raw_choose(void)
{
    int x;
    x = forward_effect();
    return __builtin_choose_expr(0,x,0);
}`,
    `extern int forward_opaque(int);
#define forward_opaque(x) (0)
extern int forward_effect(void);
int raw_macro(void)
{
    int x;
    x = forward_effect();
    return forward_opaque(x);
}
#undef forward_opaque`,
    `extern int forward_sink(int);
extern int forward_effect(void);
int raw_declared(void)
{
    int x;
    x = forward_effect();
    return forward_sink(x);
}`,
    // #10314: a directive inside a function still replaces later calls.
    `extern int forward_sink(int);
extern int forward_effect(void);
int raw_body_macro(void)
{
#define forward_sink(x) sizeof(x)
    int x;
    x = forward_effect();
    return forward_sink(x);
}
#undef forward_sink`,
  ];
  const cc = ['clang','gcc'].find(bin=>spawnSync(bin,['--version'],{timeout:3000}).status===0);
  assert.ok(cc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hex-forward-observable-'));
  try {
    for (const [mode,options] of [['js',{_engine:'js',useWasm:false}],['native',{autoWasm:true}]]) {
      const styled = raw.map(code=>liftReexecutableText(code.replace('raw_','styled_'),options).code);
      for (const i of [4,5,6,8]) assert.match(styled[i],/= forward_effect\(\);/,mode+": "+styled[i]);
      assert.match(styled[7],/return forward_sink\(forward_effect\(\)\);/,mode+": "+styled[7]);
      // Positive numeric controls use accessible memory. Only separate POSIX
      // subprocess fault probes use mapped, then protected memory to observe
      // whether a mandatory load really executed even when gate is zero.
      const src = `#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <unistd.h>
static int effects;
int forward_effect(void) { ++effects; return 5; }
int forward_sink(int x) { return x+2; }
` + [...raw,...styled].join('\n') + `
int main(int argc,char **argv) {
    volatile unsigned int u=0;
    if(argc<2) {
        for(unsigned n=0;n<2;n++) {
            u=n;
            for(int gate=0;gate<2;gate++) {
                if(raw_not(&u,gate)!=styled_not(&u,gate)) return 1;
                if(raw_compare(&u,gate)!=styled_compare(&u,gate)) return 2;
            }
        }
        if(raw_rank(10)!=1 || styled_rank(10)!=1) return 3;
        effects=0; if(raw_size()!=sizeof(int) || effects!=1) return 4;
        effects=0; if(styled_size()!=sizeof(int) || effects!=1) return 5;
        effects=0; int expected=raw_constant(); if(effects!=1) return 7;
        effects=0; if(styled_constant()!=expected || effects!=1) return 8;
        effects=0; if(raw_choose()!=0 || effects!=1) return 9;
        effects=0; if(styled_choose()!=0 || effects!=1) return 10;
        effects=0; if(raw_macro()!=0 || effects!=1) return 11;
        effects=0; if(styled_macro()!=0 || effects!=1) return 12;
        effects=0; if(raw_declared()!=7 || effects!=1) return 13;
        effects=0; if(styled_declared()!=7 || effects!=1) return 14;
        effects=0; if(raw_body_macro()!=sizeof(int) || effects!=1) return 15;
        effects=0; if(styled_body_macro()!=sizeof(int) || effects!=1) return 16;
        return 0;
    }
    const struct rlimit no_core={0,0};
    if(setrlimit(RLIMIT_CORE,&no_core)!=0) return 6;
    long page=sysconf(_SC_PAGESIZE);
    void *v=mmap(0,(size_t)page,PROT_READ|PROT_WRITE,MAP_PRIVATE|MAP_ANONYMOUS,-1,0);
    if(v==MAP_FAILED || mprotect(v,(size_t)page,PROT_NONE)!=0) return 6;
    volatile unsigned int *p=v;
    if(argv[1][0]=='0') return raw_not(p,0);
    if(argv[1][0]=='1') return styled_not(p,0);
    if(argv[1][0]=='2') return raw_compare(p,0);
    return styled_compare(p,0);
}`;
      for(const opt of ['-O0','-O2']) {
        const exe=path.join(dir,mode+opt);
        const built=spawnSync(cc,['-std=gnu11',opt,'-x','c','-','-o',exe], {input:src,encoding:'utf8'});
        assert.equal(built.status,0,built.stderr+'\n'+src);
        const positive=spawnSync(exe,[],{encoding:'utf8'});
        assert.equal(positive.status,0,mode+opt+': '+positive.stderr+'\n'+styled.join('\n'));
        for(const [original,generated] of [['0','1'],['2','3']]) {
          const baseline=spawnSync(exe,[original],{encoding:'utf8'});
          const lifted=spawnSync(exe,[generated],{encoding:'utf8'});
          assert.ok(['SIGSEGV','SIGBUS'].includes(baseline.signal),mode+opt+': mandatory original load did not fault');
          assert.equal(lifted.signal,baseline.signal,mode+opt+': lost mandatory lifted load');
        }
      }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

// REG-IDA-FORWARD-READ-ORDER (#10314): a locally assigned value is not an
// lvalue expression, and a call's effects must precede a sibling global
// read. The old relaxed proof emitted `(a+b)++` and `consume(effect(),g)`.
test('REG-IDA-FORWARD-READ-ORDER: preserve lvalues and sequencing before observing globals', () => {
  const assignments=['t++','++t','t += 1','(t = 7)','t-- + 1','t*2'];
  const raw=assignments.map((use,i)=>`int raw_lv${i}(int a,int b)
{
    int t;
    t = a + b;
    return ${use};
}`);
  raw.push(`extern int order_effect(void);
extern int order_consume(int,int);
extern int order_global;
int raw_order(void)
{
    int x;
    x = order_effect();
    return order_consume(x,order_global);
}`,
  `extern int order_effect(void);
extern int order_consume(int,int);
int raw_literal_order(void)
{
    int x;
    x = order_effect();
    return order_consume(x,3);
}`);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-forward-order-'));
  try {
    for(const [mode,opts] of [['js',{_engine:'js',useWasm:false}],['native',{autoWasm:true}]]) {
      const styled=raw.map(code=>liftReexecutableText(code.replace('raw_','styled_'),opts).code);
      for(let i=0;i<5;++i) assert.match(styled[i],/int\s+\w+\s*=\s*a\s*\+\s*b;/,mode+': '+styled[i]);
      assert.match(styled[5],/return \(a \+ b\) \* 2;/,mode+': '+styled[5]);
      // Expected actual read after the effect, not compiler argument order.
      assert.match(styled[6],/= order_effect\(\);/,mode+': '+styled[6]);
      assert.match(styled[7],/return order_consume\(order_effect\(\), 3\);/,mode+': '+styled[7]);
      const checks=assignments.map((_,i)=>`if(raw_lv${i}(a,b)!=styled_lv${i}(a,b)) return ${i+1};`).join('\n');
      const src=`#include <stdint.h>
int order_global=1;
static int calls=0;
int order_effect(void) { ++calls; order_global=9; return 3; }
int order_consume(int a,int b) { return 100*a+b; }
${raw.join('\n')}
${styled.join('\n')}
int main(void) {
  for(int a=-4;a<=4;++a) for(int b=-4;b<=4;++b) { ${checks} }
  calls=0; order_global=1; if(raw_order()!=309 || calls!=1 || order_global!=9) return 7;
  calls=0; order_global=1; if(styled_order()!=309 || calls!=1 || order_global!=9) return 8;
  calls=0; order_global=1; if(raw_literal_order()!=303 || calls!=1 || order_global!=9) return 9;
  calls=0; order_global=1; if(styled_literal_order()!=303 || calls!=1 || order_global!=9) return 10;
  return 0;
}`;
      for(const opt of ['-O0','-O2']) {
        const exe=path.join(dir,mode+opt);
        // GCC's right-to-left argument evaluation reproduces the old 301
        // observation at both optimization levels, so require GCC here.
        const built=spawnSync('gcc',['-std=c11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined','-x','c','-','-o',exe],{input:src,encoding:'utf8'});
        assert.equal(built.status,0,built.stderr+'\n'+src);
        const run=spawnSync(exe,[],{encoding:'utf8'});
        assert.equal(run.status,0,mode+opt+': '+run.stderr+'\n'+styled.join('\n'));
      }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

// REG-IDA-FORWARD-ADJACENT (#10314): mutate(&a), pointer stores and even
// intervening declaration initializers can alter a dependency of a+b
// without a direct syntactic write to a. Reproduce the actual 7 vs 23.
test('REG-IDA-FORWARD-ADJACENT: keep value before intervening alias effects', () => {
  const fragments=[
    'int t;\n    t = a + b;\n    mutate(&a);\n    return t;',
    'int *p = &a;\n    int t;\n    t = a + b;\n    *p = 19;\n    return t;',
    'int t;\n    t = a + b;\n    int z = mutate(&a);\n    return t + z;',
    'int t;\n    t = a + b;\n    return t * 2;',
  ];
  const raw=fragments.map((text,i)=>`extern int mutate(int *);
int raw_adj${i}(int a,int b)
{
    ${text}
}`);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-forward-adjacent-'));
  try {
    for (const [mode,options] of [['js',{_engine:'js',useWasm:false}],['native',{autoWasm:true}]]) {
      const styled=raw.map(src=>liftReexecutableText(src.replace('raw_','styled_'),options).code);
      for(const out of styled.slice(0,3)) assert.match(out,/\b\w+\s*=\s*a\s*\+\s*b;/,out);
      assert.match(styled[3],/return \(a \+ b\) \* 2;/,styled[3]);
      const checks=raw.map((_,i)=>`if(raw_adj${i}(a,b)!=styled_adj${i}(a,b)) return ${i+1};`).join('\n');
      const src=`#include <stdint.h>
int mutate(int *p) { *p=19; return 2; }
${raw.join('\n')}
${styled.join('\n')}
int main(void) {
  if(styled_adj0(3,4)!=7 || styled_adj1(3,4)!=7 || styled_adj2(3,4)!=9) return 5;
  for(int a=-4;a<=4;++a) for(int b=-4;b<=4;++b) { ${checks} }
  return 0;
}`;
      for(const opt of ['-O0','-O2']) {
        const exe=path.join(dir,mode+opt);
        const built=spawnSync('gcc',['-std=c11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined','-x','c','-','-o',exe],{input:src,encoding:'utf8'});
        assert.equal(built.status,0,built.stderr+'\n'+src);
        const run=spawnSync(exe,[],{encoding:'utf8'});
        assert.equal(run.status,0,mode+opt+': '+run.stderr+'\n'+styled.join('\n'));
      }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('REG-IDA-HELPER-GUARDS preserves compile directives across function boundaries', () => {
  const src = `#ifndef HEX_TEST_LOAD
#define HEX_TEST_LOAD
static inline unsigned load(unsigned x)
{
    return x;
}
#endif
#ifndef HEX_TEST_ADD
#define HEX_TEST_ADD
static inline unsigned add(unsigned x)
{
    return load(x) + 1;
}
#endif
unsigned target(unsigned x)
{
    return add(x);
}`;
  for (const _engine of ['js', 'wasm']) {
    const full = idaStyleText(src, { _engine, hideHelpers: false, hideCompilePrelude: false });
    assert.equal(full.applied, true);
    assert.deepEqual(full.code.match(/^#.*$/gm), src.match(/^#.*$/gm));
    assert.match(full.code, /static inline unsigned load\(/);
    assert.match(full.code, /static inline unsigned add\(/);
    const built = spawnSync('cc', ['-std=gnu11', '-fsyntax-only', '-x', 'c', '-'], { input: full.code, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const hidden = idaStyleText(src, { _engine, hideHelpers: false }).code;
    assert.doesNotMatch(hidden, /^#/m);
    assert.match(hidden, /target\(/);
  }
});
