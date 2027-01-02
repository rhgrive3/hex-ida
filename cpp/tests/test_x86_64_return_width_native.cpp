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

std::string decomp(const uint8_t* bytes, uint32_t len, uint32_t flags,
                   const char* name = "fn") {
  hex_x86_64_ctx_reset();
  const int32_t rc = hex_engine_decompile_x86_64(
      bytes, len, 0x10000ULL, name, static_cast<uint32_t>(std::strlen(name)),
      HEX_X86_ABI_SYSV_AMD64, flags);
  if (rc != HEX_OK) return std::string();
  return get_emitted_text();
}

void test_eax_sub_zero_extends_in_clean_mode() {
  static const uint8_t kSub32[] = {0x89, 0xf8, 0x29, 0xf0, 0xc3};
  const std::string clean = decomp(kSub32, sizeof(kSub32), HEX_X86_EMIT_FLAG_CLEAN_C | 1u);
  CHECK(!clean.empty());
  CHECK(clean.find("uint64 fn(") != std::string::npos);
  CHECK(clean.find("uint32") != std::string::npos);

  const std::string recompile = decomp(kSub32, sizeof(kSub32), HEX_EMIT_FLAG_RECOMPILE_C);
  CHECK(!recompile.empty());
  CHECK(recompile.find("uint64 fn(") != std::string::npos);

  const std::string display = decomp(kSub32, sizeof(kSub32), 1u);
  CHECK(!display.empty());
  CHECK(display.find("int32 fn(") != std::string::npos);
}

void test_eax_const_high_bit_zero_extends() {
  static const uint8_t kImm32[] = {0xb8, 0x00, 0x00, 0x00, 0x80, 0xc3};
  const std::string clean = decomp(kImm32, sizeof(kImm32), HEX_X86_EMIT_FLAG_CLEAN_C | 1u);
  CHECK(!clean.empty());
  CHECK(clean.find("uint64 fn(") != std::string::npos);
  CHECK(clean.find("uint32") != std::string::npos);
}

void test_rax_64bit_unchanged() {
  static const uint8_t kAdd64[] = {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0xc3};
  const std::string clean = decomp(kAdd64, sizeof(kAdd64), HEX_X86_EMIT_FLAG_CLEAN_C | 1u);
  CHECK(!clean.empty());
  CHECK(clean.find("uint64 fn(") != std::string::npos);
}

void test_count_and_double_shift_guards() {
  // REG-X86-COUNT-F3 and REG-X86-DOUBLE-CF. Check the actual CLEAN_C matcher
  // even on hosts where the CPU oracle cannot execute BMI1 or LZCNT.
  constexpr uint32_t flags = HEX_X86_EMIT_FLAG_CLEAN_C | 1u;
  const uint8_t lz[] = {0xf3, 0x0f, 0xbd, 0xc7, 0xc3};
  const auto leading = decomp(lz, sizeof(lz), flags);
  CHECK(leading.find("__bs == 0 ? 32") != std::string::npos);
  CHECK(leading.find("__builtin_clzll(__bs) - 32") != std::string::npos);
  CHECK(decomp(lz + 1, sizeof(lz) - 1, flags).find("63 - __builtin_clzll") != std::string::npos);
  const uint8_t tz[] = {0xf3, 0x48, 0x0f, 0xbc, 0xc7, 0xc3};
  CHECK(decomp(tz, sizeof(tz), flags).find("__bs == 0 ? 64") != std::string::npos);
  uint8_t shift[] = {0x31, 0xc0, 0x89, 0xf8, 0x0f, 0xa4, 0xf0, 1,
                     0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3};
  CHECK(decomp(shift, sizeof(shift), flags).find("__dst >> (32 - __cnt)") != std::string::npos);
  shift[9] = 0x90;  // SETO: defined for count one, undefined for two.
  CHECK(!decomp(shift, sizeof(shift), flags).empty());
  // REG-X87-CW-NARROW: fldcw [rdi]; fld tbyte [rsi]; fstp qword [rdx].
  // Directed rounding of 1+2^-53 to binary64 cannot use the host default.
  const uint8_t narrow[] = {0xd9,0x2f,0xdb,0x2e,0xdd,0x1a,0x31,0xc0,0xc3};
  CHECK(decomp(narrow, sizeof(narrow), flags).empty());
  shift[7] = 2;
  CHECK(decomp(shift, sizeof(shift), flags).empty());
}

}  // namespace

int main() {
  test_eax_sub_zero_extends_in_clean_mode();
  test_eax_const_high_bit_zero_extends();
  test_rax_64bit_unchanged();
  test_count_and_double_shift_guards();
  if (g_failures != 0) {
    std::fprintf(stderr, "test_x86_64_return_width_native: %d failures\n", g_failures);
    return 1;
  }
  std::printf("test_x86_64_return_width_native: PASS\n");
  return 0;
}
