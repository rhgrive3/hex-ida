#include "../src/targets/x86_64_decomp.hpp"

#include <cstdio>
#include <cstring>
#include <string>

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

std::string get_emitted_text() {
  const char* p = hex_x86_64_decomp_get_text_ptr();
  const uint32_t n = hex_x86_64_decomp_get_text_len();
  if (!p || n == 0u) return std::string();
  return std::string(p, n);
}

int count_sig_params(const std::string& code, const char* fname = "fn") {
  const std::string needle = std::string(fname) + "(";
  const size_t pos = code.find(needle);
  if (pos == std::string::npos) return -1;
  const size_t open = pos + std::strlen(fname);
  const size_t close = code.find(')', open);
  if (close == std::string::npos || close <= open) return -1;
  const std::string inside = code.substr(open + 1, close - open - 1);
  if (inside.empty() || inside == "void") return 0;
  int count = 1;
  for (char c : inside) {
    if (c == ',') ++count;
  }
  return count;
}

int decomp_arity(const uint8_t* bytes, uint32_t len, uint32_t abi_id,
                 const char* fname = "fn", uint64_t base_va = 0x10000ULL,
                 uint32_t flags = HEX_X86_EMIT_FLAG_CLEAN_C | 1u) {
  hex_x86_64_ctx_reset();
  const int32_t rc = hex_engine_decompile_x86_64(
      bytes, len, base_va, fname, static_cast<uint32_t>(std::strlen(fname)), abi_id, flags);
  if (rc != HEX_OK) return -1;
  return count_sig_params(get_emitted_text(), fname);
}

