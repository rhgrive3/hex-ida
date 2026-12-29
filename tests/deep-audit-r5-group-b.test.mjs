import test from 'node:test';
import assert from 'node:assert/strict';
import { idaStyleText, matchMagicDivision } from '../js/decompiler/ida-style.js';

// ---------------------------------------------------------------------------
// R5-T05-1: flagComparison must preserve C operator precedence and 32-bit
// truncation across tst, sub, and add producers without breaking exact temps
// ---------------------------------------------------------------------------
test('R5-T05-1: TST with bitwise & preserves parentheses and 32-bit width', () => {
  const src = `uint64_t f(uint64_t a1)
{
    uint32_t __hex_nzcv = 0u;
    uint64_t x0 = a1;
    { uint32_t __tr = x0 & 0xff; __hex_nzcv = (((__tr >> 31) & 1u) << 3) | ((__tr == 0u) ? 4u : 0u); }
    if (((__hex_nzcv & 4u) != 0u)) {
        return 1;
    }
    return 0;
}`;
  const out = idaStyleText(src).code;
  assert.doesNotMatch(out, /__hex_nzcv/);
  assert.doesNotMatch(out, /a1\s*&\s*0xff\s*==\s*0/, 'must not emit unparenthesized bitwise-& before ==');
  // R5-T05-1: the formatter now folds boolean returns and carries the
  // unsigned word width on the parameter instead of a redundant cast.
  assert.match(out, /^unsigned __int64 f\(unsigned int a1\)$/m);
  assert.match(out, /^    return \(a1 & 0xff\) == 0;$/m);
});

test('R5-T05-1: 32-bit SUB on 64-bit variables preserves 32-bit truncation when vars stay 64-bit', () => {
  const src = `uint64_t g(uint64_t a1, uint64_t a2)
{
    uint32_t __hex_nzcv = 0u;
    uint64_t x0 = a1;
    uint64_t x1 = a2;
    { uint32_t __ca = x0, __cb = x1; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u); }
    if (((__hex_nzcv & 4u) != 0u)) {
        return x0;
    }
    return x1;
}`;
  const out = idaStyleText(src).code;
  assert.doesNotMatch(out, /__hex_nzcv/);
  assert.match(out, /unsigned __int64 g\(unsigned __int64 a1, unsigned __int64 a2\)/);
  assert.match(out, /^    return \(unsigned int\)a1 == \(unsigned int\)a2 \? a1 : a2;$/m);
});

test('R5-T05-1: 64-bit SUB/ADD compound operands preserve C operator precedence', () => {
  const subEqSrc = `uint64_t h(uint64_t a1, uint64_t a2)
{
    uint32_t __hex_nzcv = 0u;
    uint64_t x0 = a1;
    uint64_t x1 = a2;
    { uint64_t __ca = x0 + 1, __cb = x1 & 0xf; uint64_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u); }
    if (((__hex_nzcv & 4u) != 0u)) {
        return 1;
    }
    return 0;
}`;
  const subEqOut = idaStyleText(subEqSrc).code;
  assert.doesNotMatch(subEqOut, /__hex_nzcv/);
  assert.match(subEqOut, /^unsigned __int64 h\(unsigned __int64 a1, unsigned int a2\)$/m);
  assert.match(subEqOut, /^    return a1 \+ 1 == \(a2 & 0xf\);$/m);

  const subMiSrc = `uint64_t m(uint64_t a1, uint64_t a2, uint64_t a3)
{
    uint32_t __hex_nzcv = 0u;
    uint64_t x0 = a1;
    uint64_t x1 = a2;
    uint64_t x2 = a3;
    { uint64_t __ca = x0, __cb = x1 - x2; uint64_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 63) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u); }
    if (((__hex_nzcv & 8u) != 0u)) {
        return 1;
    }
    return 0;
}`;
  const subMiOut = idaStyleText(subMiSrc).code;
  assert.doesNotMatch(subMiOut, /__hex_nzcv/);
  assert.match(subMiOut, /a1 - \(a2 - a3\)/);

  const addEqSrc = `uint64_t p(uint64_t a1, uint64_t a2)
{
    uint32_t __hex_nzcv = 0u;
    uint64_t x0 = a1;
    uint64_t x1 = a2;
    { uint32_t __ca = x0 & 0xf, __cb = x1 | 1; uint32_t __cr = __ca + __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__cr < __ca) ? 2u : 0u); }
    if (((__hex_nzcv & 4u) != 0u)) {
        return 1;
    }
    return 0;
}`;
  const addEqOut = idaStyleText(addEqSrc).code;
  assert.doesNotMatch(addEqOut, /__hex_nzcv/);
  assert.match(addEqOut, /^unsigned __int64 p\(unsigned int a1, unsigned int a2\)$/m);
  assert.match(addEqOut, /^    return \(a1 & 0xf\) \+ \(a2 \| 1\) == 0;$/m);
});

// ---------------------------------------------------------------------------
// R5-T05-2: matchMagicDivision must not infinitely recurse on unparenthesized
// `>> 32 >> k` expressions, while still recovering valid magic divisions
// ---------------------------------------------------------------------------
test('R5-T05-2: matchMagicDivision terminates safely on unparenthesized >> 32 >> k and preserves valid divisions', () => {
  assert.equal(
    matchMagicDivision('(int)((uint64_t)x * 0x55555556 >> 32 >> 1)'),
    null,
    'unparenthesized >> 32 >> k must return null without stack overflow',
  );
  assert.equal(
    matchMagicDivision('(int)((uint64_t)x * 0xCCCCCCCD >> 32U >> 3)'),
    null,
    'non-matching >> 32U >> k must return null without stack overflow',
  );
  // Positive controls: valid magic divisions still recover
  assert.equal(
    matchMagicDivision('((uint64_t)(uint32_t)x * 0xCCCCCCCDULL) >> 35'),
    '(uint32_t)((uint32_t)x / 10)',
  );
  assert.equal(
    matchMagicDivision('((int)((uint64_t)((int64_t)(int32_t)x * 0x66666667LL) >> 32) >> 2) - ((int32_t)x >> 31)'),
    '(uint32_t)((int32_t)x / 10)',
  );
});
