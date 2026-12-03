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
  // Frame with branch + conditional BL + epilogue
  {
    const uint32_t words[10] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        0x910003FDu,  // mov x29, sp
        0xB4000080u,  // cbz x0, +16
        0x94000010u,  // bl +0x40
        0x91000400u,  // add x0, x0, #1
        0x14000002u,  // b +8
        0xD2800000u,  // movz x0, #0
        0xA8C17BFDu,  // ldp x29, x30, [sp], #16
        0xD65F03C0u,  // ret
        0xD503201Fu,  // nop
    };
    const std::string c = decompile_ir(words, 9u, 0x100000400ULL, "frame_branch_bl");
    assert(c.find("if") != std::string::npos);
    assert(c.find("sub_") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // Single ret edge case
  {
    const uint32_t dummy[1] = {0xD65F03C0u};
    const std::string c = decompile_ir(dummy, 1u, 0x1000ULL, "single_ret");
    assert(c.find("single_ret(") != std::string::npos);
  }
  std::printf("test_arm64_frame_branch_bl_emit_native (unified IR): ALL PASS\n");
  return 0;
}
