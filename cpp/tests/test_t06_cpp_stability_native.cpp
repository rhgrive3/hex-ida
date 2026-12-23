#undef NDEBUG
#include <cassert>
#include <cstdint>
#include <cstdio>

#include "../include/hex_deobf.hpp"
#include "../src/cfg/cfg_engine.hpp"

extern "C" HexStatus hex_arm64_emu_set_gpr_init_mask(const void* state, uint32_t mask);

static void encode_le32(uint8_t* dst, uint32_t word) {
  dst[0] = static_cast<uint8_t>(word & 0xFFu);
  dst[1] = static_cast<uint8_t>((word >> 8) & 0xFFu);
  dst[2] = static_cast<uint8_t>((word >> 16) & 0xFFu);
  dst[3] = static_cast<uint8_t>((word >> 24) & 0xFFu);
}

static void test_cfg_idom_intersect_guards() {
  // 1. Self-loop in idom: idom[1]=1 with rank[1]=2 > rank[0]=0 -> must terminate with -1
  {
    const int32_t idom[] = {0, 1};
    const int32_t rank[] = {0, 2};
    const int32_t r1 = hex::cfg::idom_intersect(2u, idom, rank, 1, 0);
    const int32_t r2 = hex::cfg::idom_intersect(2u, idom, rank, 0, 1);
    assert(r1 == -1);
    assert(r2 == -1);
    (void)r1;
    (void)r2;
  }

  // 2. Multi-node cycle in idom: 1 -> 2 -> 1 with both ranks > rank[0]
  {
    const int32_t idom[] = {0, 2, 1};
    const int32_t rank[] = {0, 2, 3};
    const int32_t r1 = hex::cfg::idom_intersect(3u, idom, rank, 2, 0);
    const int32_t r2 = hex::cfg::idom_intersect(3u, idom, rank, 0, 2);
    assert(r1 == -1);
    assert(r2 == -1);
    (void)r1;
    (void)r2;
  }

  // 3. Equal ranks on distinct nodes -> non-progress, return -1 immediately
  {
    const int32_t idom[] = {0, 0, 0};
    const int32_t rank[] = {0, 2, 2};
    const int32_t r1 = hex::cfg::idom_intersect(3u, idom, rank, 1, 2);
    assert(r1 == -1);
    (void)r1;
  }

  // 4. Out-of-bounds indices & null/empty/unranked inputs -> no OOB read, return -1
  {
    const int32_t idom[] = {0, 99, -1};
    const int32_t rank[] = {0, 2, -1};
    const int32_t r1 = hex::cfg::idom_intersect(0u, idom, rank, 0, 0);
    const int32_t r2 = hex::cfg::idom_intersect(3u, nullptr, rank, 0, 0);
    const int32_t r3 = hex::cfg::idom_intersect(3u, idom, nullptr, 0, 0);
    const int32_t r4 = hex::cfg::idom_intersect(3u, idom, rank, -1, 0);
    const int32_t r5 = hex::cfg::idom_intersect(3u, idom, rank, 0, 3);
    const int32_t r6 = hex::cfg::idom_intersect(3u, idom, rank, 1, 0);  // idom[1]=99 OOB
    const int32_t r7 = hex::cfg::idom_intersect(3u, idom, rank, 2, 0);  // rank[2]=-1 unranked
    assert(r1 == -1 && r2 == -1 && r3 == -1 && r4 == -1 && r5 == -1 && r6 == -1 && r7 == -1);
    (void)r1; (void)r2; (void)r3; (void)r4; (void)r5; (void)r6; (void)r7;
  }

  // 5. Valid dominator tree intersection:
  //    0 -> 1 -> 2, 1 -> 3 => intersect(2, 3) == 1, intersect(2, 0) == 0, intersect(3, 3) == 3
  {
    const int32_t idom[] = {0, 0, 1, 1};
    const int32_t rank[] = {0, 1, 2, 3};
    const int32_t r1 = hex::cfg::idom_intersect(4u, idom, rank, 2, 3);
    const int32_t r2 = hex::cfg::idom_intersect(4u, idom, rank, 3, 2);
    const int32_t r3 = hex::cfg::idom_intersect(4u, idom, rank, 2, 0);
    const int32_t r4 = hex::cfg::idom_intersect(4u, idom, rank, 3, 3);
    assert(r1 == 1 && r2 == 1 && r3 == 0 && r4 == 3);
    (void)r1; (void)r2; (void)r3; (void)r4;
  }

  // 6. Large n where (n * 2u + 4u) would wrap in uint32_t: must still traverse
  //    a valid chain of length > 4 without hitting wrapped step budget.
  {
    const int32_t idom[] = {0, 0, 1, 2, 3, 4, 5, 6};
    const int32_t rank[] = {0, 1, 2, 3, 4, 5, 6, 7};
    const int32_t r1 = hex::cfg::idom_intersect(0x80000000u, idom, rank, 7, 0);
    assert(r1 == 0);
    (void)r1;
  }
}

