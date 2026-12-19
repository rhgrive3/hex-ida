import { effectOf, children } from '../ast/nodes.js';

const PREC = { select: 2, oror: 3, '||': 3, andand: 4, '&&': 4, or: 5, '|': 5, xor: 6, '^': 6, and: 7, '&': 7, eq: 8, ne: 8, lt: 9, le: 9, gt: 9, ge: 9, shl: 10, lshr: 10, ashr: 10, shr: 10, add: 11, sub: 11, fadd: 11, fsub: 11, mul: 12, smull: 12, umull: 12, div: 12, fmul: 12, fdiv: 12, sdiv: 12, udiv: 12, mod: 12, rem: 12, smod: 12, umod: 12, srem: 12, urem: 12, unary: 13, primary: 15 };
const OP_TEXT = { add: '+', sub: '-', fadd: '+', fsub: '-', mul: '*', smull: '*', umull: '*', fmul: '*', and: '&', or: '|', xor: '^', andand: '&&', oror: '||', shl: '<<', lshr: '>>', ashr: '>>', shr: '>>', div: '/', fdiv: '/', sdiv: '/', udiv: '/', mod: '%', rem: '%', smod: '%', umod: '%', srem: '%', urem: '%', eq: '==', ne: '!=', lt: '<', le: '<=', gt: '>', ge: '>=' };
const INTEGER_ONLY_BINARY_OPS = new Set([
  'and', 'or', 'xor',
  'shl', 'lshr', 'ashr', 'shr', 'ror',
  'mul', 'smull', 'umull', 'div', 'udiv', 'sdiv',
  'mod', 'rem', 'umod', 'smod', 'urem', 'srem',
]);
const MODULO_OPS = new Set(['add', 'sub', 'mul', 'shl']);
const GUARDED_DIV_OPS = new Set(['sdiv', 'udiv']);
const SIMPLE_UNARY_OPS = Object.freeze({ neg: '-', fneg: '-', not: '~', lnot: '!' });
const FP_UNARY_OPS = new Set([
  'fabs', 'fsqrt', 'sqrt', 'frinta', 'frintn', 'frintm', 'frintp', 'frintz',
  'fcvtzs', 'f2i', 'fcvtzu', 'f2u', 'fcvtps', 'fcvtms', 'fcvtas', 'fcvtns',
  'fcvtpu', 'fcvtmu', 'fcvtau', 'fcvtnu', 'fcvt',
]);
const FP_BIN_OPS = new Set(['fadd', 'fsub', 'fmul', 'fdiv']);
const RIGHT_ASSOC_PREC_OPS = new Set([
  'sub', 'fsub', 'div', 'fdiv', 'sdiv', 'udiv',
  'mod', 'rem', 'smod', 'umod', 'srem', 'urem',
  'shl', 'lshr', 'ashr', 'shr',
]);
const NON_ASSOC_MUL_RHS_OPS = new Set([
  'div', 'fdiv', 'sdiv', 'udiv', 'mod', 'rem', 'smod', 'umod', 'srem', 'urem',
]);
const PTR_CAST_VAR_RE = /^\(\s*(?:const\s+|volatile\s+|struct\s+|union\s+|enum\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*+\s*\)/;

function normalizePointerVarSet(pointerVarNames) {
  if (!pointerVarNames) return null;
  if (pointerVarNames instanceof Set) return pointerVarNames;
  if (Array.isArray(pointerVarNames)) return pointerVarNames.length ? new Set(pointerVarNames) : null;
  return null;
}

function exprIsPointerTypedInternal(node, ptrSet, memo, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 128) return false;
  if (memo.has(node)) return memo.get(node);
  memo.set(node, false);
  let res = false;
  switch (node.kind) {
    case 'var': {
      if (node.stringLiteral === true || node.isPointer === true || node.type?.kind === 'pointer') res = true;
      else if (typeof node.name === 'string') {
        if ((ptrSet && ptrSet.has(node.name))
          || node.name.startsWith('&')
          || (node.name.startsWith('"') && node.name.endsWith('"'))
          || PTR_CAST_VAR_RE.test(node.name)) res = true;
      }
      break;
    }
    case 'cast': {
      res = node.type?.kind === 'pointer'
        || (typeof node.type === 'string' && node.type.includes('*'))
        || (typeof node.cType === 'string' && node.cType.includes('*'));
      break;
    }
    case 'unary':
      res = node.op === 'addr' || node.op === 'addrof';
      break;
    case 'binary': {
      if (node.op === 'add') {
        const l = exprIsPointerTypedInternal(node.left, ptrSet, memo, depth + 1);
        const r = exprIsPointerTypedInternal(node.right, ptrSet, memo, depth + 1);
        res = l !== r;
      } else if (node.op === 'sub') {
        const l = exprIsPointerTypedInternal(node.left, ptrSet, memo, depth + 1);
        const r = exprIsPointerTypedInternal(node.right, ptrSet, memo, depth + 1);
        res = l && !r;
      }
      break;
    }
    case 'select':
      res = exprIsPointerTypedInternal(node.whenTrue, ptrSet, memo, depth + 1)
        || exprIsPointerTypedInternal(node.whenFalse, ptrSet, memo, depth + 1);
      break;
    default:
      res = node.isPointer === true || node.type?.kind === 'pointer';
      break;
  }
  memo.set(node, res);
  return res;
}

export function exprIsPointerTyped(node, pointerVarNames, memo = new Map(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 128) return false;
  return exprIsPointerTypedInternal(node, normalizePointerVarSet(pointerVarNames), memo, depth);
}

function printPointerAsUintptr(node, opts, ptrSet, ptrMemo) {
  return `(uintptr_t)(${printExpr(node, 0, opts, ptrSet, ptrMemo)})`;
}

