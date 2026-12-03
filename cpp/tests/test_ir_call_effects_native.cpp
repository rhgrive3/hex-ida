// W1 (docs/HEX_ARCH_CONSOLIDATION_DESIGN_V2.md §4): call effects in the SSA IR.
// After OP_CALL / OP_ICALL, registers the callee does not preserve must be
// fresh OP_CALL_CLOBBER values, never the pre-call value (G14).

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../include/hex_abi.hpp"
#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

static uint32_t g_checks = 0u;
static constexpr uint64_t kBase = 0x100000ULL;
static constexpr size_t kArenaBytes = 8u * 1024u * 1024u;
alignas(16) static uint8_t g_buf_a[kArenaBytes];
alignas(16) static uint8_t g_buf_b[kArenaBytes];

#define CHECK(cond)                                                              \
  do {                                                                           \
    if (!(cond)) {                                                               \
      std::fprintf(stderr, "CHECK failed %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      return false;                                                              \
    }                                                                            \
    ++g_checks;                                                                  \
  } while (0)

// --- encoders ---------------------------------------------------------------
static inline uint32_t enc_ret() { return 0xD65F03C0u; }
static inline uint32_t enc_movz(uint32_t rd, uint32_t imm16) {
  return 0xD2800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}
static inline uint32_t enc_add_reg(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0x8B000000u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}
static inline uint32_t enc_cmp_imm(uint32_t rn, uint32_t imm12) {  // subs xzr, xn, #imm
  return 0xF100001Fu | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u);
}
static inline uint32_t enc_bl(int32_t delta_words) {
  return 0x94000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
static inline uint32_t enc_blr(uint32_t rn) { return 0xD63F0000u | ((rn & 31u) << 5u); }
static inline uint32_t enc_b_cond(uint32_t cond, int32_t delta_words) {
  return 0x54000000u | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | (cond & 0xFu);
}
static inline uint32_t enc_fmov_d_one(uint32_t rd) { return 0x1E6E1000u | (rd & 31u); }  // fmov dN, #1.0
static inline uint32_t enc_fadd_d(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0x1E602800u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}
static inline uint32_t enc_str_q_sp(uint32_t vt) { return 0x3D8003E0u | (vt & 31u); }  // str qT, [sp]

// --- helpers ----------------------------------------------------------------
static bool build(uint8_t* buf, const uint32_t* w, uint32_t n, const SsaBuildOptions& o, SsaFunction* fn) {
  hex::Arena a;
  a.init_fixed(buf, kArenaBytes);
  *fn = SsaFunction{};
  return build_and_optimize_arm64_ssa(a, w, n, kBase, &o, fn) == HEX_OK;
}

static const IrInst* find_live(const SsaFunction& fn, IrOp op, uint64_t pc) {
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& x = fn.insts[i];
    if (!x.dead && x.op == op && x.pc == pc) return &x;
  }
  return nullptr;
}

static const IrInst* val(const SsaFunction& fn, uint32_t id) {
  return (id != kNoVal && id < fn.num_insts) ? &fn.insts[id] : nullptr;
}

static bool is_clobber(const IrInst* x, uint32_t reg, uint8_t kind = CLOBBER_FULL) {
  return x && x->op == OP_CALL_CLOBBER && x->imm == reg && x->subop == kind;
}

static bool is_const(const IrInst* x, uint64_t v) { return x && x->op == OP_CONST && x->imm == v; }

static uint64_t pc_of(uint32_t word_idx) { return kBase + 4ULL * word_idx; }

// 1) mov x1,#5 ; bl ext ; add x0,x0,x1 ; ret  (+ 5: blr x9 variant)
static bool test_gp_caller_saved_clobbered(bool indirect) {
  const uint32_t w[] = {enc_movz(1u, 5u), indirect ? enc_blr(9u) : enc_bl(0x1000), enc_add_reg(0u, 0u, 1u), enc_ret()};
  SsaBuildOptions o{};
  SsaFunction fn{};
  CHECK(build(g_buf_a, w, 4u, o, &fn));
  const IrInst* add = find_live(fn, OP_ADD, pc_of(2u));
  CHECK(add != nullptr);
  const IrInst* call = val(fn, add->src0);
  CHECK(call && call->op == (indirect ? OP_ICALL : OP_CALL));
  const IrInst* x1 = val(fn, add->src1);
  CHECK(!is_const(x1, 5u));
  CHECK(is_clobber(x1, 1u));
  CHECK(x1->reg_class == REG_CLASS_GP);
  CHECK(val(fn, x1->src0) == call);
  CHECK(x1->pc == pc_of(1u));
  return true;
}

// 2) fmov d8,#1.0 ; fmov d16,#1.0 ; bl ; fadd d0,d0,d8 ; fadd d1,d0,d16 ;
//    str q8,[sp] ; fmov x0,d1 ; ret   (fmov x0,d1 keeps both fadds live)
static bool test_simd_clobbers() {
  const uint32_t w[] = {enc_fmov_d_one(8u), enc_fmov_d_one(16u), enc_bl(0x1000),
                        enc_fadd_d(0u, 0u, 8u), enc_fadd_d(1u, 0u, 16u), enc_str_q_sp(8u),
                        0x9E660020u /* fmov x0, d1 */, enc_ret()};
  SsaBuildOptions o{};
  SsaFunction fn{};
  CHECK(build(g_buf_a, w, 8u, o, &fn));
  const IrInst* fa = find_live(fn, OP_FP_ADD, pc_of(3u));
  CHECK(fa != nullptr);
  // d0 is caller-saved: clobbered.
  CHECK(is_clobber(val(fn, fa->src0), 0u));
  // d8 (low 64 bits of v8) is callee-saved: the pre-call fmov #1.0 value.
  const IrInst* d8 = val(fn, fa->src1);
  CHECK(d8 && d8->op != OP_CALL_CLOBBER);
  CHECK((d8->op == OP_FP_MOV || d8->op == OP_CONST) && d8->imm == 0x3FF0000000000000ULL);
  const IrInst* fb = find_live(fn, OP_FP_ADD, pc_of(4u));
  CHECK(fb != nullptr);
  // d16 is caller-saved: clobbered.
  CHECK(is_clobber(val(fn, fb->src1), 16u));
  // A full 128-bit read of q8 must not see the pre-call value (upper half unknown).
  const IrInst* st = find_live(fn, OP_MEM_STORE, pc_of(5u));
  CHECK(st != nullptr);
  const IrInst* q8 = val(fn, st->src1);
  CHECK(is_clobber(q8, 8u, CLOBBER_KEEP_LO64));
  CHECK(q8->reg_class == REG_CLASS_VEC && q8->width == 128u);
  CHECK(val(fn, q8->src1) == d8);
  return true;
}

// 3) mov x19,#7 ; bl ; add x0,x0,x19 ; ret  -> x19 is callee-saved.
static bool test_callee_saved_preserved() {
  const uint32_t w[] = {enc_movz(19u, 7u), enc_bl(0x1000), enc_add_reg(0u, 0u, 19u), enc_ret()};
  SsaBuildOptions o{};
  SsaFunction fn{};
  CHECK(build(g_buf_a, w, 4u, o, &fn));
  const IrInst* add = find_live(fn, OP_ADD, pc_of(2u));
  CHECK(add != nullptr);
  CHECK(is_const(val(fn, add->src1), 7u));
  return true;
}

// 4) x18: clobbered for AAPCS64, preserved for Darwin.
static bool test_x18_platform_register() {
  const uint32_t w[] = {enc_movz(18u, 3u), enc_bl(0x1000), enc_add_reg(0u, 0u, 18u), enc_ret()};
  SsaBuildOptions o{};
  SsaFunction fn{};
  o.darwin_abi = false;
  CHECK(build(g_buf_a, w, 4u, o, &fn));
  const IrInst* add = find_live(fn, OP_ADD, pc_of(2u));
  CHECK(add && is_clobber(val(fn, add->src1), 18u));
  o.darwin_abi = true;
  CHECK(build(g_buf_a, w, 4u, o, &fn));
  add = find_live(fn, OP_ADD, pc_of(2u));
  CHECK(add && is_const(val(fn, add->src1), 3u));
  return true;
}

// Swift: x21 (swifterror) written by the callee, x20 (self) preserved.
static bool test_swift_registers() {
  const uint32_t w[] = {enc_movz(20u, 4u), enc_movz(21u, 6u), enc_bl(0x1000),
                        enc_add_reg(0u, 20u, 21u), enc_ret()};
  SsaBuildOptions o{};
  SsaFunction fn{};
  CHECK(build(g_buf_a, w, 5u, o, &fn));
  // AAPCS64: x20 and x21 are both callee-saved, so 4 + 6 folds to a constant.
  CHECK(find_live(fn, OP_CONST, pc_of(3u)) != nullptr && find_live(fn, OP_CONST, pc_of(3u))->imm == 10u);
  o.is_swift_abi = true;
  const IrInst* add = nullptr;
  CHECK(build(g_buf_a, w, 5u, o, &fn));
  add = find_live(fn, OP_ADD, pc_of(3u));
  CHECK(add && is_const(val(fn, add->src0), 4u));
  CHECK(is_clobber(val(fn, add->src1), 21u));
  return true;
}

// 6) mov x0,#0 ; cmp x0,#0 ; bl ; b.eq +3 ; mov x0,#1 ; ret ; mov x0,#2 ; ret
// The pre-call flags are a known "eq"; after the call NZCV is unknown, so the
// branch must stay conditional on a clobbered flags value.
static bool test_flags_clobbered() {
  const uint32_t w[] = {enc_movz(0u, 0u), enc_cmp_imm(0u, 0u), enc_bl(0x1000), enc_b_cond(0u, 3),
                        enc_movz(0u, 1u), enc_ret(), enc_movz(0u, 2u), enc_ret()};
  SsaBuildOptions o{};
  SsaFunction fn{};
  CHECK(build(g_buf_a, w, 8u, o, &fn));
  bool found = false;
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (fn.terms[b].pc != pc_of(3u)) continue;
    found = true;
    CHECK(fn.terms[b].op == TERM_COND_FLAG);
    const IrInst* f = val(fn, fn.terms[b].val);
    CHECK(f && f->op == OP_CALL_CLOBBER && f->reg_class == REG_CLASS_FLAGS);
  }
  CHECK(found);
  return true;
}

// 7) Determinism: two independent builds give identical instruction arrays.
static bool same_inst(const IrInst& a, const IrInst& b) {
  return a.op == b.op && a.width == b.width && a.subop == b.subop && a.dead == b.dead &&
         a.block == b.block && a.slot == b.slot && a.src0 == b.src0 && a.src1 == b.src1 &&
         a.src2 == b.src2 && a.mem_token == b.mem_token && a.imm == b.imm && a.pc == b.pc &&
         a.phi_off == b.phi_off && a.phi_cnt == b.phi_cnt && a.reg_class == b.reg_class &&
         a.vec_subview == b.vec_subview && a.mem_bytes == b.mem_bytes && a.mem_flags == b.mem_flags;
}

static bool test_determinism() {
  // Calls on both arms of a diamond force PHIs for the clobbered slots.
  const uint32_t w[] = {enc_cmp_imm(0u, 0u), enc_b_cond(0u, 3), enc_bl(0x1000), 0x14000002u /* b -> join */,
                        enc_blr(9u), enc_add_reg(0u, 1u, 2u), enc_ret()};
  SsaBuildOptions o{};
  SsaFunction f1{};
  SsaFunction f2{};
  CHECK(build(g_buf_a, w, 7u, o, &f1));
  CHECK(build(g_buf_b, w, 7u, o, &f2));
  CHECK(f1.num_insts == f2.num_insts && f1.num_phi_args == f2.num_phi_args);
  uint32_t clobbers = 0u;
  for (uint32_t i = 0u; i < f1.num_insts; ++i) {
    CHECK(same_inst(f1.insts[i], f2.insts[i]));
    if (f1.insts[i].op == OP_CALL_CLOBBER) ++clobbers;
  }
  CHECK(clobbers > 0u);
  for (uint32_t i = 0u; i < f1.num_phi_args; ++i) {
    CHECK(f1.phi_args[i].pred_blk == f2.phi_args[i].pred_blk && f1.phi_args[i].val == f2.phi_args[i].val);
  }
  // x1 and x2 at the join are distinct unknown values: the add must not fold.
  const IrInst* add = find_live(f1, OP_ADD, pc_of(5u));
  CHECK(add && add->src0 != add->src1);
  return true;
}

int main() {
  bool ok = true;
  ok = test_gp_caller_saved_clobbered(false) && ok;
  ok = test_gp_caller_saved_clobbered(true) && ok;
  ok = test_simd_clobbers() && ok;
  ok = test_callee_saved_preserved() && ok;
  ok = test_x18_platform_register() && ok;
  ok = test_swift_registers() && ok;
  ok = test_flags_clobbered() && ok;
  ok = test_determinism() && ok;
  if (!ok) {
    std::fprintf(stderr, "[FAIL] test_ir_call_effects_native\n");
    return 1;
  }
  std::printf("[PASS] test_ir_call_effects_native (%u checks)\n", g_checks);
  return 0;
}
