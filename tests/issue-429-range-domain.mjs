import assert from 'node:assert/strict';
import { expr, structuralKey } from '../js/decompiler/ast/nodes.js';
import { RewriteEngine } from '../js/decompiler/rewrite/engine.js';
import { DEFAULT_RULES } from '../js/decompiler/rewrite/rules.js';
import { normalizeIntegerValue, normalizeRangeDomain, rangeWithDomain } from '../js/range-domain.js';

const engine = new RewriteEngine(DEFAULT_RULES, { timeBudgetMs:1000, nodeBudget:4096, maxIterations:16 });
const rw = (e) => engine.rewrite(e).root;
const variable = (name, bits, signed, min, max, rangeSigned = signed) =>
  expr.variable(name, bits, signed, null, { range:{ min:BigInt(min), max:BigInt(max), bits, signed:rangeSigned } });
const constant = (value, bits, signed) => expr.constant(BigInt(value), bits, signed);

for (const bits of [32, 64]) {
  const sign = 1n << BigInt(bits - 1);
  const full = (1n << BigInt(bits)) - 1n;

  // Unsigned high-bit interval becomes a wholly negative signed interval.
  const highUnsigned = variable('u', bits, false, sign, full, false);
  const signedLtZero = expr.compare('lt', highUnsigned, constant(0, bits, true), true);
  const foldedSigned = rw(signedLtZero);
  assert.equal(foldedSigned.kind, 'const');
  assert.equal(foldedSigned.value, 1n, `${bits}-bit unsigned high range is always signed-negative`);

  // Signed-negative interval becomes a high unsigned interval.
  const negativeSigned = variable('s', bits, true, -5n, -1n, true);
  const unsignedGtOne = expr.compare('gt', negativeSigned, constant(1, bits, false), false);
  const foldedUnsigned = rw(unsignedGtOne);
  assert.equal(foldedUnsigned.kind, 'const');
  assert.equal(foldedUnsigned.value, 1n, `${bits}-bit signed negative range is always large unsigned`);

  // Crossing zero in signed space maps to two unsigned intervals. A one-interval
  // proof would be unsound, so the comparison must remain intact.
  const crossing = variable('cross', bits, true, -1n, 1n, true);
  const before = expr.compare('gt', crossing, constant(1, bits, false), false);
  const after = rw(before);
  assert.equal(structuralKey(after), structuralKey(before), `${bits}-bit discontinuous conversion must fail closed`);
}

assert.deepEqual(
  normalizeRangeDomain({ min:0x80000000n, max:0xffffffffn, bits:32, signed:false }, 32, true),
  { min:-0x80000000n, max:-1n, bits:32, signed:true },
);
assert.equal(normalizeRangeDomain({ min:-1n, max:1n, bits:32, signed:true }, 32, false), null);

// #6155: the fail-closed contract — an explicitly invalid width (including
// numeric strings and other structured values) is rejected outright (TypeError)
// instead of being repaired to the 64-bit default; only an omitted (nullish)
// width keeps that default.
assert.throws(() => normalizeIntegerValue(0x1ffn, '8', false), TypeError);
assert.equal(normalizeIntegerValue(0x1ffn, 8, false), 0xffn);
for (const bits of ['8', true, [32], { valueOf: () => 16 }, NaN, Infinity, 0, -1, 65, 1.5]) {
  assert.throws(() => rangeWithDomain(0n, 1n, bits, false), TypeError, `bits ${String(bits)}`);
}
for (const bits of [1, 8, 32, 64]) {
  assert.equal(rangeWithDomain(0n, 1n, bits, false).bits, bits);
}