// Switch table with case 0 writing edx and case 1 reading rdx (f0801/f0819 class).
void test_switch_sibling_case_livein() {
  static const uint8_t kCode[] = {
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
  const int32_t tbl[2] = {-503, -495};
  hex_x86_64_ctx_reset();
  hex_x86_64_ctx_add_rodata(0x1020aULL, reinterpret_cast<const uint8_t*>(tbl), sizeof(tbl));
  const int32_t rc = hex_engine_decompile_x86_64(
      kCode, sizeof(kCode), 0x10000ULL, "sw_fn", 5u,
      HEX_X86_ABI_SYSV_AMD64, HEX_X86_EMIT_FLAG_CLEAN_C | 1u);
  CHECK(rc == HEX_OK);
  CHECK(count_sig_params(get_emitted_text(), "sw_fn") == 3);
}

// Dominated local r9 defined after first JCC and read after an early ret (f0704..f0767 class).
// Uses bswap rax to ensure general-path execution.
void test_dominated_local_r9_after_early_ret() {
  // off 0:  48 83 ff 00  cmp rdi, 0
  // off 4:  74 0e        je +14 (-> off 20)
  // off 6:  4c 8d 4a 55  lea r9, [rdx+0x55]
  // off 10: 48 83 fe 00  cmp rsi, 0
  // off 14: 75 07        jne +7 (-> off 23)
  // off 16: 48 89 f8     mov rax, rdi
  // off 19: c3           ret
  // off 20: 31 c0        xor eax, eax
  // off 22: c3           ret
  // off 23: 48 89 f8     mov rax, rdi
  // off 26: 48 0f c8     bswap rax
  // off 29: 4c 31 c8     xor rax, r9
  // off 32: c3           ret
  static const uint8_t kCode[] = {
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
      0x48, 0x0f, 0xc8,
      0x4c, 0x31, 0xc8,
      0xc3,
  };
  CHECK(decomp_arity(kCode, sizeof(kCode), HEX_X86_ABI_SYSV_AMD64) == 3);
}

// Sibling branch writes edx while other branch reads rdx (general path via bswap).
void test_sibling_branch_general_path() {
  // off 0:  f7 c7 01 00 00 00  test edi, 1
  // off 6:  75 0b              jne +11 (-> off 19)
  // off 8:  ba 78 56 34 12     mov edx, 0x12345678
  // off 13: 89 d0              mov eax, edx
  // off 15: 48 0f c8           bswap rax
  // off 18: c3                 ret
  // off 19: 48 89 f0           mov rax, rsi
  // off 22: 48 09 d0           or rax, rdx
  // off 25: c3                 ret
  static const uint8_t kCode[] = {
      0xf7, 0xc7, 0x01, 0x00, 0x00, 0x00,
      0x75, 0x0b,
      0xba, 0x78, 0x56, 0x34, 0x12,
      0x89, 0xd0,
      0x48, 0x0f, 0xc8,
      0xc3,
      0x48, 0x89, 0xf0,
      0x48, 0x09, 0xd0,
      0xc3,
  };
  CHECK(decomp_arity(kCode, sizeof(kCode), HEX_X86_ABI_SYSV_AMD64) == 3);
}

void test_arity_boundaries() {
  // Implicit operands also read and replace only their declared width.
  const uint8_t cl[] = {0x89,0xf8,0x85,0xff,0x0f,0x94,0xc1,0xd3,0xe0,0xc3};
  const uint8_t cwd[] = {0x31,0xc0,0xb2,0x01,0x66,0x99,0x48,0x89,0xd0,0xc3};
  const uint8_t mul[] = {0x31,0xc0,0xb2,0x01,0x66,0xf7,0xe0,0x48,0x89,0xd0,0xc3};
  CHECK(decomp_arity(cl, sizeof(cl), HEX_X86_ABI_SYSV_AMD64) == 1);
  CHECK(decomp_arity(cwd, sizeof(cwd), HEX_X86_ABI_SYSV_AMD64) == 3);
  CHECK(decomp_arity(mul, sizeof(mul), HEX_X86_ABI_SYSV_AMD64) == 3);
  // REG-X86-SETCC-BYTE: MOVZX reads only the byte SETE replaced.
  const uint8_t low[] = {0x85,0xff,0x41,0x0f,0x94,0xc1,0x41,0x0f,0xb6,0xc1,0xc3};
  CHECK(decomp_arity(low, sizeof(low), HEX_X86_ABI_SYSV_AMD64) == 1);
  // SETE DH defines DH, leaving DL as an incoming third argument.
  const uint8_t dh[] = {0x85,0xff,0x0f,0x94,0xc6,0x0f,0xb6,0xc6,0xc3};
  const uint8_t dl[] = {0x85,0xff,0x0f,0x94,0xc6,0x0f,0xb6,0xc2,0xc3};
  CHECK(decomp_arity(dh, sizeof(dh), HEX_X86_ABI_SYSV_AMD64) == 1);
  CHECK(decomp_arity(dl, sizeof(dl), HEX_X86_ABI_SYSV_AMD64) == 3);
  static const uint8_t kZero[] = {0x31, 0xc0, 0xc3};
  CHECK(decomp_arity(kZero, sizeof(kZero), HEX_X86_ABI_SYSV_AMD64) == 0);
  CHECK(decomp_arity(kZero, sizeof(kZero), HEX_X86_ABI_MICROSOFT_X64) == 0);

  static const uint8_t kWin4[] = {
      0x48, 0x89, 0xc8,
      0x48, 0x01, 0xd0,
      0x4c, 0x01, 0xc0,
      0x4c, 0x01, 0xc8,
      0xc3,
  };
  CHECK(decomp_arity(kWin4, sizeof(kWin4), HEX_X86_ABI_MICROSOFT_X64) == 4);
}

void test_word_liveins() {
  auto arity = [](const auto& code) {
    return decomp_arity(code, sizeof(code), HEX_X86_ABI_SYSV_AMD64);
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
  CHECK(get_emitted_text().find("__iv = (uint64)(uint8)rsi;") != std::string::npos);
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
  // The general emitter decodes POPCNT separately.
  const uint8_t popcnt[] = {0x66,0x89,0xfa, 0x66,0xf3,0x0f,0xb8,0xc2, 0x0f,0xb7,0xc0, 0xc3};
  CHECK(arity(popcnt) == 1);
}

}  // namespace

int main() {
  test_word_liveins();
  test_switch_sibling_case_livein();
  test_dominated_local_r9_after_early_ret();
  test_sibling_branch_general_path();
  test_arity_boundaries();
  if (g_failures != 0) {
    std::fprintf(stderr, "test_x86_64_livein_native: %d failures\n", g_failures);
    return 1;
  }
  std::printf("test_x86_64_livein_native: PASS\n");
  return 0;
}
