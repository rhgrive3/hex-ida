#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/known_call_sigs_table.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"
#include "decompiler/user_context.hpp"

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
    assert(contains(txt, len, "swift_self"));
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
    assert(contains(txt, len, "uint64_t swift_self") || contains(txt, len, "*swift_self") || contains(txt, len, "* swift_self"));
    // PR #10061 review 4905572472: `swift_self[2]` reads byte 0x10 only
    // when the element is 8 bytes wide, so the subscript form also needs an
    // 8-byte pointee declaration (`uint32_t* swift_self` would read 0x8).
    const bool self_elem8 =
        contains(txt, len, "uint64_t* swift_self") || contains(txt, len, "int64_t* swift_self") ||
        contains(txt, len, "void** swift_self") || contains(txt, len, "double* swift_self");
    assert(contains(txt, len, "swift_self->field_0x10") ||
           (contains(txt, len, "swift_self[2]") && self_elem8) ||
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

  const uint32_t seq_x20[] = {0xAA1403E0u, 0xD65F03C0u};
  const uint32_t seq_x21[] = {0xAA1503E0u, 0xD65F03C0u};
  const uint32_t seq_x22[] = {0xAA1603E0u, 0xD65F03C0u};
  const uint32_t seq_combo[] = {0x8B140000u, 0x8B160000u, 0xD65F03C0u};
  const uint32_t seq_ldr[] = {0xF9400A80u, 0xD65F03C0u};

  struct Case {
    const uint32_t* words;
    uint32_t count;
  };
  const Case cases[] = {
      {seq_x20, 2u},
      {seq_x21, 2u},
      {seq_x22, 2u},
      {seq_combo, 3u},
      {seq_ldr, 2u},
  };
  const char* non_swift_names[] = {"plain_c_fn", "_Z7cppFuncv", nullptr};

  for (const Case& c : cases) {
    for (const char* name : non_swift_names) {
      const uint32_t nlen = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
      const char* txt = nullptr;
      uint32_t len = 0u;
      const HexLineMapEntry* lm = nullptr;
      uint32_t lm_cnt = 0u;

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
    }
  }

  hex::decompiler::passes::set_ir_pipeline_scratch_arena(nullptr);
  std::printf("  [PASS] Non-Swift zero false positives across unified IR pipeline\n");
}

