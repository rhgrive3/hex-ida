// JS-parity Bounded Concrete ARM64 Micro-Emulator (`MiniArm64Emu`, §19.3).
// Matches cpp/src/analysis/mini_arm64_emu.cpp flag/shift/SP semantics + WASM bridge & telemetry.
// INV-005: Lives under js/targets/architecture/arm64/, ZERO imports from js/targets/abi/.

import { getHexEngineExports } from '../../../core/hex-engine-wasm.js';
import { recordWasmCall, recordFallback } from '../../../core/wasm-telemetry.js';
import { isRetiredEngine, recordBridgeFailure } from '../../../core/wasm-scratch.js';

export const HEX_EMU_PAGE_SIZE = 4096;
export const HEX_EMU_PAGE_MASK = 0xfffn;
export const HEX_EMU_MAX_STUB_LEN = 4096;
export const HEX_EMU_RET_SENTINEL = 0xdeadbeef00000000n;
// Matches C++ HEX_ARM64_EMU_STACK_TOP - 0x40 (0x00007FFF00010000 - 0x40 = 0x7FFF0000FFC0)
export const HEX_EMU_DEFAULT_SP = 0x7fff0000ffc0n;

// ABI state sizes matching cpp/include/hex_deobf.hpp HexArm64EmuState (v1) and HexArm64EmuStateV2 (v2)
export const EMU_STATE_V1_SIZE = 0x1138;
export const EMU_STATE_V2_SIZE = 0x1350;

export const HEX_EMU_FPCR = Object.freeze({
  FZ16: 1 << 19,
  RMODE_SHIFT: 22,
  RMODE_MASK: 3 << 22,
  FZ: 1 << 24,
  DN: 1 << 25,
  AHP: 1 << 26,
});

export const HEX_EMU_FPSR = Object.freeze({
  IOC: 1 << 0,
  DZC: 1 << 1,
  OFC: 1 << 2,
  UFC: 1 << 3,
  IXC: 1 << 4,
  IDC: 1 << 7,
});

export const HEX_EMU_PROT = Object.freeze({
  R: 1 << 0,
  W: 1 << 1,
  X: 1 << 2,
  BSS: 1 << 3,
});

export const HEX_EMU_STUB_KIND = Object.freeze({
  MEMCPY: 1,
  MEMSET: 2,
  MEMMOVE: 3,
  STRLEN: 4,
});

export const HEX_EMU_STOP_REASON = Object.freeze({
  RETURN_OK: 0,
  STEP_LIMIT: 1,
  PAGE_LIMIT: 2,
  EXT_CALL: 3,
  SYSCALL_SYS: 4,
  UNINIT_READ: 5,
  UNSUPPORTED_INSN: 6,
  CALL_DEPTH: 7,
});

export const HEX_EMU_SPAN_KIND = Object.freeze({
  EMU_STR: 4,
  EMU_TABLE: 5,
  EMU_RAW: 6,
});

export const HEX_EMU_PROFILES = Object.freeze({
  mobile: { maxSteps: 4096, maxCowPages: 64, maxCallDepth: 4 },
  desktop: { maxSteps: 32768, maxCowPages: 512, maxCallDepth: 4 },
});

const MASK64 = 0xffffffffffffffffn;
const MASK32 = 0xffffffffn;

function signExtend(val, bits) {
  const shift = 32 - bits;
  return (val << shift) >> shift;
}

function signExtendBig(val, bits) {
  return BigInt.asIntN(bits, BigInt(val));
}

function decodeBitmaskImmArm64(is64, nBit, immr, imms) {
  if (!is64 && nBit !== 0) return null;
  let len = 0;
  const combined = ((nBit & 1) << 6) | (~imms & 0x3f);
  for (let bit = 6; bit >= 1; bit--) {
    if (((combined >>> bit) & 1) !== 0) {
      len = bit;
      break;
    }
  }
  if (len < 1) return null;
  const esize = 1 << len;
  const levels = esize - 1;
  const S = imms & levels;
  const R = immr & levels;
  if (S === levels) return null;
  const welem = (1n << BigInt(S + 1)) - 1n;
  let rotated = welem;
  if (R !== 0) {
    const mask = esize === 64 ? MASK64 : ((1n << BigInt(esize)) - 1n);
    rotated = ((welem >> BigInt(R)) | (welem << BigInt(esize - R))) & mask;
  }
  let replicated = 0n;
  for (let pos = 0; pos < 64; pos += esize) {
    replicated |= (rotated << BigInt(pos));
  }
  return is64 ? (replicated & MASK64) : (replicated & MASK32);
}

/**
 * Exact C++ `shift_reg(v, shift_type, amount, is64)` parity:
 *   0=LSL, 1=LSR, 2=ASR, 3=ROR
 */
export function shiftRegArm64(val, shiftType, amount, is64) {
  const bits = is64 ? 64 : 32;
  const mask = is64 ? MASK64 : MASK32;
  const v = BigInt(val) & mask;
  const amt = Number(amount) & 0x3f;
  if (amt === 0) return v;
  if (amt >= bits) {
    if (shiftType === 2) {
      const signBit = is64 ? (1n << 63n) : (1n << 31n);
      return (v & signBit) !== 0n ? mask : 0n;
    }
    return 0n;
  }
  const bAmt = BigInt(amt);
  switch (shiftType) {
    case 0: // LSL
      return (v << bAmt) & mask;
    case 1: // LSR
      return v >> bAmt;
    case 2: { // ASR
      const signBit = is64 ? (1n << 63n) : (1n << 31n);
      if ((v & signBit) === 0n) return v >> bAmt;
      const fill = ((1n << bAmt) - 1n) << BigInt(bits - amt);
      return ((v >> bAmt) | fill) & mask;
    }
    case 3: // ROR
      return ((v >> bAmt) | (v << BigInt(bits - amt))) & mask;
    default:
      return v;
  }
}

/**
 * Exact C++ `compute_add_flags(a, b, res, is64)` parity (including signed overflow V).
 */
export function computeAddFlagsArm64(a, b, res, is64) {
  const mask = is64 ? MASK64 : MASK32;
  const signBit = is64 ? (1n << 63n) : (1n << 31n);
  const av = BigInt(a) & mask;
  const bv = BigInt(b) & mask;
  const rv = BigInt(res) & mask;
  return {
    N: (rv & signBit) !== 0n ? 1 : 0,
    Z: rv === 0n ? 1 : 0,
    C: rv < av ? 1 : 0,
    V: (((~(av ^ bv)) & (av ^ rv) & signBit) !== 0n) ? 1 : 0,
  };
}

/**
 * Exact C++ `compute_sub_flags(a, b, res, is64)` parity (including signed overflow V).
 */
export function computeSubFlagsArm64(a, b, res, is64) {
  const mask = is64 ? MASK64 : MASK32;
  const signBit = is64 ? (1n << 63n) : (1n << 31n);
  const av = BigInt(a) & mask;
  const bv = BigInt(b) & mask;
  const rv = BigInt(res) & mask;
  return {
    N: (rv & signBit) !== 0n ? 1 : 0,
    Z: rv === 0n ? 1 : 0,
    C: av >= bv ? 1 : 0, // ARM64: C=1 means NOT borrow
    V: (((av ^ bv) & (av ^ rv) & signBit) !== 0n) ? 1 : 0,
  };
}

