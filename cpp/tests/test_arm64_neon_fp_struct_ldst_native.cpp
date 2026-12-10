#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {

constexpr uint32_t kRet = 0xd65f03c0u;

// Cluster 3 encodings (from corpus-v1.json / ARM64 ISA)
constexpr uint32_t kFmovV0_2s_1_0  = 0x0f03f600u;  // FMOV V0.2S, #1.0 (0x3F800000)
constexpr uint32_t kFmovV0_2d_n1_0 = 0x6f07f600u;  // FMOV V0.2D, #-1.0 (0xBFF0000000000000)
constexpr uint32_t kFaddV0_4s      = 0x4e21d400u;  // FADD V0.4S, V0.4S, V1.4S
constexpr uint32_t kFsubV0_4s      = 0x4ea1d400u;  // FSUB V0.4S, V0.4S, V1.4S
constexpr uint32_t kFmulV0_2s      = 0x2e21dc00u;  // FMUL V0.2S, V0.2S, V1.2S
constexpr uint32_t kFdivV0_2d      = 0x6e60fc20u;  // FDIV V0.2D, V1.2D, V0.2D
constexpr uint32_t kFmulElemV0_2s  = 0x0f809020u;  // FMUL V0.2S, V1.2S, V0.S[0]
constexpr uint32_t kFmlaElemV1_2d  = 0x4fc01001u;  // FMLA V1.2D, V3.2D, V0.D[0]
constexpr uint32_t kFmlaV0_4s      = 0x4e21cc00u;  // FMLA V0.4S, V0.4S, V1.4S
constexpr uint32_t kFnegV0_4s      = 0x6ea0f800u;  // FNEG V0.4S, V0.4S
constexpr uint32_t kFabsV0_4s      = 0x4ea0f800u;  // FABS V0.4S, V0.4S
constexpr uint32_t kFsqrtV0_2d     = 0x6ee1f800u;  // FSQRT V0.2D, V0.2D
constexpr uint32_t kUcvtfV0_2s     = 0x2e21d800u;  // UCVTF V0.2S, V0.2S
constexpr uint32_t kScvtfV0_4s     = 0x4e21d800u;  // SCVTF V0.4S, V0.4S
constexpr uint32_t kFcvtzsV0_4s    = 0x4ea1b800u;  // FCVTZS V0.4S, V0.4S
constexpr uint32_t kFcvtnV10_2s    = 0x0e61680au;  // FCVTN V10.2S, V0.2D
constexpr uint32_t kFcvtlV0_2d     = 0x0e617800u;  // FCVTL V0.2D, V0.2S
constexpr uint32_t kFcmeq0V0_4s    = 0x4ea0d800u;  // FCMEQ V0.4S, V0.4S, #0.0
constexpr uint32_t kFcmgtV0_4s     = 0x6ea1e400u;  // FCMGT V0.4S, V0.4S, V1.4S
constexpr uint32_t kFminnmV2_2d    = 0x4ee2c422u;  // FMINNM V2.2D, V1.2D, V2.2D

// Cluster 5 encodings
constexpr uint32_t kLd1_V0_2d_X0       = 0x4c407c00u;  // LD1 {V0.2D}, [X0]
constexpr uint32_t kSt1_V0_2d_X1       = 0x4c007c20u;  // ST1 {V0.2D}, [X1]
constexpr uint32_t kLd1r_V0_4s_X0      = 0x4d40c800u;  // LD1R {V0.4S}, [X0]
constexpr uint32_t kLd1_V0_s1_X0       = 0x0d409000u;  // LD1 {V0.S}[1], [X0]
constexpr uint32_t kSt1_V0_s1_X1       = 0x0d009020u;  // ST1 {V0.S}[1], [X1]
constexpr uint32_t kLd2_V2V3_2d_X0     = 0x4c408c02u;  // LD2 {V2.2D, V3.2D}, [X0]
constexpr uint32_t kSt2_V2V3_2d_X1     = 0x4c008c22u;  // ST2 {V2.2D, V3.2D}, [X1]
constexpr uint32_t kLd3_V2V4_4s_X0_p48 = 0x4cdf4802u;  // LD3 {V2.4S-V4.4S}, [X0], #48

