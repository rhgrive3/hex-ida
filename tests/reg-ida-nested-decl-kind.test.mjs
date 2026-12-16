// REG-IDA-NESTED-DECL-KIND: a block-scoped declaration tagged `kind: 'decl'`
// must stay a statement of its own block.
//
// Found by using the app on a clang -O2 ARM64 `fact`: its IR-v2 output carries
// the `__hex_neon_tail_binop` helper, whose `op == 105u && esize == 64u`
// branch declares `uint64_t ua = ..., ub = ...;` and whose loop declares its
// own `uint64_t ua = ...;`. The WASM line classifier tags both lines `decl`;
// the IDA-style lift treated them as one function-scope local and copied the
// loop's initializer into the branch (`i`/`ub` undeclared, the helper no
// longer compiled, and the `src_sh`/`mask2` operands of other branches were
// rewritten too). The fix is `demoteNestedDeclKinds` in
// js/decompiler/ida-style.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { liftReexecutableLines, idaStyleLines } from '../js/decompiler/ida-style.js';

const line = ([kind, indent, text]) => ({ kind, indent, text, row: null, addr: null, source: { addresses: [], rows: [] }, note: null });

const HELPER = [
  ['stmt', 0, 'static inline unsigned __int128 h(unsigned op, unsigned q, unsigned __int128 a, unsigned __int128 b, uint64_t mask) {'],
  ['ctrl', 1, 'if (op == 105u) {'],
  ['decl', 2, 'uint64_t ua = (uint64_t)(q ? (a >> 64u) : a), ub = (uint64_t)(q ? (b >> 64u) : b);'],
  ['stmt', 2, 'return (unsigned __int128)ua * ub;'],
  ['ctrl', 1, '}'],
  ['stmt', 1, 'unsigned __int128 out = 0;'],
  ['stmt', 1, 'for (unsigned i = 0; i < 2u; ++i) {'],
  ['decl', 2, 'uint64_t ua = (uint64_t)(a >> (i * 64u)) & mask;'],
  ['stmt', 2, 'out ^= ua;'],
  ['ctrl', 1, '}'],
  ['stmt', 1, 'return out;'],
  ['ctrl', 0, '}'],
];
const TARGET = [
  ['sig', 0, 'uint64_t f(uint64_t a1)'],
  ['ctrl', 0, '{'],
  ['stmt', 1, 'return (uint64_t)h(105u, 0u, a1, a1, 255u);'],
  ['ctrl', 0, '}'],
];

const texts = (lines) => lines.map((l) => (typeof l === 'string' ? l : String(l?.text ?? '')).trim());

test('REG-IDA-NESTED-DECL-KIND: block-local declarations of one name keep their own initializers', () => {
  const out = texts(liftReexecutableLines([...HELPER, ...TARGET].map(line), {}).lines);
  assert.ok(
    out.includes('uint64_t ua = (uint64_t)(q ? (a >> 64u) : a), ub = (uint64_t)(q ? (b >> 64u) : b);'),
    `branch declaration was rewritten:\n${out.join('\n')}`,
  );
  // The loop's declaration still reads the loop's own operands.
  assert.ok(out.some((t) => /^uint64_t ua = \(uint64_t\)\(a >> \(?i \* 64u\)?\) & mask;$/.test(t)), out.join('\n'));
  // Exactly one declaration of `ua` per block, never a copy of the other.
  assert.equal(out.filter((t) => t.startsWith('uint64_t ua = ')).length, 2, out.join('\n'));
});

test('REG-IDA-NESTED-DECL-KIND: function-scope decl kinds and the input objects are unchanged', () => {
  const input = [...HELPER, ...TARGET].map(line);
  const snapshot = JSON.stringify(input);
  idaStyleLines(input, { reexecutable: true, hideCompilePrelude: false, hideHelpers: false });
  assert.equal(JSON.stringify(input), snapshot, 'caller-owned line objects must not be mutated');
  // Negative control: a body-level declaration keeps its function-scope role
  // (its initializer is still folded into the IDA view as before).
  const body = [
    ['sig', 0, 'uint64_t g(uint64_t a1)'],
    ['ctrl', 0, '{'],
    ['decl', 1, 'uint64_t v1 = a1 + 1;'],
    ['stmt', 1, 'return v1;'],
    ['ctrl', 0, '}'],
  ].map(line);
  const outLines = idaStyleLines(body, { hideCompilePrelude: false }).lines;
  const v1Line = outLines.find((l) => /\bv1\b/.test(String(l?.text ?? '')));
  assert.ok(v1Line, JSON.stringify(outLines));
  assert.equal(v1Line.kind, 'decl', 'function-scope declaration must keep kind: decl');
});

