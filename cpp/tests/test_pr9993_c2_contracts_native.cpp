// PR #9993 lane C2: bounded execution of recovered audit contracts outside the decompiler
// (ledger rows are named per section; regression IDs PR9993-B<batch>-<row>).
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "../src/engine_runtime.hpp"

extern "C" uint32_t hex_engine_decompile_arm64_ir_v2_probe(
    const uint32_t* words, uint32_t n, uint32_t base_lo, uint32_t base_hi);

static int checks;
static int failed;
static void test(bool condition, const char* label) {
  ++checks;
  if (!condition) {
    ++failed;
    std::fprintf(stderr, "FAIL %d: %s\n", checks, label);
  }
}

// Rows 90/91 (PR9993-B7-90, PR9993-B8-91): the IR v2 probe must not wipe scratch
// allocations the caller still owns (the base called reset_shared_scratch_arena()).
static void engine_probe_scratch() {
  test(hex_engine_init() == HEX_OK, "init");
  hex_engine_scratch_reset();
  auto* held = static_cast<uint8_t*>(hex_engine_scratch_alloc(256u));
  test(held != nullptr, "scratch alloc");
  if (!held) return;
  for (unsigned i = 0; i < 256u; ++i) held[i] = static_cast<uint8_t>(i * 7u + 3u);
  const uint32_t used_before = hex::runtime::get_arena_stats().scratch_used;
  const uint32_t words[2] = {0x0b010000u, 0xd65f03c0u};
  for (int round = 0; round < 3; ++round) {
    (void)hex_engine_decompile_arm64_ir_v2_probe(words, 2u, 0x10000u, 0u);
  }
  test(hex::runtime::get_arena_stats().scratch_used == used_before, "probe keeps scratch high-water");
  bool intact = true;
  for (unsigned i = 0; i < 256u; ++i) intact &= held[i] == static_cast<uint8_t>(i * 7u + 3u);
  test(intact, "probe preserves caller scratch bytes");
  auto* next = static_cast<uint8_t*>(hex_engine_scratch_alloc(16u));
  test(next == nullptr || next >= held + 256u, "later scratch allocation does not reuse held bytes");
  test(hex_engine_decompile_get_text_ptr() == nullptr && hex_engine_decompile_get_text_len() == 0u,
       "probe clears last output");
  hex_engine_scratch_reset();
}

// Rows 90/91: an out_len that aliases the source text is rejected before anything is
// written (the base cleared *out_len first, corrupting src[0..3], then rewrote).
static void engine_rewrite_aliasing() {
  static const char kText[] = "void f(int *p) { p[1] = p[0]; }\n";
  alignas(4) char src[64];
  char dst[256];
  uint32_t len = 0xffffffffu;
  for (unsigned off = 0; off + 4u <= 32u; off += 4u) {
    std::memcpy(src, kText, sizeof(kText));
    auto* alias = reinterpret_cast<uint32_t*>(src + off);
    const HexStatus st = hex_engine_rewrite_typed_pointers_c(
        src, static_cast<uint32_t>(sizeof(kText) - 1u), dst, sizeof(dst), alias, 0u);
    test(st == HEX_ERR_INVALID_ARG, "out_len inside src rejected");
    test(std::memcmp(src, kText, sizeof(kText)) == 0, "src untouched when out_len aliases it");
  }
  std::memcpy(src, kText, sizeof(kText));
  len = 0xffffffffu;
  test(hex_engine_rewrite_typed_pointers_c(src, static_cast<uint32_t>(sizeof(kText) - 1u),
                                           nullptr, 16u, &len, 0u) == HEX_ERR_INVALID_ARG &&
           len == 0u,
       "null dst clears out_len");
  len = 0xffffffffu;
  const HexStatus ok = hex_engine_rewrite_typed_pointers_c(
      src, static_cast<uint32_t>(sizeof(kText) - 1u), dst, sizeof(dst), &len, 0u);
  test(ok == HEX_OK && len < sizeof(dst), "disjoint buffers are still accepted");
}

int main() {
  engine_probe_scratch();
  engine_rewrite_aliasing();
  std::printf("test_pr9993_c2_contracts_native: %d/%d checks passed\n", checks - failed, checks);
  return failed ? 1 : 0;
}