function isPrintableAscii(byte) {
  return (byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function evalCond(cond, flags) {
  const { N, Z, C, V } = flags;
  switch (cond & 0xf) {
    case 0x0: return Z === 1;
    case 0x1: return Z === 0;
    case 0x2: return C === 1;
    case 0x3: return C === 0;
    case 0x4: return N === 1;
    case 0x5: return N === 0;
    case 0x6: return V === 1;
    case 0x7: return V === 0;
    case 0x8: return C === 1 && Z === 0;
    case 0x9: return C === 0 || Z === 1;
    case 0xa: return N === V;
    case 0xb: return N !== V;
    case 0xc: return Z === 0 && N === V;
    case 0xd: return Z === 1 || N !== V;
    case 0xe: return true;
    case 0xf: return true;
    default: return false;
  }
}

// ============================================================================
// Bit-exact IEEE-754 binary16 / binary32 / binary64 Softfloat (BigInt + DataView)
// Zero reliance on host float arithmetic, Math.fround, or non-deterministic NaNs.
// ============================================================================

const FP_FMT = Object.freeze({
  H: Object.freeze({
    bits: 16,
    expBits: 5,
    fracBits: 10,
    bias: 15,
    maxExp: 31,
    signShift: 15n,
    expMask: 0x1fn,
    fracMask: 0x3ffn,
    quietBit: 0x200n,
    defaultNan: 0x7e00n,
    posInf: 0x7c00n,
    fullMask: 0xffffn,
    isF16: true,
  }),
  S: Object.freeze({
    bits: 32,
    expBits: 8,
    fracBits: 23,
    bias: 127,
    maxExp: 255,
    signShift: 31n,
    expMask: 0xffn,
    fracMask: 0x7fffffn,
    quietBit: 0x400000n,
    defaultNan: 0x7fc00000n,
    posInf: 0x7f800000n,
    fullMask: 0xffffffffn,
    isF16: false,
  }),
  D: Object.freeze({
    bits: 64,
    expBits: 11,
    fracBits: 52,
    bias: 1023,
    maxExp: 2047,
    signShift: 63n,
    expMask: 0x7ffn,
    fracMask: 0xfffffffffffffn,
    quietBit: 0x8000000000000n,
    defaultNan: 0x7ff8000000000000n,
    posInf: 0x7ff0000000000000n,
    fullMask: 0xffffffffffffffffn,
    isF16: false,
  }),
});

function fpFmtFromType(ftype) {
  if (ftype === 0) return FP_FMT.S;
  if (ftype === 1) return FP_FMT.D;
  if (ftype === 3) return FP_FMT.H;
  return null;
}

function bigBitLength(n) {
  return n === 0n ? 0 : n.toString(2).length;
}

function bigIntSqrt(n) {
  if (n < 0n) throw new RangeError('bigIntSqrt negative');
  if (n < 2n) return n;
  const bits = bigBitLength(n);
  let x = 1n << BigInt((bits + 1) >> 1);
  while (true) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

function fpIsFz(fpcr, fmt) {
  return fmt.isF16 ? Boolean((fpcr >>> 19) & 1) : Boolean((fpcr >>> 24) & 1);
}

function fpIsDn(fpcr) {
  return Boolean((fpcr >>> 25) & 1);
}

function fpRmode(fpcr) {
  return (fpcr >>> 22) & 3;
}

function fpPackZero(sign, fmt) {
  return sign ? (1n << fmt.signShift) : 0n;
}

function fpPackInf(sign, fmt) {
  return (sign ? (1n << BigInt(fmt.signShift)) : 0n) | fmt.posInf;
}

function fpPackMaxFinite(sign, fmt) {
  return (sign ? (1n << fmt.signShift) : 0n)
    | (BigInt(fmt.maxExp - 1) << BigInt(fmt.fracBits))
    | fmt.fracMask;
}

function fpUnpackRaw(rawBits, fmt) {
  const bits = BigInt(rawBits) & fmt.fullMask;
  const sign = Number((bits >> fmt.signShift) & 1n);
  const exp = Number((bits >> BigInt(fmt.fracBits)) & fmt.expMask);
  const frac = bits & fmt.fracMask;
  const isMaxExp = exp === fmt.maxExp;
  const isNan = isMaxExp && frac !== 0n;
  const isSnan = isNan && ((frac & fmt.quietBit) === 0n);
  const isQnan = isNan && ((frac & fmt.quietBit) !== 0n);
  const isInf = isMaxExp && frac === 0n;
  const isZero = exp === 0 && frac === 0n;
  const isSubnormal = exp === 0 && frac !== 0n;
  let sig = 0n;
  let exp2 = 0;
  if (!isMaxExp && !isZero) {
    if (isSubnormal) {
      sig = frac;
      exp2 = 1 - fmt.bias - fmt.fracBits;
    } else {
      sig = (1n << BigInt(fmt.fracBits)) | frac;
      exp2 = exp - fmt.bias - fmt.fracBits;
    }
  }
  return { bits, sign, exp, frac, isNan, isSnan, isQnan, isInf, isZero, isSubnormal, sig, exp2 };
}

function fpFlushInput(u, fmt, fpcr, exc) {
  if (u.isSubnormal && fpIsFz(fpcr, fmt)) {
    exc.flags |= HEX_EMU_FPSR.IDC;
    return {
      bits: fpPackZero(u.sign, fmt),
      sign: u.sign,
      exp: 0,
      frac: 0n,
      isNan: false,
      isSnan: false,
      isQnan: false,
      isInf: false,
      isZero: true,
      isSubnormal: false,
      sig: 0n,
      exp2: 0,
    };
  }
  return u;
}

function fpQuietNan(u, fmt, fpcr) {
  if (fpIsDn(fpcr)) return fmt.defaultNan;
  return u.bits | fmt.quietBit;
}

// ARMv8 FPProcessNaNs: check SNaNs in operand order first, then QNaNs in operand order.
function fpProcessNaNs(ops, fmt, fpcr, exc) {
  for (const op of ops) {
    if (op.isSnan) {
      exc.flags |= HEX_EMU_FPSR.IOC;
      return fpQuietNan(op, fmt, fpcr);
    }
  }
  for (const op of ops) {
    if (op.isQnan) {
      return fpIsDn(fpcr) ? fmt.defaultNan : op.bits;
    }
  }
  return null;
}

function fpShouldRoundUp(sign, mantLsb, rem, half, rmode) {
  if (rem === 0n) return false;
  switch (rmode) {
    case 0: // RN: ties to even
      return rem > half || (rem === half && mantLsb === 1n);
    case 1: // RP: +Inf
      return sign === 0;
    case 2: // RM: -Inf
      return sign === 1;
    case 3: // RZ: toward zero
    default:
      return false;
  }
}

// Exact rounding & packing of (-1)^sign * sig * 2^exp2 (sig > 0n) into fmt
function fpRoundPack(sign, sig, exp2, fmt, fpcr, exc) {
  const rmode = fpRmode(fpcr);
  const fz = fpIsFz(fpcr, fmt);
  const bitLen = bigBitLength(sig);
  let unbiasedExp = exp2 + bitLen - 1;
  const minNormalExp = 1 - fmt.bias;

  if (unbiasedExp < minNormalExp) {
    // Tiny before rounding
    if (fz) {
      exc.flags |= HEX_EMU_FPSR.UFC;
      return fpPackZero(sign, fmt);
    }
    const expSub = minNormalExp - fmt.fracBits;
    const shift = expSub - exp2;
    let mant = 0n;
    let inexact = false;
    if (shift <= 0) {
      mant = sig << BigInt(-shift);
      inexact = false;
    } else if (shift > bitLen + 1) {
      mant = 0n;
      inexact = true;
      if ((rmode === 1 && sign === 0) || (rmode === 2 && sign === 1)) {
        mant = 1n;
      }
    } else {
      const bShift = BigInt(shift);
      mant = sig >> bShift;
      const mask = (1n << bShift) - 1n;
      const rem = sig & mask;
      const half = 1n << BigInt(shift - 1);
      inexact = rem !== 0n;
      if (fpShouldRoundUp(sign, mant & 1n, rem, half, rmode)) {
        mant += 1n;
      }
    }
    if (inexact) {
      exc.flags |= HEX_EMU_FPSR.UFC | HEX_EMU_FPSR.IXC;
    }
    if (mant === (1n << BigInt(fmt.fracBits))) {
      // Rounded up to smallest normal
      return (sign ? (1n << fmt.signShift) : 0n) | (1n << BigInt(fmt.fracBits));
    }
    return (sign ? (1n << fmt.signShift) : 0n) | (mant & fmt.fracMask);
  }

  // Normal range before rounding
  const shift = bitLen - 1 - fmt.fracBits;
  let mant;
  let inexact = false;
  if (shift <= 0) {
    mant = sig << BigInt(-shift);
  } else {
    const bShift = BigInt(shift);
    mant = sig >> bShift;
    const mask = (1n << bShift) - 1n;
    const rem = sig & mask;
    const half = 1n << BigInt(shift - 1);
    inexact = rem !== 0n;
    if (fpShouldRoundUp(sign, mant & 1n, rem, half, rmode)) {
      mant += 1n;
      if (mant === (1n << BigInt(fmt.fracBits + 1))) {
        mant >>= 1n;
        unbiasedExp += 1;
      }
    }
  }

  const biasedExp = unbiasedExp + fmt.bias;
  if (biasedExp >= fmt.maxExp) {
    exc.flags |= HEX_EMU_FPSR.OFC | HEX_EMU_FPSR.IXC;
    if (rmode === 0 || (rmode === 1 && sign === 0) || (rmode === 2 && sign === 1)) {
      return fpPackInf(sign, fmt);
    }
    return fpPackMaxFinite(sign, fmt);
  }

  if (inexact) {
    exc.flags |= HEX_EMU_FPSR.IXC;
  }
  return (sign ? (1n << fmt.signShift) : 0n)
    | (BigInt(biasedExp) << BigInt(fmt.fracBits))
    | (mant & fmt.fracMask);
}

function fpAddSub(rawA, rawB, isSub, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const ub0 = fpUnpackRaw(rawB, fmt);
  const nanRes = fpProcessNaNs([ua0, ub0], fmt, fpcr, exc);
  if (nanRes !== null) return nanRes;

  const ua = fpFlushInput(ua0, fmt, fpcr, exc);
  const ubFlushed = fpFlushInput(ub0, fmt, fpcr, exc);
  const bSign = isSub ? (ubFlushed.sign ^ 1) : ubFlushed.sign;

  if (ua.isInf && ubFlushed.isInf) {
    if (ua.sign !== bSign) {
      exc.flags |= HEX_EMU_FPSR.IOC;
      return fmt.defaultNan;
    }
    return fpPackInf(ua.sign, fmt);
  }
  if (ua.isInf) return fpPackInf(ua.sign, fmt);
  if (ubFlushed.isInf) return fpPackInf(bSign, fmt);

  const rmode = fpRmode(fpcr);
  if (ua.isZero && ubFlushed.isZero) {
    const sign = ua.sign === bSign ? ua.sign : (rmode === 2 ? 1 : 0);
    return fpPackZero(sign, fmt);
  }
  if (ua.isZero) return fpPackZero(bSign, fmt) | (ubFlushed.bits & ~(1n << fmt.signShift));
  if (ubFlushed.isZero) return ua.bits;

  const expMin = Math.min(ua.exp2, ubFlushed.exp2);
  const sa = ua.sig << BigInt(ua.exp2 - expMin);
  const sb = ubFlushed.sig << BigInt(ubFlushed.exp2 - expMin);
  const sum = (ua.sign ? -sa : sa) + (bSign ? -sb : sb);
  if (sum === 0n) {
    return fpPackZero(rmode === 2 ? 1 : 0, fmt);
  }
  return fpRoundPack(sum < 0n ? 1 : 0, sum < 0n ? -sum : sum, expMin, fmt, fpcr, exc);
}

function fpMul(rawA, rawB, negResult, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const ub0 = fpUnpackRaw(rawB, fmt);
  const nanRes = fpProcessNaNs([ua0, ub0], fmt, fpcr, exc);
  if (nanRes !== null) return nanRes;

  const ua = fpFlushInput(ua0, fmt, fpcr, exc);
  const ub = fpFlushInput(ub0, fmt, fpcr, exc);
  const sign = (ua.sign ^ ub.sign ^ (negResult ? 1 : 0)) & 1;

  if ((ua.isInf && ub.isZero) || (ua.isZero && ub.isInf)) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return fmt.defaultNan;
  }
  if (ua.isInf || ub.isInf) return fpPackInf(sign, fmt);
  if (ua.isZero || ub.isZero) return fpPackZero(sign, fmt);

  return fpRoundPack(sign, ua.sig * ub.sig, ua.exp2 + ub.exp2, fmt, fpcr, exc);
}

function fpDiv(rawA, rawB, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const ub0 = fpUnpackRaw(rawB, fmt);
  const nanRes = fpProcessNaNs([ua0, ub0], fmt, fpcr, exc);
  if (nanRes !== null) return nanRes;

  const ua = fpFlushInput(ua0, fmt, fpcr, exc);
  const ub = fpFlushInput(ub0, fmt, fpcr, exc);
  const sign = ua.sign ^ ub.sign;

  if ((ua.isZero && ub.isZero) || (ua.isInf && ub.isInf)) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return fmt.defaultNan;
  }
  if (ub.isZero) {
    exc.flags |= HEX_EMU_FPSR.DZC;
    return fpPackInf(sign, fmt);
  }
  if (ua.isInf) return fpPackInf(sign, fmt);
  if (ua.isZero || ub.isInf) return fpPackZero(sign, fmt);

  const aLen = bigBitLength(ua.sig);
  const bLen = bigBitLength(ub.sig);
  const k = Math.max(0, (bLen - aLen) + fmt.fracBits + 4);
  const num = ua.sig << BigInt(k);
  let q = num / ub.sig;
  const r = num % ub.sig;
  let qExp = ua.exp2 - ub.exp2 - k;
  if (r !== 0n) {
    q = (q << 1n) | 1n;
    qExp -= 1;
  }
  return fpRoundPack(sign, q, qExp, fmt, fpcr, exc);
}

function fpSqrt(rawA, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const nanRes = fpProcessNaNs([ua0], fmt, fpcr, exc);
  if (nanRes !== null) return nanRes;

  const ua = fpFlushInput(ua0, fmt, fpcr, exc);
  if (ua.isZero) return fpPackZero(ua.sign, fmt);
  if (ua.sign === 1) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return fmt.defaultNan;
  }
  if (ua.isInf) return fpPackInf(0, fmt);

  const aLen = bigBitLength(ua.sig);
  let shift = Math.max(0, 2 * (fmt.fracBits + 4) - aLen);
  if (((ua.exp2 - shift) & 1) !== 0) shift += 1;
  const scaled = ua.sig << BigInt(shift);
  let q = bigIntSqrt(scaled);
  const r = scaled - BigInt(q) * BigInt(q);
  let qExp = (ua.exp2 - shift) / 2;
  if (r !== 0n) {
    q = (q << 1n) | 1n;
    qExp -= 1;
  }
  return fpRoundPack(0, q, qExp, fmt, fpcr, exc);
}

// Single-rounding FMA: (negA ? -opA : opA) + (negProd ? -(opN * opM) : (opN * opM))
function fpMulAdd(rawA, rawN, rawM, negA, negProd, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const un0 = fpUnpackRaw(rawN, fmt);
  const um0 = fpUnpackRaw(rawM, fmt);

  // ARMv8 FPProcessNaNs3(opA, opN, opM): SNaN check first
  for (const op of [ua0, un0, um0]) {
    if (op.isSnan) {
      exc.flags |= HEX_EMU_FPSR.IOC;
      return fpQuietNan(op, fmt, fpcr);
    }
  }

  const ua = ua0.isNan ? ua0 : fpFlushInput(ua0, fmt, fpcr, exc);
  const un = un0.isNan ? un0 : fpFlushInput(un0, fmt, fpcr, exc);
  const um = um0.isNan ? um0 : fpFlushInput(um0, fmt, fpcr, exc);

  const mulInvalid = (un.isInf && um.isZero) || (un.isZero && um.isInf);
  if (mulInvalid) {
    // ARM ARM FPMulAdd: after FPProcessNaNs3, a quiet-NaN addend with an
    // infinity times zero product still yields the default NaN (FPCR.AH=0).
    exc.flags |= HEX_EMU_FPSR.IOC;
    return fmt.defaultNan;
  }

  for (const op of [ua0, un0, um0]) {
    if (op.isQnan) {
      return fpIsDn(fpcr) ? fmt.defaultNan : op.bits;
    }
  }

  const aSign = ua.sign ^ (negA ? 1 : 0);
  const pSign = un.sign ^ um.sign ^ (negProd ? 1 : 0);
  const pIsInf = un.isInf || um.isInf;
  const pIsZero = un.isZero || um.isZero;

  if (pIsInf && ua.isInf) {
    if (pSign !== aSign) {
      exc.flags |= HEX_EMU_FPSR.IOC;
      return fmt.defaultNan;
    }
    return fpPackInf(pSign, fmt);
  }
  if (pIsInf) return fpPackInf(pSign, fmt);
  if (ua.isInf) return fpPackInf(aSign, fmt);

  const rmode = fpRmode(fpcr);
  if (pIsZero && ua.isZero) {
    const sign = pSign === aSign ? pSign : (rmode === 2 ? 1 : 0);
    return fpPackZero(sign, fmt);
  }
  if (pIsZero) {
    return (aSign ? (1n << fmt.signShift) : 0n) | (ua.bits & ~(1n << fmt.signShift));
  }

  const pSig = un.sig * um.sig;
  const pExp = un.exp2 + um.exp2;
  if (ua.isZero) {
    return fpRoundPack(pSign, pSig, pExp, fmt, fpcr, exc);
  }

  const expMin = Math.min(pExp, ua.exp2);
  const sp = BigInt(pSig) << BigInt(pExp - expMin);
  const sa = ua.sig << BigInt(ua.exp2 - expMin);
  const sum = (pSign ? -sp : sp) + (aSign ? -sa : sa);
  if (sum === 0n) {
    return fpPackZero(rmode === 2 ? 1 : 0, fmt);
  }
  return fpRoundPack(sum < 0n ? 1 : 0, sum < 0n ? -sum : sum, expMin, fmt, fpcr, exc);
}

function fpCompareExact(ua, ub) {
  if (ua.isZero && ub.isZero) return 0;
  if (ua.sign !== ub.sign) return ua.sign ? -1 : 1;
  let magCmp = 0;
  if (ua.isInf && ub.isInf) magCmp = 0;
  else if (ua.isInf) magCmp = 1;
  else if (ub.isInf) magCmp = -1;
  else if (ua.isZero) magCmp = -1;
  else if (ub.isZero) magCmp = 1;
  else {
    if (ua.exp !== ub.exp) magCmp = ua.exp < ub.exp ? -1 : 1;
    else if (ua.frac !== ub.frac) magCmp = ua.frac < ub.frac ? -1 : 1;
    else magCmp = 0;
  }
  return ua.sign ? -magCmp : magCmp;
}

function fpCompare(rawA, rawB, signalAllNans, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const ub0 = fpUnpackRaw(rawB, fmt);
  if (ua0.isNan || ub0.isNan) {
    if (signalAllNans || ua0.isSnan || ub0.isSnan) {
      exc.flags |= HEX_EMU_FPSR.IOC;
    }
    return { N: 0, Z: 0, C: 1, V: 1 };
  }
  const ua = fpFlushInput(ua0, fmt, fpcr, exc);
  const ub = fpFlushInput(ub0, fmt, fpcr, exc);
  const cmp = fpCompareExact(ua, ub);
  if (cmp === 0) return { N: 0, Z: 1, C: 1, V: 0 };
  if (cmp < 0) return { N: 1, Z: 0, C: 0, V: 0 };
  return { N: 0, Z: 0, C: 1, V: 0 };
}

function fpMinMax(rawA, rawB, isMax, isNumber, fmt, fpcr, exc) {
  const ua0 = fpUnpackRaw(rawA, fmt);
  const ub0 = fpUnpackRaw(rawB, fmt);
  if (isNumber) {
    // FMINNM / FMAXNM: if one is QNaN and the other is non-NaN, return the non-NaN (after FZ)
    if (ua0.isSnan || ub0.isSnan || (ua0.isNan && ub0.isNan)) {
      return fpProcessNaNs([ua0, ub0], fmt, fpcr, exc);
    }
    if (ua0.isQnan) return fpFlushInput(ub0, fmt, fpcr, exc).bits;
    if (ub0.isQnan) return fpFlushInput(ua0, fmt, fpcr, exc).bits;
  } else {
    const nanRes = fpProcessNaNs([ua0, ub0], fmt, fpcr, exc);
    if (nanRes !== null) return nanRes;
  }
  const ua = fpFlushInput(ua0, fmt, fpcr, exc);
  const ub = fpFlushInput(ub0, fmt, fpcr, exc);
  if (ua.isZero && ub.isZero) {
    if (isMax) return (ua.sign === 0 || ub.sign === 0) ? fpPackZero(0, fmt) : fpPackZero(1, fmt);
    return (ua.sign === 1 || ub.sign === 1) ? fpPackZero(1, fmt) : fpPackZero(0, fmt);
  }
  const cmp = fpCompareExact(ua, ub);
  return (isMax ? cmp >= 0 : cmp <= 0) ? ua.bits : ub.bits;
}

