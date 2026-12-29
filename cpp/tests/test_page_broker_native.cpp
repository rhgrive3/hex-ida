#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>

#include "../src/core/engine_ctx.hpp"
#include "../src/core/page_broker.hpp"

using hex::core::HexEngineCtx;
using hex::core::PageBroker;
using hex::core::PageBrokerStats;
using hex::core::PageSpan;
using hex::core::RegionKind;
using hex::core::kDefaultDesktopSoftLimitBytes;
using hex::core::kDefaultMobileSoftLimitBytes;
using hex::core::kWasmPageBytes;

namespace {

// 4 MiB + 1 page backing buffer so even intentionally misaligned slices have >= 64 full pages.
alignas(64) uint8_t g_test_backing_a[(64u + 1u) * kWasmPageBytes];
alignas(64) uint8_t g_test_backing_b[(64u + 1u) * kWasmPageBytes];

void test_page_allocation_and_alignment() {
  // Pass an intentionally misaligned pointer (+137 bytes) to verify 64 KiB alignment guarantee.
  PageBroker broker;
  const HexStatus init_st = broker.init_native(
      g_test_backing_a + 137u,
      sizeof(g_test_backing_a) - 137u,
      HEX_PROFILE_MOBILE,
      32u * kWasmPageBytes);
  assert(init_st == HEX_OK);
  assert(broker.initialized());
  assert(!broker.is_wasm_mode());
  assert(broker.soft_limit_pages() == 32u);
  assert(broker.committed_pages() == 0u);

  // Zero-size requests must fail closed.
  PageSpan bad{};
  assert(broker.alloc_pages(RegionKind::FIXED, 0u, 1u, &bad) == HEX_ERR_INVALID_ARG);
  assert(!bad.is_valid());
  assert(broker.alloc_bytes(RegionKind::LEASE, 0u, 2u, &bad) == HEX_ERR_INVALID_ARG);
  assert(!bad.is_valid());
  assert(broker.alloc_pages(RegionKind::FIXED, 1u, 3u, nullptr) == HEX_ERR_INVALID_ARG);

  // 1-byte request rounds up to 1 full 64 KiB page and is 64 KiB aligned.
  PageSpan s1{};
  assert(broker.alloc_bytes(RegionKind::FIXED, 1u, 10u, &s1) == HEX_OK);
  assert(s1.is_valid());
  assert(s1.page_count == 1u);
  assert(s1.byte_len == kWasmPageBytes);
  assert(s1.start_page == 0u);
  assert((reinterpret_cast<uintptr_t>(s1.ptr) % kWasmPageBytes) == 0u);

  // 65537-byte request rounds up to 2 full 64 KiB pages and is 64 KiB aligned.
  PageSpan s2{};
  assert(broker.alloc_bytes(RegionKind::PROFILE, kWasmPageBytes + 1u, 20u, &s2) == HEX_OK);
  assert(s2.is_valid());
  assert(s2.page_count == 2u);
  assert(s2.byte_len == 2u * kWasmPageBytes);
  assert(s2.start_page == 1u);
  assert((reinterpret_cast<uintptr_t>(s2.ptr) % kWasmPageBytes) == 0u);
  assert(!PageBroker::spans_overlap(s1, s2));

  // Arena binding over a span succeeds and enforces fixed span bounds.
  hex::Arena arena;
  assert(broker.bind_arena(s2, &arena) == HEX_OK);
  assert(arena.base() == s2.ptr);
  assert(arena.capacity() == s2.byte_len);
  assert(arena.alloc_bytes(1024u, 16u) != nullptr);
  assert(arena.alloc_bytes(s2.byte_len, 8u) == nullptr);
}

void test_region_separation_fixed_profile_lease() {
  PageBroker broker;
  assert(broker.init_native(
             g_test_backing_a,
             sizeof(g_test_backing_a),
             HEX_PROFILE_MOBILE,
             48u * kWasmPageBytes) == HEX_OK);

  // FIXED: TIL slots 0..4 (1 MiB = 16 pages)
  PageSpan fixed_til{};
  assert(broker.alloc_bytes(RegionKind::FIXED, HEX_FIXED_SLOTS_TOTAL_BYTES, 100u, &fixed_til) ==
         HEX_OK);
  assert(fixed_til.page_count == 16u);
  assert(fixed_til.kind == RegionKind::FIXED);

  // PROFILE: slot5a (512 KiB = 8 pages) and slot5b (512 KiB = 8 pages)
  PageSpan prof_5a{};
  PageSpan prof_5b{};
  assert(broker.alloc_bytes(RegionKind::PROFILE, HEX_MOBILE_SLOT5A_BYTES, 201u, &prof_5a) ==
         HEX_OK);
  assert(broker.alloc_bytes(RegionKind::PROFILE, HEX_MOBILE_SLOT5B_BYTES, 202u, &prof_5b) ==
         HEX_OK);
  assert(prof_5a.page_count == 8u);
  assert(prof_5b.page_count == 8u);

  // LEASE: per-call scratch (4 pages)
  PageSpan lease_a{};
  assert(broker.acquire_lease(4u * kWasmPageBytes, 301u, &lease_a) == HEX_OK);
  assert(lease_a.page_count == 4u);
  assert(lease_a.kind == RegionKind::LEASE);

  // Strict non-overlap across all three classes.
  assert(!PageBroker::spans_overlap(fixed_til, prof_5a));
  assert(!PageBroker::spans_overlap(fixed_til, prof_5b));
  assert(!PageBroker::spans_overlap(fixed_til, lease_a));
  assert(!PageBroker::spans_overlap(prof_5a, prof_5b));
  assert(!PageBroker::spans_overlap(prof_5a, lease_a));
  assert(!PageBroker::spans_overlap(prof_5b, lease_a));

  // Verify independent writes do not clobber adjacent regions.
  std::memset(fixed_til.ptr, 0x11, fixed_til.byte_len);
  std::memset(prof_5a.ptr, 0x22, prof_5a.byte_len);
  std::memset(prof_5b.ptr, 0x33, prof_5b.byte_len);
  std::memset(lease_a.ptr, 0x44, lease_a.byte_len);
  assert(fixed_til.ptr[0] == 0x11 && fixed_til.ptr[fixed_til.byte_len - 1u] == 0x11);
  assert(prof_5a.ptr[0] == 0x22 && prof_5a.ptr[prof_5a.byte_len - 1u] == 0x22);
  assert(prof_5b.ptr[0] == 0x33 && prof_5b.ptr[prof_5b.byte_len - 1u] == 0x33);
  assert(lease_a.ptr[0] == 0x44 && lease_a.ptr[lease_a.byte_len - 1u] == 0x44);

  // release_lease MUST reject FIXED and PROFILE spans (fail-closed).
  assert(broker.release_lease(&fixed_til) == HEX_ERR_INVALID_ARG);
  assert(broker.release_lease(&prof_5a) == HEX_ERR_INVALID_ARG);
  assert(broker.is_span_active(fixed_til));
  assert(broker.is_span_active(prof_5a));

  const PageBrokerStats st = broker.stats();
  assert(st.fixed_pages == 16u);
  assert(st.profile_pages == 16u);
  assert(st.lease_pages == 4u);
  assert(st.active_fixed_regions == 1u);
  assert(st.active_profile_regions == 2u);
  assert(st.active_lease_regions == 1u);

  // release_profile_regions releases PROFILE only, preserving FIXED and LEASE.
  broker.release_profile_regions();
  assert(broker.active_region_count(RegionKind::PROFILE) == 0u);
  assert(broker.is_span_active(fixed_til));
  assert(broker.is_span_active(lease_a));
  assert(!broker.is_span_active(prof_5a));
  assert(!broker.is_span_active(prof_5b));
}

void test_lease_release_coalesce_and_reuse() {
  PageBroker broker;
  assert(broker.init_native(
             g_test_backing_a,
             sizeof(g_test_backing_a),
             HEX_PROFILE_MOBILE,
             16u * kWasmPageBytes) == HEX_OK);

  PageSpan l1{};
  PageSpan l2{};
  PageSpan l3{};
  assert(broker.acquire_lease(2u * kWasmPageBytes, 1u, &l1) == HEX_OK);  // pages [0, 2)
  assert(broker.acquire_lease(3u * kWasmPageBytes, 2u, &l2) == HEX_OK);  // pages [2, 5)
  assert(broker.acquire_lease(1u * kWasmPageBytes, 3u, &l3) == HEX_OK);  // pages [5, 6)
  assert(broker.committed_pages() == 6u);
  const uint32_t grows_before = broker.grow_count();

  // Save copy of l1 to verify double-release fails closed.
  PageSpan l1_stale = l1;
  assert(broker.release_lease(&l1) == HEX_OK);
  assert(!l1.is_valid());
  assert(!broker.is_span_active(l1_stale));
  assert(broker.release_lease(&l1_stale) == HEX_ERR_INVALID_ARG);
  assert(broker.free_lease_pages() == 2u);

  // Release l2 ([2, 5)); it must coalesce with l1 ([0, 2)) into [0, 5).
  assert(broker.release_lease(&l2) == HEX_OK);
  assert(broker.free_lease_pages() == 5u);

  // Requesting a 5-page lease MUST reuse coalesced [0, 5) without growing memory.
  PageSpan l_reused{};
  assert(broker.acquire_lease(5u * kWasmPageBytes, 4u, &l_reused) == HEX_OK);
  assert(l_reused.start_page == 0u);
  assert(l_reused.page_count == 5u);
  assert(broker.committed_pages() == 6u);
  assert(broker.grow_count() == grows_before);
  assert(broker.free_lease_pages() == 0u);
  assert(!PageBroker::spans_overlap(l_reused, l3));

  // Release both and verify partial split reuse.
  assert(broker.release_lease(&l_reused) == HEX_OK);
  assert(broker.release_lease(&l3) == HEX_OK);
  assert(broker.free_lease_pages() == 6u);

  PageSpan part_a{};
  PageSpan part_b{};
  assert(broker.acquire_lease(2u * kWasmPageBytes, 5u, &part_a) == HEX_OK);
  assert(broker.acquire_lease(4u * kWasmPageBytes, 6u, &part_b) == HEX_OK);
  assert(part_a.start_page == 0u);
  assert(part_b.start_page == 2u);
  assert(broker.committed_pages() == 6u);
  assert(broker.grow_count() == grows_before);
}

void test_soft_limit_fail_closed() {
  // 1. Mobile default soft limit is the 80 MiB engine ceiling (1280 pages).
  assert(PageBroker::default_soft_limit_for_profile(HEX_PROFILE_MOBILE) ==
         kDefaultMobileSoftLimitBytes);
  assert(PageBroker::default_soft_limit_for_profile(HEX_PROFILE_DESKTOP) ==
         kDefaultDesktopSoftLimitBytes);

  // 2. Small explicit soft limit (8 pages = 512 KiB) enforces fail-closed HEX_ERR_OOM.
  PageBroker broker;
  assert(broker.init_native(
             g_test_backing_a,
             sizeof(g_test_backing_a),
             HEX_PROFILE_MOBILE,
             8u * kWasmPageBytes) == HEX_OK);

  PageSpan p1{};
  assert(broker.alloc_pages(RegionKind::FIXED, 5u, 1u, &p1) == HEX_OK);
  assert(broker.committed_pages() == 5u);
  const uint32_t grows_before = broker.grow_count();

  // Requesting 4 more pages (total 9 > soft limit 8) must return HEX_ERR_OOM with no mutation.
  PageSpan overflow{};
  assert(broker.alloc_pages(RegionKind::LEASE, 4u, 2u, &overflow) == HEX_ERR_OOM);
  assert(!overflow.is_valid());
  assert(broker.committed_pages() == 5u);
  assert(broker.next_page() == 5u);
  assert(broker.grow_count() == grows_before);
  assert(broker.active_region_count(RegionKind::LEASE) == 0u);
  assert(broker.is_span_active(p1));

  // Raising soft limit via Desktop profile allows the 4-page allocation to succeed.
  assert(broker.set_profile(HEX_PROFILE_DESKTOP, 16u * kWasmPageBytes) == HEX_OK);
  assert(broker.soft_limit_pages() == 16u);
  assert(broker.alloc_pages(RegionKind::LEASE, 4u, 2u, &overflow) == HEX_OK);
  assert(overflow.start_page == 5u);
  assert(overflow.page_count == 4u);
  assert(broker.committed_pages() == 9u);

  // Exceeding physical native backing capacity also fails closed with HEX_ERR_OOM.
  assert(broker.set_soft_limit_bytes(kDefaultMobileSoftLimitBytes) == HEX_OK);
  PageSpan too_big{};
  assert(broker.alloc_pages(RegionKind::PROFILE, 100u, 3u, &too_big) == HEX_ERR_OOM);
  assert(!too_big.is_valid());
  assert(broker.committed_pages() == 9u);
}

struct DeterminismSnapshot {
  uint32_t start_pages[6];
  uint32_t page_counts[6];
  uint32_t byte_lens[6];
  uint32_t rel_offsets[6];
  uint32_t committed_pages;
  uint32_t grow_count;
  uint32_t free_lease_pages;
};

DeterminismSnapshot run_deterministic_sequence(uint8_t* backing, size_t backing_bytes) {
  PageBroker broker;
  assert(broker.init_native(backing, backing_bytes, HEX_PROFILE_MOBILE, 32u * kWasmPageBytes) ==
         HEX_OK);

  PageSpan s0{};
  PageSpan s1{};
  PageSpan s2{};
  PageSpan s3{};
  PageSpan s4{};
  PageSpan s5{};

  assert(broker.alloc_pages(RegionKind::FIXED, 4u, 10u, &s0) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::PROFILE, 6u, 20u, &s1) == HEX_OK);
  assert(broker.acquire_lease(3u * kWasmPageBytes, 30u, &s2) == HEX_OK);
  assert(broker.acquire_lease(2u * kWasmPageBytes, 31u, &s3) == HEX_OK);
  assert(broker.release_lease(&s2) == HEX_OK);
  assert(broker.acquire_lease(2u * kWasmPageBytes, 32u, &s4) == HEX_OK);
  assert(broker.acquire_lease(1u * kWasmPageBytes, 33u, &s5) == HEX_OK);

