#ifndef HEX_CORE_PAGE_BROKER_HPP
#define HEX_CORE_PAGE_BROKER_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../include/hex_abi.hpp"
#include "../../include/hex_runtime_profile.hpp"

namespace hex {
namespace core {

static constexpr uint32_t kWasmPageBytes = 65536u;
static constexpr uint32_t kDefaultMobileSoftLimitBytes = HEX_WASM_MAX_MEMORY_BYTES;
static constexpr uint32_t kDefaultDesktopSoftLimitBytes = 256u * 1024u * 1024u;
static constexpr uint32_t kMaxTrackedRegions = 128u;
static constexpr uint32_t kMaxFreeLeaseRanges = 64u;
static constexpr uint16_t kInvalidRegionSlot = 0xFFFFu;

// Region lifetime/ownership classes (Phase 8b §4):
//   FIXED   - Resident TIL slots 0..4 (immutable once allocated; never reclaimed by lease release)
//   PROFILE - Runtime-profile-sized regions (type arena, slot5a/b, VOLATILE_A/B)
//   LEASE   - Per-call scratch leases (reclaimed and deterministically reused on release)
enum class RegionKind : uint8_t {
  FIXED = 0u,
  PROFILE = 1u,
  LEASE = 2u,
};

struct PageSpan {
  uint8_t* ptr = nullptr;
  uint32_t start_page = 0u;
  uint32_t page_count = 0u;
  uint32_t byte_len = 0u;
  uint32_t tag_id = 0u;
  uint32_t generation = 0u;
  uint16_t slot_index = kInvalidRegionSlot;
  RegionKind kind = RegionKind::LEASE;
  uint8_t active = 0u;

  void clear() {
    ptr = nullptr;
    start_page = 0u;
    page_count = 0u;
    byte_len = 0u;
    tag_id = 0u;
    generation = 0u;
    slot_index = kInvalidRegionSlot;
    kind = RegionKind::LEASE;
    active = 0u;
  }

  bool is_valid() const {
    return active != 0u && ptr != nullptr && page_count > 0u &&
           byte_len == page_count * kWasmPageBytes &&
           slot_index < kMaxTrackedRegions;
  }

  uint32_t end_page() const { return start_page + page_count; }
};

struct PageBrokerStats {
  uint32_t profile_tier = HEX_PROFILE_MOBILE;
  uint32_t soft_limit_bytes = kDefaultMobileSoftLimitBytes;
  uint32_t soft_limit_pages = kDefaultMobileSoftLimitBytes / kWasmPageBytes;
  uint32_t base_page = 0u;
  uint32_t committed_pages = 0u;
  uint32_t next_page = 0u;
  uint32_t capacity_pages = 0u;
  uint32_t grow_count = 0u;
  uint32_t fixed_pages = 0u;
  uint32_t profile_pages = 0u;
  uint32_t lease_pages = 0u;
  uint32_t free_lease_pages = 0u;
  uint32_t active_fixed_regions = 0u;
  uint32_t active_profile_regions = 0u;
  uint32_t active_lease_regions = 0u;
};

// Deterministic 64 KiB page-granular linear memory broker.
// - On WASM (`__wasm__`): grows linear memory 0 via `__builtin_wasm_memory_size(0)`
//   and `__builtin_wasm_memory_grow(0, pages)` with zero host imports (G1).
// - On native builds: operates over a caller-supplied fixed backing buffer aligned
//   up to a 64 KiB boundary so the identical API is unit-testable natively.
class PageBroker {
 public:
  constexpr PageBroker() = default;

  // Initialize broker over a native backing buffer (aligned up to 64 KiB internally).
  // `soft_limit_bytes == 0` selects the profile default (80 MiB Mobile / 256 MiB Desktop).
  HexStatus init_native(uint8_t* backing,
                        size_t backing_bytes,
                        uint32_t profile_tier = HEX_PROFILE_MOBILE,
                        uint32_t soft_limit_bytes = 0u);

  // Initialize broker over WASM linear memory 0 (no-op error on native builds).
  HexStatus init_wasm(uint32_t profile_tier = HEX_PROFILE_MOBILE,
                      uint32_t soft_limit_bytes = 0u);

  // Initialize broker over WASM linear memory 0 starting at or above `min_start_page`
  // so the broker region is strictly disjoint from prior reserved windows.
  HexStatus init_wasm_at(uint32_t min_start_page,
                         uint32_t profile_tier = HEX_PROFILE_MOBILE,
                         uint32_t soft_limit_bytes = 0u);

