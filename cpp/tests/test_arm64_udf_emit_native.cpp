#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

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
  // 1. copy_word: sub x0, x0, #1; ret; followed by 20 trailing UDF #0 words
  {
    std::vector<uint32_t> words(22u, 0x00000000u);
    words[0] = 0xD1000400u;
    words[1] = 0xD65F03C0u;
    const std::string c = decompile_ir(words.data(), static_cast<uint32_t>(words.size()), 0x1038ULL, "copy_word");
    assert(c.find("copy_word(") != std::string::npos);
    assert(c.find("- 1") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. add x0, x0, #0x1000; ret; 3 non-zero UDFs
  {
    const uint32_t words[5] = {0x91400400u, 0xD65F03C0u, 0x00000001u, 0x0000BEEFu, 0x0000FFFFu};
    const std::string c = decompile_ir(words, 5u, 0x2000ULL, "_bump_page");
    assert(c.find("bump_page(") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 3. Invalid args & unallocated sh[1]
  {
    assert(hex_engine_init() == HEX_OK);
    const uint32_t bad_sh[3] = {0xD1800400u, 0xD65F03C0u, 0x00000000u};
    assert(hex_engine_decompile_arm64(nullptr, 3u, 0x1000ULL, "f", 1u, 0u) == HEX_ERR_INVALID_ARG);
    assert(hex_engine_decompile_arm64(bad_sh, 3u, 0x1000ULL, "f", 1u, 0u) == HEX_ERR_UNSUPPORTED);
  }
  std::printf("test_arm64_udf_emit_native (unified IR): ALL PASS\n");
  return 0;
}