  const uintptr_t base_addr = reinterpret_cast<uintptr_t>(s0.ptr);
  const PageSpan* spans[6] = {&s0, &s1, &s3, &s4, &s5, &s0};

  DeterminismSnapshot snap{};
  for (uint32_t i = 0u; i < 6u; ++i) {
    snap.start_pages[i] = spans[i]->start_page;
    snap.page_counts[i] = spans[i]->page_count;
    snap.byte_lens[i] = spans[i]->byte_len;
    snap.rel_offsets[i] =
        static_cast<uint32_t>(reinterpret_cast<uintptr_t>(spans[i]->ptr) - base_addr);
  }
  snap.committed_pages = broker.committed_pages();
  snap.grow_count = broker.grow_count();
  snap.free_lease_pages = broker.free_lease_pages();
  return snap;
}

// #9993: exercise lifecycle transitions through the public allocation API.
void test_profile_reuse_and_reset_generation() {
  PageBroker broker;
  assert(broker.init_native(g_test_backing_a, sizeof(g_test_backing_a),
                            HEX_PROFILE_MOBILE, 4u * kWasmPageBytes) == HEX_OK);
  PageSpan fixed{}, first{}, live{}, tail{}, reused{};
  assert(broker.alloc_pages(RegionKind::FIXED, 1u, 1u, &fixed) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::PROFILE, 1u, 2u, &first) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::LEASE, 1u, 3u, &live) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::PROFILE, 1u, 4u, &tail) == HEX_OK);
  const uint32_t grows = broker.grow_count();
  broker.release_profile_regions();
  assert(broker.next_page() == 3u && broker.free_lease_pages() == 1u);
  assert(broker.is_span_active(fixed) && broker.is_span_active(live));
  assert(!broker.is_span_active(first) && !broker.is_span_active(tail));
  assert(broker.alloc_pages(RegionKind::PROFILE, 1u, 2u, &reused) == HEX_OK);
  assert(reused.start_page == first.start_page && broker.grow_count() == grows);
  assert(!broker.is_span_active(first));
  broker.reset_all();
  PageSpan next{};
  assert(broker.alloc_pages(RegionKind::FIXED, 1u, 1u, &next) == HEX_OK);
  assert(next.start_page == fixed.start_page && next.slot_index == fixed.slot_index);
  assert(next.generation != fixed.generation);
  assert(!broker.is_span_active(fixed) && broker.is_span_active(next));
}

