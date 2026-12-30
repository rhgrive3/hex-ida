#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/arm64_callee_reads.hpp"
#include "hex_abi.hpp"
#include "hex_core/arena.hpp"
#include "abi/arm64_abi_classifier.hpp"
#include "analysis/til_engine.hpp"
#include "decompiler/c_emitter.hpp"
#include "decompiler/user_context.hpp"

namespace hex::decompiler {

struct AbiProfile {
  uint32_t target_kind = 0u;  // 0 = default/AAPCS64, 1 = Darwin ARM64, 2 = Swift ABI
  uint32_t flags = 0u;
  hex::abi::Arm64AbiVariant variant = hex::abi::Arm64AbiVariant::AAPCS64;
  bool swift_abi = false;
};

inline hex::abi::Arm64AbiVariant abi_variant_of(const AbiProfile* abi) {
  if (abi == nullptr) {
    return hex::abi::Arm64AbiVariant::AAPCS64;
  }
  switch (abi->target_kind) {
    case 1u:
      return hex::abi::Arm64AbiVariant::DARWIN_ARM64;
    case 2u:
      return hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    case 0u:
    default:
      if (abi->variant != hex::abi::Arm64AbiVariant::AAPCS64) {
        return abi->variant;
      }
      if (abi->swift_abi) {
        return hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64;
      }
      return hex::abi::Arm64AbiVariant::AAPCS64;
  }
}

struct WorkBudget {
  uint32_t max_words = 32768u;  // HEX_ENGINE_MAX_DECOMP_WORDS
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
  uint64_t uncertain_call_pc = UINT64_MAX;
  bool user_ctx_applied = false;
  int32_t last_tier = -1;  // HEX_DECOMP_TIER_NONE

  void clear() {
    text = nullptr;
    text_len = 0u;
    linemap = nullptr;
    linemap_count = 0u;
    loss_flags = HEX_DECOMP_LOSS_NONE;
    uncertain_call_pc = UINT64_MAX;
    user_ctx_applied = false;
    last_tier = -1;
  }
};

// A caller-owned, immutable window of virtual memory. Validate both ends
// before touching bytes, including when an entry straddles the slice end.
struct RodataSlice {
  uint64_t va = 0u;
  const uint8_t* bytes = nullptr;
  uint32_t len = 0u;

  static bool read(void* user, uint64_t addr, uint32_t size, uint8_t* out) {
    const auto* slice = static_cast<const RodataSlice*>(user);
    if (!slice || !slice->bytes || !out || !size || addr < slice->va || size > slice->len) return false;
    const uint64_t off = addr - slice->va;
    if (off > slice->len - size) return false;
    for (uint32_t i = 0; i < size; ++i) out[i] = slice->bytes[off + i];
    return true;
  }
};

// Caller-mapped machine code of the surrounding program (borrowed spans).
struct CalleeCode {
  static constexpr uint32_t kMaxRegions = 512u;
  ir::Arm64CodeRegion regions[kMaxRegions]{};
  uint32_t count = 0u;
};

struct DecompSession {
  hex::Arena* emit = nullptr;
  hex::Arena* scratch = nullptr;
  const UserDecompileContext* uctx = nullptr;
  const hex::til::TilView* til = nullptr;
  const AbiProfile* abi = nullptr;
  uint32_t emit_flags = HEX_EMIT_FLAG_NONE;
  WorkBudget budget{};
  DecompResult result{};
  RodataSlice rodata{};
  hex::Span<const uint8_t> display_elf{};
  CalleeCode callee_code{};

  void reset_result() {
    result.clear();
    budget.reset_usage();
  }
};

}  // namespace hex::decompiler
