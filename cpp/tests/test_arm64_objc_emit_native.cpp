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

// PR #10016: a caller writes only register zero. The callee consumes
// the next incoming register too, which a scan of caller writes misses.
void test_leaf_call_evidence() {
  using namespace hex_known_sigs;
  constexpr uint64_t target = 0x4100;
  constexpr uint32_t ret = 0xd65f03c0u;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  auto bind = [&](uint32_t first) {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
    const uint32_t body[] = {first, ret, 0x94000042u};  // next function is out of scope
    return hex_engine_user_ctx_infer_arm64_leaf(target, body, 3u);
  };
  const uint32_t gp[] = {0xd2800020u, 0x9400003fu, ret};  // mov x0,#1; bl; ret
  // REG-10194-GETTER: a global load is independent of the caller's arguments.
  hex_engine_user_ctx_reset();
  const uint32_t getter[] = {0x90009648u, 0xf9415d00u, ret};
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, getter, 3u) == HEX_OK);
  assert(ctx.lookup_call_proto(target)->arg_count == 0u);
  assert(ctx.lookup_call_proto(target)->leaf_evidence);
  assert(hex_engine_user_ctx_add_name(target, "readGlobal", 10u) == HEX_OK);
  const uint32_t caller[] = {0xa9bf7bfdu, 0x910003fdu, 0x9400003eu,
                             0xf9400008u, 0xf9400d01u, 0xa8c17bfdu, 0xd61f0020u};
  const auto output = decompile_ir(caller, 7, 0x4000, "-[App background:]");
  assert(output.find("readGlobal()") != std::string::npos);
  hex_engine_user_ctx_reset();
  for (uint32_t load : {0xf9415c00u, 0xf9415d01u, 0xf9015d00u, 0xb9415d00u}) {
    const uint32_t other[] = {getter[0], load, ret};
    assert(hex_engine_user_ctx_infer_arm64_leaf(target, other, 3u) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  assert(bind(0x8b010000u) == HEX_OK);  // add x0,x0,x1
  assert(decompile_ir(gp, 3, 0x4000, "parent").find("combine(1, a2)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() == HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  // Review 4927999935: the same add can update only the first field
  // of a pair. The parent consumes the untouched second field after BL.
  for (uint32_t add : {0x8b010000u, 0x1e212800u, 0x1e612800u}) {
    assert(bind(add) == HEX_OK);
    const uint32_t use[] = {0xa9bf7bfdu, 0x9400003fu, add, 0xa8c17bfdu, ret};
    for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_NONE), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C)}) {
      assert(hex_engine_decompile_arm64(use, 5, 0x4000, "parent", 6, flags) == HEX_OK);
      const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
      assert(c.find(add == 0x8b010000u ? " + a2;" : " + fa2;") != std::string::npos);
      assert(hex_engine_decompile_get_loss_flags() == HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    }
    // Even matching user-supplied kinds and flag bits do not prove
    // that the implementation of another target preserves X1/D1/S1.
    const auto pe = *ctx.lookup_call_proto(target);
    assert(hex_engine_user_ctx_add_call_proto(target, pe.arg_count, pe.ret_kind, 0,
                                              pe.arg_kinds, pe.arg_count) == HEX_OK);
    assert(!ctx.lookup_call_proto(target)->leaf_evidence);
    assert(hex_engine_decompile_arm64(use, 5, 0x4000, "parent", 6,
                                     HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
  }
  assert(bind(0xf9400000u) == HEX_OK);  // ldr x0,[x0] reads the address
  assert(ctx.lookup_call_proto(target)->arg_count == 1u);
  for (bool single : {true, false}) {
    const uint32_t add = single ? 0x1e212800u : 0x1e612800u;
    const uint32_t fp[] = {single ? 0x1e2e1000u : 0x1e6e1000u, 0x9400003fu, ret};
    assert(bind(add) == HEX_OK);  // fadd s0,s0,s1 or fadd d0,d0,d1
    for (bool declared : {false, true}) {
      if (declared) {
        const uint8_t kind = single ? PK_FLOAT : PK_DOUBLE;
        const uint8_t kinds[] = {kind, kind};
        assert(hex_engine_user_ctx_add_call_proto(target, 2, single ? RET_FLOAT : RET_DOUBLE,
                                                  0, kinds, 2) == HEX_OK);
        const uint32_t other[] = {0x91000400u, ret};
        assert(hex_engine_user_ctx_infer_arm64_leaf(target, other, 2) == HEX_ERR_UNSUPPORTED);
      }
      const auto text = decompile_ir(fp, 3, 0x4000, "parent");
      assert(text.find(single ? "float parent(" : "double parent(") != std::string::npos);
      assert(text.find(single ? "combine(1.0f, " : "combine(1.0, ") != std::string::npos);
      assert(text.find(single ? "(uint32_t)fa2" : "(uint64_t)fa2") != std::string::npos);
      assert(hex_engine_decompile_get_loss_flags() == (declared ? 0u : HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
    }
  }
  for (uint32_t invalid : {0x8b020000u,  // X2 with a hole at X1
                           0xf94003e0u,  // incoming stack
                           0x8b130000u,  // saved X19
                           0x8b080000u,  // indirect result X8
                           0x94000042u,  // nested call
                           0xf8408420u,  // ldr x0,[x1],#8
                           0x8b010009u}) {  // no result written
    assert(bind(invalid) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  assert(bind(0x5a9f3000u) == HEX_ERR_UNSUPPORTED);  // CSINV uses incoming flags
  const uint32_t predicated[] = {0x11006408u, 0x7100791fu, 0x5a9f3000u, ret};
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, predicated, 4) == HEX_OK);
  assert(ctx.lookup_call_proto(target)->arg_count == 1u);
  hex_engine_user_ctx_reset();
  const uint32_t partial[] = {0x8b010000u};
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, partial, 1) == HEX_ERR_UNSUPPORTED);
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, partial, 65) == HEX_ERR_INVALID_ARG);
  assert(!ctx.lookup_call_proto(target));
  hex_engine_user_ctx_reset();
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
                                      HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
    // Display shows the signing by name (REG-DISPLAY-UNMODELED-NAMED).
    const std::string c = decompile_ir(w, 9u, 0x3000ULL, name);
    assert(c.find("__hex_pacibsp(") != std::string::npos && c.find("return 42;") != std::string::npos);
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
  // #10201: the bridge sees just the X0 prefix when a stub supplies X1.
  // A declared one-argument prototype is still incompatible with foo:.
  {
    constexpr char imported[] = "imp___stubs___objc_msgSend$foo:";
    constexpr uint8_t gp = hex_known_sigs::PK_UINT64;
    constexpr uint32_t kCallerInferred = 2u;
    const uint32_t w[] = {0xd2800020u, 0xd2800062u, 0x9400003eu, 0xd65f03c0u};
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, imported, sizeof(imported) - 1u) == HEX_OK);
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 1, hex_known_sigs::RET_UINT64,
                                              kCallerInferred, &gp, 1) == HEX_OK);
    const std::string c = decompile_ir(w, 4, base, "caller");
    assert(c.find("[1 foo:3]") != std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 1, hex_known_sigs::RET_UINT64,
                                              0, &gp, 1) == HEX_OK);
    assert(hex_engine_decompile_arm64(w, 4, base, "caller", 6,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);

    const uint32_t tail[] = {0xd2800062u, 0x1400003fu};  // mov x2,#3; b stub
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 0, hex_known_sigs::RET_UINT64,
                                              kCallerInferred, nullptr, 0) == HEX_OK);
    assert(decompile_ir(tail, 2, base, "forward").find("[a1 foo:3]") != std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 0, hex_known_sigs::RET_UINT64,
                                              0, nullptr, 0) == HEX_OK);
    assert(hex_engine_decompile_arm64(tail, 2, base, "forward", 7,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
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
  test_leaf_call_evidence();
  std::printf("test_arm64_objc_emit_native (unified IR): ALL PASS\n");
  return 0;
}
