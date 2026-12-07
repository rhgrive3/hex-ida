#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {

constexpr uint32_t kRet = 0xd65f03c0u;
constexpr uint32_t kMoviV0_16b_0x42 = 0x4f02e440u;  // MOVI V0.16B, #0x42
constexpr uint32_t kMoviV0_16b_0x00 = 0x4f00e400u;  // MOVI V0.16B, #0
constexpr uint32_t kMoviV0_16b_0x55 = 0x4f02e6a0u;  // MOVI V0.16B, #0x55
constexpr uint32_t kMoviV0_2s_0x12  = 0x0f000640u;  // MOVI V0.2S, #0x12
constexpr uint32_t kStrQ0_X0        = 0x3d800000u;  // STR Q0, [X0]
constexpr uint32_t kStrQ0_X1        = 0x3d800020u;  // STR Q0, [X1]
constexpr uint32_t kLdrQ0_X0        = 0x3dc00000u;  // LDR Q0, [X0]
constexpr uint32_t kStrD0_X0        = 0xfd000000u;  // STR D0, [X0]
constexpr uint32_t kCbzX1_Plus8     = 0xb4000041u;  // CBZ X1, +8
constexpr uint32_t kCbzX0_Plus8     = 0xb4000040u;  // CBZ X0, +8
constexpr uint32_t kB_Plus8         = 0x14000002u;  // B +8
constexpr uint32_t kBl_0x1000       = 0x97fffc00u;  // BL (relative)
constexpr uint32_t kFaddD0D0D1      = 0x1e612800u;  // FADD D0, D0, D1
constexpr uint32_t kFaddV0_4s       = 0x4e21d400u;  // FADD V0.4S, V0.4S, V1.4S
constexpr uint32_t kFmovD8D0        = 0x1e604008u;  // FMOV D8, D0
constexpr uint32_t kFmulD0D0D8      = 0x1e680800u;  // FMUL D0, D0, D8
constexpr uint32_t kLdrQ8_X0        = 0x3dc00008u;  // LDR Q8, [X0]
constexpr uint32_t kStrQ8_X1        = 0x3d800028u;  // STR Q8, [X1]

uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];

bool resolve_void_noargs_proto(void*, uint64_t, uint32_t, hex::abi::CallPrototype* out) {
  if (!out) return false;
  *out = hex::abi::CallPrototype{};
  out->has_return = true;
  out->ret.is_void = true;
  out->has_args = true;
  out->arg_count = 0u;
  return true;
}

