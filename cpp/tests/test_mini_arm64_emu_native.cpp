#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

#include "hex_deobf.hpp"

// ============================================================================
// G4 ABI Layout Pinning: HexArm64EmuState size, alignment, and field offsets
// ============================================================================
static_assert(sizeof(HexArm64EmuState) == 0x1138u,
              "HexArm64EmuState size must stay pinned at 0x1138 bytes");
static_assert(alignof(HexArm64EmuState) == 8u,
              "HexArm64EmuState alignment must stay pinned at 8 bytes");
static_assert(HEX_ARM64_EMU_STACK_SIZE == 4096u,
              "HEX_ARM64_EMU_STACK_SIZE must stay 4096 bytes");
static_assert(offsetof(HexArm64EmuState, x) == 0x000u, "x offset mismatch");
static_assert(offsetof(HexArm64EmuState, sp) == 0x0F8u, "sp offset mismatch");
static_assert(offsetof(HexArm64EmuState, pc) == 0x100u, "pc offset mismatch");
static_assert(offsetof(HexArm64EmuState, nzcv) == 0x108u, "nzcv offset mismatch");
static_assert(offsetof(HexArm64EmuState, step_count) == 0x10Cu, "step_count offset mismatch");
static_assert(offsetof(HexArm64EmuState, step_limit) == 0x110u, "step_limit offset mismatch");
static_assert(offsetof(HexArm64EmuState, fault_code) == 0x114u, "fault_code offset mismatch");
static_assert(offsetof(HexArm64EmuState, code_va) == 0x118u, "code_va offset mismatch");
static_assert(offsetof(HexArm64EmuState, code_len) == 0x120u, "code_len offset mismatch");
static_assert(offsetof(HexArm64EmuState, halted) == 0x124u, "halted offset mismatch");
static_assert(offsetof(HexArm64EmuState, stack_base) == 0x128u, "stack_base offset mismatch");
static_assert(offsetof(HexArm64EmuState, stack_top) == 0x130u, "stack_top offset mismatch");
static_assert(offsetof(HexArm64EmuState, stack) == 0x138u, "stack offset mismatch");
static_assert(offsetof(HexArm64EmuState, stack) + HEX_ARM64_EMU_STACK_SIZE ==
                  sizeof(HexArm64EmuState),
              "stack must terminate at end of HexArm64EmuState");

namespace {

// Minimal ARM64 instruction encoders (AArch64 little-endian)
constexpr uint32_t kInsnNop = 0xD503201Fu;
constexpr uint32_t kInsnRet = 0xD65F03C0u;

constexpr uint32_t enc_movz64(uint32_t rd, uint16_t imm16, uint32_t hw = 0u) {
  return 0xD2800000u | ((hw & 3u) << 21) | (static_cast<uint32_t>(imm16) << 5) | (rd & 31u);
}

constexpr uint32_t enc_movk64(uint32_t rd, uint16_t imm16, uint32_t hw) {
  return 0xF2800000u | ((hw & 3u) << 21) | (static_cast<uint32_t>(imm16) << 5) | (rd & 31u);
}

constexpr uint32_t enc_add_imm64(uint32_t rd, uint32_t rn, uint32_t imm12) {
  return 0x91000000u | ((imm12 & 0xFFFu) << 10) | ((rn & 31u) << 5) | (rd & 31u);
}

constexpr uint32_t enc_subs_imm64(uint32_t rd, uint32_t rn, uint32_t imm12) {
  return 0xF1000000u | ((imm12 & 0xFFFu) << 10) | ((rn & 31u) << 5) | (rd & 31u);
}

constexpr uint32_t enc_add_reg64(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0x8B000000u | ((rm & 31u) << 16) | ((rn & 31u) << 5) | (rd & 31u);
}

constexpr uint32_t enc_eor_reg64(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0xCA000000u | ((rm & 31u) << 16) | ((rn & 31u) << 5) | (rd & 31u);
}

constexpr uint32_t enc_mul64(uint32_t rd, uint32_t rn, uint32_t rm) {
  // MADD Xd, Xn, Xm, XZR
  return 0x9B007C00u | ((rm & 31u) << 16) | ((rn & 31u) << 5) | (rd & 31u);
}

constexpr uint32_t enc_b(int32_t insn_delta) {
  return 0x14000000u | (static_cast<uint32_t>(insn_delta) & 0x03FFFFFFu);
}

constexpr uint32_t enc_bl(int32_t insn_delta) {
  return 0x94000000u | (static_cast<uint32_t>(insn_delta) & 0x03FFFFFFu);
}

constexpr uint32_t enc_b_cond(uint32_t cond, int32_t insn_delta) {
  return 0x54000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5) | (cond & 0xFu);
}

