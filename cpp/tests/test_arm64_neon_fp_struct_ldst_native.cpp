#include "native_exec_workspace.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <initializer_list>
#include <string>
#include <vector>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/arm64_callee_reads.hpp"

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
const char* decompile_check(const uint32_t (&words)[N], const char* name, bool expect_ok,
                            const char* must_contain = nullptr,
                            uint32_t expect_loss_mask = 0u,
                            const char* forbidden = nullptr,
                            IrV2OutputIntent intent = IrV2OutputIntent::Display,
                            const hex::decompiler::UserDecompileContext* ctx = nullptr) {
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
  in.user_ctx = ctx;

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
    if (forbidden) assert(!std::strstr(out.text, forbidden));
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
  return out.text;
}

// REG-NEON-ADDW (he-050-O3 2e211242, he-141-O3 0e653042). Q selects
// the half of Vm only. Vn and the modular result are always full width.
void test_widen_add_sub() {
  constexpr uint32_t opcodes[] = {0x0e201000u, 0x2e201000u, 0x0e203000u, 0x2e203000u};
  constexpr VecArrangement arr[] = {ARR_8H, ARR_4S, ARR_2D};
  for (uint32_t opcode : opcodes) {
    for (unsigned q = 0; q < 2; ++q) {
      for (unsigned size = 0; size < 4; ++size) {
        const uint32_t op = opcode | (q << 30) | (size << 22);
        for (unsigned regs = 0; regs < (1u << 15); ++regs) {
          const uint32_t word = op | (regs & 1023u) | ((regs >> 10) << 16);
          DecInsn d{};
          const bool ok = decode_arm64_for_lifting(word, 0x2000u, 0x2000u, 1u, &d);
          if (size == 3) { assert(!ok); continue; }
          assert(ok && d.kind == DEC_SIMD_BINOP && d.flags == DEC_FLAG_FP_SIMD);
          assert(d.width == 128 && d.vec_subview == VEC_SUB_Q && d.vec_arrangement == arr[size]);
          assert(d.rd == (regs & 31u) && d.rn == ((regs >> 5) & 31u) && d.rm == (regs >> 10));
          const auto e = arm64_reg_effects(word, d);
          assert(e.reads == ((1ULL << (32 + d.rn)) | (1ULL << (32 + d.rm))));
          assert(e.writes == (1ULL << (32 + d.rd)) && e.may_write == e.writes);
        }
        if (size == 3) {
          const uint32_t reserved[] = {op | (1u << 16), kRet};
          for (auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display})
            decompile_check(reserved, "reserved_widen", false, nullptr, 0u, nullptr, intent);
          continue;
        }
        const bool sign = !(op & (1u << 29)), sub = op & (1u << 13);
        // Rd aliases Rn. Check both SSA dependencies before the destination write.
        const uint32_t words[] = {kLdrQ0_X0, 0x3dc00021u, op | (1u << 16), 0x3d800040u, kRet};
        hex::Arena arena;
        arena.init_fixed(g_scratch, sizeof(g_scratch));
        SsaFunction fn{};
        assert(build_and_optimize_arm64_ssa(arena, words, 5u, 0x2000u, nullptr, &fn) == HEX_OK);
        uint32_t extended = kNoVal, result = kNoVal;
        for (uint32_t i = 0; i < fn.num_insts; ++i) {
          const auto& v = fn.insts[i];
          if (v.dead || v.pc != 0x2008u) continue;
          assert(v.op == OP_NEON_INTRINSIC && v.width == 128 && v.vec_arrangement == arr[size]);
          assert(v.src0 < i && v.src2 == kNoVal);
          if (extended == kNoVal) {
            assert(v.subop == (sign ? IR_NEON_SXTL : IR_NEON_UXTL));
            assert(v.imm == ((q << 16) | (8u << (size + 8))) && v.src1 == kNoVal);
            assert(fn.insts[v.src0].pc == 0x2004u);
            extended = i;
          } else {
            assert(result == kNoVal && v.subop == (sub ? IR_NEON_SUB : IR_NEON_ADD));
            assert(fn.insts[v.src0].pc == 0x2000u && v.src1 == extended);
            result = i;
          }
        }
        assert(result != kNoVal);
        char call[96];
        std::snprintf(call, sizeof(call), "__hex_a64_neon_widen(%u, %u, %u, 0, ", unsigned(sign), q, 8u << size);
        decompile_check(words, "widen", true, call);
        std::snprintf(call, sizeof(call), "__hex_a64_neon_bin(%u, %u, 128, ", unsigned(sub), 16u << size);
        decompile_check(words, "widen", true, call);
      }
    }
  }
}

// REG-NEON-FRINT (he-133-O3 4ea18800, he-151-O3 6e218802).
void test_vector_rounding() {
  struct Form { uint32_t opcode; const char* name; };
  constexpr Form forms[] = {{0x0e218800, "__builtin_roundeven"}, {0x0ea18800, "__builtin_ceil"},
                            {0x0e219800, "__builtin_floor"}, {0x0ea19800, "__builtin_trunc"},
                            {0x2e218800, "__builtin_round"}, {0x2e219800, nullptr}, {0x2ea19800, nullptr}};
  for (const auto& form : forms) {
    for (unsigned shape = 0; shape < 4; ++shape) {
      const bool q = shape & 2, dbl = shape & 1;
      const uint32_t op = form.opcode | (uint32_t(q) << 30) | (uint32_t(dbl) << 22);
      const bool supported = form.name && (q || !dbl);
      for (unsigned regs = 0; regs < 1024; ++regs) {
        DecInsn d{};
        assert(decode_arm64_for_lifting(op | regs, 0x2000u, 0x2000u, 1u, &d) == supported);
        if (!supported) continue;
        assert(d.kind == DEC_SIMD_FP_UNOP && d.flags == DEC_FLAG_FP_SIMD);
        assert(d.rd == (regs & 31u) && d.rn == (regs >> 5));
        assert(d.width == (q ? 128 : 64) && d.vec_subview == (q ? VEC_SUB_Q : VEC_SUB_D));
        assert(d.vec_arrangement == (dbl ? ARR_2D : q ? ARR_4S : ARR_2S));
        const auto e = arm64_reg_effects(op | regs, d);
        assert(e.reads == (1ULL << (32 + d.rn)));
        assert(e.writes == (1ULL << (32 + d.rd)) && e.may_write == e.writes);
      }
      const uint32_t words[] = {kLdrQ0_X0, op, kStrQ0_X1, kRet};
      if (!supported) { decompile_check(words, "reserved_or_fpcr", false); continue; }
      char call[48];
      std::snprintf(call, sizeof(call), "%s%s(", form.name, dbl ? "" : "f");
      const uint32_t leaf[] = {op, kRet};
      const char* body = decompile_check(leaf, "round_return", true, call);
      assert(std::strstr(body, "hex_vec128_t round_return(") && !std::strstr(body, "return;"));
      const char* out = decompile_check(words, "round_lanes", true, call, 0u, "__hex_neon_fp_unop");
      // The Q store exposes stale high bits. A .2S write builds the
      // entire result from just two zero-extended 32-bit lane results.
      const char* cur = out;
      unsigned count = 0;
      while ((cur = std::strstr(cur, call))) { ++count; ++cur; }
      assert(count == (q && !dbl ? 4u : 2u));
      if (!q) assert(!std::strstr(out, " << 64") && !std::strstr(out, " << 96"));
    }
  }
}

// #10308 (Pullfrog): FRINTA V0.4S,V0.4S; ADD X0,X0,#1; RET.
// An explicit int return resolves the competing V0 result. The discarded
// instruction still has to execute, including its last lane.
void test_declared_gp_vector_effects() {
  hex::decompiler::UserDecompileContext ctx{};
  assert(ctx.set_func("step", 4u, "int", 3u) == HEX_OK);
  for (auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display}) {
    for (uint32_t base : {0x0e218800u, 0x0ea18800u, 0x0e219800u, 0x0ea19800u, 0x2e218800u, 0x2ea1d400u}) {
      for (uint32_t shape : {0u, 0x40000000u, 0x40400000u}) {
        const uint32_t words[] = {base | shape, 0x91000400u, kRet};
        const char* text = decompile_check(words, "step", true, "int step(", 0u,
                                           "__possible_fp_return", intent, &ctx);
        const char* body = std::strstr(text, "int step(");
        const char* helper = base == 0x2ea1d400u ? "__hex_neon_fabd(" :
                             shape == 0x40400000u ? "__hex_frint_d(" : "__hex_frint_s(";
        const char* ret = std::strstr(body, "return a1 + 1;");
        assert(ret);
        const unsigned calls = base == 0x2ea1d400u ? 1u : shape == 0x40000000u ? 4u : 2u;
        for (unsigned lane = 0; lane < calls; ++lane) {
          body = std::strstr(body, helper);
          assert(body && body < ret);
          ++body;
        }
        assert(!std::strstr(body, helper));
      }
    }
    // An unsupported FP operation in the same leaf still fails validation.
    for (uint32_t op : {kFsqrtV0_2d, kFdivV0_2d, kFaddV0_4s}) {
      const uint32_t words[] = {op, 0x6e218800u, 0x91000400u, kRet};
      decompile_check(words, "step", false, nullptr, 0u, nullptr, intent, &ctx);
    }
  }
}

