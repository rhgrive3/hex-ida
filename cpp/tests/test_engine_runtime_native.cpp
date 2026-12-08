#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "../src/engine_runtime.hpp"

namespace {

void assert_parens_balanced(const std::string& s) {
  int depth = 0;
  for (char c : s) {
    if (c == '(') ++depth;
    else if (c == ')') {
      --depth;
      assert(depth >= 0);
    }
  }
  assert(depth == 0);
}

void test_init_version_and_scratch() {
  assert(hex_engine_init() == HEX_OK);
  assert(hex_engine_version() == HEX_ENGINE_ABI_VERSION);

  void* p1 = hex_engine_scratch_alloc(128u);
  assert(p1 != nullptr);
  assert((reinterpret_cast<uintptr_t>(p1) & 7u) == 0u);
  assert(hex_engine_scratch_alloc(0u) == nullptr);

  hex_engine_scratch_reset();
  const HexEngineArenaStats st = hex::runtime::get_arena_stats();
  assert(st.scratch_used == 0u);
  assert(st.image_cap == HEX_ENGINE_IMAGE_ARENA_BYTES);
  assert(st.ir_cap == HEX_ENGINE_IR_ARENA_BYTES);
  assert(st.scratch_cap == HEX_ENGINE_SCRATCH_ARENA_BYTES);
  std::printf("  [PASS] init, version, and scratch alloc/reset\n");
}

void test_decompile_arm64_e2e_and_linemap() {
  assert(hex_engine_init() == HEX_OK);

  // _add: add w0, w0, w1 (0x100000440); ret (0x100000444)
  const uint32_t add_words[2] = {
      0x0b010000u,  // add w0, w0, w1
      0xd65f03c0u,  // ret
  };
  const char* name = "add_pair";
  assert(hex_engine_decompile_arm64(
             add_words, 2u, 0x100000440ULL, name,
             static_cast<uint32_t>(std::strlen(name)),
             HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);

  const char* text = hex_engine_decompile_get_text_ptr();
  const uint32_t text_len = hex_engine_decompile_get_text_len();
  const HexLineMapEntry* lm = hex_engine_decompile_get_linemap_ptr();
  const uint32_t lm_count = hex_engine_decompile_get_linemap_count();

  assert(text != nullptr && text_len > 0u);
  assert(lm != nullptr && lm_count >= 1u);
  const std::string code(text, text_len);
  assert_parens_balanced(code);
  assert(code.find("add_pair(") != std::string::npos);
  assert(code.find("a1") != std::string::npos);
  assert(code.find("a2") != std::string::npos);
  assert(code.find("+") != std::string::npos);
  assert(code.find("return") != std::string::npos);

  // Recompilation intent must not reject an ordinary, proven arithmetic function.
  // Keep this check after consuming the original line map (the next call invalidates it).
  bool saw_entry_va = false;
  for (uint32_t i = 0u; i < lm_count; ++i) {
    assert(lm[i].line_no >= 1u);
    if (lm[i].addr == 0x100000440ULL || lm[i].addr == 0x100000444ULL) saw_entry_va = true;
  }
  assert(saw_entry_va);
  assert(hex_engine_decompile_arm64(add_words, 2u, 0x100000440ULL, name,
             static_cast<uint32_t>(std::strlen(name)), HEX_EMIT_FLAG_RECOMPILE_C) == HEX_OK);
  assert(std::string(hex_engine_decompile_get_text_ptr(),
                     hex_engine_decompile_get_text_len()) == code);

  // Constant-return function: `movz w0, #42; ret` -> 0 args (`void`)
  const uint32_t const_words[2] = {
      0x52800540u,  // movz w0, #42
      0xd65f03c0u,  // ret
  };
  assert(hex_engine_decompile_arm64(
             const_words, 2u, 0x2000ULL, "ret42", 5u, HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
  const std::string c42(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  assert_parens_balanced(c42);
  assert(c42.find("ret42(void)") != std::string::npos);
  assert(c42.find("return 42;") != std::string::npos);

  // Constant folding through SSA optimizer: movz w0, #10; movz w1, #20; add w0, w0, w1; ret
  const uint32_t fold_words[4] = {
      0x52800140u,  // movz w0, #10
      0x52800281u,  // movz w1, #20
      0x0b010000u,  // add w0, w0, w1
      0xd65f03c0u,  // ret
  };
  assert(hex_engine_decompile_arm64(
             fold_words, 4u, 0x2100ULL, "const_fold", 10u, HEX_EMIT_FLAG_NONE) == HEX_OK);
  const std::string fold_code(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  assert_parens_balanced(fold_code);
  assert(fold_code.find("const_fold(void)") != std::string::npos);
  assert(fold_code.find("30") != std::string::npos);

  std::printf("  [PASS] ARM64 E2E decompile + linemap + arg inference\n");
}

void test_emit_arena_isolation_from_scratch() {
  assert(hex_engine_init() == HEX_OK);
  hex_engine_scratch_reset();

  // Allocate words + func_name directly on g_scratch_arena (simulating WASM JS bridge).
  uint32_t* words_in_scratch = static_cast<uint32_t*>(hex_engine_scratch_alloc(2u * sizeof(uint32_t)));
  char* name_in_scratch = static_cast<char*>(hex_engine_scratch_alloc(16u));
  assert(words_in_scratch != nullptr && name_in_scratch != nullptr);
  words_in_scratch[0] = 0x0b010000u;  // add w0, w0, w1
  words_in_scratch[1] = 0xd65f03c0u;  // ret
  std::memcpy(name_in_scratch, "scratch_fn", 11u);

  const uint32_t used_before = hex::runtime::get_arena_stats().scratch_used;
  assert(hex_engine_decompile_arm64(
             words_in_scratch, 2u, 0x1000ULL, name_in_scratch, 10u, HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);

  // 1. Caller's scratch inputs must be completely untouched, and scratch cursor restored.
  assert(words_in_scratch[0] == 0x0b010000u);
  assert(words_in_scratch[1] == 0xd65f03c0u);
  assert(std::memcmp(name_in_scratch, "scratch_fn", 11u) == 0);
  assert(hex::runtime::get_arena_stats().scratch_used == used_before);

  // 2. Capture emitted text & linemap, then clobber g_scratch_arena with subsequent allocations.
  const char* text_ptr = hex_engine_decompile_get_text_ptr();
  const uint32_t text_len = hex_engine_decompile_get_text_len();
  const HexLineMapEntry* lm_ptr = hex_engine_decompile_get_linemap_ptr();
  const uint32_t lm_cnt = hex_engine_decompile_get_linemap_count();
  assert(text_ptr != nullptr && text_len > 0u && lm_ptr != nullptr && lm_cnt >= 1u);
  const std::string snapshot(text_ptr, text_len);
  const std::vector<HexLineMapEntry> lm_snapshot(lm_ptr, lm_ptr + lm_cnt);

  hex_engine_scratch_reset();
  void* clobber = hex_engine_scratch_alloc(256u * 1024u);
  assert(clobber != nullptr);
  std::memset(clobber, 0x5A, 256u * 1024u);

  // Emitted text & linemap live in g_emit_arena -> must remain byte-for-byte intact!
  assert(std::string(text_ptr, text_len) == snapshot);
  for (uint32_t i = 0u; i < lm_cnt; ++i) {
    assert(lm_ptr[i].line_no == lm_snapshot[i].line_no);
    assert(lm_ptr[i].block_id == lm_snapshot[i].block_id);
    assert(lm_ptr[i].addr == lm_snapshot[i].addr);
  }
  std::printf("  [PASS] g_emit_arena isolation & scratch clobber survival (no aliasing UAF)\n");
}

void test_unified_ir_coverage_and_invalid_args() {
  assert(hex_engine_init() == HEX_OK);

  // 1. Canonical vs non-canonical ret
  assert(hex_arm64_is_decompiler_supported(0xd65f03c0u) == 1);
  assert(hex_arm64_is_decompiler_supported(0xd65f0100u) == 0);
  const uint32_t ret_x8[2] = {0x52800020u, 0xd65f0100u};
  assert(hex_engine_decompile_arm64(ret_x8, 2u, 0x3000ULL, nullptr, 0u, 0u) == HEX_OK);

  // 2. FP scalar `fadd d0, d0, d1; ret` and `fmov d0, #1.0; ret`
  const uint32_t fp_words[2] = {0x1e612800u, 0xd65f03c0u};
  assert(hex_engine_decompile_arm64(fp_words, 2u, 0x3000ULL, "fp_fn", 5u, 0u) == HEX_OK);
  const uint32_t fmov_words[2] = {0x1e6e1000u, 0xd65f03c0u};
  assert(hex_engine_decompile_arm64(fmov_words, 2u, 0x3000ULL, "fmov_fn", 7u, 0u) == HEX_OK);

  // 3. word_count > 16 (17 instructions) succeeds via unified IR pipeline
  uint32_t long_words[17];
  for (int i = 0; i < 16; ++i) long_words[i] = 0x0b010000u;
  long_words[16] = 0xd65f03c0u;
  assert(hex_engine_decompile_arm64(long_words, 17u, 0x3000ULL, nullptr, 0u, 0u) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);

  // 4. General ARM64 patterns (undef reg, no x0 write, dead write, gapped arg)
  const uint32_t undef_x9[2] = {0x8b090000u, 0xd65f03c0u};
  const uint32_t no_x0_write[2] = {0x8b010002u, 0xd65f03c0u};
  const uint32_t dead_write[3] = {0xd2800029u, 0xd2800040u, 0xd65f03c0u};
  const uint32_t gapped_arg[2] = {0xaa0103e0u, 0xd65f03c0u};
  assert(hex_engine_decompile_arm64(undef_x9, 2u, 0x3000ULL, nullptr, 0u, 0u) == HEX_OK);
  assert(hex_engine_decompile_arm64(no_x0_write, 2u, 0x3000ULL, nullptr, 0u, 0u) == HEX_OK);
  assert(hex_engine_decompile_arm64(dead_write, 3u, 0x3000ULL, nullptr, 0u, 0u) == HEX_OK);
  assert(hex_engine_decompile_arm64(gapped_arg, 2u, 0x3000ULL, nullptr, 0u, 0u) == HEX_OK);

  // 5. DISABLE_IR_PIPELINE returns HEX_ERR_UNSUPPORTED (no legacy fallback in Phase 6b)
  assert(hex_engine_decompile_arm64(fp_words, 2u, 0x3000ULL, "fp_fn", 5u, HEX_EMIT_FLAG_DISABLE_IR_PIPELINE) ==
         HEX_ERR_UNSUPPORTED);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_NONE);

  // 6. Invalid args
  assert(hex_engine_decompile_arm64(nullptr, 2u, 0x3000ULL, nullptr, 0u, 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_decompile_arm64(fp_words, 0u, 0x3000ULL, nullptr, 0u, 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_decompile_arm64(fp_words, 2u, 0x3000ULL, nullptr, 5u, 0u) == HEX_ERR_INVALID_ARG);

  std::printf("  [PASS] unified IR coverage, disable flag, & invalid args\n");
}

void test_three_arena_isolation_and_zero_leak() {
  std::vector<uint8_t> img_buf(4096, 0xAA);
  std::vector<uint8_t> ir_buf(64 * 1024, 0xBB);
  std::vector<uint8_t> scratch_buf(256 * 1024, 0xCC);
  assert(hex::runtime::bind_external_arenas(
             img_buf.data(), img_buf.size(),
             ir_buf.data(), ir_buf.size(),
             scratch_buf.data(), scratch_buf.size()) == HEX_OK);

  assert(hex_engine_scratch_alloc(512u * 1024u) == nullptr);
  for (uint8_t b : img_buf) assert(b == 0xAA);
  for (uint8_t b : ir_buf) assert(b == 0xBB);

  const uint32_t mul_words[2] = {
      0x1b007c00u,  // mul w0, w0, w0
      0xd65f03c0u,  // ret
  };
  for (uint32_t iter = 0u; iter < 64u; ++iter) {
    assert(hex_engine_decompile_arm64(
               mul_words, 2u, 0x4000ULL + iter * 8ULL, "sq", 2u, HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
    assert(hex_engine_decompile_get_text_len() > 0u);
    const HexEngineArenaStats st = hex::runtime::get_arena_stats();
    assert(st.ir_used == 0u);
    assert(st.scratch_used == 0u);
    assert(st.image_used == 0u);
  }
  for (uint8_t b : img_buf) assert(b == 0xAA);

  assert(hex_engine_init() == HEX_OK);
  std::printf("  [PASS] 3-arena isolation & 64-iteration zero-leak reclamation\n");
}

void test_wave7_expanded_arm64_lifting() {
  assert(hex_engine_init() == HEX_OK);

  auto expect_ok_contains = [](const uint32_t* words, uint32_t count, const char* name,
                               const char* needle1, const char* needle2 = nullptr) {
    assert(hex_engine_decompile_arm64(
               words, count, 0x1000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
    const std::string got(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert_parens_balanced(got);
    if (needle1 && got.find(needle1) == std::string::npos) {
      std::fprintf(stderr, "MISSING '%s' for %s:\n%s\n", needle1, name, got.c_str());
      assert(false);
    }
    if (needle2 && got.find(needle2) == std::string::npos) {
      std::fprintf(stderr, "MISSING '%s' for %s:\n%s\n", needle2, name, got.c_str());
      assert(false);
    }
  };

  // 1. ADD (immediate): add w0, w0, #1; ret
  {
    const uint32_t w[2] = {0x11000400u, 0xd65f03c0u};
    expect_ok_contains(w, 2u, "fn", "a1", "+ 1");
  }
  // 2. SUB (immediate): sub x0, x0, #4; ret
  {
    const uint32_t w[2] = {0xd1001000u, 0xd65f03c0u};
    expect_ok_contains(w, 2u, "fn", "a1", "- 4");
  }
  // 3. SUB (shifted register): sub w0, w0, w1; ret
  {
    const uint32_t w[2] = {0x4b010000u, 0xd65f03c0u};
    expect_ok_contains(w, 2u, "fn", "(uint32_t)a1 - (uint32_t)a2", "return");
  }
  // 4. AND (register): and w0, w0, w1; ret
  {
    const uint32_t w[2] = {0x0a010000u, 0xd65f03c0u};
    expect_ok_contains(w, 2u, "fn", "(uint32_t)a1 & (uint32_t)a2", "return");
  }
  // 5. EOR (register): eor x0, x0, x1; ret
  {
    const uint32_t w[2] = {0xca010000u, 0xd65f03c0u};
    expect_ok_contains(w, 2u, "fn", "a1 ^ a2", "return");
  }
  // 6. NOP skip: nop; add w0, w0, w1; ret
  {
    const uint32_t w[3] = {0xd503201fu, 0x0b010000u, 0xd65f03c0u};
    expect_ok_contains(w, 3u, "fn", "(uint32_t)a1 + (uint32_t)a2", "return");
  }
  // 7. MOVZ simple constants
  {
    const uint32_t w42[2] = {0x52800540u, 0xd65f03c0u};
    expect_ok_contains(w42, 2u, "fn", "fn(void)", "return 42;");

    const uint32_t w1234[2] = {0xd2824680u, 0xd65f03c0u};
    expect_ok_contains(w1234, 2u, "fn", "fn(void)", "return");

    const uint32_t w10000[2] = {0xd2a00020u, 0xd65f03c0u};
    expect_ok_contains(w10000, 2u, "fn", "fn(void)", "return");
  }
  // 8. Frame prologue/epilogue, constants in [100..999], ADD #0, BIC, shifted AND all succeed in IR
  {
    const uint32_t frame_fn[5] = {
        0xa9bf7bfdu, 0x910003fdu, 0x0b010000u, 0xa8c17bfdu, 0xd65f03c0u};
    expect_ok_contains(frame_fn, 5u, "fn", "(uint32_t)a1 + (uint32_t)a2", "return");

    const uint32_t movz_255[2] = {0x52801fe0u, 0xd65f03c0u};
    expect_ok_contains(movz_255, 2u, "fn", "fn(void)", "return");

    const uint32_t fold_120[4] = {0x52800780u, 0x52800781u, 0x0b010000u, 0xd65f03c0u};
    expect_ok_contains(fold_120, 4u, "fn", "fn(void)", "return");

    const uint32_t add_zero[2] = {0x11000000u, 0xd65f03c0u};
    expect_ok_contains(add_zero, 2u, "fn", "a1", "return");

    const uint32_t bic_w[2] = {0x0a210000u, 0xd65f03c0u};
    const uint32_t and_sh[2] = {0x0a010400u, 0xd65f03c0u};
    expect_ok_contains(bic_w, 2u, "fn", "a1", "return");
    expect_ok_contains(and_sh, 2u, "fn", "a1", "return");
  }

  std::printf("  [PASS] Wave 7 expanded ARM64 lifting via unified IR\n");
}

void test_wave8_shifts_and_mov_alias() {
  assert(hex_engine_init() == HEX_OK);

  auto expect_ok_contains = [](const uint32_t* words, uint32_t count, const char* name,
                               const char* needle1, const char* needle2 = nullptr) {
    assert(hex_engine_decompile_arm64(
               words, count, 0x1000ULL, name,
               static_cast<uint32_t>(std::strlen(name)),
               HEX_EMIT_FLAG_JS_PARITY) == HEX_OK);
    const std::string got(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert_parens_balanced(got);
    if (needle1 && got.find(needle1) == std::string::npos) {
      std::fprintf(stderr, "MISSING '%s' for %s:\n%s\n", needle1, name, got.c_str());
      assert(false);
    }
    if (needle2 && got.find(needle2) == std::string::npos) {
      std::fprintf(stderr, "MISSING '%s' for %s:\n%s\n", needle2, name, got.c_str());
      assert(false);
    }
  };

  // 1. Variable shifts (LSLV / LSRV / ASRV / RORV)
  const uint32_t lsl_w[2] = {0x1ac12000u, 0xd65f03c0u};
  const uint32_t lsl_x[2] = {0x9ac12000u, 0xd65f03c0u};
  const uint32_t lsr_w[2] = {0x1ac12400u, 0xd65f03c0u};
  const uint32_t lsr_x[2] = {0x9ac12400u, 0xd65f03c0u};
  const uint32_t lsl_temp_add[3] = {0x1ac12002u, 0x0b010040u, 0xd65f03c0u};
  expect_ok_contains(lsl_w, 2u, "lsl_w", "<<", "a2");
  expect_ok_contains(lsl_x, 2u, "lsl_x", "<<", "a2");
  expect_ok_contains(lsr_w, 2u, "lsr_w", ">>", "a2");
  expect_ok_contains(lsr_x, 2u, "lsr_x", ">>", "a2");
  expect_ok_contains(lsl_temp_add, 3u, "lsl_temp_add", "<<", "+");

  // 2. Register MOV aliases
  const uint32_t mov_temp_w[3] = {0x2a0003e2u, 0x0b010040u, 0xd65f03c0u};
  const uint32_t mov_temp_x[3] = {0xaa0003e2u, 0x8b010040u, 0xd65f03c0u};
  const uint32_t mov_two_w[4] = {0x2a0003e2u, 0x2a0103e3u, 0x0b030040u, 0xd65f03c0u};
  const uint32_t mov_then_lsl[3] = {0x2a0003e2u, 0x1ac12040u, 0xd65f03c0u};
  const uint32_t mov_const[3] = {0x528000a2u, 0x2a0203e0u, 0xd65f03c0u};
  expect_ok_contains(mov_temp_w, 3u, "mov_temp_w", "a1", "+");
  expect_ok_contains(mov_temp_x, 3u, "mov_temp_x", "a1", "+");
  expect_ok_contains(mov_two_w, 4u, "mov_two_w", "a1", "+");
  expect_ok_contains(mov_then_lsl, 3u, "mov_then_lsl", "<<", "a2");
  expect_ok_contains(mov_const, 3u, "mov_const", "mov_const(void)", "return 5;");

  // 3. Expanded ops: lsl_same, ASRV, RORV, MOVK, MADD/MSUB, ORN, B.cond, self-op, MOV-only
  const uint32_t lsl_same[2] = {0x1ac02000u, 0xd65f03c0u};
  const uint32_t asr_w[2] = {0x1ac12800u, 0xd65f03c0u};
  const uint32_t asr_x[2] = {0x9ac12800u, 0xd65f03c0u};
  const uint32_t ror_w[2] = {0x1ac12c00u, 0xd65f03c0u};
  const uint32_t movk_x[3] = {0xd2800020u, 0xf2a00040u, 0xd65f03c0u};
  const uint32_t madd_x[2] = {0x9b010800u, 0xd65f03c0u};
  const uint32_t msub_x[2] = {0x9b018800u, 0xd65f03c0u};
  const uint32_t orn_x[2]  = {0xaa210000u, 0xd65f03c0u};
  const uint32_t bmi_fn[3] = {0x54000044u, 0xd2800020u, 0xd65f03c0u};
  const uint32_t bnv_fn[3] = {0x5400004fu, 0xd2800020u, 0xd65f03c0u};
  const uint32_t add_then_lsl[3] = {0x0b010000u, 0x1ac22000u, 0xd65f03c0u};
  const uint32_t mov_self[2] = {0x2a0003e0u, 0xd65f03c0u};
  const uint32_t mov_chain[3] = {0xaa0003e2u, 0xaa0203e0u, 0xd65f03c0u};
  const uint32_t mov_gap[2] = {0xaa0103e0u, 0xd65f03c0u};
  const uint32_t mov_sub_same[3] = {0x2a0003e2u, 0x4b000040u, 0xd65f03c0u};
  const uint32_t mov_lsl_same[3] = {0x2a0003e2u, 0x1ac02040u, 0xd65f03c0u};
  const uint32_t sub_same[2] = {0x4b000000u, 0xd65f03c0u};
  const uint32_t and_same[2] = {0x0a000000u, 0xd65f03c0u};
  const uint32_t eor_same[2] = {0xca000000u, 0xd65f03c0u};
  const uint32_t bad_sh1[2] = {0x11800400u, 0xd65f03c0u};

  expect_ok_contains(lsl_same, 2u, "fn", "<<");
  expect_ok_contains(asr_w, 2u, "asr_w", ">>");
  expect_ok_contains(asr_x, 2u, "asr_x", ">>");
  expect_ok_contains(ror_w, 2u, "fn", "return");
  expect_ok_contains(movk_x, 3u, "fn", "return");
  expect_ok_contains(madd_x, 2u, "fn", "*");
  expect_ok_contains(msub_x, 2u, "fn", "*");
  expect_ok_contains(orn_x, 2u, "fn", "|");
  // b.mi at entry reads NZCV flags that no instruction in the function set.
  // There is no C expression for them, so the IR v2 validator must fail closed
  // (HEX_ERR_UNSUPPORTED) instead of printing an undeclared flag variable.
  assert(hex_engine_decompile_arm64(bmi_fn, 3u, 0x1000ULL, "fn", 2u, HEX_EMIT_FLAG_JS_PARITY) ==
         HEX_ERR_UNSUPPORTED);
  expect_ok_contains(bnv_fn, 3u, "fn", "return");
  expect_ok_contains(add_then_lsl, 3u, "fn", "<<");
  expect_ok_contains(mov_self, 2u, "fn", "return");
  expect_ok_contains(mov_chain, 3u, "fn", "return");
  expect_ok_contains(mov_gap, 2u, "fn", "return");
  expect_ok_contains(mov_sub_same, 3u, "fn", "return");
  expect_ok_contains(mov_lsl_same, 3u, "fn", "<<");
  expect_ok_contains(sub_same, 2u, "fn", "return");
  expect_ok_contains(and_same, 2u, "fn", "return");
  expect_ok_contains(eor_same, 2u, "fn", "return");
  // Unallocated sh[1] bit in ADD immediate must be rejected cleanly.
  assert(hex_engine_decompile_arm64(bad_sh1, 2u, 0x1000ULL, "fn", 2u, HEX_EMIT_FLAG_JS_PARITY) ==
         HEX_ERR_UNSUPPORTED);

  std::printf("  [PASS] Wave 8 variable shifts & MOV alias + unallocated rejection\n");
}


void test_wo5_large_function_scaled_arenas_zero_oom() {
  assert(hex_engine_init() == HEX_OK);

  // Synthesize large ARM64 functions (512, 2048, and 4096 words) with repeated
  // ALU ops, conditional branches, and BL calls that previously triggered HEX_ERR_OOM
  // on fixed 1 MiB emit / 1.5 MiB scratch arenas.
  const uint32_t sizes[] = {512u, 2048u, 4096u};
  for (uint32_t wc : sizes) {
    std::vector<uint32_t> words;
    words.reserve(wc);
    // Prologue: stp x29, x30, [sp, #-16]!; mov x29, sp
    words.push_back(0xa9bf7bfdu);
    words.push_back(0x910003fdu);
    while (words.size() + 16u < wc) {
      // Realistic ARM64 block (~16 words): ALU ops + conditional branch
      for (int k = 0; k < 12; ++k) words.push_back(0x91000400u);  // add x0, x0, #1
      words.push_back(0xb4000060u);  // cbz x0, +12 (skip 2 adds)
      words.push_back(0x91000800u);  // add x0, x0, #2
      words.push_back(0x91000c00u);  // add x0, x0, #3
      words.push_back(0x91000400u);  // add x0, x0, #1
    }
    while (words.size() + 2u < wc) {
      words.push_back(0x91000400u);  // add x0, x0, #1
    }
    // Epilogue: ldp x29, x30, [sp], #16; ret
    words.push_back(0xa8c17bfdu);
    words.push_back(0xd65f03c0u);
    assert(words.size() == wc);

    const HexStatus st1 = hex_engine_decompile_arm64(
        words.data(), wc, 0x100000000ULL, "wo5_large_fn", 12u, HEX_EMIT_FLAG_NONE);
    assert(st1 == HEX_OK);
    const std::string out1(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert(!out1.empty());
    assert(out1.find("wo5_large_fn") != std::string::npos);

    // Repeat to verify deterministic byte-identical output and lease reuse.
    const HexStatus st2 = hex_engine_decompile_arm64(
        words.data(), wc, 0x100000000ULL, "wo5_large_fn", 12u, HEX_EMIT_FLAG_NONE);
    assert(st2 == HEX_OK);
    const std::string out2(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert(out1 == out2);
  }

  std::printf("  [PASS] WO-5 large functions (512/2048/4096 words) zero OOM & lease reuse\n");
}

void test_wo5_emit_retry_after_max_scratch_warmup() {
  // Directly distinguish the new retry predicate from the former
  // `active_scratch_cap < 36 MiB`-only predicate: OOM with scratch already at
  // 36 MiB but emit still at 1 MiB MUST trigger retry.
  constexpr size_t kMiB = 1024u * 1024u;
  assert(hex::runtime::should_retry_decomp_at_max_tier(HEX_ERR_OOM, false, 36u * kMiB, 1u * kMiB));
  assert(hex::runtime::should_retry_decomp_at_max_tier(HEX_ERR_OOM, false, 8u * kMiB, 4u * kMiB));
  assert(!hex::runtime::should_retry_decomp_at_max_tier(HEX_ERR_OOM, false, 36u * kMiB, 4u * kMiB));
  assert(!hex::runtime::should_retry_decomp_at_max_tier(HEX_ERR_OOM, true, 1u * kMiB, 1u * kMiB));
  assert(!hex::runtime::should_retry_decomp_at_max_tier(HEX_ERR_UNSUPPORTED, false, 1u * kMiB, 1u * kMiB));

  // Build a <= 512-word function (344 words) whose structured C + AST + linemap
  // exceeds the 1 MiB fixed emit arena, requiring the 4 MiB dynamic emit retry.
  std::vector<uint32_t> dense_med;
  dense_med.push_back(0xa9bf7bfdu);  // stp x29, x30, [sp, #-16]!
  dense_med.push_back(0x910003fdu);  // mov x29, sp
  for (int k = 0; k < 80; ++k) {
    dense_med.push_back(0x4c402000u);  // ld1 {v0.16b-v3.16b}, [x0]
    dense_med.push_back(0x4c002000u);  // st1 {v0.16b-v3.16b}, [x0]
  }
  for (int c = 0; c < 6; ++c) {
    for (int i = 0; i < 10; ++i) {
      dense_med.push_back(0xdac00000u);  // rbit x0, x0
      dense_med.push_back(0xf9000020u);  // str x0, [x1]
      dense_med.push_back((i + 2 < 10) ? 0xb4000082u : 0x91000400u);
    }
  }
  dense_med.push_back(0xa8c17bfdu);  // ldp x29, x30, [sp], #16
  dense_med.push_back(0xd65f03c0u);  // ret
  assert(dense_med.size() == 344u);

  // Cold start reference.
  assert(hex_engine_init() == HEX_OK);
  assert(hex_engine_decompile_arm64(
             dense_med.data(), static_cast<uint32_t>(dense_med.size()),
             0x10000ULL, "emit_retry_fn", 13u, HEX_EMIT_FLAG_NONE) == HEX_OK);
  const std::string cold_out(
      hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  assert(cold_out.size() > 256u * 1024u);

  // Warm up with a 4096-word function so the dynamic scratch lease is already at
  // kMaxDynamicScratchBytes (36 MiB), then re-run the <= 512-word function.
  std::vector<uint32_t> large_fn;
  large_fn.push_back(0xa9bf7bfdu);
  large_fn.push_back(0x910003fdu);
  while (large_fn.size() + 2u < 4096u) large_fn.push_back(0x91000400u);
  large_fn.push_back(0xa8c17bfdu);
  large_fn.push_back(0xd65f03c0u);

  assert(hex_engine_init() == HEX_OK);
  assert(hex_engine_decompile_arm64(
             large_fn.data(), static_cast<uint32_t>(large_fn.size()),
             0x20000ULL, "warmup_large", 12u, HEX_EMIT_FLAG_NONE) == HEX_OK);
  assert(hex_engine_decompile_arm64(
             dense_med.data(), static_cast<uint32_t>(dense_med.size()),
             0x10000ULL, "emit_retry_fn", 13u, HEX_EMIT_FLAG_NONE) == HEX_OK);
  const std::string warm_out(
      hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  assert(warm_out == cold_out);

  std::printf("  [PASS] WO-5 <=512-word emit retry succeeds after 36 MiB scratch warmup\n");
}

}  // namespace

int main() {
  std::printf("Running test_engine_runtime_native...\n");
  test_init_version_and_scratch();
  test_decompile_arm64_e2e_and_linemap();
  test_emit_arena_isolation_from_scratch();
  test_unified_ir_coverage_and_invalid_args();
  test_three_arena_isolation_and_zero_leak();
  test_wave7_expanded_arm64_lifting();
  test_wave8_shifts_and_mov_alias();
  test_wo5_large_function_scaled_arenas_zero_oom();
  test_wo5_emit_retry_after_max_scratch_warmup();
  std::printf("test_engine_runtime_native (ASan+UBSan): ALL PASS\n");
  return 0;
}
