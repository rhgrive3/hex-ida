// Edge cases of the batch scans that the wrappers cannot show directly, and
// reserved function names in RV64 output.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "targets/riscv64_decomp.hpp"
#include "targets/arm64_decode.hpp"

extern "C" int32_t hex_arm64_value_shapes(const uint32_t*, uint32_t, void*, void*, uint32_t);
extern "C" int32_t hex_arm64_scan_loop_kills(const uint32_t*, uint32_t, uint64_t, uint32_t, const uint32_t*, void*,
                                             void*, uint32_t, uint32_t*, uint32_t, uint32_t);
extern "C" HexStatus hex_arm64_program_scan_init(uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" HexStatus hex_arm64_program_scan_chunk(const uint32_t*, uint32_t, uint8_t*, uint64_t*, uint64_t*,
                                                  uint32_t, uint64_t*, uint64_t*, uint8_t*, uint32_t, uint32_t*);
extern "C" int32_t hex_auto_function_window(uint8_t*, uint32_t, uint32_t, uint64_t);

extern "C" int32_t hex_auto_xref(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t);

static int g_failures = 0;
#define CHECK(cond) \
  do { \
    if (!(cond)) { \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++g_failures; \
    } \
  } while (0)

// REG-LOOP-KILL-VECTOR-BASE: L: <word>; b L.
static uint32_t kills(uint32_t word) {
  const uint32_t words[] = {word, 0x17FFFFFFu};
  const uint32_t marks[] = {0x80000001u, 1u << 15u};
  alignas(8) uint32_t state[100]{}, header[68]{};
  uint32_t mask[2]{};
  CHECK(hex_arm64_scan_loop_kills(words, 2u, 0x1000u, 0u, marks, state, header, 1u, mask, 2u, 1u) == 1);
  return mask[0];
}

static void test_pc_relative_zero_register_does_not_write_sp() {
  const uint32_t words[] = {
    0x9000001fu,  // adrp xzr, 0x1000
    0x910043e1u,  // add x1, sp, #16 (SP still unknown)
    0x1000001fu,  // adr xzr, . (discarded value, no reference)
    0x90000002u,  // adrp x2, 0x1000
    0x9100405fu,  // add sp, x2, #16 (legitimate SP materialization)
    0x9000001fu,  // adrp xzr, 0x1000 (must not overwrite that SP value)
    0x910023e1u,  // add x1, sp, #8 => 0x1018
    0xd65f03c0u,  // ret
  };
  for (const uint32_t flags : {0u, 1u}) {
    uint8_t kinds[8]{}, ref_kind[8]{};
    uint64_t call_from[8]{}, call_to[8]{}, ref_from[8]{}, ref_to[8]{};
    uint32_t counts[2]{};
    CHECK(hex_arm64_program_scan_init(0x1000u, 0u, 8u, flags) == HEX_OK);
    CHECK(hex_arm64_program_scan_chunk(words, 8u, kinds, call_from, call_to, 8u,
                                       ref_from, ref_to, ref_kind, 8u, counts) == HEX_OK);
    CHECK(counts[0] == 0u && counts[1] == 2u);
    CHECK(ref_from[0] == 0x1010u && ref_to[0] == 0x1010u);
    CHECK(ref_from[1] == 0x1018u && ref_to[1] == 0x1018u);
  }
  CHECK(kills(0x9000001fu) == 0u);  // ADRP to XZR does not kill SP at a loop header
  CHECK(kills(0x1000001fu) == 0u);  // ADR to XZR does not kill SP either
  CHECK(kills(0x90000002u) == (1u << 2u));
}

// REG-FUNCTION-WINDOW-ABSENT
static std::vector<uint64_t> window(const std::vector<uint64_t>& starts, uint64_t anchor) {
  const uint32_t n = static_cast<uint32_t>(starts.size());
  std::vector<uint64_t> block(2u * n + 1024u * 3u);
  std::memcpy(block.data(), starts.data(), 8u * n);
  const int32_t count = hex_auto_function_window(reinterpret_cast<uint8_t*>(block.data()),
                                                 static_cast<uint32_t>(block.size() * 8u), n, anchor);
  CHECK(count >= 0);
  std::vector<uint64_t> out;
  for (int32_t i = 0; i < count; ++i) out.push_back(block[2u * n + 3u * static_cast<uint32_t>(i)]);
  return out;
}

