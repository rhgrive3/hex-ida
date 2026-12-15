// #9993: display-only transformations over synthetic labels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTypedOverlay, PostEmitOverlayEngine } from '../js/analysis/types/core/post-emit-overlay.js';

function expectDisplay(lit, hint, expected) {
  const original = 'count = ' + lit + ';';
  const base = { lines: [original, 'other = ' + lit + ';'] };
  const lines = ['count = ' + expected + ';', base.lines[1]];
  const inline = { ...hint, literalText: lit, lineIndex: 0 };
  for (const displayHints of [{ ['L0:' + lit]: hint }, { selected: inline }]) {
    assert.deepEqual(projectTypedOverlay(base, { displayHints }).lines, lines);
  }
  const editor = new PostEmitOverlayEngine(base);
  editor.setDisplayHint(0, lit, hint);
  assert.deepEqual(editor.getResult().lines, lines);
  editor.setDisplayHint(0, lit, null);
  assert.deepEqual(editor.getResult().lines, [original, base.lines[1]]);
}

test('absent numeric metadata uses the label, not an invented zero', () => {
  expectDisplay('42', { numericValue: null, radix: 'hex' }, '0x2a');
  expectDisplay('0x2A', { numericValue: null, radix: 'dec' }, '42');
  expectDisplay('unknown', { numericValue: null, radix: 'hex' }, 'unknown');
});

test('decimal, hex and signed large integer strings stay exact in each view', () => {
  expectDisplay('9007199254740993', { radix: 'hex' }, '0x20000000000001');
  expectDisplay('0xffffffffffffffff', { radix: 'dec' }, '18446744073709551615');
  expectDisplay('-9007199254740993', { radix: 'hex' }, '-0x20000000000001');
  expectDisplay('17', { numericValue: '-9007199254740993', signFlip: true }, '9007199254740993');
  expectDisplay('17', { numericValue: 9007199254740993n, radix: 'hex' }, '0x20000000000001');
});

test('unreliable numeric overrides leave user text alone', () => {
  for (const numericValue of [false, true, '', '  ', [], [17], NaN, Infinity, 2 ** 53, Symbol('missing')]) {
    expectDisplay('17', { numericValue, radix: 'hex' }, '17');
  }
});

test('ordinary numeric values retain zero, numeric strings, signs, fractions and enum labels', () => {
  expectDisplay('42', { numericValue: 0, radix: 'hex' }, '0x0');
  expectDisplay('0x2A', { numericValue: ' 42 ', radix: 'dec' }, '42');
  expectDisplay('42', { numericValue: '-3', radix: 'hex' }, '-0x3');
  expectDisplay('42', { numericValue: 1.25, signFlip: true }, '-1.25');
  expectDisplay('0', { enumLabel: 'NONE' }, 'NONE');
});
