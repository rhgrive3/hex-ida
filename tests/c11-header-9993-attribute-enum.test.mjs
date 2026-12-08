import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLocalTypesHeader, compileParsedHeaderToIr } from '../js/analysis/types/core/c11-header-parser.js';

const cases = [
  ['C11 object', 'struct S { char c; }; _Alignas(64) struct S obj;', 1],
  ['C11 inline object', '_Alignas(64) struct S { char c; } obj;', 1],
  ['GNU object', 'struct S { char c; }; __attribute__((aligned(64))) struct S obj;', 1],
  ['unknown object', 'struct S { char c; }; _Alignas(UNKNOWN) struct S obj;', 1],
  ['pointer object', 'struct S { char c; }; _Alignas(64) struct S *obj;', 1],
  ['union object', 'union S { char c; }; _Alignas(64) union S obj;', 1],
  ['MS object', 'struct S { char c; }; __declspec(align(64)) struct S obj;', 1],
  ['member', 'struct S { _Alignas(64) char c; };', 64],
  ['GNU tag', 'struct __attribute__((aligned(64))) S { char c; };', 64],
  ['GNU trailing', 'struct S { char c; } __attribute__((aligned(64)));', 64],
  ['MS inline type', '__declspec(align(64)) struct S { char c; } obj;', 64],
  ['MS standalone type', '__declspec(align(64)) struct S { char c; };', 64],
  ['plain', 'struct S { char c; };', 1],
  ['pre-aligned tag', 'struct __attribute__((aligned(32))) S { char c; }; _Alignas(64) struct S obj;', 32],
];
for (const [name, source, expected] of cases) {
  test('PR #9993 alignment: ' + name, () => {
    const parsed = parseLocalTypesHeader(source);
    const s = parsed.structs.get('S') ?? parsed.unions.get('S');
    assert.equal(s.layoutState, 'defined');
    assert.equal(s.size, expected);
    assert.equal(s.align, expected);
    const ir = compileParsedHeaderToIr(parsed);
    assert.equal(ir.structLayouts.find(layout => layout.name === 'S').totalSize, expected);
  });
}
test('PR #9993 unresolved enum: diagnose only omitted enumerators', () => {
  const parsed = parseLocalTypesHeader('enum E { A = EXTERNAL, B, C = 7, D };');
  assert.deepEqual(parsed.enums.get('E').items, [{ name: 'C', value: 7 }, { name: 'D', value: 8 }]);
  assert.deepEqual(parsed.diagnostics.map(d => d.message), ['Unresolved enum constant E.A', 'Unresolved enum constant E.B']);
  assert.deepEqual(compileParsedHeaderToIr(parsed).enums.find(e => e.name === 'E').items, parsed.enums.get('E').items);
});
test('PR #9993 known enum: no new diagnostics or changed values', () => {
  const parsed = parseLocalTypesHeader('enum E { A = 1, B = 2, C = 4 };');
  assert.deepEqual(parsed.enums.get('E').items, [{ name: 'A', value: 1 }, { name: 'B', value: 2 }, { name: 'C', value: 4 }]);
  assert.equal(parsed.enums.get('E').isBitmask, true);
  assert.deepEqual(parsed.diagnostics, []);
});