// PR10308-FRINT-HELPER-NAMES: an enabled helper macro must never
// expand an input function's definition. A distinct or unused helper name
// must remain accepted, including in the strict C projection.
void test_round_helper_name_collisions() {
  const uint32_t s[] = {0x0ea18800u, kRet}; // FRINTP V0.2S,V0.2S
  const uint32_t d[] = {0x4ee18800u, kRet}; // FRINTP V0.2D,V0.2D
  const uint32_t b[] = {0x6ea1d400u, kRet}; // FABD V0.4S,V0.4S,V1.4S
  for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    for (const char* name : {"HEX_A64_FRINT_S", "__hex_frint_s", "__hex_frint_arg_s"})
      decompile_check(s, name, false, nullptr, 0u, nullptr, intent);
    for (const char* name : {"HEX_A64_FRINT_D", "__hex_frint_d", "__hex_frint_arg_d"})
      decompile_check(d, name, false, nullptr, 0u, nullptr, intent);
    for (const char* name : {"HEX_A64_NEON_FABD", "__hex_neon_fabd"})
      decompile_check(b, name, false, nullptr, 0u, nullptr, intent);
    decompile_check(s, "HEX_A64_FRINT_D", true, "__hex_frint_s(", 0u, nullptr, intent);
    decompile_check(d, "HEX_A64_FRINT_S", true, "__hex_frint_d(", 0u, nullptr, intent);
    decompile_check(b, "HEX_A64_FRINT_S", true, "__hex_neon_fabd(", 0u, nullptr, intent);
    // PR10308-FRINT-MACRO-LOCAL: an accepted rename of entry V0
    // becomes the raw scalar in the macro initializer. The local union
    // would capture the name in its own initializer instead.
    for (const char* name : {"__hex_lane_s", "__hex_lane_d", "numeric_input"}) {
      hex::decompiler::UserDecompileContext ctx{};
      ctx.reset();
      assert(ctx.add_var_rename("fa1", 3u, name, std::strlen(name)) == HEX_OK);
      decompile_check(s, "ordinary", std::strcmp(name, "__hex_lane_s") != 0, nullptr, 0u, nullptr, intent, &ctx);
      decompile_check(d, "ordinary", std::strcmp(name, "__hex_lane_d") != 0, nullptr, 0u, nullptr, intent, &ctx);
    }
  }
}

