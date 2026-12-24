import { expr, isExpressionNode } from './ast/nodes.js';
import { printExpression } from './pretty/c.js';

const CONDITIONS = new Set([
  'eq', 'ne', 'hs', 'cs', 'lo', 'cc', 'mi', 'pl', 'vs', 'vc',
  'hi', 'ls', 'ge', 'lt', 'gt', 'le',
]);
const FLAG_SUBS = new Set(['sub', 'add', 'and', 'fsub']);

const WIDTH_BITS = new Set([8, 16, 32, 64]);

function canonicalProducer(sub) {
  if (typeof sub !== 'string') return null;
  const normalized = sub.toLowerCase();
  return FLAG_SUBS.has(normalized) ? normalized : null;
}

function canonicalCondition(cond) {
  if (typeof cond !== 'string') return null;
  const normalized = cond.toLowerCase();
  return CONDITIONS.has(normalized) ? normalized : null;
}

function canonicalBits(bits, fallback = 64) {
  if (bits === undefined) return fallback;
  if (typeof bits !== 'number' || !Number.isSafeInteger(bits) || bits <= 0 || bits > 64) return null;
  return bits;
}

function canonicalOperandValue(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return null;
}

function widthOf(bits) {
  const n = Number(bits || 64);
  return Number.isInteger(n) && n > 0 && n <= 64 ? n : 64;
}

function unsignedValue(value, bits) {
  return BigInt.asUintN(widthOf(bits), BigInt(value));
}

function flagsFor(sub, left, right, bits = 64) {
  if (sub === 'fsub') {
    const w = widthOf(bits);
    const a = w === 32 ? Math.fround(Number(left)) : Number(left);
    const b = w === 32 ? Math.fround(Number(right)) : Number(right);
    if (Number.isNaN(a) || Number.isNaN(b)) return { n:false, z:false, c:true, v:true, result:NaN, bits:w };
    if (a === b) return { n:false, z:true, c:true, v:false, result:0, bits:w };
    const diff = w === 32 ? Math.fround(a - b) : (a - b);
    if (a < b) return { n:true, z:false, c:false, v:false, result:diff, bits:w };
    return { n:false, z:false, c:true, v:false, result:diff, bits:w };
  }
  bits = widthOf(bits);
  const a = unsignedValue(left, bits);
  const b = unsignedValue(right, bits);
  const sign = 1n << BigInt(bits - 1);
  const mask = (1n << BigInt(bits)) - 1n;
  let result = 0n;
  let c = false;
  let v = false;

  if (sub === 'sub') {
    result = BigInt.asUintN(bits, a - b);
    c = a >= b;
    v = (((a ^ b) & (a ^ result) & sign) !== 0n);
  } else if (sub === 'add') {
    const wide = a + b;
    result = wide & mask;
    c = wide > mask;
    v = (((~(a ^ b)) & (a ^ result) & sign) !== 0n);
  } else if (sub === 'and') {
    result = a & b;
    // AArch64 logical flag-setting operations define C=0 and V=0.
    c = false;
    v = false;
  } else {
    return null;
  }

  return {
    n: (result & sign) !== 0n,
    z: result === 0n,
    c,
    v,
    result,
    bits,
  };
}

export function isNZCVCondition(cond) {
  if (typeof cond !== 'string') return false;
  return CONDITIONS.has(cond.toLowerCase());
}

