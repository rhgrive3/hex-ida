#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/passes/arm64_general_emit.hpp"

namespace hex::decompiler::passes {
void set_general_scratch_arena(hex::Arena* scratch);
}

namespace {

alignas(16) uint8_t g_arena_buf[512u * 1024u];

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
    if (txt[i] == '(') ++depth;
    else if (txt[i] == ')') {
      --depth;
      assert(depth >= 0);
    }
  }
  assert(depth == 0);
}

void test_frame_adrp_bl_ret() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  const uint32_t words[] = {
    0xa9bf7bfdu, 0x910003fdu, 0xd00062a0u, 0x91066000u,
    0x941311a9u, 0xd2800001u, 0xa8c17bfdu, 0xd65f03c0u,
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  assert(hex::decompiler::passes::try_emit_arm64_general(
             words, 8u, 0x100ca89ccULL, "sub_100ca89cc", 13u, HEX_EMIT_FLAG_JS_PARITY,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert(txt != nullptr && len > 0u && lm != nullptr && lm_cnt > 0u);
  assert_parens_balanced(txt, len);
  assert(contains(txt, len, "global_1018FE198"));
  assert(contains(txt, len, "sub_10116D080"));
  assert(contains(txt, len, "uint64 sub_100ca89cc("));
  assert(contains(txt, len, "return x0;"));
}

void test_adrp_invalidation_and_xzr_and_q_store() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  const uint32_t words[] = {
    0x90000008u,  // adrp x8, #0x1008b0000
    0xf9439108u,  // ldr x8, [x8, #0x720]
    0xf9400108u,  // ldr x8, [x8]
    0xf0ffffe9u,  // adrp x9, negative offset
    0xf940093fu,  // ldr xzr, [x9, #0x10]
    0x3d800920u,  // str q0, [x9, #0x20]
    0xc8dffd29u,  // ldar x9, [x9]
    0xf9400129u,  // ldr x9, [x9]
    0xd65f03c0u,  // ret
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  assert(hex::decompiler::passes::try_emit_arm64_general(
             words, 9u, 0x1008b0830ULL, nullptr, 0u, 0u,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(contains(txt, len, "*(uint64 *)x8"));
  assert(contains(txt, len, "(void)global_"));
  assert(!contains(txt, len, "0ULL = global_"));
  assert(contains(txt, len, "uint128 q0 = 0;"));
  assert(contains(txt, len, " = q0;"));
  assert(contains(txt, len, "*(uint64 *)x9"));
}

void test_bcond_lslv_asrv_div_sp_prfm_ldnp_fcvtau_cas_csel() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  const uint32_t words[] = {
    0x5400006eu,  // b.al +12 (invalid cmp / default cond -> `if (1) goto ...;`)
    0x1ac12000u,  // lslv w0, w0, w1
    0x1ac12400u,  // lsrv w0, w0, w1
    0x9ac12800u,  // asrv x0, x0, x1 (64-bit)
    0x1ac12800u,  // asrv w0, w0, w1 (32-bit)
    0x1ac10800u,  // udiv w0, w0, w1
    0x9ac10c00u,  // sdiv x0, x0, x1
    0x9100401fu,  // add sp, x0, #16
    0xf10043ffu,  // cmp sp, #16 (lhs_is_sp)
    0x9a810000u,  // csel x0, x0, x1, eq
    0x1a9f17e4u,  // cset w4, eq (csinc)
    0x927cedffu,  // and sp, x15, #-16
    0xf9800000u,  // prfm pldl1keep, [x0]
    0xa8410402u,  // ldnp x2, x1, [x0, #16]
    0xa9410400u,  // ldp x0, x1, [x0, #16] (rt==rn aliasing: must load x1 before x0)
    0x1e650003u,  // fcvtau w3, d0
    0xc8a17c02u,  // cas x1, x2, [x0]
    0xd65f03c0u,  // ret
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  assert(hex::decompiler::passes::try_emit_arm64_general(
             words, 18u, 0x100002000ULL, "review_regressions", 18u, 0u,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(!contains(txt, len, "if (!(1))") && !contains(txt, len, "if (1)"));
  assert(contains(txt, len, "x0 = (uint64)((int64_t)x0 >> (x1 & 63));"));
  assert(contains(txt, len, "x0 = (uint32_t)((int32_t)x0 >> (x1 & 31));"));
  assert(contains(txt, len, "((uint32_t)x1 != 0 ?"));
  assert(contains(txt, len, "((int64_t)x0 / (int64_t)x1)"));
  assert(contains(txt, len, "sp = x0 + 16;"));
  assert(contains(txt, len, "(sp == 16) ? x0 : x1;") || contains(txt, len, "(__cc_0) ? x0 : x1;"));
  assert(!contains(txt, len, "__hex_nzcv"));
  assert(contains(txt, len, "sp = x15 & "));
  assert(contains(txt, len, "x2 = *(uint64 *)(x0 + 16);"));
  assert(contains(txt, len, "x1 = *(uint64 *)(x0 + 24);\n    x0 = *(uint64 *)(x0 + 16);"));
  assert(contains(txt, len, "x3 = (uint32_t)round(d0);"));
  assert(contains(txt, len, "__atomic_compare_exchange_n((uint64_t *)(uintptr_t)x0"));
}

void test_self_recursion_and_cross_label_adrp() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  // Self-recursive function with 1 int param + cross-label ADRP invalidation
  const uint32_t words[] = {
    0xb4000080u,  // cbz x0, +16 (label at idx 4)
    0xd1000400u,  // sub x0, x0, #1
    0x97fffffeu,  // bl #0x100001abc (self-call!)
    0x90000008u,  // adrp x8, #0x100001000 (invalidated at label idx 4!)
    0xf9400108u,  // loc_100001ACC: ldr x8, [x8] (must NOT emit global_100001000)
    0xd65f03c0u,  // ret
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  assert(hex::decompiler::passes::try_emit_arm64_general(
             words, 6u, 0x100001abcULL, nullptr, 0u, 0u,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(!contains(txt, len, "uint64 sub_100001ABC (__HEX_ANY_ARGS);"));
  assert(contains(txt, len, "x0 = sub_100001abc(x0);"));
  assert(!contains(txt, len, "global_100001000"));
  assert(contains(txt, len, "x8 = *(uint64 *)x8;"));
}

void test_guards_oom_and_table_overflow() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  const uint32_t tiny_alu[] = { 0x0b010000u, 0xd65f03c0u };
  assert(hex::decompiler::passes::try_emit_arm64_general(
             tiny_alu, 2u, 0x1000ULL, "tiny", 4u, 0u, arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);

  const uint32_t four_words[] = { 0xf9400000u, 0xf900001fu, 0xaa0003e0u, 0xd65f03c0u };
  assert(hex::decompiler::passes::try_emit_arm64_general(
             four_words, 4u, 0x1000ULL, "-[Foo bar]", 10u, 0u, arena, &txt, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
  assert(hex::decompiler::passes::try_emit_arm64_general(
             four_words, 4u, 0x1000ULL, "123bad", 6u, 0u, arena, &txt, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
  assert(hex::decompiler::passes::try_emit_arm64_general(
             four_words, 4u, UINT64_MAX - 8ULL, "wrap", 4u, 0u, arena, &txt, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);

  // Tiny arena -> HEX_ERR_OOM
  alignas(16) uint8_t tiny_buf[64];
  hex::Arena tiny_arena;
  tiny_arena.init_fixed(tiny_buf, sizeof(tiny_buf));
  assert(hex::decompiler::passes::try_emit_arm64_general(
             four_words, 4u, 0x1000ULL, "oom", 3u, 0u, tiny_arena, &txt, &len, &lm, &lm_cnt) == HEX_ERR_OOM);

  // Exceeding kMaxCallees (2048) -> HEX_ERR_RESOURCE_LIMIT
  static uint8_t big_buf[1536u * 1024u];
  hex::Arena big_arena;
  big_arena.init_fixed(big_buf, sizeof(big_buf));
  static uint32_t many_calls[2060];
  for (uint32_t i = 0u; i < 2059u; ++i) {
    many_calls[i] = 0x94000000u | ((0x1000u + i * 2u) & 0x03FFFFFFu);
  }
  many_calls[2059] = 0xd65f03c0u;
  big_arena.reset();
  assert(hex::decompiler::passes::try_emit_arm64_general(
             many_calls, 2060u, 0x100000000ULL, "many_calls", 10u, 0u,
             big_arena, &txt, &len, &lm, &lm_cnt) == HEX_ERR_RESOURCE_LIMIT);

  // Exceeding kMaxGlobals (2048) -> HEX_ERR_RESOURCE_LIMIT
  static uint32_t many_globals[2060];
  many_globals[0] = 0x90000008u;  // adrp x8, #0x100000000
  for (uint32_t i = 0u; i < 2058u; ++i) {
    // ldr x9, [x8, #(i * 8)]
    many_globals[1u + i] = 0xf9400109u | ((i & 0xFFFu) << 10u);
  }
  many_globals[2059] = 0xd65f03c0u;
  big_arena.reset();
  assert(hex::decompiler::passes::try_emit_arm64_general(
             many_globals, 2060u, 0x100000000ULL, "many_globals", 12u, 0u,
             big_arena, &txt, &len, &lm, &lm_cnt) == HEX_ERR_RESOURCE_LIMIT);

  // Trailing label before '}' emits valid C11 `(void)0;`
  const uint32_t trailing_nop[] = { 0xb4000060u, 0xd2800020u, 0xd65f03c0u, 0xd503201fu };
  arena.reset();
  assert(hex::decompiler::passes::try_emit_arm64_general(
             trailing_nop, 4u, 0x1000ULL, "trail", 5u, 0u, arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(contains(txt, len, "if (x0 != 0) {"));
  assert(contains(txt, len, "    (void)0;\n}"));
}

}  // namespace


void test_sparse_self_recursion_and_trailing_fallback_label() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  // Sparse param x2 (x1 unused) + self-recursive BL + trailing label before CAS fallback
  const uint32_t words[] = {
    0xb4000062u,  // cbz x2, +12 (targets idx 3 CAS fallback at end!)
    0xd1000442u,  // sub x2, x2, #1
    0x97fffffeu,  // bl self
    0x04000000u,  // loc_10000100C: unallocated -> must emit `(void)0; /* arm64 insn ... */`
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  assert(hex::decompiler::passes::try_emit_arm64_general(
             words, 4u, 0x100001000ULL, nullptr, 0u, 0u,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(contains(txt, len, "    sub_100001000(x0, a2, x2);"));
  assert(contains(txt, len, "if (x2 != 0) {"));
  assert(contains(txt, len, "    (void)0; /* arm64 insn 0x4000000 */\n}"));
}


void test_wave23_instructions_and_pass_sync() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  const uint32_t words[] = {
    0x7ea2d420u,  // fabd s0, s1, s2
    0x1e260003u,  // fmov w3, s0
    0x1e270064u,  // fmov s4, w3
    0x1e64c0a5u,  // frintp d5, d5
    0x7a1f00c6u,  // sbcs w6, w6, wzr
    0x0ea008e7u,  // rev64 v7.2s, v7.2s
    0x8b29c908u,  // add x8, x8, w9, sxtw #2
    0xd65f03c0u,  // ret
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  assert(hex::decompiler::passes::try_emit_arm64_general(
             words, 8u, 0x2000ULL, "wave23_ops", 10u, 0u,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(contains(txt, len, "extern double sqrt(double);"));
  assert(contains(txt, len, "__hex_f32_to_u32"));
  assert(contains(txt, len, "__hex_u32_to_f32"));
  assert(contains(txt, len, "ceil(d5)"));
  assert(contains(txt, len, "__ca > __cb"));
  assert(contains(txt, len, "__rv >> 32"));
  assert(contains(txt, len, "(int64_t)(int32_t)x9"));

  arena.reset();
  const uint32_t sync_words[] = {
    0x90000000u,  // adrp x0, #0x1000
    0x94000010u,  // bl +0x40
    0xb4000041u,  // cbz x1, +8 (targets idx 4 -> loc_1010 after RET!)
    0xd65f03c0u,  // ret
    0x91004000u,  // loc_1010: add x0, x0, #0x10 (must NOT emit undeclared global_1010)
    0xd65f03c0u,  // ret
  };
  assert(hex::decompiler::passes::try_emit_arm64_general(
             sync_words, 6u, 0x1000ULL, "adrp_bl_sync", 12u, 0u,
             arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
  assert_parens_balanced(txt, len);
  assert(!contains(txt, len, "global_1010"));
}


void test_wave25_neon_fmov_1word_and_structurizer() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  // 1. 1-word RET
  {
    const uint32_t w1[] = { 0xD65F03C0u };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w1, 1u, 0x100004D3CULL, "ret_only", 8u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
  }
  // 2. Scalar FMOV #imm8 (2-word stub)
  {
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t w2[] = { 0x1E2E1000u, 0xD65F03C0u };  // fmov s0, #1.0; ret
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w2, 2u, 0x100004E00ULL, "fmov_imm", 8u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "d0 = "));
  }
  // 3. NEON vector suite + structured do-while loop (0 gotos)
  {
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t w3[] = {
      0x4F000421u,  // movi v1.4s, #1
      0x6F038402u,  // mvni v2.8h, #0x60
      0x4EA18400u,  // add v0.4s, v0.4s, v1.4s
      0x6E611CE4u,  // bsl v4.16b, v7.16b, v1.16b
      0x6EA08C40u,  // cmeq v0.4s, v2.4s, v0.4s
      0x4EB1B800u,  // addv s0, v0.4s
      0x5EF1B8A0u,  // addp d0, v5.2d
      0x4CDF8820u,  // ld2 {v0.4s, v1.4s}, [x1], #32
      0x6EA5D421u,  // fabd v1.4s, v1.4s, v5.4s
      0x6E218822u,  // frinta v2.4s, v1.4s
      0x4EA1B800u,  // fcvtzs v0.4s, v0.4s
      0x0E617820u,  // fcvtl v0.2d, v1.2s
      0xD1000400u,  // sub x0, x0, #1
      0xB5FFFEA0u,  // cbnz x0, -44 (back to idx 2 -> do { ... } while)
      0xD65F03C0u,  // ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w3, 15u, 0x100005000ULL, "neon_loop", 9u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "do {"));
    assert(contains(txt, len, "} while ("));
    assert(!contains(txt, len, "goto loc_"));
  }
  // 4. Regression checks: AdvSIMD ORR/BIC imm, SSHR #32 no-UB, invalid FMOV/DUP fallthrough
  {
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t w4[] = {
      0x4F001420u,  // orr v0.4s, #0x1
      0x6F001420u,  // bic v0.4s, #0x1
      0x4F200420u,  // sshr v0.4s, v1.4s, #32 (must NOT emit `>> 32`)
      0x9E2E13E0u,  // unallocated FMOV-like word -> fallback comment
      0x0E080420u,  // unallocated DUP Q=0 tz=3 -> fallback comment
      0xD65F03C0u,  // ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w4, 6u, 0x100006000ULL, "round2_reg", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "q0 = q0 | "));
    assert(contains(txt, len, "q0 = q0 & ~"));
    assert(!contains(txt, len, ">> 32"));
    assert(contains(txt, len, "/* arm64 insn 0x9E2E13E0 */"));
    assert(contains(txt, len, "/* arm64 insn 0xE080420 */"));
  }
  // 5. Intra-block write-then-read liveness: must NOT infer spurious arguments
  {
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t w5[] = {
      0xD2800020u,  // mov x0, #1
      0x91000801u,  // add x1, x0, #2
      0xB4000041u,  // cbz x1, +8
      0xD2800060u,  // mov x0, #3
      0xD65F03C0u,  // ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w5, 5u, 0x100007000ULL, "zero_arg_fn", 11u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 zero_arg_fn(void)"));
  }
}

void test_wave26_structurizer_and_stubs() {
  static uint8_t buf[1536 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));

  // (a) Short-circuit || merge (Rule 7) + multi-statement tail return (Rule 5)
  // if (x0 == 0) goto L_ret; if (x1 == 0) goto L_ret; x0 = x0 + x1; return x0;
  // L_ret: x0 = 1; x0 = x0 + 2; return x0;
  {
    arena.reset();
    const uint32_t w[] = {
        0xb40000a0u,  // 0x00: cbz x0, +20 (0x14)
        0xb4000081u,  // 0x04: cbz x1, +16 (0x14)
        0x8b010000u,  // 0x08: add x0, x0, x1
        0xd65f03c0u,  // 0x0c: ret
        0xd503201fu,  // 0x10: nop (keeps L_ret non-fallthrough)
        0xd2800020u,  // 0x14: movz x0, #1
        0x91000800u,  // 0x18: add x0, x0, #2
        0xd65f03c0u,  // 0x1c: ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 8u, 0x100008000ULL, "short_circuit_ret", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "||"));
    assert(!contains(txt, len, "goto "));
  }

  // (b) Loop with continue (Rule 8) + multi-entry do-while (Rule 2)
  // 0x00: cbz x0, +24 (0x18 -> loop_hdr)  -- creates a 2nd ref to loop_hdr
  // 0x04: add x0, x0, #1
  // 0x08: L_hdr: subs x0, x0, #1
  // 0x0c: cbz x1, +8 (0x14 -> L_cont)
  // 0x10: add x2, x2, #1
  // 0x14: L_cont: cbnz x0, -12 (0x08 -> L_hdr)
  // 0x18: ret
  {
    arena.reset();
    const uint32_t w[] = {
        0xb4000040u,  // 0x00: cbz x0, +8 (0x08 -> L_hdr)
        0x91000400u,  // 0x04: add x0, x0, #1
        0xf1000400u,  // 0x08: L_hdr: subs x0, x0, #1
        0xb4000041u,  // 0x0c: cbz x1, +8 (0x14 -> L_cont)
        0x91000442u,  // 0x10: add x2, x2, #1
        0xb5ffffa0u,  // 0x14: L_cont: cbnz x0, -12 (0x08 -> L_hdr)
        0xd65f03c0u,  // 0x18: ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x100009000ULL, "multi_entry_loop", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "do {"));
    assert(contains(txt, len, "} while ("));
  }

  // (c) 2-word and 3-word real stubs (previously rejected by word_count < 4u)
  {
    arena.reset();
    const uint32_t w2[2] = {0xd2800540u, 0xd65f03c0u};  // movz x0, #42; ret
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w2, 2u, 0x10000a000ULL, "stub2", 5u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert((contains(txt, len, "42") || contains(txt, len, "0x2a")) && contains(txt, len, "return "));
  }
}


void test_wave27_fixes_insns_and_structurizer_v3() {
  static uint8_t buf[1536u * 1024u];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  // (1) REV64.2S phase-ordering fix: rev64 v1.2s, v0.2s followed by 128-bit NEON on v0 only (v1 never marked q)
  {
    arena.reset();
    const uint32_t w[] = {
      0x0EA00801u,  // rev64 v1.2s, v0.2s
      0x4EA01C00u,  // mov v0.16b, v0.16b (marks q0 only, NOT q1)
      0xD65F03C0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x100010000ULL, "rev64_phase", 11u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "double d1"));
    assert(!contains(txt, len, "q1 = "));
    assert(contains(txt, len, "__rv >> 32"));
  }

  // (2) LDPSW + FMAX + FNMUL + SBFX + FCSEL + SMULH + UMULH + RETAA + RETAB
  {
    arena.reset();
    const uint32_t w[] = {
      0x69410C02u,  // ldpsw x2, x3, [x0, #8]
      0x1E624820u,  // fmax d0, d1, d2
      0x1E628823u,  // fnmul d3, d1, d2
      0x93442C24u,  // sbfx x4, x1, #4, #8 (immr=4, imms=11)
      0xEB03005Fu,  // cmp x2, x3
      0x1E630C00u,  // fcsel d0, d0, d3, eq
      0x9B427C25u,  // smulh x5, x1, x2
      0x9BC27C26u,  // umulh x6, x1, x2
      0xB4000040u,  // cbz x0, +8 -> retaa
      0xD65F0FFFu,  // retab
      0xD65F0BFFu,  // retaa
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 11u, 0x100011000ULL, "wave27_insns", 12u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(int64_t)*(int32_t *)"));
    assert(contains(txt, len, "(d1 > d2 ? d1 : d2)"));
    assert(contains(txt, len, "-(d1 * d2)"));
    assert(contains(txt, len, "(int64_t)((x1 >> 4) << 56)) >> 56"));
    assert(contains(txt, len, " ? d0 : d3;"));
    assert(contains(txt, len, "(__int128)(int64_t)x1 * (__int128)(int64_t)x2) >> 64"));
    assert(contains(txt, len, "(uint128)x1 * (uint128)x2) >> 64"));
    assert(contains(txt, len, "return "));
    assert(!contains(txt, len, "/* arm64 insn"));
  }

  // (3) Long symbol names (>128 chars and >512 chars safely truncated, not HEX_ERR_UNSUPPORTED)
  {
    arena.reset();
    char name200[201];
    name200[0] = 'f';
    for (uint32_t i = 1u; i < 200u; ++i) name200[i] = 'a';
    name200[200] = '\0';
    const uint32_t w[] = { 0xD2800020u, 0xD65F03C0u };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 2u, 0x100012000ULL, name200, 200u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert(contains(txt, len, name200));

    arena.reset();
    char name600[601];
    name600[0] = 'g';
    for (uint32_t i = 1u; i < 600u; ++i) name600[i] = 'b';
    name600[600] = '\0';
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 2u, 0x100012100ULL, name600, 600u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
  }

  // (4) Structurizer Rule 0b (fallthrough goto deleted) + Rule 0c (DCE after unconditional return)
  {
    arena.reset();
    const uint32_t w[] = {
      0x14000001u,  // 0x00: b +4 (fallthrough to next insn -> Rule 0b deletes!)
      0xD2800020u,  // 0x04: loc_...: mov x0, #1
      0xD65F03C0u,  // 0x08: ret
      0xD2800FA0u,  // 0x0c: mov x0, #125 (unreachable dead code -> Rule 0c deletes!)
      0xD65F03C0u,  // 0x10: ret (unreachable)
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100013000ULL, "rule_0b_0c", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
    assert(!contains(txt, len, "0x7D"));
    assert(!contains(txt, len, "125"));
  }

  // (5) Structurizer Rule 4b / 4c: multi-level if/else block-exit conditional skip
  {
    arena.reset();
    const uint32_t w[] = {
      0xB40000E0u,  // 0x00: cbz x0, +28 (0x1c -> L_end)
      0xB40000C1u,  // 0x04: cbz x1, +24 (0x1c -> L_end)
      0xB40000A2u,  // 0x08: cbz x2, +20 (0x1c -> L_end)
      0x91000400u,  // 0x0c: add x0, x0, #1
      0xB4000063u,  // 0x10: cbz x3, +12 (0x1c -> L_end)
      0x91000800u,  // 0x14: add x0, x0, #2
      0x91000C00u,  // 0x18: add x0, x0, #3
      0xD65F03C0u,  // 0x1c: L_end: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 8u, 0x100014000ULL, "rule_4b_4c", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
  }

  // (6) Structurizer Rule 5b: single-ref cold tail-block inlining
  {
    arena.reset();
    const uint32_t w[] = {
      0xB40000C0u,  // 0x00: cbz x0, +24 (0x18 -> L_cold)
      0x91000400u,  // 0x04: add x0, x0, #1
      0x91000800u,  // 0x08: L_join: add x0, x0, #2
      0x91000C00u,  // 0x0c: add x0, x0, #3
      0xD65F03C0u,  // 0x10: ret
      0xD65F03C0u,  // 0x14: ret (terminator before L_cold)
      0xD28000E0u,  // 0x18: L_cold: mov x0, #7
      0x91001000u,  // 0x1c: add x0, x0, #4
      0x17FFFFFBu,  // 0x20: b -20 (0x08 -> L_join)
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100015000ULL, "rule_5b_cold", 12u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x0 = 7;"));
    assert(!contains(txt, len, "loc_100015018"));
  }

  // (7) Structurizer Rule 8: explicit `continue;` assertion inside a loop (including after an inner loop)
  {
    arena.reset();
    const uint32_t w[] = {
      0xF1000400u,  // 0x00: L_outer: subs x0, x0, #1
      0xD1000421u,  // 0x04: L_inner: sub x1, x1, #1
      0xB5FFFFE1u,  // 0x08: cbnz x1, -4 (0x04 -> L_inner)
      0xB4000042u,  // 0x0c: cbz x2, +8 (0x14 -> L_cont)
      0x91000463u,  // 0x10: add x3, x3, #1
      0xB5FFFF60u,  // 0x14: L_cont: cbnz x0, -20 (0x00 -> L_outer)
      0xD65F03C0u,  // 0x18: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x100016000ULL, "rule_8_continue", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "continue;"));
    assert(!contains(txt, len, "goto "));
  }
}


void test_wave29_structurizer_v4_and_wall_cleanup() {
  static uint8_t buf[1536u * 1024u];
  static uint8_t scratch_buf[1536u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(buf, sizeof(buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  // (1) V4-1: Structured-`if` tail-`goto` -> `if (...) { ... } else { ... }` (0 gotos)
  {
    arena.reset();
    const uint32_t w[] = {
      0xB40000C0u,  // 0x00: cbz x0, +24 (0x18 -> L_cold)
      0x91000400u,  // 0x04: add x0, x0, #1
      0x91000800u,  // 0x08: L_join: add x0, x0, #2
      0x91000C00u,  // 0x0c: add x0, x0, #3
      0xD65F03C0u,  // 0x10: ret
      0xD65F03C0u,  // 0x14: ret (terminator before L_cold)
      0xD28000E0u,  // 0x18: L_cold: mov x0, #7
      0x91001000u,  // 0x1c: add x0, x0, #4
      0x17FFFFFBu,  // 0x20: b -20 (0x08 -> L_join)
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100020000ULL, "v4_if_else", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "} else {"));
    assert(!contains(txt, len, "goto "));
  }

  // (2) V4-2: Generalized single-ref cold tail-block with inner `if-goto` and internal label
  {
    arena.reset();
    const uint32_t w[] = {
      0xB40000A0u,  // 0x00: cbz x0, +20 (0x14 -> L_cold)
      0x91000400u,  // 0x04: add x0, x0, #1
      0x91000800u,  // 0x08: L_join: add x0, x0, #2
      0xD65F03C0u,  // 0x0c: ret
      0xD65F03C0u,  // 0x10: ret (terminator before L_cold)
      0x91000421u,  // 0x14: L_cold: add x1, x1, #1
      0xB4000041u,  // 0x18: cbz x1, +8 (0x20 -> L_inner)
      0x91002800u,  // 0x1c: add x0, x0, #10
      0x91005000u,  // 0x20: L_inner: add x0, x0, #20
      0x17FFFFF9u,  // 0x24: b -28 (0x08 -> L_join)
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100021000ULL, "v4_cold_inner_if", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x0 = x0 + 10;"));
    assert(contains(txt, len, "x0 = x0 + 20;"));
    assert(contains(txt, len, "} else {"));
    assert(!contains(txt, len, "goto "));
  }

  // (3) V4-3: GCC pre-header alt-branch loop rotation (`goto L_hdr; L_alt: ... L_hdr: do { ... if (C) goto L_alt; ... } while (...)`)
  {
    arena.reset();
    const uint32_t w[] = {
      0x14000004u,  // 0x00: b +16 (0x10 -> L_hdr)
      0x91000442u,  // 0x04: L_alt: add x2, x2, #1
      0x91000863u,  // 0x08: add x3, x3, #2
      0xB40000A3u,  // 0x0c: cbz x3, +20 (0x20 -> L_exit)
      0xF1000400u,  // 0x10: L_hdr: subs x0, x0, #1
      0xB4FFFF81u,  // 0x14: cbz x1, -16 (0x04 -> L_alt)
      0x91000484u,  // 0x18: add x4, x4, #1
      0xB5FFFFA0u,  // 0x1c: cbnz x0, -12 (0x10 -> L_hdr)
      0xD65F03C0u,  // 0x20: L_exit: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100022000ULL, "v4_loop_rotate", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "while (1) {"));
    assert(contains(txt, len, "continue;"));
    assert(contains(txt, len, "break;"));
    assert(!contains(txt, len, "goto "));
  }

  // (4) V4-0: Tight emit_arena + separate work_arena (zero extra emit_arena consumption during structurization)
  {
    // text_cap = 131072 + lm_cap = 4096 * sizeof(HexLineMapEntry) = 4096 * 16 = 65536 => ~196608 bytes
    static uint8_t tight_emit_buf[200u * 1024u];
    hex::Arena tight_emit;
    tight_emit.init_fixed(tight_emit_buf, sizeof(tight_emit_buf));
    scratch.reset();
    hex::decompiler::passes::set_general_scratch_arena(&scratch);
    const uint32_t w[] = {
      0xB4000040u,  // cbz x0, +8
      0x91000400u,  // add x0, x0, #1
      0xD65F03C0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x100023000ULL, "v4_tight_arena", 14u, 0u,
               tight_emit, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    hex::decompiler::passes::set_general_scratch_arena(nullptr);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "if (x0 == 0) return x0;"));
    assert(!contains(txt, len, "goto "));
  }

  // (5) Part 2: C11 -Wall cleanup: `__attribute__((unused))` on FP bitcast helpers & no FP self-copy `d0 = d0;`
  {
    arena.reset();
    const uint32_t w[] = {
      0x1E260003u,  // fmov w3, s0 (triggers uses_fp_bitcast)
      0x1E604000u,  // fmov d0, d0 (self-copy: must be suppressed!)
      0x1E604020u,  // fmov d0, d1 (non-self-copy: must still emit `d0 = d1;`)
      0xD65F03C0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x100024000ULL, "v4_wall_cleanup", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__attribute__((unused))"));
    // On-demand FP bitcast helpers: dead fmov w3, s0 is pruned so unused bitcast helpers are omitted
    assert(!contains(txt, len, "d0 = d0;"));
    assert(contains(txt, len, "d0 = d1;"));
  }
}



void test_wave30_structurizer_v5() {
  static uint8_t buf[1536u * 1024u];
  static uint8_t scratch_buf[2560u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(buf, sizeof(buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  auto enc_b = [](int32_t insn_delta) -> uint32_t {
    return 0x14000000u | (static_cast<uint32_t>(insn_delta) & 0x03FFFFFFu);
  };
  auto enc_cbz = [](uint32_t reg, int32_t insn_delta) -> uint32_t {
    return 0xB4000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5u) | (reg & 31u);
  };
  auto enc_cbnz = [](uint32_t reg, int32_t insn_delta) -> uint32_t {
    return 0xB5000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5u) | (reg & 31u);
  };
  auto enc_add_imm = [](uint32_t rd, uint32_t rn, uint32_t imm) -> uint32_t {
    return 0x91000000u | ((imm & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
  };
  auto enc_subs_imm = [](uint32_t rd, uint32_t rn, uint32_t imm) -> uint32_t {
    return 0xF1000000u | ((imm & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
  };
  auto enc_mov_imm = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0xD2800000u | ((imm & 0xFFFFu) << 5u) | (rd & 31u);
  };
  constexpr uint32_t kRet = 0xD65F03C0u;
  constexpr uint32_t kBrk = 0xD4200000u;

  // (1) V5-0: work_arena reset before structurize_c_body allows tight separate scratch arena
  {
    static uint8_t tiny_scratch_buf[320u * 1024u];
    hex::Arena tiny_scratch;
    tiny_scratch.init_fixed(tiny_scratch_buf, sizeof(tiny_scratch_buf));
    arena.reset();
    hex::decompiler::passes::set_general_scratch_arena(&tiny_scratch);
    const uint32_t w[] = {
      enc_cbz(0u, 3),            // 0: cbz x0, -> 3
      enc_add_imm(0u, 0u, 1u),   // 1: add x0, x0, #1
      kRet,                      // 2: ret
      enc_mov_imm(0u, 9u),       // 3: mov x0, #9
      kRet,                      // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100030000ULL, "v5_0_arena_reset", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    hex::decompiler::passes::set_general_scratch_arena(nullptr);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
  }

  // (2) V5-1a: __builtin_trap() terminator + Rule 5 folding of kind==4u synthesized return block
  {
    arena.reset();
    const uint32_t w[] = {
      enc_cbz(0u, 6),            // 0: cbz x0, -> 6 (L_trap)
      enc_cbz(1u, 3),            // 1: cbz x1, -> 4 (L_mid)
      enc_add_imm(0u, 0u, 1u),   // 2: add x0, x0, #1
      kRet,                      // 3: ret
      enc_add_imm(0u, 0u, 2u),   // 4: L_mid: add x0, x0, #2
      enc_b(2),                  // 5: b -> 7 (L_ep)
      kBrk,                      // 6: L_trap: brk #0 (__builtin_trap())
      enc_add_imm(0u, 0u, 5u),   // 7: L_ep: add x0, x0, #5
      kRet,                      // 8: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100031000ULL, "v5_1_trap_kind4", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__builtin_trap();"));
    assert(!contains(txt, len, "goto "));
  }

  // (3) V5-1b: Rule 5 post-Rule-4c fallback (1-ref multi-stmt fallthrough epilogue jumped to from inside a loop)
  {
    arena.reset();
    const uint32_t w[] = {
      enc_subs_imm(0u, 0u, 1u),  // 0: L_lp: subs x0, x0, #1
      enc_cbz(1u, 3),            // 1: cbz x1, -> 4 (L_ep: 1-ref fallthrough epilogue!)
      enc_cbnz(0u, -2),          // 2: cbnz x0, -> 0 (L_lp)
      enc_add_imm(0u, 0u, 10u),  // 3: add x0, x0, #10 (non-terminator before L_ep!)
      enc_add_imm(0u, 0u, 20u),  // 4: L_ep: add x0, x0, #20
      enc_add_imm(0u, 0u, 30u),  // 5: add x0, x0, #30
      kRet,                      // 6: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x100031500ULL, "v5_1_r5_fallback", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "do {"));
    assert(!contains(txt, len, "goto "));
  }

  // (4) V5-2a: Rule 1 has_cross_entry guard (must NOT trap shared label inside while(1)) + multi-ref Rule 1
  {
    arena.reset();
    // Shared label L_shared inside Rule 1 body referenced from before `goto L_cond`:
    // 0: cbz x2, -> 3 (L_shared)
    // 1: b -> 5 (L_cond)
    // 2: L_body: add x0, x0, #1
    // 3: L_shared: add x0, x0, #2
    // 4: add x0, x0, #3
    // 5: L_cond: subs x1, x1, #1
    // 6: cbnz x1, -> 2 (L_body)
    // 7: ret
    const uint32_t w_guard[] = {
      enc_cbz(2u, 3),            // 0: cbz x2, -> 3 (L_shared)
      enc_b(4),                  // 1: b -> 5 (L_cond)
      enc_add_imm(0u, 0u, 1u),   // 2: L_body: add x0, x0, #1
      enc_add_imm(0u, 0u, 2u),   // 3: L_shared: add x0, x0, #2
      enc_add_imm(0u, 0u, 3u),   // 4: add x0, x0, #3
      enc_subs_imm(1u, 1u, 1u),  // 5: L_cond: subs x1, x1, #1
      enc_cbnz(1u, -4),          // 6: cbnz x1, -> 2 (L_body)
      kRet,                      // 7: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_guard, 8u, 0x100032000ULL, "v5_2_r1_cross_guard", 19u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    // Rule 1 MUST NOT have fired (would have converted `b L_cond` into `while (1) {` trapping L_shared).
    assert(!contains(txt, len, "while (1) {"));

    // Multi-ref Rule 1: external entry to L_cond before `b L_cond`, no ref inside (b, e]:
    arena.reset();
    const uint32_t w_multi[] = {
      enc_cbz(2u, 5),            // 0: cbz x2, -> 5 (L_cond)
      enc_add_imm(0u, 0u, 9u),   // 1: add x0, x0, #9
      enc_b(3),                  // 2: b -> 5 (L_cond)
      enc_add_imm(0u, 0u, 1u),   // 3: L_body: add x0, x0, #1
      enc_add_imm(3u, 3u, 1u),   // 4: add x3, x3, #1
      enc_subs_imm(1u, 1u, 1u),  // 5: L_cond: subs x1, x1, #1
      enc_cbnz(1u, -3),          // 6: cbnz x1, -> 3 (L_body)
      kRet,                      // 7: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_multi, 8u, 0x100032100ULL, "v5_2_r1_multiref", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "while (1) {"));
    assert(!contains(txt, len, "goto "));
  }

  // (5) V5-3a: GCC Latch-Before-Header Loop Un-Rotation
  {
    arena.reset();
    // 0: b -> 4 (L_hdr)
    // 1: L_latch: add x2, x2, #1
    // 2: add x3, x3, #2
    // 3: subs x0, x0, #1
    // 4: L_hdr: add x4, x4, #1
    // 5: cbz x1, -> 7 (L_exit)
    // 6: cbnz x0, -> 1 (L_latch)
    // 7: L_exit: ret
    const uint32_t w[] = {
      enc_b(4),                  // 0: b -> 4 (L_hdr)
      enc_add_imm(2u, 2u, 1u),   // 1: L_latch: add x2, x2, #1
      enc_add_imm(3u, 3u, 2u),   // 2: add x3, x3, #2
      enc_subs_imm(0u, 0u, 1u),  // 3: subs x0, x0, #1
      enc_add_imm(4u, 4u, 1u),   // 4: L_hdr: add x4, x4, #1
      enc_cbz(1u, 2),            // 5: cbz x1, -> 7 (L_exit)
      enc_cbnz(0u, -5),          // 6: cbnz x0, -> 1 (L_latch)
      kRet,                      // 7: L_exit: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 8u, 0x100033000ULL, "v5_3a_latch_unrot", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "while (1) {"));
    assert(contains(txt, len, "break;"));
    assert(!contains(txt, len, "goto "));
  }

  // (6) V5-3b: Loop-Header Back-Edge -> `continue;` (converts do-while(W) to while(1) + break)
  {
    arena.reset();
    // 0: cbz x4, -> 5 (L_after) -- wraps 1..4 in `if (x4 != 0) { ... }` (depth 1)
    // 1: L_hdr: subs x0, x0, #1
    // 2: cbz x2, -> 6 (L_cold)  -- Rule 5b inlines `L_cold` into `if (x2 == 0) { x3 += 1; goto L_hdr; }`
    // 3: add x1, x1, #1
    // 4: cbnz x0, -> 1 (L_hdr)  -- Rule 2 forms `L_hdr: do { ... } while (x0 != 0);` at depth 1
    // 5: L_after: ret
    // 6: L_cold: add x3, x3, #1 -- depth 0 cold tail targeting L_hdr
    // 7: b -> 1 (L_hdr)         -- V5-3b converts `do-while` -> `while (1)` + `continue;` + `break;`!
    const uint32_t w[] = {
      enc_cbz(4u, 5),            // 0: cbz x4, -> 5 (L_after)
      enc_subs_imm(0u, 0u, 1u),  // 1: L_hdr: subs x0, x0, #1
      enc_cbz(2u, 5),            // 2: cbz x2, -> 7 (L_cold)
      enc_add_imm(1u, 1u, 1u),   // 3: add x1, x1, #1
      enc_cbnz(0u, -3),          // 4: cbnz x0, -> 1 (L_hdr)
      enc_add_imm(4u, 4u, 7u),   // 5: L_after: add x4, x4, #7
      kRet,                      // 6: ret
      enc_add_imm(3u, 3u, 1u),   // 7: L_cold: add x3, x3, #1
      enc_b(-7),                 // 8: b -> 1 (L_hdr)
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100033500ULL, "v5_3b_hdr_continue", 18u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "while (1) {"));
    assert(contains(txt, len, "continue;"));
    assert(contains(txt, len, "break;"));
    assert(!contains(txt, len, "goto "));
  }

  // (7) V5-4: Post-`if-else` Short-Tail Sinking (`std::function` pattern)
  {
    arena.reset();
    // 0: cbz x0, -> 5 (L_else)
    // 1: add x3, x3, #1
    // 2: cbz x1, -> 8 (L_join)   -- skips <S> inside then branch!
    // 3: add x0, x0, #10         -- <A>
    // 4: b -> 6 (L_after_if)
    // 5: L_else: add x0, x0, #20 -- <B>
    // 6: L_after_if: add x2, x2, #7 -- <S> (post-if-else short tail before L_join)
    // 7: add x2, x2, #8             -- <S>
    // 8: L_join: add x0, x0, #1
    // 9: ret
    const uint32_t w[] = {
      enc_cbz(0u, 5),            // 0: cbz x0, -> 5 (L_else)
      enc_add_imm(3u, 3u, 1u),   // 1: add x3, x3, #1
      enc_cbz(1u, 6),            // 2: cbz x1, -> 8 (L_join)
      enc_add_imm(0u, 0u, 10u),  // 3: add x0, x0, #10
      enc_b(2),                  // 4: b -> 6 (L_after_if)
      enc_add_imm(0u, 0u, 20u),  // 5: L_else: add x0, x0, #20
      enc_add_imm(2u, 2u, 7u),   // 6: L_after_if: add x2, x2, #7
      enc_add_imm(2u, 2u, 8u),   // 7: add x2, x2, #8
      enc_add_imm(0u, 0u, 1u),   // 8: L_join: add x0, x0, #1
      kRet,                      // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100034000ULL, "v5_4_tail_sink", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "} else {"));
    assert(!contains(txt, len, "goto "));
  }

  // (8) V5-5: `else`-skipping in Rule 4b & multi-level V4-1
  {
    arena.reset();
    // 0: cbz x0, -> 5 (L_else)
    // 1: cbz x1, -> 7 (L_after)  -- inside `then`, skips past `} else { ... }` to L_after!
    // 2: add x0, x0, #1
    // 3: add x0, x0, #2
    // 4: b -> 7 (L_after)
    // 5: L_else: add x0, x0, #9
    // 6: add x0, x0, #10
    // 7: L_after: add x0, x0, #100
    // 8: ret
    const uint32_t w[] = {
      enc_cbz(0u, 5),            // 0: cbz x0, -> 5 (L_else)
      enc_cbz(1u, 6),            // 1: cbz x1, -> 7 (L_after)
      enc_add_imm(0u, 0u, 1u),   // 2: add x0, x0, #1
      enc_add_imm(0u, 0u, 2u),   // 3: add x0, x0, #2
      enc_b(3),                  // 4: b -> 7 (L_after)
      enc_add_imm(0u, 0u, 9u),   // 5: L_else: add x0, x0, #9
      enc_add_imm(0u, 0u, 10u),  // 6: add x0, x0, #10
      enc_subs_imm(2u, 2u, 1u),  // 7: L_after: subs x2, x2, #1 (loop at L_after -> not an epilogue!)
      enc_cbnz(2u, -1),          // 8: cbnz x2, -> 7
      kRet,                      // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100035000ULL, "v5_5_else_skip", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "} else {"));
    assert(!contains(txt, len, "goto "));
  }

  // (9) V5-6: Small multi-ref cold tail duplication (2 <= refs <= 6, 1..6 straight stmts ending in goto)
  {
    arena.reset();
    // 0: cbz x0, -> 7 (L_cold)
    // 1: add x0, x0, #1
    // 2: cbz x1, -> 7 (L_cold)
    // 3: add x0, x0, #2
    // 4: L_join: add x0, x0, #3
    // 5: add x0, x0, #4
    // 6: ret
    // 7: L_cold: mov x0, #42     -- 2 refs, preceded by ret, ends in b L_join!
    // 8: add x0, x0, #5
    // 9: b -> 4 (L_join)
    const uint32_t w[] = {
      enc_cbz(0u, 7),            // 0: cbz x0, -> 7 (L_cold)
      enc_add_imm(0u, 0u, 1u),   // 1: add x0, x0, #1
      enc_cbz(1u, 5),            // 2: cbz x1, -> 7 (L_cold)
      enc_add_imm(0u, 0u, 2u),   // 3: add x0, x0, #2
      enc_add_imm(0u, 0u, 3u),   // 4: L_join: add x0, x0, #3
      enc_add_imm(0u, 0u, 4u),   // 5: add x0, x0, #4
      kRet,                      // 6: ret
      enc_mov_imm(0u, 42u),      // 7: L_cold: mov x0, #42
      enc_add_imm(0u, 0u, 5u),   // 8: add x0, x0, #5
      enc_b(-5),                 // 9: b -> 4 (L_join)
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100036000ULL, "v5_6_multiref_cold", 18u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x0 = 42;"));
    assert(!contains(txt, len, "loc_10003601C"));
    assert(!contains(txt, len, "goto "));
  }
}

void test_wave31_zero_goto_state_machine() {
  static uint8_t buf[1536u * 1024u];
  static uint8_t scratch_buf[2560u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(buf, sizeof(buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  auto enc_b = [](int32_t insn_delta) -> uint32_t {
    return 0x14000000u | (static_cast<uint32_t>(insn_delta) & 0x03FFFFFFu);
  };
  auto enc_cbz = [](uint32_t reg, int32_t insn_delta) -> uint32_t {
    return 0xB4000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5u) | (reg & 31u);
  };
  auto enc_cbnz = [](uint32_t reg, int32_t insn_delta) -> uint32_t {
    return 0xB5000000u | ((static_cast<uint32_t>(insn_delta) & 0x7FFFFu) << 5u) | (reg & 31u);
  };
  auto enc_add_imm = [](uint32_t rd, uint32_t rn, uint32_t imm) -> uint32_t {
    return 0x91000000u | ((imm & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
  };
  auto enc_subs_imm = [](uint32_t rd, uint32_t rn, uint32_t imm) -> uint32_t {
    return 0xD1000000u | ((imm & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
  };
  constexpr uint32_t kRet = 0xD65F03C0u;

  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  // (1) Mode 1: Irreducible CFG (cross-entry gotos at loop_depth==0) with intact structured do-while loop.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      enc_cbz(2u, 5),            // 0: cbz x2, -> 5 (L_shared)
      enc_b(6),                  // 1: b -> 7 (L_cond)
      enc_add_imm(0u, 0u, 1u),   // 2: L_body: add x0, x0, #1
      enc_subs_imm(4u, 4u, 1u),  // 3: L_inner: subs x4, x4, #1
      enc_cbnz(4u, -1),          // 4: cbnz x4, -> 3 (intact do-while loop!)
      enc_add_imm(0u, 0u, 2u),   // 5: L_shared: add x0, x0, #2
      enc_add_imm(0u, 0u, 3u),   // 6: add x0, x0, #3
      enc_subs_imm(1u, 1u, 1u),  // 7: L_cond: subs x1, x1, #1
      enc_cbnz(1u, -6),          // 8: cbnz x1, -> 2 (L_body)
      kRet,                      // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100040000ULL, "w31_mode1_irred", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
    assert(contains(txt, len, "unsigned int __hex_state = 0u;"));
    assert(contains(txt, len, "while (__hex_state != 0xFFFFFFFFu) {"));
    assert(contains(txt, len, "switch (__hex_state) {"));
    // Mode 1 preserves the intact inner do-while loop!
    assert(contains(txt, len, "do {"));
    assert(contains(txt, len, "} while ("));
  }

  // (2) Mode 2: Multi-level loop exit (residual goto inside inner loop -> loop_depth > 0 -> flat state machine).
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      enc_subs_imm(0u, 0u, 1u),  // 0: L_outer: subs x0, x0, #1
      enc_subs_imm(1u, 1u, 1u),  // 1: L_inner: subs x1, x1, #1
      enc_cbz(2u, 4),            // 2: cbz x2, -> 6 (L_mid: 2-level loop exit!)
      enc_cbnz(1u, -2),          // 3: cbnz x1, -> 1 (L_inner)
      enc_add_imm(3u, 3u, 1u),   // 4: add x3, x3, #1
      enc_cbnz(0u, -5),          // 5: cbnz x0, -> 0 (L_outer)
      enc_add_imm(0u, 0u, 10u),  // 6: L_mid: add x0, x0, #10
      enc_subs_imm(5u, 5u, 1u),  // 7: L_tail: subs x5, x5, #1
      enc_cbnz(5u, -1),          // 8: cbnz x5, -> 7 (L_tail)
      kRet,                      // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100041000ULL, "w31_mode2_multilevel", 20u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
    assert(contains(txt, len, "unsigned int __hex_state = 0u;"));
    assert(contains(txt, len, "switch (__hex_state) {"));
    // Mode 2 flattened from pristine tb.data -> no do-while left!
    assert(!contains(txt, len, "do {"));
  }

  // (3) Regression check: Structurizer v5 zero-goto functions STILL emit ZERO `switch (__hex_state)` (pure idiomatic C).
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      enc_subs_imm(0u, 0u, 1u),  // 0: L_outer: subs x0, x0, #1
      enc_cbz(1u, 2),            // 1: cbz x1, -> 3 (L_cont)
      enc_add_imm(2u, 2u, 1u),   // 2: add x2, x2, #1
      enc_cbnz(0u, -3),          // 3: L_cont: cbnz x0, -> 0 (L_outer)
      kRet,                      // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100042000ULL, "w31_idiomatic_untouched", 23u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
    assert(!contains(txt, len, "switch (__hex_state)"));
    assert(contains(txt, len, "do {"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_wave32_readability_upgrades() {
  alignas(16) static uint8_t scratch_buf[512u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  // (1) P0: Fused cmp w1, #0 + b.le, cmp x0, x20 + b.eq, tst x0, #1 + b.eq, fcmp d1, d0 + b.mi -> ZERO __hex_nzcv!
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x7100003Fu,  // 0: cmp w1, #0
      0x5400010Du,  // 1: b.le +32 -> 9 (ret)
      0xEB14001Fu,  // 2: cmp x0, x20
      0x540000C0u,  // 3: b.eq +24 -> 9 (ret)
      0xF240001Fu,  // 4: tst x0, #1
      0x54000080u,  // 5: b.eq +16 -> 9 (ret)
      0x1E602020u,  // 6: fcmp d1, d0
      0x54000044u,  // 7: b.mi +8 -> 9 (ret)
      0x91000400u,  // 8: add x0, x0, #1
      kRet,         // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100050000ULL, "w32_fused_cmp", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "(int32_t)x1 <= 0"));
    assert(contains(txt, len, "x0 != x20") || contains(txt, len, "x0 == x20"));
    assert(contains(txt, len, "(x0 & 1) != 0") || contains(txt, len, "(x0 & 1) == 0"));
    assert(contains(txt, len, "d1 < d0"));
  }

  // (2) P0 Soundness: FCMP + b.le fuses with NaN-exact !(d1 > d0) and zero __hex_nzcv.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x1E602020u,  // 0: fcmp d1, d0
      0x5400004Du,  // 1: b.le +8 -> 3 (ret)
      0x91000400u,  // 2: add x0, x0, #1
      kRet,         // 3: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x100051000ULL, "w32_fcmp_nan_le", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "!(d1 > d0)") || contains(txt, len, "d1 > d0"));
    assert(!contains(txt, len, "d1 <= d0"));
  }

  // (3) P0: State-machine /* entry 0x... */ and /* block 0x... */ comments in Mode 1 & Mode 2.
  {
    arena.reset();
    scratch.reset();
    auto enc_cbz = [](uint32_t rt, int32_t off_insns) -> uint32_t {
      return 0xB4000000u | ((static_cast<uint32_t>(off_insns) & 0x7FFFFu) << 5u) | (rt & 31u);
    };
    auto enc_cbnz = [](uint32_t rt, int32_t off_insns) -> uint32_t {
      return 0xB5000000u | ((static_cast<uint32_t>(off_insns) & 0x7FFFFu) << 5u) | (rt & 31u);
    };
    auto enc_b = [](int32_t off_insns) -> uint32_t {
      return 0x14000000u | (static_cast<uint32_t>(off_insns) & 0x03FFFFFFu);
    };
    auto enc_add_imm = [](uint32_t rd, uint32_t rn, uint32_t imm12) -> uint32_t {
      return 0x91000000u | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
    };
    auto enc_subs_imm = [](uint32_t rd, uint32_t rn, uint32_t imm12) -> uint32_t {
      return 0xF1000000u | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
    };
    const uint32_t w[] = {
      enc_cbz(2u, 5),            // 0: cbz x2, -> 5
      enc_b(6),                  // 1: b -> 7
      enc_add_imm(0u, 0u, 1u),   // 2: L_body
      enc_subs_imm(4u, 4u, 1u),  // 3: L_inner
      enc_cbnz(4u, -1),          // 4: cbnz x4, -> 3
      enc_add_imm(0u, 0u, 2u),   // 5: L_shared
      enc_add_imm(0u, 0u, 3u),   // 6
      enc_subs_imm(1u, 1u, 1u),  // 7: L_cond
      enc_cbnz(1u, -6),          // 8: cbnz x1, -> 2
      kRet,                      // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100052000ULL, "w32_sm_comments", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "goto "));
    assert(contains(txt, len, "case 0u: /* entry 0x100052000 */"));
    assert(contains(txt, len, "/* block 0x100052"));
  }

  // (4) P1: Micro-peepholes (no (uint32_t)(uint32_t), no (int)(int32_t)x0, no >> 0, no (0ULL + 1ULL)) + grouped x8..x30 decls.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x2B020028u,  // 0: adds w8, w1, w2 (shifted reg, rd=8 -> emits __cb without duplicate (uint32_t)(uint32_t))
      0x91000509u,  // 1: add x9, x8, #1
      0x91000533u,  // 2: add x19, x9, #1
      0x91000674u,  // 3: add x20, x19, #1
      0x36000060u,  // 4: tbz w0, #0, +12 -> 7
      0x7100001Fu,  // 5: cmp w0, #0
      0x1A9F17E0u,  // 6: cset w0, eq (csinc w0, wzr, wzr, ne -> 1ULL, not (0ULL + 1ULL))
      0x0B140000u,  // 7: add w0, w0, w20 (32-bit write to w0 -> returns int32)
      kRet,         // 8: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100053000ULL, "w32_peepholes", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "(uint32_t)(uint32_t)"));
    assert(!contains(txt, len, "(int)(int32_t)x0"));
    assert(contains(txt, len, "return (int32_t)x0;") || contains(txt, len, "return x0;"));
    assert(!contains(txt, len, ">> 0)"));
    assert(contains(txt, len, "(x0 & 1ULL)"));
    assert(!contains(txt, len, "(0ULL + 1ULL)"));
    assert(contains(txt, len, "1ULL"));
    assert(contains(txt, len, "uint64 x8 = 0, x19 = 0, x20 = 0;"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_wave33_track_a_readability() {
  alignas(16) static uint8_t scratch_buf[512u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  // (1) A1: Non-adjacent CMP & FCMP fusion across non-clobbering instructions (gap = 3)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xEB01001Fu,  // 0: cmp x0, x1
      0x91000442u,  // 1: add x2, x2, #1 (non-clobbering)
      0x91000863u,  // 2: add x3, x3, #2 (non-clobbering)
      0x540000C0u,  // 3: b.eq +24 -> 9 (ret)
      0x1E612000u,  // 4: fcmp d0, d1
      0x91000484u,  // 5: add x4, x4, #1 (non-clobbering)
      0xD28000E5u,  // 6: mov x5, #7 (non-clobbering)
      0x54000044u,  // 7: b.mi +8 -> 9 (ret)
      0x91000400u,  // 8: add x0, x0, #1
      kRet,         // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100060000ULL, "w33_a1_nonadj", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "x0 == x1") || contains(txt, len, "x0 != x1"));
    assert(contains(txt, len, "d0 < d1"));
  }

  // (2) A1 Pre-clobber snapshot: Clobbering operand or crossing BL snapshots into __cc_0 with zero __hex_nzcv
  {
    arena.reset();
    scratch.reset();
    const uint32_t w_clob[] = {
      0xEB01001Fu,  // 0: cmp x0, x1
      0x91000400u,  // 1: add x0, x0, #1 (clobbers x0!)
      0x54000040u,  // 2: b.eq +8 -> 4 (ret)
      0x91000442u,  // 3: add x2, x2, #1
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_clob, 5u, 0x100061000ULL, "w33_a1_clobber", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "int __cc_0 = 0;"));
    assert(contains(txt, len, "__cc_0 = (x0 == x1);"));

    arena.reset();
    scratch.reset();
    const uint32_t w_call[] = {
      0xEB01001Fu,  // 0: cmp x0, x1
      0x94000010u,  // 1: bl +0x40 (call snapshots before BL!)
      0x54000040u,  // 2: b.eq +8 -> 4 (ret)
      0x91000442u,  // 3: add x2, x2, #1
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_call, 5u, 0x100061100ULL, "w33_a1_call", 11u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "__cc_0 = (x0 == x1);"));
  }

  // (3) A2: SUBS/ADDS (rd < 31) Z/N-flag fusion for EQ/NE/MI/PL + soundness guard for LT & clobber
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xF1000400u,  // 0: subs x0, x0, #1
      0x91000442u,  // 1: add x2, x2, #1 (non-clobbering)
      0x540000A1u,  // 2: b.ne +20 -> 7 (ret)
      0x2B020023u,  // 3: adds w3, w1, w2
      0x54000064u,  // 4: b.mi +12 -> 7 (ret)
      0x91000400u,  // 5: add x0, x0, #1
      0x8B030000u,  // 6: add x0, x0, x3
      kRet,         // 7: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 8u, 0x100062000ULL, "w33_a2_addsub_zn", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "x0 = x0 - 1;"));
    assert(contains(txt, len, "x3 = (uint32_t)(x1 + (uint32_t)x2);"));
    assert(contains(txt, len, "(int32_t)x3 < 0") || contains(txt, len, "(int32_t)((uint32_t)x1 + (uint32_t)x2) < 0"));

    // Pre-op snapshot: SUBS x0, x0, #1 + b.lt evaluates ((int64_t)x0 < 1) before x0 = x0 - 1
    arena.reset();
    scratch.reset();
    const uint32_t w_lt[] = {
      0xF1000400u,  // 0: subs x0, x0, #1
      0x5400004Bu,  // 1: b.lt +8 -> 3 (ret)
      0x91000442u,  // 2: add x2, x2, #1
      kRet,         // 3: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_lt, 4u, 0x100062100ULL, "w33_a2_lt_guard", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "__cc_0 = ((int64_t)x0 < 1);"));
    assert(contains(txt, len, "x0 = x0 - 1;"));
  }

  // (4) A3: CCMP/CCMN + adjacent single-use consumer short-circuit fusion (&& and ||, outer fused & outer __hex_nzcv)
  {
    // (4a) else_val == false -> ((outer) && (inner)), ZERO __hex_nzcv
    arena.reset();
    scratch.reset();
    const uint32_t w_and[] = {
      0xF100001Fu,  // 0: cmp x0, #0
      0xFA451824u,  // 1: ccmp x1, #5, #4, ne (if x0!=0 cmp(x1,5) else Z=1)
      0x54000041u,  // 2: b.ne +8 -> 4 (ret) -- eval_nzcv_imm(4, NE) = false -> &&
      0x91000400u,  // 3: add x0, x0, #1
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_and, 5u, 0x100063000ULL, "w33_a3_ccmp_and", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "&&"));
    assert(contains(txt, len, "x0 != 0"));
    assert(contains(txt, len, "x1 != 5"));

    // (4b) else_val == true -> (!(outer) || (inner)), ZERO __hex_nzcv
    arena.reset();
    scratch.reset();
    const uint32_t w_or[] = {
      0xF100001Fu,  // 0: cmp x0, #0
      0xFA451824u,  // 1: ccmp x1, #5, #4, ne (if x0!=0 cmp(x1,5) else Z=1)
      0x54000040u,  // 2: b.eq +8 -> 4 (ret) -- eval_nzcv_imm(4, EQ) = true -> ||
      0x91000400u,  // 3: add x0, x0, #1
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_or, 5u, 0x100063100ULL, "w33_a3_ccmp_or", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "||"));
    assert(contains(txt, len, "!(x0 != 0)"));
    assert(contains(txt, len, "x1 == 5"));

    // (4c) Outer clobbered CMP snapshots into __cc_0 + CCMP + CSEL -> zero __hex_nzcv
    arena.reset();
    scratch.reset();
    const uint32_t w_nzcv[] = {
      0xF100041Fu,  // 0: cmp x0, #1
      0x91000400u,  // 1: add x0, x0, #1 (clobbers x0 -> outer CMP snapshots __cc_0)
      0xFA420820u,  // 2: ccmp x1, #2, #0, eq (if Z==1 cmp(x1,2) else 0)
      0x9A840062u,  // 3: csel x2, x3, x4, eq
      0xAA0203E0u,  // 4: mov x0, x2
      kRet,         // 5: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_nzcv, 6u, 0x100063200ULL, "w33_a3_ccmp_csel", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "__cc_0 = (x0 == 1);"));
    assert(contains(txt, len, "((__cc_0) && (x1 == 2)) ? x3 : x4;"));

    // (4d) Multi-consumer CCMP (cset w2, eq + b.eq) snapshots into __cc_0 -> zero __hex_nzcv
    arena.reset();
    scratch.reset();
    const uint32_t w_live[] = {
      0xF100001Fu,  // 0: cmp x0, #0
      0xFA451824u,  // 1: ccmp x1, #5, #4, ne
      0x1A9F17E2u,  // 2: cset w2, eq
      0x54000040u,  // 3: b.eq +8 -> 5 (ret)
      0x91000400u,  // 4: add x0, x0, #1
      kRet,         // 5: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_live, 6u, 0x100063300ULL, "w33_a3_ccmp_live", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "__cc_0 = ("));
  }

  // (5) A4: SXTW cast cleanup, unified (uint64)(int64_t)(int32_t), zero-offset deref, and CSET bool cleanup
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x93407C20u,  // 0: sxtw x0, w1
      0x8B21C800u,  // 1: add x0, x0, w1, sxtw #2
      0xF9400002u,  // 2: ldr x2, [x0]
      0xF9000002u,  // 3: str x2, [x0]
      0x7100001Fu,  // 4: cmp w0, #0
      0x1A9F17E3u,  // 5: cset w3, eq (csinc w3, wzr, wzr, ne -> (uint64)((uint32_t)x0 == 0))
      0x1E612000u,  // 6: fcmp d0, d1
      0x1A9FC7E4u,  // 7: cset w4, le (csinc w4, wzr, wzr, gt -> NaN-safe (uint64)(!(d0 > d1)))
      0x8B030080u,  // 8: add x0, x4, x3
      kRet,         // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100064000ULL, "w33_a4_cleanups", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "(int32_t)(uint32_t)"));
    assert(contains(txt, len, "x0 = (int64_t)(int32_t)x1;"));
    assert(contains(txt, len, "x0 = x0 + ((uint64_t)(int64_t)(int32_t)x1 << 2);"));
    assert(contains(txt, len, "x2 = *(uint64 *)x0;"));
    assert(contains(txt, len, "*(uint64 *)x0 = x2;"));
    assert(!contains(txt, len, "((uintptr_t)(x0))"));
    assert(!contains(txt, len, "? 0ULL : 1ULL"));
    assert(contains(txt, len, "x3 = ((uint32_t)x0 == 0);"));
    assert(contains(txt, len, "x4 = (!(d0 > d1));"));
    assert(!contains(txt, len, "d0 <= d1"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_track2_movk_folding_and_dead_fp_sync() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) 64-bit MOVZ + MOVK + MOVK folds to 0x6FC23AC00ULL
  {
    arena.reset();
    const uint32_t w[] = {
      0xD2958001u,  // movz x1, #0xAC00
      0xF2BF8461u,  // movk x1, #0xFC23, lsl #16
      0xF2C000C1u,  // movk x1, #0x0006, lsl #32
      0x8B010000u,  // add x0, x0, x1
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100070000ULL, "t2_movk_64", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x1 = 0x6FC23AC00ULL;"));
    assert(!contains(txt, len, "(x1 & 0x"));
  }

  // (2) 32-bit MOVZ w8 + MOVK w8, 64-bit MOVN + MOVK, and 32-bit MOVN + MOVK fold accurately
  {
    arena.reset();
    const uint32_t w[] = {
      0x528ACF08u,  // movz w8, #0x5678
      0x72A24688u,  // movk w8, #0x1234, lsl #16 -> 0x12345678
      0x92801FE9u,  // movn x9, #0x00FF (~0xFF = 0xFFFFFFFFFFFFFF00)
      0xF2A24689u,  // movk x9, #0x1234, lsl #16 -> 0xFFFFFFFF1234FF00ULL
      0x1280002Au,  // movn w10, #0x0001 (0xFFFFFFFE)
      0x72B579AAu,  // movk w10, #0xABCD, lsl #16 -> 0xABCDFFFE
      0x8B080120u,  // add x0, x9, x8
      0x8B0A0000u,  // add x0, x0, x10
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100071000ULL, "t2_movk_32_movn", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x8 = 0x12345678;"));
    assert(contains(txt, len, "x9 = 0xFFFFFFFF1234FF00ULL;"));
    assert(contains(txt, len, "x10 = 0xABCDFFFE;"));
    assert(!contains(txt, len, "(x8 & 0x"));
    assert(!contains(txt, len, "(x9 & 0x"));
    assert(!contains(txt, len, "(x10 & 0x"));
  }

  // (3) MOVK that is a branch target (is_label[j] != 0) MUST NOT fold into preceding MOVZ
  {
    arena.reset();
    const uint32_t w[] = {
      0xB4000040u,  // cbz x0, +8 -> idx 2 (MOVK)
      0xD2958001u,  // movz x1, #0xAC00
      0xF2BF8461u,  // loc: movk x1, #0xFC23, lsl #16
      0xAA0103E0u,  // mov x0, x1
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100072000ULL, "t2_movk_label", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x1 = 0xAC00;"));
    assert(contains(txt, len, "x1 = (x1 & 0xFFFFFFFF0000FFFFULL) | 0xFC230000ULL;"));
    assert(!contains(txt, len, "0xFC23AC00"));
  }

  // (4a) Dead emit_sync_q_to_d omitted when d0 is never read and function returns uint64
  {
    arena.reset();
    const uint32_t w[] = {
      0x1E6E1000u,  // fmov d0, #1.0 (marks fp_used & fp_written, but NOT fp_read)
      0x3DC00000u,  // ldr q0, [x0] (would emit dead sync d0 = __hex_u64_to_f64((uint64_t)q0))
      0x3D800020u,  // str q0, [x1]
      0xD2800540u,  // mov x0, #42 (returns uint64)
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100073000ULL, "t2_dead_fp_sync", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 t2_dead_fp_sync("));
    assert(!contains(txt, len, "__hex_u64_to_f64((uint64_t)q0)"));
    assert(!contains(txt, len, "__hex_u32_to_f32((uint32_t)q0)"));
  }

  // (4b) Live emit_sync_q_to_d preserved when d0 is read (fadd d0, d0, d1)
  {
    arena.reset();
    const uint32_t w[] = {
      0x3DC00000u,  // ldr q0, [x0]
      0x1E612800u,  // fadd d0, d0, d1 (marks fp_read for d0 and d1)
      0x9E660000u,  // fmov x0, d0
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x100073100ULL, "t2_live_fp_read", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "d0 = __hex_u64_to_f64((uint64_t)q0);"));
    assert(contains(txt, len, "d0 = d0 + d1;"));
  }

  // (4c) Live emit_sync_q_to_d preserved when d0 is returned (return d0;)
  {
    arena.reset();
    const uint32_t w[] = {
      0x1E6E1000u,  // fmov d0, #1.0 (marks fp_used & fp_written, sets last_ret_is_fp)
      0x3DC00000u,  // ldr q0, [x0] (must sync q0 -> d0 because d0 is returned)
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x100073200ULL, "t2_live_fp_ret", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "double t2_live_fp_ret("));
    assert(contains(txt, len, "d0 = __hex_u64_to_f64((uint64_t)q0);"));
    assert(contains(txt, len, "return d0;"));
  }
}



void test_track_a_nzcv_elimination() {
  alignas(16) static uint8_t scratch_buf[512u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  // (1) Chained CCMP -> CCMP -> B.eq + FCCMP -> B.lt (zero __hex_nzcv)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x7100041Fu,  // 0: cmp w0, #1
      0x7A420824u,  // 1: ccmp w1, #2, #4, eq
      0x7A430844u,  // 2: ccmp w2, #3, #4, eq
      0x540000A0u,  // 3: b.eq +20 -> 8 (ret)
      0x1E612000u,  // 4: fcmp d0, d1
      0x1E630444u,  // 5: fccmp d2, d3, #4, eq
      0x5400004Bu,  // 6: b.lt +8 -> 8 (ret) (NaN-exact !(d2 >= d3))
      0x91000400u,  // 7: add x0, x0, #1
      kRet,         // 8: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x100080000ULL, "ta_chained_ccmp_fccmp", 21u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "!(d2 >= d3)") || contains(txt, len, "d2 >= d3"));
  }

  // (2) NaN-exact FCMP for VS (unordered), VC (ordered), HS, HI, LT, LE
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x1E612000u,  // 0: fcmp d0, d1
      0x54000106u,  // 1: b.vs +32 -> 9 (ret)
      0x1E602008u,  // 2: fcmp d0, #0.0
      0x540000C7u,  // 3: b.vc +24 -> 9 (ret)
      0x1E612000u,  // 4: fcmp d0, d1
      0x54000088u,  // 5: b.hi +16 -> 9 (ret)
      0x1E612000u,  // 6: fcmp d0, d1
      0x54000042u,  // 7: b.hs +8 -> 9 (ret)
      0x91000400u,  // 8: add x0, x0, #1
      kRet,         // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x100081000ULL, "ta_fcmp_all_conds", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "d0 != d0 || d1 != d1"));
    assert(contains(txt, len, "d0 == d0"));
  }

  // (3) Extended-reg CMP, shifted-reg CMP/BICS, ANDS rd<31, CMN unsigned/signed, VS/VC overflow
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xEB21C81Fu,  // 0: cmp x0, w1, sxtw #2
      0x5400014Cu,  // 1: b.gt +40 -> 11 (ret)
      0xEB01081Fu,  // 2: cmp x0, x1, lsl #2
      0x54000106u,  // 3: b.vs +32 -> 11 (ret)
      0xEA21041Fu,  // 4: bics xzr, x0, x1, lsl #1
      0x540000C0u,  // 5: b.eq +24 -> 11 (ret)
      0xEA010002u,  // 6: ands x2, x0, x1
      0x54000081u,  // 7: b.ne +16 -> 11 (ret)
      0xAB01001Fu,  // 8: cmn x0, x1
      0x5400004Au,  // 9: b.ge +8 -> 11 (ret)
      0x91000400u,  // 10: add x0, x0, #1
      kRet,         // 11: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 12u, 0x100082000ULL, "ta_producers_all", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "x2 = x0 & (x1);") || contains(txt, len, "x2 = x0 & x1;"));
  }

  // (4) 3-way branch cascade (cmp x0, x1; b.lt L1; b.gt L2) + cross-block NZCV (cmp w0, #0; b.ge L1; ... L1: b.eq L2)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xEB01001Fu,  // 0: cmp x0, x1
      0x540000ABu,  // 1: b.lt +20 -> 6 (L1)
      0x540000ACu,  // 2: b.gt +20 -> 7 (L2)
      0x7100001Fu,  // 3: cmp w0, #0
      0x5400008Au,  // 4: b.ge +16 -> 8 (L3: reads Z via b.eq!)
      kRet,         // 5: ret
      0x91000400u,  // 6: L1: add x0, x0, #1
      0x91000800u,  // 7: L2: add x0, x0, #2; fallthrough to ret? no, jumps into L3 if we don't ret -> put ret!
      0x54000040u,  // 8: L3: b.eq +8 -> 10 (ret)
      0x91000C00u,  // 9: add x0, x0, #3
      kRet,         // 10: ret
    };
    // Make L1 & L2 return cleanly so L3's only predecessor is idx 4 (cmp w0, #0; b.ge L3)
    const uint32_t w2[] = {
      0xEB01001Fu,  // 0: cmp x0, x1
      0x540000CBu,  // 1: b.lt +24 -> 7 (L1)
      0x540000CCu,  // 2: b.gt +24 -> 8 (L2)
      0x7100001Fu,  // 3: cmp w0, #0
      0x540000AAu,  // 4: b.ge +20 -> 9 (L3)
      0x91000400u,  // 5: add x0, x0, #1
      kRet,         // 6: ret
      kRet,         // 7: L1: ret
      kRet,         // 8: L2: ret
      0x54000040u,  // 9: L3: b.eq +8 -> 11 (ret)
      0x91000C00u,  // 10: add x0, x0, #3
      kRet,         // 11: ret
    };
    (void)w;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w2, 12u, 0x100083000ULL, "ta_3way_and_xblk", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(contains(txt, len, "= ((uint32_t)x0 == 0);"));
  }

  // (5) q_written vs q_used: STR q0 between FCMP d0, d1 and B.lt does NOT falsely clobber d0
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x1E612000u,  // 0: fcmp d0, d1
      0x3D800000u,  // 1: str q0, [x0] (reads q0, does NOT write q0!)
      0x5400004Bu,  // 2: b.lt +8 -> 4 (ret)
      0x91000400u,  // 3: add x0, x0, #1
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x100084000ULL, "ta_q_read_noclub", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_nzcv"));
    assert(!contains(txt, len, "__cc_0"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_r2_neon_stack_tailcall_and_abi() {
  alignas(16) static uint8_t scratch_buf[2u * 1024u * 1024u];
  hex::Arena arena, scratch;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) Bug 1: NEON SMAX/SMIN/UMAX/UMIN, CMTST, LD3/LD4/ST3/ST4 (no-offset & post-index)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x4CDF0800u,  // 0: ld4 {v0.4s-v3.4s}, [x0], #64
      0x4EA16400u,  // 1: smax v0.4s, v0.4s, v1.4s
      0x4EA06C21u,  // 2: smin v1.4s, v1.4s, v0.4s
      0x0EA16400u,  // 3: smax v0.2s, v0.2s, v1.2s
      0x6EA16442u,  // 4: umax v2.4s, v2.4s, v1.4s
      0x6EA26C63u,  // 5: umin v3.4s, v3.4s, v2.4s
      0x4EA28C00u,  // 6: cmtst v0.4s, v0.4s, v2.4s
      0x4EE28C21u,  // 7: cmtst v1.2d, v1.2d, v2.2d
      0x4C404824u,  // 8: ld3 {v4.4s-v6.4s}, [x1]
      0x4C9F48C1u,  // 9: st3 {v1.4s-v3.4s}, [x6], #48
      0x4C000840u,  // 10: st4 {v0.4s-v3.4s}, [x2]
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 12u, 0x100090000ULL, "r2_neon_ops", 11u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "arm64 insn 0x"));
    assert(contains(txt, len, "x0 = x0 + 64;"));
    assert(contains(txt, len, "x6 = x6 + 48;"));
    assert(contains(txt, len, "__hex_vminmax(q0, q1, 4, 32, 0, 0)"));
    assert(contains(txt, len, "__hex_vminmax(q1, q0, 4, 32, 0, 1)"));
    assert(contains(txt, len, "__hex_vcmp(q0, q2, 4, 32, 5)"));
  }

  // (2) Bug 2: Large stack frame prologue (movz/movk x12, #imm; sub sp, sp, x12 ... add sp, sp, x12; ret)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD2938E0Cu,  // 0: movz x12, #0x9c70 (40048)
      0xCB2C63FFu,  // 1: sub sp, sp, x12
      0x910083E0u,  // 2: add x0, sp, #0x20 (escapes sp so __hex_stack_frame is emitted)
      0xB90023E1u,  // 3: str w1, [sp, #32]
      0xD2938E0Cu,  // 4: movz x12, #0x9c70
      0x8B2C63FFu,  // 5: add sp, sp, x12
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x100091000ULL, "r2_large_frame", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_stack_frame[4096]"));
    assert(contains(txt, len, "__hex_stack_frame[41072]"));
  }

  // (3) Bug 3a: External FP tail-call (fmov d1, #0.5; b pow@plt) -> double fn(double fa1) + return sub_...
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x1E6C1001u,  // 0: fmov d1, #0.5
      0x17FFFF9Bu,  // 1: b external
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 2u, 0x100092000ULL, "r2_tail_fp", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "double r2_tail_fp(double fa1)"));
    assert(contains(txt, len, "double d0 = fa1;"));
    assert(contains(txt, len, "return sub_"));
  }

  // (4) Bug 3b: External multi-arg GPR tail-call (mov x2, #16; mov x3, #32; b qsort@plt) -> preserves a1, a2
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD2800202u,  // 0: mov x2, #16
      0xD2800403u,  // 1: mov x3, #32
      0x17FFFF15u,  // 2: b external
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x100093000ULL, "r2_tail_qsort", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r2_tail_qsort(uint64 a1, uint64 a2)"));
    assert(contains(txt, len, "uint64 x0 = a1;"));
    assert(contains(txt, len, "uint64 x1 = a2;"));
    assert(contains(txt, len, "return sub_"));
  }

  // (5) Bug 3c: External zero-arg GPR tail-call (mov x0, #0; b malloc@plt) -> uint64 fn(void) + return sub_...
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD2800000u,  // 0: mov x0, #0
      0x17FFFF6Bu,  // 1: b external
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 2u, 0x100094000ULL, "r2_tail_malloc", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r2_tail_malloc(void)"));
    assert(contains(txt, len, "return sub_"));
  }

  // (6) Bug 4 regression: Loop stack-slot increment stores before conditional continue are preserved
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD100C3FFu,  // 0: sub sp, sp, #48
      0xB9000FE0u,  // 1: str w0, [sp, #12]
      0xB9000BE1u,  // 2: str w1, [sp, #8]
      0xB9002FFFu,  // 3: str wzr, [sp, #44]
      0xB9002BFFu,  // 4: str wzr, [sp, #40]
      0x1400000Du,  // 5: b +52 -> 18 (loop cond)
      0xB9402FE0u,  // 6: L_body: ldr w0, [sp, #44]
      0x11000400u,  // 7: add w0, w0, #1
      0xB9002FE0u,  // 8: str w0, [sp, #44]
      0xB9402BE0u,  // 9: ldr w0, [sp, #40]
      0x11000400u,  // 10: add w0, w0, #1
      0xB9002BE0u,  // 11: str w0, [sp, #40]
      0xB9402BE1u,  // 12: ldr w1, [sp, #40]
      0xB9400BE0u,  // 13: ldr w0, [sp, #8]
      0x6B00003Fu,  // 14: cmp w1, w0
      0x54000061u,  // 15: b.ne +12 -> 18 (continue)
      0x52800020u,  // 16: mov w0, #1
      0x14000006u,  // 17: b +24 -> 23 (ret)
      0xB9402FE1u,  // 18: L_cond: ldr w1, [sp, #44]
      0xB9400FE0u,  // 19: ldr w0, [sp, #12]
      0x6B00003Fu,  // 20: cmp w1, w0
      0x54FFFE2Bu,  // 21: b.lt -60 -> 6 (L_body)
      0x52800000u,  // 22: mov w0, #0
      0x9100C3FFu,  // 23: add sp, sp, #48
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 25u, 0x100095000ULL, "r2_loop_stores", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "local_sp_2c = (uint32_t)x0;"));
    assert(contains(txt, len, "local_sp_28 = (uint32_t)x0;"));
  }

  // (7) Bug 5: Pass-through x0 return (x0 live-in, never clobbered, d0 unwritten -> uint64 returning x0)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x39400001u,  // 0: ldrb w1, [x0]
      0x340000C1u,  // 1: cbz w1, +24 -> 7 (ret)
      0xAA0003E2u,  // 2: mov x2, x0
      0x52800744u,  // 3: mov w4, #0x3a
      0x39000044u,  // 4: strb w4, [x2]
      0x38401C41u,  // 5: ldrb w1, [x2, #1]!
      0x35FFFFC1u,  // 6: cbnz w1, -8 -> 4
      kRet,         // 7: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 8u, 0x100096000ULL, "r2_passthrough_x0", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r2_passthrough_x0(uint64 a1)"));
    assert(contains(txt, len, "return x0;"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_r3_fmov_adrp_and_fp_ldp() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  alignas(16) static uint8_t s_scratch[256u * 1024u];
  hex::Arena scratch;
  scratch.init_fixed(s_scratch, sizeof(s_scratch));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) FMOV Wd, Sn after 64-bit LDR d0, [global] / FMOV d0, xM preserves raw low 32 bits
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x90000001u,  // 0: adrp x1, page
      0xFD442020u,  // 1: ldr d0, [x1, #2112]
      0x1E260000u,  // 2: fmov w0, s0
      kRet,         // 3: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000A0000ULL, "r3_fmov_raw_d0_global", 21u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64)(uint32_t)__hex_f64_to_u64(d0)"));
    assert(!contains(txt, len, "__hex_f32_to_u32((float)d0)"));
  }

  // (1b) FMOV Wd, Sn after FMOV d0, x0 (raw 64-bit GPR->FP) preserves raw low 32 bits
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x9E670000u,  // 0: fmov d0, x0
      0x1E260000u,  // 1: fmov w0, s0
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000A1000ULL, "r3_fmov_raw_d0_gpr", 18u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(uint64)(uint32_t)__hex_f64_to_u64(d0)"));
    assert(!contains(txt, len, "__hex_f32_to_u32((float)d0)"));
  }

  // (1c) FMOV Wd, Sn after 32-bit s0 write (LDR s0 / FADD s0 / SCVTF s0) still uses __hex_f32_to_u32((float)d0)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x1E220000u,  // 0: scvtf s0, w0
      0x1E260000u,  // 1: fmov w0, s0
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000A2000ULL, "r3_fmov_true_f32", 16u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__hex_f32_to_u32((float)d0)"));
    assert(!contains(txt, len, "__hex_f64_to_u64(d0)"));
  }

  // (2) Pre-BL x2/x3 argument writes are preserved before BL (mbpp-0063_O0 pattern)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xA9BE7BFDu,  // 0: stp x29, x30, [sp, #-32]!
      0x910003FDu,  // 1: mov x29, sp
      0xF9000FE0u,  // 2: str x0, [sp, #24]
      0xB90017E1u,  // 3: str w1, [sp, #20]
      0x90000000u,  // 4: adrp x0, 0x1000A3000
      0x91205003u,  // 5: add x3, x0, #0x814
      0xD2800482u,  // 6: mov x2, #36
      0xB94017E1u,  // 7: ldr w1, [sp, #20]
      0xF9400FE0u,  // 8: ldr x0, [sp, #24]
      0x97FFFF88u,  // 9: bl external
      0xD503201Fu,  // 10: nop
      0xA8C27BFDu,  // 11: ldp x29, x30, [sp], #32
      kRet,         // 12: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 13u, 0x1000A384CULL, "r3_pre_bl_args", 14u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x3 = (uintptr_t)(&global_1000A3814);"));
    assert(contains(txt, len, "x2 = 36;"));
  }

  // (3) Non-dominating ADRP before early-exit RET must not leak across branch target (mbpp-0180_O1 pattern)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x35000081u,  // 0: cbnz w1, +16 -> 4
      0x90000000u,  // 1: adrp x0, 0
      0x912F2000u,  // 2: add x0, x0, #0xbc8
      kRet,         // 3: ret
      0xF9400000u,  // 4: ldr x0, [x0]
      kRet,         // 5: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x914ULL, "r3_adrp_no_leak_after_ret", 25u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x0 = *(uint64 *)x0;"));
    assert(!contains(txt, len, "global_0"));
  }

  // (4) FP LDP s1, s0 syncs q1/q0 when consumed by NEON vector ops (mbpp-0515_O3 / mbpp-0779_O3 pattern)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x2D400001u,  // 0: ldp s1, s0, [x0]
      0x0EA08422u,  // 1: add v2.2s, v1.2s, v0.2s
      0x0E043C40u,  // 2: mov w0, v2.s[0]
      kRet,         // 3: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000A5000ULL, "r3_fp_ldp_neon_sync", 19u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "q1 = (uint128)(*(uint32_t *)x0);"));
    assert(contains(txt, len, "q0 = (uint128)(*(uint32_t *)(x0 + 4));"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_r3_fp_neon_live_in_and_float_params() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  alignas(16) static uint8_t scratch_buf[256u * 1024u];
  hex::Arena scratch;
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) Bug 1a: mlVectorScale pattern (fmul v2.2s, v2.2s, v0.s[0]) seeds q0 from float fa1
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xFD400022u,  // 0: ldr d2, [x1]
      0x0F809042u,  // 1: fmul v2.2s, v2.2s, v0.s[0]
      0xFD000002u,  // 2: str d2, [x0]
      kRet,         // 3: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000A6000ULL, "r3_neon_livein_fmul_elem", 24u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "r3_neon_livein_fmul_elem(uint64 a1, uint64 a2, float fa1)"));
    assert(contains(txt, len, "uint128 q0 = (uint128)__hex_f32_to_u32(fa1);"));
    assert(!contains(txt, len, "uint128 q0 = 0;"));
  }

  // (2) Bug 1b: INS element (mov v0.s[1], v1.s[0]) and DUP element (dup v2.4s, v2.s[0]) seed q0/q1/q2 from float fa1/fa2/fa3
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x6E0C0420u,  // 0: mov v0.s[1], v1.s[0]
      0x4E040442u,  // 1: dup v2.4s, v2.s[0]
      0xFD000000u,  // 2: str d0, [x0]
      0x3D800402u,  // 3: str q2, [x0, #16]
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x1000A6100ULL, "r3_neon_livein_ins_dup", 22u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "r3_neon_livein_ins_dup(uint64 a1, float fa1, float fa2, float fa3)"));
    assert(contains(txt, len, "uint128 q0 = (uint128)__hex_f32_to_u32(fa1);"));
    assert(contains(txt, len, "uint128 q1 = (uint128)__hex_f32_to_u32(fa2);"));
    assert(contains(txt, len, "uint128 q2 = (uint128)__hex_f32_to_u32(fa3);"));
  }

  // (3) Bug 1c: Double-precision live-in NEON (dup v0.2d, v0.d[0]) seeds q0 from double fa1 via __hex_f64_to_u64
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x4E080400u,  // 0: dup v0.2d, v0.d[0]
      0x3D800000u,  // 1: str q0, [x0]
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000A6200ULL, "r3_neon_livein_dup_f64", 22u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "r3_neon_livein_dup_f64(uint64 a1, double fa1)"));
    assert(contains(txt, len, "uint128 q0 = (uint128)__hex_f64_to_u64(fa1);"));
  }

  // (4) Bug 2a: lib3ds_vector_make pattern (str s0/s1/s2, [x0, #off]) emits float params, not double
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xBD000000u,  // 0: str s0, [x0]
      0xBD000401u,  // 1: str s1, [x0, #4]
      0xBD000802u,  // 2: str s2, [x0, #8]
      kRet,         // 3: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000A6300ULL, "r3_fp_str_float_params", 22u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "r3_fp_str_float_params(uint64 a1, float fa1, float fa2, float fa3)"));
    assert(!contains(txt, len, "double fa"));
  }

  // (5) Bug 2b: setVec4f pattern (stp s0, s1, [x0]; stp s2, s3, [x0, #8]) emits float params
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x2D000400u,  // 0: stp s0, s1, [x0]
      0x2D010C02u,  // 1: stp s2, s3, [x0, #8]
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000A6400ULL, "r3_fp_stp_float_params", 22u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "r3_fp_stp_float_params(uint64 a1, float fa1, float fa2, float fa3, float fa4)"));
    assert(!contains(txt, len, "double fa"));
  }

  // (6) Bug 2c: obdRevConvert_4D pattern (fcvtzs w0, s0) emits float param; double stays double
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x1E380000u,  // 0: fcvtzs w0, s0
      0x11000400u,  // 1: add w0, w0, #1
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000A6500ULL, "r3_fp_fcvtzs_float_param", 24u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "int r3_fp_fcvtzs_float_param(float fa1)"));
    assert(!contains(txt, len, "double fa1"));
  }
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xFD000000u,  // 0: str d0, [x0]
      0x9E780020u,  // 1: fcvtzs x0, d1
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000A6600ULL, "r3_fp_double_params_preserved", 29u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r3_fp_double_params_preserved(uint64 a1, double fa1, double fa2)"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}

static void test_r4_simd_fneg_fcvtn_livein_fp_ret_stack_args_adrp_spill() {
  hex::Arena arena;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  hex::Arena scratch;
  static uint8_t r4_scratch_buf[2 * 1024 * 1024];
  scratch.init_fixed(r4_scratch_buf, sizeof(r4_scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  const uint32_t kRet = 0xD65F03C0u;

  // (1a) Bug 1: AdvSIMD FNEG (.2s / .4s / .2d) with dN <-> qN sync (eb-0095 / eb-0379)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xFD400001u,  // 0: ldr d1, [x0]
      0xBD400800u,  // 1: ldr s0, [x0, #8]
      0x2EA0F821u,  // 2: fneg v1.2s, v1.2s
      0x1E214000u,  // 3: fneg s0, s0
      0xFD000001u,  // 4: str d1, [x0]
      0xBD000800u,  // 5: str s0, [x0, #8]
      kRet,         // 6: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x1000B0000ULL, "r4_fneg_2s_sync", 15u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r4_fneg_2s_sync(uint64 a1)"));
    assert(contains(txt, len, "q1 = (uint128)(*(uint64 *)x0);"));
    assert(contains(txt, len, "__hex_f32_to_u32(-__a) << (__k * 32)"));
    assert(contains(txt, len, "*(uint64 *)x0 = (uint64_t)q1;"));
    assert(!contains(txt, len, "unhandled"));
  }
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x3DC00000u,  // 0: ldr q0, [x0]
      0x6EA0F800u,  // 1: fneg v0.4s, v0.4s
      0x3D800000u,  // 2: str q0, [x0]
      0x3DC00401u,  // 3: ldr q1, [x0, #16]
      0x6EE0F821u,  // 4: fneg v1.2d, v1.2d
      0x3D800401u,  // 5: str q1, [x0, #16]
      kRet,         // 6: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x1000B0100ULL, "r4_fneg_4s_2d", 13u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__k < 4;"));
    assert(contains(txt, len, "__hex_f32_to_u32(-__a) << (__k * 32)"));
    assert(contains(txt, len, "__hex_f64_to_u64(-__a) << (__k * 64)"));
    assert(!contains(txt, len, "unhandled"));
  }

  // (1b) Bug 1: AdvSIMD FCVTN (.2s, .2d) and FCVTN2 (.4s, .2d) (eb-0285)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x3DC00003u,  // 0: ldr q3, [x0]
      0x3DC00405u,  // 1: ldr q5, [x0, #16]
      0x0E616863u,  // 2: fcvtn v3.2s, v3.2d
      0x4E6168A3u,  // 3: fcvtn2 v3.4s, v5.2d
      0x3D800023u,  // 4: str q3, [x1]
      kRet,         // 5: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000B0200ULL, "r4_fcvtn_fcvtn2", 15u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint128 __vr = 0; for (int __k = 0; __k < 2; ++__k)"));
    assert(contains(txt, len, "__hex_f32_to_u32((float)__d) << (__k * 32)"));
    assert(contains(txt, len, "uint128 __vr = (uint128)(uint64_t)q3;"));
    assert(contains(txt, len, "__hex_f32_to_u32((float)__d) << (64 + __k * 32)"));
    assert(!contains(txt, len, "unhandled"));
  }

  // (2) Bug 2: Extended-register ADD x4, x0, w4, sxtw #2 preserves live-in x4 (a5) (eb-0234 sacUdata)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x6B03003Fu,  // 0: cmp w1, w3
      0x7A49B820u,  // 1: ccmp w1, #9, #0, lt
      0x5400018Cu,  // 2: b.gt +0x30 (ret)
      0x11000421u,  // 3: add w1, w1, #1
      0x8B24C804u,  // 4: add x4, x0, w4, sxtw #2
      0xD1001084u,  // 5: sub x4, x4, #4
      0xD1001042u,  // 6: sub x2, x2, #4
      0x93407C20u,  // 7: sxtw x0, w1
      0xBC607840u,  // 8: ldr s0, [x2, x0, lsl #2]
      0x6B00007Fu,  // 9: cmp w3, w0
      0x7A49C800u,  // 10: ccmp w0, #9, #0, gt
      0xBC207880u,  // 11: str s0, [x4, x0, lsl #2]
      0x91000400u,  // 12: add x0, x0, #1
      0x54FFFF6Du,  // 13: b.le -0x14 (loc 8)
      kRet,         // 14: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 15u, 0x1000B0300ULL, "r4_sacUdata", 11u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "r4_sacUdata(uint64 a1, uint64 a2, uint64 a3, uint64 a4, uint64 a5)"));
    assert(contains(txt, len, "uint64 x4 = a5;"));
  }

  // (3) Bug 3: Single-precision float return via fcvt s0, d0; ret (eb-0042 tablei / eb-0125 ran3)
  //     while preserving double return when any return path produces d0.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xFD400000u,  // 0: ldr d0, [x0]
      0xFD400401u,  // 1: ldr d1, [x0, #8]
      0x1E610800u,  // 2: fmul d0, d0, d1
      0x1E624000u,  // 3: fcvt s0, d0
      kRet,         // 4: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x1000B0400ULL, "r4_ret_float_fcvt", 17u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "float r4_ret_float_fcvt(uint64 a1)"));
    assert(contains(txt, len, "return (float)d0;"));
  }
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xB4000080u,  // 0: cbz x0, +16
      0xFD400000u,  // 1: ldr d0, [x0]
      0x1E624000u,  // 2: fcvt s0, d0
      kRet,         // 3: ret
      0xFD400020u,  // 4: ldr d0, [x1]
      kRet,         // 5: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000B0500ULL, "r4_ret_double_mixed", 19u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "double r4_ret_double_mixed("));
    assert(contains(txt, len, "return d0;"));
  }

  // (4) Bug 4: str s0, [x0, #off]; ret with pass-through x0 returns uint64, not float (eb-0335 Mult16fv4fv)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xBD400020u,  // 0: ldr s0, [x1]
      0xBD400041u,  // 1: ldr s1, [x2]
      0x1E210800u,  // 2: fmul s0, s0, s1
      0xBD000000u,  // 3: str s0, [x0]
      0xBD400420u,  // 4: ldr s0, [x1, #4]
      0x1E210800u,  // 5: fmul s0, s0, s1
      0xBD000400u,  // 6: str s0, [x0, #4]
      kRet,         // 7: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 8u, 0x1000B0600ULL, "r4_str_s0_passthrough_x0", 24u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r4_str_s0_passthrough_x0(uint64 a1, uint64 a2, uint64 a3)"));
    assert(contains(txt, len, "return x0;"));
    assert(!contains(txt, len, "float r4_str_s0_passthrough_x0"));
  }

  // (5) Bug 5: AAPCS64 incoming stack arguments a9, a10, ... for live-in positive [sp + off] (eb-0043 merge)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xA9402BEBu,  // 0: ldp x11, x10, [sp]
      0x6B00009Fu,  // 1: cmp w4, w0
      0xA94123E9u,  // 2: ldp x9, x8, [sp, #16]
      0x1A80D084u,  // 3: csel w4, w4, w0, le
      0xB9000164u,  // 4: str w4, [x11]
      0xB9000145u,  // 5: str w5, [x10]
      0xB9000126u,  // 6: str w6, [x9]
      0xB9000107u,  // 7: str w7, [x8]
      kRet,         // 8: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x1000B0700ULL, "r4_merge_stack_args", 19u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len,
                    "r4_merge_stack_args(uint64 a1, uint64 a2, uint64 a3, uint64 a4, uint64 a5, uint64 a6, uint64 a7, uint64 a8, uint64 a9, uint64 a10, uint64 a11, uint64 a12)"));
    assert(contains(txt, len, "local_sp_0 = a9;"));
    assert(contains(txt, len, "local_sp_8 = a10;"));
    assert(contains(txt, len, "local_sp_10 = a11;"));
    assert(contains(txt, len, "local_sp_18 = a12;"));
  }
  // Sparse stack arg still aligns a1..a8 before a9
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xF94003E8u,  // 0: ldr x8, [sp]
      0x8B080000u,  // 1: add x0, x0, x8
      kRet,         // 2: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000B0800ULL, "r4_sparse_stack_arg", 19u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len,
                    "r4_sparse_stack_arg(uint64 a1, uint64 a2, uint64 a3, uint64 a4, uint64 a5, uint64 a6, uint64 a7, uint64 a8, uint64 a9)"));
    assert(contains(txt, len, "local_sp_0 = a9;"));
  }

  // (6) Bug 6: Track ADRP page base across stack spill/reload (mbpp-0116-O3) and invalidate on non-ADRP overwrite
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x90000000u,  // 0: adrp x0, #0 (page = 0x1000B0000)
      0xF9003FE0u,  // 1: str x0, [sp, #120]
      0xD2800000u,  // 2: mov x0, #0
      0xF9403FE0u,  // 3: ldr x0, [sp, #120]
      0x91396019u,  // 4: add x25, x0, #0xe58
      0xF9003FE1u,  // 5: str x1, [sp, #120] (non-ADRP overwrite invalidates slot)
      0xF9403FE2u,  // 6: ldr x2, [sp, #120]
      0x91396043u,  // 7: add x3, x2, #0xe58 (must NOT fold to &global)
      0x8B030320u,  // 8: add x0, x25, x3
      kRet,         // 9: ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x1000B0900ULL, "r4_adrp_spill_reload", 20u, HEX_EMIT_FLAG_JS_PARITY,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "x25 = (uintptr_t)(&global_1000B0E58);"));
    assert(contains(txt, len, "x3 = x2 + 0xE58;"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_r5_advsimd_fmla_trn_st1_addl_shrn_shl_and_fp_guard() {
  static uint8_t buf[1536u * 1024u];
  static uint8_t scratch_buf[2560u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(buf, sizeof(buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) Include-guard on static inline FP bitcast helpers + Vector FMLA / FMLS (.2s/.4s/.2d)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x4EA5CE40u,  // fmls v0.4s, v18.4s, v5.4s
      0x4E32CF42u,  // fmla v2.4s, v26.4s, v18.4s
      0x0E22CC20u,  // fmla v0.2s, v1.2s, v2.2s
      0x4EE2CC20u,  // fmls v0.2d, v1.2d, v2.2d
      0x0E62CC20u,  // reserved Q=0, sz=1 -> fallback comment
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000C0000ULL, "r5_fmla_fmls", 12u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "#ifndef __HEX_FP_BITCAST_HELPERS\n#define __HEX_FP_BITCAST_HELPERS\n"));
    assert(contains(txt, len, "static inline __HEX_UNUSED uint64_t __hex_f64_to_u64"));
    assert(contains(txt, len, "__hex_f32_to_u32(__acc - __a * __b)"));
    assert(contains(txt, len, "__hex_f32_to_u32(__acc + __a * __b)"));
    assert(contains(txt, len, "__hex_f64_to_u64(__acc - __a * __b)"));
    assert(contains(txt, len, "uint128 q18 = 0;"));
    assert(contains(txt, len, "uint128 q26 = 0;"));
    assert(contains(txt, len, "/* arm64 insn 0xE62CC20 */"));
  }

  // (2) Vector TRN1 / TRN2 (.16b/.4s/.2d) + reserved Q=0, sz=3
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x4E012821u,  // trn1 v1.16b, v1.16b, v1.16b
      0x4E802800u,  // trn1 v0.4s, v0.4s, v0.4s
      0x4E806801u,  // trn2 v1.4s, v0.4s, v0.4s
      0x4EC26820u,  // trn2 v0.2d, v1.2d, v2.2d
      0x0EC22820u,  // reserved Q=0, sz=3 -> fallback comment
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000C0100ULL, "r5_trn1_trn2", 12u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "for (int __k = 0; __k < 8; ++__k)"));
    assert(contains(txt, len, "for (int __k = 0; __k < 2; ++__k)"));
    assert(contains(txt, len, "((2 * __k + 0) * 32)"));
    assert(contains(txt, len, "((2 * __k + 1) * 32)"));
    assert(contains(txt, len, "((2 * __k + 1) * 64)"));
    assert(contains(txt, len, "/* arm64 insn 0xEC22820 */"));
  }

  // (3) AdvSIMD ST1 {vt.<T>}[index], [xn] (no-offset & post-index)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x0D0090DAu,  // st1 {v26.s}[1], [x6]
      0x4D0080BAu,  // st1 {v26.s}[2], [x5]
      0x4D00909Au,  // st1 {v26.s}[3], [x4]
      0x0D001420u,  // st1 {v0.b}[5], [x1]
      0x0D005820u,  // st1 {v0.h}[3], [x1]
      0x4D008420u,  // st1 {v0.d}[1], [x1]
      0x0D9F9020u,  // st1 {v0.s}[1], [x1], #4
      0x0D829020u,  // st1 {v0.s}[1], [x1], x2
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 9u, 0x1000C0200ULL, "r5_st1_single", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "/* arm64 insn"));
    assert(contains(txt, len, "*(uint32_t *)x6 = (uint32_t)(q26 >> 32);"));
    assert(contains(txt, len, "*(uint32_t *)x5 = (uint32_t)(q26 >> 64);"));
    assert(contains(txt, len, "*(uint32_t *)x4 = (uint32_t)(q26 >> 96);"));
    assert(contains(txt, len, "*(uint8_t *)x1 = (uint8_t)(q0 >> 40);"));
    assert(contains(txt, len, "*(uint16_t *)x1 = (uint16_t)(q0 >> 48);"));
    assert(contains(txt, len, "*(uint64_t *)x1 = (uint64_t)(q0 >> 64);"));
    assert(contains(txt, len, "x1 = x1 + 4;"));
    assert(contains(txt, len, "x1 = x1 + x2;"));
    assert(contains(txt, len, "uint128 q26 = 0;"));
  }

  // (4) AdvSIMD SADDL/SADDL2/SSUBL/UADDL/USUBL2, SHRN/SHRN2, and SSHL/USHL
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x0E660003u,  // saddl v3.4s, v0.4h, v6.4h
      0x4E660003u,  // saddl2 v3.4s, v0.8h, v6.8h
      0x0E662000u,  // ssubl v0.4s, v0.4h, v6.4h
      0x2E660003u,  // uaddl v3.4s, v0.4h, v6.4h
      0x6EA62003u,  // usubl2 v3.2d, v0.4s, v6.4s
      0x0F1D8421u,  // shrn v1.4h, v1.4s, #3
      0x4F1D8421u,  // shrn2 v1.8h, v1.4s, #3
      0x0EA04420u,  // sshl v0.2s, v1.2s, v0.2s
      0x2EA24420u,  // ushl v0.2s, v1.2s, v2.2s
      0x4EE24420u,  // sshl v0.2d, v1.2d, v2.2d
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 11u, 0x1000C0300ULL, "r5_addl_shrn_shl", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "/* arm64 insn"));
    assert(contains(txt, len, "(int32_t)(int16_t)(uint16_t)(q0 >> (0 + __k * 16))"));
    assert(contains(txt, len, "(int32_t)(int16_t)(uint16_t)(q0 >> (64 + __k * 16))"));
    assert(contains(txt, len, "(uint32_t)(__a - __b) << (__k * 32)"));
    assert(contains(txt, len, "(uint64_t)(__a - __b) << (__k * 64)"));
    assert(contains(txt, len, "(uint16_t)(((uint32_t)(q1 >> (__k * 32))) >> 3)"));
    assert(contains(txt, len, "(q1 & (uint128)0xFFFFFFFFFFFFFFFFULL)"));
    assert(contains(txt, len, "int8_t __sh = (int8_t)(uint8_t)(q0 >> (__k * 32))"));
    assert(contains(txt, len, "int8_t __sh = (int8_t)(uint8_t)(q2 >> (__k * 32))"));
    assert(contains(txt, len, "int8_t __sh = (int8_t)(uint8_t)(q2 >> (__k * 64))"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_r5_fp_bitcast_guard_and_bl_passthrough_args() {
  alignas(16) static uint8_t sbuf[512u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  scratch.init_fixed(sbuf, sizeof(sbuf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);

  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) FP bitcast helpers must be wrapped in #ifndef __HEX_FP_BITCAST_HELPERS include guard
  //     so multiple emitted functions in one C translation unit never hit redefinition errors.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w1[] = {
      0x1E270000u,  // fmov s0, w0
      kRet,         // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w1, 2u, 0x1000C0100ULL, "r5_fp_bitcast_fn1", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "#ifndef __HEX_FP_BITCAST_HELPERS\n#define __HEX_FP_BITCAST_HELPERS\n"));
    assert(contains(txt, len, "static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u)"));
    assert(contains(txt, len, "static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u){union{uint32_t i;float f;}v;v.i=u;return v.f;}"));
  }
  {
    arena.reset();
    scratch.reset();
    const uint32_t w2[] = {
      0x9E670000u,  // fmov d0, x0
      kRet,         // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w2, 2u, 0x1000C0200ULL, "r5_fp_bitcast_fn2", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "#ifndef __HEX_FP_BITCAST_HELPERS\n#define __HEX_FP_BITCAST_HELPERS\n"));
    assert(contains(txt, len, "static inline __HEX_UNUSED double __hex_u64_to_f64(uint64_t u){union{uint64_t i;double d;}v;v.i=u;return v.d;}"));
  }

  // (2) Wrapper setting x3 before BL (avl-tree__Insert-O2 pattern) must infer live-in passthrough
  //     parameters x0..x2 (a1, a2, a3) instead of dropping a2/a3.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xA9BE7BFDu,  // stp x29, x30, [sp, #-32]!
      0x910003FDu,  // mov x29, sp
      0x91007BE3u,  // add x3, sp, #0x1e
      0x79003FFFu,  // strh wzr, [sp, #30]
      0x97FFFFB3u,  // bl -0x134 (InsertNode)
      0xA8C27BFDu,  // ldp x29, x30, [sp], #32
      kRet,         // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x15B4ULL, "r5_bl_passthrough_insert", 24u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r5_bl_passthrough_insert(uint64 a1, uint64 a2, uint64 a3)"));
    assert(contains(txt, len, "uint64 x0 = a1;"));
    assert(contains(txt, len, "uint64 x1 = a2;"));
    assert(contains(txt, len, "uint64 x2 = a3;"));
  }

  // (3) Scratch register written AND consumed before BL must NOT trigger false passthrough params.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0xB9400002u,  // ldr w2, [x0]
      0x11000442u,  // add w2, w2, #1
      0xB9000402u,  // str w2, [x0, #4] (consumes w2)
      0x94000010u,  // bl +0x40
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      kRet,         // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x1000C0300ULL, "r5_bl_scratch_not_passthrough", 29u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r5_bl_scratch_not_passthrough(uint64 a1)"));
    assert(!contains(txt, len, "uint64 a2"));
  }

  // (4) FP passthrough before BL: writing d1 without writing d0 infers live-in double fa1.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x1E6E1001u,  // fmov d1, #1.0
      0x94000010u,  // bl +0x40
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      kRet,         // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x1000C0400ULL, "r5_bl_fp_passthrough", 20u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "double fa1"));
    assert(contains(txt, len, "double d0 = fa1;"));
  }

  // (5) Second BL in same block setting x3 must NOT infer entry passthrough params a2/a3.
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x94000010u,  // bl +0x40
      0xD2800043u,  // mov x3, #2
      0x94000020u,  // bl +0x80
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      kRet,         // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000C0500ULL, "r5_bl_second_call_no_spurious", 29u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 r5_bl_second_call_no_spurious(uint64 a1)"));
    assert(!contains(txt, len, "uint64 a2"));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}

void test_wasm_quality_tracks_b_c_e() {
  static uint8_t scratch_buf[256u * 1024u];
  hex::Arena arena, scratch;
  arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // Track B: 128-bit STR Q0, [sp] overlapping 32-bit LDR W0, [sp] must NOT promote conflicting slot
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD10043FFu,  // sub sp, sp, #16
      0x3D8003E0u,  // str q0, [sp]
      0xB94003E0u,  // ldr w0, [sp]
      0x910043FFu,  // add sp, sp, #16
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x1000D0000ULL, "track_b_q_overlap", 17u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__hex_stack_frame"));
    assert(!contains(txt, len, "local_sp_0"));
  }

  // Track B: 128-bit STR Q0, [sp] + non-overlapping 32-bit STR/LDR at [sp, #16] still promotes [sp, #16]
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD10083FFu,  // sub sp, sp, #32
      0x3D8003E0u,  // str q0, [sp]
      0xB90013E0u,  // str w0, [sp, #16]
      0xB94013E0u,  // ldr w0, [sp, #16]
      0x910083FFu,  // add sp, sp, #32
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000D0100ULL, "track_b_q_nonoverlap", 20u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "local_sp_10"));
  }

  // Track C: All Holdout + CodeFuse newly lifted instructions -> lossFlags & 8 == 0
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x9AC12C00u,  // rorv x0, x0, x1
      0x1AC12C00u,  // rorv w0, w0, w1
      0x6F484420u,  // sri v0.2d, v1.2d, #56
      0x6F404420u,  // sri v0.2d, v1.2d, #64 (shift == esize UB guard)
      0x6F485420u,  // sli v0.2d, v1.2d, #8
      0x5EE18400u,  // add d0, d0, d1
      0x5F435400u,  // shl d0, d0, #3
      0x4F401420u,  // ssra v0.2d, v1.2d, #64 (shift == esize UB guard)
      0x6EA04820u,  // clz v0.4s, v1.4s
      0x0D408420u,  // ld1 {v0.d}[0], [x1]
      0x4D408420u,  // ld1 {v0.d}[1], [x1]
      0xD5033BBFu,  // dmb ish
      0xD5033F9Fu,  // dsb sy
      0xD5033FDFu,  // isb
      0xD53B4402u,  // mrs x2, fpcr
      0xD51B4402u,  // msr fpcr, x2
      0xD53BD043u,  // mrs x3, tpidr_el0
      0x0EA0BC00u,  // addp v0.2s, v0.2s, v0.2s
      0x4F808020u,  // mul v0.4s, v1.4s, v0.s[0]
      kRet,
    };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 20u, 0x1000D0200ULL, "track_c_all_lifted", 18u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert((hex::decompiler::passes::get_general_loss_flags() & (1u << 3)) == 0u);
    assert(contains(txt, len, "__sync_synchronize();"));
    assert(contains(txt, len, "__builtin_clz("));
  }

  // Track C undefined encoding exclusions: CLREX (op2=2), SRI Q=0 immh=8, ADDP Q=0 sz=3, MUL elem sz=0 -> must set lossFlags & 8
  {
    const uint32_t undef_words[] = {
      0xD503301Fu,  // op2=0 unallocated barrier (must NOT match DMB/DSB/ISB)
      0x2F484420u,  // sri Q=0, immh=8 (undefined)
      0x0EE0BC00u,  // addp Q=0, size=3 (undefined)
      0x0F008020u,  // mul elem size=0 (undefined)
      0x68400000u,  // unallocated
    };
    for (uint32_t k = 0u; k < 5u; ++k) {
      arena.reset();
      scratch.reset();
      const uint32_t w[] = { undef_words[k], kRet };
      hex::decompiler::passes::reset_general_loss_flags();
      assert(hex::decompiler::passes::try_emit_arm64_general(
                 w, 2u, 0x1000D0300ULL + k * 16ULL, "track_c_undef", 13u, 0u,
                 arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
      assert((hex::decompiler::passes::get_general_loss_flags() & (1u << 3)) != 0u);
    }
  }

  // Track E: BLR Xn typed indirect call -> lossFlags == 0; unresolved BR Xn -> lossFlags & 1 != 0
  {
    arena.reset();
    scratch.reset();
    const uint32_t w_blr[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0xD63F0020u,  // blr x1
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      kRet,
    };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_blr, 4u, 0x1000D0400ULL, "track_e_blr", 11u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert(hex::decompiler::passes::get_general_loss_flags() == 0u);

    arena.reset();
    scratch.reset();
    const uint32_t w_br[] = { 0xD61F03C0u };  // br x30 (unresolved indirect branch)
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_br, 1u, 0x1000D0500ULL, "track_e_br", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert((hex::decompiler::passes::get_general_loss_flags() & 1u) != 0u);
  }

  // Track B extra: STP Q0, Q1 / STR B0 / LD1 single-struct post-index on SP must NOT promote overlapping scalar slots
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD10103FFu,  // sub sp, sp, #64
      0xAD8007E0u,  // stp q0, q1, [sp]
      0x3D0083E0u,  // str b0, [sp, #32]
      0xB94003E0u,  // ldr w0, [sp] (overlaps stp q0)
      0xB94023E1u,  // ldr w1, [sp, #32] (overlaps str b0)
      0x910103FFu,  // add sp, sp, #64
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 7u, 0x1000D0600ULL, "track_b_stp_q_bt", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "local_sp_0"));
    assert(!contains(txt, len, "local_sp_20"));

    // LD1 {v0.d}[1], [sp], #8 -> SP escapes (single-struct post-index), must suppress local_sp_0 even with scalar str/ldr
    arena.reset();
    scratch.reset();
    const uint32_t w_ld1_post[] = {
      0xD10043FFu,  // sub sp, sp, #16
      0xB90003E0u,  // str w0, [sp]
      0xB94003E1u,  // ldr w1, [sp]
      0x4DDF87E0u,  // ld1 {v0.d}[1], [sp], #8
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_ld1_post, 5u, 0x1000D0700ULL, "track_b_ld1_post", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert(contains(txt, len, "__hex_stack_frame"));
    assert(!contains(txt, len, "local_sp_"));
  }

  // Track C extra: FPSR, rt==31 (xzr), shift==esize no-UB check, MUL sz=3 undefined exclusion
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD53B4422u,  // mrs x2, fpsr
      0xD51B4422u,  // msr fpsr, x2
      0xD53B441Fu,  // mrs xzr, fpcr (rt==31 ignored)
      0x6F404420u,  // sri v0.2d, v1.2d, #64 (shift==esize -> no >> 64)
      0x4F401420u,  // ssra v0.2d, v1.2d, #64 (shift==esize -> >> 63, no >> 64)
      kRet,
    };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 6u, 0x1000D0800ULL, "track_c_extra", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert((hex::decompiler::passes::get_general_loss_flags() & (1u << 3)) == 0u);
    assert(!contains(txt, len, ">> 64"));
    assert(!contains(txt, len, "<< 64"));
    assert(!contains(txt, len, "x31"));

    // MUL elem sz==3 (undefined) must set kLossUnsupportedInsn
    arena.reset();
    scratch.reset();
    const uint32_t w_mul_undef[] = { 0x4FC08020u, kRet };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_mul_undef, 2u, 0x1000D0900ULL, "track_c_mul_sz3", 15u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert((hex::decompiler::passes::get_general_loss_flags() & (1u << 3)) != 0u);
  }

  // Track E extra: BLR typed function pointer expression check
  {
    arena.reset();
    scratch.reset();
    const uint32_t w_blr[] = { 0xA9BF7BFDu, 0xD63F0020u, 0xA8C17BFDu, kRet };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w_blr, 4u, 0x1000D0A00ULL, "track_e_blr_expr", 16u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert(hex::decompiler::passes::get_general_loss_flags() == 0u);
    assert(contains(txt, len, "((uint64 (*)("));
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}