export function integerText(v, bits = 64, signed = null) {
  let n;
  if (typeof v === 'bigint') {
    n = v;
  } else if (typeof v === 'number') {
    if (!Number.isFinite(v) || !Number.isInteger(v)) return '0';
    try { n = BigInt(v); } catch { return '0'; }
  } else if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return '0';
    try { n = BigInt(trimmed); } catch { return '0'; }
  } else {
    return '0';
  }
  const rawBits = Number(bits);
  const width = Number.isFinite(rawBits) && rawBits >= 1 ? Math.trunc(rawBits) : 64;
  const sv = BigInt.asIntN(width, n);
  if (signed === true && sv >= -9n && sv <= 99n) return sv.toString();
  if (width <= 64) {
    // A bare decimal magnitude of 2^63 does not fit any signed 64-bit C literal.
    if (signed === true && width === 64 && sv === -0x8000000000000000n) return '(-9223372036854775807LL - 1LL)';
    if (signed === true && sv < 0n) return sv.toString();
    const uv = BigInt.asUintN(width, n);
    if (uv <= 99n) return uv.toString();
    return `0x${uv.toString(16).toUpperCase()}`;
  }

  // C has no portable integer-literal suffix for __int128.  Build the value
  // from 64-bit chunks so the printed program preserves every source bit.
  // A signed width below 128 must first be sign-extended into the 128-bit
  // pattern: zero-extending a negative width-bit value would print a positive
  // __int128 and silently lose the sign (#5249). Unsigned keeps zero
  // extension.
  const pattern = signed === true
    ? BigInt.asUintN(128, sv)
    : BigInt.asUintN(width, n);
  const lo = pattern & ((1n << 64n) - 1n);
  const hi = pattern >> 64n;
  const wide = `(((unsigned __int128)0x${hi.toString(16).toUpperCase()}ULL << 64) | 0x${lo.toString(16).toUpperCase()}ULL)`;
  return signed === true ? `((__int128)${wide})` : wide;
}

function floatText(value, bits = 64) {
  const n = Number(value);
  if (Number.isNaN(n)) return 'NAN';
  if (n === Infinity) return 'INFINITY';
  if (n === -Infinity) return '-INFINITY';
  let text = Object.is(n, -0) ? '-0.0' : String(n);
  if (!/[.eE]/.test(text)) text += '.0';
  return Number(bits || 64) <= 32 ? text + 'f' : text;
}

function wrap(text, p, parent) { return p < parent ? `(${text})` : text; }

function normalizedIntegerWidth(bits) {
  const width = Number(bits || 64);
  if (!Number.isFinite(width) || width <= 0) return 64;
  return Math.max(1, Math.min(128, Math.trunc(width)));
}

function exactUnsignedType(bits) {
  const width = normalizedIntegerWidth(bits);
  if (width <= 8) return 'uint8_t';
  if (width <= 16) return 'uint16_t';
  if (width <= 32) return 'uint32_t';
  if (width <= 64) return 'uint64_t';
  return 'unsigned __int128';
}

function exactSignedType(bits) {
  const width = normalizedIntegerWidth(bits);
  if (width <= 8) return 'int8_t';
  if (width <= 16) return 'int16_t';
  if (width <= 32) return 'int32_t';
  if (width <= 64) return 'int64_t';
  return '__int128';
}

function plainIntegerView(n) {
  return n.isPointer !== true && n.type?.kind !== 'pointer'
    && n.floating !== true && n.float !== true && n.type?.kind !== 'float';
}

function moduloArithmeticExpression(n, opts, parentPrec, ptrSet, ptrMemo) {
  if (!MODULO_OPS.has(n.op)) return null;
  const bits = normalizedIntegerWidth(n.bits || n.left?.bits || n.right?.bits || 64);
  // Issue #969: machine add/sub/mul/shl wrap at the operation width. Plain C says
  // that only for unsigned types whose rank is not promoted away, so print the
  // wrapping view exactly where C would otherwise be undefined -- and nowhere else.
  const unsignedNaturalWidth = bits === 32 || bits === 64;
  // #9993 B4 row 319: unsigned sub(const(0,32), const(1,32)) must
  // widen as UINT32_MAX, not int -1. evalBinary uses the low word even
  // for signed literals: casting each before the operation also prevents
  // signed overflow (INT64_MIN - 1). Keep the prior explicit-unsigned pair
  // and only extend to plain integer views, not pointer/float metadata.
  // tests/decompiler-rewrite.mjs; Z3=z3 node docs/audit/repro-pr-9993-j2-print.mjs
  const unsignedLiterals = n.signed === false && n.left?.kind === 'const' && n.right?.kind === 'const'
    && n.left.bits === bits && n.right.bits === bits
    && ((n.left.signed === false && n.right.signed === false)
      || (n.bits === bits && plainIntegerView(n) && plainIntegerView(n.left) && plainIntegerView(n.right)));
  if (n.signed !== true && n.op !== 'shl' && unsignedNaturalWidth && !unsignedLiterals) return null;
  // Arithmetic type: wide enough that integer promotion cannot reintroduce `int`.
  const arithmetic = bits <= 32 ? 'uint32_t' : bits <= 64 ? 'uint64_t' : 'unsigned __int128';
  const leftIsPtr = exprIsPointerTypedInternal(n.left, ptrSet, ptrMemo);
  const rightIsPtr = exprIsPointerTypedInternal(n.right, ptrSet, ptrMemo);
  const leftText = leftIsPtr ? printPointerAsUintptr(n.left, opts, ptrSet, ptrMemo) : printExpr(n.left, PREC.unary, opts, ptrSet, ptrMemo);
  const rightText = n.op === 'shl'
    ? (rightIsPtr ? printPointerAsUintptr(n.right, opts, ptrSet, ptrMemo) : printShiftCountOperand(n.right, bits, PREC.shl + 1, opts, ptrSet, ptrMemo))
    : (rightIsPtr ? printPointerAsUintptr(n.right, opts, ptrSet, ptrMemo) : printExpr(n.right, PREC.unary, opts, ptrSet, ptrMemo));
  const raw = n.op === 'shl'
    ? `(${arithmetic})${leftText} << ${rightText}`
    : `(${arithmetic})${leftText} ${OP_TEXT[n.op]} (${arithmetic})${rightText}`;
  const exactWidth = bits === 32 || bits === 64 || bits === 8 || bits === 16 || bits === 128;
  if (!exactWidth) {
    const mask = (1n << BigInt(bits)) - 1n;
    const maskText = bits > 64
      ? integerText(mask, 128, false)
      : (mask <= 9n ? mask.toString() : `0x${mask.toString(16).toUpperCase()}${bits > 32 ? 'ULL' : ''}`);
    const masked = `((${raw}) & ${maskText})`;
    if (n.signed === true) {
      // The carrier is wider than the requested width. Its cast alone would
      // leave the value unsigned. Bias the masked result exactly once; both
      // the sign bit and the subtraction fit the wider signed type.
      const type = exactSignedType(bits);
      const sign = `((${type})1 << ${bits - 1})`;
      return wrap(`(${type})(((${type})${masked} ^ ${sign}) - ${sign})`, PREC.unary, parentPrec);
    }
    return wrap(masked, PREC.and, parentPrec);
  }
  const needsTruncation = !(exactWidth && arithmetic === exactUnsignedType(bits));
  const truncated = needsTruncation ? `(${exactUnsignedType(bits)})(${raw})` : `(${raw})`;
  if (n.signed === true) return wrap(`(${exactSignedType(bits)})${truncated}`, PREC.unary, parentPrec);
  return needsTruncation ? wrap(truncated, PREC.unary, parentPrec) : truncated;
}

