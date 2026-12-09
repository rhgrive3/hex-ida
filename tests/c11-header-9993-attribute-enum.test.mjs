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


test('PR #9993 conditional enum does not publish uncertain implicit values or extents', () => {
  const parsed = parseLocalTypesHeader('enum E { A,\n#ifdef X\n B,\n#endif\n C, D=7, F }; struct S { char a[C]; }; struct K { char a[F]; };');
  assert.deepEqual(parsed.enums.get('E').items, [{name:'A',value:0},{name:'D',value:7},{name:'F',value:8}]);
  assert.equal(parsed.structs.get('S').layoutUnknown, true);
  assert.equal(parsed.structs.get('K').size, 8);
  assert.equal(compileParsedHeaderToIr(parsed).structLayouts.some(s => s.name === 'S'), false);
});
test('PR #9993 resolved condition retains implicit enumerator values', () => {
  const parsed = parseLocalTypesHeader('#define X 1\nenum E { A,\n#ifdef X\n B,\n#endif\n C }; struct S { char a[C]; };');
  assert.deepEqual(parsed.enums.get('E').items, [{name:'A',value:0},{name:'B',value:1},{name:'C',value:2}]);
  assert.equal(parsed.structs.get('S').size, 2);
});
test('PR #9993 conditional explicit enumerator cannot reset following implicit value', () => {
  const parsed = parseLocalTypesHeader('enum E { A,\n#ifdef X\n B=7,\n#endif\n C, D=9, F };');
  assert.deepEqual(parsed.enums.get('E').items, [{name:'A',value:0},{name:'D',value:9},{name:'F',value:10}]);
});
test('PR #9993 uncertain aggregate values are omitted but pointer signatures survive', () => {
  const parsed = parseLocalTypesHeader('#ifdef X\nstruct T { int a; };\n#else\nstruct T { long long a; };\n#endif\ntypedef struct T Alias; struct Wrap { struct T t; }; struct T f(struct T x); Alias g(Alias x); struct Wrap w(struct Wrap x); struct T *ptr(struct T *x); int normal(int x);');
  assert.equal(parsed.structs.get('T').layoutUnknown, true);
  assert.equal(parsed.structs.get('Wrap').layoutUnknown, true);
  assert.deepEqual(compileParsedHeaderToIr(parsed).functions.map(f => f.name), ['ptr','normal']);
});
test('PR #9993 known aggregate signatures stay available', () => {
  const parsed = parseLocalTypesHeader('struct T { int a; }; typedef struct T Alias; struct Wrap { struct T t; }; struct T f(struct T x); Alias g(Alias x); struct Wrap w(struct Wrap x); struct T *ptr(struct T *x); int normal(int x);');
  assert.deepEqual(compileParsedHeaderToIr(parsed).functions.map(f => f.name), ['f','g','w','ptr','normal']);
});
test('PR #9993 uncertain union values do not hide pointer aliases', () => {
  const parsed = parseLocalTypesHeader('#ifdef X\nunion U { int a; };\n#else\nunion U { long long a; };\n#endif\ntypedef union U *UP; union U value(union U x); UP pointer(UP x);');
  assert.equal(parsed.unions.get('U').layoutUnknown, true);
  assert.deepEqual(compileParsedHeaderToIr(parsed).functions.map(f => f.name), ['pointer']);
});


test('PR #9993 conflicting file-scope tag definitions cannot publish ambiguous IR', () => {
  const parsed = parseLocalTypesHeader('struct Foo { int a; }; union Foo { long long a; }; struct Foo f(struct Foo x); union Foo g(union Foo x); int normal(int x);');
  assert.equal(parsed.uncertainTags.has('Foo'),true);
  assert.equal(parsed.structs.get('Foo').layoutUnknown,true);
  assert.equal(parsed.unions.get('Foo').layoutUnknown,true);
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.functions.map(f=>f.name),['normal']);
  assert.equal(ir.types.some(t=>t.name==='Foo'),false);
  assert.equal(parsed.diagnostics.some(d=>d.message.includes('Conflicting file-scope tag kinds')),true);
});
test('PR #9993 separate prototype scopes do not trigger the new file-scope tag diagnostic', () => {
  const parsed = parseLocalTypesHeader('int f(struct Foo { int a; } x); int g(union Foo { long long a; } x);');
  assert.equal(parsed.uncertainTags.has('Foo'),false);
  assert.equal(parsed.diagnostics.some(d=>d.message.includes('Conflicting file-scope tag kinds')),false);
});
test('PR #9993 nested tag definitions do not trigger the new file-scope tag diagnostic', () => {
  const parsed = parseLocalTypesHeader('struct A { struct Foo { int a; } x; }; struct B { union Foo { long long a; } x; };');
  assert.equal(parsed.uncertainTags.has('Foo'),false);
  assert.equal(parsed.structs.get('A').size,4);
  assert.equal(parsed.structs.get('B').size,8);
});
test('PR #9993 conflicting enum tags expose partial layout metadata and stay out of IR', () => {
  const parsed = parseLocalTypesHeader('#ifdef X\nenum T { A=1 };\n#else\nstruct T { int a; };\n#endif\nint okay(int x); enum T f(enum T x);');
  assert.equal(parsed.uncertainTags.has('T'),true);
  assert.equal(parsed.enums.get('T').layoutUnknown,true);
  assert.equal(parsed.enums.get('T').layoutState,'partial');
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.functions.map(f=>f.name),['okay']);
  assert.equal(ir.enums.some(e=>e.name==='T'),false);
});
test('PR #9993 ordinary enum remains available', () => {
  const parsed = parseLocalTypesHeader('enum E { A, B }; enum E f(enum E x);');
  assert.equal(parsed.uncertainTags.has('E'),false);
  assert.equal(parsed.enums.get('E').layoutUnknown,undefined);
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.functions.map(f=>f.name),['f']);
  assert.deepEqual(ir.enums.map(e=>e.name),['E']);
});
