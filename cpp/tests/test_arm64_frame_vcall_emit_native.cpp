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
  // 1. 8-word virtual call via vtable
  {
    const uint32_t valid8[8] = {
        0xA9BF7BFDu, 0x910003FDu, 0xF9400008u, 0x528000E1u,
        0xF9400108u, 0xD63F0100u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(valid8, 8u, 0x4000ULL, "vcall_8");
    assert(c.find("vcall_8(") != std::string::npos);
  }
  // 2. 10-word virtual call with argument forwarding
  {
    const uint32_t valid10[10] = {
        0xA9BF7BFDu, 0x910003FDu, 0xF9400029u, 0xAA0103E8u,
        0xB9400C01u, 0xAA0803E0u, 0xF9400129u, 0xD63F0120u,
        0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(valid10, 10u, 0x5000ULL, "vcall_10");
    assert(c.find("vcall_10(") != std::string::npos);
  }
  // 3. 8-word frame vcall with alternate register (x10)
  {
    const uint32_t words[8] = {
        0xA9BE7BFDu, 0x910003FDu, 0xF940000Au, 0x52800142u,
        0xF940014Au, 0xD63F0140u, 0xA8C27BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(words, 8u, 0x6000ULL, "vcall_x10");
    assert(c.find("vcall_x10(") != std::string::npos);
  }
  std::printf("test_arm64_frame_vcall_emit_native (unified IR): ALL PASS\n");
  return 0;
}
