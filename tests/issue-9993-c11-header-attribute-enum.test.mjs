import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLocalTypesHeader, compileParsedHeaderToIr } from '../js/analysis/types/core/c11-header-parser.js';

test('PR #9993: keep the element pointer in a pointer-to-array, but not a callback return pointer', () => {
  for (const ptrSize of [4, 8]) {
    const parsed = parseLocalTypesHeader([
      'typedef int *Element;',
      'typedef int *(*Direct)[3];',
      'typedef Element (*Named)[3];',
      'struct Box { int *(*d[2])[3]; Element (*n[2])[3]; Direct a; Named b; char end; };',
      'void see(int *(*d)[3], Element (*n)[3], Direct a, Named b, int (*plain)[3]);',
      'void visit(int *(*a)(void), Element (*b)(void), int *(**c)(void));',
      'void read_rows(const int *(**a)[3][4], volatile int *(*b)[4]);',
    ].join('\n'), { abi: { ptrSize, ptrAlign: ptrSize } });
    assert.deepEqual(parsed.diagnostics, []);
    const ir = compileParsedHeaderToIr(parsed);
    const params = name => ir.functions.find(f => f.name === name)?.paramHexTypes;
    assert.deepEqual(params('see'), [0x20007, 0x20007, 0x20007, 0x20007, 0x10007]);
    assert.deepEqual(params('visit'), [0x610001, 0x610001, 0x620001]);
    assert.deepEqual(params('read_rows'), [0xb0007, 0x20007]);
    const fields = ir.structLayouts.find(s => s.name === 'Box').members;
    assert.deepEqual(fields.slice(0, 4).map(f => [f.name, f.hexType, f.offset, f.size]), [
      ['d', 0x20007, 0, 2 * ptrSize], ['n', 0x20007, 2 * ptrSize, 2 * ptrSize],
      ['a', 0x20007, 4 * ptrSize, ptrSize], ['b', 0x20007, 5 * ptrSize, ptrSize],
    ]);
    assert.equal(fields[4].offset, 6 * ptrSize);
  }
});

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

// PR #9993 PRRT_kwDOTzQT387CHCvw: enum Mode { M_A = EXTERNAL_BASE, M_B, M_C, M_D = 7 }
// must stay explicit in the IR contract: M_A (unknown initializer) and its
// implicit successors M_B/M_C are omitted without fabricated values, M_D=7
// and the known ABI width are retained, and the enum/function stay usable.
test('PR #9993 unresolved enum initializer is explicit in IR without poisoning width or known items', () => {
  const parsed = parseLocalTypesHeader('enum Mode { M_A = EXTERNAL_BASE, M_B, M_C, M_D = 7 }; enum Mode f(enum Mode x);');
  assert.deepEqual(parsed.enums.get('Mode').items, [{ name: 'M_D', value: 7 }]);
  assert.deepEqual(parsed.enums.get('Mode').omittedItems, ['M_A', 'M_B', 'M_C']);
  assert.deepEqual(parsed.diagnostics.map(d => d.message), [
    'Unresolved enum constant Mode.M_A',
    'Unresolved enum constant Mode.M_B',
    'Unresolved enum constant Mode.M_C',
  ]);
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.diagnostics.map(d => d.message), parsed.diagnostics.map(d => d.message));
  const irEnum = ir.enums.find(e => e.name === 'Mode');
  assert.deepEqual(irEnum.items, [{ name: 'M_D', value: 7 }]);
  assert.deepEqual(irEnum.omittedItems, ['M_A', 'M_B', 'M_C']);
  assert.equal(ir.types.find(t => t.name === 'Mode').bits, 32);
  assert.deepEqual(ir.functions.map(f => f.name), ['f']);
});
test('PR #9993 unresolved enum items retain known underlying width in IR', () => {
  const parsed = parseLocalTypesHeader('enum Mode : unsigned char { M_A = EXTERNAL_BASE, M_B, M_D = 7 }; enum Mode f(enum Mode x);');
  assert.deepEqual(parsed.enums.get('Mode').items, [{ name: 'M_D', value: 7 }]);
  assert.deepEqual(parsed.enums.get('Mode').omittedItems, ['M_A', 'M_B']);
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.enums.find(e => e.name === 'Mode').omittedItems, ['M_A', 'M_B']);
  assert.deepEqual(ir.diagnostics.map(d => d.message), [
    'Unresolved enum constant Mode.M_A',
    'Unresolved enum constant Mode.M_B',
  ]);
  assert.equal(ir.types.find(t => t.name === 'Mode').bits, 8);
  assert.deepEqual(ir.functions.map(f => f.name), ['f']);
});
test('PR #9993 known enum IR carries no omitted items or diagnostics', () => {
  const parsed = parseLocalTypesHeader('enum E { A = 1, B = 2, C = 4 };');
  assert.equal(parsed.enums.get('E').omittedItems, undefined);
  const ir = compileParsedHeaderToIr(parsed);
  assert.equal(ir.enums.find(e => e.name === 'E').omittedItems, undefined);
  assert.deepEqual(ir.diagnostics, []);
});