// #9993 B7: use a proved same-width literal's bit pattern before a
// range fold. Check both spellings for equality with unknown sign.
for (const bits of [8, 16, 32, 64]) {
  const modulus = 1n << BigInt(bits);
  const allOnes = modulus - 1n;
  const positive = variable('positive', bits, false, 2n, 4n);
  const wrapped = constant(modulus + 1n, bits, false);
  const folded = rw(expr.compare('ge', positive, wrapped, false));
  assert.equal(folded.kind, 'const', `${bits}-bit same-width wrap can be proved`);
  assert.equal(folded.value, 1n);

  const negative = variable('negative', bits, true, -4n, -2n);
  assert.equal(rw(expr.compare('lt', negative, constant(allOnes, bits, false), true)).value, 1n);
  assert.equal(rw(expr.compare('lt', negative, constant(-1n, bits, true), true)).value, 1n);

  const unknown = variable('unknown', bits, null, -1n, 0n);
  for (const op of ['eq', 'ne']) {
    const possiblyEqual = expr.compare(op, unknown, constant(allOnes, bits, null));
    assert.equal(rw(possiblyEqual).kind, 'compare', 'same bit pattern may be inside the range');
  }

  const different = engine.rewrite(expr.compare('ne', unknown, constant(allOnes - 1n, bits, null)));
  assert.equal(different.root.value, 1n);
  const witness = different.proof.find(p => p.rule === 'range-proven-compare');
  assert.equal(witness.evidence.constant, String(allOnes - 1n));
  assert.equal(witness.evidence.constantAlias, '-2');

  const counter = expr.load('counter', bits, null, {
    signed: false, range: { min: 2n, max: 4n, bits, signed: false },
  });
  for (const bound of [wrapped, constant(1n, bits, false)]) {
    const comparison = expr.compare('ge', counter, bound, false);
    const result = engine.rewrite(comparison);
    assert.equal(result.root.kind, 'compare', 'proved constant result still needs to evaluate the read');
    assert.equal(result.root.left, counter);
    assert.ok(!result.proof.some(p => p.rule === 'range-proven-compare'));
  }

  const widerLiteral = expr.compare('ge', positive, constant(modulus + 1n, bits * 2, false), false);
  assert.equal(rw(widerLiteral).kind, 'compare', 'mixed-width guard remains');
}

// #9993: a missing operand width means a 64-bit compare, not the
// width of an unrelated range hint. 255 is positive, not -1, in 64 bits.
{
  const left = { ...variable('x', 8, false, 255, 255), bits: undefined };
  const right = { ...constant(0n, 8, true), bits: undefined };
  const root = expr.compare('lt', left, right, true);
  assert.equal(rw(root).kind, 'compare', 'no proof for contradictory width metadata');
}

// Cross-check the real proof gate, including its preconditions, by exhaustive
// reduced domains. Include both representations of unknown-signed constants.
{
  const rule = DEFAULT_RULES.find(r => r.name === 'range-proven-compare');
  for (let bits = 1; bits <= 64; ++bits) {
    const modulus = 1n << BigInt(bits);
    const check = (left, raw, op, sign) => {
      const root = expr.compare(op, left, constant(raw, bits, sign), sign);
      const m = rule.match(root);
      if (!m || !rule.precondition(root, m)) return false;
      const next = rule.rewrite(root, m);
      assert.ok(rule.proof(root, next, m));
      const bad = { ...m, value: 1 - m.value };
      assert.ok(!rule.proof(root, rule.rewrite(root, bad), bad));
      if (bits <= 3) {
        for (let x = left.range.min; x <= left.range.max; ++x) {
          const order = sign ? BigInt.asIntN : BigInt.asUintN;
          const a = order(bits, x), b = order(bits, raw);
          assert.equal(next.value, BigInt({ eq: a === b, ne: a !== b, lt: a < b,
            le: a <= b, gt: a > b, ge: a >= b }[op]));
        }
      }
      return true;
    };
    const lo = variable('x', bits, false, 0n, 0n);
    assert.ok(check(lo, modulus + 1n, 'lt', false));
    const negative = variable('x', bits, null, -1n, -1n);
    const alias = expr.compare('eq', negative, constant(modulus - 1n, bits, null));
    assert.ok(!rule.proof(alias, constant(0, 1, false), { value: 0 }));
    if (bits > 3) continue;
    for (const domain of [false, true, null]) {
      const start = domain === false ? 0n : -(modulus >> 1n);
      const end = domain === true ? modulus >> 1n : modulus;
      for (let min = start; min < end; ++min) for (let max = min; max < end; ++max) {
        const left = variable('x', bits, domain, min, max);
        for (let raw = -modulus; raw < 2n * modulus; ++raw) {
          for (const sign of [true, false, null]) for (const op of ['lt', 'le', 'gt', 'ge', 'eq', 'ne']) {
            check(left, raw, op, sign);
          }
        }
      }
    }
  }
}

