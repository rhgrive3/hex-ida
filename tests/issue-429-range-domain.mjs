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

console.log('issue #429/#3293 range-domain regressions passed');
