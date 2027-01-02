#include <cassert>
#include "decompiler/ida_message_send.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include "decompiler/ir/arm64_decode.hpp"

#include "decompiler/ir/ir_core.hpp"
#include "hex_deobf.hpp"
#include "decompiler/ir/ir_expr_simplify.hpp"
#include "decompiler/ir/ir_naming.hpp"
#include "decompiler/ir/ir_objc_swift.hpp"
#include "decompiler/user_context.hpp"

using namespace hex::decompiler;
using namespace hex::decompiler::ir;

namespace {

static uint32_t g_checks = 0u;

#define CHECK(cond) do { assert(cond); ++g_checks; } while (0)

struct IrBuilder {
  IrInst insts[128];
  uint32_t count = 0u;

  IrBuilder() { std::memset(insts, 0, sizeof(insts)); }

  uint32_t add(IrOp op, uint8_t width = 64u, uint32_t src0 = kNoVal,
               uint32_t src1 = kNoVal, uint32_t src2 = kNoVal,
               uint64_t imm = 0ULL, uint8_t subop = 0u, uint32_t slot = kNoVal) {
    assert(count < 128u);
    IrInst& ins = insts[count];
    ins = IrInst{};
    ins.op = op;
    ins.width = width;
    ins.subop = subop;
    ins.dead = 0u;
    ins.block = 0u;
    ins.slot = slot;
    ins.src0 = src0;
    ins.src1 = src1;
    ins.src2 = src2;
    ins.mem_token = kNoVal;
    ins.imm = imm;
    ins.pc = 0x10000ULL + static_cast<uint64_t>(count) * 4ULL;
    ins.var_idx = -1;
    return count++;
  }

  uint32_t param(uint32_t slot, uint8_t width = 64u) {
    return add(OP_PARAM, width, kNoVal, kNoVal, kNoVal, 0ULL, 0u, slot);
  }

  uint32_t callee_saved(uint32_t slot, uint8_t width = 64u) {
    return add(OP_CALLEE_SAVED, width, kNoVal, kNoVal, kNoVal, 0ULL, 0u, slot);
  }

  uint32_t konst(uint64_t imm, uint8_t width = 64u) {
    return add(OP_CONST, width, kNoVal, kNoVal, kNoVal, imm, 0u, kNoVal);
  }
};

// =============================================================================
// 1. NZCV Flag -> Comparison Folding Tests
// =============================================================================

static void test_nzcv_comparison_folding() {
  IrBuilder b;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 32u);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 32u);
  const uint32_t fl_sub = b.add(OP_FLAG_SUB, 32u, p0, p1);

  struct Case {
    uint8_t cond;
    CmpOp expected;
    const char* tok;
    uint8_t is_signed;
  };
  const Case sub_cases[] = {
      {0x0u, CMP_EQ,  "==", 0u},
      {0x1u, CMP_NE,  "!=", 0u},
      {0x2u, CMP_UGE, ">=", 0u},
      {0x3u, CMP_ULT, "<",  0u},
      {0x8u, CMP_UGT, ">",  0u},
      {0x9u, CMP_ULE, "<=", 0u},
      {0xAu, CMP_SGE, ">=", 1u},
      {0xBu, CMP_SLT, "<",  1u},
      {0xCu, CMP_SGT, ">",  1u},
      {0xDu, CMP_SLE, "<=", 1u},
  };
  for (const auto& tc : sub_cases) {
    FoldedCmp fc{};
    CHECK(fold_nzcv_comparison(b.insts, b.count, fl_sub, tc.cond, &fc));
    CHECK(fc.op == tc.expected);
    CHECK(fc.is_signed == tc.is_signed);
    CHECK(fc.lhs == p0 && fc.rhs == p1);
    CHECK(std::strcmp(cmp_op_token(fc.op), tc.tok) == 0);
    CHECK(invert_cmp_op(invert_cmp_op(fc.op)) == fc.op);
  }

  // TST sign-bit mask: TST(x, 0x80000000) EQ -> x >= 0, NE -> x < 0
  const uint32_t sign_mask = b.konst(0x80000000ULL, 32u);
  const uint32_t fl_tst = b.add(OP_FLAG_TST, 32u, p0, sign_mask);
  {
    FoldedCmp fc{};
    CHECK(fold_nzcv_comparison(b.insts, b.count, fl_tst, 0x0u, &fc));
    CHECK(fc.op == CMP_SGE && fc.is_signed == 1u && fc.rhs_is_zero == 1u);
    CHECK(fold_nzcv_comparison(b.insts, b.count, fl_tst, 0x1u, &fc));
    CHECK(fc.op == CMP_SLT && fc.is_signed == 1u && fc.rhs_is_zero == 1u);
  }

  // ADD with rhs == 0: signed comparisons against 0
  const uint32_t zero32 = b.konst(0ULL, 32u);
  const uint32_t fl_add0 = b.add(OP_FLAG_ADD, 32u, p0, zero32);
  {
    FoldedCmp fc{};
    CHECK(fold_nzcv_comparison(b.insts, b.count, fl_add0, 0xBu, &fc));
    CHECK(fc.op == CMP_SLT && fc.is_signed == 1u && fc.rhs_is_zero == 1u);
    CHECK(fold_nzcv_comparison(b.insts, b.count, fl_add0, 0xCu, &fc));
    CHECK(fc.op == CMP_SGT && fc.is_signed == 1u && fc.rhs_is_zero == 1u);
  }

  // Constant comparison folding in BlockTerm & OP_SELECT via simplify_ir_expressions
  const uint32_t c_neg5 = b.konst(static_cast<uint64_t>(static_cast<uint32_t>(-5)), 32u);
  const uint32_t c_pos3 = b.konst(3ULL, 32u);
  const uint32_t fl_const = b.add(OP_FLAG_SUB, 32u, c_neg5, c_pos3);
  const uint32_t sel_signed = b.add(OP_SELECT, 32u, fl_const, p0, p1, 0ULL, 0xBu);  // -5 < 3 (signed) -> true -> p0

  BlockTerm terms[1]{};
  terms[0].op = TERM_COND_FLAG;
  terms[0].width = 32u;
  terms[0].cond = 0x3u;  // (uint32)(-5) < 3 (unsigned) -> false -> succ_false
  terms[0].val = fl_const;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;

  FoldedCmp blk_cmps[1]{};
  FoldedCmp sel_cmps[128]{};
  ExprSimplifyOutputs outs{};
  outs.block_cmps = blk_cmps;
  outs.block_cmp_cap = 1u;
  outs.select_cmps = sel_cmps;
  outs.select_cmp_cap = 128u;
  ExprSimplifyStats stats{};

  simplify_ir_expressions(b.insts, &b.count, 128u, terms, 1u, nullptr, &outs, &stats);
  CHECK(stats.nzcv_folds >= 2u);
  CHECK(sel_cmps[sel_signed].op == CMP_ALWAYS_TRUE && sel_cmps[sel_signed].const_val == 1u);
  CHECK(b.insts[sel_signed].op == OP_COPY && b.insts[sel_signed].src0 == p0);
  CHECK(blk_cmps[0].op == CMP_ALWAYS_FALSE && blk_cmps[0].const_val == 0u);
  CHECK(terms[0].op == TERM_BR && terms[0].succ_true == 2);
}

// =============================================================================
// 2. Pointer Arithmetic -> Array Index / Struct Field Offset Recognition
// =============================================================================

static void test_pointer_and_array_recognition() {
  IrBuilder b;
  const uint32_t base = b.param(reg_slot_gp(0u), 64u);
  const uint32_t idx32 = b.param(reg_slot_gp(1u), 32u);
  const uint32_t idx_sext = b.add(OP_SEXT, 64u, idx32);

  // Case 1: base + (idx << 3) -> array index with scale 8
  const uint32_t sh3 = b.konst(3ULL, 64u);
  const uint32_t scaled8 = b.add(OP_SHL, 64u, idx_sext, sh3);
  const uint32_t addr_arr = b.add(OP_ADD, 64u, base, scaled8);

  PtrAccessInfo info{};
  CHECK(analyze_pointer_expr(b.insts, b.count, addr_arr, 8u, &info));
  CHECK(info.kind == PTR_EXPR_ARRAY_INDEX);
  CHECK(info.base_val == base);
  CHECK(info.index_val == idx32);
  CHECK(info.scale == 8ULL);
  CHECK(info.index_signed == 1u);
  CHECK(info.field_offset == 0LL);

  // REG-IR-W-ADDRESS. LSL X9, X9, #3 followed by ADD W8, W8, W9
  // zeroes the high word of the sum. The 64-bit scale alone cannot
  // establish an array reference. Keep any outer X offset separate.
  const uint32_t low_sum = b.add(OP_ADD, 32u, base, scaled8);
  CHECK(analyze_pointer_expr(b.insts, b.count, low_sum, 8u, &info));
  CHECK(info.kind == PTR_EXPR_DIRECT && info.base_val == low_sum);
  const uint32_t low_sub = b.add(OP_SUB, 32u, base, sh3);
  const uint32_t outer = b.add(OP_ADD, 64u, low_sub, sh3);
  CHECK(analyze_pointer_expr(b.insts, b.count, outer, 1u, &info));
  CHECK(info.kind == PTR_EXPR_STRUCT_FIELD && info.base_val == low_sub);
  CHECK(info.field_offset == 3LL);

  // Case 2: (idx * 24) + base + 12 -> array of structs + field offset 12
  const uint32_t c24 = b.konst(24ULL, 64u);
  const uint32_t scaled24 = b.add(OP_MUL, 64u, idx_sext, c24);
  const uint32_t arr_base = b.add(OP_ADD, 64u, scaled24, base);
  const uint32_t c12 = b.konst(12ULL, 64u);
  const uint32_t addr_arr_field = b.add(OP_ADD, 64u, arr_base, c12);

  CHECK(analyze_pointer_expr(b.insts, b.count, addr_arr_field, 4u, &info));
  CHECK(info.kind == PTR_EXPR_ARRAY_STRUCT_FIELD);
  CHECK(info.base_val == base);
  CHECK(info.index_val == idx32);
  CHECK(info.scale == 24ULL);
  CHECK(info.field_offset == 12LL);

  // Case 3: chained struct field offset (base + 16) + 8 = base + 24
  const uint32_t c16 = b.konst(16ULL, 64u);
  const uint32_t c8 = b.konst(8ULL, 64u);
  const uint32_t addr_f1 = b.add(OP_ADD, 64u, base, c16);
  const uint32_t addr_f2 = b.add(OP_ADD, 64u, addr_f1, c8);

  CHECK(analyze_pointer_expr(b.insts, b.count, addr_f2, 8u, &info));
  CHECK(info.kind == PTR_EXPR_STRUCT_FIELD);
  CHECK(info.base_val == base);
  CHECK(info.field_offset == 24LL);

  // Case 4: negative offset base - 16
  const uint32_t addr_neg = b.add(OP_SUB, 64u, base, c16);
  CHECK(analyze_pointer_expr(b.insts, b.count, addr_neg, 4u, &info));
  CHECK(info.kind == PTR_EXPR_STRUCT_FIELD);
  CHECK(info.base_val == base);
  CHECK(info.field_offset == -16LL);

  // Integrated memory load pass via simplify_ir_expressions
  const uint32_t ld_arr = b.add(OP_MEM_LOAD, 64u, addr_arr);
  b.insts[ld_arr].mem_bytes = 8u;
  const uint32_t ld_fld = b.add(OP_MEM_LOAD, 64u, addr_f2);
  b.insts[ld_fld].mem_bytes = 8u;

  PtrAccessInfo ptr_tbl[128]{};
  ExprSimplifyOutputs outs{};
  outs.ptr_accesses = ptr_tbl;
  outs.ptr_access_cap = 128u;
  ExprSimplifyStats stats{};
  simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, &outs, &stats);
  CHECK(stats.ptr_array_matches == 1u);
  CHECK(stats.ptr_field_matches == 1u);
  CHECK(ptr_tbl[ld_arr].kind == PTR_EXPR_ARRAY_INDEX && ptr_tbl[ld_arr].scale == 8ULL);
  CHECK(ptr_tbl[ld_fld].kind == PTR_EXPR_STRUCT_FIELD && ptr_tbl[ld_fld].field_offset == 24LL);
}

// =============================================================================
// 3. Magic-Constant Division & Modulo Recovery Tests
// =============================================================================

