import test from 'node:test';
import assert from 'node:assert/strict';

import { explainDecompiledLine, withLineNotes } from '../../js/decompiler/line-notes.js';

const ja = (t) => explainDecompiledLine(t)?.ja ?? null;

test('line notes explain loads, stores and calls in plain words', () => {
  assert.equal(ja('x8 = *(uint32_t *)(uintptr_t)x0;'), 'x0 の場所から 4 バイト読み、x8 に入れる');
  assert.equal(ja('*(uint64 *)((uintptr_t)(x0) + 8) = x20;'), 'x0 + 8 の場所へ x20 を 8 バイト書き込む');
  assert.equal(ja('x0 = (uint64)(uintptr_t)malloc((size_t)x0);'), 'malloc を呼び、戻り値を x0 に入れる');
  assert.equal(ja('free((void *)x0);'), 'free を呼ぶ');
});

test('line notes put simple conditions in words, including negations', () => {
  assert.equal(ja('if (x0 == 0) return x0;'), 'x0 が 0 のとき、x0 を返して関数を終える');
  assert.equal(ja('if (!((uint32_t)x1 >= 8)) {'), 'x1 が 8 より小さいときだけ、次の { } を実行する');
  assert.equal(ja('} while (x9 != 0);'), 'x9 が 0 でない間、do へ戻って繰り返す');
  assert.equal(ja('if ((uint32_t)x0 <= 0x64) {'), 'x0 が 0x64 以下のときだけ、次の { } を実行する');
});

test('line notes recognise parameters, arithmetic and register save/restore', () => {
  assert.equal(ja('uint64 x0 = a1;'), '1 番目の引数を x0 に置く');
  assert.equal(ja('x11 = x11 - 8;'), 'x11 から 8 を引く');
  assert.equal(ja('--x9;'), 'x9 を 1 減らす');
  assert.equal(ja('x9 = (uint32_t)(x1);'), 'x1 の下位 32 ビットを x9 に入れる');
  assert.equal(ja('local_sp_0 = x29;'), 'x29 を退避します（関数の終了時に復元します）。');
  assert.equal(ja('x29 = local_sp_0;'), '退避しておいた x29 を元に戻す');
});

test('line notes stay silent on braces and prelude lines', () => {
  for (const t of ['{', '}', '#include <stdio.h>', 'typedef __UINT64_TYPE__ uint64;', '']) assert.equal(explainDecompiledLine(t), null);
});

test('line notes ignore string contents and trailing comments', () => {
  assert.equal(ja('x0 = printf("a = b; if (x) return 1;", x1); // note'), 'printf を呼び、戻り値を x0 に入れる');
});

test('line notes come in English too', () => {
  assert.equal(explainDecompiledLine('return x0;').en, 'return x0 and leave');
});

test('withLineNotes fills only missing notes', () => {
  const out = withLineNotes([
    { kind: 'stmt', text: 'x8 = 1;', note: null },
    { kind: 'stmt', text: 'x9 = 2;', note: 'kept' },
    { kind: 'sig', text: 'int f(void)' },
  ]);
  assert.equal(out[0].note, 'x8 に 1 を入れる');
  assert.equal(out[1].note, 'kept');
  assert.equal(out[2].note, undefined);
});

test('reading notes follow the actual control flow and selected return value', () => {
  assert.match(ja('for (;;) {'), /終了条件がない/);
  assert.match(ja('for (i = init("x;"); ; ++i) {'), /終了条件がない/);
  assert.match(ja('for (i = 0; ; ++i) {'), /終了条件がない/);
  assert.match(ja('while (1) {'), /終了条件がない/);
  assert.doesNotMatch(ja('for (p = head; p; p = p->next) {'), /決まった回数/);
  assert.equal(ja('default:'), 'どの case にも一致しない場合の分岐先です。');
  assert.match(ja('if (p != 0 && n > 0) {'), /p が 0 でない.*かつ.*n が 0 より大きい/);
  assert.match(ja('if (a == 0 || b == 0) {'), /a が 0.*または.*b が 0/);
  assert.doesNotMatch(ja('if (a || b && c) {'), /または|かつ/);
  assert.match(ja('return a > b ? a : b;'), /a が b より大きいときは a.*それ以外は b/);
  assert.match(explainDecompiledLine('return ok ? left : right;').en, /return left.*otherwise right/);
  assert.match(ja('return (uint32_t)x;'), /uint32_t/);
});

test('reading notes distinguish a loaded value from its address and from later arithmetic', () => {
  assert.match(ja('v1 = *p;'), /p が指す場所から.*v1/);
  assert.match(ja('uint32_t v1 = *p;'), /p が指す場所から.*v1/);
  assert.match(ja('*p = 0;'), /p が指す場所に 0 を書き込む/);
  assert.match(ja('return *p;'), /p が指す場所から.*返す/);
  assert.match(ja('return *(uint32_t*)p;'), /4 バイト.*返す/);
  assert.doesNotMatch(ja('v1 = *(uint32_t*)p + 4;'), /p \+ 4 の場所/);
  assert.doesNotMatch(ja('return *p + 1;'), /p が指す場所から値を読んで返す/);
});
