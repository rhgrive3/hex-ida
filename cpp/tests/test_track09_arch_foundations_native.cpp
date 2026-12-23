#include "../src/decompiler/ir/ir_arch.hpp"
#include "../src/targets/riscv64_decode.hpp"
#include "../src/targets/riscv64_decomp.hpp"
#include "../src/targets/x86_64_decode.hpp"
#include "../src/targets/x86_64_semantic_emit.hpp"

#include <cstdio>
#include <cstring>

namespace {

int g_failures = 0;

void fail_msg(const char* expr, int line) {
  std::fprintf(stderr, "FAIL (line %d): %s\n", line, expr);
  ++g_failures;
}

#define CHECK(cond) \
  do { \
    if (!(cond)) fail_msg(#cond, __LINE__); \
  } while (0)

void put_u32_le(uint8_t* out, uint32_t w) {
  out[0] = static_cast<uint8_t>(w & 0xffu);
  out[1] = static_cast<uint8_t>((w >> 8) & 0xffu);
  out[2] = static_cast<uint8_t>((w >> 16) & 0xffu);
  out[3] = static_cast<uint8_t>((w >> 24) & 0xffu);
}

void put_u16_le(uint8_t* out, uint16_t hw) {
  out[0] = static_cast<uint8_t>(hw & 0xffu);
  out[1] = static_cast<uint8_t>((hw >> 8) & 0xffu);
}

void test_ir_arch_descriptors() {
  using namespace hex::decompiler::ir;
  constexpr ArchDesc arm = arch_desc(TargetArch::ARM64);
  constexpr ArchDesc x86 = arch_desc(TargetArch::X86_64);
  constexpr ArchDesc rv = arch_desc(TargetArch::RISCV64);

  CHECK(arm.fixed_insn_width == 4u && arm.min_insn_align == 4u && arm.has_flags_reg == 1u);
  CHECK(arm.num_gp_regs == kNumGpRegs && arm.slot_sp == kSlotSP && arm.slot_flags == kSlotFlags);
  CHECK(arm.slot_mem_token == kSlotMemToken && arm.num_arch_slots == kNumArchSlots);

  CHECK(x86.fixed_insn_width == 0u && x86.min_insn_align == 1u && x86.has_flags_reg == 1u);
  CHECK(x86.num_gp_regs == 16u && x86.sp_reg == 4u && x86.fp_reg == 5u && x86.lr_reg == kArchNoReg);

  CHECK(rv.fixed_insn_width == 0u && rv.min_insn_align == 2u && rv.has_flags_reg == 0u);
  CHECK(rv.num_gp_regs == 32u && rv.sp_reg == 2u && rv.fp_reg == 8u && rv.lr_reg == 1u && rv.zero_reg == 0u);
  CHECK(rv.slot_flags == kNoVal);

  constexpr AbiDesc sysv = abi_desc(TargetAbi::SYSV_AMD64);
  constexpr AbiDesc ms = abi_desc(TargetAbi::MICROSOFT_X64);
  constexpr AbiDesc lp64 = abi_desc(TargetAbi::RISCV_LP64);
  CHECK(sysv.shadow_space_bytes == 0u && ms.shadow_space_bytes == 32u);
  CHECK((sysv.arg_gp_mask & (1u << 7)) != 0u && (sysv.arg_gp_mask & (1u << 6)) != 0u);
  CHECK((ms.arg_gp_mask & (1u << 1)) != 0u && (ms.arg_gp_mask & (1u << 7)) == 0u);
  CHECK((lp64.arg_gp_mask & (1u << 10)) != 0u && (lp64.arg_gp_mask & (1u << 17)) != 0u);
  CHECK(lp64.arg_vec_mask == 0u && abi_desc(TargetAbi::RISCV_LP64D).arg_vec_mask == 0x0003FC00u);
  CHECK(std::strcmp(ir_arch_name(TargetArch::RISCV64), "riscv64") == 0);
  CHECK(std::strcmp(ir_abi_name(TargetAbi::SYSV_AMD64), "sysv-amd64") == 0);
}

void test_riscv64_decomp_foundation() {
  // add a0, a0, a1; addiw a0, a0, 1; ret
  {
    uint8_t code[12];
    put_u32_le(code + 0, 0x00b50533u);  // add a0, a0, a1
    put_u32_le(code + 4, 0x0015051bu);  // addiw a0, a0, 1
    put_u32_le(code + 8, 0x00008067u);  // ret
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x10000ULL, "add_inc_w", 9u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_OK);
    const char* text = hex_riscv64_decomp_get_text_ptr();
    CHECK(text != nullptr && hex_riscv64_decomp_get_text_len() > 0u);
    CHECK(std::strstr(text, "uint64_t add_inc_w(uint64_t a0, uint64_t a1)") != nullptr);
    CHECK(std::strstr(text, "a0 = a0 + a1;") != nullptr);
    CHECK(std::strstr(text, "(uint64_t)(int64_t)(int32_t)((uint32_t)a0 + (uint32_t)(1LL))") != nullptr);
    CHECK(std::strstr(text, "return a0;") != nullptr);
    CHECK(hex_riscv64_decomp_get_linemap_count() == 3u);
  }

  // RVC compressed leaf: c.add a0, a1 (0x952e); c.jr ra (0x8082)
  {
    uint8_t code[4];
    put_u16_le(code + 0, 0x952eu);  // c.add a0, a1 (rd=10, rs2=11)
    put_u16_le(code + 2, 0x8082u);  // c.jr ra
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x20000ULL, "rvc_add", 7u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_OK);
    const char* text = hex_riscv64_decomp_get_text_ptr();
    CHECK(text != nullptr && std::strstr(text, "a0 = a0 + a1;") != nullptr);
    CHECK(std::strstr(text, "return a0;") != nullptr);
    CHECK(hex_riscv64_decomp_get_linemap_count() == 2u);
  }

