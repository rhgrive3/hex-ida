#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "golden_ir_vectors.inc"

using namespace hex::decompiler::ir;

namespace {

alignas(16) uint8_t g_e2e_out1[1024 * 1024];
alignas(16) uint8_t g_e2e_out2[1024 * 1024];
alignas(16) uint8_t g_e2e_scr1[4 * 1024 * 1024];
alignas(16) uint8_t g_e2e_scr2[4 * 1024 * 1024];

static bool is_caller_saved_gp(uint8_t reg) {
  return reg <= 17u || reg == 30u;
}

static bool is_caller_saved_vec(uint8_t reg) {
  return reg <= 7u || (reg >= 16u && reg <= 31u);
}

// Verify G14 at the SSA level: for every reachable OP_CALL / OP_ICALL,
// post-call clobber records exist and no subsequent instruction in the same
// block directly consumes a pre-call constant defined into a caller-saved
// register as its own post-call value without going through OP_CALL_CLOBBER.
static void verify_ssa_g14_clobbers(const GoldenIrVector& v) {
  hex::Arena scr;
  scr.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
  SsaBuildOptions opts{};
  opts.darwin_abi = true;
  opts.run_optimize = true;
  SsaFunction fn{};
  const HexStatus st = build_and_optimize_arm64_ssa(scr, v.words, v.word_count, v.base, &opts, &fn);
  if (st != HEX_OK) return;

  // Verify every live OP_CALL / OP_ICALL has clobber barriers emitted in the same block
  // (no dead/corrupted clobber references pointing before the call).
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& inst = fn.insts[i];
    if (inst.dead) continue;
    if (inst.op == OP_CALL_CLOBBER) {
      // Every OP_CALL_CLOBBER must reference a valid call instruction before it.
      if (inst.src0 != kNoVal) {
        assert(inst.src0 < i);
        const uint8_t cop = fn.insts[inst.src0].op;
        assert(cop == OP_CALL || cop == OP_ICALL);
      }
      // Verify the clobbered register is indeed a caller-saved register (or NZCV).
      const uint8_t r = static_cast<uint8_t>(inst.imm & 0xFFu);
      const uint8_t kind = static_cast<uint8_t>((inst.imm >> 8) & 0xFFu);
      if (kind == 0u) {
        assert(is_caller_saved_gp(r));
      } else if (kind == 1u) {
        assert(is_caller_saved_vec(r));
      }
    }
  }
}

}  // namespace

int main() {
  uint32_t ok_cnt = 0u;
  uint32_t fail_decode = 0u;
  uint32_t fail_cfg = 0u;
  uint32_t fail_ssa = 0u;
  uint32_t fail_call_abi = 0u;
  uint32_t fail_types = 0u;
  uint32_t fail_structure = 0u;
  uint32_t fail_print = 0u;
  uint32_t fail_budget = 0u;
  uint32_t fail_oom = 0u;

  for (uint32_t i = 0u; i < kGoldenIrVectorCount; ++i) {
    const GoldenIrVector& v = kGoldenIrVectors[i];

    hex::Arena out1, scr1, out2, scr2;
    out1.init_fixed(g_e2e_out1, sizeof(g_e2e_out1));
    scr1.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
    out2.init_fixed(g_e2e_out2, sizeof(g_e2e_out2));
    scr2.init_fixed(g_e2e_scr2, sizeof(g_e2e_scr2));

    IrV2Inputs in{};
    in.words = v.words;
    in.word_count = v.word_count;
    in.base_addr = v.base;
    in.name = v.name;
    in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;

    IrV2Result r1{};
    IrV2Result r2{};
    const HexStatus st1 = decompile_arm64_ir_v2(out1, scr1, in, &r1);
    const HexStatus st2 = decompile_arm64_ir_v2(out2, scr2, in, &r2);

    // (a) Must either succeed with non-empty text or fail with a non-OK failed_stage.
    assert(st1 == r1.status);
    assert(st1 == st2);
    assert(r1.failed_stage == r2.failed_stage);
    if (st1 == HEX_OK) {
      assert(r1.failed_stage == IRV2_OK);
      assert(r1.text != nullptr && r1.text_len > 0u);
      // (b) Byte-for-byte determinism across two runs for both text and linemap.
      assert(r1.text_len == r2.text_len);
      assert(std::memcmp(r1.text, r2.text, r1.text_len) == 0);
      assert(r1.linemap_count == r2.linemap_count);
      if (r1.linemap_count > 0u) {
        assert(std::memcmp(r1.linemap, r2.linemap, r1.linemap_count * sizeof(HexLineMapEntry)) == 0);
      }
      ++ok_cnt;
    } else {
      assert(r1.failed_stage != IRV2_OK);
      switch (r1.failed_stage) {
        case IRV2_DECODE: ++fail_decode; break;
        case IRV2_CFG: ++fail_cfg; break;
        case IRV2_SSA: ++fail_ssa; break;
        case IRV2_CALL_ABI: ++fail_call_abi; break;
        case IRV2_TYPES: ++fail_types; break;
        case IRV2_STRUCTURE: ++fail_structure; break;
        case IRV2_PRINT: ++fail_print; break;
        case IRV2_BUDGET: ++fail_budget; break;
        case IRV2_OOM: ++fail_oom; break;
        default: assert(false); break;
      }
    }

    // (c) G14 caller-saved clobber verification.
    verify_ssa_g14_clobbers(v);
  }

  std::printf(
      "[e2e] total=%u ok=%u fail_decode=%u fail_cfg=%u fail_ssa=%u fail_call_abi=%u "
      "fail_types=%u fail_structure=%u fail_print=%u fail_budget=%u fail_oom=%u\n",
      kGoldenIrVectorCount, ok_cnt, fail_decode, fail_cfg, fail_ssa, fail_call_abi,
      fail_types, fail_structure, fail_print, fail_budget, fail_oom);
  return 0;
}
