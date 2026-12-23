#pragma once

#include <stdint.h>

#include "decompiler/ir/ir_core.hpp"

namespace hex::decompiler::ir {

// Architecture-independent target descriptor foundation.
// Keeps existing ARM64 constants in ir_core.hpp unchanged (zero regression)
// while providing canonical register/ABI/slot metadata for ARM64, x86-64, and RISC-V 64.

enum class TargetArch : uint8_t {
  ARM64 = 0,
  X86_64 = 1,
  RISCV64 = 2,
};

enum class TargetAbi : uint8_t {
  AAPCS64 = 0,
  AAPCS64_DARWIN = 1,
  SYSV_AMD64 = 2,
  MICROSOFT_X64 = 3,
  RISCV_LP64 = 4,
  RISCV_LP64D = 5,
};

static constexpr uint8_t kArchNoReg = 0xFFu;

struct ArchDesc {
  TargetArch arch;
  uint8_t word_bits;          // 64 for all currently supported targets
  uint8_t fixed_insn_width;   // 4 for ARM64; 0 for variable-length (x86-64, RV64C)
  uint8_t min_insn_align;     // 4 (ARM64), 1 (x86-64), 2 (RV64C)
  uint8_t num_gp_regs;        // 31 (ARM64 x0..x30), 16 (x86-64 rax..r15), 32 (RV64 x0..x31)
  uint8_t num_vec_regs;       // 32 (ARM64 v0..v31), 16 (x86-64 xmm0..xmm15), 32 (RV64 f0..f31)
  uint8_t has_flags_reg;      // 1 (ARM64 NZCV, x86-64 RFLAGS), 0 (RISC-V has no architectural flags reg)
  uint8_t sp_reg;             // Architectural SP register index, or kArchNoReg if separate (ARM64)
  uint8_t fp_reg;             // Frame pointer register index
  uint8_t lr_reg;             // Link register index, or kArchNoReg (x86-64 uses stack return address)
  uint8_t zero_reg;           // Hardwired-zero register index (RV64 x0=0), or kArchNoReg
  uint32_t slot_sp;           // Flat SSA slot index for SP
  uint32_t slot_flags;        // Flat SSA slot index for flags, or kNoVal if none
  uint32_t slot_vec_base;     // Flat SSA slot index for vec/fp reg 0
  uint32_t slot_mem_token;    // Flat SSA slot index for memory token
  uint32_t num_arch_slots;    // Total fixed architectural SSA slots before stack slots
};

struct AbiDesc {
  TargetAbi abi;
  TargetArch arch;
  uint32_t arg_gp_mask;
  uint32_t arg_vec_mask;
  uint32_t ret_gp_mask;
  uint32_t ret_vec_mask;
  uint32_t callee_saved_gp_mask;
  uint8_t stack_align_bytes;
  uint8_t shadow_space_bytes;  // 32 for Microsoft x64, 0 otherwise
};

static inline constexpr ArchDesc arch_desc(TargetArch arch) {
  switch (arch) {
    case TargetArch::ARM64:
      return ArchDesc{
          TargetArch::ARM64,
          64u,
          4u,
          4u,
          static_cast<uint8_t>(kNumGpRegs),   // 31 (x0..x30)
          static_cast<uint8_t>(kNumVecRegs),  // 32 (v0..v31)
          1u,
          kArchNoReg,                         // SP has its own slot
          29u,                                // x29
          30u,                                // x30
          kArchNoReg,                         // xzr is encoded as 31, not a GP slot
          kSlotSP,                            // 31
          kSlotFlags,                         // 32
          kSlotV0,                            // 33
          kSlotMemToken,                      // 65
          kNumArchSlots,                      // 67 (includes exclusive monitor slot 66)
      };
    case TargetArch::X86_64:
      // RAX=0, RCX=1, RDX=2, RBX=3, RSP=4, RBP=5, RSI=6, RDI=7, R8..R15=8..15
      return ArchDesc{
          TargetArch::X86_64,
          64u,
          0u,   // variable-length (1..15 bytes)
          1u,
          16u,
          16u,  // xmm0..xmm15
          1u,   // RFLAGS
          4u,   // rsp
          5u,   // rbp
          kArchNoReg,
          kArchNoReg,
          4u,   // rsp slot aliases GP index 4
          16u,  // RFLAGS slot
          17u,  // xmm0..xmm15 -> [17..32]
          33u,  // memory token
          34u,  // total arch slots
      };
    case TargetArch::RISCV64:
      // x0=zero, x1=ra, x2=sp, x8=s0/fp, x10..x17=a0..a7
      return ArchDesc{
          TargetArch::RISCV64,
          64u,
          0u,   // variable-length (2 bytes RVC or 4 bytes standard)
          2u,
          32u,
          32u,  // f0..f31 (D/F extensions)
          0u,   // no architectural flags register
          2u,   // sp (x2)
          8u,   // s0/fp (x8)
          1u,   // ra (x1)
          0u,   // x0 hardwired zero
          2u,   // sp slot aliases x2
          kNoVal,
          32u,  // f0..f31 -> [32..63]
          64u,  // memory token
          65u,  // total arch slots
      };
  }
  return arch_desc(TargetArch::ARM64);
}

static inline constexpr AbiDesc abi_desc(TargetAbi abi) {
  switch (abi) {
    case TargetAbi::AAPCS64:
      return AbiDesc{
          TargetAbi::AAPCS64,
          TargetArch::ARM64,
          0x000000FFu,  // x0..x7
          0x000000FFu,  // v0..v7
          0x00000003u,  // x0..x1
          0x0000000Fu,  // v0..v3
          0x3FF80000u,  // x19..x29
          16u,
          0u,
      };
    case TargetAbi::AAPCS64_DARWIN:
      return AbiDesc{
          TargetAbi::AAPCS64_DARWIN,
          TargetArch::ARM64,
          0x000000FFu,  // x0..x7
          0x000000FFu,  // v0..v7
          0x00000003u,  // x0..x1
          0x0000000Fu,  // v0..v3
          0x3FF80000u,  // x19..x29 (x18 reserved separately by platform)
          16u,
          0u,
      };
    case TargetAbi::SYSV_AMD64:
      // Args: rdi(7), rsi(6), rdx(2), rcx(1), r8(8), r9(9)
      // Ret: rax(0), rdx(2); callee-saved: rbx(3), rbp(5), r12..r15(12..15)
      return AbiDesc{
          TargetAbi::SYSV_AMD64,
          TargetArch::X86_64,
          (1u << 7) | (1u << 6) | (1u << 2) | (1u << 1) | (1u << 8) | (1u << 9),
          0x000000FFu,  // xmm0..xmm7
          (1u << 0) | (1u << 2),
          0x00000003u,  // xmm0..xmm1
          (1u << 3) | (1u << 5) | (1u << 12) | (1u << 13) | (1u << 14) | (1u << 15),
          16u,
          0u,
      };
    case TargetAbi::MICROSOFT_X64:
      // Args: rcx(1), rdx(2), r8(8), r9(9); shadow space 32 bytes
      // Ret: rax(0); callee-saved: rbx(3), rbp(5), rsi(6), rdi(7), r12..r15(12..15)
      return AbiDesc{
          TargetAbi::MICROSOFT_X64,
          TargetArch::X86_64,
          (1u << 1) | (1u << 2) | (1u << 8) | (1u << 9),
          0x0000000Fu,  // xmm0..xmm3
          (1u << 0),
          (1u << 0),    // xmm0
          (1u << 3) | (1u << 5) | (1u << 6) | (1u << 7) |
              (1u << 12) | (1u << 13) | (1u << 14) | (1u << 15),
          16u,
          32u,
      };
    case TargetAbi::RISCV_LP64:
      // Args: a0..a7 (x10..x17); Ret: a0..a1 (x10..x11)
      // Callee-saved: s0/fp(x8), s1(x9), s2..s11(x18..x27)
      return AbiDesc{
          TargetAbi::RISCV_LP64,
          TargetArch::RISCV64,
          0x0003FC00u,  // x10..x17
          0u,           // soft-float
          0x00000C00u,  // x10..x11
          0u,
          0x0FFC0300u,  // x8..x9, x18..x27
          16u,
          0u,
      };
    case TargetAbi::RISCV_LP64D:
      return AbiDesc{
          TargetAbi::RISCV_LP64D,
          TargetArch::RISCV64,
          0x0003FC00u,  // x10..x17
          0x0003FC00u,  // fa0..fa7 (f10..f17)
          0x00000C00u,  // x10..x11
          0x00000C00u,  // fa0..fa1 (f10..f11)
          0x0FFC0300u,  // x8..x9, x18..x27
          16u,
          0u,
      };
  }
  return abi_desc(TargetAbi::AAPCS64);
}

static inline constexpr const char* ir_arch_name(TargetArch arch) {
  switch (arch) {
    case TargetArch::ARM64: return "arm64";
    case TargetArch::X86_64: return "x86_64";
    case TargetArch::RISCV64: return "riscv64";
  }
  return "unknown";
}

static inline constexpr const char* ir_abi_name(TargetAbi abi) {
  switch (abi) {
    case TargetAbi::AAPCS64: return "aapcs64";
    case TargetAbi::AAPCS64_DARWIN: return "aapcs64-darwin";
    case TargetAbi::SYSV_AMD64: return "sysv-amd64";
    case TargetAbi::MICROSOFT_X64: return "ms-x64";
    case TargetAbi::RISCV_LP64: return "riscv-lp64";
    case TargetAbi::RISCV_LP64D: return "riscv-lp64d";
  }
  return "unknown";
}

// Compile-time parity checks ensuring ARM64 descriptor matches frozen ir_core.hpp slots.
static_assert(arch_desc(TargetArch::ARM64).num_gp_regs == kNumGpRegs, "ARM64 GP count mismatch");
static_assert(arch_desc(TargetArch::ARM64).num_vec_regs == kNumVecRegs, "ARM64 VEC count mismatch");
static_assert(arch_desc(TargetArch::ARM64).slot_sp == kSlotSP, "ARM64 SP slot mismatch");
static_assert(arch_desc(TargetArch::ARM64).slot_flags == kSlotFlags, "ARM64 flags slot mismatch");
static_assert(arch_desc(TargetArch::ARM64).slot_vec_base == kSlotV0, "ARM64 V0 slot mismatch");
static_assert(arch_desc(TargetArch::ARM64).slot_mem_token == kSlotMemToken, "ARM64 mem slot mismatch");
static_assert(arch_desc(TargetArch::ARM64).num_arch_slots == kNumArchSlots, "ARM64 total slots mismatch");
static_assert(arch_desc(TargetArch::RISCV64).has_flags_reg == 0u, "RISC-V has no flags register");
static_assert(arch_desc(TargetArch::X86_64).fixed_insn_width == 0u, "x86-64 is variable-length");

}  // namespace hex::decompiler::ir