// REG-NEON-V0-RET: selecting X0 must not silently discard an independent
// FRINT or ADDW/SUBW result in V0. A dead temporary alone is not evidence.
void test_mixed_vector_returns() {
  auto check = [](std::initializer_list<uint32_t> words, bool ambiguous,
                  const SsaCallProtoLookup* protos = nullptr,
                  const hex::decompiler::UserDecompileContext* ctx = nullptr,
                  bool check_return_phi = false, const char* store_call = nullptr) {
    for (auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display}) {
      hex::Arena output, scratch;
      output.init_fixed(g_out, sizeof(g_out));
      scratch.init_fixed(g_scratch, sizeof(g_scratch));
      IrV2Inputs in{};
      in.words = words.begin();
      in.word_count = words.size();
      in.base_addr = 0x2000u;
      in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
      in.name = "mixed";
      in.name_len = 5u;
      in.output_intent = intent;
      in.protos = protos;
      in.user_ctx = ctx;
      hex::decompiler::WorkBudget budget{};
      budget.max_steps = 1024u;
      if (store_call) in.budget = &budget;
      IrV2Result out{};
      const auto status = decompile_arm64_ir_v2(output, scratch, in, &out);
      if (ambiguous && intent == IrV2OutputIntent::Recompile) {
        assert(status == HEX_ERR_UNSUPPORTED && out.failed_stage == IRV2_VALIDATE);
        assert(!out.validate.ok && out.validate.unhandled_op_count == 1u);
        assert(out.loss_flags == HEX_DECOMP_LOSS_UNSUPPORTED_INSN);
      } else {
        assert(status == HEX_OK && out.validate.ok && out.text && out.text_len);
        assert(((out.loss_flags & HEX_DECOMP_LOSS_AMBIGUOUS_RETURN) != 0) == ambiguous);
        if (store_call) {
          assert(!out.loss_flags && !budget.exceeded && budget.steps_used);
          const char* body = std::strstr(out.text, " mixed(");
          const char* store = body ? std::strstr(body, store_call) : nullptr;
          const char* branch = store ? std::strstr(store, "if (v") : nullptr;
          assert(branch);
          if (!check_return_phi) {
            // ST2 emits both register stores before the two integer RETs.
            const char* second = std::strstr(store + 1, store_call);
            assert(second && second < branch);
            unsigned test, result;
            if (intent == IrV2OutputIntent::Recompile) {
              unsigned tmp, source;
              assert(std::sscanf(branch, "if (v%u == 0) { v%u = a1[1]; return v%u; } else { return v%u;",
                                 &test, &tmp, &source, &result) == 4);
              assert(tmp == source);
            } else {
              assert(std::sscanf(branch, "if (v%u == 0) { return a1[1]; } else { return v%u;",
                                 &test, &result) == 2);
            }
            const std::string load = "v" + std::to_string(test) + " = *a1;";
            const char* first = std::strstr(second, load.c_str());
            assert(first && first < branch && test == result);
          }
        }
        if (check_return_phi) {
          const char* body = std::strstr(out.text, " mixed(");
          const char* branch = body ? std::strstr(body, "if (v") : nullptr;
          unsigned test, yes, value, no, result;
          assert(branch && std::sscanf(branch, "if (v%u != 0) { v%u = v%u;", &test, &yes, &value) == 3);
          const char* fallback = std::strstr(branch, "} else {");
          assert(fallback);
          if (intent == IrV2OutputIntent::Recompile) {
            // Recompile names the second load before the PHI assignment.
            unsigned tmp, source;
            assert(std::sscanf(fallback, "} else { v%u = a1[1]; v%u = v%u; } return v%u;",
                               &tmp, &no, &source, &result) == 4);
            assert(source == tmp);
          } else {
            assert(std::sscanf(fallback, "} else { v%u = a1[1]; } return v%u;", &no, &result) == 2);
          }
          const std::string load = "v" + std::to_string(test) + " = *a1;";
          const char* first = std::strstr(body, load.c_str());
          assert(first && first < branch && value == test && yes == no && result == yes);
        }
        if (store_call) {
          // Exhaust the work budget as the store dependency walk starts.
          output.init_fixed(g_out, sizeof(g_out));
          scratch.init_fixed(g_scratch, sizeof(g_scratch));
          budget = {};
          budget.max_steps = in.word_count;
          IrV2Result limited{};
          assert(decompile_arm64_ir_v2(output, scratch, in, &limited) == HEX_ERR_RESOURCE_LIMIT);
          assert(budget.exceeded && limited.failed_stage == IRV2_BUDGET && !limited.text && !limited.text_len);
        }
      }
    }
  };
  constexpr uint32_t add_x0 = 0x91000420;  // ADD X0,X1,#1
  // #10308: a FABD evaluated for its FP effects still has an ambiguous
  // return when the unconsumed result reaches V0 alongside X0.
  for (uint32_t op : {0x2ea1d400u, 0x6ea1d400u, 0x6ee1d400u}) {
    check({kLdrQ0_X0, add_x0, op, kRet}, true);
    check({kLdrQ0_X0, add_x0, op | 2u, kRet}, false);  // V2 only
    check({kLdrQ0_X0, add_x0, op | 2u, 0x4ea21c40, kRet}, true);  // MOV V0,V2
    check({kLdrQ0_X0, add_x0, op, 0x3dc00040, kRet}, false);  // V0 overwritten
    check({kLdrQ0_X0, add_x0, 0x14000002, op, kRet}, false);  // unreachable
  }
  // Clang -O2: v = vld1_f32(p); ext(); return vrndp_f32(v).
  // D8 survives the call, FRINTP V0.2S,V8.2S clears the high half.
  check({0xfc1e0fe8, 0xa9017bfd, 0x910043fd, 0xfd400008, 0x97fffff0,
         0x0ea18900, 0xa9417bfd, 0xfc4207e8, kRet}, true);
  for (uint32_t op : {0x6e218800u, 0x2e218800u, 0x0ea18800u,   // FRINTA .4S/.2S, FRINTP .2S
                      0x2e201000u, 0x0e203000u}) {            // UADDW, SSUBW
    check({kLdrQ0_X0, add_x0, op, kRet}, true);
    // Save Q0 on the stack across BL, then compute the return from the reload.
    check({0xa9be7bfd, kLdrQ0_X0, 0x3d8007e0, 0x94000019,
           0x3dc007e0, op, 0xa8c27bfd, kRet}, true);
  }
  check({kLdrQ0_X0, add_x0, 0xb4000042, 0x6e218800, kRet}, true); // CBZ X2,ret (V0 PHI)
  check({kLdrQ0_X0, add_x0, 0x6e218842, 0x4ea21c40, kRet}, true); // MOV V0.16B,V2.16B
  check({kLdrQ0_X0, add_x0, 0x6e218842, 0x6e040440, kRet}, true); // INS V0.S[0],V2.S[0]

  // Replacing just the inserted lane removes the last dependency on V2.
  check({kLdrQ0_X0, add_x0, 0x6e218842, 0x6e040440, 0x6e040460, kRet}, false);
  check({kLdrQ0_X0, add_x0, 0x14000002, 0x6e218800, kRet}, false); // unreachable FRINTA
  // V0 holds an unrelated load or a live stored result. V2 is never returned.
  for (uint32_t op : {0x6e218842u, 0x2e211042u}) {
    check({kLdrQ0_X0, add_x0, op, kRet}, false);
  }
  check({kLdrQ0_X0, add_x0, 0x6e218800, 0x3dc00040, kRet}, false); // overwritten Q0
  check({kLdrQ0_X0, add_x0, 0x6e218800, 0x3d800040, kRet}, false); // STR Q0,[X2]

  // REG-NEON-V0-SPILL: GCC -O2 saves the rounded or widened result across
  // ext(). The store keeps the producer live even when the reload is lost.
  check({0xa9be7bfd, 0x910003fd, kLdrQ0_X0, 0x6e218800, 0x3d8007e0,
         0x97ffff93, 0x3dc007e0, 0xa8c27bfd, kRet}, true);
  check({0xa9be7bfd, 0x910003fd, kLdrQ0_X0, 0xfd400021, 0x2e611000,
         0x3d8007e0, 0x97ffff89, 0x3dc007e0, 0xa8c27bfd, kRet}, true);
  // GCC -O2: ext(); r = vrndaq_f32(v); vst1q_f32(out, r); return r or r+v.
  check({0xa9bd7bfd, 0x910003fd, kLdrQ0_X0, 0xf9000bf3, 0xaa0103f3, 0x3d800be0,
         0x97ffffca, 0x3dc00be0, 0x6e218800, 0x3d800260, 0xf9400bf3, 0xa8c37bfd, kRet}, true);
  check({0xa9bd7bfd, 0x910003fd, kLdrQ0_X0, 0xf9000bf3, 0xaa0103f3, 0x3d800be0,
         0x97ffffad, 0x3dc00be0, 0x6e218801, 0x4e20d420, 0x3d800261, 0xf9400bf3, 0xa8c37bfd, kRet}, true);
  // Clang -O0 splits UADDW into UXTL, a temporary spill and ADD.
  check({0xa9be7bfd, kLdrQ0_X0, 0xfd400021, 0x2f10a421, 0x3d8007e1,
         0x3dc007e1, 0x4ea18400, 0x3d8007e0, 0x97ffff89, 0x3dc007e0, 0xa8c27bfd, kRet}, true);
  // The address of the temporary can itself be spilled and reloaded in X8.
  check({0xd10083ff, 0x910043e8, 0xf90003e8, kLdrQ0_X0, 0xfd400021, 0xf94003e8,
         0x2f10a421, 0x3d800101, 0x3dc00101, 0x4ea18400, 0x910083ff, add_x0, kRet}, true);

  // FRINTA V3.4S,V0.4S; STR Q3,[SP]; reload all of Q0 or just V0.S[1].
  check({kLdrQ0_X0, 0x6e218803, 0xd10043ff, 0x3d8003e3, 0x3dc003e0,
         0x910043ff, add_x0, kRet}, true);
  check({kLdrQ0_X0, 0x6e218803, 0xd10043ff, 0x3d8003e3, 0x0d4093e0,
         0x910043ff, add_x0, kRet}, true);
  // ST1 {V3.S}[1] and ST2 {V2.4S,V3.4S} followed by a scalar reload.
  check({kLdrQ0_X0, 0x6e218803, 0xd10043ff, 0x0d0093e3, 0xbd4003e0,
         0x910043ff, add_x0, kRet}, true);
  check({kLdrQ0_X0, 0x3dc00402, 0x6e218803, 0xd10083ff, 0x4c008be2, 0xbd4007e0,
         0x910083ff, add_x0, kRet}, true);  // [SP,#4] reads V3
  check({kLdrQ0_X0, 0x3dc00402, 0x6e218803, 0xd10083ff, 0x4c008be2, 0xbd4003e0,
         0x910083ff, add_x0, kRet}, false); // [SP] reads V2
  // Disjoint SP slots and a later overwrite of the loaded lane break the dependency.
  check({kLdrQ0_X0, 0x6e218803, 0xd10083ff, 0x3d8003e3, 0x3dc007e0,
         0x910083ff, add_x0, kRet}, false);
  check({kLdrQ0_X0, 0x6e218803, 0xd10043ff, 0x3d8003e3, 0x0d4093e0,
         0x6e0c0420, 0x910043ff, add_x0, kRet}, false);
  // Store followed by FADD, scalar FMAXNM, and FMOV through X9 + 3.
  check({kLdrQ0_X0, 0x3dc00401, 0x6e218803, 0x3d800043, 0x4e21d460, add_x0, kRet}, true);
  check({kLdrQ0_X0, 0x3dc00401, 0x6e218803, 0x1e216860, add_x0, kRet}, true);
  check({kLdrQ0_X0, 0x6e218803, 0x9e660069, 0x91000d29, 0x9e670120, add_x0, kRet}, true);
  // The same live FRINT reaches one RET directly and another via a dropped FADD.
  check({kLdrQ0_X0, 0x3dc00401, 0x6e218800, 0x3d800040, add_x0, 0xb4000062,
         0x4e21d400, kRet, kRet}, true);

  // REG-NEON-V0-RELOAD: LD1R replicates one element. GCC -O2 call_ld2_V
  // returns the even lanes of the interleaved stack array after BL.
  check({kLdrQ0_X0, 0x3dc00401, 0x3dc00802, 0x6e218803, 0xd10103ff, 0x3d8003e3, 0x4d40cbe0,
         0x910103ff, add_x0, kRet}, true);
  check({0x6e218801, 0xa9bc7bfd, 0x910003fd, 0xf9000bf3, 0x910083f3, 0xad0103e1, 0x97ffdf1a,
         0x4c408a60, 0xf9400bf3, 0xa8c47bfd, kRet}, true);
  // REG-NEON-V0-POINTER: GCC -O0 ptr_noc_V (0x10830) adds 16 to
  // a reloaded pointer. ptr3_V spills the pointer to a second slot.
  check({0xd10143ff, 0x3d8003e0, 0x910043e0, 0xf90027e0, 0xf94027e0, 0x91004000, 0x3dc003e0,
         0x3d800fe0, 0x3dc00fe0, 0x6e218800, 0x3d800000, 0xf94027e0, 0x3dc003e0, 0x3d800000,
         0xf94027e0, 0x3dc00400, 0x910143ff, kRet}, true);
  check({0xa9bb7bfd, 0x910003fd, 0x3d8007e0, 0x910083e0, 0xf90027e0, 0xf94027e0, 0xf90023e0,
         0x3dc007e0, 0x3d800fe0, 0x3dc00fe0, 0x6e218800, 0xf94023e0, 0x3d800000, 0x97ffde12,
         0xf94023e0, kLdrQ0_X0, 0xa8c57bfd, kRet}, true);
  // FMOV D4,X9 preserves the frame pointer across a D-register spill.
  check({kLdrQ0_X0, 0x3dc00401, 0x3dc00802, 0x6e218803, 0xd10103ff, 0x910083e9, 0x9e670124,
         0xfd0003e4, 0xf94003e8, 0x3d800103, 0x3dc00be0, 0x910103ff, add_x0, kRet}, true);
  // REG-NEON-V0-CALL: GCC cond_call_store_V (0x10198), cond_call2_store_V,
  // loop_call_store_V and MOV W0,W0. A call on any X0 path is enough.
  check({0xa9bd7bfd, 0x910003fd, 0xf9000bf3, 0x3d800be0, 0xaa0003f3, 0x350000e1, 0x3dc00be0,
         0x6e218800, 0x3d800260, 0xf9400bf3, 0xa8c37bfd, kRet, 0x97ffdf8e, 0x17fffff9}, true);
  check({0xa9bd7bfd, 0x910003fd, 0xf9000bf3, 0x3d800be0, 0xaa0003f3, 0x34000101, 0x97ffdf86,
         0x3dc00be0, 0x6e218800, 0x3d800260, 0xf9400bf3, 0xa8c37bfd, kRet, 0x97ffdfbf,
         0x17fffff9}, true);
  check({0xa9bc7bfd, 0x910003fd, 0x3d800fe0, 0x7100003f, 0x540001cd, 0xa90153f3, 0xaa0003f3,
         0x8b21d014, 0xd503201f, 0x3d800be0, 0x97ffdf51, 0xad4107e0, 0x4e20d420, 0x6e218800,
         0x3c810660, 0xeb14027f, 0x54ffff21, 0xa94153f3, 0xa8c47bfd, kRet}, true);
  check({0xa9bc7bfd, 0x910003fd, 0x3d8007e0, 0xa90353f3, 0xaa0103f3, 0xaa0203f4, 0x97ffdc81,
         0x2a0003e0, 0x3dc007e0, 0x6e218800, 0x3d800260, 0xa94353f3, 0xa8c47bfd, kRet}, true);
  // With an incoming V0, store_ret_V and a void store compile identically.
  // Without a declaration the store does not rule out a vector result.
  check({0x6e218800, 0x3d800000, kRet}, true);

  // REG-NEON-V0-STORED: GCC -O2 returns *p = vrndaq_f32(*q) or
  // *p = vrndaq_f32(vrev64q_f32(a)). The store does not prove void.
  for (uint32_t src : {0x3dc00020u, 0x4ea00800u, 0x4ea11c20u}) { // LDR, REV64, MOV
    check({src, 0x6e218800, 0x3d800000, kRet}, true);
    check({src, 0x6e218800, 0x3d800000, add_x0, kRet}, false);
  }

  // REG-NEON-V0-ALIAS: GCC -O2 stores through p and returns a volatile
  // reload after ext(). A second parameter q may point to the same bytes.
  for (uint32_t save : {0xaa0003f3u, 0xaa0103f3u}) { // MOV X19,X0 or X1
    check({0x6e218800, 0xa9be7bfd, 0x910003fd, 0xf9000bf3, save, 0x3d800000,
           0x97ffffca, 0x3dc00260, 0xf9400bf3, 0xa8c27bfd, kRet}, true);
  }
  check({0x6e218800, 0x3d800000, 0x3dc00000, add_x0, kRet}, true);
  check({0x6e218800, 0x3d800000, 0x3dc00400, add_x0, kRet}, false); // [p+16]
  check({0x6e218800, 0x3d800000, 0x3d800001, 0x3dc00000, add_x0, kRet}, false); // overwritten
  check({kLdrQ0_X0, 0x6e218803, 0x3d800003, add_x0, kRet}, false); // load precedes store

  // REG-NEON-V0-ADDRESS: GCC -O2 aligns a spilled pointer to a local
  // vector. A CSEL can also pick the spilled pointer or another address.
  for (uint32_t address : {0x927cec00u, 0x9a810000u}) { // AND X0,X0,#-16 or CSEL X0,X0,X1,EQ
    check({0x6e218800, 0xa9bc7bfd, 0x910003fd, 0x910083e0, 0xf9000fe0, 0xf9400fe0,
           0xf100005f, address, 0x3d800000, 0x97ffffca, 0x3dc00be0, 0xa8c47bfd, kRet}, true);
  }
  // GCC -O2: insert &t into D[1], STR Q1,[SP,#16], LDR X0,[SP,#24].
  check({0x4f000401, 0xa9bc7bfd, 0x910083e0, 0x910003fd, 0x6e218800, 0x4e181c01,
         0x3d8007e1, 0xf9400fe0, 0x3d800000, 0x97ffffca, 0x3dc00be0, 0xa8c47bfd, kRet}, true);

  // Display preserves the store followed by the call, exactly once.
  const uint32_t across_call[] = {0x6e218800, 0xa9be7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3,
                                 0x3d800000, 0x97ffffca, 0x3dc00260, 0xf9400bf3, 0xa8c27bfd, kRet};
  const char* display = decompile_check(across_call, "reloaded", true, "__builtin_roundf(",
                                        HEX_DECOMP_LOSS_AMBIGUOUS_RETURN);
  const char* body = std::strstr(display, " reloaded(");
  const char* store = body ? std::strstr(body, "__hex_a64_store_q(") : nullptr;
  const char* call = body ? std::strstr(body, "sub_1F40") : nullptr;
  assert(store && call && store < call);
  assert(!std::strstr(store + 1, "__hex_a64_store_q(") && !std::strstr(call + 1, "sub_1F40"));

  // A bounded walk cannot finish with only the initial word budget.
  // An explicit void declaration still permits the same rounding store.
  for (bool declared_void : {false, true}) {
    const uint32_t words[] = {0x3dc00020, 0x6e218800, 0x3d800000, kRet};
    hex::Arena output, scratch;
    output.init_fixed(g_out, sizeof(g_out));
    scratch.init_fixed(g_scratch, sizeof(g_scratch));
    hex::decompiler::UserDecompileContext ctx{};
    std::memcpy(ctx.ret_type, "void", 5);
    ctx.ret_type_len = 4;
    hex::decompiler::WorkBudget budget{};
    budget.max_steps = 4;
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 4;
    in.base_addr = 0x2000u;
    in.name = "stored";
    in.name_len = 6;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.user_ctx = declared_void ? &ctx : nullptr;
    in.budget = declared_void ? nullptr : &budget;
    IrV2Result out{};
    const auto status = decompile_arm64_ir_v2(output, scratch, in, &out);
    if (declared_void) {
      assert(status == HEX_OK && out.validate.ok && out.text);
      assert(std::strstr(out.text, "void stored(") && std::strstr(out.text, "__builtin_roundf("));
      assert(!(out.loss_flags & HEX_DECOMP_LOSS_AMBIGUOUS_RETURN));
    } else {
      assert(status == HEX_ERR_RESOURCE_LIMIT && out.failed_stage == IRV2_BUDGET);
      assert(budget.exceeded && !out.text && !out.text_len);
    }
  }

  // REG-NEON-V0-DEST: GCC 13 -O2 returns **out = vrndaq_f32(a) or
  // **out = vaddw_u16(a, b). The last X0 definition is the destination.
  hex::decompiler::UserDecompileContext pointer_result{};
  std::memcpy(pointer_result.ret_type, "void*", 6);
  pointer_result.ret_type_len = 5;
  for (uint32_t op : {0x6e218800u, 0x2e611000u}) {
    check({0xf9400000, op, 0x3d800000, kRet}, true);
    check({0xf9400000, op, 0x3d800400, kRet}, true); // out[0][1]
    check({0xf9400000, op, 0x3d800020, kRet}, false); // independent X0
  }

  // REG-NEON-V0-INDEX: GCC 13 -O2 returns (*p)[i] = vrndaq_f32(a).
  // GCC 13.3 emits identical FRINTA; LSL; STR; RET for returning
  // p[i] = vrndaq_f32(a) and returning i*16 after that store. Both
  // the base and the byte index can therefore be residue in X0.
  for (uint32_t op : {0x6e218800u, 0x2e611000u}) {
    check({0xf9400000, 0xd37cec21, op, 0x3ca16800, kRet}, true);
    check({0xf9400000, op, 0x3ca17800, kRet}, true); // [X0,X1,LSL #4]
    check({0xd37cec00, op, 0x3ca06820, kRet}, true); // [X1,X0]
    check({op, 0xd37cec00, 0x3ca06820, kRet}, true);
    check({op, 0x11000400, 0x3ca05820, kRet}, true); // [X1,W0,UXTW #4]
    check({op, 0xd37cec00, 0x3ca36820, kRet}, false); // [X1,X3], independent X0

    // REG-NEON-V0-DEST-CHOICE: CSEL or a PHI chooses between *p and q.
    check({0xf9400000, 0x7100005f, op, 0x9a811001, 0x3d800020, kRet}, true);
    check({0xf9400000, op, 0xaa0003e3, 0xb4000042, 0xaa0103e3, 0x3d800060, kRet}, true);
    // The post-indexed STR advances X0 before saving it through end.
    for (uint32_t st : {0x3c810400u, 0x3c9f0400u, 0x4c9f7000u}) {
      check({0xf9400000, op, st, 0xf9000020, kRet}, true);
      check({0xf9400000, op, st, 0xf9000020, 0x91000440, kRet}, false);
    }
  }
  check({0xf9400000, 0xd37cec21, 0x2e611000, 0x3ca16800, kRet}, false, nullptr, &pointer_result);

  // REG-NEON-V0-EFFECT: GCC 13.3 emits the same code when returning
  // the stored vector or the condition selecting its destination (-O2),
  // or the end pointer saved after a fixed (-O1) or indexed (-O2) store.
  for (uint32_t op : {0x6e218800u, 0x2e611000u, 0x2e613000u}) {
    check({op, 0xb9400000, 0x7100001f, 0x9a821021, 0x3d800020, kRet}, true);
    check({0xf9400000, op, 0x3d800400, 0x91008000, 0xf9000020, kRet}, true);
    check({0xf9400003, 0xd37cec42, op, 0x91004040, 0x8b000060, 0x3ca26860, 0xf9000020, kRet}, true);
    // A branch and a PHI can replace CSEL. Test CBZ and CMP/B.EQ.
    check({op, 0xb9400000, 0x34000040, 0xaa0203e1, 0x3d800020, kRet}, true);
    check({op, 0xb9400000, 0x7100001f, 0x54000040, 0xaa0203e1, 0x3d800020, kRet}, true);
    // An independent X3 + 1 still proves a GP result.
    check({op, 0xb9400000, 0x7100001f, 0x9a821021, 0x3d800020, 0x91000460, kRet}, false);
    check({0xf9400000, op, 0x3d800400, 0x91008000, 0xf9000020, 0x91000460, kRet}, false);
  }
  hex::decompiler::UserDecompileContext int_result{};
  std::memcpy(int_result.ret_type, "int", 4);
  int_result.ret_type_len = 3;
  check({0x2e611000, 0xb9400000, 0x7100001f, 0x9a821021, 0x3d800020, kRet},
        false, nullptr, &int_result);
  check({0xf9400000, 0x2e611000, 0x3d800400, 0x91008000, 0xf9000020, kRet},
        false, nullptr, &pointer_result);

  // REG-NEON-V0-EFFECT-LOAD: GCC 13.3 -O2 can leave a source or
  // predicate pointer in X0 while returning the stored result in V0.
  for (uint32_t op : {0x6e218800u, 0x2e611000u, 0x2e613000u}) {
    check({0xf9400000, 0x3dc00000, op, 0x3d800020, kRet}, true);
    check({0xf9400000, 0x3dc00000, op, 0x3d800020, 0x91000460, kRet}, false);
    // REG-NEON-V0-RETURN-CHOICE: GCC 13.3 -O2 stores r and then
    // returns *x ? r : fallback. W0 holds the predicate, not a result.
    // Test a register or memory fallback, with a join or separate RETs.
    const uint32_t move = op == 0x6e218800u ? 0x4ea11c20u : 0x4ea21c40u;
    for (uint32_t fallback : {move, 0x3dc00420u}) {
      check({op, 0xb9400000, 0x3d800020, 0x35000040, fallback, kRet}, true);
      check({op, 0xb9400000, 0x3d800020, 0x35000060, fallback, kRet, kRet}, true);
      check({op, 0xb9400000, 0x3d800020, 0x34000040, kRet, fallback, kRet}, true);
    }
    // REG-NEON-V0-RETURN-PHI: the branch after the unconditional
    // vector store serves only the integer return y ? y : x[1].
    check({op, 0xaa0003e2, 0xf9400000, 0x3d800020, 0xb5000040, 0xf9400440, kRet},
          false, nullptr, nullptr, true);
  }
  check({0xf9400000, 0x6e218800, 0xbd400001, 0x1e202038, 0x9a82c021, 0x3d800020, kRet}, true);
  check({0xf9400000, 0x3dc00000, 0x2e611000, 0x3d800020, kRet}, false, nullptr, &pointer_result);

  // REG-NEON-V0-STORE-INPUT: GCC 13.3 -O2 leaves V0 unchanged
  // after a lane store or after storing r + b from a different register.
  for (uint32_t op : {0x6e218800u, 0x2e611000u, 0x2e613000u}) {
    check({op, 0xaa0003e2, 0xf9400000, 0x4d008020, 0xb5000040, 0xf9400440, kRet},
          false, nullptr, nullptr, true, "__hex_neon_st_lane(");
    check({op, 0xb9400000, 0x4d008020, 0x35000040, 0x3dc00420, kRet}, true);
  }
  check({0x6e218800, 0xaa0003e2, 0xf9400000, 0x4e20d421, 0x3d800021, 0xb5000040, 0xf9400440, kRet},
        false, nullptr, nullptr, true, "__hex_a64_store_q(");
  check({0x6e218800, 0xb9400000, 0x4e20d421, 0x3d800021, 0x35000040, 0x3dc00420, kRet}, true);
  // Clang 18 -O2 uses ST2 and separate RETs for y and x[1].
  check({0x4ea01c02, 0x6e218800, 0x4c008820, 0xf9400008, 0xb4000068, 0xaa0803e0, kRet,
         0xf9400408, 0xaa0803e0, kRet}, false, nullptr, nullptr, false, "__hex_neon_st_struct_reg(");
  check({0x6e218800, 0xb9400000, 0x4c008820, 0x34000040, kRet, 0x3dc00420, kRet}, true);

  // REG-NEON-V0-NESTED-RETURN: GCC 13.3 -O2 returns the first
  // nonzero x[0] or x[1], falling back to x[2]. Both tests select X0.
  for (uint32_t op : {0x6e218800u, 0x2e611000u, 0x2e613000u}) {
    for (uint32_t store : {0x3d800020u, 0x4d008020u, 0x4c008820u}) {
      check({op, 0xaa0003e2, 0xf9400000, store, 0xb5000080, 0xf9400440, 0xb5000040, 0xf9400840, kRet},
            false);
    }
    check({op, 0xaa0003e2, 0xf9400000, 0x4e20d421, 0x3d800021, 0xb5000080,
           0xf9400440, 0xb5000040, 0xf9400840, kRet}, false);
    // The same choices with separate RETs instead of a shared PHI.
    check({op, 0xaa0003e2, 0xf9400000, 0x3d800020, 0xb4000040, kRet,
           0xf9400440, 0xb4000040, kRet, 0xf9400840, kRet}, false);
  }
  const uint32_t nested[] = {0x6e218800, 0xaa0003e2, 0xf9400000, 0x3d800020, 0xb5000080,
                             0xf9400440, 0xb5000040, 0xf9400840, kRet};
  const char* nested_body = decompile_check(nested, "nested", true, "a1[2]");
  assert(std::strstr(nested_body, "a1[1]") && std::strstr(nested_body, "return v"));
  // Both successors can themselves choose between two GP results.
  check({0x6e218800, 0xaa0003e2, 0xf9400000, 0x3d800020, 0x37000080, 0xb5000040,
         0xf9400440, kRet, 0xf9400840, 0xb5000040, 0xf9400c40, kRet}, false);
  // No proof for identical RET values, reconvergence before the same
  // choice, or a nested arm that polls instead of returning directly.
  check({0x6e218800, 0x3d800000, 0xf9400020, 0xb5000040, kRet, kRet}, true);
  check({0x6e218800, 0x3d800000, 0xf9400020, 0xb5000040, 0xd503201f,
         0xb5000042, 0xf9400420, kRet}, true);
  check({0x6e218800, 0x3d800000, 0xf9400020, 0xb5000080, 0x88dffc40,
         0x34ffffe0, 0xf9400420, kRet}, true);

  // REG-NEON-V0-POLL: GCC 13.3 -O2 produces identical instructions
  // for returning r or the acquire load that ended a polling loop.
  check({0x6e218800, 0x4e20d421, 0x3d800001, 0xd503201f, 0x88dffc20, 0x34ffffe0, kRet}, true);
  for (uint32_t op : {0x6e218800u, 0x2e611000u, 0x2e613000u}) {
    for (uint32_t store : {0x3d800000u, 0x4d008000u, 0x4c008800u}) {
      check({op, store, 0x88dffc20, 0x34ffffe0, kRet}, true);
      check({op, store, 0xb9400020, 0x34ffffe0, kRet}, true);
      check({op, store, 0x88dffc20, 0x34ffffe0, 0x91000460, kRet}, false);
    }
  }
  // A later integer choice does not make the polling condition independent.
  check({0x6e218800, 0x3d800000, 0x88dffc20, 0x34ffffe0, 0x35000042, 0xf9400060, kRet}, true);
  // Two entries to a cycle. The exit still tests the value in W0.
  check({0x6e218800, 0x3d800000, 0x34000082, 0x88dffc20, 0x34000040, kRet, 0x17fffffd}, true);
  // The other path has a separate observable effect or a tail exit.
  check({0x6e218800, 0x3d800000, 0xb9400020, 0x35000040, 0x88dffc40, kRet}, true);
  check({0x6e218800, 0x3d800000, 0xb9400020, 0x35000040, 0x17ffffca, kRet}, true);
  check({0x6e218800, 0x3d800000, 0xb9400020, 0x35000060, 0x97ffffca, kRet, kRet}, true);

  // An enclosing pointer declaration settles the bank for UADDW and FRINTA.
  check({0xf9400000, 0x2e611000, 0x3d800000, kRet}, false, nullptr, &pointer_result);
  check({0xf9400000, 0x6e218800, 0x3d800000, kRet}, false, nullptr, &pointer_result);

  // REG-NEON-SIGNED-RELOAD: overwriting S[0] leaves the sign
  // dependency in D[0]'s upper word for X loads, but never W loads.
  for (uint32_t op : {0x6e218803u, 0x2e611003u, 0x2e613003u}) {
    for (uint32_t ld : {0x39800049u, 0x79800049u, 0xb9800049u}) {
      check({kLdrQ0_X0, op, 0x3d800043, ld, 0x9e670120, 0x4e041c20, add_x0, kRet}, true);
    }
    for (uint32_t ld : {0x39c00049u, 0x79c00049u, 0xb9400049u}) {
      check({kLdrQ0_X0, op, 0x3d800043, ld, 0x9e670120, 0x4e041c20, add_x0, kRet}, false);
    }
    check({kLdrQ0_X0, op, 0x3d800043, 0x39c00049, 0x9e670120, 0x4e011c20, add_x0, kRet}, true);
    check({kLdrQ0_X0, op, 0x3d800043, 0x39400049, 0x9e670120, 0x4e011c20, add_x0, kRet}, false);
    check({kLdrQ0_X0, op, 0x3d800043, 0x79c00049, 0x9e670120, 0x4e021c20, add_x0, kRet}, true);
    check({kLdrQ0_X0, op, 0x3d800043, 0x79400049, 0x9e670120, 0x4e021c20, add_x0, kRet}, false);
  }
  // Unsigned address differences wrap. [X2-16,#16] aliases [X2].
  check({kLdrQ0_X0, 0x6e218803, 0xd1004049, 0x3d800523, 0x3dc00040, add_x0, kRet}, true);
  check({kLdrQ0_X0, 0x6e218803, 0xd1004049, 0x3d800123, 0x3dc00040, add_x0, kRet}, false);

  // REG-NEON-V0-ATOMIC: D3 -> X9 -> STLR -> LDAR -> X9 -> D0.
  check({kLdrQ0_X0, 0x6e218803, 0x9e660069, 0xc89ffc49, 0xc8dffc49, 0x9e670120,
         add_x0, kRet}, true);
  check({kLdrQ0_X0, 0x6e218803, 0x9e660069, 0xc89ffc49, 0x91002048, 0xc8dffd09,
         0x9e670120, add_x0, kRet}, false); // LDAR [X2+8]

  // REG-NEON-V0-COMMUTE: UXTL followed by ADD in either order is
  // widening addition. SUB only widens its right operand.
  for (uint32_t op : {0x4ea18400u, 0x4ea08420u, 0x6ea18400u, 0x6ea08420u}) {
    check({kLdrQ0_X0, 0xfd400021, 0x2f10a421, op, 0x3d800040, kRet}, op != 0x6ea08420u);
  }

  // REG-NEON-V0-COVER: STR D1 and STR D2 replace both halves of Q3.
  // With a conditional second store the upper half can still reach V0.
  check({kLdrQ0_X0, 0x6e218803, 0x3d800043, 0xfd000041, 0xfd000442,
         0x3dc00040, add_x0, kRet}, false);
  check({kLdrQ0_X0, 0x6e218803, 0x3d800043, 0xfd000041, 0xb4000043, 0xfd000442,
         0x3dc00040, add_x0, kRet}, true);
  // Both arms overwrite all bytes, in opposite orders.
  check({kLdrQ0_X0, 0x6e218803, 0x3d800043, 0xb4000083, 0xfd000041, 0xfd000442,
         0x14000003, 0xfd000442, 0xfd000041, 0x3dc00040, add_x0, kRet}, false);

  // REG-NEON-V0-EXTEND: a3, reduced c6/c8 and c9. Standalone UXTL
  // stores after BL or BLR leave a valid integer or pointer in X0.
  check({0xa9be7bfd, 0x910003fd, 0xa90153f3, 0xaa0003f4, 0xaa0103f3, 0x52800060, 0x97ffe02e,
         0xfd400280, 0x2f10a400, 0x3d800260, 0xa94153f3, 0xa8c27bfd, kRet}, false);
  check({0xa9be7bfd, 0x910003fd, 0xa90153f3, 0xaa0003f4, 0xaa0103f3, 0x2a0203e0, 0x97ffdcdc,
         0x37f800a0, 0xfd400280, 0x2f08a400, 0x2f10a400, 0x3d800260, 0xa94153f3, 0xa8c27bfd,
         kRet}, false);
  check({0xa9be7bfd, 0x910003fd, 0xa90153f3, 0x2a0203f4, 0xaa0003f3, 0x2a0203e0, 0xd63f0020,
         0x7100029f, 0x5400008d, 0xfd400260, 0x2f08a400, 0x3d800000, 0xa94153f3, 0xa8c27bfd,
         kRet}, false);
  check({0xa9be7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0xd2800200, 0x97ffbb7a, 0xfd400260,
         0x2f08a400, 0x3d800000, 0xf9400bf3, 0xa8c27bfd, kRet}, false);

  // d1: malloc(16), FRINTA, STR Q0,[X0], return X0. Only a declared
  // GP return makes this distinguishable from an untyped call.
  hex::abi::TypeDesc size{};
  size.type_name = "uint64_t";
  size.bits = 64u;
  size.bytes = size.alignment = 8u;
  hex::abi::CallPrototype declared{};
  declared.args = &size;
  declared.has_args = declared.has_return = declared.library_proto = true;
  declared.arg_count = 1u;
  declared.fixed_param_count = -1;
  declared.ret = size;
  declared.ret.type_name = "void*";
  declared.ret.is_pointer = hex::abi::TriBool::TRUE_VAL;
  SsaCallProtoLookup lookup{
      [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* proto) {
        *proto = *static_cast<const hex::abi::CallPrototype*>(user);
        return true;
      }, &declared};
  check({0xa9be7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0xd2800200, 0x97ffbb6e, 0x3dc00260,
         0x6e218800, 0x3d800000, 0xf9400bf3, 0xa8c27bfd, kRet}, false, &lookup);
  // A declared integer result is also carried in X0. The same signature
  // inferred solely from caller registers does not prove that return.
  declared.ret = size;
  declared.library_proto = false;
  check({0xa9bd7bfd, 0x910003fd, kLdrQ0_X0, 0xf9000bf3, 0xaa0103f3, 0x3d800be0,
         0x97ffffca, 0x3dc00be0, 0x6e218800, 0x3d800260, 0xf9400bf3, 0xa8c37bfd, kRet}, false, &lookup);
  // REG-NEON-V0-CALL-DATA: variants of ext(); *p = vrndaq_f32(a).
  // The X0 expression depends on the call via CSEL, LSL, AND or ADD.
  // A declared integer result resolves the call in each variant.
  for (uint32_t transform : {0x9a9f0000u, 0xd37cec00u, 0x92400400u, 0x91000400u}) {
    for (bool typed : {false, true}) {
      check({0xa9bd7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0x3d800be0, 0x97ffffca,
             0xf100141f, transform, 0x3dc00be0, 0x6e218800, 0x3d800260, 0xf9400bf3,
             0xa8c37bfd, kRet}, !typed, typed ? &lookup : nullptr);
    }
  }
  // A volatile spill of the call result versus a separate integer slot.
  for (bool same : {false, true}) {
    check({0xa9bc7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0x3d800be0, 0xf9001be1,
           0x97ffffca, 0xf9001fe0, 0x3dc00be0, 0x6e218800, 0x3d800260,
           same ? 0xf9401fe0u : 0xf9401be0u, 0xf9400bf3, 0xa8c47bfd, kRet}, same);
  }
  // REG-NEON-V0-ATOMIC: LD1R {V1.2D},[X8]; FMOV X0,D1 also
  // reloads a spilled call result. The other slot holds an independent GP.
  for (bool same : {false, true}) {
    check({0xa9bc7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0x3d800be0, 0xf9001be1,
           0x97ffffca, 0xf9001fe0, 0x3dc00be0, 0x6e218800, 0x3d800260,
           same ? 0x9100e3e8u : 0x9100c3e8u, 0x4d40cd01, 0x9e660020,
           0xf9400bf3, 0xa8c47bfd, kRet}, same);
  }
  // REG-NEON-SIGNED-RELOAD: the high word of X0 depends on the
  // spilled BL result through LDRSW but is zero after LDR W9.
  for (bool sign : {false, true}) {
    check({0xa9bc7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0x3d800be0,
           0x97ffffca, 0xf9001fe0, 0x3dc00be0, 0x6e218800, 0x3d800260,
           sign ? 0xb9803be9u : 0xb9403be9u, 0x9e670121, 0x4e041e61, 0x9e660020,
           0xf9400bf3, 0xa8c47bfd, kRet}, sign);
  }
  // REG-NEON-X0-LOW: FMOV X0,D1 reads only the independent low
  // half after LD1 {V1.D}[1]. Loading lane zero instead forwards BL.
  for (bool low : {false, true}) {
    check({0xa9bc7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0x3d800be0, 0xf9001be1,
           0x97ffffca, 0xf9001fe0, 0x3dc00be0, 0x6e218800, 0x3d800260,
           0x9100e3e8, 0xfd401be1, low ? 0x0d408501u : 0x4d408501u, 0x9e660020,
           0xf9400bf3, 0xa8c47bfd, kRet}, low);
    // INS V1.D[lane],X0 has the same overwrite semantics.
    check({0xa9bc7bfd, 0x910003fd, 0xf9000bf3, 0xaa0003f3, 0x3d800be0, 0xf9001be1,
           0x97ffffca, 0x3dc00be0, 0x6e218800, 0x3d800260, 0xfd401be1,
           low ? 0x4e081c01u : 0x4e181c01u, 0x9e660020, 0xf9400bf3, 0xa8c47bfd, kRet}, low);
  }
  declared.caller_inferred = true;
  check({0xa9bd7bfd, 0x910003fd, kLdrQ0_X0, 0xf9000bf3, 0xaa0103f3, 0x3d800be0,
         0x97ffffca, 0x3dc00be0, 0x6e218800, 0x3d800260, 0xf9400bf3, 0xa8c37bfd, kRet}, true, &lookup);

  // b8 has PHI(call,7) in X0, and doubles the same vector after UXTL.
  check({0xa9bd7bfd, 0x910003fd, 0xfd400000, 0x528000e0, 0xf9000bf3, 0xaa0103f3,
         0x2f10a400, 0x3d800020, 0x340000a2, 0x2a0203e0, 0x3d800be0, 0x97ffde79,
         0x3dc00be0, 0x4ea08400, 0x3d800660, 0xf9400bf3, 0xa8c37bfd, kRet}, false);

  // GCC -O2 loopstorernd returns the integer count after storing each vector.
  check({0xf100005f, 0x540001ed, 0xd1000443, 0xd2800002, 0xd342fc63, 0x91000463,
         0xd37cec64, 0xd503201f, 0x3ce26800, 0x6e218800, 0x3ca26820, 0x91004042,
         0xeb04005f, 0x54ffff61, 0xd37ef460, kRet, 0xd2800000, kRet}, false);
}