static void test_magic_division_and_modulo() {
  // 3a. Unsigned 32-bit x / 10 and x % 10: M = 0xCCCCCCCD, shift = 35
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xz = b.add(OP_ZEXT, 64u, x);
    const uint32_t m = b.konst(0xCCCCCCCDULL, 64u);
    const uint32_t prod = b.add(OP_MUL, 64u, xz, m);
    const uint32_t sh = b.konst(35ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, prod, sh);
    const uint32_t c10 = b.konst(10ULL, 32u);
    const uint32_t q10 = b.add(OP_MUL, 32u, q, c10);
    const uint32_t rem = b.add(OP_SUB, 32u, x, q10);

    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && !md.is_signed && !md.is_modulo && md.width == 32u);
    CHECK(md.dividend == x && md.divisor == 10ULL);

    CHECK(match_magic_div_mod(b.insts, b.count, rem, &md));
    CHECK(md.matched && !md.is_signed && md.is_modulo && md.width == 32u);
    CHECK(md.dividend == x && md.divisor == 10ULL && md.quotient_inst == q);

    // Run full simplify_ir_expressions and verify in-place rewrite to OP_UDIV
    MagicDivMatch md_tbl[128]{};
    ExprSimplifyOutputs outs{};
    outs.magic_divs = md_tbl;
    outs.magic_div_cap = 128u;
    ExprSimplifyStats stats{};
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, &outs, &stats);
    CHECK(stats.magic_div_recoveries == 1u);
    CHECK(stats.magic_mod_recoveries == 1u);
    CHECK(b.insts[q].op == OP_UDIV && b.insts[q].src0 == x);
    CHECK(b.insts[b.insts[q].src1].op == OP_CONST && b.insts[b.insts[q].src1].imm == 10ULL);
    CHECK(md_tbl[rem].matched && md_tbl[rem].is_modulo && md_tbl[rem].divisor == 10ULL);
  }

  // A narrow source extension must survive the division rewrite: x=256
  // gives 0, not 85. The original dividend is the low byte, not all W0.
  const uint32_t narrow_widths[] = {8u, 16u};
  for (const uint32_t narrow : narrow_widths) {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xz = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, narrow);
    const uint32_t m = b.konst(0xAAAAAAABULL, 64u);
    const uint32_t prod = b.add(OP_MUL, 64u, xz, m);
    const uint32_t sh = b.konst(33ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, prod, sh);
    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && !md.is_signed && !md.is_modulo && md.width == 32u);
    CHECK(md.dividend == xz && md.divisor == 3ULL);
  }

  // 3b. Unsigned 32-bit add-fixup x / 7: M = 0x24924925, t = (x*M)>>32, q = (t + ((x - t) >> 1)) >> 2
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xz = b.add(OP_ZEXT, 64u, x);
    const uint32_t m = b.konst(0x24924925ULL, 64u);
    const uint32_t prod = b.add(OP_MUL, 64u, xz, m);
    const uint32_t sh32 = b.konst(32ULL, 64u);
    const uint32_t t = b.add(OP_LSR, 64u, prod, sh32);
    const uint32_t diff = b.add(OP_SUB, 32u, x, t);
    const uint32_t sh1 = b.konst(1ULL, 32u);
    const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
    const uint32_t sum = b.add(OP_ADD, 32u, t, half);
    const uint32_t sh2 = b.konst(2ULL, 32u);
    const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);

    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && !md.is_signed && !md.is_modulo && md.width == 32u);
    CHECK(md.dividend == x && md.divisor == 7ULL);
  }

  // 3c. Unsigned 64-bit UMULH: x / 10 (M = 0xCCCCCCCCCCCCCCCD, post_shift = 3)
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 64u);
    const uint32_t m = b.konst(0xCCCCCCCCCCCCCCCDULL, 64u);
    const uint32_t hi = b.add(OP_MUL, 64u, x, m, kNoVal, 0ULL, kMulSubopUmulh);
    const uint32_t sh3 = b.konst(3ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, hi, sh3);

    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && !md.is_signed && !md.is_modulo && md.width == 64u);
    CHECK(md.dividend == x && md.divisor == 10ULL);
  }

  // 3d. Signed 32-bit x / 3 (M = 0x55555556, shift = 32, + (x >> 31)) and x % 3
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xs = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
    const uint32_t m = b.konst(0x55555556ULL, 64u);
    const uint32_t prod = b.add(OP_MUL, 64u, xs, m);
    const uint32_t sh32 = b.konst(32ULL, 64u);
    const uint32_t hi = b.add(OP_ASR, 64u, prod, sh32);
    const uint32_t sh31 = b.konst(31ULL, 32u);
    const uint32_t sign = b.add(OP_LSR, 32u, x, sh31);
    const uint32_t q = b.add(OP_ADD, 32u, hi, sign);
    const uint32_t c3 = b.konst(3ULL, 32u);
    const uint32_t q3 = b.add(OP_MUL, 32u, q, c3);
    const uint32_t rem = b.add(OP_SUB, 32u, x, q3);

    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && md.is_signed && !md.is_modulo && md.width == 32u);
    CHECK(md.dividend == x && md.divisor == 3ULL);

    CHECK(match_magic_div_mod(b.insts, b.count, rem, &md));
    CHECK(md.matched && md.is_signed && md.is_modulo && md.divisor == 3ULL);
    // A malformed extension without a source width cannot prove signed division.
    b.insts[xs].imm = 0ULL;
    CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
  }

  // 3e. Signed 32-bit with add-x fixup: x / 7 (M = 0x92492493, post_shift = 2)
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xs = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
    const uint32_t m = b.konst(0xFFFFFFFF92492493ULL, 64u);
    const uint32_t prod = b.add(OP_MUL, 64u, xs, m);
    const uint32_t sh32 = b.konst(32ULL, 64u);
    const uint32_t hi = b.add(OP_ASR, 64u, prod, sh32);
    const uint32_t hi_x = b.add(OP_ADD, 32u, hi, x);
    const uint32_t sh2 = b.konst(2ULL, 32u);
    const uint32_t sh_res = b.add(OP_ASR, 32u, hi_x, sh2);
    const uint32_t sh31 = b.konst(31ULL, 32u);
    const uint32_t sign = b.add(OP_LSR, 32u, x, sh31);
    const uint32_t q = b.add(OP_ADD, 32u, sh_res, sign);

    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && md.is_signed && !md.is_modulo && md.width == 32u);
    CHECK(md.dividend == x && md.divisor == 7ULL);
    // A malformed extension without a source width cannot prove signed division.
    b.insts[xs].imm = 0ULL;
    CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
  }

  // 3f. Signed power-of-2 division: x / 8
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t sh31 = b.konst(31ULL, 32u);
    const uint32_t s = b.add(OP_ASR, 32u, x, sh31);
    const uint32_t sh29 = b.konst(29ULL, 32u);
    const uint32_t bias = b.add(OP_LSR, 32u, s, sh29);
    const uint32_t adj = b.add(OP_ADD, 32u, x, bias);
    const uint32_t sh3 = b.konst(3ULL, 32u);
    const uint32_t q = b.add(OP_ASR, 32u, adj, sh3);

    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && md.is_signed && !md.is_modulo && md.width == 32u);
    CHECK(md.dividend == x && md.divisor == 8ULL);
  }

  // 3g. Negative test: arbitrary non-magic multiplier must NOT match
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xz = b.add(OP_ZEXT, 64u, x);
    const uint32_t bogus_m = b.konst(0x12345678ULL, 64u);
    const uint32_t prod = b.add(OP_MUL, 64u, xz, bogus_m);
    const uint32_t sh33 = b.konst(33ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, prod, sh33);

    MagicDivMatch md{};
    CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
  }
}

// =============================================================================
// 4. MBA Simplifier Integration Tests (mba_simplifier.cpp)
// =============================================================================

static void test_unproven_zero_test_is_unchanged() {
  // AUDIT-R2-C-01: high-bit projection of a zero test over the low halfword.
  // At an input of 0xab00, t=0 and the original reports the high bit set.
  // Equality on sampled inputs must not authorize replacing this by zero.
  IrBuilder b;
  const uint32_t x = b.param(reg_slot_gp(0u), 64u);
  const uint32_t low = b.add(OP_AND, 64u, x, b.konst(0xffffu, 64u));
  const uint32_t t = b.add(OP_XOR, 64u, low, b.konst(0xab00u, 64u));
  const uint32_t negative = b.add(OP_NEG, 64u, t);
  const uint32_t any = b.add(OP_OR, 64u, t, negative);
  const uint32_t inverted = b.add(OP_NOT, 64u, any);
  const uint32_t root = b.add(OP_AND, 64u, inverted, b.konst(0x8000000000000000ULL, 64u));
  const uint32_t count = b.count;
  uint32_t new_root = kNoVal;
  CHECK(!try_simplify_ir_mba(b.insts, &b.count, 128u, root, &new_root));
  CHECK(b.count == count && new_root == kNoVal);
  CHECK(b.insts[root].op == OP_AND && b.insts[root].src0 == inverted);
}

static void test_mba_verifier_bounds() {
  // AUDIT-R1-C-001: compare like-sized expressions and enumerate their
  // declared variables, not a smaller unrelated input domain.
  const HexMbaNode word[] = {{HEX_MBA_VAR, 0u, 0u, HEX_MBA_FLAG_WIDTH32, 0}};
  const HexMbaNode wide[] = {{HEX_MBA_VAR, 0u, 0u, HEX_MBA_FLAG_WIDTH64, 0}};
  const HexMbaNode high_var[] = {{HEX_MBA_VAR, 2u, 0u, HEX_MBA_FLAG_WIDTH64, 0}};
  const HexMbaNode mixed[] = {
    {HEX_MBA_VAR, 0u, 0u, HEX_MBA_FLAG_WIDTH32, 0},
    {HEX_MBA_CONST, 0u, 0u, HEX_MBA_FLAG_WIDTH64, 0},
    {HEX_MBA_ADD, 0u, 1u, HEX_MBA_FLAG_WIDTH64, 0},
  };
  HexMbaProofResult proof{};
  CHECK(hex_mba_verify_equiv(wide, 1, 0, wide, 1, 0, 1, &proof) == HEX_OK);
  CHECK(proof.layer1_tt_ok && proof.layer2_basis_ok && proof.layer3_rand64_ok);
  CHECK(hex_mba_verify_equiv(word, 1, 0, wide, 1, 0, 1, &proof) == HEX_ERR_INVALID_ARG);
  CHECK(!proof.layer1_tt_ok && !proof.layer2_basis_ok && !proof.layer3_rand64_ok && !proof.committed);
  CHECK(hex_mba_verify_equiv(mixed, 3, 2, mixed, 3, 2, 1, &proof) == HEX_ERR_INVALID_ARG);
  CHECK(hex_mba_verify_equiv(mixed, 3, 2, wide, 1, 0, 1, &proof) == HEX_ERR_INVALID_ARG);
  CHECK(hex_mba_verify_equiv(wide, 1, 0, mixed, 3, 2, 1, &proof) == HEX_ERR_INVALID_ARG);
  CHECK(hex_mba_verify_equiv(high_var, 1, 0, high_var, 1, 0, 2, &proof) == HEX_ERR_INVALID_ARG);
  CHECK(hex_mba_verify_equiv(high_var, 1, 0, high_var, 1, 0, 3, &proof) == HEX_OK);
  CHECK(hex_mba_verify_equiv(wide, 1, 0, wide, 1, 0, 0xffffffffu, &proof) == HEX_ERR_INVALID_ARG);
}

// REG-MBA-BLOCK-SCRATCH. At 32769 instructions, three blocks used
// to occupy 24 arena bytes while the packed use buffer was idle.
static void test_mba_block_scratch() {
  enum class Site { Entry, Local, Vacant, InvalidBlock, AllDead, TightArena };
  static IrInst insts[32832];
  // Three words fit after 32720 use counts but no longer fit at 32721.
  for (uint32_t n : {33u, 32720u, 32721u, 32768u, 32769u}) {
    for (Site site : {Site::Entry, Site::Local, Site::Vacant, Site::InvalidBlock, Site::AllDead, Site::TightArena}) {
      IrBuilder b;
      // An unsigned divide with no dead slot forces lazy use-count
      // initialization before the following MBA search.
      const uint32_t w = b.param(reg_slot_gp(1u), 32u);
      const uint32_t ext = b.add(OP_ZEXT, 64u, w);
      const uint32_t m = b.konst(0xcccccccdULL);
      const uint32_t prod = b.add(OP_MUL, 64u, ext, m);
      const uint32_t q = b.add(OP_LSR, 64u, prod, b.konst(35u));
      const uint32_t x = b.param(reg_slot_gp(0u));
      // (x + 1) + 3 needs a 4. Pick the first legal constant or
      // reuse the first dead slot in its own block. Ignore block 2.
      const uint32_t foreign = b.konst(4u);
      const uint32_t entry = b.konst(4u);
      const uint32_t hole = b.konst(99u);
      const uint32_t own = b.konst(4u);
      const uint32_t a = b.konst(1u);
      const uint32_t c = b.konst(3u);
      const uint32_t sum = b.add(OP_ADD, 64u, x, a);
      const uint32_t root = b.add(OP_ADD, 64u, sum, c);
      b.insts[foreign].block = site == Site::InvalidBlock ? 99u : 2u;  // invalid metadata falls back
      b.insts[entry].block = site == Site::Entry ? 0u : 2u;
      for (uint32_t i = hole; i < b.count; ++i) b.insts[i].block = 1u;
      b.insts[hole].dead = 1u;
      if (site != Site::Entry && site != Site::Local) b.insts[own].block = 2u;
      for (uint32_t i = 0; i < b.count; ++i) insts[i] = b.insts[i];
      for (uint32_t i = b.count; i < n; ++i) { insts[i] = IrInst{}; insts[i].dead = 1u; }
      if (site == Site::AllDead) {
        for (uint32_t i = 0u; i < b.count; ++i) insts[i].dead = 1u;
      }
      hex::Arena arena;
      alignas(8) uint8_t mem[128];
      arena.init_fixed(mem, sizeof(mem));
      ExprSimplifyOutputs outputs{};
      outputs.sparse_arena = &arena;
      ExprSimplifyStats stats{};
      uint32_t count = n;
      // 2049 blocks exceed the inline table and the small arena.
      const uint32_t blocks = site == Site::TightArena ? 2049u : 3u;
      simplify_ir_expressions(insts, &count, 32832u, nullptr, blocks, nullptr, &outputs, &stats);
      if (site == Site::AllDead) {
        CHECK(count == n && stats.mba_simplifications == 0u && insts[root].dead);
        CHECK(arena.used() == 0u);
        continue;
      }
      CHECK(insts[q].op == (n <= 32768u ? OP_UDIV : OP_LSR));
      const uint32_t selected = site == Site::Entry ? entry : site == Site::Local ? own : hole;
      CHECK(count == n && stats.mba_simplifications == 1u);
      CHECK(insts[root].op == OP_ADD);
      CHECK((insts[root].src0 == selected && insts[root].src1 == x) ||
            (insts[root].src1 == selected && insts[root].src0 == x));
      CHECK(insts[selected].op == OP_CONST && insts[selected].imm == 4u && !insts[selected].dead);
      CHECK(insts[hole].dead == (site == Site::Entry || site == Site::Local));
      CHECK(arena.used() == 0u);
    }
  }
}

