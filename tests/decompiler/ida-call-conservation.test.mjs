// The display stage must show every call of the decompiler text.
//   REG-IDA-MESSAGE-SEND-IS-CALL   (js/decompiler/ida-style-lex.js, cpp/src/decompiler/ida_message_send.hpp)
//   REG-IDA-HIDDEN-ENTRY-CALLS     (ida-style.js hasHiddenEntry, ida-webs.js linkHiddenEntries, ida-structure.js)
//   REG-IDA-DISCARDED-PURE-VALUE   (ida-style.js isDiscardedPureStmt)
//   REG-IDA-REPEATED-COMPARE-COMMENT (ida-compare-comments.js)
//   REG-CLEAN-ARC-PROTOTYPE        (apple-arc-swift-pass.js, clean_view_wasm.cpp)
// Inputs are cut from real functions of bainary-test; every case runs on the
// JS passes and on the WASM core.
import assert from 'node:assert/strict';
import test from 'node:test';
import { hasMessageSend, isWholeMessageSend } from '../../js/decompiler/ida-style-lex.js';
import { hideRepeatedCompareComments } from '../../js/decompiler/ida-compare-comments.js';
import { formatCleanViewLines } from '../../js/decompiler/clean-view.js';
import { idaStyleLines, idaStyleText } from '../../js/decompiler/ida-style.js';