// REG-NEON-V0-POSTINDEX: tracing every STR Q0,[X1],#16 back to
// the entry X1 individually exhausted the return walk at 2,896 stores.
void test_postindex_return_cost(bool reload) {
  std::vector<uint8_t> output(16u << 20u), scratch(48u << 20u);
  for (auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display}) {
    uint32_t previous = 0;
    for (unsigned stores : {1450u, 2900u}) {
      std::vector<uint32_t> words(stores + 3u, 0x3c810420u);
      words.front() = 0x6e218800; // FRINTA V0.4S,V0.4S
      words[stores + 1u] = 0x91000440; // ADD X0,X2,#1
      words.back() = kRet;
      // REG-NEON-V0-POSTINDEX: a final disjoint LDR Q0,[X1] must
      // not retrace the entire writeback chain once per store.
      if (reload) words.insert(words.end() - 2, 0x3dc00020);
      hex::Arena oa, sa;
      oa.init_fixed(output.data(), output.size());
      sa.init_fixed(scratch.data(), scratch.size());
      hex::decompiler::WorkBudget budget{};
      budget.max_steps = 10000000u;
      IrV2Inputs in{};
      in.words = words.data();
      in.word_count = words.size();
      in.base_addr = 0x2000u;
      in.name = "postindex";
      in.name_len = 9;
      in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
      in.output_intent = intent;
      in.budget = &budget;
      IrV2Result out{};
      const auto status = decompile_arm64_ir_v2(oa, sa, in, &out);
      std::printf("postindex %u stores, reload %d, %u steps, status %d stage %d loss %u\n",
                  stores, reload, budget.steps_used, status, out.failed_stage, out.loss_flags);
      assert(status == HEX_OK && out.validate.ok && out.text && out.text_len);
      assert(!budget.exceeded && !out.loss_flags && budget.steps_used);
      assert(!previous || budget.steps_used <= previous * 5u / 2u);
      previous = budget.steps_used;
    }
  }
}

