import { expr, sameExpr, isPure } from '../ast/nodes.js';

/* These recognizers operate on semantic expressions, not instruction adjacency. */
export function recoverArm64ClangIdiom(root) {
  if (!root) return root;
  const rootBits = Number(root.bits || 64);
  if (root.kind === 'binary' && root.op === 'sub' && root.right?.kind === 'binary' && root.right.op === 'mul'
      && Number(root.right.bits || 64) === rootBits && isPure(root.right)) {
    return expr.intrinsic('msub', [root.right.left, root.right.right, root.left], root.bits, root.signed, root.source);
  }
  if (root.kind === 'binary' && root.op === 'add' && root.left?.kind === 'binary' && root.left.op === 'mul'
      && Number(root.left.bits || 64) === rootBits && isPure(root.left)) {
    return expr.intrinsic('madd', [root.left.left, root.left.right, root.right], root.bits, root.signed, root.source);
  }
  if (root.kind === 'binary' && root.op === 'and' && root.left?.kind === 'binary' && root.left.op === 'lshr' && root.right?.kind === 'const') {
    const rawMask = root.right.value;
    const maskBits = Number(root.right.bits || rootBits);
    const mask = typeof rawMask === 'bigint'
      ? BigInt.asUintN(rootBits, BigInt.asUintN(maskBits, rawMask))
      : null;
    const shift = root.left.right?.kind === 'const' ? root.left.right.value : null;
    if (Number(root.left.bits || 64) === rootBits && Number(root.left.left?.bits || rootBits) === rootBits
        && typeof mask === 'bigint' && mask > 0n && (mask & (mask + 1n)) === 0n
        && typeof shift === 'bigint' && shift >= 0n && shift < BigInt(rootBits)) {
      let width = 0n; for (let x = mask; x; x >>= 1n) width++;
      if (width <= BigInt(rootBits)) {
        return expr.intrinsic('bit_extract', [root.left.left, root.left.right, expr.constant(width, root.bits)], root.bits, false, root.source);
      }
    }
  }
  // Clang lowers max(x, 0) for signed integers to:
  //   bic w0, w0, w0, asr #31
  // i.e. x & ~(x >>s (bits-1)). Keep the exact bitvector shape until this
  // proof point so negative values and INT_MIN retain correct two's-complement semantics.
  if (root.kind === 'binary' && root.op === 'and' && root.right?.kind === 'unary' && root.right.op === 'not'
      && Number(root.right.bits || rootBits) === rootBits && Number(root.left?.bits || rootBits) === rootBits) {
    const shifted = root.right.arg;
    if (shifted?.kind === 'binary' && shifted.op === 'ashr' && Number(shifted.bits || 64) === rootBits
        && shifted.right?.kind === 'const' && shifted.right.value === BigInt(rootBits - 1)
        && sameExpr(root.left, shifted.left) && isPure(root.left)) {
      return expr.intrinsic('max', [root.left, expr.constant(0, root.bits, true)], root.bits, true, root.source, { proof: 'clang-bic-sign-mask' });
    }
  }
  return root;
}

export function recognizeDivisionByConstant(root) {
  if (!root || root.kind !== 'binary' || root.right?.kind !== 'const') return null;
  if (typeof root.right.value !== 'bigint' || root.right.value === 0n) return null;
  if (root.op === 'sdiv' || root.op === 'udiv') return { kind: 'division-constant', divisor: root.right.value, signed: root.op === 'sdiv' };
  if (root.op === 'smod' || root.op === 'umod') return { kind: 'modulo-constant', divisor: root.right.value, signed: root.op === 'smod' };
  return null;
}

function normalizeBoundValue(bound, bits, signed) {
  if (bound?.kind !== 'const' || typeof bound.value !== 'bigint') return null;
  const b = Number(bits || bound.bits || 64);
  if (!Number.isInteger(b) || b <= 0) return null;
  return signed ? BigInt.asIntN(b, bound.value) : BigInt.asUintN(b, bound.value);
}

function orderedConstantBound(innerBound, outerBound, outerName, domainBits, domainSigned) {
  if (innerBound?.kind !== 'const' || outerBound?.kind !== 'const') return false;
  if (typeof innerBound.value !== 'bigint' || typeof outerBound.value !== 'bigint') return false;
  if (innerBound.bits !== outerBound.bits || innerBound.signed !== outerBound.signed) return false;
  const bits = Number(domainBits || innerBound.bits || 64);
  const signed = domainSigned ?? innerBound.signed;
  const iv = normalizeBoundValue(innerBound, bits, signed);
  const ov = normalizeBoundValue(outerBound, bits, signed);
  if (iv == null || ov == null) return false;
  return outerName === 'min' ? iv <= ov : ov <= iv;
}

export function recognizeClamp(root) {
  if (root?.kind !== 'intrinsic' || !['min','max'].includes(root.name) || root.args?.length !== 2) return null;
  const opposing = root.args.filter((a) => a?.kind === 'intrinsic' && ['min','max'].includes(a.name) && a.name !== root.name);
  if (opposing.length !== 1) return null;
  const other = opposing[0];
  if (other.args?.length !== 2) return null;
  if (root.signed !== other.signed || Number(root.bits || 64) !== Number(other.bits || 64)) return null;
  // Historical spelling: the clamped value appears directly in the outer args
  // as well as inside the opposing intrinsic. This is direct structural authority
  // for the value role, so retain the established result.
  const shared = root.args.find((a) => other.args.some((b) => sameExpr(a, b)));
  const domainBits = Number(root.bits || 64);
  const domainSigned = Boolean(root.signed);
  if (shared) {
    const outerOther = root.args.find((a) => !sameExpr(a, shared));
    const innerOther = other.args.find((a) => !sameExpr(a, shared));
    if (!outerOther || outerOther === other || !innerOther || innerOther.kind !== 'const') return null;
    const low = root.name === 'max' ? outerOther : innerOther;
    const high = root.name === 'min' ? outerOther : innerOther;
    if (low.kind === 'const' && high.kind === 'const') {
      const lv = normalizeBoundValue(low, domainBits, domainSigned);
      const hv = normalizeBoundValue(high, domainBits, domainSigned);
      if (lv == null || hv == null || lv > hv) return null;
    }
    return { kind: 'clamp', value: shared, low, high };
  }
  // A nested min/max is commutative, so operand position cannot identify the
  // clamped value. Mint a clamp only when exactly one inner operand is proven to
  // be the ordered constant bound in the same integer domain as the outer bound.
  // Otherwise the value/bound roles are ambiguous and must remain unclassified.
  const outerBound = root.args[0] === other ? root.args[1] : root.args[0];
  if (!outerBound) return null;
  const boundCandidates = other.args.filter((candidate) => orderedConstantBound(candidate, outerBound, root.name, domainBits, domainSigned));
  if (boundCandidates.length !== 1) return null;
  const innerBound = boundCandidates[0];
  if (sameExpr(innerBound, outerBound)) return null;
  const value = other.args[0] === innerBound ? other.args[1] : other.args[0];
  if (value == null || (value?.kind === 'intrinsic' && ['min','max'].includes(value.name))) return null;
  return {
    kind: 'clamp',
    value,
    low: root.name === 'min' ? innerBound : outerBound,
    high: root.name === 'min' ? outerBound : innerBound,
  };
}
