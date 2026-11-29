import test from 'node:test';
import assert from 'node:assert/strict';

import { idaStyleText } from '../js/decompiler/ida-style.js';
import { explainDecompiledLine } from '../js/decompiler/line-notes.js';

// ---------------------------------------------------------------------------
// R4-T05-1: retypePointers must not double-count derefBare/ptrCast + cmpZero
// ---------------------------------------------------------------------------
test('R4-T05-1: retypePointers rejects pointer retyping when *(T *)X == 0 hides an uncovered arithmetic use', () => {
  const src = `unsigned __int64 f(unsigned __int64 a1)
{
    if (*(int *)a1 == 0)
        return a1 + 4;
    return 0;
}`;
  const out = idaStyleText(src).code;
  assert.match(out, /unsigned __int64 a1/, 'a1 must stay unsigned __int64 when a1 + 4 is uncovered');
  assert.doesNotMatch(out, /int \*a1/, 'a1 must not be retyped to int *a1');

  // Short variable name `i` inside `*(int *)i == 0` with uncovered `i + 4`
  const shortVarSrc = `unsigned __int64 g(unsigned __int64 i)
{
    if (*(int *)i == 0)
        return i + 4;
    return 0;
}`;
  const shortOut = idaStyleText(shortVarSrc).code;
  assert.match(shortOut, /unsigned __int64 i/, 'short variable i must stay unsigned __int64');
  assert.doesNotMatch(shortOut, /int \*i/);

  // Arithmetic comparison `b + a1 == 0` must not be counted as a null-pointer check
  const arithCmpSrc = `int h(unsigned __int64 a1, unsigned __int64 a2)
{
    if (a2 + a1 == 0)
        return *(int *)a1;
    return 0;
}`;
  const arithOut = idaStyleText(arithCmpSrc).code;
  assert.match(arithOut, /unsigned __int64 a1/, 'a2 + a1 == 0 must not count as a null check');
  assert.doesNotMatch(arithOut, /int \*a1/);

  // Positive control: genuine pointer-only uses (including standalone `a1 == 0` and short name `i`) still retype
  const validSrc = `int ok(unsigned __int64 i)
{
    if (i == 0)
        return 0;
    return *(int *)i + *(int *)(i + 4);
}`;
  const validOut = idaStyleText(validSrc).code;
  assert.match(validOut, /int \*i/, 'valid pointer parameter i must still be retyped to int *i');
  assert.match(validOut, /\*i \+ i\[1\]/);
});

// ---------------------------------------------------------------------------
// R4-T05-2: foldConstantTernaries must truncate literal to cast width
// ---------------------------------------------------------------------------
test('R4-T05-2: foldConstantTernaries respects 32-bit and 64-bit cast widths before != 0 / == 0', () => {
  const srcNe = `int f(int a1, int a2)
{
    return ((uint32_t)0x100000000ULL != 0 ? a1 : a2);
}`;
  const outNe = idaStyleText(srcNe).code;
  assert.match(outNe, /return a2;/, '(uint32_t)0x100000000ULL is 0 so != 0 must pick false arm a2');
  assert.doesNotMatch(outNe, /return a1;/);

  const srcEq = `int g(int a1, int a2)
{
    return ((int)0x100000000ULL == 0 ? a1 : a2);
}`;
  const outEq = idaStyleText(srcEq).code;
  assert.match(outEq, /return a1;/, '(int)0x100000000ULL is 0 so == 0 must pick true arm a1');

  // Positive control: non-zero low 32 bits still picks true arm for != 0
  const srcNonZero = `int h(int a1, int a2)
{
    return ((uint32_t)0x100000001ULL != 0 ? a1 : a2);
}`;
  assert.match(idaStyleText(srcNonZero).code, /return a1;/);
});

