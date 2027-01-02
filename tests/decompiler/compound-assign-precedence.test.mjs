import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupReexecutableLines } from '../../js/decompiler/ida-reexecutable.js';

/*
 * PR #10300: these regressions originated in standalone reproductions
 * without a tracker issue. Keep their REG identifiers stable across ports.
 * REG-COMPOUND-PRECEDENCE: `*a1 = *a1 * 3 + 1;` was printed as
 * `*a1 *= 3 + 1;`. With *a1 == 4 the machine code stores 13 and the printed C
 * stores 16. The fold is valid only if `L OP T` parses as `L OP (T)`.
 */
const wrap = (statement) => ['void f(uint32_t* a1, uint32_t a2, uint32_t a3, uint32_t* a4)', '{', `    ${statement}`, '}'];
const engines = [['js', { _engine: 'js' }], ['wasm', { autoWasm: true }]];
const clean = (statement, options) => cleanupReexecutableLines(wrap(statement), options)[2].trim();

const RANK = { '*': 3, '/': 3, '%': 3, '+': 4, '-': 4, '<<': 5, '>>': 5, '<': 6, '<=': 6, '==': 7, '!=': 7, '&': 8, '^': 9, '|': 10, '&&': 11, '||': 12 };
// An independent reading of the C grammar (6.5.5 to 6.5.14): all of these
// operators associate to the left. Returns a fully parenthesized spelling.
function tree(tokens) {
  let at = 0;
  const operand = () => (['-', '~'].includes(tokens[at]) ? `(${tokens[at++]}${operand()})` : tokens[at++]);
  const climb = (limit) => {
    let left = operand();
    while (at < tokens.length && RANK[tokens[at]] <= limit) {
      const op = tokens[at++];
      left = `(${left} ${op} ${climb(RANK[op] - 1)})`;
    }
    return left;
  };
  return climb(12);
}

for (const [name, options] of engines) {
  test(`REG-COMPOUND-PRECEDENCE: ${name} keeps the value of the reported statement`, () => {
    assert.equal(clean('*a1 = *a1 * 3 + 1;', options), '*a1 = *a1 * 3 + 1;');
    assert.equal(clean('*a1 = *a1 - a2 + a3;', options), '*a1 = *a1 - a2 + a3;');
    assert.equal(clean('*a1 = *a1 << 3 | a2;', options), '*a1 = *a1 << 3 | a2;');
    assert.equal(clean('*a1 = *a1 && a2;', options), '*a1 = *a1 && a2;');
    assert.equal(clean('*a1 = *a1 - a2 /* x */ + a3;', options), '*a1 = *a1 - a2 /* x */ + a3;');
  });

  test(`PR #10300: ${name} preserves both observable pointer reads`, () => {
    for (const qualifier of ['volatile', '_Atomic']) {
      const src = [`void f(uint32_t * ${qualifier} p, uint32_t x)`, '{', '    *p = *p + x;', '}'];
      assert.equal(cleanupReexecutableLines(src, options)[2].trim(), '*p = *p + x;');
    }
  });

  test(`REG-COMPOUND-PRECEDENCE: ${name} still folds a tail that is one operand`, () => {
    for (const [from, to] of [
      ['*a1 = *a1 * 3;', '*a1 *= 3;'],
      ['*a1 = *a1 * (a2 + 1);', '*a1 *= (a2 + 1);'],
      ['*a1 = *a1 + a2 * a3;', '*a1 += a2 * a3;'],
      ['*a1 = *a1 + a4[a2 + 1];', '*a1 += a4[a2 + 1];'],
      ['*a1 = *a1 + *a4;', '*a1 += *a4;'],
      ['*a1 = *a1 * *a4;', '*a1 *= *a4;'],
      ['*a1 = *a1 + (uint8_t)(a2 + 1);', '*a1 += (uint8_t)(a2 + 1);'],
      ['*a1 = *a1 + (uint8_t)a2;', '*a1 += (uint8_t)a2;'],
      ['*a1 = *a1 << a2 + 1;', '*a1 <<= a2 + 1;'],
      ['*a1 = *a1 | a2 & a3;', '*a1 |= a2 & a3;'],
    ]) assert.equal(clean(from, options), to);
  });

  test(`REG-COMPOUND-PRECEDENCE: ${name} does not move a call across the read of the target`, () => {
    // C sequences a call differently around `=` and `OP=` (C17 6.5.16.2p3).
    for (const s of ['*a1 = *a1 + (*a4)(a2);', '*a1 = *a1 + (a4)(a2);', '*a1 = *a1 + ((fn_t)a4)(a2);', '*a1 = *a1 + sub_1(a2);', '*a1 = *a1 + (a2 + sub_1(a2));', '*a1 = *a1 + ((uint32_t (*)(void))a4)();'])
      assert.equal(clean(s, options), s);
  });

  test(`REG-COMPOUND-PRECEDENCE: ${name} folds only the same expression tree`, () => {
    const ops = ['*', '+', '-', '<<', '>>', '&', '|', '^'], binary = Object.keys(RANK);
    const tails = [['a2'], ['-', 'a2'], ['~', 'a2']];
    for (const x of binary) {
      tails.push(['a2', x, 'a3'], ['a2', x, '-', 'a3']);
      for (const y of binary) tails.push(['a2', x, 'a3', y, '7']);
    }
    let folded = 0, kept = 0;
    for (const op of ops) for (const tail of tails) {
      const text = `${tail.join(' ').replace(/([-~]) (?=a\d$)/, (m, c) => (tail.length === 2 || tail.at(-2) === c && tail.length === 4 ? c : m))}`;
      const source = `*a1 = *a1 ${op} ${text};`, actual = clean(source, options);
      const same = tree(['L', op, ...tail]) === `(L ${op} ${tree(tail)})`;
      if (actual === source) { kept += 1; continue; }
      assert.equal(actual, `*a1 ${op}= ${text};`);
      assert.ok(same, `${source} became ${actual}`);
      folded += 1;
    }
    assert.ok(folded > 400 && kept > 900, `${folded} folded, ${kept} kept`);
  });
}
