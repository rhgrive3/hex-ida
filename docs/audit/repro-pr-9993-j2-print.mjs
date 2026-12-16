// #9993 ledger[319], B4: C presentation, not a whole-function C equivalence claim.
// node docs/audit/repro-pr-9993-j2-print.mjs [checkout-root]
// Historical differential: substitute only js/decompiler/pretty/c.js, keeping
// the same JS dependencies and fixtures. GCC or clang with __int128 required.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const root = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../../', import.meta.url);
const { printExpression: print, printProgram } = await import(new URL('js/decompiler/pretty/c.js', root));
const { expr } = await import(new URL('js/decompiler/ast/nodes.js', root));
const { evaluateExpression } = await import(new URL('js/decompiler/verify/equivalence.js', root));
let bad = 0;
function check(name, run) {
  try { console.log('ok', name, run() ?? ''); }
  catch (e) { bad++; console.log('FAIL', name, String(e.message).slice(0, 220)); }
}
for (const signed of [false, true]) check('C width mask and sign / ' + signed, () => {
  const code = ['#include <stdint.h>', 'typedef unsigned __int128 U;'];
  for (let bits = 1; bits <= 128; bits++) {
    const top = (1n << BigInt(bits)) - 1n;
    const k = v => expr.constant(v, bits, false);
    for (const [op, a, b, result] of [
      ['add', top, 1n, top + 1n], ['sub', 0n, 1n, -1n],
      ['mul', top, top, top * top], ['shl', 1n, BigInt(bits - 1), 1n << BigInt(bits - 1)],
    ]) {
      const actual = print(expr.binary(op, k(a), k(b), bits, signed));
      const expected = BigInt.asUintN(128, (signed ? BigInt.asIntN : BigInt.asUintN)(bits, result));
      const hi = expected >> 64n, lo = BigInt.asUintN(64, expected);
      code.push(`_Static_assert((U)(${actual}) == (((U)${hi}ULL << 64) | ${lo}ULL), "${bits} ${op}");`);
    }
  }
  const run = spawnSync('cc', ['-std=gnu11', '-fsyntax-only', '-x', 'c', '-'], {
    input: code.join('\n'), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr.slice(0, 170));
  return code.length - 2;
});
check('explicit unsigned arithmetic with default/signed/unsigned literal signs, wider consumer', () => {
  const code = ['#include <stdint.h>', 'typedef unsigned __int128 U;'];
  for (const bits of [32, 64]) {
    const top = (1n << BigInt(bits)) - 1n;
    const k = v => expr.constant(v, bits);
    const u = v => expr.constant(v, bits, false);
    const s = v => expr.constant(v, bits, true);
    for (const left of [k, u, s]) for (const right of [k, u, s]) {
      for (const [op, a, b, result] of [
        ['sub', 0n, 1n, top],
        ['add', top >> 1n, 1n, (top >> 1n) + 1n],
        ['mul', 65536n, 65536n, 1n << 32n],
        ['mul', top, top, 1n],
        ['sub', -(1n << BigInt(bits - 1)), 1n, top >> 1n],
        ['add', -3n, 1n, -2n],
        ['mul', -1n, 2n, -2n],
      ]) {
        const ast = expr.binary(op, left(a), right(b), bits, false);
        const actual = print(ast);
        const expected = BigInt.asUintN(bits, result);
        assert.equal(evaluateExpression(ast), expected);
        code.push(`_Static_assert((U)(${actual}) == ${expected}ULL, "${bits} ${op} ${left.name}/${right.name}");`);
      }
    }
  }
  const run = spawnSync('cc', ['-std=gnu11', '-fsyntax-only', '-x', 'c', '-'], {
    input: code.join('\n'), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr.slice(0, 170));
  return code.length - 2;
});
// Z3=z3 node docs/audit/repro-pr-9993-j2-print.mjs
// Matcher-linked proof, restricted to 32/64-bit int-or-higher unsigned ranks.
// evalBinary truncates the mathematical result to w bits. For each sign pair
// derive the C operation and carrier from the actual emitter. A signed literal
// denotes sign-extension of its word (INT64_MIN is spelled as a safe sum);
// casting either spelling to uintN_t selects exactly the low N bits.
// The emitted C operator runs in that unsigned rank, before widening to 128.
if (process.env.Z3) check('same-width literal arithmetic bit-vector proof', () => {
  const smt = ['(set-logic QF_BV)'];
  const glyphs = { '+': 'bvadd', '-': 'bvsub', '*': 'bvmul' };
  const word = (bits, value) => `((_ extract ${bits - 1} 0) ${value})`;
  let count = 0;
  for (const bits of [32, 64]) for (const op of ['add', 'sub', 'mul']) {
    for (const ls of [true, false, null]) for (const rs of [true, false, null]) {
      const left = expr.constant(-2n, bits, ls), right = expr.constant(-3n, bits, rs);
      const actual = print(expr.binary(op, left, right, bits, false));
      const form = actual.match(/^\(\(uint(32|64)_t\)(\S+) ([+*-]) \(uint(32|64)_t\)(\S+)\)$/);
      assert.ok(form, actual);
      assert.deepEqual([+form[1], form[2], +form[4], form[5]], [bits, print(left), bits, print(right)]);
      const widen = (x, signed) => `((_ ${signed ? 'sign' : 'zero'}_extend ${128 - bits}) ${x})`;
      const a = word(bits, widen('x', ls)), b = word(bits, widen('y', rs));
      const emitted = widen(`(${glyphs[form[3]]} ${a} ${b})`);
      const expected = widen(word(bits, `(bv${op} ${widen('x')} ${widen('y')})`));
      smt.push('(push)', `(declare-const x (_ BitVec ${bits}))`, `(declare-const y (_ BitVec ${bits}))`,
        `(assert (distinct ${emitted} ${expected}))`, '(check-sat)', '(pop)');
      count++;
    }
  }
  const proof = spawnSync(process.env.Z3, ['-in'], { input: smt.join('\n'), encoding: 'utf8', timeout: 30000 });
  assert.equal(proof.status, 0, proof.error?.message ?? proof.stderr);
  assert.deepEqual(proof.stdout.trim().split(/\s+/), Array(count).fill('unsat'));
  return count;
});
check('Number and BigInt constant shifts share the pretty-printer policy', () => {
  for (const bits of [8, 16, 32, 64]) for (const op of ['shl', 'lshr', 'ashr']) {
    const render = value => print(expr.binary(op, expr.variable('a', bits), { kind: 'const', value, bits }, bits, false));
    for (const i of [-1, 0, bits - 1, bits, bits + 2]) {
      const normalized = BigInt((i % bits + bits) % bits);
      assert.equal(render(i), render(normalized));
      assert.equal(render(BigInt(i)), render(normalized));
    }
  }
});
check('cycles and depth truncation explicit; active-path set not a visited set', () => {
  const cycle = { kind:'unary', op:'not', bits:16 };
  cycle.arg = cycle;
  assert.match(print(cycle), /unknown|cycle/);
  const leaf = expr.variable('keep_leaf', 16);
  let deep = leaf;
  for (let i = 0; i < 512; i++) deep = { kind: 'unary', op: 'not', arg: deep, bits: 16 };
  assert.match(print(deep), /unknown|truncated/);
  assert.equal(print(expr.binary('xor', leaf, leaf, 16)).match(/keep_leaf/g)?.length, 2);
});
check('128-bit indexes retain signedness and C type', () => {
  const item = {kind:'index', base:expr.variable('p'), index:expr.constant(0n), bits:128};
  assert.match(print({...item, signed:true}), /^\(\(__int128 \*/);
  assert.match(print({...item, signed:false}), /^\(\(unsigned __int128 \*/);
});
check('directives are not split; physical lines retain full source mapping', () => {
  const text = '#define SUM(a) ' + new Array(28).fill('a').join(' + ');
  const {lines, mapping} = printProgram({ body: [{text}, {text:'a;\nb;\nc;', indent:1, source:'src'}] }, {columnWidth:48});
  assert.deepEqual(lines, [text, '    a;', '    b;', '    c;']);
  assert.deepEqual(mapping.map(m=>[m.outputStartLine, m.outputEndLine, m.source]), [[1,1,undefined],[2,4,'src']]);
});
if (bad) process.exitCode = 1;