export function evaluateNZCVCondition(sub, cond, left, right, bits) {
  const producer = canonicalProducer(sub);
  if (producer === null) return null;
  const condition = canonicalCondition(cond);
  if (condition === null) return null;
  if (producer === 'fsub') {
    if (typeof left !== 'number' || typeof right !== 'number') return null;
  } else {
    if (canonicalOperandValue(left) === null || canonicalOperandValue(right) === null) return null;
  }
  const width = canonicalBits(bits, bits === undefined ? 64 : null);
  if (width === null || !WIDTH_BITS.has(width)) return null;
  if (producer === 'fsub' && width !== 32 && width !== 64) return null;
  const f = flagsFor(producer, left, right, width);
  if (!f || !CONDITIONS.has(condition)) return null;
  switch (condition) {
    case 'eq': return f.z;
    case 'ne': return !f.z;
    case 'hs': case 'cs': return f.c;
    case 'lo': case 'cc': return !f.c;
    case 'mi': return f.n;
    case 'pl': return !f.n;
    case 'vs': return f.v;
    case 'vc': return !f.v;
    case 'hi': return f.c && !f.z;
    case 'ls': return !f.c || f.z;
    case 'ge': return f.n === f.v;
    case 'lt': return f.n !== f.v;
    case 'gt': return !f.z && f.n === f.v;
    case 'le': return f.z || f.n !== f.v;
    default: return null;
  }
}

function isFloatingNode(node) {
  return !!(node && (node.floating === true || node.float === true
    || node.kind === 'float-const' || node.kind === 'float'
    || node.type === 'float' || node.type === 'double'));
}

function withUnsignedWidth(node, bits, source) {
  if (!node) return null;
  bits = widthOf(bits);
  if (isFloatingNode(node)) {
    return expr.unary('fbitcast', node, bits, false, source, { fromBits: Number(node.bits || bits) });
  }
  return expr.unary('trunc', node, bits, false, source, { fromBits: Number(node.bits || bits) });
}

function withSignedWidth(node, bits, source) {
  const raw = withUnsignedWidth(node, bits, source);
  return raw ? expr.unary('sext', raw, bits, true, source, { fromBits: bits }) : null;
}

function directCompare(op, left, right, signed, bits, source, comparisonDomain = 'integer') {
  if (!left || !right) return null;
  if (comparisonDomain === 'integer' && bits != null) {
    const w = widthOf(bits);
    // AUDIT-R1-D-001: u8(1) < u16(0x8000) is true at CMP W width.
    // The compare node's own width is its Boolean result; carry the machine
    // width in the operands so the printer, evaluator and rewrites agree.
    // An already typed narrow integer extends according to its own type,
    // independent of the condition's signed/unsigned view of the result.
    // Regression: tests/phase8/issue-8898-fp-compare-domain-preservation.test.mjs.
    const word = (node) => {
      const fromBits = Number(node.bits || 64);
      if (fromBits > w) return withUnsignedWidth(node, w, source);
      if (!(fromBits < w)) return node;
      const floating = isFloatingNode(node);
      const arg = floating ? withUnsignedWidth(node, fromBits, source) : node;
      const signExtend = !floating && node.signed === true;
      return expr.unary(signExtend ? 'sext' : 'zext', arg, w, signExtend, source, { fromBits });
    };
    return expr.compare(op, word(left), word(right), signed, source, { comparisonDomain });
  }
  return expr.compare(op, left, right, signed, source, { comparisonDomain });
}

const COMPARE_INVERSE = Object.freeze({ eq: 'ne', ne: 'eq', lt: 'ge', le: 'gt', gt: 'le', ge: 'lt' });

// #8898 — the single domain-aware boolean negation of a decompiler compare,
// shared by the exact-stack PHI and return recovery passes (they previously
// duplicated the same integer total-order table and both dropped
// `comparisonDomain`). The integer complements (`lt <-> ge`, `le <-> gt`, …)
// are exact only in a total order; a floating-domain ordered predicate over
// possibly-unordered operands (NaN) has no relational complement — both
// `a < b` and `a >= b` are false — so only eq/ne may be rewritten as an
// inverted compare. Anything else fails closed to an explicit `lnot`, and every
// reconstruction preserves the original `comparisonDomain` so negation never
// launders a floating compare into an integer one.
export function invertBooleanCondition(condition) {
  if (condition?.kind === 'compare' && typeof condition.op === 'string' && Object.hasOwn(COMPARE_INVERSE, condition.op)) {
    const domain = condition.comparisonDomain;
    const exactComplement = domain !== 'floating' || condition.op === 'eq' || condition.op === 'ne';
    if (exactComplement) {
      return expr.compare(
        COMPARE_INVERSE[condition.op],
        condition.left,
        condition.right,
        condition.compareSigned,
        condition.source,
        { comparisonDomain: domain },
      );
    }
  }
  return expr.unary('lnot', condition, 1, false, condition?.source);
}