// Machine integer division (AArch64 SDIV/UDIV and every other architecture
// that defines it) writes 0 when the divisor is 0. Plain C division by zero is
// undefined, so printing `/` changes the meaning; guard the divisor with a
// select that restores the architectural result (#4689). The constant-zero
// divisor is already folded by the truth evaluator and never reaches a
// printed division, so this guard only fires where the divisor is unknown.
let activeDivGuardDepth = 0;

function signedMinLiteral(bits) {
  if (bits <= 8) return 'INT8_MIN';
  if (bits <= 16) return 'INT16_MIN';
  if (bits <= 32) return 'INT32_MIN';
  if (bits <= 64) return 'INT64_MIN';
  return '((__int128)((unsigned __int128)1 << 127))';
}

function exprHasSideEffect(node, depth = 0) {
  if (!node || typeof node !== 'object') return false;
  if (depth > 64) return true;
  if (node.kind === 'call') return true;
  const eff = effectOf(node);
  if (eff !== 'pure' && eff !== 'read') return true;
  for (const child of children(node)) {
    if (exprHasSideEffect(child, depth + 1)) return true;
  }
  return false;
}

function guardedDivision(n, opts, parentPrec, ptrSet, ptrMemo) {
  if (!GUARDED_DIV_OPS.has(n.op)) return null;
  const bits = normalizedIntegerWidth(n.bits || n.left?.bits || n.right?.bits || 64);
  const signed = n.op === 'sdiv' && n.compareSigned !== false ? true : false;
  const divType = signed ? exactSignedType(bits) : exactUnsignedType(bits);
  const minLit = signed ? signedMinLiteral(bits) : null;
  const guardDepth = activeDivGuardDepth;
  const divVar = guardDepth === 0 ? '__div' : `__div_${guardDepth}`;
  const lhsVar = guardDepth === 0 ? '__lhs' : `__lhs_${guardDepth}`;
  const matchesUnsignedVar = (node) => !signed && node?.kind === 'var'
    && node.bits != null && normalizedIntegerWidth(node.bits) === bits
    && node.signed === false;

  // A divisor statically known to be 0 makes the whole quotient the
  // architectural 0; printing any division there would be UB-in-C.
  // For signed division, INT_MIN / -1 is also UB in C (SIGFPE on x86-64)
  // while AArch64 SDIV produces INT_MIN.
  const divisor = n.right;
  if (divisor?.kind === 'const') {
    let constVal = null;
    if (typeof divisor.value === 'bigint') constVal = divisor.value;
    else if (typeof divisor.value === 'number' && Number.isSafeInteger(divisor.value)) constVal = BigInt(divisor.value);
    else if (typeof divisor.value === 'string') {
      const trimmed = divisor.value.trim();
      if (trimmed) {
        try { constVal = BigInt(trimmed); } catch { constVal = null; }
      }
    }
    if (constVal !== null) {
      if (BigInt.asUintN(bits, constVal) === 0n) {
        if (exprHasSideEffect(n.left)) {
          return wrap(`((void)(${printExpr(n.left, 0, opts, ptrSet, ptrMemo)}), (${divType})0)`, PREC.primary, parentPrec);
        }
        return '0';
      }
      if (signed && BigInt.asIntN(bits, constVal) === -1n) {
        activeDivGuardDepth = guardDepth + 1;
        try {
          const leftIsPtr = exprIsPointerTypedInternal(n.left, ptrSet, ptrMemo);
          const castLeft = leftIsPtr
            ? `(${divType})${printPointerAsUintptr(n.left, opts, ptrSet, ptrMemo)}`
            : ((hasIntegerView(n.left, bits, signed) || matchesUnsignedVar(n.left))
              ? printExpr(n.left, PREC.sdiv, opts, ptrSet, ptrMemo)
              : `(${divType})${printExpr(n.left, PREC.unary, opts, ptrSet, ptrMemo)}`);
          if (exprHasSideEffect(n.left)) {
            return wrap(`(${divType})({ ${divType} ${lhsVar} = ${castLeft}; ${lhsVar} == ${minLit} ? ${minLit} : ${lhsVar} / -1; })`, PREC.unary, parentPrec);
          }
          return wrap(`(${divType})(${castLeft} == ${minLit} ? ${minLit} : ${castLeft} / -1)`, PREC.unary, parentPrec);
        } finally {
          activeDivGuardDepth = guardDepth;
        }
      }
      return null;
    }
  }

  activeDivGuardDepth = guardDepth + 1;
  try {
    const leftIsPtr = exprIsPointerTypedInternal(n.left, ptrSet, ptrMemo);
    const rightIsPtr = exprIsPointerTypedInternal(n.right, ptrSet, ptrMemo);
    const castLeft = leftIsPtr
      ? `(${divType})${printPointerAsUintptr(n.left, opts, ptrSet, ptrMemo)}`
      : ((hasIntegerView(n.left, bits, signed) || matchesUnsignedVar(n.left))
        ? printExpr(n.left, PREC.sdiv, opts, ptrSet, ptrMemo)
        : `(${divType})${printExpr(n.left, PREC.unary, opts, ptrSet, ptrMemo)}`);
    const rawRight = rightIsPtr ? printPointerAsUintptr(n.right, opts, ptrSet, ptrMemo) : printExpr(n.right, PREC.unary, opts, ptrSet, ptrMemo);
    const castRight = rightIsPtr
      ? `(${divType})${rawRight}`
      : ((hasIntegerView(n.right, bits, signed) || matchesUnsignedVar(n.right))
        ? printExpr(n.right, PREC.sdiv + 1, opts, ptrSet, ptrMemo)
        : `(${divType})${rawRight}`);
    const leftSideEffect = exprHasSideEffect(n.left);
    const divEffect = effectOf(divisor);
    const rightSideEffect = divisor?.kind === 'call'
      || (divEffect !== 'pure' && divEffect !== 'read')
      || exprHasSideEffect(divisor);
    const guardedQuotient = (lhsExpr, rhsExpr) => signed
      ? `${rhsExpr} == 0 ? 0 : (${lhsExpr} == ${minLit} && ${rhsExpr} == -1 ? ${minLit} : ${lhsExpr} / ${rhsExpr})`
      : `${rhsExpr} == 0 ? 0 : ${lhsExpr} / ${rhsExpr}`;

    if (leftSideEffect && rightSideEffect) {
      return wrap(`(${divType})({ ${divType} ${lhsVar} = ${castLeft}; ${divType} ${divVar} = (${divType})${rawRight}; ${guardedQuotient(lhsVar, divVar)}; })`, PREC.unary, parentPrec);
    }
    if (leftSideEffect) {
      return wrap(`(${divType})({ ${divType} ${lhsVar} = ${castLeft}; ${guardedQuotient(lhsVar, castRight)}; })`, PREC.unary, parentPrec);
    }
    if (rightSideEffect) {
      return wrap(`(${divType})({ ${divType} ${divVar} = (${divType})${rawRight}; ${guardedQuotient(castLeft, divVar)}; })`, PREC.unary, parentPrec);
    }
    return wrap(`(${divType})(${guardedQuotient(castLeft, castRight)})`, PREC.unary, parentPrec);
  } finally {
    activeDivGuardDepth = guardDepth;
  }
}

