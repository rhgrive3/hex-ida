// Focused regression tests for the ARM64 instructions that used to fail the SSA
// stage as undecodable: conditional compare (CCMP / CCMN / FCCMP{E}), add/sub with
// carry (ADC / SBC / NGC), widening multiply (SMULL / UMULL / SMADDL / ...), high
// multiply (SMULH / UMULH), SIMD lane moves (UMOV / SMOV / INS / FMOV Vd.D[1]),
// scalar SIMD and fixed-point FP <-> integer conversion, FNMUL, FABD and the
// DSB / DMB / ISB barriers.
#include <cassert>
#include <cstdint>
#include <cstdio>

#include "../include/hex_abi.hpp"
#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

static constexpr uint64_t kBase = 0x100000ULL;
static uint8_t g_buf[4u * 1024u * 1024u];
static uint32_t g_checks = 0u;

static constexpr uint32_t kRet = 0xD65F03C0u;

static uint32_t movz(uint32_t rd, uint32_t imm) { return 0xD2800000u | (imm << 5u) | rd; }
static uint32_t bcond(uint32_t cond, int32_t delta_words) {
  return 0x54000000u | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | cond;
}
static constexpr uint32_t kCmpX0X1 = 0xEB01001Fu;  // cmp x0, x1

static DecInsn decode(uint32_t w) {
  DecInsn d{};
  assert(decode_arm64_word(w, kBase, kBase, 1u, &d));
  return d;
}

static bool decodes(uint32_t w) {
  DecInsn d{};
  return decode_arm64_word(w, kBase, kBase, 1u, &d);
}

static HexStatus build(const uint32_t* words, uint32_t n, SsaFunction* fn, bool optimize) {
  hex::Arena arena;
  arena.init_fixed(g_buf, sizeof(g_buf));
  SsaBuildOptions opts{};
  opts.run_optimize = optimize;
  return build_and_optimize_arm64_ssa(arena, words, n, kBase, &opts, fn);
}

static bool has_op(const SsaFunction& fn, IrOp op, uint8_t subop, bool check_subop = true) {
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].dead || fn.insts[i].op != op) continue;
    if (!check_subop || fn.insts[i].subop == subop) return true;
  }
  return false;
}