// PR #9993 PRRT_kwDOTzQT387CHCvw (public surface): IR omittedItems must reach
// compileSdkBatch callers as scoped diagnostics, without changing pack bytes
// vs the sparse known-enum control, poisoning width/function usability, or
// flooding unrelated parse diagnostics. No new fail-closed behavior.
test('PR #9993 public compileSdkBatch surfaces enum omissions without changing pack bytes', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const unknown = await compileSdkBatch(
    [{ path: 'mode.h', content: 'enum Mode { M_A = EXTERNAL_BASE, M_B, M_C, M_D = 7 }; enum Mode f(enum Mode x);' }],
    { compress: false },
  );
  assert.deepEqual(unknown.diagnostics, [
    { message: 'Unresolved enum constant Mode.M_A', enumName: 'Mode', item: 'M_A' },
    { message: 'Unresolved enum constant Mode.M_B', enumName: 'Mode', item: 'M_B' },
    { message: 'Unresolved enum constant Mode.M_C', enumName: 'Mode', item: 'M_C' },
  ]);
  const sparseKnown = await compileSdkBatch(
    [{ path: 'mode.h', content: 'enum Mode { M_D = 7 }; enum Mode f(enum Mode x);' }],
    { compress: false },
  );
  assert.deepEqual(sparseKnown.diagnostics, []);
  assert.equal(unknown.packs[0].sha256, sparseKnown.packs[0].sha256);
  assert.ok(Buffer.from(unknown.packs[0].tilBytes).equals(Buffer.from(sparseKnown.packs[0].tilBytes)));
  const parsed = parseTil1Buffer(unknown.packs[0].tilBytes);
  assert.deepEqual(parsed.enums.find(e => e.name === 'Mode').items, [{ name: 'M_D', value: 7 }]);
  assert.equal(parsed.types.find(t => t.name === 'Mode').bits, 32);
  assert.deepEqual(parsed.functions.map(fn => fn.name), ['f']);
});
test('PR #9993 public compileSdkBatch enum diagnostics exclude unrelated parse diagnostics', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const res = await compileSdkBatch(
    [{ path: 'mode.h', content: '#pragma pack(BOGUS)\nstruct S { int x; };\nenum Mode { M_A = EXTERNAL_BASE, M_D = 7 };' }],
    { compress: false },
  );
  assert.deepEqual(res.diagnostics.map(d => d.message), ['Unresolved enum constant Mode.M_A']);
  assert.equal(res.packs.length, 1);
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

// Regression IDs: PR #9993 Thread 0 (relative conditional coverage in
// getEnumValueAt, formerly defMap.size === useMap.size + 1) and Thread 1
// (branch-resolved enum underlying type discarded by a final typedef lookup).
test('PR #9993 #9993-T0 all-arm enumerator resolves at an independent conditional use', () => {
  const parsed = parseLocalTypesHeader([
    '#ifdef A', 'enum E { N=4, P=1 };', '#else', 'enum E { N=4, Q=2 };', '#endif',
    '#ifdef X', 'struct S { char a[N]; };', '#endif',
  ].join('\n'));
  assert.equal(parsed.structs.get('S').layoutState, 'defined');
  assert.equal(parsed.structs.get('S').size, 4);
});
test('PR #9993 #9993-T0 nested outer condition not guaranteed at use stays partial', () => {
  // S is defined only inside #ifdef Z (both A arms agree on 4); the use is
  // under an unrelated #ifdef X, so !Z leaves S undefined. Must not resolve.
  const parsed = parseLocalTypesHeader([
    '#ifdef Z', '#ifdef A', 'enum E { S=4, P=1 };', '#else', 'enum E { S=4, Q=2 };', '#endif', '#endif',
    '#ifdef X', 'struct St { char a[S]; };', '#endif',
  ].join('\n'));
  assert.equal(parsed.structs.get('St').layoutState, 'partial');
  assert.equal(parsed.structs.get('St').layoutUnknown, true);
});
test('PR #9993 #9993-T0 outer #else arm with a different value stays partial', () => {
  const parsed = parseLocalTypesHeader([
    '#ifdef Z', '#ifdef A', 'enum E { N=4, P=1 };', '#else', 'enum E { N=4, Q=2 };', '#endif',
    '#else', 'enum E { N=8, R=3 };', '#endif',
    'struct S { char a[N]; };',
  ].join('\n'));
  assert.equal(parsed.structs.get('S').layoutState, 'partial');
});
test('PR #9993 #9993-T0 nested conditions resolve only when every nested world is covered', () => {
  const jointlyComplete = parseLocalTypesHeader([
    '#ifdef Z', '#ifdef A', 'enum E { N=4, P=1 };', '#else', 'enum E { N=4, Q=2 };', '#endif',
    '#else', 'enum E { N=4, R=3 };', '#endif',
    'struct S { char a[N]; };',
  ].join('\n'));
  assert.equal(jointlyComplete.structs.get('S').layoutState, 'defined');
  assert.equal(jointlyComplete.structs.get('S').size, 4);
  // Outer Z is guaranteed by the use site (same conditional block),
  // inner A arms are complete.
  const outerGuaranteed = parseLocalTypesHeader([
    '#ifdef Z', '#ifdef A', 'enum E { N=4, P=1 };', '#else', 'enum E { N=4, Q=2 };', '#endif',
    '#ifdef X', 'struct S { char a[N]; };', '#endif', '#endif',
  ].join('\n'));
  assert.equal(outerGuaranteed.structs.get('S').layoutState, 'defined');
  assert.equal(outerGuaranteed.structs.get('S').size, 4);
});
test('PR #9993 #9993-T1 branch-resolved underlying type survives a trailing typedef rebinding', () => {
  const trailingConditional = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', 'enum E : B { A=1, P=2 };', '#else', 'enum E : B { A=1, Q=3 };', '#endif',
    '#ifdef Y', 'typedef unsigned short B;', '#endif',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(trailingConditional.enums.get('E').size, 1);
  assert.equal(trailingConditional.enums.get('E').signed, false);
  assert.equal(trailingConditional.uncertainTags.has('E'), false);
  const ir = compileParsedHeaderToIr(trailingConditional);
  assert.equal(ir.types.find((t) => t.name === 'E')?.bits, 8);
  assert.deepEqual(ir.functions.map((f) => f.name), ['f']);

  const trailingUnconditional = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', 'enum E : B { A=1, P=2 };', '#else', 'enum E : B { A=1, Q=3 };', '#endif',
    'typedef unsigned short B;',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(trailingUnconditional.enums.get('E').size, 1);
  assert.equal(compileParsedHeaderToIr(trailingUnconditional).types.find((t) => t.name === 'E')?.bits, 8);

  const singleDef = parseLocalTypesHeader([
    'typedef unsigned char B;', 'enum E : B { A=1 };', 'typedef unsigned short B;', 'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(singleDef.enums.get('E').size, 1);
});
test('PR #9993 #9993-T1 branches with different underlying sizes stay uncertain', () => {
  const parsed = parseLocalTypesHeader([
    '#ifdef X', 'typedef unsigned char Base;', 'enum E : Base { A = 1 };',
    '#else', 'typedef unsigned short Base;', 'enum E : Base { A = 1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(parsed.uncertainTags.has('E'), true);
  assert.equal(parsed.enums.get('E').layoutUnknown, true);
  const ir = compileParsedHeaderToIr(parsed);
  assert.equal(ir.enums.some((e) => e.name === 'E'), false);
});

// Adversarial follow-up to #9993-T1: a compatible conditional refinement
// must not be shadowed by an exact-context (or final-map) binding when
// the refinement still applies in some world where the enum exists.
// Expected for every negative control: E is layoutUnknown/partial and
// uncertain, and IR emits neither the enum nor a function using it.
const assertAmbiguousEnumUnderlying = (parsed) => {
  assert.equal(parsed.enums.get('E').layoutUnknown, true);
  assert.equal(parsed.enums.get('E').layoutState, 'partial');
  assert.equal(parsed.uncertainTags.has('E'), true);
  const ir = compileParsedHeaderToIr(parsed);
  assert.equal(ir.enums.some((e) => e.name === 'E'), false);
  assert.equal(ir.types.some((t) => t.name === 'E'), false);
  assert.deepEqual(ir.functions.map((f) => f.name), []);
};
test('PR #9993 #9993-T1-P1 conditional refinement shadows exact-context binding', () => {
  // ¬X world needs 1 byte, X world needs 2 bytes: no definite size.
  const parsed = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', 'typedef unsigned short B;', '#endif',
    'enum E : B { A=1 };',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(parsed.uncertainTypedefs.has('B'), true);
  assertAmbiguousEnumUnderlying(parsed);

  // Nested refinement (#ifdef X/#ifdef Y) before an unconditional enum.
  const nestedRefinement = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', '#ifdef Y', 'typedef unsigned short B;', '#endif', '#endif',
    'enum E : B { A=1 };',
    'enum E f(enum E x);',
  ].join('\n'));
  assertAmbiguousEnumUnderlying(nestedRefinement);

  // Enum under X only, but the refinement is under X/Y: in X&&¬Y the
  // binding is still unsigned char, in X&&Y it is unsigned short.
  const nestedEnum = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', '#ifdef Y', 'typedef unsigned short B;', '#endif',
    'enum E : B { A=1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n'));
  assertAmbiguousEnumUnderlying(nestedEnum);
});
test('PR #9993 #9993-T1-P2 sibling-conditional typedef does not fall back to the final typedef', () => {
  const sibling = [
    '#ifdef X', 'typedef unsigned char B;', '#else', 'typedef unsigned short B;', '#endif',
  ];
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader([
    ...sibling, 'enum E : B { A=1 };', 'enum E f(enum E x);',
  ].join('\n')));
  // Conditional enums (identical arms) after the ambiguous typedefs.
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader([
    ...sibling,
    '#ifdef Y', 'enum E : B { A=1 };', '#else', 'enum E : B { A=1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n')));
  // A single conditional enum after the ambiguous typedefs (merge loop
  // does not run for a single definition).
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader([
    ...sibling,
    '#ifdef Y', 'enum E : B { A=1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n')));
  // Ambiguity through a chain hop: B -> Base, Base in sibling arms.
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader([
    '#ifdef X', 'typedef unsigned char Base;', '#else', 'typedef unsigned short Base;', '#endif',
    'typedef Base B;', 'enum E : B { A=1 };', 'enum E f(enum E x);',
  ].join('\n')));
  // B exists only in the X arm, yet both arms define the enum.
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader([
    '#ifdef X', 'typedef unsigned char B;', 'enum E : B { A=1 };',
    '#else', 'enum E : B { A=1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n')));
  // Forward reference resolved only after the enum, to sibling arms.
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader([
    'enum E : B { A=1 };',
    '#ifdef X', 'typedef unsigned char B;', '#else', 'typedef unsigned short B;', '#endif',
    'enum E f(enum E x);',
  ].join('\n')));
});
test('PR #9993 #9993-T1 sound nested scopes keep a definite snapshot', () => {
  // Typedef refinement and the enum share the same conditional scope:
  // every world where the enum exists binds B to unsigned short.
  const sameScope = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', 'typedef unsigned short B;', 'enum E : B { A=1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(sameScope.enums.get('E').size, 2);
  assert.equal(sameScope.uncertainTags.has('E'), false);
  assert.equal(compileParsedHeaderToIr(sameScope).types.find((t) => t.name === 'E')?.bits, 16);

  const nestedSameScope = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', '#ifdef Y', 'typedef unsigned short B;', 'enum E : B { A=1 };', '#endif', '#endif',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(nestedSameScope.enums.get('E').size, 2);
  assert.equal(nestedSameScope.uncertainTags.has('E'), false);

  // Enum in the arm excluding the refinement: B is unsigned char there.
  const elseArm = parseLocalTypesHeader([
    'typedef unsigned char B;',
    '#ifdef X', 'typedef unsigned short B;', '#else', 'enum E : B { A=1 };', '#endif',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(elseArm.enums.get('E').size, 1);
  assert.equal(elseArm.uncertainTags.has('E'), false);
  assert.equal(compileParsedHeaderToIr(elseArm).types.find((t) => t.name === 'E')?.bits, 8);

  // A later unconditional binding supersedes an earlier conditional one
  // in every world.
  const laterUnconditional = parseLocalTypesHeader([
    '#ifdef X', 'typedef unsigned short B;', '#endif',
    'typedef unsigned char B;', 'enum E : B { A=1 };',
    'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(laterUnconditional.enums.get('E').size, 1);
  assert.equal(laterUnconditional.uncertainTags.has('E'), false);
});
test('PR #9993 #9993-T1 chained alias snapshot survives a later base rebinding', () => {
  const parsed = parseLocalTypesHeader([
    'typedef unsigned char Base;', 'typedef Base B;', 'enum E : B { A=1 };',
    'typedef unsigned short Base;', 'enum E f(enum E x);',
  ].join('\n'));
  assert.equal(parsed.enums.get('E').size, 1);
  assert.equal(parsed.uncertainTags.has('E'), false);
  assert.equal(compileParsedHeaderToIr(parsed).types.find((t) => t.name === 'E')?.bits, 8);
});
test('PR #9993 #9993-T1 missing typedef in !X world publishes neither enum nor f', () => {
  // Exact third-review repro: Base exists only under X, but the enum is
  // unconditional, so in !X the underlying type is missing. Previously
  // published size 1 / bits 8 and function f.
  assertAmbiguousEnumUnderlying(parseLocalTypesHeader(
    '#ifdef X\ntypedef unsigned char Base;\n#endif\nenum E : Base { A=1 }; enum E f(void);',
  ));
});
test('PR #9993 #9993-T1 typedef available in every enum world stays published', () => {
  // Control: complete sibling arms binding Base to the same type cover
  // every world extending the unconditional enum definition.
  const twoArmSameWidth = parseLocalTypesHeader([
    '#ifdef X', 'typedef unsigned char Base;',
    '#else', 'typedef unsigned char Base;', '#endif',
    'enum E : Base { A=1 }; enum E f(void);',
  ].join('\n'));
  assert.equal(twoArmSameWidth.enums.get('E').size, 1);
  assert.equal(twoArmSameWidth.enums.get('E').signed, false);
  assert.equal(twoArmSameWidth.enums.get('E').layoutUnknown, undefined);
  assert.equal(twoArmSameWidth.uncertainTags.has('E'), false);
  const twoArmIr = compileParsedHeaderToIr(twoArmSameWidth);
  assert.equal(twoArmIr.types.find((t) => t.name === 'E')?.bits, 8);
  assert.deepEqual(twoArmIr.functions.map((f) => f.name), ['f']);

  // Control: the enum sits inside X, the same scope that guarantees Base.
  const enumInsideX = parseLocalTypesHeader([
    '#ifdef X', 'typedef unsigned char Base;', 'enum E : Base { A=1 };', '#endif',
    'enum E f(void);',
  ].join('\n'));
  assert.equal(enumInsideX.enums.get('E').size, 1);
  assert.equal(enumInsideX.enums.get('E').signed, false);
  assert.equal(enumInsideX.enums.get('E').layoutUnknown, undefined);
  assert.equal(enumInsideX.uncertainTags.has('E'), false);
  const enumInsideXIr = compileParsedHeaderToIr(enumInsideX);
  assert.equal(enumInsideXIr.types.find((t) => t.name === 'E')?.bits, 8);
  assert.deepEqual(enumInsideXIr.functions.map((f) => f.name), ['f']);
});


// #9993: resolve the most recent binding in each feasible conditional world.
for (const [label, source, expectedSize] of [
  [
    "equivalent typedef spellings",
    "typedef unsigned char U;\n#ifdef X\ntypedef U B;\n#else\ntypedef unsigned char B;\n#endif\nenum E : B { A = 1 }; enum E f(void);",
    1
  ],
  [
    "joint rebinding",
    "typedef unsigned short B;\n#ifdef X\ntypedef unsigned char B; int left(void);\n#else\ntypedef unsigned char B; int right(void);\n#endif\nenum E : B { A = 1 }; enum E f(void);",
    1
  ],
  [
    "different worlds",
    "typedef unsigned short B;\n#ifdef X\ntypedef unsigned char B; int left(void);\n#else\ntypedef unsigned short B; int right(void);\n#endif\nenum E : B { A = 1 }; enum E f(void);",
    null
  ],
  [
    "uncovered old binding",
    "typedef unsigned short B;\n#ifdef X\ntypedef unsigned char B;\n#endif\nenum E : B { A = 1 }; enum E f(void);",
    null
  ],
  [
    "correlated alias chain",
    "#ifdef X\ntypedef unsigned char A; typedef A B; int left(void);\n#else\ntypedef unsigned short A; typedef unsigned char B; int right(void);\n#endif\nenum E : B { A0 = 1 }; enum E f(void);",
    1
  ],
  [
    "correlated negative",
    "#ifdef X\ntypedef unsigned char A; typedef A B; int left(void);\n#else\ntypedef unsigned short A; typedef A B; int right(void);\n#endif\nenum E : B { A0 = 1 }; enum E f(void);",
    null
  ],
  [
    "nested missing",
    "#ifdef X\n#ifdef Y\ntypedef unsigned char B;\n#else\ntypedef unsigned char B;\n#endif\n#endif\nenum E : B { A=1 }; enum E f(void);",
    null
  ],
  [
    "late rebinding",
    "typedef unsigned char B; enum E : B { A=1 }; typedef unsigned short B; enum E f(void);",
    1
  ],
  [
    "different signedness",
    "#ifdef X\ntypedef unsigned char B; int left(void);\n#else\ntypedef signed char B; int right(void);\n#endif\nenum E : B { A=1 }; enum E f(void);",
    null
  ]
]) {
  test('PR #9993 enum typedef world: ' + label, () => {
    const parsed = parseLocalTypesHeader(source);
    const e = parsed.enums.get('E');
    assert.equal(e.layoutUnknown ? null : e.size, expectedSize);
    const ir = compileParsedHeaderToIr(parsed);
    assert.equal(ir.enums.some(x => x.name === 'E'), expectedSize !== null);
    assert.equal(ir.functions.some(x => x.name === 'f'), expectedSize !== null);
  });
}
test('PR #9993 repeated enums sharing a large conditional alias history remain resolved', () => {
  const source = ['typedef unsigned char B;', ...Array.from({length: 1000}, (_, i) => '#ifdef X' + i + '\n' + 'typedef unsigned char B;\n#endif'), ...Array.from({length: 50}, (_, i) => 'enum E' + i + ' : B { A' + i + '=1 };')].join('\n');
  const parsed = parseLocalTypesHeader(source);
  assert.equal(parsed.enums.size, 50);
  for (const e of parsed.enums.values()) { assert.equal(e.layoutUnknown, undefined); assert.equal(e.size, 1); }
});

test('PR #9993 enum representation uncertainty does not poison independent composite tags', () => {
  for (const kind of ['struct', 'union']) {
    const a = '#include "config.h"\n#ifdef X\ntypedef unsigned char B;\n#else\ntypedef unsigned short B;\n#endif\nenum T : B { A = 1 };\nenum T bad(void);';
    const b = kind+' T { int a; };\n'+kind+' T good(void);\nstruct Container { '+kind+' T value; };';
    const options = {sourceUnitScopes:[{startLine:1,scopeId:0},{startLine:9,scopeId:1}],unitIncludedBy:[new Set([0]),new Set([1])]};
    const ir = compileParsedHeaderToIr(parseLocalTypesHeader(a+'\n'+b, options));
    assert.equal(ir.functions.some(x=>x.name==='bad'),false);
    assert.equal(ir.functions.some(x=>x.name==='good'),true);
    assert.equal(ir.structLayouts.find(x=>x.name==='Container')?.totalSize,4);
    const coVisible = compileParsedHeaderToIr(parseLocalTypesHeader(a+'\n'+b));
    assert.equal(coVisible.functions.some(x=>x.name==='good'),false);
  }
});


test('PR #9993 direct and aliased equivalent function pointers share a binding', () => {
  const options={sourceUnitScopes:[{startLine:1,scopeId:0},{startLine:2,scopeId:1},{startLine:3,scopeId:2}],unitIncludedBy:[new Set([0,2]),new Set([1,2]),new Set([2])]};
  for(const [alias,expected] of [
    ['typedef void (*H)(long); typedef H CB;', ['use','get']],
    ['typedef void (*H)(int); typedef H CB;', []],
    ['typedef int (*H)(long); typedef H CB;', []],
    ['typedef void (*H)(long); typedef H *CB;', []],
    ['typedef void (*H)(long,...); typedef H CB;', []],
  ]) {
    for(const reverse of [false,true]) {
      const headers=['typedef void (*CB)(long);',alias];
      if(reverse) headers.reverse();
      const ir=compileParsedHeaderToIr(parseLocalTypesHeader([...headers,'void use(CB c); CB get(void);'].join('\n'),options));
      assert.deepEqual(ir.functions.map(f=>f.name),expected);
    }
  }
});
test('PR #9993 shared enum TID retains omissions in either unit order', () => {
  const options={sourceUnitScopes:[{startLine:1,scopeId:0},{startLine:2,scopeId:1},{startLine:3,scopeId:2}],unitIncludedBy:[new Set([0]),new Set([1]),new Set([2])]};
  for(const reverse of [false,true]) {
    const headers=['enum E { K=7 };','enum E { U=EXTERNAL_BASE, K=7 };','enum E { U=EXTERNAL_BASE, V=EXTERNAL_BASE, K=7 };'];
    if(reverse) headers.reverse();
    const ir=compileParsedHeaderToIr(parseLocalTypesHeader(headers.join('\n'),options));
    const enums=ir.enums.filter(e=>e.name==='E');
    assert.equal(enums.length,1);
    assert.deepEqual(enums[0].items,[{name:'K',value:7}]);
    assert.deepEqual([...enums[0].omittedItems].sort(),['U','V']);
  }
});

test('#10046: 64-bit enumerator values survive IR deduplication', () => {
  const result = compileParsedHeaderToIr(parseLocalTypesHeader(
    'enum E : unsigned long long { Big = 0x8000000000000000ULL };',
  ));
  assert.equal(result.enums.find((item) => item.name === 'E').items[0].value, 0x8000000000000000n);
});

test('#10046: enum base typedef in an included header is resolved in the batch', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const batch = await compileSdkBatch([
    { path:'base.h', content:'typedef unsigned short Underlying;' },
    { path:'enum.h', content:'#include "base.h"\nenum E : Underlying { First = 1 };' },
  ], { compress:false });
  assert.equal(batch.packs.length, 1);
  const pack = parseTil1Buffer(batch.packs[0].tilBytes);
  assert.ok(pack.types.some((record) => record.name === 'E' && record.bits === 16));
});

test('#10046: an unsupported bitfield width makes its aggregate partial', () => {
  const parsed = parseLocalTypesHeader('struct Bad { unsigned x : sizeof(int); };');
  assert.equal(parsed.structs.get('Bad').layoutState, 'partial');
  assert.equal(compileParsedHeaderToIr(parsed).structLayouts.some((item) => item.name === 'Bad'), false);
});

test('#10046: _Alignas(0) has no effect on the natural alignment', () => {
  const parsed = parseLocalTypesHeader('struct S { _Alignas(0) char c; int i; };');
  assert.equal(parsed.structs.get('S').layoutState, 'defined');
  assert.equal(parsed.structs.get('S').size, 8);
  assert.equal(parsed.structs.get('S').align, 4);
});

test('#10046: a pointer to an array typedef occupies one pointer slot', () => {
  const parsed = parseLocalTypesHeader('typedef char A[4]; typedef A *P; struct S { P p; int next; };');
  const layout = compileParsedHeaderToIr(parsed).structLayouts.find((item) => item.name === 'S');
  assert.equal(layout.totalSize, 16);
  assert.equal(layout.members.find((member) => member.name === 'next').offset, 8);
});

test('#10046: independent header enumerators retain their own array extents', () => {
  const a = 'enum { N = 16 }; struct A { char bytes[N]; };';
  const b = 'enum { N = 32 }; struct B { char bytes[N]; };';
  const includedBoth = 'struct Conflicting { char bytes[N]; };';
  const parsed = parseLocalTypesHeader([a, b, includedBoth].join('\n'), {
    sourceUnitScopes: [{startLine:1, scopeId:0}, {startLine:2, scopeId:1}, {startLine:3, scopeId:2}],
    unitIncludedBy: [new Set([0, 2]), new Set([1, 2]), new Set([2])],
  });
  assert.equal(parsed.structs.get('A').size, 16);
  assert.equal(parsed.structs.get('B').size, 32);
  assert.equal(parsed.structs.get('Conflicting').layoutState, 'partial');
});

test('#10046: each branch can use its own typedef when declaring a function', () => {
  const parsed = parseLocalTypesHeader([
    '#include <external.h>', '#ifdef TARGET_CUSTOM',
    'typedef long T;', 'T wide(T value);',
    '#else', 'typedef char T;', 'T narrow(T value);', '#endif',
  ].join('\n'), { target:'x86_64-linux-gnu' });
  const functions = compileParsedHeaderToIr(parsed).functions;
  assert.deepEqual(functions.map((fn) => fn.name).sort(), ['narrow', 'wide']);
});

test('#10046: include guard recognition restarts for each concatenated SDK header', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const batch = await compileSdkBatch([
    { path:'config.h', content:'#define CONFIG_READY 1' },
    { path:'a.h', content:'#include "config.h"' },
    { path:'b.h', content:'#ifndef B_H\n#define B_H\n#define B_MAX 8\n#endif' },
    { path:'c.h', content:'#include "b.h"\nstruct Bounds { char bytes[B_MAX]; };' },
  ], { compress:false });
  const pack = parseTil1Buffer(batch.packs[0].tilBytes);
  assert.ok(pack.types.some((record) => record.name === 'Bounds' && record.bits === 64));
});


test('#10046: enum underlying typedef and alias chain follow source-unit visibility', () => {
  const source = [
    'typedef unsigned short Base; typedef Base Underlying;',
    'typedef unsigned long long Base; typedef Base Underlying;',
    'enum E : Underlying { A = 1 };',
    'enum F : Underlying { B = 2 };',
  ].join('\n');
  const parsed = parseLocalTypesHeader(source, {
    sourceUnitScopes:[0,1,2,3].map(scopeId => ({scopeId,startLine:scopeId+1})),
    unitIncludedBy:[new Set([0,2]),new Set([1,3]),new Set([2]),new Set([3])],
  });
  assert.equal(parsed.enums.get('E').size,2);
  assert.equal(parsed.enums.get('F').size,8);
  assert.notEqual(parsed.enums.get('E').layoutUnknown,true);
  assert.notEqual(parsed.enums.get('F').layoutUnknown,true);
});

// #10046: defer a covered, unresolved alias chain until its visible forward
// declaration is parsed; do not import hidden aliases or conflicting arms.
test("#10046: forward conditional alias", () => {
  const parsed = parseLocalTypesHeader("#ifdef FEATURE\ntypedef Future Base; int left(void);\n#else\ntypedef Future Base; int right(void);\n#endif\nenum E : Base { A=1 }; enum E get(void);\ntypedef unsigned short Future;", {"sourceUnitScopes":[{"startLine":1,"scopeId":0},{"startLine":7,"scopeId":1}],"unitIncludedBy":[new Set([0,1]),new Set([0,1])]});
  const e = parsed.enums.get('E');
  assert.equal(e.layoutUnknown ? null : e.size, 2);
  assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn => fn.name === 'get'), true);
});
test("#10046: hidden builtin", () => {
  const parsed = parseLocalTypesHeader("typedef unsigned short uint16_t;\nenum E : uint16_t { A=1 }; enum E get(void);", {"sourceUnitScopes":[{"startLine":1,"scopeId":0},{"startLine":2,"scopeId":1}],"unitIncludedBy":[new Set([0]),new Set([1])]});
  const e = parsed.enums.get('E');
  assert.equal(e.layoutUnknown ? null : e.size, 2);
  assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn => fn.name === 'get'), true);
});
test("#10046: hidden arbitrary alias", () => {
  const parsed = parseLocalTypesHeader("typedef unsigned short Other;\nenum E : Other { A=1 }; enum E get(void);", {"sourceUnitScopes":[{"startLine":1,"scopeId":0},{"startLine":2,"scopeId":1}],"unitIncludedBy":[new Set([0]),new Set([1])]});
  const e = parsed.enums.get('E');
  assert.equal(e.layoutUnknown ? null : e.size, null);
  assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn => fn.name === 'get'), false);
});
test("#10046: conflicting worlds", () => {
  const parsed = parseLocalTypesHeader("#ifdef X\ntypedef unsigned short B; int left(void);\n#else\ntypedef unsigned int B; int right(void);\n#endif\nenum E : B { A=1 }; enum E get(void);", {});
  const e = parsed.enums.get('E');
  assert.equal(e.layoutUnknown ? null : e.size, null);
  assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn => fn.name === 'get'), false);
});
test("#10046: forward never resolved", () => {
  const parsed = parseLocalTypesHeader("#ifdef X\ntypedef Missing B; int left(void);\n#else\ntypedef Missing B; int right(void);\n#endif\nenum E : B { A=1 }; enum E get(void);", {});
  const e = parsed.enums.get('E');
  assert.equal(e.layoutUnknown ? null : e.size, null);
  assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn => fn.name === 'get'), false);
});
test("#10046: ordinary forward", () => {
  const parsed = parseLocalTypesHeader("enum E : B { A=1 }; enum E get(void); typedef unsigned short B;", {});
  const e = parsed.enums.get('E');
  assert.equal(e.layoutUnknown ? null : e.size, 2);
  assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn => fn.name === 'get'), true);
});

