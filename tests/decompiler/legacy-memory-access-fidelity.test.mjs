// REG-INDEXED-LOAD-ADDR, REG-INDEXED-STACK-SLOT, REG-QREG-STORE-WIDTH: the fallback decompiler must
// keep the index of a table load and the width of a q-register store.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSemanticModel } from '../../js/blocks.js';
import { buildValues } from '../../js/expr.js';
import { decompile, decompiledText } from '../../js/decompile-legacy.js';

const BASE = 0x100000n;
function render(lines, extra = {}) {
  const rows = lines.map((text, row) => {
    const at = text.indexOf(' ');
    return { row, address: BASE + BigInt(row * 4), mn: at < 0 ? text : text.slice(0, at), ops: at < 0 ? '' : text.slice(at + 1) };
  });
  const rowOfAddress = (a) => rows.find((r) => r.address === BigInt(a))?.row ?? null;
  const symbolFor = () => null;
  const model = buildSemanticModel(rows, { rowOfAddress, symbolFor, startRow: 0, endRow: rows.length - 1 });
  return { model, text: decompiledText(decompile(model, { addr: BASE, name: 'f', rowOfAddress, symbolFor, beginner: false, ...extra })) };
}

const TABLE_LOOP = [
  'mov x19, x0',
  'mov x25, #0',
  'b #0x100018',
  'add x25, x25, #8',
  'cmp x25, #0x18',
  'b.eq #0x100030',
  'adrp x8, #0x200000',
  'add x8, x8, #0xa70',
  'ldr x26, [x8, x25]',
  'mov x0, x26',
  'bl #0x300000',
  'b #0x10000c',
  'ret',
];

test('a load indexed by a loop counter is not a load from the table start', () => {
  const { model, text } = render(TABLE_LOOP);
  assert.doesNotMatch(text, /\*\(uint64 \*\)0x200A70/, text);
  assert.doesNotMatch(text, /(?<!&)\bglobal_200A70\b/, text);
  assert.match(text, /\*\(uint64 \*\)\([^;\n]*200A70[^;\n]*\bx25\b/, text);
  const node = buildValues(model, {}).defAt(8, 'x26');
  assert.equal(node.k, 'mem');
  assert.ok(node.index);
  assert.equal(node.addr, null);
});

test('an unindexed load keeps its known address', () => {
  const { model } = render(['adrp x8, #0x200000', 'add x8, x8, #0xa70', 'ldr x0, [x8, #8]', 'ret']);
  assert.equal(buildValues(model, {}).defAt(2, 'x0').addr, 0x200a78n);
});

test('a q-register store writes 16 bytes to the stack and to a global', () => {
  const { text } = render([
    'sub sp, sp, #0x60',
    'ldr q0, [x0]',
    'str q0, [sp, #0x20]',
    'add x0, sp, #0x20',
    'bl #0x300000',
    'ldr q1, [x0]',
    'adrp x8, #0x200000',
    'str q1, [x8, #0x10]',
    'add sp, sp, #0x60',
    'ret',
  ]);
  const stores = text.split('\n').filter((l) => /^\s*\*\(/.test(l));
  assert.equal(stores.length, 2, text);
  for (const line of stores) assert.match(line, /^\s*\*\(uint128 \*\)[^=]*= (?:v0|\*\(uint128 \*\)\([^)]*\));/, text);
});

test('an indexed stack access is not a fixed slot, and other slots stay in memory', () => {
  const { text } = render([
    'sub sp, sp, #0x60', 'str x1, [sp, x0]', 'ldr x2, [sp, x0]', 'ldr x3, [sp, #8]',
    'add x0, x2, x3', 'add sp, sp, #0x60', 'ret',
  ]);
  assert.match(text, /\*\(uint64 \*\)\(\(sp - 0x60\) \+ a1\) = a2;/, text);
  assert.match(text, /return \*\(uint64 \*\)\(\(sp - 0x60\) \+ a1\) \+ \*\(uint64 \*\)\(uintptr_t\)\(sp - 0x58\);/, text);
  assert.doesNotMatch(text, /\bvar_\w+/, text);
});

test('a store to an unknown slot ends the known value of every slot', () => {
  for (const [setup, store] of [['mov x9, x0', 'str x2, [sp, x9]'], ['add x9, sp, #8', 'str x2, [x9]']]) {
    const { text } = render([
      'sub sp, sp, #0x60', setup, 'str x1, [sp, #8]', store, 'ldr x0, [sp, #8]', 'add sp, sp, #0x60', 'ret',
    ]);
    assert.doesNotMatch(text, /return a2;/, text);
  }
});