void test_swarm1_audit_fixes() {
  static uint8_t buf[1536u * 1024u];
  static uint8_t scratch_buf[2560u * 1024u];
  hex::Arena arena;
  hex::Arena scratch;
  arena.init_fixed(buf, sizeof(buf));
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  hex::decompiler::passes::set_general_scratch_arena(&scratch);
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  constexpr uint32_t kRet = 0xD65F03C0u;

  // (1) AAPCS64 x8 (sret) live-in parameter instead of `uint64 x8 = 0;`
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xF9000100u,  // str x0, [x8]
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 2u, 0x1000E0000ULL, "aapcs_sret_fn", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "void *sret"));
    assert(contains(txt, len, "x8 = (uintptr_t)sret"));
    assert(!contains(txt, len, "x8 = 0"));
  }

  // (2) AAPCS64 (x0, x1) pair return: preserve x1 before return x0
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD2800020u,  // mov x0, #1
      0xD2800041u,  // mov x1, #2
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 3u, 0x1000E0100ULL, "aapcs_pair_ret", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "(void)x1; /* ret_pair: (x0, x1) */"));
    assert(contains(txt, len, "return x0;"));
  }

  // (3) MRS TPIDR_EL0 emits __builtin_thread_pointer() instead of 0ULL
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0xD53BD040u,  // mrs x0, tpidr_el0
      kRet,
    };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 2u, 0x1000E0200ULL, "mrs_tpidr_fn", 12u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__builtin_thread_pointer()"));
    assert(!contains(txt, len, "x0 = 0ULL;"));
  }

  // (4) Unknown instruction invalidates ADRP tracking & marks loss flag
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x90000008u,  // adrp x8, #0x1000E0000
      0x04000000u,  // unknown/unallocated insn
      0xF9400900u,  // ldr x0, [x8, #0x10] (must NOT emit global_1000E0010)
      kRet,
    };
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000E0300ULL, "unk_adrp_inv", 12u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert((hex::decompiler::passes::get_general_loss_flags() & (1u << 3)) != 0u);
    assert(!contains(txt, len, "global_1000E0010"));
  }

  // (5) Argument inference: do not truncate x4..x7 when x3 is unused
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x8B010000u,  // add x0, x0, x1
      0x8B020000u,  // add x0, x0, x2
      0x8B040000u,  // add x0, x0, x4 (x3 unused, x4 live-in!)
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000E0400ULL, "sparse_x4_arg", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "uint64 a5"));
    assert(contains(txt, len, "x4 = a5"));
  }

  // (6) Linear-index ADRP tracking: invalidate x19..x28 across CFG joins
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x90000013u,  // 0x00: adrp x19, #0x1000E0000
      0xB4000040u,  // 0x04: cbz x0, +8 (0x0C -> L_join)
      0xAA0103F3u,  // 0x08: mov x19, x1 (overwrites x19 on fallthrough path)
      0xF9400A60u,  // 0x0C: L_join: ldr x0, [x19, #0x10] (must NOT emit global_1000E0010)
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 5u, 0x1000E0500ULL, "adrp_x19_join", 13u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "global_1000E0010"));
  }

  // (7) Constant branch B.AL emits direct unconditional branch (no `if (1)` / `if (!(1))`)
  {
    arena.reset();
    scratch.reset();
    const uint32_t w[] = {
      0x5400004Eu,  // 0x00: b.al +8 (0x08)
      0xD2800C60u,  // 0x04: mov x0, #99 (dead)
      0xD2800020u,  // 0x08: mov x0, #1
      kRet,
    };
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 4u, 0x1000E0600ULL, "bal_uncond", 10u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "if (1)"));
    assert(!contains(txt, len, "if (!(1))"));
  }

  // (8) Switch >= 257 cases sets HEX_DECOMP_LOSS_UNSUPPORTED_INSN instead of silently truncating with lossFlags=0
  {
    arena.reset();
    scratch.reset();
    // 0x00: cmp w0, #299 (0x12B -> ec = 300 > 256)
    // 0x04: b.hi +28 (0x20 -> default)
    // 0x08: adr x9, +32 (0x28 -> table_va)
    // 0x0C: ldr w10, [x9, x0, lsl #2]
    // 0x10: add x10, x9, w10, sxtw
    // 0x14: br x10
    // 0x18: mov x0, #1; ret (case target at 0x18, offset -16 from table_va 0x28)
    // 0x20: mov x0, #0; ret (default at 0x20)
    static uint8_t ro_tbl[300 * 4];
    for (uint32_t c = 0u; c < 300u; ++c) {
      int32_t rel = -16;  // 0x1000E1028 + (-16) = 0x1000E1018
      ro_tbl[c * 4u + 0u] = static_cast<uint8_t>(static_cast<uint32_t>(rel) & 0xFFu);
      ro_tbl[c * 4u + 1u] = static_cast<uint8_t>((static_cast<uint32_t>(rel) >> 8u) & 0xFFu);
      ro_tbl[c * 4u + 2u] = static_cast<uint8_t>((static_cast<uint32_t>(rel) >> 16u) & 0xFFu);
      ro_tbl[c * 4u + 3u] = static_cast<uint8_t>((static_cast<uint32_t>(rel) >> 24u) & 0xFFu);
    }
    const uint32_t w[] = {
      0x7104AC1Fu,  // 0x00: cmp w0, #299
      0x540000E8u,  // 0x04: b.hi +28 (0x20)
      0x10000109u,  // 0x08: adr x9, +32 (0x28)
      0xB860792Au,  // 0x0C: ldr w10, [x9, x0, lsl #2]
      0x8B2AC12Au,  // 0x10: add x10, x9, w10, sxtw
      0xD61F0140u,  // 0x14: br x10
      0xD2800020u,  // 0x18: mov x0, #1
      kRet,         // 0x1C: ret
      0xD2800000u,  // 0x20: mov x0, #0
      kRet,         // 0x24: ret
    };
    hex::decompiler::passes::set_general_rodata_slice(0x1000E1028ULL, ro_tbl, sizeof(ro_tbl));
    hex::decompiler::passes::reset_general_loss_flags();
    assert(hex::decompiler::passes::try_emit_arm64_general(
               w, 10u, 0x1000E1000ULL, "big_switch_300", 14u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    hex::decompiler::passes::clear_general_rodata_slice();
    assert_parens_balanced(txt, len);
    assert((hex::decompiler::passes::get_general_loss_flags() & (1u << 3)) != 0u);
    hex::decompiler::passes::reset_general_loss_flags();
  }

  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}

void test_p5_p6_p7_lane2_features() {
  // 1. P7: Stack canary removal + callee-saved spill removal
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xd10083ffu,  // sub sp, sp, #32
      0xa9017bf3u,  // stp x19, x30, [sp, #16]
      0xd53bd048u,  // mrs x8, tpidr_el0
      0xf9401508u,  // ldr x8, [x8, #0x28]
      0xf90007e8u,  // str x8, [sp, #8]
      0x52800540u,  // mov w0, #42
      0xf94007e8u,  // ldr x8, [sp, #8]
      0xd53bd049u,  // mrs x9, tpidr_el0
      0xf9401529u,  // ldr x9, [x9, #0x28]
      0xeb09011fu,  // subs xzr, x8, x9
      0x54000081u,  // b.ne +16 (idx 14: fail)
      0xa9417bf3u,  // ldp x19, x30, [sp, #16]
      0x910083ffu,  // add sp, sp, #32
      0xd65f03c0u,  // ret
      0x94000100u,  // bl fail
      0xd4200020u,  // brk #1
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               words, 16u, 0x10000000ULL, nullptr, 0u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(!contains(txt, len, "__hex_stack_frame"));
    assert(!contains(txt, len, "sub_10000438"));
  }

  // 2. P7: Dynamic SP split promotion -> __builtin_alloca without __hex_stack_frame
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xa9be7bfdu,  // stp x29, x30, [sp, #-32]!
      0x910003fdu,  // mov x29, sp
      0xb9001fa0u,  // str w0, [x29, #28]
      0xcb216bffu,  // sub sp, sp, x1, uxtx #2
      0xb9401fa0u,  // ldr w0, [x29, #28]
      0x910003bfu,  // mov sp, x29
      0xa8c27bfdu,  // ldp x29, x30, [sp], #32
      0xd65f03c0u,  // ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               words, 8u, 0x10001000ULL, nullptr, 0u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__builtin_alloca"));
    assert(!contains(txt, len, "__hex_stack_frame"));
  }

  // 3. P5-2: LSE Atomics (ldaddal, casal) + LL/SC atomic loop
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xb8e10040u,  // ldaddal w1, w0, [x2]
      0x88e1fc62u,  // casal w1, w2, [x3]
      0x885ffc40u,  // ldaxr w0, [x2]
      0x0b010008u,  // add w8, w0, w1
      0x8809fc48u,  // stlxr w9, w8, [x2]
      0x35ffffa9u,  // cbnz w9, -12
      0xd65f03c0u,  // ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               words, 7u, 0x10002000ULL, nullptr, 0u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(contains(txt, len, "__atomic_fetch_add((uint32_t *)(uintptr_t)x2, (uint32_t)x1, __ATOMIC_SEQ_CST)"));
    assert(contains(txt, len, "__atomic_compare_exchange_n((uint32_t *)(uintptr_t)x3, &__exp, (uint32_t)x2, 0, __ATOMIC_SEQ_CST, __ATOMIC_ACQUIRE)"));
  }

  // 4. P6-A: LDAPR / LDAPUR / STLUR / REV32 / REV16 / LD2R / LD2[lane] / TBX
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xb8a0c020u,  // ldapr w0, [x1]
      0x99404020u,  // ldapur w0, [x1, #4]
      0x990fc020u,  // stlur w0, [x1, #-4]
      0x2e600820u,  // rev32 v0.4h, v1.4h
      0x0e201820u,  // rev16 v0.8b, v1.8b
      0x4d40e840u,  // ld2r {v0.4s, v1.4s}, [x2]
      0x0d40a040u,  // ld2 {v0.s, v1.s}[1], [x2]
      0x4e021020u,  // tbx v0.16b, {v1.16b}, v2.16b
      0xd65f03c0u,  // ret
    };
    const char* txt = nullptr; uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr; uint32_t lm_cnt = 0u;
    assert(hex::decompiler::passes::try_emit_arm64_general(
               words, 9u, 0x10003000ULL, nullptr, 0u, 0u,
               arena, &txt, &len, &lm, &lm_cnt) == HEX_OK);
    assert_parens_balanced(txt, len);
    assert(hex::decompiler::passes::get_general_loss_flags() == 0u);
  }
}