test("#10046: different aliases conflicting",()=>{
 const parsed=parseLocalTypesHeader("#ifdef FEATURE\ntypedef A B; int left(void);\n#else\ntypedef C B; int right(void);\n#endif\nenum E : B { V=1 }; enum E get(void);\ntypedef unsigned char A;\ntypedef unsigned int C;\ntypedef unsigned short B;");
 const e=parsed.enums.get('E');
 assert.equal(e.layoutUnknown ? null : e.size,null);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'),false);
});
test("#10046: different aliases equivalent",()=>{
 const parsed=parseLocalTypesHeader("#ifdef FEATURE\ntypedef A B; int left(void);\n#else\ntypedef C B; int right(void);\n#endif\nenum E : B { V=1 }; enum E get(void);\ntypedef unsigned char A;\ntypedef unsigned char C;\ntypedef unsigned short B;");
 const e=parsed.enums.get('E');
 assert.equal(e.layoutUnknown ? null : e.size,1);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'),true);
});
test("#10046: same alias rebind",()=>{
 const parsed=parseLocalTypesHeader("#ifdef FEATURE\ntypedef A B; int left(void);\n#else\ntypedef A B; int right(void);\n#endif\nenum E : B { V=1 }; enum E get(void);\ntypedef unsigned char A;\ntypedef unsigned short B;");
 const e=parsed.enums.get('E');
 assert.equal(e.layoutUnknown ? null : e.size,1);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'),true);
});
test("#10046: same line rebind",()=>{
 const parsed=parseLocalTypesHeader("typedef A B; enum E : B { V=1 }; enum E get(void); typedef unsigned char A; typedef unsigned short B;");
 const e=parsed.enums.get('E');
 assert.equal(e.layoutUnknown ? null : e.size,1);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'),true);
});

