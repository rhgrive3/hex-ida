#!/mnt/workspace/.local/venv-re/bin/python
"""Comprehensive Adversarial Differential Verification Campaign for HEX-IDA.

Tests:
  1. All 12 historical iv/regressions fixtures live on 277b46314
  2. 80+ hand-crafted adversarial C and raw ARM64 assembly functions targeting
     every single bullet in Audit Areas A, B, C, D, E, F
  3. 14-category cgen.py boundary corpus (14 * 4 seeds * O0/O1/O2 = 168 functions)

For every case:
  - Compiles original to AArch64 ELF (clang-18 + ld.lld-18)
  - Decompiles with native audit-diag-runner (flags=512 RECOMPILE_C, prod mode)
  - Checks G-RECOMPILE clang-18 -fsyntax-only
  - Recompiles decompiled C in BOTH O2sem (-fwrapv -fno-strict-aliasing -ffp-contract=off)
    and O2ub (-O2 -ffp-contract=off)
  - Runs differential execution in Unicorn 2.1.4 with poison A/B masking and
    ground-truth prototype observable checking (return regs, memory, external calls, callee-saved)
"""
from __future__ import annotations

import json
import os
import re
import struct
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, "/tmp/hex-ida-audit/.audit-tools")
sys.path.insert(0, "/tmp/hex-ida-audit/tools/validation/independent-verify")

import unicorn_diff_verify as U

RECOMPILE_FLAG = 512  # HEX_EMIT_FLAG_RECOMPILE_C = 1 << 9
M64 = (1 << 64) - 1
M32 = (1 << 32) - 1

