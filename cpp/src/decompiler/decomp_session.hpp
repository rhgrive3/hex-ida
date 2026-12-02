#pragma once

#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"
#include "hex_core/arena.hpp"
#include "decompiler/c_emitter.hpp"
#include "decompiler/user_context.hpp"

namespace hex::decompiler {

// Forward-extensible read-only views wired in Phases 3-4.
struct TilView {
  const void* opaque = nullptr;
  uint32_t mounted_slot_mask = 0u;
};

struct AbiProfile {
  uint32_t target_kind = 0u;  // 0 = default/AAPCS64, 1 = Darwin ARM64, 2 = Swift ABI
  uint32_t flags = 0u;
};

struct WorkBudget {
  uint32_t max_words = 8192u;
  uint32_t max_nodes = 0u;   // 0 = use default pipeline limit
  uint32_t max_steps = 0u;   // 0 = unbounded / default
  uint32_t steps_used = 0u;
  bool exceeded = false;

  void reset_usage() {
    steps_used = 0u;
    exceeded = false;
  }

  bool consume(uint32_t cost = 1u) {
    if (max_steps == 0u) return true;
    if (steps_used > max_steps || cost > max_steps - steps_used) {
      steps_used = max_steps;
      exceeded = true;
      return false;
    }
    steps_used += cost;
    return true;
  }
};

// Lifetime contract:
// `text` and `linemap` point into the session's `emit` arena (or the shared
// user-context output buffer when `user_ctx_applied` is true) and remain valid
// only until the next decompile call resets that arena/buffer.
struct DecompResult {
  const char* text = nullptr;
  uint32_t text_len = 0u;
  const HexLineMapEntry* linemap = nullptr;
  uint32_t linemap_count = 0u;
  uint32_t loss_flags = HEX_DECOMP_LOSS_NONE;
  bool user_ctx_applied = false;
  int32_t last_tier = -1;  // HEX_DECOMP_TIER_NONE

  void clear() {
    text = nullptr;
    text_len = 0u;
    linemap = nullptr;
    linemap_count = 0u;
    loss_flags = HEX_DECOMP_LOSS_NONE;
    user_ctx_applied = false;
    last_tier = -1;
  }
};

struct DecompSession {
  hex::Arena* emit = nullptr;
  hex::Arena* scratch = nullptr;
  const UserDecompileContext* uctx = nullptr;
  const TilView* til = nullptr;
  const AbiProfile* abi = nullptr;
  uint32_t emit_flags = HEX_EMIT_FLAG_NONE;
  WorkBudget budget{};
  DecompResult result{};

  void reset_result() {
    result.clear();
    budget.reset_usage();
  }
};

}  // namespace hex::decompiler