static void test_decode_fields() {
  // ccmp x10, x9, #0, eq
  DecInsn d = decode(0xFA490140u);
  assert(d.kind == DEC_COND_CMP && d.width == 64u && d.rn == 10u && d.rm == 9u);
  assert(d.subop == 0u && d.aux == 0u && d.aux2 == 0u);
  // ccmn w1, #5, #4, ne
  d = decode(0x3A451824u);
  assert(d.kind == DEC_COND_CMP && d.width == 32u && d.rn == 1u && d.imm_u == 5u);
  assert(d.subop == 3u && d.aux == 1u && d.aux2 == 4u);
  // ccmp x2, #3, #8, hs
  d = decode(0xFA432848u);
  assert(d.kind == DEC_COND_CMP && d.subop == 2u && d.imm_u == 3u && d.aux == 2u && d.aux2 == 8u);
  // The o3 bit (bit 4) must be zero: this is unallocated.
  assert(!decodes(0xFA490150u));
  // fccmp s0, s1, #4, lt / fccmpe d2, d3, #0, gt
  d = decode(0x1E21B404u);
  assert(d.kind == DEC_FP_COND_CMP && d.width == 32u && d.aux == 11u && d.aux2 == 4u && d.subop == 0u);
  d = decode(0x1E63C450u);
  assert(d.kind == DEC_FP_COND_CMP && d.width == 64u && d.aux == 12u && d.subop == 2u);

  // adc / sbc / ngc decode; the flag-setting forms stay undecodable (no carry-in flag producer).
  d = decode(0x9A020020u);
  assert(d.kind == DEC_ADD_CARRY && d.subop == 0u && d.width == 64u);
  d = decode(0x5A050083u);
  assert(d.kind == DEC_ADD_CARRY && d.subop == 1u && d.width == 32u);
  d = decode(0xDA0703E6u);
  assert(d.kind == DEC_ADD_CARRY && d.subop == 1u && d.rn == 31u && d.rm == 7u);
  assert(!decodes(0xBA020020u));  // adcs
  assert(!decodes(0xFA020020u));  // sbcs

  // smull / umull / smaddl / umsubl / smnegl
  d = decode(0x9B2A7D28u);
  assert(d.kind == DEC_MADD_LONG && d.subop == 0u && d.ra == 31u && d.rn == 9u && d.rm == 10u);
  d = decode(0x9BAA7D28u);
  assert(d.kind == DEC_MADD_LONG && d.subop == 2u);
  d = decode(0x9B231041u);
  assert(d.kind == DEC_MADD_LONG && d.subop == 0u && d.ra == 4u);
  d = decode(0x9BA39041u);
  assert(d.kind == DEC_MADD_LONG && d.subop == 3u);
  d = decode(0x9B27FCC5u);
  assert(d.kind == DEC_MADD_LONG && d.subop == 1u && d.ra == 31u);
  // umulh / smulh (Ra must be XZR)
  d = decode(0x9BC27C20u);
  assert(d.kind == DEC_MULH && d.subop == 1u);
  d = decode(0x9B457C83u);
  assert(d.kind == DEC_MULH && d.subop == 0u);
  assert(!decodes(0x9BC20C20u));  // Ra != XZR is not UMULH

  // lane moves
  d = decode(0x0E0C3C08u);  // mov w8, v0.s[1]
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_UMOV && d.width == 32u &&
         d.vec_subview == VEC_SUB_S && d.aux == 1u && d.rd == 8u && d.rn == 0u);
  d = decode(0x4E183C08u);  // mov x8, v0.d[1]
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_UMOV && d.width == 64u &&
         d.vec_subview == VEC_SUB_D && d.aux == 1u);
  d = decode(0x4E072C41u);  // smov x1, v2.b[3]
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_SMOV && d.width == 64u &&
         d.vec_subview == VEC_SUB_B && d.aux == 3u && d.rn == 2u);
  d = decode(0x4E0A1D20u);  // mov v0.h[2], w9
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_INS_GEN && d.vec_subview == VEC_SUB_H &&
         d.aux == 2u && d.rn == 9u && d.rd == 0u);
  d = decode(0x6E0C6441u);  // mov v1.s[1], v2.s[3]
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_INS_ELEM && d.vec_subview == VEC_SUB_S &&
         d.aux == 1u && d.aux2 == 3u && d.rd == 1u && d.rn == 2u);
  assert(!decodes(0x6E0C6C41u));  // imm4 low bits set for S elements: unallocated
  assert(!decodes(0x0E083C08u));  // umov w8, v0.d[0] needs Q = 1
  d = decode(0x9EAF00A0u);  // fmov v0.d[1], x5
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_INS_GEN && d.vec_subview == VEC_SUB_D &&
         d.aux == 1u && d.rn == 5u && d.rd == 0u);
  d = decode(0x9EAE0066u);  // fmov x6, v3.d[1]
  assert(d.kind == DEC_SIMD_LANE && d.subop == SIMD_LANE_UMOV && d.width == 64u && d.rd == 6u && d.rn == 3u);

  // fixed-point and scalar SIMD conversions
  d = decode(0x1E02FC00u);  // scvtf s0, w0, #1
  assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_SCVTF && d.imm_u == 1u && d.width == 32u && d.aux == 32u);
  d = decode(0x9E43C041u);  // ucvtf d1, x2, #16
  assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_UCVTF && d.imm_u == 16u && d.width == 64u && d.aux == 64u);
  d = decode(0x1E18E083u);  // fcvtzs w3, s4, #8
  assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZS && d.imm_u == 8u && d.width == 32u && d.aux == 32u);
  d = decode(0x9E5980A4u);  // fcvtzu x4, d5, #32
  assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZU && d.imm_u == 32u && d.width == 64u);
  assert(!decodes(0x1E024000u));  // scale 16 would mean fbits = 48 > 32 for a W source
  d = decode(0x5E21D821u);  // scvtf s1, s1
  assert(d.kind == DEC_SIMD_CVT_SCALAR && d.subop == FP_SCVTF && d.width == 32u && d.rd == 1u && d.rn == 1u);
  d = decode(0x7E61D862u);  // ucvtf d2, d3
  assert(d.kind == DEC_SIMD_CVT_SCALAR && d.subop == FP_UCVTF && d.width == 64u);
  d = decode(0x5EA1B842u);  // fcvtzs s2, s2
  assert(d.kind == DEC_SIMD_CVT_SCALAR && d.subop == FP_FCVTZS && d.width == 32u);

  // fnmul / fabd; fmax (no SSA operation) stays undecodable
  d = decode(0x1E628820u);
  assert(d.kind == DEC_FP_BINOP && d.subop == FP_NMUL && d.width == 64u);
  d = decode(0x7EA2D420u);
  assert(d.kind == DEC_FP_BINOP && d.subop == FP_ABD && d.width == 32u);
  assert(!decodes(0x1E624820u));  // fmax d0, d1, d2

  // barriers
  d = decode(0xD50339BFu);
  assert(d.kind == DEC_BARRIER && d.subop == BARRIER_DMB && d.aux == 9u);
  d = decode(0xD5033F9Fu);
  assert(d.kind == DEC_BARRIER && d.subop == BARRIER_DSB && d.aux == 15u);
  d = decode(0xD5033FDFu);
  assert(d.kind == DEC_BARRIER && d.subop == BARRIER_ISB);
  ++g_checks;
}