function fpConvert(rawSrc, srcFmt, dstFmt, fpcr, exc) {
  const us0 = fpUnpackRaw(rawSrc, srcFmt);
  if (us0.isNan) {
    if (us0.isSnan) exc.flags |= HEX_EMU_FPSR.IOC;
    if (fpIsDn(fpcr)) return dstFmt.defaultNan;
    const shift = dstFmt.fracBits - srcFmt.fracBits;
    const payload = shift >= 0
      ? (us0.frac << BigInt(shift))
      : (us0.frac >> BigInt(-shift));
    return (us0.sign ? (1n << dstFmt.signShift) : 0n)
      | dstFmt.posInf
      | dstFmt.quietBit
      | (payload & dstFmt.fracMask);
  }
  const us = fpFlushInput(us0, srcFmt, fpcr, exc);
  if (us.isInf) return fpPackInf(us.sign, dstFmt);
  if (us.isZero) return fpPackZero(us.sign, dstFmt);
  return fpRoundPack(us.sign, us.sig, us.exp2, dstFmt, fpcr, exc);
}

function intToFp(intVal, intBits, isSigned, dstFmt, fpcr, exc) {
  const mask = intBits === 64 ? MASK64 : MASK32;
  const v = BigInt(intVal) & mask;
  if (v === 0n) return fpPackZero(0, dstFmt);
  let sign = 0;
  let mag = v;
  if (isSigned) {
    const signed = BigInt.asIntN(intBits, v);
    if (signed < 0n) {
      sign = 1;
      mag = -signed;
    } else {
      mag = signed;
    }
  }
  return fpRoundPack(sign, mag, 0, dstFmt, fpcr, exc);
}

function fpToIntTruncSat(rawSrc, srcFmt, intBits, isSigned, fpcr, exc) {
  const us0 = fpUnpackRaw(rawSrc, srcFmt);
  const minVal = isSigned ? -(1n << BigInt(intBits - 1)) : 0n;
  const maxVal = isSigned ? ((1n << BigInt(intBits - 1)) - 1n) : ((1n << BigInt(intBits)) - 1n);

  if (us0.isNan) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return 0n;
  }
  const us = fpFlushInput(us0, srcFmt, fpcr, exc);
  if (us.isZero) return 0n;
  if (us.isInf) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return BigInt.asUintN(intBits, us.sign ? minVal : maxVal);
  }

  const bitLen = bigBitLength(us.sig);
  const topBitExp = us.exp2 + bitLen - 1;
  if (topBitExp >= intBits + 1) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return BigInt.asUintN(intBits, us.sign ? minVal : maxVal);
  }

  let mag = 0n;
  let inexact = false;
  if (us.exp2 >= 0) {
    mag = us.sig << BigInt(us.exp2);
  } else {
    const shift = -us.exp2;
    if (shift >= bitLen) {
      mag = 0n;
      inexact = true;
    } else {
      const bShift = BigInt(shift);
      mag = us.sig >> bShift;
      inexact = (us.sig & ((1n << bShift) - 1n)) !== 0n;
    }
  }

  const val = us.sign ? -mag : mag;
  if (val < minVal) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return BigInt.asUintN(intBits, minVal);
  }
  if (val > maxVal) {
    exc.flags |= HEX_EMU_FPSR.IOC;
    return BigInt.asUintN(intBits, maxVal);
  }
  if (inexact) {
    exc.flags |= HEX_EMU_FPSR.IXC;
  }
  return BigInt.asUintN(intBits, val);
}

function vfpExpandImm(imm8, fmt) {
  const a = BigInt((imm8 >>> 7) & 1);
  const b = (imm8 >>> 6) & 1;
  const notB = BigInt(b ^ 1);
  const cdefgh = BigInt(imm8 & 0x3f);
  if (fmt === FP_FMT.H) {
    const repB = b ? 0x3n : 0n;
    return (a << 15n) | (notB << 14n) | (repB << 12n) | (cdefgh << 6n);
  }
  if (fmt === FP_FMT.S) {
    const repB = b ? 0x1fn : 0n;
    return (a << 31n) | (notB << 30n) | (repB << 25n) | (cdefgh << 19n);
  }
  const repB = b ? 0xffn : 0n;
  return (a << 63n) | (notB << 62n) | (repB << 54n) | (cdefgh << 48n);
}

function ctz5(imm5) {
  if ((imm5 & 1) !== 0) return 0;
  if ((imm5 & 2) !== 0) return 1;
  if ((imm5 & 4) !== 0) return 2;
  if ((imm5 & 8) !== 0) return 3;
  if ((imm5 & 16) !== 0) return 4;
  return -1;
}

function readVecLane(bytes16, size, lane) {
  const dv = new DataView(bytes16.buffer, bytes16.byteOffset, 16);
  if (size === 0) return BigInt(dv.getUint8(lane));
  if (size === 1) return BigInt(dv.getUint16(lane * 2, true));
  if (size === 2) return BigInt(dv.getUint32(lane * 4, true));
  return dv.getBigUint64(lane * 8, true);
}

function writeVecLane(bytes16, size, lane, val) {
  const dv = new DataView(bytes16.buffer, bytes16.byteOffset, 16);
  const v = BigInt(val);
  if (size === 0) dv.setUint8(lane, Number(v & 0xffn));
  else if (size === 1) dv.setUint16(lane * 2, Number(v & 0xffffn), true);
  else if (size === 2) dv.setUint32(lane * 4, Number(v & 0xffffffffn), true);
  else dv.setBigUint64(lane * 8, v & MASK64, true);
}

function packScalarFp(val, fmt) {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  const v = BigInt(val) & fmt.fullMask;
  if (fmt === FP_FMT.H) dv.setUint16(0, Number(v), true);
  else if (fmt === FP_FMT.S) dv.setUint32(0, Number(v), true);
  else dv.setBigUint64(0, v, true);
  return out;
}

function readScalarFp(bytes16, fmt) {
  const dv = new DataView(bytes16.buffer, bytes16.byteOffset, 16);
  if (fmt === FP_FMT.H) return BigInt(dv.getUint16(0, true));
  if (fmt === FP_FMT.S) return BigInt(dv.getUint32(0, true));
  return dv.getBigUint64(0, true);
}

