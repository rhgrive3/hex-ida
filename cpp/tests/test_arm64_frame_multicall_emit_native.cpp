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
  // Multi-call frame function (main-like sequence with multiple BLs + stack locals)
  {
    const uint32_t words[] = {
        0xA9BC7BFDu,  // stp x29, x30, [sp, #-64]!
        0x910003FDu,  // mov x29, sp
        0x52800060u,  // movz w0, #3
        0x52800081u,  // movz w1, #4
        0x97FFFFD4u,  // bl -0xb0
        0xB9001FE0u,  // str w0, [sp, #28]
        0x528000A0u,  // movz w0, #5
        0x94000010u,  // bl +0x40
        0xB9401FE1u,  // ldr w1, [sp, #28]
        0x0B010000u,  // add w0, w0, w1
        0xA8C47BFDu,  // ldp x29, x30, [sp], #64
        0xD65F03C0u,  // ret
    };
    const std::string c = decompile_ir(words, 12u, 0x100000500ULL, "multi_call_main");
    assert(c.find("multi_call_main(") != std::string::npos);
    assert(c.find("sub_") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  std::printf("test_arm64_frame_multicall_emit_native (unified IR): ALL PASS\n");
  return 0;
}