test("#10046: conditional forward fallback unsigned char",()=>{
 const parsed=parseLocalTypesHeader("#ifdef X\ntypedef unsigned char A; int left(void);\n#else\nint right(void);\n#endif\ntypedef Future B; enum E : B { V=1 }; enum E get(void);\ntypedef unsigned char A; typedef A Future;");
 const e=parsed.enums.get('E');
 assert.equal(e.layoutUnknown ? null : e.size,1);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'),true);
});

test("#10046: conditional forward fallback unsigned int",()=>{
 const parsed=parseLocalTypesHeader("#ifdef X\ntypedef unsigned char A; int left(void);\n#else\nint right(void);\n#endif\ntypedef Future B; enum E : B { V=1 }; enum E get(void);\ntypedef unsigned int A; typedef A Future;");
 const e=parsed.enums.get('E');
 assert.equal(e.layoutUnknown ? null : e.size,null);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'),false);
});

test('#10046: fully covered prior enum aliases ignore uncertain forward redeclaration', () => {
 const parsed=parseLocalTypesHeader("#ifndef B_API_H\n#define B_API_H\n#ifdef X\ntypedef Future B; int left(void);\n#else\ntypedef Future B; int right(void);\n#endif\nenum E : B { V=1 }; enum E get(void);\n#endif\ntypedef unsigned char Future;\n#ifdef Y\n__attribute__((unused))\n#endif\ntypedef Future B;", {sourceUnitScopes:[{startLine:1,scopeId:0},{startLine:10,scopeId:1}],unitIncludedBy:[new Set([0,1]),new Set([0,1])]});
 assert.equal(parsed.enums.get('E').size,1);
 assert.notEqual(parsed.enums.get('E').layoutUnknown,true);
 assert.ok(compileParsedHeaderToIr(parsed).functions.some(fn=>fn.name==='get'));
});
test('#10046: SDK enum survives unused conditional forward redeclaration', async () => {
 const {compileSdkBatch}=await import('../js/analysis/types/core/sdk-batch-compiler.js');
 const {parseTil1Buffer}=await import('../js/analysis/types/core/til-binary-compiler.js');
 const batch=await compileSdkBatch([
 {path:'b-api.h',content:'#ifndef B_API_H\n#define B_API_H\n#include "a-types.h"\n#ifdef X\ntypedef Future B; int left(void);\n#else\ntypedef Future B; int right(void);\n#endif\nenum E : B { V=1 }; enum E get(void);\n#endif'},
 {path:'a-types.h',content:'typedef unsigned char Future;\n#include "b-api.h"\n#ifdef Y\n__attribute__((unused))\n#endif\ntypedef Future B;'}
 ],{compress:false});
 const pack=parseTil1Buffer(batch.packs[0].tilBytes);
 assert.ok(pack.types.some(x=>x.name==='E'&&x.bits===8));
 assert.ok(pack.functions.some(x=>x.name==='get'));
});

