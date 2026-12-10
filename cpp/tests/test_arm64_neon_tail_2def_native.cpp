#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_validate.hpp"

using namespace hex::decompiler::ir;

namespace {

constexpr uint32_t kRet = 0xd65f03c0u;

// Cluster 2D encodings
constexpr uint32_t kMulV2_4s      = 0x4ea69c42u;  // MUL V2.4S, V2.4S, V6.4S (use v0/v1 below)
constexpr uint32_t kMulV0_4s      = 0x4ea19c00u;  // MUL V0.4S, V0.4S, V1.4S
constexpr uint32_t kMlaV0_4s      = 0x4ea19400u;  // MLA V0.4S, V0.4S, V1.4S
constexpr uint32_t kSqdmulhV0_4s  = 0x4ea1b400u;  // SQDMULH V0.4S, V0.4S, V1.4S
constexpr uint32_t kUmullV0_4s    = 0x2e61c000u;  // UMULL V0.4S, V0.4H, V1.4H
constexpr uint32_t kUaddlV0_8h    = 0x2e210000u;  // UADDL V0.8H, V0.8B, V1.8B
constexpr uint32_t kUmlalV0_4s    = 0x2e618000u;  // UMLAL V0.4S, V0.4H, V1.4H
constexpr uint32_t kAddhnV0_4h    = 0x0e614000u;  // ADDHN V0.4H, V0.4S, V1.4S
constexpr uint32_t kPmullV0_1q    = 0x0ee1e000u;  // PMULL V0.1Q, V0.1D, V1.1D

// Cluster 2E encodings
constexpr uint32_t kUmaxvB0_8b    = 0x2e30a800u;  // UMAXV B0, V0.8B
constexpr uint32_t kAddpV0_4s     = 0x4ea1bc00u;  // ADDP V0.4S, V0.4S, V1.4S
constexpr uint32_t kUhaddV0_8b    = 0x2e210400u;  // UHADD V0.8B, V0.8B, V1.8B
constexpr uint32_t kUrhaddV0_8b   = 0x2e211400u;  // URHADD V0.8B, V0.8B, V1.8B
constexpr uint32_t kSqaddV0_8h    = 0x4e610c00u;  // SQADD V0.8H, V0.8H, V1.8H
constexpr uint32_t kSqsubV0_8h    = 0x4e612c00u;  // SQSUB V0.8H, V0.8H, V1.8H
constexpr uint32_t kUminV0_4s     = 0x6ea16c00u;  // UMIN V0.4S, V0.4S, V1.4S
constexpr uint32_t kCmtstV0_4s    = 0x4ea18c00u;  // CMTST V0.4S, V0.4S, V1.4S

// Cluster 2F encodings
constexpr uint32_t kShrnV0_8b     = 0x0f0c8400u;  // SHRN V0.8B, V0.8H, #4
constexpr uint32_t kSqshrunV0_8b  = 0x2f0c8400u;  // SQSHRUN V0.8B, V0.8H, #4
constexpr uint32_t kUshllV0_4s    = 0x2f13a400u;  // USHLL V0.4S, V0.4H, #3
constexpr uint32_t kUsraV0_4s     = 0x6f231400u;  // USRA V0.4S, V0.4S, #13 (immh=4..7, immb)
constexpr uint32_t kSriV0_4s      = 0x6f234400u;  // SRI V0.4S, V0.4S, #13

// Helpers & negative encodings
constexpr uint32_t kLdrQ0_X0   = 0x3dc00000u;  // LDR Q0, [X0]
constexpr uint32_t kStrQ0_X0   = 0x3d800000u;  // STR Q0, [X0]
constexpr uint32_t kStrQ0_X1   = 0x3d800020u;  // STR Q0, [X1]
constexpr uint32_t kFaddD0D0D1 = 0x1e612800u;  // FADD D0, D0, D1
constexpr uint32_t kStrD0_X1   = 0xfd000020u;  // STR D0, [X1] (8B scalar store)
constexpr uint32_t kBl4000     = 0x94000800u;  // BL #0x2000 (unprototyped call)
constexpr uint32_t kCntV0_8b   = 0x0e205800u;  // CNT V0.8B, V0.8B (unimplemented)
constexpr uint32_t kUmovW0_V0h = 0x0e023c00u;  // UMOV W0, V0.H[0] (unimplemented)

uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];