function zero(bits, signed, source) {
  return expr.constant(0n, widthOf(bits), signed, source);
}

function intrinsicCondition(sub, cond, left, right, bits, source) {
  const w = widthOf(bits);
  const a = sub === 'fsub' ? expr.unary('fbitcast', left, w, false, source, { fromBits: Number(left?.bits || w) }) : withUnsignedWidth(left, w, source);
  const b = sub === 'fsub' ? expr.unary('fbitcast', right, w, false, source, { fromBits: Number(right?.bits || w) }) : withUnsignedWidth(right, w, source);
  if (!a || !b) return null;
  return expr.intrinsic(`__arm64_nzcv_${sub}_${cond}_${w}`, [a, b], 1, false, source, {
    nzcv: { producer: sub, condition: cond, bits: w },
  });
}

/**
 * Build an exact source-level condition for an AArch64 integer NZCV producer.
 * When a condition cannot be represented by one ordinary C comparison without
 * losing carry/overflow semantics, retain it as an explicit architecture
 * intrinsic instead of manufacturing a false high-level predicate.
 */
export function buildNZCVConditionExpression(sub, cond, left, right, bits, source = null) {
  const producer = canonicalProducer(sub);
  if (producer === null) return null;
  const condition = canonicalCondition(cond);
  if (condition === null) return null;
  const width = canonicalBits(bits, bits === undefined ? 64 : null);
  if (width === null || !WIDTH_BITS.has(width)) return null;
  if (producer === 'fsub' && width !== 32 && width !== 64) return null;
  if (!isExpressionNode(left) || !isExpressionNode(right)) return null;
  sub = producer;
  cond = condition;
  bits = width;

  if (sub === 'fsub') {
    switch (cond) {
      case 'eq': return directCompare('eq', left, right, false, bits, source, 'floating');
      case 'ne': return directCompare('ne', left, right, false, bits, source, 'floating');
      case 'mi': case 'lo': case 'cc': return directCompare('lt', left, right, true, bits, source, 'floating');
      case 'ls': return directCompare('le', left, right, true, bits, source, 'floating');
      case 'ge': return directCompare('ge', left, right, true, bits, source, 'floating');
      case 'gt': return directCompare('gt', left, right, true, bits, source, 'floating');
      case 'hi': return expr.unary('lnot', directCompare('le', left, right, true, bits, source, 'floating'), 1, false, source);
      case 'pl': case 'hs': case 'cs': return expr.unary('lnot', directCompare('lt', left, right, true, bits, source, 'floating'), 1, false, source);
      case 'lt': return expr.unary('lnot', directCompare('ge', left, right, true, bits, source, 'floating'), 1, false, source);
      case 'le': return expr.unary('lnot', directCompare('gt', left, right, true, bits, source, 'floating'), 1, false, source);
      default: return intrinsicCondition(sub, cond, left, right, bits, source);
    }
  }

  if (sub === 'sub') {
    switch (cond) {
      case 'eq': return directCompare('eq', left, right, false, bits, source);
      case 'ne': return directCompare('ne', left, right, false, bits, source);
      case 'hs': case 'cs': return directCompare('ge', left, right, false, bits, source);
      case 'lo': case 'cc': return directCompare('lt', left, right, false, bits, source);
      case 'hi': return directCompare('gt', left, right, false, bits, source);
      case 'ls': return directCompare('le', left, right, false, bits, source);
      case 'ge': return directCompare('ge', left, right, true, bits, source);
      case 'lt': return directCompare('lt', left, right, true, bits, source);
      case 'gt': return directCompare('gt', left, right, true, bits, source);
      case 'le': return directCompare('le', left, right, true, bits, source);
      default: return intrinsicCondition(sub, cond, left, right, bits, source);
    }
  }

  if (sub === 'and') {
    const a = withUnsignedWidth(left, bits, source);
    const b = withUnsignedWidth(right, bits, source);
    const result = expr.binary('and', a, b, bits, false, source);
    switch (cond) {
      case 'eq': return expr.compare('eq', result, zero(bits, false, source), false, source);
      case 'ne': return expr.compare('ne', result, zero(bits, false, source), false, source);
      case 'hs': case 'cs': case 'hi': case 'vs': return expr.constant(0n, 1, false, source);
      case 'lo': case 'cc': case 'ls': case 'vc': return expr.constant(1n, 1, false, source);
      case 'mi': case 'lt': return expr.compare('lt', withSignedWidth(result, bits, source), zero(bits, true, source), true, source);
      case 'pl': case 'ge': return expr.compare('ge', withSignedWidth(result, bits, source), zero(bits, true, source), true, source);
      case 'gt': return expr.compare('gt', withSignedWidth(result, bits, source), zero(bits, true, source), true, source);
      case 'le': return expr.compare('le', withSignedWidth(result, bits, source), zero(bits, true, source), true, source);
      default: return null;
    }
  }

  // ADD/CMN equality only depends on the wrapped result. Every other useful
  // condition depends on carry and/or overflow (or on N derived from the exact
  // wrapped result). Preserve those flag semantics explicitly.
  if (sub === 'add' && (cond === 'eq' || cond === 'ne')) {
    const a = withUnsignedWidth(left, bits, source);
    const b = withUnsignedWidth(right, bits, source);
    const sum = expr.unary('trunc', expr.binary('add', a, b, bits, false, source), bits, false, source, { fromBits: bits });
    return expr.compare(cond, sum, zero(bits, false, source), false, source);
  }
  return intrinsicCondition(sub, cond, left, right, bits, source);
}