void test_fragmented_page_accounting() {
  constexpr uint32_t n = hex::core::kMaxFreeLeaseRanges;
  // Keep a live separator after each one-page hole. Requests for two pages
  // must extend the tail, so every list transition is deterministic.
  alignas(64) static uint8_t backing[(2u * n + 7u) * kWasmPageBytes];
  PageBroker broker;
  auto fragmented = [&](uint32_t count) {
    assert(broker.init_native(backing, sizeof(backing)) == HEX_OK);
    PageSpan holes[n]{}, fixed{};
    for (uint32_t i = 0; i < count; ++i) {
      assert(broker.alloc_pages(RegionKind::LEASE, 1u, i, &holes[i]) == HEX_OK);
      assert(broker.alloc_pages(RegionKind::FIXED, 1u, i, &fixed) == HEX_OK);
    }
    for (uint32_t i = 0; i < count; ++i) assert(broker.release_lease(&holes[i]) == HEX_OK);
    assert(broker.free_lease_pages() == count);
  };

  // A full table must not drop a profile. Once the tail is released, all
  // its pages can be reclaimed by retrying the profile release.
  fragmented(n);
  PageSpan profile{}, end{};
  assert(broker.alloc_pages(RegionKind::PROFILE, 2u, 1u, &profile) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::LEASE, 2u, 2u, &end) == HEX_OK);
  broker.release_profile_regions();
  assert(broker.is_span_active(profile) && broker.is_span_active(end));
  assert(broker.release_lease(&end) == HEX_OK);
  broker.release_profile_regions();
  assert(!broker.is_span_active(profile));
  assert(broker.next_page() == 2u * n && broker.free_lease_pages() == n);

  // An interior release can fail without relinquishing ownership.
  fragmented(n);
  PageSpan interior{};
  assert(broker.alloc_pages(RegionKind::LEASE, 2u, 1u, &interior) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::LEASE, 2u, 2u, &end) == HEX_OK);
  assert(broker.release_lease(&interior) == HEX_ERR_RESOURCE_LIMIT);
  assert(broker.is_span_active(interior) && broker.is_span_active(end));
  assert(broker.release_lease(&end) == HEX_OK);
  assert(broker.release_lease(&interior) == HEX_OK);
  assert(broker.next_page() == 2u * n && broker.free_lease_pages() == n);

  // When a free tail already occupies the last slot, reclaim that slot and
  // retry the interior release, for both a lease and a profile.
  for (const auto kind : {RegionKind::LEASE, RegionKind::PROFILE}) {
    fragmented(n - 1u);
    PageSpan middle{}, separator{}, last{}, reused{};
    assert(broker.alloc_pages(kind, 2u, 1u, &middle) == HEX_OK);
    const uint32_t start = middle.start_page;
    assert(broker.alloc_pages(RegionKind::FIXED, 2u, 2u, &separator) == HEX_OK);
    assert(broker.alloc_pages(RegionKind::LEASE, 2u, 3u, &last) == HEX_OK);
    assert(broker.release_lease(&last) == HEX_OK);
    if (kind == RegionKind::LEASE) {
      assert(broker.release_lease(&middle) == HEX_OK);
    } else {
      broker.release_profile_regions();
    }
    assert(broker.next_page() == separator.end_page() && broker.is_span_active(separator));
    assert(broker.alloc_pages(kind, 2u, 4u, &reused) == HEX_OK);
    assert(reused.start_page == start && broker.free_lease_pages() == n - 1u);
  }
}