  // Negative controls: unsupported opcodes MUST fail closed with HEX_ERR_UNSUPPORTED.
  const uint32_t bad_ops[] = {
      0x00000073u,  // ecall
      0x00813503u,  // ld a0, 8(sp)
      0x00b50863u,  // beq a0, a1, +16
      0x000000efu,  // jal ra, 0
      (0x02u << 27) | (0u << 20) | (11u << 15) | (3u << 12) | (10u << 7) | 0x2fu,  // lr.d
      (0x00u << 27) | (12u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x2fu, // amoadd.w (RV64A)
      (0x10u << 25) | (12u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x33u, // sh1add (Zba)
      (0x20u << 25) | (12u << 20) | (11u << 15) | (7u << 12) | (10u << 7) | 0x33u, // andn (Zbb)
  };
  for (uint32_t insn : bad_ops) {
    uint8_t code[8];
    put_u32_le(code + 0, insn);
    put_u32_le(code + 4, 0x00008067u);  // ret
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x30000ULL, nullptr, 0u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_ERR_UNSUPPORTED);
    CHECK(hex_riscv64_decomp_get_text_ptr() == nullptr);
    CHECK(hex_riscv64_decomp_get_linemap_count() == 0u);
  }

  // Function not ending in ret must fail closed.
  {
    uint8_t code[4];
    put_u32_le(code, 0x00b50533u);  // add a0, a0, a1 (no ret)
    CHECK(hex_engine_decompile_riscv64(
              code, sizeof(code), 0x40000ULL, nullptr, 0u, HEX_RISCV64_ABI_LP64) ==
          HEX_ERR_UNSUPPORTED);
  }

  // Early ret before final instruction must fail closed.
  {
    uint8_t code[8];
    put_u32_le(code + 0, 0x00008067u);  // ret (early!)
    put_u32_le(code + 4, 0x00150513u);  // addi a0, a0, 1
    CHECK(hex_engine_decompile_riscv64(
              code, sizeof(code), 0x50000ULL, nullptr, 0u, HEX_RISCV64_ABI_LP64) ==
          HEX_ERR_UNSUPPORTED);
    CHECK(hex_riscv64_decomp_get_text_ptr() == nullptr);
  }

  // Clobbering ra (x1) before trailing ret must fail closed instead of emitting `return a0;`.
  {
    uint8_t code[12];
    put_u32_le(code + 0, 0x00150093u);  // addi ra, a0, 1 (rd=1, rs1=10, imm=1)
    put_u32_le(code + 4, 0x00008513u);  // mv a0, ra (addi a0, ra, 0)
    put_u32_le(code + 8, 0x00008067u);  // ret
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x60000ULL, "uses_ra", 7u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_ERR_UNSUPPORTED);
  }