function integerWidth(...nodes) {
  for (const n of nodes) {
    const bits = Number(n?.bits || 0);
    if (Number.isInteger(bits) && bits > 0) return bits;
  }
  return 64;
}

function maxIntegerWidth(...nodes) {
  let best = 0;
  for (const n of nodes) {
    const bits = Number(n?.bits || 0);
    if (Number.isInteger(bits) && bits > best) best = bits;
  }
  return best > 0 ? best : 64;
}

function hasIntegerView(n, bits, signed) {
  return Number(n?.bits || 0) === Number(bits) && n?.signed === signed;
}

function printIntegerView(n, bits, signed, parentPrec, opts, forceCast, ptrSet, ptrMemo) {
  // Recovered AST signedness is the declaration/view contract available to the
  // C printer.  Omit a site cast only when it already proves the exact same
  // width and signedness; otherwise make the machine view explicit locally.
  if (hasIntegerView(n, bits, signed)) return printExpr(n, parentPrec, opts, ptrSet, ptrMemo);
  if (n?.kind === 'const') {
    const valText = integerText(n.value, bits, signed);
    if (forceCast) {
      const type = signed ? exactSignedType(bits) : exactUnsignedType(bits);
      return wrap(`(${type})${valText}`, PREC.unary, parentPrec);
    }
    return valText;
  }
  const text = printExpr(n, PREC.unary, opts, ptrSet, ptrMemo);
  // A literal already states its own value; a cast on it adds no signedness
  // information and only costs readability (#861/#862 need the *variable* view).
  if (!forceCast && /^-?(?:0[xX][0-9A-Fa-f]+|\d+)$/.test(text)) return text;
  const type = signed ? exactSignedType(bits) : exactUnsignedType(bits);
  return wrap(`(${type})${text}`, PREC.unary, parentPrec);
}

function hasTopLevelBitwiseOp(text) {
  if (typeof text !== 'string' || !/[&|^]/.test(text)) return false;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0) {
      if (ch === '&') {
        if (text[i + 1] === '&') { i += 1; continue; }
        let k = i - 1;
        while (k >= 0) {
          const c = text.charCodeAt(k);
          if (c === 32 || (c >= 9 && c <= 13) || (c >= 0x80 && /\s/.test(text[k]))) k -= 1;
          else break;
        }
        if (k >= 0) {
          const pc = text.charCodeAt(k);
          if ((pc >= 48 && pc <= 57) || (pc >= 65 && pc <= 90) || (pc >= 97 && pc <= 122)
            || pc === 95 || pc === 41 || pc === 93) return true;
        }
      } else if (ch === '|') {
        if (text[i + 1] === '|') { i += 1; continue; }
        return true;
      } else if (ch === '^') {
        return true;
      }
    }
  }
  return false;
}

function parenthesizeBitwiseOperand(text) {
  return hasTopLevelBitwiseOp(text) ? `(${text})` : text;
}

function compareOperands(n, p, opts, ptrSet, ptrMemo) {
  // A floating-domain comparison compares the operands' values as-is; the
  // integer signed/unsigned views would assert a different domain and change
  // the meaning of the comparison (#5247).
  if (n.comparisonDomain === 'floating') {
    return [printExpr(n.left, p, opts, ptrSet, ptrMemo), printExpr(n.right, p + 1, opts, ptrSet, ptrMemo)];
  }
  let leftText;
  let rightText;
  if (n.compareSigned !== true && n.compareSigned !== false) {
    leftText = printExpr(n.left, p, opts, ptrSet, ptrMemo);
    rightText = printExpr(n.right, p + 1, opts, ptrSet, ptrMemo);
  } else {
    const bits = maxIntegerWidth(n.left, n.right);
    leftText = printIntegerView(n.left, bits, n.compareSigned, p, opts, false, ptrSet, ptrMemo);
    rightText = printIntegerView(n.right, bits, n.compareSigned, p + 1, opts, false, ptrSet, ptrMemo);
  }
  return [parenthesizeBitwiseOperand(leftText), parenthesizeBitwiseOperand(rightText)];
}

function printIntegerBinaryOperand(n, bits, signed, p, opts, forceCast, ptrSet, ptrMemo) {
  if (exprIsPointerTypedInternal(n, ptrSet, ptrMemo)) {
    const uintptrText = printPointerAsUintptr(n, opts, ptrSet, ptrMemo);
    if (!signed && normalizedIntegerWidth(bits) === 64) return wrap(uintptrText, PREC.unary, p);
    const type = signed ? exactSignedType(bits) : exactUnsignedType(bits);
    return wrap(`(${type})${uintptrText}`, PREC.unary, p);
  }
  return printIntegerView(n, bits, signed, p, opts, forceCast, ptrSet, ptrMemo);
}

