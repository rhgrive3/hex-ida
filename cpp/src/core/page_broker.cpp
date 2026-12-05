#include "page_broker.hpp"

namespace hex {
namespace core {

namespace {

uint32_t normalize_soft_limit_pages(uint32_t profile_tier, uint32_t soft_limit_bytes) {
  const uint32_t effective_bytes =
      (soft_limit_bytes == 0u) ? PageBroker::default_soft_limit_for_profile(profile_tier)
                               : soft_limit_bytes;
  if (effective_bytes < kWasmPageBytes) {
    return 0u;
  }
  return effective_bytes / kWasmPageBytes;
}

bool is_valid_profile_tier(uint32_t profile_tier) {
  return profile_tier == HEX_PROFILE_MOBILE || profile_tier == HEX_PROFILE_DESKTOP;
}

}  // namespace

uint32_t PageBroker::default_soft_limit_for_profile(uint32_t profile_tier) {
  return (profile_tier == HEX_PROFILE_DESKTOP) ? kDefaultDesktopSoftLimitBytes
                                               : kDefaultMobileSoftLimitBytes;
}

uint32_t PageBroker::bytes_to_pages(uint32_t byte_count) {
  if (byte_count == 0u) return 0u;
  const uint64_t pages =
      (static_cast<uint64_t>(byte_count) + static_cast<uint64_t>(kWasmPageBytes) - 1ULL) /
      static_cast<uint64_t>(kWasmPageBytes);
  if (pages > 0xFFFFFFFFULL) return 0u;
  return static_cast<uint32_t>(pages);
}

bool PageBroker::spans_overlap(const PageSpan& a, const PageSpan& b) {
  if (a.page_count == 0u || b.page_count == 0u) return false;
  const uint64_t a_start = a.start_page;
  const uint64_t a_end = a_start + a.page_count;
  const uint64_t b_start = b.start_page;
  const uint64_t b_end = b_start + b.page_count;
  return a_start < b_end && b_start < a_end;
}

void PageBroker::clear_tracking_tables() {
  for (uint32_t i = 0u; i < kMaxTrackedRegions; ++i) {
    regions_[i].start_page = 0u;
    regions_[i].page_count = 0u;
    regions_[i].tag_id = 0u;
    regions_[i].generation += 1u;
    if (regions_[i].generation == 0u) regions_[i].generation = 1u;
    regions_[i].kind = RegionKind::LEASE;
    regions_[i].active = 0u;
  }
  for (uint32_t i = 0u; i < kMaxFreeLeaseRanges; ++i) {
    free_leases_[i].start_page = 0u;
    free_leases_[i].page_count = 0u;
  }
  free_lease_count_ = 0u;
}

HexStatus PageBroker::init_native(uint8_t* backing,
                                  size_t backing_bytes,
                                  uint32_t profile_tier,
                                  uint32_t soft_limit_bytes) {
  if (!backing || backing_bytes < kWasmPageBytes || !is_valid_profile_tier(profile_tier)) {
    return HEX_ERR_INVALID_ARG;
  }
  const uint32_t limit_pages = normalize_soft_limit_pages(profile_tier, soft_limit_bytes);
  if (limit_pages == 0u) {
    return HEX_ERR_INVALID_ARG;
  }

  const uintptr_t raw_addr = reinterpret_cast<uintptr_t>(backing);
  const uintptr_t mask = static_cast<uintptr_t>(kWasmPageBytes - 1u);
  const uintptr_t aligned_addr = (raw_addr + mask) & ~mask;
  if (aligned_addr < raw_addr) {
    return HEX_ERR_INVALID_ARG;
  }
  const size_t pad = static_cast<size_t>(aligned_addr - raw_addr);
  if (pad >= backing_bytes) {
    return HEX_ERR_INVALID_ARG;
  }
  const size_t usable_bytes = backing_bytes - pad;
  const size_t usable_pages = usable_bytes / kWasmPageBytes;
  if (usable_pages == 0u) {
    return HEX_ERR_INVALID_ARG;
  }

  aligned_base_ = reinterpret_cast<uint8_t*>(aligned_addr);
  profile_tier_ = profile_tier;
  soft_limit_pages_ = limit_pages;
  base_page_ = 0u;
  committed_pages_ = 0u;
  next_page_ = 0u;
  capacity_pages_ =
      (usable_pages > 0xFFFFFFFFULL) ? 0xFFFFFFFFu : static_cast<uint32_t>(usable_pages);
  grow_count_ = 0u;
  wasm_mode_ = false;
  initialized_ = true;
  clear_tracking_tables();
  return HEX_OK;
}

HexStatus PageBroker::init_wasm(uint32_t profile_tier, uint32_t soft_limit_bytes) {
  return init_wasm_at(0u, profile_tier, soft_limit_bytes);
}

HexStatus PageBroker::init_wasm_at(uint32_t min_start_page,
                                   uint32_t profile_tier,
                                   uint32_t soft_limit_bytes) {
  if (!is_valid_profile_tier(profile_tier)) {
    return HEX_ERR_INVALID_ARG;
  }
  const uint32_t limit_pages = normalize_soft_limit_pages(profile_tier, soft_limit_bytes);
  if (limit_pages == 0u) {
    return HEX_ERR_INVALID_ARG;
  }

#if defined(__wasm__)
  const uint32_t cur_pages = static_cast<uint32_t>(__builtin_wasm_memory_size(0));
  uint32_t start_page = (min_start_page > cur_pages) ? min_start_page : cur_pages;
  if (start_page > limit_pages) {
    return HEX_ERR_OOM;
  }
  if (start_page > cur_pages) {
    const uint32_t delta = start_page - cur_pages;
    if (__builtin_wasm_memory_grow(0, static_cast<int32_t>(delta)) < 0) {
      return HEX_ERR_OOM;
    }
    const uint32_t after = static_cast<uint32_t>(__builtin_wasm_memory_size(0));
    if (after < start_page) {
      return HEX_ERR_OOM;
    }
    start_page = after;
  }
  aligned_base_ = nullptr;
  profile_tier_ = profile_tier;
  soft_limit_pages_ = limit_pages;
  base_page_ = start_page;
  committed_pages_ = start_page;
  next_page_ = start_page;
  capacity_pages_ = 65536u;  // 4 GiB wasm32 architectural ceiling
  grow_count_ = 0u;
  wasm_mode_ = true;
  initialized_ = true;
  clear_tracking_tables();
  return HEX_OK;
#else
  (void)min_start_page;
  (void)limit_pages;
  return HEX_ERR_UNSUPPORTED;
#endif
}

HexStatus PageBroker::set_profile(uint32_t profile_tier, uint32_t soft_limit_bytes) {
  if (!initialized_) return HEX_ERR_INTERNAL;
  if (!is_valid_profile_tier(profile_tier)) return HEX_ERR_INVALID_ARG;
  const uint32_t limit_pages = normalize_soft_limit_pages(profile_tier, soft_limit_bytes);
  if (limit_pages == 0u) return HEX_ERR_INVALID_ARG;
  profile_tier_ = profile_tier;
  soft_limit_pages_ = limit_pages;
  return HEX_OK;
}

HexStatus PageBroker::set_soft_limit_bytes(uint32_t soft_limit_bytes) {
  if (!initialized_) return HEX_ERR_INTERNAL;
  if (soft_limit_bytes < kWasmPageBytes) return HEX_ERR_INVALID_ARG;
  soft_limit_pages_ = soft_limit_bytes / kWasmPageBytes;
  return HEX_OK;
}

uint8_t* PageBroker::page_to_ptr(uint32_t page_index) const {
  if (wasm_mode_) {
    return reinterpret_cast<uint8_t*>(static_cast<uintptr_t>(page_index) *
                                      static_cast<uintptr_t>(kWasmPageBytes));
  }
  return aligned_base_ + (static_cast<size_t>(page_index) * static_cast<size_t>(kWasmPageBytes));
}

int32_t PageBroker::find_free_region_slot() const {
  for (uint32_t i = 0u; i < kMaxTrackedRegions; ++i) {
    if (regions_[i].active == 0u) {
      return static_cast<int32_t>(i);
    }
  }
  return -1;
}

bool PageBroker::pop_free_lease_range(uint32_t page_count, uint32_t* out_start_page) {
  if (!out_start_page || page_count == 0u) return false;
  // Deterministic first-fit over free ranges sorted by ascending start_page.
  for (uint32_t i = 0u; i < free_lease_count_; ++i) {
    if (free_leases_[i].page_count >= page_count) {
      *out_start_page = free_leases_[i].start_page;
      if (free_leases_[i].page_count == page_count) {
        for (uint32_t j = i + 1u; j < free_lease_count_; ++j) {
          free_leases_[j - 1u] = free_leases_[j];
        }
        free_lease_count_ -= 1u;
        free_leases_[free_lease_count_].start_page = 0u;
        free_leases_[free_lease_count_].page_count = 0u;
      } else {
        free_leases_[i].start_page += page_count;
        free_leases_[i].page_count -= page_count;
      }
      return true;
    }
  }
  return false;
}

bool PageBroker::push_free_lease_range(uint32_t start_page, uint32_t page_count) {
  if (page_count == 0u) return false;

  // Find insertion index to keep free_leases_ sorted by start_page.
  uint32_t pos = 0u;
  while (pos < free_lease_count_ && free_leases_[pos].start_page < start_page) {
    pos += 1u;
  }

  // Coalesce with preceding range if directly adjacent.
  bool merged_prev = false;
  if (pos > 0u) {
    FreeRange& prev = free_leases_[pos - 1u];
    if (prev.start_page + prev.page_count == start_page) {
      prev.page_count += page_count;
      merged_prev = true;
    }
  }

  // Coalesce with following range if directly adjacent.
  if (merged_prev) {
    if (pos < free_lease_count_) {
      FreeRange& prev = free_leases_[pos - 1u];
      const FreeRange& next = free_leases_[pos];
      if (prev.start_page + prev.page_count == next.start_page) {
        prev.page_count += next.page_count;
        for (uint32_t j = pos + 1u; j < free_lease_count_; ++j) {
          free_leases_[j - 1u] = free_leases_[j];
        }
        free_lease_count_ -= 1u;
        free_leases_[free_lease_count_].start_page = 0u;
        free_leases_[free_lease_count_].page_count = 0u;
      }
    }
    return true;
  }

  if (pos < free_lease_count_ && start_page + page_count == free_leases_[pos].start_page) {
    free_leases_[pos].start_page = start_page;
    free_leases_[pos].page_count += page_count;
    return true;
  }

  if (free_lease_count_ >= kMaxFreeLeaseRanges) {
    return false;
  }

  for (uint32_t j = free_lease_count_; j > pos; --j) {
    free_leases_[j] = free_leases_[j - 1u];
  }
  free_leases_[pos].start_page = start_page;
  free_leases_[pos].page_count = page_count;
  free_lease_count_ += 1u;
  return true;
}

HexStatus PageBroker::ensure_committed_pages(uint32_t required_total_pages) {
  if (required_total_pages > soft_limit_pages_) {
    return HEX_ERR_OOM;
  }
  if (required_total_pages > capacity_pages_) {
    return HEX_ERR_OOM;
  }
  if (required_total_pages <= committed_pages_) {
    return HEX_OK;
  }

  const uint32_t delta_pages = required_total_pages - committed_pages_;
#if defined(__wasm__)
  if (wasm_mode_) {
    const uint32_t cur_mem_pages = static_cast<uint32_t>(__builtin_wasm_memory_size(0));
    if (required_total_pages > cur_mem_pages) {
      const uint32_t wasm_delta = required_total_pages - cur_mem_pages;
      if (wasm_delta > 65536u) {
        return HEX_ERR_OOM;
      }
      const int32_t prev = __builtin_wasm_memory_grow(0, static_cast<int32_t>(wasm_delta));
      if (prev < 0) {
        return HEX_ERR_OOM;
      }
      const uint32_t after_pages = static_cast<uint32_t>(__builtin_wasm_memory_size(0));
      if (after_pages < required_total_pages) {
        return HEX_ERR_OOM;
      }
      committed_pages_ = after_pages;
      grow_count_ += 1u;
      return HEX_OK;
    }
    committed_pages_ = cur_mem_pages;
    return HEX_OK;
  }
#endif
  (void)delta_pages;
  committed_pages_ = required_total_pages;
  grow_count_ += 1u;
  return HEX_OK;
}

HexStatus PageBroker::alloc_pages(RegionKind kind,
                                  uint32_t page_count,
                                  uint32_t tag_id,
                                  PageSpan* out_span) {
  if (!out_span) return HEX_ERR_INVALID_ARG;
  out_span->clear();

  if (!initialized_) return HEX_ERR_INTERNAL;
  if (page_count == 0u) return HEX_ERR_INVALID_ARG;

  const uint64_t byte_len_u64 =
      static_cast<uint64_t>(page_count) * static_cast<uint64_t>(kWasmPageBytes);
  if (byte_len_u64 > 0xFFFFFFFFULL) {
    return HEX_ERR_OOM;
  }

  const int32_t slot = find_free_region_slot();
  if (slot < 0) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  uint32_t start_page = 0u;
  bool reused_lease = false;
  if (kind == RegionKind::LEASE || kind == RegionKind::PROFILE) {
    reused_lease = pop_free_lease_range(page_count, &start_page);
  }

  if (!reused_lease) {
    const uint64_t required_end =
        static_cast<uint64_t>(next_page_) + static_cast<uint64_t>(page_count);
    if (required_end > static_cast<uint64_t>(soft_limit_pages_) ||
        required_end > static_cast<uint64_t>(capacity_pages_) ||
        required_end > 0xFFFFFFFFULL) {
      return HEX_ERR_OOM;
    }
    const HexStatus grow_st = ensure_committed_pages(static_cast<uint32_t>(required_end));
    if (grow_st != HEX_OK) {
      return grow_st;
    }
    start_page = next_page_;
    next_page_ = static_cast<uint32_t>(required_end);
  }

  RegionRecord& rec = regions_[static_cast<uint32_t>(slot)];
  rec.start_page = start_page;
  rec.page_count = page_count;
  rec.tag_id = tag_id;
  rec.generation += 1u;
  if (rec.generation == 0u) rec.generation = 1u;
  rec.kind = kind;
  rec.active = 1u;

  out_span->ptr = page_to_ptr(start_page);
  out_span->start_page = start_page;
  out_span->page_count = page_count;
  out_span->byte_len = static_cast<uint32_t>(byte_len_u64);
  out_span->tag_id = tag_id;
  out_span->generation = rec.generation;
  out_span->slot_index = static_cast<uint16_t>(slot);
  out_span->kind = kind;
  out_span->active = 1u;
  return HEX_OK;
}

HexStatus PageBroker::alloc_bytes(RegionKind kind,
                                  uint32_t byte_count,
                                  uint32_t tag_id,
                                  PageSpan* out_span) {
  if (!out_span) return HEX_ERR_INVALID_ARG;
  out_span->clear();
  const uint32_t pages = bytes_to_pages(byte_count);
  if (pages == 0u) return HEX_ERR_INVALID_ARG;
  return alloc_pages(kind, pages, tag_id, out_span);
}

HexStatus PageBroker::acquire_lease(uint32_t byte_count,
                                    uint32_t tag_id,
                                    PageSpan* out_span) {
  return alloc_bytes(RegionKind::LEASE, byte_count, tag_id, out_span);
}

HexStatus PageBroker::release_lease(PageSpan* span) {
  if (!initialized_) return HEX_ERR_INTERNAL;
  if (!span || !span->is_valid()) return HEX_ERR_INVALID_ARG;
  if (span->kind != RegionKind::LEASE) return HEX_ERR_INVALID_ARG;

  RegionRecord& rec = regions_[span->slot_index];
  if (rec.active == 0u || rec.kind != RegionKind::LEASE ||
      rec.generation != span->generation ||
      rec.start_page != span->start_page ||
      rec.page_count != span->page_count) {
    return HEX_ERR_INVALID_ARG;
  }

  if (!push_free_lease_range(rec.start_page, rec.page_count)) {
    if (rec.start_page + rec.page_count == next_page_) {
      next_page_ = rec.start_page;
      while (free_lease_count_ > 0u) {
        const FreeRange& tail = free_leases_[free_lease_count_ - 1u];
        if (tail.start_page + tail.page_count != next_page_) break;
        next_page_ = tail.start_page;
        free_lease_count_ -= 1u;
        free_leases_[free_lease_count_].start_page = 0u;
        free_leases_[free_lease_count_].page_count = 0u;
      }
    } else if (free_lease_count_ > 0u &&
               free_leases_[free_lease_count_ - 1u].start_page +
                   free_leases_[free_lease_count_ - 1u].page_count == next_page_) {
      next_page_ = free_leases_[free_lease_count_ - 1u].start_page;
      free_lease_count_ -= 1u;
      free_leases_[free_lease_count_].start_page = 0u;
      free_leases_[free_lease_count_].page_count = 0u;
      if (!push_free_lease_range(rec.start_page, rec.page_count)) {
        return HEX_ERR_RESOURCE_LIMIT;
      }
    } else {
      return HEX_ERR_RESOURCE_LIMIT;
    }
  }

  rec.active = 0u;
  rec.start_page = 0u;
  rec.page_count = 0u;
  rec.tag_id = 0u;
  rec.generation += 1u;
  if (rec.generation == 0u) rec.generation = 1u;

  span->clear();
  return HEX_OK;
}

void PageBroker::release_profile_regions() {
  if (!initialized_) return;
  for (uint32_t i = 0u; i < kMaxTrackedRegions; ++i) {
    if (regions_[i].active != 0u && regions_[i].kind == RegionKind::PROFILE) {
      const uint32_t sp = regions_[i].start_page;
      const uint32_t pc = regions_[i].page_count;
      (void)push_free_lease_range(regions_[i].start_page, regions_[i].page_count);
      regions_[i].active = 0u;
      regions_[i].start_page = 0u;
      regions_[i].page_count = 0u;
      regions_[i].tag_id = 0u;
      regions_[i].generation += 1u;
      if (regions_[i].generation == 0u) regions_[i].generation = 1u;
      if (pc > 0u) {
        if (sp + pc == next_page_) {
          next_page_ = sp;
        } else if (!push_free_lease_range(sp, pc)) {
          // If free list is full, try rewinding any trailing free range to make room.
          if (free_lease_count_ > 0u &&
              free_leases_[free_lease_count_ - 1u].start_page +
                  free_leases_[free_lease_count_ - 1u].page_count == next_page_) {
            next_page_ = free_leases_[free_lease_count_ - 1u].start_page;
            free_lease_count_ -= 1u;
            free_leases_[free_lease_count_].start_page = 0u;
            free_leases_[free_lease_count_].page_count = 0u;
            (void)push_free_lease_range(sp, pc);
          }
        }
      }
    }
  }
  while (free_lease_count_ > 0u) {
    const FreeRange& tail = free_leases_[free_lease_count_ - 1u];
    if (tail.start_page + tail.page_count == next_page_) {
      next_page_ = tail.start_page;
      free_lease_count_ -= 1u;
      free_leases_[free_lease_count_].start_page = 0u;
      free_leases_[free_lease_count_].page_count = 0u;
    } else {
      break;
    }
  }
  while (free_lease_count_ > 0u) {
    const FreeRange& tail = free_leases_[free_lease_count_ - 1u];
    if (tail.start_page + tail.page_count != next_page_) break;
    next_page_ = tail.start_page;
    free_lease_count_ -= 1u;
    free_leases_[free_lease_count_].start_page = 0u;
    free_leases_[free_lease_count_].page_count = 0u;
  }
}

void PageBroker::reset_all() {
  if (!initialized_) return;
  clear_tracking_tables();
  next_page_ = base_page_;
  if (!wasm_mode_) {
    committed_pages_ = base_page_;
    grow_count_ = 0u;
  }
}

HexStatus PageBroker::bind_arena(const PageSpan& span, hex::Arena* out_arena) const {
  if (!initialized_ || !out_arena) return HEX_ERR_INVALID_ARG;
  if (!is_span_active(span)) return HEX_ERR_INVALID_ARG;
  out_arena->init_fixed(span.ptr, span.byte_len);
  return HEX_OK;
}

bool PageBroker::is_span_active(const PageSpan& span) const {
  if (!initialized_ || !span.is_valid()) return false;
  const RegionRecord& rec = regions_[span.slot_index];
  return rec.active != 0u &&
         rec.kind == span.kind &&
         rec.generation == span.generation &&
         rec.start_page == span.start_page &&
         rec.page_count == span.page_count &&
         page_to_ptr(rec.start_page) == span.ptr;
}

uint32_t PageBroker::used_pages(RegionKind kind) const {
  uint32_t total = 0u;
  for (uint32_t i = 0u; i < kMaxTrackedRegions; ++i) {
    if (regions_[i].active != 0u && regions_[i].kind == kind) {
      total += regions_[i].page_count;
    }
  }
  return total;
}

uint32_t PageBroker::active_region_count(RegionKind kind) const {
  uint32_t count = 0u;
  for (uint32_t i = 0u; i < kMaxTrackedRegions; ++i) {
    if (regions_[i].active != 0u && regions_[i].kind == kind) {
      count += 1u;
    }
  }
  return count;
}

uint32_t PageBroker::free_lease_pages() const {
  uint32_t total = 0u;
  for (uint32_t i = 0u; i < free_lease_count_; ++i) {
    total += free_leases_[i].page_count;
  }
  return total;
}

PageBrokerStats PageBroker::stats() const {
  PageBrokerStats s{};
  s.profile_tier = profile_tier_;
  s.soft_limit_bytes = soft_limit_bytes();
  s.soft_limit_pages = soft_limit_pages_;
  s.base_page = base_page_;
  s.committed_pages = committed_pages_;
  s.next_page = next_page_;
  s.capacity_pages = capacity_pages_;
  s.grow_count = grow_count_;
  s.fixed_pages = used_pages(RegionKind::FIXED);
  s.profile_pages = used_pages(RegionKind::PROFILE);
  s.lease_pages = used_pages(RegionKind::LEASE);
  s.free_lease_pages = free_lease_pages();
  s.active_fixed_regions = active_region_count(RegionKind::FIXED);
  s.active_profile_regions = active_region_count(RegionKind::PROFILE);
  s.active_lease_regions = active_region_count(RegionKind::LEASE);
  return s;
}

}  // namespace core
}  // namespace hex