test('#10046: duplicate alias chain retains final primitive',()=>{
 const src=['typedef int T0;',...Array.from({length:30},(_,i)=>'typedef T'+i+' T'+(i+1)+'; typedef T'+i+' T'+(i+1)+';'),'T30 get(void);'].join('\n');
 const ir=compileParsedHeaderToIr(parseLocalTypesHeader(src));
 assert.ok(ir.functions.some(f=>f.name==='get'));
});
test('#10046: deep alias chain returns a bounded analysis',()=>{
 const src=['typedef int T0;',...Array.from({length:200},(_,i)=>'typedef T'+i+' T'+(i+1)+';'),'T200 get(void);'].join('\n');
 const parsed=parseLocalTypesHeader(src);
 assert.ok(parsed);
 assert.equal(compileParsedHeaderToIr(parsed).functions.some(f=>f.name==='get'),false);
});
test('#10046: conditional field aliases retain their own declaration widths',()=>{
 const src='#include <external.h>\n#ifdef X\ntypedef long T; struct Wide { T x; }; struct Wide wide(void);\n#else\ntypedef char T; struct Narrow { T x; }; struct Narrow narrow(void);\n#endif';
 const p=parseLocalTypesHeader(src,{target:'x86_64-linux-gnu'});
 assert.equal(p.structs.get('Wide').size,8);assert.equal(p.structs.get('Narrow').size,1);
});
test('#10046: unknown array extents cannot publish a fabricated size',()=>{
 const p=parseLocalTypesHeader('struct S { char bytes[sizeof(int)]; char next; }; struct P { char (*items[sizeof(int)])(void); }; void f(char x[sizeof(int)]);');
 assert.equal(p.structs.get('S').layoutState,'partial');assert.equal(p.structs.get('P').layoutState,'partial');
 assert.ok(compileParsedHeaderToIr(p).functions.some(f=>f.name==='f'));
});