// Run the emitted .2S C with a dirty high half in both the source and
// destination. -0.5 and 2.5 exercise ties in all five modes, including -0.0.
void test_round_store() {
  namespace fs = std::filesystem;
  const auto old = fs::current_path();
  const auto path = native_exec::make_workspace("hex-frint-");
  assert(!path.empty());
  fs::current_path(path);
  std::ofstream source("rounding.c");
  source << "#include <stdint.h>\n";
  constexpr uint32_t ops[] = {0x0e218800, 0x0ea18800, 0x0e219800, 0x0ea19800, 0x2e218800};
  for (unsigned i = 0; i < 5; ++i) {
    const uint32_t words[] = {kLdrQ0_X0, ops[i], kStrQ0_X1, kRet};
    const std::string name = "round_lanes_" + std::to_string(i);
    source << decompile_check(words, name.c_str(), true) << '\n';
  }
  source << R"(
static int check(void (*round_lanes)(void*, void*), uint32_t lo, uint32_t hi) {
  uint32_t src[] = {0xbf000000, 0x40200000, 0x7f800000, 0xff800000};
  uint32_t dst[] = {1, 2, 3, 4};
  round_lanes(src, dst);
  return dst[0] != lo || dst[1] != hi || dst[2] || dst[3];
}
int main(void) {
  return check(round_lanes_0, 0x80000000, 0x40000000) ||
         check(round_lanes_1, 0x80000000, 0x40400000) ||
         check(round_lanes_2, 0xbf800000, 0x40000000) ||
         check(round_lanes_3, 0x80000000, 0x40000000) ||
         check(round_lanes_4, 0xbf800000, 0x40400000);
}
)";
  source.close();
  assert(source.good());
  // PR #10308: preserve the same single-compiler workflow as E2E.
  // "cc" is not guaranteed to be installed beside gcc/clang.
  const char* cc = native_exec::c_compiler();
  const int compiled = cc ? native_exec::run_argv({cc, "-std=c11", "-O2", "-fstrict-aliasing",
      "-Werror=int-conversion", "-Werror=return-type", "rounding.c", "-o", "rounding", "-lm", nullptr}) : -1;
  const int ran = compiled == 0 ? native_exec::run_argv({"./rounding", nullptr}) : -1;
  fs::current_path(old);
  fs::remove_all(path);
  assert(cc && "rounding test requires a C compiler (CC, clang, gcc or cc)");
  assert(compiled == 0);
  assert(ran == 0);
}

