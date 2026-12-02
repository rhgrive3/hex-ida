#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../src/decompiler/ir/ir_shadow.hpp"

using namespace hex::decompiler::ir;

// -----------------------------------------------------------------------------
// Static ABI & Flag Collision Verification
// -----------------------------------------------------------------------------

static_assert(sizeof(HexIrShadowStats) == 168u, "HexIrShadowStats ABI size must be 168 bytes");
static_assert(alignof(HexIrShadowStats) == 8u, "HexIrShadowStats ABI alignment must be 8 bytes");
static_assert(offsetof(HexIrShadowStats, magic) == 0u);
static_assert(offsetof(HexIrShadowStats, version) == 4u);
static_assert(offsetof(HexIrShadowStats, size) == 8u);
static_assert(offsetof(HexIrShadowStats, total_runs) == 12u);
static_assert(offsetof(HexIrShadowStats, succeeded) == 16u);
static_assert(offsetof(HexIrShadowStats, failed) == 20u);
static_assert(offsetof(HexIrShadowStats, last_status) == 24u);
static_assert(offsetof(HexIrShadowStats, last_reason) == 28u);
static_assert(offsetof(HexIrShadowStats, last_node_count) == 32u);
static_assert(offsetof(HexIrShadowStats, last_work_used) == 36u);
static_assert(offsetof(HexIrShadowStats, tier_runs) == 40u);
static_assert(offsetof(HexIrShadowStats, tier_succeeded) == 104u);

static_assert(HEX_EMIT_FLAG_IR_SHADOW == (1u << 8u));
static_assert((HEX_EMIT_FLAG_IR_SHADOW & HEX_EMIT_FLAG_JS_PARITY) == 0u);
static_assert((HEX_EMIT_FLAG_IR_SHADOW & HEX_EMIT_FLAG_DISABLE_IR_PIPELINE) == 0u);
static_assert((HEX_EMIT_FLAG_IR_SHADOW & HEX_EMIT_FLAG_SWIFT_ABI) == 0u);

namespace {

static constexpr uint64_t kBase = 0x10000ULL;

static constexpr uint32_t kAddX0Imm1 = 0x91000400u;   // ADD X0, X0, #1
static constexpr uint32_t kSubsX1Imm1 = 0xF1000421u;  // SUBS X1, X1, #1
static constexpr uint32_t kBneMinus8 = 0x54FFFFC1u;   // B.NE -8 (pc-8)
static constexpr uint32_t kCbzX0Plus8 = 0xB4000040u;  // CBZ X0, +8
static constexpr uint32_t kBPlus8 = 0x14000002u;      // B +8
static constexpr uint32_t kMovzX0_42 = 0xD2800540u;   // MOVZ X0, #42
static constexpr uint32_t kRet = 0xD65F03C0u;         // RET
static constexpr uint32_t kNop = 0xD503201Fu;         // NOP
static constexpr uint32_t kInvalidWord = 0xFFFFFFFFu; // Unallocated ARM64 encoding

static void test_reset_and_null_guard() {
  hex_engine_ir_shadow_reset();

  assert(hex_engine_ir_shadow_stats(nullptr) == HEX_ERR_INVALID_ARG);

  HexIrShadowStats st{};
  std::memset(&st, 0xAA, sizeof(st));
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.magic == HEX_IR_SHADOW_STATS_MAGIC);
  assert(st.version == HEX_IR_SHADOW_STATS_VERSION);
  assert(st.size == sizeof(HexIrShadowStats));
  assert(st.total_runs == 0u);
  assert(st.succeeded == 0u);
  assert(st.failed == 0u);
  assert(st.last_status == static_cast<int32_t>(HEX_OK));
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_OK));
  assert(st.last_node_count == 0u);
  assert(st.last_work_used == 0u);
  for (uint32_t i = 0u; i < HEX_IR_SHADOW_MAX_TIERS; ++i) {
    assert(st.tier_runs[i] == 0u);
    assert(st.tier_succeeded[i] == 0u);
  }
}