static void test_mba_simplifier_integration() {
  // (x ^ y) + ((x & y) << 1)  ==>  x + y
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 64u);
    const uint32_t y = b.param(reg_slot_gp(1u), 64u);
    const uint32_t x_xor_y = b.add(OP_XOR, 64u, x, y);
    const uint32_t x_and_y = b.add(OP_AND, 64u, x, y);
    const uint32_t one = b.konst(1ULL, 64u);
    const uint32_t two_and = b.add(OP_SHL, 64u, x_and_y, one);
    const uint32_t root = b.add(OP_ADD, 64u, x_xor_y, two_and);

    ExprSimplifyStats stats{};
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, nullptr, &stats);
    CHECK(stats.mba_simplifications >= 1u);
    CHECK(b.insts[root].op == OP_ADD);
    const bool matches_xy =
        (b.insts[root].src0 == x && b.insts[root].src1 == y) ||
        (b.insts[root].src0 == y && b.insts[root].src1 == x);
    CHECK(matches_xy);
  }

  // (x | y) - (x & y)  ==>  x ^ y
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t y = b.param(reg_slot_gp(1u), 32u);
    const uint32_t x_or_y = b.add(OP_OR, 32u, x, y);
    const uint32_t x_and_y = b.add(OP_AND, 32u, x, y);
    const uint32_t root = b.add(OP_SUB, 32u, x_or_y, x_and_y);

    uint32_t new_root = kNoVal;
    CHECK(try_simplify_ir_mba(b.insts, &b.count, 128u, root, &new_root));
    CHECK(b.insts[root].op == OP_XOR);
    const bool matches_xy =
        (b.insts[root].src0 == x && b.insts[root].src1 == y) ||
        (b.insts[root].src0 == y && b.insts[root].src1 == x);
    CHECK(matches_xy);
  }
}

// =============================================================================
// 5. IDA Naming + UserDecompileContext + TIL + Reserved/Collision `_1` Tests
// =============================================================================

// A selector's punctuation is meaningful in a call label, not in a C declaration.
static void test_declaration_and_selector_names() {
  struct Label { const char* source; const char* declaration; bool selector; };
  const Label labels[] = {
      {"_Alignas", "_Alignas_1", false}, {"_Alignof", "_Alignof_1", false},
      {"_Atomic", "_Atomic_1", false}, {"_Generic", "_Generic_1", false},
      {"_Noreturn", "_Noreturn_1", false}, {"_Static_assert", "_Static_assert_1", false},
      {"_Thread_local", "_Thread_local_1", false}, {"_AtomicValue", "_AtomicValue", false},
      {"Gallery::frame", "Gallery__frame", false}, {"title2", "title2", false},
      {"objc_msgSend$title", "objc_msgSend_title", true},
      {"_objc_msgSend$setTint:blue_2:", "_objc_msgSend_setTint_blue_2_", true},
      {"imp___stubs___objc_msgSend$foo:", "imp___stubs___objc_msgSend_foo_", true},
      {"imp___stubs__objc_msgSend$title", "imp___stubs__objc_msgSend_title", true},
      {"imp___stubs___objc_msgSend$", "imp___stubs___objc_msgSend_", false},
      {"imp___stubs___objc_msgSend$foo:bar", "imp___stubs___objc_msgSend_foo_bar", false},
      {"objc_msgSend$", "objc_msgSend_", false},
      {"objc_msgSend$Palette::set<Blue>", "objc_msgSend_Palette__set_Blue_", false},
  };
  UserDecompileContext ctx{};
  for (const auto& label : labels) {
    const auto len = static_cast<uint32_t>(std::strlen(label.source));
    ctx.reset();
    CHECK(ctx.set_func(label.source, len, "void", 4u) == HEX_OK);
    CHECK(ctx.add_name(2u, label.source, len) == HEX_OK);
    const TilAddrSymbol names[] = {{1u, label.source, len}, {2u, "other", 5u}, {3u, label.source, len}};
    TilSymbolTable til{};
    til.addr_syms = names;
    til.addr_sym_count = 3u;
    IrNamingConfig cfg{};
    cfg.func_addr = 1u;
    cfg.default_func_name = "other";
    cfg.default_func_name_len = 5u;
    IrBuilder b;
    b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 2u);
    b.add(OP_TAILCALL, 64u, kNoVal, kNoVal, kNoVal, 3u);
    IrCallSymbolEntry calls[2]{};
    IrNameTable table{};
    table.calls = calls;
    table.call_cap = 2u;
    assign_ir_names(b.insts, b.count, &ctx, &til, &cfg, &table);
    CHECK(table.func_renamed_by_user && !table.func_named_by_til);
    CHECK(std::strcmp(table.func_name, label.declaration) == 0);
    CHECK(table.call_count == 2u && table.til_name_count == 1u);
    CHECK(calls[0].from_user_ctx && !calls[0].from_til);
    CHECK(!calls[1].from_user_ctx && calls[1].from_til);
    const char* displayed = label.selector ? label.source : label.declaration;
    for (const auto& call : calls) {
      CHECK(call.name_len == std::strlen(displayed) && std::strcmp(call.name, displayed) == 0);
    }

    assign_ir_names(nullptr, 0u, nullptr, &til, &cfg, &table);
    CHECK(!table.func_renamed_by_user && table.func_named_by_til);
    CHECK(std::strcmp(table.func_name, label.declaration) == 0);
    cfg.default_func_name = label.source;
    cfg.default_func_name_len = len;
    assign_ir_names(nullptr, 0u, nullptr, nullptr, &cfg, &table);
    CHECK(!table.func_renamed_by_user && !table.func_named_by_til);
    CHECK(table.func_name_len == std::strlen(label.declaration));
    CHECK(std::strcmp(table.func_name, label.declaration) == 0);
  }
}

// B6-008: reserve the exact spelling regardless of call order and
// retain a complete distinguishing suffix even at the buffer limit.
static void test_sanitized_symbol_collisions() {
  UserDecompileContext ctx{};
  ctx.reset();
  CHECK(ctx.add_name(2u, "switch_1", 8u) == HEX_OK);
  char long_a[kIrCallSymbolCap + 1u]{};
  std::memset(long_a, 'a', kIrCallSymbolCap);
  char long_b[sizeof(long_a)];
  std::memcpy(long_b, long_a, sizeof(long_a));
  long_b[kIrCallSymbolCap - 1u] = 'b';
  const TilAddrSymbol labels[] = {{1u, "switch", 6u}, {3u, "switch_2", 8u},
                                  {4u, long_a, kIrCallSymbolCap}, {5u, long_b, kIrCallSymbolCap}};
  TilSymbolTable til{};
  til.addr_syms = labels;
  til.addr_sym_count = 4u;
  IrNamingConfig cfg{};
  cfg.func_addr = 1u;
  IrBuilder b;
  for (uint32_t addr : {1u, 2u, 3u, 4u, 5u, 5u})
    b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, addr);
  IrCallSymbolEntry calls[6]{};
  IrNameTable table{};
  table.calls = calls;
  table.call_cap = 6u;
  assign_ir_names(b.insts, b.count, &ctx, &til, &cfg, &table);
  CHECK(table.call_count == 6u);
  CHECK(std::strcmp(table.func_name, "switch_3") == 0);
  CHECK(std::strcmp(calls[0].name, "switch_3") == 0 && !calls[0].exact_identifier);
  CHECK(std::strcmp(calls[1].name, "switch_1") == 0 && calls[1].exact_identifier);
  CHECK(std::strcmp(calls[2].name, "switch_2") == 0 && calls[2].exact_identifier);
  CHECK(!calls[3].exact_identifier && !calls[4].exact_identifier);
  CHECK(calls[4].name_len == kIrCallSymbolCap - 1u && calls[4].name[kIrCallSymbolCap - 1u] == 0);
  CHECK(std::strcmp(calls[3].name, calls[4].name) != 0);
  CHECK(std::strcmp(calls[4].name, calls[5].name) == 0);

  const TilAddrSymbol aliases[] = {{2u, "sub-ABC", 7u}};
  til.addr_syms = aliases;
  til.addr_sym_count = 1u;
  cfg.default_func_name = long_a;
  cfg.default_func_name_len = kIrSymbolCap + 9u;
  for (const bool reverse : {false, true}) {
    IrBuilder seq;
    for (uint32_t addr : {1u, reverse ? 0xABCu : 2u, reverse ? 2u : 0xABCu})
      seq.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, addr);
    assign_ir_names(seq.insts, seq.count, nullptr, &til, &cfg, &table);
    CHECK(table.call_count == 3u && table.func_name_len == kIrSymbolCap - 1u);
    CHECK(std::strcmp(calls[0].name, table.func_name) == 0);
    CHECK(std::strcmp(calls[reverse ? 1 : 2].name, "sub_ABC") == 0);
    CHECK(std::strcmp(calls[reverse ? 2 : 1].name, "sub_ABC_1") == 0);
  }
}

static void test_empty_and_long_label_display() {
  UserDecompileContext ctx{};
  ctx.reset();
  CHECK(ctx.set_func("", 0u, "void", 4u) == HEX_OK);
  IrNamingConfig cfg{};
  cfg.func_addr = 31u;
  cfg.default_func_name = "ignored";
  cfg.default_func_name_len = 0u;
  IrBuilder b;
  b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 42u);
  b.add(OP_TAILCALL, 64u, kNoVal, kNoVal, kNoVal, 42u);
  b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 42u);
  const TilAddrSymbol blanks[] = {{31u, "", 0u}, {42u, "ignored", 0u}};
  TilSymbolTable til{};
  til.addr_syms = blanks;
  til.addr_sym_count = 2u;
  IrCallSymbolEntry calls[3]{};
  IrNameTable table{};
  table.calls = calls;
  table.call_cap = 3u;
  assign_ir_names(b.insts, b.count, &ctx, &til, &cfg, &table);
  CHECK(table.call_count == 3u && table.til_name_count == 0u);
  CHECK(!table.func_named_by_til && !table.func_renamed_by_user);
  CHECK(table.func_name_len == 6u && std::strcmp(table.func_name, "sub_1F") == 0);
  for (uint32_t i = 0; i < 3u; ++i) {
    CHECK(!calls[i].from_til && !calls[i].from_user_ctx);
    CHECK(calls[i].name_len == 6u && std::strcmp(calls[i].name, i == 2u ? "unk_2A" : "sub_2A") == 0);
  }

  // Empty entries do not hide a later label. Calls retain more text than declarations.
  char name[kIrSymbolCap + 6u]{};
  constexpr uint32_t len = sizeof(name) - 1u;
  std::memset(name, 'a', len);
  const TilAddrSymbol labels[] = {{31u, "", 0u}, {31u, name, len}, {42u, "", 0u}, {42u, name, len}};
  til.addr_syms = labels;
  til.addr_sym_count = 4u;
  assign_ir_names(b.insts, b.count, &ctx, &til, &cfg, &table);
  CHECK(table.call_count == 3u && table.til_name_count == 4u);
  CHECK(table.func_named_by_til && !table.func_renamed_by_user);
  CHECK(table.func_name_len == kIrSymbolCap - 1u && table.func_name[kIrSymbolCap - 1u] == '\0');
  CHECK(std::memcmp(table.func_name, name, kIrSymbolCap - 1u) == 0);
  for (const auto& call : calls) {
    CHECK(call.from_til && !call.from_user_ctx);
    CHECK(call.name_len == len && std::memcmp(call.name, name, sizeof(name)) == 0);
  }
}

