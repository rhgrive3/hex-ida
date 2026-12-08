"""AArch64 instruction semantics in Z3 (integer, memory, branches, scalar FP).

Each supported encoding class has a name (`CLASS_*`). The lifter is never
trusted blindly: smt/validate.py differentially tests every class against
Unicorn on random operands, and a proof that touches a class which has not
passed validation is downgraded to `unproven`.

FP semantics follow the ARM pseudocode under the default FPCR (RNE, no
flush-to-zero, no default-NaN): NaN propagation (first signalling, then
first quiet operand, quietened) and saturating float->int conversions are
modelled bit-exactly so that results can be compared as bit patterns.
"""
from __future__ import annotations

import z3

M64 = (1 << 64) - 1


class Unsupported(Exception):
    def __init__(self, word, why="unsupported"):
        super().__init__(f"{word:#010x}: {why}")
        self.word = word
        self.why = why


def bv(v, w):
    return z3.BitVecVal(v & ((1 << w) - 1), w)


def bits(w, hi, lo):
    return (w >> lo) & ((1 << (hi - lo + 1)) - 1)


def sext(v, w):
    v &= (1 << w) - 1
    return v - (1 << w) if v >> (w - 1) else v


def ror_int(x, r, w):
    r %= w
    return ((x >> r) | (x << (w - r))) & ((1 << w) - 1)