function show(engine, body, { sig = 'uint64 f(uint64 a1, uint64 a2, uint64 a3)' } = {}) {
  const before = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = engine;
  try {
    const src = [sig, '{', ...body.trim().split('\n').map((l) => `    ${l}`), '}'].join('\n');
    const out = idaStyleText(src, { hideCompilePrelude: true });
    return typeof out === 'string' ? out : out.code ?? out.text;
  } finally {
    if (before === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = before;
  }
}
const count = (text, needle) => text.split(needle).length - 1;

test('a message send is told apart from a subscript', () => {
  for (const s of ['[x init]', '[x setA:y]', '[[a b] c:d e:f]', '[objc_alloc(g) init]', 'v + (id)[x y]', 'return [x y]', '["a b" length]']) {
    assert.equal(hasMessageSend(s), true, s);
  }
  for (const s of ['a[i]', 'a[i + n]', 'f(x)[i]', 'a[i][j + k]', '((_QWORD *)a1)[c ? x : y]', '"[x init]"', 'a[b * c]', '']) {
    assert.equal(hasMessageSend(s), false, s);
  }
  assert.equal(isWholeMessageSend('[a b]'), true);
  assert.equal(isWholeMessageSend('[a b] + 1'), false);
});

for (const engine of ['js', 'wasm']) {
  // 0x1016f94f0
  test(`${engine}: a message whose result is unused stays`, () => {
    const out = show(engine, `
uint64 x0_8;
uint64 x0_9;
uint64 x20;
x20 = [a1 init];
x0_8 = [x20 setSdkPackage:a2];
x0_9 = [x20 setActivityKind:a3];
return x20;`);
    assert.equal(count(out, 'setSdkPackage:a2]'), 1, out);
    assert.equal(count(out, 'setActivityKind:a3]'), 1, out);
    assert.equal(count(out, 'init]'), 1, out);
  });

  test(`${engine}: a message is not moved across another one, and nests into the next`, () => {
    const crossed = show(engine, `
uint64 x20;
uint64 x21;
x20 = [a1 count];
x21 = [a1 removeAll];
return x20 + x21;`);
    assert.ok(crossed.indexOf('count]') < crossed.indexOf('removeAll]'), crossed);
    const nested = show(engine, `
uint64 x20;
uint64 x21;
x20 = [a1 parameters];
x21 = [x20 objectForKey:a2];
return x21;`);
    assert.match(nested, /return \[\[a1 parameters\] objectForKey:a2\];/);
  });

  // 0x1012c42e8
  test(`${engine}: the cases of an unresolved indirect branch stay`, () => {
    const out = show(engine, `
uint64 x0;
uint64 x19;
uint64 x8;
x19 = a1 + 16;
x8 = a2 - 1;
if (x8 > 7) goto loc_10;
__asm("br x9");
goto loc_20;
x0 = sub_1012C4418(x19, a2);
if (x0 == 0) goto loc_10;
goto loc_20;
*(uint64_t *)(uintptr_t)(x19) = 5;
goto loc_20;
loc_10:
x0 = sub_10137ACE8(a2, a3);
loc_20:
return a3;`);
    assert.equal(count(out, 'sub_1012C4418('), 1, out);
    assert.equal(count(out, 'sub_10137ACE8('), 1, out);
    assert.match(out, /= 5;/); // a store is a side effect too
    // the register read behind the branch is the one written before it
    const arg = /sub_1012C4418\((\w+), a2\)/.exec(out)?.[1];
    if (arg) assert.match(out, new RegExp(`\\b${arg} = a1 \\+ 16;`), out);
    else assert.match(out, /sub_1012C4418\(a1 \+ 16, a2\)/);
  });

  // 0x100444f74
  test(`${engine}: exception landing pads stay`, () => {
    const out = show(engine, `
uint64 x0_1;
uint64 var_28;
var_28 = sub_100A131F8(a1);
return a1;
/* Exception landing pads — entered only by runtime unwinding. */
x0_1 = var_28;
sub_1000916C8(x0_1);
Unwind_Resume(a1);`);
    assert.equal(count(out, 'sub_1000916C8('), 1, out);
    assert.match(out, /Exception landing pads/);
    const arg = /sub_1000916C8\((\w+)\)/.exec(out)[1];
    assert.match(out, new RegExp(`\\b${arg} = sub_100A131F8\\(a1\\);`), out);
  });

  test(`${engine}: dead code without a call or hidden entry is still removed`, () => {
    const out = show(engine, `
uint64 x8;
return a1;
x8 = a2 + 1;
return x8;`);
    assert.equal(count(out, 'return'), 1, out);
  });

  // 0x1007e011c
  test(`${engine}: a discarded pure value goes, a load or a call stays`, () => {
    const out = show(engine, `
bit_extract(~(sext(a1) ^ 0xFFFFFFFF) & (sext(a1) ^ (sext(a1) - 0)), 31, 1);
sext(a2);
bit_extract(*(uint64_t *)(uintptr_t)(a2), 31, 1);
bit_extract(sub_1234(a3), 31, 1);
return a1;`);
    assert.doesNotMatch(out, /0xFFFFFFFF/);
    assert.doesNotMatch(out, /^\s*sext\(a2\);/m);
    assert.match(out, /bit_extract\(\*.*a2.*, 31, 1\);/);
    assert.match(out, /sub_1234\(a3\)/);
  });
}

for (const engine of ['js', 'wasm']) {
  test(`${engine}: an ARC prototype is not folded as a call`, () => {
    const texts = ['uint64 objc_retain (__HEX_ANY_ARGS);', 'uint64 f(uint64 a1)', '{', '    uint64 x0 = objc_retain(a1);', '    return x0;', '}'];
    const lines = texts.map((text, i) => ({ kind: 'stmt', indent: 0, text, row: i, addr: null, note: null }));
    const out = formatCleanViewLines(lines, { hideTypedefPrelude: false, refineAppleSwift: true, _engine: engine }).lines.map((l) => l.text).join('\n');
    assert.doesNotMatch(out, /uint64 __HEX_ANY_ARGS;/);
    assert.doesNotMatch(out, /objc_retain\(a1\)/); // the real call is still folded
  });
}

const CMP = (t) => `/* ${t} — 次の分岐のための比較 */`;
const L = (text, addr) => ({ kind: 'stmt', indent: 1, text, row: null, addr, note: null });

test('a compare comment is hidden only when the next statement repeats it', () => {
  const gone = (...texts) => assert.deepEqual(hideRepeatedCompareComments(texts).filter((t) => t.includes('/*')), [], texts.join(' | '));
  const kept = (...texts) => assert.deepEqual(hideRepeatedCompareComments(texts), texts);
  gone(CMP('cmp x8, 7'), '', 'if ((uint64)(x8) > (uint64)(7)) goto loc_1;');
  gone(CMP('cmp (int32)(x21), 0xD'), 'if ((int32)(x21) != 0xD) goto loc_1;');
  gone(CMP('cmn (int32)(x20), 1'), 'if (((int32)(x20) + 1) == 0) goto loc_1;');
  gone(CMP('cmp x1, x2'), 'x0 = x1 < x2 ? x3 : x4;');
  kept(CMP('cmp x8, 7'), 'if (x9 > 7) goto loc_1;'); // another register
  kept(CMP('cmp x8, 7'), 'x3 = 4;', 'if (x8 > 7) goto loc_1;'); // not adjacent
  kept(CMP('cmp x8, 7'), CMP('ccmp x9, 1, 8, ge'), 'if (x8 > 7 && x9 != 1) goto loc_1;');
  kept(CMP('cmp x8, 7'), '__asm("br x9");');
  kept('/* cmp x8, 7 */', 'if (x8 > 7) goto loc_1;'); // any other comment
});

test('a renamed operand needs the branch right after the compare', () => {
  const near = hideRepeatedCompareComments([L(CMP('cmp x0, 1'), 0x100n), L('if ( v1 == 1 )', 0x104n)]);
  assert.equal(near.length, 1);
  assert.deepEqual(near[0].source.addresses, [0x104n, 0x100n]); // a click still reaches the cmp
  assert.equal(hideRepeatedCompareComments([L(CMP('cmp x0, 1'), 0x100n), L('if ( v1 == 1 )', 0x108n)]).length, 2);
  assert.equal(hideRepeatedCompareComments([L(CMP('cmp x0, 1'), 0x100n), L('if ( v1 == 2 )', 0x104n)]).length, 2);
});

test('the shown lines keep their source index and address', () => {
  const src = [['sig', 0, 'uint64 f(uint64 a1)'], ['ctrl', 0, '{'], ['comment', 1, CMP('cmp a1, 7')], ['ctrl', 1, 'if (a1 > 7) {'],
    ['stmt', 2, 'sub_1000(a1);'], ['ctrl', 1, '}'], ['stmt', 1, 'return a1;'], ['ctrl', 0, '}']]
    .map(([kind, indent, text], i) => ({ kind, indent, text, row: i, addr: 0x1000n + BigInt(i) * 4n, note: null, _origIdx: i }));
  const { lines } = idaStyleLines(src, { hideCompilePrelude: true });
  assert.ok(!lines.some((l) => l.text.includes('次の分岐')));
  const branch = lines.find((l) => /^\s*if\b/.test(l.text));
  assert.equal(branch._origIdx, 3);
  assert.ok(branch.source.addresses.some((a) => BigInt(a) === 0x1008n));
});

for (const engine of ['js', 'wasm']) {
  test(`#10170 ${engine}: unconditional call stays outside conditional arguments`, () => {
    for (const arg of ['a2 ? x20 : a3', 'a2 && x20', 'a2 || x20']) {
      for (const use of [`[a1 setValue:${arg}]`, `sub_4567(${arg})`, arg]) {
        const out = show(engine, `uint64 x20;\nx20 = sub_1234(a1);\nreturn ${use};`);
        assert.equal(count(out, 'sub_1234('), 1, out);
        assert.match(out, /sub_1234\([^;]*\);[\s\S]*return /, out);
      }
    }
  });
}

test('#10170: a neighboring CBZ can test a different register without consuming CMP flags', () => {
  for (const branch of ['x9 == 0', 'x9 != 0', 'v1 == 0', 'x8 == 1']) {
    const lines = [L(CMP('cmp x8, 0'), 0x1000n), L(`if (${branch}) goto loc_1;`, 0x1004n)];
    assert.equal(hideRepeatedCompareComments(lines).length, 2, branch);
  }
});

test('REG-IDA-CMP-CONSUMER keeps the branch and the intervening copy, with source addresses', () => {
  const cmp = L(CMP('cmp x8, 7'), 0x100n);
  const copy = L('x10 = x11;', 0x104n);
  const label = L('loc_108:', 0x108n);
  const branch = L('if (7u < x8) goto loc_200;', 0x108n);
  const out = hideRepeatedCompareComments([cmp, copy, label, branch]);
  assert.deepEqual(out.slice(0, -1), [copy, label]);
  assert.deepEqual(out.at(-1).source.addresses, [0x108n, 0x100n]);
  assert.equal(out.at(-1).text, branch.text);
  for (const text of ['while (!(x8 <= 7)) {', '} while (7 != x8);', 'for (; x8 < 7; ++x8) {']) {
    assert.deepEqual(hideRepeatedCompareComments([cmp.text, text]), [text]);
  }
  for (const text of ['if (!x8) goto loc_10;', 'while (x8) {']) {
    assert.deepEqual(hideRepeatedCompareComments([CMP('cmp x8, 0'), text]), [text]);
  }
  const copied = ['x10 = x8;', 'x12 = x10;', 'if (x12 == x9) goto loc_10;'];
  assert.deepEqual(hideRepeatedCompareComments([CMP('cmp x8, x9'), ...copied]), copied);
});

test('REG-IDA-CMP-CONSUMER preserves lost, clobbered and unrelated comparisons', () => {
  const cmp = CMP('cmp x8, x9');
  const branch = 'if (x8 == x9) goto loc_10;';
  for (const lines of [
    [cmp, 'loc_10:', 'x1 = x2;'],
    ...['x8 = x1;', 'w9 = w1;', 'x4 = x1 + x2;', 'x4 = call();', 'nzcv = x1;', 'goto loc_1;', '/* adds x1, x2 */']
      .map((line) => [cmp, line, branch]),
    ['goto loc_2;', cmp, 'loc_2:', branch],
    [cmp, 'x1 = x8;', 'w1 = w2;', 'if (x1 == x9) goto loc_10;'],
    [cmp, 'x1 = x2;', 'if (x1 == x9) goto loc_10;'],
    [cmp, 'for (x8 = 0; x8 < x9; ++x8) {'],
    [cmp, 'if (!x8 == x9) goto loc_10;'],
    [CMP('cmp x8, 0'), 'if (x8()) goto loc_10;'],
    [CMP('cmp x8, 0'), 'if ((uint8_t)x8) goto loc_10;'],
    [cmp, { ...L('loc_1:'), indirectEntry: true }, branch],
    [cmp, 'if (!(x8 == x9) && x1) goto loc_10;'],
    [L(cmp, 0x100n), L(branch, 0x108n)],
    [L(cmp, 0x100n), L('x1 = x2;', 0x104n), L(branch, 0x10cn)],
  ]) assert.deepEqual(hideRepeatedCompareComments(lines), lines);
});

test('#10216: a W-register zero test cannot replace a full X-register compare', () => {
  const cmp = L(CMP('cmp x8, 0'), 0x100n);
  const copy = L('x10 = x8;', 0x104n);
  for (const condition of ['(int32)x10 == 0', '0 != (uint32_t)(x10)', '!((int32)(uint64)x10 == 0)']) {
    const lines = [cmp, copy, L(`if (${condition}) goto loc_200;`, 0x108n)];
    assert.deepEqual(hideRepeatedCompareComments(lines), lines);
  }
  const direct = [cmp, L('if ((int32)x8 == 0) goto loc_200;', 0x104n)];
  assert.deepEqual(hideRepeatedCompareComments(direct), direct);
  const same = L('if ((uint64_t)x10 == 0) goto loc_200;', 0x108n);
  const out = hideRepeatedCompareComments([cmp, copy, same]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[1].source.addresses, [0x108n, 0x100n]);
});

for (const [name, setup, condition] of [
  ['copied uint32', ['x10 = x8;'], '(uint32_t)x10 == 0'],
  ['copied legacy int32', ['x10 = x8;'], '(int32)x10 == 0'],
  ['reversed byte', [], '0 == (uint8_t)x8'],
  ['reversed copied halfword', ['x10 = x8;'], '0 == (unsigned __int16)x10'],
  ['nested conversion', ['x10 = x8;'], '(uint64_t)(uint32_t)x10 == 0'],
  ['direct legacy int32', [], '(int32)x8 == 0'],
]) {
  test(`#10216 CMP x8 survives a narrower test (${name})`, () => {
    const lines = [CMP('cmp x8, 0'), ...setup, `if (${condition}) goto loc_10;`];
    assert.deepEqual(hideRepeatedCompareComments(lines), lines);
  });
}

test('#10216 matching widths still hide copied and reversed comparisons', () => {
  for (const [compare, ...body] of [
    ['cmp x8, 0', 'x10 = x8;', 'if ((uint64_t)x10 == 0) goto loc_10;'],
    ['cmp x8, 0', 'if (0 == (unsigned __int64)x8) goto loc_10;'],
    ['cmp w8, 0', 'w10 = w8;', 'if ((int32)w10 == 0) goto loc_10;'],
    ['cmp (int32)x8, 0', 'if (0 == (int32)x8) goto loc_10;'],
  ]) assert.deepEqual(hideRepeatedCompareComments([CMP(compare), ...body]), body);
  for (const lines of [
    [CMP('cmp (int32)x8, 0'), 'if (0 == x8) goto loc_10;'],
    [CMP('cmp w8, 0'), 'w10 = w8;', 'if ((uint64)w10 == 0) goto loc_10;'],
    [CMP('cmp x8, x9'), 'x10 = x9;', 'if (x8 == (int32)x10) goto loc_10;'],
  ]) assert.deepEqual(hideRepeatedCompareComments(lines), lines);
});

for (const [form, branch] of [
  ['if', (condition) => `if (${condition}) goto loc_10;`],
  ['negated while', (condition) => `while (!(${condition})) {`],
]) {
  test(`#10216 CMP operand width for the ${form} zero test`, () => {
    const narrow = CMP('cmp (int32)x8, 0');
    const wide = CMP('cmp x8, 0');
    const wTest = branch('(int32)x8 == 0');
    const xTest = branch('x8 == 0');
    assert.deepEqual(hideRepeatedCompareComments([narrow, xTest]), [narrow, xTest]);
    assert.deepEqual(hideRepeatedCompareComments([wide, wTest]), [wide, wTest]);
    assert.deepEqual(hideRepeatedCompareComments([narrow, wTest]), [wTest]);
    assert.deepEqual(hideRepeatedCompareComments([wide, xTest]), [xTest]);
  });

  test(`#10216 a result cast leaves the ${form} zero test full-width`, () => {
    const cmp = CMP('cmp (int32)x8, 0');
    const full = branch('(int32)(x8 == 0)');
    assert.deepEqual(hideRepeatedCompareComments([cmp, full]), [cmp, full]);
    const grouped = branch('((int32)(x8) == 0)');
    assert.deepEqual(hideRepeatedCompareComments([cmp, grouped]), [grouped]);
  });
}