static void test_arena_scope_rewind_and_isolation() {
  hex_engine_ir_shadow_reset();

  alignas(16) uint8_t scratch_buf[256u * 1024u];
  hex::Arena scratch;
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));

  // Pre-allocate caller data in scratch to confirm ArenaScope preserves it.
  uint8_t* caller_guard = scratch.alloc<uint8_t>(64u);
  assert(caller_guard != nullptr);
  std::memset(caller_guard, 0x5Au, 64u);
  const size_t pre_used = scratch.used();
  assert(pre_used >= 64u);

  // 1. Successful diamond + loop CFG probe.
  const uint32_t diamond_prog[] = {
      kCbzX0Plus8,   // 0: if x0 == 0 goto 2
      kAddX0Imm1,    // 1: x0 += 1
      kBPlus8,       // 2: goto 4
      kMovzX0_42,    // 3: reached via loop backedge from 5
      kSubsX1Imm1,   // 4: loop body: x1 -= 1
      kBneMinus8,    // 5: if != 0 goto 3
      kRet,          // 6: ret
  };
  const HexStatus ok_st = run_ir_shadow_probe(
      scratch, 0, diamond_prog, static_cast<uint32_t>(sizeof(diamond_prog) / 4u), kBase);
  assert(ok_st == HEX_OK);
  assert(scratch.used() == pre_used);

  for (size_t i = 0u; i < 64u; ++i) {
    assert(caller_guard[i] == 0x5Au);
  }

  HexIrShadowStats st{};
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.total_runs == 1u);
  assert(st.succeeded == 1u);
  assert(st.failed == 0u);
  assert(st.last_status == static_cast<int32_t>(HEX_OK));
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_OK));
  assert(st.last_node_count == 7u);
  assert(st.last_work_used > 0u);

  // 2. Decode unsupported failure still rewinds scratch.
  const uint32_t bad_prog[] = {kAddX0Imm1, kInvalidWord, kRet};
  assert(run_ir_shadow_probe(scratch, 1, bad_prog, 3u, kBase) == HEX_ERR_UNSUPPORTED);
  assert(scratch.used() == pre_used);
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.last_status == static_cast<int32_t>(HEX_ERR_UNSUPPORTED));
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_DECODE_UNSUPPORTED));
  assert(st.last_node_count == 1u);

  // 3. Invalid argument failure still rewinds scratch.
  assert(run_ir_shadow_probe(scratch, 2, nullptr, 4u, kBase) == HEX_ERR_INVALID_ARG);
  assert(scratch.used() == pre_used);
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_INVALID_ARG));

  assert(run_ir_shadow_probe(scratch, 2, diamond_prog, 0u, kBase) == HEX_ERR_INVALID_ARG);
  assert(scratch.used() == pre_used);

  assert(run_ir_shadow_probe(scratch, 2, diamond_prog, 2u, UINT64_MAX - 4ULL) == HEX_ERR_INVALID_ARG);
  assert(scratch.used() == pre_used);

  // 4. Budget exceeded failure (> kShadowMaxWords) still rewinds scratch.
  assert(run_ir_shadow_probe(scratch, 3, diamond_prog, kShadowMaxWords + 1u, kBase) == HEX_ERR_RESOURCE_LIMIT);
  assert(scratch.used() == pre_used);
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.last_status == static_cast<int32_t>(HEX_ERR_RESOURCE_LIMIT));
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED));

  // 5. CFG block limit exceeded (> kShadowMaxBlocks) still rewinds scratch.
  uint32_t many_blocks[kShadowMaxBlocks + 1u];
  for (uint32_t i = 0u; i < kShadowMaxBlocks + 1u; ++i) {
    many_blocks[i] = kRet;
  }
  assert(run_ir_shadow_probe(scratch, 4, many_blocks, kShadowMaxBlocks + 1u, kBase) == HEX_ERR_RESOURCE_LIMIT);
  assert(scratch.used() == pre_used);
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.last_status == static_cast<int32_t>(HEX_ERR_RESOURCE_LIMIT));
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_CFG_LIMIT));

  // 6. Tiny arena triggers SSA_OOM and rewinds cleanly.
  alignas(16) uint8_t tiny_buf[64u];
  hex::Arena tiny_scratch;
  tiny_scratch.init_fixed(tiny_buf, sizeof(tiny_buf));
  assert(tiny_scratch.used() == 0u);
  assert(run_ir_shadow_probe(tiny_scratch, 5, diamond_prog, 7u, kBase) == HEX_ERR_OOM);
  assert(tiny_scratch.used() == 0u);
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.last_status == static_cast<int32_t>(HEX_ERR_OOM));
  assert(st.last_reason == static_cast<uint32_t>(HEX_IR_SHADOW_REASON_SSA_OOM));

  // Caller guard bytes remain untouched after all failure paths.
  for (size_t i = 0u; i < 64u; ++i) {
    assert(caller_guard[i] == 0x5Au);
  }
}