function atomicOperandText(text) {
  const s = text.trim();
  if (!s) return text;
  if (/^-?(?:0[xX][0-9A-Fa-f]+|\d+)$/.test(s) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return text;
  // Already wrapped in a single matching outer pair of parentheses.
  if (s[0] === '(' && s[s.length - 1] === ')') {
    let depth = 0, wrapsAll = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') { depth--; if (depth === 0) { wrapsAll = false; break; } }
    }
    if (wrapsAll) return text;
  }
  // Only parenthesize when an unparenthesized binary/ternary operator is present at top level.
  let depth = 0, hasTopOp = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (
      ch === '&' || ch === '|' || ch === '^' || ch === '?' || ch === ':'
      || ch === '<' || ch === '>' || ch === '='
      || ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === ','
    )) {
      // Skip "->" member access and leading unary "+", "-", "*".
      if (ch === '>' && i > 0 && s[i - 1] === '-') continue;
      if (ch === '-' && (i === 0 || s[i + 1] === '>')) continue;
      if ((ch === '+' || ch === '*') && i === 0) continue;
      hasTopOp = true; break;
    }
  }
  return hasTopOp ? `(${s})` : text;
}

export function renderNZCVCondition(sub, cond, leftText, rightText, bits, source = null) {
  if (typeof leftText !== 'string' || typeof rightText !== 'string') return null;
  const width = canonicalBits(bits, bits === undefined ? 64 : null);
  if (width === null || !WIDTH_BITS.has(width)) return null;
  const left = expr.variable(atomicOperandText(leftText), width, null, source);
  const right = expr.variable(atomicOperandText(rightText), width, null, source);
  const condition = buildNZCVConditionExpression(sub, cond, left, right, width, source);
  return condition ? printExpression(condition) : null;
}