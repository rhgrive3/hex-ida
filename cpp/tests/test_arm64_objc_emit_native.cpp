#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"
#include "decompiler/user_context.hpp"
#include "decompiler/known_call_sigs_table.hpp"

extern "C" uint32_t hex_engine_decompile_get_loss_flags(void);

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
  // The linker stub loads the selector into x1, so the three method
  // arguments are the distinct values in x2-x4. An arbitrary x1 is not
  // an argument and cannot displace the x4 value.
  constexpr char stub[] = "_objc_msgSend$versionMajor:minor:micro:";
  constexpr uint64_t base = 0x4000ULL;
  constexpr uint64_t stub_addr = 0x4100ULL;
  {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u, 0xD2800124u,
      0x9400003Bu, 0xD65F03C0u,
    };  // mov x0,#1; mov x1,#99; mov x2,#7; mov x3,#8; mov x4,#9; bl stub; ret
    const std::string c = decompile_ir(w, sizeof(w) / sizeof(w[0]), base, "version_call");
    assert(c.find("[1 versionMajor:7 minor:8 micro:9]") != std::string::npos);
    assert(c.find("versionMajor:99") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
  // Matching inferred shapes can preserve diagnostic inputs but do not prove
  // the method's ABI. The same explicit prototype remains a positive control.
  {
    constexpr uint8_t gp = hex_known_sigs::PK_UINT64;
    constexpr uint8_t arg_kinds[] = {gp, gp, gp, gp, gp};
    constexpr uint32_t kCallerInferred = 2u;
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u, 0xD2800124u,
      0x9400003Bu, 0xD65F03C0u,
    };
    for (const uint32_t flags : {kCallerInferred, 0u}) {
      hex_engine_user_ctx_reset();
      assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
      assert(hex_engine_user_ctx_add_call_proto(stub_addr, sizeof(arg_kinds),
                                                hex_known_sigs::RET_UINT64, flags,
                                                arg_kinds, sizeof(arg_kinds)) == HEX_OK);
      const std::string c = decompile_ir(w, sizeof(w) / sizeof(w[0]), base, "version_call");
      assert(c.find("[1 versionMajor:7 minor:8 micro:9]") != std::string::npos);
      const uint32_t loss = hex_engine_decompile_get_loss_flags();
      assert(loss == (flags ? HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS : 0u));
    }
  }
  // x4 cannot be recovered from this call: never publish a pseudo-expression
  // that substitutes a guessed zero and claims complete output.
  {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u,
      0xD503201Fu, 0x9400003Bu, 0xD65F03C0u,
    };
    assert(hex_engine_decompile_arm64(w, sizeof(w) / sizeof(w[0]), base, nullptr, 0u,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
  }
  {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u,
      0x1E2E1000u, 0x9400003Bu, 0xD65F03C0u,
    };  // v0 has an FP candidate; x4 still has no method argument binding.
    assert(hex_engine_decompile_arm64(w, sizeof(w) / sizeof(w[0]), base, nullptr, 0u,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
  }
  hex_engine_user_ctx_reset();
  std::printf("test_arm64_objc_emit_native (unified IR): ALL PASS\n");
  return 0;
}
