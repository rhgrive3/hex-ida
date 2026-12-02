#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../include/hex_deobf.hpp"

// G4: Verify frozen v1 ABI layout and critical field offsets.
static_assert(sizeof(HexArm64EmuState) == 0x1138u, "HexArm64EmuState v1 size must remain 0x1138");
static_assert(alignof(HexArm64EmuState) == 8u, "HexArm64EmuState v1 align must remain 8");
static_assert(offsetof(HexArm64EmuState, x) == 0x000u, "x offset");
static_assert(offsetof(HexArm64EmuState, sp) == 0x0F8u, "sp offset");
static_assert(offsetof(HexArm64EmuState, pc) == 0x100u, "pc offset");
static_assert(offsetof(HexArm64EmuState, nzcv) == 0x108u, "nzcv offset");
static_assert(offsetof(HexArm64EmuState, fault_code) == 0x114u, "fault_code offset");
static_assert(offsetof(HexArm64EmuState, stack) == 0x138u, "stack offset");

static void encode_le32(uint8_t* dst, uint32_t word) {
  dst[0] = static_cast<uint8_t>(word & 0xFFu);
  dst[1] = static_cast<uint8_t>((word >> 8) & 0xFFu);
  dst[2] = static_cast<uint8_t>((word >> 16) & 0xFFu);
  dst[3] = static_cast<uint8_t>((word >> 24) & 0xFFu);
}

static void test_basic_integer_and_determinism() {
  // movz x0, #0x12
  // movz x1, #0x30
  // add  x0, x0, x1
  // ret
  const uint32_t prog[] = {
      0xD2800240u,  // movz x0, #18
      0xD2800601u,  // movz x1, #48
      0x8B010000u,  // add x0, x0, x1
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  for (size_t i = 0; i < 4; ++i) encode_le32(code + i * 4, prog[i]);

  HexArm64EmuState s1{};
  HexArm64EmuState s2{};
  assert(hex_arm64_emu_init(&s1, 0x1000u, 0x1000u, sizeof(code), 64u) == HEX_OK);
  assert(hex_arm64_emu_init(&s2, 0x1000u, 0x1000u, sizeof(code), 64u) == HEX_OK);

  assert(hex_arm64_emu_run(&s1, code, sizeof(code)) == HEX_OK);
  assert(hex_arm64_emu_run(&s2, code, sizeof(code)) == HEX_OK);

  assert(s1.halted == 1u);
  assert(s1.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(s1.x[0] == 66u);
  assert(s1.x[1] == 48u);
  assert(s1.step_count == 4u);
  assert(std::memcmp(&s1, &s2, sizeof(HexArm64EmuState)) == 0);
}

static void test_stack_store_load_and_branch() {
  // sub sp, sp, #16
  // movz x2, #0x55
  // str x2, [sp, #0]
  // ldr x0, [sp, #0]
  // add sp, sp, #16
  // cmp x0, #0x55
  // b.eq +8
  // movz x0, #0
  // ret
  const uint32_t prog[] = {
      0xD10043FFu,  // sub sp, sp, #16
      0xD2800AA2u,  // movz x2, #0x55
      0xF90003E2u,  // str x2, [sp]
      0xF94003E0u,  // ldr x0, [sp]
      0x910043FFu,  // add sp, sp, #16
      0xF101541Fu,  // cmp x0, #0x55
      0x54000040u,  // b.eq +8 (skip movz x0, #0)
      0xD2800000u,  // movz x0, #0
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  for (size_t i = 0; i < 9; ++i) encode_le32(code + i * 4, prog[i]);

  HexArm64EmuState st{};
  assert(hex_arm64_emu_init(&st, 0x2000u, 0x2000u, sizeof(code), 64u) == HEX_OK);
  const uint64_t initial_sp = st.sp;
  assert(hex_arm64_emu_run(&st, code, sizeof(code)) == HEX_OK);
  assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(st.x[0] == 0x55u);
  assert(st.sp == initial_sp);
  assert((st.nzcv & (1u << 30)) != 0u);  // Z flag set
}

static void test_fp_simd_fail_closed_v1() {
  // fadd d0, d0, d1 (0x1E612800) -> unsupported in P0 v1 C++ emu (Phase 7 target)
  const uint32_t prog[] = {
      0x1E612800u,  // fadd d0, d0, d1
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  encode_le32(code + 0, prog[0]);
  encode_le32(code + 4, prog[1]);

  HexArm64EmuState st{};
  assert(hex_arm64_emu_init(&st, 0x3000u, 0x3000u, sizeof(code), 16u) == HEX_OK);
  const HexStatus rc = hex_arm64_emu_step(&st, code, sizeof(code));
  (void)rc;
  assert(st.fault_code == HEX_ARM64_FAULT_UNSUPPORTED_INSN);
  assert(st.halted == 1u);
}

int main() {
  test_basic_integer_and_determinism();
  test_stack_store_load_and_branch();
  test_fp_simd_fail_closed_v1();
  std::puts("test_mini_arm64_emu_native: PASS");
  return 0;
}