  // Zero live-in argument leaf must emit `void`, and leading-digit / keyword names must sanitize.
  {
    uint8_t code[8];
    put_u32_le(code + 0, 0x02a00513u);  // addi a0, zero, 42
    put_u32_le(code + 4, 0x00008067u);  // ret
    CHECK(hex_engine_decompile_riscv64(code, sizeof(code), 0x61000ULL, "123foo", 6u, HEX_RISCV64_ABI_LP64) == HEX_OK);
    const char* t1 = hex_riscv64_decomp_get_text_ptr();
    CHECK(t1 != nullptr && std::strstr(t1, "uint64_t _123foo(void)") != nullptr);
    CHECK(hex_engine_decompile_riscv64(code, sizeof(code), 0x62000ULL, "switch", 6u, HEX_RISCV64_ABI_LP64) == HEX_OK);
    const char* t2 = hex_riscv64_decomp_get_text_ptr();
    CHECK(t2 != nullptr && std::strstr(t2, "uint64_t fn_switch(void)") != nullptr);
  }

  // Non-parameter live-in register (sp=x2) must fail closed instead of zero-initializing.
  {
    uint8_t code[8];
    put_u32_le(code + 0, 0x00010513u);  // addi a0, sp, 0
    put_u32_le(code + 4, 0x00008067u);  // ret
    CHECK(hex_engine_decompile_riscv64(code, sizeof(code), 0x63000ULL, "uses_sp", 7u, HEX_RISCV64_ABI_LP64) == HEX_ERR_UNSUPPORTED);
  }

  // Scratch write to a2 before any read must NOT expose a1/a2 as parameters.
  {
    uint8_t code[12];
    put_u32_le(code + 0, 0x00150613u);  // addi a2, a0, 1 (rd=12, rs1=10, imm=1)
    put_u32_le(code + 4, 0x00c50533u);  // add a0, a0, a2 (rd=10, rs1=10, rs2=12)
    put_u32_le(code + 8, 0x00008067u);  // ret
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x70000ULL, "scratch_a2", 10u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_OK);
    const char* text = hex_riscv64_decomp_get_text_ptr();
    CHECK(text != nullptr && std::strstr(text, "uint64_t scratch_a2(uint64_t a0)") != nullptr);
    CHECK(std::strstr(text, "uint64_t a2 = 0ULL;") != nullptr);
    CHECK(std::strstr(text, "return a0;") != nullptr);
  }

  // Bare `ret` reads incoming a0: must declare uint64_t a0 parameter and NOT zero-init a0.
  {
    uint8_t code[4];
    put_u32_le(code + 0, 0x00008067u);  // ret
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x71000ULL, "id_ret", 6u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_OK);
    const char* text = hex_riscv64_decomp_get_text_ptr();
    CHECK(text != nullptr && std::strstr(text, "uint64_t id_ret(uint64_t a0)") != nullptr);
    CHECK(std::strstr(text, "uint64_t a0 = 0ULL;") == nullptr);
    CHECK(std::strstr(text, "return a0;") != nullptr);
  }

  // `li a1, 1; ret` does not define a0 before ret: a0 must be live-in parameter, a1 local.
  {
    uint8_t code[8];
    put_u32_le(code + 0, 0x00100593u);  // addi a1, zero, 1
    put_u32_le(code + 4, 0x00008067u);  // ret
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x72000ULL, "foo-bar", 7u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_OK);
    const char* text = hex_riscv64_decomp_get_text_ptr();
    CHECK(text != nullptr && std::strstr(text, "uint64_t foo_bar(uint64_t a0)") != nullptr);
    CHECK(std::strstr(text, "uint64_t a0 = 0ULL;") == nullptr);
    CHECK(std::strstr(text, "uint64_t a1 = 0ULL;") != nullptr);
    CHECK(std::strstr(text, "return a0;") != nullptr);
  }

  // Bare RVC `c.jr ra` also reads incoming a0.
  {
    uint8_t code[2];
    put_u16_le(code + 0, 0x8082u);  // c.jr ra
    const HexStatus st = hex_engine_decompile_riscv64(
        code, sizeof(code), 0x73000ULL, "rvc_id", 6u, HEX_RISCV64_ABI_LP64);
    CHECK(st == HEX_OK);
    const char* text = hex_riscv64_decomp_get_text_ptr();
    CHECK(text != nullptr && std::strstr(text, "uint64_t rvc_id(uint64_t a0)") != nullptr);
    CHECK(std::strstr(text, "uint64_t a0 = 0ULL;") == nullptr);
  }

  // Non-parameter live-in registers ra (x1), gp (x3), tp (x4) must fail closed.
  const uint32_t live_in_non_param[] = {
      0x00008513u,  // addi a0, ra, 0 (ra read without clobber)
      0x00018513u,  // addi a0, gp, 0
      0x00020513u,  // addi a0, tp, 0
  };
  for (uint32_t insn : live_in_non_param) {
    uint8_t code[8];
    put_u32_le(code + 0, insn);
    put_u32_le(code + 4, 0x00008067u);  // ret
    CHECK(hex_engine_decompile_riscv64(
              code, sizeof(code), 0x74000ULL, "non_param", 9u, HEX_RISCV64_ABI_LP64) ==
          HEX_ERR_UNSUPPORTED);
    CHECK(hex_riscv64_decomp_get_text_ptr() == nullptr);
    CHECK(hex_riscv64_decomp_get_linemap_count() == 0u);
  }
}