function printShiftCountOperand(right, bits, prec, opts, ptrSet, ptrMemo) {
  if (right?.kind === 'const' && (typeof right.value === 'bigint' || (typeof right.value === 'number' && Number.isSafeInteger(right.value)))) {
    const v = typeof right.value === 'bigint' ? right.value : BigInt(right.value);
    const w = BigInt(normalizedIntegerWidth(bits || 64));
    if (v < 0n || v >= w) {
      const norm = ((v % w) + w) % w;
      return norm.toString();
    }
  }
  return printExpr(right, prec, opts, ptrSet, ptrMemo);
}

function signedBinaryOperands(n, p, opts, ptrSet, ptrMemo) {
  const bits = integerWidth(n, n.left, n.right);
  switch (n.op) {
    case 'lshr': {
      const rightText = exprIsPointerTypedInternal(n.right, ptrSet, ptrMemo)
        ? printPointerAsUintptr(n.right, opts, ptrSet, ptrMemo)
        : printShiftCountOperand(n.right, bits, p + 1, opts, ptrSet, ptrMemo);
      return [printIntegerBinaryOperand(n.left, bits, false, p, opts, false, ptrSet, ptrMemo), rightText];
    }
    case 'ashr': {
      const rightText = exprIsPointerTypedInternal(n.right, ptrSet, ptrMemo)
        ? printPointerAsUintptr(n.right, opts, ptrSet, ptrMemo)
        : printShiftCountOperand(n.right, bits, p + 1, opts, ptrSet, ptrMemo);
      return [printIntegerBinaryOperand(n.left, bits, true, p, opts, false, ptrSet, ptrMemo), rightText];
    }
    case 'udiv':
      return [printIntegerBinaryOperand(n.left, bits, false, p, opts, true, ptrSet, ptrMemo), printIntegerBinaryOperand(n.right, bits, false, p + 1, opts, false, ptrSet, ptrMemo)];
    case 'umod': case 'urem':
      return [printIntegerBinaryOperand(n.left, bits, false, p, opts, false, ptrSet, ptrMemo), printIntegerBinaryOperand(n.right, bits, false, p + 1, opts, false, ptrSet, ptrMemo)];
    case 'sdiv': case 'smod': case 'srem':
      return [printIntegerBinaryOperand(n.left, bits, true, p, opts, false, ptrSet, ptrMemo), printIntegerBinaryOperand(n.right, bits, true, p + 1, opts, false, ptrSet, ptrMemo)];
    case 'smull':
    case 'umull': {
      const isSigned = n.op === 'smull';
      const castPrefix = isSigned ? '(int64_t)(int32_t)' : '(uint64_t)(uint32_t)';
      const formatOp = (operand) => {
        const inner = exprIsPointerTypedInternal(operand, ptrSet, ptrMemo)
          ? printPointerAsUintptr(operand, opts, ptrSet, ptrMemo)
          : printExpr(operand, PREC.unary, opts, ptrSet, ptrMemo);
        return wrap(`${castPrefix}${inner}`, PREC.unary, p);
      };
      return [formatOp(n.left), formatOp(n.right)];
    }
    default:
      return null;
  }
}

function sanitizeCallableIdent(name, fallback = 'unknown_call') {
  const raw = String(name || '').trim();
  if (!raw) return fallback;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) return raw;
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:(?:->|\.)[A-Za-z_][A-Za-z0-9_]*)+$/.test(raw)) return raw;
  if (/^\(\s*(?:\*|\([A-Za-z_0-9\s*]+\s*\(\*\))/.test(raw)) return raw;
  const clean = raw
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^([0-9])/, '_$1');
  return clean || fallback;
}

const MAX_PRINT_DEPTH = 256;
let activePrintDepth = 0;
let activePrintNodes = null;

export function printExpression(n, parentPrec = 0, opts = {}) {
  if (!n || typeof n !== 'object') return 'unknown';
  const ptrSet = normalizePointerVarSet(opts?.pointerVarNames);
  const ptrMemo = new Map();
  const prevDepth = activePrintDepth;
  const prevNodes = activePrintNodes;
  activePrintDepth = 0;
  activePrintNodes = new Set();
  try {
    return printExpr(n, parentPrec, opts, ptrSet, ptrMemo);
  } finally {
    activePrintDepth = prevDepth;
    activePrintNodes = prevNodes;
  }
}

function printExpr(n, parentPrec, opts, ptrSet, ptrMemo) {
  if (!n || typeof n !== 'object') return 'unknown';
  if (activePrintDepth >= MAX_PRINT_DEPTH) return 'unknown';
  if (activePrintNodes && activePrintNodes.has(n)) return 'unknown';
  activePrintDepth += 1;
  if (activePrintNodes) activePrintNodes.add(n);
  try {
    return printExprBody(n, parentPrec, opts, ptrSet, ptrMemo);
  } finally {
    activePrintDepth -= 1;
    if (activePrintNodes) activePrintNodes.delete(n);
  }
}

