#include "hex_type_system.hpp"
#include "hex_core/types.hpp"

#if defined(__wasm__) && defined(HEX_UNIFIED_WASM)
#include "engine_runtime.hpp"
#endif

namespace {

struct TypeArenaState {
  bool initialized;
  HexRuntimeLimits limits;
  uintptr_t base_addr;
  uint32_t committed_bytes;
  uint32_t reserved_max_bytes;
  HexTypeArenaSlotInfo slots[HEX_ARENA_SLOT_COUNT];
};

TypeArenaState g_type_arena = {};

#if !defined(__wasm__)
// Host-build fallback backing store (only used when compiled natively, not wasm32).
// Desktop-tier switches fail closed here (see test_wasm_memory_ownership_native).
alignas(64) uint8_t g_host_arena_backing[HEX_MOBILE_TYPE_ARENA_BYTES];
#endif

constexpr uint32_t kFixedSlotOffsets[5] = {
    0u,
    HEX_SLOT0_CORE_TIL_BYTES,
    HEX_SLOT0_CORE_TIL_BYTES + HEX_SLOT1_PACK_A_BYTES,
    HEX_SLOT0_CORE_TIL_BYTES + HEX_SLOT1_PACK_A_BYTES + HEX_SLOT2_PACK_B_BYTES,
    HEX_SLOT0_CORE_TIL_BYTES + HEX_SLOT1_PACK_A_BYTES + HEX_SLOT2_PACK_B_BYTES +
        HEX_SLOT3_USER_HEADER_BYTES,
};

constexpr uint32_t kFixedSlotCaps[5] = {
    HEX_SLOT0_CORE_TIL_BYTES,
    HEX_SLOT1_PACK_A_BYTES,
    HEX_SLOT2_PACK_B_BYTES,
    HEX_SLOT3_USER_HEADER_BYTES,
    HEX_SLOT4_HSIG1_BYTES,
};

void configure_fixed_slots(bool reset_usage) {
  for (uint32_t i = 0u; i < 5u; ++i) {
    g_type_arena.slots[i].slot_id = i;
    g_type_arena.slots[i].base_offset = kFixedSlotOffsets[i];
    g_type_arena.slots[i].capacity = kFixedSlotCaps[i];
    g_type_arena.slots[i].flags =
        (g_type_arena.slots[i].flags & (HEX_ARENA_FLAG_COMMITTED | HEX_ARENA_FLAG_MOUNTED)) |
        HEX_ARENA_FLAG_FIXED;
    if (reset_usage) {
      g_type_arena.slots[i].used = 0u;
      g_type_arena.slots[i].flags &= ~HEX_ARENA_FLAG_MOUNTED;
      g_type_arena.slots[i].generation += 1u;
    }
  }
}

void configure_dynamic_slots(const HexRuntimeLimits& lim, bool reset_usage) {
  const uint32_t off_5a = HEX_FIXED_SLOTS_TOTAL_BYTES;
  const uint32_t off_5b = off_5a + lim.slot5a_bytes;
  const uint32_t off_va = off_5b + lim.slot5b_bytes;
  const uint32_t off_vb = off_va + lim.volatile_a_bytes;

  const uint32_t offsets[4] = {off_5a, off_5b, off_va, off_vb};
  const uint32_t caps[4] = {
      lim.slot5a_bytes,
      lim.slot5b_bytes,
      lim.volatile_a_bytes,
      lim.volatile_b_bytes,
  };
  const uint32_t flags[4] = {
      0u,
      0u,
      HEX_ARENA_FLAG_VOLATILE,
      HEX_ARENA_FLAG_VOLATILE,
  };

  for (uint32_t k = 0u; k < 4u; ++k) {
    const uint32_t id = 5u + k;
    HexTypeArenaSlotInfo& slot = g_type_arena.slots[id];
    const bool preserve =
        !reset_usage && k < 2u &&
        slot.base_offset == offsets[k] &&
        slot.used <= caps[k] &&
        (slot.used > 0u || (slot.flags & HEX_ARENA_FLAG_MOUNTED) != 0u);
    slot.slot_id = id;
    slot.base_offset = offsets[k];
    slot.capacity = caps[k];
    if (preserve) {
      slot.flags = (slot.flags & (HEX_ARENA_FLAG_COMMITTED | HEX_ARENA_FLAG_MOUNTED)) | flags[k];
    } else {
      slot.used = 0u;
      slot.flags = flags[k];
      slot.generation += 1u;
    }
  }
}

void ensure_initialized() {
  if (g_type_arena.initialized) return;
  g_type_arena.limits = hex::kMobileRuntimeLimits;
#if defined(__wasm__)
  const size_t cur_pages = static_cast<size_t>(__builtin_wasm_memory_size(0));
  g_type_arena.base_addr = static_cast<uintptr_t>(cur_pages * 65536u);
#if defined(HEX_UNIFIED_WASM)
  const uintptr_t scratch_end = hex::runtime::wasm_heap_after_shared_scratch();
  if (g_type_arena.base_addr < scratch_end) g_type_arena.base_addr = scratch_end;
#endif
  g_type_arena.committed_bytes = 0u;
#else
  g_type_arena.base_addr = reinterpret_cast<uintptr_t>(g_host_arena_backing);
  g_type_arena.committed_bytes = g_type_arena.limits.type_arena_max_bytes;
#endif
  configure_fixed_slots(true);
  configure_dynamic_slots(g_type_arena.limits, true);
  g_type_arena.initialized = true;
}

bool ensure_committed(uint32_t end_offset) {
  uint32_t effective_max_bytes =
      (g_type_arena.reserved_max_bytes != 0u &&
       g_type_arena.reserved_max_bytes < g_type_arena.limits.type_arena_max_bytes)
          ? g_type_arena.reserved_max_bytes
          : g_type_arena.limits.type_arena_max_bytes;
  if (end_offset > effective_max_bytes) return false;
  if (end_offset <= g_type_arena.committed_bytes) return true;

#if defined(__wasm__)
  const size_t max_size_t = static_cast<size_t>(-1);
  uint64_t max_bytes = static_cast<uint64_t>(effective_max_bytes);
  const uint64_t cur_pages = static_cast<uint64_t>(__builtin_wasm_memory_size(0));
  const uint64_t cur_mem = cur_pages * 65536ULL;
  uint64_t base = static_cast<uint64_t>(g_type_arena.base_addr);
  const uint64_t expected_frontier = base + static_cast<uint64_t>(g_type_arena.committed_bytes);
  if (cur_mem != expected_frontier) {
    if (g_type_arena.reserved_max_bytes != 0u) {
      const uint64_t reserved_end_bytes =
          base + static_cast<uint64_t>(g_type_arena.reserved_max_bytes);
      const uint64_t reserved_end_pages = (reserved_end_bytes + 65535ULL) / 65536ULL;
      if (cur_pages >= reserved_end_pages) {
        // Another allocator (e.g. decompiler PageBroker) grew linear memory at
        // or past hex_type_arena_reserved_end_page(); only the exposed reserved
        // range [base, base + effective_max_bytes) is guaranteed overlap-free.
        if (g_type_arena.committed_bytes < effective_max_bytes) {
          g_type_arena.committed_bytes = effective_max_bytes;
        }
        return end_offset <= g_type_arena.committed_bytes;
      }
      if (g_type_arena.committed_bytes == 0u) {
        if (cur_mem > base) {
          // Another allocator grew into [base, cur_mem) before our first commit
          // while hex_type_arena_reserved_end_page() was already published.
          // Preserve the published end boundary by shrinking reserved_max_bytes
          // by (cur_mem - base); fail closed if no headroom remains.
          if (cur_mem > static_cast<uint64_t>(max_size_t) || cur_mem >= reserved_end_bytes) {
            return false;
          }
          const uint64_t remaining_reserved = reserved_end_bytes - cur_mem;
          g_type_arena.base_addr = static_cast<uintptr_t>(cur_mem);
          base = cur_mem;
          g_type_arena.reserved_max_bytes = static_cast<uint32_t>(remaining_reserved);
          effective_max_bytes =
              (g_type_arena.reserved_max_bytes < g_type_arena.limits.type_arena_max_bytes)
                  ? g_type_arena.reserved_max_bytes
                  : g_type_arena.limits.type_arena_max_bytes;
          max_bytes = static_cast<uint64_t>(effective_max_bytes);
          if (end_offset > effective_max_bytes) return false;
        }
        // If cur_mem < base (e.g. reserved above shared scratch_end), preserve
        // base_addr and include the gap when calculating pages to grow below.
      } else {
        // Another allocator grew linear memory into our uncommitted reserved
        // range; fail closed instead of overlapping those pages.
        return false;
      }
    } else {
      // hex_type_arena_reserved_end_page() has not been published yet; no
      // external allocator was instructed to skip [base, base + effective_max_bytes).
      if (g_type_arena.committed_bytes == 0u) {
        if (cur_mem > base) {
          if (cur_mem > static_cast<uint64_t>(max_size_t)) return false;
          g_type_arena.base_addr = static_cast<uintptr_t>(cur_mem);
          base = cur_mem;
        }
        // If cur_mem < base (e.g. reserved above shared scratch_end), preserve
        // base_addr and include the gap when calculating pages to grow below.
      } else {
        // Live allocations exist at base_addr and another allocator grew past
        // our committed frontier; fail closed instead of overlapping.
        return false;
      }
    }
  }
  if (static_cast<uint64_t>(end_offset) > static_cast<uint64_t>(max_size_t) - base) {
    return false;
  }
  const uint64_t min_target_end = base + static_cast<uint64_t>(end_offset);
  const uint64_t min_target_pages = (min_target_end + 65535ULL) / 65536ULL;
  const uint64_t exact_grow_pages =
      (min_target_pages > cur_pages) ? (min_target_pages - cur_pages) : 0ULL;

  const uint64_t need_bytes = static_cast<uint64_t>(end_offset - g_type_arena.committed_bytes);
  const uint64_t exact_arena_pages = (need_bytes + 65535ULL) / 65536ULL;
  const uint64_t chunk_arena_pages = ((exact_arena_pages + 15ULL) / 16ULL) * 16ULL;
  const uint64_t max_remaining =
      static_cast<uint64_t>(effective_max_bytes - g_type_arena.committed_bytes);
  const uint64_t max_arena_pages = (max_remaining + 65535ULL) / 65536ULL;
  const uint64_t desired_arena_pages =
      (chunk_arena_pages <= max_arena_pages) ? chunk_arena_pages : exact_arena_pages;
  const uint64_t desired_target_end =
      base + static_cast<uint64_t>(g_type_arena.committed_bytes) + desired_arena_pages * 65536ULL;
  const uint64_t desired_target_pages = (desired_target_end + 65535ULL) / 65536ULL;
  uint64_t grow_pages =
      (desired_target_pages > cur_pages) ? (desired_target_pages - cur_pages) : 0ULL;

  if (grow_pages > 0ULL) {
    if (grow_pages > 0x7fffffffULL) return false;
    int32_t prev_pages = __builtin_wasm_memory_grow(0, static_cast<int32_t>(grow_pages));
    if (prev_pages < 0) {
      if (grow_pages != exact_grow_pages && exact_grow_pages > 0ULL && exact_grow_pages <= 0x7fffffffULL) {
        grow_pages = exact_grow_pages;
        prev_pages = __builtin_wasm_memory_grow(0, static_cast<int32_t>(grow_pages));
        if (prev_pages < 0) {
          return false;
        }
      } else {
        return false;
      }
    }
    if (static_cast<uint64_t>(prev_pages) != cur_pages) {
      return false;
    }
  }

  const uint64_t new_mem = (cur_pages + grow_pages) * 65536ULL;
  uint64_t next_committed = (new_mem > base) ? (new_mem - base) : 0ULL;
  if (next_committed > max_bytes) {
    next_committed = max_bytes;
  }
  g_type_arena.committed_bytes = static_cast<uint32_t>(next_committed);
  return end_offset <= g_type_arena.committed_bytes;
#else
  return end_offset <= g_type_arena.committed_bytes;
#endif
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_set_runtime_profile")
HexStatus hex_set_runtime_profile(uint32_t tier) {
  if (tier != HEX_PROFILE_MOBILE && tier != HEX_PROFILE_DESKTOP) {
    return HEX_ERR_INVALID_ARG;
  }
  ensure_initialized();
  if (g_type_arena.limits.profile_tier == tier) {
    return HEX_OK;
  }
  const HexRuntimeLimits next_limits = hex::runtime_limits_for_tier(tier);
#if defined(__wasm__)
  // Reject profile switches that cannot fit within the linear memory ceiling
  // instead of returning HEX_OK and failing silently later on slot 8.
  // REG-MEMORY-CEILING-80 (tests/wasm-memory-ceiling.test.mjs): under 80 MiB
  // the 48 MiB desktop arena itself fits, but it would leave no room for the
  // 18 MiB scratch and 4 MiB emit leases of a 2,048-word function.
  constexpr uint64_t kDecompilerReserveBytes = 22ULL * 1024ULL * 1024ULL;
  const uint64_t reserve = tier == HEX_PROFILE_DESKTOP ? kDecompilerReserveBytes : 0ULL;
  if (static_cast<uint64_t>(g_type_arena.base_addr) +
          static_cast<uint64_t>(next_limits.type_arena_max_bytes) + reserve >
      static_cast<uint64_t>(HEX_WASM_MAX_MEMORY_BYTES)) {
    return HEX_ERR_RESOURCE_LIMIT;
  }
#else
  if (next_limits.type_arena_max_bytes > sizeof(g_host_arena_backing)) {
    return HEX_ERR_RESOURCE_LIMIT;
  }
#endif
  g_type_arena.limits = next_limits;
  configure_dynamic_slots(g_type_arena.limits, false);
#if !defined(__wasm__)
  g_type_arena.committed_bytes = g_type_arena.limits.type_arena_max_bytes;
#else
  if (g_type_arena.committed_bytes > g_type_arena.limits.type_arena_max_bytes) {
    g_type_arena.committed_bytes = g_type_arena.limits.type_arena_max_bytes;
  }
#endif
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_get_runtime_profile")
uint32_t hex_get_runtime_profile(void) {
  ensure_initialized();
  return g_type_arena.limits.profile_tier;
}

HEX_WASM_EXPORT("hex_get_runtime_limits")
HexStatus hex_get_runtime_limits(struct HexRuntimeLimits* out_limits) {
  if (out_limits == nullptr) return HEX_ERR_INVALID_ARG;
  ensure_initialized();
  *out_limits = g_type_arena.limits;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_type_arena_init")
HexStatus hex_type_arena_init(void) {
  if (!g_type_arena.initialized) {
    ensure_initialized();
  } else {
    configure_fixed_slots(true);
    configure_dynamic_slots(g_type_arena.limits, true);
  }
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_type_arena_slot_cap")
uint32_t hex_type_arena_slot_cap(uint32_t slot_id) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT) return 0u;
  return g_type_arena.slots[slot_id].capacity;
}

HEX_WASM_EXPORT("hex_type_arena_slot_used")
uint32_t hex_type_arena_slot_used(uint32_t slot_id) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT) return 0u;
  return g_type_arena.slots[slot_id].used;
}

HEX_WASM_EXPORT("hex_type_arena_slot_info")
HexStatus hex_type_arena_slot_info(uint32_t slot_id, struct HexTypeArenaSlotInfo* out_info) {
  if (out_info == nullptr || slot_id >= HEX_ARENA_SLOT_COUNT) {
    return HEX_ERR_INVALID_ARG;
  }
  ensure_initialized();
  *out_info = g_type_arena.slots[slot_id];
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_type_arena_slot_ptr")
uint8_t* hex_type_arena_slot_ptr(uint32_t slot_id) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT) return nullptr;
  HexTypeArenaSlotInfo& slot = g_type_arena.slots[slot_id];
  if (slot.capacity > g_type_arena.limits.type_arena_max_bytes - slot.base_offset) {
    return nullptr;
  }
  const uint32_t end_off = slot.base_offset + slot.capacity;
  if (!ensure_committed(end_off)) return nullptr;
  slot.flags |= HEX_ARENA_FLAG_COMMITTED;
  return reinterpret_cast<uint8_t*>(g_type_arena.base_addr + slot.base_offset);
}

