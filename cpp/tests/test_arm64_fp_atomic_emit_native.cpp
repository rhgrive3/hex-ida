#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

namespace {

std::string decompile_ir(const uint32_t* words, uint32_t count, uint64_t base,
                         const char* name) {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t nlen = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
  assert(hex_engine_decompile_arm64(words, count, base, name, nlen, HEX_EMIT_FLAG_NONE) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  const char* txt = hex_engine_decompile_get_text_ptr();
  const uint32_t len = hex_engine_decompile_get_text_len();
  assert(txt != nullptr && len > 0u);
  const std::string out(txt, len);
  int p = 0, b = 0;
  for (char c : out) {
    if (c == '(') ++p; else if (c == ')') { --p; assert(p >= 0); }
    if (c == '{') ++b; else if (c == '}') { --b; assert(b >= 0); }
  }
  assert(p == 0 && b == 0);
  return out;
}

}  // namespace

int main() {
  // 1. Scalar FP double add: fadd d0, d0, d1; ret
  {
    const uint32_t w[] = {0x1E612800u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "fadd_d");
    assert(c.find("fadd_d(") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Scalar FP single div: fdiv s0, s0, s1; ret
  {
    const uint32_t w[] = {0x1E211800u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1018ULL, "fdiv_s");
    assert(c.find("fdiv_s(") != std::string::npos);
  }
  // 3. Load-acquire: ldar x0, [x2]; ret
  {
    const uint32_t w[] = {0xC8DFFC40u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1020ULL, "ldar_x");
    assert(c.find("return") != std::string::npos);
  }
  // 4. Load/store exclusive: the portable C backend cannot represent an
  // architecture-owned reservation. It must reject rather than fabricate an
  // ordinary load/store. ldxr x0, [x1]; stxr w2, x0, [x1]; ret.
  {
    const uint32_t w[] = {0xC85F7C20u, 0xC8027C20u, 0xD65F03C0u};
    constexpr char name[] = "ldxr_stxr";
    assert(hex_engine_decompile_arm64(w, 3u, 0x1030ULL, name, sizeof(name) - 1u,
                                      HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
    // Display names both halves instead (REG-DISPLAY-UNMODELED-NAMED).
    const std::string c = decompile_ir(w, 3u, 0x1030ULL, name);
    assert(c.find("__hex_ldxr(") != std::string::npos && c.find("__hex_stxr(") != std::string::npos);
  }
  // 5. FCVT rounding modes: fcvtau w3, d0; mov w0, w3; ret
  {
    const uint32_t w[] = {0x1E650003u, 0x2A0303E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 3u, 0x1040ULL, "fcvtau_fn");
    assert(c.find("return") != std::string::npos);
  }
  std::printf("test_arm64_fp_atomic_emit_native (unified IR): ALL PASS\n");
  return 0;
}
