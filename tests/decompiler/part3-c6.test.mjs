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
