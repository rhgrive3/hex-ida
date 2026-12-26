import assert from 'node:assert/strict';
import test from 'node:test';

import { parseLocalTypesHeader, compileParsedHeaderToIr } from '../js/analysis/types/core/c11-header-parser.js';

function parse(src, opts = {}) {
  return parseLocalTypesHeader(src, opts);
}

test('C11 _Static_assert passes when true and diagnoses when false (file scope and struct scope)', () => {
  const ok = parse(`
    _Static_assert(1 == 1, "one equals one");
    _Static_assert(4 < 8, "four lt eight");
    struct Box {
      int a;
      _Static_assert(1, "inside struct true");
      int b;
    };
  `);
  assert.equal(ok.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(ok.diagnostics)}`);
  const box = ok.structs.get('Box');
  assert.ok(box, 'struct Box should be parsed');
  assert.equal(box.size, 8);
  assert.equal(box.members.length, 2);
  assert.deepEqual(box.members.map((m) => m.name), ['a', 'b']);

  const bad = parse(`
    _Static_assert(0, "boom file");
    struct Bad {
      int x;
      _Static_assert(2 + 2 == 5, "boom struct");
      int y;
    };
  `);
  assert.ok(
    bad.diagnostics.some((d) => /static assert/i.test(d.message) && d.message.includes('boom file')),
    `expected file-scope static_assert failure diagnostic, got: ${JSON.stringify(bad.diagnostics)}`,
  );
  assert.ok(
    bad.diagnostics.some((d) => /static assert/i.test(d.message) && d.message.includes('boom struct')),
    `expected struct-scope static_assert failure diagnostic, got: ${JSON.stringify(bad.diagnostics)}`,
  );
  const badStruct = bad.structs.get('Bad');
  assert.ok(badStruct);
  assert.equal(badStruct.size, 8);
  assert.deepEqual(badStruct.members.map((m) => m.name), ['x', 'y']);
});

test('C11 _Alignof evaluates primitive, pointer, and typedef alignments in _Static_assert and enum/array', () => {
  const res = parse(`
    typedef double my_double;
    _Static_assert(_Alignof(char) == 1, "char align");
    _Static_assert(_Alignof(short) == 2, "short align");
    _Static_assert(_Alignof(int) == 4, "int align");
    _Static_assert(_Alignof(double) == 8, "double align");
    _Static_assert(_Alignof(my_double) == 8, "typedef double align");
    _Static_assert(_Alignof(void *) == 8, "ptr align");
    enum AlignVals {
      A_CHAR = _Alignof(char),
      A_INT = _Alignof(int),
      A_DBL = _Alignof(double),
    };
    struct Padded {
      char buf[_Alignof(double)];
    };
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  const en = res.enums.get('AlignVals');
  assert.ok(en, 'enum AlignVals should exist');
  const map = new Map(en.items.map((m) => [m.name, m.value]));
  assert.equal(map.get('A_CHAR'), 1);
  assert.equal(map.get('A_INT'), 4);
  assert.equal(map.get('A_DBL'), 8);
  const padded = res.structs.get('Padded');
  assert.ok(padded);
  assert.equal(padded.size, 8);

  const neg = parse(`_Static_assert(_Alignof(char) == 99, "bad align");`);
  assert.ok(
    neg.diagnostics.some((d) => /static assertion failed: bad align/.test(d.message)),
    `expected bad align diagnostic, got: ${JSON.stringify(neg.diagnostics)}`,
  );
});

