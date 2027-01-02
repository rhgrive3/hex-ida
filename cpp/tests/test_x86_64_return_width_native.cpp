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

void test_rip_data_relocation_addend() {
  const uint8_t code[] = {0x48, 0x8b, 0x05, 0x01, 0x10, 0, 0, 0xc3};
  const auto render = [&]() {
    CHECK(hex_engine_decompile_x86_64(code, sizeof(code), 0x1000, "fn", 2,
          HEX_X86_ABI_SYSV_AMD64, HEX_X86_EMIT_FLAG_CLEAN_C) == HEX_OK);
    return get_emitted_text();
  };
  hex_x86_64_ctx_reset();
  CHECK(hex_x86_64_ctx_add_data_relocation(0x2008, "object", 6, -8) == HEX_OK);
  CHECK(render().find("&object - 0x8ULL);") != std::string::npos);
  CHECK(hex_x86_64_ctx_add_data_relocation(0x2008, "object", 6, INT64_MIN) == HEX_OK);
  CHECK(render().find("&object - 0x8000000000000000ULL);") != std::string::npos);
  // An ordinary replacement must not inherit the previous relocation.
  CHECK(hex_x86_64_ctx_add_symbol(0x2008, "other", 5, -1, HEX_X86_SYM_FLAG_DATA) == HEX_OK);
  CHECK(render().find("got_2008 = (void *)&other;") != std::string::npos);
  hex_x86_64_ctx_reset();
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

void test_packed_memory_widths() {
  const uint8_t sizes[] = {8, 4, 2, 8, 4, 8};
  uint8_t code[] = {0x66,0x0f,0x38,0x31,0x07,0x66,0x0f,0x7e,0xc0,0xc3};
  for (uint8_t family : {0x20, 0x30}) {
    for (uint8_t i = 0; i < 6; ++i) {
      code[3] = family + i;
      const auto text = decomp(code, sizeof(code), HEX_X86_EMIT_FLAG_CLEAN_C);
      CHECK(text.find("__builtin_memcpy(&__s0, (const void*)(uintptr_t)(rdi), " +
                      std::to_string(sizes[i]) + ");") != std::string::npos);
      CHECK(text.find("(rdi) + 8") == std::string::npos);
    }
  }
  const uint8_t insert[] = {0x66,0x0f,0xef,0xc0,0x66,0x0f,0x3a,0x21,0x07,0,0x66,0x0f,0x7e,0xc0,0xc3};
  const auto text = decomp(insert, sizeof(insert), HEX_X86_EMIT_FLAG_CLEAN_C);
  CHECK(text.find("__builtin_memcpy(&__s0, (const void*)(uintptr_t)(rdi), 4);") != std::string::npos);
  CHECK(text.find("__ins = (uint32)__s0") != std::string::npos);
  CHECK(text.find("(rdi) + 8") == std::string::npos);
}

// REG-X86-OPEN-MODE: a forwarded RDX is live even without a local write.
void test_open_mode() {
  auto call = [](const uint8_t* bytes, uint32_t size) {
    hex_x86_64_ctx_reset();
    CHECK(hex_x86_64_ctx_add_symbol(0x1000 + size - 1 + 0x100, "open", 4, -1, 0) == HEX_OK);
    CHECK(hex_engine_decompile_x86_64(bytes, size, 0x1000, "fn", 2,
          HEX_X86_ABI_SYSV_AMD64, HEX_X86_EMIT_FLAG_CLEAN_C) == HEX_OK);
    const auto result = get_emitted_text();
    hex_x86_64_ctx_reset();
    return result;
  };
  const uint8_t forwarded[] = {0x83,0xce,0x40,0x31,0xc0,0xe8,0,1,0,0,0xc3};
  const auto create = call(forwarded, sizeof(forwarded));
  CHECK(create.find(" = open(rdi, rsi, rdx);") != std::string::npos);
  CHECK(create.find("open(uint64 a1, uint64 a2, ...);") != std::string::npos);
  uint8_t flags[] = {0xbe,0,0,0,0,0x31,0xc0,0xe8,0,1,0,0,0xc3};
  CHECK(call(flags, sizeof(flags)).find(" = open(rdi, rsi);") != std::string::npos);
  flags[1] = 0x40;  // O_CREAT
  CHECK(call(flags, sizeof(flags)).find(" = open(rdi, rsi, rdx);") != std::string::npos);
  flags[1] = 0x02;
  flags[3] = 0x41;  // O_TMPFILE | O_RDWR
  CHECK(call(flags, sizeof(flags)).find(" = open(rdi, rsi, rdx);") != std::string::npos);
  const uint8_t readonly[] = {0x31,0xf6,0x31,0xc0,0xe8,0,1,0,0,0xc3};
  CHECK(call(readonly, sizeof(readonly)).find(" = open(rdi, rsi);") != std::string::npos);
}

void test_stdio_calls() {
  auto call = [](const char* name, const char* fmt) {
    uint8_t bytes[] = {0x48,0x8d,0x3d,0xf9,0,0,0,0xe8,0xf4,0x01,0,0,0xc3};
    if (std::strcmp(name, "sscanf") == 0) bytes[2] = 0x35;
    hex_x86_64_ctx_reset();
    CHECK(hex_x86_64_ctx_add_symbol(0x1200, name, std::strlen(name), -1, 0) == HEX_OK);
    CHECK(hex_x86_64_ctx_add_string(0x1100, fmt, std::strlen(fmt)) == HEX_OK);
    CHECK(hex_engine_decompile_x86_64(bytes, sizeof(bytes), 0x1000, "fn", 2,
          HEX_X86_ABI_SYSV_AMD64, HEX_X86_EMIT_FLAG_CLEAN_C) == HEX_OK);
    const auto text = get_emitted_text();
    hex_x86_64_ctx_reset();
    return text;
  };
  CHECK(call("fgetc", "test").find(" = fgetc(rdi);") != std::string::npos);
  CHECK(call("fputc", "test").find(" = fputc(rdi, rsi);") != std::string::npos);
  CHECK(call("scanf", "%*d%d").find(" = scanf(rdi, rsi);") != std::string::npos);
  CHECK(call("sscanf", "%*3[^%]%ld%%").find(" = sscanf(rdi, rsi, rdx);") != std::string::npos);
  CHECK(call("printf", "%*d%d").find(" = printf(rdi, rsi, rdx, rcx);") != std::string::npos);
}

}  // namespace

int main() {
  test_rip_data_relocation_addend();
  test_eax_sub_zero_extends_in_clean_mode();
  test_eax_const_high_bit_zero_extends();
  test_rax_64bit_unchanged();
  test_count_and_double_shift_guards();
  test_stdio_calls();
  test_open_mode();
  test_packed_memory_widths();
  if (g_failures != 0) {
    std::fprintf(stderr, "test_x86_64_return_width_native: %d failures\n", g_failures);
    return 1;
  }
  std::printf("test_x86_64_return_width_native: PASS\n");
  return 0;
}