static bool rv64_named(const char* name, const char* signature) {
  const uint8_t ret[] = {0x67u, 0x80u, 0u, 0u};
  if (hex_engine_decompile_riscv64(ret, 4u, 0x1000u, name, static_cast<uint32_t>(std::strlen(name)),
                                   HEX_RISCV64_ABI_LP64) != HEX_OK) return false;
  const std::string text(hex_riscv64_decomp_get_text_ptr(), hex_riscv64_decomp_get_text_len());
  return text.find(signature) != std::string::npos;
}

// REG-MERGE-SPAN-WIDE: rows {0, len} and {start, len} of one-byte elements.
static int32_t merge(uint32_t start, uint32_t len) {
  alignas(8) uint32_t p[] = {0u, 0u, len, 0u, 0u, 1u, 0u, start, len, 0u, 0u, 1u, 1u};
  return hex_auto_xref(p, sizeof(p), 7u, 2u, 0u);
}

int main() {
  test_pc_relative_zero_register_does_not_write_sp();
  CHECK(merge(0x10u, 0x20u) == 0);
  CHECK(merge(0x80000000u, 0xC0000000u) != 0);

  // DEC-D2-007: LDR D1,literal targets V1. It neither changes X1
  // nor provides a GP base for field discovery.
  const uint32_t literal[] = {0xf9400441, 0x91000421, 0x5c000081, 0xf9000441};
  uint32_t state[384]{}, events[9]{};
  CHECK(hex_arm64_value_shapes(literal, 4, state, events, 1) == 1);
  CHECK(events[0] == 3 && events[1] == 8);
  // ARM64-R2-D6-001: self-adds with nonzero immediates change X1.
  CHECK(kills(0x91000421u) == 2u);
  CHECK(kills(0x91400421u) == 2u);
  CHECK(kills(0x91000021u) == 0u);
  CHECK(kills(0x91000041u) == 2u);
  // All 12-bit immediates, both shifts and every self-destination, including SP.
  // Addition modulo 2^64 fixes any input iff the increment is 0 modulo
  // 2^64. The maximum increment is 0xfff000, so literal zero is necessary.
  for (uint32_t reg = 0; reg < 32; ++reg) {
    for (uint32_t arg = 0; arg < 8192; ++arg) {
      const uint32_t w = 0x91000000u | (arg << 10) | (reg << 5) | reg;
      HexArm64PairedOffset p{};
      CHECK(hex_arm64_paired_offset(w, &p) && p.rn == reg && p.rd == reg);
      CHECK(p.imm == (arg % 4096) * (arg >= 4096 ? 4096u : 1u));
      CHECK(kills(w) == (arg % 4096 ? 1u << reg : 0u));
    }
  }
  CHECK(kills(0x3C810401u) == 1u);  // str q1,[x0],#16
  CHECK(kills(0x3C810C01u) == 1u);  // str q1,[x0,#16]!
  CHECK(kills(0x3DC00001u) == 0u);  // ldr q1,[x0]: X1 is not written

  using V = std::vector<uint64_t>;
  CHECK((window({0x100u, 0x200u, 0x300u}, 0x200u) == V{0x300u, 0x100u}));
  CHECK((window({0x100u, 0x300u, 0x400u}, 0x200u) == V{0x300u, 0x100u, 0x400u}));
  CHECK((window({0x300u}, 0x200u) == V{0x300u}));
  CHECK((window({0x100u}, 0x200u) == V{0x100u}));

  CHECK(rv64_named("sample", "uint64_t sample("));
  for (const char* name : {"uint64_t", "int32_t", "_Bool", "_Generic", "_Atomic", "while"})
    CHECK(rv64_named(name, (std::string("uint64_t fn_") + name + "(").c_str()));
  if (g_failures) return 1;
  std::puts("test_auto_scan_edges_native: PASS");
  return 0;
}