void test_x86_64_honest_rejections() {
  // AVX vzeroupper (C5 F8 77), EVEX prefix (62 F1 7C 48 58 C1), x87 fld1 (D9 E8),
  // SCASB (AE), CMPSB (A6), LODSB (AC) must NOT report decompiler support.
  const uint8_t avx_vzeroupper[3] = {0xc5u, 0xf8u, 0x77u};
  const uint8_t evex_add[6] = {0x62u, 0xf1u, 0x7cu, 0x48u, 0x58u, 0xc1u};
  const uint8_t x87_fld1[2] = {0xd9u, 0xe8u};
  const uint8_t scasb[1] = {0xaeu};
  const uint8_t cmpsb[1] = {0xa6u};
  const uint8_t lodsb[1] = {0xacu};

  CHECK(hex_x86_64_is_decompiler_supported(avx_vzeroupper, sizeof(avx_vzeroupper)) == HEX_X86_CAP_FALLBACK);
  CHECK(hex_x86_64_is_decompiler_supported(evex_add, sizeof(evex_add)) == HEX_X86_CAP_FALLBACK);
  CHECK(hex_x86_64_is_decompiler_supported(x87_fld1, sizeof(x87_fld1)) == HEX_X86_CAP_FALLBACK);
  CHECK(hex_x86_64_is_decompiler_supported(scasb, sizeof(scasb)) == HEX_X86_CAP_FALLBACK);
  CHECK(hex_x86_64_is_decompiler_supported(cmpsb, sizeof(cmpsb)) == HEX_X86_CAP_FALLBACK);
  CHECK(hex_x86_64_is_decompiler_supported(lodsb, sizeof(lodsb)) == HEX_X86_CAP_FALLBACK);

  CHECK(hex_engine_decompile_x86_64_semantic(
            avx_vzeroupper, sizeof(avx_vzeroupper), 0x1000ULL, 0u, 1u) == HEX_ERR_UNSUPPORTED);
}

}  // namespace

int main() {
  test_ir_arch_descriptors();
  test_riscv64_decomp_foundation();
  test_x86_64_honest_rejections();
  if (g_failures != 0) {
    std::fprintf(stderr, "test_track09_arch_foundations_native: %d FAILURE(S)\n", g_failures);
    return 1;
  }
  std::printf("test_track09_arch_foundations_native: ALL PASS\n");
  return 0;
}
