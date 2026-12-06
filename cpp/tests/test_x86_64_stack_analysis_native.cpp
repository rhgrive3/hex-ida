#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "targets/x86_64_decomp.hpp"

namespace {

static std::string decompile_case(const char* name, const std::vector<uint8_t>& code) {
  const HexStatus st = hex_engine_decompile_x86_64(
      code.data(),
      static_cast<uint32_t>(code.size()),
      0x401000ULL,
      name,
      static_cast<uint32_t>(std::strlen(name)),
      HEX_X86_ABI_SYSV_AMD64,
      0u);
  assert(st == HEX_OK);
  const char* txt = hex_x86_64_decomp_get_text_ptr();
  const uint32_t len = hex_x86_64_decomp_get_text_len();
  assert(txt != nullptr && len > 0u);
  return std::string(txt, len);
}

static bool is_general_fallback(const std::string& out) {
  return out.find("__hex_stack") != std::string::npos;
}

static void test_rbp_vs_rsp_no_aliasing() {
  // push rbp; mov rbp, rsp; sub rsp, 0x20;
  // mov dword [rbp+0x10], 0x11; mov dword [rsp+0x10], 0x22;
  // mov eax, [rbp+0x10]; add rsp, 0x20; pop rbp; ret
  const std::string out = decompile_case("fn_rbp_vs_rsp", {
      0x55,
      0x48, 0x89, 0xe5,
      0x48, 0x83, 0xec, 0x20,
      0xc7, 0x45, 0x10, 0x11, 0x00, 0x00, 0x00,
      0xc7, 0x44, 0x24, 0x10, 0x22, 0x00, 0x00, 0x00,
      0x8b, 0x45, 0x10,
      0x48, 0x83, 0xc4, 0x20,
      0x5d,
      0xc3,
  });
  assert(!is_general_fallback(out));
  assert(out.find("return 17;") != std::string::npos);
  assert(out.find("return 34;") == std::string::npos);
  std::printf("  [PASS] rbp vs rsp no aliasing after sub rsp, imm\n");
}

static void test_fpo_sub_add_rsp() {
  // sub rsp, 0x20; mov dword [rsp+0x10], 0x11;
  // sub rsp, 0x10; mov dword [rsp+0x10], 0x22;
  // add rsp, 0x10; mov eax, [rsp+0x10]; add rsp, 0x20; ret
  const std::string out = decompile_case("fn_fpo_sub_add", {
      0x48, 0x83, 0xec, 0x20,
      0xc7, 0x44, 0x24, 0x10, 0x11, 0x00, 0x00, 0x00,
      0x48, 0x83, 0xec, 0x10,
      0xc7, 0x44, 0x24, 0x10, 0x22, 0x00, 0x00, 0x00,
      0x48, 0x83, 0xc4, 0x10,
      0x8b, 0x44, 0x24, 0x10,
      0x48, 0x83, 0xc4, 0x20,
      0xc3,
  });
  assert(!is_general_fallback(out));
  assert(out.find("return 17;") != std::string::npos);
  assert(out.find("return 34;") == std::string::npos);
  std::printf("  [PASS] FPO multi-step sub/add rsp tracks distinct slots\n");
}

static void test_unified_rbp_and_rsp_slot() {
  // push rbp; mov rbp, rsp; sub rsp, 0x20;
  // mov [rbp-0x10], edi; mov eax, [rsp+0x10]; add rsp, 0x20; pop rbp; ret
  const std::string out = decompile_case("fn_unified_slot", {
      0x55,
      0x48, 0x89, 0xe5,
      0x48, 0x83, 0xec, 0x20,
      0x89, 0x7d, 0xf0,
      0x8b, 0x44, 0x24, 0x10,
      0x48, 0x83, 0xc4, 0x20,
      0x5d,
      0xc3,
  });
  assert(!is_general_fallback(out));
  assert(out.find("return a1;") != std::string::npos);
  std::printf("  [PASS] unified [rbp-0x10] and [rsp+0x10] slot\n");
}

static void test_slot_width_mismatch_and_overlap_fail_closed() {
  // Width mismatch: write 32-bit [rbp-8], read 64-bit [rbp-8]
  const std::string out_w = decompile_case("fn_width_mismatch", {
      0x55,
      0x48, 0x89, 0xe5,
      0xc7, 0x45, 0xf8, 0x78, 0x56, 0x34, 0x12,
      0x48, 0x8b, 0x45, 0xf8,
      0x5d,
      0xc3,
  });
  assert(is_general_fallback(out_w));

  // Partial overlap: write 64-bit [rbp-8], write 32-bit [rbp-4], read 64-bit [rbp-8]
  const std::string out_ov = decompile_case("fn_slot_overlap", {
      0x55,
      0x48, 0x89, 0xe5,
      0x48, 0x89, 0x7d, 0xf8,
      0x89, 0x75, 0xfc,
      0x48, 0x8b, 0x45, 0xf8,
      0x5d,
      0xc3,
  });
  assert(is_general_fallback(out_ov));
  std::printf("  [PASS] slot width mismatch and overlap fail closed to general\n");
}

static void test_leave_and_dynamic_rsp_and_cfg_join() {
  // Valid leave: push rbp; mov rbp, rsp; sub rsp, 0x10; mov [rbp-8], edi; mov eax, [rbp-8]; leave; ret
  const std::string out_leave_ok = decompile_case("fn_leave_ok", {
      0x55,
      0x48, 0x89, 0xe5,
      0x48, 0x83, 0xec, 0x10,
      0x89, 0x7d, 0xf8,
      0x8b, 0x45, 0xf8,
      0xc9,
      0xc3,
  });
  assert(!is_general_fallback(out_leave_ok));
  assert(out_leave_ok.find("return a1;") != std::string::npos);

  // Invalid leave without fp_valid: mov eax, edi; leave; ret
  const std::string out_leave_bad = decompile_case("fn_leave_bad", {
      0x89, 0xf8,
      0xc9,
      0xc3,
  });
  assert(is_general_fallback(out_leave_bad));

  // Dynamic stack allocation: sub rsp, rsi; mov [rsp], edi; mov eax, [rsp]; add rsp, rsi; ret
  const std::string out_dyn = decompile_case("fn_dyn_sub_rsp", {
      0x48, 0x29, 0xf4,
      0x89, 0x3c, 0x24,
      0x8b, 0x04, 0x24,
      0x48, 0x01, 0xf4,
      0xc3,
  });
  assert(is_general_fallback(out_dyn));

  // Stack alignment: push rbp; mov rbp, rsp; and rsp, -16; mov [rsp], edi; mov eax, [rsp]; leave; ret
  const std::string out_and = decompile_case("fn_and_rsp", {
      0x55,
      0x48, 0x89, 0xe5,
      0x48, 0x83, 0xe4, 0xf0,
      0x89, 0x3c, 0x24,
      0x8b, 0x04, 0x24,
      0xc9,
      0xc3,
  });
  assert(is_general_fallback(out_and));

  // CFG merge with differing SP deltas:
  // test edi, edi; je +6; sub rsp, 0x10; jmp +4; sub rsp, 0x20; mov dword [rsp], 0x42; mov eax, [rsp]; ret
  const std::string out_cfg = decompile_case("fn_cfg_sp_mismatch", {
      0x85, 0xff,
      0x74, 0x06,
      0x48, 0x83, 0xec, 0x10,
      0xeb, 0x04,
      0x48, 0x83, 0xec, 0x20,
      0xc7, 0x04, 0x24, 0x42, 0x00, 0x00, 0x00,
      0x8b, 0x04, 0x24,
      0xc3,
  });
  assert(is_general_fallback(out_cfg));

  // Multi-block valid leave:
  // push rbp; mov rbp, rsp; sub rsp, 0x10; mov [rbp-8], edi; test edi, edi; je +5;
  // mov eax, [rbp-8]; leave; ret; mov eax, 42; leave; ret
  const std::string out_mb_leave = decompile_case("fn_multiblock_leave_ok", {
      0x55,
      0x48, 0x89, 0xe5,
      0x48, 0x83, 0xec, 0x10,
      0x89, 0x7d, 0xf8,
      0x85, 0xff,
      0x74, 0x05,
      0x8b, 0x45, 0xf8,
      0xc9,
      0xc3,
      0xb8, 0x2a, 0x00, 0x00, 0x00,
      0xc9,
      0xc3,
  });
  assert(!is_general_fallback(out_mb_leave));

  // Unary/shift ops on RSP (inc rsp / shr rsp, 1) must bail cleanly to general:
  const std::string out_inc_rsp = decompile_case("fn_inc_rsp", {
      0x48, 0xff, 0xc4,
      0x89, 0x3c, 0x24,
      0x8b, 0x04, 0x24,
      0x48, 0xff, 0xcc,
      0xc3,
  });
  assert(is_general_fallback(out_inc_rsp));

  const std::string out_shr_rsp = decompile_case("fn_shr_rsp", {
      0x48, 0xd1, 0xec,
      0x89, 0x3c, 0x24,
      0x8b, 0x04, 0x24,
      0xc3,
  });
  assert(is_general_fallback(out_shr_rsp));

  // 8-bit REX MOV r8, imm8 targeting spl (40 b4 01) or bpl (40 b5 01) must bail cleanly:
  const std::string out_mov_spl = decompile_case("fn_mov_spl", {
      0x40, 0xb4, 0x01,  // mov spl, 1
      0x89, 0x3c, 0x24,  // mov [rsp], edi
      0x8b, 0x04, 0x24,  // mov eax, [rsp]
      0xc3,
  });
  assert(is_general_fallback(out_mov_spl));

  const std::string out_mov_bpl = decompile_case("fn_mov_bpl", {
      0x55,              // push rbp
      0x48, 0x89, 0xe5,  // mov rbp, rsp
      0x40, 0xb5, 0x01,  // mov bpl, 1
      0x89, 0x7d, 0xf8,  // mov [rbp-8], edi
      0xc9,              // leave
      0xc3,
  });
  assert(is_general_fallback(out_mov_bpl));

  std::printf("  [PASS] leave, multiblock leave, inc/shr rsp, mov spl/bpl, dynamic rsp, and CFG join mismatch\n");
}

}  // namespace

int main() {
  test_rbp_vs_rsp_no_aliasing();
  test_fpo_sub_add_rsp();
  test_unified_rbp_and_rsp_slot();
  test_slot_width_mismatch_and_overlap_fail_closed();
  test_leave_and_dynamic_rsp_and_cfg_join();
  std::printf("test_x86_64_stack_analysis_native: ALL PASS\n");
  return 0;
}
