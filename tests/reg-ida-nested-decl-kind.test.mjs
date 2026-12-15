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
  const res = texts(idaStyleLines(body, { hideCompilePrelude: false }).lines);
  assert.ok(res.some((t) => /\breturn\b/.test(t)), res.join('\n'));
});
