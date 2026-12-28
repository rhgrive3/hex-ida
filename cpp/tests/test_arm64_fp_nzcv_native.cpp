#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

namespace {
constexpr uint64_t kBase = 0x2000;
constexpr uint32_t kRet = 0xd65f03c0;
constexpr uint32_t kFcmpD0D1 = 0x1e612000;
constexpr uint32_t kFcmpeD0Zero = 0x1e602018;
constexpr uint32_t kFaddD0D0D1 = 0x1e612800;
constexpr uint32_t kFaddS0S0S1 = 0x1e212800;
uint8_t out_buf[1024 * 1024];
uint8_t scratch_buf[2 * 1024 * 1024];

template<size_t N>
std::string decompile(const uint32_t (&words)[N], const char* name, IrV2OutputIntent intent = IrV2OutputIntent::Display) {
  hex::Arena out;
  hex::Arena scratch;
  out.init_fixed(out_buf, sizeof(out_buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  IrV2Inputs in{};
  in.output_intent = intent;
  in.words = words;
  in.word_count = N;
  in.base_addr = kBase;
  in.name = name;
  in.name_len = std::strlen(name);
  IrV2Result result{};
  const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &result);
  if (status != HEX_OK) {
    std::fprintf(stderr, "validation: unhandled=%u undecl=%u unknown=%u void=%u phi=%u truncated=%u empty=%u\n",
                 result.validate.unhandled_op_count, result.validate.undeclared_ref_count,
                 result.validate.unknown_arg_count, result.validate.void_return_value_count,
                 result.validate.unassigned_phi_count, result.validate.truncated_count,
                 result.validate.empty_loop_body_count);
    std::fprintf(stderr, "%s: status %d stage %u; text: %.*s\n", name,
                 static_cast<int>(status), static_cast<unsigned>(result.failed_stage),
                 static_cast<int>(result.text_len), result.text ? result.text : "");
  }
  assert(status == HEX_OK);
  assert(result.loss_flags == 0u);
  assert(result.text != nullptr && result.text_len != 0u);
  return std::string(result.text, result.text_len);
}

void check_ssa() {
  hex::Arena scratch;
  SsaFunction fn{};
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  // FCMPE D0,#0; B.VS +12; return 1/2.
  const uint32_t words[] = {kFcmpeD0Zero, 0x54000066, 0x52800020, kRet, 0x52800040, kRet};
  assert(build_and_optimize_arm64_ssa(scratch, words, 6u, kBase, nullptr, &fn) == HEX_OK);
  bool found_compare = false;
  for (uint32_t i = 0; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || ins.op != OP_FP_CMP) continue;
    found_compare = true;
    assert(ins.subop == 3u);  // Immediate and signaling bits both retained.
    assert(ins.src1 != kNoVal && ins.src1 < fn.num_insts);
    const IrInst& zero = fn.insts[ins.src1];
    assert(!zero.dead && zero.op == OP_FP_MOV && zero.subop == FP_MOV_IMM);
    assert(zero.width == 64u && zero.imm == 0u);
  }
  assert(found_compare);
}

void check_c(bool emit) {
  auto output = [&](const std::string& c) {
    if (emit) std::fputs(c.c_str(), stdout);
  };
  for (unsigned cond = 0; cond < 14u; ++cond) {
    char name[32];
    std::snprintf(name, sizeof(name), "fp_cmp_%u", cond);
    const uint32_t words[] = {
        kFcmpD0D1, 0x54000060u | cond, 0x52800020, kRet, 0x52800040, kRet,
    };
    const auto c = decompile(words, name);
    assert(c.find("double fa1, double fa2") != std::string::npos);
    assert(c.find("fa1 - fa2") == std::string::npos);
    assert(c.find("return 1;") != std::string::npos);
    assert(c.find("return 2;") != std::string::npos);
    static const char* const predicates[] = {
        "fa1 == fa2", "fa1 != fa2", "!(fa1 < fa2)", "fa1 < fa2", "fa1 < fa2", "!(fa1 < fa2)",
        nullptr, nullptr, "!(fa1 <= fa2)", "fa1 <= fa2", "fa1 >= fa2", "!(fa1 >= fa2)",
        "fa1 > fa2", "!(fa1 > fa2)",
    };
    // Same fixture for FCMP S0,S1: no numeric conversion of register bits.
    char single_name[32];
    std::snprintf(single_name, sizeof(single_name), "fp_s_cmp_%u", cond);
    const uint32_t singles[] = {0x1e212000u, words[1], words[2], words[3], words[4], words[5]};
    const auto single = decompile(singles, single_name);
    assert(single.find("float fa1, float fa2") != std::string::npos);
    output(single);
    if (predicates[cond]) {
      const std::string branch = std::string("if (") + predicates[cond] + ")";
      assert(c.find(branch) != std::string::npos && single.find(branch) != std::string::npos);
      assert(c.find(" >> ") == std::string::npos);
      assert(c.find(" ? 6 : ") == std::string::npos);
    }
    // REG-FCMP-VALUE-PREDICATE (#10223): FCMP; CSET W0,cond; RET uses the
    // flags as a value. It kept the packed `3084 >> ...` lookup that the branch
    // form no longer has. A negated test swaps its arms, because a >= b is not
    // the same as !(a < b) when either operand is NaN.
    char value_name[32];
    std::snprintf(value_name, sizeof(value_name), "fp_value_%u", cond);
    const uint32_t values[] = {kFcmpD0D1, 0x1a9f07e0u | ((cond ^ 1u) << 12u), kRet};
    const auto value = decompile(values, value_name);
    output(value);
    if (predicates[cond]) {
      std::string expected = predicates[cond];
      if (expected[0] == '!') expected = expected.substr(2u, expected.size() - 3u) + " ? 0 : 1";
      expected = "return " + expected + ";";
      if (value.find(expected) == std::string::npos) std::fprintf(stderr, "%s", value.c_str());
      assert(value.find(expected) != std::string::npos);
      assert(value.find(" >> ") == std::string::npos);
    }
    if (cond == 12u) {
      const auto strict = decompile(words, "strict_fp_gt", IrV2OutputIntent::Recompile);
      assert(strict.find(" >> ") != std::string::npos); // exact strict pipeline unchanged.
    }
    output(c);
  }

  // Compare on either arm, then use the merged flags. The two arms must
  // write the same packed-flags variable on their own CFG edges.
  const uint32_t int_phi[] = {
      0x34000060, 0x7100003f, 0x14000002, 0x7100005f, 0x54000060,
      0x52800020, kRet, 0x52800040, kRet,
  };
  const auto int_c = decompile(int_phi, "int_flags_phi");
  assert(int_c.find("return 1;") != std::string::npos);
  assert(int_c.find("return 2;") != std::string::npos);
  output(int_c);

  // The taken arm goes straight to the join; its PHI copy must not execute
  // as part of the fallthrough arm before the second CMP.
  const uint32_t critical_edge[] = {
      0x7100005f, 0x34000040, 0x7100003f, 0x54000060,
      0x52800020, kRet, 0x52800040, kRet,
  };
  output(decompile(critical_edge, "critical_flags_phi"));

  // Mixed FP/int flags should satisfy the same PHI contract.
  const uint32_t mixed_phi[] = {
      0x34000060, kFcmpD0D1, 0x14000002, 0x7100005f, 0x54000066,
      0x52800020, kRet, 0x52800040, kRet,
  };
  const auto mixed_c = decompile(mixed_phi, "mixed_flags_phi");
  assert(mixed_c.find("double fa1, double fa2") != std::string::npos);
  output(mixed_c);

  const uint32_t cmp_zero[] = {kFcmpeD0Zero, 0x54000066, 0x52800020, kRet, 0x52800040, kRet};
  output(decompile(cmp_zero, "fp_cmp_zero"));
  const uint32_t add64[] = {kFaddD0D0D1, kRet};
  const auto c64 = decompile(add64, "fp_add64");
  assert(c64.find("double fp_add64(double fa1, double fa2)") != std::string::npos);
  assert(c64.find("return fa1 + fa2;") != std::string::npos);
  output(c64);
  const uint32_t add32[] = {kFaddS0S0S1, kRet};
  const auto c32 = decompile(add32, "fp_add32");
  assert(c32.find("float fp_add32(float fa1, float fa2)") != std::string::npos);
  assert(c32.find("return fa1 + fa2;") != std::string::npos);
  output(c32);

  // FADD D0,D0,D1; STR D0,[X0]; RET: v0 is caller-saved scratch for
  // this store. A register residue alone does not justify an FP signature.
  const uint32_t store[] = {kFaddD0D0D1, 0xfd000000u, kRet};
  const auto c_store = decompile(store, "fp_store");
  assert(c_store.find("void fp_store(") != std::string::npos);
  assert(c_store.find("return v") == std::string::npos);
  assert(c_store.find("fa1 + fa2") != std::string::npos);
  output(c_store);
}
}  // namespace

int main(int argc, char** argv) {
  check_ssa();
  check_c(argc == 2 && std::strcmp(argv[1], "--emit") == 0);
}
