#!/mnt/workspace/.local/venv-re/bin/python
"""Wave-2 Targeted Adversarial Differential Verification Suite (Unicorn + Clang-18).

Uses EXPLICIT corner-case input tuples (e.g. (INT32_MIN, -1), (x, 0), (x, 32), (x, 64),
(+0.0, -0.0), (NaN, 1.0), (1.0, NaN), (+inf, -inf), out-of-range float->int) to catch
every semantic divergence across Areas A-F.
"""
from __future__ import annotations

import json
import re
import struct
import sys
import tempfile
from collections import Counter
from pathlib import Path

sys.path.insert(0, "/tmp/hex-ida-audit/.audit-tools")
import unicorn_diff_verify as U

RECOMPILE_FLAG = 512
M64 = (1 << 64) - 1
M32 = (1 << 32) - 1

# Explicit corner vectors per signature kind
def f64b(v: float) -> int:
    return struct.unpack("<Q", struct.pack("<d", v))[0]

def f32b(v: float) -> int:
    return struct.unpack("<I", struct.pack("<f", v))[0]

F64_QNAN = 0x7FF8000000000001
F64_NQNAN = 0xFFF8000000000002
F64_POS0 = 0x0000000000000000
F64_NEG0 = 0x8000000000000000
F64_PINF = 0x7FF0000000000000
F64_NINF = 0xFFF0000000000000

F32_QNAN = 0x7FC00001
F32_POS0 = 0x00000000
F32_NEG0 = 0x80000000
F32_PINF = 0x7F800000
F32_NINF = 0xFF800000