constexpr uint32_t enc_cbz64(uint32_t rt, int32_t insn_delta) {
  return 0xB4000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5) | (rt & 31u);
}

constexpr uint32_t enc_cbnz64(uint32_t rt, int32_t insn_delta) {
  return 0xB5000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5) | (rt & 31u);
}

constexpr uint32_t enc_tbnz(uint32_t rt, uint32_t bit_pos, int32_t insn_delta) {
  const uint32_t b5 = (bit_pos >> 5) & 1u;
  const uint32_t b40 = bit_pos & 31u;
  return 0x37000000u | (b5 << 31) | (b40 << 19) |
         ((static_cast<uint32_t>(insn_delta) & 0x3FFFu) << 5) | (rt & 31u);
}

constexpr uint32_t enc_stp64_pre(uint32_t rt1, uint32_t rt2, uint32_t rn, int32_t byte_off) {
  const int32_t imm7 = byte_off / 8;
  return 0xA9800000u | ((static_cast<uint32_t>(imm7) & 0x7Fu) << 15) |
         ((rt2 & 31u) << 10) | ((rn & 31u) << 5) | (rt1 & 31u);
}

constexpr uint32_t enc_ldp64_post(uint32_t rt1, uint32_t rt2, uint32_t rn, int32_t byte_off) {
  const int32_t imm7 = byte_off / 8;
  return 0xA8C00000u | ((static_cast<uint32_t>(imm7) & 0x7Fu) << 15) |
         ((rt2 & 31u) << 10) | ((rn & 31u) << 5) | (rt1 & 31u);
}

constexpr uint32_t enc_str64_uoff(uint32_t rt, uint32_t rn, uint32_t byte_off) {
  const uint32_t imm12 = byte_off / 8u;
  return 0xF9000000u | ((imm12 & 0xFFFu) << 10) | ((rn & 31u) << 5) | (rt & 31u);
}

constexpr uint32_t enc_ldr64_uoff(uint32_t rt, uint32_t rn, uint32_t byte_off) {
  const uint32_t imm12 = byte_off / 8u;
  return 0xF9400000u | ((imm12 & 0xFFFu) << 10) | ((rn & 31u) << 5) | (rt & 31u);
}

constexpr uint32_t enc_str64_pre(uint32_t rt, uint32_t rn, int32_t imm9) {
  return 0xF8000C00u | ((static_cast<uint32_t>(imm9) & 0x1FFu) << 12) |
         ((rn & 31u) << 5) | (rt & 31u);
}

constexpr uint32_t enc_ldur64(uint32_t rt, uint32_t rn, int32_t imm9) {
  return 0xF8400000u | ((static_cast<uint32_t>(imm9) & 0x1FFu) << 12) |
         ((rn & 31u) << 5) | (rt & 31u);
}

static std::vector<uint8_t> assemble_le(const std::vector<uint32_t>& insns) {
  std::vector<uint8_t> bytes;
  bytes.reserve(insns.size() * 4u);
  for (uint32_t w : insns) {
    bytes.push_back(static_cast<uint8_t>(w & 0xFFu));
    bytes.push_back(static_cast<uint8_t>((w >> 8) & 0xFFu));
    bytes.push_back(static_cast<uint8_t>((w >> 16) & 0xFFu));
    bytes.push_back(static_cast<uint8_t>((w >> 24) & 0xFFu));
  }
  return bytes;
}

static uint64_t read_u64_le(const uint8_t* p) {
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < 8u; ++i) {
    v |= static_cast<uint64_t>(p[i]) << (i * 8u);
  }
  return v;
}

