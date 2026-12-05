import assert from 'node:assert/strict';
import test from 'node:test';

import '../js/words.js';
import { buildSemanticModel } from '../js/blocks.js';
import { buildValues, render } from '../js/expr.js';

function modelOf(lines) {
  const base = 0x100000n;
  const raw = lines.map((t, row) => {
    const i = t.indexOf(' ');
    return { row, address: base + BigInt(row * 4), mn: i < 0 ? t : t.slice(0, i), ops: i < 0 ? '' : t.slice(i + 1) };
  });
  const rowByAddr = new Map(raw.map((r) => [r.address.toString(), r.row]));
  return buildSemanticModel(raw, {
    startRow: 0,
    endRow: raw.length - 1,
    rowOfAddress: (a) => rowByAddr.get(BigInt(a).toString()) ?? null,
    addrOfRow: (row) => raw[row]?.address ?? null,
    symbolFor: () => null,
    name: 'magic_div_test',
  });
}

test('sign fix folds when the sign-bit source register was redefined from itself', () => {
  // smulh writes x23 from an expression that reads the old x23; the sign bit reads the new x23.
  const model = modelOf([
    'sxtw x8, w26',
    'mul x8, x23, x8',
    'mov x9, #0xf7cf',
    'movk x9, #0xe353, lsl #16',
    'movk x9, #0x9ba5, lsl #32',
    'movk x9, #0x20c4, lsl #48',
    'smulh x23, x8, x9',
    'asr x26, x23, #7',
    'add x23, x26, x23, lsr #63',
  ]);
  const text = render(buildValues(model).defs.get(8).x23);
  assert.match(text, /\/ 1000\b/, text);
  assert.doesNotMatch(text, />> 63/, text);
});

test('a magic division cut for size still counts as a written divisor', () => {
  // Rows 14-17 fold to a /1000 that is too large to keep inline.
  const lines = [
    'mov w11, #0xc', 'sub w8, w11, w24', 'mov w9, #0xaaab', 'movk w9, #0x2aaa, lsl #16',
    'smull x9, w8, w9', 'lsr x10, x9, #63', 'lsr x9, x9, #33', 'add w9, w9, w10',
    'msub w8, w9, w11, w8', 'add w8, w8, w8, lsl #2', 'lsl w9, w8, #1', 'mul w9, w9, w21',
    'mov w10, #0x4dd3', 'movk w10, #0x1062, lsl #16', 'smull x9, w9, w10',
    'lsr x10, x9, #63', 'asr x9, x9, #38', 'add w9, w9, w10',
  ];
  const model = modelOf(lines);
  const made = buildValues(model).defs.get(17).x9;
  assert.ok(made, 'row 17 defines x9');
  const def = made.k === 'reg' ? made.cutDef : made;
  assert.ok(def, 'a cut definition keeps its expression');
  assert.match(render(def), /\/ 1000\b/, render(def));
});