static void test_ccmp_flags_value() {
  // cmp x0, x1; ccmp x2, x3, #4, eq; b.ne +3; movz x0,#1; ret; movz x0,#2; ret
  const uint32_t prog[] = {kCmpX0X1, 0xFA430044u, bcond(1u, 3), movz(0u, 1u), kRet, movz(0u, 2u), kRet};
  SsaFunction fn{};
  assert(build(prog, 7u, &fn, true) == HEX_OK);
  assert(fn.num_blocks == 3u);
  assert(fn.terms[0].op == TERM_COND_FLAG && fn.terms[0].cond == 1u);
  const IrInst& cc = fn.insts[fn.terms[0].val];
  // The branch tests its own condition on the *result* of the ccmp, never on a C truth value.
  assert(cc.op == OP_FLAG_CCMP && cc.reg_class == REG_CLASS_FLAGS && cc.subop == 0u);
  assert(fn.insts[cc.src0].op == OP_FLAG_SUB);                       // incoming flags: cmp x0, x1
  assert(fn.insts[cc.src1].op == OP_FLAG_SUB);                       // compare of x2, x3
  assert(fn.insts[cc.src2].op == OP_CONST && fn.insts[cc.src2].imm == 4u);  // #nzcv
  assert(fn.insts[cc.src1].src0 != fn.insts[cc.src0].src0);
  ++g_checks;

  // ccmn w1, #5, #4, al: an always-true condition keeps the add-flavored compare itself,
  // without a select over the immediate.
  const uint32_t ccmn_al[] = {0x3A45E824u, kRet};
  SsaFunction fn2{};
  assert(build(ccmn_al, 2u, &fn2, false) == HEX_OK);
  assert(has_op(fn2, OP_FLAG_ADD, 0u, false));
  assert(!has_op(fn2, OP_FLAG_CCMP, 0u, false));
  ++g_checks;
}