void test_two_run_determinism() {
  const DeterminismSnapshot run1 =
      run_deterministic_sequence(g_test_backing_a, sizeof(g_test_backing_a));
  const DeterminismSnapshot run2 =
      run_deterministic_sequence(g_test_backing_b, sizeof(g_test_backing_b));
  assert(std::memcmp(&run1, &run2, sizeof(DeterminismSnapshot)) == 0);
}

void test_engine_ctx_and_result_handle_table() {
  HexEngineCtx ctx{};
  assert(ctx.init_native(g_test_backing_a,
                         sizeof(g_test_backing_a),
                         HEX_PROFILE_MOBILE,
                         24u * kWasmPageBytes) == HEX_OK);
  assert(ctx.profile.tier == HEX_PROFILE_MOBILE);
  assert(ctx.profile.limits.type_arena_max_bytes == HEX_MOBILE_TYPE_ARENA_BYTES);
  assert(ctx.profile.soft_limit_bytes == 24u * kWasmPageBytes);
  assert(hex::core::hex_engine_result_active_count(&ctx) == 0u);

  // Switch profile to Desktop with configurable soft limit.
  assert(ctx.set_profile(HEX_PROFILE_DESKTOP, 48u * kWasmPageBytes) == HEX_OK);
  assert(ctx.profile.tier == HEX_PROFILE_DESKTOP);
  assert(ctx.profile.limits.type_arena_max_bytes == HEX_DESKTOP_TYPE_ARENA_BYTES);
  assert(ctx.profile.soft_limit_bytes == 48u * kWasmPageBytes);

  // Allocate a lease, bind to default_session.emit, and register a result handle.
  PageSpan emit_span{};
  assert(ctx.broker.acquire_lease(kWasmPageBytes, 77u, &emit_span) == HEX_OK);
  hex::Arena emit_arena;
  assert(ctx.broker.bind_arena(emit_span, &emit_arena) == HEX_OK);
  ctx.default_session.emit = &emit_arena;

  char* out_text = static_cast<char*>(emit_arena.alloc_bytes(16u, 8u));
  assert(out_text != nullptr);
  std::memcpy(out_text, "int f(){return0}", 16u);
  ctx.default_session.result.text = out_text;
  ctx.default_session.result.text_len = 16u;

  const HexResultHandle h1 = hex::core::hex_engine_result_create(
      &ctx,
      ctx.default_session.result.text,
      ctx.default_session.result.text_len,
      HEX_RESULT_KIND_DECOMP_TEXT);
  assert(h1 != HEX_RESULT_HANDLE_INVALID);
  assert(hex::core::hex_engine_result_is_valid(&ctx, h1));
  assert(hex::core::hex_engine_result_ptr(&ctx, h1) == out_text);
  assert(hex::core::hex_engine_result_len(&ctx, h1) == 16u);
  assert(hex::core::hex_engine_result_kind(&ctx, h1) == HEX_RESULT_KIND_DECOMP_TEXT);
  assert(hex::core::hex_engine_result_active_count(&ctx) == 1u);

  // Release handle and verify stale handle fails closed.
  assert(hex::core::hex_engine_result_release(&ctx, h1) == HEX_OK);
  assert(!hex::core::hex_engine_result_is_valid(&ctx, h1));
  assert(hex::core::hex_engine_result_ptr(&ctx, h1) == nullptr);
  assert(hex::core::hex_engine_result_len(&ctx, h1) == 0u);
  assert(hex::core::hex_engine_result_kind(&ctx, h1) == HEX_RESULT_KIND_NONE);
  assert(hex::core::hex_engine_result_release(&ctx, h1) == HEX_ERR_INVALID_ARG);
  assert(hex::core::hex_engine_result_active_count(&ctx) == 0u);

  // Re-allocating reuses slot with a strictly different generation handle.
  const HexResultHandle h2 =
      hex::core::hex_engine_result_create(&ctx, out_text, 16u, HEX_RESULT_KIND_JSON);
  assert(h2 != HEX_RESULT_HANDLE_INVALID);
  assert(h2 != h1);
  assert(!hex::core::hex_engine_result_is_valid(&ctx, h1));
  assert(hex::core::hex_engine_result_is_valid(&ctx, h2));
  assert(hex::core::hex_engine_result_kind(&ctx, h2) == HEX_RESULT_KIND_JSON);

  ctx.reset_all();
  assert(!hex::core::hex_engine_result_is_valid(&ctx, h2));
  assert(hex::core::hex_engine_result_active_count(&ctx) == 0u);
  assert(ctx.broker.committed_pages() == 0u);
}

}  // namespace

int main() {
  test_page_allocation_and_alignment();
  test_region_separation_fixed_profile_lease();
  test_lease_release_coalesce_and_reuse();
  test_soft_limit_fail_closed();
  test_profile_reuse_and_reset_generation();
  test_fragmented_page_accounting();
  test_two_run_determinism();
  test_engine_ctx_and_result_handle_table();
  std::puts("test_page_broker_native: PASS");
  return 0;
}