// ============================================================================
// Test 1: hex_arm64_emu_init defaults & invalid-argument guards
// ============================================================================
static void test_init_and_invalid_args() {
  HexArm64EmuState st{};
  std::memset(&st, 0xCC, sizeof(st));

  // Invalid argument guards for init
  assert(hex_arm64_emu_init(nullptr, 0x1000ULL, 0x1000ULL, 16u, 64u) == HEX_ERR_INVALID_ARG);
  assert(hex_arm64_emu_init(&st, 0x1000ULL, 0x1000ULL, 3u, 64u) == HEX_ERR_INVALID_ARG);
  assert(hex_arm64_emu_init(&st, 0x1000ULL, 0x1000ULL, 16u, 0u) == HEX_ERR_INVALID_ARG);

  // Valid initialization
  constexpr uint64_t kCodeVa = 0x100000ULL;
  assert(hex_arm64_emu_init(&st, kCodeVa, kCodeVa, 32u, 128u) == HEX_OK);
  for (uint32_t i = 0u; i < 30u; ++i) {
    assert(st.x[i] == 0ULL);
  }
  assert(st.x[30] == HEX_ARM64_EMU_SENTINEL_LR);
  assert(st.sp == HEX_ARM64_EMU_STACK_TOP - 64ULL);
  assert(st.pc == kCodeVa);
  assert(st.nzcv == 0u);
  assert(st.step_count == 0u);
  assert(st.step_limit == 128u);
  assert(st.fault_code == HEX_ARM64_FAULT_NONE);
  assert(st.code_va == kCodeVa);
  assert(st.code_len == 32u);
  assert(st.halted == 0u);
  assert(st.stack_base == HEX_ARM64_EMU_STACK_BASE);
  assert(st.stack_top == HEX_ARM64_EMU_STACK_TOP);
  for (uint32_t i = 0u; i < HEX_ARM64_EMU_STACK_SIZE; ++i) {
    assert(st.stack[i] == 0u);
  }

  // Invalid argument guards for step & run
  const std::vector<uint8_t> code = assemble_le({kInsnRet});
  assert(hex_arm64_emu_step(nullptr, code.data(), static_cast<uint32_t>(code.size())) ==
         HEX_ERR_INVALID_ARG);
  assert(hex_arm64_emu_step(&st, nullptr, static_cast<uint32_t>(code.size())) ==
         HEX_ERR_INVALID_ARG);
  assert(hex_arm64_emu_run(nullptr, code.data(), static_cast<uint32_t>(code.size())) ==
         HEX_ERR_INVALID_ARG);
  assert(hex_arm64_emu_run(&st, nullptr, static_cast<uint32_t>(code.size())) ==
         HEX_ERR_INVALID_ARG);
}