// #10212: a later user/TIL name outranks an implicit ObjC alias.
static void test_objc_alias_priority() {
  for (const char* alias : {"self", "_cmd"}) for (bool local : {true, false}) for (bool user : {true, false}) {
    IrBuilder b;
    const auto x0 = b.param(reg_slot_gp(0), 64u);
    b.param(reg_slot_gp(1), 64u);
    b.param(reg_slot_gp(2), 64u);
    b.add(OP_MEM_LOAD, 64u, x0, kNoVal, kNoVal, 0, 0, kSlotStackBase);
    UserDecompileContext ctx{};
    ctx.reset();
    TilSymbolTable til{};
    const TilLocalName var{kSlotStackBase, alias, 4};
    const TilParamName param{3, alias, 4};
    if (user) CHECK(ctx.add_var_rename(local ? "v1" : "a3", 2, alias, 4) == HEX_OK);
    else if (local) { til.local_names = &var; til.local_name_count = 1; }
    else { til.param_names = &param; til.param_name_count = 1; }
    IrNamingConfig cfg{};
    cfg.objc_method = true;
    IrVarNameEntry vars[4]{};
    IrNameTable table{};
    table.vars = vars;
    table.var_cap = 4;
    assign_ir_names(b.insts, b.count, &ctx, &til, &cfg, &table);
    CHECK(!std::strcmp(vars[local ? 3 : 2].final_name, alias));
    CHECK(!std::strcmp(vars[0].final_name, *alias == 's' ? "a1" : "self"));
    CHECK(!std::strcmp(vars[1].final_name, *alias == 's' ? "_cmd" : "a2"));
  }
}

static void test_ida_naming_user_ctx_til_and_collisions() {
  IrBuilder b;
  // Intentionally insert params out of ABI order (x1 before x0) to test deterministic ABI sorting.
  const uint32_t p_x1 = b.param(reg_slot_gp(1u), 64u);
  const uint32_t p_x0 = b.param(reg_slot_gp(0u), 64u);
  const uint32_t p_x2 = b.param(reg_slot_gp(2u), 32u);
  const uint32_t v_add = b.add(OP_ADD, 64u, p_x0, p_x1);
  const uint32_t v_sub = b.add(OP_SUB, 64u, v_add, p_x2);
  const uint32_t v_mul = b.add(OP_MUL, 64u, v_sub, p_x2);
  const uint32_t v_stk = b.add(OP_MEM_LOAD, 64u, p_x0, kNoVal, kNoVal, 0ULL, 0u, kSlotStackBase + 0u);
  const uint32_t c_user = b.add(OP_CALL, 64u, p_x0, kNoVal, kNoVal, 0x10002000ULL);
  const uint32_t c_til = b.add(OP_CALL, 64u, p_x1, kNoVal, kNoVal, 0x10003000ULL);
  const uint32_t c_unk = b.add(OP_CALL, 64u, p_x2, kNoVal, kNoVal, 0x10004000ULL);

  UserDecompileContext uctx{};
  uctx.reset();
  CHECK(uctx.set_func("process_packet", 14u, "int64_t", 7u) == HEX_OK);
  CHECK(uctx.add_var_rename("a1", 2u, "ctx", 3u) == HEX_OK);
  CHECK(uctx.add_var_rename("v1", 2u, "return", 6u) == HEX_OK);  // C keyword -> return_1
  CHECK(uctx.add_var_rename("v2", 2u, "ctx", 3u) == HEX_OK);     // collides with a1 -> ctx_1
  CHECK(uctx.add_var_rename("v3", 2u, "ctx", 3u) == HEX_OK);     // collides with a1 & v2 -> ctx_2
  CHECK(uctx.add_name(0x10002000ULL, "custom_helper", 13u) == HEX_OK);
  CHECK(uctx.add_struct_field("Packet", 6u, 0x10u, "payload_len", 11u, "uint32_t", 8u, 4u) == HEX_OK);
  CHECK(uctx.bind_var_struct("ctx", 3u, "Packet", 6u) == HEX_OK);

  const TilAddrSymbol til_addrs[] = {
      {0x10002000ULL, "til_should_be_overridden", 24u},
      {0x10003000ULL, "malloc", 6u},
  };
  const TilParamName til_params[] = {
      {2u, "buf_ptr", 7u},
  };
  const TilLocalName til_locals[] = {
      {kSlotStackBase + 0u, "hdr_word", 8u},
  };
  TilSymbolTable til{};
  til.addr_syms = til_addrs;
  til.addr_sym_count = 2u;
  til.param_names = til_params;
  til.param_name_count = 1u;
  til.local_names = til_locals;
  til.local_name_count = 1u;

  IrVarNameEntry var_storage[64]{};
  IrCallSymbolEntry call_storage[32]{};
  IrNameTable table{};
  table.vars = var_storage;
  table.var_cap = 64u;
  table.calls = call_storage;
  table.call_cap = 32u;

  IrNamingConfig cfg{};
  cfg.func_addr = 0x10001000ULL;

  assign_ir_names(b.insts, b.count, &uctx, &til, &cfg, &table);

  CHECK(std::strcmp(table.func_name, "process_packet") == 0);
  CHECK(table.func_renamed_by_user == 1u);
  CHECK(table.param_count == 3u);

  // Verify ABI-sorted param names & direct var_idx binding
  const IrVarNameEntry* e_x0 = table.find_var_by_inst(p_x0);
  const IrVarNameEntry* e_x1 = table.find_var_by_inst(p_x1);
  const IrVarNameEntry* e_x2 = table.find_var_by_inst(p_x2);
  CHECK(e_x0 != nullptr && std::strcmp(e_x0->base_name, "a1") == 0 && std::strcmp(e_x0->final_name, "ctx") == 0);
  CHECK(e_x0->renamed_by_user == 1u && b.insts[p_x0].var_idx == 0);
  CHECK(e_x1 != nullptr && std::strcmp(e_x1->base_name, "a2") == 0 && std::strcmp(e_x1->final_name, "buf_ptr") == 0);
  CHECK(e_x1->named_by_til == 1u);
  CHECK(e_x2 != nullptr && std::strcmp(e_x2->base_name, "a3") == 0 && std::strcmp(e_x2->final_name, "a3") == 0);

  // Verify reserved keyword and deterministic collision resolution (_1, _2)
  const IrVarNameEntry* e_v1 = table.find_var_by_inst(v_add);
  const IrVarNameEntry* e_v2 = table.find_var_by_inst(v_sub);
  const IrVarNameEntry* e_v3 = table.find_var_by_inst(v_mul);
  const IrVarNameEntry* e_v4 = table.find_var_by_inst(v_stk);
  CHECK(e_v1 != nullptr && std::strcmp(e_v1->final_name, "return_1") == 0 && e_v1->collision_resolved == 1u);
  CHECK(e_v2 != nullptr && std::strcmp(e_v2->final_name, "ctx_1") == 0 && e_v2->collision_resolved == 1u);
  CHECK(e_v3 != nullptr && std::strcmp(e_v3->final_name, "ctx_2") == 0 && e_v3->collision_resolved == 1u);
  CHECK(e_v4 != nullptr && std::strcmp(e_v4->final_name, "hdr_word") == 0 && e_v4->named_by_til == 1u);
  CHECK(table.collision_count == 3u);

  // Verify call symbol priority: UserDecompileContext > TIL > sub_<hex>
  const IrCallSymbolEntry* cs_user = table.find_call_by_inst(c_user);
  const IrCallSymbolEntry* cs_til = table.find_call_by_inst(c_til);
  const IrCallSymbolEntry* cs_unk = table.find_call_by_inst(c_unk);
  CHECK(cs_user != nullptr && std::strcmp(cs_user->name, "custom_helper") == 0 && cs_user->from_user_ctx == 1u);
  CHECK(cs_til != nullptr && std::strcmp(cs_til->name, "malloc") == 0 && cs_til->from_til == 1u);
  CHECK(cs_unk != nullptr && std::strcmp(cs_unk->name, "sub_10004000") == 0);

  // Verify direct struct field resolution via base/final IR name
  const char* fld = resolve_ir_struct_field_name(&uctx, &table, p_x0, 0x10u);
  CHECK(fld != nullptr && std::strcmp(fld, "payload_len") == 0);
}

// =============================================================================
// 6. ObjC & Swift Lowering Tests
// =============================================================================

static void test_objc_and_swift_lowering() {
  // 6a. ObjC objc_msgSend (2-arg), objc_msgSendSuper2 (1-arg), and objc_msgSend$stub (1-arg)
  {
    IrBuilder b;
    const uint32_t obj = b.param(reg_slot_gp(0u), 64u);
    const uint32_t arg1 = b.param(reg_slot_gp(1u), 64u);
    const uint32_t arg2 = b.param(reg_slot_gp(2u), 64u);

    const uint32_t sel_ref_addr = b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 0x20001000ULL);
    const uint32_t sel_loaded = b.add(OP_MEM_LOAD, 64u, sel_ref_addr);
    const uint32_t sel_super_addr = b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 0x20001008ULL);

    // Call 1: objc_msgSend(obj, sel_loaded, arg1, arg2) via PhiArg extra call_args
    PhiArg call_args[16]{};
    call_args[0].val = obj;
    call_args[1].val = sel_loaded;
    call_args[2].val = arg1;
    call_args[3].val = arg2;
    const uint32_t c_msg = b.add(OP_CALL, 64u, obj, sel_loaded, arg1, 0x30000100ULL);
    b.insts[c_msg].phi_off = 0u;
    b.insts[c_msg].phi_cnt = 4u;

    // Call 2: objc_msgSendSuper2(obj, sel_super_addr, arg1)
    const uint32_t c_sup = b.add(OP_CALL, 64u, obj, sel_super_addr, arg1, 0x30000200ULL);

    // Call 3: ARM64 stub reserves x1; source argument is in x2.
    const uint32_t c_stub = b.add(OP_CALL, 64u, obj, kNoVal, arg2, 0x30000300ULL);

    const TilAddrSymbol syms[] = {
        {0x30000100ULL, "_objc_msgSend", 13u},
        {0x30000200ULL, "_objc_msgSendSuper2", 19u},
        {0x30000300ULL, "_objc_msgSend$initWithCoder:", 28u},
    };
    TilSymbolTable til{};
    til.addr_syms = syms;
    til.addr_sym_count = 3u;

    const ObjcSelectorEntry sels[] = {
        {0x20001000ULL, "setFoo:bar:", 11u},
        {0x20001008ULL, "initWithFrame:", 14u},
    };
    ObjcSelectorTable sel_tbl{sels, 2u};

    IrVarNameEntry vars[32]{};
    IrCallSymbolEntry calls[16]{};
    IrNameTable ntbl{};
    ntbl.vars = vars;
    ntbl.var_cap = 32u;
    ntbl.calls = calls;
    ntbl.call_cap = 16u;
    assign_ir_names(b.insts, b.count, nullptr, &til, nullptr, &ntbl);

    LoweredCallInfo lowered[16]{};
    uint32_t lowered_cnt = 0u;
    SwiftAbiSummary sum{};
    lower_objc_swift_ir(b.insts, b.count, call_args, 4u, &ntbl, nullptr, &til, &sel_tbl,
                        nullptr, lowered, 16u, &lowered_cnt, &sum);

    CHECK(lowered_cnt == 3u);
    CHECK(sum.objc_msgsend_count == 3u);
    CHECK(!sum.is_swift_abi);

    // Call 1 formatting: ObjC bracket syntax vs C syntax
    CHECK(lowered[0].inst_idx == c_msg && lowered[0].kind == CALL_KIND_OBJC_MSG_SEND);
    CHECK(lowered[0].selector_resolved == 1u && lowered[0].msg_arg_count == 2u);
    char buf[256];
    format_lowered_objc_call(lowered[0], &ntbl, false, buf, sizeof(buf));
    CHECK(std::strcmp(buf, "[a1 setFoo:a2 bar:a3]") == 0);
    format_lowered_objc_call(lowered[0], &ntbl, true, buf, sizeof(buf));
    CHECK(std::strcmp(buf, "objc_msgSend(a1, \"setFoo:bar:\", a2, a3)") == 0);

    // Call 2 formatting: objc_msgSendSuper2
    CHECK(lowered[1].inst_idx == c_sup && lowered[1].kind == CALL_KIND_OBJC_MSG_SEND_SUPER);
    CHECK(lowered[1].is_super == 1u && lowered[1].is_super2 == 1u);
    format_lowered_objc_call(lowered[1], &ntbl, false, buf, sizeof(buf));
    CHECK(std::strcmp(buf, "[super initWithFrame:a2]") == 0);
    format_lowered_objc_call(lowered[1], &ntbl, true, buf, sizeof(buf));
    CHECK(std::strcmp(buf, "objc_msgSendSuper2(a1, \"initWithFrame:\", a2)") == 0);

    // #10201: C formatting must preserve the classified return convention.
    for (const char* symbol : {"_objc_msgSend_stret", "_objc_msgSendSuper_stret",
                               "_objc_msgSendSuper2_stret"}) {
      auto call = lowered[1];
      bool super2 = false, stret = false;
      call.kind = classify_objc_swift_symbol(symbol, std::strlen(symbol), &super2, &stret,
                                              nullptr, 0u, nullptr);
      CHECK(stret);
      call.is_super = call.kind == CALL_KIND_OBJC_MSG_SEND_SUPER;
      call.is_super2 = super2;
      call.is_stret = stret;
      format_lowered_objc_call(call, &ntbl, true, buf, sizeof(buf));
      char expected[128];
      std::snprintf(expected, sizeof(expected), "%s(a1, \"initWithFrame:\", a2)", symbol + 1);
      CHECK(std::strcmp(buf, expected) == 0);
    }

    // Call 3 formatting: objc_msgSend$initWithCoder:
    CHECK(lowered[2].inst_idx == c_stub && lowered[2].kind == CALL_KIND_OBJC_MSG_SEND_STUB);
    CHECK(lowered[2].selector_resolved == 1u && lowered[2].msg_arg_count == 1u);
    format_lowered_objc_call(lowered[2], &ntbl, false, buf, sizeof(buf));
    CHECK(std::strcmp(buf, "[a1 initWithCoder:a3]") == 0);
  }

  // 6b. Swift ABI (x20=self, x21=error, x22=async) + Swift ARC retain/release recognition
  {
    IrBuilder b;
    const uint32_t cs_x20 = b.callee_saved(reg_slot_gp(20u), 64u);
    const uint32_t cs_x21 = b.callee_saved(reg_slot_gp(21u), 64u);
    const uint32_t cs_x22 = b.callee_saved(reg_slot_gp(22u), 64u);
    const uint32_t c_ret = b.add(OP_CALL, 64u, cs_x20, kNoVal, kNoVal, 0x40000100ULL);
    const uint32_t c_rel = b.add(OP_CALL, 64u, cs_x20, kNoVal, kNoVal, 0x40000200ULL);
    const uint32_t c_bret = b.add(OP_CALL, 64u, cs_x20, kNoVal, kNoVal, 0x40000300ULL);
    const uint32_t c_erel = b.add(OP_CALL, 64u, cs_x21, kNoVal, kNoVal, 0x40000400ULL);

    const TilAddrSymbol syms[] = {
        {0x40000100ULL, "_swift_retain", 13u},
        {0x40000200ULL, "_swift_release", 14u},
        {0x40000300ULL, "swift_bridgeObjectRetain", 24u},
        {0x40000400ULL, "_swift_errorRelease", 19u},
    };
    TilSymbolTable til{};
    til.addr_syms = syms;
    til.addr_sym_count = 4u;

    const char* swift_fn = "$s4Main3FooC3barSiyF";
    ObjcSwiftConfig os_cfg{};
    os_cfg.func_name = swift_fn;
    os_cfg.func_name_len = static_cast<uint32_t>(std::strlen(swift_fn));

    LoweredCallInfo lowered[16]{};
    uint32_t lowered_cnt = 0u;
    SwiftAbiSummary sum{};
    lower_objc_swift_ir(b.insts, b.count, nullptr, 0u, nullptr, nullptr, &til, nullptr,
                        &os_cfg, lowered, 16u, &lowered_cnt, &sum);

    CHECK(sum.is_swift_abi);
    CHECK(sum.uses_swift_self && sum.swift_self_inst == cs_x20);
    CHECK(sum.uses_swift_error && sum.swift_error_inst == cs_x21);
    CHECK(sum.uses_swift_async && sum.swift_async_inst == cs_x22);
    CHECK(b.insts[cs_x20].op == OP_PARAM);
    CHECK(b.insts[cs_x21].op == OP_PARAM);
    CHECK(b.insts[cs_x22].op == OP_PARAM);
    CHECK(lowered_cnt == 4u);
    CHECK(sum.swift_retain_count == 2u);
    CHECK(sum.swift_release_count == 2u);
    CHECK(lowered[0].inst_idx == c_ret && lowered[0].kind == CALL_KIND_SWIFT_ARC_RETAIN && lowered[0].is_arc_op == 1u);
    CHECK(lowered[1].inst_idx == c_rel && lowered[1].kind == CALL_KIND_SWIFT_ARC_RELEASE && lowered[1].is_arc_op == 1u);
    CHECK(lowered[2].inst_idx == c_bret && lowered[2].kind == CALL_KIND_SWIFT_ARC_RETAIN);
    CHECK(lowered[3].inst_idx == c_erel && lowered[3].kind == CALL_KIND_SWIFT_ARC_RELEASE);

    // Verify ir_naming assigns swift_self / swift_error / swift_async directly after promotion
    IrVarNameEntry vars[32]{};
    IrNameTable ntbl{};
    ntbl.vars = vars;
    ntbl.var_cap = 32u;
    IrNamingConfig ncfg{};
    ncfg.is_swift_abi = true;
    ncfg.default_func_name = swift_fn;
    ncfg.default_func_name_len = static_cast<uint32_t>(std::strlen(swift_fn));
    assign_ir_names(b.insts, b.count, nullptr, &til, &ncfg, &ntbl);

    const IrVarNameEntry* ns = ntbl.find_var_by_inst(cs_x20);
    const IrVarNameEntry* ne = ntbl.find_var_by_inst(cs_x21);
    const IrVarNameEntry* na = ntbl.find_var_by_inst(cs_x22);
    CHECK(ns && std::strcmp(ns->final_name, "swift_self") == 0);
    CHECK(ne && std::strcmp(ne->final_name, "swift_error") == 0);
    CHECK(na && std::strcmp(na->final_name, "swift_async") == 0);
  }
}

