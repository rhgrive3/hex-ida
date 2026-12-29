#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../include/hex_type_system.hpp"
#include "../src/core/page_broker.hpp"
#include "../src/decompiler/decomp_arena.hpp"
#include "../src/engine_runtime.hpp"

using hex::core::PageBroker;
using hex::core::PageSpan;
using hex::core::RegionKind;
using hex::core::kWasmPageBytes;

extern "C" uint32_t hex_engine_decompile_arm64_ir_v2_probe(
    const uint32_t* words, uint32_t n, uint32_t base_lo, uint32_t base_hi);

namespace {

alignas(64) uint8_t g_broker_backing[16u * kWasmPageBytes];

void test_profile_region_reclamation() {
  PageBroker broker;
  assert(broker.init_native(
             g_broker_backing,
             sizeof(g_broker_backing),
             HEX_PROFILE_MOBILE,
             8u * kWasmPageBytes) == HEX_OK);

  // Case A: tail PROFILE regions rewind next_page_ on release_profile_regions().
  PageSpan fixed{};
  assert(broker.alloc_pages(RegionKind::FIXED, 2u, 1u, &fixed) == HEX_OK);
  PageSpan p1{};
  PageSpan p2{};
  assert(broker.alloc_pages(RegionKind::PROFILE, 3u, 2u, &p1) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::PROFILE, 3u, 3u, &p2) == HEX_OK);
  assert(broker.next_page() == 8u);

  // At soft limit (8 pages): allocating another PROFILE page must fail.
  PageSpan overflow{};
  assert(broker.alloc_pages(RegionKind::PROFILE, 1u, 4u, &overflow) == HEX_ERR_OOM);

  broker.release_profile_regions();
  assert(broker.active_region_count(RegionKind::PROFILE) == 0u);
  assert(broker.next_page() == 2u);
  assert(broker.free_lease_pages() == 0u);

  // Re-allocating 6 PROFILE pages must now succeed in the reclaimed pages.
  PageSpan p3{};
  assert(broker.alloc_pages(RegionKind::PROFILE, 6u, 5u, &p3) == HEX_OK);
  assert(p3.start_page == 2u);
  assert(broker.next_page() == 8u);

  // Case B: middle PROFILE region sandwiched before an active LEASE moves to free_leases_.
  broker.release_profile_regions();
  assert(broker.next_page() == 2u);

  PageSpan mid_prof{};
  PageSpan tail_lease{};
  assert(broker.alloc_pages(RegionKind::PROFILE, 4u, 6u, &mid_prof) == HEX_OK);
  assert(broker.alloc_pages(RegionKind::LEASE, 2u, 7u, &tail_lease) == HEX_OK);
  assert(broker.next_page() == 8u);

  broker.release_profile_regions();
  assert(broker.active_region_count(RegionKind::PROFILE) == 0u);
  assert(broker.is_span_active(fixed));
  assert(broker.is_span_active(tail_lease));
  assert(broker.free_lease_pages() == 4u);

  // A subsequent LEASE of 4 pages must reuse the reclaimed PROFILE pages without OOM.
  PageSpan reused_lease{};
  assert(broker.acquire_lease(4u * kWasmPageBytes, 8u, &reused_lease) == HEX_OK);
  assert(reused_lease.start_page == mid_prof.start_page);
  assert(broker.free_lease_pages() == 0u);

  assert(broker.release_lease(&reused_lease) == HEX_OK);
  assert(broker.release_lease(&tail_lease) == HEX_OK);
  std::printf("  [PASS] PageBroker::release_profile_regions reclaims pages\n");
}

void test_volatile_arena_invalid_slot_preserves_til() {
  assert(hex_type_arena_init() == HEX_OK);
  uint8_t* slot0 = hex_type_arena_alloc_slot(HEX_ARENA_SLOT_CORE_TIL, 64u);
  assert(slot0 != nullptr);
  slot0[0] = 0x5Au;
  slot0[63] = 0xA5u;
  assert(hex_type_arena_slot_used(HEX_ARENA_SLOT_CORE_TIL) == 64u);

  // Constructing VolatileArena with an out-of-range slot must fail closed
  // WITHOUT calling hex_type_arena_init() or wiping resident TIL slot 0.
  {
    hex_decomp::VolatileArena bad_arena(999u);
    assert(bad_arena.oom == true);
    assert(bad_arena.alloc_raw(16u) == nullptr);
    assert(bad_arena.mark() == 0u);
    bad_arena.rewind(0u);
  }

  assert(hex_type_arena_slot_used(HEX_ARENA_SLOT_CORE_TIL) == 64u);
  assert(slot0[0] == 0x5Au);
  assert(slot0[63] == 0xA5u);
  std::printf("  [PASS] VolatileArena invalid slot fails closed without wiping TIL\n");
}

void test_profile_switch_checks_capacity() {
  assert(hex_type_arena_init() == HEX_OK);
  assert(hex_get_runtime_profile() == HEX_PROFILE_MOBILE);
  // Desktop profile requires 48 MiB, which exceeds native 18 MiB backing (and, with the decompiler reserve, the 80 MiB WASM ceiling).
  assert(hex_set_runtime_profile(HEX_PROFILE_DESKTOP) == HEX_ERR_RESOURCE_LIMIT);
  assert(hex_get_runtime_profile() == HEX_PROFILE_MOBILE);
  std::printf("  [PASS] hex_set_runtime_profile rejects oversized tier fail-closed\n");
}

void test_ir_v2_probe_clears_last_output() {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t words[2] = {0x0b010000u, 0xd65f03c0u};
  const char* name = "probe_clear_test";
  assert(hex_engine_decompile_arm64(
             words, 2u, 0x10000ULL, name,
             static_cast<uint32_t>(std::strlen(name)), 1u) == HEX_OK);
  assert(hex_engine_decompile_get_text_ptr() != nullptr);
  assert(hex_engine_decompile_get_text_len() > 0u);

  (void)hex_engine_decompile_arm64_ir_v2_probe(words, 2u, 0x10000u, 0u);
  assert(hex_engine_decompile_get_text_ptr() == nullptr);
  assert(hex_engine_decompile_get_text_len() == 0u);
  std::printf("  [PASS] hex_engine_decompile_arm64_ir_v2_probe clears last output\n");
}

void test_init_wasm_at_native_unsupported() {
  PageBroker broker;
  assert(broker.init_wasm_at(1u, HEX_PROFILE_MOBILE, 8u * kWasmPageBytes) == HEX_ERR_UNSUPPORTED);
  assert(!broker.initialized());
  std::printf("  [PASS] PageBroker::init_wasm_at fails cleanly on native\n");
}

}  // namespace

int main() {
  std::printf("Running test_wasm_memory_ownership_native...\n");
  test_profile_region_reclamation();
  test_volatile_arena_invalid_slot_preserves_til();
  test_profile_switch_checks_capacity();
  test_ir_v2_probe_clears_last_output();
  test_init_wasm_at_native_unsupported();
  std::printf("ALL test_wasm_memory_ownership_native PASSED\n");
  return 0;
}
