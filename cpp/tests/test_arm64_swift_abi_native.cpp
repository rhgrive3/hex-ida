#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"
#include "decompiler/passes/arm64_general_emit.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

namespace {

alignas(16) uint8_t g_emit_buf[1024u * 1024u];
alignas(16) uint8_t g_scratch_buf[2u * 1024u * 1024u];

bool contains(const char* hay, uint32_t hay_len, const char* needle) {
  if (!hay || !needle) return false;
  const size_t nlen = std::strlen(needle);
  if (nlen == 0u) return true;
  if (hay_len < nlen) return false;
  for (size_t i = 0u; i + nlen <= hay_len; ++i) {
    if (std::memcmp(hay + i, needle, nlen) == 0) return true;
  }
  return false;
}

void assert_parens_balanced(const char* txt, uint32_t len) {
  int depth = 0;
  for (uint32_t i = 0u; i < len; ++i) {
    if (txt[i] == '(') {
      ++depth;
    } else if (txt[i] == ')') {
      --depth;
      assert(depth >= 0);
    }
  }
  assert(depth == 0);
}

void test_ir_pipeline_swift_registers_and_mangled_names() {
  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(g_emit_buf, sizeof(g_emit_buf));
  scratch_arena.init_fixed(g_scratch_buf, sizeof(g_scratch_buf));
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(&scratch_arena);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  // 1. x20 -> swift_self with HEX_EMIT_FLAG_SWIFT_ABI and Swift mangled prefixes ($s, _$s, _T0).
  const uint32_t mov_x0_x20_ret[] = {
      0xAA1403E0u,  // mov x0, x20
      0xD65F03C0u,  // ret
  };
  {
    const char* name = "swift_get_self";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               mov_x0_x20_ret, 2u, 0x100004000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_SWIFT_ABI, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert(txt != nullptr && len > 0u && lm != nullptr && lm_cnt > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "swift_get_self(uint64_t swift_self)"));
    assert(contains(txt, len, "return swift_self;"));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  const char* swift_mangled_names[] = {
      "$s4Main3FooC3barSiyF",
      "_$s4Main3FooC3barSiyF",
      "_T04Main3FooC3barSiyF",
  };
  for (const char* mname : swift_mangled_names) {
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               mov_x0_x20_ret, 2u, 0x100004010ULL, mname,
               static_cast<uint32_t>(std::strlen(mname)),
               HEX_EMIT_FLAG_NONE, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t swift_self)"));
    assert(contains(txt, len, "return swift_self;"));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  // 2. x21 -> swift_error (flag + mangled name).
  const uint32_t mov_x0_x21_ret[] = {
      0xAA1503E0u,  // mov x0, x21
      0xD65F03C0u,  // ret
  };
  {
    const char* name = "swift_get_error";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               mov_x0_x21_ret, 2u, 0x100004020ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_SWIFT_ABI, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "swift_get_error(uint64_t swift_error)"));
    assert(contains(txt, len, "return swift_error;"));
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_async"));
  }
  {
    const char* name = "_$s4Main9throwFuncSiyKF";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               mov_x0_x21_ret, 2u, 0x100004030ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t swift_error)"));
    assert(contains(txt, len, "return swift_error;"));
  }

  // 3. x22 -> swift_async (flag + mangled name).
  const uint32_t mov_x0_x22_ret[] = {
      0xAA1603E0u,  // mov x0, x22
      0xD65F03C0u,  // ret
  };
  {
    const char* name = "swift_get_async";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               mov_x0_x22_ret, 2u, 0x100004040ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_SWIFT_ABI, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "swift_get_async(uint64_t swift_async)"));
    assert(contains(txt, len, "return swift_async;"));
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
  }
  {
    const char* name = "$s4Main9asyncFuncSiyYaF";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               mov_x0_x22_ret, 2u, 0x100004050ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t swift_async)"));
    assert(contains(txt, len, "return swift_async;"));
  }

  // 4. Combined a1 + swift_self + swift_async.
  const uint32_t combined_words[] = {
      0x8B140000u,  // add x0, x0, x20
      0x8B160000u,  // add x0, x0, x22
      0xD65F03C0u,  // ret
  };
  {
    const char* name = "$s4Main8combinedyS2iYaF";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               combined_words, 3u, 0x100004060ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_SWIFT_ABI, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t a1, uint64_t swift_self, uint64_t swift_async)"));
    assert(contains(txt, len, "a1"));
    assert(contains(txt, len, "swift_self"));
    assert(contains(txt, len, "swift_async"));
    assert(!contains(txt, len, "swift_error"));
  }

  // 5. Memory load: `ldr x0, [x20, #0x10]; ret` (both SWIFT_ABI alone and JS_PARITY | SWIFT_ABI).
  const uint32_t ldr_self_words[] = {
      0xF9400A80u,  // ldr x0, [x20, #0x10]
      0xD65F03C0u,  // ret
  };
  const uint32_t flag_combos[] = {
      HEX_EMIT_FLAG_SWIFT_ABI,
      HEX_EMIT_FLAG_JS_PARITY | HEX_EMIT_FLAG_SWIFT_ABI,
  };
  for (uint32_t flags : flag_combos) {
    const char* name = "_$s4Main3BoxC5valueSivg";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               ldr_self_words, 2u, 0x100004080ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               flags, emit_arena,
               &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64_t swift_self"));
    assert(contains(txt, len, "swift_self->field_0x10") ||
           (contains(txt, len, "swift_self") && (contains(txt, len, "+ 16") || contains(txt, len, "+ 0x10"))));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  hex::decompiler::passes::set_ir_pipeline_scratch_arena(nullptr);
  std::printf("  [PASS] IR pipeline Swift ABI (x20/x21/x22, mangled names, combined, ldr [x20, #0x10])\n");
}