// ---------------------------------------------------------------------------
// R4-T05-3: foldConditionFlags must not fold pre-loop producer across loop back-edge
// ---------------------------------------------------------------------------
test('R4-T05-3: foldConditionFlags refuses pre-loop producer folded into do-loop body or while-header', () => {
  const doLoopSrc = `int h(uint32_t a1, uint32_t a2)
{
    uint32_t __hex_nzcv = 0u;
    uint32_t x0 = a1;
    uint32_t x1 = a2;
    { uint32_t __ca = x0, __cb = 1u; uint32_t __cr = __ca - __cb; __hex_nzcv = ((__cr == 0u ? 4u : 0u) | (__ca >= __cb ? 2u : 0u)); }
    do {
        if (((__hex_nzcv & 4u) != 0u)) {
            return 1;
        }
        x0 = x0 + 1u;
        { uint32_t __ca = x1, __cb = 2u; uint32_t __cr = __ca - __cb; __hex_nzcv = ((__cr == 0u ? 4u : 0u) | (__ca >= __cb ? 2u : 0u)); }
        x1 = x1 - 1u;
    } while (x1 != 0u);
    return 0;
}`;
  const doOut = idaStyleText(doLoopSrc).code;
  assert.match(doOut, /__hex_nzcv/, 'pre-loop producer must not be folded across do-loop entry');

  const whileHeaderSrc = `int w(uint32_t a1)
{
    uint32_t __hex_nzcv = 0u;
    uint32_t x0 = a1;
    { uint32_t __ca = x0, __cb = 0u; uint32_t __cr = __ca - __cb; __hex_nzcv = ((__cr == 0u ? 4u : 0u) | (__ca >= __cb ? 2u : 0u)); }
    while (((__hex_nzcv & 4u) == 0u)) {
        x0 = x0 - 1u;
        { uint32_t __ca = x0, __cb = 0u; uint32_t __cr = __ca - __cb; __hex_nzcv = ((__cr == 0u ? 4u : 0u) | (__ca >= __cb ? 2u : 0u)); }
    }
    return 0;
}`;
  const whileOut = idaStyleText(whileHeaderSrc).code;
  assert.match(whileOut, /__hex_nzcv/, 'pre-loop producer must not be folded into while-loop header condition');

  // Positive control: loopCloser (`} while (__hex_nzcv...);` produced inside the do body) still folds
  const loopCloserSrc = `uint32_t c(uint32_t a1)
{
    uint32_t __hex_nzcv = 0u;
    uint32_t x0 = a1;
    do {
        x0 = x0 - 1u;
        { uint32_t __ca = x0, __cb = 0u; uint32_t __cr = __ca - __cb; __hex_nzcv = ((__cr == 0u ? 4u : 0u) | (__ca >= __cb ? 2u : 0u)); }
    } while (((__hex_nzcv & 4u) == 0u));
    return x0;
}`;
  const closerOut = idaStyleText(loopCloserSrc).code;
  assert.doesNotMatch(closerOut, /__hex_nzcv/, 'do-body producer feeding its own } while (...) closer must still fold');
});

// ---------------------------------------------------------------------------
// R4-T05-4: string literal lookup must scan past earlier non-string hex literals
// ---------------------------------------------------------------------------
test('R4-T05-4: line-notes and ida-style find string addresses after an earlier non-string hex literal', () => {
  const stringAt = (lit) => (lit.toLowerCase().startsWith('0x3b8') ? 'hello' : null);

  const note = explainDecompiledLine('*(uint64_t *)(x0 + 0x100) = 0x3b8ULL;', { stringAt });
  assert.ok(note && note.en.includes('"hello"') && note.ja.includes('"hello"'), `expected string note for 0x3b8ULL, got ${JSON.stringify(note)}`);

  const idaSrc = `void s(uint64_t a1, uint64_t a2)
{
    uint64_t x0 = a1 + 0x100;
    if (a2 == 0x200)
        x0 = 0x3b8ULL;
    *(uint64_t *)a1 = x0;
}`;
  const idaOut = idaStyleText(idaSrc, { stringAt }).code;
  assert.match(idaOut, /\/\/ "hello"/, 'ida-style must annotate 0x3b8 even when other hex literals appear');

  const sameLineSrc = `uint64_t t(uint64_t a1)
{
    return (a1 & 0x100ULL) ? 0x3b8ULL : 0ULL;
}`;
  const sameLineOut = idaStyleText(sameLineSrc, { stringAt }).code;
  assert.match(sameLineOut, /\/\/ "hello"/, 'ida-style must scan past 0x100 to annotate 0x3b8 on the same line');
});
