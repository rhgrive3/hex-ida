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
  // 1. adrp x0, #0x101651000; add x0, x0, #0x5b0; ret
  {
    const uint32_t adrp = 0x90000000u | ((0x13f1u & 3u) << 29u) | (((0x13f1u >> 2u) & 0x7ffffu) << 5u);
    const uint32_t add = 0x91000000u | (0x5b0u << 10u);
    const uint32_t words[3] = {adrp, add, 0xD65F03C0u};
    const std::string c = decompile_ir(words, 3u, 0x1002606d0ULL, "sub_1002606d0");
    assert(c.find("sub_1002606d0(") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Tail-call thunk: mov w1, #1; b external
  {
    const uint32_t words[2] = {0x52800021u, 0x17FFFFCCu};
    const std::string c = decompile_ir(words, 2u, 0x1000ed98cULL, "sub_1000ed98c");
    assert(c.find("sub_1000ed98c(") != std::string::npos);
  }
  // 3. Frame BL + tail B wrapper
  {
    const uint32_t words[5] = {0xA9BF7BFDu, 0x910003FDu, 0x94000040u, 0xA8C17BFDu, 0x14000080u};
    const std::string c = decompile_ir(words, 5u, 0x100000ULL, "sub_100000");
    assert(c.find("sub_") != std::string::npos);
  }
  // 4. PRFM + LDR + tail branch (verifying PRFM support in unified IR)
  {
    const uint32_t words[3] = {0xF9800120u, 0xF9400408u, 0x14000400u};
    const std::string c = decompile_ir(words, 3u, 0x100000ULL, "prfm_tail");
    assert(c.find("prfm_tail(") != std::string::npos);
  }
  // 5. INT64_MAX boundary ADRP+ADD+RET (no signed overflow UB) & UINT64_MAX wrap rejection
  {
    const uint32_t words[3] = {0x90000000u | (1u << 29u), 0x91000000u, 0xD65F03C0u};
    const std::string c = decompile_ir(words, 3u, 0x7ffffffffffff000ULL, nullptr);
    assert(c.find("sub_7ffffffffffff000") != std::string::npos ||
           c.find("sub_7FFFFFFFFFFFF000") != std::string::npos);
    assert(hex_engine_decompile_arm64(words, 3u, UINT64_MAX - 4ULL, nullptr, 0u, 0u) ==
           HEX_ERR_UNSUPPORTED);
  }
  std::printf("test_arm64_global_thunk_emit_native (unified IR): ALL PASS\n");
  return 0;
}