// =============================================================================
// 7. 2x Execution Determinism Verification
// =============================================================================

struct PipelineSnapshot {
  IrInst insts[128];
  uint32_t inst_count;
  BlockTerm term;
  ExprSimplifyStats simp_stats;
  FoldedCmp blk_cmp;
  PtrAccessInfo ptr_info[128];
  MagicDivMatch magic_info[128];
  IrVarNameEntry vars[64];
  IrCallSymbolEntry calls[32];
  uint32_t var_count;
  uint32_t call_count;
  char func_name[kIrSymbolCap];
  LoweredCallInfo lowered[16];
  uint32_t lowered_count;
  SwiftAbiSummary swift_sum;
  char objc_fmt[128];
};

static void run_full_s5_snapshot(PipelineSnapshot* snap) {
  std::memset(snap, 0, sizeof(PipelineSnapshot));

  IrBuilder b;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 32u);
  const uint32_t p2 = b.param(reg_slot_gp(2u), 64u);

  // MBA: (p0 ^ p2) + ((p0 & p2) << 1)
  const uint32_t xr = b.add(OP_XOR, 64u, p0, p2);
  const uint32_t an = b.add(OP_AND, 64u, p0, p2);
  const uint32_t c1 = b.konst(1ULL, 64u);
  const uint32_t sh = b.add(OP_SHL, 64u, an, c1);
  (void)b.add(OP_ADD, 64u, xr, sh);

  // Magic div: p1 / 3
  const uint32_t p1z = b.add(OP_ZEXT, 64u, p1);
  const uint32_t m3 = b.konst(0xAAAAAAABULL, 64u);
  const uint32_t mul3 = b.add(OP_MUL, 64u, p1z, m3);
  const uint32_t sh33 = b.konst(33ULL, 64u);
  const uint32_t q3 = b.add(OP_LSR, 64u, mul3, sh33);

  // Pointer array load: p0 + (sext(p1) << 2)
  const uint32_t idx = b.add(OP_SEXT, 64u, p1);
  const uint32_t c2 = b.konst(2ULL, 64u);
  const uint32_t off = b.add(OP_SHL, 64u, idx, c2);
  const uint32_t addr = b.add(OP_ADD, 64u, p0, off);
  const uint32_t ld = b.add(OP_MEM_LOAD, 32u, addr);
  b.insts[ld].mem_bytes = 4u;

  // NZCV flag sub
  const uint32_t fl = b.add(OP_FLAG_SUB, 32u, q3, p1);

  // ObjC call
  const uint32_t sel_g = b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 0x50001000ULL);
  (void)b.add(OP_CALL, 64u, p0, sel_g, p2, 0x50002000ULL);

  snap->term.op = TERM_COND_FLAG;
  snap->term.width = 32u;
  snap->term.cond = 0xBu;  // SLT
  snap->term.val = fl;
  snap->term.succ_true = 1;
  snap->term.succ_false = 2;

  std::memcpy(snap->insts, b.insts, sizeof(b.insts));
  snap->inst_count = b.count;

  ExprSimplifyOutputs outs{};
  outs.block_cmps = &snap->blk_cmp;
  outs.block_cmp_cap = 1u;
  outs.ptr_accesses = snap->ptr_info;
  outs.ptr_access_cap = 128u;
  outs.magic_divs = snap->magic_info;
  outs.magic_div_cap = 128u;

  simplify_ir_expressions(snap->insts, &snap->inst_count, 128u, &snap->term, 1u,
                          nullptr, &outs, &snap->simp_stats);

  UserDecompileContext uctx{};
  uctx.reset();
  uctx.set_func("det_func", 8u, "int", 3u);
  uctx.add_var_rename("a1", 2u, "self_obj", 8u);
  uctx.add_var_rename("v1", 2u, "switch", 6u);  // reserved -> switch_1

  const TilAddrSymbol syms[] = {{0x50002000ULL, "_objc_msgSend", 13u}};
  TilSymbolTable til{syms, 1u, nullptr, 0u, nullptr, 0u};
  const ObjcSelectorEntry sels[] = {{0x50001000ULL, "updateWith:", 11u}};
  ObjcSelectorTable sel_tbl{sels, 1u};

  IrNameTable ntbl{};
  ntbl.vars = snap->vars;
  ntbl.var_cap = 64u;
  ntbl.calls = snap->calls;
  ntbl.call_cap = 32u;
  assign_ir_names(snap->insts, snap->inst_count, &uctx, &til, nullptr, &ntbl);
  snap->var_count = ntbl.var_count;
  snap->call_count = ntbl.call_count;
  std::memcpy(snap->func_name, ntbl.func_name, kIrSymbolCap);

  lower_objc_swift_ir(snap->insts, snap->inst_count, nullptr, 0u, &ntbl, &uctx, &til, &sel_tbl,
                      nullptr, snap->lowered, 16u, &snap->lowered_count, &snap->swift_sum);
  if (snap->lowered_count > 0u) {
    format_lowered_objc_call(snap->lowered[0], &ntbl, false, snap->objc_fmt, sizeof(snap->objc_fmt));
  }
}

static void test_two_run_determinism() {
  static PipelineSnapshot s1;
  static PipelineSnapshot s2;
  run_full_s5_snapshot(&s1);
  run_full_s5_snapshot(&s2);

  CHECK(s1.simp_stats.mba_simplifications >= 1u);
  CHECK(s1.simp_stats.magic_div_recoveries == 1u);
  CHECK(s1.simp_stats.ptr_array_matches == 1u);
  CHECK(s1.simp_stats.nzcv_folds == 1u);
  CHECK(s1.lowered_count == 1u);
  CHECK(std::strcmp(s1.objc_fmt, "[self_obj updateWith:a3]") == 0);
  CHECK(std::memcmp(&s1, &s2, sizeof(PipelineSnapshot)) == 0);
}


