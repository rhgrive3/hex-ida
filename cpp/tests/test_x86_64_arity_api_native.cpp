#include "../src/targets/x86_64_decomp.hpp"

#include <cstdio>
#include <cstdint>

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

void test_invalid_inputs() {
  static const uint8_t kRet[] = {0xc3};
  CHECK(hex_x86_64_infer_arity(nullptr, 1u, HEX_X86_ABI_SYSV_AMD64) == -1);
  CHECK(hex_x86_64_infer_arity(kRet, 0u, HEX_X86_ABI_SYSV_AMD64) == -1);
  CHECK(hex_x86_64_infer_arity(kRet, 1u, 99u) == -1);
}

void test_sysv_0_to_6_args() {
  static const uint8_t k0[] = {0x31, 0xc0, 0xc3};
  static const uint8_t k1[] = {0x89, 0xf8, 0xc3};
  static const uint8_t k2[] = {0x6b, 0xc7, 0x03, 0x01, 0xf0, 0xc3};
  static const uint8_t k3[] = {
      0xf7, 0xc7, 0x01, 0x00, 0x00, 0x00,
      0x75, 0x08,
      0xba, 0x78, 0x56, 0x34, 0x12,
      0x89, 0xd0,
      0xc3,
      0x48, 0x89, 0xf0,
      0x48, 0x09, 0xd0,
      0xc3,
  };
  static const uint8_t k4[] = {0x48, 0xd3, 0xe7, 0x48, 0x89, 0xf8, 0xc3};
  static const uint8_t k5[] = {0x4c, 0x89, 0xc0, 0xc3};
  static const uint8_t k6[] = {0x4c, 0x89, 0xc8, 0xc3};

  CHECK(hex_x86_64_infer_arity(k0, sizeof(k0), HEX_X86_ABI_SYSV_AMD64) == 0);
  CHECK(hex_x86_64_infer_arity(k1, sizeof(k1), HEX_X86_ABI_SYSV_AMD64) == 1);
  CHECK(hex_x86_64_infer_arity(k2, sizeof(k2), HEX_X86_ABI_SYSV_AMD64) == 2);
  CHECK(hex_x86_64_infer_arity(k3, sizeof(k3), HEX_X86_ABI_SYSV_AMD64) == 3);
  CHECK(hex_x86_64_infer_arity(k4, sizeof(k4), HEX_X86_ABI_SYSV_AMD64) == 4);
  CHECK(hex_x86_64_infer_arity(k5, sizeof(k5), HEX_X86_ABI_SYSV_AMD64) == 5);
  CHECK(hex_x86_64_infer_arity(k6, sizeof(k6), HEX_X86_ABI_SYSV_AMD64) == 6);
}

void test_indirect_switch_case_livein() {
  static const uint8_t kSw[] = {
      0x83, 0xe7, 0x01,
      0x48, 0x8d, 0x05, 0x00, 0x02, 0x00, 0x00,
      0x48, 0x63, 0x0c, 0xb8,
      0x48, 0x01, 0xc1,
      0xff, 0xe1,
      0xba, 0x44, 0x33, 0x22, 0x11,
      0x89, 0xd0,
      0xc3,
      0x48, 0x89, 0xf0,
      0x48, 0x09, 0xd0,
      0xc3,
  };
  CHECK(hex_x86_64_infer_arity(kSw, sizeof(kSw), HEX_X86_ABI_SYSV_AMD64) == 3);
}

void test_dominated_local_r9_not_param() {
  static const uint8_t kDom[] = {
      0x48, 0x83, 0xff, 0x00,
      0x74, 0x0e,
      0x4c, 0x8d, 0x4a, 0x55,
      0x48, 0x83, 0xfe, 0x00,
      0x75, 0x07,
      0x48, 0x89, 0xf8,
      0xc3,
      0x31, 0xc0,
      0xc3,
      0x48, 0x89, 0xf8,
      0x4c, 0x31, 0xc8,
      0xc3,
  };
  CHECK(hex_x86_64_infer_arity(kDom, sizeof(kDom), HEX_X86_ABI_SYSV_AMD64) == 3);
}

void test_win64_0_to_4_args() {
  static const uint8_t kW0[] = {0x31, 0xc0, 0xc3};
  static const uint8_t kW1[] = {0x48, 0x89, 0xc8, 0xc3};
  static const uint8_t kW2[] = {0x48, 0x89, 0xd0, 0xc3};
  static const uint8_t kW3[] = {0x4c, 0x89, 0xc0, 0xc3};
  static const uint8_t kW4[] = {0x4c, 0x89, 0xc8, 0xc3};
  CHECK(hex_x86_64_infer_arity(kW0, sizeof(kW0), HEX_X86_ABI_MICROSOFT_X64) == 0);
  CHECK(hex_x86_64_infer_arity(kW1, sizeof(kW1), HEX_X86_ABI_MICROSOFT_X64) == 1);
  CHECK(hex_x86_64_infer_arity(kW2, sizeof(kW2), HEX_X86_ABI_MICROSOFT_X64) == 2);
  CHECK(hex_x86_64_infer_arity(kW3, sizeof(kW3), HEX_X86_ABI_MICROSOFT_X64) == 3);
  CHECK(hex_x86_64_infer_arity(kW4, sizeof(kW4), HEX_X86_ABI_MICROSOFT_X64) == 4);
}