// #10308 / REG-NEON-SCALAR-COPY: use the real emitted helpers on
// allocated storage and unaligned byte arrays under strict aliasing.
void test_scalar_copy_octets() {
  namespace fs = std::filesystem;
  const auto old = fs::current_path();
  const auto dir = native_exec::make_workspace("hex-scalar-copy-");
  assert(!dir.empty());
  fs::current_path(dir);
  std::ofstream source("copy.c");
  const uint32_t s[] = {0x3dc00001u, 0xbd400020u, 0x0ea18400u, 0xbd000040u, kRet};
  const uint32_t d[] = {0x3dc00001u, 0xfd400020u, 0x0ea18400u, 0xfd000040u, kRet};
  source << "#include <stdint.h>\n" << decompile_check(s, "copy_s", true)
         << '\n' << decompile_check(d, "copy_d", true) << R"(
#include <stdlib.h>
#include <string.h>
static int verify(void) {
  void *dst = malloc(16);
  if (!dst) return 1;
  uint32_t zero[4] = {0};
  // Every octet value independently in each position; source-address and
  // value expressions for the helpers are evaluated exactly once.
  for (unsigned i = 0; i < 8; ++i) for (unsigned byte = 0; byte < 256; ++byte) {
    uint64_t bits = UINT64_C(0xa13579bd2468face) ^ ((uint64_t)byte << (8*i)), got;
    unsigned char narrow[10];
    memset(narrow, 0xab, sizeof narrow);
    double d; memcpy(&d, &bits, sizeof d);
    copy_d(zero, &d, dst);
    if (*(uint64_t*)dst != bits) return 2;
    unsigned ai = 0, vi = 0;
    __hex_a64_store_d(&narrow[1+ai++], (vi++, d));
    memcpy(&got, narrow+1, sizeof got);
    if (ai != 1 || vi != 1 || got != bits || narrow[0] != 0xab || narrow[9] != 0xab) return 3;
    if (i < 4) {
      uint32_t a = (uint32_t)bits, b;
      float f; memcpy(&f, &a, sizeof f);
      copy_s(zero, &f, dst);
      if (*(uint32_t*)dst != a) return 4;
      memset(narrow, 0xab, sizeof narrow); ai = vi = 0;
      __hex_a64_store_s(&narrow[1+ai++], (vi++, f));
      memcpy(&b, narrow+1, sizeof b);
      if (ai != 1 || vi != 1 || b != a || narrow[0] != 0xab || narrow[5] != 0xab) return 5;
    }
  }
  free(dst);
  return 0;
}
int main(void) {return verify();}
)";
  source.close();
  assert(source.good());
  const int status = std::system("gcc -std=c11 -O2 -fstrict-aliasing -fsanitize=alignment "
      "-fno-sanitize-recover=alignment -Werror copy.c -o s && ./s && "
      "clang -std=c11 -O2 -fstrict-aliasing -fsanitize=alignment "
      "-fno-sanitize-recover=alignment -Werror copy.c -o d && ./d");
  fs::current_path(old);
  fs::remove_all(dir);
  assert(status == 0);
}

}  // namespace