function printExprBody(n, parentPrec, opts, ptrSet, ptrMemo) {
  switch (n.kind) {
    case 'const': return integerText(n.value, n.bits, n.signed);
    case 'float-const': return floatText(n.value, n.bits);
    case 'var': return n.name || 'value';
    case 'field': {
      const rawBase = printExpr(n.base, PREC.primary, opts, ptrSet, ptrMemo);
      const baseText = (/^\s*&/.test(rawBase) || PTR_CAST_VAR_RE.test(rawBase.trim())) ? `(${rawBase})` : rawBase;
      return `${baseText}->${n.name || `field_${BigInt(n.offset || 0).toString(16).toUpperCase()}`}`;
    }
    case 'index': {
      const idxText = printExpr(n.index, 0, opts, ptrSet, ptrMemo);
      const mustCast = opts.indexBaseIsPointer !== true;
      if (!mustCast) {
        const rawBase = printExpr(n.base, PREC.primary, opts, ptrSet, ptrMemo);
        const baseText = (/^\s*&/.test(rawBase) || PTR_CAST_VAR_RE.test(rawBase.trim())) ? `(${rawBase})` : rawBase;
        return `${baseText}[${idxText}]`;
      }
      const elemBits = [8, 16, 32, 64, 128].includes(Number(n.bits)) ? Number(n.bits) : 8;
      const elemType = (typeof n.elemType === 'string' && n.elemType)
        ? n.elemType
        : (n.isFloat
          ? (elemBits === 32 ? 'float' : 'double')
          : (elemBits === 128 ? (n.signed === true ? '__int128' : 'unsigned __int128') : `${n.signed === true ? 'int' : 'uint'}${elemBits}_t`));
      return `((${elemType} *)(uintptr_t)(${printExpr(n.base, 0, opts, ptrSet, ptrMemo)}))[${idxText}]`;
    }
    case 'load': return n.location?.text || n.location?.name || `memory_${String(n.location?.key || 'unknown').replace(/[^A-Za-z0-9_]/g, '_')}`;
    case 'call': return `${sanitizeCallableIdent(n.callee, 'unknown_call')}(${(n.args || []).map((a) => printExpr(a, 0, opts, ptrSet, ptrMemo)).join(', ')})`;
    case 'intrinsic': {
      if (n.name === 'madd' && n.args?.length === 3) {
        const rhsPrec = PREC.mul + (n.args[1]?.kind === 'binary' && NON_ASSOC_MUL_RHS_OPS.has(n.args[1].op) ? 1 : 0);
        const text = `${printExpr(n.args[0], PREC.mul, opts, ptrSet, ptrMemo)} * ${printExpr(n.args[1], rhsPrec, opts, ptrSet, ptrMemo)} + ${printExpr(n.args[2], PREC.add + 1, opts, ptrSet, ptrMemo)}`;
        return wrap(text, PREC.add, parentPrec);
      }
      if (n.name === 'msub' && n.args?.length === 3) {
        const rhsPrec = PREC.mul + (n.args[1]?.kind === 'binary' && NON_ASSOC_MUL_RHS_OPS.has(n.args[1].op) ? 1 : 0);
        const text = `${printExpr(n.args[2], PREC.sub, opts, ptrSet, ptrMemo)} - ${printExpr(n.args[0], PREC.mul, opts, ptrSet, ptrMemo)} * ${printExpr(n.args[1], rhsPrec, opts, ptrSet, ptrMemo)}`;
        return wrap(text, PREC.sub, parentPrec);
      }
      return `${sanitizeCallableIdent(n.name, 'unknown_intrinsic')}(${(n.args || []).map((a) => printExpr(a, 0, opts, ptrSet, ptrMemo)).join(', ')})`;
    }
    case 'unary': {
      const opLower = String(n.op || '').toLowerCase();
      const op = SIMPLE_UNARY_OPS[opLower];
      if (op) {
        const inner = ((opLower === 'not' || opLower === 'neg') && exprIsPointerTypedInternal(n.arg, ptrSet, ptrMemo))
          ? printPointerAsUintptr(n.arg, opts, ptrSet, ptrMemo)
          : printExpr(n.arg, PREC.unary, opts, ptrSet, ptrMemo);
        const exprText = op === '-' && inner.startsWith('-') ? `-(${inner})` : `${op}${inner}`;
        return wrap(exprText, PREC.unary, parentPrec);
      }
      if (opLower === 'is-zero' || opLower === 'is_zero') {
        const inner = parenthesizeBitwiseOperand(printExpr(n.arg, PREC.eq, opts, ptrSet, ptrMemo));
        return wrap(`${inner} == 0`, PREC.eq, parentPrec);
      }
      if (opLower === 'is-nonzero' || opLower === 'is_nonzero') {
        const inner = parenthesizeBitwiseOperand(printExpr(n.arg, PREC.ne, opts, ptrSet, ptrMemo));
        return wrap(`${inner} != 0`, PREC.ne, parentPrec);
      }
      if (opLower === 'fbitcast') {
        const dstBits = normalizedIntegerWidth(n.bits);
        const is32 = dstBits <= 32;
        const ft = is32 ? 'float' : 'double';
        const ut = is32 ? 'uint32_t' : 'uint64_t';
        const inner = printExpr(n.arg, 0, opts, ptrSet, ptrMemo);
        return `((union { ${ft} f; ${ut} u; }){ .f = (${ft})(${inner}) }.u)`;
      }
      if (opLower === 'trunc' || opLower === 'zext' || opLower === 'sext') {
        if (n.arg?.floating === true || n.arg?.float === true
          || n.arg?.kind === 'float-const' || n.arg?.kind === 'float'
          || n.arg?.type === 'float' || n.arg?.type === 'double') {
          return printExpr(n.arg, parentPrec, opts, ptrSet, ptrMemo);
        }
        const dstBits = normalizedIntegerWidth(n.bits);
        const isStdW = (w) => w === 8 || w === 16 || w === 32 || w === 64 || w === 128;
        const maskLitFor = (w) => {
          if (w > 64) return `(((unsigned __int128)1 << ${w}) - 1)`;
          const m = (1n << BigInt(w)) - 1n;
          return `0x${m.toString(16)}${w > 32 ? 'ULL' : 'U'}`;
        };
        const type = opLower === 'sext'
          ? exactSignedType(dstBits)
          : (opLower === 'trunc' && n.signed === true ? exactSignedType(dstBits) : exactUnsignedType(dstBits));
        const argText = exprIsPointerTypedInternal(n.arg, ptrSet, ptrMemo)
          ? printPointerAsUintptr(n.arg, opts, ptrSet, ptrMemo)
          : printExpr(n.arg, PREC.unary, opts, ptrSet, ptrMemo);
        if ((opLower === 'sext' || opLower === 'zext') && n.fromBits != null) {
          const fromBits = normalizedIntegerWidth(n.fromBits);
          if (fromBits < dstBits) {
            const wantSigned = opLower === 'sext';
            if (!isStdW(fromBits) && fromBits < 64) {
              const cBits = dstBits <= 32 ? 32 : 64;
              const uTy = cBits === 32 ? 'uint32_t' : 'uint64_t';
              const sTy = cBits === 32 ? 'int32_t' : 'int64_t';
              if (wantSigned) {
                const sh = cBits - fromBits;
                return wrap(`(${type})((${sTy})((${uTy})${argText} << ${sh}) >> ${sh})`, PREC.unary, parentPrec);
              }
              return wrap(`(${type})((${uTy})${argText} & ${maskLitFor(fromBits)})`, PREC.unary, parentPrec);
            }
            const alreadyNarrowed = n.arg?.kind === 'unary'
              && n.arg.op === 'trunc'
              && normalizedIntegerWidth(n.arg.bits) === fromBits
              && (wantSigned ? n.arg.signed === true : n.arg.signed !== true);
            if (!alreadyNarrowed) {
              const narrowType = wantSigned ? exactSignedType(fromBits) : exactUnsignedType(fromBits);
              return wrap(`(${type})(${narrowType})${argText}`, PREC.unary, parentPrec);
            }
          }
        }
        if (opLower === 'trunc' && !isStdW(dstBits) && dstBits < 128) {
          const uTy = exactUnsignedType(dstBits);
          if (n.signed === true) {
            const cBits = dstBits <= 32 ? 32 : (dstBits <= 64 ? 64 : 128);
            const uW = cBits === 32 ? 'uint32_t' : (cBits === 64 ? 'uint64_t' : 'unsigned __int128');
            const sW = cBits === 32 ? 'int32_t' : (cBits === 64 ? 'int64_t' : '__int128');
            const sh = cBits - dstBits;
            return wrap(`(${type})((${sW})((${uW})${argText} << ${sh}) >> ${sh})`, PREC.unary, parentPrec);
          }
          return wrap(`((${uTy})${argText} & ${maskLitFor(dstBits)})`, PREC.and, parentPrec);
        }
        return wrap(`(${type})${argText}`, PREC.unary, parentPrec);
      }
      const isFpUnary = FP_UNARY_OPS.has(opLower);
      const effectiveArg = (isFpUnary && n.arg?.kind === 'unary' && (n.arg.op === 'trunc' || n.arg.op === 'zext')) ? n.arg.arg : n.arg;
      const arg = printExpr(effectiveArg, 0, opts, ptrSet, ptrMemo);
      const is32 = Number(n.bits) === 32;
      const srcBits = effectiveArg?.bits ?? (/^s\d+$/i.test(String(effectiveArg?.name || '')) ? 32 : 64);
      const srcIsFloat = Number(srcBits) === 32;
      const dstIsFloat = n.bits != null ? is32 : srcIsFloat;
      const sintType = is32 ? 'int32_t' : 'int64_t';
      const uintType = is32 ? 'uint32_t' : 'uint64_t';
      if (opLower === 'fabs') return `${dstIsFloat ? 'fabsf' : 'fabs'}(${arg})`;
      if (opLower === 'abs') return `${Number(n.bits || 32) > 32 ? 'llabs' : 'abs'}(${arg})`;
      if (opLower === 'fsqrt' || opLower === 'sqrt') return `${dstIsFloat ? 'sqrtf' : 'sqrt'}(${arg})`;
      if (opLower === 'frinta' || opLower === 'frintn') return `${dstIsFloat ? 'roundf' : 'round'}(${arg})`;
      if (opLower === 'frintm') return `${dstIsFloat ? 'floorf' : 'floor'}(${arg})`;
      if (opLower === 'frintp') return `${dstIsFloat ? 'ceilf' : 'ceil'}(${arg})`;
      if (opLower === 'frintz') return `${dstIsFloat ? 'truncf' : 'trunc'}(${arg})`;
      if (opLower === 'fcvtzs' || opLower === 'f2i') return `((${sintType})(double)(${arg}))`;
      if (opLower === 'fcvtzu' || opLower === 'f2u') return `((${uintType})(double)(${arg}))`;
      if (opLower === 'fcvtps') return `((${sintType})${srcIsFloat ? 'ceilf' : 'ceil'}(${arg}))`;
      if (opLower === 'fcvtms') return `((${sintType})${srcIsFloat ? 'floorf' : 'floor'}(${arg}))`;
      if (opLower === 'fcvtas' || opLower === 'fcvtns') return `((${sintType})${srcIsFloat ? 'roundf' : 'round'}(${arg}))`;
      if (opLower === 'fcvtpu') return `((${uintType})${srcIsFloat ? 'ceilf' : 'ceil'}(${arg}))`;
      if (opLower === 'fcvtmu') return `((${uintType})${srcIsFloat ? 'floorf' : 'floor'}(${arg}))`;
      if (opLower === 'fcvtau' || opLower === 'fcvtnu') return `((${uintType})${srcIsFloat ? 'roundf' : 'round'}(${arg}))`;
      const intSrcBits = Number(n.fromBits ?? n.arg?.bits ?? 64);
      if (opLower === 'scvtf' || opLower === 'i2f') return `((${is32 ? 'float' : 'double'})(${intSrcBits === 32 ? 'int32_t' : 'int64_t'})(${arg}))`;
      if (opLower === 'ucvtf' || opLower === 'u2f') return `((${is32 ? 'float' : 'double'})(${intSrcBits === 32 ? 'uint32_t' : 'uint64_t'})(${arg}))`;
      if (opLower === 'fcvt') return `((${is32 ? 'float' : 'double'})(${arg}))`;
      return `${sanitizeCallableIdent(n.op, 'unknown_unary')}(${arg})`;
    }
    case 'compare': {
      const p = PREC[n.op] || 8;
      const [left, right] = compareOperands(n, p, opts, ptrSet, ptrMemo);
      return wrap(`${left} ${OP_TEXT[n.op] || n.op} ${right}`, p, parentPrec);
    }
    case 'binary': {
      if (n.op === 'ror') {
        const left = exprIsPointerTypedInternal(n.left, ptrSet, ptrMemo)
          ? printPointerAsUintptr(n.left, opts, ptrSet, ptrMemo)
          : printExpr(n.left, 0, opts, ptrSet, ptrMemo);
        const right = exprIsPointerTypedInternal(n.right, ptrSet, ptrMemo)
          ? printPointerAsUintptr(n.right, opts, ptrSet, ptrMemo)
          : printExpr(n.right, 0, opts, ptrSet, ptrMemo);
        return `ror(${left}, ${right})`;
      }
      const guarded = guardedDivision(n, opts, parentPrec, ptrSet, ptrMemo);
      if (guarded) return guarded;
      const exact = moduloArithmeticExpression(n, opts, parentPrec, ptrSet, ptrMemo);
      if (exact) return exact;
      const p = PREC[n.op] || 11;
      const semanticOperands = signedBinaryOperands(n, p, opts, ptrSet, ptrMemo);
      let castLeft = false;
      let castRight = false;
      if (!semanticOperands && (INTEGER_ONLY_BINARY_OPS.has(n.op) || n.op === 'add' || n.op === 'sub')) {
        const leftIsPtr = exprIsPointerTypedInternal(n.left, ptrSet, ptrMemo);
        const rightIsPtr = exprIsPointerTypedInternal(n.right, ptrSet, ptrMemo);
        const isIntOnly = INTEGER_ONLY_BINARY_OPS.has(n.op);
        castLeft = (isIntOnly && leftIsPtr) || ((n.op === 'add' || n.op === 'sub') && leftIsPtr && rightIsPtr);
        castRight = (isIntOnly && rightIsPtr)
          || (n.op === 'sub' && rightIsPtr)
          || (n.op === 'add' && leftIsPtr && rightIsPtr);
      }
      const isFpBin = FP_BIN_OPS.has(n.op);
      const effLeft = (isFpBin && n.left?.kind === 'unary' && (n.left.op === 'trunc' || n.left.op === 'zext')) ? n.left.arg : n.left;
      const effRight = (isFpBin && n.right?.kind === 'unary' && (n.right.op === 'trunc' || n.right.op === 'zext')) ? n.right.arg : n.right;
      const left = semanticOperands?.[0] ?? (castLeft ? printPointerAsUintptr(effLeft, opts, ptrSet, ptrMemo) : printExpr(effLeft, p, opts, ptrSet, ptrMemo));
      const needsRightParens = RIGHT_ASSOC_PREC_OPS.has(n.op)
        || ((n.op === 'mul' || n.op === 'fmul') && effRight?.kind === 'binary' && NON_ASSOC_MUL_RHS_OPS.has(effRight.op));
      const right = semanticOperands?.[1] ?? (castRight
        ? printPointerAsUintptr(effRight, opts, ptrSet, ptrMemo)
        : printExpr(effRight, p + (needsRightParens ? 1 : 0), opts, ptrSet, ptrMemo));
      return wrap(`${left} ${OP_TEXT[n.op] || n.op} ${right}`, p, parentPrec);
    }
    case 'cast': {
      const typeStr = typeof n.type === 'string' && n.type.trim() ? n.type.trim() : null;
      const inner = printExpr(n.arg ?? n.value ?? n.expr, PREC.unary, opts, ptrSet, ptrMemo);
      if (!typeStr) return inner;
      return wrap(`(${typeStr})${inner}`, PREC.unary, parentPrec);
    }
    case 'select': {
      const text = `${printExpr(n.condition, PREC.select + 1, opts, ptrSet, ptrMemo)} ? ${printExpr(n.whenTrue, PREC.select, opts, ptrSet, ptrMemo)} : ${printExpr(n.whenFalse, PREC.select, opts, ptrSet, ptrMemo)}`;
      return wrap(text, PREC.select, parentPrec);
    }
    default: return n.name || 'unknown';
  }
}