// #9993 B7 row 322. A literal is reduced at its own width *before* a
// comparison. Only fold when both the left-width evaluator and widening to
// the common width prove the same order. Brute-force the admitted small
// domains, and deliberately feed an invalid conclusion to the proof gate.
{
  const rule = DEFAULT_RULES.find(r => r.name === 'range-proven-compare');
  const small = variable('x', 16, false, 1, 2);
  const wrapped = expr.compare('lt', small, constant(257n, 8, false), false);
  assert.equal(rw(wrapped).value, 0n, '257:u8 is 1, not 257');
  const fullByte = expr.compare('lt', small, constant(255n, 8, false), false);
  assert.equal(rw(fullByte).value, 1n, 'an unsigned high bit zero-extends');
  const uncertain = expr.compare('lt', small, constant(255n, 8, true), true);
  assert.equal(rw(uncertain).kind, 'compare', 'signed -1 vs zero-extended 255');
  const forged = {value: 1};
  assert.ok(!rule.proof(uncertain, rule.rewrite(uncertain, forged), forged));
  for (const bad of [0, -1, 1.5, 129, '8']) {
    const root = { ...wrapped, right: { ...wrapped.right, bits: bad } };
    assert.ok(!rule.match(root), 'unsupported or ambiguous RHS width: ' + bad);
  }
  for (const value of [NaN, Infinity, 1.5, '1', 2 ** 53]) {
    const bad = { ...wrapped, right: { ...wrapped.right, value } };
    assert.ok(!rule.match(bad) && !rule.proof(bad, rule.rewrite(bad, forged), forged));
  }
  const untyped = { ...wrapped, right: { ...wrapped.right, bits: null, value: 65537n } };
  assert.ok(!rule.match(untyped), 'no wrapping based on a missing literal width');
  for (let leftBits = 1; leftBits <= 5; leftBits++) for (let rightBits = 1; rightBits <= 5; rightBits++) {
    if (leftBits === rightBits) continue;
    const m = 2 ** leftBits, n = 2 ** rightBits;
    for (const sign of [true, false]) for (const op of ['eq', 'ne', 'lt', 'le', 'gt', 'ge']) {
      for (const [min, max] of [[0, 0], [0, m - 1], [m / 2, m - 1], [m - 1, m - 1]]) {
        const left = variable('v', leftBits, false, min, max);
        for (let raw = -1; raw <= n + 1; raw++) {
          const root = expr.compare(op, left, constant(raw, rightBits, sign), sign);
          const match = rule.match(root);
          if (!match || !rule.precondition(root, match)) continue;
          const next = rule.rewrite(root, match);
          const proof = rule.proof(root, next, match);
          assert.equal(proof.literalBits, rightBits);
          const bad = {...match, value: 1 - match.value};
          assert.ok(!rule.proof(root, rule.rewrite(root, bad), bad));
          const view = sign ? BigInt.asIntN : BigInt.asUintN;
          const literal = BigInt.asUintN(rightBits, BigInt(raw));
          assert.equal(view(leftBits, literal), view(rightBits, literal));
          for (let i = min; i <= max; i++) {
            const a = view(leftBits, BigInt(i)), b = view(rightBits, literal);
            assert.equal(next.value, BigInt({eq:a===b, ne:a!==b, lt:a<b, le:a<=b, gt:a>b, ge:a>=b}[op]));
          }
        }
      }
    }
  }
}

console.log('issue #429/#3293 range-domain regressions passed');

// PR #9993 review: call the proof directly (not through match). A
// malformed left width cannot get past normalizeRangeDomain into BigInt.
{
  const rule = DEFAULT_RULES.find(r => r.name === 'range-proven-compare');
  const raw = expr.compare('lt', variable('x', 8, false, 1n, 1n),
    constant(6n, 16, false), false);
  const out = expr.constant(1n, 1, false);
  assert.ok(rule.proof(raw, out, { value: 1 }), 'positive direct-proof control');
  for (const bits of [0, -1, -129, 1.5, 65, 129]) {
    for (const rangeBits of [8, bits]) {
      const bad = { ...raw, left: { ...raw.left, bits, range: { ...raw.left.range, bits: rangeBits } } };
      assert.equal(rule.proof(bad, out, { value: 1 }), null, 'direct proof rejects invalid width ' + bits);
    }
  }
}