def decode_bit_masks(n, imms, immr, immediate, datasize):
    combined = (n << 6) | (~imms & 0x3F)
    if combined == 0:
        raise ValueError("reserved")
    length = combined.bit_length() - 1
    if length < 1:
        raise ValueError("reserved")
    levels = (1 << length) - 1
    if immediate and (imms & levels) == levels:
        raise ValueError("reserved")
    s, r = imms & levels, immr & levels
    diff = (s - r) & levels
    esize = 1 << length
    d = diff
    welem = (1 << (s + 1)) - 1
    telem = (1 << (d + 1)) - 1
    wmask_e = ror_int(welem, r, esize)
    wmask = tmask = 0
    for k in range(datasize // esize):
        wmask |= wmask_e << (k * esize)
        tmask |= telem << (k * esize)
    return wmask, tmask


# --------------------------------------------------------------------- flags

def add_with_carry(x, y, carry_in, w):
    """Returns (result, N, Z, C, V); carry_in is a 1-bit bit-vector."""
    wide_u = z3.ZeroExt(1, x) + z3.ZeroExt(1, y) + z3.ZeroExt(w, carry_in)
    wide_s = z3.SignExt(1, x) + z3.SignExt(1, y) + z3.ZeroExt(w, carry_in)
    res = z3.Extract(w - 1, 0, wide_u)
    n = z3.Extract(w - 1, w - 1, res) == 1
    zf = res == 0
    c = z3.Extract(w, w, wide_u) == 1
    v = z3.SignExt(1, res) != wide_s
    return res, n, zf, c, v


def cond_holds(st, cond):
    n, zf, c, v = st.n, st.z, st.c, st.v
    base = cond >> 1
    if base == 0:
        r = zf
    elif base == 1:
        r = c
    elif base == 2:
        r = n
    elif base == 3:
        r = v
    elif base == 4:
        r = z3.And(c, z3.Not(zf))
    elif base == 5:
        r = n == v
    elif base == 6:
        r = z3.And(n == v, z3.Not(zf))
    else:
        return z3.BoolVal(True)
    return z3.Not(r) if (cond & 1) and cond != 15 else r


# ------------------------------------------------------------------- FP model

FP_SORT = {32: z3.Float32(), 64: z3.Float64()}
DEFAULT_NAN = {32: 0x7FC00000, 64: 0x7FF8000000000000}
QUIET_BIT = {32: 1 << 22, 64: 1 << 51}


def fp_is_nan_bits(b, w):
    exp_mask = {32: 0x7F800000, 64: 0x7FF0000000000000}[w]
    frac_mask = {32: 0x007FFFFF, 64: 0x000FFFFFFFFFFFFF}[w]
    return z3.And(b & exp_mask == exp_mask, b & frac_mask != 0)


def fp_is_snan_bits(b, w):
    return z3.And(fp_is_nan_bits(b, w), b & QUIET_BIT[w] == 0)


def to_fp(b, w):
    return z3.fpBVToFP(b, FP_SORT[w])


def from_fp(f, w):
    return z3.fpToIEEEBV(f)


def fp_binop(op, a, b, w):
    rne = z3.RNE()
    fa, fb = to_fp(a, w), to_fp(b, w)
    if op == "add":
        r = z3.fpAdd(rne, fa, fb)
    elif op == "sub":
        r = z3.fpSub(rne, fa, fb)
    elif op == "mul":
        r = z3.fpMul(rne, fa, fb)
    elif op == "div":
        r = z3.fpDiv(rne, fa, fb)
    elif op == "nmul":
        # FNMUL = FPNeg(FPMul(a, b)): the negation also applies to a
        # propagated or default NaN (sign bit flipped), so negate the bits.
        return fp_binop("mul", a, b, w) ^ bv(1 << (w - 1), w)
    else:
        raise ValueError(op)
    res = z3.If(z3.fpIsNaN(r), bv(DEFAULT_NAN[w], w), from_fp(r, w))
    return nan_propagate([a, b], w, res)


def nan_propagate(ops, w, otherwise):
    q = QUIET_BIT[w]
    out = otherwise
    # Priority (highest last applied): first sNaN, second sNaN, first qNaN, second qNaN.
    for o in reversed(ops):
        out = z3.If(fp_is_nan_bits(o, w), o | q, out)
    for o in reversed(ops):
        out = z3.If(fp_is_snan_bits(o, w), o | q, out)
    return out


def fp_minmax(op, a, b, w):
    fa, fb = to_fp(a, w), to_fp(b, w)
    if op in ("max", "min"):
        # FMAX/FMIN: NaN operands propagate; +0 > -0.
        big = z3.If(z3.fpGT(fa, fb), a, z3.If(z3.fpLT(fa, fb), b,
                                              z3.If(z3.fpIsNegative(fa), b, a)))
        small = z3.If(z3.fpLT(fa, fb), a, z3.If(z3.fpGT(fa, fb), b,
                                                z3.If(z3.fpIsNegative(fa), a, b)))
        return nan_propagate([a, b], w, big if op == "max" else small)
    raise Unsupported(0, "fp minnm/maxnm")


def fp_cmp_flags(a, b, w):
    fa, fb = to_fp(a, w), to_fp(b, w)
    un = z3.Or(fp_is_nan_bits(a, w), fp_is_nan_bits(b, w))
    eq = z3.fpEQ(fa, fb)
    lt = z3.fpLT(fa, fb)
    n = z3.And(z3.Not(un), lt)
    zf = z3.And(z3.Not(un), eq)
    c = z3.Or(un, z3.Not(lt))
    v = un
    return n, zf, c, v


def fp_to_int(a, w, iw, signed, rm):
    f = to_fp(a, w)
    if signed:
        hi = z3.fpLEQ(z3.FPVal(2.0 ** (iw - 1), FP_SORT[w]), z3.fpRoundToIntegral(rm, f))
        lo = z3.fpLT(z3.fpRoundToIntegral(rm, f), z3.FPVal(-(2.0 ** (iw - 1)), FP_SORT[w]))
        conv = z3.fpToSBV(rm, f, z3.BitVecSort(iw))
        return z3.If(z3.fpIsNaN(f), bv(0, iw), z3.If(hi, bv((1 << (iw - 1)) - 1, iw),
                                                       z3.If(lo, bv(1 << (iw - 1), iw), conv)))
    hi = z3.fpLEQ(z3.FPVal(2.0 ** iw, FP_SORT[w]), z3.fpRoundToIntegral(rm, f))
    lo = z3.fpLT(z3.fpRoundToIntegral(rm, f), z3.FPVal(0.0, FP_SORT[w]))
    conv = z3.fpToUBV(rm, f, z3.BitVecSort(iw))
    return z3.If(z3.fpIsNaN(f), bv(0, iw), z3.If(hi, bv((1 << iw) - 1, iw), z3.If(lo, bv(0, iw), conv)))


def int_to_fp(x, w, signed):
    f = z3.fpSignedToFP(z3.RNE(), x, FP_SORT[w]) if signed else z3.fpUnsignedToFP(z3.RNE(), x, FP_SORT[w])
    return from_fp(f, w)


def fp_convert(a, wfrom, wto):
    f = to_fp(a, wfrom)
    r = from_fp(z3.fpFPToFP(z3.RNE(), f, FP_SORT[wto]), wto)
    # NaN: keep sign and the most significant payload bits, quietened.
    sign = z3.Extract(wfrom - 1, wfrom - 1, a)
    if wfrom == 64 and wto == 32:
        payload = z3.Extract(50, 29, a)
        nan = z3.Concat(sign, bv(0xFF, 8), bv(1, 1), payload)
    else:
        payload = z3.Extract(21, 0, a)
        nan = z3.Concat(sign, bv(0x7FF, 11), bv(1, 1), payload, bv(0, 29))
    return z3.If(fp_is_nan_bits(a, wfrom), nan, r)


ROUND = {"n": z3.RNE(), "p": z3.RTP(), "m": z3.RTN(), "z": z3.RTZ(), "a": z3.RNA()}