static void test_ccmp_flags_phi() {
  // 0: cmp x0, x1
  // 1: b.hs +2            -> 3
  // 2: ccmp x2, #3, #8, lo   (only on the fall-through path)
  // 3: b.eq +3            -> 6   (flags merge here)
  // 4: movz x0,#1; 5: ret; 6: movz x0,#2; 7: ret
  const uint32_t prog[] = {kCmpX0X1, bcond(2u, 2), 0xFA433848u, bcond(0u, 3),
                           movz(0u, 1u), kRet, movz(0u, 2u), kRet};
  SsaFunction fn{};
  assert(build(prog, 8u, &fn, true) == HEX_OK);
  // The ccmp defines NZCV in block 1, so block 2 (word 3) needs a flags PHI.
  uint32_t join = kNoVal;
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (fn.blk_start[b] == 3u) join = b;
  }
  assert(join != kNoVal);
  assert(fn.terms[join].op == TERM_COND_FLAG);
  const IrInst& phi = fn.insts[fn.terms[join].val];
  assert(phi.op == OP_PHI && phi.slot == kSlotFlags && phi.phi_cnt == 2u);
  bool saw_ccmp = false;
  bool saw_cmp = false;
  for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
    const IrInst& arg = fn.insts[fn.phi_args[phi.phi_off + k].val];
    if (arg.op == OP_FLAG_CCMP) saw_ccmp = true;
    if (arg.op == OP_FLAG_SUB) saw_cmp = true;
  }
  assert(saw_ccmp && saw_cmp);
  ++g_checks;
}

static void test_adc_sbc() {
  // cmp x0, x1; adc x0, x2, x3; ret
  const uint32_t adc[] = {kCmpX0X1, 0x9A030040u, kRet};
  SsaFunction fn{};
  assert(build(adc, 3u, &fn, true) == HEX_OK);
  const IrInst& sum = fn.insts[fn.terms[0].val];
  assert(sum.op == OP_ADD);
  const IrInst& carry = fn.insts[sum.src1];
  // C is selected from the NZCV value with the CS condition (carry set).
  assert(carry.op == OP_SELECT && carry.subop == 2u && fn.insts[carry.src0].op == OP_FLAG_SUB);
  assert(fn.insts[carry.src1].op == OP_CONST && fn.insts[carry.src1].imm == 1u);
  assert(fn.insts[carry.src2].op == OP_CONST && fn.insts[carry.src2].imm == 0u);
  assert(fn.insts[sum.src0].op == OP_ADD);

  // cmp x0, x1; sbc x0, x2, x3; ret: rn - rm - (1 - C), borrow selected with CC.
  const uint32_t sbc[] = {kCmpX0X1, 0xDA030040u, kRet};
  SsaFunction fn2{};
  assert(build(sbc, 3u, &fn2, true) == HEX_OK);
  const IrInst& diff = fn2.insts[fn2.terms[0].val];
  assert(diff.op == OP_SUB);
  assert(fn2.insts[diff.src1].op == OP_SELECT && fn2.insts[diff.src1].subop == 3u);
  assert(fn2.insts[diff.src0].op == OP_SUB);

  // The flag-setting ADCS has no representable NZCV result: fail closed.
  const uint32_t adcs[] = {0xBA020020u, kRet};
  SsaFunction fn3{};
  assert(build(adcs, 2u, &fn3, true) == HEX_ERR_UNSUPPORTED);
  ++g_checks;
}