static void test_r2_f5_ir_expr_simplify_regressions() {
  // 1) UMULH 64-bit: preserve narrow ZEXT ((x & 0xff) / 3) and SEXT ((u64)(i64)(i32)x / 3)
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 64u);
    const uint32_t xz8 = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 8ULL);
    const uint32_t m3 = b.konst(0xAAAAAAAAAAAAAAABULL, 64u);
    const uint32_t hi = b.add(OP_MUL, 64u, xz8, m3);
    b.insts[hi].subop = kMulSubopUmulh;
    const uint32_t sh1 = b.konst(1ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, hi, sh1);
    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && md.width == 64u && md.divisor == 3ULL);
    CHECK(md.dividend == xz8);
  }
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xs = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
    const uint32_t m3 = b.konst(0xAAAAAAAAAAAAAAABULL, 64u);
    const uint32_t hi = b.add(OP_MUL, 64u, xs, m3);
    b.insts[hi].subop = kMulSubopUmulh;
    const uint32_t sh1 = b.konst(1ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, hi, sh1);
    MagicDivMatch md{};
    CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
    CHECK(md.matched && md.width == 64u && md.divisor == 3ULL);
    CHECK(md.dividend == xs);
  }

  // 2) Exact Granlund-Montgomery verification: 0 false positives on UDIV32 & UDIV64
  //    Test invalid magic constants that are off by +/-1 (including ones that pass
  //    boundary/random sampling but fail at x2 = floor(Nmax/C)*C - 1).
  {
    uint32_t false_pos_u32 = 0u;
    const uint32_t test_divs32[] = {3u, 5u, 7u, 9u, 10u, 11u, 13u, 19u, 27u, 37u, 100u, 255u, 1000u, 65537u, 0x10001u, 0xFFFFFu};
    for (uint32_t d : test_divs32) {
      // Find minimal valid shift >= 32 where magic = ceil(2^s / d) works or fails at boundary
      for (uint32_t sh = 32u; sh <= 48u; ++sh) {
        const unsigned __int128 pow2s = (static_cast<unsigned __int128>(1u) << sh);
        const unsigned __int128 exact_m = (pow2s + d - 1u) / d;
        if (exact_m > 0xFFFFFFFFFFFFFFFFULL) continue;
        const uint64_t m_base = static_cast<uint64_t>(exact_m);
        const int64_t deltas[] = {-2, -1, 0, 1, 2};
        for (int64_t delta : deltas) {
          if (delta < 0 && m_base < static_cast<uint64_t>(-delta)) continue;
          const uint64_t m_cand = static_cast<uint64_t>(m_base + delta);
          // Ground truth via exact critical points
          const uint32_t x1 = 0xFFFFFFFFu;
          const uint32_t q1 = x1 / d;
          const uint32_t x2 = q1 * d - 1u;
          const bool truth =
              (m_cand <= 0x100000001ULL) &&
              (static_cast<unsigned __int128>(m_cand) * d >= pow2s) &&
              (((static_cast<uint64_t>(x1) * m_cand) >> sh) == q1) &&
              (((static_cast<uint64_t>(x2) * m_cand) >> sh) == (q1 - 1u));
          IrBuilder b;
          const uint32_t x = b.param(reg_slot_gp(0u), 32u);
          const uint32_t xz = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 32ULL);
          const uint32_t mc = b.konst(m_cand, 64u);
          const uint32_t mul = b.add(OP_MUL, 64u, xz, mc);
          const uint32_t shc = b.konst(sh, 64u);
          const uint32_t q = b.add(OP_LSR, 32u, mul, shc);
          MagicDivMatch md{};
          const bool got = match_magic_div_mod(b.insts, b.count, q, &md) && md.matched && md.divisor == d;
          if (got && !truth) ++false_pos_u32;
        }
      }
    }
    CHECK(false_pos_u32 == 0u);
  }
  {
    uint32_t false_pos_u64 = 0u;
    const uint64_t test_divs64[] = {3ULL, 5ULL, 7ULL, 10ULL, 13ULL, 19ULL, 37ULL, 100ULL, 1000003ULL, 0x100000003ULL};
    for (uint64_t d : test_divs64) {
      for (uint32_t post_sh = 0u; post_sh <= 20u; ++post_sh) {
        const unsigned __int128 pow2s = (static_cast<unsigned __int128>(1u) << (64u + post_sh));
        const unsigned __int128 exact_m = (pow2s + d - 1u) / d;
        if (exact_m > 0xFFFFFFFFFFFFFFFFULL) continue;
        const uint64_t m_base = static_cast<uint64_t>(exact_m);
        const int64_t deltas[] = {-2, -1, 0, 1, 2};
        for (int64_t delta : deltas) {
          if (delta < 0 && m_base < static_cast<uint64_t>(-delta)) continue;
          const uint64_t m_cand = static_cast<uint64_t>(m_base + delta);
          const uint64_t x1 = 0xFFFFFFFFFFFFFFFFULL;
          const uint64_t q1 = x1 / d;
          const uint64_t x2 = q1 * d - 1ULL;
          auto hi_sh = [&](uint64_t v) -> uint64_t {
            return static_cast<uint64_t>((static_cast<unsigned __int128>(v) * m_cand) >> (64u + post_sh));
          };
          const bool truth = (hi_sh(d) == 1ULL) && (hi_sh(x1) == q1) && (hi_sh(x2) == q1 - 1ULL);
          IrBuilder b;
          const uint32_t x = b.param(reg_slot_gp(0u), 64u);
          const uint32_t mc = b.konst(m_cand, 64u);
          const uint32_t mul = b.add(OP_MUL, 64u, x, mc);
          b.insts[mul].subop = kMulSubopUmulh;
          const uint32_t shc = b.konst(post_sh, 64u);
          const uint32_t q = b.add(OP_LSR, 64u, mul, shc);
          MagicDivMatch md{};
          const bool got = match_magic_div_mod(b.insts, b.count, q, &md) && md.matched && md.divisor == d;
          if (got && !truth) ++false_pos_u64;
        }
      }
    }
    CHECK(false_pos_u64 == 0u);
  }

  // 3) 8-bit and 16-bit constant shift mask (must mask with w-1 = 7 / 15, not 63)
  {
    IrBuilder b;
    const uint32_t c1_8 = b.konst(1ULL, 8u);
    const uint32_t c8_8 = b.konst(8ULL, 8u);
    const uint32_t c9_8 = b.konst(9ULL, 8u);
    const uint32_t c80_8 = b.konst(0x80ULL, 8u);
    const uint32_t shl8 = b.add(OP_SHL, 8u, c1_8, c8_8);
    const uint32_t shl9 = b.add(OP_SHL, 8u, c1_8, c9_8);
    const uint32_t lsr8 = b.add(OP_LSR, 8u, c80_8, c8_8);
    const uint32_t asr9 = b.add(OP_ASR, 8u, c80_8, c9_8);

    const uint32_t c1_16 = b.konst(1ULL, 16u);
    const uint32_t c16_16 = b.konst(16ULL, 16u);
    const uint32_t c17_16 = b.konst(17ULL, 16u);
    const uint32_t shl16 = b.add(OP_SHL, 16u, c1_16, c16_16);
    const uint32_t shl17 = b.add(OP_SHL, 16u, c1_16, c17_16);

    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, nullptr, nullptr);
    CHECK(b.insts[shl8].op == OP_CONST && b.insts[shl8].imm == 1ULL);
    CHECK(b.insts[shl9].op == OP_CONST && b.insts[shl9].imm == 2ULL);
    CHECK(b.insts[lsr8].op == OP_CONST && b.insts[lsr8].imm == 0x80ULL);
    CHECK(b.insts[asr9].op == OP_CONST && b.insts[asr9].imm == 0xC0ULL);
    CHECK(b.insts[shl16].op == OP_CONST && b.insts[shl16].imm == 1ULL);
    CHECK(b.insts[shl17].op == OP_CONST && b.insts[shl17].imm == 2ULL);
  }

  // 4) 8-bit and 16-bit fold_to_operand preserves narrow zero-extension via OP_ZEXT
  {
    IrBuilder b;
    const uint32_t x64 = b.param(reg_slot_gp(0u), 64u);
    const uint32_t z8 = b.konst(0ULL, 8u);
    const uint32_t z16 = b.konst(0ULL, 16u);
    const uint32_t a8 = b.add(OP_ADD, 8u, x64, z8);
    const uint32_t o16 = b.add(OP_OR, 16u, x64, z16);
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, nullptr, nullptr);
    CHECK(b.insts[a8].op == OP_ZEXT && b.insts[a8].imm == 8ULL && b.insts[a8].src0 == x64);
    CHECK(b.insts[o16].op == OP_ZEXT && b.insts[o16].imm == 16ULL && b.insts[o16].src0 == x64);
  }

  // 5) SSA topological order invariant (def_idx < use_idx) for magic-div
  {
    IrBuilder b;
    const uint32_t x = b.param(reg_slot_gp(0u), 32u);
    const uint32_t xz = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 32ULL);
    const uint32_t m3 = b.konst(0xAAAAAAABULL, 64u);
    const uint32_t mul = b.add(OP_MUL, 64u, xz, m3);
    const uint32_t sh33 = b.konst(33ULL, 64u);
    const uint32_t q = b.add(OP_LSR, 64u, mul, sh33);
    ExprSimplifyStats stats{};
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, nullptr, &stats);
    CHECK(stats.magic_div_recoveries == 1u);
    CHECK(b.insts[q].op == OP_UDIV && b.insts[q].src1 < q);
    CHECK(b.insts[b.insts[q].src1].op == OP_CONST && b.insts[b.insts[q].src1].imm == 3ULL);
    for (uint32_t i = 0u; i < b.count; ++i) {
      if (b.insts[i].dead) continue;
      if (b.insts[i].src0 != kNoVal) CHECK(b.insts[i].src0 < i);
      if (b.insts[i].src1 != kNoVal) CHECK(b.insts[i].src1 < i);
      if (b.insts[i].src2 != kNoVal) CHECK(b.insts[i].src2 < i);
    }
  }

  // 6) R4 regression: cache_find_const hit must protect reused OP_CONST in use_bits
  //    so a subsequent magic-div cannot overwrite an earlier OP_UDIV's divisor in place.
  {
    IrBuilder b;
    const uint32_t x0 = b.param(reg_slot_gp(0u), 32u);
    const uint32_t x1 = b.param(reg_slot_gp(1u), 32u);
    const uint32_t x2 = b.param(reg_slot_gp(2u), 32u);
    // Shared constant 33 (width=32), initially used only by magic-div 2's shift
    const uint32_t c33 = b.konst(33ULL, 32u);

    // Magic-div 0: x0 / 5 (shift=34) -> triggers ensure_use_bits() while use_bits[c33] == 1
    const uint32_t m5 = b.konst(0xCCCCCCCDULL, 64u);
    const uint32_t sh34 = b.konst(34ULL, 64u);
    const uint32_t mul0 = b.add(OP_MUL, 64u, x0, m5);
    const uint32_t q0 = b.add(OP_LSR, 64u, mul0, sh34);

    // Magic-div 1: x1 / 33 (shift=37) -> cache_find_const reuses c33 as divisor!
    const uint64_t magic33 = ((1ULL << 37) + 32ULL) / 33ULL;
    const uint32_t m33 = b.konst(magic33, 64u);
    const uint32_t sh37 = b.konst(37ULL, 64u);
    const uint32_t mul1 = b.add(OP_MUL, 64u, x1, m33);
    const uint32_t q1 = b.add(OP_LSR, 64u, mul1, sh37);

    // Magic-div 2: x2 / 3 (shift=c33); mul2 has an extra user so cands inspects src1=c33
    const uint32_t m3 = b.konst(0xAAAAAAABULL, 64u);
    const uint32_t mul2 = b.add(OP_MUL, 64u, x2, m3);
    const uint32_t q2 = b.add(OP_LSR, 64u, mul2, c33);
    (void)b.add(OP_ADD, 64u, mul2, x2);

    ExprSimplifyConfig cfg{};
    cfg.enable_magic_div = true;
    cfg.enable_mba = false;
    cfg.enable_algebraic = false;
    cfg.enable_nzcv_fold = false;
    cfg.enable_ptr_analysis = false;
    cfg.max_iterations = 1u;
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, &cfg, nullptr, nullptr);

    CHECK(b.insts[q0].op == OP_UDIV);
    CHECK(b.insts[b.insts[q0].src1].imm == 5ULL);
    CHECK(b.insts[q1].op == OP_UDIV);
    CHECK(b.insts[q1].src1 == c33);
    CHECK(b.insts[c33].op == OP_CONST && b.insts[c33].imm == 33ULL);
    // q2 must NOT corrupt c33 to 3 (it either leaves q2 as LSR or uses a separate slot)
    if (b.insts[q2].op == OP_UDIV) {
      CHECK(b.insts[q2].src1 != c33);
      CHECK(b.insts[b.insts[q2].src1].imm == 3ULL);
    }
  }
}

}  // namespace

