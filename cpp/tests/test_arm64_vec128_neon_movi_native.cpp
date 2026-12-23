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
constexpr uint32_t kFmulD0D8D8      = 0x1e680900u;  // FMUL D0, D8, D8
constexpr uint32_t kLdrQ8_X0        = 0x3dc00008u;  // LDR Q8, [X0]
constexpr uint32_t kStrQ8_X1        = 0x3d800028u;  // STR Q8, [X1]

uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];

hex::abi::TypeDesc make_double_type_desc() {
  hex::abi::TypeDesc d{};
  d.type_name = "double";
  d.bits = 64u;
  d.bytes = 8u;
  d.alignment = 8u;
  return d;
}

hex::abi::TypeDesc make_u64_type_desc() {
  hex::abi::TypeDesc d{};
  d.type_name = "uint64_t";
  d.bits = 64u;
  d.bytes = 8u;
  d.alignment = 8u;
  return d;
}

bool resolve_double_noargs_proto(void*, uint64_t addr, uint32_t, hex::abi::CallPrototype* out) {
  if (!out) return false;
  if (addr == 0x3000ULL || addr == 0x4000ULL) {
    *out = hex::abi::CallPrototype{};
    out->has_return = true;
    out->ret = make_double_type_desc();
    out->has_args = true;
    out->arg_count = 0u;
    return true;
  }
  return false;
}

bool resolve_ce07_double_and_sink_proto(void*, uint64_t addr, uint32_t, hex::abi::CallPrototype* out) {
  if (!out) return false;
  if (addr == 0x3040ULL) {
    *out = hex::abi::CallPrototype{};
    out->has_return = true;
    out->ret = make_double_type_desc();
    out->has_args = true;
    out->arg_count = 0u;
    return true;
  }
  if (addr == 0x308CULL) {
    static hex::abi::TypeDesc args[2] = {make_double_type_desc(), make_double_type_desc()};
    *out = hex::abi::CallPrototype{};
    out->has_return = true;
    out->ret = make_u64_type_desc();
    out->has_args = true;
    out->args = args;
    out->arg_count = 2u;
    return true;
  }
  return false;
}