function scanCLine(text, separator, blockComment) {
  const indexes = [];
  let quote = null;
  let escaped = false;
  let firstToken = -1;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote != null) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') break;
    if (firstToken < 0 && /\S/.test(char)) firstToken = index;
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (separator && text.startsWith(separator, index)) {
      indexes.push(index);
      index += separator.length - 1;
    }
  }
  return { indexes, blockComment, firstToken };
}

function beginsDirective(text, offset = 0) {
  return text[offset] === '#' || text.startsWith('%:', offset);
}

function splitLong(text, width, indent, startsInComment) {
  if (beginsDirective(text.trimStart())) return [text];
  if (text.length + indent.length <= width) return [text];
  const candidates = [' && ', ' || ', ', ', ' + ', ' - '];
  for (const sep of candidates) {
    const { indexes } = scanCLine(text, sep, startsInComment);
    if (indexes.length === 0) continue;
    const out = [];
    let start = 0;
    for (const index of indexes) {
      out.push(`${start === 0 ? '' : '    '}${text.slice(start, index)}${sep.trimEnd()}`);
      start = index + sep.length;
    }
    out.push(`${start === 0 ? '' : '    '}${text.slice(start)}`);
    return out;
  }
  return [text];
}

export function printProgram(cAst, opts = {}) {
  const width = Math.max(48, Number(opts.columnWidth || 88));
  const lines = [];
  const mapping = [];
  let continued = false;
  let blockComment = false;
  const splicedParts = [];
  for (const n of cAst?.body || []) {
    const indent = '    '.repeat(Math.max(0, n.indent || 0));
    const rawLines = String(n.text ?? '').split(/\r\n?|\n/);
    const start = lines.length;
    for (const rawLine of rawLines) {
      // A backslash-newline is spliced before C tokenization. Splitting a
      // continuation can end a directive; reindenting can change a literal.
      const joinsNext = rawLine.endsWith('\\');
      if (continued || joinsNext) {
        lines.push(continued ? rawLine : indent + rawLine);
        if (joinsNext) {
          splicedParts.push(rawLine.slice(0, -1));
        } else {
          // Track comments after splicing, including markers split across
          // physical lines and marker-like text inside continued strings.
          splicedParts.push(rawLine);
          blockComment = scanCLine(splicedParts.join(''), null, blockComment).blockComment;
          splicedParts.length = 0;
        }
      } else {
        const startsInComment = blockComment;
        const lex = blockComment || rawLine.includes('/*') ? scanCLine(rawLine, null, blockComment) : null;
        blockComment = lex?.blockComment ?? false;
        // Comments count as whitespace before the first preprocessing token.
        const directive = lex && lex.firstToken >= 0 && beginsDirective(rawLine, lex.firstToken);
        const chunks = directive ? [rawLine] : splitLong(rawLine, width, indent, startsInComment);
        for (const chunk of chunks) lines.push(indent + chunk);
      }
      continued = joinsNext;
    }
    mapping.push({ outputStartLine: start + 1, outputEndLine: lines.length, source: n.source, kind: n.kind });
  }
  return { text: lines.join('\n'), lines, mapping };
}

export function expressionReadability(n) {
  const text = printExpression(n);
  return { characters: text.length, effect: effectOf(n), casts: (text.match(/\([ui]nt\d+_t\)/g) || []).length, temporaries: (text.match(/\b(?:v|tmp)\d+\b/g) || []).length };
}