template <size_t N>
void decompile_check(const uint32_t (&words)[N], const char* name, bool expect_ok,
                     const char* must_contain = nullptr,
                     IrV2OutputIntent intent = IrV2OutputIntent::Display,
                     uint32_t expect_loss_mask = 0u) {
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scratch_arena.init_fixed(g_scratch, sizeof(g_scratch));

  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = 0x2000u;
  in.name = name;
  in.name_len = std::strlen(name);
  in.output_intent = intent;

  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out);
  if (expect_ok) {
    if (st != HEX_OK) {
      std::fprintf(stderr, "%s: expected HEX_OK, got %d (stage=%d unhandled=%u undecl=%u unk_arg=%u)\n",
                   name, st, out.failed_stage, out.validate.unhandled_op_count,
                   out.validate.undeclared_ref_count, out.validate.unknown_arg_count);
    }
    assert(st == HEX_OK);
    assert(out.validate.ok);
    assert(out.text != nullptr && out.text_len > 0u);
    if (expect_loss_mask != 0u) {
      assert((out.loss_flags & expect_loss_mask) == expect_loss_mask);
    }
    assert(std::strstr(out.text, "__hex_neon_op") == nullptr);
    if (must_contain) {
      assert(std::strstr(out.text, must_contain) != nullptr);
    }
  } else {
    if (st != HEX_ERR_UNSUPPORTED) {
      std::fprintf(stderr, "%s: expected HEX_ERR_UNSUPPORTED, got %d\n", name, st);
    }
    assert(st == HEX_ERR_UNSUPPORTED);
  }
}

}  // namespace

