import assert from 'node:assert/strict';
import test from 'node:test';

import { parseLocalTypesHeader } from '../js/analysis/types/core/c11-header-parser.js';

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

test('Finding 2 & 3: _Generic unwraps _Atomic(...) before qualifiers and preserves pointee const', () => {
  const res = parse(`
    _Static_assert(_Generic(0, _Atomic(int): 1, default: 2) == 1, "atomic int matches int");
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