HEX_WASM_EXPORT("hex_type_arena_alloc_slot")
uint8_t* hex_type_arena_alloc_slot(uint32_t slot_id, uint32_t bytes) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT || bytes == 0u) return nullptr;
  HexTypeArenaSlotInfo& slot = g_type_arena.slots[slot_id];
  if (bytes > slot.capacity) return nullptr;
  const uint32_t end_off = slot.base_offset + bytes;
  if (!ensure_committed(end_off)) return nullptr;
  slot.used = bytes;
  slot.flags |= (HEX_ARENA_FLAG_COMMITTED | HEX_ARENA_FLAG_MOUNTED);
  slot.generation += 1u;
  return reinterpret_cast<uint8_t*>(g_type_arena.base_addr + slot.base_offset);
}

HEX_WASM_EXPORT("hex_type_arena_bump_alloc")
uint8_t* hex_type_arena_bump_alloc(uint32_t slot_id, uint32_t bytes, uint32_t align) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT || bytes == 0u) return nullptr;
  if (align == 0u) align = 8u;
  if ((align & (align - 1u)) != 0u) return nullptr;

  HexTypeArenaSlotInfo& slot = g_type_arena.slots[slot_id];
  const uintptr_t mask = static_cast<uintptr_t>(align - 1u);
  uintptr_t cur_addr = g_type_arena.base_addr + static_cast<uintptr_t>(slot.base_offset) + static_cast<uintptr_t>(slot.used);
  if (cur_addr > (~static_cast<uintptr_t>(0u)) - mask) return nullptr;
  uintptr_t aligned_addr = (cur_addr + mask) & ~mask;
  uintptr_t pad = aligned_addr - cur_addr;
  if (pad > static_cast<uintptr_t>(slot.capacity - slot.used)) return nullptr;
  uint32_t aligned = slot.used + static_cast<uint32_t>(pad);
  if (bytes > slot.capacity || aligned > slot.capacity - bytes) return nullptr;

  uint32_t next_used = aligned + bytes;
  uint32_t end_off = slot.base_offset + next_used;
  const uintptr_t base_before = g_type_arena.base_addr;
  if (!ensure_committed(end_off)) return nullptr;
  if (g_type_arena.base_addr != base_before) {
    cur_addr = g_type_arena.base_addr + static_cast<uintptr_t>(slot.base_offset) + static_cast<uintptr_t>(slot.used);
    if (cur_addr > (~static_cast<uintptr_t>(0u)) - mask) return nullptr;
    aligned_addr = (cur_addr + mask) & ~mask;
    pad = aligned_addr - cur_addr;
    if (pad > static_cast<uintptr_t>(slot.capacity - slot.used)) return nullptr;
    aligned = slot.used + static_cast<uint32_t>(pad);
    if (bytes > slot.capacity || aligned > slot.capacity - bytes) return nullptr;
    next_used = aligned + bytes;
    end_off = slot.base_offset + next_used;
    if (!ensure_committed(end_off)) return nullptr;
  }

  slot.used = next_used;
  slot.flags |= HEX_ARENA_FLAG_COMMITTED;
  return reinterpret_cast<uint8_t*>(aligned_addr);
}

