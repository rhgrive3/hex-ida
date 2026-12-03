#include "decompiler/passes/arm64_general_emit.hpp"

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

namespace hex::decompiler::passes {
void set_general_scratch_arena(hex::Arena* scratch);
}

namespace {

alignas(16) uint8_t g_emit_buf[512u * 1024u];
alignas(16) uint8_t g_scratch_buf[512u * 1024u];

static uint32_t encode_ret() { return 0xD65F03C0u; }
static uint32_t encode_mov_x0_imm(uint16_t imm16) {
  return 0xD2800000u | (static_cast<uint32_t>(imm16) << 5);
}
static uint32_t encode_mov_x19_x0() { return 0xAA0003F3u; }
static uint32_t encode_mov_x0_x19() { return 0xAA1303E0u; }
static uint32_t encode_blr(uint32_t rn) { return 0xD63F0000u | ((rn & 31u) << 5); }
static uint32_t encode_br(uint32_t rn) { return 0xD61F0000u | ((rn & 31u) << 5); }
static uint32_t encode_cbz_x0(int32_t insn_delta) {
  const uint32_t imm19 = static_cast<uint32_t>(insn_delta) & 0x7FFFFu;
  return 0xB4000000u | (imm19 << 5);
}
static uint32_t encode_b(int32_t insn_delta) {
  const uint32_t imm26 = static_cast<uint32_t>(insn_delta) & 0x3FFFFFFu;
  return 0x14000000u | imm26;
}
static uint32_t encode_bl(int32_t insn_delta) {
  const uint32_t imm26 = static_cast<uint32_t>(insn_delta) & 0x3FFFFFFu;
  return 0x94000000u | imm26;
}

static void check_ok_contains(const uint32_t* words, uint32_t count, uint64_t base,
                              const char* name, const char* needle) {
  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(g_emit_buf, sizeof(g_emit_buf));
  scratch_arena.init_fixed(g_scratch_buf, sizeof(g_scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch_arena);

  const char* ptr = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  const HexStatus st = hex::decompiler::passes::try_emit_arm64_general(
      words, count, base, name, name ? static_cast<uint32_t>(std::strlen(name)) : 0u,
      0u, emit_arena, &ptr, &len, &lm, &lm_cnt);
  hex::decompiler::passes::set_general_scratch_arena(nullptr);

  if (st != HEX_OK) {
    std::fprintf(stderr, "FAIL case=%s st=%d\n", name ? name : "null", static_cast<int>(st));
  }
  assert(st == HEX_OK);
  assert(ptr != nullptr && len > 0u);
  if (needle) {
    bool found = false;
    const size_t nlen = std::strlen(needle);
    for (uint32_t i = 0u; i + nlen <= len; ++i) {
      if (std::memcmp(ptr + i, needle, nlen) == 0) {
        found = true;
        break;
      }
    }
    if (!found) {
      std::fprintf(stderr, "FAIL case=%s missing needle=%s\n%.*s\n", name ? name : "null", needle, static_cast<int>(len), ptr);
    }
    assert(found);
  }
}

}  // namespace

int main() {
  std::printf("test_bainary_l6_decompiler_native...\n");

  // 1. Indirect call (blr x8) after conditional early return + external tail call (b)
  {
    const uint32_t words[] = {
        encode_mov_x19_x0(),
        encode_cbz_x0(4),         // if x0 == 0 -> idx 5
        encode_blr(8u),           // indirect call via x8
        encode_mov_x0_x19(),
        encode_b(0x100),          // external tail call
        encode_mov_x0_imm(0u),    // idx 5: early return 0
        encode_ret(),
    };
    check_ok_contains(words, 7u, 0x100000000ULL, "fn_indirect_tail", "x8");
  }

  // 2. Indirect branch (br x8) + detached cold/exception block after ret
  {
    const uint32_t words[] = {
        encode_cbz_x0(2),         // if x0 == 0 -> idx 2
        encode_br(8u),            // indirect branch
        encode_mov_x0_imm(1u),    // idx 2
        encode_ret(),
        encode_bl(0x40),          // idx 4: detached cold/exception block
        encode_ret(),
    };
    check_ok_contains(words, 6u, 0x100001000ULL, "fn_br_detached", "fn_br_detached");
  }

  // 3. ObjC method identifier emitted cleanly by general emitter
  {
    const uint32_t words[] = {
        encode_mov_x0_imm(42u),
        encode_ret(),
    };
    check_ok_contains(words, 2u, 0x100002000ULL, "objc_L6TestClass_answer", "42");
  }

  std::printf("  [PASS] test_bainary_l6_decompiler_native\n");
  return 0;
}