test('PR #9993: trailing alignment belongs to its declarator, not the next member', () => {
  for (const [source, size, align, expected] of [
    ['struct S { char a; int b __attribute__((aligned(16))), c; char d; };',
      32, 16, [['a',0,1],['b',16,4],['c',20,4],['d',24,1]]],
    ['struct S { char a; _Alignas(8) int b __attribute__((aligned(16))), c; char d; };',
      32, 16, [['a',0,1],['b',16,4],['c',24,4],['d',28,1]]],
    ['struct S { char a; int b[2] __attribute__((aligned(8))), c[2]; };',
      24, 8, [['a',0,1],['b',8,8],['c',16,8]]],
    ['union S { int a __attribute__((aligned(16))); char b; };',
      16, 16, [['a',0,4],['b',0,1]]],
    ['struct S { char a; int b __attribute__((unused)), c; };',
      12, 4, [['a',0,1],['b',4,4],['c',8,4]]],
    ['typedef int Item; struct S { char a; Item b __attribute__((aligned(16))), c; char d; };',
      32, 16, [['a',0,1],['b',16,4],['c',20,4],['d',24,1]]],
    ['#pragma pack(push,1)\nstruct S { char a; int b __attribute__((aligned(16))); char c; };\n#pragma pack(pop)',
      6, 1, [['a',0,1],['b',1,4],['c',5,1]]],
    ['#pragma pack(push,2)\nstruct S { char a; int b __attribute__((aligned(16))), c; char d; };\n#pragma pack(pop)',
      12, 2, [['a',0,1],['b',2,4],['c',6,4],['d',10,1]]],
    ['struct __attribute__((packed)) S { char a; int b __attribute__((aligned(16))); char c; };',
      32, 16, [['a',0,1],['b',16,4],['c',20,1]]],
    ['#pragma pack(push,2)\nstruct S { char a; _Alignas(8) int b __attribute__((aligned(16))), c; char d; };\n#pragma pack(pop)',
      12, 2, [['a',0,1],['b',2,4],['c',6,4],['d',10,1]]],
    ['typedef int Item; struct S { char a; Item b __attribute__((packed)), c; char d; };',
      16, 4, [['a',0,1],['b',1,4],['c',8,4],['d',12,1]]],
    ['struct S { char a; int b __attribute__((packed, aligned(2))), c; char d; };',
      16, 4, [['a',0,1],['b',2,4],['c',8,4],['d',12,1]]],
  ]) {
    const parsed = parseLocalTypesHeader(source);
    const def = parsed.structs.get('S') ?? parsed.unions.get('S');
    const layout = compileParsedHeaderToIr(parsed).structLayouts.find(item => item.name === 'S');
    assert.deepEqual([def.size, def.align, layout.totalSize], [size, align, size], source);
    for (const fields of [def.members, layout.members]) {
      assert.deepEqual(fields.map(m => [m.name, m.offset, m.size]), expected, source);
    }
  }
});

