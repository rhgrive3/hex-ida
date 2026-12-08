"""Advanced SIMD (NEON) and fused multiply-add semantics for the lifter.

Covered encoding groups (each tagged with its own validation class and
differentially tested against Unicorn in smt/validate.py like every other
class):

  FMADD       scalar FMADD/FMSUB/FNMADD/FNMSUB (single, double), incl. the
              ARM NaN rules (operand negation before NaN processing; a quiet
              NaN addend with an inf*0 product gives the default NaN)
  SIMD_INT3   vector ADD/SUB, SQADD/UQADD/SQSUB/UQSUB, MUL/MLA/MLS,
              CMTST/CMEQ/CMGT/CMHI/CMGE/CMHS, AND/BIC/ORR/ORN/EOR/BSL/BIT/BIF
  SIMD_FP3    vector FADD/FSUB/FMUL (per-lane scalar semantics)
  SIMD_SHIFT  SSHR/USHR/SHL by immediate
  SIMD_MODIMM MOVI/MVNI/ORR/BIC (vector, immediate), FMOV (vector, immediate)
  SIMD_COPY   DUP (element, general), SMOV, UMOV, INS (general, element)
  SIMD_EXT    EXT

The 64-bit (Q=0) forms zero the upper half of the destination.
"""
from __future__ import annotations

import z3

from . import a64
from .a64 import Unsupported, bits, bv


def _lanes(v, esize, n):
    return [z3.Extract(esize * (i + 1) - 1, esize * i, v) for i in range(n)]


def _join(lanes, total=128):
    v = z3.Concat(*reversed(lanes)) if len(lanes) > 1 else lanes[0]
    if v.size() < total:
        v = z3.ZeroExt(total - v.size(), v)
    return z3.simplify(v)


def _sat_add(a, b, e, signed, sub=False):
    if signed:
        wa, wb = z3.SignExt(1, a), z3.SignExt(1, b)
        r = wa - wb if sub else wa + wb
        hi, lo = (1 << (e - 1)) - 1, -(1 << (e - 1))
        return z3.If(r > bv(hi, e + 1), bv(hi, e), z3.If(r < bv(lo, e + 1), bv(lo, e), z3.Extract(e - 1, 0, r)))
    wa, wb = z3.ZeroExt(1, a), z3.ZeroExt(1, b)
    r = wa - wb if sub else wa + wb
    if sub:
        return z3.If(z3.ULT(a, b), bv(0, e), z3.Extract(e - 1, 0, r))
    return z3.If(z3.Extract(e, e, r) == 1, bv((1 << e) - 1, e), z3.Extract(e - 1, 0, r))


def fp_muladd(addend, op1, op2, w):
    fa, f1, f2 = a64.to_fp(addend, w), a64.to_fp(op1, w), a64.to_fp(op2, w)
    r = z3.fpFMA(z3.RNE(), f1, f2, fa)
    res = z3.If(z3.fpIsNaN(r), bv(a64.DEFAULT_NAN[w], w), a64.from_fp(r, w))
    res = a64.nan_propagate([addend, op1, op2], w, res)
    inf_zero = z3.Or(z3.And(z3.fpIsInf(f1), z3.fpIsZero(f2)), z3.And(z3.fpIsZero(f1), z3.fpIsInf(f2)))
    qnan_a = z3.And(a64.fp_is_nan_bits(addend, w), z3.Not(a64.fp_is_snan_bits(addend, w)))
    return z3.If(z3.And(qnan_a, inf_zero), bv(a64.DEFAULT_NAN[w], w), res)


def _expand_imm(op, cmode, imm8):
    c = cmode >> 1
    if c == 0:
        return imm8 * 0x0000000100000001
    if c == 1:
        return (imm8 << 8) * 0x0000000100000001
    if c == 2:
        return (imm8 << 16) * 0x0000000100000001
    if c == 3:
        return (imm8 << 24) * 0x0000000100000001
    if c == 4:
        return imm8 * 0x0001000100010001
    if c == 5:
        return (imm8 << 8) * 0x0001000100010001
    if c == 6:
        v = ((imm8 << 8) | 0xFF) if (cmode & 1) == 0 else ((imm8 << 16) | 0xFFFF)
        return v * 0x0000000100000001
    # c == 7
    if (cmode & 1) == 0 and op == 0:
        return imm8 * 0x0101010101010101
    if (cmode & 1) == 0 and op == 1:
        out = 0
        for k in range(8):
            if (imm8 >> k) & 1:
                out |= 0xFF << (8 * k)
        return out
    if (cmode & 1) == 1 and op == 0:
        a, b, rest = imm8 >> 7, (imm8 >> 6) & 1, imm8 & 0x3F
        f = (a << 31) | ((b ^ 1) << 30) | ((0x1F if b else 0) << 25) | (rest << 19)
        return f * 0x0000000100000001
    a, b, rest = imm8 >> 7, (imm8 >> 6) & 1, imm8 & 0x3F
    return (a << 63) | ((b ^ 1) << 62) | ((0xFF if b else 0) << 54) | (rest << 48)