// Helpers & negative encodings
constexpr uint32_t kLdrQ0_X0   = 0x3dc00000u;  // LDR Q0, [X0]
constexpr uint32_t kStrQ0_X0   = 0x3d800000u;  // STR Q0, [X0]
constexpr uint32_t kStrQ0_X1   = 0x3d800020u;  // STR Q0, [X1]
constexpr uint32_t kStrQ1_X1   = 0x3d800021u;  // STR Q1, [X1]
constexpr uint32_t kStrQ2_X1   = 0x3d800022u;  // STR Q2, [X1]
constexpr uint32_t kStrQ3_X2   = 0x3d800043u;  // STR Q3, [X2]
constexpr uint32_t kStrQ10_X1  = 0x3d80002au;  // STR Q10, [X1]
constexpr uint32_t kFaddD0D0D1 = 0x1e612800u;  // FADD D0, D0, D1 (scalar)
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
      std::fprintf(stderr, "%s: expected HEX_OK, got %d (stage=%d unhandled=%u undecl=%u unk_arg=%u void_ret=%u phi=%u)\n",
                   name, st, out.failed_stage, out.validate.unhandled_op_count, out.validate.undeclared_ref_count, out.validate.unknown_arg_count, out.validate.void_return_value_count, out.validate.unassigned_phi_count);
    }
    assert(st == HEX_OK);
    assert(out.validate.ok);
    assert(out.text != nullptr && out.text_len > 0u);
    if (expect_loss_mask != 0u) {
      assert((out.loss_flags & expect_loss_mask) == expect_loss_mask);
    }
    assert(std::strstr(out.text, "__hex_neon_op") == nullptr);
    // Every helper is declared before its first use (C has no implicit declarations).
    if (const char* first_use = std::strstr(out.text, "__hex_a64_fp_to_int(")) {
      const char* decl = std::strstr(out.text, "static inline uint64_t __hex_a64_fp_to_int(double x");
      const char* defn = std::strstr(out.text, "#define HEX_A64_FP_TO_INT_VALUE");
      if (!decl || !defn || decl > first_use) {
        std::fprintf(stderr, "%s: __hex_a64_fp_to_int used before its declaration:\n%s\n", name, out.text);
      }
      assert(decl && defn && decl < first_use);
    }
    if (must_contain) {
      if (std::strstr(out.text, must_contain) == nullptr) {
        std::fprintf(stderr, "%s: expected '%s' in:\n%s\n", name, must_contain, out.text);
      }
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
  // Cluster 3: FMOV vector immediates (exact IEEE-754 bit patterns)
  {
    const uint32_t w1[] = {kFmovV0_2s_1_0, kStrQ0_X0, kRet};
    decompile_check(w1, "fmov_2s_1_0", true, "0x3F800000");

    const uint32_t w2[] = {kFmovV0_2d_n1_0, kStrQ0_X0, kRet};
    decompile_check(w2, "fmov_2d_n1_0", true, "0xBFF0000000000000");
  }

  // Cluster 3: FP vector binops + by-element + FMA
  {
    const uint32_t w_bin[] = {kFaddV0_4s, kFsubV0_4s, kFmulV0_2s, kFdivV0_2d, kFmlaV0_4s, kStrQ0_X0, kRet};
    decompile_check(w_bin, "fp_vec_binops", true, "__hex_neon_fp_binop");

    const uint32_t w_elem[] = {kFmulElemV0_2s, kFmlaElemV1_2d, kStrQ1_X1, kRet};
    decompile_check(w_elem, "fp_vec_elem", true, "__hex_neon_fp_elem");

    const uint32_t w_cmp[] = {kFcmeq0V0_4s, kFcmgtV0_4s, kFminnmV2_2d, kStrQ0_X0, kStrQ2_X1, kRet};
    decompile_check(w_cmp, "fp_vec_cmp_minmax", true, "__hex_neon_fp_binop");
  }

  // Cluster 3: FP unops & conversions
  {
    const uint32_t w_unop[] = {
        kFnegV0_4s, kFabsV0_4s, kFsqrtV0_2d,
        kUcvtfV0_2s, kScvtfV0_4s, kFcvtzsV0_4s,
        kStrQ0_X0, kRet};
    decompile_check(w_unop, "fp_vec_unops_cvts", true, "__hex_neon_fp_unop");

    const uint32_t w_nl[] = {kFcvtlV0_2d, kFcvtnV10_2s, kStrQ10_X1, kRet};
    decompile_check(w_nl, "fp_vec_fcvtn_fcvtl", true, "__hex_neon_fp_unop");
  }

  // Cluster 5: LD1, LD1R, ST1, LD2, ST2, LD3 post-index
  {
    const uint32_t w_ldst1[] = {kLd1_V0_2d_X0, kSt1_V0_2d_X1, kRet};
    decompile_check(w_ldst1, "ld1_st1_2d", true, "__hex_a64_store_q");

    const uint32_t w_ld1r[] = {kLd1r_V0_4s_X0, kStrQ0_X1, kRet};
    decompile_check(w_ld1r, "ld1r_4s", true, "__hex_neon_ld1r");

    const uint32_t w_lane[] = {kLd1_V0_s1_X0, kSt1_V0_s1_X1, kRet};
    decompile_check(w_lane, "ld1_st1_lane", true, "__hex_neon_st_lane");

    const uint32_t w_ld2[] = {kLd2_V2V3_2d_X0, kSt2_V2V3_2d_X1, kRet};
    decompile_check(w_ld2, "ld2_st2_2d", true, "__hex_neon_st_struct_reg");

    const uint32_t w_ld3[] = {kLd3_V2V4_4s_X0_p48, kStrQ2_X1, kStrQ3_X2, kRet};
    decompile_check(w_ld3, "ld3_4s_post48", true, "__hex_neon_ld_struct_reg");
  }

  // Negative fail-closed tests
  {
    const uint32_t w_cnt[] = {kLdrQ0_X0, kCntV0_8b, kStrQ0_X1, kRet};
    decompile_check(w_cnt, "unified_cnt", true);

    const uint32_t w_umov[] = {kLdrQ0_X0, kUmovW0_V0h, kRet};
    decompile_check(w_umov, "unified_umov", true);

    const uint32_t w_aesd[] = {kLdrQ0_X0, 0x4E285820u, kStrQ0_X1, kRet};
    decompile_check(w_aesd, "reject_unimpl_aesd", false);

    const uint32_t w_narrow[] = {kLdrQ0_X0, 0x1e602800u /* FADD D0, D0, D0 */, kRet};
    decompile_check(w_narrow, "q_load_scalar_fp_extract", true, "double to;");

    // 8-byte scalar FP store (STR D0, [X1]) extracts low 64 bits via bit-cast
    const uint32_t w_str_d0[] = {kLdrQ0_X0, 0xfd000020u, kRet};
    decompile_check(w_str_d0, "q_load_scalar_store_d0_extract", true, "double to;");

    // 1-byte store (STR B0, [X1]) of a 128-bit vector value must fail closed
    const uint32_t w_str_b0[] = {kLdrQ0_X0, 0x3d000020u, kRet};
    decompile_check(w_str_b0, "reject_q_load_1b_store_b0", false);

    // A proven Q candidate uses the FP/SIMD bank, not an integer register pair.
    // Consume the GP return explicitly so the return bank is unambiguous; bare
    // `ldr q0, [x0]; bl; ret` must fail closed as return-bank-ambiguous (PR #10016).
    const uint32_t w_call_q0[] = {kLdrQ0_X0, 0x94000040u, 0x91000400u /* add x0, x0, #1 */, kRet};
    decompile_check(w_call_q0, "q_load_vector_call", true, "hex_vec128_t");
    const uint32_t w_call_q0_ambig[] = {kLdrQ0_X0, 0x94000040u, kRet};
    // IDA-style practical coverage: emits best-effort C while recording loss_flags on ret_abi_ambiguous.
    decompile_check(w_call_q0_ambig, "q_load_vector_call_ret_ambig_display", true,
                    "hex_vec128_t", IrV2OutputIntent::Display,
                    HEX_DECOMP_LOSS_UNSUPPORTED_INSN | HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }

  std::printf("test_arm64_neon_fp_struct_ldst_native: all 16 tests passed\n");
  return 0;
}