static void test_widening_and_high_multiply() {
  // smull x0, w1, w2; ret
  const uint32_t smull[] = {0x9B227C20u, kRet};
  SsaFunction fn{};
  assert(build(smull, 2u, &fn, true) == HEX_OK);
  const IrInst& mul = fn.insts[fn.terms[0].val];
  assert(mul.op == OP_MUL && mul.width == 64u);
  assert(fn.insts[mul.src0].op == OP_SEXT && fn.insts[mul.src0].imm == 32u);
  assert(fn.insts[mul.src1].op == OP_SEXT && fn.insts[mul.src1].imm == 32u);

  // umaddl x0, w1, w2, x3; ret  => x3 + zext(w1) * zext(w2)
  const uint32_t umaddl[] = {0x9BA20C20u, kRet};
  SsaFunction fn2{};
  assert(build(umaddl, 2u, &fn2, true) == HEX_OK);
  const IrInst& add = fn2.insts[fn2.terms[0].val];
  assert(add.op == OP_ADD && add.width == 64u);
  assert(fn2.insts[add.src1].op == OP_MUL);
  assert(fn2.insts[fn2.insts[add.src1].src0].op == OP_ZEXT);

  // smnegl x0, w1, w2; ret => -(sext(w1) * sext(w2))
  const uint32_t smnegl[] = {0x9B22FC20u, kRet};
  SsaFunction fn3{};
  assert(build(smnegl, 2u, &fn3, true) == HEX_OK);
  assert(fn3.insts[fn3.terms[0].val].op == OP_NEG);

  // umulh / smulh are high-half products, not truncating OP_MUL; constants must not fold them.
  const uint32_t umulh[] = {movz(1u, 5u), movz(2u, 7u), 0x9BC27C20u, kRet};
  SsaFunction fn4{};
  assert(build(umulh, 4u, &fn4, true) == HEX_OK);
  const IrInst& hi = fn4.insts[fn4.terms[0].val];
  assert(hi.op == OP_MULH && hi.subop == 1u && hi.width == 64u);
  const uint32_t smulh[] = {0x9B427C20u, kRet};  // smulh x0, x1, x2
  SsaFunction fn5{};
  assert(build(smulh, 2u, &fn5, true) == HEX_OK);
  assert(fn5.insts[fn5.terms[0].val].op == OP_MULH && fn5.insts[fn5.terms[0].val].subop == 2u);
  ++g_checks;
}

static void test_lane_moves() {
  // mov v0.h[2], w1; mov w0, v0.h[2]; ret
  const uint32_t prog[] = {0x4E0A1C20u, 0x0E0A3C00u, kRet};
  SsaFunction fn{};
  assert(build(prog, 3u, &fn, true) == HEX_OK);
  const IrInst& ex = fn.insts[fn.terms[0].val];
  assert(ex.op == OP_NEON_INTRINSIC && ex.subop == IR_NEON_UMOV + 1u && ex.width == 32u &&
         ex.reg_class == REG_CLASS_GP);
  assert(fn.insts[ex.src1].op == OP_CONST && fn.insts[ex.src1].imm == 2u);  // lane operand stays visible
  const IrInst& ins = fn.insts[ex.src0];
  assert(ins.op == OP_NEON_INTRINSIC && ins.subop == IR_NEON_INS_GEN + 1u && ins.reg_class == REG_CLASS_VEC);
  assert(fn.insts[ins.src0].op == OP_PARAM);  // the old vector value is an input
  assert(fn.insts[ins.src2].op == OP_CONST && fn.insts[ins.src2].imm == 2u);

  // fmov v0.d[1], x5 followed by fmov x0, v0.d[1]
  const uint32_t d1[] = {0x9EAF00A0u, 0x9EAE0000u, kRet};
  SsaFunction fn2{};
  assert(build(d1, 3u, &fn2, true) == HEX_OK);
  const IrInst& ex2 = fn2.insts[fn2.terms[0].val];
  assert(ex2.op == OP_NEON_INTRINSIC && ex2.subop == IR_NEON_UMOV + 3u && ex2.width == 64u);
  assert(fn2.insts[ex2.src0].subop == IR_NEON_INS_GEN + 3u);
  ++g_checks;
}

