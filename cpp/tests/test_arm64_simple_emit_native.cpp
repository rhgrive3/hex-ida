#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

namespace {

std::string decompile_ir(const uint32_t* words, uint32_t count, uint64_t base,
                         const char* name, uint32_t flags = HEX_EMIT_FLAG_NONE) {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t nlen = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
  const HexStatus st = hex_engine_decompile_arm64(words, count, base, name, nlen, flags);
  assert(st == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  const char* txt = hex_engine_decompile_get_text_ptr();
  const uint32_t len = hex_engine_decompile_get_text_len();
  assert(txt != nullptr && len > 0u);
  const std::string first(txt, len);

  int p = 0, b = 0;
  for (char c : first) {
    if (c == '(') ++p; else if (c == ')') { --p; assert(p >= 0); }
    if (c == '{') ++b; else if (c == '}') { --b; assert(b >= 0); }
  }
  assert(p == 0 && b == 0);

  // Determinism check
  assert(hex_engine_decompile_arm64(words, count, base, name, nlen, flags) == HEX_OK);
  const std::string second(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  assert(first == second);
  return first;
}

}  // namespace

int main() {
  // 1. Bare ret
  {
    const uint32_t w[] = {0xD65F03C0u};
    const std::string c = decompile_ir(w, 1u, 0x1000ULL, "bare_ret");
    assert(c.find("bare_ret(") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. mov w0, wzr; ret -> return 0
  {
    const uint32_t w[] = {0x2A1F03E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "ret_zero");
    assert(c.find("return 0;") != std::string::npos);
  }
  // 3. movn w0, #0; add w0, w0, #1; ret -> constant fold 0
  {
    const uint32_t w[] = {0x12800000u, 0x11000400u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 3u, 0x1000ULL, "fold_zero");
    assert(c.find("return") != std::string::npos);
  }
  // 4. Frame + return 0
  {
    const uint32_t w[] = {0xA9BF7BFDu, 0x910003FDu, 0x2A1F03E0u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 5u, 0x1000ULL, "frame_zero");
    assert(c.find("return 0;") != std::string::npos);
  }
  // 5. movz w0, #42; ret
  {
    const uint32_t w[] = {0x52800540u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "ret_42");
    assert(c.find("return 42;") != std::string::npos);
  }
  // 6. movn w0, #0; ret -> -1 / 0xffffffff
  {
    const uint32_t w[] = {0x12800000u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "ret_neg1");
    assert(c.find("return") != std::string::npos);
  }
  // 7. orr w0, wzr, #1; ret
  {
    const uint32_t w[] = {0x320003E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "ret_orr_imm");
    assert(c.find("return 1;") != std::string::npos);
  }
  // 8. fmov s0, s0; ret
  {
    const uint32_t w[] = {0x1E204000u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "fmov_s0");
    assert(c.find("return") != std::string::npos);
  }
  // 9. mneg w0, w0, w1; ret
  {
    const uint32_t w[] = {0x1B01FC00u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "mneg_fn");
    assert(c.find("*") != std::string::npos);
  }
  // 10. mul x0, x0, x1; ret
  {
    const uint32_t w[] = {0x9B017C00u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "mul64_fn");
    assert(c.find("*") != std::string::npos);
  }
  // 11. Bitwise/arith/csel vectors
  {
    const uint32_t w_csel[] = {0x6B01001Fu, 0x1A81B000u, 0xD65F03C0u};  // cmp w0, w1; csel w0, w0, w1, lt; ret
    const std::string c = decompile_ir(w_csel, 3u, 0x1000ULL, "min_i32");
    assert(c.find("?") != std::string::npos || c.find("if") != std::string::npos);
  }
  std::printf("test_arm64_simple_emit_native (unified IR): ALL PASS\n");
  return 0;
}