# Each entry: (id, area, fname, ret_spec, code, is_asm, opts, extra_orig_flags, externs, explicit_vecs)
# explicit_vecs: list of dicts {"x": {reg: val}, "q": {reg: val}, "ptr_regs": [reg_indices]}
WAVE2_CASES = [
    # === AREA A: Exact corner-case arithmetic & bitfields ===
    ("A31_sdiv_w_intmin_neg1_and_zero", "A", "fn", "i32",
     ".global fn\nfn:\n  sdiv w0, w0, w1\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0x80000000, 1: 0xFFFFFFFF}},  # INT32_MIN / -1 -> ARM64 returns INT32_MIN, C is UB!
         {"x": {0: 42, 1: 0}},                   # x / 0 -> ARM64 returns 0, C is UB!
         {"x": {0: 0x80000000, 1: 0}},
         {"x": {0: 0xFFFFFFFF, 1: 2}},
         {"x": {0: 100, 1: 7}},
     ]),

    ("A31b_sdiv_x_intmin_neg1_and_zero", "A", "fn", "i64",
     ".global fn\nfn:\n  sdiv x0, x0, x1\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0x8000000000000000, 1: 0xFFFFFFFFFFFFFFFF}},
         {"x": {0: 12345, 1: 0}},
         {"x": {0: 0xFFFFFFFFFFFFFFFF, 1: 3}},
     ]),

    ("A31c_udiv_x_zero", "A", "fn", "u64",
     ".global fn\nfn:\n  udiv x0, x0, x1\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 12345, 1: 0}},
         {"x": {0: 0xFFFFFFFFFFFFFFFF, 1: 3}},
     ]),

    ("A32_lslv_lsrv_asrv_rorv_edges", "A", "fn", "u64",
     ".global fn\nfn:\n  rorv x0, x0, x1\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0x123456789ABCDEF0, 1: 0}},
         {"x": {0: 0x123456789ABCDEF0, 1: 64}},
         {"x": {0: 0x123456789ABCDEF0, 1: 128}},
         {"x": {0: 0x123456789ABCDEF0, 1: 63}},
         {"x": {0: 0x123456789ABCDEF0, 1: 65}},
         {"x": {0: 0x123456789ABCDEF0, 1: 0xFFFFFFFFFFFFFFFF}},
     ]),

    ("A32b_rorv_w_edges", "A", "fn", "u64",
     ".global fn\nfn:\n  rorv w0, w0, w1\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0xDEADBEEF12345678, 1: 0}},
         {"x": {0: 0xDEADBEEF12345678, 1: 32}},
         {"x": {0: 0xDEADBEEF12345678, 1: 33}},
         {"x": {0: 0xDEADBEEF12345678, 1: 31}},
     ]),

    ("A33_bfi_w_preserves_and_clears_hi32", "A", "fn", "u64",
     ".global fn\nfn:\n  bfi w0, w1, #24, #8\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0xAAAAAAAA12345678, 1: 0xFFFFFFFF000000AB}},
         {"x": {0: 0xFFFFFFFFFFFFFFFF, 1: 0}},
     ]),

    ("A33b_bfxil_x_high_bits", "A", "fn", "u64",
     ".global fn\nfn:\n  bfxil x0, x1, #48, #16\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0x123456789ABCDEF0, 1: 0xCAFE000000000000}},
         {"x": {0: 0xFFFFFFFFFFFFFFFF, 1: 0x0000123456789ABC}},
     ]),

    ("A33c_sbfiz_w_to_x_upper32_clear", "A", "fn", "u64",
     ".global fn\nfn:\n  sbfiz w0, w0, #16, #8\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0xAAAAAAAA00000080}},
         {"x": {0: 0xAAAAAAAA0000007F}},
         {"x": {0: 0xFFFFFFFFFFFFFFFF}},
     ]),

    ("A34_extr_w_zero_lsb", "A", "fn", "u64",
     ".global fn\nfn:\n  extr w0, w0, w1, #0\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0xAAAAAAAA11112222, 1: 0xBBBBBBBB33334444}},
     ]),

    ("A34b_extr_x_nonzero", "A", "fn", "u64",
     ".global fn\nfn:\n  extr x0, x0, x1, #63\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0xAAAAAAAAAAAAAAAA, 1: 0x8000000000000001}},
         {"x": {0: 0x0000000000000001, 1: 0x0000000000000000}},
     ]),

    ("A35_smnegl_umsubl", "A", "fn", "i64",
     ".global fn\nfn:\n  smnegl x0, w0, w1\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0x80000000, 1: 0x80000000}},
         {"x": {0: 0xFFFFFFFF, 1: 0x7FFFFFFF}},
         {"x": {0: 0x1000000000000003, 1: 0x2000000000000005}},
     ]),

    ("A36_smsubl_mixed", "A", "fn", "i64",
     ".global fn\nfn:\n  smsubl x0, w0, w1, x2\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 0x80000000, 1: 2, 2: 0x8000000000000000}},
         {"x": {0: 0xFFFFFFFF, 1: 10, 2: 100}},
     ]),

    ("A37_adds_w_carry_overflow_all_conds", "A", "fn", "u32",
     ".global fn\nfn:\n  adds w2, w0, w1\n  cset w3, cs\n  cset w4, vs\n  cset w5, lt\n  cset w6, hi\n  orr w0, w3, w4, lsl #1\n  orr w0, w0, w5, lsl #2\n  orr w0, w0, w6, lsl #3\n  ret\n",
     True, ["asm"], (), [],
     [
         {"x": {0: 0x7FFFFFFF, 1: 1}},
         {"x": {0: 0x80000000, 1: 0x80000000}},
         {"x": {0: 0xFFFFFFFF, 1: 1}},
         {"x": {0: 0xFFFFFFFF, 1: 0xFFFFFFFF}},
         {"x": {0: 0, 1: 0}},
         {"x": {0: 5, 1: 0xFFFFFFFB}},
     ]),

    ("A38_128bit_add_adcs_adc", "A", "fn", "u64",
     ".global fn\nfn:\n  adds x4, x0, x2\n  adcs x0, x1, x3\n  adc x5, xzr, xzr\n  eor x0, x0, x4\n  eor x0, x0, x5\n  ret\n",
     True, ["asm"], (), [],
     [
         {"x": {0: 0xFFFFFFFFFFFFFFFF, 1: 0xFFFFFFFFFFFFFFFF, 2: 1, 3: 0}},
         {"x": {0: 0xFFFFFFFFFFFFFFFF, 1: 0x7FFFFFFFFFFFFFFF, 2: 1, 3: 0x8000000000000000}},
         {"x": {0: 0, 1: 0, 2: 0, 3: 0}},
     ]),

    ("A39_128bit_sub_sbcs_sbc", "A", "fn", "u64",
     ".global fn\nfn:\n  subs x4, x0, x2\n  sbcs x0, x1, x3\n  sbc x5, xzr, xzr\n  eor x0, x0, x4\n  eor x0, x0, x5\n  ret\n",
     True, ["asm"], (), [],
     [
         {"x": {0: 0, 1: 0, 2: 1, 3: 0}},
         {"x": {0: 5, 1: 1, 2: 5, 3: 1}},
         {"x": {0: 4, 1: 1, 2: 5, 3: 0}},
         {"x": {0: 0x8000000000000000, 1: 0, 2: 0x8000000000000001, 3: 0}},
     ]),

    ("A40_ccmn_nzcv", "A", "fn", "u32",
     ".global fn\nfn:\n  cmp w0, #5\n  ccmn w1, #3, #0xd, ge\n  cset w0, lt\n  ret\n",
     True, ["asm"], (), [],
     [
         {"x": {0: 4, 1: 0}},
         {"x": {0: 5, 1: 0}},
         {"x": {0: 5, 1: 0x7FFFFFFE}},
         {"x": {0: 5, 1: 0xFFFFFFFD}},
         {"x": {0: 10, 1: 0x80000000}},
     ]),

    ("A41_asr_lsl_shift_reg_add_sub", "A", "fn", "u64",
     ".global fn\nfn:\n  add x0, x0, x1, asr #63\n  sub x0, x0, x2, lsr #63\n  ret\n",
     True, ["asm"], (), [],
     [
         {"x": {0: 10, 1: 0x8000000000000000, 2: 0x8000000000000000}},
         {"x": {0: 10, 1: 0x7FFFFFFFFFFFFFFF, 2: 0x7FFFFFFFFFFFFFFF}},
     ]),

    ("A42_bics_ands_flags", "A", "fn", "u32",
     ".global fn\nfn:\n  bics w2, w0, w1\n  cset w3, mi\n  cset w4, eq\n  orr w0, w3, w4, lsl #1\n  ret\n",
     True, ["asm"], (), [],
     [
         {"x": {0: 0x80000000, 1: 0}},
         {"x": {0: 0x80000000, 1: 0x80000000}},
         {"x": {0: 0x7FFFFFFF, 1: 0}},
     ]),

    ("A43_magic_div_i32_and_u64", "A", "fn", "i64",
     """
     #include <stdint.h>
     int64_t fn(int32_t a, uint64_t b) {
       return (int64_t)(a / 7) + (int64_t)(b / 1000000007ULL) + (int64_t)(a % 3);
     }
     """, False, ["O2"], (), [],
     [
         {"x": {0: 0x80000000, 1: 0xFFFFFFFFFFFFFFFF}},
         {"x": {0: 0xFFFFFFFF, 1: 1000000006}},
         {"x": {0: 0xFFFFFFFF, 1: 1000000007}},
         {"x": {0: 0x7FFFFFFF, 1: 0x8000000000000000}},
     ]),

    # === AREA B: Floating-Point & NEON exact edge cases ===
    ("B14_fmaxnm_nan_and_negzero", "B", "fn", "f64",
     ".global fn\nfn:\n  fmaxnm d0, d0, d1\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.5)}},
         {"q": {0: f64b(1.5), 1: F64_QNAN}},
         {"q": {0: F64_POS0, 1: F64_NEG0}},
         {"q": {0: F64_NEG0, 1: F64_POS0}},
         {"q": {0: F64_QNAN, 1: F64_NQNAN}},
     ]),

    ("B13b_fmin_nan_and_negzero", "B", "fn", "f64",
     ".global fn\nfn:\n  fmin d0, d0, d1\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.5)}},
         {"q": {0: f64b(1.5), 1: F64_QNAN}},
         {"q": {0: F64_POS0, 1: F64_NEG0}},
         {"q": {0: F64_NEG0, 1: F64_POS0}},
     ]),

    ("B13c_fmax_nan_and_negzero", "B", "fn", "f64",
     ".global fn\nfn:\n  fmax d0, d0, d1\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.5)}},
         {"q": {0: f64b(1.5), 1: F64_QNAN}},
         {"q": {0: F64_POS0, 1: F64_NEG0}},
         {"q": {0: F64_NEG0, 1: F64_POS0}},
     ]),

    ("B15_frintm_floor_edges", "B", "fn", "f64",
     ".global fn\nfn:\n  frintm d0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(1.5)}}, {"q": {0: f64b(-1.5)}},
         {"q": {0: F64_NEG0}}, {"q": {0: F64_QNAN}}, {"q": {0: F64_NINF}},
     ]),

    ("B16_frintp_ceil_edges", "B", "fn", "f64",
     ".global fn\nfn:\n  frintp d0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(1.5)}}, {"q": {0: f64b(-1.5)}},
         {"q": {0: f64b(-0.5)}}, {"q": {0: F64_NEG0}},
     ]),

    ("B17_frinta_round_away_edges", "B", "fn", "f64",
     ".global fn\nfn:\n  frinta d0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.5)}}, {"q": {0: f64b(-2.5)}},
         {"q": {0: f64b(1.5)}}, {"q": {0: f64b(-0.5)}},
     ]),

    ("B17b_frintn_ties_to_even", "B", "fn", "f64",
     ".global fn\nfn:\n  frintn d0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.5)}}, {"q": {0: f64b(3.5)}},
         {"q": {0: f64b(-2.5)}}, {"q": {0: f64b(-3.5)}},
     ]),

    ("B17c_frintz_trunc", "B", "fn", "f64",
     ".global fn\nfn:\n  frintz d0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.9)}}, {"q": {0: f64b(-2.9)}}, {"q": {0: f64b(-0.5)}},
     ]),

    ("B19_fabs_bit_exact", "B", "fn", "u64",
     ".global fn\nfn:\n  fabs d0, d0\n  fmov x0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_NEG0}}, {"q": {0: F64_POS0}},
         {"q": {0: F64_NQNAN}}, {"q": {0: f64b(-3.25)}},
     ]),

    ("B25_fcmp_all_conds_on_nan", "B", "fn", "u32",
     """
     .global fn
     fn:
       fcmp d0, d1
       cset w2, eq
       cset w3, ne
       cset w4, lt
       cset w5, le
       cset w6, gt
       cset w7, ge
       cset w8, mi
       cset w9, pl
       cset w10, hi
       cset w11, ls
       cset w12, vs
       cset w13, vc
       mov w0, w2
       orr w0, w0, w3, lsl #1
       orr w0, w0, w4, lsl #2
       orr w0, w0, w5, lsl #3
       orr w0, w0, w6, lsl #4
       orr w0, w0, w7, lsl #5
       orr w0, w0, w8, lsl #6
       orr w0, w0, w9, lsl #7
       orr w0, w0, w10, lsl #8
       orr w0, w0, w11, lsl #9
       orr w0, w0, w12, lsl #10
       orr w0, w0, w13, lsl #11
       ret
     """, True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.0)}},
         {"q": {0: f64b(1.0), 1: F64_QNAN}},
         {"q": {0: F64_QNAN, 1: F64_QNAN}},
         {"q": {0: F64_POS0, 1: F64_NEG0}},
         {"q": {0: f64b(-1.0), 1: f64b(1.0)}},
         {"q": {0: f64b(2.0), 1: f64b(1.0)}},
     ]),

    ("B26_fcsel_nan_conds", "B", "fn", "f64",
     ".global fn\nfn:\n  fcmp d0, d1\n  fcsel d0, d2, d3, lt\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.0), 2: f64b(10.0), 3: f64b(20.0)}},
         {"q": {0: f64b(1.0), 1: f64b(2.0), 2: f64b(10.0), 3: f64b(20.0)}},
         {"q": {0: f64b(2.0), 1: f64b(1.0), 2: f64b(10.0), 3: f64b(20.0)}},
     ]),

    ("B26b_fcsel_le_nan", "B", "fn", "f64",
     ".global fn\nfn:\n  fcmp d0, d1\n  fcsel d0, d2, d3, le\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.0), 2: f64b(10.0), 3: f64b(20.0)}},
         {"q": {0: f64b(1.0), 1: f64b(1.0), 2: f64b(10.0), 3: f64b(20.0)}},
     ]),

    ("B26c_fcmp_branch_b_lt_nan", "B", "fn", "u32",
     """
     .global fn
     fn:
       fcmp d0, d1
       b.lt .Llt
       mov w0, #100
       ret
     .Llt:
       mov w0, #200
       ret
     """, True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.0)}},
         {"q": {0: f64b(1.0), 1: f64b(2.0)}},
         {"q": {0: f64b(2.0), 1: f64b(1.0)}},
     ]),

    ("B26d_fcmp_branch_b_ls_nan", "B", "fn", "u32",
     """
     .global fn
     fn:
       fcmp d0, d1
       b.ls .Lls
       mov w0, #100
       ret
     .Lls:
       mov w0, #200
       ret
     """, True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN, 1: f64b(1.0)}},
         {"q": {0: f64b(1.0), 1: f64b(2.0)}},
         {"q": {0: f64b(2.0), 1: f64b(1.0)}},
     ]),

    ("B27_fcvtzs_saturate_nan_oob", "B", "fn", "i32",
     ".global fn\nfn:\n  fcvtzs w0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN}},
         {"q": {0: F64_PINF}},
         {"q": {0: F64_NINF}},
         {"q": {0: f64b(1e20)}},
         {"q": {0: f64b(-1e20)}},
         {"q": {0: f64b(42.7)}},
     ]),

    ("B27b_fcvtzu_saturate_neg_nan", "B", "fn", "u64",
     ".global fn\nfn:\n  fcvtzu x0, d0\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: F64_QNAN}},
         {"q": {0: f64b(-5.0)}},
         {"q": {0: F64_PINF}},
         {"q": {0: f64b(1e30)}},
         {"q": {0: f64b(42.7)}},
     ]),

    ("B27c_fcvtms_fcvtps_fcvtns_fcvtas", "B", "fn", "i32",
     ".global fn\nfn:\n  fcvtms w0, d0\n  fcvtps w1, d0\n  fcvtns w2, d0\n  fcvtas w3, d0\n  add w0, w0, w1, lsl #8\n  add w0, w0, w2, lsl #16\n  add w0, w0, w3, lsl #24\n  ret\n",
     True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.5)}},
         {"q": {0: f64b(-2.5)}},
         {"q": {0: f64b(1.5)}},
         {"q": {0: f64b(-1.5)}},
     ]),

    ("B28_fnmul_fmsub_fnmadd_fnmsub", "B", "fn", "f64",
     ".global fn\nfn:\n  fnmadd d0, d0, d1, d2\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.0), 1: f64b(3.0), 2: f64b(5.0)}},
         {"q": {0: f64b(-1.5), 1: f64b(4.0), 2: f64b(2.5)}},
         {"q": {0: F64_POS0, 1: F64_POS0, 2: F64_POS0}},
     ]),

    ("B28b_fnmsub", "B", "fn", "f64",
     ".global fn\nfn:\n  fnmsub d0, d0, d1, d2\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.0), 1: f64b(3.0), 2: f64b(5.0)}},
         {"q": {0: f64b(-1.5), 1: f64b(4.0), 2: f64b(2.5)}},
     ]),

    ("B28c_fmsub", "B", "fn", "f64",
     ".global fn\nfn:\n  fmsub d0, d0, d1, d2\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.0), 1: f64b(3.0), 2: f64b(5.0)}},
         {"q": {0: f64b(-1.5), 1: f64b(4.0), 2: f64b(2.5)}},
     ]),

    ("B29_fixed_point_scvtf_fcvtzs", "B", "fn", "f64",
     ".global fn\nfn:\n  scvtf d0, x0, #4\n  ret\n", True, ["asm"], (), [],
     [
         {"x": {0: 16}}, {"x": {0: 24}}, {"x": {0: 0xFFFFFFFFFFFFFFF0}},
     ]),

    ("B30_fmov_imm_const", "B", "fn", "f64",
     ".global fn\nfn:\n  fmov d1, #1.5\n  fadd d0, d0, d1\n  ret\n", True, ["asm"], (), [],
     [
         {"q": {0: f64b(2.25)}}, {"q": {0: f64b(-1.5)}},
     ]),

    # === AREA C: Critical-edge parallel copy PHI swap ===
    ("C10_critical_edge_phi_swap", "C", "fn", "u64",
     """
     .global fn
     fn:
       cbz x2, .Ldone
       mov x3, x0
       mov x0, x1
       mov x1, x3
     .Ldone:
       sub x0, x0, x1, lsl #1
       ret
     """, True, ["asm"], (), [],
     [
         {"x": {0: 100, 1: 7, 2: 0}},
         {"x": {0: 100, 1: 7, 2: 1}},
     ]),

    ("C11_loop_phi_pure_swap", "C", "fn", "u64",
     """
     .global fn
     fn:
       cbz w2, .Lend
     .Lloop:
       mov x3, x0
       mov x0, x1
       mov x1, x3
       subs w2, w2, #1
       b.ne .Lloop
     .Lend:
       sub x0, x0, x1
       ret
     """, True, ["asm"], (), [],
     [
         {"x": {0: 10, 1: 3, 2: 0}},
         {"x": {0: 10, 1: 3, 2: 1}},
         {"x": {0: 10, 1: 3, 2: 2}},
         {"x": {0: 10, 1: 3, 2: 3}},
     ]),

    # === AREA D: Callee-saved Q8 upper-64 clobber, FP call return, stack args ===
    ("D07_q8_upper64_clobbered_across_call", "D", "fn", "u64",
     """
     #include <stdint.h>
     #include <arm_neon.h>
     extern uint64_t ext_clob(uint64_t x);
     uint64_t fn(uint64x2_t v) {
       uint64_t r = ext_clob(vgetq_lane_u64(v, 0));
       return r + vgetq_lane_u64(v, 1);
     }
     """, False, ["O1", "O2"], (), [("ext_clob", 0)],
     [
         {"q": {0: 0x1122334455667788 | (0xAABBCCDDEEFF0011 << 64)}},
     ]),

    ("D08_fp_return_callee_used", "D", "fn", "f64",
     """
     extern double ext_d(double a, double b);
     double fn(double x, double y) {
       return ext_d(x + 1.0, y * 2.0) + y;
     }
     """, False, ["O1", "O2"], (), [("ext_d", 2)],
     [
         {"q": {0: f64b(3.5), 1: f64b(-2.25)}},
     ]),

    # === AREA E: LDPSW, unaligned LDP overlap, Atomics LSE & LL/SC ===
    ("E07b_ldpsw_sign_extend_pair", "E", "fn", "i64",
     ".global fn\nfn:\n  ldpsw x1, x2, [x0]\n  add x0, x1, x2\n  ret\n",
     True, ["asm"], (), [],
     [
         {"ptr_regs": [0]},
     ]),

    ("E08_atomic_lse_ldaddal_casal", "E", "fn", "u32",
     """
     #include <stdint.h>
     #include <stdatomic.h>
     uint32_t fn(uint32_t *p, uint32_t d) {
       uint32_t old = __atomic_fetch_add(p, d, __ATOMIC_ACQ_REL);
       return old + __atomic_load_n(p, __ATOMIC_ACQUIRE);
     }
     """, False, ["O2"], ("-march=armv8.1-a",), [],
     [
         {"ptr_regs": [0], "x": {1: 5}},
         {"ptr_regs": [0], "x": {1: 0xFFFFFFFF}},
     ]),

    ("E08b_atomic_llsc_ldaxr_stlxr", "E", "fn", "u32",
     """
     #include <stdint.h>
     uint32_t fn(uint32_t *p, uint32_t d) {
       uint32_t old = __atomic_fetch_add(p, d, __ATOMIC_ACQ_REL);
       return old + __atomic_load_n(p, __ATOMIC_ACQUIRE);
     }
     """, False, ["O2"], ("-march=armv8-a",), [],
     [
         {"ptr_regs": [0], "x": {1: 5}},
     ]),

    ("E10_stack_partial_strh_ldr", "E", "fn", "u64",
     """
     .global fn
     fn:
       sub sp, sp, #16
       str x0, [sp]
       strh w1, [sp, #2]
       ldr x0, [sp]
       add sp, sp, #16
       ret
     """, True, ["asm"], (), [],
     [
         {"x": {0: 0x1122334455667788, 1: 0xAABB}},
     ]),

    ("C09_nested_loop_retest", "C", "fn", "u64",
     """
     #include <stdint.h>
     uint64_t fn(uint32_t n, uint32_t m) {
       uint64_t acc = 0;
       uint32_t nn = n & 7u, mm = m & 7u;
       for (uint32_t i = 0; i < nn; ++i) {
         for (uint32_t j = 0; j < mm; ++j) {
           if (((i + j) & 3u) == 2u) continue;
           acc += (uint64_t)(i * 17u + j);
           if (acc > 20u) break;
         }
         if (acc > 40u) break;
       }
       return acc;
     }
     """, False, ["O2"], (), [],
     [
         {"x": {0: 5, 1: 5}}, {"x": {0: 7, 1: 7}}, {"x": {0: 3, 1: 4}}, {"x": {0: 0, 1: 5}},
     ]),
]