static void test_fp_conversions_and_misc() {
  // Without optimization every lowered operation stays visible.
  const uint32_t scvtf_fix[] = {0x1E02FC00u, kRet};  // scvtf s0, w0, #1
  SsaFunction fn{};
  assert(build(scvtf_fix, 2u, &fn, false) == HEX_OK);
  bool scale_ok = false;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& m = fn.insts[i];
    if (m.op != OP_FP_MUL) continue;
    const IrInst& k = fn.insts[m.src1];
    scale_ok = fn.insts[m.src0].op == OP_FP_SCVTF && k.op == OP_FP_MOV && k.subop == FP_MOV_IMM &&
               k.imm == 0x3F000000ULL;  // 2^-1 as binary32
  }
  assert(scale_ok);

  const uint32_t ucvtf_fix[] = {0x9E43C041u, kRet};  // ucvtf d1, x2, #16
  SsaFunction fn2{};
  assert(build(ucvtf_fix, 2u, &fn2, false) == HEX_OK);
  bool found = false;
  for (uint32_t i = 0u; i < fn2.num_insts; ++i) {
    const IrInst& m = fn2.insts[i];
    if (m.op == OP_FP_MUL && fn2.insts[m.src0].op == OP_FP_UCVTF &&
        fn2.insts[m.src1].imm == 0x3EF0000000000000ULL) found = true;  // 2^-16 as binary64
  }
  assert(found);

  const uint32_t fcvtzs_fix[] = {0x1E18E083u, kRet};  // fcvtzs w3, s4, #8
  SsaFunction fn3{};
  assert(build(fcvtzs_fix, 2u, &fn3, false) == HEX_OK);
  found = false;
  for (uint32_t i = 0u; i < fn3.num_insts; ++i) {
    const IrInst& c = fn3.insts[i];
    if (c.op == OP_FP_FCVTZS && fn3.insts[c.src0].op == OP_FP_MUL &&
        fn3.insts[fn3.insts[c.src0].src1].imm == 0x43800000ULL) found = true;  // 2^8 as binary32
  }
  assert(found);

  // Scalar SIMD scvtf s1, s1 moves the integer bits out of the vector register first.
  const uint32_t simd_cvt[] = {0x5E21D821u, kRet};
  SsaFunction fn4{};
  assert(build(simd_cvt, 2u, &fn4, false) == HEX_OK);
  found = false;
  for (uint32_t i = 0u; i < fn4.num_insts; ++i) {
    const IrInst& c = fn4.insts[i];
    if (c.op == OP_FP_SCVTF && fn4.insts[c.src0].op == OP_FP_MOV &&
        fn4.insts[c.src0].subop == FP_MOV_TO_GP && fn4.insts[c.src0].width == 32u) found = true;
  }
  assert(found);

  // fnmul = -(a*b), fabd = |a-b|
  const uint32_t fnmul[] = {0x1E628820u, kRet};
  SsaFunction fn5{};
  assert(build(fnmul, 2u, &fn5, false) == HEX_OK);
  assert(has_op(fn5, OP_FP_NEG, 0u, false) && has_op(fn5, OP_FP_MUL, 0u, false));
  const uint32_t fabd[] = {0x7EA2D420u, kRet};
  SsaFunction fn6{};
  assert(build(fabd, 2u, &fn6, false) == HEX_OK);
  assert(has_op(fn6, OP_FP_ABS, 0u, false) && has_op(fn6, OP_FP_SUB, 0u, false));

  // dmb ishld; ldr x0, [x1]; ret: the barrier is a live ordered effect feeding the load's memory token.
  const uint32_t barrier[] = {0xD50339BFu, 0xF9400020u, kRet};
  SsaFunction fn7{};
  assert(build(barrier, 3u, &fn7, true) == HEX_OK);
  const IrInst& ld = fn7.insts[fn7.terms[0].val];
  assert(ld.op == OP_MEM_LOAD);
  const IrInst& br = fn7.insts[ld.mem_token];
  assert(br.op == OP_SYS_INTRINSIC && br.subop == IR_SYS_BARRIER && br.imm == ((1u << 4u) | 9u));
  ++g_checks;
}

int main() {
  test_decode_fields();
  test_ccmp_flags_value();
  test_ccmp_flags_phi();
  test_adc_sbc();
  test_widening_and_high_multiply();
  test_lane_moves();
  test_fp_conversions_and_misc();
  std::printf("[PASS] test_arm64_ir_ssa_new_insns_native (%u check groups)\n", g_checks);
  return 0;
}