// ============================================================================
// Test 2: Basic integer instructions via step and run
// ============================================================================
static void test_basic_integer_ops_step_and_run() {
  constexpr uint64_t kCodeVa = 0x400000ULL;
  const std::vector<uint8_t> code = assemble_le({
      enc_movz64(0u, 0x1234u, 0u),         // MOVZ X0, #0x1234
      enc_movk64(0u, 0x5678u, 1u),         // MOVK X0, #0x5678, LSL #16 -> 0x56781234
      enc_movz64(1u, 10u, 0u),             // MOVZ X1, #10
      enc_add_reg64(2u, 0u, 1u),           // ADD X2, X0, X1 -> 0x5678123E
      enc_subs_imm64(3u, 1u, 10u),         // SUBS X3, X1, #10 -> 0, Z=1 C=1
      enc_eor_reg64(4u, 0u, 1u),           // EOR X4, X0, X1
      enc_mul64(5u, 1u, 1u),               // MUL X5, X1, X1 -> 100
      kInsnNop,                            // NOP
      kInsnRet,                            // RET -> sentinel LR
  });
  const uint32_t code_len = static_cast<uint32_t>(code.size());

  // 1) Step-by-step execution
  HexArm64EmuState step_st{};
  assert(hex_arm64_emu_init(&step_st, kCodeVa, kCodeVa, code_len, 64u) == HEX_OK);
  for (uint32_t expected_step = 1u; expected_step <= 9u; ++expected_step) {
    assert(hex_arm64_emu_step(&step_st, code.data(), code_len) == HEX_OK);
    assert(step_st.step_count == expected_step);
    if (expected_step < 9u) {
      assert(step_st.halted == 0u);
      assert(step_st.pc == kCodeVa + static_cast<uint64_t>(expected_step) * 4ULL);
    }
  }
  assert(step_st.halted == 1u);
  assert(step_st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(step_st.pc == HEX_ARM64_EMU_SENTINEL_LR);
  assert(step_st.x[0] == 0x0000000056781234ULL);
  assert(step_st.x[1] == 10ULL);
  assert(step_st.x[2] == 0x000000005678123EULL);
  assert(step_st.x[3] == 0ULL);
  assert(step_st.nzcv == (HEX_ARM64_FLAG_Z | HEX_ARM64_FLAG_C));
  assert(step_st.x[4] == (0x0000000056781234ULL ^ 10ULL));
  assert(step_st.x[5] == 100ULL);

  // Calling step again after clean RET remains idempotent HEX_OK
  assert(hex_arm64_emu_step(&step_st, code.data(), code_len) == HEX_OK);
  assert(step_st.step_count == 9u);

  // 2) Full run execution produces identical state
  HexArm64EmuState run_st{};
  assert(hex_arm64_emu_init(&run_st, kCodeVa, kCodeVa, code_len, 64u) == HEX_OK);
  assert(hex_arm64_emu_run(&run_st, code.data(), code_len) == HEX_OK);
  assert(std::memcmp(&step_st, &run_st, sizeof(HexArm64EmuState)) == 0);
}

// ============================================================================
// Test 3: Branches (B, BL, B.cond, CBZ/CBNZ, TBNZ, RET) + step_limit + PC_OOB
// ============================================================================
static void test_branches_and_limits() {
  constexpr uint64_t kCodeVa = 0x500000ULL;
  // Program:
  //   0: MOVZ X0, #0          ; sum = 0
  //   1: MOVZ X1, #5          ; counter = 5
  //   2: ADD  X0, X0, X1      ; loop: sum += counter
  //   3: SUBS X1, X1, #1      ; counter -= 1
  //   4: B.NE -2              ; if counter != 0 goto loop (idx 2)
  //   5: CBZ  X1, +2          ; counter == 0 -> skip idx 6 to idx 7
  //   6: MOVZ X0, #0xBAD      ; skipped
  //   7: TBNZ X0, #0, +2      ; sum=15 (bit 0 == 1) -> skip idx 8 to idx 9
  //   8: MOVZ X0, #0xBAD      ; skipped
  //   9: ADD  X9, X30, #0     ; save sentinel LR before BL
  //  10: BL   +4              ; call helper at idx 14 (sets X30 = idx 11)
  //  11: ADD  X10, X30, #0    ; capture BL return PC
  //  12: ADD  X30, X9, #0     ; restore sentinel LR
  //  13: RET                  ; return to sentinel LR
  //  14: ADD  X0, X0, #100    ; helper: X0 += 100 -> 115
  //  15: RET                  ; return to idx 11
  const std::vector<uint8_t> code = assemble_le({
      enc_movz64(0u, 0u),           // 0
      enc_movz64(1u, 5u),           // 1
      enc_add_reg64(0u, 0u, 1u),    // 2
      enc_subs_imm64(1u, 1u, 1u),   // 3
      enc_b_cond(1u, -2),           // 4 (cond=1 => NE)
      enc_cbz64(1u, 2),             // 5
      enc_movz64(0u, 0x0BADu),      // 6
      enc_tbnz(0u, 0u, 2),          // 7
      enc_movz64(0u, 0x0BADu),      // 8
      enc_add_imm64(9u, 30u, 0u),   // 9
      enc_bl(4),                    // 10
      enc_add_imm64(10u, 30u, 0u),  // 11
      enc_add_imm64(30u, 9u, 0u),   // 12
      kInsnRet,                     // 13
      enc_add_imm64(0u, 0u, 100u),  // 14
      kInsnRet,                     // 15
  });
  const uint32_t code_len = static_cast<uint32_t>(code.size());

  HexArm64EmuState st{};
  assert(hex_arm64_emu_init(&st, kCodeVa, kCodeVa, code_len, 100u) == HEX_OK);
  assert(hex_arm64_emu_run(&st, code.data(), code_len) == HEX_OK);
  assert(st.halted == 1u);
  assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(st.x[0] == 115ULL);
  assert(st.x[1] == 0ULL);
  assert(st.x[10] == kCodeVa + 11ULL * 4ULL);  // BL saved return PC
  assert(st.x[30] == HEX_ARM64_EMU_SENTINEL_LR);

  // Step-limit enforcement on infinite self-branch
  const std::vector<uint8_t> loop_code = assemble_le({enc_b(0)});
  HexArm64EmuState lim_st{};
  assert(hex_arm64_emu_init(&lim_st, kCodeVa, kCodeVa, 4u, 7u) == HEX_OK);
  assert(hex_arm64_emu_run(&lim_st, loop_code.data(), 4u) == HEX_ERR_RESOURCE_LIMIT);
  assert(lim_st.halted == 1u);
  assert(lim_st.fault_code == HEX_ARM64_FAULT_STEP_LIMIT);
  assert(lim_st.step_count == 7u);

  // PC out-of-bounds enforcement (branch past end of code buffer)
  const std::vector<uint8_t> oob_code = assemble_le({enc_b(16)});
  HexArm64EmuState oob_st{};
  assert(hex_arm64_emu_init(&oob_st, kCodeVa, kCodeVa, 4u, 16u) == HEX_OK);
  assert(hex_arm64_emu_run(&oob_st, oob_code.data(), 4u) == HEX_ERR_RESOURCE_LIMIT);
  assert(oob_st.halted == 1u);
  assert(oob_st.fault_code == HEX_ARM64_FAULT_PC_OOB);
}

// ============================================================================
// Test 4: Stack read/write (STP/LDP, STR/LDR, LDUR) + OOB & uninit guards
// ============================================================================
static void test_stack_read_write_and_guards() {
  constexpr uint64_t kCodeVa = 0x600000ULL;
  constexpr uint64_t kInitSp = HEX_ARM64_EMU_STACK_TOP - 64ULL;

  // Store values to stack via STP pre-index, STR pre-index, STR unsigned offset,
  // read them back via LDUR / LDR / LDP post-index, and restore SP cleanly.
  const std::vector<uint8_t> code = assemble_le({
      enc_movz64(29u, 0xCAFEu, 0u),       // X29 = 0xCAFE (initialize before STP)
      enc_movz64(0u, 0x1111u, 0u),        // X0 = 0x1111
      enc_movk64(0u, 0x2222u, 1u),        // X0 = 0x22221111
      enc_movz64(1u, 0x3333u, 0u),        // X1 = 0x3333
      enc_movk64(1u, 0x4444u, 1u),        // X1 = 0x44443333
      enc_stp64_pre(29u, 30u, 31u, -16),  // STP X29, X30, [SP, #-16]!
      enc_str64_pre(0u, 31u, -16),        // STR X0, [SP, #-16]!
      enc_str64_uoff(1u, 31u, 8u),        // STR X1, [SP, #8]
      enc_ldur64(2u, 31u, 0),             // LDUR X2, [SP, #0] -> X0
      enc_ldr64_uoff(3u, 31u, 8u),        // LDR  X3, [SP, #8] -> X1
      enc_add_imm64(31u, 31u, 16u),       // ADD  SP, SP, #16
      enc_ldp64_post(4u, 30u, 31u, 16),   // LDP  X4, X30, [SP], #16 -> X4=X29
      kInsnRet,
  });
  const uint32_t code_len = static_cast<uint32_t>(code.size());

  HexArm64EmuState st{};
  assert(hex_arm64_emu_init(&st, kCodeVa, kCodeVa, code_len, 64u) == HEX_OK);
  assert(hex_arm64_emu_run(&st, code.data(), code_len) == HEX_OK);
  assert(st.halted == 1u);
  assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(st.sp == kInitSp);
  assert(st.x[2] == 0x0000000022221111ULL);
  assert(st.x[3] == 0x0000000044443333ULL);
  assert(st.x[4] == 0x000000000000CAFEULL);
  assert(st.x[30] == HEX_ARM64_EMU_SENTINEL_LR);

  // Verify bytes persisted in state.stack at the written offsets
  const uint32_t sp_frame_off = static_cast<uint32_t>((kInitSp - 32ULL) - HEX_ARM64_EMU_STACK_BASE);
  assert(read_u64_le(st.stack + sp_frame_off) == 0x0000000022221111ULL);
  assert(read_u64_le(st.stack + sp_frame_off + 8u) == 0x0000000044443333ULL);
  assert(read_u64_le(st.stack + sp_frame_off + 16u) == 0x000000000000CAFEULL);
  assert(read_u64_le(st.stack + sp_frame_off + 24u) == HEX_ARM64_EMU_SENTINEL_LR);

  // Uninitialized stack read must fail-closed with HEX_ARM64_FAULT_MEM_OOB
  const std::vector<uint8_t> uninit_read_code = assemble_le({
      enc_ldr64_uoff(0u, 31u, 0u),  // LDR X0, [SP, #0] before any write
      kInsnRet,
  });
  HexArm64EmuState uninit_st{};
  assert(hex_arm64_emu_init(&uninit_st, kCodeVa, kCodeVa, 8u, 16u) == HEX_OK);
  assert(hex_arm64_emu_run(&uninit_st, uninit_read_code.data(), 8u) == HEX_ERR_RESOURCE_LIMIT);
  assert(uninit_st.halted == 1u);
  assert(uninit_st.fault_code == HEX_ARM64_FAULT_MEM_OOB);

  // Out-of-bounds stack write (SP + 128 > stack_top) must fail-closed
  const std::vector<uint8_t> oob_write_code = assemble_le({
      enc_movz64(0u, 0x42u),
      enc_str64_uoff(0u, 31u, 128u),  // (stack_top - 64) + 128 > stack_top
      kInsnRet,
  });
  HexArm64EmuState oob_st{};
  assert(hex_arm64_emu_init(&oob_st, kCodeVa, kCodeVa, 12u, 16u) == HEX_OK);
  assert(hex_arm64_emu_run(&oob_st, oob_write_code.data(), 12u) == HEX_ERR_RESOURCE_LIMIT);
  assert(oob_st.halted == 1u);
  assert(oob_st.fault_code == HEX_ARM64_FAULT_MEM_OOB);
}

// ============================================================================
// Test 5: Unsupported FP/SIMD instructions fail-closed
//         (HEX_ARM64_FAULT_UNSUPPORTED_INSN + HEX_ERR_UNSUPPORTED)
// ============================================================================
static void test_unsupported_fp_simd_fail_closed() {
  constexpr uint64_t kCodeVa = 0x700000ULL;
  const uint32_t fp_simd_insns[] = {
      0x1E622820u,  // FADD D0, D1, D2
      0x1E220820u,  // FMUL S0, S1, S2
      0xFD4003E0u,  // LDR  D0, [SP]      (SIMD&FP unsigned-offset load, V=1)
      0x3D8003E0u,  // STR  Q0, [SP]      (SIMD&FP 128-bit store, V=1)
      0x6E221C20u,  // EOR  V0.16B, V1.16B, V2.16B (NEON vector EOR)
      0x9E670000u,  // FMOV D0, X0        (GPR -> FP transfer)
  };

  for (uint32_t insn : fp_simd_insns) {
    const std::vector<uint8_t> code = assemble_le({
        enc_movz64(0u, 0x1234u),
        insn,
        kInsnRet,
    });
    const uint32_t code_len = static_cast<uint32_t>(code.size());

    // Via hex_arm64_emu_step
    HexArm64EmuState st_step{};
    assert(hex_arm64_emu_init(&st_step, kCodeVa, kCodeVa, code_len, 32u) == HEX_OK);
    assert(hex_arm64_emu_step(&st_step, code.data(), code_len) == HEX_OK);
    assert(st_step.pc == kCodeVa + 4ULL);
    assert(hex_arm64_emu_step(&st_step, code.data(), code_len) == HEX_ERR_UNSUPPORTED);
    assert(st_step.halted == 1u);
    assert(st_step.fault_code == HEX_ARM64_FAULT_UNSUPPORTED_INSN);
    assert(st_step.pc == kCodeVa + 4ULL);  // PC remains on faulting instruction
    assert(st_step.step_count == 2u);

    // Via hex_arm64_emu_run
    HexArm64EmuState st_run{};
    assert(hex_arm64_emu_init(&st_run, kCodeVa, kCodeVa, code_len, 32u) == HEX_OK);
    assert(hex_arm64_emu_run(&st_run, code.data(), code_len) == HEX_ERR_UNSUPPORTED);
    assert(st_run.halted == 1u);
    assert(st_run.fault_code == HEX_ARM64_FAULT_UNSUPPORTED_INSN);
    assert(st_run.pc == kCodeVa + 4ULL);
    assert(st_run.step_count == 2u);
    assert(std::memcmp(&st_step, &st_run, sizeof(HexArm64EmuState)) == 0);
  }
}

// ============================================================================
// Test 6: Determinism (identical byte-for-byte full state across two runs)
// ============================================================================
static void test_determinism_full_state_bytes() {
  constexpr uint64_t kCodeVa = 0x800000ULL;
  const std::vector<uint8_t> clean_prog = assemble_le({
      enc_movz64(29u, 0x00A5u),
      enc_stp64_pre(29u, 30u, 31u, -16),
      enc_movz64(0u, 7u),
      enc_movz64(1u, 1u),
      enc_mul64(1u, 1u, 0u),         // loop: x1 *= x0
      enc_subs_imm64(0u, 0u, 1u),    // x0 -= 1
      enc_cbnz64(0u, -2),            // while x0 != 0 -> factorial(7) = 5040
      enc_str64_uoff(1u, 31u, 0u),
      enc_ldr64_uoff(2u, 31u, 0u),
      enc_ldp64_post(29u, 30u, 31u, 16),
      kInsnRet,
  });
  const uint32_t clean_len = static_cast<uint32_t>(clean_prog.size());

  HexArm64EmuState a{};
  HexArm64EmuState b{};
  // Pre-poison with distinct patterns to ensure init leaves no uninitialized residue
  std::memset(&a, 0xAA, sizeof(a));
  std::memset(&b, 0x55, sizeof(b));

  assert(hex_arm64_emu_init(&a, kCodeVa, kCodeVa, clean_len, 256u) == HEX_OK);
  assert(hex_arm64_emu_init(&b, kCodeVa, kCodeVa, clean_len, 256u) == HEX_OK);
  assert(hex_arm64_emu_run(&a, clean_prog.data(), clean_len) == HEX_OK);
  assert(hex_arm64_emu_run(&b, clean_prog.data(), clean_len) == HEX_OK);
  assert(a.x[1] == 5040ULL);
  assert(a.x[2] == 5040ULL);
  assert(std::memcmp(&a, &b, sizeof(HexArm64EmuState)) == 0);

  // Determinism on fail-closed FP/SIMD fault path as well
  const std::vector<uint8_t> fault_prog = assemble_le({
      enc_movz64(0u, 0x99u),
      enc_str64_pre(0u, 31u, -16),
      0x1E622820u,  // FADD D0, D1, D2 -> unsupported
      kInsnRet,
  });
  const uint32_t fault_len = static_cast<uint32_t>(fault_prog.size());

  HexArm64EmuState fa{};
  HexArm64EmuState fb{};
  std::memset(&fa, 0x11, sizeof(fa));
  std::memset(&fb, 0xEE, sizeof(fb));

  assert(hex_arm64_emu_init(&fa, kCodeVa, kCodeVa, fault_len, 64u) == HEX_OK);
  assert(hex_arm64_emu_init(&fb, kCodeVa, kCodeVa, fault_len, 64u) == HEX_OK);
  assert(hex_arm64_emu_run(&fa, fault_prog.data(), fault_len) == HEX_ERR_UNSUPPORTED);
  assert(hex_arm64_emu_run(&fb, fault_prog.data(), fault_len) == HEX_ERR_UNSUPPORTED);
  assert(fa.fault_code == HEX_ARM64_FAULT_UNSUPPORTED_INSN);
  assert(std::memcmp(&fa, &fb, sizeof(HexArm64EmuState)) == 0);
}

}  // namespace

int main() {
  test_init_and_invalid_args();
  test_basic_integer_ops_step_and_run();
  test_branches_and_limits();
  test_stack_read_write_and_guards();
  test_unsupported_fp_simd_fail_closed();
  test_determinism_full_state_bytes();
  std::printf("test_mini_arm64_emu_native (G4 ABI + integer/branch/stack/FP-SIMD fail-closed/determinism): ALL PASS\n");
  return 0;
}