// REG-DEMANDED-GP: preserve all other users of the wide intermediate.
static void test_demanded_gp_bits() {
  for (uint8_t w : {32u, 64u}) {
    IrBuilder b;
    const auto x = b.param(reg_slot_gp(0));
    const auto hi = b.konst(0xff00, w), lo = b.konst(255, w);
    const auto wide = b.add(OP_OR, w, x, hi);
    const auto result = b.add(OP_AND, w, wide, lo);
    const auto flags = b.add(OP_FLAG_TST, w, wide, hi);
    const auto observed = b.add(OP_AND, w, wide, hi);
    const auto narrowed = b.add(OP_ZEXT, w, wide, kNoVal, kNoVal, 8);
    // Bit 7 is known one at a, so setting bits 7..15 can only change 8..15.
    const auto bit7 = b.add(OP_OR, w, x, b.konst(128, w));
    const auto a = b.add(OP_XOR, w, bit7, b.konst(16, w));
    const auto v = b.add(OP_OR, w, b.konst(0xff80, w), a);
    const auto known = b.add(OP_AND, w, lo, v);
    const auto mixed = b.add(OP_OR, 32, x, b.konst(0xff00, 32));
    const auto wide_use = b.add(OP_AND, 64, mixed, b.konst(0xffffffff000000ffULL));
    simplify_ir_expressions(b.insts, &b.count, 128, nullptr, 0, nullptr, nullptr, nullptr);
    CHECK(b.insts[result].op == OP_AND && b.insts[result].src0 == x && b.insts[result].src1 == lo);
    CHECK(b.insts[wide].op == OP_OR && b.insts[wide].src1 == hi);
    CHECK(b.insts[flags].op == OP_FLAG_TST && b.insts[flags].src0 == wide);
    CHECK(b.insts[observed].src0 == wide);
    CHECK(b.insts[narrowed].op == OP_ZEXT && b.insts[narrowed].src0 == x);
    CHECK(b.insts[known].op == OP_AND && b.insts[known].src1 == a);
    CHECK(b.insts[wide_use].src0 == mixed);
  }

  // Check the actual matcher, both operand orders, W and X, valid and invalid
  // extensions, plus the no-rewrite side of every mask test. Each admitted
  // operation is bit-local: x=0 and x=~0 exercise both inputs at every bit.
  for (uint8_t w : {32u, 64u})
  for (IrOp producer : {OP_AND, OP_OR, OP_XOR, OP_ZEXT, OP_SEXT})
  for (IrOp consumer : {OP_AND, OP_OR, OP_ZEXT})
  for (unsigned order = 0; order < 4; ++order)
  for (uint64_t m : {8ULL, 16ULL, 32ULL, 63ULL, 0xff00ULL, 0xff80ULL, 0xffffffffffffff00ULL})
  for (uint64_t n : {8ULL, 16ULL, 32ULL, 64ULL, 255ULL, 0xff00ULL, 0xffffULL}) {
    IrBuilder b;
    const auto x = b.param(reg_slot_gp(0));
    auto emit = [&](IrOp op, uint32_t arg, uint64_t k, bool swap) {
      if (op == OP_ZEXT || op == OP_SEXT) return b.add(op, w, arg, kNoVal, kNoVal, k);
      const auto c = b.konst(k, w);
      return b.add(op, w, swap ? c : arg, swap ? arg : c);
    };
    const auto mid = emit(producer, x, m, order & 1);
    const auto result = emit(consumer, mid, n, order & 2);
    ExprSimplifyConfig cfg{};
    cfg.enable_mba = false;
    simplify_ir_expressions(b.insts, &b.count, 128, nullptr, 0, &cfg, nullptr, nullptr);
    const auto valid = [](IrOp op, uint64_t k) {
      return op != OP_SEXT && (op != OP_ZEXT || k == 8 || k == 16 || k == 32);
    };
    auto eval = [w](IrOp op, uint64_t v, uint64_t k) {
      uint64_t result = op == OP_AND ? v & k : op == OP_OR ? v | k :
                        op == OP_XOR ? v ^ k : v % (1ULL << k);
      return w == 64 ? result : static_cast<uint32_t>(result);
    };
    bool omit = valid(producer, m) && valid(consumer, n);
    if (omit) {
      for (uint64_t v : {0ULL, ~0ULL}) {
        omit &= eval(consumer, eval(producer, v, m), n) == eval(consumer, v, n);
      }
    }
    const auto& out = b.insts[result];
    const bool swap = consumer != OP_ZEXT && (order & 2);
    CHECK(out.op == consumer && out.width == w);
    CHECK((swap ? out.src1 : out.src0) == (omit ? x : mid));
    CHECK(consumer == OP_ZEXT ? out.imm == n : b.insts[swap ? out.src0 : out.src1].imm == n);
  }

  // An exhausted analysis budget keeps the original use.
  for (unsigned depth : {8u, 9u}) {
    IrBuilder b;
    auto x = b.param(reg_slot_gp(0));
    for (unsigned i = 0; i < depth; ++i) x = b.add(OP_XOR, 64, x, b.konst(i + 1));
    const auto wide = b.add(OP_OR, 64, x, b.konst(0xff00));
    const auto result = b.add(OP_AND, 64, wide, b.konst(255));
    ExprSimplifyConfig cfg{};
    cfg.enable_mba = false;
    simplify_ir_expressions(b.insts, &b.count, 128, nullptr, 0, &cfg, nullptr, nullptr);
    CHECK(b.insts[result].src0 == (depth == 8 ? x : wide));
  }

  // A call, load, PHI, shift or division must terminate the analysis. Never
  // assume such a result or a vector lane is a plain GP argument.
  for (IrOp op : {OP_CALL, OP_LOAD, OP_PHI, OP_LSR, OP_UDIV, OP_PARAM}) {
    IrBuilder b;
    const auto x = b.add(op);
    if (op == OP_PARAM) b.insts[x].reg_class = REG_CLASS_VEC;
    const auto wide = b.add(OP_OR, 64, x, b.konst(0xff00));
    const auto result = b.add(OP_AND, 64, wide, b.konst(255));
    simplify_ir_expressions(b.insts, &b.count, 128, nullptr, 0, nullptr, nullptr, nullptr);
    CHECK(b.insts[result].op == OP_AND && b.insts[result].src0 == wide);
  }
}

static void test_width_sensitive_folds() {
  // PR #10194 IR-001. Enumerate the matcher widths and high-product tags.
  // The full input proof is in tools/validation/magic-division-proof.py.
  for (uint32_t width = 0; width < 256; ++width) {
    IrBuilder b;
    const auto w = static_cast<uint8_t>(width);
    const uint32_t a = b.konst(~0ULL), c = b.konst(3);
    const uint32_t u = b.add(OP_MUL, w, a, c, kNoVal, 0, kMulSubopUmulh);
    const uint32_t s = b.add(OP_MUL, w, a, c, kNoVal, 0, kMulSubopSmulh);
    const uint32_t unknown = b.add(OP_MUL, w, a, c, kNoVal, 0, 3);
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, nullptr, nullptr);
    CHECK(b.insts[unknown].op == OP_MUL);
    if (w == 8u || w == 16u || w == 32u || w == 64u) {
      CHECK(b.insts[u].op == OP_CONST && b.insts[u].imm == 2u);
      CHECK(b.insts[s].op == OP_CONST && b.insts[s].imm == (~0ULL >> (64u - w)));
    } else {
      CHECK(b.insts[u].op == OP_MUL && b.insts[s].op == OP_MUL);
    }
  }

  // IR-003. FCSEL S reads the selected scalar lane, never a GP conversion.
  for (uint8_t cond : {0xeu, 0x0u}) {
    IrBuilder b;
    const uint32_t flags = b.add(OP_FLAG_SUB, 32, b.konst(1), b.konst(2));
    const auto a = b.param(reg_slot_vec(0u)), c = b.param(reg_slot_vec(1u));
    b.insts[a].reg_class = b.insts[c].reg_class = REG_CLASS_VEC;
    const auto sel = b.add(OP_FP_SELECT, 32, flags, a, c, 0, cond);
    auto& ins = b.insts[sel];
    ins.reg_class = REG_CLASS_VEC;
    ins.vec_subview = VEC_SUB_S;
    simplify_ir_expressions(b.insts, &b.count, 128u, nullptr, 0u, nullptr, nullptr, nullptr);
    CHECK(ins.op == OP_FP_MOV && ins.subop == FP_MOV_REG);
    CHECK(ins.width == 32 && ins.vec_subview == VEC_SUB_S && ins.src0 == (cond ? a : c));
    CHECK(ins.src1 == kNoVal && ins.src2 == kNoVal);
  }
}

static void test_objc_snapshot_and_delimiters() {
  auto whole = [](const char* text) { return hex_ida_msg::is_whole_message_send(text, std::strlen(text)); };
  CHECK(!whole("[a b: c)"));
  CHECK(!whole("[a b: c}"));
  CHECK(!whole("[a b: (c}]"));
  CHECK(whole("[a b: f([d e], \")\")]"));
  CHECK(whole("[a b: (T){1}]"));

  IrBuilder b;
  const uint32_t recv = b.param(reg_slot_gp(0));
  const uint32_t sel = b.param(reg_slot_gp(1));
  const uint32_t arg = b.param(reg_slot_gp(2));
  const uint32_t helper_arg = b.callee_saved(reg_slot_gp(19));
  const uint32_t call = b.add(OP_CALL, 64, recv, sel, arg, 0x1000);
  SsaCallRegSnapshot snap{};
  snap.call_inst = call;
  for (auto& id : snap.gp) id = kNoVal;
  snap.gp[0] = recv;
  snap.gp[1] = sel;
  snap.gp[19] = helper_arg;
  ObjcSwiftConfig cfg{};
  cfg.call_snaps = &snap;
  cfg.call_snap_count = 1;
  auto lower = [&](const char* name) {
    const TilAddrSymbol sym{0x1000,name,static_cast<uint32_t>(std::strlen(name))};
    TilSymbolTable til{&sym,1,nullptr,0,nullptr,0};
    LoweredCallInfo info{};
    uint32_t n = 0;
    lower_objc_swift_ir(b.insts,b.count,nullptr,0,nullptr,nullptr,&til,nullptr,
                        &cfg,&info,1,&n,nullptr);
    return info;
  };

  auto info = lower("_objc_msgSend");
  CHECK(info.kind == CALL_KIND_OBJC_MSG_SEND && !info.selector_resolved && !info.msg_arg_count);
  char text[128];
  format_lowered_objc_call(info,nullptr,false,text,sizeof text);
  CHECK(std::strcmp(text,"objc_msgSend(v0, v1)") == 0);
  snap.gp[3] = arg;
  CHECK(lower("_objc_msgSend").msg_arg_count == 0); // gap at X2
  snap.gp[2] = arg;
  CHECK(lower("_objc_msgSend").msg_arg_count == 2);
  CHECK(lower("_objc_msgSend$one:").msg_arg_count == 1);
  // #10201: direct TIL lowering applies the same identifier rules as the ABI.
  // Raw TIL names can contain Unicode, user-provided identifiers cannot.
  constexpr char unicode_stub[] = "_objc_msgSend$日本語:";
  const TilAddrSymbol raw{0x1000, unicode_stub, sizeof(unicode_stub) - 1};
  TilSymbolTable raw_til{&raw, 1, nullptr, 0, nullptr, 0};
  IrCallSymbolEntry unicode_call{};
  IrNameTable named{};
  named.calls = &unicode_call;
  named.call_cap = 1;
  assign_ir_names(b.insts, b.count, nullptr, &raw_til, nullptr, &named);
  CHECK(named.call_count == 1 && unicode_call.from_til);
  CHECK(std::strcmp(unicode_call.name, "_objc_msgSend___________") == 0);
  info = lower(unicode_stub);
  CHECK(info.kind == CALL_KIND_OBJC_MSG_SEND_STUB && info.msg_arg_count == 1);
  CHECK(std::strcmp(info.selector, "日本語:") == 0);
  CHECK(lower("_objc_msgSend$日本語。:").kind == CALL_KIND_NORMAL);
  CHECK(lower("_objc_msgSend$\xed\xa0\x80:").kind == CALL_KIND_NORMAL);
  // #10201: TIL symbols can reach lowering without the naming pass.
  info = lower("imp___stubs___objc_msgSend$foo:");
  CHECK(info.kind == CALL_KIND_OBJC_MSG_SEND_STUB && info.receiver_val == recv);
  CHECK(info.selector_val == kNoVal && std::strcmp(info.selector, "foo:") == 0);
  CHECK(info.msg_arg_count == 1 && info.msg_args[0] == arg);
  CHECK(lower("imp___stubs___objc_msgSend$foo@GLIBC_2.17").kind == CALL_KIND_NORMAL);
  CHECK(lower("imp___stubs___objc_msgSend$").kind == CALL_KIND_NORMAL);
  CHECK(lower("imp___stubs___objc_msgSend$foo:bar").kind == CALL_KIND_NORMAL);
  CHECK(lower("imp___stubs___objc_msgSend$1foo:").kind == CALL_KIND_NORMAL);
  CHECK(lower("imp___stubs___objc_release_x19").kind == CALL_KIND_NORMAL);
  constexpr char prefix[] = "imp___stubs___objc_msgSend$";
  char long_stub[sizeof(prefix) + kObjcSelectorCap]{};
  std::memcpy(long_stub, prefix, sizeof(prefix) - 1);
  std::memset(long_stub + sizeof(prefix) - 1, 'a', kObjcSelectorCap);
  CHECK(lower(long_stub).kind == CALL_KIND_NORMAL);
  long_stub[sizeof(long_stub) - 2] = '\0';
  CHECK(lower(long_stub).selector_len == kObjcSelectorCap - 1);
  CHECK(lower("_objc_retain_x0").kind == CALL_KIND_OBJC_ARC_RETAIN);
  info = lower("_objc_release_x19");
  CHECK(info.kind == CALL_KIND_OBJC_ARC_RELEASE && info.receiver_val == helper_arg);
  CHECK(lower("_objc_claimAutoreleasedReturnValue").kind == CALL_KIND_OBJC_ARC_RETAIN);
  CHECK(lower("_objc_retain_x31").kind == CALL_KIND_NORMAL);
  CHECK(lower("_objc_release_x19foo").kind == CALL_KIND_NORMAL);
  cfg.call_snaps = nullptr;
  CHECK(lower("_objc_release_x19").receiver_val == kNoVal);
}