export class MiniArm64Emu {
  constructor(segs = [], stubs = [], cfg = {}) {
    this.segs = segs.map((s) => ({
      va: BigInt(s.va),
      size: s.size ?? s.memsz ?? (s.bytes ? s.bytes.length : 0),
      bytes: s.bytes ? (s.bytes instanceof Uint8Array ? s.bytes : new Uint8Array(s.bytes)) : null,
      prot: s.prot ?? (HEX_EMU_PROT.R | HEX_EMU_PROT.X),
    }));
    this.stubsByVa = new Map();
    for (const st of stubs) {
      this.stubsByVa.set(BigInt(st.va), st.stubKind ?? st.stub_kind ?? 0);
    }

    const profile = cfg.profile === 'desktop' ? HEX_EMU_PROFILES.desktop : HEX_EMU_PROFILES.mobile;
    this.cfg = {
      entryVa: BigInt(cfg.entryVa ?? cfg.entry_va ?? 0n),
      maxSteps: cfg.maxSteps ?? cfg.max_steps ?? profile.maxSteps,
      maxCowPages: cfg.maxCowPages ?? cfg.max_cow_pages ?? profile.maxCowPages,
      maxCallDepth: cfg.maxCallDepth ?? cfg.max_call_depth ?? profile.maxCallDepth,
      flags: cfg.flags ?? 0,
      arg0Val: BigInt(cfg.arg0Val ?? cfg.arg0_val ?? 0n) & MASK64,
      initialRegs: cfg.initialRegs || null,
    };

    this.gpr = new BigUint64Array(32);
    this.gprInitMask = 0;
    this.vec = Array.from({ length: 32 }, () => new Uint8Array(16));
    this.vecInitMask = 0;
    this.fpcr = (cfg.initialFpcr ?? cfg.fpcr ?? 0) >>> 0;
    this.fpsr = (cfg.initialFpsr ?? cfg.fpsr ?? 0) >>> 0;
    this.flags = { N: 0, Z: 0, C: 0, V: 0 };
    this.flagsKnown = false;
    if (cfg.initialFlags && typeof cfg.initialFlags === 'object') {
      this.flags = {
        N: cfg.initialFlags.N ? 1 : 0,
        Z: cfg.initialFlags.Z ? 1 : 0,
        C: cfg.initialFlags.C ? 1 : 0,
        V: cfg.initialFlags.V ? 1 : 0,
      };
      this.flagsKnown = true;
    }
    this.pc = this.cfg.entryVa;
    this.callDepth = 0;
    this.stepsUsed = 0;
    this.stopReason = /** @type {number} */ (HEX_EMU_STOP_REASON.RETURN_OK);
    this.cowPages = new Map();

    // Initialize SP (x31 = 0x7fff0000ffc0n, matching C++ mini_arm64_emu.cpp) and LR (x30)
    this.gpr[31] = HEX_EMU_DEFAULT_SP;
    this.gprInitMask = (this.gprInitMask | (1 << 31)) >>> 0;
    this.gpr[30] = HEX_EMU_RET_SENTINEL;
    this.gprInitMask = (this.gprInitMask | (1 << 30)) >>> 0;

    if (this.cfg.flags & 0x04) {
      this.setGpr(0, this.cfg.arg0Val);
    }
    if (this.cfg.initialRegs) {
      for (const [k, v] of Object.entries(this.cfg.initialRegs)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx <= 31) {
          this.setGpr(idx, BigInt(v) & MASK64, idx === 31);
        }
      }
    }
    if (cfg.initialVecs && typeof cfg.initialVecs === 'object') {
      for (const [k, v] of Object.entries(cfg.initialVecs)) {
        const idx = Number(k);
        if (!Number.isInteger(idx) || idx < 0 || idx > 31) continue;
        if (v instanceof Uint8Array && v.length >= 16) {
          this.setVec(idx, v);
        } else if (typeof v === 'string' && /^0x[0-9a-f]{32}$/i.test(v)) {
          const body = v.slice(2);
          const bytes = new Uint8Array(16);
          for (let i = 0; i < 16; i++) {
            bytes[i] = Number.parseInt(body.slice((15 - i) * 2, (15 - i) * 2 + 2), 16);
          }
          this.setVec(idx, bytes);
        } else if (typeof v === 'bigint') {
          const bytes = new Uint8Array(16);
          let cur = BigInt.asUintN(128, v);
          for (let i = 0; i < 16; i++) {
            bytes[i] = Number(cur & 0xffn);
            cur >>= 8n;
          }
          this.setVec(idx, bytes);
        }
      }
    }
  }

  _isGprInit(r, isSp = false) {
    if (r === 31 && !isSp) return true;
    return Boolean((this.gprInitMask >>> r) & 1);
  }

  getGpr(r, isSp = false) {
    if (r === 31 && !isSp) return 0n;
    if (!this._isGprInit(r, isSp)) {
      this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
      return null;
    }
    return this.gpr[r];
  }

  setGpr(r, val, isSp = false) {
    if (r === 31 && !isSp) return;
    this.gpr[r] = BigInt(val) & MASK64;
    this.gprInitMask = (this.gprInitMask | (1 << r)) >>> 0;
  }

  getVec(r) {
    if (!((this.vecInitMask >>> r) & 1)) {
      this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
      return null;
    }
    return this.vec[r];
  }

  setVec(r, bytes16) {
    this.vec[r].set(bytes16.subarray(0, 16));
    this.vecInitMask = (this.vecInitMask | (1 << r)) >>> 0;
  }

  _findSeg(va) {
    for (const seg of this.segs) {
      if (va >= seg.va && va < seg.va + BigInt(seg.size)) return seg;
    }
    return null;
  }

  _isExecVa(va) {
    const seg = this._findSeg(va);
    return Boolean(seg && (seg.prot & HEX_EMU_PROT.X));
  }

  _getOrAllocCowPage(pageBase, copyFromSeg = true) {
    let page = this.cowPages.get(pageBase);
    if (page) return page;
    if (this.cowPages.size >= this.cfg.maxCowPages) {
      this.stopReason = HEX_EMU_STOP_REASON.PAGE_LIMIT;
      return null;
    }
    const data = new Uint8Array(HEX_EMU_PAGE_SIZE);
    const initBitmap = new Uint8Array(HEX_EMU_PAGE_SIZE >> 3);
    const dirtyBitmap = new Uint8Array(HEX_EMU_PAGE_SIZE >> 3);

    if (copyFromSeg) {
      for (const seg of this.segs) {
        const segStart = seg.va;
        const segEnd = seg.va + BigInt(seg.size);
        const pageEnd = pageBase + BigInt(HEX_EMU_PAGE_SIZE);
        const ovStart = segStart > pageBase ? segStart : pageBase;
        const ovEnd = segEnd < pageEnd ? segEnd : pageEnd;
        if (ovStart < ovEnd) {
          const pOff = Number(ovStart - pageBase);
          const sOff = Number(ovStart - segStart);
          const len = Number(ovEnd - ovStart);
          if (seg.bytes) {
            const copyLen = Math.min(len, Math.max(0, seg.bytes.length - sOff));
            if (copyLen > 0) {
              data.set(seg.bytes.subarray(sOff, sOff + copyLen), pOff);
              for (let i = 0; i < copyLen; i++) {
                const b = pOff + i;
                initBitmap[b >> 3] |= 1 << (b & 7);
              }
            }
            if (copyLen < len && (seg.prot & HEX_EMU_PROT.BSS)) {
              for (let i = copyLen; i < len; i++) {
                const b = pOff + i;
                initBitmap[b >> 3] |= 1 << (b & 7);
              }
            }
          } else if (seg.prot & HEX_EMU_PROT.BSS) {
            for (let i = 0; i < len; i++) {
              const b = pOff + i;
              initBitmap[b >> 3] |= 1 << (b & 7);
            }
          }
        }
      }
    }

    const writerInsnOffs = new Int32Array(HEX_EMU_PAGE_SIZE);
    writerInsnOffs.fill(-1);
    page = { data, initBitmap, dirtyBitmap, writerInsnOffs };
    this.cowPages.set(pageBase, page);
    return page;
  }

  readByte(va) {
    const pageBase = va & ~HEX_EMU_PAGE_MASK;
    const off = Number(va & HEX_EMU_PAGE_MASK);
    const cow = this.cowPages.get(pageBase);
    if (cow) {
      if (!(cow.initBitmap[off >> 3] & (1 << (off & 7)))) {
        this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
        return null;
      }
      return cow.data[off];
    }
    const seg = this._findSeg(va);
    if (!seg) {
      this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
      return null;
    }
    if (seg.bytes) {
      const segOff = Number(va - seg.va);
      if (segOff >= 0 && segOff < seg.bytes.length) return seg.bytes[segOff];
      if (seg.prot & HEX_EMU_PROT.BSS) return 0;
      this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
      return null;
    }
    if (seg.prot & HEX_EMU_PROT.BSS) return 0;
    this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
    return null;
  }

  writeByte(va, byteVal, writerInsnOff = 0) {
    const pageBase = va & ~HEX_EMU_PAGE_MASK;
    const off = Number(va & HEX_EMU_PAGE_MASK);
    const cow = this._getOrAllocCowPage(pageBase, true);
    if (!cow) return false;
    cow.data[off] = byteVal & 0xff;
    cow.initBitmap[off >> 3] |= 1 << (off & 7);
    cow.dirtyBitmap[off >> 3] |= 1 << (off & 7);
    cow.writerInsnOffs[off] = writerInsnOff | 0;
    return true;
  }

  readInt(va, widthBytes) {
    let acc = 0n;
    for (let i = 0; i < widthBytes; i++) {
      const b = this.readByte((va + BigInt(i)) & MASK64);
      if (b === null) return null;
      acc |= BigInt(b) << BigInt(i * 8);
    }
    return acc;
  }

  readVecBytes(va, widthBytes) {
    const out = new Uint8Array(16);
    for (let i = 0; i < widthBytes; i++) {
      const b = this.readByte((va + BigInt(i)) & MASK64);
      if (b === null) return null;
      out[i] = b;
    }
    return out;
  }

  writeVecBytes(va, bytes16, widthBytes, writerInsnOff = 0) {
    for (let i = 0; i < widthBytes; i++) {
      if (!this.writeByte((va + BigInt(i)) & MASK64, bytes16[i], writerInsnOff)) {
        return false;
      }
    }
    return true;
  }

  writeInt(va, val, widthBytes, writerInsnOff = 0) {
    const v = BigInt(val) & MASK64;
    for (let i = 0; i < widthBytes; i++) {
      if (!this.writeByte((va + BigInt(i)) & MASK64, Number((v >> BigInt(i * 8)) & 0xffn), writerInsnOff)) {
        return false;
      }
    }
    return true;
  }

  _fetchWord(va) {
    const v = va & MASK64;
    if ((v & 3n) !== 0n || !this._isExecVa(v) || !this._isExecVa((v + 3n) & MASK64)) return null;
    const b0 = this.readByte(v);
    const b1 = this.readByte((v + 1n) & MASK64);
    const b2 = this.readByte((v + 2n) & MASK64);
    const b3 = this.readByte((v + 3n) & MASK64);
    if (b0 === null || b1 === null || b2 === null || b3 === null) return null;
    return ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0);
  }

  _execPureStub(kind, writerInsnOff) {
    const x0 = this.getGpr(0);
    if (x0 === null) return false;

    if (kind === HEX_EMU_STUB_KIND.STRLEN) {
      let len = 0;
      let foundNul = false;
      while (len < HEX_EMU_MAX_STUB_LEN) {
        const b = this.readByte((x0 + BigInt(len)) & MASK64);
        if (b === null) return false;
        if (b === 0) {
          foundNul = true;
          break;
        }
        len++;
      }
      if (!foundNul) {
        this.stopReason = HEX_EMU_STOP_REASON.STEP_LIMIT;
        return false;
      }
      this.setGpr(0, BigInt(len));
      return true;
    }

    const x1 = this.getGpr(1);
    const x2 = this.getGpr(2);
    if (x1 === null || x2 === null) return false;
    const n = Number(x2);
    if (!Number.isSafeInteger(n) || n < 0 || n > HEX_EMU_MAX_STUB_LEN) {
      this.stopReason = HEX_EMU_STOP_REASON.EXT_CALL;
      return false;
    }

    if (kind === HEX_EMU_STUB_KIND.MEMSET) {
      const fill = Number(x1 & 0xffn);
      for (let i = 0; i < n; i++) {
        if (!this.writeByte((x0 + BigInt(i)) & MASK64, fill, writerInsnOff)) return false;
      }
      this.setGpr(0, x0);
      return true;
    }

    if (kind === HEX_EMU_STUB_KIND.MEMCPY || kind === HEX_EMU_STUB_KIND.MEMMOVE) {
      const tmp = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const b = this.readByte((x1 + BigInt(i)) & MASK64);
        if (b === null) return false;
        tmp[i] = b;
      }
      for (let i = 0; i < n; i++) {
        if (!this.writeByte((x0 + BigInt(i)) & MASK64, tmp[i], writerInsnOff)) return false;
      }
      this.setGpr(0, x0);
      return true;
    }

    this.stopReason = HEX_EMU_STOP_REASON.EXT_CALL;
    return false;
  }

  run() {
    while (true) {
      if (this.pc === HEX_EMU_RET_SENTINEL) {
        this.stopReason = HEX_EMU_STOP_REASON.RETURN_OK;
        break;
      }
      if (this.stepsUsed >= this.cfg.maxSteps) {
        this.stopReason = HEX_EMU_STOP_REASON.STEP_LIMIT;
        break;
      }

      const w = this._fetchWord(this.pc);
      if (w === null) {
        if (this.stopReason === HEX_EMU_STOP_REASON.RETURN_OK) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
        }
        break;
      }

      const insnOff = Number((this.pc - this.cfg.entryVa) & 0xffffffffn) >>> 0;
      this.stepsUsed++;
      const nextPc = (this.pc + 4n) & MASK64;

      // NOP / PAC / BTI hints
      if (((w & 0xfffff01f) >>> 0) === 0xd503201f) {
        this.pc = nextPc;
        continue;
      }

      // SVC / HVC / SMC / BRK / MRS / MSR -> HEX_EMU_STOP_SYSCALL_SYS
      if (
        ((w & 0xff000000) >>> 0) === 0xd4000000
        || ((w & 0xffd00000) >>> 0) === 0xd5100000
        || ((w & 0xffd00000) >>> 0) === 0xd5300000
      ) {
        this.stopReason = HEX_EMU_STOP_REASON.SYSCALL_SYS;
        break;
      }

      // BR Xn
      if (((w & 0xfffffc1f) >>> 0) === 0xd61f0000) {
        const rn = (w >>> 5) & 0x1f;
        const target = this.getGpr(rn);
        if (target === null) break;
        this.pc = target;
        continue;
      }

      // BLR Xn
      if (((w & 0xfffffc1f) >>> 0) === 0xd63f0000) {
        const rn = (w >>> 5) & 0x1f;
        const target = this.getGpr(rn);
        if (target === null) break;
        const stubKind = (this.cfg.flags & 0x01) ? this.stubsByVa.get(target) : undefined;
        if (stubKind) {
          if (!this._execPureStub(stubKind, insnOff)) break;
          this.pc = nextPc;
          continue;
        }
        if (!this._isExecVa(target)) {
          this.stopReason = HEX_EMU_STOP_REASON.EXT_CALL;
          break;
        }
        if (this.callDepth >= this.cfg.maxCallDepth) {
          this.stopReason = HEX_EMU_STOP_REASON.CALL_DEPTH;
          break;
        }
        this.callDepth++;
        this.setGpr(30, nextPc);
        this.pc = target;
        continue;
      }

      // RET / RETAA / RETAB
      if (((w & 0xfffffc1f) >>> 0) === 0xd65f0000 || w === 0xd65f0bff || w === 0xd65f0fff) {
        const rn = (w === 0xd65f0bff || w === 0xd65f0fff) ? 30 : ((w >>> 5) & 0x1f);
        const target = this.getGpr(rn);
        if (target === null) break;
        if (this.callDepth > 0) this.callDepth--;
        this.pc = target;
        continue;
      }

      // BL #imm26
      if (((w & 0xfc000000) >>> 0) === 0x94000000) {
        const imm26 = signExtend(w & 0x03ffffff, 26);
        const target = (this.pc + BigInt(imm26 * 4)) & MASK64;
        const stubKind = (this.cfg.flags & 0x01) ? this.stubsByVa.get(target) : undefined;
        if (stubKind) {
          if (!this._execPureStub(stubKind, insnOff)) break;
          this.pc = nextPc;
          continue;
        }
        if (!this._isExecVa(target)) {
          this.stopReason = HEX_EMU_STOP_REASON.EXT_CALL;
          break;
        }
        if (this.callDepth >= this.cfg.maxCallDepth) {
          this.stopReason = HEX_EMU_STOP_REASON.CALL_DEPTH;
          break;
        }
        this.callDepth++;
        this.setGpr(30, nextPc);
        this.pc = target;
        continue;
      }

      // B #imm26
      if (((w & 0xfc000000) >>> 0) === 0x14000000) {
        const imm26 = signExtend(w & 0x03ffffff, 26);
        this.pc = (this.pc + BigInt(imm26 * 4)) & MASK64;
        continue;
      }

      // B.cond #imm19
      if (((w & 0xff000010) >>> 0) === 0x54000000) {
        const cond = w & 0xf;
        if (cond < 0xe && !this.flagsKnown) {
          this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
          break;
        }
        const imm19 = signExtend((w >>> 5) & 0x7ffff, 19);
        this.pc = evalCond(cond, this.flags) ? ((this.pc + BigInt(imm19 * 4)) & MASK64) : nextPc;
        continue;
      }

      // CBZ / CBNZ
      if ((w & 0x7e000000) === 0x34000000) {
        const sf = (w >>> 31) & 1;
        const isNz = Boolean((w >>> 24) & 1);
        const rt = w & 0x1f;
        const imm19 = signExtend((w >>> 5) & 0x7ffff, 19);
        const v = this.getGpr(rt);
        if (v === null) break;
        const masked = sf ? v : (v & MASK32);
        const taken = isNz ? (masked !== 0n) : (masked === 0n);
        this.pc = taken ? ((this.pc + BigInt(imm19 * 4)) & MASK64) : nextPc;
        continue;
      }

      // TBZ / TBNZ
      if ((w & 0x7e000000) === 0x36000000) {
        const b5 = (w >>> 31) & 1;
        const b40 = (w >>> 19) & 0x1f;
        const bitPos = BigInt((b5 << 5) | b40);
        const isNz = Boolean((w >>> 24) & 1);
        const rt = w & 0x1f;
        const v = this.getGpr(rt);
        if (v === null) break;
        const bitSet = ((v >> bitPos) & 1n) !== 0n;
        const taken = isNz ? bitSet : !bitSet;
        if (taken) {
          const imm14 = signExtend((w >>> 5) & 0x3fff, 14);
          this.pc = (this.pc + BigInt(imm14 * 4)) & MASK64;
        } else {
          this.pc = nextPc;
        }
        continue;
      }

      // MOVZ / MOVN / MOVK
      if ((w & 0x1f800000) === 0x12800000) {
        const sf = (w >>> 31) & 1;
        const opc = (w >>> 29) & 3;
        const hw = (w >>> 21) & 3;
        if ((!sf && hw >= 2) || opc === 1) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const imm16 = BigInt((w >>> 5) & 0xffff);
        const rd = w & 0x1f;
        const shift = BigInt(hw * 16);
        const wMask = sf ? MASK64 : MASK32;
        if (opc === 2) {
          this.setGpr(rd, (imm16 << shift) & wMask);
        } else if (opc === 0) {
          this.setGpr(rd, (~(imm16 << shift)) & wMask);
        } else if (opc === 3) {
          const cur = this.getGpr(rd);
          if (cur === null) break;
          this.setGpr(rd, ((cur & ~(0xffffn << shift)) | (imm16 << shift)) & wMask);
        }
        this.pc = nextPc;
        continue;
      }

      // ADR / ADRP
      if ((w & 0x1f000000) === 0x10000000) {
        const isAdrp = Boolean((w >>> 31) & 1);
        const immlo = (w >>> 29) & 3;
        const immhi = (w >>> 5) & 0x7ffff;
        const imm21 = signExtend((immhi << 2) | immlo, 21);
        const rd = w & 0x1f;
        const target = isAdrp
          ? ((this.pc & ~0xfffn) + BigInt(imm21) * 4096n) & MASK64
          : (this.pc + BigInt(imm21)) & MASK64;
        this.setGpr(rd, target);
        this.pc = nextPc;
        continue;
      }

      // ADD / ADDS / SUB / SUBS immediate (with exact C++ V overflow flag!)
      if ((w & 0x1f800000) === 0x11000000) {
        const is64 = Boolean((w >>> 31) & 1);
        const isSub = Boolean((w >>> 30) & 1);
        const setFlags = Boolean((w >>> 29) & 1);
        const sh = (w >>> 22) & 1;
        const imm12 = BigInt(((w >>> 10) & 0xfff) << (sh ? 12 : 0));
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const wMask = is64 ? MASK64 : MASK32;
        const lhs = this.getGpr(rn, true);
        if (lhs === null) break;
        const a = lhs & wMask;
        const res = (isSub ? (a - imm12) : (a + imm12)) & wMask;
        this.setGpr(rd, res, !setFlags);
        if (setFlags) {
          this.flags = isSub
            ? computeSubFlagsArm64(a, imm12, res, is64)
            : computeAddFlagsArm64(a, imm12, res, is64);
          this.flagsKnown = true;
        }
        this.pc = nextPc;
        continue;
      }

      // ADD / ADDS / SUB / SUBS shifted register (LSL, LSR, ASR + exact C++ V overflow flag!)
      if ((w & 0x1f200000) === 0x0b000000) {
        const is64 = Boolean((w >>> 31) & 1);
        const isSub = Boolean((w >>> 30) & 1);
        const setFlags = Boolean((w >>> 29) & 1);
        const shiftType = (w >>> 22) & 3;
        const shiftAmt = (w >>> 10) & 0x3f;
        if (shiftType === 3 || (!is64 && shiftAmt >= 32)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const rm = (w >>> 16) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const wMask = is64 ? MASK64 : MASK32;
        const a = this.getGpr(rn);
        const b = this.getGpr(rm);
        if (a === null || b === null) break;
        const av = a & wMask;
        const bv = shiftRegArm64(b, shiftType, shiftAmt, is64);
        const res = (isSub ? (av - bv) : (av + bv)) & wMask;
        this.setGpr(rd, res);
        if (setFlags) {
          this.flags = isSub
            ? computeSubFlagsArm64(av, bv, res, is64)
            : computeAddFlagsArm64(av, bv, res, is64);
          this.flagsKnown = true;
        }
        this.pc = nextPc;
        continue;
      }

      // Logical shifted register (AND/ORR/EOR/ANDS/BIC/ORN/EON/BICS with LSL/LSR/ASR/ROR!)
      if ((w & 0x1f000000) === 0x0a000000) {
        const is64 = Boolean((w >>> 31) & 1);
        const opc = (w >>> 29) & 3;
        const shiftType = (w >>> 22) & 3;
        const invert = Boolean((w >>> 21) & 1);
        const shiftAmt = (w >>> 10) & 0x3f;
        if (!is64 && shiftAmt >= 32) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const rm = (w >>> 16) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const wMask = is64 ? MASK64 : MASK32;
        const a = this.getGpr(rn);
        const b = this.getGpr(rm);
        if (a === null || b === null) break;
        const av = a & wMask;
        const shifted = shiftRegArm64(b, shiftType, shiftAmt, is64);
        const bv = invert ? ((~shifted) & wMask) : shifted;
        let res = 0n;
        if (opc === 0 || opc === 3) res = av & bv;
        else if (opc === 1) res = av | bv;
        else if (opc === 2) res = av ^ bv;
        this.setGpr(rd, res & wMask);
        if (opc === 3) {
          const signBit = is64 ? (1n << 63n) : (1n << 31n);
          this.flags = { N: (res & signBit) !== 0n ? 1 : 0, Z: res === 0n ? 1 : 0, C: 0, V: 0 };
          this.flagsKnown = true;
        }
        this.pc = nextPc;
        continue;
      }

      // Logical Immediate: AND / ORR / EOR / ANDS (TST)
      if ((w & 0x1f800000) === 0x12000000) {
        const is64 = Boolean((w >>> 31) & 1);
        const opc = (w >>> 29) & 3;
        const nBit = (w >>> 22) & 1;
        const immr = (w >>> 16) & 0x3f;
        const imms = (w >>> 10) & 0x3f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const imm = decodeBitmaskImmArm64(is64, nBit, immr, imms);
        if (imm === null) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const a = this.getGpr(rn);
        if (a === null) break;
        const wMask = is64 ? MASK64 : MASK32;
        const av = a & wMask;
        let res = 0n;
        if (opc === 0 || opc === 3) res = av & imm;
        else if (opc === 1) res = av | imm;
        else res = av ^ imm;
        if (opc === 3) {
          const signBit = is64 ? (1n << 63n) : (1n << 31n);
          this.flags = { N: (res & signBit) !== 0n ? 1 : 0, Z: res === 0n ? 1 : 0, C: 0, V: 0 };
          this.flagsKnown = true;
        }
        this.setGpr(rd, res & wMask, opc !== 3);
        this.pc = nextPc;
        continue;
      }

      // Data Processing 3-source: MADD / MSUB (MUL = MADD with Ra=31)
      if ((w & 0x7fe00000) === 0x1b000000) {
        const is64 = Boolean((w >>> 31) & 1);
        const isSub = Boolean((w >>> 15) & 1);
        const rm = (w >>> 16) & 0x1f;
        const ra = (w >>> 10) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const a = this.getGpr(rn);
        const b = this.getGpr(rm);
        const acc = this.getGpr(ra);
        if (a === null || b === null || acc === null) break;
        const wMask = is64 ? MASK64 : MASK32;
        const prod = (a & wMask) * (b & wMask);
        const res = (isSub ? ((acc & wMask) - prod) : ((acc & wMask) + prod)) & wMask;
        this.setGpr(rd, res);
        this.pc = nextPc;
        continue;
      }

      // Conditional Select: CSEL / CSINC / CSINV / CSNEG (bit 29 S must be 0)
      if (((w & 0x3fe00800) >>> 0) === 0x1a800000) {
        const is64 = Boolean((w >>> 31) & 1);
        const op = Boolean((w >>> 30) & 1);
        const rm = (w >>> 16) & 0x1f;
        const cond = (w >>> 12) & 0xf;
        const o2 = Boolean((w >>> 10) & 1);
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (cond < 0xe && !this.flagsKnown) {
          this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
          break;
        }
        const wMask = is64 ? MASK64 : MASK32;
        let res = 0n;
        if (evalCond(cond, this.flags)) {
          const v = this.getGpr(rn);
          if (v === null) break;
          res = v & wMask;
        } else {
          const v = this.getGpr(rm);
          if (v === null) break;
          res = v & wMask;
          if (op) res = (~res) & wMask;
          if (o2) res = (res + 1n) & wMask;
        }
        this.setGpr(rd, res);
        this.pc = nextPc;
        continue;
      }

      // Bitfield: SBFM / UBFM
      if ((w & 0x1f800000) === 0x13000000) {
        const is64 = Boolean((w >>> 31) & 1);
        const opc = (w >>> 29) & 3;
        const nBit = (w >>> 22) & 1;
        const immr = (w >>> 16) & 0x3f;
        const imms = (w >>> 10) & 0x3f;
        const bits = is64 ? 64 : 32;
        if (nBit !== (is64 ? 1 : 0) || immr >= bits || imms >= bits || (opc !== 0 && opc !== 2)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const srcRaw = this.getGpr(rn);
        if (srcRaw === null) break;
        const wMask = is64 ? MASK64 : MASK32;
        const src = srcRaw & wMask;
        let res = 0n;
        if (opc === 2) {
          if (imms >= immr) {
            const width = imms - immr + 1;
            const mask = width === 64 ? MASK64 : ((1n << BigInt(width)) - 1n);
            res = (src >> BigInt(immr)) & mask;
          } else {
            const lshift = BigInt(bits - immr);
            const width = imms + 1;
            const mask = width === 64 ? MASK64 : ((1n << BigInt(width)) - 1n);
            res = ((src & mask) << lshift) & wMask;
          }
        } else {
          if (imms >= immr) {
            const width = imms - immr + 1;
            const mask = width === 64 ? MASK64 : ((1n << BigInt(width)) - 1n);
            res = BigInt.asUintN(64, signExtendBig((src >> BigInt(immr)) & mask, width)) & wMask;
          } else {
            const lshift = BigInt(bits - immr);
            const width = imms + 1;
            const mask = width === 64 ? MASK64 : ((1n << BigInt(width)) - 1n);
            res = (BigInt.asUintN(64, signExtendBig(src & mask, width)) << lshift) & wMask;
          }
        }
        this.setGpr(rd, res);
        this.pc = nextPc;
        continue;
      }

      // LDR Literal (GPR only)
      if ((w & 0x3f000000) === 0x18000000) {
        const opc = (w >>> 30) & 3;
        const delta = signExtend((w >>> 5) & 0x7ffff, 19) * 4;
        const addr = (this.pc + BigInt(delta)) & MASK64;
        const rt = w & 0x1f;
        if (opc === 0) {
          const val = this.readInt(addr, 4);
          if (val === null) break;
          this.setGpr(rt, val & MASK32);
        } else if (opc === 1) {
          const val = this.readInt(addr, 8);
          if (val === null) break;
          this.setGpr(rt, val);
        } else if (opc === 2) {
          const val = this.readInt(addr, 4);
          if (val === null) break;
          this.setGpr(rt, BigInt.asUintN(64, signExtendBig(val, 32)));
        } else {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        this.pc = nextPc;
        continue;
      }

      // Load/Store Pair: LDP / STP (GPR only)
      if ((w & 0x3e000000) === 0x28000000) {
        const opc = (w >>> 30) & 3;
        const mode = (w >>> 23) & 3;
        const isLoad = Boolean((w >>> 22) & 1);
        if ((opc !== 0 && opc !== 2) || mode === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const is64 = opc === 2;
        const width = is64 ? 8 : 4;
        const imm7 = BigInt(signExtend((w >>> 15) & 0x7f, 7) * width);
        const rt2 = (w >>> 10) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = mode === 1 ? base : ((base + imm7) & MASK64);
        if (isLoad) {
          const v1 = this.readInt(addr, width);
          const v2 = v1 === null ? null : this.readInt((addr + BigInt(width)) & MASK64, width);
          if (v1 === null || v2 === null) break;
          const wMask = is64 ? MASK64 : MASK32;
          this.setGpr(rt, v1 & wMask);
          this.setGpr(rt2, v2 & wMask);
        } else {
          const v1 = this.getGpr(rt);
          const v2 = v1 === null ? null : this.getGpr(rt2);
          if (v1 === null || v2 === null) break;
          if (!this.writeInt(addr, v1, width, insnOff) || !this.writeInt((addr + BigInt(width)) & MASK64, v2, width, insnOff)) break;
        }
        if (mode === 1 || mode === 3) {
          this.setGpr(rn, (base + imm7) & MASK64, true);
        }
        this.pc = nextPc;
        continue;
      }

      // Integer LDR / STR unsigned offset (bit 26 V=0)
      if ((w & 0x3f000000) === 0x39000000) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        if ((size === 3 && opc === 2) || (opc === 3 && size >= 2)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = 1 << size;
        const imm = BigInt(((w >>> 10) & 0xfff) * width);
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = (base + imm) & MASK64;
        if (opc === 0) {
          const v = this.getGpr(rt);
          if (v === null) break;
          if (!this.writeInt(addr, size === 3 ? v : (v & MASK32), width, insnOff)) break;
        } else if (opc === 1) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, size === 3 ? v : (v & MASK32));
        } else if (opc === 2) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(64, signExtendBig(v, width * 8)));
        } else {
          // opc === 3 && size < 2: 32-bit sign-extending LDRSB/LDRSH Wt
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(32, signExtendBig(v, width * 8)));
        }
        this.pc = nextPc;
        continue;
      }

      // Integer LDR / STR post-index & pre-index (bit 26 V=0)
      if ((w & 0x3f200400) === 0x38000400) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        if ((size === 3 && opc === 2) || (opc === 3 && size >= 2)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = 1 << size;
        const isPre = Boolean((w >>> 11) & 1);
        const simm9 = BigInt(signExtend((w >>> 12) & 0x1ff, 9));
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = isPre ? ((base + simm9) & MASK64) : base;
        if (opc === 0) {
          const v = this.getGpr(rt);
          if (v === null) break;
          if (!this.writeInt(addr, size === 3 ? v : (v & MASK32), width, insnOff)) break;
        } else if (opc === 1) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, size === 3 ? v : (v & MASK32));
        } else if (opc === 2) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(64, signExtendBig(v, width * 8)));
        } else {
          // opc === 3 && size < 2: 32-bit sign-extending LDRSB/LDRSH Wt
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(32, signExtendBig(v, width * 8)));
        }
        this.setGpr(rn, (base + simm9) & MASK64, true);
        this.pc = nextPc;
        continue;
      }

      // Load/Store Register (Register Offset; GPR only)
      if ((w & 0x3f200c00) === 0x38200800) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        const opt = (w >>> 13) & 7;
        if ((size === 3 && opc === 2) || (opc === 3 && size >= 2) || (opt !== 2 && opt !== 3 && opt !== 6 && opt !== 7)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const rm = (w >>> 16) & 0x1f;
        const sBit = (w >>> 12) & 1;
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const width = 1 << size;
        const shift = BigInt(sBit ? size : 0);
        const base = this.getGpr(rn, true);
        const rmVal = this.getGpr(rm);
        if (base === null || rmVal === null) break;
        let idxVal = rmVal;
        if (opt === 2) idxVal = rmVal & MASK32;
        else if (opt === 6) idxVal = BigInt.asUintN(64, signExtendBig(rmVal, 32));
        const addr = (base + (idxVal << shift)) & MASK64;
        if (opc === 0) {
          const v = this.getGpr(rt);
          if (v === null) break;
          if (!this.writeInt(addr, v, width, insnOff)) break;
        } else if (opc === 1) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, size === 3 ? v : (v & MASK32));
        } else if (opc === 2) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(64, signExtendBig(v, width * 8)));
        } else {
          // opc === 3 && size < 2: 32-bit sign-extending LDRSB/LDRSH Wt
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(32, signExtendBig(v, width * 8)));
        }
        this.pc = nextPc;
        continue;
      }

      // Load/Store Register (Unscaled Signed 9-bit Immediate: LDUR / STUR; GPR only)
      if (((w & 0x3f200c00) >>> 0) === 0x38000000) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        if ((size === 3 && opc === 2) || (opc === 3 && size >= 2)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = 1 << size;
        const imm9 = BigInt(signExtend((w >>> 12) & 0x1ff, 9));
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = (base + imm9) & MASK64;
        if (opc === 0) {
          const v = this.getGpr(rt);
          if (v === null) break;
          if (!this.writeInt(addr, size === 3 ? v : (v & MASK32), width, insnOff)) break;
        } else if (opc === 1) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, size === 3 ? v : (v & MASK32));
        } else if (opc === 2) {
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(64, signExtendBig(v, width * 8)));
        } else {
          // opc === 3 && size < 2: 32-bit sign-extending LDURSB/LDURSH Wt
          const v = this.readInt(addr, width);
          if (v === null) break;
          this.setGpr(rt, BigInt.asUintN(64, signExtendBig(v, width * 8)) & MASK32);
        }
        this.pc = nextPc;
        continue;
      }

      // SIMD&FP LDR Literal (S/D/Q)
      if (((w & 0x3f000000) >>> 0) === 0x1c000000) {
        const opc = (w >>> 30) & 3;
        if (opc === 3) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = 4 << opc;
        const delta = signExtend((w >>> 5) & 0x7ffff, 19) * 4;
        const addr = (this.pc + BigInt(delta)) & MASK64;
        const rt = w & 0x1f;
        const bytes16 = this.readVecBytes(addr, width);
        if (bytes16 === null) break;
        this.setVec(rt, bytes16);
        this.pc = nextPc;
        continue;
      }

      // SIMD&FP LDR / STR unsigned offset (B/H/S/D/Q, bit 26 V=1)
      if (((w & 0x3f000000) >>> 0) === 0x3d000000) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        const is128 = size === 0 && (opc === 2 || opc === 3);
        if (!is128 && opc > 1) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = is128 ? 16 : (1 << size);
        const scale = is128 ? 4 : size;
        const isLoad = Boolean(opc & 1);
        const imm = BigInt(((w >>> 10) & 0xfff) << scale);
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = (base + imm) & MASK64;
        if (isLoad) {
          const bytes16 = this.readVecBytes(addr, width);
          if (bytes16 === null) break;
          this.setVec(rt, bytes16);
        } else {
          const vec = this.getVec(rt);
          if (vec === null) break;
          if (!this.writeVecBytes(addr, vec, width, insnOff)) break;
        }
        this.pc = nextPc;
        continue;
      }

      // SIMD&FP LDUR / STUR unscaled immediate (B/H/S/D/Q, bit 26 V=1)
      if (((w & 0x3f200c00) >>> 0) === 0x3c000000) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        const is128 = size === 0 && (opc === 2 || opc === 3);
        if (!is128 && opc > 1) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = is128 ? 16 : (1 << size);
        const isLoad = Boolean(opc & 1);
        const simm9 = BigInt(signExtend((w >>> 12) & 0x1ff, 9));
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = (base + simm9) & MASK64;
        if (isLoad) {
          const bytes16 = this.readVecBytes(addr, width);
          if (bytes16 === null) break;
          this.setVec(rt, bytes16);
        } else {
          const vec = this.getVec(rt);
          if (vec === null) break;
          if (!this.writeVecBytes(addr, vec, width, insnOff)) break;
        }
        this.pc = nextPc;
        continue;
      }

      // SIMD&FP LDR / STR post-index & pre-index (B/H/S/D/Q, bit 26 V=1)
      if (((w & 0x3f200400) >>> 0) === 0x3c000400) {
        const size = (w >>> 30) & 3;
        const opc = (w >>> 22) & 3;
        const is128 = size === 0 && (opc === 2 || opc === 3);
        if (!is128 && opc > 1) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = is128 ? 16 : (1 << size);
        const isLoad = Boolean(opc & 1);
        const isPre = Boolean((w >>> 11) & 1);
        const simm9 = BigInt(signExtend((w >>> 12) & 0x1ff, 9));
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        const addr = isPre ? ((base + simm9) & MASK64) : base;
        if (isLoad) {
          const bytes16 = this.readVecBytes(addr, width);
          if (bytes16 === null) break;
          this.setVec(rt, bytes16);
        } else {
          const vec = this.getVec(rt);
          if (vec === null) break;
          if (!this.writeVecBytes(addr, vec, width, insnOff)) break;
        }
        this.setGpr(rn, (base + simm9) & MASK64, true);
        this.pc = nextPc;
        continue;
      }

      // ======================================================================
      // Scalar FP instructions (IEEE-754 binary16 / binary32 / binary64)
      // ======================================================================

      // Scalar FP Data-Processing (3 source): FMADD / FMSUB / FNMADD / FNMSUB
      if (((w & 0xff000000) >>> 0) === 0x1f000000) {
        const fmt = fpFmtFromType((w >>> 22) & 3);
        if (!fmt) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const o1 = Boolean((w >>> 21) & 1);
        const rm = (w >>> 16) & 0x1f;
        const o0 = Boolean((w >>> 15) & 1);
        const ra = (w >>> 10) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const va = this.getVec(ra);
        const vn = this.getVec(rn);
        const vm = this.getVec(rm);
        if (!va || !vn || !vm) break;
        const exc = { flags: 0 };
        const res = fpMulAdd(
          readScalarFp(va, fmt),
          readScalarFp(vn, fmt),
          readScalarFp(vm, fmt),
          o1,
          o0 !== o1,
          fmt,
          this.fpcr,
          exc,
        );
        this.fpsr = (this.fpsr | exc.flags) >>> 0;
        this.setVec(rd, packScalarFp(res, fmt));
        this.pc = nextPc;
        continue;
      }

      // Scalar FP Data-Processing (1 source): FMOV / FABS / FNEG / FSQRT / FCVT
      if (((w & 0xff207c00) >>> 0) === 0x1e204000) {
        const fmt = fpFmtFromType((w >>> 22) & 3);
        const opcode = (w >>> 15) & 0x3f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (!fmt) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        if (opcode <= 3) {
          const vn = this.getVec(rn);
          if (!vn) break;
          const rawN = readScalarFp(vn, fmt);
          let res = rawN;
          if (opcode === 1) {
            res = rawN & ~(1n << fmt.signShift);
          } else if (opcode === 2) {
            res = rawN ^ (1n << fmt.signShift);
          } else if (opcode === 3) {
            const exc = { flags: 0 };
            res = fpSqrt(rawN, fmt, this.fpcr, exc);
            this.fpsr = (this.fpsr | exc.flags) >>> 0;
          }
          this.setVec(rd, packScalarFp(res, fmt));
          this.pc = nextPc;
          continue;
        }
        if (opcode === 4 || opcode === 5 || opcode === 7) {
          const dstType = opcode - 4;
          const dstFmt = fpFmtFromType(dstType);
          if (!dstFmt || dstFmt === fmt) {
            this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
            break;
          }
          const vn = this.getVec(rn);
          if (!vn) break;
          const exc = { flags: 0 };
          const res = fpConvert(readScalarFp(vn, fmt), fmt, dstFmt, this.fpcr, exc);
          this.fpsr = (this.fpsr | exc.flags) >>> 0;
          this.setVec(rd, packScalarFp(res, dstFmt));
          this.pc = nextPc;
          continue;
        }
        this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
        break;
      }

      // Scalar FP Immediate: FMOV Hd/Sd/Dd, #imm8
      if (((w & 0xff201fe0) >>> 0) === 0x1e201000) {
        const fmt = fpFmtFromType((w >>> 22) & 3);
        if (!fmt) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const imm8 = (w >>> 13) & 0xff;
        const rd = w & 0x1f;
        this.setVec(rd, packScalarFp(vfpExpandImm(imm8, fmt), fmt));
        this.pc = nextPc;
        continue;
      }

      // Scalar FP Compare: FCMP / FCMPE (register or #0.0)
      if (((w & 0xff20fc00) >>> 0) === 0x1e202000) {
        const fmt = fpFmtFromType((w >>> 22) & 3);
        const rm = (w >>> 16) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const opc2 = w & 0x1f;
        const isZeroCmp = Boolean(opc2 & 0x08);
        const signalAllNans = Boolean(opc2 & 0x10);
        if (!fmt || (opc2 & ~0x18) !== 0 || (isZeroCmp && rm !== 0)) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const vn = this.getVec(rn);
        if (!vn) break;
        let rawB = 0n;
        if (!isZeroCmp) {
          const vm = this.getVec(rm);
          if (!vm) break;
          rawB = readScalarFp(vm, fmt);
        }
        const exc = { flags: 0 };
        this.flags = fpCompare(readScalarFp(vn, fmt), rawB, signalAllNans, fmt, this.fpcr, exc);
        this.flagsKnown = true;
        this.fpsr = (this.fpsr | exc.flags) >>> 0;
        this.pc = nextPc;
        continue;
      }

      // Scalar FP Data-Processing (2 source): FMUL/FDIV/FADD/FSUB/FMAX/FMIN/FMAXNM/FMINNM/FNMUL
      if (((w & 0xff200c00) >>> 0) === 0x1e200800) {
        const fmt = fpFmtFromType((w >>> 22) & 3);
        const rm = (w >>> 16) & 0x1f;
        const opcode = (w >>> 12) & 0xf;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (!fmt || opcode > 8) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const vn = this.getVec(rn);
        const vm = this.getVec(rm);
        if (!vn || !vm) break;
        const rawA = readScalarFp(vn, fmt);
        const rawB = readScalarFp(vm, fmt);
        const exc = { flags: 0 };
        let res = 0n;
        switch (opcode) {
          case 0: res = fpMul(rawA, rawB, false, fmt, this.fpcr, exc); break;
          case 1: res = fpDiv(rawA, rawB, fmt, this.fpcr, exc); break;
          case 2: res = fpAddSub(rawA, rawB, false, fmt, this.fpcr, exc); break;
          case 3: res = fpAddSub(rawA, rawB, true, fmt, this.fpcr, exc); break;
          case 4: res = fpMinMax(rawA, rawB, true, false, fmt, this.fpcr, exc); break;
          case 5: res = fpMinMax(rawA, rawB, false, false, fmt, this.fpcr, exc); break;
          case 6: res = fpMinMax(rawA, rawB, true, true, fmt, this.fpcr, exc); break;
          case 7: res = fpMinMax(rawA, rawB, false, true, fmt, this.fpcr, exc); break;
          case 8: res = fpMul(rawA, rawB, true, fmt, this.fpcr, exc); break;
          default: break;
        }
        this.fpsr = (this.fpsr | exc.flags) >>> 0;
        this.setVec(rd, packScalarFp(res, fmt));
        this.pc = nextPc;
        continue;
      }

      // Scalar FP Conditional Select: FCSEL
      if (((w & 0xff200c00) >>> 0) === 0x1e200c00) {
        const fmt = fpFmtFromType((w >>> 22) & 3);
        const rm = (w >>> 16) & 0x1f;
        const cond = (w >>> 12) & 0xf;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (!fmt) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        if (cond < 0xe && !this.flagsKnown) {
          this.stopReason = HEX_EMU_STOP_REASON.UNINIT_READ;
          break;
        }
        const vSel = evalCond(cond, this.flags) ? this.getVec(rn) : this.getVec(rm);
        if (!vSel) break;
        this.setVec(rd, packScalarFp(readScalarFp(vSel, fmt), fmt));
        this.pc = nextPc;
        continue;
      }

      // Conversion between FP and Integer + FMOV (general GPR <-> FP)
      if (((w & 0x7f20fc00) >>> 0) === 0x1e200000) {
        const sf = (w >>> 31) & 1;
        const ftype = (w >>> 22) & 3;
        const rmode = (w >>> 19) & 3;
        const opcode = (w >>> 16) & 7;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const intBits = sf ? 64 : 32;

        // FMOV Xd, Vn.D[1] (sf=1, ftype=2, rmode=1, opcode=6)
        if (sf === 1 && ftype === 2 && rmode === 1 && opcode === 6) {
          const vn = this.getVec(rn);
          if (!vn) break;
          this.setGpr(rd, readVecLane(vn, 3, 1));
          this.pc = nextPc;
          continue;
        }
        // FMOV Vd.D[1], Xn (sf=1, ftype=2, rmode=1, opcode=7)
        if (sf === 1 && ftype === 2 && rmode === 1 && opcode === 7) {
          const val = this.getGpr(rn);
          const vd = this.getVec(rd);
          if (val === null || !vd) break;
          const out = new Uint8Array(vd);
          writeVecLane(out, 3, 1, val);
          this.setVec(rd, out);
          this.pc = nextPc;
          continue;
        }

        const fmt = fpFmtFromType(ftype);
        if (!fmt) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }

        // FMOV GPR <- FP (rmode=0, opcode=6)
        if (rmode === 0 && opcode === 6) {
          if ((fmt === FP_FMT.S && sf !== 0) || (fmt === FP_FMT.D && sf !== 1)) {
            this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
            break;
          }
          const vn = this.getVec(rn);
          if (!vn) break;
          this.setGpr(rd, readScalarFp(vn, fmt));
          this.pc = nextPc;
          continue;
        }
        // FMOV FP <- GPR (rmode=0, opcode=7)
        if (rmode === 0 && opcode === 7) {
          if ((fmt === FP_FMT.S && sf !== 0) || (fmt === FP_FMT.D && sf !== 1)) {
            this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
            break;
          }
          const val = this.getGpr(rn);
          if (val === null) break;
          this.setVec(rd, packScalarFp(val & fmt.fullMask, fmt));
          this.pc = nextPc;
          continue;
        }
        // SCVTF / UCVTF (rmode=0, opcode=2/3)
        if (rmode === 0 && (opcode === 2 || opcode === 3)) {
          const val = this.getGpr(rn);
          if (val === null) break;
          const exc = { flags: 0 };
          const res = intToFp(val, intBits, opcode === 2, fmt, this.fpcr, exc);
          this.fpsr = (this.fpsr | exc.flags) >>> 0;
          this.setVec(rd, packScalarFp(res, fmt));
          this.pc = nextPc;
          continue;
        }
        // FCVTZS / FCVTZU (rmode=3, opcode=0/1)
        if (rmode === 3 && (opcode === 0 || opcode === 1)) {
          const vn = this.getVec(rn);
          if (!vn) break;
          const exc = { flags: 0 };
          const res = fpToIntTruncSat(readScalarFp(vn, fmt), fmt, intBits, opcode === 0, this.fpcr, exc);
          this.fpsr = (this.fpsr | exc.flags) >>> 0;
          this.setGpr(rd, sf ? res : (res & MASK32));
          this.pc = nextPc;
          continue;
        }
        this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
        break;
      }

      // ======================================================================
      // Advanced SIMD (NEON) integer, bitwise, copy, shift, compare, mem, FP
      // ======================================================================

      // SIMD LD1 / ST1 (multiple structures, no-offset & post-index)
      if (((w & 0xbfbf0000) >>> 0) === 0x0c000000 || ((w & 0xbfa00000) >>> 0) === 0x0c800000) {
        const isPost = Boolean((w >>> 23) & 1);
        const Q = (w >>> 30) & 1;
        const isLoad = Boolean((w >>> 22) & 1);
        const rm = (w >>> 16) & 0x1f;
        const opcode = (w >>> 12) & 0xf;
        const size = (w >>> 10) & 3;
        const rn = (w >>> 5) & 0x1f;
        const rt = w & 0x1f;
        const numRegs = opcode === 7 ? 1 : opcode === 10 ? 2 : opcode === 6 ? 3 : opcode === 2 ? 4 : 0;
        if (numRegs === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const width = Q ? 16 : 8;
        const base = this.getGpr(rn, true);
        if (base === null) break;
        let addr = base;
        let ok = true;
        for (let r = 0; r < numRegs; r++) {
          const regIdx = (rt + r) & 0x1f;
          if (isLoad) {
            const bytes16 = this.readVecBytes(addr, width);
            if (bytes16 === null) { ok = false; break; }
            this.setVec(regIdx, bytes16);
          } else {
            const vec = this.getVec(regIdx);
            if (!vec) { ok = false; break; }
            if (!this.writeVecBytes(addr, vec, width, insnOff)) { ok = false; break; }
          }
          addr = (addr + BigInt(width)) & MASK64;
        }
        if (!ok) break;
        if (isPost) {
          let step = BigInt(numRegs * width);
          if (rm !== 31) {
            const rmVal = this.getGpr(rm);
            if (rmVal === null) break;
            step = rmVal;
          }
          this.setGpr(rn, (base + step) & MASK64, true);
        }
        this.pc = nextPc;
        continue;
      }

      // SIMD Integer ADD / SUB (vector: 8B/16B/4H/8H/2S/4S/2D)
      if (((w & 0x9f20fc00) >>> 0) === 0x0e208400) {
        const Q = (w >>> 30) & 1;
        const isSub = Boolean((w >>> 29) & 1);
        const size = (w >>> 22) & 3;
        if (size === 3 && Q === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const rm = (w >>> 16) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const va = this.getVec(rn);
        const vb = this.getVec(rm);
        if (!va || !vb) break;
        const elemBytes = 1 << size;
        const totalBytes = Q ? 16 : 8;
        const lanes = totalBytes / elemBytes;
        const laneMask = size === 3 ? MASK64 : ((1n << BigInt(elemBytes * 8)) - 1n);
        const out = new Uint8Array(16);
        for (let i = 0; i < lanes; i++) {
          const a = readVecLane(va, size, i);
          const b = readVecLane(vb, size, i);
          writeVecLane(out, size, i, (isSub ? (a - b) : (a + b)) & laneMask);
        }
        this.setVec(rd, out);
        this.pc = nextPc;
        continue;
      }

      // SIMD Bitwise Logic: AND / BIC / ORR / ORN / EOR / BSL / BIT / BIF
      if (((w & 0x9f20fc00) >>> 0) === 0x0e201c00) {
        const Q = (w >>> 30) & 1;
        const U = (w >>> 29) & 1;
        const size = (w >>> 22) & 3;
        const rm = (w >>> 16) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const va = this.getVec(rn);
        const vb = this.getVec(rm);
        if (!va || !vb) break;
        let vd = null;
        if (U === 1 && size >= 1) {
          vd = this.getVec(rd);
          if (!vd) break;
        }
        const lanes = Q ? 16 : 8;
        const out = new Uint8Array(16);
        for (let i = 0; i < lanes; i++) {
          if (U === 0 && size === 0) out[i] = va[i] & vb[i];
          else if (U === 0 && size === 1) out[i] = va[i] & (~vb[i] & 0xff);
          else if (U === 0 && size === 2) out[i] = va[i] | vb[i];
          else if (U === 0 && size === 3) out[i] = va[i] | (~vb[i] & 0xff);
          else if (U === 1 && size === 0) out[i] = va[i] ^ vb[i];
          else if (U === 1 && size === 1) out[i] = (vd[i] & va[i]) | ((~vd[i] & 0xff) & vb[i]);
          else if (U === 1 && size === 2) out[i] = (vb[i] & va[i]) | ((~vb[i] & 0xff) & vd[i]);
          else out[i] = ((~vb[i] & 0xff) & va[i]) | (vb[i] & vd[i]);
        }
        this.setVec(rd, out);
        this.pc = nextPc;
        continue;
      }

      // SIMD Copy: DUP (general), DUP (element), SMOV, UMOV, INS (general), INS (element)
      if (((w & 0x9fe08400) >>> 0) === 0x0e000400) {
        const Q = (w >>> 30) & 1;
        const op = (w >>> 29) & 1;
        const imm5 = (w >>> 16) & 0x1f;
        const imm4 = (w >>> 11) & 0xf;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        const size = ctz5(imm5);

        // INS (element): op=1, Q=1
        if (op === 1 && Q === 1 && size >= 0 && size <= 3) {
          const dstIdx = imm5 >>> (size + 1);
          const srcIdx = imm4 >>> size;
          const vn = this.getVec(rn);
          const vd = this.getVec(rd);
          if (!vn || !vd) break;
          const out = new Uint8Array(vd);
          writeVecLane(out, size, dstIdx, readVecLane(vn, size, srcIdx));
          this.setVec(rd, out);
          this.pc = nextPc;
          continue;
        }

        if (op === 0 && size >= 0 && size <= 3) {
          const idx = imm5 >>> (size + 1);
          const elemBytes = 1 << size;
          const totalBytes = Q ? 16 : 8;
          const lanes = totalBytes / elemBytes;

          // DUP (element): imm4 = 0
          if (imm4 === 0 && !(size === 3 && Q === 0)) {
            const vn = this.getVec(rn);
            if (!vn) break;
            const elem = readVecLane(vn, size, idx);
            const out = new Uint8Array(16);
            for (let i = 0; i < lanes; i++) writeVecLane(out, size, i, elem);
            this.setVec(rd, out);
            this.pc = nextPc;
            continue;
          }
          // DUP (general): imm4 = 1
          if (imm4 === 1 && !(size === 3 && Q === 0)) {
            const val = this.getGpr(rn);
            if (val === null) break;
            const out = new Uint8Array(16);
            for (let i = 0; i < lanes; i++) writeVecLane(out, size, i, val);
            this.setVec(rd, out);
            this.pc = nextPc;
            continue;
          }
          // INS (general): Q=1, imm4 = 3
          if (imm4 === 3 && Q === 1) {
            const val = this.getGpr(rn);
            const vd = this.getVec(rd);
            if (val === null || !vd) break;
            const out = new Uint8Array(vd);
            writeVecLane(out, size, idx, val);
            this.setVec(rd, out);
            this.pc = nextPc;
            continue;
          }
          // SMOV: imm4 = 5 (Q=0: size 0,1 -> 32-bit; Q=1: size 0,1,2 -> 64-bit)
          if (imm4 === 5 && ((Q === 0 && size <= 1) || (Q === 1 && size <= 2))) {
            const vn = this.getVec(rn);
            if (!vn) break;
            const elem = readVecLane(vn, size, idx);
            const signed = signExtendBig(elem, elemBytes * 8);
            this.setGpr(rd, Q ? BigInt.asUintN(64, signed) : BigInt.asUintN(32, signed));
            this.pc = nextPc;
            continue;
          }
          // UMOV: imm4 = 7 (Q=0: size 0,1,2 -> 32-bit; Q=1: size 3 -> 64-bit)
          if (imm4 === 7 && ((Q === 0 && size <= 2) || (Q === 1 && size === 3))) {
            const vn = this.getVec(rn);
            if (!vn) break;
            const elem = readVecLane(vn, size, idx);
            this.setGpr(rd, Q ? (elem & MASK64) : (elem & MASK32));
            this.pc = nextPc;
            continue;
          }
        }
        this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
        break;
      }

      // SIMD Modified Immediate (MOVI / MVNI / FMOV imm) and Immediate Shifts (SHL / USHR / SSHR)
      if (((w & 0x9f800400) >>> 0) === 0x0f000400) {
        const Q = (w >>> 30) & 1;
        const op = (w >>> 29) & 1;
        const immh = (w >>> 19) & 0xf;
        const rd = w & 0x1f;

        if (immh === 0) {
          // MOVI / MVNI / FMOV (vector immediate)
          const abc = (w >>> 16) & 7;
          const cmode = (w >>> 12) & 0xf;
          const o2 = (w >>> 11) & 1;
          const defgh = (w >>> 5) & 0x1f;
          if (o2 !== 0) {
            this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
            break;
          }
          const imm8 = (abc << 5) | defgh;
          let imm64 = null;
          if (op === 0) {
            if ((cmode & 0x9) === 0x0) {
              const w32 = BigInt((imm8 << ((cmode >>> 1) * 8)) >>> 0);
              imm64 = w32 | (w32 << 32n);
            } else if (cmode === 0x8 || cmode === 0xa) {
              const h16 = BigInt((imm8 << (((cmode - 8) >>> 1) * 8)) & 0xffff);
              imm64 = h16 | (h16 << 16n) | (h16 << 32n) | (h16 << 48n);
            } else if (cmode === 0xc || cmode === 0xd) {
              const w32 = cmode === 0xc ? BigInt(((imm8 << 8) | 0xff) >>> 0) : BigInt(((imm8 << 16) | 0xffff) >>> 0);
              imm64 = w32 | (w32 << 32n);
            } else if (cmode === 0xe) {
              const b = BigInt(imm8);
              imm64 = b | (b << 8n) | (b << 16n) | (b << 24n) | (b << 32n) | (b << 40n) | (b << 48n) | (b << 56n);
            } else if (cmode === 0xf) {
              const f32 = vfpExpandImm(imm8, FP_FMT.S);
              imm64 = f32 | (f32 << 32n);
            }
          } else {
            if (cmode === 0xe) {
              let v = 0n;
              for (let bit = 0; bit < 8; bit++) {
                if ((imm8 >>> bit) & 1) v |= (0xffn << BigInt(bit * 8));
              }
              imm64 = v;
            } else if (cmode === 0xf && Q === 1) {
              imm64 = vfpExpandImm(imm8, FP_FMT.D);
            } else if ((cmode & 0x9) === 0x0) {
              const w32 = BigInt((~(imm8 << ((cmode >>> 1) * 8))) >>> 0);
              imm64 = w32 | (w32 << 32n);
            } else if (cmode === 0x8 || cmode === 0xa) {
              const h16 = BigInt((~(imm8 << (((cmode - 8) >>> 1) * 8))) & 0xffff);
              imm64 = h16 | (h16 << 16n) | (h16 << 32n) | (h16 << 48n);
            } else if (cmode === 0xc || cmode === 0xd) {
              const w32 = cmode === 0xc ? BigInt((~((imm8 << 8) | 0xff)) >>> 0) : BigInt((~((imm8 << 16) | 0xffff)) >>> 0);
              imm64 = w32 | (w32 << 32n);
            }
          }
          if (imm64 === null) {
            this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
            break;
          }
          const out = new Uint8Array(16);
          writeVecLane(out, 3, 0, imm64);
          if (Q === 1) writeVecLane(out, 3, 1, imm64);
          this.setVec(rd, out);
          this.pc = nextPc;
          continue;
        }

        // Vector Immediate Shifts: SHL / USHR / SSHR
        const immb = (w >>> 16) & 7;
        const opcode = (w >>> 11) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        let size = 0;
        if (immh & 8) size = 3;
        else if (immh & 4) size = 2;
        else if (immh & 2) size = 1;
        else size = 0;
        if (size === 3 && Q === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const esize = 8 << size;
        const immhb = (immh << 3) | immb;
        const isShl = op === 0 && opcode === 0x0a;
        const isSshr = op === 0 && opcode === 0x00;
        const isUshr = op === 1 && opcode === 0x00;
        if (!isShl && !isSshr && !isUshr) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const vn = this.getVec(rn);
        if (!vn) break;
        const totalBytes = Q ? 16 : 8;
        const lanes = totalBytes / (1 << size);
        const laneMask = size === 3 ? MASK64 : ((1n << BigInt(esize)) - 1n);
        const out = new Uint8Array(16);
        if (isShl) {
          const shift = BigInt(immhb - esize);
          for (let i = 0; i < lanes; i++) {
            writeVecLane(out, size, i, (readVecLane(vn, size, i) << shift) & laneMask);
          }
        } else {
          const shift = BigInt(2 * esize - immhb);
          for (let i = 0; i < lanes; i++) {
            const v = readVecLane(vn, size, i);
            if (isUshr) {
              writeVecLane(out, size, i, (v >> shift) & laneMask);
            } else {
              const s = signExtendBig(v, esize);
              writeVecLane(out, size, i, BigInt.asUintN(esize, s >> shift));
            }
          }
        }
        this.setVec(rd, out);
        this.pc = nextPc;
        continue;
      }

      // SIMD Compare (register): CMEQ / CMGT / CMGE / CMHI / CMHS
      if (
        ((w & 0xbf20fc00) >>> 0) === 0x2e208c00
        || ((w & 0x9f20f400) >>> 0) === 0x0e203400
      ) {
        const Q = (w >>> 30) & 1;
        const U = (w >>> 29) & 1;
        const size = (w >>> 22) & 3;
        const rm = (w >>> 16) & 0x1f;
        const opcode = (w >>> 11) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (size === 3 && Q === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const va = this.getVec(rn);
        const vb = this.getVec(rm);
        if (!va || !vb) break;
        const esize = 8 << size;
        const lanes = (Q ? 16 : 8) / (1 << size);
        const allOnes = size === 3 ? MASK64 : ((1n << BigInt(esize)) - 1n);
        const out = new Uint8Array(16);
        for (let i = 0; i < lanes; i++) {
          const a = readVecLane(va, size, i);
          const b = readVecLane(vb, size, i);
          let cond = false;
          if (opcode === 0x11) {
            cond = a === b;
          } else if (U === 0 && opcode === 0x06) {
            cond = signExtendBig(a, esize) > signExtendBig(b, esize);
          } else if (U === 0 && opcode === 0x07) {
            cond = signExtendBig(a, esize) >= signExtendBig(b, esize);
          } else if (U === 1 && opcode === 0x06) {
            cond = a > b;
          } else if (U === 1 && opcode === 0x07) {
            cond = a >= b;
          }
          writeVecLane(out, size, i, cond ? allOnes : 0n);
        }
        this.setVec(rd, out);
        this.pc = nextPc;
        continue;
      }

      // SIMD Compare (zero): CMEQ #0 / CMGT #0
      if (((w & 0xbf3fec00) >>> 0) === 0x0e208800) {
        const Q = (w >>> 30) & 1;
        const size = (w >>> 22) & 3;
        const isEq = Boolean((w >>> 12) & 1);
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (size === 3 && Q === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const va = this.getVec(rn);
        if (!va) break;
        const esize = 8 << size;
        const lanes = (Q ? 16 : 8) / (1 << size);
        const allOnes = size === 3 ? MASK64 : ((1n << BigInt(esize)) - 1n);
        const out = new Uint8Array(16);
        for (let i = 0; i < lanes; i++) {
          const a = readVecLane(va, size, i);
          const cond = isEq ? (a === 0n) : (signExtendBig(a, esize) > 0n);
          writeVecLane(out, size, i, cond ? allOnes : 0n);
        }
        this.setVec(rd, out);
        this.pc = nextPc;
        continue;
      }

      // SIMD FP: FADD / FSUB / FMUL / FDIV (vector 2S / 4S / 2D)
      if (
        ((w & 0xbf20fc00) >>> 0) === 0x0e20d400
        || ((w & 0xbfa0fc00) >>> 0) === 0x2e20dc00
        || ((w & 0xbfa0fc00) >>> 0) === 0x2e20fc00
      ) {
        const Q = (w >>> 30) & 1;
        const U = (w >>> 29) & 1;
        const sz = (w >>> 22) & 1;
        const rm = (w >>> 16) & 0x1f;
        const rn = (w >>> 5) & 0x1f;
        const rd = w & 0x1f;
        if (sz === 1 && Q === 0) {
          this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
          break;
        }
        const fmt = sz ? FP_FMT.D : FP_FMT.S;
        const laneSize = sz ? 3 : 2;
        const lanes = sz ? 2 : (Q ? 4 : 2);
        const va = this.getVec(rn);
        const vb = this.getVec(rm);
        if (!va || !vb) break;
        const isFsub = U === 0 && Boolean((w >>> 23) & 1);
        const isFdiv = U === 1 && Boolean((w >>> 13) & 1);
        const isFmul = U === 1 && !isFdiv;
        const exc = { flags: 0 };
        const out = new Uint8Array(16);
        for (let i = 0; i < lanes; i++) {
          const a = readVecLane(va, laneSize, i);
          const b = readVecLane(vb, laneSize, i);
          let res;
          if (isFmul) res = fpMul(a, b, false, fmt, this.fpcr, exc);
          else if (isFdiv) res = fpDiv(a, b, fmt, this.fpcr, exc);
          else res = fpAddSub(a, b, isFsub, fmt, this.fpcr, exc);
          writeVecLane(out, laneSize, i, res);
        }
        this.fpsr = (this.fpsr | exc.flags) >>> 0;
        this.setVec(rd, out);
        this.pc = nextPc;
        continue;
      }

      this.stopReason = HEX_EMU_STOP_REASON.UNSUPPORTED_INSN;
      break;
    }

    const dirtySpans = this.extractDirtySpans();
    return {
      engine: 'js',
      stopReason: this.stopReason,
      stepsUsed: this.stepsUsed,
      cowPagesUsed: this.cowPages.size,
      partialRun: this.stopReason !== HEX_EMU_STOP_REASON.RETURN_OK,
      dirtySpans,
      x0: this._isGprInit(0) ? this.gpr[0] : null,
      sp: this.gpr[31],
      flags: { ...this.flags },
      fpcr: this.fpcr >>> 0,
      fpsr: this.fpsr >>> 0,
    };
  }

  extractDirtySpans() {
    const partialFlag = this.stopReason !== HEX_EMU_STOP_REASON.RETURN_OK ? 0x01 : 0x00;
    const sortedPages = Array.from(this.cowPages.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const merged = [];

    for (const [pageBase, page] of sortedPages) {
      let off = 0;
      while (off < HEX_EMU_PAGE_SIZE) {
        const isDirty = Boolean(page.dirtyBitmap[off >> 3] & (1 << (off & 7)));
        if (!isDirty) {
          off++;
          continue;
        }
        const start = off;
        while (off < HEX_EMU_PAGE_SIZE && (page.dirtyBitmap[off >> 3] & (1 << (off & 7)))) {
          off++;
        }
        const segVa = pageBase + BigInt(start);
        const chunk = page.data.slice(start, off);
        const spanWriter = page.writerInsnOffs[start] >= 0 ? (page.writerInsnOffs[start] >>> 0) : 0;
        const prev = merged.length > 0 ? merged[merged.length - 1] : null;
        if (prev && (prev.va + BigInt(prev.totalLen)) === segVa) {
          prev.chunks.push(chunk);
          prev.totalLen += chunk.length;
        } else {
          merged.push({
            va: segVa,
            chunks: [chunk],
            totalLen: chunk.length,
            writerInsnOff: spanWriter,
          });
        }
      }
    }

    const spans = [];
    for (const entry of merged) {
      let raw;
      if (entry.chunks.length === 1) {
        raw = entry.chunks[0];
      } else {
        raw = new Uint8Array(entry.totalLen);
        let pos = 0;
        for (const c of entry.chunks) {
          raw.set(c, pos);
          pos += c.length;
        }
      }
      let strLen = raw.length;
      let nulTerm = false;
      if (strLen > 0 && raw[strLen - 1] === 0) {
        nulTerm = true;
        strLen--;
      }
      let printableCount = 0;
      for (let i = 0; i < strLen; i++) {
        if (isPrintableAscii(raw[i])) printableCount++;
      }
      const isStr = strLen >= 3 && printableCount === strLen;
      const kind = isStr ? HEX_EMU_SPAN_KIND.EMU_STR
        : (raw.length >= 16 && (raw.length % 4 === 0)) ? HEX_EMU_SPAN_KIND.EMU_TABLE
          : HEX_EMU_SPAN_KIND.EMU_RAW;

      spans.push({
        va: entry.va,
        payloadLen: raw.length,
        payload: raw,
        text: isStr ? new TextDecoder().decode(raw.subarray(0, strLen)) : null,
        kind,
        flags: partialFlag | (nulTerm ? 0x02 : 0x00),
        writerInsnOff: entry.writerInsnOff,
      });
    }
    return spans;
  }
}

/**
 * Optional WASM fast-path runner (`hex_arm64_emu_init` + `hex_arm64_emu_run`) for single code-segment runs.
 */
export function runMiniArm64EmuWasm(codeBytes, cfg = {}) {
  const ex = cfg.wasmExports ?? getHexEngineExports(cfg);
  if (
    !ex
    || isRetiredEngine(ex)
    || typeof ex.hex_arm64_emu_init !== 'function'
    || typeof ex.hex_arm64_emu_run !== 'function'
    || typeof ex.hex_deobf_scratch_ptr !== 'function'
    || typeof ex.hex_deobf_scratch_size !== 'function'
  ) {
    recordFallback('EMU_JS_FALLBACK');
    return null;
  }
  try {
    // REG-EMU-SCRATCH-BOUNDS (wasm-loader-dedup-and-async.test.mjs):
    // signed bitwise alignment made a large declared input appear to fit.
    // Check the raw length first, then the aligned length, before touching
    // linear memory. WASM i32 pointers are unsigned JS byte offsets.
    // This path uses the v1 state layout (GPR/NZCV only).
    const scratchSize = ex.hex_deobf_scratch_size() >>> 0;
    const stateSize = EMU_STATE_V1_SIZE;
    const codeLen = codeBytes.length;
    const codeCapacity = scratchSize - stateSize - 16;
    if (!Number.isSafeInteger(codeLen) || codeLen < 0 || codeLen > codeCapacity ||
        Math.ceil(codeLen / 8) * 8 > codeCapacity) {
      recordFallback('EMU_SCRATCH_OOM');
      return null;
    }
    const statePtr = ex.hex_deobf_scratch_ptr() >>> 0;
    const codePtr = Math.ceil((statePtr + stateSize) / 8) * 8;
    const memory = ex.memory.buffer;
    if (codePtr > 0xffffffff || codePtr + codeLen > memory.byteLength) {
      recordFallback('EMU_SCRATCH_OOM');
      return null;
    }
    new Uint8Array(memory, codePtr, codeLen).set(codeBytes);

    const entryVa = BigInt(cfg.entryVa ?? cfg.entry_va ?? 0x10000n);
    const codeVa = BigInt(cfg.codeVa ?? entryVa);
    const stepLimit = cfg.maxSteps ?? cfg.max_steps ?? HEX_EMU_PROFILES.mobile.maxSteps;

    const initStatus = ex.hex_arm64_emu_init(statePtr, entryVa, codeVa, codeLen, stepLimit >>> 0);
    if (initStatus !== 0) {
      recordFallback('EMU_WASM_INIT_ERR');
      return null;
    }

    let result;
    let releaseOk = true;
    try {
      const dv = new DataView(ex.memory.buffer);
      let seededMask = 0;
      let hasZeroSeededGpr = false;
      if ((cfg.flags ?? 0) & 0x04) {
        const val = BigInt(cfg.arg0Val ?? cfg.arg0_val ?? 0n) & MASK64;
        dv.setBigUint64(statePtr + 0, val, true);
        seededMask |= 1;
        if (val === 0n) hasZeroSeededGpr = true;
      }
      if (cfg.initialRegs) {
        for (const [k, v] of Object.entries(cfg.initialRegs)) {
          const idx = Number(k);
          if (Number.isInteger(idx) && idx >= 0 && idx < 31) {
            const val = BigInt(v) & MASK64;
            dv.setBigUint64(statePtr + idx * 8, val, true);
            seededMask |= (1 << idx);
            if (val === 0n) hasZeroSeededGpr = true;
          } else if (idx === 31) {
            dv.setBigUint64(statePtr + 0xf8, BigInt(v) & MASK64, true);
            seededMask |= (1 << 31);
          }
        }
      }
      if (seededMask !== 0) {
        if (typeof ex.hex_arm64_emu_set_gpr_init_mask === 'function') {
          ex.hex_arm64_emu_set_gpr_init_mask(statePtr, seededMask >>> 0);
        } else if (hasZeroSeededGpr) {
          recordFallback('EMU_ZERO_SEED_FALLBACK');
          return null;
        }
      }

      ex.hex_arm64_emu_run(statePtr, codePtr, codeLen);

      const dvOut = new DataView(ex.memory.buffer);
      const x0 = dvOut.getBigUint64(statePtr + 0, true);
      const sp = dvOut.getBigUint64(statePtr + 0xf8, true);
      const nzcv = dvOut.getUint32(statePtr + 0x108, true);
      const stepCount = dvOut.getUint32(statePtr + 0x10c, true);
      const faultCode = dvOut.getUint32(statePtr + 0x114, true);

      result = {
        engine: /** @type {const} */ ('wasm'),
        stopReason: faultCode === 1
          ? HEX_EMU_STOP_REASON.RETURN_OK
          : faultCode === 2
          ? HEX_EMU_STOP_REASON.STEP_LIMIT
          : (faultCode === 3 || faultCode === 4)
            ? HEX_EMU_STOP_REASON.UNINIT_READ
            : HEX_EMU_STOP_REASON.UNSUPPORTED_INSN,
        faultCode,
        stepsUsed: stepCount,
        cowPagesUsed: 0,
        partialRun: faultCode !== 1,
        dirtySpans: [],
        x0,
        sp,
        flags: {
          N: (nzcv >>> 31) & 1,
          Z: (nzcv >>> 30) & 1,
          C: (nzcv >>> 29) & 1,
          V: (nzcv >>> 28) & 1,
        },
      };
    } catch (err) {
      recordBridgeFailure(ex, 'EMU_WASM_EXCEPTION', err);
      return null;
    } finally {
      if (!isRetiredEngine(ex) && typeof ex.hex_arm64_emu_release === 'function') {
        try {
          ex.hex_arm64_emu_release(statePtr);
        } catch (err) {
          releaseOk = false;
          recordBridgeFailure(ex, 'EMU_WASM_RELEASE', err);
        }
      }
    }
    if (!releaseOk) return null;
    recordWasmCall('mini_arm64_emu');
    return result;
  } catch (err) {
    recordBridgeFailure(ex, 'EMU_WASM_EXCEPTION', err);
    return null;
  }
}

export function runMiniArm64Emu(segs, stubs, cfg = {}) {
  const seg0 = segs[0];
  const seg0MemSize = seg0?.memsz ?? seg0?.size ?? seg0?.bytes?.length ?? 0;
  const seg0Prot = seg0?.prot ?? (HEX_EMU_PROT.R | HEX_EMU_PROT.X);
  if (
    cfg.preferWasm
    && segs.length === 1
    && (!stubs || stubs.length === 0)
    && seg0?.bytes
    && (seg0Prot & HEX_EMU_PROT.X)
    && !(seg0MemSize > seg0.bytes.length)
  ) {
    const wasmRes = runMiniArm64EmuWasm(seg0.bytes, { ...cfg, codeVa: seg0.va });
    if (wasmRes !== null && wasmRes.faultCode !== 5) return wasmRes;
  }
  const emu = new MiniArm64Emu(segs, stubs, cfg);
  return emu.run();
}