test('PR #9993: an unknown suffix keeps member names but cannot certify the layout', () => {
  const parsed = parseLocalTypesHeader(
    'struct S { char a; int b __attribute__((aligned(MISSING))), c; }; struct Plain { int n; };',
  );
  const def = parsed.structs.get('S');
  assert.equal(def.layoutState, 'partial');
  assert.deepEqual(def.fields.map(f => [f.name, f.alignUnknown]), [['a',false],['b',true],['c',false]]);
  assert.deepEqual(compileParsedHeaderToIr(parsed).structLayouts.map(s => s.name), ['Plain']);
});

test('PR #9993: explicit MSVC member alignment can exceed pragma pack, unlike Windows GNU', () => {
  for (const [options, ms] of [
    [{ target: 'x86_64-pc-windows-msvc' }, true],
    [{ abiAdapter: { targetTriple: 'aarch64-pc-windows-msvc19.40' } }, true],
    [{ triple: 'i686-pc-windows-msvc' }, true],
    [{ target: 'x86_64-w64-windows-gnu' }, false],
    [{ platform: 'mingw32' }, false],
    [{ target: 'x86_64-unknown-linux-gnu' }, false],
    [{ targetTriple: 'aarch64-apple-darwin' }, false],
    [{}, false],
  ]) {
    for (const [declaration, expected] of [
      ['__declspec(align(8)) int y;', ms ? [16, 8, 0, 8, 12] : [6, 1, 0, 1, 5]],
      ['_Alignas(8) int y;', ms ? [16, 8, 0, 8, 12] : [6, 1, 0, 1, 5]],
      ['int y __attribute__((aligned(8))), next;', ms ? [24, 8, 0, 8, 12, 16] : [10, 1, 0, 1, 5, 9]],
      ['int y;', [6, 1, 0, 1, 5]],
    ]) {
      const parsed = parseLocalTypesHeader([
        '#pragma pack(push,1)', 'struct X { char x; ' + declaration + ' char z; };',
        '#pragma pack(pop)', 'struct Y { char x; int y; };',
      ].join('\n'), options);
      const x = parsed.structs.get('X');
      const ir = compileParsedHeaderToIr(parsed).structLayouts.find(row => row.name === 'X');
      assert.deepEqual([x.size, x.align, ...x.members.map(m => m.offset)], expected);
      assert.deepEqual([ir.totalSize, ...ir.members.map(m => m.offset)], [expected[0], ...expected.slice(2)]);
      assert.equal(parsed.structs.get('Y').members[1].offset, 4);
    }
  }
});

