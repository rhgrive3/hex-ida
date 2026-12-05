// Regression tests for ARM64 IR C output semantics found by real-binary
// re-execution (decompiled C compiled and run against the original under
// emulation). Each case pins either exact C that keeps the machine
// semantics, or a fail-closed rejection where C has no faithful form.
#include <cstdlib>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

namespace {

struct Out {
  HexStatus status;
  bool ir_ok;
  bool published;
  std::string text;
};

Out run(const uint32_t* words, uint32_t count, const char* name) {
  if (hex_engine_init() != HEX_OK) std::abort();
  hex_engine_scratch_reset();
  const HexStatus st = hex_engine_decompile_arm64(words, count, 0x1000ULL, name,
                                                  static_cast<uint32_t>(std::strlen(name)), 1u);
  Out o{};
  o.status = st;
  o.ir_ok = st == HEX_OK && hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE;
  o.published = hex_engine_decompile_get_text_ptr() != nullptr || hex_engine_decompile_get_text_len() != 0u;
  if (hex_engine_decompile_get_text_ptr() != nullptr && hex_engine_decompile_get_text_len() != 0u) {
    o.text.assign(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  }
  return o;
}

void expect_has(const Out& o, const char* what, const char* name) {
  if (!o.ir_ok || o.text.find(what) == std::string::npos) {
    std::fprintf(stderr, "%s: missing '%s' (ir_ok=%d)\n%s\n", name, what, o.ir_ok ? 1 : 0, o.text.c_str());
    std::abort();
  }
}

void expect_not(const Out& o, const char* what, const char* name) {
  if (o.text.find(what) != std::string::npos) {
    std::fprintf(stderr, "%s: unexpected '%s'\n%s\n", name, what, o.text.c_str());
    std::abort();
  }
}

void expect_rejected(const Out& o, const char* name) {
  if (o.status != HEX_ERR_UNSUPPORTED || o.published) {
    std::fprintf(stderr, "%s: expected unsupported with no published text, got status=%d published=%d\n%s\n", name, static_cast<int>(o.status), o.published ? 1 : 0, o.text.c_str());
    std::abort();
  }
}

}  // namespace

int main() {
  // ldp q0, q1, [x1]; stp q0, q1, [x0]; ret -- 32 bytes copied, not 2 x 8.
  {
    const uint32_t w[] = {0xad400420u, 0xad000400u, 0xd65f03c0u};
    const Out o = run(w, 3u, "q_copy");
    expect_has(o, "*(unsigned __int128*)a1 = ", "q_copy");
    expect_has(o, "*(unsigned __int128*)a2", "q_copy");
    expect_not(o, "double", "q_copy");
  }
  // movi v0.2d, #0; stp q0, q0, [x0]; ret -- MOVI is a constant, 16-byte stores.
  {
    const uint32_t w[] = {0x6f00e400u, 0xad000000u, 0xd65f03c0u};
    const Out o = run(w, 3u, "q_zero");
    expect_has(o, "(unsigned __int128)0x0", "q_zero");
    expect_not(o, "__hex_neon_op", "q_zero");
  }
  // ldr q0, [x1]; str q0, [x0]; fmov x0, d0; ret -- a Q value that is also
  // read as a scalar has no single C type here: reject.
  {
    const uint32_t w[] = {0x3dc00020u, 0x3d800000u, 0x9e660000u, 0xd65f03c0u};
    expect_rejected(run(w, 4u, "q_mixed"), "q_mixed");
  }
  // ldr q0, [x1]; add v0.4s, v0.4s, v0.4s; str q0, [x0]; ret -- vector op.
  {
    const uint32_t w[] = {0x3dc00020u, 0x4ea08400u, 0x3d800000u, 0xd65f03c0u};
    expect_rejected(run(w, 4u, "neon_add"), "neon_add");
  }
  // mov x2,#3; mov x3,#4; mov x4,#5; bl f -- registers written before the
  // call are arguments: the old x0..x2 guess dropped 4 and 5.
  {
    const uint32_t w[] = {0xa9bf7bfdu, 0xd2800062u, 0xd2800083u, 0xd28000a4u,
                          0x94000040u, 0xa8c17bfdu, 0xd65f03c0u};
    expect_has(run(w, 7u, "args5"), "(a1, a2, 3, 4, 5)", "args5");
  }
  // add w9, w2, w2, lsl #1; add x0, x0, x9; ret -- the W result wraps at 32
  // bits even when x2 is typed as a 64-bit parameter.
  {
    const uint32_t w[] = {0x0b020449u, 0x8b090000u, 0xd65f03c0u};
    expect_has(run(w, 3u, "w_on_x"), "(uint32_t)(a3 * 3)", "w_on_x");
  }
  // d1 = 0.1 (0x3fb999999999999a): a rounded decimal would change it.
  {
    const uint32_t w[] = {0xd2933348u, 0xf2b33328u, 0xf2d33328u, 0xf2e7f728u,
                          0x9e670101u, 0x1e610800u, 0xd65f03c0u};
    expect_has(run(w, 7u, "fp_const"), "0x1.999999999999ap-4", "fp_const");
  }
  // fmov s0, s1; ucvtf d0, d0; ret -- d0 holds the float's bits zero-extended,
  // converted as an integer, not the float's value.
  {
    const uint32_t w[] = {0x1e204020u, 0x7e61d800u, 0xd65f03c0u};
    const Out o = run(w, 3u, "s_to_d");
    expect_has(o, "(uint64_t)((union { float from; uint32_t to; })", "s_to_d");
  }
  // adr x9, .+8; ldrb w10, [x9, x0]; add x9, x9, x10, lsl #2; br x9 -- a
  // jump into this function's own code is not a call: reject.
  {
    const uint32_t w[] = {0x10000049u, 0x3860692au, 0x8b0a0929u, 0xd61f0120u};
    const Out o = run(w, 4u, "jt");
    expect_rejected(o, "jt");
  }
  // A self call after other calls: x1/x2 hold clobbered values there, but
  // the function's own prototype has three parameters (passed to g).
  {
    const uint32_t w[] = {0xa9be7bfdu, 0xa9014ff4u, 0xaa0003f3u, 0x94000100u, 0xaa1303e0u,
                          0x94000100u, 0xb4000040u, 0x97fffff9u, 0xa9414ff4u, 0xa8c27bfdu,
                          0xd65f03c0u};
    const Out o = run(w, 11u, "selfrec");
    expect_has(o, "selfrec(uint64_t a1, uint64_t a2, uint64_t a3)", "selfrec");
    expect_has(o, "selfrec(v", "selfrec");
    expect_has(o, ", 0, 0)", "selfrec");
  }
  std::puts("test_ir_c_semantics_native: PASS");
  return 0;
}
