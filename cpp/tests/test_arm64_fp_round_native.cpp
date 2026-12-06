// Scalar FRINT<mode> (round to an integral value in the same FP format).
//
// Each mode has a distinct C library equivalent. Collapsing them (for example
// treating FRINTA as a truncation) changes the returned value, so every mode
// and both widths are pinned. Half precision keeps its fail-closed result.
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {
constexpr uint32_t kRet = 0xd65f03c0u;
uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];

bool contains(const IrV2Result& r, const char* needle) {
  if (!r.text) return false;
  const size_t n = std::strlen(needle);
  for (uint32_t i = 0; i + n <= r.text_len; ++i) {
    if (std::memcmp(r.text + i, needle, n) == 0) return true;
  }
  return false;
}

HexStatus run_words(const uint32_t* words, uint32_t word_count, IrV2Result* out) {
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scratch_arena.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = word_count;
  in.base_addr = 0x2000u;
  in.name = "func0";
  in.name_len = 5;
  return decompile_arm64_ir_v2(out_arena, scratch_arena, in, out);
}

HexStatus run(uint32_t frint, IrV2Result* out) {
  const uint32_t words[] = {frint, kRet};
  return run_words(words, 2, out);
}

struct Case { uint32_t word; const char* expect; const char* ret_type; };
}  // namespace

int main() {
  const Case cases[] = {
      // double: frintn/p/m/z/a/x/i d0, d0
      {0x1e644000u, "nearbyint(fa1)", "double"}, {0x1e64c000u, "ceil(fa1)", "double"},
      {0x1e654000u, "floor(fa1)", "double"},     {0x1e65c000u, "trunc(fa1)", "double"},
      {0x1e664000u, "round(fa1)", "double"},     {0x1e674000u, "rint(fa1)", "double"},
      {0x1e67c000u, "nearbyint(fa1)", "double"},
      // float: frintn/p/m/z/a/x/i s0, s0
      {0x1e244000u, "nearbyintf(fa1)", "float"}, {0x1e24c000u, "ceilf(fa1)", "float"},
      {0x1e254000u, "floorf(fa1)", "float"},     {0x1e25c000u, "truncf(fa1)", "float"},
      {0x1e264000u, "roundf(fa1)", "float"},     {0x1e274000u, "rintf(fa1)", "float"},
      {0x1e27c000u, "nearbyintf(fa1)", "float"},
  };
  for (const Case& c : cases) {
    IrV2Result r{};
    const HexStatus st = run(c.word, &r);
    if (st != HEX_OK) std::fprintf(stderr, "%08x: status %d stage %d\n", c.word, st, r.failed_stage);
    assert(st == HEX_OK);
    assert(r.failed_stage == IRV2_OK);
    assert(contains(r, c.expect));
    assert(contains(r, c.ret_type));
  }

  // frinta h0, h0 (half precision) is not lowered: no C type to print it with.
  IrV2Result half{};
  assert(run(0x1ee64000u, &half) == HEX_ERR_UNSUPPORTED);
  assert(half.failed_stage == IRV2_SSA);
  // x0 holds an FP constant (mov w0,#0x42c80000; fmov s1,w0) and v0 is the
  // computed result. x0 is only FP-constant residue, so the float return is
  // inferred; an integer return of x0 would be a wrong value.
  {
    const uint32_t words[] = {0x52a85900u /* movz w0,#0x42c8,lsl 16 */, 0x1e270001u /* fmov s1,w0 */,
                              0x1e264000u /* frinta s0,s0 */,           0x1e210800u /* fmul s0,s0,s1 */,
                              kRet};
    IrV2Result r{};
    const HexStatus st = run_words(words, 5, &r);
    if (st != HEX_OK) std::fprintf(stderr, "fp residue: status %d stage %d\n", st, r.failed_stage);
    assert(st == HEX_OK);
    assert(contains(r, "float func0(float fa1)"));
    assert(contains(r, "return roundf(fa1) * 100.0f;"));
  }
  std::puts("test_arm64_fp_round_native: OK");
  return 0;
}