test('PR #9993 A132: forward tags observe the same labelled pack stack as complete records', () => {
  for (const outer of [1, 2, 4]) for (const inner of [1, 2, 4]) {
    for (const [pop, expected, next] of [
      ['absent', inner, outer], ['inner', outer, 0], ['outer', 0, 0],
      ['absent, 4', 4, outer], ['inner, 2', 2, 0],
    ]) {
      const parsed = parseLocalTypesHeader([
        '#pragma pack(push, outer, ' + outer + ')',
        '#pragma pack(push, inner, ' + inner + ')',
        '#pragma pack(pop, ' + pop + ')',
        '#pragma pack(show)',
        'struct F; union U; struct S { char x; double y; };',
        '#pragma pack(pop)',
        'struct G; struct T { char x; double y; };',
      ].join('\n'));
      const s = parsed.structs.get('S'), t = parsed.structs.get('T');
      assert.deepEqual([parsed.structs.get('F').pack, parsed.unions.get('U').pack, s.pack, s.members[1].offset],
        [expected, expected, expected, expected || 8], [outer, inner, pop].join(':'));
      assert.deepEqual([parsed.structs.get('G').pack, t.pack, t.members[1].offset], [next, next, next || 8]);
    }
  }
});

test('PR #9993 A132: forward tags use merged conditional packing, not the synthetic-token stack', () => {
  for (const other of [2, 4]) {
    const parsed = parseLocalTypesHeader([
      '#pragma pack(push, outer, 1)',
      '#if feature(1)',
      '#pragma pack(push, branch, 2)',
      '#else',
      '#pragma pack(push, branch, ' + other + ')',
      '#endif',
      'struct F; union U; struct S { char x; double y; };',
      '#pragma pack(pop, branch)',
      'struct G; struct T { char x; double y; };',
      '#pragma pack(pop, outer)',
    ].join('\n'));
    const s = parsed.structs.get('S');
    assert.deepEqual([parsed.structs.get('F').pack, parsed.unions.get('U').pack, s.pack, s.layoutState],
      other === 2 ? [2, 2, 2, 'defined'] : [0, 0, 0, 'partial']);
    assert.equal(parsed.structs.get('G').pack, 1);
    assert.equal(parsed.structs.get('T').members[1].offset, 1);
  }
});

test('PR #9993 A134: proven integer conditions retain exactly one local type and its users', () => {
  const cases = [
    ['1', 4], ['0', 8], ['1-1', 8], ['1 / 1', 4], ['0 / 1', 8], ['1 % 1', 8],
    ['0x0', 8], ['0x1', 4], ['1 << 1', 4], ['0 << 1', 8],
    ['-7 / 3 == -2', 4], ['-7 % 3 == -1', 4], ['7 % -3 == 1', 4],
    ['1 || 1/0', 4], ['0 && 1%0', 8], ['0 ? 1/0 : 1', 4],
    ['1L + 2LL == 3', 4], ['!0x0u', 4], ['(00llU)', 8],
  ];
  for (const suffix of ['U', 'L', 'ULL', 'u', 'ul', 'lu', 'LL', 'll', 'uLL', 'LLU']) {
    cases.push(['1' + suffix, 4], ['0' + suffix, 8]);
  }
  for (const [expr, size] of cases) {
    const parsed = parseLocalTypesHeader([
      '#define OPTION (' + expr + ')',
      '#if 0', 'typedef char Widget;', '#elif OPTION',
      'typedef int Widget;', '#else', 'typedef long long Widget;', '#endif',
      'struct View { Widget item; };', 'Widget item(void);',
    ].join('\n'));
    const ir = compileParsedHeaderToIr(parsed);
    assert.deepEqual(parsed.diagnostics, [], expr);
    assert.equal(ir.types.find(t => t.name === 'Widget')?.bits, size * 8, expr);
    assert.equal(ir.structLayouts.find(s => s.name === 'View')?.totalSize, size, expr);
    assert.deepEqual(ir.functions.map(f => f.name), ['item'], expr);
  }
});

test('PR #9993 A134: unsafe promotions and unevaluable active quotients stay unresolved', () => {
  for (const expr of [
    '-1 < 1U', '~0U > 0', '(1 ? -1 : 0U) < 0', '1U / 2', '1UU', '1lL', '08U',
    '1 / 0', '1 % 0', '(-9223372036854775807 - 1) / -1', '(-9223372036854775807 - 1) % -1',
    '0xffffffffffffffff / 2', '9223372036854775808L', '1LL << 63',
  ]) {
    const parsed = parseLocalTypesHeader([
      '#if ' + expr, 'int left(void);', '#else', 'int right(void);', '#endif',
    ].join('\n'));
    assert.deepEqual(parsed.functions.map(f => f.name), ['left', 'right'], expr);
    assert.ok(parsed.diagnostics.some(d => /Unresolved preprocessor condition/.test(d.message)), expr);
  }
});
