#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_shadow.hpp"
#include "hex_core/arena.hpp"

namespace {

constexpr uint64_t kBase = 0x100004000ULL;
constexpr uint32_t kAddX0X0X1 = 0x8B010000u;  // add x0, x0, x1
constexpr uint32_t kRet = 0xD65F03C0u;        // ret
constexpr uint32_t kMovzX0_42 = 0xD2800540u;  // movz x0, #42

static void test_shadow_v2_null_and_reset() {
  hex_engine_ir_shadow_reset();
  assert(hex_engine_ir_shadow_stats_v2(nullptr) == HEX_ERR_INVALID_ARG);

  HexIrShadowStatsV2 v2{};
  assert(hex_engine_ir_shadow_stats_v2(&v2) == HEX_OK);
  assert(v2.magic == HEX_IR_SHADOW_STATS_V2_MAGIC);
  assert(v2.version == HEX_IR_SHADOW_STATS_V2_VERSION);
  assert(v2.size == sizeof(HexIrShadowStatsV2));
  assert(v2.total_runs == 0u);
  assert(v2.succeeded == 0u);
  assert(v2.failed == 0u);
  assert(v2.partial_count == 0u);
}

static void test_shadow_v2_records_ir_v2_and_preserves_arena() {
  hex_engine_ir_shadow_reset();

  alignas(16) uint8_t buf[512u * 1024u];
  std::memset(buf, 0xA5, sizeof(buf));
  hex::Arena scratch;
  scratch.init_fixed(buf, sizeof(buf));

  const uint32_t prog[] = {kAddX0X0X1, kRet};
  const uint32_t prog2[] = {kMovzX0_42, kRet};

  assert(hex::decompiler::ir::run_ir_shadow_probe(scratch, 2, prog, 2u, kBase) == HEX_OK);
  assert(scratch.used() == 0u);  // G8 strict isolation

  assert(hex::decompiler::ir::run_ir_shadow_probe(scratch, 2, prog2, 2u, kBase + 0x40ULL) == HEX_OK);
  assert(scratch.used() == 0u);

  HexIrShadowStatsV2 v2{};
  assert(hex_engine_ir_shadow_stats_v2(&v2) == HEX_OK);
  assert(v2.magic == HEX_IR_SHADOW_STATS_V2_MAGIC);
  assert(v2.version == HEX_IR_SHADOW_STATS_V2_VERSION);
  assert(v2.size == sizeof(HexIrShadowStatsV2));
  assert(v2.total_runs == 2u);
  assert(v2.succeeded == 2u);
  assert(v2.failed == 0u);
  assert(v2.last_failed_stage == static_cast<uint32_t>(hex::decompiler::ir::IRV2_OK));
  assert(v2.last_text_len > 0u);
  assert(v2.tier_runs[2] == 2u);
  assert(v2.tier_succeeded[2] == 2u);

  // Two-run determinism check
  HexIrShadowStatsV2 v2_second{};
  hex_engine_ir_shadow_reset();
  assert(hex::decompiler::ir::run_ir_shadow_probe(scratch, 2, prog, 2u, kBase) == HEX_OK);
  assert(hex::decompiler::ir::run_ir_shadow_probe(scratch, 2, prog2, 2u, kBase + 0x40ULL) == HEX_OK);
  assert(hex_engine_ir_shadow_stats_v2(&v2_second) == HEX_OK);
  assert(std::memcmp(&v2, &v2_second, sizeof(HexIrShadowStatsV2)) == 0);
}

}  // namespace

int main() {
  test_shadow_v2_null_and_reset();
  test_shadow_v2_records_ir_v2_and_preserves_arena();
  std::printf("[PASS] test_ir_shadow_v2_native (sizeof(HexIrShadowStatsV2)=%zu)\n",
              sizeof(HexIrShadowStatsV2));
  return 0;
}