test('C11 _Thread_local and _Noreturn are accepted without breaking declarations or prototypes', () => {
  const res = parse(`
    _Thread_local int tls_counter;
    extern _Thread_local const char *tls_name;
    static _Thread_local int tls_arr[4];
    _Noreturn void fatal_error(int code);
    static _Noreturn void panic_msg(const char *msg);
    void _Noreturn abort_now(void);
    int after_fn(int x);
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  const fnNames = res.functions.map((f) => f.name);
  assert.ok(fnNames.includes('fatal_error'), `missing fatal_error in ${fnNames}`);
  assert.ok(fnNames.includes('panic_msg'), `missing panic_msg in ${fnNames}`);
  assert.ok(fnNames.includes('abort_now'), `missing abort_now in ${fnNames}`);
  assert.ok(fnNames.includes('after_fn'), `missing after_fn in ${fnNames}`);
});

test('C11 _Complex supports float, double, and long double sizes and alignments', () => {
  const lp64 = parse(`
    struct Cpx {
      float _Complex fc;
      double _Complex dc;
      _Complex double dc2;
      long double _Complex ldc;
    };
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(lp64.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(lp64.diagnostics)}`);
  const cpx = lp64.structs.get('Cpx');
  assert.ok(cpx, 'struct Cpx should exist');
  const byName = new Map(cpx.members.map((m) => [m.name, m]));
  assert.equal(byName.get('fc').size, 8);
  assert.equal(byName.get('fc').offset, 0);
  assert.equal(byName.get('dc').size, 16);
  assert.equal(byName.get('dc').offset, 8);
  assert.equal(byName.get('dc2').size, 16);
  assert.equal(byName.get('dc2').offset, 24);
  assert.equal(byName.get('ldc').size, 32);
  assert.equal(byName.get('ldc').offset, 48);
  assert.equal(cpx.size, 80);
  assert.equal(cpx.align, 16);
});

test('C11 _Atomic(T) type-specifier parses typedefs, struct fields, and pointer params', () => {
  const res = parse(`
    typedef _Atomic(int) atomic_int;
    typedef _Atomic(unsigned long) atomic_ulong;
    struct Node {
      _Atomic(int) state;
      _Atomic(void *) next;
      atomic_ulong version;
    };
    int atomic_load_val(const _Atomic(int) *ptr);
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  assert.ok(res.typedefs.has('atomic_int'), 'atomic_int typedef should exist');
  assert.equal(res.typedefs.get('atomic_int').name, 'int');
  const node = res.structs.get('Node');
  assert.ok(node, 'struct Node should exist');
  const byName = new Map(node.members.map((m) => [m.name, m]));
  assert.equal(byName.get('state').size, 4);
  assert.equal(byName.get('state').offset, 0);
  assert.equal(byName.get('next').size, 8);
  assert.equal(byName.get('next').offset, 8);
  assert.equal(byName.get('version').size, 8);
  assert.equal(byName.get('version').offset, 16);
  assert.equal(node.size, 24);
  const fn = res.functions.find((f) => f.name === 'atomic_load_val');
  assert.ok(fn, 'atomic_load_val should be parsed');
  assert.equal(fn.params.length, 1);
  assert.equal(fn.params[0].type.ptrDepth, 1);
});

test('C11 _Generic selects matching association or default in constant expressions', () => {
  const res = parse(`
    _Static_assert(_Generic(0, int: 1, double: 2, default: 3) == 1, "int literal");
    _Static_assert(_Generic(1.5, int: 1, double: 2, default: 3) == 2, "double literal");
    _Static_assert(_Generic(1.5f, int: 1, float: 4, double: 2, default: 3) == 4, "float literal");
    _Static_assert(_Generic(0L, int: 1, long: 5, default: 3) == 5, "long literal");
    _Static_assert(_Generic("hi", int: 1, char *: 6, default: 3) == 6, "string literal");
    _Static_assert(_Generic((unsigned short)1, int: 1, default: 9) == 9, "default branch");
    enum GenConsts {
      G_INT = _Generic(42, int: 10, default: 0),
      G_DBL = _Generic(3.14, int: 10, double: 20, default: 0),
      G_DEF = _Generic(1.0f, int: 10, double: 20, default: 30),
    };
    struct GenArr {
      char data[_Generic(0, int: 16, default: 1)];
    };
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  const en = res.enums.get('GenConsts');
  assert.ok(en, 'enum GenConsts should exist');
  const map = new Map(en.items.map((m) => [m.name, m.value]));
  assert.equal(map.get('G_INT'), 10);
  assert.equal(map.get('G_DBL'), 20);
  assert.equal(map.get('G_DEF'), 30);
  const ga = res.structs.get('GenArr');
  assert.ok(ga, 'struct GenArr should exist');
  assert.equal(ga.size, 16);

  const neg = parse(`_Static_assert(_Generic(0, int: 1, default: 2) == 2, "bad generic");`);
  assert.ok(
    neg.diagnostics.some((d) => /static assertion failed: bad generic/.test(d.message)),
    `expected bad generic diagnostic, got: ${JSON.stringify(neg.diagnostics)}`,
  );
});

test('Finding 1: _Alignof computes ABI alignment for struct, union, and typedefs on demand', () => {
  const res = parse(`
    struct Mixed {
      char c;
      double d;
    };
    union ValU {
      short s;
      int i;
      double d;
    };
    struct __attribute__((packed)) PackedMixed {
      char c;
      double d;
    };
    typedef struct Mixed MixedTD;
    typedef union ValU ValUTD;
    _Static_assert(_Alignof(struct Mixed) == 8, "struct Mixed align");
    _Static_assert(_Alignof(union ValU) == 8, "union ValU align");
    _Static_assert(_Alignof(MixedTD) == 8, "typedef struct Mixed align");
    _Static_assert(_Alignof(ValUTD) == 8, "typedef union ValU align");
    _Static_assert(_Alignof(struct PackedMixed) == 1, "packed struct align");
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);

  const neg = parse(`
    struct MixedNeg {
      char c;
      double d;
    };
    _Static_assert(_Alignof(struct MixedNeg) == 1, "must not be pre-layout 1");
  `);
  assert.ok(
    neg.diagnostics.some((d) => /static assertion failed: must not be pre-layout 1/.test(d.message)),
    `expected static assert failure for _Alignof(struct MixedNeg) == 1, got: ${JSON.stringify(neg.diagnostics)}`,
  );
});

test('Finding 2 & 3: _Generic preserves qualifiers and _Atomic on association types while stripping top-level on controlling expr', () => {
  const res = parse(`
    _Static_assert(_Generic(0, _Atomic(int): 1, default: 2) == 2, "atomic int assoc does not match int");
    _Static_assert(_Generic(0, const int: 1, int: 2) == 2, "const int assoc does not match int");
    _Static_assert(_Generic((_Atomic(int) *)0, int *: 1, default: 2) == 2, "atomic int* does not match int*");
    _Static_assert(_Generic((const int *)0, int *: 1, const int *: 2, default: 3) == 2, "const int* matches const int*");
    _Static_assert(_Generic((const int *)0, int *: 1, default: 3) == 3, "const int* does not match int*");
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
});

test('Finding 4: _Atomic(T) tracks balanced parens and diagnoses unsupported nested function-pointer declarators', () => {
  const res = parse(`
    struct CallbackHolder {
      _Atomic(void (*)(int)) cb;
      int tail;
    };
  `);
  assert.ok(
    res.diagnostics.some((d) => /Unsupported nested declarator inside _Atomic/.test(d.message)),
    `expected nested declarator diagnostic for _Atomic(void (*)(int)), got: ${JSON.stringify(res.diagnostics)}`,
  );
});

test('Finding 5: bare _Complex emits C11 constraint diagnostic instead of silent unknown primitive', () => {
  const res = parse(`
    struct BadComplex {
      _Complex x;
    };
  `);
  assert.ok(
    res.diagnostics.some((d) => /Invalid _Complex type specifier combination/.test(d.message)),
    `expected Invalid _Complex diagnostic, got: ${JSON.stringify(res.diagnostics)}`,
  );
});

test('Finding 6 & 7: _Alignof(_Atomic(int) const / int[4] / enum E) and _Generic nested/char/no-default diagnostics', () => {
  const res = parse(`
    enum SmallEnum { SE_A = 1, SE_B = 2 };
    _Static_assert(_Alignof(_Atomic(int) const) == 4, "atomic int const align");
    _Static_assert(_Alignof(int[4]) == 4, "array align equals element align");
    _Static_assert(_Alignof(enum SmallEnum) == 4, "enum align");
    _Static_assert(_Generic(_Generic(0, int: 1.5, default: 0), double: 7, default: 0) == 7, "nested generic");
    _Static_assert(_Generic('a', int: 5, char: 9, default: 0) == 5, "char literal is int");
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);

  const noMatch = parse(`
    _Static_assert(_Generic(0, double: 1) == 1, "no match without default");
  `);
  assert.ok(
    noMatch.diagnostics.some((d) => /No matching association in _Generic/.test(d.message)),
    `expected no-matching-association diagnostic, got: ${JSON.stringify(noMatch.diagnostics)}`,
  );
});


test('_Generic multi-level pointer qualifier normalization per star level', () => {
  const ok = parse(`
    _Static_assert(_Generic((const int * volatile * const)0,
      const int * volatile *: 11,
      const volatile int **: 22,
      default: 99) == 11, "per-star volatile preserved");
    _Static_assert(_Generic((int * const *)0,
      int * const *: 33,
      const int **: 44,
      default: 99) == 33, "middle const distinct from pointee const");
    _Static_assert(_Generic((int const * restrict *)0,
      const int * restrict *: 55,
      int * restrict *: 66,
      default: 99) == 55, "pointee const + restrict normalized");
    _Static_assert(_Generic((int const * const * volatile)0,
      const int * const *: 77,
      default: 99) == 77, "outer volatile stripped, inner const preserved");
  `);
  assert.equal(ok.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(ok.diagnostics)}`);
});

test('HeyDeer #1: _Alignof(enum E) uses explicit underlying type alignment instead of default 4', () => {
  const res = parse(`
    enum Small : unsigned char { S_A = 0 };
    enum Big : unsigned long long { B_A = 0 };
    enum AlignVals {
      AV_SMALL = _Alignof(enum Small),
      AV_BIG = _Alignof(enum Big),
    };
    _Static_assert(_Alignof(enum Small) == 1, "enum Small align is 1");
    _Static_assert(_Alignof(enum Big) == 8, "enum Big align is 8");
    struct Wrap {
      char buf[_Alignof(enum Small)];
    };
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  const av = new Map(res.enums.get('AlignVals').items.map((m) => [m.name, m.value]));
  assert.equal(av.get('AV_SMALL'), 1);
  assert.equal(av.get('AV_BIG'), 8);
  assert.equal(res.structs.get('Wrap').size, 1);
});

test('HeyDeer #2: conditional #if typedef ambiguity is not collapsed to last-wins in _Alignof', () => {
  const res = parse(`
    #if feature(1)
    typedef char CondT;
    #else
    typedef double CondT;
    #endif
    struct S {
      char data[_Alignof(CondT)];
    };
  `);
  assert.ok(
    res.diagnostics.some((d) => /Conflicting conditional typedef for CondT/i.test(d.message)),
    `expected conditional typedef conflict diagnostic, got: ${JSON.stringify(res.diagnostics)}`,
  );
  const s = res.structs.get('S');
  assert.ok(s, 'struct S should exist');
  assert.notEqual(s.size, 8, 'must not collapse _Alignof(CondT) to last-branch double (8)');
});

test('HeyDeer #4: _Generic resolves multi-level typedefs and matches pointer spacing canonically', () => {
  const res = parse(`
    typedef int IntA;
    typedef IntA IntB;
    typedef int **IntPP;
    struct Foo { int x; };
    typedef struct Foo *FooPtr;
    enum MultiTd {
      M_BASE = _Generic((IntB)0, int: 1, default: 2),
      M_PP = _Generic((IntPP)0, int **: 3, default: 4),
      M_STR = _Generic((FooPtr)0, struct Foo *: 5, default: 6),
    };
    _Static_assert(_Generic((IntB)0, int: 1, default: 2) == 1, "multi-level typedef matches int");
    _Static_assert(_Generic((IntPP)0, int **: 3, default: 4) == 3, "typedef int** matches int**");
    _Static_assert(_Generic((FooPtr)0, struct Foo *: 5, default: 6) == 5, "typedef struct Foo* matches struct Foo*");
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  const map = new Map(res.enums.get('MultiTd').items.map((m) => [m.name, m.value]));
  assert.equal(map.get('M_BASE'), 1);
  assert.equal(map.get('M_PP'), 3);
  assert.equal(map.get('M_STR'), 5);
});

test('HeyDeer #5: _Generic does not misclassify parenthesized expr or comparison after cast as cast type', () => {
  const res = parse(`
    _Static_assert(_Generic((1) + 2, int: 3, default: 4) == 3, "(1)+2 is int");
    _Static_assert(_Generic((double)1 > 0, int: 3, default: 4) == 3, "(double)1 > 0 is int");
    _Static_assert(_Generic((double)1, double: 5, default: 6) == 5, "pure cast (double)1 is double");
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
});

test('HeyDeer #6: _Generic types integer literals by radix, suffix, value, and ABI', () => {
  const lp64 = parse(`
    _Static_assert(_Generic(0xffffffff, int: 1, unsigned int: 2, default: 9) == 2, "0xffffffff is unsigned int");
    _Static_assert(_Generic(2147483648, int: 1, long: 2, long long: 3, default: 9) == 2, "2147483648 is long on LP64");
    _Static_assert(_Generic(1uLL, long long: 1, unsigned long long: 2, default: 9) == 2, "1uLL is unsigned long long");
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(lp64.diagnostics.length, 0, `unexpected lp64 diagnostics: ${JSON.stringify(lp64.diagnostics)}`);

  const llp64 = parse(`
    _Static_assert(_Generic(2147483648, int: 1, long: 2, long long: 3, default: 9) == 3, "2147483648 is long long on LLP64");
  `, { target: 'x86_64-pc-windows-msvc' });
  assert.equal(llp64.diagnostics.length, 0, `unexpected llp64 diagnostics: ${JSON.stringify(llp64.diagnostics)}`);
});

test('HeyDeer #7: sizeof and _Alignof result type follows ABI size_t', () => {
  const ilp32 = parse(`
    typedef unsigned int size_t;
    _Static_assert(_Generic(_Alignof(int), size_t: 1, default: 2) == 1, "32-bit _Alignof is size_t (unsigned int)");
    _Static_assert(_Generic(sizeof(int), unsigned int: 1, unsigned long: 2, default: 3) == 1, "32-bit sizeof is unsigned int");
  `, { target: 'i686-linux-gnu' });
  assert.equal(ilp32.diagnostics.length, 0, `unexpected ilp32 diagnostics: ${JSON.stringify(ilp32.diagnostics)}`);

  const llp64 = parse(`
    _Static_assert(_Generic(sizeof(int), unsigned long long: 1, unsigned long: 2, default: 3) == 1, "LLP64 sizeof is unsigned long long");
  `, { target: 'x86_64-pc-windows-msvc' });
  assert.equal(llp64.diagnostics.length, 0, `unexpected llp64 diagnostics: ${JSON.stringify(llp64.diagnostics)}`);
});

test('HeyDeer #8: _Complex function signatures are not emitted as bogus real F64 IR signatures', () => {
  const parsed = parse(`
    double _Complex cpx_fn(double _Complex z);
    double real_fn(double x);
  `, { target: 'x86_64-linux-gnu' });
  const ir = compileParsedHeaderToIr(parsed);
  const fnNames = ir.functions.map((f) => f.name);
  assert.ok(!fnNames.includes('cpx_fn'), `cpx_fn must not be emitted as real F64 signature, got: ${fnNames}`);
  assert.ok(fnNames.includes('real_fn'), `real_fn should still be emitted, got: ${fnNames}`);
});

test('HeyDeer #9: long double _Complex typedef bit-width matches target ABI', () => {
  const arm64 = parse(`typedef long double _Complex Z;`, { target: 'arm64-apple-darwin' });
  const arm64Ir = compileParsedHeaderToIr(arm64);
  const arm64Z = arm64Ir.types.find((t) => t.name === 'Z');
  assert.ok(arm64Z, 'typedef Z should exist in Apple ARM64 IR');
  assert.equal(arm64Z.bits, 128, 'Apple ARM64 long double _Complex should be 128 bits (16 bytes)');

  const x86 = parse(`typedef long double _Complex Z;`, { target: 'i686-linux-gnu' });
  const x86Ir = compileParsedHeaderToIr(x86);
  const x86Z = x86Ir.types.find((t) => t.name === 'Z');
  assert.ok(x86Z, 'typedef Z should exist in i686 IR');
  assert.equal(x86Z.bits, 192, 'i686 Linux long double _Complex should be 192 bits (24 bytes)');

  const x64 = parse(`typedef long double _Complex Z;`, { target: 'x86_64-linux-gnu' });
  const x64Ir = compileParsedHeaderToIr(x64);
  const x64Z = x64Ir.types.find((t) => t.name === 'Z');
  assert.ok(x64Z, 'typedef Z should exist in x86_64 IR');
  assert.equal(x64Z.bits, 256, 'x86_64 Linux long double _Complex should be 256 bits (32 bytes)');
});

test('HeyDeer #10: _Static_assert evaluates sizeof and diagnoses unevaluable assertions', () => {
  const ok = parse(`
    _Static_assert(sizeof(int) == 4, "int is 4 bytes");
    _Static_assert(sizeof(char[8]) == 8, "char[8] is 8 bytes");
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(ok.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(ok.diagnostics)}`);

  const bad = parse(`_Static_assert(sizeof(int) == 99, "wrong ABI");`);
  assert.ok(
    bad.diagnostics.some((d) => /static assertion failed: wrong ABI/.test(d.message)),
    `expected failing sizeof static assertion diagnostic, got: ${JSON.stringify(bad.diagnostics)}`,
  );

  const uneval = parse(`_Static_assert(UNKNOWN_SYM == 1, "cannot eval");`);
  assert.ok(
    uneval.diagnostics.some((d) => /static assertion could not be evaluated: cannot eval/.test(d.message)),
    `expected unevaluable static assertion diagnostic, got: ${JSON.stringify(uneval.diagnostics)}`,
  );
});


test('Cross-review #1: _Static_assert(sizeof(struct S)) and typedef struct do not hit TDZ on resolvedLayoutCache', () => {
  const ok = parse(`
    struct S { int a; int b; };
    typedef struct S TypedefStruct;
    _Static_assert(sizeof(struct S) == 8, "struct S is 8 bytes");
    _Static_assert(sizeof(TypedefStruct) == 8, "TypedefStruct is 8 bytes");
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(ok.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(ok.diagnostics)}`);

  const bad = parse(`
    struct S { int a; int b; };
    _Static_assert(sizeof(struct S) == 16, "struct S wrong size");
  `, { target: 'x86_64-linux-gnu' });
  assert.ok(
    bad.diagnostics.some((d) => /static assertion failed: struct S wrong size/.test(d.message)),
    `expected failing struct sizeof diagnostic, got: ${JSON.stringify(bad.diagnostics)}`,
  );
});

test('Cross-review #2: const typedef pointer places qualifier after * (int * const, not const int *)', () => {
  const res = parse(`
    typedef int *P;
    typedef const P CP;
    enum Cr2 {
      A = _Generic((CP)0, int *: 1, const int *: 2, default: 0),
      B = _Generic((P)0, int *: 1, const int *: 2, default: 0),
    };
  `);
  const map = new Map(res.enums.get('Cr2').items.map((m) => [m.name, m.value]));
  assert.equal(map.get('A'), 1, 'top-level const on pointer typedef strips to int *');
  assert.equal(map.get('B'), 1, 'plain pointer typedef matches int *');
});

test('Cross-review #3: _Generic unwraps _Atomic(...) anywhere in non-pointer controlling expr', () => {
  const res = parse(`
    enum Cr3 {
      A = _Generic((const _Atomic(int))0, int: 1, default: 0),
      B = _Generic((_Atomic(int) const)0, int: 1, default: 0),
    };
  `);
  const map = new Map(res.enums.get('Cr3').items.map((m) => [m.name, m.value]));
  assert.equal(map.get('A'), 1, '(const _Atomic(int))0 should match int');
  assert.equal(map.get('B'), 1, '(_Atomic(int) const)0 should match int');
});

test('Cross-review #4: tokenizeC11 supports hexadecimal floating-point literals (0x1.fp3)', () => {
  const res = parse(`
    enum Cr4 {
      A = _Generic(0x1.fp3, double: 1, float: 2, default: 0),
      B = _Generic(0x1.fp3f, float: 1, double: 2, default: 0),
      C = _Generic(0X2P-4, double: 1, default: 0),
    };
  `);
  const map = new Map(res.enums.get('Cr4').items.map((m) => [m.name, m.value]));
  assert.equal(map.get('A'), 1, '0x1.fp3 should be double');
  assert.equal(map.get('B'), 1, '0x1.fp3f should be float');
  assert.equal(map.get('C'), 1, '0X2P-4 should be double');
});

test('Cross-review #5: _Alignof((int)) unwraps balanced outer parens', () => {
  const ok = parse(`
    _Static_assert(_Alignof((int)) == 4, "_Alignof((int)) is 4");
    _Static_assert(_Alignof(((double))) == 8, "_Alignof(((double))) is 8");
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(ok.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(ok.diagnostics)}`);
});

test('Cross-review #6: _Generic handles leading unary +/-/~/! and mixed integer usual arithmetic conversions', () => {
  const res = parse(`
    enum Cr6 {
      U1 = _Generic(-1, int: 1, default: 0),
      U2 = _Generic(+1L, long: 1, default: 0),
      U3 = _Generic(~1u, unsigned int: 1, default: 0),
      U4 = _Generic(!1.0, int: 1, double: 2, default: 0),
      M1 = _Generic(1 + 2u, unsigned int: 1, int: 2, default: 0),
      M2 = _Generic(1 + 2L, long: 1, int: 2, default: 0),
    };
  `, { target: 'x86_64-linux-gnu' });
  const map = new Map(res.enums.get('Cr6').items.map((m) => [m.name, m.value]));
  assert.equal(map.get('U1'), 1, '-1 should be int');
  assert.equal(map.get('U2'), 1, '+1L should be long');
  assert.equal(map.get('U3'), 1, '~1u should be unsigned int');
  assert.equal(map.get('U4'), 1, '!1.0 should be int');
  assert.equal(map.get('M1'), 1, '1 + 2u should be unsigned int');
  assert.equal(map.get('M2'), 1, '1 + 2L should be long');
});

test('Cross-review #7: _Static_assert evaluates sizeof on string literals', () => {
  const ok = parse(`
    _Static_assert(sizeof("abc") == 4, "abc + NUL is 4");
    _Static_assert(sizeof("") == 1, "empty string + NUL is 1");
    _Static_assert(sizeof("a\\nb\\x41") == 5, "escaped string + NUL is 5");
  `, { target: 'x86_64-linux-gnu' });
  assert.equal(ok.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(ok.diagnostics)}`);
});

test('Cross-review Round 2: tokenizeC11 supports signed exponents in decimal floating-point literals', () => {
  const res = parse(`
    enum CrR2 {
      A = _Generic(1.0e+3f, float: 1, double: 2, long double: 3, default: 0),
      B = _Generic(1.0e-3f, float: 1, double: 2, long double: 3, default: 0),
      C = _Generic(1.0E+3, float: 1, double: 2, long double: 3, default: 0),
      D = _Generic(1.0e-3L, float: 1, double: 2, long double: 3, default: 0),
    };
  `);
  assert.equal(res.diagnostics.length, 0, `unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  const map = new Map(res.enums.get('CrR2').items.map((m) => [m.name, m.value]));
  assert.equal(map.get('A'), 1, '1.0e+3f should be float');
  assert.equal(map.get('B'), 1, '1.0e-3f should be float');
  assert.equal(map.get('C'), 2, '1.0E+3 should be double');
  assert.equal(map.get('D'), 3, '1.0e-3L should be long double');
});

test('REG-C11-SIZEOF-DURING-PARSE: early sizeof uses the declared enum type and never publishes a provisional layout', () => {
  const res = parse(`
    enum E : unsigned char { A };
    struct Inner { enum E e; char c; };
    struct S { struct Inner i; enum E last; };
    union U { enum E e; char c; };
    _Static_assert(sizeof(struct S) == 3, "struct");
    _Static_assert(sizeof(union U) == 1, "union");
    struct Late { struct S s; short tail; };
  `);
  assert.deepEqual(res.diagnostics, []);
  assert.equal(res.structs.get('S').size, 3);
  assert.equal(res.structs.get('Inner').size, 2);
  assert.equal(res.unions.get('U').size, 1);
  assert.equal(res.structs.get('Late').size, 6);
});

test('REG-C11-SIZEOF-ARRAY-TYPEDEF: every typedef level contributes its array length once', () => {
  const res = parse(`
    typedef char Buffer[16];
    typedef Buffer Pair[2];
    typedef int *Ptrs[4];
    struct Q { Pair p; };
    _Static_assert(sizeof(Buffer) == 16, "one level");
    _Static_assert(sizeof(Pair) == 32, "nested");
    _Static_assert(sizeof(Buffer[3]) == 48, "explicit dimension");
    _Static_assert(sizeof(Ptrs) == 32, "pointer elements");
    _Static_assert(sizeof(struct Q) == 32, "member");
  `);
  assert.deepEqual(res.diagnostics, []);
  const open = parse('typedef char Open[]; _Static_assert(sizeof(Open) == 1, "no size");');
  assert.ok(open.diagnostics.length > 0, 'an incomplete array has no size');
});

test('REG-C11-SIZEOF-SUBSCRIPT: a subscript on a string selects one char', () => {
  const res = parse(`
    _Static_assert(sizeof("abc"[0]) == 1, "zero index");
    _Static_assert(sizeof("abc"[2]) == 1, "nonzero index");
    _Static_assert(sizeof("abc") == 4, "whole array");
    _Static_assert(sizeof(int[3]) == 12, "type dimension");
  `);
  assert.deepEqual(res.diagnostics, []);
});

test('REG-C11-GENERIC-POINTER-QUAL / TERNARY / UNRESOLVED', () => {
  const res = parse(`
    typedef int *P;
    typedef const P *Q;
    enum R {
      PTR = _Generic((const P *)0, int * const *: 1, const int **: 2, default: 3),
      TD = _Generic((Q)0, int * const *: 1, const int **: 2, default: 3),
      ASSOC = _Generic((int **)0, const P *: 1, P *: 2, default: 3),
      TOP = _Generic((const P)0, int *: 1, default: 3),
      TERN = _Generic(1 < 2 ? 1.0 : 2.0, int: 1, double: 2, default: 3),
      MIXED = _Generic(1 ? 1 : 2u, int: 1, unsigned int: 2, default: 3),
      NEST = _Generic(1 ? 0 ? 1 : 2 : 3.0f, int: 1, float: 2, default: 3),
      CMP = _Generic((1 ? 1.0 : 2.0) < 3, int: 1, double: 2, default: 3),
    };
  `);
  assert.deepEqual(res.diagnostics, []);
  assert.deepEqual(Object.fromEntries(res.enums.get('R').items.map((m) => [m.name, Number(m.value)])),
    { PTR: 1, TD: 1, ASSOC: 2, TOP: 1, TERN: 2, MIXED: 2, NEST: 2, CMP: 1 });

  const conditional = parse(`
#if feature(1)
    typedef int T;
#else
    typedef double T;
#endif
    struct S { char a[_Generic(0, T: 4, default: 8)]; };
    struct Known { char a[_Generic(0, T: 4, int: 2, default: 8)]; };
  `);
  assert.equal(conditional.structs.get('S').layoutUnknown, true, 'default must not win over an unresolved type');
  assert.equal(conditional.structs.get('Known').size, 2, 'an exact match stays exact');
});

test('REG-C11-SIZEOF-UNSAFE / GENERIC-DUPLICATE / void / unary operand', () => {
  const values = (src) => {
    const res = parse(src);
    return { res, enums: Object.fromEntries((res.enums.get('E')?.items ?? []).map((m) => [m.name, m.value == null ? null : Number(m.value)])) };
  };
  const ok = values('enum E { A = _Generic(1.0 + -1, double: 1, default: 2), B = _Generic(2 * -1.0, double: 1, default: 2), C = _Generic(1 - +1u, unsigned int: 1, default: 2) };\n_Static_assert(sizeof(int[1024][1024]) == 4194304, "2d");');
  assert.deepEqual(ok.res.diagnostics, []);
  assert.deepEqual(ok.enums, { A: 1, B: 1, C: 1 });
  for (const dup of ['int: 1, int: 2', 'int: 1, signed int: 2', 'int: 1, default: 2, default: 3', 'double: 1, double: 2, int: 3']) {
    const res = parse(`struct S { char a[_Generic(0, ${dup})]; };`);
    assert.ok(res.diagnostics.some((d) => /Duplicate association/.test(d.message)), dup);
    assert.notEqual(res.structs.get('S')?.size, 1, dup);
  }
  for (const bad of ['sizeof(int[1073741824][1073741824])', 'sizeof(void)', 'sizeof(const void)', '_Alignof(void)']) {
    const res = parse(`_Static_assert(${bad} >= 0, "x");`);
    assert.notDeepEqual(res.diagnostics, [], bad);
  }
});

test('#10194 ANA-R7-001 / R8-001 rejects unsafe extents and IR bit counts', () => {
  const parsed = parseLocalTypesHeader(`
    struct Dim { int a[2147483647][2147483647]; int tail; };
    struct Callbacks { int (*a[2147483647][2147483647])(void); };
    struct Bytes { int a[4503599627370496]; };
    struct Bits { char a[1125899906842624]; };
    union Big { struct Bits x; int y; };
    struct Sum { char a[1125899906842623]; char b; };
    typedef int Huge[4503599627370496];
    typedef char Limit[1125899906842623];
    struct Small { int a[2][3]; int tail; };
  `);
  for (const def of [...parsed.structs.values(), ...parsed.unions.values()]) {
    if (def.name !== 'Small') assert.equal(def.layoutState, 'partial', def.name);
  }
  const ir = compileParsedHeaderToIr(parsed);
  assert.ok(ir.types.every(t => Number.isSafeInteger(t.bits)));
  assert.equal(ir.types.find(t => t.name === 'Limit').bits, 9007199254740984);
  assert.deepEqual(ir.structLayouts.map(t => t.name), ['Small']);
  assert.equal(ir.structLayouts[0].members[1].offset, 24);
});

test('#10194 ANA-R7-002 packed mixed bitfields consume only occupied bytes', () => {
  for (const tag of ['struct __attribute__((packed))', '#pragma pack(1)\nstruct']) {
    const parsed = parseLocalTypesHeader(tag + ' S { unsigned char a:4; unsigned b:5; char c; };');
    const s = compileParsedHeaderToIr(parsed).structLayouts[0];
    assert.equal(s.totalSize, 3);
    assert.deepEqual(s.members.map(m => [m.offset, m.size, m.bfLsb, m.bfWidth]),
      [[0, 1, 0, 4], [0, 2, 4, 5], [2, 1, 0, 0]]);
  }
});

test('#10194 ANA-R8-002 preserves parenthesized names on members and parameters', () => {
  const parsed = parseLocalTypesHeader('struct S { int (a); int ((b))[2]; }; void f(int (p));');
  assert.deepEqual(parsed.structs.get('S').members.map(m => [m.name, m.size]), [['a', 4], ['b', 8]]);
  assert.equal(parsed.functions[0].params[0].name, 'p');
});

test('#10194 ANA-R8-003 inner dimensions must be complete', () => {
  const parsed = parseLocalTypesHeader('struct S { int a[4][]; int b; }; struct F { int n; int a[][4]; };');
  assert.equal(parsed.structs.get('S').layoutState, 'partial');
  assert.equal(parsed.structs.get('F').size, 4);
  assert.deepEqual(compileParsedHeaderToIr(parsed).structLayouts.map(s => s.name), ['F']);
});

test('#10194 ANA-R8-004 diagnoses invalid signed floating-point types', () => {
  const parsed = parseLocalTypesHeader('unsigned double x; signed float y; long double valid;');
  assert.deepEqual(parsed.diagnostics.map(d => d.message), [
    "Invalid type specifier combination 'unsigned double'",
    "Invalid type specifier combination 'signed float'",
  ]);
});

test('#10194 ANA-R9-001 implicit enum type covers the full enumerator range', () => {
  const parsed = parseLocalTypesHeader(`
    enum E { A = 0x8000000000000000ULL, B };
    struct S { enum E e; char tail; };
    enum N { M = -0x100000000LL };
    enum F { U = 0xFFFFFFFFU };
    enum G { V = 2 };
    enum Explicit : unsigned short { Small = 2 };
  `);
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.enums.find(e => e.name === 'E').items.map(i => i.value),
    [0x8000000000000000n, 0x8000000000000001n]);
  assert.equal(ir.structLayouts[0].members[1].offset, 8);
  assert.equal(ir.structLayouts[0].totalSize, 16);
  for (const [name, bits, tid] of [['E', 64, 10], ['N', 64, 9], ['F', 32, 8], ['G', 32, 7], ['Explicit', 16, 6]]) {
    const t = ir.types.find(t => t.name === name);
    assert.deepEqual([t.bits, t.pointeeTid], [bits, tid], name);
  }
});

test('#10194 ANA-R8-004 invalid members cannot silently shrink the surrounding layout', () => {
  const parsed = parseLocalTypesHeader('struct S { unsigned double x; char c; };');
  assert.equal(parsed.structs.get('S').layoutState, 'partial');
  assert.deepEqual(compileParsedHeaderToIr(parsed).structLayouts, []);
});

test('#10197 unknown array bounds still decay in function parameters only', () => {
  const parsed = parse(`
    void f(unsigned n, int a[n]);
    void g(int a[*]);
    void controls(int scalar, int *ptr, int (*row)[4], int a[3], int *items[*]);
    struct Unknown { int a[missing]; char tail; };
  `);
  const ir = compileParsedHeaderToIr(parsed);
  const [f, g, controls] = ir.functions;
  const [scalar, ptr, row, fixed, items] = controls.paramHexTypes;
  assert.notEqual(scalar, ptr);
  assert.deepEqual([f.paramHexTypes[1], g.paramHexTypes[0], row, fixed], [ptr, ptr, ptr, ptr]);
  assert.notEqual(items, ptr);
  assert.deepEqual(parsed.functions[2].params.map(p => p.type.ptrDepth), [0, 1, 1, 1, 2]);
  assert.equal(parsed.structs.get('Unknown').layoutState, 'partial');
  assert.deepEqual(ir.structLayouts, []);
});

test('#10197 zero-width barriers in packed records follow target alignment', () => {
  // Clang 18 -Xclang -fdump-record-layouts-complete. AAPCS64 also
  // propagates the barrier alignment to the enclosing record.
  for (const [target, align, size, tail] of [
    ['x86_64-linux-gnu', 1, 6, 5],
    ['aarch64-linux-gnu', 4, 8, 5],
    ['arm64-apple-darwin', 1, 6, 5],
    ['x86_64-pc-windows-msvc', 1, 9, 8],
    ['x86_64-w64-windows-gnu', 4, 12, 8],
  ]) {
    for (const tag of ['struct __attribute__((packed))', '#pragma pack(1)\nstruct']) {
      const parsed = parse(tag + ' S { unsigned a:1; unsigned :0; unsigned b:1; char tail; };', { target });
      assert.deepEqual(parsed.diagnostics, []);
      const s = compileParsedHeaderToIr(parsed).structLayouts[0];
      assert.deepEqual([s.totalSize, parsed.structs.get('S').align], [size, align], target);
      assert.deepEqual(s.members.map(m => [m.name, m.offset, m.bfLsb]),
        [['a', 0, 0], ['b', 4, 0], ['tail', tail, 0]], target);
    }
  }
});

test('#10197 packed and ordinary members share the same next bit on GNU targets', () => {
  for (const target of ['x86_64-linux-gnu', 'aarch64-linux-gnu']) {
    for (const [first, second, bit, tail, size] of [
      ['4 __attribute__((packed))', '5', 4, 2, 4],
      ['4', '5 __attribute__((packed))', 4, 2, 4],
      ['4', '5', 4, 2, 4],
      // Only a packed second member may straddle the 32-bit boundary.
      ['30 __attribute__((packed))', '5', 32, 5, 8],
      ['30', '5 __attribute__((packed))', 30, 5, 8],
      ['4', '5 __attribute__((packed, aligned(2)))', 16, 3, 4],
    ]) {
      const src = `struct S { unsigned a:${first}; unsigned b:${second}; char tail; };`;
      const parsed = parse(src, { target });
      assert.deepEqual(parsed.diagnostics, [], src);
      const s = compileParsedHeaderToIr(parsed).structLayouts[0];
      const [a, b, c] = s.members;
      assert.deepEqual([a.offset, a.bfLsb, b.offset * 8 + b.bfLsb, b.bfWidth, c.offset, s.totalSize],
        [0, 0, bit, 5, tail, size], src);
    }
  }
});

test('#10197 packed specifier positions and anonymous padding survive layout export', () => {
  for (const decl of ['__attribute__((packed)) unsigned b:5', 'unsigned __attribute__((packed)) b:5']) {
    const p = parse(`struct S { unsigned a:30; ${decl}; char tail; };
      struct Pad { unsigned :3; };
      struct Unknown { unsigned a:MISSING __attribute__((packed)); int b; };`,
      { target: 'x86_64-linux-gnu' });
    const layouts = compileParsedHeaderToIr(p).structLayouts;
    assert.deepEqual(layouts.map(s => [s.name, s.totalSize]), [['S', 8], ['Pad', 1]]);
    const b = layouts[0].members[1];
    assert.deepEqual([b.offset, b.bfLsb, b.bfWidth], [3, 6, 5]);
    assert.equal(layouts[1].members[0].size, 1);
    assert.equal(p.structs.get('Unknown').layoutState, 'partial');
  }
});

test('#10197 Microsoft bitfield barriers require a preceding allocation unit', () => {
  for (const target of ['x86_64-w64-windows-gnu', 'x86_64-pc-windows-msvc']) {
    for (const [pragma, attr] of [['', '__attribute__((packed))'], ['#pragma pack(1)', ''], ['', '']]) {
      const p = parse(`
        ${pragma}
        struct ${attr} S { char x; unsigned :0; char tail; };
        union ${attr} U { char x; unsigned :0; char tail; };
        struct ${attr} T { unsigned :0; char tail; };
        _Static_assert(_Alignof(struct S) == 1 && sizeof(struct S) == 2, "inactive barrier");
      `, { target });
      assert.deepEqual(p.diagnostics, [], target);
      for (const [name, tail, size] of [['S', 1, 2], ['U', 0, 1], ['T', 0, 1]]) {
        const def = p.structs.get(name) ?? p.unions.get(name);
        assert.deepEqual([def.members.at(-1).offset, def.size, def.align], [tail, size, 1], target);
      }
    }
  }
});

test('#10197 pragma caps record alignment but does not clamp bitfield positions', () => {
  const cycle = parse('struct S { struct S x; unsigned b:2; }; _Static_assert(_Alignof(struct S)==1,"cycle");');
  assert.ok(cycle.diagnostics.some(d => /could not be evaluated: cycle/.test(d.message)));
  for (const target of ['x86_64-linux-gnu', 'aarch64-linux-gnu']) {
    for (const cap of [1, 2]) {
      const recordAlign = target === 'aarch64-linux-gnu' ? 8 : cap;
      const size = recordAlign === 8 ? 16 : 10;
      const p = parse(`
        #pragma pack(${cap})
        struct Barrier { unsigned a:3; unsigned :0 __attribute__((aligned(8))); unsigned b:2; char tail; };
        struct Over { unsigned a:3; unsigned b:1 __attribute__((aligned(8))); char tail; };
        struct Exact { unsigned a:3; unsigned b:1 __attribute__((aligned(${cap}))); char tail; };
        struct Packed { unsigned char a:3; unsigned b:1 __attribute__((packed)); char tail; };
        _Static_assert(_Alignof(struct Barrier) == ${recordAlign} && sizeof(struct Barrier) == ${size}, "barrier");
        _Static_assert(_Alignof(struct Packed) == ${cap}, "pragma");
      `, { target });
      assert.deepEqual(p.diagnostics, [], target);
      const layouts = compileParsedHeaderToIr(p).structLayouts;
      assert.deepEqual(layouts.map(s => {
        const [, b, tail] = s.members;
        return [s.name, b.offset * 8 + b.bfLsb, tail.offset, s.totalSize, p.structs.get(s.name).align];
      }), [
        ['Barrier', 64, 9, size, recordAlign],
        ['Over', 3, 1, 2, cap],
        ['Exact', cap * 8, cap + 1, cap + 2, cap],
        ['Packed', 3, 1, 2, cap],
      ]);
    }
  }
});

test('#10197 Microsoft packed units and union barriers follow Clang record layouts', () => {
  for (const [target, msvc] of [['x86_64-w64-windows-gnu', false], ['x86_64-pc-windows-msvc', true]]) {
    const p = parse(`
      #pragma pack(1)
      struct Same { char x; unsigned a:1; unsigned :0; char tail; };
      struct Wide { char x; unsigned a:25; unsigned :0; char tail; };
      struct Mixed { unsigned char a:3; unsigned b:4; char tail; };
      union Active { unsigned char a:1; unsigned :0; char x; };
      union Empty { unsigned :0; };
    `, { target });
    assert.deepEqual(p.diagnostics, []);
    const shape = name => {
      const d = p.structs.get(name) ?? p.unions.get(name);
      return [d.size, d.align, d.members.map(m => m.offset)];
    };
    assert.deepEqual(shape('Same'), msvc ? [6, 1, [0, 1, 5]] : [8, 4, [0, 1, 4]]);
    assert.deepEqual(shape('Wide'), msvc ? [6, 1, [0, 1, 5]] : [12, 4, [0, 1, 8]]);
    assert.deepEqual(shape('Mixed'), [6, 1, [0, 1, 5]]);
    assert.deepEqual(shape('Active'), [msvc ? 4 : 1, 1, [0, 0]]);
    assert.deepEqual(shape('Empty'), [msvc ? 4 : 1, 1, []]);
  }
});