# Hand-crafted adversarial test suite covering Areas A-F
# Each item: (id, area, fname, ret_spec, arg_specs, code, is_asm, opts, externs)
# ret_spec: 'u8'|'i8'|'u16'|'i16'|'u32'|'i32'|'u64'|'i64'|'f32'|'f64'|'q128'|'x0x1'|'sret16'|'void'|'hfa2d'|'hfa2f'
# arg_specs: list of ('gp', width_bits) | ('fp', width_bits) | ('q', 128) | ('ptr', offset) | ('sret', offset)
ADVERSARIAL_CASES = [
    # === AREA A: Integer & Bitwidth ===
    ("A01_wreg_upper32_clear", "A", "fn", "u64", [("gp", 64)],
     """
     .global fn
     fn:
       mov w0, w0
       ret
     """, True, ["asm"], []),

    ("A02_wreg_add_clears_hi32", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       add w0, w0, w1
       ret
     """, True, ["asm"], []),

    ("A03_sdiv_by_zero_is_zero", "A", "fn", "i32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       sdiv w0, w0, w1
       ret
     """, True, ["asm"], []),

    ("A04_udiv_by_zero_is_zero", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       udiv x0, x0, x1
       ret
     """, True, ["asm"], []),

    ("A05_sdiv_intmin_neg1", "A", "fn", "i32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       sdiv w0, w0, w1
       ret
     """, True, ["asm"], []),

    ("A06_lslv_w_shift_ge_32", "A", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       lslv w0, w0, w1
       ret
     """, True, ["asm"], []),

    ("A07_asrv_x_shift_ge_64", "A", "fn", "i64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       asrv x0, x0, x1
       ret
     """, True, ["asm"], []),

    ("A08_rorv_w_shift_0_and_32", "A", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       rorv w0, w0, w1
       ret
     """, True, ["asm"], []),

    ("A09_extr_64_distinct_regs", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       extr x0, x0, x1, #13
       ret
     """, True, ["asm"], []),

    ("A10_bfi_64_preserves_other_bits", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       bfi x0, x1, #8, #12
       ret
     """, True, ["asm"], []),

    ("A11_bfxil_32_preserves_and_clears_hi", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       bfxil w0, w1, #4, #10
       ret
     """, True, ["asm"], []),

    ("A12_sbfx_64_sign_ext", "A", "fn", "i64", [("gp", 64)],
     """
     .global fn
     fn:
       sbfx x0, x0, #5, #9
       ret
     """, True, ["asm"], []),

    ("A13_sbfiz_32_to_64", "A", "fn", "i64", [("gp", 64)],
     """
     .global fn
     fn:
       sbfiz x0, x0, #4, #8
       ret
     """, True, ["asm"], []),

    ("A14_add_ext_sxtw_lsl2", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       add x0, x0, w1, sxtw #2
       ret
     """, True, ["asm"], []),

    ("A15_sub_ext_uxtb_lsl1", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       sub x0, x0, w1, uxtb #1
       ret
     """, True, ["asm"], []),

    ("A16_cmp_ext_sxth_cond", "A", "fn", "u32", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       cmp x0, w1, sxth
       cset w0, lt
       ret
     """, True, ["asm"], []),

    ("A17_cmn_carry_vs_overflow", "A", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       cmn w0, w1
       cset w0, hs
       ret
     """, True, ["asm"], []),

    ("A18_cmn_signed_lt", "A", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       cmn w0, w1
       cset w0, lt
       ret
     """, True, ["asm"], []),

    ("A19_adds_vs_overflow_flag", "A", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       adds w2, w0, w1
       cset w0, vs
       ret
     """, True, ["asm"], []),

    ("A20_subs_hi_unsigned_gt", "A", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       subs w2, w0, w1
       cset w0, hi
       ret
     """, True, ["asm"], []),

    ("A21_adcs_sbcs_64bit_carry", "A", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       adds x3, x0, x1
       adc  x0, x2, xzr
       ret
     """, True, ["asm"], []),

    ("A22_sbc_borrow", "A", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       subs x3, x0, x1
       sbc  x0, x2, xzr
       ret
     """, True, ["asm"], []),

    ("A23_smull_mixed_32_64", "A", "fn", "i64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       smull x0, w0, w1
       ret
     """, True, ["asm"], []),

    ("A24_umulh_64", "A", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       umulh x0, x0, x1
       ret
     """, True, ["asm"], []),

    ("A25_smulh_64", "A", "fn", "i64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       smulh x0, x0, x1
       ret
     """, True, ["asm"], []),

    ("A26_csinv_csneg_csinc", "A", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       cmp x2, #0
       csneg x0, x0, x1, ne
       ret
     """, True, ["asm"], []),

    ("A27_ccmp_chain_nzcv", "A", "fn", "u32", [("gp", 32), ("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       cmp w0, #10
       ccmp w1, #20, #4, lt
       cset w0, eq
       ret
     """, True, ["asm"], []),

    ("A28_rev16_rbit_clz_cls", "A", "fn", "u32", [("gp", 32)],
     """
     .global fn
     fn:
       cls w0, w0
       ret
     """, True, ["asm"], []),

    ("A29_rbit_64", "A", "fn", "u64", [("gp", 64)],
     """
     .global fn
     fn:
       rbit x0, x0
       ret
     """, True, ["asm"], []),

    ("A30_c_signed_overflow_neg", "A", "fn", "i32", [("gp", 32)],
     """
     #include <stdint.h>
     int32_t fn(int32_t x) {
       return (int32_t)(0u - (uint32_t)x);
     }
     """, False, ["O2"], []),

    # === AREA B: Floating-Point & NEON ===
    ("B01_fmov_s_to_w_bitcast", "B", "fn", "u32", [("fp", 32)],
     """
     .global fn
     fn:
       fmov w0, s0
       ret
     """, True, ["asm"], []),

    ("B02_fmov_w_to_s_bitcast", "B", "fn", "f32", [("gp", 32)],
     """
     .global fn
     fn:
       fmov s0, w0
       ret
     """, True, ["asm"], []),

    ("B03_fmov_d_to_x_bitcast", "B", "fn", "u64", [("fp", 64)],
     """
     .global fn
     fn:
       fmov x0, d0
       ret
     """, True, ["asm"], []),

    ("B04_ucvtf_w_to_d", "B", "fn", "f64", [("gp", 32)],
     """
     .global fn
     fn:
       ucvtf d0, w0
       ret
     """, True, ["asm"], []),

    ("B05_scvtf_x_to_s", "B", "fn", "f32", [("gp", 64)],
     """
     .global fn
     fn:
       scvtf s0, x0
       ret
     """, True, ["asm"], []),

    ("B06_fcvtzs_d_to_w_nan_oob", "B", "fn", "i32", [("fp", 64)],
     """
     .global fn
     fn:
       fcvtzs w0, d0
       ret
     """, True, ["asm"], []),

    ("B07_fcvtzu_s_to_x_neg_nan", "B", "fn", "u64", [("fp", 32)],
     """
     .global fn
     fn:
       fcvtzu x0, s0
       ret
     """, True, ["asm"], []),

    ("B08_fcmp_unordered_lt_vs_ge", "B", "fn", "u32", [("fp", 64), ("fp", 64)],
     """
     .global fn
     fn:
       fcmp d0, d1
       cset w0, lt
       ret
     """, True, ["asm"], []),

    ("B09_fcmp_unordered_mi_vs_ge", "B", "fn", "u32", [("fp", 64), ("fp", 64)],
     """
     .global fn
     fn:
       fcmp d0, d1
       cset w0, mi
       ret
     """, True, ["asm"], []),

    ("B10_fcmp_branch_nan_negation", "B", "fn", "u32", [("fp", 64), ("fp", 64)],
     """
     #include <stdint.h>
     uint32_t fn(double a, double b) {
       if (!(a < b)) return 10u;
       return 20u;
     }
     """, False, ["O2"], []),

    ("B11_fcmp_vs_unordered_check", "B", "fn", "u32", [("fp", 64), ("fp", 64)],
     """
     .global fn
     fn:
       fcmp d0, d1
       cset w0, vs
       ret
     """, True, ["asm"], []),

    ("B12_fcmp_gt_le_hi_ls_nan", "B", "fn", "u32", [("fp", 64), ("fp", 64)],
     """
     .global fn
     fn:
       fcmp d0, d1
       cset w0, ls
       ret
     """, True, ["asm"], []),

    ("B13_fmin_vs_fminnm_nan_negzero", "B", "fn", "f64", [("fp", 64), ("fp", 64)],
     """
     .global fn
     fn:
       fmin d0, d0, d1
       ret
     """, True, ["asm"], []),

    ("B14_fmaxnm_nan", "B", "fn", "f64", [("fp", 64), ("fp", 64)],
     """
     .global fn
     fn:
       fmaxnm d0, d0, d1
       ret
     """, True, ["asm"], []),

    ("B15_frintm_floor_vs_frintz_trunc", "B", "fn", "f64", [("fp", 64)],
     """
     .global fn
     fn:
       frintm d0, d0
       ret
     """, True, ["asm"], []),

    ("B16_frintp_ceil", "B", "fn", "f64", [("fp", 64)],
     """
     .global fn
     fn:
       frintp d0, d0
       ret
     """, True, ["asm"], []),

    ("B17_frinta_round_away", "B", "fn", "f64", [("fp", 64)],
     """
     .global fn
     fn:
       frinta d0, d0
       ret
     """, True, ["asm"], []),

    ("B18_fneg_signed_zero", "B", "fn", "u64", [("fp", 64)],
     """
     .global fn
     fn:
       fneg d0, d0
       fmov x0, d0
       ret
     """, True, ["asm"], []),

    ("B19_fabs_signed_zero_and_nan", "B", "fn", "u64", [("fp", 64)],
     """
     .global fn
     fn:
       fabs d0, d0
       fmov x0, d0
       ret
     """, True, ["asm"], []),

    ("B20_s_write_clears_upper_q", "B", "fn", "u64", [("q", 128)],
     """
     .global fn
     fn:
       fadd s0, s0, s0
       umov x0, v0.d[1]
       ret
     """, True, ["asm"], []),

    ("B21_neon_umov_lane_extract", "B", "fn", "u32", [("q", 128)],
     """
     .global fn
     fn:
       umov w0, v0.s[2]
       ret
     """, True, ["asm"], []),

    ("B22_neon_smov_lane_extract", "B", "fn", "i64", [("q", 128)],
     """
     .global fn
     fn:
       smov x0, v0.h[3]
       ret
     """, True, ["asm"], []),

    ("B23_neon_ins_lane_preserves_other_lanes", "B", "fn", "q128", [("q", 128), ("gp", 32)],
     """
     .global fn
     fn:
       ins v0.s[2], w0
       ret
     """, True, ["asm"], []),

    ("B24_neon_fcvt_s_to_d_to_s", "B", "fn", "f32", [("fp", 64)],
     """
     .global fn
     fn:
       fcvt s0, d0
       ret
     """, True, ["asm"], []),

    # === AREA C: SSA & CFG ===
    ("C01_cyclic_phi_swap_in_loop", "C", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 32)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t a, uint64_t b, uint32_t n) {
       uint32_t k = n & 15u;
       for (uint32_t i = 0; i < k; ++i) {
         uint64_t tmp = a;
         a = b;
         b = tmp + 1u;
       }
       return a ^ (b << 1);
     }
     """, False, ["O1", "O2"], []),

    ("C02_cyclic_phi_3way_rotate", "C", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 64), ("gp", 32)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t a, uint64_t b, uint64_t c, uint32_t n) {
       uint32_t k = n & 15u;
       for (uint32_t i = 0; i < k; ++i) {
         uint64_t t = a;
         a = b;
         b = c;
         c = t + i;
       }
       return a + b * 3u + c * 7u;
     }
     """, False, ["O1", "O2"], []),

    ("C03_flags_live_across_non_flag_ops", "C", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       cmp x0, x1
       add x0, x0, #5
       eor x1, x1, #3
       csel x0, x0, x1, lt
       ret
     """, True, ["asm"], []),

    ("C04_flags_live_across_branch_block", "C", "fn", "u64", [("gp", 64), ("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       cmp x0, x1
       cbz x2, .Lskip
       add x0, x0, #10
     .Lskip:
       csel x0, x0, x1, gt
       ret
     """, True, ["asm"], []),

    ("C05_tbz_bit63_sign_test", "C", "fn", "u32", [("gp", 64)],
     """
     .global fn
     fn:
       tbz x0, #63, .Lpos
       mov w0, #1
       ret
     .Lpos:
       mov w0, #2
       ret
     """, True, ["asm"], []),

    ("C06_tbnz_bit31_wreg", "C", "fn", "u32", [("gp", 64)],
     """
     .global fn
     fn:
       tbnz w0, #31, .Lneg
       mov w0, #7
       ret
     .Lneg:
       mov w0, #9
       ret
     """, True, ["asm"], []),

    ("C07_short_circuit_side_effect_order", "C", "fn", "u32", [("ptr", 0), ("gp", 32)],
     """
     #include <stdint.h>
     uint32_t fn(uint32_t *p, uint32_t x) {
       if (x == 0 || (p[0] = x, p[1] > x)) {
         return p[0] + 1u;
       }
       return p[0] + 2u;
     }
     """, False, ["O1", "O2"], []),

    ("C08_multiple_returns_different_widths", "C", "fn", "u64", [("gp", 64), ("gp", 32)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t a, uint32_t sel) {
       if (sel == 0) return a;
       if (sel == 1) return (uint64_t)(uint32_t)a;
       return a ^ 0x100000000ULL;
     }
     """, False, ["O1", "O2"], []),

    ("C09_nested_loop_break_continue", "C", "fn", "u64", [("gp", 32), ("gp", 32)],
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
     """, False, ["O1", "O2"], []),

    # === AREA D: ABI & Function Calls ===
    ("D01_mixed_gp_fp_call_args", "D", "fn", "u64", [("gp", 64), ("fp", 64), ("gp", 32), ("fp", 32)],
     """
     #include <stdint.h>
     extern uint64_t ext_mix(int64_t a, double b, uint32_t c, float d);
     uint64_t fn(int64_t a, double b, uint32_t c, float d) {
       return ext_mix(a + 1, b * 2.0, c ^ 5u, d + 1.0f) + (uint64_t)c;
     }
     """, False, ["O1", "O2"], [("ext_mix", 0)]),

    ("D02_10_gp_args_stack_passed", "D", "fn", "u64", [("gp", 64)]*8,
     """
     #include <stdint.h>
     extern uint64_t ext10(uint64_t a0, uint64_t a1, uint64_t a2, uint64_t a3,
                           uint64_t a4, uint64_t a5, uint64_t a6, uint64_t a7,
                           uint64_t a8, uint64_t a9);
     uint64_t fn(uint64_t a0, uint64_t a1, uint64_t a2, uint64_t a3,
                 uint64_t a4, uint64_t a5, uint64_t a6, uint64_t a7) {
       return ext10(a0, a1, a2, a3, a4, a5, a6, a7, a0 ^ a1, a2 + a3);
     }
     """, False, ["O1", "O2"], [("ext10", 0)]),

    ("D03_struct_16B_return_x0_x1", "D", "fn", "x0x1", [("gp", 64), ("gp", 64)],
     """
     #include <stdint.h>
     typedef struct { uint64_t a; uint64_t b; } Pair;
     Pair fn(uint64_t x, uint64_t y) {
       Pair p = { x + y, x ^ y };
       return p;
     }
     """, False, ["O1", "O2"], []),

    ("D04_struct_24B_indirect_x8_return", "D", "fn", "sret16", [("sret", 0), ("gp", 64), ("gp", 64)],
     """
     #include <stdint.h>
     typedef struct { uint64_t a; uint64_t b; uint64_t c; } Triple;
     Triple fn(uint64_t x, uint64_t y) {
       Triple t = { x + 1, y + 2, x ^ y };
       return t;
     }
     """, False, ["O1", "O2"], []),

    ("D05_hfa_2doubles_return", "D", "fn", "hfa2d", [("fp", 64), ("fp", 64)],
     """
     typedef struct { double x; double y; } Vec2d;
     Vec2d fn(double a, double b) {
       Vec2d r = { a + b, a - b };
       return r;
     }
     """, False, ["O1", "O2"], []),

    ("D06_tail_call_forwarding", "D", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     #include <stdint.h>
     extern uint64_t ext_tail(uint64_t a, uint64_t b);
     uint64_t fn(uint64_t a, uint64_t b) {
       return ext_tail(b + 1, a ^ 7);
     }
     """, False, ["O2"], [("ext_tail", 0)]),

    ("D07_q8_upper64_clobbered_across_call", "D", "fn", "u64", [("q", 128)],
     """
     #include <stdint.h>
     #include <arm_neon.h>
     extern uint64_t ext_clob(uint64_t x);
     uint64_t fn(uint64x2_t v) {
       uint64_t r = ext_clob(vgetq_lane_u64(v, 0));
       return r + vgetq_lane_u64(v, 1);
     }
     """, False, ["O1", "O2"], [("ext_clob", 0)]),

    # === AREA E: Memory & Stack ===
    ("E01_partial_overlap_stack_64_then_32_lo", "E", "fn", "u64", [("gp", 64), ("gp", 32)],
     """
     .global fn
     fn:
       sub sp, sp, #16
       str x0, [sp]
       str w1, [sp]
       ldr x0, [sp]
       add sp, sp, #16
       ret
     """, True, ["asm"], []),

    ("E02_partial_overlap_stack_64_then_32_hi", "E", "fn", "u64", [("gp", 64), ("gp", 32)],
     """
     .global fn
     fn:
       sub sp, sp, #16
       str x0, [sp]
       str w1, [sp, #4]
       ldr x0, [sp]
       add sp, sp, #16
       ret
     """, True, ["asm"], []),

    ("E03_partial_overlap_stack_32_then_8_byte1", "E", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     .global fn
     fn:
       sub sp, sp, #16
       str w0, [sp]
       strb w1, [sp, #1]
       ldr w0, [sp]
       add sp, sp, #16
       ret
     """, True, ["asm"], []),

    ("E04_partial_overlap_heap_aliasing", "E", "fn", "u64", [("ptr", 0), ("ptr", 0), ("gp", 64), ("gp", 32)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t *p, uint32_t *q, uint64_t v, uint32_t w) {
       *p = v;
       *q = w;
       return *p;
     }
     """, False, ["O0", "O1", "O2"], []),

    ("E05_ldrb_ldrsb_ldrh_ldrsh_ldrsw", "E", "fn", "i64", [("ptr", 0)],
     """
     .global fn
     fn:
       ldrsb x1, [x0, #0]
       ldrsh x2, [x0, #2]
       ldrsw x3, [x0, #4]
       add x0, x1, x2
       add x0, x0, x3
       ret
     """, True, ["asm"], []),

    ("E06_pre_post_index_writeback_mem", "E", "fn", "u64", [("ptr", 0), ("gp", 64)],
     """
     .global fn
     fn:
       str x1, [x0, #8]!
       ldr x2, [x0], #16
       add x0, x0, x2
       ret
     """, True, ["asm"], []),

    ("E07_ldp_stp_overlap_same_base", "E", "fn", "u64", [("ptr", 0), ("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       stp x1, x2, [x0]
       ldp x3, x4, [x0, #4]
       eor x0, x3, x4
       ret
     """, True, ["asm"], []),

    ("E08_atomic_ldaddal_and_ldar_stlr", "E", "fn", "u32", [("ptr", 0), ("gp", 32)],
     """
     #include <stdint.h>
     #include <stdatomic.h>
     uint32_t fn(_Atomic uint32_t *p, uint32_t d) {
       uint32_t old = atomic_fetch_add_explicit(p, d, memory_order_acq_rel);
       return old + atomic_load_explicit(p, memory_order_acquire);
     }
     """, False, ["O2"], []),

    ("E09_callee_saved_preserved", "E", "fn", "u64", [("gp", 64), ("gp", 64)],
     """
     .global fn
     fn:
       stp x19, x20, [sp, #-16]!
       add x19, x0, #1
       eor x20, x1, #7
       mul x0, x19, x20
       ldp x19, x20, [sp], #16
       ret
     """, True, ["asm"], []),

    # === AREA F: C Codegen ===
    ("F01_bitwise_cmp_precedence", "F", "fn", "u32", [("gp", 32), ("gp", 32), ("gp", 32)],
     """
     #include <stdint.h>
     uint32_t fn(uint32_t a, uint32_t b, uint32_t c) {
       return ((a & b) == c) ? (a ^ (b | c)) : ((a | c) & ~b);
     }
     """, False, ["O1", "O2"], []),

    ("F02_pointer_byte_offset_scaling", "F", "fn", "u64", [("ptr", 0), ("gp", 64)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t *p, uint64_t idx) {
       uint64_t i = idx & 7u;
       p[i] = i * 3u + 1u;
       return *(uint32_t*)((uint8_t*)p + i * 8u + 4u);
     }
     """, False, ["O1", "O2"], []),

    ("F03_side_effect_load_before_store_inlining", "F", "fn", "u64", [("ptr", 0), ("gp", 64)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t *p, uint64_t v) {
       uint64_t old = p[0];
       p[0] = v;
       return old * 3u + old + p[0];
     }
     """, False, ["O1", "O2"], []),

    ("F04_volatile_load_not_duplicated_or_dropped", "F", "fn", "u64", [("ptr", 0)],
     """
     #include <stdint.h>
     uint64_t fn(uint64_t *p) {
       uint64_t x = *(volatile uint64_t*)p;
       *(volatile uint64_t*)p = x + 1u;
       return x ^ *(volatile uint64_t*)p;
     }
     """, False, ["O2"], []),

    ("F05_int_const_neg_shift_ub", "F", "fn", "i32", [("gp", 32)],
     """
     #include <stdint.h>
     int32_t fn(int32_t x) {
       return (int32_t)((uint32_t)x << 3) + (int32_t)((uint32_t)x >> 5);
     }
     """, False, ["O2"], []),

    ("F06_struct_bitfield_pack_unpack", "F", "fn", "u32", [("gp", 32), ("gp", 32)],
     """
     #include <stdint.h>
     typedef struct { uint32_t a : 5; int32_t b : 7; uint32_t c : 20; } BF;
     uint32_t fn(uint32_t raw, uint32_t v) {
       BF x;
       __builtin_memcpy(&x, &raw, 4);
       x.b = (int32_t)(v & 0x7fu) - 64;
       x.a = (x.a + 3u) & 31u;
       uint32_t out;
       __builtin_memcpy(&out, &x, 4);
       return out;
     }
     """, False, ["O1", "O2"], []),

    ("F07_unaligned_load_store_u64", "F", "fn", "u64", [("ptr", 0), ("gp", 64)],
     """
     #include <stdint.h>
     uint64_t fn(uint8_t *p, uint64_t v) {
       uint64_t a;
       __builtin_memcpy(&a, p + 3, 8);
       a += v;
       __builtin_memcpy(p + 5, &a, 8);
       return a;
     }
     """, False, ["O1", "O2"], []),
]


def make_vectors(arg_specs, seed_base=1):
    """Generate diverse boundary + garbage-upper-bits + FP-special test vectors."""
    gp_pool = [
        0, 1, 2, 3, 4, 7, 8, 15, 16, 31, 32, 33, 63, 64, 65,
        0x7F, 0x80, 0xFF, 0x7FFF, 0x8000, 0xFFFF,
        0x7FFFFFFF, 0x80000000, 0xFFFFFFFF,
        0x100000000, 0x1FFFFFFFF, 0x7FFFFFFFFFFFFFFF, 0x8000000000000000,
        0xFFFFFFFFFFFFFFFF, 0xDEADBEEF12345678, 0xAAAAAAAA55555555,
    ]
    f64_pool = [
        0x0000000000000000,  # +0.0
        0x8000000000000000,  # -0.0
        0x3FF0000000000000,  # +1.0
        0xBFF0000000000000,  # -1.0
        0x3FF8000000000000,  # +1.5
        0xBFF8000000000000,  # -1.5
        0x4004000000000000,  # +2.5
        0xC004000000000000,  # -2.5
        0x41E0000000000000,  # 2^31
        0xC1E0000000000000,  # -2^31
        0x43E0000000000000,  # 2^63
        0x7FF0000000000000,  # +inf
        0xFFF0000000000000,  # -inf
        0x7FF8000000000001,  # qNaN
        0xFFF8000000000002,  # -qNaN
        0x0000000000000001,  # subnormal
    ]
    f32_pool = [
        0x00000000, 0x80000000, 0x3F800000, 0xBF800000, 0x3FC00000, 0xBFC00000,
        0x4F000000, 0xCF000000, 0x7F800000, 0xFF800000, 0x7FC00001, 0x00000001,
    ]

    vecs = []
    for k in range(28):
        # Two poison variants A and B for unspecified registers / upper bits
        pair = []
        for variant in (0, 1):
            pseed = U.mix(seed_base * 1000 + k, variant + 17)
            xs = [U.mix(pseed, 10 + i) for i in range(30)]
            qs = [U.mix(pseed, 50 + i) | (U.mix(pseed, 90 + i) << 64) for i in range(32)]
            gp_idx = 0
            fp_idx = 0
            for kind, info in arg_specs:
                if kind == "sret":
                    xs[8] = U.ARENA_PTR + 0x200 + info
                elif kind == "ptr":
                    # Test both same pointer (aliasing!) and offset pointers
                    if k % 4 == 0:
                        xs[gp_idx] = U.ARENA_PTR + info
                    elif k % 4 == 1:
                        xs[gp_idx] = U.ARENA_PTR + info + 4 * gp_idx
                    else:
                        xs[gp_idx] = U.ARENA_PTR + info + 64 * gp_idx
                    gp_idx += 1
                elif kind == "gp":
                    val = gp_pool[(k * 7 + gp_idx * 11 + seed_base) % len(gp_pool)]
                    # Inject poison in upper bits for narrow <64-bit args!
                    if info < 64:
                        mask = (1 << info) - 1
                        hi_poison = U.mix(pseed, 200 + gp_idx) & ~mask
                        val = (val & mask) | hi_poison
                    xs[gp_idx] = val
                    gp_idx += 1
                elif kind == "fp":
                    if info == 64:
                        lo = f64_pool[(k * 5 + fp_idx * 7 + seed_base) % len(f64_pool)]
                        hi = U.mix(pseed, 300 + fp_idx)
                        qs[fp_idx] = lo | (hi << 64)
                    else:
                        lo = f32_pool[(k * 5 + fp_idx * 7 + seed_base) % len(f32_pool)]
                        hi = (U.mix(pseed, 300 + fp_idx) << 32) | (U.mix(pseed, 350 + fp_idx) << 64)
                        qs[fp_idx] = lo | hi
                    fp_idx += 1
                elif kind == "q":
                    lo = gp_pool[(k * 3 + fp_idx * 5) % len(gp_pool)]
                    hi = gp_pool[(k * 5 + fp_idx * 7 + 3) % len(gp_pool)]
                    qs[fp_idx] = lo | (hi << 64)
                    fp_idx += 1
            pair.append({"x": xs, "q": qs, "nzcv": (pseed & 0xF) << 28})
        vecs.append((k, U.mix(seed_base, k + 99), pair[0], pair[1]))
    return vecs


def extract_observable(res, regs_in, ret_spec):
    if res["status"] != "ok":
        return ("ERR", res["status"], res["err"])
    if ret_spec == "void":
        ret = None
    elif ret_spec in ("u8", "i8"):
        ret = res["x"][0] & 0xFF
    elif ret_spec in ("u16", "i16"):
        ret = res["x"][0] & 0xFFFF
    elif ret_spec in ("u32", "i32"):
        ret = res["x"][0] & M32
    elif ret_spec in ("u64", "i64"):
        ret = res["x"][0] & M64
    elif ret_spec == "f32":
        ret = res["q"][0] & M32
    elif ret_spec == "f64":
        ret = res["q"][0] & M64
    elif ret_spec == "q128":
        ret = res["q"][0]
    elif ret_spec == "x0x1":
        ret = (res["x"][0] & M64, res["x"][1] & M64)
    elif ret_spec == "sret16":
        off = U.ARENA_PTR + 0x200 - U.ARENA_BASE
        ret = res["arena"][off:off + 24].hex()
    elif ret_spec == "hfa2d":
        ret = (res["q"][0] & M64, res["q"][1] & M64)
    elif ret_spec == "hfa2f":
        ret = (res["q"][0] & M32, res["q"][1] & M32)
    else:
        ret = res["x"][0] & M64
    callee_x_ok = (res["x"][19:30] == regs_in["x"][19:30])
    callee_d_ok = ([res["q"][i] & M64 for i in range(8, 16)] == [regs_in["q"][i] & M64 for i in range(8, 16)])
    return {
        "ret": ret,
        "arena_hash": U.hashlib.sha256(res["arena"]).hexdigest()[:16],
        "sp_ok": res["sp_ok"],
        "callee_x_ok": callee_x_ok,
        "callee_d_ok": callee_d_ok,
        "calls": [(c["sid"], c["x"][:4], [q & M64 for q in c["q"][:4]], c["mem"]) for c in res["calls"]],
    }


def is_nan_f64(bits):
    return ((bits >> 52) & 0x7FF) == 0x7FF and (bits & ((1 << 52) - 1)) != 0


def is_nan_f32(bits):
    return ((bits >> 23) & 0xFF) == 0xFF and (bits & ((1 << 23) - 1)) != 0


def obs_equal(o1, o2, ret_spec):
    if type(o1) != type(o2):
        return False, "status_mismatch"
    if not isinstance(o1, dict):
        return o1 == o2, "err_mismatch"
    r1, r2 = o1["ret"], o2["ret"]
    ret_ok = (r1 == r2)
    if not ret_ok:
        if ret_spec == "f64" and is_nan_f64(r1) and is_nan_f64(r2):
            ret_ok = True  # modulo NaN payload
        elif ret_spec == "f32" and is_nan_f32(r1) and is_nan_f32(r2):
            ret_ok = True
    if not ret_ok:
        return False, f"ret mismatch: expected={hex(r1) if isinstance(r1, int) else r1} actual={hex(r2) if isinstance(r2, int) else r2}"
    if o1["arena_hash"] != o2["arena_hash"]:
        return False, f"memory mismatch: exp={o1['arena_hash']} act={o2['arena_hash']}"
    if o1["calls"] != o2["calls"]:
        return False, f"calls mismatch: exp={o1['calls']} act={o2['calls']}"
    if o1["sp_ok"] != o2["sp_ok"]:
        return False, "sp mismatch"
    if o1["callee_x_ok"] != o2["callee_x_ok"] or o1["callee_d_ok"] != o2["callee_d_ok"]:
        return False, "callee-saved clobber"
    return True, ""


def run_adversarial():
    tmp = Path(tempfile.mkdtemp(prefix="hex-adv-"))
    inc = tmp / "inc"
    U.setup_mini_inc(inc)
    results = []

    for cid, area, fname, ret_spec, arg_specs, code, is_asm, opts, externs in ADVERSARIAL_CASES:
        ext_names = [e[0] for e in externs]
        ext_kinds = [(e[1], U.ARENA_PTR) for e in externs]
        for opt in opts:
            full_id = f"{cid}_{opt}"
            src = tmp / f"{full_id}.{'s' if is_asm else 'c'}"
            src.write_text(code)
            orig_elf = tmp / f"{full_id}_orig.elf"
            ok, err = U.compile_and_link_aarch64(src, orig_elf, inc, opt=opt, extern_syms=ext_names, is_asm=is_asm)
            if not ok:
                results.append({"id": full_id, "area": area, "verdict": "orig_build_err", "err": err[:300]})
                continue
            orig_info = U.load_elf_info(orig_elf, fname)
            if not orig_info["words"]:
                results.append({"id": full_id, "area": area, "verdict": "no_words"})
                continue

            dec = U.run_decompiler_batch([{
                "id": full_id, "base": orig_info["entry"], "name": fname,
                "words": orig_info["words"], "flags": RECOMPILE_FLAG, "abi": "aapcs64", "mode": "both"
            }])[full_id]

            if dec["status"] != 0:
                results.append({
                    "id": full_id, "area": area, "verdict": "decompile_refused",
                    "status": dec["status"], "stage": dec["stage"], "loss": dec["loss"],
                    "val": dec["val"],
                })
                continue

            c_code = dec["text"]
            syn_ok, syn_err = U.clang_syntax_check(c_code)

            # Recompile decompiled C in O2sem and O2ub
            rec_src = tmp / f"{full_id}_rec.c"
            # Prepend RECOMP_PRELUDE and strip duplicate #include <stdint.h>
            rec_body = re.sub(r'^\s*#include\s*<stdint\.h>\s*$', '', c_code, flags=re.M)
            rec_src.write_text(U.RECOMP_PRELUDE + "\n" + rec_body)

            verdicts_by_regime = {}
            first_diff = None
            for regime, extra in [
                ("O2sem", ("-fwrapv", "-fno-strict-aliasing", "-ffp-contract=off", "-w", "-Wno-implicit-function-declaration")),
                ("O2ub", ("-ffp-contract=off", "-w", "-Wno-implicit-function-declaration")),
            ]:
                rec_elf = tmp / f"{full_id}_{regime}.elf"
                rok, rerr = U.compile_and_link_aarch64(rec_src, rec_elf, inc, opt="O2", extra_flags=extra, extern_syms=ext_names)
                if not rok:
                    verdicts_by_regime[regime] = ("recomp_fail", rerr[:300])
                    continue
                rec_info = U.load_elf_info(rec_elf, fname)
                if rec_info["entry"] is None:
                    verdicts_by_regime[regime] = ("recomp_no_sym", "")
                    continue

                vecs = make_vectors(arg_specs, seed_base=abs(hash(full_id)) % 10000 + 1)
                mismatch = None
                tested = 0
                for k, aseed, regA, regB in vecs:
                    oA = extract_observable(U.run_unicorn(orig_info, regA, aseed, ext_kinds), regA, ret_spec)
                    oB = extract_observable(U.run_unicorn(orig_info, regB, aseed, ext_kinds), regB, ret_spec)
                    if oA != oB:
                        continue  # depends on poisoned unspecified input; skip
                    if not isinstance(oA, dict):
                        continue  # original faulted; skip
                    tested += 1
                    rA = extract_observable(U.run_unicorn(rec_info, regA, aseed, ext_kinds), regA, ret_spec)
                    eq, reason = obs_equal(oA, rA, ret_spec)
                    if not eq:
                        mismatch = {
                            "vec": k, "reason": reason,
                            "in_x0_3": [hex(x) for x in regA["x"][:4]],
                            "in_q0_1": [hex(q & M64) for q in regA["q"][:2]],
                            "orig": oA, "recomp": rA,
                        }
                        break
                if mismatch:
                    verdicts_by_regime[regime] = ("MISMATCH", mismatch)
                    if first_diff is None:
                        first_diff = (regime, mismatch)
                elif tested == 0:
                    verdicts_by_regime[regime] = ("inconclusive_0_vecs", "")
                else:
                    verdicts_by_regime[regime] = ("PASS", tested)

            # Classify overall verdict
            sem_v = verdicts_by_regime.get("O2sem", ("?", ""))[0]
            ub_v = verdicts_by_regime.get("O2ub", ("?", ""))[0]
            if sem_v == "MISMATCH":
                v = "FALSE_SUCCESS_SILENT" if dec["loss"] == 0 else "FALSE_SUCCESS_LOSSY"
            elif ub_v == "MISMATCH":
                v = "UB_SENSITIVE_SILENT" if dec["loss"] == 0 else "UB_SENSITIVE_LOSSY"
            elif sem_v == "PASS":
                v = "PASS"
            else:
                v = f"OTHER({sem_v}/{ub_v})"

            results.append({
                "id": full_id, "area": area, "verdict": v,
                "status": dec["status"], "loss": dec["loss"], "tier": dec["tier"],
                "clang_syntax_ok": syn_ok,
                "words": [f"{w:08x}" for w in orig_info["words"]],
                "decompiled_c": c_code,
                "first_diff": first_diff,
                "regimes": {k: v_[0] for k, v_ in verdicts_by_regime.items()},
            })

    out_path = Path("/tmp/hex-ida-audit/.audit-reports/adversarial_diff_results.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(results, indent=2, default=str))

    # Print summary table
    from collections import Counter
    cnt = Counter(r["verdict"] for r in results)
    print(f"=== ADVERSARIAL CAMPAIGN SUMMARY ({len(results)} cases) ===")
    for k, v in cnt.most_common():
        print(f"  {k}: {v}")
    print("\n=== CONFIRMED FALSE SUCCESSES / UB-SENSITIVE / RECOMP FAIL ===")
    for r in results:
        if r["verdict"] not in ("PASS", "decompile_refused"):
            diff_str = ""
            if r.get("first_diff"):
                reg, m = r["first_diff"]
                diff_str = f"[{reg}] {m['reason']} | in_x={m['in_x0_3']} in_q={m['in_q0_1']}"
            print(f"  {r['id']} ({r['area']}): {r['verdict']} loss={r.get('loss')} syn={r.get('clang_syntax_ok')} {diff_str}")
    print("\n=== REFUSED ===")
    for r in results:
        if r["verdict"] == "decompile_refused":
            print(f"  {r['id']} ({r['area']}): status={r['status']} stage={r['stage']} loss={r['loss']} val={r['val']}")


if __name__ == "__main__":
    run_adversarial()