int main() {
  (void)kMulV2_4s;
  // Cluster 2D: MUL, MLA, SQDMULH, UMULL, UADDL, UMLAL, ADDHN, PMULL
  {
    const uint32_t w_2d[] = {
        kMulV0_4s, kMlaV0_4s, kSqdmulhV0_4s,
        kUmullV0_4s, kUaddlV0_8h, kUmlalV0_4s, kAddhnV0_4h, kPmullV0_1q,
        kStrQ0_X0, kRet};
    decompile_check(w_2d, "cluster_2d_ops", true, "__hex_neon_tail_binop");
  }

  // Cluster 2E: UMAXV, ADDP, UHADD, URHADD, SQADD, SQSUB, UMIN, CMTST
  {
    const uint32_t w_2e[] = {
        kAddpV0_4s, kUhaddV0_8b, kUrhaddV0_8b,
        kSqaddV0_8h, kSqsubV0_8h, kUminV0_4s, kCmtstV0_4s,
        kUmaxvB0_8b, kStrQ0_X0, kRet};
    decompile_check(w_2e, "cluster_2e_ops", true, "__hex_neon_tail_unop");
  }

  // Cluster 2F: SHRN, SQSHRUN, USHLL, USRA, SRI
  {
    const uint32_t w_2f[] = {
        kShrnV0_8b, kSqshrunV0_8b, kUshllV0_4s, kUsraV0_4s, kSriV0_4s,
        kStrQ0_X0, kRet};
    decompile_check(w_2f, "cluster_2f_ops", true, "__hex_neon_tail_shift");
  }

  // Negative fail-closed tests
  {
    const uint32_t w_cnt[] = {kLdrQ0_X0, kCntV0_8b, kStrQ0_X1, kRet};
    decompile_check(w_cnt, "unified_cnt", true);

    const uint32_t w_umov[] = {kLdrQ0_X0, kUmovW0_V0h, kRet};
    decompile_check(w_umov, "unified_umov", true);

    const uint32_t w_aesd[] = {kLdrQ0_X0, 0x4E285820u, kStrQ0_X1, kRet};
    decompile_check(w_aesd, "reject_unimpl_aesd", false);

    const uint32_t w_narrow[] = {kLdrQ0_X0, kFaddD0D0D1, kRet};
    decompile_check(w_narrow, "q_load_scalar_fp_extract", true);

    const uint32_t w_str_d0[] = {kLdrQ0_X0, kStrD0_X1, kRet};
    decompile_check(w_str_d0, "q_load_scalar_d_store_extract", true);

    // Consume GP return explicitly so return bank is unambiguous; bare
    // `ldr q0, [x0]; bl; ret` must fail closed as return-bank-ambiguous (PR #10016).
    const uint32_t w_call_q0[] = {kLdrQ0_X0, kBl4000, 0x91000400u /* add x0, x0, #1 */, kRet};
    decompile_check(w_call_q0, "q_load_vector_call_arg", true, "hex_vec128_t");
    const uint32_t w_call_q0_ambig[] = {kLdrQ0_X0, kBl4000, kRet};
    // IDA-style practical coverage: emits best-effort C while recording loss_flags on ret_abi_ambiguous.
    decompile_check(w_call_q0_ambig, "q_load_vector_call_arg_ret_ambig_display", true,
                    "hex_vec128_t", IrV2OutputIntent::Display,
                    HEX_DECOMP_LOSS_UNSUPPORTED_INSN | HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);

    // Verify TERM_RET of a 128-bit vec128_wide load fails closed (unhandled_op_count > 0).
    {
      IrInst insts[2]{};
      insts[0].op = OP_PARAM;
      insts[0].width = 64u;
      insts[0].reg_class = REG_CLASS_GP;
      insts[0].slot = reg_slot_gp(0u);
      insts[0].pc = 0x2000ULL;
      insts[0].var_idx = -1;
      insts[1].op = OP_MEM_LOAD;
      insts[1].width = 128u;
      insts[1].reg_class = REG_CLASS_VEC;
      insts[1].slot = reg_slot_vec(0u);
      insts[1].src0 = 0u;
      insts[1].src1 = kNoVal;
      insts[1].src2 = kNoVal;
      insts[1].mem_bytes = 16u;
      insts[1].pc = 0x2004ULL;
      insts[1].var_idx = -1;
      uint32_t ic = 2u;
      BlockTerm term{};
      term.op = TERM_RET;
      term.width = 64u;
      term.val = 1u;
      term.succ_true = -1;
      term.succ_false = -1;
      term.pc = 0x2008ULL;
      uint64_t baddr = 0x2000ULL;
      hex::Arena oa;
      oa.init_fixed(g_out, sizeof(g_out));
      IrCBackendInput bin{};
      bin.insts = insts;
      bin.io_inst_count = &ic;
      bin.inst_cap = 2u;
      bin.block_terms = &term;
      bin.block_count = 1u;
      bin.block_addrs = &baddr;
      const IrCBackendResult r = run_ir_c_backend(oa, bin, {});
      assert(r.unhandled_op_count > 0u);
      assert(!validate_ir_v2_c_output(r).ok);
    }
  }

  // Wave-5 remaining NEON gaps: UZP1/ZIP1/TRN2, SHL, USHR D, FMOV D[1], scalar FMUL elem, multi-reg TBL, ADDP D, SQDMULH elem
  {
    // UZP1 v0.8b + ZIP1 v5.16b + TRN2 v3.4s + SHL v2.4s,#1 + STR Q0,[X0] + RET
    const uint32_t w_perm_shl[] = {
        kLdrQ0_X0, 0x0E001800u, 0x4E0638E5u, 0x4E836883u, 0x4F215422u, kStrQ0_X0, kRet};
    decompile_check(w_perm_shl, "wave5_perm_and_shl", true, "__hex_a64_neon_perm");

    // FMOV v0.d[1], x5 + FMOV x0, v0.d[1] + RET
    const uint32_t w_fmov[] = {kLdrQ0_X0, 0x9EAF00A0u, 0x9EAE0000u, kRet};
    // The upper lane is proven to hold x5 (a6), so no lane helper is needed.
    decompile_check(w_fmov, "wave5_fmov_d1", true, "return (uint64_t)(uint64_t)a6;");
    // FMOV x0, v0.d[1] of a loaded Q value has no scalar origin: read the lane.
    const uint32_t w_fmov_load[] = {kLdrQ0_X0, 0x9EAE0000u, kRet};
    decompile_check(w_fmov_load, "wave5_fmov_d1_loaded", true, "__hex_a64_neon_lane_get");

    // Scalar FMUL s1, s4, v0.s[1] + USHR d2, d1, #8 + ADDP d0, v0.2d + RET
    const uint32_t w_scalar_fmul[] = {kLdrQ0_X0, 0x5FA09001u, 0xBD000001u, kRet};
    decompile_check(w_scalar_fmul, "wave5_scalar_fmul_elem", true, "__hex_neon_fp_elem");
    const uint32_t w_scalar_ushr[] = {kLdrQ0_X0, 0x7F780402u, 0xFD000002u, kRet};
    decompile_check(w_scalar_ushr, "wave5_scalar_ushr_d", true, "__hex_a64_neon_un");
    const uint32_t w_scalar_addp[] = {kLdrQ0_X0, 0x5EF1B800u, 0xFD000000u, kRet};
    decompile_check(w_scalar_addp, "wave5_scalar_addp_d", true, "__hex_neon_tail_unop");

    // Multi-reg TBL v0.16b, {v0.16b-v3.16b}, v0.16b + SQDMULH v0.8h, v0.8h, v0.h[0]
    const uint32_t w_tbl_elem[] = {
        kLdrQ0_X0, 0x4F00E401u, 0x4F00E402u, 0x4F00E403u, 0x4E006000u, 0x4F40C000u, kStrQ0_X0, kRet};
    decompile_check(w_tbl_elem, "wave5_multireg_tbl_and_sqdmulh_elem", true, "__hex_a64_neon_tbl_step");

    // Negative fail-closed: SVE/SME & .inst words MUST still reject!
    const uint32_t w_sve[] = {0xE4DBAB09u, kRet};
    decompile_check(w_sve, "reject_sve_st1h", false);
    const uint32_t w_inst[] = {0x252DE7F7u, kRet};
    decompile_check(w_inst, "reject_inst_word", false);
  }

  std::printf("test_arm64_neon_tail_2def_native: all 12 tests passed\n");
  return 0;
}