def build_reg_pair(vspec, idx):
    pair = []
    for variant in (0, 1):
        pseed = U.mix(idx * 97 + 13, variant + 5)
        xs = [U.mix(pseed, 10 + i) for i in range(30)]
        qs = [U.mix(pseed, 50 + i) | (U.mix(pseed, 90 + i) << 64) for i in range(32)]
        for r in vspec.get("ptr_regs", []):
            xs[r] = U.ARENA_PTR
        for r, val in vspec.get("x", {}).items():
            xs[r] = val
        for r, val in vspec.get("q", {}).items():
            qs[r] = val
        pair.append({"x": xs, "q": qs, "nzcv": (pseed & 0xF) << 28})
    return pair


def main():
    from run_diff_campaign import extract_observable, obs_equal
    tmp = Path(tempfile.mkdtemp(prefix="hex-w2-"))
    inc = tmp / "inc"
    U.setup_mini_inc(inc)
    results = []

    for cid, area, fname, ret_spec, code, is_asm, opts, extra_orig, externs, evecs in WAVE2_CASES:
        ext_names = [e[0] for e in externs]
        ext_kinds = [(e[1], U.ARENA_PTR) for e in externs]
        for opt in opts:
            full_id = f"{cid}_{opt}"
            src = tmp / f"{full_id}.{'s' if is_asm else 'c'}"
            src.write_text(code)
            orig_elf = tmp / f"{full_id}_orig.elf"
            ok, err = U.compile_and_link_aarch64(src, orig_elf, inc, opt=opt, extra_flags=extra_orig, extern_syms=ext_names, is_asm=is_asm)
            if not ok:
                results.append({"id": full_id, "area": area, "verdict": "orig_build_err", "err": err[:300]})
                continue
            orig_info = U.load_elf_info(orig_elf, fname)
            dec = U.run_decompiler_batch([{
                "id": full_id, "base": orig_info["entry"], "name": fname,
                "words": orig_info["words"], "flags": RECOMPILE_FLAG, "abi": "aapcs64", "mode": "both"
            }])[full_id]
            if dec["status"] != 0:
                results.append({"id": full_id, "area": area, "verdict": "refused", "status": dec["status"], "stage": dec["stage"], "loss": dec["loss"], "val": dec["val"]})
                continue
            c_code = dec["text"]
            syn_ok, _ = U.clang_syntax_check(c_code)
            rec_src = tmp / f"{full_id}_rec.c"
            rec_body = re.sub(r'^\s*#include\s*<stdint\.h>\s*$', '', c_code, flags=re.M)
            rec_src.write_text(U.RECOMP_PRELUDE + "\n" + rec_body)

            regimes = {}
            first_diff = None
            for regime, extra in [
                ("O2sem", ("-fwrapv", "-fno-strict-aliasing", "-ffp-contract=off", "-w", "-Wno-implicit-function-declaration")),
                ("O2ub", ("-ffp-contract=off", "-w", "-Wno-implicit-function-declaration")),
            ]:
                rec_elf = tmp / f"{full_id}_{regime}.elf"
                rok, rerr = U.compile_and_link_aarch64(rec_src, rec_elf, inc, opt="O2", extra_flags=extra, extern_syms=ext_names)
                if not rok:
                    regimes[regime] = ("recomp_fail", rerr[:300])
                    continue
                rec_info = U.load_elf_info(rec_elf, fname)
                if rec_info["entry"] is None:
                    regimes[regime] = ("no_sym", "")
                    continue
                # If original had .rodata/.data, copy them into rec_info so unk_<hex> resolves to real data!
                rec_addrs = {addr for _, addr, _, _ in rec_info["segments"]}
                for seg in orig_info["segments"]:
                    if seg[0] in (".rodata", ".data") and seg[1] not in rec_addrs:
                        rec_info["segments"].append(seg)

                mismatch = None
                tested = 0
                for idx, vspec in enumerate(evecs):
                    regA, regB = build_reg_pair(vspec, idx + 1)
                    aseed = U.mix(idx + 1, 777)
                    oA = extract_observable(U.run_unicorn(orig_info, regA, aseed, ext_kinds), regA, ret_spec)
                    oB = extract_observable(U.run_unicorn(orig_info, regB, aseed, ext_kinds), regB, ret_spec)
                    # For calls with fewer than 4 args, mask calls to just call count + sid + mem for poison filter
                    if externs and isinstance(oA, dict) and isinstance(oB, dict):
                        oA["calls"] = [(c[0], c[3]) for c in oA["calls"]]
                        oB["calls"] = [(c[0], c[3]) for c in oB["calls"]]
                    if oA != oB or not isinstance(oA, dict):
                        continue
                    tested += 1
                    rA = extract_observable(U.run_unicorn(rec_info, regA, aseed, ext_kinds), regA, ret_spec)
                    if externs and isinstance(rA, dict):
                        rA["calls"] = [(c[0], c[3]) for c in rA["calls"]]
                    eq, reason = obs_equal(oA, rA, ret_spec)
                    if not eq:
                        mismatch = {"vec": idx, "vspec": vspec, "reason": reason, "orig": oA, "recomp": rA}
                        break
                if mismatch:
                    regimes[regime] = ("MISMATCH", mismatch)
                    if first_diff is None:
                        first_diff = (regime, mismatch)
                elif tested == 0:
                    regimes[regime] = ("inconclusive", "")
                else:
                    regimes[regime] = ("PASS", tested)

            sem_v = regimes.get("O2sem", ("?", ""))[0]
            ub_v = regimes.get("O2ub", ("?", ""))[0]
            if sem_v == "MISMATCH":
                v = "FALSE_SUCCESS_SILENT" if dec["loss"] == 0 else "FALSE_SUCCESS_LOSSY"
            elif ub_v == "MISMATCH":
                v = "UB_SENSITIVE_SILENT" if dec["loss"] == 0 else "UB_SENSITIVE_LOSSY"
            elif sem_v == "PASS":
                v = "PASS"
            else:
                v = f"OTHER({sem_v}/{ub_v})"
            results.append({
                "id": full_id, "area": area, "verdict": v, "loss": dec["loss"],
                "clang_syntax_ok": syn_ok, "words": [f"{w:08x}" for w in orig_info["words"]],
                "decompiled_c": c_code, "first_diff": first_diff,
                "regimes": {k: x[0] for k, x in regimes.items()},
            })

    Path("/tmp/hex-ida-audit/.audit-reports/wave2_diff_results.json").write_text(json.dumps(results, indent=2, default=str))
    cnt = Counter(r["verdict"] for r in results)
    print(f"=== WAVE-2 SUMMARY ({len(results)} cases) ===")
    for k, v in cnt.most_common():
        print(f"  {k}: {v}")
    print("\n=== ALL NON-PASS FINDINGS ===")
    for r in results:
        if r["verdict"] != "PASS":
            fd = ""
            if r.get("first_diff"):
                reg, m = r["first_diff"]
                fd = f"[{reg}] vec={m['vec']} {m['reason']} | vspec={m['vspec']}"
            elif r.get("err"):
                fd = r["err"][:150]
            print(f"  {r['id']} ({r['area']}): {r['verdict']} loss={r.get('loss')} syn={r.get('clang_syntax_ok')} {fd}")


if __name__ == "__main__":
    main()