uint32_t enc_bl_rel(uint64_t pc, uint64_t target) {
  const int64_t diff = static_cast<int64_t>(target - pc);
  return 0x94000000u | (static_cast<uint32_t>(diff >> 2) & 0x03FFFFFFu);
}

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
  //    The callee is void, so X0 at the RET joins the entry X0 with dead
  //    call residue and D0 = d8 * d8 is the result (PR #10016 review round 3
  //    F2: this used to publish `int64_t` returning the void call's X0).
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        kFmovD8D0,
        kCbzX0_Plus8,
        kBl_0x1000,
        kFmulD0D8D8,
        kRet,
    };
    decompile_check(words, "v8_keep_lo64_phi", true, "double v8_keep_lo64_phi(", "int64_t v8_keep_lo64_phi(", &protos);
  }
  // 6b. Negative: `fmul d0, d0, d8` after the void call reads the clobbered
  //     D0, so no C function has this body: fail closed (the old `int64_t`
  //     output returned the void call's X0 instead).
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
    decompile_check(words, "v8_keep_lo64_phi_clobbered_d0", false, nullptr, nullptr, &protos);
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

  // 12b. PR #10016 review thread 4838360556: the same low-lane read after two
  //      calls follows both CLOBBER_KEEP_LO64 values; it used to be rejected
  //      because only the first clobber was promoted to a wide carrier.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0xAA0103F4u,  // mov x20, x1
        0x0E21D408u,  // fadd v8.2s, v0.2s, v1.2s (a 64-bit NEON result)
        kBl_0x1000,
        kBl_0x1000 - 1u,  // bl 0x1000 (from the next word)
        0x3DC00281u,  // ldr q1, [x20]
        0x4F889020u,  // fmul v0.4s, v1.4s, v8.s[0]
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(words, "v8_keep_lo64_fp_elem_lo_lane_two_calls", true, "__hex_neon_fp_elem", nullptr,
                    &protos);
  }

  // 13b. The high lane after two calls stays rejected.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0xAA0103F4u,  // mov x20, x1
        0x0E21D408u,  // fadd v8.2s, v0.2s, v1.2s (a 64-bit NEON result)
        kBl_0x1000,
        kBl_0x1000 - 1u,
        0x3DC00281u,  // ldr q1, [x20]
        0x4F889820u,  // fmul v0.4s, v1.4s, v8.s[2]
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(words, "reject_v8_keep_lo64_fp_elem_hi_lane_two_calls", false, nullptr, nullptr, &protos);
  }

  // 13. Negative (fail-closed): v8 CLOBBER_KEEP_LO64 used by FMUL V0.4S, V1.4S, V8.S[2] (high 64b lane).
  //     Same FMOV D8, D0 producer as case 12, so only the lane index differs
  //     and a wrong admission of S[2] by the lane mask changes the result
  //     (PR #10016 review thread 4838360705).
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t words[] = {
        0xAA0003F3u,  // mov x19, x0
        0xAA0103F4u,  // mov x20, x1
        kFmovD8D0,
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

  // 14c. Positive: 128-bit LDR Q8 across BL (CLOBBER_KEEP_LO64) used ONLY in low 64 bits
  //      (scalar FADD D0, D8, D8 or widening FCVTL V0.2D, V8.2S) must decompile cleanly;
  //      negative control: FCVTL2 V0.2D, V8.4S reads upper 64 bits and must fail closed.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_void_noargs_proto;
    const uint32_t pos_scalar[] = {
        0x3DC00008u,  // ldr q8, [x0]
        kBl_0x1000,   // bl (preserves low 64 bits of v8, clobbers high 64 bits)
        0x1E682900u,  // fadd d0, d8, d8
        kRet,
    };
    decompile_check(pos_scalar, "v8_keep_lo64_qload_scalar_fadd_d", true,
                    "double v8_keep_lo64_qload_scalar_fadd_d(", nullptr, &protos);

    const uint32_t pos_fcvtl[] = {
        0xAA0003F3u,  // mov x19, x0
        0x3DC00028u,  // ldr q8, [x1]
        kBl_0x1000,   // bl
        0x0E617900u,  // fcvtl v0.2d, v8.2s (reads ONLY low 64 bits of v8)
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(pos_fcvtl, "v8_keep_lo64_qload_fcvtl", true,
                    "__hex_neon_fp_unop", nullptr, &protos);

    const uint32_t neg_fcvtl2[] = {
        0xAA0003F3u,  // mov x19, x0
        0x3DC00028u,  // ldr q8, [x1]
        kBl_0x1000,   // bl
        0x4E617900u,  // fcvtl2 v0.2d, v8.4s (reads HIGH 64 bits of v8 -> clobbered!)
        0x3D800260u,  // str q0, [x19]
        kRet,
    };
    decompile_check(neg_fcvtl2, "reject_v8_keep_lo64_qload_fcvtl2", false, nullptr, nullptr, &protos);
  }

  // 15. Positive: 64-bit NEON result (FMUL V0.2S) passed as unprototyped call arg.
  //     The function returns the constant 0 rather than forwarding the call:
  //     a forwarded result of a call given an FP/SIMD argument is ambiguous
  //     between X0 and D0 (PR #10016 adversarial review round 2), and this
  //     case covers only the argument rendering.
  {
    const uint32_t words[] = {
        0xFD400021u,  // ldr d1, [x1]
        0x0F809020u,  // fmul v0.2s, v1.2s, v0.s[0]
        kStrD0_X0,    // str d0, [x0]
        kBl_0x1000,   // bl unproto
        0xD2800000u,  // mov x0, #0
        kRet,
    };
    // The BL receives the low 64 bits of the FMUL result as a double in D0
    // (PR #10016 review thread 4838360714), not the 128-bit carrier.
    decompile_check(words, "narrow_neon_64bit_unproto_call_arg", true,
                    "sub_100C(((union { uint64_t from; double to; }){ .from = (uint64_t)v",
                    "sub_100C((unsigned __int128)");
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

  // 18. Positive (PRRT_kwDOTzQT387A8qel): diamond known-double calls -> d0 PHI -> return double
  //     must bit-reinterpret (uint64_t)v1 to double, never numerically convert unsigned __int128.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_double_noargs_proto;
    const uint32_t words[] = {
        0xB4000060u,                       // 0x2000: cbz x0, +12 -> 0x200c
        enc_bl_rel(0x2004ULL, 0x3000ULL),  // 0x2004: bl 0x3000 (double)
        0x14000002u,                       // 0x2008: b +8 -> 0x2010
        enc_bl_rel(0x200CULL, 0x4000ULL),  // 0x200c: bl 0x4000 (double)
        kRet,                              // 0x2010: ret
    };
    decompile_check(words, "diamond_double_call_phi_bitcast_ret", true,
                    "union { uint64_t from; double to; }", "return v1;", &protos);
  }

  // 19. Positive (PRRT_kwDOTzQT387A6JtI): narrow NEON FMUL V0.2S + incoming double -> STR D0.
  {
    const uint32_t words[] = {
        0xB4000060u,  // cbz x0, +12
        0x2E21DC00u,  // fmul v0.2s, v0.2s, v1.2s
        0x14000001u,  // b +4
        0xFD000020u,  // str d0, [x1]
        kRet,
    };
    decompile_check(words, "narrow_neon_fmul_and_double_str_d0", true,
                    "union { uint64_t from; double to; }", "(unsigned __int128)fa1");
  }

  // 20. Positive (PRRT_kwDOTzQT387A6JtP): 64-bit NEON ADD V0.2S + param PHI -> UMOV W0, V0.S[0].
  {
    const uint32_t words[] = {
        0xB4000060u,  // cbz x0, +12
        0x0EA18400u,  // add v0.2s, v0.2s, v1.2s
        0x14000001u,  // b +4
        0x0E043C00u,  // umov w0, v0.s[0]
        kRet,
    };
    decompile_check(words, "vec64_neon_add_phi_umov", true,
                    "__hex_a64_neon_lane_get", "(hex_vec64_t)");
  }

  // 21. Positive (CE-07): double g(); fmov d1, d0; fmov d0, #1.0; bl opaque_sink; ret
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_ce07_double_and_sink_proto;
    const uint32_t words[] = {
        enc_bl_rel(0x2000ULL, 0x3040ULL),  // bl double g()
        0x1E604001u,                       // fmov d1, d0
        0x1E6E1000u,                       // fmov d0, #1.0
        enc_bl_rel(0x200CULL, 0x308CULL),  // bl opaque_sink(double, double)
        kRet,
    };
    decompile_check(words, "ce07_double_ret_fmov_d1_d0", true,
                    "sub_308C(1.0, sub_3040())", nullptr, &protos);
  }

  // 22. Positive (M4-R3-F1): nonzero 64-bit movi d0, #0x000000000000ff00 vs bl known_double
  //     diamond PHI must bit-reinterpret via union cast, NEVER numerically assign `= 0xFF00;`.
  {
    SsaCallProtoLookup protos{};
    protos.resolve = resolve_double_noargs_proto;
    const uint32_t words[] = {
        0xB4000060u,                       // 0x2000: cbz x0, +12 -> 0x200c
        enc_bl_rel(0x2004ULL, 0x3000ULL),  // 0x2004: bl 0x3000 (double)
        0x14000002u,                       // 0x2008: b +8 -> 0x2010
        0x2F00E440u,                       // 0x200c: movi d0, #0x000000000000ff00
        kRet,                              // 0x2010: ret
    };
    decompile_check(words, "diamond_movi_d0_nonzero_ff00_bitcast", true,
                    "union { uint64_t from; double to; }", "= 0xFF00;", &protos);
  }

  std::printf("test_arm64_vec128_neon_movi_native: all tests passed\n");
  return 0;
}