int main() {
  test_objc_snapshot_and_delimiters();
  test_demanded_gp_bits();
  test_width_sensitive_folds();
  test_nzcv_comparison_folding();
  test_pointer_and_array_recognition();
  test_magic_division_and_modulo();
  test_unproven_zero_test_is_unchanged();
  test_mba_verifier_bounds();
  test_mba_simplifier_integration();
  test_mba_block_scratch();
  test_declaration_and_selector_names();
  test_empty_and_long_label_display();
  test_sanitized_symbol_collisions();
  test_objc_alias_priority();
  test_ida_naming_user_ctx_til_and_collisions();
  test_objc_and_swift_lowering();
  test_two_run_determinism();
  test_r2_f5_ir_expr_simplify_regressions();

  // R8 regression: Case C (verify_udiv32_add_fixup) & Case B2 (verify_sdiv64_smulh) caller guards
  {
    // A1: Case C must reject nonzero high-32 magic (no silent truncation)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t xz = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x124924925ULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, xz, m);
      const uint32_t sh32 = b.konst(32ULL, 64u);
      const uint32_t t = b.add(OP_LSR, 64u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 32u, x, t);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 32u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // A2: Case C must reject OP_SEXT(x_32)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t xs = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x24924925ULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, xs, m);
      const uint32_t sh32 = b.konst(32ULL, 64u);
      const uint32_t t = b.add(OP_LSR, 64u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 32u, x, t);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 32u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // A3: Case C must reject 64-bit x/ops
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0x24924925ULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, x, m);
      const uint32_t sh32 = b.konst(32ULL, 64u);
      const uint32_t t = b.add(OP_LSR, 64u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 64u, x, t);
      const uint32_t sh1 = b.konst(1ULL, 64u);
      const uint32_t half = b.add(OP_LSR, 64u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 64u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t q = b.add(OP_LSR, 64u, sum, sh2);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // A4: Case B2 must reject OP_LSR(SMULH(x, M), s)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0x6666666666666667ULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, x, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t lsr = b.add(OP_LSR, 64u, hi, sh2);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, x, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, lsr, sgn);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // A5: Case B2 must reject shift-before-add when add_x_fixup is true
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0x924924924924924AULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, x, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sh1 = b.konst(1ULL, 64u);
      const uint32_t pre = b.add(OP_ASR, 64u, hi, sh1);
      const uint32_t sum = b.add(OP_ADD, 64u, pre, x);
      const uint32_t post = b.add(OP_ASR, 64u, sum, sh1);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, x, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, post, sgn);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // A6: Case B2 must preserve OP_SEXT(x32, 32) on 64-bit SDIV dividend
    {
      IrBuilder b;
      const uint32_t x32 = b.param(reg_slot_gp(0u), 32u);
      const uint32_t xs = b.add(OP_SEXT, 64u, x32, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x6666666666666667ULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, xs, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t asr = b.add(OP_ASR, 64u, hi, sh2);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, xs, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, asr, sgn);
      MagicDivMatch md{};
      CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
      CHECK(md.matched && md.is_signed && md.width == 64u && md.divisor == 10ULL);
      CHECK(md.dividend == xs);
    }
    // Positive check: valid Case B2 add-x fixup (C=7, post_shift=2, zero pre-add shift) still matches
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0x924924924924924AULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, x, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sum = b.add(OP_ADD, 64u, hi, x);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t post = b.add(OP_ASR, 64u, sum, sh2);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, x, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, post, sgn);
      MagicDivMatch md{};
      CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
      CHECK(md.matched && md.is_signed && md.width == 64u && md.divisor == 7ULL && md.dividend == x);
    }
  }

  // 28. Round 9 magic-div regressions (CE1, CE2, CE3A, CE3B, CE4 + positive/inner-SMULH checks)
  {
    // CE1: Case C must reject 32-bit OP_MUL / OP_LSR(32)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t m = b.konst(0x24924925ULL, 32u);
      const uint32_t prod = b.add(OP_MUL, 32u, x, m);
      const uint32_t sh32 = b.konst(32ULL, 32u);
      const uint32_t t = b.add(OP_LSR, 32u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 32u, x, t);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 32u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // CE1b: Case C must also reject 64-bit OP_MUL feeding 32-bit OP_LSR(32)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t xz = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x24924925ULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, xz, m);
      const uint32_t sh32 = b.konst(32ULL, 32u);
      const uint32_t t = b.add(OP_LSR, 32u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 32u, x, t);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 32u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // CE2: Case C must reject narrow OP_ZEXT(x, 8) mixed with unmasked base_x in SUB(x, t)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t zx8 = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 8ULL);
      const uint32_t m = b.konst(0x24924925ULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, zx8, m);
      const uint32_t sh32 = b.konst(32ULL, 64u);
      const uint32_t t = b.add(OP_LSR, 64u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 32u, x, t);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 32u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // Positive check for CE2: Case C with consistent zx8 in both MUL and SUB still matches
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t zx8 = b.add(OP_ZEXT, 64u, x, kNoVal, kNoVal, 8ULL);
      const uint32_t m = b.konst(0x24924925ULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, zx8, m);
      const uint32_t sh32 = b.konst(32ULL, 64u);
      const uint32_t t = b.add(OP_LSR, 64u, prod, sh32);
      const uint32_t diff = b.add(OP_SUB, 32u, zx8, t);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t half = b.add(OP_LSR, 32u, diff, sh1);
      const uint32_t sum = b.add(OP_ADD, 32u, t, half);
      const uint32_t sh2 = b.konst(2ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, sum, sh2);
      MagicDivMatch md{};
      CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
      CHECK(md.matched && !md.is_signed && md.width == 32u && md.divisor == 7ULL && md.dividend == zx8);
    }
    // CE3A: Case B2 (add_x_fixup=false) must reject SEXT32(x) with sign adjust on unextended base_x
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t sx32 = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x5555555555555556ULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, sx32, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, x, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, hi, sgn);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // CE3B: Case B2 (add_x_fixup=true) must reject SEXT32(x) when addend / sign adjust use base_x
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t sx32 = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x924924924924924AULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, sx32, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sum = b.add(OP_ADD, 64u, hi, x);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t post = b.add(OP_ASR, 64u, sum, sh2);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, x, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, post, sgn);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // Positive check for CE3B: Case B2 add_x_fixup with consistent sx32 still matches
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t sx32 = b.add(OP_SEXT, 64u, x, kNoVal, kNoVal, 32ULL);
      const uint32_t m = b.konst(0x924924924924924AULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, sx32, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sum = b.add(OP_ADD, 64u, hi, sx32);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t post = b.add(OP_ASR, 64u, sum, sh2);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, sx32, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, post, sgn);
      MagicDivMatch md{};
      CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
      CHECK(md.matched && md.is_signed && md.width == 64u && md.divisor == 7ULL && md.dividend == sx32);
    }
    // Case B2 (add_x_fixup=false, total_shift>0) must reject non-64-bit inner SMULH
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0x6666666666666667ULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 32u, x, m, kNoVal, 0ULL, kMulSubopSmulh);
      const uint32_t sh2 = b.konst(2ULL, 64u);
      const uint32_t asr = b.add(OP_ASR, 64u, hi, sh2);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_LSR, 64u, x, sh63);
      const uint32_t q = b.add(OP_ADD, 64u, asr, sgn);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // CE4: Case D udiv32 must reject 32-bit OP_MUL / OP_LSR(33)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t m = b.konst(0xAAAAAAABULL, 32u);
      const uint32_t prod = b.add(OP_MUL, 32u, x, m);
      const uint32_t sh33 = b.konst(33ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, prod, sh33);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // CE4b: Case D udiv32 2-stage shift must reject 32-bit OP_MUL or 32-bit inner OP_LSR(32)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 32u);
      const uint32_t m = b.konst(0xAAAAAAABULL, 64u);
      const uint32_t prod = b.add(OP_MUL, 64u, x, m);
      const uint32_t sh32 = b.konst(32ULL, 32u);
      const uint32_t hi = b.add(OP_LSR, 32u, prod, sh32);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, hi, sh1);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
  }

  // 29. Round 10 magic-div width-validation regressions (Case D UMULH + Case E signed pow2)
  {
    // New CE1a: Case D UMULH must reject 32-bit OP_LSR of 64-bit UMULH
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0xAAAAAAAAAAAAAAABULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, x, m, kNoVal, 0ULL, kMulSubopUmulh);
      const uint32_t sh1 = b.konst(1ULL, 32u);
      const uint32_t q = b.add(OP_LSR, 32u, hi, sh1);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE1b: Case D UMULH must reject 64-bit OP_LSR of 32-bit UMULH
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0xAAAAAAAAAAAAAAABULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 32u, x, m, kNoVal, 0ULL, kMulSubopUmulh);
      const uint32_t sh1 = b.konst(1ULL, 64u);
      const uint32_t q = b.add(OP_LSR, 64u, hi, sh1);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE1c: Case D UMULH (total_shift == 0) must reject 32-bit UMULH
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0x8000000000000000ULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 32u, x, m, kNoVal, 0ULL, kMulSubopUmulh);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, hi, &md));
    }
    // Positive Case D UMULH: 64-bit OP_LSR(UMULH(64, x, M), 1) still matches udiv64 by 3
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t m = b.konst(0xAAAAAAAAAAAAAAABULL, 64u);
      const uint32_t hi = b.add(OP_MUL, 64u, x, m, kNoVal, 0ULL, kMulSubopUmulh);
      const uint32_t sh1 = b.konst(1ULL, 64u);
      const uint32_t q = b.add(OP_LSR, 64u, hi, sh1);
      MagicDivMatch md{};
      CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
      CHECK(md.matched && !md.is_signed && md.width == 64u && md.divisor == 3ULL && md.dividend == x);
    }
    // New CE2A-1: Case E must reject 32-bit OP_LSR bias inside 64-bit ADD + ASR
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_ASR, 64u, x, sh63);
      const uint32_t sh61 = b.konst(61ULL, 32u);
      const uint32_t bias = b.add(OP_LSR, 32u, sgn, sh61);
      const uint32_t sum = b.add(OP_ADD, 64u, x, bias);
      const uint32_t sh3 = b.konst(3ULL, 64u);
      const uint32_t q = b.add(OP_ASR, 64u, sum, sh3);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE2A-2: Case E must reject 32-bit OP_ADD inside 64-bit ASR
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_ASR, 64u, x, sh63);
      const uint32_t sh61 = b.konst(61ULL, 64u);
      const uint32_t bias = b.add(OP_LSR, 64u, sgn, sh61);
      const uint32_t sum = b.add(OP_ADD, 32u, x, bias);
      const uint32_t sh3 = b.konst(3ULL, 64u);
      const uint32_t q = b.add(OP_ASR, 64u, sum, sh3);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE2B-1: Case E must reject 16-bit OP_ASR (must not treat as 64-bit)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t sh63 = b.konst(63ULL, 64u);
      const uint32_t sgn = b.add(OP_ASR, 64u, x, sh63);
      const uint32_t sh61 = b.konst(61ULL, 64u);
      const uint32_t bias = b.add(OP_LSR, 64u, sgn, sh61);
      const uint32_t sum = b.add(OP_ADD, 64u, x, bias);
      const uint32_t sh3 = b.konst(3ULL, 16u);
      const uint32_t q = b.add(OP_ASR, 16u, sum, sh3);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE2B-2: Case E SELECT path must reject mismatched sel.width (32 inside 64 ASR)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t z = b.konst(0ULL, 64u);
      const uint32_t fl = b.add(OP_FLAG_SUB, 64u, x, z);
      const uint32_t c7 = b.konst(7ULL, 64u);
      const uint32_t x7 = b.add(OP_ADD, 64u, x, c7);
      const uint32_t sel = b.add(OP_SELECT, 32u, fl, x7, x, 0ULL, 11u /* LT */);
      const uint32_t sh3 = b.konst(3ULL, 64u);
      const uint32_t q = b.add(OP_ASR, 64u, sel, sh3);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE2B-3: Case E SELECT path must reject mismatched t_val (OP_ADD) width (32 inside 64 SELECT/ASR)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t z = b.konst(0ULL, 64u);
      const uint32_t fl = b.add(OP_FLAG_SUB, 64u, x, z);
      const uint32_t c7 = b.konst(7ULL, 32u);
      const uint32_t x7 = b.add(OP_ADD, 32u, x, c7);
      const uint32_t sel = b.add(OP_SELECT, 64u, fl, x7, x, 0ULL, 11u /* LT */);
      const uint32_t sh3 = b.konst(3ULL, 64u);
      const uint32_t q = b.add(OP_ASR, 64u, sel, sh3);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // New CE2B-4: Case E SELECT path must reject mismatched comparison width (32-bit FLAGS inside 64-bit SELECT/ASR)
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t z = b.konst(0ULL, 32u);
      const uint32_t fl = b.add(OP_FLAG_SUB, 32u, x, z);
      const uint32_t c7 = b.konst(7ULL, 64u);
      const uint32_t x7 = b.add(OP_ADD, 64u, x, c7);
      const uint32_t sel = b.add(OP_SELECT, 64u, fl, x7, x, 0ULL, 11u /* LT */);
      const uint32_t sh3 = b.konst(3ULL, 64u);
      const uint32_t q = b.add(OP_ASR, 64u, sel, sh3);
      MagicDivMatch md{};
      CHECK(!match_magic_div_mod(b.insts, b.count, q, &md));
    }
    // Positive Case E SELECT path: consistent 64-bit widths still match sdiv64 by 8
    {
      IrBuilder b;
      const uint32_t x = b.param(reg_slot_gp(0u), 64u);
      const uint32_t z = b.konst(0ULL, 64u);
      const uint32_t fl = b.add(OP_FLAG_SUB, 64u, x, z);
      const uint32_t c7 = b.konst(7ULL, 64u);
      const uint32_t x7 = b.add(OP_ADD, 64u, x, c7);
      const uint32_t sel = b.add(OP_SELECT, 64u, fl, x7, x, 0ULL, 11u /* LT */);
      const uint32_t sh3 = b.konst(3ULL, 64u);
      const uint32_t q = b.add(OP_ASR, 64u, sel, sh3);
      MagicDivMatch md{};
      CHECK(match_magic_div_mod(b.insts, b.count, q, &md));
      CHECK(md.matched && md.is_signed && md.width == 64u && md.divisor == 8ULL && md.dividend == x);
    }
  }

  std::printf("[PASS] test_ir_expr_naming_native (%u checks)\n", g_checks);
  return 0;
}