void test_ir_pipeline_swift_bl_and_frame_vectors() {
  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(g_emit_buf, sizeof(g_emit_buf));
  scratch_arena.init_fixed(g_scratch_buf, sizeof(g_scratch_buf));
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(&scratch_arena);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  // 1. Swift method with `bl` reading x20 -> `swift_self`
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
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               swift_bl_self, 7u, 0x100006000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "swift_self"));
    assert(contains(txt, len, "sub_10000604c(") || contains(txt, len, "sub_10000604C("));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }
  // Same machine code on a non-Swift symbol must emit no `swift_self`.
  {
    const char* name = "plain_bl_caller";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               swift_bl_self, 7u, 0x100006000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  // 2. Stripped throw patterns: both forms join a concrete X0 write with
  // an opaque return on the other path. The caller's stripped frame cannot
  // identify the opaque call's return bank; a callee prototype can.
  const uint32_t stripped_throw_xzr[] = {
      0xA9BF7BFDu, 0x910003FDu, 0xAA1F03F5u, 0x94000010u,
      0xB5000055u, 0xD2800020u, 0xA8C17BFDu, 0xD65F03C0u,
  };
  const uint32_t stripped_throw_movz[] = {
      0xA9BF7BFDu, 0x910003FDu, 0xD2800015u, 0x94000010u,
      0xB5000055u, 0xD2800020u, 0xA8C17BFDu, 0xD65F03C0u,
  };
  // expected_callee: the BL target (base + 0x4c) must still be called in the
  // emitted body, not only the wrapper named (PR #10016 review thread
  // 4838360696).
  const auto check_stripped_throw = [&](const uint32_t (&words)[8], uint64_t base,
                                        const char* expected_name, const char* expected_callee) {
    emit_arena.reset();
    scratch_arena.reset();
    // IDA-style practical coverage: emits best-effort C while recording loss_flags and preserving the call.
    hex::decompiler::DecompSession display_session{};
    display_session.emit = &emit_arena;
    display_session.scratch = &scratch_arena;
    display_session.emit_flags = HEX_EMIT_FLAG_NONE;
    const HexStatus opaque_display = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        display_session, words, 8u, base, nullptr, 0u);
    assert(opaque_display == HEX_OK);
    assert(display_session.result.text != nullptr && display_session.result.text_len > 0u);
    assert_parens_balanced(display_session.result.text, display_session.result.text_len);
    assert(contains(display_session.result.text, display_session.result.text_len, expected_name));
    assert(contains(display_session.result.text, display_session.result.text_len, expected_callee + 2u));
    assert((display_session.result.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);

    emit_arena.reset();
    scratch_arena.reset();
    hex::decompiler::UserDecompileContext context{};
    context.reset();
    // The BL is at word 3 and its immediate is +16 instructions.
    const HexStatus registered = context.add_call_proto(
        base + (3u + 16u) * 4u, 0u, hex_known_sigs::RET_LONG, 0u, nullptr, 0u);
    assert(registered == HEX_OK);
    hex::decompiler::DecompSession session{};
    session.emit = &emit_arena;
    session.scratch = &scratch_arena;
    session.uctx = &context;
    const HexStatus proven = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words, 8u, base, nullptr, 0u);
    assert(proven == HEX_OK);
    assert_parens_balanced(session.result.text, session.result.text_len);
    assert(contains(session.result.text, session.result.text_len, expected_name));
    if (!contains(session.result.text, session.result.text_len, expected_callee)) {
      std::fprintf(stderr, "[FAIL] stripped throw: missing call %s in:\n%.*s\n", expected_callee,
                   static_cast<int>(session.result.text_len), session.result.text);
      std::abort();
    }
  };
  check_stripped_throw(stripped_throw_xzr, 0x100006100ULL, "sub_100006100(", "= sub_10000614C(");
  check_stripped_throw(stripped_throw_movz, 0x100006140ULL, "sub_100006140(", "= sub_10000618C(");

  // 3. Swift async method with `bl` reading x22 -> `swift_async`.
  const uint32_t swift_bl_async[] = {
      0xA9BF7BFDu, 0x910003FDu, 0xF9400EC0u, 0x94000010u,
      0x8B160000u, 0xA8C17BFDu, 0xD65F03C0u,
  };
  {
    const char* name = "_$s4Main9asyncCallSiyYaF";
    emit_arena.reset();
    scratch_arena.reset();
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
               swift_bl_async, 7u, 0x100006200ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_NONE, emit_arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "swift_async"));
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
  }

  hex::decompiler::passes::set_ir_pipeline_scratch_arena(nullptr);
  std::printf("  [PASS] Unified IR Swift ABI (bl + swift_self, throw patterns, swift_async)\n");
}