void test_stack_and_partial_liveins() {
  // REG-X86-CALL-ARITY: a wrapper may forward untouched ABI registers.
  const uint8_t direct[] = {0xe8,0x10,0,0,0,0xc3};
  const uint8_t indirect[] = {0xff,0xd0,0xc3};
  CHECK(hex_x86_64_infer_arity(direct, sizeof(direct), HEX_X86_ABI_SYSV_AMD64) == -1);
  CHECK(hex_x86_64_infer_arity(indirect, sizeof(indirect), HEX_X86_ABI_MICROSOFT_X64) == -1);
  // REG-X86-STACK-ARITY: a register-only count cannot describe these callees.
  const uint8_t seventh[] = {0x48,0x8b,0x44,0x24,0x08,0xc3};
  const uint8_t fifth[] = {0x48,0x8b,0x44,0x24,0x28,0xc3};
  CHECK(hex_x86_64_infer_arity(seventh, sizeof(seventh), HEX_X86_ABI_SYSV_AMD64) == -1);
  CHECK(hex_x86_64_infer_arity(fifth, sizeof(fifth), HEX_X86_ABI_MICROSOFT_X64) == -1);
  // REG-X86-SETCC-LIVE: test edi,edi; sete r9b; mov rax,r9; ret.
  const uint8_t high[] = {0x85,0xff,0x41,0x0f,0x94,0xc1,0x4c,0x89,0xc8,0xc3};
  CHECK(hex_x86_64_infer_arity(high, sizeof(high), HEX_X86_ABI_SYSV_AMD64) == 6);
  // Implicit operands also read and replace only their declared width.
  const uint8_t cl[] = {0x89,0xf8,0x85,0xff,0x0f,0x94,0xc1,0xd3,0xe0,0xc3};
  const uint8_t cwd[] = {0x31,0xc0,0xb2,0x01,0x66,0x99,0x48,0x89,0xd0,0xc3};
  const uint8_t mul[] = {0x31,0xc0,0xb2,0x01,0x66,0xf7,0xe0,0x48,0x89,0xd0,0xc3};
  CHECK(hex_x86_64_infer_arity(cl, sizeof(cl), HEX_X86_ABI_SYSV_AMD64) == 1);
  CHECK(hex_x86_64_infer_arity(cwd, sizeof(cwd), HEX_X86_ABI_SYSV_AMD64) == 3);
  CHECK(hex_x86_64_infer_arity(mul, sizeof(mul), HEX_X86_ABI_SYSV_AMD64) == 3);
  // REG-X86-SETCC-BYTE: MOVZX reads only the byte SETE replaced.
  const uint8_t low[] = {0x85,0xff,0x41,0x0f,0x94,0xc1,0x41,0x0f,0xb6,0xc1,0xc3};
  CHECK(hex_x86_64_infer_arity(low, sizeof(low), HEX_X86_ABI_SYSV_AMD64) == 1);
  // SETE DH defines DH, leaving DL as an incoming third argument.
  const uint8_t dh[] = {0x85,0xff,0x0f,0x94,0xc6,0x0f,0xb6,0xc6,0xc3};
  const uint8_t dl[] = {0x85,0xff,0x0f,0x94,0xc6,0x0f,0xb6,0xc2,0xc3};
  CHECK(hex_x86_64_infer_arity(dh, sizeof(dh), HEX_X86_ABI_SYSV_AMD64) == 1);
  CHECK(hex_x86_64_infer_arity(dl, sizeof(dl), HEX_X86_ABI_SYSV_AMD64) == 3);
  const uint8_t dead[] = {0x85,0xff,0x41,0x0f,0x94,0xc1,0x31,0xc0,0xc3};
  CHECK(hex_x86_64_infer_arity(dead, sizeof(dead), HEX_X86_ABI_SYSV_AMD64) == 1);
}

void test_complete_register_evidence() {
  auto arity = [](const auto& code) {
    return hex_x86_64_infer_arity(code, sizeof(code), HEX_X86_ABI_SYSV_AMD64);
  };
  const uint8_t unsupported[] = {0x90,0x0f,0xcf,0x89,0xf8,0xc3};
  const uint8_t incomplete[] = {0x90,0x89,0xf8};
  const uint8_t missing_target[] = {0x74,0x09,0xc3};
  CHECK(arity(unsupported) == -1);
  CHECK(arity(incomplete) == -1);
  CHECK(arity(missing_target) == -1);
  const uint8_t movd[] = {0x66,0x0f,0x6e,0xc7,0x66,0x0f,0x7e,0xc0,0xc3};
  const uint8_t convert[] = {0xf2,0x0f,0x2a,0xc6,0xc3};
  CHECK(arity(movd) == 1);
  CHECK(arity(convert) == 2);
  const uint8_t partial[] = {0x66,0x31,0xff,0x48,0x89,0xf8,0xc3};
  const uint8_t reverse[] = {0x40,0x32,0xff,0x48,0x89,0xf8,0xc3};
  const uint8_t full[] = {0x31,0xff,0x48,0x89,0xf8,0xc3};
  CHECK(arity(partial) == 1);
  CHECK(arity(reverse) == 1);
  CHECK(arity(full) == 0);
}

