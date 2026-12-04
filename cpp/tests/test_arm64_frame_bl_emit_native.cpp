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
  // 1. Frame + adrp/add + bl + epilogue (7 words)
  {
    const uint32_t w[7] = {
        0xA9BF7BFDu, 0x910003FDu, 0x90000000u, 0x91152000u,
        0x9400002Eu, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 7u, 0x100000400ULL, "frame_bl_adrp");
    assert(c.find("sub_") != std::string::npos);
  }
  // 2. Frame + reg-arg shuffling + bl + post-add (8 words)
  {
    const uint32_t w[8] = {
        0xA9BF7BFDu, 0x910003FDu, 0xAA0103E0u, 0xAA0203E1u,
        0x94000004u, 0x91000400u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 8u, 0x1000ULL, "frame_bl_args");
    assert(c.find("sub_") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 3. Frame + negative BL offset + add #7 (8 words)
  {
    const uint32_t w[8] = {
        0xA9BD7BFDu, 0x910003FDu, 0xAA0103E0u, 0xAA0203E1u,
        0x97FFFFFCu, 0x91001C00u, 0xA8C37BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 8u, 0x4000ULL, "frame_bl_neg");
    // 0x97FFFFFC at 0x4010 branches to 0x4000 (self-recursion -> frame_bl_neg).
    const size_t body = c.find('{');
    assert(body != std::string::npos);
    assert(c.find("frame_bl_neg(", body + 1u) != std::string::npos);
    assert(c.find("sub_4000(", body + 1u) == std::string::npos);
    assert(c.find("7") != std::string::npos);
  }
  // 4. Frame + stack spill/reload + bl (11 words)
  {
    const uint32_t w[11] = {
        0xA9BE7BFDu, 0x910003FDu, 0xD283FE09u, 0x91004129u,
        0xF9000BE9u, 0xF9400BE0u, 0x94000010u, 0xF9400BE1u,
        0x8B010000u, 0xA8C27BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 11u, 0x8000ULL, "frame_bl_stack");
    assert(c.find("sub_") != std::string::npos);
  }
  std::printf("test_arm64_frame_bl_emit_native (unified IR): ALL PASS\n");
  return 0;
}
