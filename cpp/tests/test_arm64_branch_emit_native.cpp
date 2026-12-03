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
  // 1. If-else diamond: cmp x0, #0; b.eq else; add x0, x0, #1; b end; sub x0, x0, #1; ret
  {
    const uint32_t good_if[6] = {
        0xF100001Fu, 0x54000060u, 0x91000400u, 0x14000002u, 0xD1000400u, 0xD65F03C0u};
    const std::string c = decompile_ir(good_if, 6u, 0x100CULL, "branch_diamond");
    assert(c.find("if") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Compare two regs if-else: cmp w0, w1; b.lt else; sub w0, w0, #5; b end; add w0, w1, #7; ret
  {
    const uint32_t w[6] = {
        0x6B01001Fu, 0x5400006Bu, 0x51001400u, 0x14000002u, 0x11001C20u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 6u, 0x2000ULL, "cmp_if_else");
    assert(c.find("if") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 3. Sum loop 1..n: mov w2,#0; mov w1,#1; cmp w1,w0; b.gt exit; add w2,w2,w1; add w1,w1,#1; b cmp; mov w0,w2; ret
  {
    const uint32_t sum_loop[9] = {
        0x52800002u, 0x52800021u, 0x6B00003Fu, 0x5400008Cu,
        0x0B010042u, 0x11000421u, 0x17FFFFFCu, 0x2A0203E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(sum_loop, 9u, 0x100000450ULL, "sum_1_to_n");
    assert(c.find("while") != std::string::npos || c.find("for") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 4. Zero-arg loop (cmp w1, #10)
  {
    const uint32_t zero_arg_loop[9] = {
        0x52800002u, 0x52800021u, 0x7100283Fu, 0x5400008Cu,
        0x0B010042u, 0x11000421u, 0x17FFFFFCu, 0x2A0203E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(zero_arg_loop, 9u, 0x3000ULL, "sum_1_to_10");
    assert(c.find("while") != std::string::npos || c.find("for") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  std::printf("test_arm64_branch_emit_native (unified IR): ALL PASS\n");
  return 0;
}
