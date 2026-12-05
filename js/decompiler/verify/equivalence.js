import { evalBinary, evalUnary, u } from '../truth/integer.js';

const MAX_EVAL_DEPTH = 128;
const MAX_BIT_EXTRACT_SHIFT = 4096n;

function validBits(bits, fallback = null) {
  if (bits == null) return fallback;
  const b = Number(bits);
  return Number.isInteger(b) && b > 0 && b <= 256 ? b : null;
}

function safeBigInt(val) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return Number.isFinite(val) && Number.isInteger(val) ? BigInt(val) : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

export function evaluateExpression(n, env = {}, memory = {}, depth = 0, memo = new Map()) {
  if (!n || typeof n !== 'object' || depth > MAX_EVAL_DEPTH) return null;
  if (memo.has(n)) return memo.get(n);
  memo.set(n, null);
  let result = null;
  switch (n.kind) {
    case 'const': {
      const bits = validBits(n.bits, 64);
      const val = safeBigInt(n.value);
      result = (bits == null || val == null) ? null : u(val, bits);
      break;
    }
    case 'var': {
      const bits = validBits(n.bits, 64);
      const rawVal = env && Object.hasOwn(env, n.name)
        ? env[n.name]
        : (typeof n.address === 'bigint' || typeof n.address === 'number' ? n.address : null);
      const val = safeBigInt(rawVal);
      result = (bits == null || val == null) ? null : u(val, bits);
      break;
    }
    case 'unary': {
      const bits = validBits(n.bits, 64);
      const argBits = validBits(n.arg?.bits ?? n.bits, 64);
      if (bits == null || argBits == null) { result = null; break; }
      const a = evaluateExpression(n.arg, env, memory, depth + 1, memo);
      result = a == null ? null : evalUnary(n.op, a, bits, argBits);
      break;
    }
    case 'binary': {
      const bits = validBits(n.bits, 64);
      if (bits == null) { result = null; break; }
      const a = evaluateExpression(n.left, env, memory, depth + 1, memo);
      const b = evaluateExpression(n.right, env, memory, depth + 1, memo);
      result = (a == null || b == null) ? null : evalBinary(n.op, a, b, bits, n.signed);
      break;
    }
    case 'compare': {
      const lBits = validBits(n.left?.bits, 64);
      const rBits = validBits(n.right?.bits, 64);
      if (lBits == null || rBits == null) { result = null; break; }
      const a = evaluateExpression(n.left, env, memory, depth + 1, memo);
      const b = evaluateExpression(n.right, env, memory, depth + 1, memo);
      if (a == null || b == null) { result = null; break; }
      const cmpBits = Math.max(lBits, rBits);
      const la = (lBits < cmpBits && n.compareSigned) ? u(BigInt.asIntN(lBits, a), cmpBits) : u(a, cmpBits);
      const rb = (rBits < cmpBits && n.compareSigned) ? u(BigInt.asIntN(rBits, b), cmpBits) : u(b, cmpBits);
      result = evalBinary(n.op, la, rb, cmpBits, n.compareSigned);
      break;
    }
    case 'select': {
      const q = evaluateExpression(n.condition, env, memory, depth + 1, memo);
      result = q == null ? null : evaluateExpression(q === 0n ? n.whenFalse : n.whenTrue, env, memory, depth + 1, memo);
      break;
    }
    case 'intrinsic': {
      if (n.args != null && !Array.isArray(n.args)) { result = null; break; }
      const args = (n.args || []).map((a) => evaluateExpression(a, env, memory, depth + 1, memo));
      if (args.some((a) => a == null)) { result = null; break; }
      const bits = validBits(n.bits, 64);
      if (bits == null) { result = null; break; }
      if (n.name === 'min' && args.length >= 2) {
        const a = u(args[0], bits), b = u(args[1], bits);
        result = n.signed === false ? (a < b ? a : b) : (BigInt.asIntN(bits, a) < BigInt.asIntN(bits, b) ? a : b);
      } else if (n.name === 'max' && args.length >= 2) {
        const a = u(args[0], bits), b = u(args[1], bits);
        result = n.signed === false ? (a > b ? a : b) : (BigInt.asIntN(bits, a) > BigInt.asIntN(bits, b) ? a : b);
      } else if (n.name === 'abs' && args.length >= 1) {
        result = evalUnary('abs', args[0], bits);
      } else if (n.name === 'bit_extract' && args.length >= 3) {
        if (args[1] < 0n || args[1] > MAX_BIT_EXTRACT_SHIFT || args[2] < 0n || args[2] > MAX_BIT_EXTRACT_SHIFT) { result = null; break; }
        const lsb = args[1], width = Number(args[2]);
        if (width === 0) result = 0n;
        else if (width > 128) result = null;
        else result = u(u(args[0] >> lsb, width), bits);
      } else if (n.name === 'madd' && args.length >= 3) {
        result = u(args[0] * args[1] + args[2], bits);
      } else if (n.name === 'msub' && args.length >= 3) {
        result = u(args[2] - args[0] * args[1], bits);
      }
      break;
    }
    case 'load': {
      const key = n.location?.key || n.location?.name;
      const raw = (memory && key != null && Object.hasOwn(memory, key)) ? (memory[key] ?? null) : null;
      const val = safeBigInt(raw);
      if (val == null) { result = null; break; }
      if (n.bits != null) {
        const bits = validBits(n.bits);
        result = bits == null ? null : u(val, bits);
      } else {
        result = val;
      }
      break;
    }
    default: result = null; break;
  }
  memo.set(n, result);
  return result;
}

