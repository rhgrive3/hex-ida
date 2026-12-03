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
  // 1. Load 32-bit from pointer: ldr w0, [x0]; ret
  {
    const uint32_t w[] = {0xB9400000u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "load_u32");
    assert(c.find("*") != std::string::npos || c.find("[") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Alias load/store sequence: ldr w8, [x0]; str w1, [x2]; mov w0, w8; ret
  {
    const uint32_t w[] = {0xB9400008u, 0xB9000041u, 0x2A0803E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 4u, 0x1000ULL, "alias_seq");
    assert(c.find("return") != std::string::npos);
  }
  // 3. Copy ptr + load + add + store: mov x2, x0; ldr w0, [x0]; add w1, w0, w1; str w1, [x2]; ret
  {
    const uint32_t w[] = {0xAA0003E2u, 0xB9400000u, 0x0B010001u, 0xB9000041u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 5u, 0x1000ULL, "xadd_seq");
    assert(c.find("+") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 4. Compound load + add imm + store
  {
    const uint32_t w[] = {0xB9400003u, 0x11000460u, 0xB9000041u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 4u, 0x1000ULL, "compound_seq");
    assert(c.find("+ 1") != std::string::npos);
  }
  // 5. Stack frame spill/reload
  {
    const uint32_t w[] = {0xD10043FFu, 0xF90003E0u, 0xF94003E0u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 5u, 0x1000ULL, "stack_roundtrip");
    assert(c.find("return") != std::string::npos);
  }
  // 6. Unallocated sh[1] addg/subg encodings must fail cleanly (not crash)
  {
    assert(hex_engine_init() == HEX_OK);
    const uint32_t addg_seq[] = {0x11800400u};
    const uint32_t subg_seq[] = {0x51800400u};
    assert(hex_engine_decompile_arm64(addg_seq, 1u, 0x1000ULL, "bad1", 4u, 0u) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_arm64(subg_seq, 1u, 0x1000ULL, "bad2", 4u, 0u) == HEX_ERR_UNSUPPORTED);
  }
  std::printf("test_arm64_memory_emit_native (unified IR): ALL PASS\n");
  return 0;
}