// REG-LINE-MAP-OPERANDS: the browser marks the line of a clicked instruction.
// `cmp w8,#0; b.gt` prints as one `if (...)`, and the value of a1[8] - a2 * a1[9]
// needs two loads, a MUL and a SUB. Each of them has to lead to its line.
void test_linemap_has_operand_instructions() {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t words[] = {
      0xb9402008u,  // 00: ldr w8, [x0, #0x20]
      0xb9402409u,  // 04: ldr w9, [x0, #0x24]
      0x1b097c29u,  // 08: mul w9, w1, w9
      0x4b090108u,  // 0c: sub w8, w8, w9
      0xb9002008u,  // 10: str w8, [x0, #0x20]
      0x7100011fu,  // 14: cmp w8, #0
      0x5400004cu,  // 18: b.gt 20
      0xb900201fu,  // 1c: str wzr, [x0, #0x20]
      0xd65f03c0u,  // 20: ret
  };
  assert(hex_engine_decompile_arm64(words, 9u, 0x4000ULL, "f", 1u, HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
  const std::string text(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  const HexLineMapEntry* lm = hex_engine_decompile_get_linemap_ptr();
  const uint32_t count = hex_engine_decompile_get_linemap_count();
  auto maps = [&](const char* needle, uint64_t addr) {
    const size_t at = text.find(needle);
    if (at == std::string::npos) return false;
    uint32_t line = 1u;
    for (size_t i = 0u; i < at; ++i) line += text[i] == '\n';
    for (uint32_t i = 0u; i < count; ++i)
      if (lm[i].line_no == line && lm[i].addr == addr) return true;
    return false;
  };
  for (const uint64_t addr : {0x4000ULL, 0x4004ULL, 0x4008ULL, 0x400cULL}) assert(maps("a1[9]", addr));
  assert(maps("if (", 0x4014ULL) && maps("if (", 0x4018ULL));
  // cmp w0, w1; csel w0, w0, w1, gt; ret prints as one `return a > b ? a : b;`.
  const uint32_t select[] = {0x6b01001fu, 0x1a81c000u, 0xd65f03c0u};
  assert(hex_engine_decompile_arm64(select, 3u, 0x4000ULL, "g", 1u, HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
  const std::string choice(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  const size_t ret = choice.find(" ? ");
  assert(ret != std::string::npos);
  uint32_t line = 1u;
  for (size_t i = 0u; i < ret; ++i) line += choice[i] == '\n';
  const HexLineMapEntry* sm = hex_engine_decompile_get_linemap_ptr();
  bool cmp = false, csel = false;
  for (uint32_t i = 0u; i < hex_engine_decompile_get_linemap_count(); ++i) {
    if (sm[i].line_no != line) continue;
    cmp |= sm[i].addr == 0x4000ULL;
    csel |= sm[i].addr == 0x4004ULL;
  }
  assert(cmp && csel);
  std::printf("  [PASS] line map has the instructions of operands and conditions\n");
}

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
    assert(contains(txt, len, "swift_self"));
    assert(contains(txt, len, "swift_self"));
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

  // 4. E2E Swift method with `bl` using both x20 (self) and x22 (async).
  {
    const uint32_t words[] = {
        0xA9BF7BFDu, 0x910003FDu, 0x8B1402C0u, 0x94000010u,
        0xA8C17BFDu, 0xD65F03C0u,
    };
    const char* name = "$s4Main3FooC9asyncSelfSiyYaF";
    assert(hex_engine_decompile_arm64(
               words, 6u, 0x100008080ULL, name,
               static_cast<uint32_t>(std::strlen(name)), kSwiftFlags) == HEX_OK);
    const char* txt = hex_engine_decompile_get_text_ptr();
    const uint32_t len = hex_engine_decompile_get_text_len();
    assert(txt != nullptr && len > 0u);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "swift_self"));
    assert(contains(txt, len, "swift_async"));
  }

  // 5. E2E non-Swift zero false positives via hex_engine_decompile_arm64.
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
    assert(!contains(txt, len, "swift_self"));
    assert(!contains(txt, len, "swift_error"));
    assert(!contains(txt, len, "swift_async"));
  }

  std::printf("  [PASS] hex_engine_decompile_arm64 E2E Swift ABI & non-Swift control\n");
}

}  // namespace

int main() {
  std::printf("Running test_arm64_swift_abi_native...\n");
  test_ir_pipeline_swift_registers_and_mangled_names();
  test_non_swift_zero_false_positives();
  test_ir_pipeline_swift_bl_and_frame_vectors();
  test_linemap_has_operand_instructions();
  test_engine_runtime_e2e_swift_abi();
  std::printf("test_arm64_swift_abi_native: ALL PASS\n");
  return 0;
}
