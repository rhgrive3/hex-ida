#ifndef HEX_CORE_ENGINE_CTX_HPP
#define HEX_CORE_ENGINE_CTX_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../include/hex_abi.hpp"
#include "../../include/hex_runtime_profile.hpp"
#include "../decompiler/decomp_session.hpp"
#include "page_broker.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// Generational opaque handle returned by `hex_engine_result_*` contract.
// Upper 16 bits = generation (non-zero), lower 16 bits = 1-based slot index.
typedef uint32_t HexResultHandle;
static const HexResultHandle HEX_RESULT_HANDLE_INVALID = 0u;

typedef enum HexResultKind {
  HEX_RESULT_KIND_NONE = 0u,
  HEX_RESULT_KIND_DECOMP_TEXT = 1u,
  HEX_RESULT_KIND_LINEMAP = 2u,
  HEX_RESULT_KIND_BINARY_BYTES = 3u,
  HEX_RESULT_KIND_JSON = 4u,
} HexResultKind;

#ifdef __cplusplus
}  // extern "C"
#endif

#ifdef __cplusplus
namespace hex {
namespace core {

static constexpr uint32_t kMaxResultHandles = 64u;

struct HexRuntimeProfile {
  uint32_t tier = HEX_PROFILE_MOBILE;
  HexRuntimeLimits limits = hex::kMobileRuntimeLimits;
  uint32_t soft_limit_bytes = kDefaultMobileSoftLimitBytes;

  void apply_tier(uint32_t new_tier, uint32_t soft_limit_override_bytes = 0u) {
    tier = (new_tier == HEX_PROFILE_DESKTOP) ? HEX_PROFILE_DESKTOP : HEX_PROFILE_MOBILE;
    limits = hex::runtime_limits_for_tier(tier);
    soft_limit_bytes = (soft_limit_override_bytes >= kWasmPageBytes)
                           ? (soft_limit_override_bytes / kWasmPageBytes) * kWasmPageBytes
                           : PageBroker::default_soft_limit_for_profile(tier);
  }
};

struct HexResultEntry {
  const void* ptr = nullptr;
  uint32_t len = 0u;
  uint32_t kind = HEX_RESULT_KIND_NONE;
  uint16_t generation = 1u;
  uint8_t active = 0u;
  uint8_t reserved = 0u;
};

// Fixed-capacity generational result handle table (zero dynamic heap allocation).
struct ResultHandleTable {
  HexResultEntry entries[kMaxResultHandles]{};
  uint32_t active_count = 0u;

  void reset() {
    for (uint32_t i = 0u; i < kMaxResultHandles; ++i) {
      entries[i].ptr = nullptr;
      entries[i].len = 0u;
      entries[i].kind = HEX_RESULT_KIND_NONE;
      entries[i].generation += 1u;
      if (entries[i].generation == 0u) entries[i].generation = 1u;
      entries[i].active = 0u;
      entries[i].reserved = 0u;
    }
    active_count = 0u;
  }

  static bool decode_handle(HexResultHandle handle, uint32_t* out_slot, uint16_t* out_gen) {
    if (handle == HEX_RESULT_HANDLE_INVALID || !out_slot || !out_gen) return false;
    const uint32_t slot1 = handle & 0xFFFFu;
    const uint16_t gen = static_cast<uint16_t>((handle >> 16) & 0xFFFFu);
    if (slot1 == 0u || slot1 > kMaxResultHandles || gen == 0u) return false;
    *out_slot = slot1 - 1u;
    *out_gen = gen;
    return true;
  }

  static HexResultHandle encode_handle(uint32_t slot, uint16_t gen) {
    return (static_cast<uint32_t>(gen) << 16) | ((slot + 1u) & 0xFFFFu);
  }

  HexResultHandle create(const void* ptr, uint32_t len, uint32_t kind) {
    if (!ptr && len > 0u) return HEX_RESULT_HANDLE_INVALID;
    if (kind == HEX_RESULT_KIND_NONE) return HEX_RESULT_HANDLE_INVALID;
    for (uint32_t i = 0u; i < kMaxResultHandles; ++i) {
      if (entries[i].active == 0u) {
        entries[i].ptr = ptr;
        entries[i].len = len;
        entries[i].kind = kind;
        entries[i].generation += 1u;
        if (entries[i].generation == 0u) entries[i].generation = 1u;
        entries[i].active = 1u;
        active_count += 1u;
        return encode_handle(i, entries[i].generation);
      }
    }
    return HEX_RESULT_HANDLE_INVALID;
  }