  // Configure runtime profile tier and optional soft limit override (bytes, >= 64 KiB).
  // If `soft_limit_bytes == 0`, uses profile default (80 MiB Mobile / 256 MiB Desktop).
  HexStatus set_profile(uint32_t profile_tier, uint32_t soft_limit_bytes = 0u);

  // Update soft limit in bytes (rounded down to whole 64 KiB pages; must be >= 64 KiB).
  HexStatus set_soft_limit_bytes(uint32_t soft_limit_bytes);

  // Allocate `page_count` contiguous 64 KiB pages in the specified region class.
  // Returns HEX_ERR_OOM (fail-closed, no state mutation) if soft limit or backing is exceeded.
  HexStatus alloc_pages(RegionKind kind,
                        uint32_t page_count,
                        uint32_t tag_id,
                        PageSpan* out_span);

  // Allocate enough 64 KiB pages to cover `byte_count` bytes (rounded up to 64 KiB).
  HexStatus alloc_bytes(RegionKind kind,
                        uint32_t byte_count,
                        uint32_t tag_id,
                        PageSpan* out_span);

  // Acquire a reusable per-call scratch lease covering at least `byte_count` bytes.
  HexStatus acquire_lease(uint32_t byte_count,
                          uint32_t tag_id,
                          PageSpan* out_span);

  // Release an active `RegionKind::LEASE` span back to the lease free list for reuse.
  // Rejects non-LEASE spans, invalid handles, or already-released spans (fail-closed).
  HexStatus release_lease(PageSpan* span);

  // Release all active `RegionKind::PROFILE` regions (leaving `FIXED` and `LEASE` intact).
  void release_profile_regions();

  // Reset all allocations back to the post-init state (preserving backing & soft limit).
  void reset_all();

  // Bind a fixed `hex::Arena` to an active span owned by this broker.
  HexStatus bind_arena(const PageSpan& span, hex::Arena* out_arena) const;

  // Query helpers.
  bool initialized() const { return initialized_; }
  bool is_wasm_mode() const { return wasm_mode_; }
  uint32_t profile_tier() const { return profile_tier_; }
  uint32_t soft_limit_bytes() const { return soft_limit_pages_ * kWasmPageBytes; }
  uint32_t soft_limit_pages() const { return soft_limit_pages_; }
  uint32_t base_page() const { return base_page_; }
  uint32_t committed_pages() const { return committed_pages_; }
  uint32_t committed_bytes() const { return committed_pages_ * kWasmPageBytes; }
  uint32_t next_page() const { return next_page_; }
  uint32_t capacity_pages() const { return capacity_pages_; }
  uint32_t grow_count() const { return grow_count_; }
  uint32_t used_pages(RegionKind kind) const;
  uint32_t active_region_count(RegionKind kind) const;
  uint32_t free_lease_pages() const;
  bool is_span_active(const PageSpan& span) const;
  PageBrokerStats stats() const;

  static uint32_t default_soft_limit_for_profile(uint32_t profile_tier);
  static uint32_t bytes_to_pages(uint32_t byte_count);
  static bool spans_overlap(const PageSpan& a, const PageSpan& b);

 private:
  struct RegionRecord {
    uint32_t start_page = 0u;
    uint32_t page_count = 0u;
    uint32_t tag_id = 0u;
    uint32_t generation = 1u;
    RegionKind kind = RegionKind::LEASE;
    uint8_t active = 0u;
  };

  struct FreeRange {
    uint32_t start_page = 0u;
    uint32_t page_count = 0u;
  };

  uint8_t* page_to_ptr(uint32_t page_index) const;
  int32_t find_free_region_slot() const;
  bool pop_free_lease_range(uint32_t page_count, uint32_t* out_start_page);
  bool push_free_lease_range(uint32_t start_page, uint32_t page_count);
  HexStatus ensure_committed_pages(uint32_t required_total_pages);
  void clear_tracking_tables();

  uint8_t* aligned_base_ = nullptr;
  uint32_t profile_tier_ = HEX_PROFILE_MOBILE;
  uint32_t soft_limit_pages_ = kDefaultMobileSoftLimitBytes / kWasmPageBytes;
  uint32_t base_page_ = 0u;
  uint32_t committed_pages_ = 0u;
  uint32_t next_page_ = 0u;
  uint32_t capacity_pages_ = 0u;
  uint32_t grow_count_ = 0u;
  uint32_t free_lease_count_ = 0u;
  bool initialized_ = false;
  bool wasm_mode_ = false;

  RegionRecord regions_[kMaxTrackedRegions]{};
  FreeRange free_leases_[kMaxFreeLeaseRanges]{};
};

}  // namespace core
}  // namespace hex

#endif  // HEX_CORE_PAGE_BROKER_HPP