def simd(ex, st, w, nxt):
    rd, rn, rm = w & 31, (w >> 5) & 31, (w >> 16) & 31
    Q, U = bits(w, 30, 30), bits(w, 29, 29)
    total = 128 if Q else 64

    def finish(cls, val):
        ex.sv(st, rd, val)
        st.classes.add(cls)
        st.pc = nxt
        return None

    # ---------------- scalar fused multiply-add
    if (w & 0xFF000000) == 0x1F000000:
        ftype = bits(w, 23, 22)
        W = {0: 32, 1: 64}.get(ftype)
        if W is None:
            raise Unsupported(w, "half-precision fma")
        o1, o0, ra = bits(w, 21, 21), bits(w, 15, 15), bits(w, 14, 10)
        a, n, m = ex.gv(st, ra, W), ex.gv(st, rn, W), ex.gv(st, rm, W)
        sign = bv(1 << (W - 1), W)
        if o1:
            a = a ^ sign
        if o0 != o1:
            n = n ^ sign
        return finish("FMADD", fp_muladd(a, n, m, W))

    # ---------------- three same
    if (w & 0x9F200400) == 0x0E200400:
        size, opcode = bits(w, 23, 22), bits(w, 15, 11)
        A, B = ex.gv(st, rn, 128), ex.gv(st, rm, 128)
        if opcode in (0b11010, 0b11011):  # FP: FADD/FSUB (U0), FMUL (U1, 11011)
            sz, hi = bits(w, 22, 22), bits(w, 23, 23)
            E = 64 if sz else 32
            if sz and not Q:
                raise Unsupported(w, "reserved")
            if opcode == 0b11010 and U == 0:
                op = "sub" if hi else "add"
            elif opcode == 0b11011 and U == 1 and hi == 0:
                op = "mul"
            else:
                raise Unsupported(w, "simd fp three-same")
            n = total // E
            r = [a64.fp_binop(op, x, y, E) for x, y in zip(_lanes(A, E, n), _lanes(B, E, n))]
            return finish("SIMD_FP3", _join(r))
        if opcode == 0b00011:  # logical
            a, b = z3.Extract(total - 1, 0, A), z3.Extract(total - 1, 0, B)
            d = z3.Extract(total - 1, 0, ex.gv(st, rd, 128))
            if U == 0:
                r = [a & b, a & ~b, a | b, a | ~b][size]
            else:
                r = [a ^ b, (d & a) | (~d & b), (a & b) | (d & ~b), (a & ~b) | (d & b)][size]
            return finish("SIMD_INT3", z3.ZeroExt(128 - total, r) if total < 128 else r)
        E = 8 << size
        if E == 64 and not Q:
            raise Unsupported(w, "reserved")
        n = total // E
        la, lb = _lanes(A, E, n), _lanes(B, E, n)
        if opcode == 0b10000:
            r = [x - y if U else x + y for x, y in zip(la, lb)]
        elif opcode in (0b00001, 0b00101):
            r = [_sat_add(x, y, E, signed=not U, sub=opcode == 0b00101) for x, y in zip(la, lb)]
        elif opcode == 0b10011 and U == 0 and E < 64:
            r = [x * y for x, y in zip(la, lb)]
        elif opcode == 0b10010 and E < 64:
            ld = _lanes(ex.gv(st, rd, 128), E, n)
            r = [d - x * y if U else d + x * y for d, x, y in zip(ld, la, lb)]
        elif opcode in (0b10001, 0b00110, 0b00111):
            ones, zero = bv((1 << E) - 1, E), bv(0, E)
            if opcode == 0b10001:
                c = [x == y if U else (x & y) != 0 for x, y in zip(la, lb)]
            elif opcode == 0b00110:
                c = [z3.UGT(x, y) if U else x > y for x, y in zip(la, lb)]
            else:
                c = [z3.UGE(x, y) if U else x >= y for x, y in zip(la, lb)]
            r = [z3.If(k, ones, zero) for k in c]
        else:
            raise Unsupported(w, "simd three-same")
        return finish("SIMD_INT3", _join(r))

    # ---------------- modified immediate (before shift-by-immediate: immh == 0)
    if (w & 0x9FF80400) == 0x0F000400:
        op, cmode = bits(w, 29, 29), bits(w, 15, 12)
        imm8 = (bits(w, 18, 16) << 5) | bits(w, 9, 5)
        if cmode == 0b1111 and op == 1 and not Q:
            raise Unsupported(w, "reserved")
        if bits(w, 11, 11):
            raise Unsupported(w, "fp16 fmov")
        imm = _expand_imm(op, cmode, imm8)
        imm128 = imm | (imm << 64) if Q else imm
        if cmode == 0b1110 or cmode == 0b1111 or (cmode & 0b1110) == 0b1100 or (cmode & 0b1001) == 0 \
                or (cmode & 0b1101) == 0b1000:
            # MOVI / MVNI / FMOV (immediate)
            inv = op == 1 and cmode not in (0b1110, 0b1111)
            val = (~imm128) & ((1 << total) - 1) if inv else imm128
            return finish("SIMD_MODIMM", bv(val, 128))
        # ORR / BIC (immediate): cmode 0xx1, 10x1
        d = z3.Extract(total - 1, 0, ex.gv(st, rd, 128))
        k = bv(imm128, total)
        r = d & ~k if op else d | k
        return finish("SIMD_MODIMM", z3.ZeroExt(128 - total, r) if total < 128 else r)

    # ---------------- shift by immediate
    if (w & 0x9F800400) == 0x0F000400:
        immh, immb, opcode = bits(w, 22, 19), bits(w, 18, 16), bits(w, 15, 11)
        if not immh:
            raise Unsupported(w, "reserved zero shift immediate")
        if (immh & 8) and not Q:
            raise Unsupported(w, "reserved")
        E = 8 << (immh.bit_length() - 1)
        v = (immh << 3) | immb
        n = total // E
        la = _lanes(ex.gv(st, rn, 128), E, n)
        if opcode == 0b00000:
            sh = 2 * E - v
            r = [z3.LShR(x, sh) if U else x >> sh for x in la] if sh < E else \
                [bv(0, E) if U else x >> (E - 1) for x in la]
        elif opcode == 0b01010 and U == 0:
            sh = v - E
            r = [x << sh for x in la]
        else:
            raise Unsupported(w, "simd shift-by-immediate")
        return finish("SIMD_SHIFT", _join(r))

    # ---------------- copy
    if (w & 0x9FE08400) == 0x0E000400:
        imm5, imm4 = bits(w, 20, 16), bits(w, 14, 11)
        if imm5 & 0xF == 0:
            raise Unsupported(w, "reserved")
        sz = (imm5 & -imm5).bit_length() - 1
        E = 8 << sz
        idx = imm5 >> (sz + 1)
        V = ex.gv(st, rn, 128)
        if U == 1:  # INS (element)
            if not Q:
                raise Unsupported(w, "reserved")
            src = z3.Extract(E * ((imm4 >> sz) + 1) - 1, E * (imm4 >> sz), V)
            ld = _lanes(ex.gv(st, rd, 128), E, 128 // E)
            ld[idx] = src
            return finish("SIMD_COPY", _join(ld))
        if imm4 == 0b0000:  # DUP (element)
            if E == 64 and not Q:
                raise Unsupported(w, "reserved")
            src = z3.Extract(E * (idx + 1) - 1, E * idx, V)
            return finish("SIMD_COPY", _join([src] * (total // E)))
        if imm4 == 0b0001:  # DUP (general)
            if E == 64 and not Q:
                raise Unsupported(w, "reserved")
            src = z3.Extract(E - 1, 0, ex.gx(st, rn, 64))
            return finish("SIMD_COPY", _join([src] * (total // E)))
        if imm4 in (0b0101, 0b0111):  # SMOV / UMOV
            src = z3.Extract(E * (idx + 1) - 1, E * idx, V)
            if imm4 == 0b0111:
                if (E == 64) != bool(Q):
                    raise Unsupported(w, "reserved umov")
                val = z3.ZeroExt(64 - E, src) if E < 64 else src
            else:
                if E == 64 or (E == 32 and not Q):
                    raise Unsupported(w, "reserved smov")
                val = z3.SignExt((64 if Q else 32) - E, src)
                if not Q:
                    val = z3.ZeroExt(32, val)
            ex.sx(st, rd, val)
            st.classes.add("SIMD_COPY")
            st.pc = nxt
            return None
        if imm4 == 0b0011 and Q:  # INS (general)
            src = z3.Extract(E - 1, 0, ex.gx(st, rn, 64))
            ld = _lanes(ex.gv(st, rd, 128), E, 128 // E)
            ld[idx] = src
            return finish("SIMD_COPY", _join(ld))
        raise Unsupported(w, "simd copy")

    # ---------------- EXT
    if (w & 0xBFE08400) == 0x2E000000:
        imm4 = bits(w, 14, 11)
        if not Q and imm4 & 8:
            raise Unsupported(w, "reserved")
        a = z3.Extract(total - 1, 0, ex.gv(st, rn, 128))
        b = z3.Extract(total - 1, 0, ex.gv(st, rm, 128))
        cat = z3.Concat(b, a)
        r = z3.Extract(8 * imm4 + total - 1, 8 * imm4, cat)
        return finish("SIMD_EXT", z3.ZeroExt(128 - total, r) if total < 128 else r)
    return NotImplemented