HEX_WASM_EXPORT("hex_type_arena_reset_slot")
HexStatus hex_type_arena_reset_slot(uint32_t slot_id) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT) return HEX_ERR_INVALID_ARG;
  HexTypeArenaSlotInfo& slot = g_type_arena.slots[slot_id];
  slot.used = 0u;
  slot.flags &= ~HEX_ARENA_FLAG_MOUNTED;
  slot.generation += 1u;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_type_arena_rewind_slot")
void hex_type_arena_rewind_slot(uint32_t slot_id, uint32_t mark) {
  ensure_initialized();
  if (slot_id >= HEX_ARENA_SLOT_COUNT) return;
  HexTypeArenaSlotInfo& slot = g_type_arena.slots[slot_id];
  if (mark <= slot.used) {
    slot.used = mark;
  }
}

HEX_WASM_EXPORT("hex_type_arena_reset_volatile")
void hex_type_arena_reset_volatile(void) {
  ensure_initialized();
  hex_type_arena_reset_slot(HEX_ARENA_SLOT_VOLATILE_A);
  hex_type_arena_reset_slot(HEX_ARENA_SLOT_VOLATILE_B);
}

HEX_WASM_EXPORT("hex_type_arena_reset_all")
void hex_type_arena_reset_all(void) {
  ensure_initialized();
  for (uint32_t i = 0u; i < HEX_ARENA_SLOT_COUNT; ++i) {
    hex_type_arena_reset_slot(i);
  }
}

}  // extern "C"

extern "C" uint32_t hex_type_arena_reserved_end_page(void) {
#if defined(__wasm__)
  if (!g_type_arena.initialized) return 0u;
  if (g_type_arena.reserved_max_bytes == 0u) {
    g_type_arena.reserved_max_bytes = g_type_arena.limits.type_arena_max_bytes;
  }
  const uint64_t end_bytes =
      static_cast<uint64_t>(g_type_arena.base_addr) +
      static_cast<uint64_t>(g_type_arena.reserved_max_bytes);
  return static_cast<uint32_t>((end_bytes + 65535ULL) / 65536ULL);
#else
  return 0u;
#endif
}