export function verifyRewrite(original, rewritten, opts = {}) {
  const origBits = original?.bits != null ? validBits(original.bits) : null;
  const rewBits = rewritten?.bits != null ? validBits(rewritten.bits) : null;
  if (original?.bits != null && origBits == null) return { equivalent: null, checked: 0, skipped: 1, reason: 'invalid-bits' };
  if (rewritten?.bits != null && rewBits == null) return { equivalent: null, checked: 0, skipped: 1, reason: 'invalid-bits' };
  if (origBits != null && rewBits != null && origBits !== rewBits) {
    return { equivalent: false, checked: 0, reason: 'result-width-mismatch', counterexample: { originalBits: origBits, rewrittenBits: rewBits } };
  }
  const widths = opts.widths || [8, 16, 32, 64];
  const seeds = opts.samples || [0n, 1n, -1n, 2n, 7n, 0x7fn, 0x80n, 0xffn, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0x7fffffffffffffffn, 0xffffffffffffffffn];
  const variables = [...collectVariables(original), ...collectVariables(rewritten)];
  const names = [...new Set(variables)];
  let checked = 0;
  let skipped = 0;
  const checkEnv = (bits, env) => {
    const a = evaluateExpression(original, env), b = evaluateExpression(rewritten, env);
    if (a == null || b == null) { skipped++; return null; }
    checked++;
    if (u(a, origBits || bits) !== u(b, rewBits || bits)) return { equivalent: false, checked, counterexample: { bits, env, original: a, rewritten: b } };
    return null;
  };
  const coreSeeds = seeds.slice(0, Math.min(4, seeds.length));
  for (const bits of widths) {
    for (let i = 0; i < seeds.length; i++) {
      const env = Object.create(null);
      for (let j = 0; j < names.length; j++) env[names[j]] = u(seeds[(i + j) % seeds.length], bits);
      const fail = checkEnv(bits, env);
      if (fail) return fail;
    }
    if (names.length >= 2) {
      // Pairwise Cartesian coverage of core boundary seeds to avoid stride blindspots (e.g. x=1, y=0)
      for (let a = 0; a < coreSeeds.length; a++) {
        for (let b = 0; b < coreSeeds.length; b++) {
          const pairEnv = Object.create(null);
          const va = u(coreSeeds[a], bits);
          const vb = u(coreSeeds[b], bits);
          for (let j = 0; j < names.length; j++) pairEnv[names[j]] = (j % 2 === 0) ? va : vb;
          const fail = checkEnv(bits, pairEnv);
          if (fail) return fail;
        }
      }
    }
  }
  if (checked === 0) return { equivalent: null, checked, skipped, reason: 'no-evaluable-samples' };
  if (skipped > 0) return { equivalent: null, checked, skipped, reason: 'incomplete-evaluator-coverage' };
  return { equivalent: true, checked };
}

export function collectVariables(n, out = new Set(), seen = new WeakSet(), depth = 0) {
  if (!n || typeof n !== 'object' || depth > MAX_EVAL_DEPTH || seen.has(n)) return out;
  seen.add(n);
  if (n.kind === 'var') out.add(n.name);
  if (n.arg) collectVariables(n.arg, out, seen, depth + 1);
  if (n.left) collectVariables(n.left, out, seen, depth + 1);
  if (n.right) collectVariables(n.right, out, seen, depth + 1);
  if (n.condition) collectVariables(n.condition, out, seen, depth + 1);
  if (n.whenTrue) collectVariables(n.whenTrue, out, seen, depth + 1);
  if (n.whenFalse) collectVariables(n.whenFalse, out, seen, depth + 1);
  if (Array.isArray(n.args)) for (const a of n.args) collectVariables(a, out, seen, depth + 1);
  if (n.base) collectVariables(n.base, out, seen, depth + 1);
  if (n.index) collectVariables(n.index, out, seen, depth + 1);
  return out;
}

function deepStrictValueEqual(a, b, seen = new WeakMap()) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const prev = seen.get(a);
  if (prev !== undefined) return prev === b;
  seen.set(a, b);
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepStrictValueEqual(a[i], b[i], seen)) return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(a)) {
    if (!ArrayBuffer.isView(b) || a.byteLength !== b.byteLength) return false;
    const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
    return true;
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !deepStrictValueEqual(v, b.get(k), seen)) return false;
    }
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!Object.hasOwn(b, k) || !deepStrictValueEqual(a[k], b[k], seen)) return false;
  }
  return true;
}

export async function verifyWithFunctionSandbox(adapter, original, rewritten, cases = []) {
  if (!adapter || typeof adapter.execute !== 'function') return { available: false, reason: 'sandbox adapter unavailable' };
  const mismatches = [];
  for (const c of cases) {
    const a = await adapter.execute(original, c);
    const b = await adapter.execute(rewritten, c);
    if (!deepStrictValueEqual(a, b)) mismatches.push({ input: c, original: a, rewritten: b });
  }
  if (cases.length === 0) return { available: true, equivalent: null, checked: 0, mismatches, reason: 'no-cases' };
  return { available: true, equivalent: mismatches.length === 0, checked: cases.length, mismatches: mismatches.slice(0, 8) };
}