static void test_all_tiers_accumulation_and_reset() {
  hex_engine_ir_shadow_reset();

  alignas(16) uint8_t scratch_buf[256u * 1024u];
  hex::Arena scratch;
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));

  const uint32_t ok_prog[] = {kAddX0Imm1, kNop, kRet};
  const uint32_t fail_prog[] = {kAddX0Imm1, kInvalidWord};

  uint32_t expected_total = 0u;
  uint32_t expected_ok = 0u;
  uint32_t expected_fail = 0u;

  for (int32_t tier = 0; tier < static_cast<int32_t>(HEX_IR_SHADOW_MAX_TIERS); ++tier) {
    const uint32_t ok_count = static_cast<uint32_t>(tier % 3) + 1u;
    for (uint32_t k = 0u; k < ok_count; ++k) {
      assert(run_ir_shadow_probe(scratch, tier, ok_prog, 3u, kBase) == HEX_OK);
      assert(scratch.used() == 0u);
      ++expected_total;
      ++expected_ok;
    }
    assert(run_ir_shadow_probe(scratch, tier, fail_prog, 2u, kBase) == HEX_ERR_UNSUPPORTED);
    assert(scratch.used() == 0u);
    ++expected_total;
    ++expected_fail;
  }

  // Out-of-range tiers must safely update totals without corrupting tier arrays.
  assert(run_ir_shadow_probe(scratch, -1, ok_prog, 3u, kBase) == HEX_OK);
  ++expected_total;
  ++expected_ok;
  assert(run_ir_shadow_probe(scratch, 16, fail_prog, 2u, kBase) == HEX_ERR_UNSUPPORTED);
  ++expected_total;
  ++expected_fail;

  HexIrShadowStats st{};
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.total_runs == expected_total);
  assert(st.succeeded == expected_ok);
  assert(st.failed == expected_fail);
  assert(st.total_runs == st.succeeded + st.failed);

  for (uint32_t tier = 0u; tier < HEX_IR_SHADOW_MAX_TIERS; ++tier) {
    const uint32_t ok_count = (tier % 3u) + 1u;
    assert(st.tier_runs[tier] == ok_count + 1u);
    assert(st.tier_succeeded[tier] == ok_count);
  }

  // Reset must zero all counters while preserving ABI header.
  hex_engine_ir_shadow_reset();
  assert(hex_engine_ir_shadow_stats(&st) == HEX_OK);
  assert(st.magic == HEX_IR_SHADOW_STATS_MAGIC);
  assert(st.version == HEX_IR_SHADOW_STATS_VERSION);
  assert(st.size == sizeof(HexIrShadowStats));
  assert(st.total_runs == 0u);
  assert(st.succeeded == 0u);
  assert(st.failed == 0u);
  for (uint32_t tier = 0u; tier < HEX_IR_SHADOW_MAX_TIERS; ++tier) {
    assert(st.tier_runs[tier] == 0u);
    assert(st.tier_succeeded[tier] == 0u);
  }
}

static void run_determinism_workload(hex::Arena& scratch, HexIrShadowStats* out) {
  hex_engine_ir_shadow_reset();

  const uint32_t straight[] = {kMovzX0_42, kAddX0Imm1, kRet};
  const uint32_t branchy[] = {kCbzX0Plus8, kAddX0Imm1, kRet, kMovzX0_42, kRet};
  const uint32_t bad[] = {kNop, kInvalidWord, kRet};

  assert(run_ir_shadow_probe(scratch, 0, straight, 3u, kBase) == HEX_OK);
  assert(run_ir_shadow_probe(scratch, 3, branchy, 5u, kBase + 0x100ULL) == HEX_OK);
  assert(run_ir_shadow_probe(scratch, 13, bad, 3u, kBase + 0x200ULL) == HEX_ERR_UNSUPPORTED);
  assert(run_ir_shadow_probe(scratch, 14, branchy, 5u, kBase + 0x300ULL) == HEX_OK);
  assert(scratch.used() == 0u);

  assert(hex_engine_ir_shadow_stats(out) == HEX_OK);
}

static void test_two_run_determinism() {
  alignas(16) uint8_t buf1[256u * 1024u];
  alignas(16) uint8_t buf2[256u * 1024u];
  std::memset(buf1, 0xCC, sizeof(buf1));
  std::memset(buf2, 0x33, sizeof(buf2));

  hex::Arena arena1;
  hex::Arena arena2;
  arena1.init_fixed(buf1, sizeof(buf1));
  arena2.init_fixed(buf2, sizeof(buf2));

  HexIrShadowStats snap1{};
  HexIrShadowStats snap2{};
  run_determinism_workload(arena1, &snap1);
  run_determinism_workload(arena2, &snap2);

  assert(std::memcmp(&snap1, &snap2, sizeof(HexIrShadowStats)) == 0);
  assert(snap1.total_runs == 4u);
  assert(snap1.succeeded == 3u);
  assert(snap1.failed == 1u);
  assert(snap1.tier_runs[0] == 1u && snap1.tier_succeeded[0] == 1u);
  assert(snap1.tier_runs[3] == 1u && snap1.tier_succeeded[3] == 1u);
  assert(snap1.tier_runs[13] == 1u && snap1.tier_succeeded[13] == 0u);
  assert(snap1.tier_runs[14] == 1u && snap1.tier_succeeded[14] == 1u);
}

}  // namespace

int main() {
  test_reset_and_null_guard();
  test_arena_scope_rewind_and_isolation();
  test_all_tiers_accumulation_and_reset();
  test_two_run_determinism();
  std::printf("[PASS] test_ir_shadow_native (sizeof(HexIrShadowStats)=%zu)\n",
              sizeof(HexIrShadowStats));
  return 0;
}