static void test_cfg_valid_diamond_and_loop_regression() {
  uint8_t buf[64 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));

  // Diamond CFG: 0 -> {1, 2}, 1 -> 3, 2 -> 3
  {
    const uint32_t succ_off[] = {0, 2, 3, 4, 4};
    const int32_t succ_dst[] = {1, 2, 3, 3};
    HexCfgResult res{};
    const HexStatus st = hex_cfg_analyze_arena(arena, 4u, succ_off, succ_dst, 0, nullptr, &res);
    assert(st == HEX_OK);
    (void)st;
    assert(res.idom[0] == -1);
    assert(res.idom[1] == 0);
    assert(res.idom[2] == 0);
    assert(res.idom[3] == 0);
  }

  // Loop CFG: 0 -> 1, 1 -> {2, 3}, 2 -> 1
  {
    arena.reset();
    const uint32_t succ_off[] = {0, 1, 3, 4, 4};
    const int32_t succ_dst[] = {1, 2, 3, 1};
    HexCfgResult res{};
    const HexStatus st = hex_cfg_analyze_arena(arena, 4u, succ_off, succ_dst, 0, nullptr, &res);
    assert(st == HEX_OK);
    (void)st;
    assert(res.idom[0] == -1);
    assert(res.idom[1] == 0);
    assert(res.idom[2] == 1);
    assert(res.idom[3] == 1);
  }
}