void test_non_swift_zero_false_positives() {
  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(g_emit_buf, sizeof(g_emit_buf));
  scratch_arena.init_fixed(g_scratch_buf, sizeof(g_scratch_buf));
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(&scratch_arena);
  hex::decompiler::passes::set_general_scratch_arena(&scratch_arena);

  const uint32_t seq_x20[] = {0xAA1403E0u, 0xD65F03C0u};
  const uint32_t seq_x21[] = {0xAA1503E0u, 0xD65F03C0u};
  const uint32_t seq_x22[] = {0xAA1603E0u, 0xD65F03C0u};
  const uint32_t seq_combo[] = {0x8B140000u, 0x8B160000u, 0xD65F03C0u};
  const uint32_t seq_ldr[] = {0xF9400A80u, 0xD65F03C0u};

  struct Case {
    const uint32_t* words;
    uint32_t count;
    const char* expected_zero_init;
  };
  const Case cases[] = {
      {seq_x20, 2u, "x20 = 0"},
      {seq_x21, 2u, "x21 = 0"},
      {seq_x22, 2u, "x22 = 0"},
      {seq_combo, 3u, "x20 = 0"},
      {seq_ldr, 2u, "x20 = 0"},
  };
  const char* non_swift_names[] = {"plain_c_fn", "_Z7cppFuncv", nullptr};

  for (const Case& c : cases) {
    for (const char* name : non_swift_names) {
      const uint32_t nlen = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
      const char* txt = nullptr;
      uint32_t len = 0u;
      const HexLineMapEntry* lm = nullptr;
      uint32_t lm_cnt = 0u;

      // Phase 6 unified IR pipeline succeeds on non-Swift functions and must emit zero Swift params.
      emit_arena.reset();
      scratch_arena.reset();
      const HexStatus ir_st = hex::decompiler::passes::try_emit_arm64_ir_pipeline(
          c.words, c.count, 0x100005000ULL, name, nlen,
          HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt);
      assert(ir_st == HEX_OK);
      assert(txt != nullptr && len > 0u);
      assert_parens_balanced(txt, len);
      assert(!contains(txt, len, "swift_self"));
      assert(!contains(txt, len, "swift_error"));
      assert(!contains(txt, len, "swift_async"));

      // General emitter succeeds, zero-initializes x20/x21/x22, and emits zero Swift params.
      emit_arena.reset();
      scratch_arena.reset();
      assert(hex::decompiler::passes::try_emit_arm64_general(
                 c.words, c.count, 0x100005000ULL, name, nlen,
                 HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
      assert(txt != nullptr && len > 0u);
      assert_parens_balanced(txt, len);
      assert(contains(txt, len, c.expected_zero_init));
      assert(!contains(txt, len, "swift_self"));
      assert(!contains(txt, len, "swift_error"));
      assert(!contains(txt, len, "swift_async"));
    }
  }

  hex::decompiler::passes::set_ir_pipeline_scratch_arena(nullptr);
  hex::decompiler::passes::set_general_scratch_arena(nullptr);
  std::printf("  [PASS] Non-Swift zero false positives across IR pipeline & general emitter\n");
}

void test_general_emit_swift_bl_and_stripped_throw() {
  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(g_emit_buf, sizeof(g_emit_buf));
  scratch_arena.init_fixed(g_scratch_buf, sizeof(g_scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch_arena);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  // 1. Swift method with `bl` reading x20 -> `x20 = swift_self` (NOT `x20 = 0`).
  const uint32_t swift_bl_self[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x910003FDu,  // mov x29, sp
      0xAA1403E0u,  // mov x0, x20
      0x94000010u,  // bl #+0x40
      0x8B140000u,  // add x0, x0, x20
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      0xD65F03C0u,  // ret
  };
  {
    const char* name = "$s4Main3FooC6invokeSiyF";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               swift_bl_self, 7u, 0x100006000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 swift_self"));
    assert(contains(txt, len, "x20 = swift_self"));
    assert(!contains(txt, len, "x20 = 0"));
    assert(contains(txt, len, "sub_10000604C("));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }
  // Same machine code on a non-Swift symbol must emit `x20 = 0` and no `swift_self`.
  {
    const char* name = "plain_bl_caller";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               swift_bl_self, 7u, 0x100006000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x20 = 0"));
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  // 2. Stripped Swift throwing call pattern: `mov x21, xzr; bl; cbnz x21` auto-detects `swift_error`
  //    even with nullptr name and emit_flags == 0.
  const uint32_t stripped_throw_xzr[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x910003FDu,  // mov x29, sp
      0xAA1F03F5u,  // mov x21, xzr
      0x94000010u,  // bl #+0x40
      0xB5000055u,  // cbnz x21, #+8 (to ldp)
      0xD2800020u,  // movz x0, #1
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      0xD65F03C0u,  // ret
  };
  {
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               stripped_throw_xzr, 8u, 0x100006100ULL, nullptr, 0u,
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "sub_100006100("));
    assert(contains(txt, len, "uint64 swift_error"));
    assert(contains(txt, len, "x21 = swift_error"));
    assert(!contains(txt, len, "uint64 x21 = 0"));
    assert(!contains(txt, len, ", x21 = 0"));
  }

  // Also test `movz x21, #0; bl; cbnz x21` variant.
  const uint32_t stripped_throw_movz[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x910003FDu,  // mov x29, sp
      0xD2800015u,  // movz x21, #0
      0x94000010u,  // bl #+0x40
      0xB5000055u,  // cbnz x21, #+8
      0xD2800020u,  // movz x0, #1
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      0xD65F03C0u,  // ret
  };
  {
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               stripped_throw_movz, 8u, 0x100006140ULL, nullptr, 0u,
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "sub_100006140("));
    assert(contains(txt, len, "uint64 swift_error"));
    assert(contains(txt, len, "x21 = swift_error"));
    assert(!contains(txt, len, "uint64 x21 = 0"));
    assert(!contains(txt, len, ", x21 = 0"));
  }

  // 3. Swift async method with `bl` reading x22 -> `x22 = swift_async` (NOT `x22 = 0`).
  const uint32_t swift_bl_async[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x910003FDu,  // mov x29, sp
      0xF9400EC0u,  // ldr x0, [x22, #0x18]
      0x94000010u,  // bl #+0x40
      0x8B160000u,  // add x0, x0, x22
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      0xD65F03C0u,  // ret
  };
  {
    const char* name = "_$s4Main9asyncCallSiyYaF";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               swift_bl_async, 7u, 0x100006200ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 swift_async"));
    assert(contains(txt, len, "x22 = swift_async"));
    assert(!contains(txt, len, "x22 = 0"));
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
  std::printf("  [PASS] General emitter Swift ABI (bl + x20=swift_self, stripped throw x21=swift_error, x22=swift_async)\n");
}

#if defined(HEX_HAS_DECOMP_PASSES)
void test_engine_runtime_e2e_swift_abi() {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t kSwiftFlags = HEX_EMIT_FLAG_JS_PARITY | HEX_EMIT_FLAG_SWIFT_ABI;

  // 1. E2E IR pipeline path: `ldr x0, [x20, #0x10]; ret` with JS_PARITY | SWIFT_ABI.
  {
    const uint32_t words[] = {
        0xF9400A80u,  // ldr x0, [x20, #0x10]
        0xD65F03C0u,  // ret
    };
    const char* name = "_$s4Main3BoxC5valueSivg";
    assert(hex_engine_decompile_arm64(
               words, 2u, 0x100008000ULL, name,
               static_cast<uint32_t>(std::strlen(name)), kSwiftFlags) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    const HexLineMapEntry* lm = hex_engine_decompile_get_linemap_ptr();
    const uint32_t lm_cnt = hex_engine_decompile_get_linemap_count();
    assert(txt != nullptr && len > 0u && lm != nullptr && lm_cnt > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t swift_self)"));
    assert(contains(txt, len, "*(const uint64*)((const uint8_t*)(swift_self) + 16)"));
  }

  // 2. E2E IR pipeline path: combined a1 + swift_self + swift_async.
  {
    const uint32_t words[] = {
        0x8B140000u,  // add x0, x0, x20
        0x8B160000u,  // add x0, x0, x22
        0xD65F03C0u,  // ret
    };
    const char* name = "$s4Main8combinedyS2iYaF";
    assert(hex_engine_decompile_arm64(
               words, 3u, 0x100008020ULL, name,
               static_cast<uint32_t>(std::strlen(name)), kSwiftFlags) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t a1, uint64_t swift_self, uint64_t swift_async)"));
    assert(contains(txt, len, "a1"));
    assert(contains(txt, len, "swift_self"));
    assert(contains(txt, len, "swift_async"));
  }

  // 3. E2E IR pipeline path: swift_error with _T0 mangled name.
  {
    const uint32_t words[] = {
        0xAA1503E0u,  // mov x0, x21
        0xD65F03C0u,  // ret
    };
    const char* name = "_T04Main3errSiyKF";
    assert(hex_engine_decompile_arm64(
               words, 2u, 0x100008040ULL, name,
               static_cast<uint32_t>(std::strlen(name)), kSwiftFlags) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64_t swift_error)"));
    assert(contains(txt, len, "return swift_error;"));
  }

  // 4. E2E general-emit path: Swift method with `bl` using both x20 (self) and x22 (async).
  {
    const uint32_t words[] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        0x910003FDu,  // mov x29, sp
        0x8B1402C0u,  // add x0, x22, x20
        0x94000010u,  // bl #+0x40
        0xA8C17BFDu,  // ldp x29, x30, [sp], #16
        0xD65F03C0u,  // ret
    };
    const char* name = "$s4Main3FooC9asyncSelfSiyYaF";
    assert(hex_engine_decompile_arm64(
               words, 6u, 0x100008080ULL, name,
               static_cast<uint32_t>(std::strlen(name)), kSwiftFlags) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 swift_self, uint64 swift_async"));
    assert(contains(txt, len, "x20 = swift_self"));
    assert(contains(txt, len, "x22 = swift_async"));
    assert(!contains(txt, len, "x20 = 0"));
    assert(!contains(txt, len, "x22 = 0"));
  }

  // 5. E2E stripped throw auto-detection via hex_engine_decompile_arm64 (JS_PARITY without SWIFT_ABI flag).
  {
    const uint32_t words[] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        0x910003FDu,  // mov x29, sp
        0xAA1F03F5u,  // mov x21, xzr
        0x94000010u,  // bl #+0x40
        0xB5000055u,  // cbnz x21, #+8
        0xD2800020u,  // movz x0, #1
        0xA8C17BFDu,  // ldp x29, x30, [sp], #16
        0xD65F03C0u,  // ret
    };
    assert(hex_engine_decompile_arm64(
               words, 8u, 0x100008100ULL, nullptr, 0u, HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 swift_error"));
    assert(contains(txt, len, "x21 = swift_error"));
  }

  // 6. E2E non-Swift zero false positives via hex_engine_decompile_arm64.
  {
    const uint32_t words[] = {
        0x8B140000u,  // add x0, x0, x20
        0x8B160000u,  // add x0, x0, x22
        0xD65F03C0u,  // ret
    };
    const char* name = "plain_non_swift_add";
    assert(hex_engine_decompile_arm64(
               words, 3u, 0x100008200ULL, name,
               static_cast<uint32_t>(std::strlen(name)), HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x20 = 0"));
    assert(contains(txt, len, "x22 = 0"));
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  std::printf("  [PASS] hex_engine_decompile_arm64 E2E (JS_PARITY | SWIFT_ABI, stripped throw, non-Swift control)\n");
}
#endif

}  // namespace

int main() {
  std::printf("Running test_arm64_swift_abi_native...\n");
  test_ir_pipeline_swift_registers_and_mangled_names();
  test_non_swift_zero_false_positives();
  test_general_emit_swift_bl_and_stripped_throw();
#if defined(HEX_HAS_DECOMP_PASSES)
  test_engine_runtime_e2e_swift_abi();
#endif
  std::printf("test_arm64_swift_abi_native: ALL PASS\n");
  return 0;
}
