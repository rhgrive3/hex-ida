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
  // 1. Direct BL call with args and post-add
  {
    const uint32_t direct_call[8] = {
        0xA9BF7BFDu, 0x910003FDu, 0xAA0103E0u, 0xAA0203E1u,
        0x94000004u, 0x91000400u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(direct_call, 8u, 0x1000ULL, "direct_call");
    assert(c.find("sub_") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Greet (adrp + add + bl)
  {
    const uint32_t greet[7] = {
        0xA9BF7BFDu, 0x910003FDu, 0x90000000u, 0x91152000u,
        0x9400002Eu, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(greet, 7u, 0x100000400ULL, "greet");
    assert(c.find("sub_") != std::string::npos);
  }
  // 3. Zero-arg BL + add #1
  {
    const uint32_t zero_arg_bl[6] = {
        0xA9BF7BFDu, 0x910003FDu, 0x94000004u, 0x91000400u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(zero_arg_bl, 6u, 0x2000ULL, "zero_arg_bl");
    assert(c.find("sub_") != std::string::npos);
    assert(c.find("+ 1") != std::string::npos);
  }
  // 4. Virtual indirect call via vtable
  {
    const uint32_t virtual_call[8] = {
        0xA9BF7BFDu, 0x910003FDu, 0xF9400008u, 0x528000E1u,
        0xF9400108u, 0xD63F0100u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(virtual_call, 8u, 0x4000ULL, "virtual_call");
    assert(c.find("virtual_call(") != std::string::npos);
  }
  // 5. Pure vcall
  {
    const uint32_t pure_vcall[7] = {
        0xA9BF7BFDu, 0x910003FDu, 0xF9400008u, 0xF9400108u,
        0xD63F0100u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(pure_vcall, 7u, 0x4100ULL, "pure_vcall");
    assert(c.find("pure_vcall(") != std::string::npos);
  }
  std::printf("test_arm64_call_emit_native (unified IR): ALL PASS\n");
  return 0;
}
