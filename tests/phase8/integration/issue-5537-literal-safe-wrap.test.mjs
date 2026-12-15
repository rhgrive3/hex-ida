import assert from 'node:assert/strict';
import test from 'node:test';

import { printExpression, printProgram } from '../../../js/decompiler/pretty/c.js';

function print(text, source = 'literal') {
  return printProgram({ body: [{ kind: 'stmt', indent: 0, text, source }] }, { columnWidth: 48 });
}

test('#5537 ignores every candidate separator inside literals and line comments', () => {
  const cases = [
    'print("aaaaaaaaaaaaaaaaaaaaaaaa, bbbbbbbbbbbbbbbb + cccccccccccccccc - dddddddddddddddd && eeeeeeeeeeeeee || ffffffffffffff");',
    'print("aaaaaaaaaaaaaaaa \\"quoted, + - && || piece\\" bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");',
    "const marker = 'aaaaaaaaaaaaaaaa, bbbbbbbbbbbbbbbb + cccccccccccccccc - dddddddddddddddd && eeeeeeeeeeeeee || ffffffffffffff';",
    'log(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa); // comment, + - && ||',
  ];

  for (const text of cases) {
    const printed = print(text);
    assert.deepEqual(printed.lines, [text]);
    assert.equal(printed.text, text);
    assert.deepEqual(printed.mapping, [{
      outputStartLine: 1,
      outputEndLine: 1,
      source: 'literal',
      kind: 'stmt',
    }]);
  }
});

test('#5537 keeps block-comment separators out of the break point scan', () => {
  const text = 'call(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb) /* comment, + - && || */;';
  const printed = print(text, 'comment');

  assert.deepEqual(printed.lines, [
    'call(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,',
    '    bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb) /* comment, + - && || */;',
  ]);
  assert.deepEqual(printed.mapping, [{
    outputStartLine: 1,
    outputEndLine: 2,
    source: 'comment',
    kind: 'stmt',
  }]);
});

test('#5537 preserves an ordinary operator break and its output mapping', () => {
  const text = 'return aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa + bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;';
  const printed = print(text, 'operator');

  assert.deepEqual(printed.lines, [
    'return aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa +',
    '    bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;',
  ]);
  assert.deepEqual(printed.mapping, [{
    outputStartLine: 1,
    outputEndLine: 2,
    source: 'operator',
    kind: 'stmt',
  }]);
});

test('#9993: a continued directive is one logical line, with physical source mapping', () => {
  const first = '#define TOTAL(n) ' + '\\';
  const second = ' ((n) + 111111 + 222222 + 333333 + 444444 + 555555 + 666666)';
  const stmt = 'return first_quantity_that_is_long + second_quantity_that_is_long;';
  const result = printProgram({ body: [
    { kind: 'directive', text: first + '\r\n' + second, source: 'a' },
    { kind: 'stmt', text: stmt, source: 'b' },
  ] }, { columnWidth: 48 });
  assert.deepEqual(result.lines, [first, second, 'return first_quantity_that_is_long +', '    second_quantity_that_is_long;']);
  assert.deepEqual(result.mapping, [
    { outputStartLine: 1, outputEndLine: 2, source: 'a', kind: 'directive' },
    { outputStartLine: 3, outputEndLine: 4, source: 'b', kind: 'stmt' },
  ]);
});

test('#9993: continued literals keep the exact next-line whitespace across records', () => {
  const first = 'const char *message = "blue' + '\\';
  const last = 'sky + green grass + yellow sun + white clouds + blue water";';
  const result = printProgram({ body: [
    { text: first, indent: 1 },
    { text: last, indent: 1 },
    { text: 'done();', indent: 1 },
  ] }, { columnWidth: 48 });
  assert.deepEqual(result.lines, ['    ' + first, last, '    done();']);
});

test('#9993: a narrow signed operation uses its own sign bit, not the wider carrier sign', () => {
  const left = { kind: 'const', value: 63, bits: 7 };
  const right = { kind: 'const', value: 1, bits: 7 };
  const add = { kind: 'binary', op: 'add', bits: 7, left, right };
  const signed = printExpression({ ...add, signed: true });
  assert.match(signed, /& 0x7F/);
  assert.match(signed, /\^ \(\(int8_t\)1 << 6\)\) - \(\(int8_t\)1 << 6\)/);
  assert.doesNotMatch(printExpression({ ...add, signed: false }), /\^/);
  assert.doesNotMatch(printExpression({ ...add, bits: 8, signed: true }), /\^/);
});

console.log('issue-5537 literal-safe C wrapping PASS');