int main() {
  test_scalar_copy_octets();
  test_widen_add_sub();
  test_vector_rounding();
  test_declared_gp_vector_effects();
  test_round_helper_name_collisions();
  test_mixed_vector_returns();
  // #10308: even an integer-only return must evaluate FABD for FE_INVALID.
  const uint32_t discarded[] = {0x6ea1d402u, 0x52800020u, kRet};
  for (auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display}) {
    const char* text = decompile_check(discarded, "discarded", true, nullptr, 0u, nullptr, intent);
    const char* body = std::strstr(text, " discarded(");
    assert(body && std::strstr(body, "__hex_neon_fabd(32, 4, "));
  }
  test_postindex_return_cost(false);
  test_postindex_return_cost(true);
  test_round_store();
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
    decompile_check(w_bin, "fp_vec_binops", true, "__hex_neon_fp_binop(7, 32, 4, ", 0u, "__hex_neon_fabd");

    const uint32_t w_elem[] = {kFmulElemV0_2s, kFmlaElemV1_2d, kStrQ1_X1, kRet};
    decompile_check(w_elem, "fp_vec_elem", true, "__hex_neon_fp_elem");

    const uint32_t w_cmp[] = {kFcmeq0V0_4s, kFcmgtV0_4s, kFminnmV2_2d, kStrQ0_X0, kStrQ2_X1, kRet};
    decompile_check(w_cmp, "fp_vec_cmp_minmax", true, "__hex_neon_fp_binop");
  }

  // REG-NEON-FABD: exercise the decoder with every combination of the
  // non-register fields and all Rd/Rn/Rm choices on the valid forms.
  // Q=0, sz=1 is reserved and the scalar/half-precision encodings differ.
  {
    for (uint32_t key = 0; key < (1u << 17u); ++key) {
      const uint32_t word = ((key >> 6u) << 21u) | ((key & 63u) << 10u);
      const uint32_t opcode = word & 0xffe0fc00u;
      const bool expected = opcode == 0x2ea0d400u || opcode == 0x6ea0d400u || opcode == 0x6ee0d400u;
      DecInsn d{};
      const bool ok = decode_arm64_for_lifting(word, 0x2000u, 0x2000u, 1u, &d);
      assert((ok && d.kind == DEC_SIMD_BINOP && d.subop == SIMD_FABD) == expected);
      if (opcode == 0x2ee0d400u) assert(!ok);
    }
    const uint32_t reserved[] = {0x2ee0d400u, kRet};
    for (auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display})
      decompile_check(reserved, "reserved_fabd", false, nullptr, 0u, nullptr, intent);
    constexpr uint32_t forms[] = {0x2ea0d400u, 0x6ea0d400u, 0x6ee0d400u};
    for (uint32_t op : forms) {
      const bool q = (op & (1u << 30u)) != 0u;
      const auto arr = !q ? ARR_2S : (op & (1u << 22u)) ? ARR_2D : ARR_4S;
      for (uint32_t regs = 0; regs < (1u << 15u); ++regs) {
        const uint32_t word = op | (regs & 1023u) | ((regs >> 10u) << 16u);
        DecInsn d{};
        assert(decode_arm64_for_lifting(word, 0x2000u, 0x2000u, 1u, &d));
        assert(d.kind == DEC_SIMD_BINOP && d.subop == SIMD_FABD && d.flags == DEC_FLAG_FP_SIMD);
        assert(d.rd == (regs & 31u) && d.rn == ((regs >> 5u) & 31u) && d.rm == (regs >> 10u));
        assert(d.width == (q ? 128u : 64u) && d.vec_subview == (q ? VEC_SUB_Q : VEC_SUB_D));
        assert(d.vec_arrangement == arr);
      }

      // An in-place difference must consume the old V0, round at lane
      // width, then clear each sign bit. Compare the live SSA graph.
      const uint32_t words[] = {kLdrQ0_X0, 0x3dc00021u, op | (1u << 16u), 0x3d800040u, kRet};
      hex::Arena arena;
      arena.init_fixed(g_scratch, sizeof(g_scratch));
      SsaFunction fn{};
      assert(build_and_optimize_arm64_ssa(arena, words, 5u, 0x2000u, nullptr, &fn) == HEX_OK);
      uint32_t diff = kNoVal;
      for (uint32_t i = 0; i < fn.num_insts; ++i) {
        const auto& ins = fn.insts[i];
        if (ins.dead || ins.pc != 0x2008u) continue;
        assert(ins.op == OP_NEON_INTRINSIC && ins.vec_arrangement == arr && ins.width == (q ? 128u : 64u));
        assert(ins.subop == IR_NEON_FABD && diff == kNoVal);
        assert(ins.src0 < i && ins.src1 < i && ins.src2 == kNoVal);
        assert(fn.insts[ins.src0].pc == 0x2000u && fn.insts[ins.src1].pc == 0x2004u);
        diff = i;
      }
      assert(diff != kNoVal);
      decompile_check(words, "fabd", true, !q ? "__hex_neon_fabd(32, 2, " :
                       arr == ARR_2D ? "__hex_neon_fabd(64, 2, " : "__hex_neon_fabd(32, 4, ",
                       0u, "__hex_neon_fp_binop");
    }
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

  // REG-NEON-SCALAR-COPY: a scalar S/D view can carry integer lanes.
  // Reading a uint32_t array through float* and writing it back under
  // -O2 -fstrict-aliasing can leave the old destination visible.
  {
    // LDR Q1,[X0]; LDR S0,[X1]; ADD V0.2S,V0.2S,V1.2S; STR S0,[X2].
    const uint32_t s[] = {0x3dc00001u, 0xbd400020u, 0x0ea18400u, 0xbd000040u, kRet};
    // #10308 review 5120583455: accepting any of these names would
    // let the prelude expand or hide a function in its own definition.
    for (const char* name : {"__hex_a64_load_s", "HEX_A64_LOAD_S", "__hex_a64_store_s", "HEX_A64_STORE_S"})
      decompile_check(s, name, false);
    decompile_check(s, "__hex_a64_load_d", true);  // unused D helper is not reserved
    decompile_check(s, "copy_s", true, " = __hex_a64_load_s(", 0u, "__hex_a64_load_d(");
    decompile_check(s, "copy_s", true, "    __hex_a64_store_s(", 0u, "__hex_a64_store_d(");
    decompile_check(s, "copy_s", true, "#ifndef HEX_A64_LOAD_S", 0u, "static inline float __hex_a64_load_s(");
    decompile_check(s, "copy_s", true, "#define __hex_a64_load_s(p) (*(float *)__builtin_memcpy(&(float){0}, (p), 4))");
    decompile_check(s, "copy_s", true, "__hex_args.out[__hex_i] = (unsigned char)", 0u, "__builtin_memcpy((p), &(float)");
    const uint32_t d[] = {0x3dc00001u, 0xfd400020u, 0x0ea18400u, 0xfd000040u, kRet};
    for (const char* name : {"__hex_a64_load_d", "HEX_A64_LOAD_D", "__hex_a64_store_d", "HEX_A64_STORE_D"})
      decompile_check(d, name, false);
    decompile_check(d, "__hex_a64_load_s", true);
    decompile_check(d, "copy_d", true, " = __hex_a64_load_d(", 0u, "__hex_a64_load_s(");
    decompile_check(d, "copy_d", true, "    __hex_a64_store_d(", 0u, "__hex_a64_store_s(");
    decompile_check(d, "copy_d", true, "#ifndef HEX_A64_LOAD_D", 0u, "static inline double __hex_a64_load_d(");
    decompile_check(d, "copy_d", true, "#define __hex_a64_load_d(p) (*(double *)__builtin_memcpy(&(double){0}, (p), 8))");
    decompile_check(d, "copy_d", true, "__hex_args.out[__hex_i] = (unsigned char)", 0u, "__builtin_memcpy((p), &(double)");
  }

  // An ordinary scalar FP function has no SIMD copy prelude.
  {
    const uint32_t scalar[] = {0xfd400000u, kFaddD0D0D1, kRet};
    decompile_check(scalar, "scalar_fp", true, "double", 0u, "__hex_a64_load_d(");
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
    decompile_check(w_call_q0_ambig, "q_load_vector_call_ret_ambig", true,
                    "hex_vec128_t",
                    HEX_DECOMP_LOSS_UNSUPPORTED_INSN | HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }

  std::printf("test_arm64_neon_fp_struct_ldst_native: all tests passed\n");
  return 0;
}