static void test_shadow_capacity_release_and_zero_value_states() {
  // add x0, x0, #7; ret
  const uint32_t prog[] = {
      0x91001C00u,  // add x0, x0, #7
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  encode_le32(code + 0, prog[0]);
  encode_le32(code + 4, prog[1]);

  constexpr uint32_t kCap = 16u;
  HexArm64EmuState states[kCap + 2u]{};

  // Fill all 16 slots and mark zero-valued x0 as initialized.
  for (uint32_t i = 0u; i < kCap; ++i) {
    const HexStatus init_st = hex_arm64_emu_init(&states[i], 0x1000u, 0x1000u, sizeof(code), 16u);
    assert(init_st == HEX_OK);
    (void)init_st;
    const HexStatus mask_st = hex_arm64_emu_set_gpr_init_mask(&states[i], 1u << 0);
    assert(mask_st == HEX_OK);
    (void)mask_st;
    assert(states[i].x[0] == 0ULL);
  }

  // Re-initializing an already active slot must succeed and reuse its own slot.
  {
    const HexStatus init_st = hex_arm64_emu_init(&states[0], 0x1000u, 0x1000u, sizeof(code), 16u);
    assert(init_st == HEX_OK);
    (void)init_st;
    const HexStatus mask_st = hex_arm64_emu_set_gpr_init_mask(&states[0], 1u << 0);
    assert(mask_st == HEX_OK);
    (void)mask_st;
  }

  // 17th concurrent state (both v1 and v2) must fail with HEX_ERR_RESOURCE_LIMIT
  // without mutating the rejected state or evicting any active slot.
  states[kCap].pc = 0xDEADBEEFULL;
  const HexStatus over_v1_st = hex_arm64_emu_init(&states[kCap], 0x1000u, 0x1000u, sizeof(code), 16u);
  assert(over_v1_st == HEX_ERR_RESOURCE_LIMIT);
  (void)over_v1_st;
  assert(states[kCap].pc == 0xDEADBEEFULL);

  HexArm64EmuStateV2 extra_v2{};
  const HexStatus over_v2_st = hex_arm64_emu_init_v2(&extra_v2, 0x1000u, 0x1000u, sizeof(code), 16u);
  assert(over_v2_st == HEX_ERR_RESOURCE_LIMIT);
  (void)over_v2_st;

  // Stepping an uninitialized state must fail closed with HEX_ERR_INVALID_ARG.
  const HexStatus step_uninit_st = hex_arm64_emu_step(&states[kCap], code, sizeof(code));
  assert(step_uninit_st == HEX_ERR_INVALID_ARG);
  (void)step_uninit_st;

  // All 16 active states must retain their zero-valued x0 init bit and produce x0 == 7.
  for (uint32_t i = 0u; i < kCap; ++i) {
    const HexStatus run_st = hex_arm64_emu_run(&states[i], code, sizeof(code));
    assert(run_st == HEX_OK);
    (void)run_st;
    assert(states[i].x[0] == 7ULL);
  }

  // Release invalid/null pointers must fail cleanly.
  const HexStatus rel_null_st = hex_arm64_emu_release(nullptr);
  assert(rel_null_st == HEX_ERR_INVALID_ARG);
  (void)rel_null_st;
  const HexStatus rel_invalid_st = hex_arm64_emu_release(&states[kCap]);
  assert(rel_invalid_st == HEX_ERR_INVALID_ARG);
  (void)rel_invalid_st;

  // Release slot 0; double release must fail cleanly; stepping released state must fail closed.
  const HexStatus rel0_st = hex_arm64_emu_release(&states[0]);
  assert(rel0_st == HEX_OK);
  (void)rel0_st;
  const HexStatus rel0_dup_st = hex_arm64_emu_release(&states[0]);
  assert(rel0_dup_st == HEX_ERR_INVALID_ARG);
  (void)rel0_dup_st;
  states[0].halted = 0u;
  states[0].pc = 0x1000u;
  const HexStatus step_rel_st = hex_arm64_emu_step(&states[0], code, sizeof(code));
  assert(step_rel_st == HEX_ERR_INVALID_ARG);
  (void)step_rel_st;

  // Now the 17th state can reuse the released slot and MUST start with a clean init mask
  // (no leaked x0 init bit from states[0] -> reading x0 without seeding must fault).
  const HexStatus reuse_init_st = hex_arm64_emu_init(&states[kCap], 0x1000u, 0x1000u, sizeof(code), 16u);
  assert(reuse_init_st == HEX_OK);
  (void)reuse_init_st;
  const HexStatus uninit_st = hex_arm64_emu_run(&states[kCap], code, sizeof(code));
  assert(uninit_st == HEX_ERR_RESOURCE_LIMIT);
  (void)uninit_st;
  assert(states[kCap].fault_code == HEX_ARM64_FAULT_MEM_OOB);

  // Release remaining active slots and verify a full fresh batch of 16 v2 states succeeds.
  for (uint32_t i = 1u; i < kCap; ++i) {
    const HexStatus rel_st = hex_arm64_emu_release(&states[i]);
    assert(rel_st == HEX_OK);
    (void)rel_st;
  }
  const HexStatus rel_extra_st = hex_arm64_emu_release(&states[kCap]);
  assert(rel_extra_st == HEX_OK);
  (void)rel_extra_st;

  HexArm64EmuStateV2 v2_states[kCap]{};
  for (uint32_t i = 0u; i < kCap; ++i) {
    const HexStatus init_st = hex_arm64_emu_init_v2(&v2_states[i], 0x1000u, 0x1000u, sizeof(code), 16u);
    assert(init_st == HEX_OK);
    (void)init_st;
    const HexStatus mask_st = hex_arm64_emu_set_gpr_init_mask(&v2_states[i], 1u << 0);
    assert(mask_st == HEX_OK);
    (void)mask_st;
  }
  const HexStatus over_v2_batch_st = hex_arm64_emu_init_v2(&extra_v2, 0x1000u, 0x1000u, sizeof(code), 16u);
  assert(over_v2_batch_st == HEX_ERR_RESOURCE_LIMIT);
  (void)over_v2_batch_st;
  for (uint32_t i = 0u; i < kCap; ++i) {
    const HexStatus run_st = hex_arm64_emu_run_v2(&v2_states[i], code, sizeof(code));
    assert(run_st == HEX_OK);
    (void)run_st;
    assert(v2_states[i].x[0] == 7ULL);
    const HexStatus rel_st = hex_arm64_emu_release(&v2_states[i]);
    assert(rel_st == HEX_OK);
    (void)rel_st;
  }
}

static void test_deobf_eval_propagates_resource_limit() {
  const uint32_t prog[] = {
      0x54000040u,  // b.eq +8
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  encode_le32(code + 0, prog[0]);
  encode_le32(code + 4, prog[1]);

  constexpr uint32_t kCap = 16u;
  HexArm64EmuState states[kCap]{};
  for (uint32_t i = 0u; i < kCap; ++i) {
    const HexStatus init_st = hex_arm64_emu_init(&states[i], 0x1000u, 0x1000u, sizeof(code), 16u);
    assert(init_st == HEX_OK);
    (void)init_st;
  }

  HexOpaqueBranchResult opaque_out{};
  const HexStatus opaque_st =
      hex_deobf_eval_opaque_branch(code, sizeof(code), 0x1000u, 0x1000u, 0x1000u, 16u, &opaque_out);
  assert(opaque_st == HEX_ERR_RESOURCE_LIMIT);
  (void)opaque_st;

  HexIndirectTargetResult indirect_out{};
  const HexStatus indirect_st =
      hex_deobf_resolve_indirect_target(code, sizeof(code), 0x1000u, 0x1000u, 0x2000u, 16u, &indirect_out);
  assert(indirect_st == HEX_ERR_RESOURCE_LIMIT);
  (void)indirect_st;

  for (uint32_t i = 0u; i < kCap; ++i) {
    const HexStatus rel_st = hex_arm64_emu_release(&states[i]);
    assert(rel_st == HEX_OK);
    (void)rel_st;
  }
}

int main() {
  test_cfg_idom_intersect_guards();
  test_cfg_valid_diamond_and_loop_regression();
  test_shadow_capacity_release_and_zero_value_states();
  test_deobf_eval_propagates_resource_limit();
  std::puts("PASS: test_t06_cpp_stability_native");
  return 0;
}