void test_w13_spilled_clang_o0_jumptable() {
  constexpr uint64_t kBaseAddr = 0x10004000ULL;
  constexpr uint64_t kTableVa = 0x10005000ULL;

  // Helper to run try_emit_arm64_general with a 4-entry int32 relative jump table at kTableVa.
  auto run_jt = [&](const uint32_t* words, uint32_t count, const int32_t rel_offs[4],
                    hex::Arena& arena, const char** out_txt, uint32_t* out_len) {
    uint8_t rodata[16];
    for (uint32_t i = 0u; i < 4u; ++i) {
      const uint32_t v = static_cast<uint32_t>(rel_offs[i]);
      rodata[i * 4u + 0u] = static_cast<uint8_t>(v & 0xFFu);
      rodata[i * 4u + 1u] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
      rodata[i * 4u + 2u] = static_cast<uint8_t>((v >> 16u) & 0xFFu);
      rodata[i * 4u + 3u] = static_cast<uint8_t>((v >> 24u) & 0xFFu);
    }
    hex::decompiler::passes::set_general_rodata_slice(kTableVa, rodata, sizeof(rodata));
    const HexLineMapEntry* lm = nullptr;
    uint32_t lm_cnt = 0u;
    const HexStatus st = hex::decompiler::passes::try_emit_arm64_general(
        words, count, kBaseAddr, "jt_o0", 5u, 0u, arena, out_txt, out_len, &lm, &lm_cnt);
    hex::decompiler::passes::clear_general_rodata_slice();
    assert(st == HEX_OK);
    assert_parens_balanced(*out_txt, *out_len);
  };

  // 1. Positive case: clang -O0 spills x0 to [sp, #8], checks cmp x0, #3 / b.hi default,
  //    then reloads into x8 from [sp, #8] before table lookup.
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0xF1000C1Fu,  // [1]  cmp x0, #3 (subs xzr, x0, #3, Rd == 31)
      0x540001C8u,  // [2]  b.hi +56 -> [16] default
      0xF94007E8u,  // [3]  ldr x8, [sp, #8]
      0xB0000009u,  // [4]  adrp x9, #0x10005000
      0xB8A8792Au,  // [5]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [6]  add x10, x9, x10
      0xD61F0140u,  // [7]  br x10
      0x52800140u,  // [8]  case 0: mov w0, #10
      0xD65F03C0u,  // [9]  ret
      0x52800280u,  // [10] case 1: mov w0, #20
      0xD65F03C0u,  // [11] ret
      0x528003C0u,  // [12] case 2: mov w0, #30
      0xD65F03C0u,  // [13] ret
      0x52800500u,  // [14] case 3: mov w0, #40
      0xD65F03C0u,  // [15] ret
      0x52800C60u,  // [16] default: mov w0, #99
      0xD65F03C0u,  // [17] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 8u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 10u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 12u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 14u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 18u, offs, arena, &txt, &len);
    assert(contains(txt, len, "switch ("));
    assert(contains(txt, len, "case 3:"));
  }

  // 2. Negative case: STP overwrites [sp, #8] between store and reload -> must NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0xF1000C1Fu,  // [1]  cmp x0, #3
      0x540001E8u,  // [2]  b.hi +60 -> [17] default
      0xA9000BE1u,  // [3]  stp x1, x2, [sp, #0] (clobbers [sp, #8]!)
      0xF94007E8u,  // [4]  ldr x8, [sp, #8]
      0xB0000009u,  // [5]  adrp x9, #0x10005000
      0xB8A8792Au,  // [6]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [7]  add x10, x9, x10
      0xD61F0140u,  // [8]  br x10
      0x52800140u,  // [9]  mov w0, #10
      0xD65F03C0u,  // [10] ret
      0x52800280u,  // [11] mov w0, #20
      0xD65F03C0u,  // [12] ret
      0x528003C0u,  // [13] mov w0, #30
      0xD65F03C0u,  // [14] ret
      0x52800500u,  // [15] mov w0, #40
      0xD65F03C0u,  // [16] ret
      0x52800C60u,  // [17] mov w0, #99
      0xD65F03C0u,  // [18] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 9u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 11u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 13u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 15u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 19u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // 3. Negative case: SP modified (`sub sp, sp, #16`) between store and reload -> must NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0xF1000C1Fu,  // [1]  cmp x0, #3
      0x540001E8u,  // [2]  b.hi +60 -> [17] default
      0xD10043FFu,  // [3]  sub sp, sp, #16 (modifies sp!)
      0xF94007E8u,  // [4]  ldr x8, [sp, #8]
      0xB0000009u,  // [5]  adrp x9, #0x10005000
      0xB8A8792Au,  // [6]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [7]  add x10, x9, x10
      0xD61F0140u,  // [8]  br x10
      0x52800140u,  // [9]  mov w0, #10
      0xD65F03C0u,  // [10] ret
      0x52800280u,  // [11] mov w0, #20
      0xD65F03C0u,  // [12] ret
      0x528003C0u,  // [13] mov w0, #30
      0xD65F03C0u,  // [14] ret
      0x52800500u,  // [15] mov w0, #40
      0xD65F03C0u,  // [16] ret
      0x52800C60u,  // [17] mov w0, #99
      0xD65F03C0u,  // [18] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 9u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 11u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 13u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 15u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 19u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // 4. Negative case: BL call between store and reload -> must NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0xF1000C1Fu,  // [1]  cmp x0, #3
      0x540001E8u,  // [2]  b.hi +60 -> [17] default
      0x94000010u,  // [3]  bl +64 (intervening call!)
      0xF94007E8u,  // [4]  ldr x8, [sp, #8]
      0xB0000009u,  // [5]  adrp x9, #0x10005000
      0xB8A8792Au,  // [6]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [7]  add x10, x9, x10
      0xD61F0140u,  // [8]  br x10
      0x52800140u,  // [9]  mov w0, #10
      0xD65F03C0u,  // [10] ret
      0x52800280u,  // [11] mov w0, #20
      0xD65F03C0u,  // [12] ret
      0x528003C0u,  // [13] mov w0, #30
      0xD65F03C0u,  // [14] ret
      0x52800500u,  // [15] mov w0, #40
      0xD65F03C0u,  // [16] ret
      0x52800C60u,  // [17] mov w0, #99
      0xD65F03C0u,  // [18] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 9u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 11u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 13u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 15u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 19u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // 5. Negative case: Rd != 31 (`subs x11, x0, #3` instead of `cmp x0, #3`) -> must NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0xF1000C0Bu,  // [1]  subs x11, x0, #3 (Rd == 11 != 31)
      0x540001C8u,  // [2]  b.hi +56 -> [16] default
      0xF94007E8u,  // [3]  ldr x8, [sp, #8]
      0xB0000009u,  // [4]  adrp x9, #0x10005000
      0xB8A8792Au,  // [5]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [6]  add x10, x9, x10
      0xD61F0140u,  // [7]  br x10
      0x52800140u,  // [8]  mov w0, #10
      0xD65F03C0u,  // [9]  ret
      0x52800280u,  // [10] mov w0, #20
      0xD65F03C0u,  // [11] ret
      0x528003C0u,  // [12] mov w0, #30
      0xD65F03C0u,  // [13] ret
      0x52800500u,  // [14] mov w0, #40
      0xD65F03C0u,  // [15] ret
      0x52800C60u,  // [16] mov w0, #99
      0xD65F03C0u,  // [17] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 8u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 10u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 12u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 14u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 18u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // (6) Negative: post-reload index_reg overwrite between reload and LDRSW -> MUST NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0xF1000C1Fu,  // [1]  cmp x0, #3 (subs xzr, x0, #3, Rd == 31)
      0x540001E8u,  // [2]  b.hi +60 -> [17] default
      0xF94007E8u,  // [3]  ldr x8, [sp, #8]
      0x91000508u,  // [4]  add x8, x8, #1 (clobbers index_reg x8 after reload!)
      0xB0000009u,  // [5]  adrp x9, #0x10005000
      0xB8A8792Au,  // [6]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [7]  add x10, x9, x10
      0xD61F0140u,  // [8]  br x10
      0x52800140u,  // [9]  case 0: mov w0, #10
      0xD65F03C0u,  // [10] ret
      0x52800280u,  // [11] case 1: mov w0, #20
      0xD65F03C0u,  // [12] ret
      0x528003C0u,  // [13] case 2: mov w0, #30
      0xD65F03C0u,  // [14] ret
      0x52800500u,  // [15] case 3: mov w0, #40
      0xD65F03C0u,  // [16] ret
      0x52800C60u,  // [17] default: mov w0, #99
      0xD65F03C0u,  // [18] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 9u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 11u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 13u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 15u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 19u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // (7) Negative: cmp_rn overwrite between store and cmp -> MUST NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8]
      0x91000400u,  // [1]  add x0, x0, #1 (clobbers cmp_rn x0 between store and cmp!)
      0xF1000C1Fu,  // [2]  cmp x0, #3 (subs xzr, x0, #3, Rd == 31)
      0x540001C8u,  // [3]  b.hi +56 -> [17] default
      0xF94007E8u,  // [4]  ldr x8, [sp, #8]
      0xB0000009u,  // [5]  adrp x9, #0x10005000
      0xB8A8792Au,  // [6]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [7]  add x10, x9, x10
      0xD61F0140u,  // [8]  br x10
      0x52800140u,  // [9]  case 0: mov w0, #10
      0xD65F03C0u,  // [10] ret
      0x52800280u,  // [11] case 1: mov w0, #20
      0xD65F03C0u,  // [12] ret
      0x528003C0u,  // [13] case 2: mov w0, #30
      0xD65F03C0u,  // [14] ret
      0x52800500u,  // [15] case 3: mov w0, #40
      0xD65F03C0u,  // [16] ret
      0x52800C60u,  // [17] default: mov w0, #99
      0xD65F03C0u,  // [18] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 9u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 11u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 13u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 15u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 19u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // (8) Negative: store width (64-bit) != reload width (32-bit) -> MUST NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8] (64-bit store)
      0xF1000C1Fu,  // [1]  cmp x0, #3 (64-bit cmp)
      0x540001C8u,  // [2]  b.hi +56 -> [16] default
      0xB9400BE8u,  // [3]  ldr w8, [sp, #8] (32-bit reload -> width mismatch!)
      0xB0000009u,  // [4]  adrp x9, #0x10005000
      0xB8A8792Au,  // [5]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [6]  add x10, x9, x10
      0xD61F0140u,  // [7]  br x10
      0x52800140u,  // [8]  case 0: mov w0, #10
      0xD65F03C0u,  // [9]  ret
      0x52800280u,  // [10] case 1: mov w0, #20
      0xD65F03C0u,  // [11] ret
      0x528003C0u,  // [12] case 2: mov w0, #30
      0xD65F03C0u,  // [13] ret
      0x52800500u,  // [14] case 3: mov w0, #40
      0xD65F03C0u,  // [15] ret
      0x52800C60u,  // [16] default: mov w0, #99
      0xD65F03C0u,  // [17] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 8u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 10u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 12u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 14u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 18u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }

  // (9) Negative: 32-bit CMP with 64-bit spill/reload -> MUST NOT match
  {
    hex::Arena arena;
    arena.init_fixed(g_arena_buf, sizeof(g_arena_buf));
    const uint32_t words[] = {
      0xF90007E0u,  // [0]  str x0, [sp, #8] (64-bit store)
      0x71000C1Fu,  // [1]  cmp w0, #3 (32-bit cmp -> upper 32 bits unchecked!)
      0x540001C8u,  // [2]  b.hi +56 -> [16] default
      0xF94007E8u,  // [3]  ldr x8, [sp, #8] (64-bit reload)
      0xB0000009u,  // [4]  adrp x9, #0x10005000
      0xB8A8792Au,  // [5]  ldrsw x10, [x9, x8, lsl #2]
      0x8B0A012Au,  // [6]  add x10, x9, x10
      0xD61F0140u,  // [7]  br x10
      0x52800140u,  // [8]  case 0: mov w0, #10
      0xD65F03C0u,  // [9]  ret
      0x52800280u,  // [10] case 1: mov w0, #20
      0xD65F03C0u,  // [11] ret
      0x528003C0u,  // [12] case 2: mov w0, #30
      0xD65F03C0u,  // [13] ret
      0x52800500u,  // [14] case 3: mov w0, #40
      0xD65F03C0u,  // [15] ret
      0x52800C60u,  // [16] default: mov w0, #99
      0xD65F03C0u,  // [17] ret
    };
    const int32_t offs[4] = {
      static_cast<int32_t>((kBaseAddr + 8u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 10u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 12u * 4u) - kTableVa),
      static_cast<int32_t>((kBaseAddr + 14u * 4u) - kTableVa),
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    run_jt(words, 18u, offs, arena, &txt, &len);
    assert(!contains(txt, len, "case 3:"));
  }
}
int main() {
  test_frame_adrp_bl_ret();
  test_adrp_invalidation_and_xzr_and_q_store();
  test_bcond_lslv_asrv_div_sp_prfm_ldnp_fcvtau_cas_csel();
  test_self_recursion_and_cross_label_adrp();
  test_guards_oom_and_table_overflow();
  test_sparse_self_recursion_and_trailing_fallback_label();
  test_wave23_instructions_and_pass_sync();
  test_wave25_neon_fmov_1word_and_structurizer();
  test_wave26_structurizer_and_stubs();
  test_wave27_fixes_insns_and_structurizer_v3();
  test_wave29_structurizer_v4_and_wall_cleanup();
  test_wave30_structurizer_v5();
  test_wave31_zero_goto_state_machine();
  test_wave32_readability_upgrades();
  test_wave33_track_a_readability();
  test_track2_movk_folding_and_dead_fp_sync();
  test_track_a_nzcv_elimination();
  test_r2_neon_stack_tailcall_and_abi();
  test_r3_fmov_adrp_and_fp_ldp();
  test_r3_fp_neon_live_in_and_float_params();
  test_r4_simd_fneg_fcvtn_livein_fp_ret_stack_args_adrp_spill();
  test_r5_fp_bitcast_guard_and_bl_passthrough_args();
  test_r5_advsimd_fmla_trn_st1_addl_shrn_shl_and_fp_guard();
  test_wasm_quality_tracks_b_c_e();
  test_swarm1_audit_fixes();
  test_p5_p6_p7_lane2_features();
  test_w13_spilled_clang_o0_jumptable();
  std::puts("test_arm64_general_emit_native: PASS");
  return 0;
}
