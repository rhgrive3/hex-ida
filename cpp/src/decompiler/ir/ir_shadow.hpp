#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decompiler/c_emitter.hpp"
#include "hex_abi.hpp"
#include "hex_core/arena.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// HEX_EMIT_FLAG_IR_SHADOW (1u << 8u) is defined in decompiler/c_emitter.hpp.

// ABI header constants for HexIrShadowStats (v1).
static const uint32_t HEX_IR_SHADOW_STATS_MAGIC = 0x53524948u;  // "HIRS"
static const uint32_t HEX_IR_SHADOW_STATS_VERSION = 1u;
static const uint32_t HEX_IR_SHADOW_MAX_TIERS = 16u;

// ABI header constants for HexIrShadowStatsV2 (WO-1 Stage S-a).
static const uint32_t HEX_IR_SHADOW_STATS_V2_MAGIC = 0x32524948u;  // "HIR2"
static const uint32_t HEX_IR_SHADOW_STATS_V2_VERSION = 2u;
static const uint32_t HEX_IR_SHADOW_V2_MAX_STAGES = 12u;

// Reason codes for the last IR shadow probe execution (v1).
enum HexIrShadowReason : uint32_t {
  HEX_IR_SHADOW_REASON_OK = 0u,
  HEX_IR_SHADOW_REASON_DECODE_UNSUPPORTED = 1u,
  HEX_IR_SHADOW_REASON_CFG_LIMIT = 2u,
  HEX_IR_SHADOW_REASON_SSA_OOM = 3u,
  HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED = 4u,
  HEX_IR_SHADOW_REASON_INVALID_ARG = 5u,
  HEX_IR_SHADOW_REASON_INTERNAL = 6u,
};

// Fixed-layout ABI telemetry structure for WASM/native inspection (v1).
struct alignas(8) HexIrShadowStats {
  uint32_t magic;
  uint32_t version;
  uint32_t size;
  uint32_t total_runs;
  uint32_t succeeded;
  uint32_t failed;
  int32_t last_status;
  uint32_t last_reason;
  uint32_t last_node_count;
  uint32_t last_work_used;
  uint32_t tier_runs[16];
  uint32_t tier_succeeded[16];
};

// Fixed-layout ABI telemetry structure for WO-1 Stage S-a (full IR v2 + validator shadow).
struct alignas(8) HexIrShadowStatsV2 {
  uint32_t magic;
  uint32_t version;
  uint32_t size;
  uint32_t total_runs;
  uint32_t succeeded;
  uint32_t failed;
  uint32_t partial_count;
  uint32_t last_failed_stage;
  uint32_t last_loss_flags;
  uint32_t last_text_len;
  uint32_t stage_failures[12];
  uint32_t tier_runs[16];
  uint32_t tier_succeeded[16];
};

// Public WASM/C ABI exports (G8: telemetry only; never mutates adopted output).
HEX_WASM_EXPORT("hex_engine_ir_shadow_stats")
HexStatus hex_engine_ir_shadow_stats(HexIrShadowStats* out);

HEX_WASM_EXPORT("hex_engine_ir_shadow_stats_v2")
HexStatus hex_engine_ir_shadow_stats_v2(HexIrShadowStatsV2* out);

HEX_WASM_EXPORT("hex_engine_ir_shadow_reset")
void hex_engine_ir_shadow_reset(void);

#ifdef __cplusplus
}  // extern "C"

static_assert(sizeof(HexIrShadowStats) == 168u, "HexIrShadowStats must be 168 bytes");
static_assert(alignof(HexIrShadowStats) == 8u, "HexIrShadowStats must be 8-byte aligned");
static_assert(sizeof(HexIrShadowStatsV2) == 216u, "HexIrShadowStatsV2 must be 216 bytes");
static_assert(alignof(HexIrShadowStatsV2) == 8u, "HexIrShadowStatsV2 must be 8-byte aligned");
static_assert((HEX_EMIT_FLAG_IR_SHADOW &
               (HEX_EMIT_FLAG_JS_PARITY |
                HEX_EMIT_FLAG_DISABLE_IR_PIPELINE |
                HEX_EMIT_FLAG_SWIFT_ABI)) == 0u,
              "HEX_EMIT_FLAG_IR_SHADOW must not collide with c_emitter.hpp emit flags");

namespace hex::decompiler::ir {

// Deterministic shadow probe caps.
static constexpr uint32_t kShadowMaxWords = 8192u;
static constexpr uint32_t kShadowMaxBlocks = 512u;
static constexpr uint32_t kShadowMaxWorkSteps = 65536u;

// Executes an isolated IR shadow probe (v1 CFG/coverage + v2 full IR->C->validate)
// entirely within a local hex::ArenaScope on `scratch`.
// Guarantees:
// - Never mutates caller emit arena, adopted text, linemap, or loss_flags (G8).
// - Always restores `scratch.used()` to its pre-call mark on every return path.
HexStatus run_ir_shadow_probe(
    hex::Arena& scratch,
    int32_t adopted_tier,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr);

}  // namespace hex::decompiler::ir
#endif
