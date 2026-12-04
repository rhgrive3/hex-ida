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
  // 1. ObjC getter returning constant 42: `-[Foo count]`
  {
    const uint32_t w[8] = {
        0xD10043FFu, 0xAA0003E8u, 0xB9000FE8u, 0xAA0103E8u,
        0xB9000BE8u, 0x52800540u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 8u, 0x1000ULL, "-[Foo count]");
    assert(c.find("42") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. ObjC method returning constant 7: `-[Bar value]`
  {
    const uint32_t w[8] = {
        0xD10043FFu, 0xAA0003E8u, 0xB9000FE8u, 0xAA0103E8u,
        0xB9000BE8u, 0x528000E0u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 8u, 0x2000ULL, "-[Bar value]");
    assert(c.find("7") != std::string::npos);
  }
  // 3. PACIBSP prologue ObjC method
  {
    const uint32_t w[9] = {
        0xD503237Fu,  // pacibsp
        0xD10043FFu, 0xAA0003E8u, 0xB9000FE8u, 0xAA0103E8u,
        0xB9000BE8u, 0x52800540u, 0x910043FFu, 0xD65F03C0u};
    // The body may look ordinary, but returning complete C after erasing
    // the signed LR write is not sound. Ordinary getters above still pass.
    constexpr char name[] = "+[Baz sharedCount]";
    assert(hex_engine_decompile_arm64(w, 9u, 0x3000ULL, name, sizeof(name) - 1u,
                                      HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
  }
  std::printf("test_arm64_objc_emit_native (unified IR): ALL PASS\n");
  return 0;
}
