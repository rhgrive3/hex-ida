// #10201: Run node scripts/build-wasm.mjs before local tests. The bundled WASM may lag this source revision.
import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupBatchWasm } from '../../js/decompiler/ida-batch-wasm.js';
import { idaStyleCoreWasm } from '../../js/decompiler/ida-style-wasm-bridge.js';

function rows(sig, body) {
  return [sig, '{', ...body.map(line => '    ' + line), '}'];
}

function clean(op, lines) {
  const out = cleanupBatchWasm(lines, op, { _engine: 'wasm' });
  assert.ok(Array.isArray(out));
  return out;
}

function style(sig, body, reexecutable, tidyExpressions = true) {
  const out = idaStyleCoreWasm(rows(sig, body), { _engine: 'wasm', reexecutable, tidyExpressions });
  assert.ok(Array.isArray(out));
  return out.join(' ').replace(/\s+/g, ' ');
}

test('C6-001 alias chains retain intermediate conversions and avoid name capture', () => {
  const types = ['int', 'unsigned int', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t'];
  // For these scalar types converting to T twice is exactly converting to T
  // once. Check the production admission predicate over every pair.
  for (const a of types) for (const b of types) {
    const sig = 'uint64_t f(uint64_t x)';
    const input = rows(sig, [`${a} tmp = x;`, `${b} out = tmp;`, 'return out;']);
    const expected = a === b ? rows(sig, [`${b} out = x;`, 'return out;']) : input;
    assert.deepEqual(clean(2, input), expected);
  }
  const shadow = rows('int f(int x)', ['{', '    int a = x;', '    int x = a;', '    return x;', '}']);
  assert.deepEqual(clean(2, shadow), shadow);
});

test('C6-002 a shadowing declaration cannot supply the outer cast type', () => {
  for (const outer of ['uint64_t', 'int64_t', 'void *']) {
    for (const inner of ['uint32_t', 'int32_t']) {
      const input = rows(`uint64_t f(${outer} x)`, [
        `use((${inner})x);`, '{', `    ${inner} x = 0;`, '    use(x);', '}', `return (${inner})x;`,
      ]);
      assert.deepEqual(clean(5, input), input);
    }
  }
  const global = ['static uint64_t x;', ...rows('uint64_t f(void)', [
    '{', '    uint32_t x = 0;', '    use(x);', '}', 'return (uint32_t)x;',
  ])];
  assert.deepEqual(clean(5, global), global);
  const loop = rows('uint64_t f(uint32_t x)', [
    'for (uint64_t x = 0; x < 10; ++x) {', '    use((uint32_t)x);', '}', 'return x;',
  ]);
  assert.deepEqual(clean(5, loop), loop);
  const simple = rows('uint32_t f(uint32_t x)', ['return (uint32_t)x;']);
  assert.equal(clean(5, simple)[2], '    return x;');
});

test('#10201 initializer braces keep later declarators in the same scope', () => {
  for (const decl of [
    ['uint64_t a[] = {0}, x;'],
    ['uint64_t a = (uint64_t){0}, x;'],
    ['uint64_t a = 1 + (uint64_t){0}, x;'],
    ['uint64_t a = f((uint64_t){0}, 1), x;'],
    ['uint64_t a = (uint64_t)', '{0}, x;'],
    ['uint64_t a[][2] = {{0, 1}, {2, 3}}, x;'],
    ['uint64_t a[] = {', '    0, 1', '}, x;'],
  ]) {
    const input = ['static uint32_t x;', ...rows('void f(void)', [
      ...decl, 'x = 0x100000000ULL;', 'use((uint32_t)x);',
    ])];
    assert.deepEqual(clean(5, input), input);
  }
  const statement = ['static uint32_t x;', ...rows('void f(void)', [
    'uint64_t a = 1 + ({ uint64_t x = 0x100000000ULL; use((uint32_t)x); 0; });',
  ])];
  assert.deepEqual(clean(5, statement), statement);
  for (const expression of [
    ['uint64_t a = 1 + ({ uint64_t x = (uint64_t){0x100000000ULL}; use((uint32_t)x); 0; });'],
    ['uint64_t a = 1 + ({', 'uint64_t x = (uint64_t){0x100000000ULL};', 'use((uint32_t)x);', '0; });'],
  ]) {
    const nested = ['static uint32_t x;', ...rows('void f(void)', [
      ...expression, 'printf("%p", &x);', 'use((uint32_t)x);',
    ])];
    const expected = nested.slice();
    expected[expected.length - 3] = '    printf("%p", (void *)&x);';
    expected[expected.length - 2] = '    use(x);';
    assert.deepEqual(clean(5, nested), expected);
  }
  const shadow = rows('void f(uint64_t x)', [
    'uint64_t a = 1 + ({', 'uint64_t x;', 'x = 1;', 'use((uint32_t)x);', '0; });',
  ]);
  assert.deepEqual(clean(5, shadow), shadow);
  const simple = rows('void f(void)', ['uint32_t a[] = {0}, x;', 'x = 1;', 'use((uint32_t)x);']);
  assert.equal(clean(5, simple).at(-2), '    use(x);');
});

test('#10201 a postfix volatile qualifier shadows the outer cast type', () => {
  for (const type of ['volatile uint64_t', 'uint64_t volatile', 'uint64_t const volatile']) {
    const input = rows('uint32_t f(uint32_t x)', [
      '{', '    ' + type + ' x = 0;', '    use((uint32_t)x);', '}', 'return x;',
    ]);
    assert.deepEqual(clean(5, input), input);
  }
});

test('#10201 compound specifiers and qualified pointers hide the outer cast type', () => {
  for (const type of [
    'unsigned long long volatile', 'long unsigned int', 'unsigned volatile long long int',
    'uint64_t * volatile', 'uint64_t *const restrict', 'uint64_t ** volatile', 'int *const *restrict',
  ]) {
    const input = rows('uint32_t f(uint32_t x)', [
      '{', '    ' + type + ' x = ' + (type.includes('*') ? '0' : '0x100000001ULL') + ';',
      '    use((uint32_t)x);', '}', 'return x;',
    ]);
    assert.deepEqual(clean(5, input), input, type);
  }
});

test('C6-003 propagated integers retain the declared type before arithmetic', () => {
  const sig = 'uint64_t f(int x)';
  for (const mode of [true, false]) {
    const expr = (type, value, use) => style(sig, [`${type} v;`, `v = ${value};`, `return ${use};`], mode);
    assert.match(expr('uint32_t', '1', 'v - 2'), /return 1 - 2u;/);
    assert.match(expr('uint64_t', '1', 'v << 40'), /return 1ULL << 40;/);
    assert.match(expr('uint8_t', '300', 'v'), /return \((?:uint8_t|unsigned __int8)\)300;/);
    assert.match(expr('int32_t', '0xFFFFFFFF', 'v'), /return -1;/);
    assert.match(style(sig, ['uint64_t v;', 'v = 1;', 'foo(v);', 'bar(v);', 'return v;'], mode),
      /foo\(1ULL\); bar\(1ULL\);/);
  }
  // Before expression tidying, the substitution must retain the exact
  // assignment conversion for any literal, independent of its magnitude.
  for (const bits of [8, 16, 32, 64]) for (const sign of ['', 'u']) {
    const type = `${sign}int${bits}_t`;
    const code = style(sig, [`${type} v;`, 'v = 0xFFFFFFFFFFFFFFFFULL;', 'return v >> 1;'], true, false);
    assert.ok(code.includes(`return (${type})0xFFFFFFFFFFFFFFFFULL >> 1;`), code);
  }
});

test('#10201 do-to-for checks the initial comparison after assignment conversion', () => {
  for (const mode of [true, false]) {
    const loop = (type, arg = '+i') => style('int f(void)', [
      `${type} i;`, 'i = 256;', 'do {', `    work(${arg});`, '    ++i;', '} while (i != 0);', 'return i;',
    ], mode, false);
    // #10201: work(i) may be a typedef declaration. Unary + rules it out.
    assert.match(loop('uint16_t', 'i'), /i = 256; do \{ work\(i\); \+\+i; \} while \( i != 0 \);/);
    assert.match(loop('uint8_t'), /i = 256; do \{ work\(\+i\); \+\+i; \} while \( i != 0 \);/);
    assert.match(loop('uint16_t'), /for \( i = 256; i != 0; \+\+i \) work\(\+i\);/);
  }
});

test('#10201 guarded loop proofs respect stored values, comparison types and target widths', () => {
  for (const mode of [true, false]) {
    const guarded = (type, guard, init, cond, arg = '+i') => style('int f(int32_t n)', [
      `${type} i;`, `if (${guard}) {`, `    i = ${init};`, '    do {', `        work(${arg});`,
      '        ++i;', `    } while (${cond});`, '}', 'return 0;',
    ], mode, false);
    assert.match(guarded('int32_t', 'n != 0', 'n', 'i != 0', 'i'), /do \{ work\(i\); \+\+i; \} while \( i != 0 \);/);
    assert.match(guarded('uint8_t', 'n != 0', 'n', 'i != 0'), /do \{ work\(\+i\); \+\+i; \} while \( i != 0 \);/);
    assert.match(guarded('int32_t', 'n > 256U', '256', 'i < n'), /do \{ work\(\+i\); \+\+i; \} while \( i < n \);/);
    assert.match(guarded('int32_t', 'n != 0', 'n', 'i != 0'), /for \( i = n; i != 0; \+\+i \) work\(\+i\);/);
    assert.match(style('int f(void)', [
      'unsigned long i;', 'i = 0x100000000ULL;', 'do {', '    work(+i);', '    ++i;', '} while (i != 0);', 'return 0;',
    ], mode, false), /do \{ work\(\+i\); \+\+i; \} while \( i != 0 \);/);
  }
});

test('#10201 case labels preserve shadowing and typedef bounds require an integer proof', () => {
  for (const mode of [true, false]) {
    const scoped = style('int f(uint32_t i, int x)', [
      'switch (x) {', '    case 0:', '        work(7);', '        uint8_t i;', '    case 1:',
      '        i = 256;', '        do {', '            work(+i);', '            ++i;',
      '        } while (i != 0);', '        break;', '}', 'return 0;',
    ], mode, false);
    assert.match(scoped, /case 1: i = 256; do \{ work\(\+i\); \+\+i; \} while \( i != 0 \);/);
    const bounded = (type, arg = '+i') => style(`int f(${type} n)`, [
      'int32_t i;', 'if (n >= 16777217) {', '    i = 16777216;', '    do {', `        work(${arg});`,
      '        ++i;', '    } while (i < n);', '}', 'return 0;',
    ], mode, false);
    assert.match(bounded('int32_t', 'i'), /do \{ work\(i\); \+\+i; \} while \( i < n \);/);
    assert.match(bounded('scalar_t'), /do \{ work\(\+i\); \+\+i; \} while \( i < n \);/);
    assert.match(bounded('int32_t'), /for \( i = 16777216; i < n; \+\+i \) work\(\+i\);/);
  }
});

test('#10201 a file-scope alias can narrow 256 to zero or round 16777217 down', () => {
  for (const reexecutable of [true, false]) {
    const run = (alias, signature, body) => {
      const out = idaStyleCoreWasm([alias, ...rows(signature, body)], {
        _engine: 'wasm', reexecutable, tidyExpressions: false,
      });
      assert.ok(Array.isArray(out));
      return out.join(' ').replace(/\s+/g, ' ');
    };
    assert.match(run('typedef unsigned char uint32;', 'int f(uint32 i)', [
      'i = 256;', 'do {', '    work(+i);', '    ++i;', '} while (i != 0);', 'return i;',
    ]), /i = 256; do \{ work\(\+i\); \+\+i; \} while \( i != 0 \);/);
    assert.match(run('typedef float uint32;', 'int f(uint32 n)', [
      'int32_t i;', 'if (n >= 16777217) {', '    i = 16777216;', '    do {', '        work(+i);',
      '        ++i;', '    } while (i < n);', '}', 'return 0;',
    ]), /do \{ work\(\+i\); \+\+i; \} while \( i < n \);/);
  }
});

test('#10201 do-to-for must not introduce a volatile read before work', () => {
  for (const mode of [true, false]) {
    const loop = (type, arg = '+i') => style('int f(void)', [
      type + ' i;', 'i = 1;', 'do {', `    work(${arg});`, '    --i;', '} while (i != 0);', 'return i;',
    ], mode, false);
    assert.match(loop('int', 'i'), /i = 1; do \{ work\(i\); --i; \} while \( i != 0 \);/);
    assert.match(loop('volatile int'), /i = 1; do \{ work\(\+i\); --i; \} while \( i != 0 \);/);
    assert.match(loop('int'), /for \( i = 1; i != 0; --i \) work\(\+i\);/);
  }
});

test('#10201 re-executable style keeps a step bound to a parenthesized declarator', () => {
  // With typedef uint8_t counter_t, work decrements the outer i through p.
  // Moving --i into the header would decrement it twice and lose a call.
  for (const decl of ['counter_t (i);', 'counter_t(i);', 'counter_t ((i));']) {
    const code = style('int f(void)', [
      'int32_t i;', 'int32_t *p;', 'i = 2;', 'do {', '    p = &i;', '    ' + decl,
      '    i = 7;', '    work(p, i);', '    --i;', '} while (i != 0);', 'return i;',
    ], true, false);
    assert.match(code, /do \{ .*work\(p, i\); --i; \} while \( i != 0 \);/);
    assert.doesNotMatch(code, /for \(/);
  }
});

test('C6-004 write-only volatile locals stay observable while ordinary dead stores disappear', () => {
  for (const mode of [true, false]) {
    const sig = 'int f(int x)';
    const code = style(sig, ['volatile int sink;', 'int dead;', 'sink = 42;', 'dead = 24;', 'return x;'], mode);
    assert.match(code, /volatile int sink; sink = 42; return x;/);
    assert.doesNotMatch(code, /dead/);
    assert.match(style(sig, ['volatile int sink = 1;', 'sink = 2;', 'return sink;'], mode),
      /volatile int sink = 1; sink = 2; return sink;/);
  }
});

test('C6-005 signed address offsets keep uintptr_t for unsigned arithmetic', () => {
  for (const type of ['int64_t', 'int64', 'uint64_t', 'uintptr_t']) {
    for (const op of ['+', '-']) {
      const expr = `return *(uint32_t *)((uintptr_t)p ${op} 4);`;
      const input = rows(`uint32_t f(${type} p)`, [expr]);
      const expected = type.startsWith('int') ? expr : expr.replace('(uintptr_t)', '');
      assert.equal(clean(5, input)[2], '    ' + expected);
    }
  }
});

test('C6-006 volatile reads and stores survive calls, overwrites and dead destinations', () => {
  for (const mode of [true, false]) {
    const sig = 'int f(int x)';
    const run = statements => style(sig, ['volatile int sink;', ...statements], mode);
    assert.match(run(['sink = x;', 'bar();', 'return sink;']), /sink = x; bar\(\); return sink;/);
    assert.match(run(['sink = 1;', 'bar();', 'sink = x;', 'return sink;']),
      /sink = 1; bar\(\); sink = x; return sink;/);
    assert.match(run(['sink = 42;', 'bar();', 'return 0;']), /sink = 42; bar\(\); return 0;/);
    assert.match(style(sig, ['volatile int sink = x;', 'int tmp;', 'tmp = sink;', 'return x;'], mode),
      /tmp = sink; return x;/);
  }
});

test('C6-CAND-001 post-tidy preserves incompatible pointer casts and bounds offset sums', () => {
  // Isolate the post-tidy pass from the earlier expression AST simplifier.
  for (const [to, from] of [['_DWORD', 'int'], ['int', '_DWORD']]) {
    const ret = `return (${to} *)p;`;
    const input = `${to} *f(${from} *p)`;
    assert.ok(style(input, [ret], false, false).includes(ret));
    const decl = `${to} *q = (${to} *)p;`;
    assert.ok(style(`int f(${from} *p)`, [decl, 'use(q);', 'return *q;'], false, false).includes(decl));
  }
  for (const tidy of [false, true]) {
    const wide = style('int64_t f(int x)', [
      'int64_t y;', 'y = x + 2147483648;', 'y -= 2147483647;', 'return y;',
    ], false, tidy);
    assert.match(wide, /y = x \+ 2147483648; y -= 2147483647; return y;/);
  }
  for (const k of ['9007199254740991', '9223372036854775807', '0x8000000000000000']) {
    const add = `x += ${k};`;
    assert.ok(style('uint64_t f(uint64_t x)', [add, add, 'return x;'], false, false).includes(`${add} ${add}`));
  }
});