test('REG-IDA-NESTED-DECL-KIND: brace-depth tracking ignores indent width, strings/comments, and prelude structs', () => {
  // Missing indent & 2-space indent, plus braces inside string/comment literals.
  const tricky = [
    { kind: 'stmt', text: 'static inline int h2(int x) {' },
    { kind: 'stmt', text: '  const char *s = "}"; /* } */' },
    { kind: 'ctrl', text: '  if (x > 0) {' },
    { kind: 'decl', text: '    int v = x + 1;' },
    { kind: 'stmt', text: '    return v;' },
    { kind: 'ctrl', text: '  }' },
    { kind: 'ctrl', text: '  if (x < 0) {' },
    { kind: 'decl', text: '    int v = x - 1;' },
    { kind: 'stmt', text: '    return v;' },
    { kind: 'ctrl', text: '  }' },
    { kind: 'stmt', text: '  return 0;' },
    { kind: 'ctrl', text: '}' },
    ...TARGET.map(line),
  ];
  const out = texts(liftReexecutableLines(tricky, {}).lines);
  assert.ok(out.includes('int v = x + 1;'), out.join('\n'));
  assert.ok(out.includes('int v = x - 1;'), out.join('\n'));
  assert.equal(out.filter((t) => t.startsWith('int v = ')).length, 2, out.join('\n'));
});

test('REG-IDA-NESTED-DECL-KIND: preserves top-level comma/comment/brace-init decls, Allman prelude struct, and block-comment #', () => {
  const cases = [
    { kind: 'decl', indent: 0, text: 'typedef struct Foo' },
    { kind: 'decl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: '    int a, b;' },
    { kind: 'decl', indent: 0, text: '} Foo;' },
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: '    /* block comment start' },
    { kind: 'stmt', indent: 1, text: '#   end of comment */' },
    { kind: 'decl', indent: 1, text: '    uint64_t v1, v2;' },
    { kind: 'decl', indent: 1, text: '    uint64_t v3; // stack slot' },
    { kind: 'decl', indent: 1, text: '    uint64_t arr[4] = { 0 };' },
    { kind: 'ctrl', indent: 1, text: '    if (a1) {' },
    { kind: 'decl', indent: 2, text: '        uint64_t ua = a1 + 1;' },
    { kind: 'stmt', indent: 2, text: '        return ua;' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'ctrl', indent: 1, text: '    if (a1 > 2) {' },
    { kind: 'decl', indent: 2, text: '        uint64_t ua = a1 + 2;' },
    { kind: 'stmt', indent: 2, text: '        return ua;' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return v1 + v2 + v3 + arr[0];' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const lifted = liftReexecutableLines(cases, {}).lines;
  const out = texts(lifted);
  assert.ok(out.includes('uint64_t ua = a1 + 1;'), out.join('\n'));
  assert.ok(out.includes('uint64_t ua = a1 + 2;'), out.join('\n'));
  assert.equal(out.filter((t) => t.startsWith('uint64_t ua = ')).length, 2, out.join('\n'));
  const findKind = (needle) => lifted.find((l) => typeof l === 'object' && l.text.trim().includes(needle))?.kind;
  assert.equal(findKind('int a, b;'), 'decl', 'Allman prelude struct field stays decl');
  assert.equal(findKind('v1'), 'decl', 'top-level comma decl stays decl');
  assert.equal(findKind('// stack slot'), 'decl', 'top-level commented decl stays decl');
  assert.equal(findKind('arr[4]'), 'decl', 'top-level brace-initialized array stays decl');
});

test('REG-IDA-NESTED-DECL-KIND: hideCompilePrelude strips __hex_alias_u* typedef and trailing #undef in both JS and default engines', async () => {
  const { idaStyleLines } = await import('../js/decompiler/ida-style.js');
  const sample = [
    { kind: 'decl', indent: 0, text: 'typedef uint64 __attribute__((aligned(1), may_alias)) __hex_alias_u64; /* hex: global window alias type */' },
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 4, text: '    return a1;' },
    { kind: 'ctrl', indent: 0, text: '}' },
    { kind: 'decl', indent: 0, text: '#undef global_10000A00 /* hex: global window alias end */' },
  ];
  for (const opts of [{ hideCompilePrelude: true }, { _engine: 'js', hideCompilePrelude: true }]) {
    const out = texts(idaStyleLines(sample, opts).lines).join('\n');
    assert.doesNotMatch(out, /__hex_alias_u64/, out);
    assert.doesNotMatch(out, /#undef\s+global_10000A00/, out);
    assert.match(out, /return a1;/, out);
  }
});

test('REG-IDA-NESTED-DECL-KIND: looksLikeBodyDeclLine guards both shadow ambiguity and brace elision even when kind is stmt', () => {
  const sample = [
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: '    uint64_t x = a1;' },
    { kind: 'ctrl', indent: 1, text: '    if (a1 > 1) {' },
    { kind: 'stmt', indent: 2, text: '        int x = (int)((uintptr_t)x >> 1);' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'ctrl', indent: 1, text: '    if (a1 > 2) {' },
    { kind: 'stmt', indent: 2, text: '        uint64_t tmp = a1 + 3;' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return x;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const out = texts(idaStyleLines(sample, { _engine: 'js', hideCompilePrelude: true }).lines).join('\n');
  assert.match(out, /if \( a1 > 2 \)\n\{/, `brace around decl-like stmt must not be elided:\n${out}`);
});