template <size_t N>
void decompile_check(const uint32_t (&words)[N], const char* name, bool expect_ok,
                     const char* must_contain = nullptr,
                     const char* must_not_contain = nullptr,
                     const SsaCallProtoLookup* protos = nullptr) {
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
  in.protos = protos;

  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out);
  if (expect_ok) {
    if (st != HEX_OK) {
      std::fprintf(stderr, "%s: expected HEX_OK, got %d (stage=%d unhandled=%u unknown_arg=%u)\n",
                   name, st, out.failed_stage, out.validate.unhandled_op_count,
                   out.validate.unknown_arg_count);
    }
    assert(st == HEX_OK);
    assert(out.text != nullptr && out.text_len > 0u);
    if (must_contain) {
      if (std::strstr(out.text, must_contain) == nullptr) {
        std::fprintf(stderr, "%s: expected '%s' in:\n%s\n", name, must_contain, out.text);
      }
      assert(std::strstr(out.text, must_contain) != nullptr);
    }
    if (must_not_contain) {
      if (std::strstr(out.text, must_not_contain) != nullptr) {
        std::fprintf(stderr, "%s: unexpected '%s' in:\n%s\n", name, must_not_contain, out.text);
      }
      assert(std::strstr(out.text, must_not_contain) == nullptr);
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
  // Architectural upper-bit clearing after scalar SIMD loads.
  {
    const uint32_t words[] = {0xfd400000u, kStrQ0_X1, kRet}; // LDR D0, [X0]
    decompile_check(words, "ldr_d_str_q_zero_extend", true, "__hex_a64_store_q");
  }
  {
    const uint32_t words[] = {0xbd400000u, kStrQ0_X1, kRet}; // LDR S0, [X0]
    decompile_check(words, "ldr_s_str_q_zero_extend", true, "__hex_a64_store_q");
  }
  // 1. Positive: 128-bit MOVI -> __hex_a64_store_q with exact bit pattern.
  {
    const uint32_t words[] = {kMoviV0_16b_0x42, kStrQ0_X0, kRet};
    decompile_check(words, "movi_16b_store_q", true, "__hex_a64_store_q", "__hex_neon_op");
    decompile_check(words, "movi_16b_bits", true, "0x4242424242424242");
  }

  // 2. Positive: 64-bit MOVI -> 8-byte store uses integer bits, not *(double*).
  {
    const uint32_t words[] = {kMoviV0_2s_0x12, kStrD0_X0, kRet};
    decompile_check(words, "movi_2s_store_d", true, "0x1200000012", "double");
  }

  // 3. Positive: 128-bit MOVI across OP_PHI -> __hex_a64_store_q.
  {
    const uint32_t words[] = {
        kCbzX1_Plus8,
        kMoviV0_16b_0x00,
        kB_Plus8,
        kMoviV0_16b_0x55,
        kStrQ0_X0,
        kRet,
    };
    decompile_check(words, "movi_phi_store_q", true, "unsigned __int128", "__hex_neon_op");
  }

  // 4. Positive: 128-bit VEC OP_PARAM -> __hex_a64_store_q.
  {
    const uint32_t words[] = {kStrQ0_X0, kRet};
    decompile_check(words, "q_param_store", true, "unsigned __int128", nullptr);
  }

  // SMOV is a bit extraction followed by sign extension, not an FP conversion.
  {
    const uint32_t words[] = {kLdrQ0_X0, 0x4e042c00u, kRet}; // SMOV X0, V0.S[0]
    decompile_check(words, "smov_q_load", true, "__hex_a64_neon_lane_get");
  }
  {
    const uint32_t words[] = {0x4e142c00u, kRet}; // SMOV X0, V0.S[2]
    decompile_check(words, "smov_high_q_param", true, "hex_vec128_t");
  }

  // 5. Positive: 128-bit Q load -> Q store.
  {
    const uint32_t words[] = {kLdrQ0_X0, kStrQ0_X1, kRet};
    decompile_check(words, "q_load_store", true, "__hex_a64_load_q", nullptr);
  }

  // 6. Positive: v8 CLOBBER_KEEP_LO64 across conditional BL used only as 64-bit D8.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        kFmovD8D0,
        kCbzX0_Plus8,
        kBl_0x1000,
        kFmulD0D0D8,
        kRet,
    };
    decompile_check(words, "v8_keep_lo64_phi", true, nullptr, nullptr, &protos);
  }

  // 7. Negative (fail-closed): unlowered NEON arithmetic on Q-load must reject.
  {
    const uint32_t words[] = {kLdrQ0_X0, 0x4E285800u, kStrQ0_X1, kRet};
    decompile_check(words, "reject_unlowered_aesd", false);
  }

  // 8. Negative (fail-closed): 16B Q-load narrowed to scalar D0 FP op must reject.
  {
    const uint32_t words[] = {kLdrQ0_X0, kFaddD0D0D1, kRet};
    decompile_check(words, "q_load_scalar_fp_extract", true);
  }

  // 9. Negative (fail-closed): v8 CLOBBER_KEEP_LO64 used by 128-bit STR Q8 must reject.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        kLdrQ8_X0,
        kBl_0x1000,
        kStrQ8_X1,
        kRet,
    };
    decompile_check(words, "reject_v8_keep_lo64_128bit_use", false, nullptr, nullptr, &protos);
  }

  // 10. Positive: v8 CLOBBER_KEEP_LO64 used by 64-bit NEON (dup v8.2s; bl; fsub v0.2s, v0.2s, v8.2s).
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0x0E040408u,  // dup v8.2s, v0.s[0]
        kBl_0x1000,   // bl
        0xFD400260u,  // ldr d0, [x19]
        0x0EA8D400u,  // fsub v0.2s, v0.2s, v8.2s
        0xFD000260u,  // str d0, [x19]
        kRet,
    };
    decompile_check(words, "v8_keep_lo64_neon_64bit_fsub", true, "__hex_neon_fp_binop", nullptr, &protos);
  }

  // 11. Positive: v8 CLOBBER_KEEP_LO64 used by scalar FMAXNM D0, D0, D8.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        kFmovD8D0,
        kBl_0x1000,
        0xFD400260u,  // ldr d0, [x19]
        0x1E686800u,  // fmaxnm d0, d0, d8
        0xFD000260u,  // str d0, [x19]
        kRet,
    };
    decompile_check(words, "v8_keep_lo64_fmaxnm", true, nullptr, nullptr, &protos);
  }

  // 12. Positive: v8 CLOBBER_KEEP_LO64 used by 128-bit FMUL V0.4S, V1.4S, V8.S[0] (low 64b lane).
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0xAA0103F4u,  // mov x20, x1
        kFmovD8D0,
        kBl_0x1000,
        0x3DC00281u,  // ldr q1, [x20]
        0x4F889020u,  // fmul v0.4s, v1.4s, v8.s[0]
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(words, "v8_keep_lo64_fp_elem_lo_lane", true, "__hex_neon_fp_elem", nullptr, &protos);
  }

  // 13. Negative (fail-closed): v8 CLOBBER_KEEP_LO64 used by FMUL V0.4S, V1.4S, V8.S[2] (high 64b lane).
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0xAA0103F4u,  // mov x20, x1
        kLdrQ8_X0,
        kBl_0x1000,
        0x3DC00281u,  // ldr q1, [x20]
        0x4F889820u,  // fmul v0.4s, v1.4s, v8.s[2]
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(words, "reject_v8_keep_lo64_fp_elem_hi_lane", false, nullptr, nullptr, &protos);
  }

  // 14. Negative (fail-closed): v8 CLOBBER_KEEP_LO64 used by 128-bit FSUB V0.4S, V0.4S, V8.4S.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0xAA0103F4u,  // mov x20, x1
        kLdrQ8_X0,
        kBl_0x1000,
        0x3DC00280u,  // ldr q0, [x20]
        0x4EA8D400u,  // fsub v0.4s, v0.4s, v8.4s
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(words, "reject_v8_keep_lo64_neon_128bit_fsub", false, nullptr, nullptr, &protos);
  }

  // 14b. Negative (fail-closed): v8 CLOBBER_KEEP_LO64 used by FCVTN V0.2S, V8.2D
  //      (64-bit output, but 128-bit input!).
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0x0E040428u,  // dup v8.2s, v1.s[0]
        kBl_0x1000,   // bl
        0x0E616900u,  // fcvtn v0.2s, v8.2d
        0xFD000260u,  // str d0, [x19]
        kRet,
    };
    decompile_check(words, "reject_v8_keep_lo64_neon_fcvtn_128bit_in", false, nullptr, nullptr, &protos);
  }

  // 15. Positive: 64-bit NEON result (FMUL V0.2S) passed as unprototyped call arg.
  {
    const uint32_t words[] = {
        0xFD400021u,  // ldr d1, [x1]
        0x0F809020u,  // fmul v0.2s, v1.2s, v0.s[0]
        kStrD0_X0,    // str d0, [x0]
        kBl_0x1000,   // bl unproto
        kRet,
    };
    decompile_check(words, "narrow_neon_64bit_unproto_call_arg", true, "__hex_neon_fp_elem");
  }

  // 16. Positive: mixed zero-extending scalar LDR D0 + 128-bit MOVI across OP_PHI -> STR Q0.
  {
    const uint32_t words[] = {
        0xB4000062u,  // cbz x2, +12 -> scalar load (x1 is the store address)
        kMoviV0_16b_0x55,
        kB_Plus8,
        0xFD400000u,  // ldr d0, [x0]
        kStrQ0_X1,    // str q0, [x1]
        kRet,
    };
    decompile_check(words, "mixed_scalar_d_and_movi_q_phi", true, "__hex_a64_store_q");
  }

  // Cross-width FMOV S0,S1 reads the low 32 bits of loaded D1.
  {
    const uint32_t words[] = {
        0xFD400001u,  // ldr d1, [x0]
        0xB4000062u,  // cbz x2, +12
        kMoviV0_16b_0x55,
        kB_Plus8,
        0x1E204020u,  // fmov s0, s1
        kStrQ0_X1,
        kRet,
    };
    decompile_check(words, "mixed_cross_width_fmov_q_phi", true, "__hex_a64_store_q");
  }

  // 17. Positive: unprototyped HFA {float, float} return from BLR X8 in void function.
  {
    const uint32_t words[] = {
        0xAA0103F3u,  // mov x19, x1
        0x1E204048u,  // fmov s8, s2
        0x1E204069u,  // fmov s9, s3
        0xD63F0100u,  // blr x8
        0x1E202100u,  // fcmp s8, s0
        0x1E210520u,  // fccmp s9, s1, #0, eq
        0x54000061u,  // b.ne +12
        0x52800028u,  // mov w8, #1
        0x39000268u,  // strb w8, [x19]
        kRet,
    };
    decompile_check(words, "unproto_hfa_f32_2_ret_void_fn", true, "hex_ret_f32x2_t");
    decompile_check(words, "unproto_hfa_f32_2_ret_void_sig", true, "void unproto_hfa_f32_2_ret_void_sig(");
  }

  std::printf("test_arm64_vec128_neon_movi_native: all tests passed\n");
  return 0;
}