void test_word_liveins() {
  auto arity = [](const auto& code) {
    return hex_x86_64_infer_arity(code, sizeof(code), HEX_X86_ABI_SYSV_AMD64);
  };
  // REG-X86-PINSRB: DX defines DL but leaves the rest of EDX/RDX live.
  uint8_t insert[] = {0x66,0x89,0xfa, 0x66,0x0f,0xef,0xc0,
                      0x66,0x0f,0x3a,0x20,0xc2,0, 0x66,0x0f,0x7e,0xc0,0xc3};
  CHECK(arity(insert) == 1);
  insert[10] = 0x22; // PINSRD
  CHECK(arity(insert) == 3);
  const uint8_t qword[] = {0x66,0x89,0xfa, 0x66,0x0f,0xef,0xc0,
                           0x66,0x48,0x0f,0x3a,0x22,0xc2,0, 0x66,0x0f,0x7e,0xc0,0xc3};
  CHECK(arity(qword) == 3);
  // PINSRB encodes an r32 source. Code 6 selects ESI's low byte, never DH.
  const uint8_t sil[] = {0x66,0x0f,0xef,0xc0, 0x66,0x0f,0x3a,0x20,0xc6,0, 0x66,0x0f,0x7e,0xc0,0xc3};
  CHECK(arity(sil) == 2);
  // REG-X86-WORD-READ: mov dx,di defines DX. Only a wider read needs incoming RDX.
  // imul ax,dx,3; movzx eax,ax vs imul eax,edx,3
  const uint8_t word[] = {0x66,0x89,0xfa, 0x66,0x6b,0xc2,0x03, 0x0f,0xb7,0xc0, 0xc3};
  const uint8_t dword[] = {0x66,0x89,0xfa, 0x6b,0xc2,0x03, 0xc3};
  CHECK(arity(word) == 1);
  CHECK(arity(dword) == 3);
  // imul dx,di reads and writes DX, preserving RDX[63:16].
  const uint8_t product[] = {0x66,0x89,0xfa, 0x66,0x0f,0xaf,0xd7, 0x0f,0xb7,0xc2, 0xc3};
  const uint8_t full[] = {0x66,0x89,0xfa, 0x66,0x0f,0xaf,0xd7, 0x48,0x89,0xd0, 0xc3};
  CHECK(arity(product) == 1);
  CHECK(arity(full) == 3);
  // tzcnt ax,dx and cmove dx,ax both use words.
  const uint8_t count[] = {0x66,0x89,0xfa, 0x66,0xf3,0x0f,0xbc,0xc2, 0x0f,0xb7,0xc0, 0xc3};
  const uint8_t cmov[] = {0x66,0x89,0xfa, 0x31,0xc0, 0x85,0xff, 0x66,0x0f,0x44,0xd0, 0x0f,0xb7,0xc2, 0xc3};
  CHECK(arity(count) == 1);
  CHECK(arity(cmov) == 1);
  // xor dx,dx; mov eax,edi; div di reads only DX:AX as its dividend.
  const uint8_t divide[] = {0x66,0x31,0xd2, 0x89,0xf8, 0x66,0xf7,0xf7, 0x0f,0xb7,0xc0, 0xc3};
  CHECK(arity(divide) == 1);
  // push dx; pop ax and shld dx,di,1 both consume the defined word.
  const uint8_t push[] = {0x66,0x89,0xfa, 0x66,0x52, 0x66,0x58, 0x0f,0xb7,0xc0, 0xc3};
  const uint8_t shift[] = {0x66,0x89,0xfa, 0x66,0x0f,0xa4,0xfa,0x01, 0x0f,0xb7,0xc2, 0xc3};
  CHECK(arity(push) == 1);
  CHECK(arity(shift) == 1);
}

}  // namespace

int main() {
  test_word_liveins();
  test_invalid_inputs();
  test_complete_register_evidence();
  test_stack_and_partial_liveins();
  test_sysv_0_to_6_args();
  test_indirect_switch_case_livein();
  test_dominated_local_r9_not_param();
  test_win64_0_to_4_args();
  if (g_failures != 0) {
    std::fprintf(stderr, "test_x86_64_arity_api_native: %d failures\n", g_failures);
    return 1;
  }
  std::printf("test_x86_64_arity_api_native: PASS\n");
  return 0;
}