  const HexResultEntry* lookup(HexResultHandle handle) const {
    uint32_t slot = 0u;
    uint16_t gen = 0u;
    if (!decode_handle(handle, &slot, &gen)) return nullptr;
    const HexResultEntry& e = entries[slot];
    if (e.active == 0u || e.generation != gen) return nullptr;
    return &e;
  }

  HexStatus release(HexResultHandle handle) {
    uint32_t slot = 0u;
    uint16_t gen = 0u;
    if (!decode_handle(handle, &slot, &gen)) return HEX_ERR_INVALID_ARG;
    HexResultEntry& e = entries[slot];
    if (e.active == 0u || e.generation != gen) return HEX_ERR_INVALID_ARG;
    e.ptr = nullptr;
    e.len = 0u;
    e.kind = HEX_RESULT_KIND_NONE;
    e.active = 0u;
    e.generation += 1u;
    if (e.generation == 0u) e.generation = 1u;
    if (active_count > 0u) active_count -= 1u;
    return HEX_OK;
  }
};

// Root C++ engine context owning page broker, runtime profile, default decompiler
// session slot, and the generational result handle table (Phase 8b §4).
struct HexEngineCtx {
  PageBroker broker{};
  HexRuntimeProfile profile{};
  hex::decompiler::DecompSession default_session{};
  ResultHandleTable results{};

  HexStatus init_native(uint8_t* backing,
                        size_t backing_bytes,
                        uint32_t profile_tier = HEX_PROFILE_MOBILE,
                        uint32_t soft_limit_bytes = 0u) {
    const HexStatus st = broker.init_native(backing, backing_bytes, profile_tier, soft_limit_bytes);
    if (st != HEX_OK) return st;
    profile.apply_tier(profile_tier, broker.soft_limit_bytes());
    default_session.reset_result();
    results.reset();
    return HEX_OK;
  }

  HexStatus init_wasm(uint32_t profile_tier = HEX_PROFILE_MOBILE,
                      uint32_t soft_limit_bytes = 0u) {
    const HexStatus st = broker.init_wasm(profile_tier, soft_limit_bytes);
    if (st != HEX_OK) return st;
    profile.apply_tier(profile_tier, broker.soft_limit_bytes());
    default_session.reset_result();
    results.reset();
    return HEX_OK;
  }

  HexStatus set_profile(uint32_t profile_tier, uint32_t soft_limit_bytes = 0u) {
    const HexStatus st = broker.set_profile(profile_tier, soft_limit_bytes);
    if (st != HEX_OK) return st;
    profile.apply_tier(profile_tier, broker.soft_limit_bytes());
    return HEX_OK;
  }

  void reset_session() {
    default_session.reset_result();
  }

  void reset_all() {
    results.reset();
    default_session.reset_result();
    broker.reset_all();
  }
};

// Minimal `hex_engine_result_*` contract operating on an explicit `HexEngineCtx`.
inline HexResultHandle hex_engine_result_create(HexEngineCtx* ctx,
                                                const void* ptr,
                                                uint32_t len,
                                                uint32_t kind) {
  if (!ctx) return HEX_RESULT_HANDLE_INVALID;
  return ctx->results.create(ptr, len, kind);
}

inline bool hex_engine_result_is_valid(const HexEngineCtx* ctx, HexResultHandle handle) {
  if (!ctx) return false;
  return ctx->results.lookup(handle) != nullptr;
}

inline const void* hex_engine_result_ptr(const HexEngineCtx* ctx, HexResultHandle handle) {
  if (!ctx) return nullptr;
  const HexResultEntry* e = ctx->results.lookup(handle);
  return e ? e->ptr : nullptr;
}

inline uint32_t hex_engine_result_len(const HexEngineCtx* ctx, HexResultHandle handle) {
  if (!ctx) return 0u;
  const HexResultEntry* e = ctx->results.lookup(handle);
  return e ? e->len : 0u;
}

inline uint32_t hex_engine_result_kind(const HexEngineCtx* ctx, HexResultHandle handle) {
  if (!ctx) return HEX_RESULT_KIND_NONE;
  const HexResultEntry* e = ctx->results.lookup(handle);
  return e ? e->kind : HEX_RESULT_KIND_NONE;
}

inline HexStatus hex_engine_result_release(HexEngineCtx* ctx, HexResultHandle handle) {
  if (!ctx) return HEX_ERR_INVALID_ARG;
  return ctx->results.release(handle);
}

inline uint32_t hex_engine_result_active_count(const HexEngineCtx* ctx) {
  if (!ctx) return 0u;
  return ctx->results.active_count;
}

}  // namespace core
}  // namespace hex
#endif

#endif  // HEX_CORE_ENGINE_CTX_HPP
