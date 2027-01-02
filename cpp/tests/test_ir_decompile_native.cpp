#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <memory>
#include <string>
#include <vector>

#include "abi/arm64_abi_classifier.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_fresh_return.hpp"
#include "decompiler/ir/ir_nullable_allocator_return.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"
#include "decompiler/known_call_sigs_table.hpp"

using namespace hex::decompiler::ir;
using hex::abi::Arm64AbiVariant;
using hex::abi::CallPrototype;
using hex::abi::TriBool;
using hex::abi::TypeDesc;

namespace {

static uint32_t g_checks = 0u;

#define CHECK(cond)                                                          \
  do {                                                                       \
    ++g_checks;                                                              \
    if (!(cond)) {                                                           \
      std::fprintf(stderr, "[FAIL] %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      assert(cond);                                                          \
      return;                                                                \
    }                                                                        \
  } while (0)

static constexpr uint64_t kBase = 0x100000ULL;

// The function body, after the header's callee declarations and signature.
static const char* body_text(const char* text) {
  const char* open = text ? std::strstr(text, "\n{\n") : nullptr;
  return open ? open + 3 : nullptr;
}

// PR #10016: Clang -O1 + ASan inlines repeated test fixtures, producing a
// 9,532,216-byte main frame on an 8 MiB stack. Give each large context an
// independent lifetime off the stack, including sessions that embed one.
static uint8_t g_out_buf1[1024u * 1024u];
static uint8_t g_out_buf2[1024u * 1024u];
static uint8_t g_scratch_buf1[2u * 1024u * 1024u];
static uint8_t g_scratch_buf2[2u * 1024u * 1024u];
static uint8_t g_tiny_out_buf[1024u];

static inline uint32_t enc_ret() { return 0xD65F03C0u; }
static inline uint32_t enc_movz_w(uint32_t rd, uint32_t imm16) {
  return 0x52800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}
static inline uint32_t enc_movz_x(uint32_t rd, uint32_t imm16) {
  return 0xD2800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}
static inline uint32_t enc_add_x(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0x8B000000u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}
static inline uint32_t enc_bl(int32_t delta_words) {
  return 0x94000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
// FMOV Dd, #1.0 (imm8 = 0x70)
static inline uint32_t enc_fmov_d_one(uint32_t d) {
  return 0x1E601000u | (0x70u << 13u) | (d & 31u);
}

static bool str_contains(const char* haystack, uint32_t len, const char* needle) {
  if (!haystack || !needle) return false;
  const size_t nlen = std::strlen(needle);
  if (nlen == 0u) return true;
  if (len < nlen) return false;
  for (uint32_t i = 0u; i + nlen <= len; ++i) {
    if (std::memcmp(haystack + i, needle, nlen) == 0) return true;
  }
  return false;
}

static void test_integer_formal_raw_view() {
  constexpr uint32_t words[] = {0x2a0003e0u, 0xd65f03c0u}; // mov w0,w0; ret
  for (const uint8_t kind : {0u, 160u, 144u, 32u}) {
    auto ctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    ctx->reset();
    CHECK(ctx->set_func(nullptr, 0u, "uint64_t", 8u) == HEX_OK);
    ctx->integer_formal_count = kind ? 1u : 0u;
    ctx->integer_formal_kind[0] = kind;
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words; in.word_count = 2u; in.base_addr = kBase;
    in.name = "word_as_u"; in.name_len = 9u;
    in.output_intent = IrV2OutputIntent::Display;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.user_ctx = ctx.get();
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK);
    CHECK(r.validate.ok && r.loss_flags == 0u);
    if (kind == 160u) {
      CHECK(str_contains(r.text, r.text_len, "(int32_t hex_formal_1)"));
      CHECK(str_contains(r.text, r.text_len, "uint32_t a1 = (uint32_t)hex_formal_1;"));
      ctx->objc_c_syntax = true;
      out.init_fixed(g_out_buf2, sizeof(g_out_buf2));
      scratch.init_fixed(g_scratch_buf2, sizeof(g_scratch_buf2));
      IrV2Result c{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &c) == HEX_OK);
      CHECK(c.text_len == r.text_len && !std::memcmp(c.text, r.text, r.text_len));
    } else CHECK(str_contains(r.text, r.text_len, "(uint32_t a1)"));
    CHECK(str_contains(r.text, r.text_len, "return a1;"));
  }
}

static void test_leaf_return_lanes() {
  // A64W-R3-001: mov x8,x0; add x0,x1,x0; eor x1,x1,x8; ret.
  const uint32_t pair[] = {0xaa0003e8u, 0x8b000020u, 0xca080021u, enc_ret()};
  const uint32_t consumed[] = {pair[0], pair[2], pair[1], enc_ret()};
  // A dead X1 computation is not an independent return lane, even if
  // X0 and X1 share one input. ADD X0,X0,#1 / EOR X1,X1,X2 / RET.
  const uint32_t unrelated[] = {0x91000400u, 0xca020021u, enc_ret()};
  const uint32_t one_shared[] = {pair[1], unrelated[1], enc_ret()};
  // D8-R3-001: MOVI D0,#0 is width-polymorphic.
  const uint32_t zero[] = {0x2f00e400u, enc_ret()};
  // IR-R2-D5-001: FADD D2,D0,D1; CMP WZR,WZR; FCSEL S0,S2,S1,EQ.
  const uint32_t fcsel[] = {0x1e612802u, 0x6b1f03ffu, 0x1e210c40u, enc_ret()};
  for (const auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile})
    for (const auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64})
      for (const auto words : {pair, consumed, unrelated, one_shared, zero, fcsel}) {
        for (const bool explicit_scalar : {false, true}) {
          if (explicit_scalar && words != pair) continue;
          hex::Arena out, scratch;
          out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
          scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
          IrV2Inputs in{};
          in.words = words;
          in.word_count = words == zero ? 2u : (words == unrelated || words == one_shared) ? 3u : 4u;
          in.base_addr = kBase;
          in.output_intent = intent;
          in.abi_variant = abi;
          auto ctx = std::make_unique<hex::decompiler::UserDecompileContext>();
          if (words == zero || explicit_scalar) {
            const auto* type = explicit_scalar ? "uint64_t" : "long double";
            CHECK(ctx->set_func("f", 1u, type, std::strlen(type)) == HEX_OK);
            in.user_ctx = ctx.get();
          }
          IrV2Result res{};
          auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
          if (words == zero && abi == Arm64AbiVariant::AAPCS64) {
            CHECK(st == HEX_ERR_UNSUPPORTED && !res.text);
            continue;
          }
          CHECK(st == HEX_OK && res.text && res.validate.ok && !res.loss_flags);
          if (words == zero) {
            CHECK(std::strstr(res.text, "long double f("));
            CHECK(std::strstr(res.text, "return 0.0;"));
          } else if (words == fcsel) {
            CHECK(std::strstr(res.text, "double from; uint64_t to;"));
            CHECK(std::strstr(res.text, "uint32_t from; float to;"));
            CHECK(std::strstr(res.text, ".from = fa1 + fa2"));
          } else if (words == unrelated || words == one_shared) {
            CHECK(!std::strstr(res.text, "hex_ret_gp2_t"));
            CHECK(std::strstr(res.text, words == unrelated ? "return a1 + 1;" : "return a2 + a1;"));
          } else if (words == pair && !explicit_scalar) {
            CHECK(std::strstr(res.text, "hex_ret_gp2_t sub_"));
            CHECK(std::strstr(res.text, ".r0 = a2 + a1;"));
            CHECK(std::strstr(res.text, ".r1 = a2 ^ a1;"));
            CHECK(std::strstr(res.text, "return __gp2_ret;"));
          } else {
            CHECK(!std::strstr(res.text, "hex_ret_gp2_t"));
            CHECK(std::strstr(res.text, explicit_scalar ? "return a2 + a1;" : "return (a2 ^ a1) + a1;"));
          }
        }
      }
}

static void test_return_42() {
  const uint32_t prog[] = {
      enc_movz_w(0u, 42u),  // mov w0, #42
      enc_ret(),            // ret
  };

  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 2u;
  in.base_addr = kBase;
  in.name = "ret42";
  in.name_len = 5u;
  in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;

  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  CHECK(st == HEX_OK);
  CHECK(res.status == HEX_OK);
  CHECK(res.failed_stage == IRV2_OK);
  CHECK(res.text != nullptr);
  CHECK(res.text_len > 0u);
  CHECK(res.line_count > 0u);
  CHECK(res.linemap != nullptr);
  CHECK(res.linemap_count > 0u);
  CHECK(res.goto_count == 0u);
  CHECK(!res.user_ctx_applied);
  CHECK(str_contains(res.text, res.text_len, "return 42;"));
}

static void test_no_proto_clobber_g14() {
  const uint32_t prog[] = {
      enc_movz_x(1u, 5u),   // mov x1, #5
      enc_bl(16),           // bl f (no prototype)
      enc_add_x(0u, 0u, 1u), // add x0, x0, x1
      enc_ret(),            // ret
  };

  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 4u;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;

  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  // `add x0, x0, x1` after the call reads x1, which the call clobbered. There
  // is no C value for it, so the fail-closed validator rejects the output
  // (IRV2_VALIDATE) instead of printing a guessed value.
  CHECK(st == HEX_OK);
  CHECK(res.status == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.validate.unhandled_op_count == 0u);
  CHECK(res.text != nullptr);
  CHECK(str_contains(res.text, res.text_len, "hex_ret_gp2_t"));
  // G14: bl f clobbers x1; x1 must not be propagated as literal 5 into add.
  CHECK(!str_contains(res.text, res.text_len, "+ 5"));
  CHECK(!str_contains(res.text, res.text_len, "5 +"));
  CHECK(!str_contains(res.text, res.text_len, "(5)"));
}

struct DoubleProtoCtx {
  uint64_t target;
};

static bool resolve_double_g(void* user, uint64_t target, uint32_t /*call_inst_id*/, CallPrototype* out) {
  const DoubleProtoCtx* ctx = static_cast<const DoubleProtoCtx*>(user);
  if (!ctx || !out || target != ctx->target) return false;
  static const TypeDesc kDoubleDesc = []() {
    TypeDesc t{};
    t.type_name = "double";
    t.bits = 64u;
    t.bytes = 8u;
    return t;
  }();
  *out = CallPrototype{};
  out->has_args = true;
  out->arg_count = 1u;
  out->fixed_param_count = -1;
  out->args = &kDoubleDesc;
  out->has_return = true;
  out->ret = kDoubleDesc;
  return true;
}

static const char* resolve_callee_g(void* user, uint64_t target, uint32_t* out_len) {
  const DoubleProtoCtx* ctx = static_cast<const DoubleProtoCtx*>(user);
  if (!ctx || target != ctx->target) return nullptr;
  if (out_len) *out_len = 1u;
  return "g";
}

static void test_double_proto_call_arg() {
  const uint32_t prog[] = {
      enc_fmov_d_one(0u),  // fmov d0, #1.0
      enc_bl(16),          // bl g
      enc_ret(),           // ret
  };
  const uint64_t g_addr = kBase + 4ULL + 16ULL * 4ULL;
  DoubleProtoCtx pctx{g_addr};

  SsaCallProtoLookup protos{};
  protos.resolve = resolve_double_g;
  protos.user = &pctx;

  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 3u;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
  in.protos = &protos;
  in.callee_name = resolve_callee_g;
  in.callee_name_user = &pctx;

  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  CHECK(st == HEX_OK);
  CHECK(res.status == HEX_OK);
  CHECK(res.failed_stage == IRV2_OK);
  CHECK(res.text != nullptr);
  CHECK(res.partial_call_count == 0u);
  // Expect call to g(...) with 1 argument (not empty g() and no comma inside g(...)).
  const char* body = body_text(res.text);
  CHECK(body != nullptr);
  // The direct callee is declared before the function; the call is in the body.
  CHECK(std::strstr(res.text, "extern ") != nullptr && std::strstr(res.text, " g();\n") != nullptr);
  const char* call_pos = std::strstr(body, "g(");
  CHECK(call_pos != nullptr);
  const char* close_pos = std::strchr(call_pos, ')');
  CHECK(close_pos != nullptr);
  CHECK(close_pos > call_pos + 2);
  bool has_comma = false;
  for (const char* p = call_pos + 2; p < close_pos; ++p) {
    if (*p == ',') { has_comma = true; break; }
  }
  CHECK(!has_comma);
}

struct TailProtoCtx {
  uint64_t target;
  const TypeDesc* type;
};

static bool resolve_tail_proto(void* user, uint64_t target, uint32_t, CallPrototype* out) {
  const TailProtoCtx& ctx = *static_cast<const TailProtoCtx*>(user);
  if (target != ctx.target || !ctx.type) return false;
  *out = CallPrototype{};
  out->has_args = true;
  out->has_return = true;
  out->fixed_param_count = -1;
  out->ret = *ctx.type;
  return true;
}

static const char* resolve_tail_target(void*, uint64_t, uint32_t* len) {
  *len = 6u;
  return "target";
}

static void test_gpr2_return_pieces_use_one_proven_call() {
  // x0 and x1 are separate register-width values even if C represents
  // their producing call by one signed or unsigned __int128 temporary.
  const uint32_t both[] = {
      enc_bl(16), 0xCA010000u, enc_ret()  // bl target; eor x0,x0,x1; ret
  };
  const uint32_t high[] = {
      enc_bl(16), 0xAA0103E0u, enc_ret()  // bl target; mov x0,x1; ret
  };
  const uint32_t low_zero[] = {
      enc_bl(16), 0xB4000060u, enc_movz_x(0u, 1u), enc_ret(),  // cbz x0, done
      enc_movz_x(0u, 0u), enc_ret(),
  };
  struct Case { const uint32_t* words; uint32_t count; bool need_high; bool is_signed; };
  const Case tests[] = {{both, 3u, true, false}, {high, 3u, true, true},
                        {low_zero, 6u, false, false}};
  for (const Case& test : tests) {
    TypeDesc wide{};
    wide.type_name = test.is_signed ? "__int128" : "unsigned __int128";
    wide.bits = 128u;
    wide.bytes = 16u;
    wide.is_signed = test.is_signed ? TriBool::TRUE_VAL : TriBool::FALSE_VAL;
    TailProtoCtx ctx{kBase + 64u, &wide};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = test.words; in.word_count = test.count; in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    IrV2Result ret{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &ret) == HEX_OK);
    CHECK(ret.validate.ok);
    CHECK(ret.loss_flags == HEX_DECOMP_LOSS_NONE);
    CHECK(ret.text != nullptr);
    const char* body = body_text(ret.text);
    CHECK(body != nullptr);
    const char* call = std::strstr(body, "target()");
    CHECK(call != nullptr && std::strstr(call + 1, "target()") == nullptr);
    CHECK(str_contains(ret.text, ret.text_len, "(uint64_t)"));
    CHECK(str_contains(ret.text, ret.text_len, ">> 64") == test.need_high);
    if (test.is_signed) CHECK(str_contains(ret.text, ret.text_len, "(unsigned __int128)"));
  }
  // Identical code must not treat a narrower scalar, a two-register
  // aggregate, or a caller-inferred wide prototype as the scalar ABI proof.
  for (uint32_t mode = 0u; mode < 3u; ++mode) {
    TypeDesc type{};
    type.type_name = mode == 0u ? "uint64_t" : mode == 1u ? "struct word_pair" : "unsigned __int128";
    type.bits = mode == 0u ? 64u : 128u;
    type.bytes = type.bits / 8u;
    type.is_aggregate = mode == 1u ? TriBool::TRUE_VAL : TriBool::FALSE_VAL;
    TailProtoCtx ctx{kBase + 64u, &type};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = both; in.word_count = 3u; in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    static hex::decompiler::UserDecompileContext user{};
    if (mode == 2u) {
      user.reset();
      CHECK(user.add_call_proto(ctx.target, 0u, 0u, 2u, nullptr, 0u) == HEX_OK);
      in.user_ctx = &user;
    }
    IrV2Result ret{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &ret) == HEX_ERR_UNSUPPORTED);
    CHECK(!ret.validate.ok);
    CHECK(ret.text == nullptr || !str_contains(ret.text, ret.text_len, ">> 64"));
  }
}

static void test_wide_wrapper_return_requires_both_ret_pieces() {
  const uint32_t normal[] = {enc_bl(16), enc_ret()};
  const uint32_t replaced_hi[] = {enc_bl(16), enc_movz_x(1u, 7u), enc_ret()};
  const uint32_t computed[] = {enc_movz_x(0u, 3u), enc_movz_x(1u, 7u), enc_ret()};
  const uint32_t tail[] = {0x14000010u};  // b target
  struct Case {
    const uint32_t* words;
    uint32_t count;
    const char* return_type;
    bool typed_target;
    bool reject;
  };
  const Case cases[] = {
      {normal, 2u, "unsigned __int128", true, true},
      {normal, 2u, "__int128", true, true},
      {replaced_hi, 3u, "unsigned __int128", true, true},
      {computed, 3u, "__uint128_t", false, true},
      {normal, 2u, nullptr, true, false},
      {normal, 2u, "uint64_t", true, false},
      {tail, 1u, "unsigned __int128", true, false},
  };
  for (const Case& c : cases) {
    TypeDesc wide{};
    wide.type_name = "unsigned __int128";
    wide.bits = 128u;
    wide.bytes = 16u;
    wide.is_signed = TriBool::FALSE_VAL;
    TailProtoCtx ctx{kBase + 64u, c.typed_target ? &wide : nullptr};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    static hex::decompiler::UserDecompileContext user{};
    user.reset();
    IrV2Inputs in{};
    in.words = c.words; in.word_count = c.count; in.base_addr = kBase;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    if (c.return_type) {
      CHECK(user.set_func("wide_wrapper", 12u, c.return_type, std::strlen(c.return_type)) == HEX_OK);
      in.user_ctx = &user;
    }
    IrV2Result ret{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &ret) ==
          (c.reject ? HEX_ERR_UNSUPPORTED : HEX_OK));
    if (c.reject) {
      CHECK(!ret.validate.ok);
      CHECK((ret.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      CHECK(ret.text == nullptr);
    } else {
      CHECK(ret.validate.ok);
      if (c.words == tail) {
        CHECK(ret.loss_flags == HEX_DECOMP_LOSS_NONE);
        CHECK(str_contains(ret.text, ret.text_len, "return target();"));
      } else {
        CHECK(!str_contains(ret.text, ret.text_len, "unsigned __int128 wide_wrapper("));
      }
    }
  }
}

static void test_indirect_branch_to_local_page_address() {
  constexpr uint64_t base = 0x1010u;
  // Target 0x101c is inside this instruction range, but ADRP's page
  // 0x1000 is below its start. The direct B form is a known CFG edge.
  const uint32_t adr[] = {0x10000069u, 0xd61f0120u, 0xd503201fu, enc_movz_w(0, 42), enc_ret()};
  const uint32_t adrp[] = {0x90000009u, 0x91007129u, 0xd61f0120u, enc_movz_w(0, 42), enc_ret()};
  // ADRP x9,page; mov x10,#32; add x9,x10,x9; br x9; local:
  const uint32_t adrp_reversed[] = {0x90000009u, 0xd280040au, 0x8b090149u, 0xd61f0120u,
                                   enc_movz_w(0, 42), enc_ret()};
  // Same page, but target == end of the five-word range (0x1024).
  const uint32_t external[] = {0x90000009u, 0x91009129u, 0xd61f0120u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t absolute[] = {0xd2820310u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t absolute_end[] = {0xd2820410u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  // PHI and SELECT each choose local 0x1024 or exact-end 0x102c.
  const uint32_t absolute_phi[] = {0x34000060u, 0xd2820490u, 0x14000002u, 0xd2820590u,
                                   0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  // Two distinct local destinations reach the same BR; the lexical last
  // MOVZ must not turn this into an unconditional direct branch.
  const uint32_t shared_local_br[] = {0x34000060u, 0xd2820490u, 0x14000002u, 0xd2820590u,
                                     0xd61f0200u, enc_movz_w(0, 42), enc_ret(),
                                     enc_movz_w(0, 99), enc_ret()};
  const uint32_t absolute_select[] = {0xf100001fu, 0xd2820490u, 0xd2820591u, 0x9a910210u,
                                      0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  // 0x1018 is a local-looking constant operand, not the computed destination.
  const uint32_t incidental[] = {0xd2820309u, 0xca090010u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t direct[] = {0x14000002u, 0xd503201fu, enc_movz_w(0, 42), enc_ret()};
  // movz x16,#0x1020; nop; br x16; brk; movz x16,#0x102c; movz x17,#0x1014;
  // br x17. The second BR (resolved later) targets the nop, so the first BR
  // also runs with x16 = 0x102c: it has no single straight-line constant.
  const uint32_t later_target[] = {0xd2820410u, 0xd503201fu, 0xd61f0200u, 0xd4200000u,
                                   0xd2820590u, 0xd2820291u, 0xd61f0220u,
                                   enc_movz_w(0, 42), enc_ret()};
  // adr x10,local; mov x9,x10 (ORR x9, XZR, x10); br x9; local:
  const uint32_t adr_mov[] = {0x1000006au, 0xaa0a03e9u, 0xd61f0120u, enc_movz_w(0, 42), enc_ret()};
  // adr x10,local; and x9,xzr,x10,lsr #0; br x9. AND with XZR is zero, not
  // a copy of x10, so the branch must not become a jump to `local`.
  const uint32_t adr_and_zero[] = {0x1000006au, 0x8a4a03e9u, 0xd61f0120u, enc_movz_w(0, 42),
                                   enc_ret()};
  const struct Case {
    const char* label;
    const uint32_t* words;
    uint32_t count;
    bool reject;
    bool complete;
  } cases[] = {
      {"local ADR", adr, 5u, false, true},
      {"local ADR through MOV", adr_mov, 5u, false, true},
      {"AND with XZR is not a MOV", adr_and_zero, 5u, false, false},
      {"local ADRP+ADD", adrp, 5u, false, true},
      {"local ADRP+ADD reversed", adrp_reversed, 6u, false, true},
      {"external exact end", external, 5u, false, false},
      {"local absolute constant", absolute, 4u, false, true},
      {"local absolute constant via PHI", absolute_phi, 7u, true, false},
      {"shared local indirect branch", shared_local_br, 9u, true, false},
      {"local absolute constant via SELECT", absolute_select, 7u, true, false},
      {"external absolute exact end", absolute_end, 4u, false, false},
      {"incidental local-looking integer", incidental, 5u, false, false},
      {"direct local B", direct, 4u, false, true},
      {"later BR target inside an earlier BR's run", later_target, 9u, true, false},
  };
  for (const auto& c : cases) {
    const auto require = [&](bool ok, const char* detail) {
      ++g_checks;
      if (ok) return;
      std::fprintf(stderr, "[FAIL] %s: %s\n", c.label, detail);
      std::abort();
    };
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = c.words;
    in.word_count = c.count;
    in.base_addr = base;
    in.name = "local_branch";
    in.name_len = 12u;
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    require(status == (c.reject ? HEX_ERR_UNSUPPORTED : HEX_OK), "unexpected decompile status");
    if (c.reject) {
      require(res.failed_stage == IRV2_VALIDATE, "wrong failure stage");
      require((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u, "missing unsupported loss");
    } else if (c.complete) {
      require(res.loss_flags == HEX_DECOMP_LOSS_NONE, "unexpected direct-branch loss");
      require(str_contains(res.text, res.text_len, "return 42;"), "lost direct return value");
    } else {
      require((res.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL) != 0u, "missing external-call loss");
    }
    out_arena.reset();
    scratch_arena.reset();
    auto session = std::make_unique<hex::decompiler::DecompSession>();
    session->emit = &out_arena;
    session->scratch = &scratch_arena;
    const HexStatus published = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        *session, c.words, c.count, base, in.name, in.name_len);
    require(published == status, "unexpected publication status");
    require((session->result.text == nullptr) == c.reject, "unexpected published C pointer");
    require((session->result.text_len == 0u) == c.reject, "unexpected published C length");
  }
}

// PR #10016 review thread 4838360652. `adr x8, loop; loop: br x8` branches
// to itself with the same x8 on every iteration; the merge base emitted
// `while (1)`, while the barrier that its own resolution added at `loop`
// turned it into an unsupported indirect tail call. Folding stays refused
// when another branch can reach the loop head without the definition, or
// when the run between the target and the BR rewrites the register.
static void test_indirect_branch_self_loop() {
  constexpr uint64_t base = 0x10000u;
  const uint32_t self[] = {0x10000028u, 0xd61f0100u};                 // adr x8,1f; 1: br x8
  const uint32_t store[] = {0x10000028u, 0xf9000020u, 0xd61f0100u};   // 1: str x0,[x1]; br x8
  const uint32_t bypass[] = {0xb4000041u, 0x10000028u, 0x91000400u,   // cbz x1,1f; adr x8,1f
                             0xd61f0100u};                            // 1: add x0,x0,#1; br x8
  const uint32_t rewrite[] = {0x10000008u, 0x91001108u, 0xd61f0100u}; // 0: adr x8,0b; add x8,#4
  const struct Case {
    const char* label;
    const uint32_t* words;
    uint32_t count;
    bool loop;
    const char* body;
  } cases[] = {
      {"self loop", self, 2u, true, nullptr},
      {"self loop with a store", store, 3u, true, "*a2 = a1;"},
      {"loop head reached around the definition", bypass, 4u, false, nullptr},
      {"register rewritten between target and BR", rewrite, 3u, false, nullptr},
  };
  for (const auto& c : cases) {
    const auto check = [&](bool ok, const char* label) {
      ++g_checks;
      if (ok) return;
      std::fprintf(stderr, "[FAIL] self loop: %s\n", label);
      std::abort();
    };
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = c.words;
    in.word_count = c.count;
    in.base_addr = base;
    in.name = "self_loop";
    in.name_len = 9u;
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    if (c.loop) {
      check(status == HEX_OK, c.label);
      check(res.loss_flags == HEX_DECOMP_LOSS_NONE, c.label);
      check(str_contains(res.text, res.text_len, "while (1)"), c.label);
      if (c.body) check(str_contains(res.text, res.text_len, "uint64_t* a2"), c.label);
      check(c.body == nullptr || str_contains(res.text, res.text_len, c.body), c.label);
    } else {
      // Not a local loop: an unresolved BR is never published as one.
      check(status != HEX_OK || !str_contains(res.text, res.text_len, "while (1)"), c.label);
    }
  }
}

// The same immediates denote different destinations in a W versus X CSEL.
// Keep these separate from the full-width-only branch tests: these fixtures
// exercise the additional zero-extension proof, not rendering of external calls.
static void test_indirect_branch_uses_select_register_width() {
  constexpr uint64_t low = 0x1010u;
  constexpr uint64_t high = 0x100001010ULL;
  // cmp x0,#0; x16=0x100001028; x17=0x1030; csel w16,w16,w17,eq; br x16.
  // At low base 0x1028 is local; 0x1030 is the excluded end.
  const uint32_t w_sel[] = {0xf100001fu, 0xd2820510u, 0xf2c00030u, 0xd2820611u,
                             0x1a910210u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t x_sel[] = {0xf100001fu, 0xd2820510u, 0xf2c00030u, 0xd2820611u,
                             0x9a910210u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  // TST clears C: CS chooses the external second arm, CC the local first arm.
  const uint32_t w_tst_cs[] = {0xea00001fu, 0xd2820510u, 0xf2c00030u, 0xd2820611u,
                                0x1a912210u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t w_tst_cc[] = {0xea00001fu, 0xd2820510u, 0xf2c00030u, 0xd2820611u,
                                0x1a913210u, 0xd61f0200u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t w_low[] = {0xf100001fu, 0xd2820390u, 0xd2820491u, 0x1a910210u,
                             0xd61f0200u, enc_movz_w(0, 42), enc_ret()};

  // W CSEL is then moved through a full-width copy, or merged into a
  // full-width PHI whose other predecessor selects a different external PC.
  const uint32_t w_copy[] = {0xf100001fu, 0xd2820590u, 0xf2c00030u, 0xd2820691u,
                              0x1a910210u, 0xaa1003f2u, 0xd61f0240u, enc_movz_w(0, 42), enc_ret()};
  const uint32_t w_phi[] = {0xf100001fu, 0xd2820710u, 0xf2c00030u, 0xd2820811u,
                             0x1a910210u, 0xb4000061u, 0xaa1003f2u, 0x14000002u,
                             0xd2820892u, 0xd61f0240u, enc_movz_w(0, 42), enc_ret()};

  const struct Case {
    const char* label;
    const uint32_t* words;
    uint32_t count;
    uint64_t base;
    bool local;
  } cases[] = {
      {"TST CS ignores unreachable local W arm", w_tst_cs, 8u, low, false},
      {"TST CC retains reachable local W arm", w_tst_cc, 8u, low, true},
      {"W truncates into low local range", w_sel, 8u, low, true},
      {"W truncates out of high local range", w_sel, 8u, high, false},
      {"X preserves high target outside low range", x_sel, 8u, low, false},
      {"X preserves high target inside high range", x_sel, 8u, high, true},
      {"W forwards constants already in low range", w_low, 7u, low, true},
      {"X COPY preserves W SELECT into low local range", w_copy, 9u, low, true},
      {"X COPY preserves W SELECT outside high local range", w_copy, 9u, high, false},
      {"X PHI preserves W SELECT into low local range", w_phi, 12u, low, true},
      {"X PHI preserves W SELECT outside high local range", w_phi, 12u, high, false},
  };
  for (const auto& c : cases) {
    const auto require = [&](bool ok, const char* detail) {
      ++g_checks;
      if (ok) return;
      std::fprintf(stderr, "[FAIL] %s: %s\n", c.label, detail);
      std::abort();
    };
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto session = std::make_unique<hex::decompiler::DecompSession>();
    session->emit = &emit;
    session->scratch = &scratch;
    const auto status = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        *session, c.words, c.count, c.base, "select_branch", 13u);
    require(status == (c.local ? HEX_ERR_UNSUPPORTED : HEX_OK), "unexpected publication status");
    require((session->result.text == nullptr) == c.local, "unexpected published C pointer");
    require((session->result.text_len == 0u) == c.local, "unexpected published C length");
  }
}

static void test_tail_call_return_contract() {
  const uint32_t plain[] = {0x14000040u};  // b target
  const uint32_t framed[] = {0xA9BF7BFDu, 0x910003FDu, 0xA8C17BFDu, 0x14000040u};
  // cbz x1, tail; mov x0, #1; ret; tail: b target
  const uint32_t mixed[] = {0xB4000061u, enc_movz_x(0u, 1u), enc_ret(), 0x14000040u};
  const TypeDesc i64 = []() {
    TypeDesc t{};
    t.type_name = "int64_t";
    t.bits = 64u;
    t.bytes = 8u;
    t.is_signed = TriBool::TRUE_VAL;
    return t;
  }();
  // PR #10194 D4-R9-001. A prototype may specify the spelling
  // without a separate signedness field.
  TypeDesc i32{};
  i32.type_name = "int32_t";
  i32.bits = 32u;
  i32.bytes = 4u;
  i32.is_signed = TriBool::UNSET;
  const TypeDesc f64 = []() {
    TypeDesc t{};
    t.type_name = "double";
    t.bits = 64u;
    t.bytes = 8u;
    return t;
  }();
  const TypeDesc no_value = []() {
    TypeDesc t{};
    t.type_name = "void";
    t.is_void = true;
    return t;
  }();
  struct Case {
    const uint32_t* words;
    uint32_t count;
    const TypeDesc* callee_type;
    const char* signature;
    const char* sequence;
    bool unknown;
    bool inferred = false;
    const char* caller_ret = nullptr;
    bool context_label = false;
  };
  const Case cases[] = {
      {plain, 1u, &i32, "int32_t wrapper(", "return target();", false},
      {plain, 1u, &i64, "int64_t wrapper(", "return target();", false},
      // PR #10186: an independent declaration remains valid with a user label.
      {plain, 1u, &i64, "int64_t wrapper(", "return target();", false, false, nullptr, true},
      {framed, 4u, &i64, "int64_t wrapper(", "return target();", false},
      {plain, 1u, &f64, "double wrapper(", "return target();", false},
      {plain, 1u, &f64, "double_t wrapper(", "return target();", false, false, "double_t"},
      {plain, 1u, &no_value, "void wrapper(", "target();", false},
      {plain, 1u, nullptr, "void wrapper(", "target(", true},
      {plain, 1u, &i64, "void wrapper(", "target(", true, true},
      {plain, 1u, &i64, "void wrapper(", "target();\n}", false, false, "void"},
      {plain, 1u, &i64, "void wrapper(", "target();\n}", false, false, "void "},
      {plain, 1u, &i64, "int64_t wrapper(", "return target();", false, false, "int64_t"},
      {plain, 1u, &f64, "int64_t wrapper(", "target(", true, false, "int64_t"},
      {plain, 1u, &no_value, "int64_t wrapper(", "target(", true, false, "int64_t"},
      {mixed, 4u, &i64, "int64_t wrapper(", "return target();", false},
      {mixed, 4u, &f64, "int64_t wrapper(", "target(", true},
  };
  for (const Case& test : cases) {
    hex::Arena out_arena;
    hex::Arena scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    TailProtoCtx ctx{kBase + (test.count - 1u) * 4u + 0x100u, test.callee_type};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    IrV2Inputs in{};
    in.words = test.words;
    in.word_count = test.count;
    in.base_addr = kBase;
    in.name = "wrapper";
    in.name_len = 7u;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    if (test.inferred || test.caller_ret || test.context_label) {
      static hex::decompiler::UserDecompileContext user_ctx{};
      user_ctx.reset();
      if (test.context_label) CHECK(user_ctx.add_name(ctx.target, "target", 6u) == HEX_OK);
      if (test.inferred) {
        CHECK(user_ctx.add_call_proto(ctx.target, 0u, 0u, 2u, nullptr, 0u) == HEX_OK);
      }
      if (test.caller_ret) {
        CHECK(user_ctx.set_func("wrapper", 7u, test.caller_ret, std::strlen(test.caller_ret)) == HEX_OK);
      }
      in.user_ctx = &user_ctx;
    }
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    if (test.callee_type == &i32) CHECK(!str_contains(res.text, res.text_len, "uint32_t wrapper("));
    CHECK(str_contains(res.text, res.text_len, test.signature));
    CHECK(str_contains(res.text, res.text_len, test.sequence));
    CHECK(((res.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL) != 0u) == test.unknown);
    if ((test.callee_type == &no_value && !test.caller_ret) ||
        (test.caller_ret && std::strncmp(test.caller_ret, "void", 4u) == 0)) {
      // The call is the last statement; REG-DISPLAY-FOLD drops `return;` there.
      CHECK(str_contains(res.text, res.text_len, "target();\n}"));
      CHECK(!str_contains(res.text, res.text_len, "return target();"));
    }
  }
}

static void test_explicit_direct_tail_return_only() {
  constexpr uint32_t tail_b = 0x14000040u, tail_br = 0xd61f0000u;
  enum class Meta { None, ReturnOnly, Full, CallerGuess, CalleeGuess, LabelOnly, FullCallerGuess, FullCalleeGuess };
  struct Case {
    const char* wrapper;
    const char* callee;
    uint32_t bits;
    uint32_t bytes;
    const char* hint;
    Meta metadata;
    bool dropped;
    bool reject_recompile;
    const char* call_ret;
    uint32_t instruction = tail_b;
  };
  struct Context { const Case* test; };
  const auto resolve = [](void* raw, uint64_t, uint32_t, CallPrototype* out) -> bool {
    const auto& c = *static_cast<Context*>(raw)->test;
    if (c.metadata == Meta::None) return false;
    *out = {};
    out->has_args = c.metadata == Meta::Full || c.metadata == Meta::FullCallerGuess ||
                    c.metadata == Meta::FullCalleeGuess;
    out->has_return = true;
    out->ret.type_name = c.callee;
    out->ret.abi_class_hint = c.hint;
    out->ret.is_void = std::strcmp(c.callee, "void") == 0;
    out->ret.bits = c.bits;
    out->ret.bytes = c.bytes;
    out->ret.is_signed = c.callee[0] == 'i' ? TriBool::TRUE_VAL : TriBool::FALSE_VAL;
    out->caller_inferred = c.metadata == Meta::CallerGuess || c.metadata == Meta::FullCallerGuess;
    out->callee_inferred = c.metadata == Meta::CalleeGuess || c.metadata == Meta::FullCalleeGuess;
    out->name_only = c.metadata == Meta::LabelOnly;
    return true;
  };
  using M = Meta;
  const Case cases[] = {
      {"double", "double", 64u, 8u, nullptr, M::ReturnOnly, false, false, "double"},
      {"float", "float", 32u, 4u, nullptr, M::ReturnOnly, false, false, "float"},
      {"float", "float", 0u, 0u, nullptr, M::ReturnOnly, false, false, "float"},
      {"double", "double", 0u, 0u, nullptr, M::ReturnOnly, false, false, "double"},
      {"float", "Float32", 0u, 0u, "FP", M::ReturnOnly, false, false, "float"},
      {"double", "CGFloat", 0u, 0u, nullptr, M::ReturnOnly, false, false, "double"},
      {"int32_t", "int32_t", 32u, 4u, nullptr, M::ReturnOnly, false, false, "int32_t"},
      {"uint64_t", "uint64_t", 64u, 8u, nullptr, M::ReturnOnly, false, false, "uint64_t"},
      {"double_t", "double", 64u, 8u, nullptr, M::ReturnOnly, false, false, "double"},
      {"void", "double", 64u, 8u, nullptr, M::ReturnOnly, false, false, "double"},
      {"void", "void", 0u, 0u, nullptr, M::ReturnOnly, false, false, "void"},
      {"void", "double", 64u, 8u, nullptr, M::Full, false, false, "double"},
      {"double", "double", 64u, 8u, nullptr, M::Full, false, false, "double"},
      // This patch must not alter the full-prototype path.
      {"double", "float", 64u, 8u, nullptr, M::Full, false, false, "double"},
      {"float", "double", 64u, 8u, nullptr, M::ReturnOnly, true, true, "double"},
      {"uint64_t", "double", 64u, 8u, nullptr, M::ReturnOnly, true, true, "double"},
      {"double", "uint64_t", 64u, 8u, nullptr, M::Full, true, true, "uint64_t"},
      {"double", "void", 0u, 0u, nullptr, M::ReturnOnly, true, true, nullptr},
      // Narrow integer wrappers read W0 too: D0 never becomes their result.
      {"uint16_t", "double", 64u, 8u, nullptr, M::Full, true, true, "double"},
      {"int16_t", "double", 64u, 8u, nullptr, M::ReturnOnly, true, true, "double"},
      {"uint8_t", "float", 32u, 4u, nullptr, M::Full, true, true, "float"},
      {"int8_t", "float", 32u, 4u, nullptr, M::ReturnOnly, true, true, "float"},
      {"uint16_t", "uint16_t", 16u, 2u, nullptr, M::Full, false, false, "uint16_t"},
      {"uint16_t", "int32_t", 32u, 4u, nullptr, M::Full, true, false, "int32_t"},
      // W0 = 0x1234 on return is 0x1234 to the caller, not a C extension of 0x34.
      {"uint16_t", "uint8_t", 8u, 1u, nullptr, M::Full, true, true, "uint8_t"},
      {"int16_t", "int8_t", 8u, 1u, nullptr, M::Full, true, true, "int8_t"},
      {"int16_t", "int8_t", 8u, 1u, nullptr, M::ReturnOnly, true, false, "uint64_t"},
      {"uint8_t", "uint16_t", 16u, 2u, nullptr, M::Full, true, false, "uint16_t"},
      {"int8_t", "int8_t", 8u, 1u, nullptr, M::Full, false, false, "int8_t"},
      // Review negatives: width/bank must come from the declared scalar,
      // never from an inconsistent or guessed representation alone.
      {"double", "float", 64u, 8u, nullptr, M::ReturnOnly, true, false, "uint64_t"},
      {"double", "uint64_t", 64u, 8u, "FP", M::ReturnOnly, true, false, "uint64_t"},
      {"double", "ambiguous_t", 64u, 8u, "FP", M::ReturnOnly, true, false, "uint64_t"},
      {"double", "float", 0u, 0u, nullptr, M::ReturnOnly, true, true, "float"},
      {"double", "double", 64u, 4u, nullptr, M::ReturnOnly, true, false, "uint64_t"},
      {"double", "double", 64u, 8u, "integer", M::ReturnOnly, true, false, "uint64_t"},
      {"double", "double *", 64u, 8u, "FP", M::ReturnOnly, true, false, "uint64_t"},
      {nullptr, "double", 64u, 8u, nullptr, M::ReturnOnly, true, false, "uint64_t"},
      {"double", nullptr, 0u, 0u, nullptr, M::None, true, false, "uint64_t"},
      {"void", nullptr, 0u, 0u, nullptr, M::None, true, false, "uint64_t"},
      {"double", "double", 64u, 8u, nullptr, M::CallerGuess, true, false, "uint64_t"},
      {"double", "double", 64u, 8u, nullptr, M::CalleeGuess, true, false, "uint64_t"},
      {"double", "double", 64u, 8u, nullptr, M::LabelOnly, true, false, "uint64_t"},
      {nullptr, "int32_t", 32u, 4u, nullptr, M::FullCallerGuess, true, false, nullptr},
      {nullptr, "int32_t", 32u, 4u, nullptr, M::FullCalleeGuess, true, false, nullptr},
      {"void", "double", 64u, 8u, nullptr, M::ReturnOnly, true, false, nullptr, tail_br},
  };
  for (const auto& c : cases) {
    for (const auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
      user->reset();
      if (c.wrapper) CHECK(user->set_func("wrapper", 7u, c.wrapper, std::strlen(c.wrapper)) == HEX_OK);
      Context ctx{&c};
      const SsaCallProtoLookup lookup{resolve, &ctx};
      IrV2Inputs in{};
      in.words = &c.instruction;
      in.word_count = 1u;
      in.base_addr = kBase;
      in.name = "wrapper";
      in.name_len = 7u;
      in.callee_name = resolve_tail_target;
      in.protos = &lookup;
      in.user_ctx = c.wrapper ? user.get() : nullptr;
      in.output_intent = intent;
      IrV2Result res{};
      const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
      CHECK(((res.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL) != 0u) == c.dropped);
      if (intent == IrV2OutputIntent::Recompile && c.reject_recompile) {
        CHECK(st == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
        CHECK(!res.validate.ok && !res.text);
        continue;
      }
      CHECK(st == HEX_OK && res.validate.ok && res.text != nullptr);
      if (c.call_ret) {
        const std::string decl = std::string("extern ") + c.call_ret + " target(";
        CHECK(str_contains(res.text, res.text_len, decl.c_str()));
      }
      if (c.instruction == tail_b && c.wrapper) {
        CHECK(str_contains(res.text, res.text_len, "return target(") == (std::strcmp(c.wrapper, "void") != 0));
        if (c.metadata == M::ReturnOnly)
          CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      }
    }
  }
}

// #10090: reproduce registerDecompileTarget's fallback (2) and verified
// ELF import (2|4) through the same resolver used by the WASM pipeline.
static void test_import_tail_returns() {
  const uint32_t words[] = {0x14000040u};  // b target
  constexpr uint64_t target = kBase + 0x100u;
  constexpr uint8_t fallback = 2u;
  constexpr uint8_t verified = fallback | 4u;
  constexpr uint8_t no_entry = 0xffu;
  const struct {
    const char* name;
    uint8_t flags;
    const char* signature;
    const char* body;
    bool dropped;
    const char* caller_ret = nullptr;
  } cases[] = {
      {"memcmp", verified, "int32_t wrapper(", "return memcmp(", false},
      {"strlen", verified, "uint64_t wrapper(", "return strlen(", false},
      {"malloc", verified, "void* wrapper(", "return malloc(", false},
      {"strdup", verified, "char* wrapper(const char* a1)", "return strdup(", false},
      {"strchr", verified, "char* wrapper(", "return strchr(", false, "char*"},
      {"strdup", fallback, "void wrapper(", "strdup(", true},
      {"strchr", no_entry, "void wrapper(", "strchr(", true},
      {"j0f", verified, "float wrapper(", "return j0f(", false},
      {"lgammaf_r", verified, "float wrapper(", "return lgammaf_r(", false},
      {"free", verified, "void wrapper(", "free(", false},
      // PR #10186, comment 5057967506: no prototype in notes.names.
      {"strlen", no_entry, "void wrapper(", "strlen(", true},
      {"j_strlen", no_entry, "void wrapper(", "j_strlen(", true},
      {"memcmp", no_entry, "void wrapper(", "memcmp(", true},
      {"malloc", no_entry, "void wrapper(", "malloc(", true},
      {"free", no_entry, "void wrapper(", "free(", true},
      {"cabs", no_entry, "void wrapper(", "cabs(", true},
      {"strlen", 0u, "uint64_t wrapper(", "return strlen(", false},
      {"strlen", fallback, "void wrapper(", "strlen(", true},
      {"j0f", fallback, "void wrapper(", "j0f(", true},
      {"cabs", verified, "void wrapper(", "cabs(", true},
      {"opaque", verified, "void wrapper(", "opaque(", true},
      // REG-DARWIN-NARROW-RESULT: CF Boolean is an unsigned byte and
      // must not be normalized by a caller declaring a C bool result.
      {"_CFNumberGetValue", verified, "uint8_t wrapper(", "return _CFNumberGetValue(", false},
      {"_CFNumberGetValue", verified, "bool wrapper(", "_CFNumberGetValue(", true, "bool"},
      {"_CFNumberGetValue", verified, "uint32_t wrapper(", "_CFNumberGetValue(", true, "uint32_t"},
      {"getuid", verified, "void wrapper(", "getuid(", true},
      {"htons", verified, "void wrapper(", "htons(", true},
      {"memcmp", verified, "uint64_t wrapper(", "memcmp(", true, "uint64_t"},
      {"memcmp", verified, "void wrapper(", "memcmp(", false, "void"},
      // REG-TAIL-POINTER: keep the verified pointer through the sibling
      // branch, including when the wrapper has an explicit declaration.
      {"malloc", verified, "void* wrapper(", "return malloc(", false, "void*"},
      {"strcpy", verified, "char* wrapper(", "return strcpy(", false, "char*"},
      {"malloc", fallback, "void* wrapper(", "malloc(", true, "void*"},
      {"malloc", verified, "void** wrapper(", "malloc(", true, "void**"},
      {"strcpy", verified, "int* wrapper(", "strcpy(", true, "int*"},
      {"malloc", verified, "uint64_t wrapper(", "malloc(", true, "uint64_t"},
      {"strlen", verified, "void* wrapper(", "strlen(", true, "void*"},
  };
  for (const auto& c : cases) {
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    if (c.caller_ret) CHECK(user->set_func("wrapper", 7u, c.caller_ret, std::strlen(c.caller_ret)) == HEX_OK);
    CHECK(user->add_name(target, c.name, std::strlen(c.name)) == HEX_OK);
    if (c.flags != no_entry) {
      CHECK(user->add_call_proto(target, 0u, 9u /* RET_UINT64 */, c.flags, nullptr, 0u) == HEX_OK);
    }
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words, 1u, kBase, "wrapper", 7u) == HEX_OK);
    const auto& result = session.result;
    CHECK(str_contains(result.text, result.text_len, c.signature));
    const auto* body = body_text(result.text);
    CHECK(body && std::strstr(body, c.body));
    if (std::strncmp(c.signature, "void ", 5u) == 0) CHECK(!std::strstr(body, "return "));
    CHECK(((result.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL) != 0u) == c.dropped);
  }
}

// REG-MACHO-IMPORT-RETURN: a verified Mach-O symbol supplies the ABI for
// BL and B. A caller's fallback arity or the same user label cannot do so.
static void test_verified_macho_imports() {
  const uint32_t tail[] = {0x14000040u};
  const uint32_t local[] = {0xa9bf7bfdu, enc_bl(63), 0xa8c17bfdu, enc_ret()};
  const uint32_t chain[] = {0xa9bf7bfdu, enc_bl(63), 0xa8c17bfdu, 0x1400007du};
  const struct {
    const char* name;
    const char* result;
    const char* params;
    const char* wrapper = nullptr;
  } cases[] = {
      {"__ZdlPv", "void", "void*"},
      {"__ZdaPv", "void", "void*"},
      {"__Znwm", "void*", "__SIZE_TYPE__"},
      {"__Znam", "void*", "__SIZE_TYPE__"},
      {"_objc_storeStrong", "void", "void**, void*"},
      {"_objc_retain", "void*", "void*"},
      {"_objc_release", "void", "void*"},
      {"_objc_loadWeakRetained", "void*", "void**"},
      {"_objc_autoreleaseReturnValue", "void*", "void*"},
      {"_objc_retainBlock", "void*", "void*"},
      {"___stack_chk_fail", "void", "void"},
      {"_swift_bridgeObjectRelease", "void", "void*"},
      {"_swift_getWitnessTable", "const void*", "const void*, const void*, const void* const*"},
      // REG-MACHO-RUNTIME-ARGS: X0 alone is insufficient for memcpy,
      // swift_allocObject and weak copies. Exercise the real ABI lookup,
      // C declaration and forwarded result with and without import proof.
      {"_objc_alloc", "void*", "void*"},
      {"_objc_retainAutoreleasedReturnValue", "void*", "void*"},
      {"_objc_retainAutorelease", "void*", "void*"},
      {"_objc_autorelease", "void*", "void*"},
      {"_objc_enumerationMutation", "void", "void*"},
      {"_objc_copyWeak", "void", "void**, void**"},
      {"_objc_initWeak", "void*", "void**, void*"},
      {"_objc_storeWeak", "void*", "void**, void*"},
      {"_objc_destroyWeak", "void", "void**"},
      {"_objc_sync_enter", "int32_t", "void*"},
      {"_objc_sync_exit", "int32_t", "void*"},
      {"_swift_bridgeObjectRetain", "void*", "void*"},
      {"_swift_retain", "void*", "void*"},
      {"_swift_release", "void", "void*"},
      {"_swift_unknownObjectRetain", "void*", "void*"},
      {"_swift_unknownObjectRelease", "void", "void*"},
      {"_swift_allocObject", "void*", "const void*, __SIZE_TYPE__, __SIZE_TYPE__"},
      {"_swift_deallocObject", "void", "void*, __SIZE_TYPE__, __SIZE_TYPE__"},
      {"_swift_deallocClassInstance", "void", "void*, __SIZE_TYPE__, __SIZE_TYPE__"},
      {"_swift_beginAccess", "void", "void*, void*, uint64_t, void*"},
      {"_swift_endAccess", "void", "void*"},
      {"__Unwind_Resume", "void", "void*"},
      {"___assert_rtn", "void", "const char*, const char*, int32_t, const char*"},
      {"_dispatch_async", "void", "void*, void*"},
      {"_malloc", "void*", "__SIZE_TYPE__"},
      {"_calloc", "void*", "__SIZE_TYPE__, __SIZE_TYPE__"},
      {"_free", "void", "void*"},
      {"_bzero", "void", "void*, __SIZE_TYPE__"},
      {"_memcpy", "void*", "void*, const void*, __SIZE_TYPE__"},
      {"_memmove", "void*", "void*, const void*, __SIZE_TYPE__"},
      {"_memset", "void*", "void*, int32_t, __SIZE_TYPE__"},
      {"_memcmp", "int32_t", "const void*, const void*, __SIZE_TYPE__"},
      {"_strcmp", "int32_t", "const char*, const char*"},
      {"_strlen", "__SIZE_TYPE__", "const char*", "uint64_t"},
      // REG-MACHO-FIXED-ABI: the Itanium guard, runtime, loader and
      // dispatch entries use different X0/W0/D0 result conventions.
      {"__ZdlPvm", "void", "void*, __SIZE_TYPE__"},
      {"___cxa_guard_acquire", "int32_t", "void*"},
      {"___cxa_guard_release", "void", "void*"},
      {"___cxa_guard_abort", "void", "void*"},
      {"___dynamic_cast", "void*", "const void*, const void*, const void*, int64_t"},
      {"___cxa_atexit", "int32_t", "void*, void*, void*"},
      {"__Block_copy", "void*", "const void*"},
      {"__Block_release", "void", "const void*"},
      {"__Block_object_dispose", "void", "const void*, int32_t"},
      {"_dispatch_sync", "void", "void*, void*"},
      {"_dispatch_once", "void", "void*, void*"},
      {"_dispatch_time", "uint64_t", "uint64_t, int64_t"},
      {"_dispatch_block_create", "void*", "uint64_t, void*"},
      {"_dispatch_block_wait", "int64_t", "void*, uint64_t"},
      {"_objc_autoreleasePoolPush", "void*", "void"},
      {"_objc_autoreleasePoolPop", "void", "void*"},
      {"_objc_retainAutoreleaseReturnValue", "void*", "void*"},
      {"_objc_unsafeClaimAutoreleasedReturnValue", "void*", "void*"},
      {"_objc_alloc_init", "void*", "void*"},
      {"_objc_allocWithZone", "void*", "void*"},
      {"_objc_begin_catch", "void*", "void*"},
      {"_objc_end_catch", "void", "void"},
      {"_swift_errorRetain", "void*", "void*"},
      {"_swift_errorRelease", "void", "void*"},
      {"_swift_weakInit", "void*", "void*, void*"},
      {"_swift_weakLoadStrong", "void*", "void*"},
      {"_swift_weakDestroy", "void", "void*"},
      {"_swift_unknownObjectWeakInit", "void*", "void*, void*"},
      {"_swift_unknownObjectWeakLoadStrong", "void*", "void*"},
      {"_swift_unknownObjectWeakCopyAssign", "void*", "void*, void*"},
      {"_swift_bridgeObjectRetain_n", "void*", "void*, int32_t"},
      {"_swift_bridgeObjectRelease_n", "void", "void*, int32_t"},
      {"_swift_getEnumCaseMultiPayload", "uint32_t", "const void*, const void*"},
      {"_swift_storeEnumTagMultiPayload", "void", "void*, const void*, uint32_t"},
      {"_swift_getEnumTagSinglePayloadGeneric", "uint32_t", "const void*, uint32_t, const void*, void*"},
      {"_swift_storeEnumTagSinglePayloadGeneric", "void", "void*, uint32_t, uint32_t, const void*, void*"},
      {"__swift_stdlib_reportUnimplementedInitializer", "void",
       "const uint8_t*, int32_t, const uint8_t*, int32_t, uint32_t"},
      {"_swift_once", "void", "void*, void*, void*"},
      {"_atoi", "int32_t", "const char*"},
      {"_atof", "double", "const char*"},
      {"___toupper", "int32_t", "int32_t"},
      {"_dlopen", "void*", "const char*, int32_t"},
      {"_dlsym", "void*", "void*, const char*"},
      {"_dlclose", "int32_t", "void*"},
      {"___memcpy_chk", "void*", "void*, const void*, __SIZE_TYPE__, __SIZE_TYPE__"},
      {"_memmem", "void*", "const void*, __SIZE_TYPE__, const void*, __SIZE_TYPE__"},
      {"__dyld_get_image_header", "const void*", "uint32_t"},
      {"__dyld_image_count", "uint32_t", "void"},
      {"_alGetError", "int32_t", "void"},
      {"_alSourceStop", "void", "uint32_t"},
      {"_alSourcei", "void", "uint32_t, int32_t, int32_t"},
      {"_alGetSourcei", "void", "uint32_t, int32_t, int32_t*"},
      // REG-MACHO-MEMBER-ABI: libc++ references and this use pointers
      // on Darwin. EPKc and EPKcm differ by the X2 size_t argument.
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKc",
       "void*", "void*, const char*"},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKcm",
       "void*", "void*, const char*, __SIZE_TYPE__"},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6assignEPKc",
       "void*", "void*, const char*"},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEaSERKS5_",
       "void*", "void*, const void*"},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6insertEmPKcm",
       "void*", "void*, __SIZE_TYPE__, const char*, __SIZE_TYPE__"},
      {"__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEElsEm", "void*", "void*, __SIZE_TYPE__"},
      {"__ZNSt3__119__shared_weak_count14__release_weakEv", "void", "void*"},
      {"__ZNSt3__15mutex4lockEv", "void", "void*"},
      {"__ZNSt3__15mutex6unlockEv", "void", "void*"},
      {"___cxa_allocate_exception", "void*", "__SIZE_TYPE__"},
      {"_swift_getInitializedObjCClass", "void*", "void*"},
      // REG-MACHO-BOOL-ABI: C Bool is returned in W0, zero-extended.
      {"_swift_isUniquelyReferenced_nonNull_native", "bool", "const void*"},
      {"_swift_dynamicCast", "bool", "void*, void*, const void*, const void*, __SIZE_TYPE__"},
      {"_swift_release_n", "void", "void*, uint32_t"},
      {"_swift_getErrorValue", "void", "void*, void**, void*"},
      {"_swift_arrayDestroy", "void", "void*, __SIZE_TYPE__, const void*"},
      {"_swift_dynamicCastClass", "void*", "void*, void*"},
      {"_swift_dynamicCastObjCClass", "void*", "void*, void*"},
      {"_swift_setDeallocating", "void", "void*"},
      {"_swift_projectBox", "void*", "void*"},
      {"_swift_unknownObjectWeakAssign", "void*", "void*, void*"},
      {"_swift_isUniquelyReferencedNonObjC_nonNull_bridgeObject", "bool", "uint64_t"},
      {"_swift_isEscapingClosureAtFileLocation", "bool", "const void*, const uint8_t*, int32_t, int32_t, int32_t, uint32_t"},
      {"_pthread_self", "void*", "void"},
      {"_pthread_setspecific", "int32_t", "uint64_t, const void*"},
      {"_srand", "void", "uint32_t"},
      {"__Unwind_GetIP", "uint64_t", "void*"},
      {"_strerror_r", "int32_t", "int32_t, char*, __SIZE_TYPE__"},
      {"_CC_SHA1", "uint8_t*", "const void*, uint32_t, uint8_t*", "void*"},
      {"_CC_SHA256", "uint8_t*", "const void*, uint32_t, uint8_t*", "void*"},
      {"_CVPixelBufferGetWidth", "__SIZE_TYPE__", "void*", "uint64_t"},
      {"_CVPixelBufferGetHeight", "__SIZE_TYPE__", "void*", "uint64_t"},
      {"_glDeleteFramebuffers", "void", "int32_t, const uint32_t*"},
      {"_glDeleteRenderbuffers", "void", "int32_t, const uint32_t*"},
      {"__ZNSt3__119__thread_local_dataEv", "void*", "void"},
      {"__ZNKSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE7compareEmmPKcm", "int32_t", "const void*, __SIZE_TYPE__, __SIZE_TYPE__, const char*, __SIZE_TYPE__"},
      {"__ZNSt3__14stoiERKNS_12basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEEPmi", "int32_t", "const void*, __SIZE_TYPE__*, int32_t"},
      // REG-DARWIN-MATH-CXX-IMPORTS: standard libm, POSIX exit, Itanium C++ ABI,
      // and non-sret libc++ imports.
      {"_log10", "double", "double"},
      {"_ldexp", "double", "double, int32_t"},
      {"_expf", "float", "float"},
      {"_powf", "float", "float, float"},
      {"_atan2f", "float", "float, float"},
      {"__exit", "void", "int32_t"},
      {"_exit", "void", "int32_t"},
      {"___cxa_throw", "void", "void*, const void*, void*"},
      {"___cxa_bad_typeid", "void", "void"},
      {"__ZNSt9bad_allocC1Ev", "void", "void*"},
      {"__ZNSt13runtime_errorC2EPKc", "void", "void*, const char*"},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev", "void", "void*"},
      {"__ZNSt3__16localeD1Ev", "void", "void*"},
      {"__ZNSt3__19basic_iosIcNS_11char_traitsIcEEED2Ev", "void", "void*"},
      {"__ZNSt3__115basic_streambufIcNS_11char_traitsIcEEED2Ev", "void", "void*"},
      {"__ZNSt3__115__thread_structD1Ev", "void", "void*"},
      {"__ZNKSt3__120__vector_base_commonILb1EE20__throw_length_errorEv", "void", "const void*"},
      {"__ZNKSt3__121__basic_string_commonILb1EE20__throw_length_errorEv", "void", "const void*"},
      {"__ZNSt3__16chrono12steady_clock3nowEv", "int64_t", "void"},
      {"__ZNSt3__16chrono12system_clock11from_time_tEl", "int64_t", "int64_t"},
      {"__ZNSt3__16chrono12system_clock9to_time_tERKNS0_10time_pointIS1_NS0_8durationIxNS_5ratioILl1ELl1000000EEEEEEE", "int64_t", "const void*"},
      {"_signal", "void*", "int32_t, void*"},
      {"_arc4random", "uint32_t", "void"},
      {"_arc4random_uniform", "uint32_t", "uint32_t"},
      {"_arc4random_buf", "void", "void*, __SIZE_TYPE__"},
      {"_pthread_mutex_lock", "int32_t", "void*"},
      {"_pthread_mutex_unlock", "int32_t", "void*"},
      {"_os_unfair_lock_lock", "void", "void*"},
      {"_os_unfair_lock_unlock", "void", "void*"},
      {"___cxa_free_exception", "void", "void*"},
      {"___cxa_begin_catch", "void*", "void*"},
      {"___cxa_end_catch", "void", "void"},
      {"__ZSt9terminatev", "void", "void"},
      {"__ZNSt11logic_errorC2EPKc", "void", "void*, const char*"},
      {"_memset_pattern16", "void", "void*, const void*, __SIZE_TYPE__"},
      {"__ZNSt3__114basic_iostreamIcNS_11char_traitsIcEEED2Ev", "void", "void*, void*"},
      {"__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEED2Ev", "void", "void*, void*"},
      {"__ZNSt3__119__shared_weak_countD2Ev", "void", "void*"},
      {"_objc_moveWeak", "void", "void*, void*"},
      {"_objc_terminate", "void", "void"},
      {"_swift_getObjectType", "const void*", "void*"},
      {"_swift_getAssociatedConformanceWitness", "const void*", "const void*, const void*, const void*, const void*, const void*"},
      {"_swift_unexpectedError", "void", "void*, const void*, __SIZE_TYPE__, bool, __SIZE_TYPE__"},
      {"_swift_initStaticObject", "void*", "const void*, void*"},
      {"_swift_retain_n", "void*", "void*, uint32_t"},
      {"_swift_conformsToProtocol", "const void*", "const void*, const void*"},
      {"_object_getClass", "void*", "void*"},
      {"_objc_opt_class", "void*", "void*"},
      {"_objc_opt_self", "void*", "void*"},
      {"_objc_exception_throw", "void", "void*"},
      {"_NSStringFromClass", "void*", "void*"},
      {"_NSStringFromSelector", "void*", "void*"},
      {"_NSSelectorFromString", "void*", "void*"},
      {"_NSClassFromString", "void*", "void*"},
      {"_NSStringFromProtocol", "void*", "void*"},
      {"_strtol", "int64_t", "const char*, char**, int32_t"},
      {"_backtrace_symbols", "char**", "void* const*, int32_t", "void*"},
      {"___darwin_check_fd_set_overflow", "int32_t", "int32_t, const void*, int32_t"},
      {"_objc_opt_new", "void*", "void*"},
      {"_objc_opt_isKindOfClass", "bool", "void*, void*"},
      {"_objc_opt_respondsToSelector", "bool", "void*, void*"},
      {"_SecTrustEvaluateWithError", "bool", "void*, void**"},
      {"_NSSearchPathForDirectoriesInDomains", "void*", "uint64_t, uint64_t, bool"},
      {"_CFStringGetCStringPtr", "const char*", "const void*, uint32_t"},
      {"_CFStringGetLength", "int64_t", "const void*"},
      {"_CFStringGetMaximumSizeForEncoding", "int64_t", "int64_t, uint32_t"},
      {"_CFDictionaryGetCount", "int64_t", "const void*"},
      {"_CFDictionaryGetValue", "const void*", "const void*, const void*"},
      {"_CFDictionaryGetKeysAndValues", "void", "const void*, const void**, const void**"},
      {"_CFArrayGetCount", "int64_t", "const void*"},
      {"_CFNumberGetValue", "uint8_t", "const void*, int64_t, void*"},
      {"_CFRelease", "void", "const void*"},
      {"_CACurrentMediaTime", "double", "void"},
      {"_SecRandomCopyBytes", "int32_t", "const void*, __SIZE_TYPE__, void*"},
      {"_SecCertificateCreateWithData", "void*", "const void*, const void*"},
      {"_pthread_rwlock_rdlock", "int32_t", "void*"},
      {"_pthread_rwlock_unlock", "int32_t", "void*"},
      {"_strncmp", "int32_t", "const char*, const char*, __SIZE_TYPE__"},
      {"_strncpy", "char*", "char*, const char*, __SIZE_TYPE__", "void*"},
      {"_strchr", "char*", "const char*, int32_t", "void*"},
      {"___error", "int32_t*", "void", "void*"},
      {"_malloc_size", "__SIZE_TYPE__", "const void*", "uint64_t"},
      {"_memchr", "void*", "const void*, int32_t, __SIZE_TYPE__"},
      {"_realloc", "void*", "void*, __SIZE_TYPE__"},
      {"_munmap", "int32_t", "void*, __SIZE_TYPE__"},
      {"_time", "int64_t", "int64_t*"},
      {"_read", "int64_t", "int32_t, void*, __SIZE_TYPE__"},
      {"_close", "int32_t", "int32_t"},
      {"_rand", "int32_t", "void"},
      {"_dispatch_get_global_queue", "void*", "int64_t, uint64_t"},
      {"_dispatch_queue_create", "void*", "const char*, void*"},
      {"___memset_chk", "void*", "void*, int32_t, __SIZE_TYPE__, __SIZE_TYPE__"},
      {"_gmtime_r", "void*", "const int64_t*, void*"},
      {"_send", "int64_t", "int32_t, const void*, __SIZE_TYPE__, int32_t"},
      // REG-DARWIN-SCALAR-IMPORTS: fixture 4598 passes a 32-bit socklen_t
      // in W4. A matching label alone cannot bind the full argument list.
      {"_getpid", "int32_t", "void"},
      {"_fileno", "int32_t", "void*"},
      {"_raise", "int32_t", "int32_t"},
      {"_strcasecmp", "int32_t", "const char*, const char*"},
      {"_strrchr", "char*", "const char*, int32_t", "void*"},
      {"_write", "int64_t", "int32_t, const void*, __SIZE_TYPE__"},
      {"_sysconf", "int64_t", "int32_t"},
      {"_posix_memalign", "int32_t", "void**, __SIZE_TYPE__, __SIZE_TYPE__"},
      {"_pthread_attr_init", "int32_t", "void*"},
      {"_pthread_attr_destroy", "int32_t", "void*"},
      {"_pthread_attr_setstacksize", "int32_t", "void*, __SIZE_TYPE__"},
      {"_pthread_mutexattr_init", "int32_t", "void*"},
      {"_pthread_mutexattr_destroy", "int32_t", "void*"},
      {"_pthread_mutexattr_settype", "int32_t", "void*, int32_t"},
      {"_pthread_mutex_init", "int32_t", "void*, const void*"},
      {"_pthread_create", "int32_t", "void*, const void*, void*, void*"},
      {"_dispatch_after", "void", "uint64_t, void*, void*"},
      {"_dispatch_group_notify", "void", "void*, void*, void*"},
      {"_dispatch_barrier_async", "void", "void*, void*"},
      {"_clock_gettime", "int32_t", "int32_t, void*"},
      {"_uname", "int32_t", "void*"},
      {"__dyld_get_image_name", "const char*", "uint32_t"},
      {"__dyld_get_image_vmaddr_slide", "int64_t", "uint32_t"},
      {"___tolower", "int32_t", "int32_t"},
      {"_dladdr", "int32_t", "const void*, void*"},
      {"_backtrace", "int32_t", "void**, int32_t"},
      {"_getxattr", "int64_t", "const char*, const char*, void*, __SIZE_TYPE__, uint32_t, int32_t"},
      {"_removexattr", "int32_t", "const char*, const char*, int32_t"},
      {"_sysctl", "int32_t", "int32_t*, uint32_t, void*, void*, void*, __SIZE_TYPE__"},
      {"_bind", "int32_t", "int32_t, const void*, uint32_t"},
      {"_connect", "int32_t", "int32_t, const void*, uint32_t"},
      {"_getsockname", "int32_t", "int32_t, void*, uint32_t*"},
      {"_setsockopt", "int32_t", "int32_t, int32_t, int32_t, const void*, uint32_t"},
      {"_inet_ntop", "const char*", "int32_t, const void*, char*, uint32_t"},
      {"_select", "int32_t", "int32_t, void*, void*, void*, void*"},
      {"_objc_getClass", "void*", "const char*"},
      {"_CFRunLoopGetMain", "void*", "void"},
      {"_CFRunLoopPerformBlock", "void", "void*, const void*, void*"},
      {"_SecPolicyCreateBasicX509", "void*", "void"},
      {"_SecItemCopyMatching", "int32_t", "const void*, void**"},
      {"_SecTrustCreateWithCertificates", "int32_t", "const void*, const void*, void**"},
      {"_SecTrustSetVerifyDate", "int32_t", "void*, const void*"},
      {"_SecKeyCreateWithData", "void*", "const void*, const void*, void**"},
      {"_SecKeyCreateEncryptedData", "void*", "void*, const void*, const void*, void**"},
      {"_inet_pton", "int32_t", "int32_t, const char*, void*"},
  };
  constexpr uint8_t fallback = 2u, verified = fallback | 4u, label = 0xffu;
  for (const auto& c : cases) {
    for (uint8_t flags : {verified, fallback, label}) {
      auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
      user->reset();
      CHECK(user->add_name(kBase + 0x100u, c.name, std::strlen(c.name)) == HEX_OK);
      if (flags != label) CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, flags, nullptr, 0u) == HEX_OK);
      constexpr char follow[] = "_objc_autoreleaseReturnValue";
      CHECK(user->add_name(kBase + 0x200u, follow, sizeof(follow) - 1u) == HEX_OK);
      CHECK(user->add_call_proto(kBase + 0x200u, 0u, 9u, verified, nullptr, 0u) == HEX_OK);
      for (const auto* words : {tail, local, chain}) {
        if (flags != verified && words != tail) continue;
        if (words == chain && std::strcmp(c.name, "_objc_retainBlock") &&
            std::strcmp(c.name, "_objc_release")) continue;
        hex::Arena emit, scratch;
        emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
        scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
        hex::decompiler::DecompSession session{};
        session.emit = &emit;
        session.scratch = &scratch;
        session.uctx = user.get();
        CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
            session, words, words == tail ? 1u : 4u, kBase, "wrapper", 7u) == HEX_OK);
        const auto& result = session.result;
        const auto* body = body_text(result.text);
        CHECK(body && std::strstr(body, c.name));
        if (flags != verified) {
          CHECK(result.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
          CHECK(!std::strstr(body, "return "));
          continue;
        }
        const auto decl = std::string("extern ") + c.result + " " + c.name + "(" + c.params + ");";
        CHECK(str_contains(result.text, result.text_len, decl.c_str()));
        if (words == chain && !std::strcmp(c.name, "_objc_release")) {
          // X0 after a void call is unknown. Do not cast void to a pointer.
          CHECK(result.loss_flags & HEX_DECOMP_LOSS_POST_CALL_VALUE);
          CHECK(std::strstr(body, "__hex_unknown_post_call_x("));
          continue;
        }
        CHECK(result.loss_flags == HEX_DECOMP_LOSS_NONE);
        if (words == tail && !std::strcmp(c.name, "_memcpy"))
          CHECK(std::strstr(body, "return _memcpy((void*)a1, (const void*)a2, a3);"));
        if (words == tail && !std::strcmp(c.name, "_swift_beginAccess"))
          CHECK(std::strstr(body, "_swift_beginAccess((void*)a1, (void*)a2, a3, (void*)a4);"));
        if (words == tail && std::strstr(c.name, "6appendEPKcm"))
          CHECK(std::strstr(body, "6appendEPKcm((void*)a1, (const char*)a2, a3);"));
        if (words == tail && std::strstr(c.name, "6insertEmPKcm"))
          CHECK(std::strstr(body, "6insertEmPKcm((void*)a1, a2, (const char*)a3, a4);"));
        const char* wrapper = c.wrapper ? c.wrapper : c.result;
        CHECK(str_contains(result.text, result.text_len, (std::string("\n") + wrapper + " wrapper(").c_str()));
        CHECK(!!std::strstr(body, "return ") == !!std::strcmp(c.result, "void"));
      }
    }
  }
  const struct { const char* name; const char* rendered; const char* result; const char* params; } swift_cases[] = {
      {"_$sSo13os_log_type_ta0A0E5debugABvgZ", "__sSo13os_log_type_ta0A0E5debugABvgZ", "uint8_t", "void"},
      {"_$sSo13os_log_type_ta0A0E5errorABvgZ", "__sSo13os_log_type_ta0A0E5errorABvgZ", "uint8_t", "void"},
      {"_$sSo17OS_dispatch_queueC8DispatchE4mainABvgZ", "__sSo17OS_dispatch_queueC8DispatchE4mainABvgZ", "void*", "void"},
      {"_$sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", "__sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", "void*", "int64_t"},
      {"_$sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", "__sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", "void*", "bool"},
  };
  for (const auto& c : swift_cases) {
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    CHECK(user->add_name(kBase + 0x100u, c.name, std::strlen(c.name)) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, verified, nullptr, 0u) == HEX_OK);
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, tail, 1u, kBase, "wrapper", 7u) == HEX_OK);
    const auto& result = session.result;
    const auto* body = body_text(result.text);
    CHECK(body && std::strstr(body, c.rendered));
    CHECK(result.loss_flags == HEX_DECOMP_LOSS_NONE);
    const auto decl = std::string("extern ") + c.result + " " + c.rendered + "(" + c.params + ");";
    CHECK(str_contains(result.text, result.text_len, decl.c_str()));
  }
}

// REG-SWIFT-EXECUTOR: the producer is unknown, but both words of its
// executor are consumed twice. The first use passes X0/X1 unchanged,
// and the second uses the saved X19/X20 as X4/X5 after the check.
static void test_verified_swift_executor() {
  const uint32_t words[] = {
      0xa9be4ff4u, 0xa9017bfdu, enc_bl(62), 0xaa0003f3u, 0xaa0103f4u,
      enc_bl(123), 0x37000100u, enc_movz_x(0, 837), enc_movz_w(1, 38),
      enc_movz_w(2, 1), enc_movz_w(3, 88), 0xaa1303e4u, 0xaa1403e5u,
      enc_bl(179), enc_movz_w(0, 1), 0xa9417bfdu, 0xa8c24ff4u, enc_ret()};
  for (bool verified : {true, false}) {
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    CHECK(user->add_name(kBase + 0x100u, "producer", 8u) == HEX_OK);
    const auto add = [&](uint64_t offset, const char* symbol) {
      CHECK(user->add_name(kBase + offset, symbol, std::strlen(symbol)) == HEX_OK);
      CHECK(user->add_call_proto(kBase + offset, 0u, 9u, verified ? 6u : 2u, nullptr, 0u) == HEX_OK);
    };
    add(0x200u, "_swift_task_isCurrentExecutor");
    add(0x300u, "_swift_task_reportUnexpectedExecutor");
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    const auto status = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words, 18u, kBase, "wrapper", 7u);
    const auto& res = session.result;
    CHECK(status == HEX_OK);
    CHECK(res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    CHECK(res.uncertain_call_pc == kBase + 8u);
    const auto* body = body_text(res.text);
    CHECK(body);
    if (verified) {
      CHECK(std::strstr(body, "hex_ret_gp2_t "));
      CHECK(std::strstr(body, ".r0;"));
      CHECK(std::strstr(body, ".r1;"));
      CHECK(std::strstr(body, "_swift_task_isCurrentExecutor((void*)v5, v6)"));
      CHECK(std::strstr(body, "_swift_task_reportUnexpectedExecutor((const uint8_t*)837, 38, 1, 88, (void*)v5, v6)"));
      CHECK(std::strstr(res.text, "extern uint8_t _swift_task_isCurrentExecutor("));
      CHECK(std::strstr(res.text, "extern void _swift_task_reportUnexpectedExecutor("));
    } else {
      CHECK(!std::strstr(body, "hex_ret_gp2_t "));
      CHECK(!std::strstr(res.text, "extern uint8_t _swift_task_isCurrentExecutor("));
      CHECK(!std::strstr(res.text, "extern void _swift_task_reportUnexpectedExecutor("));
    }
  }
}

// REG-SWIFT-SELF-IMPORT: MOV X20,X3 before BL makes a4 the receiver.
// A plain C declaration would read stale X1 or X2 instead.
static void test_swift_self_import() {
  const uint32_t words[] = {0xa9be4ff4u, 0xa9017bfdu, 0xaa0303f4u, enc_bl(61),
                            0xa9417bfdu, 0xa8c24ff4u, enc_ret()};
  const struct { const char* name; const char* expected; } cases[] = {
      {"_$sSS6appendyySSF", "__sSS6appendyySSF(a1, a2, (void*)a4)"},
      {"_$ss11_StringGutsV4growyySiF", "__ss11_StringGutsV4growyySiF(a1, (void*)a4)"},
      {"_$ss6HasherV8_combineyys5UInt8VF", "__ss6HasherV8_combineyys5UInt8VF(a1, (void*)a4)"},
      {"_$ss6HasherV8_combineyys6UInt64VF", "__ss6HasherV8_combineyys6UInt64VF(a1, (void*)a4)"},
      {"_$ss6HasherV8_combineyySuF", "__ss6HasherV8_combineyySuF(a1, (void*)a4)"},
      {"_$sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF",
       "__sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF(a1, a2)"},
  };
  for (const auto& c : cases) {
    for (bool verified : {true, false}) {
      auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
      user->reset();
      CHECK(user->add_name(kBase + 0x100u, c.name, std::strlen(c.name)) == HEX_OK);
      CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, verified ? 6u : 2u, nullptr, 0u) == HEX_OK);
      hex::Arena emit, scratch;
      emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      hex::decompiler::DecompSession session{};
      session.emit = &emit;
      session.scratch = &scratch;
      session.uctx = user.get();
      auto status = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          session, words, 7u, kBase, "wrapper", 7u);
      const auto& result = session.result;
      CHECK(status == HEX_OK);
      const bool context = verified && !std::strstr(c.name, "NSString");
      CHECK(!!std::strstr(result.text, " __attribute__((swift_context))") == context);
      CHECK(!!std::strstr(result.text, "__attribute__((swiftcall)) ") == context);
      if (verified) {
        CHECK(!(result.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
        CHECK(std::strstr(body_text(result.text), c.expected));
        if (std::strstr(c.name, "combineyys5UInt8VF"))
          CHECK(std::strstr(result.text, "combineyys5UInt8VF(uint8_t, void* __attribute__((swift_context))"));
        if (std::strstr(c.name, "combineyys6UInt64VF"))
          CHECK(std::strstr(result.text, "combineyys6UInt64VF(uint64_t, void* __attribute__((swift_context))"));
        const bool mutating = !std::strstr(c.name, "bridgeToObjectiveC");
        CHECK(!!std::strstr(result.text, "__attribute__((swiftcall))") == mutating);
        CHECK(!!std::strstr(result.text, "void* __attribute__((swift_context)))") == mutating);
      } else {
        CHECK(result.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
      }
    }
  }
}

// REG-SWIFT-DICTIONARY-BRIDGE: X0 is the bridge word, X1/X2 are
// metadata and X3 is a witness. A label alone cannot bind these inputs.
static void test_verified_swift_dictionary_bridge() {
  constexpr char symbol[] = "_$sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF";
  constexpr char printed[] = "__sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF";
  const uint32_t local[] = {0xa9bf7bfdu, enc_bl(63), 0xa8c17bfdu, enc_ret()};
  const uint32_t tail[] = {0x14000040u};
  for (bool verified : {false, true}) {
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    CHECK(user->add_name(kBase + 0x100u, symbol, sizeof(symbol) - 1u) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, verified ? 6u : 2u, nullptr, 0u) == HEX_OK);
    for (const auto* words : {local, tail}) {
      hex::Arena emit, scratch;
      emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      hex::decompiler::DecompSession session{};
      session.emit = &emit;
      session.scratch = &scratch;
      session.uctx = user.get();
      CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          session, words, words == tail ? 1u : 4u, kBase, "wrapper", 7u) == HEX_OK);
      const auto& res = session.result;
      const auto* body = body_text(res.text);
      CHECK(body && std::strstr(body, printed));
      CHECK(!!std::strstr(body, "(a1, (const void*)a2, (const void*)a3, (const void*)a4)") == verified);
      if (verified) {
        CHECK(res.loss_flags == 0u);
        CHECK(str_contains(res.text, res.text_len, "void* wrapper("));
        const auto decl = std::string("extern void* ") + printed +
            "(uint64_t, const void*, const void*, const void*);";
        CHECK(str_contains(res.text, res.text_len, decl.c_str()));
      } else if (words == tail) {
        CHECK(res.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
      }
    }
  }
}

// REG-SWIFT-COMPARE-ABI: BL _stringCompareWithSmolCheck uses X0..3
// for the two frozen strings. X4=2 has the same tag as X4=0. A C bool
// conversion instead of a low-bit extraction would select the other case.
static void test_verified_swift_compare() {
  constexpr char symbol[] =
      "_$ss27_stringCompareWithSmolCheck__9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF";
  const uint32_t tail[] = {0x14000040u};
  const uint32_t local[] = {0xa9bf7bfdu, enc_bl(63), 0xa8c17bfdu, enc_ret()};
  constexpr uint8_t inferred = 2u, verified = inferred | 4u;
  for (uint8_t flags : {verified, inferred}) {
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    CHECK(user->add_name(kBase + 0x100u, symbol, sizeof(symbol) - 1u) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, flags, nullptr, 0u) == HEX_OK);
    for (const auto* words : {tail, local}) {
      hex::Arena emit, scratch;
      emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      hex::decompiler::DecompSession session{};
      session.emit = &emit;
      session.scratch = &scratch;
      session.uctx = user.get();
      CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          session, words, words == tail ? 1u : 4u, kBase, "wrapper", 7u) == HEX_OK);
      const auto& result = session.result;
      const auto* body = body_text(result.text);
      CHECK(body && std::strstr(body, "stringCompareWithSmolCheck"));
      CHECK(!!std::strstr(body, "(a1, a2, a3, a4, a5 & 1)") == (flags == verified));
      if (words == tail) {
        CHECK(result.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
        CHECK(!std::strstr(body, "return "));
      } else if (flags == verified) {
        CHECK(!(result.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
        CHECK(!str_contains(result.text, result.text_len, "extern void "));
        CHECK(!str_contains(result.text, result.text_len, "extern bool "));
      }
    }
  }
}

// REG-MACHO-FRAME-PTR: idx 1779, ADD X0,SP,#8 followed by BL
// _objc_initWeak. A byte array address is valid for void* but a weak
// destination takes void**. Keep the type when naming frame objects.
static void test_verified_macho_frame_pointer() {
  const uint32_t words[] = {0xd10083ffu, 0xa9017bfdu, 0xaa0003e1u, 0x910023e0u,
                            enc_bl(60), 0xa9417bfdu, 0x910083ffu, enc_ret()};
  hex::Arena emit, scratch;
  emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
  user->reset();
  constexpr char name[] = "_objc_initWeak";
  CHECK(user->add_name(kBase + 0x100u, name, sizeof(name) - 1u) == HEX_OK);
  CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, 6u, nullptr, 0u) == HEX_OK);
  hex::decompiler::DecompSession session{};
  session.emit = &emit;
  session.scratch = &scratch;
  session.uctx = user.get();
  CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      session, words, 8u, kBase, "wrapper", 7u) == HEX_OK);
  const auto& result = session.result;
  CHECK(result.loss_flags == HEX_DECOMP_LOSS_NONE);
  CHECK(str_contains(result.text, result.text_len, "_objc_initWeak((void**)frame.local_18, (void*)a1)"));
}

// REG-MACHO-VOID-EXIT: CBZ X1 skips a delete call. The other exit
// leaves X0 untouched, or merges it with the residue of BL delete.
static void test_verified_void_exits() {
  constexpr uint32_t save = 0xa9bf7bfdu, restore = 0xa8c17bfdu, ret = 0xd65f03c0u;
  const uint32_t tail[] = {0xb4000041u, ret, 0x1400003eu};
  const uint32_t both[] = {0xb40000c1u, 0xb4000082u, save, enc_bl(61), restore, ret, 0x1400003au};
  const uint32_t joined[] = {save, 0xb4000041u, enc_bl(62), restore, ret};
  // REG-MACHO-VOID-EXIT: STR Q0,[X0,#16]; TBZ X19,#63,join; BL __ZdlPv;
  // CMP X19,X20; B.NE fail; RET; BL ___stack_chk_fail (idx 3220, reduced).
  const uint32_t pointer_skip[] = {0x3d800400u, 0xb6f80053u, enc_bl(62), 0xeb14027fu,
                                   0x54000041u, ret, enc_bl(122)};
  const uint32_t assigned[] = {save, 0xb4000061u, enc_bl(62), enc_movz_x(0u, 7u), restore, ret};
  const struct {
    const uint32_t* words;
    uint32_t count;
    const char* name;
    uint8_t flags;
    bool is_void;
  } cases[] = {
      {pointer_skip, 7u, "__ZdlPv", 6u, true},
      {both, 7u, "__ZdlPv", 6u, true},
      {tail, 3u, "__ZdlPv", 6u, true},
      {joined, 5u, "__ZdaPv", 6u, true},
      {joined, 5u, "__ZdlPv", 2u, false},
      {joined, 5u, "__Znwm", 6u, false},
      {assigned, 6u, "__ZdaPv", 6u, false},
  };
  for (const auto& c : cases) {
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    CHECK(user->add_name(kBase + 0x100u, c.name, std::strlen(c.name)) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, c.flags, nullptr, 0u) == HEX_OK);
    if (c.words == pointer_skip) {
      CHECK(user->add_name(kBase + 0x200u, "___stack_chk_fail", 17u) == HEX_OK);
      CHECK(user->add_call_proto(kBase + 0x200u, 0u, 9u, 6u, nullptr, 0u) == HEX_OK);
    }
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, c.words, c.count, kBase, "wrapper", 7u) == HEX_OK);
    const auto& res = session.result;
    const auto* body = body_text(res.text);
    CHECK(body && std::strstr(body, c.name));
    CHECK(str_contains(res.text, res.text_len, "\nvoid wrapper(") == c.is_void);
    if (c.words == pointer_skip)
      CHECK(str_contains(res.text, res.text_len, "extern void __ZdlPv(void*);"));
    if (c.is_void) {
      CHECK(res.loss_flags == HEX_DECOMP_LOSS_NONE);
      CHECK(!std::strstr(body, "return "));
      CHECK(!std::strstr(body, "__hex_unknown_post_call_x"));
    } else if (c.words == assigned) {
      CHECK(std::strstr(body, " = 7;"));
    } else {
      CHECK(std::strstr(body, "return "));
    }
  }
}

// REG-MACHO-VOID-SIBLING: idx 1584 reduced. One path returns a
// register value while the other branches to the void guard release.
// Only the first path has a value. Do not assign X0 to the import.
static void test_verified_void_sibling() {
  const uint32_t words[] = {0xb4000061u, enc_movz_x(0u, 7u), enc_ret(), 0x1400003du};
  auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
  user->reset();
  constexpr char name[] = "___cxa_guard_release";
  CHECK(user->add_name(kBase + 0x100u, name, sizeof(name) - 1u) == HEX_OK);
  CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, 6u, nullptr, 0u) == HEX_OK);
  for (auto mode : {HEX_EMIT_FLAG_NONE, HEX_EMIT_FLAG_RECOMPILE_C}) {
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    session.emit_flags = mode;
    const auto status = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words, 4u, kBase, "wrapper", 7u);
    if (mode == HEX_EMIT_FLAG_RECOMPILE_C) {
      CHECK(status == HEX_ERR_UNSUPPORTED);
      continue;
    }
    CHECK(status == HEX_OK);
    const auto& result = session.result;
    const auto* body = body_text(result.text);
    CHECK(str_contains(result.text, result.text_len, "extern void ___cxa_guard_release(void*);"));
    CHECK(body && std::strstr(body, "return 7;"));
    const auto* call = std::strstr(body, "___cxa_guard_release(");
    CHECK(call && !std::strstr(call + 1, "___cxa_guard_release("));
    CHECK(!std::strstr(body, "return ___cxa_guard_release("));
    CHECK(std::strstr(call, "__hex_unknown_post_call_x("));
    CHECK(result.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
    CHECK(result.loss_flags & HEX_DECOMP_LOSS_POST_CALL_VALUE);
  }
}

// REG-MIXED-TAIL-RETURN: CBZ X3 selects a local BL + epilogue + RET or
// an external B. All exits must agree before replacing the X0 carrier.
static void test_mixed_tail_returns() {
  constexpr uint32_t save = 0xa9bf7bfdu, restore = 0xa8c17bfdu, ret = 0xd65f03c0u;
  const uint32_t mixed[] = {0xb40000a3u, save, enc_bl(62), restore, ret, 0x1400007bu};
  // SXTW X0, W0 changes the local return. The third exit below returns size_t.
  const uint32_t widen[] = {0xb40000c3u, save, enc_bl(62), 0x93407c00u, restore, ret, 0x1400007au};
  const uint32_t three[] = {0xb40000a3u, save, enc_bl(62), restore, ret, 0xb4000044u, 0x1400007au, 0x140000b9u};
  const uint32_t discard[] = {0xb4000043u, 0x1400003fu, 0x1400007eu};
  // REG-ALLOCATOR-EXITS: BL malloc; STR WZR,[X0]; CBNZ X0,restore;
  // NOP; restore; RET, or B malloc. The local result survives the store.
  const uint32_t init[] = {0xb4000103u, save, enc_bl(62), 0xb900001fu, 0xb5000040u,
                           0xd503201fu, restore, ret, 0x14000078u};
  // Changing X0 to a tagged pointer must keep the integer return carrier.
  const uint32_t tag[] = {0xb40000c3u, save, enc_bl(62), 0xb2400000u, restore, ret, 0x1400007au};
  constexpr uint8_t inferred = 2u, verified = inferred | 4u;
  const struct {
    const uint32_t* words;
    uint32_t count;
    const char* local;
    const char* tail;
    uint8_t local_flags;
    uint8_t tail_flags;
    const char* signature;
    bool dropped;
  } cases[] = {
      {mixed, 6u, "memcmp", "strcmp", verified, verified, "int32_t wrapper(", false},
      {mixed, 6u, "strlen", "strlen", verified, verified, "uint64_t wrapper(", false},
      {mixed, 6u, "malloc", "malloc", verified, verified, "void* wrapper(", false},
      {init, 9u, "malloc", "malloc", verified, verified, "void* wrapper(", false},
      {init, 9u, "malloc", "strlen", verified, verified, "int64_t wrapper(", true},
      {init, 9u, "malloc", "malloc", verified, inferred, "int64_t wrapper(", true},
      {init, 9u, "malloc", "malloc", inferred, verified, "int64_t wrapper(", true},
      {tag, 7u, "malloc", "malloc", verified, verified, "int64_t wrapper(", true},
      {mixed, 6u, "memcmp", "strlen", verified, verified, "int64_t wrapper(", true},
      {mixed, 6u, "memcmp", "strcmp", inferred, verified, "int64_t wrapper(", true},
      {mixed, 6u, "memcmp", "strcmp", verified, inferred, "int64_t wrapper(", true},
      {widen, 7u, "memcmp", "strcmp", verified, verified, "int64_t wrapper(", true},
      {three, 8u, "memcmp", "strcmp", verified, verified, "int64_t wrapper(", true},
      // Both branches return pointers. A declared void wrapper discards them.
      {discard, 3u, "malloc", "strcpy", verified, verified, "void wrapper(", false},
  };
  for (const auto& c : cases) {
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    if (c.words == discard) CHECK(user->set_func("wrapper", 7u, "void", 4u) == HEX_OK);
    CHECK(user->add_name(kBase + 0x100u, c.local, std::strlen(c.local)) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x100u, 0u, 9u, c.local_flags, nullptr, 0u) == HEX_OK);
    CHECK(user->add_name(kBase + 0x200u, c.tail, std::strlen(c.tail)) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x200u, 0u, 9u, c.tail_flags, nullptr, 0u) == HEX_OK);
    CHECK(user->add_name(kBase + 0x300u, "strlen", 6u) == HEX_OK);
    CHECK(user->add_call_proto(kBase + 0x300u, 0u, 9u, verified, nullptr, 0u) == HEX_OK);
    for (auto mode : {HEX_EMIT_FLAG_NONE, HEX_EMIT_FLAG_RECOMPILE_C}) {
      hex::Arena emit, scratch;
      emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      hex::decompiler::DecompSession session{};
      session.emit = &emit;
      session.scratch = &scratch;
      session.uctx = user.get();
      session.emit_flags = mode;
      CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          session, c.words, c.count, kBase, "wrapper", 7u) == HEX_OK);
      const auto& result = session.result;
      CHECK(str_contains(result.text, result.text_len, (std::string("\n") + c.signature).c_str()));
      CHECK(result.loss_flags == (c.dropped ? HEX_DECOMP_LOSS_DROPPED_TAIL_CALL : HEX_DECOMP_LOSS_NONE));
      const auto* body = body_text(result.text);
      CHECK(body && std::strstr(body, c.local) && std::strstr(body, c.tail));
      if (c.words == discard) {
        CHECK(!std::strstr(body, "return "));
      } else if (!c.dropped) {
        CHECK(std::strstr(body, (std::string("return ") + c.tail + "(").c_str()));
      }
    }
  }
}

// PR #10186: BL has an X0 carrier even when the declared result is signed W0.
// Only a direct, unmodified return can inherit that declaration.
static void test_verified_bl_returns() {
  constexpr uint32_t save = 0xa9bf7bfdu, restore = 0xa8c17bfdu, ret = 0xd65f03c0u;
  const uint32_t plain[] = {save, enc_bl(63), restore, ret};
  const uint32_t widen[] = {save, enc_bl(63), 0x93407c00u, restore, ret}; // sxtw x0,w0
  const uint32_t narrow[] = {save, enc_bl(63), 0x2a0003e0u, restore, ret}; // mov w0,w0
  const uint32_t add[] = {save, enc_bl(63), 0x91000400u, restore, ret}; // add x0,x0,#1
  const uint32_t replace[] = {save, enc_bl(63), enc_movz_w(0u, 42u), restore, ret};
  // CBZ X3 selects between two distinct exits.
  const uint32_t mixed[] = {0xb40000a3u, save, enc_bl(62), restore, ret, enc_movz_x(0u, 42u), ret};
  const uint32_t both[] = {0xb40000a3u, save, enc_bl(62), restore, ret, save, enc_bl(58), restore, ret};
  constexpr uint8_t inferred = 2u, verified = inferred | 4u;
  const struct {
    const uint32_t* words;
    uint32_t count;
    const char* name;
    uint8_t flags;
    const char* signature;
    const char* body;
    const char* caller_ret = nullptr;
    uint32_t emit = HEX_EMIT_FLAG_NONE;
  } cases[] = {
      {plain, 4u, "memcmp", verified, "int32_t wrapper(", "return memcmp("},
      {plain, 4u, "strlen", verified, "uint64_t wrapper(", "return strlen("},
      {plain, 4u, "malloc", verified, "void* wrapper(", "return malloc("},
      {plain, 4u, "free", verified, "void wrapper(", "free("},
      {plain, 4u, "memcmp", verified, "int32_t wrapper(", " = memcmp(", nullptr, HEX_EMIT_FLAG_RECOMPILE_C},
      {plain, 4u, "strlen", verified, "uint64_t wrapper(", " = strlen(", nullptr, HEX_EMIT_FLAG_RECOMPILE_C},
      // PR #10186: the generic table calls all three results int. A signed
      // wrapper changes getuid() == 0x80000001 into -2147483647. Preserve the
      // existing carrier until an exact declaration proves width and sign.
      {plain, 4u, "getuid", verified, "int64_t wrapper(", "return getuid();"},
      {plain, 4u, "getuid", verified, "int64_t wrapper(", " = getuid();", nullptr, HEX_EMIT_FLAG_RECOMPILE_C},
      {plain, 4u, "htonl", verified, "int64_t wrapper(", "return htonl("},
      {plain, 4u, "htons", verified, "int64_t wrapper(", "return htons("},
      {plain, 4u, "htons", verified, "int64_t wrapper(", " = htons(", nullptr, HEX_EMIT_FLAG_RECOMPILE_C},
      {plain, 4u, "memcmp", inferred, "int64_t wrapper(", "memcmp("},
      {plain, 4u, "strlen", 0u, "int64_t wrapper(", "strlen("},
      {plain, 4u, "opaque", inferred, "int64_t wrapper(", "opaque("},
      {plain, 4u, "memcmp", verified, "uint64_t wrapper(", "memcmp(", "uint64_t"},
      {plain, 4u, "memcmp", verified, "void wrapper(", "memcmp(", "void"},
      {widen, 5u, "memcmp", verified, "int64_t wrapper(", "return (int64_t)memcmp("},
      {narrow, 5u, "strlen", verified, "uint32_t wrapper(", "(uint32_t)strlen("},
      {add, 5u, "strlen", verified, "int64_t wrapper(", " + 1;"},
      {replace, 5u, "memcmp", verified, "uint32_t wrapper(", "return 42;"},
      {mixed, 7u, "memcmp", verified, "int64_t wrapper(", "return 42;"},
      {both, 9u, "memcmp", verified, "int32_t wrapper(", "return memcmp("},
  };
  for (const auto& c : cases) {
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    constexpr uint64_t target = kBase + 0x100u;
    CHECK(user->add_name(target, c.name, std::strlen(c.name)) == HEX_OK);
    if (c.flags) CHECK(user->add_call_proto(target, 0u, 9u, c.flags, nullptr, 0u) == HEX_OK);
    if (c.caller_ret) CHECK(user->set_func("wrapper", 7u, c.caller_ret, std::strlen(c.caller_ret)) == HEX_OK);
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    session.emit_flags = c.emit;
    CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, c.words, c.count, kBase, "wrapper", 7u) == HEX_OK);
    const auto& result = session.result;
    CHECK(str_contains(result.text, result.text_len, (std::string("\n") + c.signature).c_str()));
    const auto* body = body_text(result.text);
    CHECK(body && std::strstr(body, c.body));
    if (std::strncmp(c.signature, "void ", 5u) == 0) CHECK(!std::strstr(body, "return "));
    if (c.flags == verified) CHECK(result.loss_flags == HEX_DECOMP_LOSS_NONE);
  }
}

static void test_budget_and_empty_inputs() {
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  // Empty words -> HEX_ERR_INVALID_ARG + IRV2_DECODE.
  {
    IrV2Inputs in{};
    in.words = nullptr;
    in.word_count = 0u;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    CHECK(st == HEX_ERR_INVALID_ARG);
    CHECK(res.status == HEX_ERR_INVALID_ARG);
    CHECK(res.failed_stage == IRV2_DECODE);
  }

  // Zero word_count with non-null pointer -> HEX_ERR_INVALID_ARG + IRV2_DECODE.
  {
    const uint32_t dummy = enc_ret();
    IrV2Inputs in{};
    in.words = &dummy;
    in.word_count = 0u;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    CHECK(st == HEX_ERR_INVALID_ARG);
    CHECK(res.status == HEX_ERR_INVALID_ARG);
    CHECK(res.failed_stage == IRV2_DECODE);
  }

  // 32769 words -> HEX_ERR_RESOURCE_LIMIT + IRV2_BUDGET (REG-LARGE-FUNCTION-LINEAR
  // moved the limit from 8192, see docs/ARCH_CONSOLIDATION_LEDGER.md).
  {
    static uint32_t big_prog[32769u];
    for (uint32_t i = 0u; i < 32768u; ++i) big_prog[i] = 0xD503201Fu;  // nop
    big_prog[32768u] = enc_ret();

    IrV2Inputs in{};
    in.words = big_prog;
    in.word_count = 32769u;
    in.base_addr = kBase;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    CHECK(st == HEX_ERR_RESOURCE_LIMIT);
    CHECK(res.status == HEX_ERR_RESOURCE_LIMIT);
    CHECK(res.failed_stage == IRV2_BUDGET);
  }
}

static void test_oom_1k_out_arena() {
  const uint32_t prog[] = {
      enc_movz_w(0u, 42u),
      enc_ret(),
  };

  hex::Arena out_arena;
  hex::Arena scratch_arena;
  // Verify 1 KiB out_arena now succeeds for a 2-word function after WO-5 arena separation,
  // then verify 64 B still triggers HEX_ERR_OOM / IRV2_OOM cleanly.
  {
    out_arena.init_fixed(g_tiny_out_buf, sizeof(g_tiny_out_buf));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs ok_in{};
    ok_in.words = prog;
    ok_in.word_count = 2u;
    ok_in.base_addr = kBase;
    ok_in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    IrV2Result ok_res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, ok_in, &ok_res) == HEX_OK);
  }
  out_arena.init_fixed(g_tiny_out_buf, 64u);
  scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 2u;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;

  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  CHECK(st == HEX_ERR_OOM);
  CHECK(res.status == HEX_ERR_OOM);
  CHECK(res.failed_stage == IRV2_OOM);
}

static void test_determinism() {
  const uint32_t prog[] = {
      enc_fmov_d_one(0u),
      enc_bl(16),
      enc_ret(),
  };
  const uint64_t g_addr = kBase + 4ULL + 16ULL * 4ULL;
  DoubleProtoCtx pctx{g_addr};

  SsaCallProtoLookup protos{};
  protos.resolve = resolve_double_g;
  protos.user = &pctx;

  hex::Arena out1, scratch1;
  out1.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch1.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  hex::Arena out2, scratch2;
  out2.init_fixed(g_out_buf2, sizeof(g_out_buf2));
  scratch2.init_fixed(g_scratch_buf2, sizeof(g_scratch_buf2));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 3u;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
  in.protos = &protos;
  in.callee_name = resolve_callee_g;
  in.callee_name_user = &pctx;

  IrV2Result r1{};
  IrV2Result r2{};
  CHECK(decompile_arm64_ir_v2(out1, scratch1, in, &r1) == HEX_OK);
  CHECK(decompile_arm64_ir_v2(out2, scratch2, in, &r2) == HEX_OK);

  CHECK(r1.text_len == r2.text_len);
  CHECK(std::memcmp(r1.text, r2.text, r1.text_len) == 0);
  CHECK(r1.linemap_count == r2.linemap_count);
  CHECK(std::memcmp(r1.linemap, r2.linemap, r1.linemap_count * sizeof(HexLineMapEntry)) == 0);
  CHECK(r1.line_count == r2.line_count);
  CHECK(r1.cast_count == r2.cast_count);
  CHECK(r1.goto_count == r2.goto_count);
  CHECK(r1.partial_call_count == r2.partial_call_count);
  CHECK(r1.guessed_call_count == r2.guessed_call_count);
  CHECK(r1.unknown_type_count == r2.unknown_type_count);
}

}  // namespace


static void test_work_budget_stages_and_equivalence() {
  static const uint32_t words[] = {
      0x52800540u,  // mov w0, #42
      0xD65F03C0u,  // ret
  };
  const uint32_t word_count = sizeof(words) / sizeof(words[0]);

  hex::Arena out0;
  hex::Arena scr0;
  out0.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scr0.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in0{};
  in0.words = words;
  in0.word_count = word_count;
  in0.base_addr = 0x100001000ULL;
  in0.name = "budget_fn";
  IrV2Result r0{};
  assert(decompile_arm64_ir_v2(out0, scr0, in0, &r0) == HEX_OK);
  assert(r0.failed_stage == IRV2_OK);

  {
    hex::Arena oa;
    hex::Arena sa;
    oa.init_fixed(g_out_buf2, sizeof(g_out_buf2));
    sa.init_fixed(g_scratch_buf2, sizeof(g_scratch_buf2));
    hex::decompiler::WorkBudget b{};
    b.max_steps = 1u;
    IrV2Inputs in = in0;
    in.budget = &b;
    IrV2Result r{};
    assert(decompile_arm64_ir_v2(oa, sa, in, &r) == HEX_ERR_RESOURCE_LIMIT);
    assert(r.failed_stage == IRV2_BUDGET);
    assert(b.exceeded);
  }

  {
    hex::Arena oa;
    hex::Arena sa;
    oa.init_fixed(g_out_buf2, sizeof(g_out_buf2));
    sa.init_fixed(g_scratch_buf2, sizeof(g_scratch_buf2));
    hex::decompiler::WorkBudget b{};
    b.max_steps = 100000u;
    IrV2Inputs in = in0;
    in.budget = &b;
    IrV2Result r{};
    assert(decompile_arm64_ir_v2(oa, sa, in, &r) == HEX_OK);
    assert(r.failed_stage == IRV2_OK);
    assert(!b.exceeded);
    assert(b.steps_used > 0u);
    assert(r.text_len == r0.text_len);
    assert(std::memcmp(r.text, r0.text, r0.text_len) == 0);
    assert(r.linemap_count == r0.linemap_count);
    if (r0.linemap_count > 0u) {
      assert(std::memcmp(r.linemap, r0.linemap, r0.linemap_count * sizeof(HexLineMapEntry)) == 0);
    }

    bool saw_budget_fail = false;
    bool saw_ok = false;
    uint32_t prev_used = 0u;
    for (uint32_t cap = 1u; cap <= b.steps_used + 2u; ++cap) {
      oa.reset();
      sa.reset();
      hex::decompiler::WorkBudget sweep{};
      sweep.max_steps = cap;
      IrV2Inputs in_s = in0;
      in_s.budget = &sweep;
      IrV2Result rs{};
      const HexStatus st = decompile_arm64_ir_v2(oa, sa, in_s, &rs);
      assert(sweep.steps_used >= prev_used);
      prev_used = sweep.steps_used;
      if (st == HEX_ERR_RESOURCE_LIMIT) {
        assert(rs.failed_stage == IRV2_BUDGET);
        assert(!saw_ok);
        saw_budget_fail = true;
      } else {
        assert(st == HEX_OK && rs.failed_stage == IRV2_OK);
        saw_ok = true;
      }
    }
    assert(saw_budget_fail && saw_ok);
  }
}

static void test_recursive_call_uses_enclosing_arity() {
  // x1 is written before the recursive BL but never consumed by f.
  const uint32_t prog[] = {
      0xb40000e0u, 0xa9bf7bfdu, 0xd1000400u, 0xd28000e1u,
      0x97fffffcu, 0xa8c17bfdu, 0xd65f03c0u, 0xd2800000u, 0xd65f03c0u,
  };
  hex::Arena arena;
  arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  opts.run_optimize = true;
  SsaFunction fn{};
  CHECK(build_and_optimize_arm64_ssa(arena, prog, 9u, kBase, &opts, &fn) == HEX_OK);
  CHECK(fn.max_param_count == 1u);
  uint32_t found = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || ins.op != OP_CALL || ins.imm != kBase) continue;
    ++found;
    CHECK(ins.call_arg_cnt == 1u);
    CHECK(ins.call_arg_off < fn.num_call_args);
    CHECK(fn.call_args[ins.call_arg_off] < fn.num_insts);
    CHECK(!fn.insts[fn.call_args[ins.call_arg_off]].dead);
  }
  CHECK(found == 1u);
}

static void test_outgoing_stack_at_equal_or_distinct_sp_join() {
  const auto require = [](bool cond) {
    if (!cond) { std::fputs("ARM64 outgoing-stack SP join regression\n", stderr); std::abort(); }
  };
  for (unsigned scenario = 0; scenario < 3; ++scenario) {
    uint32_t words[] = {
        0xa9bf7bfdu, 0x910003fdu, 0xd10083ffu, 0xf90007f3u, 0xb4000060u, 0x910083ffu,
        0x14000003u, 0x910043ffu, 0x910043ffu, 0x94000037u, 0x910003bfu, 0xa8c17bfdu,
        0xd65f03c0u,
    };
    if (scenario == 1u) words[8] = 0xd10043ffu; // The saved value can reach an outgoing slot.
    if (scenario == 2u) words[4] = 0xd503201fu; // No branch: the original proven path.
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words; in.word_count = sizeof(words) / sizeof(words[0]); in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    // A matching SP does not supply a trusted prototype for the callee.
    require((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    if (scenario == 1u) {
      require(status == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
      require(res.guessed_call_count > 0u);
      require(str_contains(res.text, res.text_len, "sub_"));
      require(str_contains(res.text, res.text_len, "unresolved stack arguments"));
      require(res.validate.unknown_arg_count == 1u && res.validate.annotated_arg_count == 1u);
      out.reset();
      scratch.reset();
      in.output_intent = IrV2OutputIntent::Recompile;
      require(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
      require(!res.validate.ok && res.validate.unknown_arg_count == 1u);
    } else {
      require(status == HEX_OK && res.validate.ok && res.validate.unknown_arg_count == 0u &&
              res.guessed_call_count != 0u);
    }
  }
}

static void test_jump_table_and_unresolvable_local_branch() {
  // 1. Inline .text PIC jump table lowers to real C switch(...) and passes validation.
  const uint32_t jtbl_inline[] = {
      0x7100081Fu,  // 0: cmp w0, #2
      0x540001C8u,  // 1: b.hi +14 (-> 15)
      0x100000C9u,  // 2: adr x9, +24 (-> 8)
      0x1000006Au,  // 3: adr x10, +12 (-> 6)
      0x3860492Bu,  // 4: ldrb w11, [x9, w0, uxtw]
      0x8B0B094Au,  // 5: add x10, x10, x11, lsl #2
      0xD61F0140u,  // 6: br x10
      0xD503201Fu,  // 7: nop
      0x14070503u,  // 8: .byte 3, 5, 7, 0
      enc_movz_w(0, 10), enc_ret(),
      enc_movz_w(0, 20), enc_ret(),
      enc_movz_w(0, 30), enc_ret(),
      enc_movz_w(0, 99), enc_ret(),
  };
  {
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = jtbl_inline;
    in.word_count = 17u;
    in.base_addr = 0x1000u;
    in.name = "jtbl_inline";
    in.name_len = 11u;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    assert(st == HEX_OK);
    assert(str_contains(res.text, res.text_len, "switch ("));
    assert(str_contains(res.text, res.text_len, "case 0:"));
    assert(str_contains(res.text, res.text_len, "case 1:"));
    assert(str_contains(res.text, res.text_len, "case 2:"));
    ++g_checks;
  }

  // In-place index normalization must not pair normalized w0 with cases 10..12.
  {
    uint32_t normalized[18] = {0x51002800u};  // sub w0, w0, #10
    for (uint32_t j = 0u; j < 17u; ++j) normalized[j + 1u] = jtbl_inline[j];
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = normalized;
    in.word_count = 18u;
    in.base_addr = 0x1000u;
    in.name = "jtbl_normalized";
    in.name_len = 15u;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    CHECK(str_contains(res.text, res.text_len, "case 0:"));
    CHECK(str_contains(res.text, res.text_len, "case 1:"));
    CHECK(str_contains(res.text, res.text_len, "case 2:"));
    CHECK(!str_contains(res.text, res.text_len, "case 10:"));
  }

  // 2. External .rodata PIC jump table: only a readable table can
  // become a switch. Recompile still requires all destination edges.
  // adrp x9, 0x2000 (pc=0x1008 -> page delta +0x1000 -> imm21=1 -> 0xB0000009)
  // add x9, x9, #0 (0x91000129)
  const uint32_t jtbl_rodata[] = {
      0x7100081Fu,  // 0: cmp w0, #2
      0x540001A8u,  // 1: b.hi +13 (-> 14)
      0xB0000009u,  // 2: adrp x9, 0x2000
      0x91000129u,  // 3: add x9, x9, #0
      0x1000006Au,  // 4: adr x10, +12 (-> 7)
      0x3860492Bu,  // 5: ldrb w11, [x9, w0, uxtw]
      0x8B0B094Au,  // 6: add x10, x10, x11, lsl #2
      0xD61F0140u,  // 7: br x10
      enc_movz_w(0, 10), enc_ret(),  // 8..9  (offset 1 from word 7)
      enc_movz_w(0, 20), enc_ret(),  // 10..11 (offset 3 from word 7)
      enc_movz_w(0, 30), enc_ret(),  // 12..13 (offset 5 from word 7)
      enc_movz_w(0, 99), enc_ret(),  // 14..15 (default)
  };
  {
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = jtbl_rodata;
    in.word_count = 16u;
    in.base_addr = 0x1000u;
    in.name = "jtbl_rodata";
    in.name_len = 11u;
    // #10016, corpus 1393. With no table bytes, Display must show the
    // loaded offset and transfer, never an invented tail call or cases.
    IrV2Result partial{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &partial) == HEX_OK);
    CHECK(partial.validate.unresolved_jump_table);
    CHECK(partial.validate.ok && (partial.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
    CHECK(str_contains(partial.text, partial.text_len, "unresolved jump table"));
    CHECK(str_contains(partial.text, partial.text_len, "    __hex_jumpout("));
    CHECK(str_contains(partial.text, partial.text_len, " << 2"));
    CHECK(str_contains(partial.text, partial.text_len, "return 99;"));
    CHECK(!str_contains(partial.text, partial.text_len, "case "));
    CHECK(!str_contains(partial.text, partial.text_len, "return __hex_jumpout"));
    out_arena.reset();
    scratch_arena.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res_no_mem{};
    assert(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res_no_mem) == HEX_ERR_UNSUPPORTED);
    assert(res_no_mem.failed_stage == IRV2_VALIDATE);
    ++g_checks;

    const uint8_t rodata[4] = {1u, 3u, 5u, 0u};
    in.read_mem = [](void* user, uint64_t addr, uint32_t size, uint8_t* out) -> bool {
      if (addr < 0x2000u || addr + size > 0x2004u) return false;
      const uint8_t* p = static_cast<const uint8_t*>(user);
      for (uint32_t i = 0u; i < size; ++i) out[i] = p[(addr - 0x2000u) + i];
      return true;
    };
    in.read_mem_user = const_cast<uint8_t*>(rodata);
    out_arena.reset();
    scratch_arena.reset();
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res_with_mem{};
    assert(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res_with_mem) == HEX_OK);
    assert(str_contains(res_with_mem.text, res_with_mem.text_len, "switch ("));
    assert(str_contains(res_with_mem.text, res_with_mem.text_len, "case 2:"));
    CHECK(!res_with_mem.validate.unresolved_jump_table);
    CHECK(!str_contains(res_with_mem.text, res_with_mem.text_len, "__hex_jumpout"));

    uint32_t entries[16];
    std::memcpy(entries, jtbl_rodata, sizeof(entries));
    in.words = entries;
    in.read_mem = nullptr;
    in.read_mem_user = nullptr;
    for (unsigned variant = 0; variant < 7u; ++variant) {
      // LDRH + LSL #2, LDRSW + ADD, and an invalid LDRB + LSL #1.
      entries[5] = variant == 0u ? 0x7860792bu : variant == 1u ? 0xb8a0792bu : jtbl_rodata[5];
      entries[6] = variant == 0u ? jtbl_rodata[6] : variant == 1u ? 0x8b0b014au : 0x8b0b054au;
      if (variant >= 5u) {
        // #10016 / 4934370216. LDRB W11,[X0,X9] is [index,table].
        // [X0,X1] still has no static base.
        entries[5] = variant == 5u ? 0x3869680bu : 0x3861680bu;
        entries[6] = jtbl_rodata[6];
      } else if (variant >= 3u) {
        // #10016 / 4933060009. Neither [X1] nor [page + 8] has an index.
        entries[5] = variant == 3u ? 0x3940002bu : 0x3940212bu;
        entries[6] = jtbl_rodata[6];
      }
      out_arena.reset();
      scratch_arena.reset();
      IrV2Result r{};
      const auto status = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &r);
      if (variant >= 2u && variant != 5u) {
        CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      } else {
        CHECK(status == HEX_OK && r.validate.unresolved_jump_table);
        CHECK(str_contains(r.text, r.text_len, "    __hex_jumpout("));
        CHECK(str_contains(r.text, r.text_len, " << 2") == (variant == 0u || variant == 5u));
      }
    }
    ++g_checks;
  }

  // 3. Unresolvable local computed branch (ADR + dynamic offset without valid jump table) still fails closed.
  const uint32_t unres_local[] = {
      0x10000069u,  // adr x9, +12
      0x8B000129u,  // add x9, x9, x0
      0xD61F0120u,  // br x9
      enc_movz_w(0, 42),
      enc_ret(),
  };
  {
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch_arena.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = unres_local;
    in.word_count = 5u;
    in.base_addr = 0x1010u;
    in.name = "unres_local";
    in.name_len = 11u;
    IrV2Result res{};
    assert(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_ERR_UNSUPPORTED);
    assert(res.failed_stage == IRV2_VALIDATE);
    ++g_checks;
  }
}


static void test_known_noreturn_bl_cfg_termination() {
  // Canonical noreturn symbol recognition (positive & negative).
  CHECK(is_known_noreturn_symbol("___stack_chk_fail"));
  CHECK(is_known_noreturn_symbol("sym.imp._abort"));
  CHECK(is_known_noreturn_symbol("__imp_exit@PLT"));
  CHECK(is_known_noreturn_symbol("_objc_exception_throw"));
  CHECK(is_known_noreturn_symbol("_Exit"));
  CHECK(!is_known_noreturn_symbol("Exit"));
  CHECK(!is_known_noreturn_symbol("sub_1000"));
  CHECK(!is_known_noreturn_symbol("imp.sub_1000"));
  CHECK(!is_known_noreturn_symbol("my_custom_func"));

  // Program:
  //   0: mov w8, w0
  //   1: cmp w1, #0
  //   2: b.eq +2 (-> 4: ret_blk)
  //   3: bl +0x100 (target = 0x10010c)
  //   4: mov w0, w8
  //   5: ret
  // If BL is known noreturn (___stack_chk_fail), block 3 has NO fall-through to block 4,
  // so w8 is NOT merged with OP_CALL_CLOBBER and decompilation succeeds with ___stack_chk_fail().
  // If BL is unknown, preserve the fallthrough and reject executable output.
  const uint32_t words[] = {
      0x2A0003E8u,  // mov w8, w0
      0x7100003Fu,  // cmp w1, #0
      0x54000040u,  // b.eq +2 (-> 4)
      0x94000040u,  // bl +0x100 (0x10000c + 0x100 = 0x10010c)
      0x2A0803E0u,  // mov w0, w8
      0xD65F03C0u,  // ret
  };
  constexpr uint64_t kBase = 0x100000ULL;

  // 1) Positive: callee_name resolves target to "___stack_chk_fail"
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 6u;
    in.base_addr = kBase;
    in.name = "noreturn_guard";
    in.name_len = 14u;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x10010cULL) {
        if (out_len) *out_len = 17u;
        return "___stack_chk_fail";
      }
      return nullptr;
    };
    IrV2Result res{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_OK && res.validate.ok && res.validate.unhandled_op_count == 0u);
    CHECK(str_contains(res.text, res.text_len, "___stack_chk_fail("));
  }

  // 2) Unknown target: show the clobber on the fallthrough edge only.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 6u;
    in.base_addr = kBase;
    in.name = "unknown_bl_fallthrough";
    in.name_len = 22u;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x10010cULL) {
        if (out_len) *out_len = 10u;
        return "sub_10010c";
      }
      return nullptr;
    };
    IrV2Result shown{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &shown) == HEX_OK);
    CHECK(shown.validate.unresolved_post_call_gp && (shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
    CHECK(str_contains(shown.text, shown.text_len, "sub_10010c("));
    CHECK(str_contains(shown.text, shown.text_len, "__hex_unknown_post_call_x(0x10000C, 8)"));
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_ERR_UNSUPPORTED && res.validate.unhandled_op_count > 0u);
  }
}



static void test_post_callargs_dce_dead_vs_live_x8_loop() {
  // Positive: loop with dead x8 across bl (never read after loop) decompiles cleanly.
  {
    const uint32_t words[] = {
        0xa9bf7bfdu, // stp x29, x30, [sp, #-16]!
        0x910003fdu, // mov x29, sp
        0x52800028u, // mov w8, #1
        0x94000040u, // bl +0x100
        0x35ffffe0u, // cbnz w0, -4 (loop to bl)
        0x52800000u, // mov w0, #0
        0xa8c17bfdu, // ldp x29, x30, [sp], #16
        0xd65f03c0u, // ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_OK && res.validate.ok);
    CHECK(res.validate.unhandled_op_count == 0u);
  }

  // Negative fail-closed: same loop where post-call x8 is read by return must fail closed.
  {
    const uint32_t words[] = {
        0xa9bf7bfdu, // stp x29, x30, [sp, #-16]!
        0x910003fdu, // mov x29, sp
        0x52800028u, // mov w8, #1
        0x94000040u, // bl +0x100
        0x35ffffe0u, // cbnz w0, -4 (loop to bl)
        0x2a0803e0u, // mov w0, w8
        0xa8c17bfdu, // ldp x29, x30, [sp], #16
        0xd65f03c0u, // ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    // Display returns the unknown snapshot, never the 1 from before the call.
    IrV2Result shown{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &shown) == HEX_OK);
    CHECK(shown.validate.unresolved_post_call_gp && (shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
    CHECK(str_contains(shown.text, shown.text_len, "__hex_unknown_post_call_x("));
    CHECK(!str_contains(shown.text, shown.text_len, "return 1;"));
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_ERR_UNSUPPORTED);
    CHECK(res.validate.unhandled_op_count > 0u);
  }
}

// `bl free; ret` leaves the argument register as residue, not a result. A void
// callee must not turn the caller into `return free(p);` (does not compile).
static void test_void_callee_residue_is_not_a_return_value() {
  // mov x0, x1 ; bl target ; ret   (x0 after the call is residue)
  const uint32_t words[] = {0xAA0103E0u, enc_bl(15), enc_ret()};
  for (uint32_t mode = 0u; mode < 2u; ++mode) {
    TypeDesc ret_type{};
    if (mode == 0u) {
      ret_type.type_name = "void";
      ret_type.is_void = true;
    } else {
      ret_type.type_name = "int";
      ret_type.bits = 32u;
      ret_type.bytes = 4u;
      ret_type.is_signed = TriBool::TRUE_VAL;
    }
    TailProtoCtx ctx{kBase + 64u, &ret_type};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words; in.word_count = 3u; in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    IrV2Result ret{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &ret) == HEX_OK);
    CHECK(ret.validate.ok);
    CHECK(ret.text != nullptr);
    CHECK(str_contains(ret.text, ret.text_len, "target("));
    if (mode == 0u) {
      CHECK(!str_contains(ret.text, ret.text_len, "return target("));
      CHECK(!str_contains(ret.text, ret.text_len, "= target("));
      CHECK(str_contains(ret.text, ret.text_len, "void "));
    } else {
      CHECK(str_contains(ret.text, ret.text_len, "return target(") ||
            str_contains(ret.text, ret.text_len, "= target("));
    }
  }
}

// he-116-O1: `void f(int *arr, int size)` keeps x0 live as a stray return value
// next to a 32-bit loop counter. The PHI joining them must not narrow the
// pointer parameter to 32 bits (the truncated base address crashed at run time).
static void test_phi_with_narrow_counter_keeps_pointer_param_wide() {
  static const uint32_t words[] = {
      0xaa0003e8u, 0x2a0103eau, 0x7100003fu, 0x5400066du, 0x93407c2bu, 0xd2800027u, 0xd1001009u, 0x14000026u,
      0x52800002u, 0x1400001au, 0xb8277926u, 0xb8247905u, 0x91000484u, 0x6b04015fu, 0x5400036du, 0xb8677925u,
      0xb8647906u, 0x710000bfu, 0x540003edu, 0x2a0503e0u, 0x52800001u, 0x12000002u, 0x0b020021u, 0x13017c00u,
      0x7100001fu, 0x54ffff8cu, 0x710000dfu, 0x54fffdadu, 0x2a0603e0u, 0x52800002u, 0x12000003u, 0x0b030042u,
      0x13017c00u, 0x7100001fu, 0x54ffff8cu, 0x6b02003fu, 0x54fffcccu, 0x6b0600bfu, 0x7a41c040u, 0x54fffca1u,
      0x17ffffe2u, 0x910004e0u, 0xeb07017fu, 0x54000160u, 0xaa0003e7u, 0x6b07015fu, 0x5400010du, 0xaa0703e4u,
      0x17ffffdfu, 0x52800001u, 0x52800002u, 0x710000dfu, 0x54fffd0cu, 0x17fffff0u, 0xd65f03c0u,
  };
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words; in.word_count = sizeof(words) / sizeof(words[0]); in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.name = "func0";
  in.name_len = 5u;
  IrV2Result ret{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &ret) == HEX_OK);
  CHECK(ret.text != nullptr);
  // PR #10061 keeps a1 64-bit wide (uint64_t / int64_t / pointer) and never narrows
  // the pointer parameter to 32 bits when joined with a 32-bit loop counter.
  CHECK(str_contains(ret.text, ret.text_len, "func0(uint64_t a1,") ||
        str_contains(ret.text, ret.text_len, "func0(int64_t a1,") ||
        str_contains(ret.text, ret.text_len, "func0(uint32_t* a1,") ||
        str_contains(ret.text, ret.text_len, "func0(int32_t* a1,") ||
        str_contains(ret.text, ret.text_len, "func0(void* a1,"));
  CHECK(!str_contains(ret.text, ret.text_len, "int32_t a1"));
  CHECK(!str_contains(ret.text, ret.text_len, "uint32_t a1"));
}

// An SVC without an OS-specific syscall register/flag contract must never
// produce successful C that reuses the pre-syscall x0.
static void test_svc_without_syscall_contract_is_rejected() {
  const uint32_t words[] = {0xD28000E0u, 0xD4000001u, 0xD65F03C0u};
  const Arm64AbiVariant variants[] = {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64};
  for (auto abi : variants) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 3u;
    in.base_addr = kBase;
    in.abi_variant = abi;
    // Display shows an opaque call whose result replaces x0, with the loss flag.
    IrV2Result shown{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &shown) == HEX_OK);
    CHECK((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(shown.text, shown.text_len, "return (uint64_t)__hex_svc(0x0, in_x8, 7);"));
    CHECK(!str_contains(shown.text, shown.text_len, "return 7;"));
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
    CHECK(!res.validate.ok);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(res.text == nullptr);
  }
}

static void test_known_fp_callee_return_forwarded_from_d0() {
  // stp x29, x30, [sp, #-16]!; bl g; ldp x29, x30, [sp], #16; ret
  const uint32_t words[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      enc_bl(16),   // bl g
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),    // ret
  };
  TypeDesc ret_type{};
  ret_type.type_name = "double";
  ret_type.bits = 64u;
  ret_type.bytes = 8u;
  TailProtoCtx ctx{kBase + 4u + 16u * 4u, &ret_type};
  const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};

  for (uint32_t with_hint = 0u; with_hint < 2u; ++with_hint) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    if (with_hint) CHECK(uctx->set_func("f", 1u, "double", 6u) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 4u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    if (with_hint) in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok);
    CHECK(res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "double "));
    CHECK(str_contains(res.text, res.text_len, "return target("));
  }
}

static void test_scalar_fp_callee_join_preserves_return_bits() {
  // Two resolver-proven scalar callees reach a single RET. The shared
  // SIMD PHI can use a raw 128-bit carrier; a scalar return must view its
  // low 32/64 bits rather than numerically converting the carrier.
  const uint32_t words[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0xB4000060u,  // cbz x0, -> 4
      enc_bl(16),   // bl callee_a
      0x14000002u,  // b -> 5
      enc_bl(32),   // bl callee_b
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),
  };
  auto resolve = [](void* user, uint64_t target, uint32_t, CallPrototype* proto) -> bool {
    if (target != kBase + (2u + 16u) * 4u &&
        target != kBase + (4u + 32u) * 4u) return false;
    *proto = CallPrototype{};
    proto->has_args = true;
    proto->has_return = true;
    proto->fixed_param_count = -1;
    proto->ret = *static_cast<const TypeDesc*>(user);
    return true;
  };
  const struct Case {
    const char* type;
    uint32_t bits;
    const char* return_view;
  } cases[] = {
      {"float", 32u, "return ((union { uint32_t from; float to; })"},
      {"double", 64u, "return ((union { uint64_t from; double to; })"},
      {"uint64_t", 64u, "return v"},
  };
  for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
    for (const auto& c : cases) {
      TypeDesc result{};
      result.type_name = c.type;
      result.bits = c.bits;
      result.bytes = c.bits / 8u;
      const SsaCallProtoLookup lookup{resolve, &result};
      for (bool explicit_return : {false, true}) {
        hex::Arena out, scratch;
        out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
        scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
        auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
        if (explicit_return) CHECK(uctx->set_func("f", 1u, c.type, std::strlen(c.type)) == HEX_OK);
        IrV2Inputs in{};
        in.words = words;
        in.word_count = sizeof(words) / sizeof(words[0]);
        in.base_addr = kBase;
        in.abi_variant = abi;
        in.protos = &lookup;
        if (explicit_return) in.user_ctx = uctx.get();
        IrV2Result res{};
        CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
        CHECK(res.validate.ok && res.text != nullptr);
        CHECK(str_contains(res.text, res.text_len, c.return_view));
      }
    }
  }
}

static void test_explicit_fp_return_view_requires_matching_width() {
  // Same known double call, with and without a real FCVT S0,D0.
  const uint32_t forwarded[] = {0xA9BF7BFDu, enc_bl(16), 0xA8C17BFDu, enc_ret()};
  const uint32_t converted[] = {0xA9BF7BFDu, enc_bl(16), 0x1E624000u, 0xA8C17BFDu, enc_ret()};
  TypeDesc ret_type{};
  ret_type.type_name = "double";
  ret_type.bits = 64u;
  ret_type.bytes = 8u;
  TailProtoCtx ctx{kBase + 4u + 16u * 4u, &ret_type};
  const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
  struct Case {
    const uint32_t* words; uint32_t count; const char* hint; bool ok; bool gp = false;
    Arm64AbiVariant abi = Arm64AbiVariant::AAPCS64;
  };
  const Case cases[] = {
    {forwarded, 4u, "double", true},
    {forwarded, 4u, "const double", true},
    {forwarded, 4u, "double const", true},
    {forwarded, 4u, "long double", true, false, Arm64AbiVariant::DARWIN_ARM64},
    {forwarded, 4u, "long double const", true, false, Arm64AbiVariant::DARWIN_ARM64},
    {forwarded, 4u, "const long double", true, false, Arm64AbiVariant::DARWIN_SWIFT_ARM64},
    {forwarded, 4u, "long double", false},
    {forwarded, 4u, "void", true},
    {forwarded, 4u, "float", false},
    {forwarded, 4u, "int", false},
    {forwarded, 4u, "uint64_t", false},
    {forwarded, 4u, "void *", false},
    {forwarded, 4u, "uint64_t", true, true},
    {converted, 5u, "float", true},
  };
  for (const auto& c : cases) {
    ret_type.type_name = c.gp ? "uint64_t" : "double";
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, c.hint, std::strlen(c.hint)) == HEX_OK);
    IrV2Inputs in{};
    in.words = c.words;
    in.word_count = c.count;
    in.base_addr = kBase;
    in.abi_variant = c.abi;
    in.protos = &lookup;
    in.callee_name = resolve_tail_target;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!c.ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
      CHECK(!res.validate.ok && res.text == nullptr);
      continue;
    }
    CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, c.hint));
    CHECK(str_contains(res.text, res.text_len, "target("));
    if (std::strcmp(c.hint, "void") == 0) {
      CHECK(!str_contains(res.text, res.text_len, "return "));
    } else {
      CHECK(str_contains(res.text, res.text_len, "return "));
    }
  }
}

static void test_known_fp_callee_result_at_opaque_or_proven_call() {
  // Identical machine code can either forward g's D0 result or discard it.
  // Without a sink prototype, claiming either arity is unsound.
  const uint32_t words[] = {
      0xA9BF7BFDu, enc_bl(16), enc_bl(32), enc_movz_w(0u, 7u), 0xA8C17BFDu, enc_ret(),
  };
  TypeDesc ret_type{};
  ret_type.type_name = "double";
  ret_type.bits = 64u;
  ret_type.bytes = 8u;
  struct Context { TypeDesc* type; bool prove_sink; };
  for (bool prove_sink : {false, true}) {
    Context ctx{&ret_type, prove_sink};
    auto resolve = [](void* user, uint64_t target, uint32_t, CallPrototype* out) -> bool {
      const auto& ctx = *static_cast<Context*>(user);
      *out = CallPrototype{};
      out->has_args = true;
      out->has_return = true;
      out->fixed_param_count = -1;
      if (target == kBase + 4u + 16u * 4u) {
        out->ret = *ctx.type;
        return true;
      }
      if (target == kBase + 8u + 32u * 4u && ctx.prove_sink) {
        out->arg_count = 1u;
        out->args = ctx.type;
        out->ret.type_name = "void";
        return true;
      }
      return false;
    };
    const SsaCallProtoLookup lookup{resolve, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 6u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!prove_sink) {
      // Trailing unprototyped call-clobber slot (no later valid arg) truncates
      // cleanly in both Display and Recompile while recording UNKNOWN_CALL_ARGS.
      CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      CHECK(res.guessed_call_count > 0u);
      CHECK(!str_contains(res.text, res.text_len, "?"));
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      in.output_intent = IrV2OutputIntent::Recompile;
      IrV2Result r_rec{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r_rec) == HEX_OK);
      CHECK(r_rec.validate.ok && r_rec.text != nullptr && r_rec.text_len > 0u);
      CHECK((r_rec.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      CHECK(r_rec.guessed_call_count > 0u);
      CHECK(!str_contains(r_rec.text, r_rec.text_len, "?"));
      continue;
    }
    CHECK(status == HEX_OK);
    CHECK(res.validate.ok);
    CHECK(res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "sub_100088(sub_100044())"));
    // Check inside function body (after '{') so K&R extern declaration
    // `extern void sub_100088();` emitted by #10014 does not match the call site.
    const char* body = std::strchr(res.text, '{');
    CHECK(body != nullptr);
    const size_t body_len = res.text_len - static_cast<size_t>(body - res.text);
    CHECK(!str_contains(body, body_len, "sub_100088()"));
    CHECK(str_contains(body, body_len, "sub_100088("));
  }
}

// PR #10016 review thread 4838360598. g is declared `double g()` with no
// parameter list (has_return without has_args). The caller only reads S0, the
// low half of g's D0 result; the call must keep g's double type and take the
// low 32 bits, not call g through `float (*)()`.
static void test_return_only_fp_prototype() {
  const uint32_t words[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0x910003FDu,  // mov x29, sp
      enc_bl(64),   // bl g (outside the function)
      0x1E260000u,  // fmov w0, s0
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),
  };
  struct Ctx { TypeDesc ret; };
  for (const uint32_t bits : {64u, 32u}) {
    Ctx ctx{};
    ctx.ret.type_name = bits == 64u ? "double" : "float";
    ctx.ret.bits = bits;
    ctx.ret.bytes = bits / 8u;
    auto resolve = [](void* user, uint64_t target, uint32_t, CallPrototype* out) -> bool {
      if (target != kBase + 8u + 64u * 4u) return false;
      *out = CallPrototype{};
      out->has_args = false;
      out->has_return = true;
      out->fixed_param_count = -1;
      out->ret = static_cast<Ctx*>(user)->ret;
      return true;
    };
    const SsaCallProtoLookup lookup{resolve, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 6u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.text != nullptr);
    if (bits == 64u) {
      CHECK(str_contains(res.text, res.text_len, "double v"));
      CHECK(str_contains(res.text, res.text_len, "((double (*)("));
      CHECK(!str_contains(res.text, res.text_len, "float (*)("));
      // The low half of D0, reinterpreted.
      CHECK(str_contains(res.text, res.text_len, "(uint32_t)((union { double from; uint64_t to; })"));
    } else {
      CHECK(str_contains(res.text, res.text_len, "((float (*)("));
      CHECK(!str_contains(res.text, res.text_len, "double"));
    }
  }
}

static void test_known_ptr_callee_followed_by_double_load_returns_double() {
  // stp x29, x30, [sp, #-16]!; bl get_buffer; add x0, x0, #8; ldr d0, [x0]; ldp x29, x30, [sp], #16; ret
  const uint32_t words[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      enc_bl(16),   // bl get_buffer
      0x91002000u,  // add x0, x0, #8
      0xFD400000u,  // ldr d0, [x0]
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),    // ret
  };
  TypeDesc ret_type{};
  ret_type.type_name = "void *";
  ret_type.bits = 64u;
  ret_type.bytes = 8u;
  ret_type.is_pointer = TriBool::TRUE_VAL;
  TailProtoCtx ctx{kBase + 4u + 16u * 4u, &ret_type};
  const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = 6u;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  in.callee_name = resolve_tail_target;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.text != nullptr);
  CHECK(str_contains(res.text, res.text_len, "double "));
  CHECK(str_contains(res.text, res.text_len, "return "));
}

static void test_ret_abi_ambiguous_rejects_even_with_user_ret_hint() {
  // stp x29, x30, [sp, #-16]!; bl g (args-only proto); fadd d0, d0, d0; ldp x29, x30, [sp], #16; ret
  const uint32_t words[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      enc_bl(16),   // bl g
      0x1E602800u,  // fadd d0, d0, d0
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),    // ret
  };
  const uint64_t g_addr = kBase + 4u + 16u * 4u;
  auto resolve_args_only = [](void* user, uint64_t target, uint32_t, CallPrototype* out) -> bool {
    const uint64_t want = *static_cast<const uint64_t*>(user);
    if (target != want) return false;
    *out = CallPrototype{};
    out->has_args = true;
    out->arg_count = 0u;
    out->has_return = false;
    return true;
  };
  const SsaCallProtoLookup lookup{resolve_args_only, const_cast<uint64_t*>(&g_addr)};
  const char* hints[] = {"double", "int"};
  for (const char* hint : hints) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, hint, std::strlen(hint)) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 5u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (std::strcmp(hint, "int") == 0) {
      CHECK(st == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      CHECK(str_contains(res.text, res.text_len, "int f("));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED);
    }

  }
}

static void test_explicit_void_shared_return_discards_bank_residue() {
  const uint32_t words[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0xB4000060u,  // cbz x0, -> 4
      enc_bl(16),   // opaque call, both result banks unknown
      0x14000003u,  // b -> 6
      0xD2800020u,  // mov x0, #1
      0xF9000020u,  // str x0, [x1]
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),
  };
  // Case 1: Undeclared (ExplicitRetBank::NONE) -> fail closed on opaque join.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(res.text, res.text_len, "target("));
  }
  // Case 2: Explicit VOID -> succeeds as void with no return statement.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "void", 4u) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "void f("));
    CHECK(str_contains(res.text, res.text_len, "target("));
    CHECK(!str_contains(res.text, res.text_len, "return "));
  }
  // Case 3: Explicit GP ("int") emits best-effort output under IDA-style coverage policy.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "int", 3u) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(res.text, res.text_len, "int f("));
    CHECK(str_contains(res.text, res.text_len, "target("));
  }
  // Case 4: Explicit FP ("double") on GP code -> declared_return_bank_mismatch rejects.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "double", 6u) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(status == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
  }
}

static void test_verified_void_proto_phi_and_fp_interaction() {
  // 1) Verified void prototypes (via in.protos) converging at a shared epilogue
  //    recover as void via every_ret_forwards_void_call without losing soundness.
  const uint32_t void_phi_words[] = {
      0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
      0xB4000060u,  // 1: cbz x0, -> 4
      enc_bl(16),   // 2: bl verified_void_a
      0x14000002u,  // 3: b -> 5
      enc_bl(20),   // 4: bl verified_void_b
      0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
      enc_ret(),    // 6: ret
  };
  const uint64_t t_a = kBase + 2u * 4u + 16u * 4u;
  const uint64_t t_b = kBase + 4u * 4u + 20u * 4u;
  struct VoidCtx { uint64_t a, b; } vctx{t_a, t_b};
  auto resolve_void = [](void* user, uint64_t target, uint32_t, CallPrototype* out) -> bool {
    const auto* c = static_cast<const VoidCtx*>(user);
    if (!out || (target != c->a && target != c->b)) return false;
    static hex::abi::TypeDesc p_arg{};
    p_arg.type_name = "void *";
    p_arg.bits = 64u;
    p_arg.bytes = 8u;
    p_arg.has_explicit_bytes = true;
    p_arg.alignment = 8u;
    p_arg.is_pointer = hex::abi::TriBool::TRUE_VAL;
    out->has_args = true;
    out->arg_count = 1u;
    out->args = &p_arg;
    out->has_return = true;
    out->ret = {};
    out->ret.type_name = "void";
    out->ret.is_void = true;
    return true;
  };
  SsaCallProtoLookup lookup{};
  lookup.resolve = resolve_void;
  lookup.user = &vctx;
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = void_phi_words;
    in.word_count = sizeof(void_phi_words) / sizeof(void_phi_words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "void sub_"));
  }
}

static void test_explicit_ret_bank_fp_and_mismatch_guards() {
  // Branch 1: bl _objc_retain (writes GP x0); fmov d0, #1.0; b epilogue
  // Branch 2: fmov d0, #2.0
  // Epilogue: ret
  const uint32_t words[] = {
      0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
      0xB4000080u,  // 1: cbz x0, -> 5
      enc_bl(16),   // 2: bl _objc_retain
      0x1E6E1000u,  // 3: fmov d0, #1.0
      0x14000002u,  // 4: b -> 6
      0x1E601000u,  // 5: fmov d0, #2.0
      0xA8C17BFDu,  // 6: ldp x29, x30, [sp], #16
      enc_ret(),    // 7: ret
  };
  auto resolve_retain_name = [](void*, uint64_t, uint32_t* out_len) -> const char* {
    static const char kSym[] = "_objc_retain";
    if (out_len) *out_len = sizeof(kSym) - 1u;
    return kSym;
  };
  // Positive: explicit "double", "double const", "const double" succeed as double.
  for (const char* decl : {"double", "double const", "const double", "const\tdouble"}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, decl, static_cast<uint32_t>(std::strlen(decl))) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.callee_name = resolve_retain_name;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "double"));
    CHECK(str_contains(res.text, res.text_len, "return "));
  }
  // Negative: explicit "float" / "float const" (width 32 != 64) still rejected by declared_return_bank_mismatch.
  for (const char* decl : {"float", "float const"}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, decl, static_cast<uint32_t>(std::strlen(decl))) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.callee_name = resolve_retain_name;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
  // Negative (F-2): FP compare scratch in a GP-returning function MUST be rejected
  // by declared_return_bank_mismatch when erroneously declared "double":
  //   fmov d0, #1.0; fcmp d0, d1; cset x0, eq; ret
  {
    const uint32_t cmp_gp_words[] = {
        0x1E6E1000u,  // 0: fmov d0, #1.0
        0x1E612000u,  // 1: fcmp d0, d1
        0x9A9F17E0u,  // 2: cset x0, eq
        enc_ret(),    // 3: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "double", 6u) == HEX_OK);
    IrV2Inputs in{};
    in.words = cmp_gp_words;
    in.word_count = sizeof(cmp_gp_words) / sizeof(cmp_gp_words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
  // Negative (F-1): HFA 2-register return (d0, d1) forwarded to RET MUST NOT be
  // silently collapsed to scalar "double" when erroneously declared "double".
  {
    const uint32_t hfa2_words[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 1: bl get_hfa2
        0xA8C17BFDu,  // 2: ldp x29, x30, [sp], #16
        enc_ret(),    // 3: ret
    };
    const uint64_t hfa2_target = kBase + 1u * 4u + 16u * 4u;
    static const hex::abi::MemberDesc kHfa2Members[2] = {
        {"double", 64u, 8u, 0u, 8u, nullptr, 0u, 0u, 0u},
        {"double", 64u, 8u, 8u, 8u, nullptr, 0u, 0u, 0u},
    };
    auto resolve_hfa2 = [](void* user, uint64_t target, uint32_t, CallPrototype* out) -> bool {
      if (target != *static_cast<const uint64_t*>(user)) return false;
      *out = CallPrototype{};
      out->has_args = true;
      out->arg_count = 0u;
      out->has_return = true;
      out->ret.type_name = "struct PairD";
      out->ret.bits = 128u;
      out->ret.bytes = 16u;
      out->ret.alignment = 8u;
      out->ret.is_hfa = TriBool::TRUE_VAL;
      out->ret.is_aggregate = TriBool::TRUE_VAL;
      out->ret.has_layout = true;
      out->ret.has_explicit_bytes = true;
      out->ret.members = kHfa2Members;
      out->ret.member_count = 2u;
      return true;
    };
    const SsaCallProtoLookup hfa2_lookup{resolve_hfa2, const_cast<uint64_t*>(&hfa2_target)};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "double", 6u) == HEX_OK);
    IrV2Inputs in{};
    in.words = hfa2_words;
    in.word_count = sizeof(hfa2_words) / sizeof(hfa2_words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &hfa2_lookup;
    in.callee_name = resolve_tail_target;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);

    // Both HFA pieces are observed by real stores, then reach RET unchanged.
    // The same target as above is reached from instruction 4 (delta 13).
    const uint32_t stored_pair[] = {
        0xa9be7bfdu, 0xf9000bf3u, 0x910003fdu, 0xaa0003f3u,
        enc_bl(13), 0xfd000260u, 0xfd000661u,
        0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
    };
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    in.words = stored_pair;
    in.word_count = sizeof(stored_pair) / sizeof(stored_pair[0]);
    in.user_ctx = nullptr;
    IrV2Result ambiguous{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &ambiguous) == HEX_OK &&
          ambiguous.validate.ok && ambiguous.text != nullptr && ambiguous.text_len > 0u);
    CHECK((ambiguous.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    // An explicit void wrapper is allowed to consume the aggregate.
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    uctx->reset();
    CHECK(uctx->set_func("f", 1u, "void", 4u) == HEX_OK);
    in.user_ctx = uctx.get();
    IrV2Result discarded{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &discarded) == HEX_OK);
    CHECK(discarded.validate.ok && discarded.text != nullptr);
  }
  // An unresolved alias is not evidence for the GP bank. Keep the
  // independently inferred FP result and the user's opaque type spelling.
  {
    const uint32_t pure_fp[] = {0x1E612800u, enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "CGFloat", 7u) == HEX_OK);
    IrV2Inputs in{};
    in.words = pure_fp;
    in.word_count = 2u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "CGFloat"));
    CHECK(str_contains(res.text, res.text_len, "return "));
  }
  // Negative: explicit GP declarations, including ISO C equivalent long spellings,
  // must never turn an architectural FP result into a numeric C conversion.
  // An unresolved alias other than a known Apple FP typedef of the selected
  // width (Float32 over a double result) is no evidence for the FP bank either.
  const char* const gp_return_spellings[] = {"int64_t", "long int", "signed long int",
      "long long int", "signed long long int", "unsigned long int", "unsigned long long int",
      "short int", "long unsigned int", "NSInteger", "MyOpaqueAlias", "Float32"};
  for (const char* spelling : gp_return_spellings) {
    const uint32_t pure_fp[] = {
        0xB4000060u,  // 0: cbz x0, -> 3
        0x1E612800u,  // 1: fadd d0, d0, d1
        0x14000002u,  // 2: b -> 4
        0x1E6E1000u,  // 3: fmov d0, #1.0
        enc_ret(),    // 4: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, spelling, static_cast<uint32_t>(std::strlen(spelling))) == HEX_OK);
    IrV2Inputs in{};
    in.words = pure_fp;
    in.word_count = sizeof(pure_fp) / sizeof(pure_fp[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}

// A GP constant on one exit and a call result on the other. Duplicating the
// LDP+RET epilogue must not change the return-bank verdict: a known double
// callee makes the return ambiguous in both layouts (never an int64_t that
// converts the double), and a known int64_t callee is a GP return in both.
static void test_return_bank_independent_of_epilogue_layout() {
  //   stp x29,x30,[sp,#-16]!; mov x29,sp; cbz x0,call; mov x0,#5; b join
  //   call: bl +0x100; join: ldp x29,x30,[sp],#16; ret
  const uint32_t shared[] = {0xa9bf7bfdu, 0x910003fdu, 0xb4000060u, 0xd28000a0u,
                             0x14000002u, 0x94000040u, 0xa8c17bfdu, 0xd65f03c0u};
  // Same, with the epilogue copied onto each exit.
  const uint32_t split[] = {0xa9bf7bfdu, 0x910003fdu, 0xb4000080u, 0xd28000a0u, 0xa8c17bfdu,
                            0xd65f03c0u, 0x94000040u, 0xa8c17bfdu, 0xd65f03c0u};
  TypeDesc f64{};
  f64.type_name = "double";
  f64.bits = 64u;
  f64.bytes = 8u;
  TypeDesc i64{};
  i64.type_name = "int64_t";
  i64.bits = 64u;
  i64.bytes = 8u;
  i64.is_signed = TriBool::TRUE_VAL;
  auto run = [&](const uint32_t* words, uint32_t count, uint64_t target, const TypeDesc* type) {
    TailProtoCtx ctx{target, type};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_OK);
    if (type == &f64) {
      CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  };
  for (const TypeDesc* type : {&f64, &i64}) {
    run(shared, 8u, kBase + 0x114u, type);
    run(split, 9u, kBase + 0x118u, type);
  }
}

// Undeclared Swift return with X0 untouched: a D0 load addressed from the
// incoming X0 may be one half of a returned tuple and stays unresolved, but a
// getter loading through swift_self (X20) or another base is an FP return.
static void test_swift_fp_return_with_unchanged_x0_is_consistent() {
  // With X0 never written, any undeclared Swift function could in principle
  // also return its incoming X0 as a tuple component. That possibility does
  // not depend on where D0 comes from, so a D0 load addressed from X0 must be
  // classified like a D0 load from X20/X1 or a D0 computed from X0 (SCVTF,
  // FMUL of an X0 load), all of which publish a double result.
  struct Case { uint32_t words[3]; uint32_t count; const char* param; const char* load; };
  const Case cases[] = {
      {{0xfd400a80u, enc_ret()}, 2u, "double* swift_self", "swift_self[2]"},  // ldr d0,[x20,#16]
      {{0xfd400800u, enc_ret()}, 2u, "double* a1", "a1[2]"},                 // ldr d0,[x0,#16]
      {{0x91002009u, 0xfd400920u, enc_ret()}, 3u, "uint64_t a1", "*(double*)((uint8_t*)a1 + 0x18)"},
      {{0xfd400001u, 0x1e610820u, enc_ret()}, 3u, "double* a1", " = *a1;"},     // ldr d1,[x0]; fmul d0,d1,d1
      {{0x9e620000u, enc_ret()}, 2u, "int64_t a1", "(double)a1"},             // scvtf d0,x0
  };
  for (const Case& c : cases) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = c.words;
    in.word_count = c.count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.text && str_contains(res.text, res.text_len, "double "));
    CHECK(str_contains(res.text, res.text_len, "return "));
    CHECK(str_contains(res.text, res.text_len, c.param));
    CHECK(str_contains(res.text, res.text_len, c.load));
  }
  // Writing X0 as well as D0 still leaves the Swift result ambiguous.
  const uint32_t both[] = {0x91002000u, 0xfd400000u, enc_ret()};  // add x0,x0,#8; ldr d0,[x0]
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = both;
  in.word_count = 3u;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK &&
        res.validate.ok && res.text != nullptr && res.text_len > 0u);
  CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  CHECK(str_contains(res.text, res.text_len, "__possible_fp_return("));
  CHECK(str_contains(res.text, res.text_len, "return "));
  out.reset();
  scratch.reset();
  in.output_intent = IrV2OutputIntent::Recompile;
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
  CHECK(!res.validate.ok && res.failed_stage == IRV2_VALIDATE);
}

// PR #10016 review thread 4834589005. Swift returns `(Int, Double)` in X0
// and D0. `func pair(_ n: Int, _ p: UnsafePointer<Double>) -> (Int, Double)
// { (n, p.pointee) }` is `ldr d0, [x1]; ret`: X0 is an argument (X1 is read),
// never read, and returned unchanged, so publishing `double f(a1, a2)` drops
// n. Without a declaration such a pass-through beside a result in the other
// bank is ambiguous; a declaration, a non-Swift ABI, a read X0/D0 or an X0/D0
// that is not an argument keeps the single result.
static void test_swift_passthrough_arg_with_other_bank_result() {
  struct Case {
    uint32_t words[2];
    Arm64AbiVariant abi;
    const char* decl;
    HexStatus want;
    const char* text;
  };
  const uint32_t ldr_d0_x1 = 0xfd400020u;     // ldr d0, [x1]
  const uint32_t scvtf_d0_x1 = 0x9e620020u;   // scvtf d0, x1
  const uint32_t fcvtzs_x0_d1 = 0x9e780020u;  // fcvtzs x0, d1
  const uint32_t fcvtzs_x0_d0 = 0x9e780000u;  // fcvtzs x0, d0
  const uint32_t fadd_d0 = 0x1e612800u;       // fadd d0, d0, d1
  const uint32_t ldr_x0_x1 = 0xf9400020u;     // ldr x0, [x1]
  const Arm64AbiVariant sw = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
  const Case cases[] = {
      {{ldr_d0_x1, enc_ret()}, sw, nullptr, HEX_ERR_UNSUPPORTED, nullptr},
      {{scvtf_d0_x1, enc_ret()}, sw, nullptr, HEX_ERR_UNSUPPORTED, nullptr},
      {{fcvtzs_x0_d1, enc_ret()}, sw, nullptr, HEX_ERR_UNSUPPORTED, nullptr},
      {{ldr_d0_x1, enc_ret()}, sw, "double", HEX_OK, "double "},
      {{fcvtzs_x0_d1, enc_ret()}, sw, "int64_t", HEX_OK, "int64_t "},
      {{ldr_d0_x1, enc_ret()}, Arm64AbiVariant::DARWIN_ARM64, nullptr, HEX_OK, "double "},
      {{fcvtzs_x0_d1, enc_ret()}, Arm64AbiVariant::AAPCS64, nullptr, HEX_OK, "int64_t "},
      {{fcvtzs_x0_d0, enc_ret()}, sw, nullptr, HEX_OK, "int64_t "},
      {{fadd_d0, enc_ret()}, sw, nullptr, HEX_OK, "double "},
      {{ldr_x0_x1, enc_ret()}, sw, nullptr, HEX_OK, "int64_t "},
  };
  for (const Case& c : cases) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    IrV2Inputs in{};
    in.words = c.words;
    in.word_count = 2u;
    in.base_addr = kBase;
    in.abi_variant = c.abi;
    if (c.decl) {
      CHECK(uctx->set_func("f", 1u, c.decl, static_cast<uint32_t>(std::strlen(c.decl))) == HEX_OK);
      in.user_ctx = uctx.get();
    }
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    if (c.want == HEX_OK) {
      CHECK(str_contains(res.text, res.text_len, c.text));
      CHECK(str_contains(res.text, res.text_len, "return "));
    } else {
      CHECK(str_contains(res.text, res.text_len, "unresolved GP/FP return"));
      CHECK(res.validate.ambiguous_return);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result recompile{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &recompile) == c.want);
    if (c.want == HEX_ERR_UNSUPPORTED) {
      CHECK((recompile.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    } else {
      CHECK(recompile.validate.ok);
      CHECK(recompile.text != nullptr && recompile.text_len > 0u);
      CHECK(str_contains(recompile.text, recompile.text_len, c.text));
    }
  }
}

static void test_forwarded_v0_with_hi_piece_returns_this() {
  // C++ `if (p->x) release(p->x); return this;` (corpus idx 225). V0 and V1
  // at RET only forward their entry values or the opaque call's clobbers
  // through a PHI; nothing computes them, as in any function that does not
  // return in V0. That must not make the explicit `mov x0, x19` ambiguous.
  auto run = [&](const uint32_t* words, uint32_t n, HexStatus display_want,
                 HexStatus recompile_want, const char* text) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == display_want);
    if (display_want == HEX_OK) {
      CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      if (recompile_want == HEX_OK) {
        CHECK(str_contains(res.text, res.text_len, "uint64_t* sub_"));
        CHECK(str_contains(res.text, res.text_len, text));
      } else {
        CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      }
    }

  };
  const uint32_t forward[] = {
      0xa9be4ff4u,  // stp x20, x19, [sp, #-32]!
      0xa9017bfdu,  // stp x29, x30, [sp, #16]
      0x910043fdu,  // add x29, sp, #16
      0xaa0003f3u,  // mov x19, x0
      0xf9400400u,  // ldr x0, [x0, #8]
      0xb4000040u,  // cbz x0, +8
      enc_bl(16),   // bl release
      0xaa1303e0u,  // mov x0, x19
      0xa9417bfdu,  // ldp x29, x30, [sp, #16]
      0xa8c24ff4u,  // ldp x20, x19, [sp], #32
      enc_ret(),
  };
  run(forward, sizeof(forward) / sizeof(forward[0]), HEX_OK, HEX_OK, "return a1;");
  // Adversarial: V0 is computed on the arm that skips the call, so the join
  // is PHI(1.0, call clobber). X0 and D0 both look returned: stay unresolved.
  const uint32_t computed[] = {
      0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f3u,
      0x1e6e1000u,  // fmov d0, #1.0
      0xf9400400u, 0xb4000040u, enc_bl(16), 0xaa1303e0u,
      0xa9417bfdu, 0xa8c24ff4u, enc_ret(),
  };
  run(computed, sizeof(computed) / sizeof(computed[0]), HEX_OK, HEX_ERR_UNSUPPORTED, nullptr);
  // Adversarial: `double f(double a, double *p, int c) { if (c) { z = cg();
  // *p = cimag(z); return creal(z); } return a; }`. The stored D1 shows cg
  // returns an FP pair, so its D0 reaching RET is a value, not residue: the
  // function cannot be published as void.
  const uint32_t used_pair[] = {
      0x34000121u,  // cbz w1, -> ret
      0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu,
      0xaa0003f3u,  // mov x19, x0
      enc_bl(16),   // bl cg
      0xfd000261u,  // str d1, [x19]
      0xa9417bfdu, 0xa8c24ff4u, enc_ret(),
  };
  run(used_pair, sizeof(used_pair) / sizeof(used_pair[0]), HEX_ERR_UNSUPPORTED, HEX_ERR_UNSUPPORTED, nullptr);
}

// #10016: both paths return a call to a resolved, ordinary direct target.
// Its first X0 result is tested. A different or anonymous target does not
// carry a shared result contract; keep the anonymous body in Display.
static void test_repeated_direct_call_return_bank() {
  for (bool same : {true, false}) {
    const uint32_t words[] = {
        0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
        0x1e6e1000u,  // fmov d0, #1
        enc_bl(16),
        0xb4000060u,  // cbz x0, done
        0x1e601000u,  // fmov d0, #2
        enc_bl(same ? 13 : 14),
        0xa8c17bfdu,  // done: ldp x29, x30, [sp], #16
        enc_ret(),
    };
    for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                     Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.abi_variant = abi;
      in.output_intent = IrV2OutputIntent::Recompile;
      in.callee_name = resolve_tail_target;
      IrV2Result res{};
      const bool gp = same && abi != Arm64AbiVariant::DARWIN_SWIFT_ARM64;
      const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
      CHECK(st == (gp ? HEX_OK : HEX_ERR_UNSUPPORTED));
      if (gp) {
        CHECK(res.validate.ok && !res.validate.ambiguous_return);
        CHECK(str_contains(res.text, res.text_len, "int64_t sub_"));
        CHECK(str_contains(res.text, res.text_len, "return v"));
      } else {
        CHECK(!res.validate.ok && res.failed_stage == IRV2_VALIDATE);
      }
      in.callee_name = nullptr;
      out.reset();
      scratch.reset();
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok && res.failed_stage == IRV2_VALIDATE);
      if (gp) {
        in.output_intent = IrV2OutputIntent::Display;
        out.reset();
        scratch.reset();
        CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
        CHECK(str_contains(res.text, res.text_len, "/* unresolved GP/FP return */"));
        CHECK(str_contains(res.text, res.text_len, "return v"));
        const char* body = body_text(res.text);
        CHECK(body != nullptr);
        const char* first = std::strstr(body, "sub_100048(");
        CHECK(first && std::strstr(first + 1, "sub_100048("));
      }
    }
  }
}

// Physical target identity is not implementation identity for dispatch.
static void test_selector_dispatch_does_not_share_return_bank() {
  const uint32_t words[] = {
      0xa9bf7bfdu, 0x1e6e1000u, enc_movz_x(1u, 0x100u), enc_bl(17),
      0xb4000080u, 0x1e601000u, enc_movz_x(1u, 0x200u), enc_bl(13),
      0xa8c17bfdu, enc_ret(),
  };
  constexpr uint64_t target = kBase + 80u;
  enum SymbolSource { Callback, Context, Til, Absent };
  const struct { const char* name; SymbolSource source; bool ambiguous; } cases[] = {
      {nullptr, Absent, true},
      {nullptr, Callback, true},
      {"", Callback, true},
      {"sub_100050", Context, true},
      {"_sub_100050", Til, true},
      {"ordinary_target", Callback, false},
      {"ordinary_target", Til, false},
      {"ordinary_target", Context, false},
      {"_objc_msgSend_wrapper", Callback, false},
      {"_objc_msgSend", Callback, true},
      {"_objc_msgSend_noarg", Callback, true},
      {"_objc_msgSendSuper2$length", Til, true},
      {"imp___stubs___objc_msgSendSuper$init", Context, true},
      {"_objc_msgSendSuper2_wrapper", Callback, false},
      {"_objc_msgSendSuper2", Til, true},
      {"_objc_msgSendSuper", Context, true},
      {"imp___stubs___objc_msgSend$foo", Callback, true},
      {"imp___stubs___objc_msgSend$foo", Context, true},
      {"imp___stubs___objc_msgSend$foo", Til, true},
      {"_imp___stubs___objc_msgSendSuper2", Til, true},
      {"imp___stubs___objc_msgSend", Context, true},
      {"imp___stubs___objc_msgSend_wrapper", Callback, false},
  };
  const auto resolver = [](void* ptr, uint64_t addr, uint32_t* len) -> const char* {
    if (addr != target) return nullptr;
    *len = 0u;  // Callback can supply a NUL-terminated name without length.
    return static_cast<const char*>(ptr);
  };
  for (const auto& c : cases) {
    auto ctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    const uint32_t name_len = c.name ? static_cast<uint32_t>(std::strlen(c.name)) : 0u;
    const TilAddrSymbol sym{target, c.name, name_len};
    TilSymbolTable til{};
    til.addr_syms = &sym;
    til.addr_sym_count = 1u;
    if (c.source == Context) CHECK(ctx->add_name(target, c.name, name_len) == HEX_OK);
    for (const auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
      in.output_intent = intent;
      if (c.source == Callback) {
        in.callee_name = resolver;
        in.callee_name_user = const_cast<char*>(c.name);
      } else if (c.source == Context) {
        in.user_ctx = ctx.get();
      } else if (c.source == Til) {
        in.til_syms = &til;
      }
      IrV2Result res{};
      const bool strict = intent == IrV2OutputIntent::Recompile;
      const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
      CHECK(st == (strict && c.ambiguous ? HEX_ERR_UNSUPPORTED : HEX_OK));
      if (strict && c.ambiguous) {
        CHECK(res.failed_stage == IRV2_VALIDATE);
      } else {
        CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      }
      if (!strict && c.ambiguous) {
        CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
        if (c.name && std::strcmp(c.name, "imp___stubs___objc_msgSend$foo") == 0) {
          CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
          CHECK(str_contains(res.text, res.text_len, "[a1 foo]"));
          CHECK(!str_contains(res.text, res.text_len, " = ?;"));
        }
        CHECK(str_contains(res.text, res.text_len, "/* unresolved GP/FP return */"));
        bool first = false, second = false;
        for (uint32_t i = 0u; i < res.linemap_count; ++i) {
          first |= res.linemap[i].addr == kBase + 3u * 4u;
          second |= res.linemap[i].addr == kBase + 7u * 4u;
        }
        CHECK(first && second);
      }
    }
  }
  // A missing symbol must not invalidate a local X0 read at each site,
  // or a declared result on an otherwise ambiguous call.
  const uint32_t local_read[] = {
      0xa9bf7bfdu, 0x1e6e1000u, enc_movz_x(1u, 0x100u), enc_bl(17),
      0xb40000a0u, 0x1e601000u, enc_movz_x(1u, 0x200u), enc_bl(13),
      0xf9000260u,  // str x0, [x19]
      0xa8c17bfdu, enc_ret(),
  };
  TypeDesc gp{};
  gp.type_name = "uint64_t";
  gp.bits = 64u;
  gp.bytes = 8u;
  gp.is_signed = TriBool::FALSE_VAL;
  TailProtoCtx result{target, &gp};
  const SsaCallProtoLookup lookup{resolve_tail_proto, &result};
  for (bool declared : {false, true}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = declared ? words : local_read;
    in.word_count = declared ? sizeof(words) / sizeof(words[0]) : sizeof(local_read) / sizeof(local_read[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    if (declared) in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && !res.validate.ambiguous_return);
    CHECK(str_contains(res.text, res.text_len, "return v"));
  }
}

static void test_direct_gp_use_resolves_opaque_join() {
  // r = g(); if (r) { *(int*)(q + 8) = (int)h(r); } return r;  (corpus idx 1561)
  // The cbz reads g's X0, so g returns in the GP bank and its untouched D0 is
  // residue. h's double result reaching RET on the other arm does not make
  // g's arm a possible FP return. When g's X0 is only forwarded (to RET and
  // as a possible argument of the unprototyped h) the join stays open; using
  // it as an address, even through a copy, is a read (corpus idx 1947).
  auto run = [&](uint32_t cbz, uint32_t store, HexStatus want) {
    const uint32_t words[] = {
        0xa9be7bfdu,  // stp x29, x30, [sp, #-32]!
        0xa9014ff4u,  // stp x20, x19, [sp, #16]
        enc_bl(64),   // bl g
        cbz,          // cbz w0|w1, +24
        0xaa0003f3u,  // mov x19, x0
        enc_bl(64),   // bl h
        0x1e780008u,  // fcvtzs w8, d0
        store,        // str w8, [x19|x20, #8]
        0xaa1303e0u,  // mov x0, x19
        0xa9414ff4u,  // ldp x20, x19, [sp, #16]
        0xa8c27bfdu,  // ldp x29, x30, [sp], #32
        enc_ret(),
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.abi_variant = variant;
      IrV2Result res{};
      // Swift may return X0 and D0 together, so the join stays open there.
      const HexStatus expect_rec =
          variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64 ? HEX_ERR_UNSUPPORTED : want;
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      if (expect_rec == HEX_OK) {
        const bool address_use = store == 0xb9000a68u;
        CHECK(str_contains(res.text, res.text_len, address_use ? "uint32_t* sub_" : "int64_t sub_"));
        CHECK(str_contains(res.text, res.text_len, address_use ? "return (uint32_t*)v5;" : "return v5;"));
      } else {
        CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      }
    }
  };
  run(0x340000c0u, 0xb9000a88u, HEX_OK);               // cbz w0: branch reads g's X0
  run(0x340000c1u, 0xb9000a68u, HEX_OK);               // str [x19]: address via copy
  run(0x340000c1u, 0xb9000a88u, HEX_ERR_UNSUPPORTED);  // only forwarded
}

static void test_t1_resolves_gp_join_with_compare_only_d0() {
  // PR #10016 review round 3 F4:
  //   long D1(long c, double *pd) { if (*pd > 0.5) return c; return c * gl(1); }
  // (clang-18 -O2). One arm returns the untouched X0 parameter with D0 = the
  // fcmp constant 0.5; the other returns `mul x0, x8, x19` of gl's X0 with D0
  // = gl's clobber. The mul reads gl's X0, so gl returns in the GP bank, its
  // D0 is residue and an FP return of D1 is impossible (Theorem T1): the
  // result is `long`. The unmodified code refused it (ret_abi_ambiguous).
  auto run = [&](uint32_t cmp, uint32_t result, Arm64AbiVariant variant, HexStatus want) {
    const uint32_t words[] = {
        0x1e6c1000u,  // fmov d0, #0.5
        0xfd400021u,  // ldr d1, [x1]
        cmp,          // fcmp d1, d0 | fcmp d1, #0.0
        0x5400018cu,  // b.gt -> ret
        0xa9be7bfdu,  // stp x29, x30, [sp, #-32]!
        0xf9000bf3u,  // str x19, [sp, #16]
        0x910003fdu,  // mov x29, sp
        0xaa0003f3u,  // mov x19, x0
        0x52800020u,  // mov w0, #1
        enc_bl(64),   // bl gl
        0xaa0003e8u,  // mov x8, x0
        0xaa1303e0u,  // mov x0, x19
        result,       // mul x0, x8, x19 | mov x0, x8
        0xf9400bf3u,  // ldr x19, [sp, #16]
        0xa8c27bfdu,  // ldp x29, x30, [sp], #32
        enc_ret(),
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = variant;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    if (want == HEX_OK) {
      CHECK(str_contains(res.text, res.text_len, "int64_t f") ||
            str_contains(res.text, res.text_len, "int64_t sub_"));
      CHECK(str_contains(res.text, res.text_len, " * a1"));
      CHECK(!str_contains(res.text, res.text_len, "double sub_") &&
            !str_contains(res.text, res.text_len, "double f"));
    } else {
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  };
  const uint32_t kFcmpD0 = 0x1e602020u, kFcmpZero = 0x1e602028u;
  const uint32_t kMul = 0x9b137d00u, kMovX0X8 = 0xaa0803e0u;
  run(kFcmpD0, kMul, Arm64AbiVariant::AAPCS64, HEX_OK);
  run(kFcmpD0, kMul, Arm64AbiVariant::DARWIN_ARM64, HEX_OK);
  // Swift may return X0 and D0 together: T1 does not apply.
  run(kFcmpD0, kMul, Arm64AbiVariant::DARWIN_SWIFT_ARM64, HEX_ERR_UNSUPPORTED);
  // D0 = 0.5 with no use but the RET was computed only for the return:
  // competing FP evidence, still unresolved.
  run(kFcmpZero, kMul, Arm64AbiVariant::AAPCS64, HEX_ERR_UNSUPPORTED);
  // gl's X0 only forwarded to the RET is no read: no T1, still unresolved.
  run(kFcmpD0, kMovX0X8, Arm64AbiVariant::AAPCS64, HEX_ERR_UNSUPPORTED);
}

// Decompile `words` with one callee prototype (`callee_type`, nullptr for
// none) at `target`; on success require the function's return type to be
// `ret_type`.
static void run_one_proto_case(const uint32_t* words, uint32_t count, uint64_t target,
                               const TypeDesc* callee_type, HexStatus want,
                               const char* ret_type) {
  TailProtoCtx ctx{target, callee_type};
  const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
  CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
  if (want == HEX_OK) {
    char sig[64];
    std::snprintf(sig, sizeof(sig), "%s sub_", ret_type);
    CHECK(str_contains(res.text, res.text_len, sig));
  } else {
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  }
}

static TypeDesc proto_type(const char* name) {
  TypeDesc t{};
  t.type_name = name;
  if (name[0] == 'v') {
    t.is_void = true;
  } else {
    t.bits = 64u;
    t.bytes = 8u;
    if (name[0] == 'i') t.is_signed = TriBool::TRUE_VAL;
  }
  return t;
}

static void test_result_only_fp_def_competes_with_x0() {
  // PR #10016 review round 3 F1: `double A1(double a){ g(); return a*2.0; }`
  // reduced to `bl g; fmov d0, #3.0; ret`. D0 is defined for nothing but the
  // return, so it is a result as much as g's X0. The unmodified code returned
  // g's X0 as int64_t and dropped the FP result.
  const TypeDesc v = proto_type("void"), i64 = proto_type("int64_t");
  const uint64_t g = kBase + 8u + 64u;
  const uint32_t words[] = {
      0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
      0x910003fdu,  // mov x29, sp
      enc_bl(16),   // bl g
      0x1e611000u,  // fmov d0, #3.0
      0xa8c17bfdu,  // ldp x29, x30, [sp], #16
      enc_ret(),
  };
  run_one_proto_case(words, 6u, g, nullptr, HEX_ERR_UNSUPPORTED, nullptr);
  run_one_proto_case(words, 6u, g, &i64, HEX_ERR_UNSUPPORTED, nullptr);
  // g declared void: X0 is dead, D0 is the result.
  run_one_proto_case(words, 6u, g, &v, HEX_OK, "double");
  // Control: D0 left in d1 instead; g's declared int64_t X0 is the result.
  uint32_t ctl[6];
  for (uint32_t k = 0u; k < 6u; ++k) ctl[k] = words[k];
  ctl[3] = 0x1e611001u;  // fmov d1, #3.0
  run_one_proto_case(ctl, 6u, g, &i64, HEX_OK, "int64_t");
}

static void run_return_bank_case(const uint32_t* words, uint32_t count, bool ambiguous,
                                 const char* signature) {
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
  CHECK(res.text != nullptr && res.text_len > 0u);
  CHECK(((res.loss_flags & HEX_DECOMP_LOSS_AMBIGUOUS_RETURN) != 0u) == ambiguous);
  if (signature) CHECK(str_contains(res.text, res.text_len, signature));
}

static void test_consumed_x0_does_not_hide_fp_result() {
  // REG-FP-RELOAD-RETURN: GCC 13.3 output. Each function returns a double
  // loaded from memory, and leaves an already stored or dereferenced value in
  // X0. All three were published as complete functions returning X0.
  // double f(const V* a, unsigned* w) { w[0] = w[0] * 3u + 1u; return a->y; }
  const uint32_t scratch_after_load[] = {
      0xfd400400u,  // ldr d0, [x0, #8]
      0xb9400020u,  // ldr w0, [x1]
      0x0b000400u,  // add w0, w0, w0, lsl #1
      0x11000400u,  // add w0, w0, #0x1
      0xb9000020u,  // str w0, [x1]
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(scratch_after_load, 6u, true, nullptr);
  // The same leftover reaches RET through a join:
  // if ((unsigned)x > w[0]) q[0] = (x ^ q[1]) | (255u - x); return d[1];
  const uint32_t joined[] = {
      0xb9400000u,  // ldr w0, [x0]
      0x6b03001fu,  // cmp w0, w3
      0x540000e2u,  // b.cs 83c
      0xf9400420u,  // ldr x0, [x1, #8]
      0xca000060u,  // eor x0, x3, x0
      0xd2801fe4u,  // mov x4, #0xff
      0xcb030083u,  // sub x3, x4, x3
      0xaa030000u,  // orr x0, x0, x3
      0xf9000020u,  // str x0, [x1]
      0xfd400440u,  // ldr d0, [x2, #8]
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(joined, 11u, true, nullptr);
  // -O0: X0 holds the address that the last load used.
  // double f(const V* a, const V* b) { double d = a->x * b->x + ...; return d; }
  const uint32_t unoptimized[] = {
      0xd10083ffu,  // sub sp, sp, #0x20
      0xf90007e0u,  // str x0, [sp, #8]
      0xf90003e1u,  // str x1, [sp]
      0xf94007e0u,  // ldr x0, [sp, #8]
      0xfd400001u,  // ldr d1, [x0]
      0xf94003e0u,  // ldr x0, [sp]
      0xfd400000u,  // ldr d0, [x0]
      0x1e600820u,  // fmul d0, d1, d0
      0xfd000fe0u,  // str d0, [sp, #24]
      0xf94007e0u,  // ldr x0, [sp, #8]
      0xfd400401u,  // ldr d1, [x0, #8]
      0xf94003e0u,  // ldr x0, [sp]
      0xfd400400u,  // ldr d0, [x0, #8]
      0x1e600820u,  // fmul d0, d1, d0
      0xfd400fe1u,  // ldr d1, [sp, #24]
      0x1e602820u,  // fadd d0, d1, d0
      0xfd000fe0u,  // str d0, [sp, #24]
      0xf94007e0u,  // ldr x0, [sp, #8]
      0xfd400801u,  // ldr d1, [x0, #16]
      0xf94003e0u,  // ldr x0, [sp]
      0xfd400800u,  // ldr d0, [x0, #16]
      0x1e600820u,  // fmul d0, d1, d0
      0xfd400fe1u,  // ldr d1, [sp, #24]
      0x1e602820u,  // fadd d0, d1, d0
      0xfd000fe0u,  // str d0, [sp, #24]
      0xfd400fe0u,  // ldr d0, [sp, #24]
      0x910083ffu,  // add sp, sp, #0x20
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(unoptimized, 28u, true, nullptr);
  // REG-FP-DUAL-USE: GCC 14 -O2/-O3 w2e. D0 is read by FSUB but also
  // returns p->f. X0 holds the stored q[1], not the function's result.
  uint32_t both_used[] = {
      0xa9401023u, 0xfd40045fu, 0xfd400c00u, 0xf9400002u, // ldp; ldr d31; ldr d0; ldr x2
      0x1e603bffu, 0xd1000c63u, 0x92400842u, 0xfd00101fu, // fsub; sub; and; str d31
      0x9b040c40u, 0xf9000420u, 0xd65f03c0u,              // madd x0; str x0; ret
  };
  run_return_bank_case(both_used, 11u, true, "__possible_fp_return");
  // PR #10300: FMAX, FMIN, FMAXNM and FMINNM d31, d31, d0 consume
  // the same return candidate as FSUB. Keep the stored GP result too.
  const uint32_t extrema[] = {0x1e604bffu, 0x1e605bffu, 0x1e606bffu, 0x1e607bffu};
  for (uint32_t op : extrema) {
    both_used[4] = op;
    run_return_bank_case(both_used, 11u, true, "__possible_fp_return");
  }
  // A plain D0 memory copy is not arithmetic evidence for a floating result.
  const uint32_t copy_and_count[] = {
      0xfd400020u, 0xfd000420u, 0x91000400u, 0xf9000040u, 0xd65f03c0u,
  };
  run_return_bank_case(copy_and_count, 5u, false, "int64_t sub_");
  // Controls. D0 is stored as well, and X0 is read only by RET: GP result.
  const uint32_t gp_result[] = {
      0xf9400402u,  // ldr x2, [x0, #8]
      0xfd400020u,  // ldr d0, [x1]
      0xfd000420u,  // str d0, [x1, #8]
      0xaa0203e0u,  // mov x0, x2
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(gp_result, 5u, false, "int64_t sub_");
  // X0 is the untouched argument: D0 stays the only result.
  const uint32_t fp_result[] = {
      0xfd400400u,  // ldr d0, [x0, #8]
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(fp_result, 2u, false, "double sub_");
}

static void test_moved_argument_is_not_hidden_by_fp_leftover() {
  // PR #10300, corpus 1050 reduced: X1 survives a conditional call in X19.
  // No instruction defines a scalar FP result on either path.
  const uint32_t conditional_call[] = {
      0xaa0103f3u, 0xb4000060u, 0xaa1303e1u, 0x94000100u, // mov; cbz; mov; bl
      0xaa1303e0u, 0xd65f03c0u,                         // mov x0,x19; ret
  };
  run_return_bank_case(conditional_call, 6u, false, "int64_t sub_");
  // REG-FP-LEFTOVER-MOVED-X0: GCC 13.3 -O1 output of
  // unsigned long f(S* p, double* d, unsigned long x) {
  //   d[0] = d[0] * p->f; p->c = p->b * p->c + (d[1] >= 3.0); return x; }
  // It was published as `double`, returning the constant 3.0.
  const uint32_t moved[] = {
      0xaa0003e3u,  // mov x3, x0
      0xaa0203e0u,  // mov x0, x2
      0xfd400020u,  // ldr d0, [x1]
      0xfd400c61u,  // ldr d1, [x3, #24]
      0x1e610800u,  // fmul d0, d0, d1
      0xfd000020u,  // str d0, [x1]
      0xb9400864u,  // ldr w4, [x3, #8]
      0xb9400c62u,  // ldr w2, [x3, #12]
      0xfd400421u,  // ldr d1, [x1, #8]
      0x1e611000u,  // fmov d0, #3.000000000000000000e+00
      0x1e602030u,  // fcmpe d1, d0
      0x1a9fb7e1u,  // cset w1, ge
      0x1b020481u,  // madd w1, w4, w2, w1
      0xb9000c61u,  // str w1, [x3, #12]
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(moved, 15u, false, "int64_t sub_");
  // The argument moved into X0 and a D0 that only RET reads: neither is proven.
  const uint32_t both[] = {
      0xaa0203e0u,  // mov x0, x2
      0xfd400020u,  // ldr d0, [x1]
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(both, 3u, true, nullptr);
  // A leftover address, not a result (GCC 13.3 -O2):
  // double f(V* p, V* q, double a, double lim) { double s = a * 2;
  //   do { s += p->y; p = q; } while (s < lim); return s; }
  // D0 is compared as well, so neither is proven. X1 was once published.
  const uint32_t loop_compared[] = {
      0x1e602800u,  // fadd d0, d0, d0
      0xd503201fu,  // nop
      0xfd400402u,  // ldr d2, [x0, #8]
      0xaa0103e0u,  // mov x0, x1
      0x1e622800u,  // fadd d0, d0, d2
      0x1e612010u,  // fcmpe d0, d1
      0x54ffff84u,  // b.mi 8
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(loop_compared, 8u, true, nullptr);
  // The same loop on a counter: only RET reads D0, which stays the result.
  const uint32_t loop_sum[] = {
      0x2f00e400u,  // movi d0, #0x0
      0xd503201fu,  // nop
      0xfd400401u,  // ldr d1, [x0, #8]
      0x71000442u,  // subs w2, w2, #0x1
      0xaa0103e0u,  // mov x0, x1
      0x1e612800u,  // fadd d0, d0, d1
      0x54ffff81u,  // b.ne 28
      0xd65f03c0u,  // ret
  };
  run_return_bank_case(loop_sum, 8u, false, "double sub_");
}

static void test_void_call_x0_join_is_unwritten() {
  // PR #10016 review round 3 F2: `double B1(double a,int c){ if (c) g();
  // return a*2.0; }` (clang-18 -O2) with g declared void. X0 at the RET joins
  // the entry X0 with g's dead X0; no arm writes a result there. The
  // unmodified code published `int64_t` returning g's void result.
  const TypeDesc v = proto_type("void"), i64 = proto_type("int64_t");
  const uint64_t g = kBase + 20u + 64u;
  const uint32_t words[] = {
      0xfc1e0fe8u,  // str d8, [sp, #-32]!
      0xa9017bfdu,  // stp x29, x30, [sp, #16]
      0x910043fdu,  // add x29, sp, #16
      0x1e604008u,  // fmov d8, d0
      0x34000040u,  // cbz w0, +8
      enc_bl(16),   // bl g
      0x1e682900u,  // fadd d0, d8, d8
      0xa9417bfdu,  // ldp x29, x30, [sp, #16]
      0xfc4207e8u,  // ldr d8, [sp], #32
      enc_ret(),
  };
  run_one_proto_case(words, 10u, g, &v, HEX_OK, "double");
  // Without a void declaration g's X0 may be the result: unresolved.
  run_one_proto_case(words, 10u, g, nullptr, HEX_ERR_UNSUPPORTED, nullptr);
  run_one_proto_case(words, 10u, g, &i64, HEX_ERR_UNSUPPORTED, nullptr);
}

static void test_gp_tailcall_exit_blocks_fp_return() {
  // PR #10016 review round 3 F3: `int E1(long c,double*pd){ if (*pd>0.5)
  // return c; return gi(c); }` (clang-18 -O2). X0 is never written and D0
  // holds the fcmp constant, but the tail call returns gi's result: with gi
  // declared int64_t the function returns in X0. The unmodified code
  // published `double E1`.
  const TypeDesc i64 = proto_type("int64_t"), f64 = proto_type("double");
  const uint64_t gi = kBase + 20u + 64u;
  const uint32_t words[] = {
      0x1e6c1000u,  // fmov d0, #0.5
      0xfd400021u,  // ldr d1, [x1]
      0x1e602020u,  // fcmp d1, d0
      0x5400004du,  // b.le +8
      enc_ret(),
      0x14000010u,  // b gi
  };
  run_one_proto_case(words, 6u, gi, &i64, HEX_ERR_UNSUPPORTED, nullptr);
  // Control: gi declared double agrees with the FP return.
  run_one_proto_case(words, 6u, gi, &f64, HEX_OK, "double");
}

struct TwoProtoCtx {
  uint64_t a, b;
  const TypeDesc* ta;
  const TypeDesc* tb;
};

static bool resolve_two_protos(void* user, uint64_t target, uint32_t, CallPrototype* out) {
  const TwoProtoCtx& ctx = *static_cast<const TwoProtoCtx*>(user);
  const TypeDesc* t = target == ctx.a ? ctx.ta : (target == ctx.b ? ctx.tb : nullptr);
  if (!t) return false;
  *out = CallPrototype{};
  out->has_args = true;
  out->has_return = true;
  out->fixed_param_count = -1;
  out->ret = *t;
  return true;
}

static void test_joined_fp_forward_and_int_call_cvt() {
  // PR #10016 review thread 4834589168: `if (c) return get_double();
  // return (double)get_int64();` with a shared epilogue joins X0 =
  // {get_double's clobber, get_int64's result} and D0 = {get_double's
  // result, scvtf}. get_int64's X0 feeds only the scvtf, as on a split RET
  // (which was accepted), but the call also defines the memory token, whose
  // PHI made it look multiply used, and the X0 PHI was not passed as the
  // arm's carrier. The unmodified code refused the function. Generated C
  // matches the original under qemu-aarch64 for 41 input/result pairs.
  const TypeDesc i64 = proto_type("int64_t"), f64 = proto_type("double");
  const uint64_t get_double = kBase + 12u + 64u, get_int64 = kBase + 20u + 128u;
  uint32_t words[] = {
      0xa9bf7bfdu,  // 0: stp x29, x30, [sp, #-16]!
      0x910003fdu,  // 1: mov x29, sp
      0xb4000060u,  // 2: cbz x0, -> 5
      enc_bl(16),   // 3: bl get_double
      0x14000003u,  // 4: b -> 7
      enc_bl(32),   // 5: bl get_int64
      0x9e620000u,  // 6: scvtf d0, x0
      0xa8c17bfdu,  // 7: ldp x29, x30, [sp], #16
      enc_ret(),    // 8: ret
  };
  auto run = [&](const TypeDesc* ta, const TypeDesc* tb, HexStatus want) {
    TwoProtoCtx ctx{get_double, get_int64, ta, tb};
    const SsaCallProtoLookup lookup{resolve_two_protos, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 9u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    if (want == HEX_OK) {
      CHECK(str_contains(res.text, res.text_len, "double sub_"));
      CHECK(str_contains(res.text, res.text_len, "(double)"));
    } else {
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  };
  run(&f64, &i64, HEX_OK);
  // A real GP result on the other arm (`mov x0, #5`) still conflicts with
  // the forwarded double.
  words[5] = 0xd28000a0u;  // mov x0, #5
  words[6] = 0xd503201fu;  // nop
  run(&f64, &i64, HEX_ERR_UNSUPPORTED);
}

static void test_loop_carried_fp_is_not_hfa_piece() {
  // PR #10016 review thread 4835574432. The last D1 update of a loop is
  // consumed by the next iteration's store through the loop PHI, so it is
  // not an HFA piece computed only for the return. The unmodified code
  // ignored PHI uses and refused the scalar double return.
  const uint32_t loop[] = {
      0xb40000a1u,  // cbz x1, 2f
      0xfd000001u,  // 1: str d1, [x0]
      0x1e602821u,  // fadd d1, d1, d0
      0xf1000421u,  // subs x1, x1, #1
      0x54ffffa1u,  // b.ne 1b
      0x1e602800u,  // 2: fadd d0, d0, d0
      enc_ret(),
  };
  // Control: D1 updated only for the return (`fadd d1,d1,d0` with no use)
  // keeps the possible two-element HFA ambiguous.
  const uint32_t unused[] = {
      0xb4000041u,  // cbz x1, 2f
      0x1e602821u,  // fadd d1, d1, d0
      0x1e602800u,  // 2: fadd d0, d0, d0
      enc_ret(),
  };
  for (int k = 0; k < 2; ++k) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = k == 0 ? loop : unused;
    in.word_count = k == 0 ? 7u : 4u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (k == 0) {
      CHECK(st == HEX_OK);
      CHECK(res.validate.ok && res.text != nullptr);
      CHECK(str_contains(res.text, res.text_len, "double sub_"));
      CHECK(str_contains(res.text, res.text_len, "return fa1 + fa1;"));
    } else {
      CHECK(st == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  }
}

static void test_branch_to_entry_is_refused() {
  // Stable ID PR10016-ENTRY-LOOP. Entry definitions live in block 0 with no
  // PHI for a back edge into it: `1: add x1,x1,#1; cmp x1,#4; b.ne 1b;
  // mov x0,x1; ret` returns 4 but was published as
  // `do { v1 = a2 + 1; } while (v1 != 4); return v1;`, which never ends for
  // a2 != 3. The same loop behind a guard keeps its PHI and is decompiled.
  const uint32_t entry_loop[] = {0x91000421u, 0xf100103fu, 0x54ffffc1u, 0xaa0103e0u, enc_ret()};
  const uint32_t guarded[] = {0xd503201fu, 0x91000421u, 0xf100103fu, 0x54ffffc1u,
                              0xaa0103e0u, enc_ret()};  // nop; then the same loop
  for (int k = 0; k < 2; ++k) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = k == 0 ? entry_loop : guarded;
    in.word_count = k == 0 ? 5u : 6u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (k == 0) {
      CHECK(st == HEX_ERR_UNSUPPORTED);
      CHECK(res.failed_stage == IRV2_SSA);
    } else {
      CHECK(st == HEX_OK);
      CHECK(res.text && !str_contains(res.text, res.text_len, "v1 = a2 + 1;\n    } while"));
    }
  }
}

static bool resolve_args_only(void*, uint64_t target, uint32_t, CallPrototype* out) {
  if (target == 0u) return false;
  *out = CallPrototype{};
  out->has_args = true;
  out->arg_count = 0u;
  out->fixed_param_count = -1;
  out->has_return = false;  // arguments known, return not declared
  return true;
}

static bool resolve_void_declared(void*, uint64_t target, uint32_t, CallPrototype* out) {
  if (target == 0u) return false;
  *out = CallPrototype{};
  out->has_args = true;
  out->arg_count = 0u;
  out->fixed_param_count = -1;
  out->has_return = true;
  out->ret.type_name = "void";
  out->ret.is_void = true;
  return true;
}

static void test_undeclared_return_is_not_void() {
  // PR #10016 review thread 4838360586: a resolver may know a callee's
  // arguments without declaring its return (has_return == false). The ABI
  // classifier then defaults the return kind to VOID, which proves nothing:
  // `x = c ? (*p = a()) : (p[1] = b()); return x;` stores each call's X0
  // and joins both at the RET, which must keep it. The unmodified code
  // treated both as proven void and published `void sub_100000(...)` with
  // both stores but no return.
  const uint32_t words[] = {
      0xa9be7bfdu,  // 0: stp x29, x30, [sp, #-32]!
      0xf9000bf3u,  // 1: str x19, [sp, #16]
      0x910003fdu,  // 2: mov x29, sp
      0xaa0103f3u,  // 3: mov x19, x1
      0xb4000082u,  // 4: cbz x2, -> 8
      enc_bl(16),   // 5: bl a
      0xf9000260u,  // 6: str x0, [x19]
      0x14000003u,  // 7: b -> 10
      enc_bl(16),   // 8: bl b
      0xf9000660u,  // 9: str x0, [x19, #8]
      0xf9400bf3u,  // 10: ldr x19, [sp, #16]
      0xa8c27bfdu,  // 11: ldp x29, x30, [sp], #32
      enc_ret(),    // 12
  };
  const SsaCallProtoLookup lookup{resolve_args_only, nullptr};
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
  // Either the join stays a returned GP value or the bank stays unresolved;
  // a void function would silently drop the callee's result.
  if (st == HEX_OK) {
    CHECK(res.text != nullptr);
    CHECK(!str_contains(res.text, res.text_len, "void sub_"));
    CHECK(str_contains(res.text, res.text_len, "return "));
  } else {
    CHECK(st == HEX_ERR_UNSUPPORTED);
  }
  // Control: callees declared void are still proven void.
  const SsaCallProtoLookup void_lookup{resolve_void_declared, nullptr};
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  in.protos = &void_lookup;
  IrV2Result vres{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &vres) == HEX_OK);
  CHECK(vres.text != nullptr && str_contains(vres.text, vres.text_len, "void sub_"));
}

struct TwoTargetCtx {
  uint64_t t0, t1;
  const TypeDesc* ty0;
  const TypeDesc* ty1;
};

static bool resolve_two_targets(void* user, uint64_t target, uint32_t, CallPrototype* out) {
  const TwoTargetCtx& c = *static_cast<const TwoTargetCtx*>(user);
  const TypeDesc* ty = target == c.t0 ? c.ty0 : target == c.t1 ? c.ty1 : nullptr;
  if (!ty) return false;
  *out = CallPrototype{};
  out->has_args = true;
  out->arg_count = 0u;
  out->fixed_param_count = -1;
  out->has_return = true;
  out->ret = *ty;
  return true;
}

static void test_joined_forwarded_fp_survives_store() {
  // PR #10016 review thread 4838360660:
  //   double f(long c, double *p) { double d; if (c) { d = gd(); *p = d; }
  //                                 else d = gd2(); return d; }
  // with gd, gd2 declared double. Both D0 arms are proven call results
  // joined in a shared epilogue; the store veto published `void`. A lone
  // call/clobber pair was already kept, and returning a defined D0 is also
  // faithful for a void function, whose callers ignore it.
  const uint32_t words[] = {
      0xa9be7bfdu,  // 0: stp x29, x30, [sp, #-32]!
      0xf9000bf3u,  // 1: str x19, [sp, #16]
      0x910003fdu,  // 2: mov x29, sp
      0xaa0103f3u,  // 3: mov x19, x1
      0xb4000080u,  // 4: cbz x0, -> 8
      enc_bl(16),   // 5: bl gd
      0xfd000260u,  // 6: str d0, [x19]
      0x14000002u,  // 7: b -> 9
      enc_bl(16),   // 8: bl gd2
      0xf9400bf3u,  // 9: ldr x19, [sp, #16]
      0xa8c27bfdu,  // 10: ldp x29, x30, [sp], #32
      enc_ret(),    // 11
  };
  const TypeDesc f64 = proto_type("double");
  TypeDesc f32 = proto_type("float");
  f32.bits = 32u;
  f32.bytes = 4u;
  auto run = [&](const TypeDesc* second, HexStatus want, const char* ret_type) {
    TwoTargetCtx ctx{kBase + 20u + 64u, kBase + 32u + 64u, &f64, second};
    const SsaCallProtoLookup lookup{resolve_two_targets, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    if (want == HEX_OK) {
      char sig[64];
      std::snprintf(sig, sizeof(sig), "%s sub_", ret_type);
      CHECK(str_contains(res.text, res.text_len, sig));
    } else {
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  };
  run(&f64, HEX_OK, "double");
  // A mixed-width forwarded FP result cannot be represented by one scalar
  // C return type; absence of a GP result is not evidence of void.
  run(&f32, HEX_ERR_UNSUPPORTED, nullptr);
}

// Review 4838360673: distinct RETs, rather than a shared PHI epilogue.
static void test_split_forwarded_fp_return_widths() {
  const uint32_t words[] = {
      0xa9bf7bfdu, 0x910003fdu,
      0xb4000080u,  // cbz x0, -> 6
      enc_bl(16), 0xa8c17bfdu, enc_ret(),
      enc_bl(16), 0xa8c17bfdu, enc_ret(),
  };
  const TypeDesc f64 = proto_type("double");
  TypeDesc f32 = proto_type("float");
  f32.bits = 32u;
  f32.bytes = 4u;
  for (unsigned mode = 0; mode < 3; ++mode) {
    TwoTargetCtx ctx{kBase + 12u + 64u, kBase + 24u + 64u,
                     mode == 1 ? &f32 : &f64, mode == 2 ? &f32 : &f64};
    const SsaCallProtoLookup lookup{resolve_two_targets, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    if (!mode) {
      CHECK(str_contains(res.text, res.text_len, "double sub_"));
    } else {
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  }
  // Review 4838360673 residual edge case: one RET computes a local float
  // (fmov s0, #1.0; ret) while the other RET forwards a known double call
  // (bl fd; ret). Must set HEX_DECOMP_LOSS_UNSUPPORTED_INSN rather than
  // silently wiping to lossless void.
  {
    const uint32_t mixed_local[] = {
        0xa9bf7bfdu, 0x910003fdu,
        0xb4000080u,  // cbz x0, -> 6
        0x1e2e1000u,  // fmov s0, #1.0f
        0xa8c17bfdu, enc_ret(),
        enc_bl(16),   // bl fd (double)
        0xa8c17bfdu, enc_ret(),
    };
    TwoTargetCtx ctx{kBase + 24u + 64u, 0ULL, &f64, nullptr};
    const SsaCallProtoLookup lookup{resolve_two_targets, &ctx};
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = mixed_local;
    in.word_count = sizeof(mixed_local) / sizeof(mixed_local[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK &&
          res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  }
}

static void test_phi_read_skipped_by_correlated_branch_is_not_direct() {
  // x0 = c ? g(&buf) : h(&buf); then on `c` again either store x0 and return
  // 0.5 in D0, or forward x0/D0. The store reads the X0 PHI, but only after
  // g ran, so h's X0 is never read and h's arm stays an opaque X0+D0
  // forward next to an FP definition: unresolved. A read placed in the join
  // block itself runs after either call, which makes both GP results.
  auto run = [&](bool read_in_join, HexStatus want) {
    const uint32_t words[] = {
        0xa9bc7bfdu,  // 0: stp x29, x30, [sp, #-64]!
        0x910003fdu,  // 1: mov x29, sp
        0xa90153f3u,  // 2: stp x19, x20, [sp, #16]
        0x2a0003f3u,  // 3: mov w19, w0
        0xaa0103f4u,  // 4: mov x20, x1
        0x34000093u,  // 5: cbz w19, -> 9
        0x9100a3e0u,  // 6: add x0, sp, #40
        enc_bl(64),   // 7: bl g
        0x14000003u,  // 8: b -> 11
        0x9100a3e0u,  // 9: add x0, sp, #40
        enc_bl(80),   // 10: bl h
        read_in_join ? 0xf9000680u : 0xd503201fu,  // 11: str x0, [x20, #8] | nop
        0x340000d3u,  // 12: cbz w19, -> 18
        read_in_join ? 0xd503201fu : 0xf9000280u,  // 13: nop | str x0, [x20]
        0x1e6c1000u,  // 14: fmov d0, #0.5
        0xa94153f3u,  // 15: ldp x19, x20, [sp, #16]
        0xa8c47bfdu,  // 16: ldp x29, x30, [sp], #64
        enc_ret(),    // 17
        0xa94153f3u,  // 18: ldp x19, x20, [sp, #16]
        0xa8c47bfdu,  // 19: ldp x29, x30, [sp], #64
        enc_ret(),    // 20
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.abi_variant = variant;
      IrV2Result res{};
      const HexStatus expect_rec =
          variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64 ? HEX_ERR_UNSUPPORTED : want;
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      if (expect_rec == HEX_OK) {
        CHECK(str_contains(res.text, res.text_len, "int64_t f") ||
              str_contains(res.text, res.text_len, "int64_t sub_"));
      } else {
        CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      }
    }
  };
  run(false, HEX_ERR_UNSUPPORTED);
  run(true, HEX_OK);
}

// REG-SSA-MEM-PHI: a failed allocation and the successful path's free
// meet at a second free. Their memory tokens join, their X0 results do not.
static void test_memory_phi_does_not_merge_call_results() {
  const uint32_t words[] = {
      0xa9be7bfdu, 0xa90153f3u,                 // save fp/lr and x19/x20
      0xaa0003f3u, enc_movz_w(20, 0),           // save caller's pointer, zero result
      enc_movz_w(0, 16), enc_movz_w(1, 1),
      enc_bl(26), 0xb4000060u,                  // calloc; cbz x0, cleanup
      0xb9400014u, enc_bl(27),                  // ldr w20,[x0]; free
      0xaa1303e0u, enc_bl(25),                  // cleanup: mov x0,x19; free
      0x2a1403e0u, 0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  static constexpr auto symbol = [](uint64_t target) -> const char* {
    if (target == kBase + 32u * 4u) return "calloc";
    if (target == kBase + 36u * 4u) return "free";
    return nullptr;
  };
  TypeDesc args[2]{};
  SsaCallProtoLookup protos{};
  protos.user = args;
  protos.resolve = [](void* user, uint64_t target, uint32_t, CallPrototype* proto) {
    return hex::decompiler::passes::resolve_known_library_call_proto(
        symbol(target), proto, static_cast<TypeDesc*>(user), 2u, true);
  };
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.emit_stdint_header = true;
  in.protos = &protos;
  in.callee_name = [](void*, uint64_t target, uint32_t* len) {
    const auto* name = symbol(target);
    *len = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
    return name;
  };
  for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    in.output_intent = intent;
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.loss_flags == HEX_DECOMP_LOSS_NONE);
    CHECK(str_contains(res.text, res.text_len, "extern void* calloc(__SIZE_TYPE__, __SIZE_TYPE__);"));
    CHECK(str_contains(res.text, res.text_len, "extern void free(void*);"));
    const auto* body = body_text(res.text);
    const auto* first = body ? std::strstr(body, "free(") : nullptr;
    CHECK(first && std::strstr(first + 5, "free("));
  }
}

static void check_hosted_library_output(const char* text, uint32_t len) {
  for (const auto* cmd : {
      "gcc -std=gnu11 -Werror=int-conversion -Werror=incompatible-pointer-types -fsyntax-only -x c -",
      "clang -std=gnu11 -Werror=int-conversion -Werror=incompatible-pointer-types -fsyntax-only -x c -"}) {
    auto* pipe = popen(cmd, "w");
    CHECK(pipe != nullptr);
    std::fputs("#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n#include <ctype.h>\n", pipe);
    const auto n = std::fwrite(text, 1u, len, pipe);
    const int status = pclose(pipe);
    CHECK(n == len && status == 0);
  }
}

// REG-ADDRESS-INPUT. A verified pointer argument is still an address
// when the caller also indexes it. A cursor's first dereference similarly
// constrains its entry value, even if different latches advance it.
static void test_address_inputs() {
  struct Lookup { bool verified; TypeDesc args[3]; } lookup{true, {}};
  SsaCallProtoLookup protos{};
  protos.user = &lookup;
  protos.resolve = [](void* u, uint64_t target, uint32_t, CallPrototype* proto) {
    auto& state = *static_cast<Lookup*>(u);
    return hex::decompiler::passes::resolve_known_library_call_proto(
        target == kBase + 512u ? "malloc" : "strlen", proto, state.args, 3u, state.verified);
  };
  auto check = [&](const auto& words, const char* signature, bool locked = false) {
    for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      TypeEnv env{};
      if (locked) CHECK(env.add_dwarf_hint("a1", 2u, IrType::int_n(64)));
      IrV2Inputs in{};
      in.type_env = &env;
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.name = "probe";
      in.name_len = 5u;
      in.output_intent = intent;
      in.abi_variant = Arm64AbiVariant::AAPCS64;
      in.emit_stdint_header = true;
      in.protos = &protos;
      in.callee_name = [](void*, uint64_t target, uint32_t* len) {
        *len = 6u;
        return target == kBase + 512u ? "malloc" : "strlen";
      };
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.text);
      CHECK(str_contains(res.text, res.text_len, signature));
      if (lookup.verified) check_hosted_library_output(res.text, res.text_len);
      else CHECK(str_contains(res.text, res.text_len, "extern uint64_t strlen();"));
    }
  };
  uint32_t forwarded[] = {
      0xa9bf7bfdu, 0xaa0003f3u, enc_bl(64),      // save x0 in x19, strlen(x0)
      0x8b000260u, 0xa8c17bfdu, enc_ret()};      // return x19 + x0
  check(forwarded, "probe(void* a1)");
  lookup.verified = false;
  check(forwarded, "probe(uint64_t a1)");
  lookup.verified = true;
  check(forwarded, "probe(int64_t a1)", true);
  forwarded[3] = 0xb2400260u; // orr x0,x19,#1, integer use of the saved input
  check(forwarded, "probe(uint64_t a1)");
  forwarded[1] = 0x2a0003e0u; // mov w0,w0 loses the high half
  forwarded[3] = 0x91000400u;
  check(forwarded, "probe(uint32_t a1)");

  // REG-ADDRESS-INPUT. The saved X19 is also a scalar, even when
  // the conflicting operand is a descendant or lives in a side table.
  const uint32_t arithmetic[] = {
      0xa9bf7bfdu, 0xaa0003f3u, enc_bl(62), 0xd1000668u, 0xca080000u, 0xa8c17bfdu, enc_ret()};
  check(arithmetic, "probe(uint64_t a1)"); // eor x0,x0,(x19 - 1)
  const uint32_t join[] = {
      0xa9bf7bfdu, 0xaa0003f3u, enc_bl(62), 0xb4000040u, 0x91001273u, 0x92400a60u,
      0x91000400u, 0xa8c17bfdu, enc_ret()}; // (phi(x19, x19 + 4) & 7) + 1
  check(join, "probe(uint64_t a1)");
  const uint32_t select[] = {
      0xa9bf7bfdu, 0xaa0003f3u, enc_bl(62), 0xf100001fu, 0x9a800268u, 0x92400900u,
      0xa8c17bfdu, enc_ret()}; // and x0,csel(x19,x0,eq),#7
  check(select, "probe(uint64_t a1)");
  const uint32_t integer_call[] = {
      0xa9bf7bfdu, 0xaa0003f3u, enc_bl(62), 0x91000660u, enc_bl(124), 0xa8c17bfdu, enc_ret()};
  check(integer_call, "probe(uint64_t a1)"); // malloc(x19 + 1)
  uint32_t memory[] = {
      0xa9bf7bfdu, 0xaa0003f3u, 0xaa0103f4u, enc_bl(61), 0xf9000293u, 0xa8c17bfdu, enc_ret()};
  check(memory, "probe(uint64_t a1,"); // str x19,[x20]
  memory[4] = 0x38736a80u; // ldrb w0,[x20,x19]
  check(memory, "probe(uint64_t a1,");

  uint32_t spilled[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fe0u, 0xd503201fu, 0xf9400fe0u, enc_bl(64),
      0xf9400fe1u, 0x8b000020u, 0xa8c27bfdu, enc_ret()}; // two reloads, one before BL
  check(spilled, "probe(void* a1)");
  spilled[3] = 0xb9001fffu; // str wzr,[sp,#28] overlaps the high half
  check(spilled, "probe(uint64_t a1)");

  uint32_t spill_integer[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fe0u, 0xf9400fe0u, enc_bl(60), 0xf9400fe1u,
      0x91000428u, 0x92400908u, 0x8b080000u, 0xa8c27bfdu, enc_ret()};
  check(spill_integer, "probe(uint64_t a1)"); // strlen(saved) + ((saved + 1) & 7)
  spill_integer[5] = 0xf9400fa1u; // same reload through x29
  check(spill_integer, "probe(uint64_t a1)");
  const uint32_t competing[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fe0u, enc_bl(61), 0xf9400fe0u, enc_bl(123),
      0xa8c27bfdu, enc_ret()}; // strlen(x0), malloc(saved)
  check(competing, "probe(uint64_t a1)");

  uint32_t pair[] = {
      0xa9bc7bfdu, 0x910003fdu, 0xf9000fe0u, 0xf9000be1u, 0xf9400fe0u, enc_bl(64),
      0xb9002be0u, 0xf9400be0u, enc_bl(61), 0xf9400fe1u, 0xf9400be2u, 0xf100001fu, 0x9a820020u,
      0xa8c47bfdu, enc_ret()}; // two saved addresses, two reads and additional uses
  check(pair, "probe(void* a1, void* a2)");
  pair[6] = 0xb90017e0u; // first result overlaps the second saved address
  check(pair, "probe(void* a1, uint64_t a2)");

  uint32_t scan[] = {
      0x7100003fu, 0x5400016du, 0x8b21c803u, 0x14000003u, // limit = x0 + (w1 << 2)
      0xeb03001fu, 0x540000e0u, 0xb9400001u, 0x91001000u, // ldr w1,[x0]; add x0,x0,#4
      0x6b02003fu, 0x54ffff6bu, 0x52800000u, enc_ret(), 0x52800020u, enc_ret()};
  check(scan, "probe(void* a1, int32_t a2, uint32_t a3)");
  scan[6] = 0xb8627801u; // [x0,x2,lsl #2] has no proven zero index
  check(scan, "probe(int64_t a1, int32_t a2, int64_t a3)");

  uint32_t indexed[] = {
      0x8b21c801u, enc_movz_x(2, 0), 0xb8627803u, 0x91000442u, 0x8b020804u,
      0xeb04003fu, 0x54ffff81u, 0x2a0303e0u, enc_ret()}; // ldr w3,[x0,x2,lsl #2]
  check(indexed, "probe(void* a1,");
  indexed[1] = 0xaa0103e2u; // index now carries another possible base
  check(indexed, "probe(int64_t a1,");
}

// REG-SPILL-REACHING-ALIAS. Failure to allocate either MemorySSA
// work array must decline recovery and restore the original arena mark.
static void test_spill_walk_scratch() {
  IrInst insts[2]{};
  insts[0].op = OP_MEM_STORE;
  insts[1].op = OP_MEM_LOAD;
  insts[1].mem_token = 0u;
  SsaFunction fn{};
  fn.insts = insts;
  fn.num_insts = 2u;
  alignas(uint32_t) uint8_t bytes[64]{};
  for (const auto capacity : {4u, 12u, 64u}) {
    hex::Arena scratch;
    scratch.init_fixed(bytes, capacity);
    CHECK(scratch.alloc<uint32_t>(1u) != nullptr);
    const auto before = scratch.used();
    CHECK(detail::reaches_fresh_spill(fn, insts[1], 0u, nullptr, 3u, scratch) == (capacity == 64u));
    CHECK(scratch.used() == before);
  }
}

// REG-NULLABLE-ALLOCATOR. The empty path is null and every nonempty
// result comes from the same verified allocator, possibly via a loop.
static void test_nullable_allocator_returns() {
  const uint32_t split[] = {
      0xb40000e0u, 0xa9bf7bfdu, enc_bl(64 - 2),   // cbz X0, empty; save; bl malloc
      0xaa0003e9u, 0xaa0903e0u,                   // X9 = X0; X0 = X9
      0xa8c17bfdu, enc_ret(), enc_movz_x(0u, 0u), enc_ret(),
  };
  const uint32_t loop[] = {
      0xa9be7bfdu, 0xa90153f3u, 0xaa0003f3u,      // save frame, X19:X20; X19 = count
      enc_movz_x(20u, 0u), 0xb40000f3u,           // X20 = NULL; cbz X19, done
      0xaa1403e0u, enc_movz_x(1u, 64u), enc_bl(64 - 7),
      0xaa0003f4u, 0xd1000673u, 0x17fffffau,      // X20 = X0; --X19; b loop
      0xaa1403e0u, 0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  // REG-ALLOCATOR-SPILL. The empty arm reloads the zero initializer.
  const uint32_t spill[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fffu,  // frame of 32 bytes; [SP+24] = NULL
      0xb4000080u, enc_bl(64 - 4), 0xf9000fe0u, 0xd503201fu,
      0xf9400fe0u, 0xa8c27bfdu, enc_ret(),   // reload [SP+24] into X0
  };
  hex::decompiler::AbiProfile abi{};
  const auto check = [&](const auto& code, const char* callee, const char* expected,
                         uint32_t patch = kNoVal, uint32_t word = 0u, uint8_t evidence = 6u,
                         const char* declared = nullptr, const char* other = nullptr,
                         uint64_t target = kBase + 512u, uint8_t buffer_proof = 0u,
                         uint8_t release_proof = 6u) {
    uint32_t words[sizeof(code) / sizeof(uint32_t)];
    std::memcpy(words, code, sizeof(code));
    if (patch != kNoVal) words[patch] = word;
    for (const auto flags : {HEX_EMIT_FLAG_NONE, HEX_EMIT_FLAG_RECOMPILE_C}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
      user->reset();
      CHECK(user->add_name(kBase + 256u, callee, std::strlen(callee)) == HEX_OK);
      CHECK(user->add_call_proto(kBase + 256u, 0u, 9u, evidence, nullptr, 0u) == HEX_OK);
      if (other) {
        CHECK(user->add_name(target, other, std::strlen(other)) == HEX_OK);
        CHECK(user->add_call_proto(target, 0u, 9u, 6u, nullptr, 0u) == HEX_OK);
      }
      if (buffer_proof) {
        CHECK(user->add_name(kBase + 768u, "strdup", 6u) == HEX_OK);
        CHECK(user->add_call_proto(kBase + 768u, 0u, 9u, buffer_proof, nullptr, 0u) == HEX_OK);
        CHECK(user->add_name(kBase + 896u, "free", 4u) == HEX_OK);
        CHECK(user->add_call_proto(kBase + 896u, 0u, 9u, release_proof, nullptr, 0u) == HEX_OK);
      }
      if (declared) CHECK(user->set_func("wrapper", 7u, declared, std::strlen(declared)) == HEX_OK);
      hex::decompiler::DecompSession session{};
      session.abi = &abi;
      session.emit = &out;
      session.scratch = &scratch;
      session.uctx = user.get();
      session.emit_flags = flags;
      CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          session, words, sizeof(words) / sizeof(*words), kBase, "wrapper", 7u) == HEX_OK);
      const auto& result = session.result;
      CHECK(scratch.used() == 0u);
      CHECK(str_contains(result.text, result.text_len, expected));
      const bool strings = std::strcmp(expected, "\nchar** wrapper(") == 0;
      if (strings) CHECK(str_contains(result.text, result.text_len, "*(char**)"));
      const bool verified_malloc = evidence == 6u && !other && !declared &&
          std::strcmp(callee, "malloc") == 0 && std::strcmp(expected, "\nint64_t wrapper(") == 0;
      const bool verified_release = other && std::strcmp(other, "free") == 0 && evidence == 6u;
      if (strings || verified_malloc || verified_release || std::strcmp(expected, "\nvoid* wrapper(") == 0) {
        CHECK(result.loss_flags == HEX_DECOMP_LOSS_NONE);
        check_hosted_library_output(result.text, result.text_len);
      }
    }
  };
  // REG-FRESH-RETURN. A branch on X0 leaves the verified BL
  // result intact at both exits. A W move or writeback changes it.
  const uint32_t exits[] = {
      0xa9bf7bfdu, enc_bl(64 - 1), 0xb4000080u, 0xd503201fu,
      0xa8c17bfdu, enc_ret(), 0xa8c17bfdu, enc_ret(),
  };
  check(exits, "malloc", "\nvoid* wrapper(");
  check(exits, "calloc", "\nvoid* wrapper(");
  check(exits, "malloc", "\nint64_t wrapper(", 3u, 0x2a0003e0u); // MOV W0,W0
  check(exits, "malloc", "\nuint32_t* wrapper(", 3u, 0xb800441fu); // STR WZR,[X0],#4
  check(exits, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 2u);
  check(exits, "malloc", "\nuint64_t wrapper(", kNoVal, 0u, 6u, "uint64_t");
  check(exits, "strlen", "\nint64_t wrapper(");

  // REG-FRESH-RETURN. The second allocation is independent of the
  // returned X19. Freeing X19 itself invalidates this proof.
  const uint32_t saved[] = {
      0xa9be7bfdu, 0xf9000bf3u, enc_bl(64 - 2), 0xaa0003f3u,
      enc_bl(64 - 4), 0xd503201fu, enc_movz_x(1u, 64u), enc_bl(128 - 7), 0xaa1303e0u,
      0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
  };
  check(saved, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "free");
  check(saved, "malloc", "\nint64_t wrapper(", 5u, 0xaa1303e0u, 6u, nullptr, "free");
  check(saved, "malloc", "\nuint32_t wrapper(", 3u, 0x2a0003f3u, 6u, nullptr, "free");
  check(saved, "malloc", "\nint64_t wrapper(", 5u, 0xaa1303e0u, 6u, nullptr, "realloc");

  // REG-NULLABLE-RELEASE. An alternate return of literal zero
  // cannot make the other arm's free(X19) or realloc(X19, n) safe.
  const uint32_t released[] = {
      0xa9be7bfdu, 0xf9000bf3u, 0xb4000100u, enc_bl(64 - 3), 0xaa0003f3u,
      enc_bl(128 - 5), 0xaa1303e0u, 0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
      enc_movz_x(0u, 0u), 0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
  };
  check(released, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "free");
  check(released, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "strlen");
  check(released, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "unknown_call");
  const uint32_t nullable_saved[] = {
      0xa9be7bfdu, 0xf9000bf3u, 0xb4000120u, enc_bl(64 - 3), 0xaa0003f3u,
      enc_movz_x(0u, 64u), enc_bl(64 - 6), enc_movz_x(1u, 64u),
      enc_bl(128 - 8), 0xaa1303e0u, 0x14000002u, enc_movz_x(0u, 0u),
      0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
  };
  for (const char* consumer : {"free", "realloc"}) {
    check(nullable_saved, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, consumer);
    check(nullable_saved, "malloc", "\nint64_t wrapper(", 6u, 0xaa1303e0u, 6u, nullptr, consumer);
    check(nullable_saved, "malloc", "\nint64_t wrapper(", 6u, 0x2a1303e0u, 6u, nullptr, consumer);
  }
  // The returned realloc may consume the loop's NULL seed or its own
  // previous result. A free of that result still invalidates recovery.
  const uint32_t loop_release[] = {
      0xa9be7bfdu, 0xa90153f3u, 0xaa0003f3u, enc_movz_x(20u, 0u), 0xb4000113u,
      0xaa1403e0u, enc_movz_x(1u, 64u), enc_bl(64 - 7), 0xaa0003f4u,
      enc_bl(128 - 9), 0xd1000673u, 0x17fffff9u, 0xaa1403e0u, 0xa94153f3u,
      0xa8c27bfdu, enc_ret(),
  };
  check(loop_release, "realloc", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "free");
  check(loop_release, "realloc", "\nvoid* wrapper(", 9u, 0xd503201fu);
  check(loop, "realloc", "\nint64_t wrapper(", 5u, 0xaa1303e0u); // resize the counter
  check(loop, "realloc", "\nint64_t wrapper(", 5u, 0x2a1403e0u); // W20 truncates

  // REG-ALLOCATOR-STACK-FAIL. he-148-O1..O3 end the failure path
  // with a verified __stack_chk_fail. An inferred name is insufficient.
  const uint32_t guarded[] = {
      0xa9bf7bfdu, 0xb4000060u, enc_bl(128 - 2), 0x14000002u, enc_movz_x(0u, 0u),
      0xb4000060u, 0xa8c17bfdu, enc_ret(), enc_bl(64 - 8),
  };
  check(guarded, "__stack_chk_fail", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "malloc");
  check(guarded, "__stack_chk_fail", "\nint64_t wrapper(", kNoVal, 0u, 2u, nullptr, "malloc");

  // he-014-O2. The temporary in X20 can be resized repeatedly
  // before free. Its non-loop seed must be independent of returned X19.
  const uint32_t temp_loop[] = {
      0xa9be7bfdu, 0xa90153f3u, enc_bl(64 - 2), 0xaa0003f3u, enc_movz_x(0u, 16u),
      enc_bl(64 - 5), 0xaa0003f4u, 0xaa1403e0u, enc_movz_x(1u, 32u), enc_bl(128 - 9),
      0xaa0003f4u, 0xb4ffff94u, 0xaa1403e0u, enc_bl(224 - 13), 0xaa1303e0u,
      0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  check(temp_loop, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "realloc", kBase + 512u, 6u);
  check(temp_loop, "malloc", "\nint64_t wrapper(", 5u, 0xaa1303e0u, 6u, nullptr, "realloc", kBase + 512u, 6u);

  // REG-FRESH-COPY (he-079-O2). stpcpy returns an interior pointer,
  // but it cannot free the saved X19. Only the temporary X20 is freed.
  const uint32_t copy[] = {
      0xa9be7bfdu, 0xa90153f3u, enc_movz_x(0u, 64u), enc_bl(128 - 3), 0xaa0003f3u,
      enc_movz_x(0u, 16u), enc_bl(128 - 6), 0xaa0003f4u, 0x3900029fu,
      0xaa1403e1u, 0xaa1303e0u, enc_movz_x(2u, 1u), enc_bl(64 - 12),
      0xaa1403e0u, enc_bl(224 - 14), 0xaa1303e0u, 0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  for (const char* routine : {"stpcpy", "memmove"})
    check(copy, routine, "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "malloc", kBase + 512u, 6u);
  check(copy, "memset", "\nvoid* wrapper(", 9u, enc_movz_w(1u, 0u), 6u, nullptr, "malloc", kBase + 512u, 6u);
  check(copy, "strndup", "\nvoid* wrapper(", 9u, enc_movz_x(1u, 0u), 6u, nullptr, "malloc", kBase + 512u, 6u);
  check(copy, "stpcpy", "\nint64_t wrapper(", kNoVal, 0u, 2u, nullptr, "malloc", kBase + 512u, 6u);
  check(copy, "stpcpy", "\nint64_t wrapper(", 13u, 0xaa1303e0u, 6u, nullptr, "malloc", kBase + 512u, 6u);

  // REG-RESIZE-LIVE-OUT (he-007-O2). The branch carries X20 around
  // the loop, while the fallthrough passes X0 to realloc.
  const uint32_t conditional_resize[] = {
      0xa9be7bfdu, 0xa90153f3u, 0xaa0003f3u, enc_movz_x(20u, 0u),
      0xb4000133u, 0xd1000673u, 0xaa1303e1u, // cbz X19,done; X1 = --X19
      0xaa1403e0u, 0xb4ffff81u,              // mov X0,X20; cbz X1,loop
      enc_movz_x(1u, 64u), enc_bl(64 - 10), 0xaa0003f4u, 0x17fffff8u,
      0xaa1403e0u, 0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  check(conditional_resize, "realloc", "\nvoid* wrapper(");
  check(conditional_resize, "realloc", "\nint64_t wrapper(", 7u, 0x2a1403e0u); // truncated input
  check(conditional_resize, "realloc", "\nint64_t wrapper(", 7u, 0xaa1303e0u); // counter

  // REG-RESIZE-CONSUMERS. In-place shrink can return the original X19.
  // Even a second shrink cannot make a later free(X19) independent.
  uint32_t shrink[] = {
      0xa9be7bfdu, 0xa90153f3u, 0xb40001c0u, // cbz X0,empty
      enc_movz_x(0u, 64u), enc_bl(64 - 4), 0xaa0003f3u, // X19 = malloc(64)
      enc_movz_x(1u, 32u), enc_bl(128 - 7),             // realloc(X19,32)
      enc_movz_x(1u, 24u), 0xd503201fu, 0xaa0003f4u,    // optional shrink, save result
      0xaa1303e0u, enc_movz_x(1u, 16u), 0xd503201fu,    // optional consumer of X19
      0xaa1403e0u, 0x14000002u, enc_movz_x(0u, 0u),
      0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  for (const bool twice : {false, true}) {
    if (twice) shrink[9] = enc_bl(128 - 9);
    check(shrink, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "realloc");
    check(shrink, "malloc", "\nint64_t wrapper(", 13u, enc_bl(224 - 13), 6u, nullptr, "realloc", kBase + 512u, 6u);
    check(shrink, "malloc", "\nint64_t wrapper(", 13u, enc_bl(128 - 13), 6u, nullptr, "realloc");
  }

  // Both consumers are in the return chain. The second realloc can
  // receive either the first result or the stale original after success.
  const uint32_t shared[] = {
      0xa9be7bfdu, 0xf9000bf3u, 0xb4000160u, enc_movz_x(0u, 64u),
      enc_bl(64 - 4), 0xaa0003f3u, enc_movz_x(1u, 32u), enc_bl(128 - 7),
      0xb4000040u, 0xaa1303e0u, enc_movz_x(1u, 24u), enc_bl(128 - 11),
      0x14000002u, enc_movz_x(0u, 0u), 0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
  };
  check(shared, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "realloc");
  check(shared, "malloc", "\nvoid* wrapper(", 9u, 0xd503201fu, 6u, nullptr, "realloc");

  // A temporary released before the loop is independent of all resizes.
  const uint32_t separate[] = {
      0xa9be7bfdu, 0xa90153f3u, 0xaa0003f3u, enc_movz_x(0u, 64u),
      enc_bl(64 - 4), enc_bl(224 - 5), enc_movz_x(20u, 0u), 0xb40000f3u,
      0xaa1403e0u, enc_movz_x(1u, 64u), enc_bl(128 - 10), 0xaa0003f4u,
      0xd1000673u, 0x17fffffau, 0xaa1403e0u, 0xa94153f3u, 0xa8c27bfdu, enc_ret(),
  };
  check(separate, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "realloc", kBase + 512u, 6u);

  // REG-FRESH-SPILL. The return PHI joins NULL with the original
  // allocation. The MemorySSA PHI joins disjoint writes to SP+16 and
  // SP+20. An overlapping write on either edge kills the evidence.
  const uint32_t joined[] = {
      0xa9be7bfdu, 0x910003fdu, enc_bl(64 - 2), 0xf9000fe0u,
      0xb4000100u, 0x1b007c02u, 0x34000062u, 0xb90013e2u, 0x14000002u,
      0xb90017e2u, 0xf9400fe0u, 0x14000002u, enc_movz_x(0u, 0u),
      0xa8c27bfdu, enc_ret(),
  };
  check(joined, "malloc", "\nvoid* wrapper(");
  check(joined, "malloc", "\nint64_t wrapper(", 7u, 0xb9001fe2u); // upper half
  check(joined, "malloc", "\nint64_t wrapper(", 9u, 0x390063e2u); // low byte
  check(joined, "malloc", "\nint64_t wrapper(", 7u, 0x910063e1u); // slot address escapes
  check(joined, "malloc", "\nint64_t wrapper(", 9u, 0xf9000042u); // unknown destination
  check(joined, "malloc", "\nint64_t wrapper(", 12u, enc_movz_x(0u, 1u));
  check(joined, "malloc", "\nint64_t wrapper(", 3u, 0xf9000fffu); // saved zero
  // REG-AAPCS64-PRIVATE-FRAME. An out parameter designating entry SP - 8
  // would rely on a red zone that AAPCS64 §6.2.2 does not provide. Use
  // actual overlapping SP writes as controls for both MUL and MOV counts.
  const uint32_t alias[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, enc_movz_x(0u, 64u),
      enc_bl(64 - 4), 0xf9000fe0u, enc_movz_w(8u, 3u), 0x1b087d08u,
      0xf9400be9u, 0xf9000128u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(alias, "malloc", "\nvoid* wrapper(");
  check(alias, "malloc", "\nint64_t wrapper(", 9u, 0xf9000fe8u); // SP+24
  check(alias, "malloc", "\nint64_t wrapper(", 9u, 0xb9000528u); // X9+4
  check(alias, "malloc", "\nvoid* wrapper(", 9u, 0xf9000be8u);   // SP+16

  const uint32_t straight[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, enc_movz_x(0u, 64u),
      enc_bl(64 - 4), 0xf9000fe0u, enc_movz_x(8u, 9u), 0xf9400be9u,
      0xf9000128u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(straight, "malloc", "\nvoid* wrapper(");
  abi.variant = Arm64AbiVariant::DARWIN_ARM64;
  check(straight, "malloc", "\nint64_t wrapper(");
  abi.variant = Arm64AbiVariant::AAPCS64;
  check(straight, "malloc", "\nint64_t wrapper(", 8u, 0xf9000fe8u); // STR X8,[SP,#24]
  check(straight, "malloc", "\nint64_t wrapper(", 8u, 0xb9001fffu); // STR WZR,[SP,#28]
  check(straight, "malloc", "\nint64_t wrapper(", 8u, 0x79003fffu); // STRH WZR,[SP,#30]
  check(straight, "malloc", "\nint64_t wrapper(", 8u, 0x39007fffu); // STRB WZR,[SP,#31]
  check(straight, "malloc", "\nvoid* wrapper(", 8u, 0xf9000be8u); // disjoint SP+16
  check(straight, "malloc", "\nvoid* wrapper(", 6u, 0xaa0003e8u); // MOV X8,X0
  check(straight, "malloc", "\nvoid* wrapper(", 6u, 0x2a0003e8u); // MOV W8,W0
  check(straight, "malloc", "\nvoid* wrapper(", 8u, 0xb9000120u); // STR W0,[X9]
  const uint32_t nullable[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, 0xf9000fffu, 0xb40000c0u,
      enc_bl(64 - 5), 0xf9000fe0u, enc_movz_x(8u, 9u), 0xf9400be9u,
      0xf9000128u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(nullable, "malloc", "\nvoid* wrapper(");
  check(nullable, "malloc", "\nint64_t wrapper(", 9u, 0xb9001fffu); // overlaps SP+24
  check(nullable, "malloc", "\nvoid* wrapper(", 9u, 0xb900013fu); // STR WZR,[X9]
  check(nullable, "malloc", "\nvoid* wrapper(", 9u, 0xf9000120u); // STR X0,[X9]
  // The store runs only on the NULL arm. Checking just paths through
  // the allocation would miss the clobber of the zero initializer.
  const uint32_t null_arm[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, 0xf9000fffu, 0xb4000080u,
      enc_bl(64 - 5), 0xf9000fe0u, 0x14000004u, enc_movz_x(8u, 9u),
      0xf9400be9u, 0xf9000128u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(null_arm, "malloc", "\nvoid* wrapper(");
  check(null_arm, "malloc", "\nint64_t wrapper(", 10u, 0xf9000fe8u); // replaces NULL with 9
  check(null_arm, "malloc", "\nint64_t wrapper(", 3u, 0xd503201fu); // uninitialized
  check(null_arm, "malloc", "\nvoid* wrapper(", 10u, 0xf9000be8u);

  // A write through saved X1 preserves the spill even at the loop latch.
  // A direct SP+24 store there reaches the next iteration.
  const uint32_t killed[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, 0xf9400be9u, 0xf900013fu,
      enc_bl(64 - 5), 0xf9000fe0u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(killed, "malloc", "\nvoid* wrapper(");
  const uint32_t latch[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, enc_bl(64 - 3), 0xf9000fe0u,
      0xf9400be9u, 0xf9400fe0u, 0xb4000060u, 0xf900013fu, 0x17fffffdu,
      0xa8c27bfdu, enc_ret(),
  };
  check(latch, "malloc", "\nvoid* wrapper(");
  check(latch, "malloc", "\nint64_t wrapper(", 8u, 0xf9000fffu); // loop-carried SP+24
  check(latch, "malloc", "\nvoid* wrapper(", 8u, 0xf9000bffu);
  const uint32_t resize_alias[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, enc_bl(64 - 3), 0xf9000fe0u,
      0xf9400be9u, 0xf900013fu, enc_movz_x(1u, 96u), 0xf9400fe0u,
      enc_bl(128 - 9), 0xf9000fe0u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(resize_alias, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "realloc");
  check(resize_alias, "malloc", "\nint64_t wrapper(", 6u, 0xf9000fffu, 6u, nullptr, "realloc");
  check(resize_alias, "malloc", "\nvoid* wrapper(", 6u, 0xf9000bffu, 6u, nullptr, "realloc");

  check(spill, "malloc", "\nvoid* wrapper(");
  check(spill, "malloc", "\nint64_t wrapper(", 2u, 0xd503201fu); // no initializer
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0xb9001fffu); // STR WZR, [SP,#28]
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0xf9000fffu); // STR XZR, [SP,#24]
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0x910063a2u); // ADD X2, X29, #24
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0x910063e2u); // ADD X2, SP, #24
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0xf9000000u); // base not reloaded from a known slot
  check(spill, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 2u); // no prototype
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0x39007fffu); // STRB WZR, [SP,#31]
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0x79003fffu); // STRH WZR, [SP,#30]
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0xf9000bfdu); // STR X29, [SP,#16]
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0xaa1d03e2u); // MOV X2, X29
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0xb10063e2u); // ADDS X2, SP, #24
  check(spill, "malloc", "\nint64_t wrapper(", 6u, 0x9100001fu); // ADD SP, X0, #0
  // An untouched incoming pointer spill can be used as an output argument.
  const uint32_t incoming[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000be1u, 0xf9000fffu, 0xd503201fu,
      0xb40000a0u, enc_bl(64 - 6), 0xf9000fe0u, 0xf9400be8u, 0xf9000100u,
      0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(incoming, "malloc", "\nvoid* wrapper(");
  check(incoming, "malloc", "\nint64_t wrapper(", 4u, 0xb90017e2u); // STR W2, [SP,#20]
  check(incoming, "malloc", "\nint64_t wrapper(", 4u, 0xf9000be8u); // STR X8, [SP,#16]
  // X8 = saved allocation + (saved X1 << 3). Both operations must be
  // full-width, even if the final store itself uses a 64-bit register.
  const uint32_t indexed[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000be1u, 0xf9000fe2u, 0xf90013ffu,
      0xb4000120u, enc_bl(64 - 6), 0xf90013e0u, 0xf94013e8u, 0xf9400be9u,
      0xd37df129u, enc_add_x(8u, 8u, 9u), 0xf9400feau, 0xf900010au,
      0xf94013e0u, 0xa8c37bfdu, enc_ret(),
  };
  check(indexed, "malloc", "\nvoid* wrapper(");
  check(indexed, "malloc", "\nvoid* wrapper(", 11u, enc_add_x(8u, 9u, 8u)); // commuted X operands
  check(indexed, "malloc", "\nint64_t wrapper(", 11u, 0x0b090108u); // ADD W8, W8, W9
  check(indexed, "malloc", "\nint64_t wrapper(", 10u, 0x531d7129u); // LSL W9, W9, #3
  check(indexed, "malloc", "\nint64_t wrapper(", 8u, 0xf9400fe8u); // indexed incoming X2
  // The allocation is in the opposite arm. The zero initial value can
  // reach the return, but is no evidence for an external store address.
  const uint32_t bypass[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fffu, 0xb4000080u, enc_bl(64 - 4),
      0xf9000fe0u, 0x14000005u, 0xf9400fe8u, 0xd37df029u, enc_add_x(8u, 8u, 9u),
      0xf9000102u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(bypass, "malloc", "\nint64_t wrapper(");
  const uint32_t early[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fffu, 0xf9400fe8u, 0xd37df029u,
      enc_add_x(8u, 8u, 9u), 0xf9000102u, enc_bl(64 - 7), 0xf9000fe0u,
      0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(early, "malloc", "\nint64_t wrapper(");
  const uint32_t two_calls[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fffu, 0xb40000a0u, enc_bl(128 - 4),
      0x91000400u, enc_bl(64 - 6), 0xf9000fe0u, 0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(two_calls, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "strlen");
  check(two_calls, "malloc", "\nint64_t wrapper(", 4u, enc_bl(-4), 6u, nullptr, "strlen", kBase);
  check(two_calls, "strlen", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "malloc");
  check(spill, "malloc", "\nint64_t wrapper(", 6u, enc_bl(128 - 6), 6u, nullptr, "free");
  // REG-SPILL-RESIZE. Only realloc of the current contents can replace
  // this allocation in the same slot. A different slot owns the temporary.
  const uint32_t resize[] = {
      0xa9be7bfdu, 0x910003fdu, enc_bl(64 - 2), 0xf9000fe0u,
      enc_movz_x(1u, 96u), 0xf9400fe0u, enc_bl(128 - 6), 0xf9000fe0u,
      0xf9400fe0u, 0xa8c27bfdu, enc_ret(),
  };
  check(resize, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "realloc");
  check(resize, "malloc", "\nint64_t wrapper(", 5u, 0xb9401be0u, 6u, nullptr, "realloc");
  check(resize, "malloc", "\nint64_t wrapper(", 5u, 0xf9400be0u, 6u, nullptr, "realloc");
  check(resize, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "malloc");
  check(resize, "malloc", "\nint64_t wrapper(", 7u, 0xb9001be0u, 6u, nullptr, "realloc");
  const uint32_t stale[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000bf3u, enc_bl(64 - 3), 0xf9000fe0u,
      0xf9400ff3u, enc_movz_x(1u, 96u), 0xf9400fe0u, enc_bl(128 - 8), 0xf9000fe0u,
      0xd503201fu, 0xf900027fu, 0xf9400fe0u, 0xf9400bf3u, 0xa8c27bfdu, enc_ret(),
  };
  // X19 loaded before a resize cannot address the new object.
  check(stale, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 6u, nullptr, "realloc");
  check(stale, "malloc", "\nvoid* wrapper(", 10u, 0xf9400ff3u, 6u, nullptr, "realloc");
  // REG-SPILL-RESIZE. Buffer at SP+40, result at SP+32. The typed
  // element store, realloc argument and return reload all use SP+32.
  const uint32_t buffers[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000bf3u, 0xf9000fe1u,
      enc_bl(64 - 4), 0xf90013e0u, enc_movz_x(0u, 16u), enc_bl(64 - 7),
      0xf90017e0u, 0xb9801be9u, 0xf94017e8u, enc_add_x(8u, 8u, 9u),
      0x3900011fu, 0xf9400fe9u, 0xd37df129u, 0xf94013e8u,
      enc_add_x(19u, 8u, 9u), 0xf94017e0u, enc_bl(192 - 18), 0xf9000260u,
      enc_movz_x(1u, 96u), 0xf94013e0u, enc_bl(128 - 22), 0xf90013e0u,
      0xf94017e0u, enc_bl(224 - 25), 0xf94013e0u, 0xf9400bf3u,
      0xa8c37bfdu, enc_ret(),
  };
  const auto buffer_check = [&](const char* want, uint32_t patch = kNoVal, uint32_t word = 0u,
                                uint8_t proof = 6u) {
    check(buffers, "malloc", want, patch, word, 6u, nullptr, "realloc", kBase + 512u, proof);
  };
  buffer_check("\nchar** wrapper(");
  buffer_check("\nint64_t wrapper(", 24u, 0xf94013e0u); // free(result)
  buffer_check("\nint64_t wrapper(", 21u, 0xf94017e0u); // realloc(temporary)
  buffer_check("\nint64_t wrapper(", 13u, 0xb9002fffu); // overwrite upper half of temporary
  buffer_check("\nint64_t wrapper(", 11u, 0x0b090108u); // truncated temporary address
  buffer_check("\nint64_t wrapper(", 16u, 0x0b090113u); // truncated result address
  buffer_check("\nint64_t wrapper(", kNoVal, 0u, 2u);  // inferred duplicate
  buffer_check("\nint64_t wrapper(", 19u, 0xb9000260u); // conflicting narrow producer
  buffer_check("\nvoid* wrapper(", 14u, 0xd37ef529u); // stride four
  buffer_check("\nvoid* wrapper(", 17u, 0xaa0803e0u); // strdup consumes the same base
  buffer_check("\nvoid* wrapper(", 13u, 0xf94013e9u); // extra reload used as index
  // he-001-O0. Write *out_size after resizing the result, before
  // freeing the separate temporary. Only the element store types char**.
  const uint32_t counted[] = {
      0xa9bc7bfdu, 0x910003fdu, 0xf9000bf3u, 0xf9000fe1u, 0xf9001be2u,
      enc_bl(64 - 5), 0xf90013e0u, enc_movz_x(0u, 16u), enc_bl(64 - 8),
      0xf90017e0u, 0xf94017e0u, 0x3900001fu, 0xf9401be9u, 0xd37df129u, 0xf94013e8u,
      enc_add_x(19u, 8u, 9u), 0xf94017e0u, enc_bl(192 - 17), 0xf9000260u,
      enc_movz_x(1u, 96u), 0xf94013e0u, enc_bl(128 - 21), 0xf90013e0u,
      0xf9400fe9u, enc_movz_w(8u, 1u), 0xb9000128u, // *out_size = 1
      0xf94017e0u, enc_bl(224 - 27), 0xf94013e0u, 0xf9400bf3u, 0xa8c47bfdu, enc_ret(),
  };
  check(counted, "malloc", "\nchar** wrapper(", kNoVal, 0u, 6u, nullptr, "realloc", kBase + 512u, 6u);

  // he-007-O0. X2 supplies the needle. A later count store through
  // saved X3 cannot reach that reload or change the returned allocation.
  const uint32_t filtered[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000fe2u, 0xf9000be3u, 0xb90023e1u,
      0xf9400fe1u, enc_bl(128 - 6), enc_movz_x(0u, 64u), enc_bl(64 - 8),
      0xf90017e0u, 0xf9400be9u, 0xb94023e8u, 0xb9000128u,
      0xf94017e0u, 0xa8c37bfdu, enc_ret(),
  };
  check(filtered, "malloc", "\nvoid* wrapper(", kNoVal, 0u, 6u, nullptr, "strstr");
  check(filtered, "malloc", "const char* a3", kNoVal, 0u, 6u, nullptr, "strstr");
  // REG-SPILL-LIFETIME: X19 still holds the temporary after free.
  // Neither an old alias nor a new load of its slot proves a live object.
  const uint32_t lifetime[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000bf3u, enc_bl(64 - 3), 0xf90013e0u,
      enc_movz_x(0u, 16u), enc_bl(64 - 6), 0xf90017e0u, 0xf94017f3u,
      0x3900027fu, enc_movz_x(1u, 96u), 0xf94013e0u, enc_bl(128 - 12),
      0xf90013e0u, 0xf94017e0u, enc_bl(224 - 15), 0xf94013e0u, 0xd503201fu,
      0xf9400bf3u, 0xa8c37bfdu, enc_ret(),
  };
  const auto lifetime_check = [&](const char* want, uint32_t word, uint8_t release = 6u) {
    check(lifetime, "malloc", want, 17u, word, 6u, nullptr, "realloc", kBase + 512u, 6u, release);
  };
  lifetime_check("\nvoid* wrapper(", 0xd503201fu);
  lifetime_check("\nint64_t wrapper(", 0x3900027fu); // STRB WZR, [X19] after free
  lifetime_check("\nint64_t wrapper(", 0xf94017e9u); // LDR X9, [SP,#40] after free
  lifetime_check("\nint64_t wrapper(", 0xd503201fu, 2u); // inferred free
  // REG-SPILL-BASE-USE: a single slot load may feed multiple consumers.
  // X1 is in the call snapshot but is not an argument of strdup(X0).
  uint32_t uses[32];
  std::memcpy(uses, buffers, 16u * sizeof(uint32_t));
  uses[15] = 0xf94013e1u; // LDR X1, [SP,#32]
  uses[16] = 0xb9401beau; // LDR W10, [SP,#24]
  uses[17] = 0xb9001beau; // STR W10, [SP,#24] keeps the read live
  std::memcpy(uses + 18, buffers + 16, 14u * sizeof(uint32_t));
  uses[18] = enc_add_x(19u, 1u, 9u);
  uses[20] = enc_bl(192 - 20);
  uses[24] = enc_bl(128 - 24);
  uses[27] = enc_bl(224 - 27);
  check(uses, "malloc", "\nchar** wrapper(", kNoVal, 0u, 6u, nullptr, "realloc", kBase + 512u, 6u);
  check(uses, "malloc", "\nvoid* wrapper(", 16u, 0xb940002au, 6u, nullptr, "realloc", kBase + 512u, 6u);
  check(uses, "malloc", "\nvoid* wrapper(", 17u, 0xf9000fe1u, 6u, nullptr, "realloc", kBase + 512u, 6u);
  // DCE can erase a contradictory load if its result is unused.
  uses[17] = 0xd503201fu;
  check(uses, "malloc", "\nvoid* wrapper(", 16u, 0xb940002au, 6u, nullptr, "realloc", kBase + 512u, 6u);
  check(split, "malloc", "\nvoid* wrapper(");
  check(loop, "realloc", "\nvoid* wrapper(");
  check(loop, "realloc", "\nint64_t wrapper(", 3u, enc_movz_x(20u, 1u));  // non-null integer
  check(loop, "realloc", "\nint64_t wrapper(", 3u, 0xaa0103f4u);           // unknown X1
  check(loop, "realloc", "\nint64_t wrapper(", 8u, 0x2a0003f4u);           // truncated W0
  check(loop, "realloc", "\nint64_t wrapper(", 8u, 0x91002014u);           // X0 + 8
  check(split, "malloc", "\nint64_t wrapper(", 7u, enc_movz_x(0u, 42u));
  check(split, "malloc", "\nint64_t wrapper(", kNoVal, 0u, 2u);           // inferred only
  check(split, "strlen", "\nint64_t wrapper(");
  check(split, "strdup", "\nint64_t wrapper("); // pointer, but no allocator contract here
  check(split, "malloc", "\nint64_t wrapper(", 3u, 0x2a0003e9u); // MOV W9, W0 truncates X0
  check(loop, "realloc", "\nuint64_t wrapper(", kNoVal, 0u, 6u, "uint64_t");
}

// REG-POINTER-FLOW (Round 6). GCC -O0 keeps every pointer in a private
// stack slot, so the returned object survives array stores, sprintf and
// strcat. Each positive below has controls which invalidate that slot.
struct FlowPatch { uint32_t at, word; };
struct FlowCase {
  const uint32_t* words;
  uint32_t count;
  std::initializer_list<const char*> names;  // targets of BL placeholders 0, 1, ...
};

static void check_pointer_flow(const FlowCase& code, const char* expected, std::initializer_list<FlowPatch> patches = {},
                               uint8_t evidence = 6u, hex::decompiler::AbiProfile abi = {}) {
  std::vector<uint32_t> words(code.words, code.words + code.count);
  const auto target = [&](uint32_t i) { return (code.count + 64u + 4u * i) * 4ull; };
  for (const auto& p : patches) words[p.at] = p.word;
  for (uint32_t k = 0; k < code.count; ++k)
    if (words[k] >> 8u == 0x940000u)
      words[k] = enc_bl(static_cast<int32_t>(target(words[k] & 255u) / 4u - k));
  const bool pointer = std::strncmp(expected, "\nvoid* ", 7u) == 0;
  for (const auto flags : {HEX_EMIT_FLAG_NONE, HEX_EMIT_FLAG_RECOMPILE_C}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    uint32_t i = 0;
    for (const char* name : code.names) {
      CHECK(user->add_name(kBase + target(i), name, std::strlen(name)) == HEX_OK);
      CHECK(user->add_call_proto(kBase + target(i++), 0u, 9u, evidence, nullptr, 0u) == HEX_OK);
    }
    hex::decompiler::DecompSession session{};
    session.abi = &abi;
    session.emit = &out;
    session.scratch = &scratch;
    session.uctx = user.get();
    session.emit_flags = flags;
    CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words.data(), code.count, kBase, "wrapper", 7u) == HEX_OK);
    const auto& result = session.result;
    CHECK(scratch.used() == 0u);
    if (!str_contains(result.text, result.text_len, expected))
      std::fprintf(stderr, "expected %s in\n%.*s\n", expected + 1, static_cast<int>(result.text_len), result.text);
    CHECK(str_contains(result.text, result.text_len, expected));
    if (pointer) {
      CHECK(result.loss_flags == HEX_DECOMP_LOSS_NONE);
      check_hosted_library_output(result.text, result.text_len);
    }
  }
}

// REG-SAVED-ALLOCATOR-EXIT (he-162-O2/O3). A sibling B strdup
// returns a pointer, as does the local RET through a saved X20.
static void test_saved_allocator_exit() {
  const uint32_t words[] = {
      0xb40001c3u, 0xa9be7bfdu, 0xa90153f3u,  // CBZ X3,tail; save FP/LR and X19/X20
      enc_movz_x(0u, 16u), enc_bl(0), 0xaa0003f4u,  // X20 = malloc(16)
      0xb4000080u, 0x90000001u, enc_movz_w(2u, 42u), enc_bl(1),  // CBZ X0,done; sprintf
      0xaa1403e0u, 0xa94153f3u, 0xa8c27bfdu,  // done: MOV X0,X20; restore
      enc_ret(), 0x14000049u,  // B to the third import
  };
  const FlowCase saved{words, 15u, {"malloc", "sprintf", "strdup"}};
  check_pointer_flow(saved, "\nvoid* wrapper(");
  // REG-SAVED-ALLOCATOR-TEMP. Only the 64-bit null test, fixed pointer
  // parameter and pointer return can share the allocator's declaration.
  check_pointer_flow(saved, "    void* v");
  check_pointer_flow(saved, " = malloc(16);");
  check_pointer_flow(saved, "    return v");
  check_pointer_flow(saved, " = ((uint64_t)malloc(16));", {{6u, 0x34000080u}}); // CBZ W0
  check_pointer_flow(saved, " = ((uint64_t)malloc(16));", {{8u, 0xaa1403e2u}}); // variadic X2 = X20
  check_pointer_flow(saved, " = ((uint64_t)malloc(16));", {{8u, 0x91000682u}}); // X2 = X20 + 1
  check_pointer_flow(saved, "\nuint32_t wrapper(", {{5u, 0x2a0003f4u}});  // MOV W20,W0 truncates
  check_pointer_flow(saved, "\nint64_t wrapper(", {}, 2u);  // names alone
  const FlowCase scalar{words, 15u, {"malloc", "sprintf", "strlen"}};
  check_pointer_flow(scalar, "\nint64_t wrapper(");
  const FlowCase released{words, 15u, {"malloc", "free", "strdup"}};
  check_pointer_flow(released, "\nint64_t wrapper(");
}

static void test_pointer_flow() {
  // REG-BOUNDED-SPILL-INPUT (he-016-O0). The zero-based scan uses
  // [SP+8,SP+16) for the saved address and [SP+36,SP+40) for i.
  // memset and table[(unsigned char)s[i]] touch only [SP+40,SP+1064).
  static constexpr uint32_t scan[] = {
      0xa9bf7bfdu, 0x910003fdu, 0xd110c3ffu, 0xf90007e0u,  // allocate, save X0
      0xd503201fu, 0x9100a3e0u, 0x52800001u, 0xd2808002u, 0x94000000u,  // memset(SP+40, 0, 1024)
      0xb90027ffu, 0xb98027e0u, 0xf94007e1u, 0x8b000020u,  // i = 0; loop: s + i
      0x39400000u, 0x93407c03u, 0xd37ef463u, 0x9100a3e1u,  // c = s[i]; c << 2
      0xb8236820u, 0xb94027e2u, 0x11000442u, 0xb90027e2u,  // table[c] = c; ++i
      0x35fffea0u, 0x9110c3ffu, 0xa8c17bfdu, 0xd65f03c0u}; // while (c)
  const FlowCase bounded{scan, sizeof(scan) / 4u, {"memset"}};
  check_pointer_flow(bounded, "wrapper(void* a1)");
  check_pointer_flow(bounded, "wrapper(uint64_t a1", {{5u, 0x91003fe0u}, {7u, 0xd2800022u}}); // byte 15
  check_pointer_flow(bounded, "wrapper(uint64_t a1", {{16u, 0x91009fe1u}}); // table reaches byte 39
  check_pointer_flow(bounded, "wrapper(uint64_t a1", {{4u, 0xf9000083u}}); // STR X3,[X4]
  check_pointer_flow(bounded, "wrapper(uint64_t a1", {}, 2u); // unverified memset

  const char* const object = "\nvoid* wrapper(";
  const char* const integer = "\nint64_t wrapper(";
  const char* const word = "\nuint32_t wrapper(";
  hex::decompiler::AbiProfile darwin{}, swift{};
  darwin.variant = Arm64AbiVariant::DARWIN_ARM64;
  swift.swift_abi = true;
  // Every ABI without the private-frame contract keeps the fallback.
  const auto guarded = [&](const FlowCase& code, bool calls) {
    check_pointer_flow(code, object);
    if (calls) check_pointer_flow(code, integer, {}, 2u);
    check_pointer_flow(code, integer, {}, 6u, darwin);
    check_pointer_flow(code, integer, {}, 6u, swift);
  };

  // he-014-O0. [SP+64] = malloc(8 * n) holds strdup-like prefixes, and
  // [SP+56] is a temporary which realloc and free consume.
  static constexpr uint32_t split_words[] = {
      0xa9bb7bfdu, 0x910003fdu, 0xf9000bf3u, 0xf90017e0u, 0xf90013e1u, 0xf94017e0u,
      0x94000000u + 0u, 0xb90037e0u, 0xb98037e0u, 0xd37df000u, 0x94000000u + 1u, 0xf90023e0u,
      0xb94037e0u, 0x11000400u, 0x93407c00u, 0x94000000u + 1u, 0xf9001fe0u, 0xf9401fe0u,
      0x3900001fu, 0xb90033ffu, 0x1400002bu, 0xf9401fe0u, 0x94000000u + 0u, 0xf90027e0u,
      0xf94027e0u, 0x91000800u, 0xaa0003e1u, 0xf9401fe0u, 0x94000000u + 2u, 0xf9001fe0u,
      0xb98033e0u, 0xf94017e1u, 0x8b000021u, 0xf9401fe2u, 0xf94027e0u, 0x8b000040u, 0x39400021u,
      0x39000001u, 0xf94027e0u, 0x91000400u, 0xf9401fe1u, 0x8b000020u, 0x3900001fu, 0xf9401fe0u,
      0x94000000u + 0u, 0x91000402u, 0xb98033e0u, 0xd37df000u, 0xf94023e1u, 0x8b000033u,
      0xaa0203e0u, 0x94000000u + 1u, 0xf9000260u, 0xb98033e0u, 0xd37df000u, 0xf94023e1u,
      0x8b000020u, 0xf9400000u, 0xf9401fe1u, 0x94000000u + 3u, 0xb94033e0u, 0x11000400u,
      0xb90033e0u, 0xb94033e1u, 0xb94037e0u, 0x6b00003fu, 0x54fffa6bu, 0xf9401fe0u,
      0x94000000u + 4u, 0xf94013e0u, 0xb94037e1u, 0xb9000001u, 0xf94023e0u, 0xf9400bf3u,
      0xa8c57bfdu, 0xd65f03c0u};
  const FlowCase split{split_words, sizeof(split_words) / 4u, {"strlen", "malloc", "realloc", "strcpy", "free"}};
  guarded(split, true);
  check_pointer_flow(split, integer, {{67u, 0xf94023e0u}}); // free([SP+64]), the returned array
  check_pointer_flow(split, integer, {{67u, 0xf94017e0u}}); // free(incoming text)
  check_pointer_flow(split, integer, {{27u, 0xf94017e0u}}); // realloc(incoming text, n)
  check_pointer_flow(split, integer, {{27u, 0xf94023e0u}}); // realloc([SP+64], n), result unused
  check_pointer_flow(split, integer, {{19u, 0xb90047ffu}}); // str wzr,[sp,#68] overwrites the upper half
  check_pointer_flow(split, integer, {{19u, 0xf9000be0u}, {72u, 0xf9400be0u}}); // returns the temporary instead
  check_pointer_flow(split, integer, {{69u, 0x910103e0u}}); // add x0,sp,#64; str w1,[x0]
  check_pointer_flow(split, integer, {{33u, 0xf94017e2u}}); // strb w1,[incoming, x0] may reach any slot
  check_pointer_flow(split, integer, {{71u, 0xb9000020u}}); // str w0,[x1]: store through an integer
  check_pointer_flow(split, word, {{72u, 0xb94043e0u}}); // ldr w0,[sp,#64] truncates the result

  // he-015-O0. snprintf(NULL, 0, ...) only measures; sprintf writes
  // through a cursor derived from the returned allocation.
  static constexpr uint32_t join_digits[] = {
      0xa9bc7bfdu, 0x910003fdu, 0xb9001fe0u, 0x52800040u, 0xb90027e0u, 0x52800020u, 0xb9002be0u,
      0x1400000eu, 0xb9402be3u, 0x90000000u, 0x912bc002u, 0xd2800001u, 0xd2800000u,
      0x94000000u + 0u, 0x2a0003e1u, 0xb94027e0u, 0x0b010000u, 0xb90027e0u, 0xb9402be0u,
      0x11000400u, 0xb9002be0u, 0xb9402be1u, 0xb9401fe0u, 0x6b00003fu, 0x54fffe0du, 0xb98027e0u,
      0x94000000u + 1u, 0xf9001fe0u, 0xf9401fe0u, 0xf100001fu, 0x54000061u, 0xd2800000u,
      0x1400001fu, 0xf9401fe0u, 0xf9001be0u, 0x90000000u, 0x912be001u, 0xf9401be0u,
      0x94000000u + 2u, 0x93407c00u, 0xf9401be1u, 0x8b000020u, 0xf9001be0u, 0x52800020u,
      0xb9002fe0u, 0x1400000du, 0xb9402fe2u, 0x90000000u, 0x912bc001u, 0xf9401be0u,
      0x94000000u + 2u, 0x93407c00u, 0xf9401be1u, 0x8b000020u, 0xf9001be0u, 0xb9402fe0u,
      0x11000400u, 0xb9002fe0u, 0xb9402fe1u, 0xb9401fe0u, 0x6b00003fu, 0x54fffe2du, 0xf9401fe0u,
      0xa8c47bfdu, 0xd65f03c0u};
  const FlowCase digits{join_digits, sizeof(join_digits) / 4u, {"snprintf", "malloc", "sprintf"}};
  check_pointer_flow(digits, object);
  check_pointer_flow({join_digits, sizeof(join_digits) / 4u, {"snprintf", "malloc", "unknown_call"}}, integer);
  check_pointer_flow(digits, integer, {{62u, 0xf9401be0u}}); // returns the cursor [SP+48]
  check_pointer_flow(digits, integer, {{44u, 0xb9003fe0u}}); // str w0,[sp,#60], upper half of the result
  check_pointer_flow(digits, integer, {{44u, 0xf9001fffu}}); // str xzr,[sp,#56] clobbers it with NULL

  // he-028-O0. strcat returns its first argument and cannot release it.
  static constexpr uint32_t concat[] = {
      0xa9bc7bfdu, 0x910003fdu, 0xf9000fe0u, 0xb90017e1u, 0xb9002fffu, 0xb90033ffu, 0x1400000eu,
      0xb98033e0u, 0xd37df000u, 0xf9400fe1u, 0x8b000020u, 0xf9400000u, 0x94000000u + 0u,
      0x2a0003e1u, 0xb9402fe0u, 0x0b000020u, 0xb9002fe0u, 0xb94033e0u, 0x11000400u, 0xb90033e0u,
      0xb94033e1u, 0xb94017e0u, 0x6b00003fu, 0x54fffe0bu, 0xb9402fe0u, 0x11000400u, 0x93407c00u,
      0x94000000u + 1u, 0xf9001fe0u, 0xf9401fe0u, 0xf100001fu, 0x54000061u, 0xd2800000u,
      0x14000015u, 0xf9401fe0u, 0x3900001fu, 0xb90037ffu, 0x1400000cu, 0xb98037e0u, 0xd37df000u,
      0xf9400fe1u, 0x8b000020u, 0xf9400000u, 0xaa0003e1u, 0xf9401fe0u, 0x94000000u + 2u,
      0xb94037e0u, 0x11000400u, 0xb90037e0u, 0xb94037e1u, 0xb94017e0u, 0x6b00003fu, 0x54fffe4bu,
      0xf9401fe0u, 0xa8c47bfdu, 0xd65f03c0u};
  const FlowCase joined{concat, sizeof(concat) / 4u, {"strlen", "malloc", "strcat"}};
  guarded(joined, true);
  check_pointer_flow({concat, sizeof(concat) / 4u, {"strlen", "malloc", "unknown_call"}}, integer);
  check_pointer_flow(joined, integer, {{36u, 0xf9001fffu}});
  check_pointer_flow(joined, integer, {{44u, 0x910103e0u}}); // strcat(SP + 64, s): a frame address

  // he-068-O0. The out parameter is returned after [X0] and [X0,#4]
  // have been stored. Skipping [X0] leaves X0 + 4 unconstrained.
  static constexpr uint32_t min_even[] = {
      0xd100c3ffu, 0xf9000fe0u, 0xb90017e1u, 0xf90007e2u, 0x12b00000u, 0xb90027e0u, 0x12800000u,
      0xb9002be0u, 0xb9002fffu, 0x1400001fu, 0xb9802fe0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000020u,
      0xb9400000u, 0x12000000u, 0x7100001fu, 0x54000281u, 0xb9802fe0u, 0xd37ef400u, 0xf9400fe1u,
      0x8b000020u, 0xb9400000u, 0xb94027e1u, 0x6b00003fu, 0x5400008cu, 0xb9402be0u, 0x3100041fu,
      0x54000121u, 0xb9802fe0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000020u, 0xb9400000u, 0xb90027e0u,
      0xb9402fe0u, 0xb9002be0u, 0xb9402fe0u, 0x11000400u, 0xb9002fe0u, 0xb9402fe1u, 0xb94017e0u,
      0x6b00003fu, 0x54fffbebu, 0xb9402be0u, 0x3100041fu, 0x54000061u, 0xd2800000u, 0x14000009u,
      0xf94007e0u, 0xb94027e1u, 0xb9000001u, 0xf94007e0u, 0x91001000u, 0xb9402be1u, 0xb9000001u,
      0xf94007e0u, 0x9100c3ffu, 0xd65f03c0u};
  const FlowCase out_pair{min_even, sizeof(min_even) / 4u, {}};
  guarded(out_pair, false);
  check_pointer_flow(out_pair, integer, {{51u, 0xb9000401u}});  // str w1,[x0,#4]
  check_pointer_flow(out_pair, integer, {{51u, 0xd503201fu}});
  check_pointer_flow(out_pair, integer, {{4u, 0xb9000fe1u}});   // str w1,[sp,#12] over the saved X2
  check_pointer_flow(out_pair, integer, {{51u, 0xb8215801u}});  // str w1,[x0,w1,uxtw #2]
  check_pointer_flow(out_pair, integer, {{56u, 0xb9400be0u}});  // ldr w0,[sp,#8]

  // he-012-O0. Either a literal or an element of the input array is
  // returned. The element is an address because strlen reads it.
  static constexpr uint32_t longest[] = {
      0xa9bc7bfdu, 0x910003fdu, 0xf9000fe0u, 0xb90017e1u, 0x90000000u, 0x912ee000u, 0xf9001fe0u,
      0xb9002fffu, 0xb90033ffu, 0x14000017u, 0xb98033e0u, 0xd37df000u, 0xf9400fe1u, 0x8b000020u,
      0xf9400000u, 0x94000000u + 0u, 0xb90037e0u, 0xb94037e1u, 0xb9402fe0u, 0x6b00003fu,
      0x5400012du, 0xb98033e0u, 0xd37df000u, 0xf9400fe1u, 0x8b000020u, 0xf9400000u, 0xf9001fe0u,
      0xb94037e0u, 0xb9002fe0u, 0xb94033e0u, 0x11000400u, 0xb90033e0u, 0xb94033e1u, 0xb94017e0u,
      0x6b00003fu, 0x54fffcebu, 0xf9401fe0u, 0xa8c47bfdu, 0xd65f03c0u};
  const FlowCase element{longest, sizeof(longest) / 4u, {"strlen"}};
  guarded(element, true);
  check_pointer_flow(element, integer, {{28u, 0xb9003fe0u}});  // str w0,[sp,#60] over the saved element
  check_pointer_flow(element, integer, {{15u, 0xd503201fu}});  // never dereferenced

  // The flow also covers functions above the 64-block limit of the
  // specialized proofs. A single free on one of 50 paths refutes it.
  std::vector<uint32_t> wide{0xa9be7bfdu, 0x910003fdu, 0xb90017e0u, enc_movz_x(0u, 64u), 0x94000000u, 0xf9000fe0u};
  for (uint32_t i = 0; i < 50u; ++i)
    wide.insert(wide.end(), {0xb94017e0u, 0x34000060u, 0xf9400fe0u, 0x3900001fu | (i << 10u)}); // cbz w0,+3; strb wzr,[x0,#i]
  wide.insert(wide.end(), {0xf9400fe0u, 0xa8c27bfdu, enc_ret()});
  const FlowCase long_case{wide.data(), static_cast<uint32_t>(wide.size()), {"malloc", "free"}};
  check_pointer_flow(long_case, object);
  check_pointer_flow(long_case, integer, {{6u + 4u * 25u + 3u, 0x94000001u}});

  // REG-ELEMENT-OVERWRITE. {42} or a second input replaces the element
  // which LDR W9,[X8] dereferenced. The function returns an integer.
  static constexpr uint32_t overwrite[] = {
      0xf9400008u, 0xb9400109u, 0xd503201fu, 0xd280054au, 0xf900000au, 0xf9400000u, 0xd65f03c0u};
  const FlowCase replaced{overwrite, sizeof(overwrite) / 4u, {"unknown_call"}};
  check_pointer_flow(replaced, integer);
  check_pointer_flow(replaced, integer, {{4u, 0xf900002au}});  // str x10,[x1], possibly the same array
  check_pointer_flow(replaced, integer, {{4u, 0xf8216802u}});  // str x2,[x0,x1]
  check_pointer_flow(replaced, integer, {{4u, 0x3900002au}});  // strb w10,[x1]
  check_pointer_flow(replaced, object, {{4u, 0xd503201fu}});

  // REG-ELEMENT-UNIFORM. struct { char* name; int64_t id; }: the use of
  // [X0] proves nothing about [X0, W1, SXTW #3].
  static constexpr uint32_t pair_words[] = {0xf9400008u, 0xb9400109u, 0xf861d800u, 0xd65f03c0u};
  const FlowCase hetero{pair_words, sizeof(pair_words) / 4u, {}};
  check_pointer_flow(hetero, integer);
  check_pointer_flow(hetero, integer, {{0u, 0xf861d808u}, {2u, 0xf9400000u}});  // the other way round
  check_pointer_flow(hetero, integer, {{0u, 0xf861d808u}, {2u, 0xf862d800u}});  // a[w1] and a[w2]
  check_pointer_flow(hetero, integer, {{1u, 0xf861d809u}, {2u, 0xf9400000u}});  // a[w1] is no address
  check_pointer_flow(hetero, object, {{0u, 0xf861d808u}});                      // a[w1] twice
  check_pointer_flow(element, integer, {{21u, 0xb9802fe0u}});  // he-012-O0 returning a[best], not a[i]

  // REG-RELEASED-INPUT. Free or realloc may end the lifetime of the
  // result, including copies in callee-saved registers and private slots.
  static constexpr uint32_t saved[] = {
      0xa9bf7bf3u, 0xaa0003f3u, 0x94000000u, 0xaa1303e0u, 0xa8c17bf3u, 0xd65f03c0u};
  check_pointer_flow({saved, sizeof(saved) / 4u, {"free"}}, "\nint64_t wrapper(void* a1)");
  static constexpr uint32_t spilled[] = {
      0xf81e0ffeu, 0xf90007e0u, 0x94000000u, 0xf94007e0u, 0xf84207feu, 0xd65f03c0u};
  check_pointer_flow({spilled, sizeof(spilled) / 4u, {"free"}}, integer);
  static constexpr uint32_t conditional[] = {
      0xa9bf7bf3u, 0xaa0003f3u, 0x34000041u, 0x94000000u, 0xaa1303e0u, 0xa8c17bf3u, 0xd65f03c0u};
  check_pointer_flow({conditional, sizeof(conditional) / 4u, {"free"}}, integer);
  check_pointer_flow({conditional, sizeof(conditional) / 4u, {"realloc"}}, integer, {{2u, 0xd2800101u}});
  static constexpr uint32_t alias[] = {
      0xa9bf7bf3u, 0xaa0103f3u, 0xb9400028u, 0x94000000u, 0xaa1303e0u, 0xa8c17bf3u, 0xd65f03c0u};
  check_pointer_flow({alias, sizeof(alias) / 4u, {"free"}}, integer);  // q may alias p
  static constexpr uint32_t separate[] = {
      0xa9bf7bf3u, 0xaa0003f3u, 0x340000a1u, 0x94000000u, 0xd2800000u, 0xa8c17bf3u, 0xd65f03c0u,
      0xaa1303e0u, 0xa8c17bf3u, 0xd65f03c0u};
  check_pointer_flow({separate, sizeof(separate) / 4u, {"free"}}, object);  // free path returns NULL
  static constexpr uint32_t local[] = {
      0xa9bf7bf3u, 0xaa0003f3u, 0xb9400008u, 0xd2800100u, 0x94000000u, 0x94000001u, 0xaa1303e0u,
      0xa8c17bf3u, 0xd65f03c0u};
  check_pointer_flow({local, sizeof(local) / 4u, {"malloc", "free"}}, object);
  static constexpr uint32_t store_after[] = {
      0xa9bf7bf3u, 0xaa0103f3u, 0x94000000u, 0x52800028u, 0xb9000268u, 0xd2800000u, 0xa8c17bf3u, 0xd65f03c0u};
  check_pointer_flow({store_after, sizeof(store_after) / 4u, {"free"}}, "wrapper(void* a1, uint32_t* a2)");

  // REG-RESIZE-LOOP. Each iteration replaces the private slot with
  // realloc([SP+16], 8). The last result has the same site as the first.
  static constexpr uint32_t resize[] = {
      0xa9be7bf3u, 0xd2800073u, 0xf9000bffu, 0xf9400be0u, 0xd2800101u, 0x94000000u,
      0xf9000be0u, 0xf1000673u, 0x54ffff61u, 0xf9400be0u, 0xa8c27bf3u, 0xd65f03c0u};
  check_pointer_flow({resize, sizeof(resize) / 4u, {"realloc"}}, object);

  // REG-ELEMENT-RELOAD. Both copies of LDR X11,[SP,#8]; LDR W9,[SP]
  // compute a[i]. A write to i between them invalidates the dereference
  // of the first element as evidence about the second.
  static constexpr uint32_t reload[] = {
      0xd10043ffu, 0xf90007e0u, 0xb90003ffu, 0xf94007ebu, 0xb94003e9u, 0xf869d968u, 0xb940010au,
      0x5280002cu, 0xb90003ecu, 0xf94007ebu, 0xb94003e9u, 0xf869d960u, 0x910043ffu, 0xd65f03c0u};
  const FlowCase indexed{reload, sizeof(reload) / 4u, {}};
  check_pointer_flow(indexed, integer);  // mov w12,1; str w12,[sp]
  check_pointer_flow(indexed, integer, {{7u, 0xd503201fu}, {8u, 0xb90003eau}});  // str w10,[sp]
  check_pointer_flow(indexed, integer, {{7u, 0x34000041u}});  // cbz w1 skips the write
  check_pointer_flow(indexed, integer, {{7u, 0x910043ffu}, {8u, 0xd10043ffu}});  // drop and reuse frame
  check_pointer_flow(indexed, integer, {{8u, 0x39000fecu}});  // strb w12,[sp,#3] overlaps i
  check_pointer_flow(indexed, object, {{8u, 0xb90007ecu}});   // str w12,[sp,#4] is adjacent
  check_pointer_flow(indexed, object, {{8u, 0xd503201fu}});
  // REG-ELEMENT-BACKEDGE. First dereference a[0]. In a two-iteration
  // loop read a[i], store the countdown at SP, then SUBS and B.PL.
  // The next iteration can return a[1], for which we have no evidence.
  // Writing the adjacent word at SP+4 instead keeps both reads at a[0].
  static constexpr uint32_t reload_loop[] = {
    0xd10043ffu, 0xf90007e0u, 0xb90003ffu, 0xf94007ebu, 0xb94003e9u, 0xf869d968u, 0xb940010au,
    0x5280002cu, 0xf94007ebu, 0xb94003e9u, 0xf869d960u, 0xb90003ecu, 0x7100058cu, 0x54ffff65u,
    0x910043ffu, 0xd65f03c0u};
  const FlowCase indexed_loop{reload_loop, sizeof(reload_loop) / 4u, {}};
  check_pointer_flow(indexed_loop, object, {{11u, 0xb90007ecu}});
  check_pointer_flow(indexed_loop, integer);

  // The two loads occur in disjoint arms. Neither dominates the other.
  static constexpr uint32_t arms[] = {
      0xd10043ffu, 0xf90007e0u, 0xb90003ffu, 0x34000101u, 0xf94007ebu, 0xb94003e9u, 0xf869d968u,
      0xb940010au, 0xd2800000u, 0x910043ffu, 0xd65f03c0u, 0xf94007ebu, 0xb94003e9u, 0xf869d960u,
      0x910043ffu, 0xd65f03c0u};
  check_pointer_flow({arms, sizeof(arms) / 4u, {}}, integer);

  // REG-FRAME-STORE-ANY. X9 is X0 or SP + W1. The store reaches the
  // array or the frame, and neither can be ignored.
  static constexpr uint32_t either_words[] = {
      0xd10083ffu, 0xf9400008u, 0xb9400109u, 0xaa0003e9u, 0x35000041u, 0x8b2143e9u, 0xd280054au,
      0xf900012au, 0xf9400000u, 0x910083ffu, 0xd65f03c0u};
  const FlowCase either{either_words, sizeof(either_words) / 4u, {}};
  check_pointer_flow(either, integer);

  // REG-ABSOLUTE-CONSTANT. W1 != 0 returns 0x10000 or 0xdeadbeef.
  static constexpr uint32_t constant[] = {
      0x35000061u, 0xb9400009u, 0xd65f03c0u, 0xd2a00020u, 0xd503201fu, 0xd65f03c0u};
  const FlowCase absolute{constant, sizeof(constant) / 4u, {}};
  check_pointer_flow(absolute, integer);
  check_pointer_flow(absolute, integer, {{3u, 0xd297dde0u}, {4u, 0xf2bbd5a0u}});
  check_pointer_flow(absolute, integer, {{3u, 0xb26003e0u}});  // orr x0,xzr,#0x100000000
  check_pointer_flow(absolute, integer, {{3u, 0x92a00020u}});  // movn x0,#1,lsl #16
  check_pointer_flow(absolute, object, {{3u, 0xd2800000u}});
}

// REG-FRESH-CALL-PC. The call instruction and the decoded BL must be the
// same instruction. A PC of base + 6 or base - 4 cannot certify one.
static void test_fresh_return_call_pc() {
  const uint32_t words[] = {0xa9bf7bfdu, enc_bl(63), 0xa8c17bfdu, enc_ret()};
  const uint64_t target = kBase + 256u;
  DecInsn dec[4]{};
  for (uint32_t k = 0; k < 4u; ++k) dec[k].pc = kBase + 4u * k;
  dec[1].kind = DEC_BL;
  dec[1].target_addr = target;
  IrInst insts[1]{};
  insts[0].op = OP_CALL;
  insts[0].imm = target;
  uint8_t reachable[1]{1u};
  uint32_t blocks[4]{},  starts[1]{0u}, ends[1]{4u}, preds[2]{0u, 0u};
  SsaFunction fn{};
  fn.base_addr = kBase;
  fn.word_count = 4u;
  fn.num_blocks = 1u;
  fn.num_insts = 1u;
  fn.insts = insts;
  fn.dec = dec;
  fn.insn_to_blk = blocks;
  fn.blk_start = starts;
  fn.blk_end = ends;
  fn.pred_off = preds;
  fn.cfg.reachable_mask = reachable;
  SsaCallSite site{};
  site.target = target;
  site.has_proto = site.library_proto = true;
  site.ret_value_count = 1u;
  site.abi.call_target = target;
  site.abi.ret.kind = hex::decomp::ir::CallReturnKind::GPR1;
  site.abi.gp_ret_mask = 1u;
  SsaCallAbiTable table{};
  table.sites = &site;
  table.count = 1u;
  const char* name = "malloc";
  const uint32_t len = 6u;
  const auto verified = [](const SsaCallSite&, hex::StringView) { return true; };
  const auto fresh = [&](uint64_t pc) {
    insts[0].pc = pc;
    return detail::fresh_register_return(fn, words, table, &name, &len, verified, 0u, false);
  };
  CHECK(fresh(kBase + 4u));
  CHECK(!fresh(kBase + 5u));
  CHECK(!fresh(kBase + 6u));
  CHECK(!fresh(kBase));
  CHECK(!fresh(kBase - 4u));
  dec[1].pc += 8u; // a decoded BL belonging to another address
  CHECK(!fresh(kBase + 4u));
}

// REG-RETURN-POINTER-JOIN. A resize loop carries X19 through a header
// PHI. The elements are mutable char pointers only if both allocator
// results and every indexed store have compatible, verified evidence.
static void test_joined_library_pointers() {
  constexpr uint8_t verified = 6u;
  enum class Variant { Loop, TypedRegister, SplitOrigins };
  const auto check = [](uint32_t store, uint32_t result, uint8_t producer_flags,
                        const char* resize, const char* declared, const char* want,
                        uint32_t flags = HEX_EMIT_FLAG_NONE, uint32_t extra = 0xb4ffff74u,
                        Variant variant = Variant::Loop) {
    uint32_t words[] = {
        0xa9bd7bfdu, 0xa90153f3u, 0xf90013f5u,  // save frame and X19..21
        0xaa0003f5u, 0xaa0103f4u,                // X21 = string, X20 = count
        enc_movz_x(0u, 64u), enc_bl(64 - 6), 0xaa0003f3u,  // X19 = malloc(64)
        0xb4000174u, 0xd1000694u,                // if (!X20) goto done; --X20
        0xaa1503e0u, enc_bl(68 - 11), store,    // X0 = strdup(X21); store X0
        extra,                                   // normally cbz X20, loop
        0xaa1303e0u, enc_movz_x(1u, 64u), enc_bl(72 - 16),
        0xaa0003f3u, 0x17fffff6u,                // X19 = realloc(X19, 64); b loop
        result, 0xf94013f5u, 0xa94153f3u, 0xa8c37bfdu, enc_ret(),
    };
    if (variant == Variant::SplitOrigins) {
      // The empty arm returns a second malloc, never written through.
      words[8] = 0xb40000d4u;   // cbz X20, second
      words[13] = 0x14000006u; // b done
      words[14] = enc_movz_x(0u, 64u);
      words[15] = 0xd503201fu;
      words[16] = enc_bl(64 - 16);
      words[18] = 0xd503201fu;
    }
    hex::Arena emit, scratch;
    emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    user->reset();
    const char* names[] = {"malloc", "strdup", resize};
    for (uint32_t i = 0u; i < 3u; ++i) {
      const uint64_t target = kBase + 256u + i * 16u;
      CHECK(user->add_name(target, names[i], std::strlen(names[i])) == HEX_OK);
      CHECK(user->add_call_proto(target, 0u, 9u, i == 1u ? producer_flags : verified,
                                 nullptr, 0u) == HEX_OK);
    }
    if (variant == Variant::TypedRegister) CHECK(user->add_var_type("x19", 3u, "uint64_t", 8u) == HEX_OK);
    if (declared) CHECK(user->set_func("wrapper", 7u, declared, std::strlen(declared)) == HEX_OK);
    hex::decompiler::DecompSession session{};
    session.emit = &emit;
    session.scratch = &scratch;
    session.uctx = user.get();
    session.emit_flags = flags;
    CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words, sizeof(words) / sizeof(*words), kBase, "wrapper", 7u) == HEX_OK);
    CHECK(str_contains(session.result.text, session.result.text_len, want));
    if (std::strcmp(want, "\nchar** wrapper(") == 0) {
      const auto& output = session.result;
      check_hosted_library_output(output.text, output.text_len);
      // A caller reading char* must not alias a uint64_t store, even
      // when both types share the same machine representation.
      CHECK(str_contains(output.text, output.text_len, "*(char**)"));
      CHECK(str_contains(output.text, output.text_len, " = (char*)"));
      CHECK(str_contains(output.text, output.text_len, "return (char**)"));
    }
  };
  constexpr uint32_t store = 0xf8347a60u;  // str X0, [X19, X20, lsl #3]
  constexpr uint32_t result = 0xaa1303e0u; // mov X0, X19
  check(store, result, verified, "realloc", nullptr, "\nchar** wrapper(");
  check(store, result, verified, "realloc", nullptr, "\nchar** wrapper(", HEX_EMIT_FLAG_RECOMPILE_C);
  check(store, result, verified, "realloc", "uint64_t", "\nuint64_t wrapper(");
  check(store, result, 2u, "realloc", nullptr, "\nint64_t wrapper(");
  check(store, result, verified, "strlen", nullptr, "\nint64_t wrapper(");
  check(store, result, verified, "opaque", nullptr, "\nint64_t wrapper(");
  check(0xb8347a60u, result, verified, "realloc", nullptr, "\nint64_t wrapper(");
  // A saved alias or an additional non-pointer element invalidates the observation.
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xf90002b3u);  // str X19, [X21]
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xf8347a74u);  // str X20, [X19, X20, lsl #3]
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xb4ffff74u, Variant::TypedRegister);
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xb8347a60u);  // mixed STR X0 and STR W0
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xaa1303f5u);  // X21 keeps a stale alias across realloc
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xb4ffff14u);  // cbz X20, fresh allocation
  check(store, result, verified, "realloc", nullptr, "\nint64_t wrapper(",
        HEX_EMIT_FLAG_NONE, 0xd503201fu, Variant::SplitOrigins);
  check(store, 0x2a1303e0u, verified, "realloc", nullptr, "\nuint32_t wrapper(");
}

// REG-IR-LIBC-PROTOTYPES: BL malloc used to emit "extern uint64_t malloc();"
// and BL printf "extern uint32_t printf(void*, ...);", both conflicting with
// the hosted C headers. User declarations with identical names take priority.
static void test_known_c_library_declarations() {
  test_joined_library_pointers();
  struct Input {
    const char* name;
    const char* declaration;
  };
  const Input cases[] = {
      {"malloc", "extern void* malloc(__SIZE_TYPE__);"},
      {"calloc", "extern void* calloc(__SIZE_TYPE__, __SIZE_TYPE__);"},
      {"realloc", "extern void* realloc(void*, __SIZE_TYPE__);"},
      {"free", "extern void free(void*);"},
      {"strlen", "extern __SIZE_TYPE__ strlen(const char*);"},
      {"printf", "extern int32_t printf(const char*, ...);"},
      {"puts", "extern int32_t puts(const char*);"},
      {"memcmp", "extern int32_t memcmp(const void*, const void*, __SIZE_TYPE__);"},
      {"memcpy", "extern void* memcpy(void*, const void*, __SIZE_TYPE__);"},
      // REG-ELF-LIBC-SIGNATURES. Compare the real declarations against
      // hosted C headers and the unverified same-name controls below.
      {"strdup", "extern char* strdup(const char*);"},
      {"strndup", "extern char* strndup(const char*, __SIZE_TYPE__);"},
      {"strchr", "extern char* strchr(const char*, int32_t);"},
      {"strrchr", "extern char* strrchr(const char*, int32_t);"},
      {"strstr", "extern char* strstr(const char*, const char*);"},
      {"strcat", "extern char* strcat(char*, const char*);"},
      {"stpcpy", "extern char* stpcpy(char*, const char*);"},
      {"memchr", "extern void* memchr(const void*, int32_t, __SIZE_TYPE__);"},
      {"sprintf", "extern int32_t sprintf(char*, const char*, ...);"},
      {"snprintf", "extern int32_t snprintf(char*, __SIZE_TYPE__, const char*, ...);"},
      {"__ctype_b_loc", "extern const uint16_t** __ctype_b_loc(void);"},
      {"__ctype_tolower_loc", "extern const int32_t** __ctype_tolower_loc(void);"},
      {"__ctype_toupper_loc", "extern const int32_t** __ctype_toupper_loc(void);"},
  };
  for (auto& c : cases) {
    const uint32_t words[] = {0xA9BF7BFDu, enc_bl(16), 0xA8C17BFDu, enc_ret()};
    struct Context { const char* name; bool library; TypeDesc args[8]; };
    Context ctx{c.name, true, {}};
    SsaCallProtoLookup protos{};
    protos.user = &ctx;
    protos.resolve = [](void* u, uint64_t, uint32_t, CallPrototype* out) {
      auto& c = *static_cast<Context*>(u);
      // An unverified symbol may have the same coarse ABI as a library call.
      return hex::decompiler::passes::resolve_known_library_call_proto(c.name, out, c.args, 8u, c.library);
    };
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 4u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.emit_stdint_header = true;
    in.callee_name = [](void* u, uint64_t, uint32_t* len) {
      auto& c = *static_cast<Context*>(u);
      *len = static_cast<uint32_t>(std::strlen(c.name));
      return c.name;
    };
    in.callee_name_user = &ctx;
    in.protos = &protos;
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.text && str_contains(res.text, res.text_len, c.declaration));
    check_hosted_library_output(res.text, res.text_len);
    ctx.library = false;
    out.reset();
    scratch.reset();
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.text && !str_contains(res.text, res.text_len, c.declaration));
  }
}

static void test_bare_symbol_spelling_does_not_fabricate_prototype() {
  // A bare symbol spelling (e.g. "j_free" / "free") is NOT
  // proof of an imported runtime declaration. A sibling tail branch with only a
  // callee_name callback must stay conservative (identical to "normal_helper"),
  // while attaching an explicit in.protos int64_t prototype publishes int64_t with loss 0.
  const uint32_t tail_words[] = {
      0x14000010u,  // 0: b target (+64)
  };
  const uint64_t target_addr = kBase + 16u * 4u;
  auto run_named = [&](const char* name, const SsaCallProtoLookup* protos, IrV2Result* res) -> HexStatus {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = tail_words;
    in.word_count = 1u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.callee_name = [](void* u, uint64_t, uint32_t* len) -> const char* {
      const char* s = static_cast<const char*>(u);
      if (len) *len = static_cast<uint32_t>(std::strlen(s));
      return s;
    };
    in.callee_name_user = const_cast<char*>(name);
    in.protos = protos;
    return decompile_arm64_ir_v2(out, scratch, in, res);
  };
  IrV2Result r_neutral{}, r_lookalike{}, r_proto{};
  const HexStatus st_neutral = run_named("normal_helper", nullptr, &r_neutral);
  const HexStatus st_lookalike = run_named("j_free", nullptr, &r_lookalike);
  CHECK(st_neutral == st_lookalike);
  CHECK(r_neutral.loss_flags == r_lookalike.loss_flags);
  CHECK(r_lookalike.loss_flags != 0u);

  auto resolve_i64 = [](void* u, uint64_t target, uint32_t, CallPrototype* out) -> bool {
    if (!out || target != *static_cast<const uint64_t*>(u)) return false;
    static hex::abi::TypeDesc arg0{};
    arg0.type_name = "int64_t";
    arg0.bits = 64u;
    arg0.bytes = 8u;
    arg0.has_explicit_bytes = true;
    arg0.alignment = 8u;
    arg0.is_signed = hex::abi::TriBool::TRUE_VAL;
    out->has_args = true;
    out->arg_count = 1u;
    out->args = &arg0;
    out->has_return = true;
    out->ret = arg0;
    return true;
  };
  SsaCallProtoLookup p_lookup{};
  p_lookup.resolve = resolve_i64;
  p_lookup.user = const_cast<uint64_t*>(&target_addr);
  CHECK(run_named("j_free", &p_lookup, &r_proto) == HEX_OK);
  CHECK(r_proto.loss_flags == 0u);
  CHECK(r_proto.text != nullptr && str_contains(r_proto.text, r_proto.text_len, "int64_t"));
  CHECK(str_contains(r_proto.text, r_proto.text_len, "return j_free("));
}


static void test_zero_register_branch_prunes_opaque_return_arm() {
  // Explicitly impossible return-arm evidence must not make a real GP
  // return ambiguous. Dynamic conditions must keep the opaque arm.
  auto run = [&](uint32_t branch, bool constant_on_taken, bool must_emit) {
    const uint32_t words[] = {
        0xA9BF7BFDu, branch, constant_on_taken ? enc_bl(16) : 0xD2800020u,
        0x14000002u, constant_on_taken ? 0xD2800020u : enc_bl(16),
        0xA8C17BFDu, enc_ret(),
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (must_emit) {
      CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr);
      CHECK(str_contains(res.text, res.text_len, "return 1"));
      CHECK(!str_contains(res.text, res.text_len, "target("));
    } else {
      CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      CHECK(str_contains(res.text, res.text_len, "target("));
    }
  };
  run(0xB400007Fu, true, true);   // cbz xzr, +12
  run(0x3500007Fu, false, true);  // cbnz wzr, +12
  run(0xB608007Fu, true, true);   // tbz xzr, #33, +12
  run(0xB708007Fu, false, true);  // tbnz xzr, #33, +12
  run(0xB4000060u, true, false);  // cbz x0, +12
  run(0xB7080060u, false, false); // tbnz x0, #33, +12
}

static void test_local_movz_branch_prunes_opaque_return_arm() {
  auto run = [&](uint32_t def, uint32_t branch, bool taken, bool must_emit, bool bypass = false) {
    const uint32_t words[] = {
        0xA9BF7BFDu,
        bypass ? 0xB4000040u : 0xD503201Fu,  // cbz x0,+8 enters at the tested branch
        def, branch, taken ? enc_bl(16) : 0xD2800020u, 0x14000002u,
        taken ? 0xD2800020u : enc_bl(16), 0xA8C17BFDu, enc_ret(),
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (must_emit) {
      CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr);
      CHECK(str_contains(res.text, res.text_len, "return 1"));
      CHECK(!str_contains(res.text, res.text_len, "target("));
    } else {
      CHECK(status == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      CHECK(str_contains(res.text, res.text_len, "target("));
    }
  };
  run(0x52800001u, 0x34000061u, true, true);   // MOVZ W1,#0; CBZ W1
  run(0xD2C00021u, 0x34000061u, true, true);   // MOVZ X1,#1,LSL#32; CBZ W1
  run(0xD2C00021u, 0xB5000061u, true, true);   // same X1; CBNZ X1
  run(0xD2C00021u, 0xB4000061u, false, true);  // same X1; CBZ X1
  run(0x52A00021u, 0xB6080061u, true, true);   // MOVZ W1,#1,LSL#16; TBZ X1,#33
  run(0xD2C00041u, 0xB7080061u, true, true);   // MOVZ X1,#2,LSL#32; TBNZ X1,#33
  run(0x52800002u, 0x34000061u, true, false);  // W1 is not defined by MOVZ W2
  run(0x52800001u, 0x34000061u, true, false, true);  // another entry can bypass MOVZ
  // Explicit competing FP return arm alongside unpruned opaque call MUST still
  // set HEX_DECOMP_LOSS_UNSUPPORTED_INSN in Display and fail closed in Recompile.
  {
    const uint32_t words[] = {
        0xA9BF7BFDu, 0xD503201Fu, 0x52800002u, 0x34000061u,
        enc_bl(16), 0x14000002u, 0x1E6E1000u /* fmov d0, #1.0 */,
        0xA8C17BFDu, enc_ret(),
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    IrV2Result disp{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &disp) == HEX_OK);
    CHECK((disp.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result rec{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &rec) == HEX_ERR_UNSUPPORTED);
    CHECK((rec.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  }
}


// Split exits: local D0 constant is independent, the other exit's D0
// arithmetic depends on an opaque call and is not safe to show separately.
static void test_display_local_fp_with_other_call_exit() {
  const uint32_t words[] = {
      0xA9BF7BFDu, 0xD503201Fu, 0x52800002u, 0x340000A1u,
      enc_bl(16), 0x1E602800u, 0xA8C17BFDu, enc_ret(),
      0x1E6E1000u, 0xA8C17BFDu, enc_ret(),
  };
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.callee_name = resolve_tail_target;
  in.output_intent = IrV2OutputIntent::Display;
  IrV2Result disp{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &disp) == HEX_OK);
  CHECK(disp.validate.ambiguous_return);
  const char* marker = std::strstr(disp.text, "__possible_fp_return(1.0)");
  CHECK(marker && !std::strstr(marker + 1, "__possible_fp_return("));
  // The forward declaration also contains the helper name; only count
  // emitted statements in the function body.
  const char* body = std::strchr(disp.text, '{');
  CHECK(body && std::strstr(body, "__possible_fp_return(") == marker);
  out.reset();
  scratch.reset();
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result rec{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &rec) == HEX_ERR_UNSUPPORTED);
}

// #10016: five doublings reuse six SSA nodes. Expanded as a tree this
// would consume 63 visits and lose a local candidate at an unrelated exit.
static void test_display_shared_scalar_graph() {
  const uint32_t words[] = {
      0xA9BF7BFDu, 0xD503201Fu, 0x52800002u, 0x340000A1u,
      enc_bl(16), 0x1E602800u, 0xA8C17BFDu, enc_ret(),
      0x1E6E1000u, 0x1E61C000u,  // fmov d0,#1; fsqrt d0,d0
      0x1E602800u, 0x1E602800u, 0x1E602800u, 0x1E602800u, 0x1E602800u,
      0xA8C17BFDu, enc_ret(),
  };
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.callee_name = resolve_tail_target;
  in.output_intent = IrV2OutputIntent::Display;
  IrV2Result r{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK);
  CHECK(r.validate.ambiguous_return);
  const char* body = body_text(r.text);
  CHECK(body && std::strstr(body, "sqrt(1.0)") && std::strstr(body, "__possible_fp_return("));
  out.reset();
  scratch.reset();
  in.output_intent = IrV2OutputIntent::Recompile;
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_ERR_UNSUPPORTED);
}

static void test_display_local_fneg_with_other_call_exit() {
  const uint32_t original[] = {
      0xA9BF7BFDu, 0xD503201Fu, 0x52800002u, 0x340000A1u,
      enc_bl(16), 0x1E602800u, 0xA8C17BFDu, enc_ret(),
      0x1E6E1000u, 0x1E614000u, 0xA8C17BFDu, enc_ret(),
  };
  for (bool local : {true, false}) {
    uint32_t words[sizeof(original) / sizeof(original[0])];
    std::memcpy(words, original, sizeof(original));
    if (!local) words[9] = 0x1E614020u; // fneg d0, d1: incoming register is not local evidence.
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.callee_name = resolve_tail_target;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result disp{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &disp) == HEX_OK);
    CHECK(disp.validate.ambiguous_return);
    const char* body = std::strchr(disp.text, '{');
    CHECK(body && std::strstr(body, "target("));
    const char* marker = std::strstr(body, "__possible_fp_return(");
    if (local) {
      CHECK(marker && std::strstr(marker, "__possible_fp_return(-1.0)") == marker);
      CHECK(!std::strstr(marker + 1, "__possible_fp_return("));
    } else {
      CHECK(!marker);
    }

    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result rec{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &rec) == HEX_ERR_UNSUPPORTED);
  }
}

static void test_declared_return_multiword_int_func_vec_and_cgfloat() {
  const uint32_t fp_fn[] = {
      0x1E612800u,  // fadd d0, d0, d1
      0xD65F03C0u,  // ret
  };
  auto run_with_ret = [&](const char* ret_ty) -> HexStatus {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    if (uctx->set_func("f", 1u, ret_ty, static_cast<uint32_t>(std::strlen(ret_ty))) != HEX_OK) return HEX_ERR_INVALID_ARG;
    IrV2Inputs in{};
    in.words = fp_fn;
    in.word_count = 2u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    return decompile_arm64_ir_v2(out, scratch, in, &res);
  };
  // Multi-word C integer return on double-returning function MUST be rejected.
  CHECK(run_with_ret("long int") == HEX_ERR_UNSUPPORTED);
  CHECK(run_with_ret("unsigned long int") == HEX_ERR_UNSUPPORTED);
  CHECK(run_with_ret("long long int") == HEX_ERR_UNSUPPORTED);
  CHECK(run_with_ret("short int") == HEX_ERR_UNSUPPORTED);
  // Function pointer (TypeKind::FUNC) and SIMD vector (TypeKind::VEC) MUST be rejected.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, nullptr, 0u) == HEX_OK);
    std::memcpy(uctx->ret_type, "void (*)(int)", 14u);
    uctx->ret_type_len = 13u;
    IrV2Inputs in{};
    in.words = fp_fn;
    in.word_count = 2u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
  CHECK(run_with_ret("float32x4_t") == HEX_ERR_UNSUPPORTED);
  // Known Apple FP aliases (including leading/trailing C qualifiers) MUST match F64.
  CHECK(run_with_ret("CGFloat") == HEX_OK);
  CHECK(run_with_ret("const CGFloat") == HEX_OK);
  CHECK(run_with_ret("CGFloat const") == HEX_OK);
  CHECK(run_with_ret("const CFTimeInterval") == HEX_OK);
  CHECK(run_with_ret("CFTimeInterval const") == HEX_OK);
  CHECK(run_with_ret("const Float32") == HEX_ERR_UNSUPPORTED);
  // Reverse direction: GP return annotated with known Apple FP alias MUST be rejected.
  {
    const uint32_t gp_fn[] = {
        0x91000400u,  // add x0, x0, #1
        0xD65F03C0u,  // ret
    };
    auto run_gp_with_ret = [&](const char* ret_ty) -> HexStatus {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
      if (uctx->set_func("g", 1u, ret_ty, static_cast<uint32_t>(std::strlen(ret_ty))) != HEX_OK) {
        return HEX_ERR_INVALID_ARG;
      }
      IrV2Inputs in{};
      in.words = gp_fn;
      in.word_count = 2u;
      in.base_addr = kBase;
      in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
      in.user_ctx = uctx.get();
      IrV2Result res{};
      return decompile_arm64_ir_v2(out, scratch, in, &res);
    };
    CHECK(run_gp_with_ret("CGFloat") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("const CGFloat") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("Float32") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("Float64") == HEX_ERR_UNSUPPORTED);
    // PR #10016 review threads 4838360687 / 4835574442: Darwin long double
    // is binary64 under any whitespace, and double_t / float_t are double /
    // float on AArch64 (FLT_EVAL_METHOD 0). A GP result under them is a
    // bank mismatch (they used to parse as UNKNOWN and pass).
    CHECK(run_gp_with_ret("long\tdouble") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("long  double") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("double long") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("long const double") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("double_t") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("const float_t") == HEX_ERR_UNSUPPORTED);
    CHECK(run_gp_with_ret("long int") == HEX_OK);
  }
}

// The D0 result of `fadd d0, d0, d1; ret` under the declared return spellings
// of PR #10016 review threads 4838360687 / 4835574442.
static void test_declared_fp_return_spellings() {
  const uint32_t fp_fn[] = {0x1E612800u, 0xD65F03C0u};  // fadd d0, d0, d1; ret
  auto run = [&](const char* ret_ty, Arm64AbiVariant abi) -> HexStatus {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    if (uctx->set_func("f", 1u, ret_ty, static_cast<uint32_t>(std::strlen(ret_ty))) != HEX_OK) {
      return HEX_ERR_INVALID_ARG;
    }
    IrV2Inputs in{};
    in.words = fp_fn;
    in.word_count = 2u;
    in.base_addr = kBase;
    in.abi_variant = abi;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    return decompile_arm64_ir_v2(out, scratch, in, &res);
  };
  CHECK(run("double", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("long double", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("double long", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("long const double", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("double volatile long", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("long\tdouble", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("long \t double", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  CHECK(run("double_t", Arm64AbiVariant::AAPCS64) == HEX_OK);
  CHECK(run("const double_t", Arm64AbiVariant::DARWIN_ARM64) == HEX_OK);
  // Width checks stay: AAPCS64 long double is binary128, float_t is 32 bits.
  CHECK(run("long\tdouble", Arm64AbiVariant::AAPCS64) == HEX_ERR_UNSUPPORTED);
  CHECK(run("double long", Arm64AbiVariant::AAPCS64) == HEX_ERR_UNSUPPORTED);
  CHECK(run("long const double", Arm64AbiVariant::AAPCS64) == HEX_ERR_UNSUPPORTED);
  CHECK(run("float_t", Arm64AbiVariant::AAPCS64) == HEX_ERR_UNSUPPORTED);
  CHECK(run("longdouble", Arm64AbiVariant::DARWIN_ARM64) == HEX_ERR_UNSUPPORTED);
  CHECK(run("double_tt", Arm64AbiVariant::DARWIN_ARM64) == HEX_ERR_UNSUPPORTED);
}

// HEX-AUD-024: Backend arena OOM during ir_c_backend must always report
// HEX_ERR_OOM / IRV2_OOM rather than masquerading as IRV2_STRUCTURE.
static void test_backend_oom_never_misclassified_as_structure() {
  // Loop + diamond + stack frame function to exercise backend arena allocations.
  const uint32_t words[] = {
      0xD10083FFu,  // sub sp, sp, #32
      0xA9017BFDu,  // stp x29, x30, [sp, #16]
      0x910043FDu,  // add x29, sp, #16
      0x52800008u,  // mov w8, #0
      0xB9000FE8u,  // str w8, [sp, #12]
      0x7100003Fu,  // cmp w1, #0
      0x540000C0u,  // b.eq done
      0xB9400FE9u,  // loop: ldr w9, [sp, #12]
      0x0B000129u,  // add w9, w9, w0
      0xB9000FE9u,  // str w9, [sp, #12]
      0x71000421u,  // subs w1, w1, #1
      0x54FFFF81u,  // b.ne loop
      0xB9400FE0u,  // done: ldr w0, [sp, #12]
      0xA9417BFDu,  // ldp x29, x30, [sp, #16]
      0x910083FFu,  // add sp, sp, #32
      0xD65F03C0u,  // ret
  };
  bool saw_oom = false;
  bool saw_ok = false;
  // Sweep out_arena and scratch_arena budgets across the backend allocation frontier.
  const size_t out_sizes[] = {4u * 1024u, 8u * 1024u, 12u * 1024u, 16u * 1024u, 24u * 1024u, 32u * 1024u, 64u * 1024u, 256u * 1024u};
  const size_t scratch_sizes[] = {160u * 1024u, 180u * 1024u, 200u * 1024u, 220u * 1024u, 256u * 1024u, 512u * 1024u};
  for (size_t osz : out_sizes) {
    for (size_t ssz : scratch_sizes) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, osz);
      scratch.init_fixed(g_scratch_buf1, ssz);
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.name = "oom_sweep";
      in.name_len = 9u;
      IrV2Result res{};
      const auto err = decompile_arm64_ir_v2(out, scratch, in, &res);
      if (err == HEX_OK) {
        saw_ok = true;
      } else {
        CHECK(err == HEX_ERR_OOM);
        CHECK(res.failed_stage == IRV2_OOM);
        saw_oom = true;
      }
    }
  }
  CHECK(saw_oom && saw_ok);
}


// #10016, corpus 1051. A Q load and a call returning the same
// vector register meet at a PHI. Neither edge may lose its upper half.
static void test_call_q_phi() {
  struct Case {
    uint32_t load, store;
    bool supported;
  };
  for (const auto test : {
           // #10016 / 4935504283. Neither edge is a vector load.
           Case{enc_bl(48), 0x3d800260u, true},   // both return Q0
           Case{enc_bl(48), 0xad000660u, true},   // both return Q0 and Q1
           Case{enc_bl(48), 0x3d800264u, false},  // no Q4 return plan
           Case{0x3dc00020u, 0x3d800260u, true},   // Q0
           Case{0xad400420u, 0xad000660u, true},   // Q0 and Q1
           Case{0x3dc00021u, 0x3d800261u, true},   // only Q1 used
           Case{0xfd400020u, 0x3d800260u, false},  // D0 load
           Case{0x3dc00024u, 0x3d800264u, false},  // Q4 is not a return piece
           Case{0x3dc00020u, 0x3d800000u, false}}) { // X0 also live at the join
    const uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0203f3u, // save output address in X19
        0xb4000060u, test.load, 0x14000002u, enc_bl(32), test.store,
        enc_movz_w(0u, 0u), 0xa9417bfdu, 0xa8c24ff4u, enc_ret()};
    for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.output_intent = intent;
      IrV2Result r{};
      const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
      if (!test.supported) {
        CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
        continue;
      }
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_vec128_t v1;"));
      if (test.load == enc_bl(48)) {
        const char* other = std::strstr(r.text, ")sub_1000D4)(");
        CHECK(other && !std::strstr(other + 1u, ")sub_1000D4)("));
        CHECK(!std::strstr(r.text, "__hex_a64_load_q(a2)"));
        if (test.store == 0xad000660u) {
          const char* piece = std::strstr(r.text, ".v1 }).to;");
          CHECK(piece && std::strstr(piece + 1u, ".v1 }).to;"));
          CHECK(std::strstr(r.text, "(unsigned __int128)v2);"));
        }
      } else {
        CHECK(std::strstr(r.text, "__hex_a64_load_q(a2)"));
      }
      CHECK(std::strstr(r.text, "__hex_a64_store_q(a3, (unsigned __int128)v1);"));
      const char* call = std::strstr(r.text, ")sub_10009C)(");
      CHECK(call && !std::strstr(call + 1u, ")sub_10009C)("));
      if (test.load != 0x3dc00020u && test.load != enc_bl(48)) CHECK(std::strstr(r.text, ".v1 }).to;"));
      if (test.load == 0xad400420u) CHECK(std::strstr(r.text, "(unsigned __int128)v2);"));
    }
  }
  // #10016, corpus 1243 (Display-only). Chained/loop-carried 128-bit Q PHIs
  // grounded in verified full-Q leaves recover in Display mode while staying
  // rejected in Recompile mode; a narrow D0 leaf must still be rejected in both.
  for (const bool full_leaf : {true, false}) {
    const uint32_t init_load = full_leaf ? 0x3dc00020u : 0xfd400020u; // ldr q0,[x1] vs ldr d0,[x1]
    const uint32_t loop_words[] = {
        0xa9bd4ff4u, // stp x20, x19, [sp, #-48]!
        0xa90157f6u, // stp x22, x21, [sp, #16]
        0xa9027bfdu, // stp x29, x30, [sp, #32]
        0x910083fdu, // add x29, sp, #32
        0xaa0203f3u, // mov x19, x2 (out ptr)
        0xaa0003f4u, // mov x20, x0 (loop count)
        0xaa0303f5u, // mov x21, x3 (cond)
        init_load,   // ldr q0/d0, [x1]
        0xb40000e4u, // cbz x4, #exit (+28 -> idx 15) -- wait: use x20: cbz x20, +28 (0xb40000f4)
        0xb4000055u, // cbz x21, #skip (+8 -> idx 11)
        enc_bl(40),  // bl callee (returns Q0)
        0xf1000694u, // subs x20, x20, #1
        0x54ffffa1u, // b.ne #loop (-12 -> idx 9)
        0x3d800260u, // str q0, [x19]
        enc_movz_w(0u, 0u),
        0xa9427bfdu, // ldp x29, x30, [sp, #32]
        0xa94157f6u, // ldp x22, x21, [sp, #16]
        0xa8c34ff4u, // ldp x20, x19, [sp], #48
        enc_ret(),
    };
    uint32_t words[sizeof(loop_words) / sizeof(loop_words[0])];
    std::memcpy(words, loop_words, sizeof(words));
    words[8] = 0xb40000b4u; // cbz x20, #store (+20 -> idx 13)
    for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      hex::Arena out, scratch;
      out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
      scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.output_intent = intent;
      IrV2Result r{};
      const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
      if (full_leaf && intent == IrV2OutputIntent::Display) {
        CHECK(status == HEX_OK && r.validate.ok && r.text);
        CHECK(std::strstr(r.text, "hex_vec128_t "));
        CHECK(std::strstr(r.text, "__hex_a64_load_q(a2)"));
        CHECK(std::strstr(r.text, "__hex_a64_store_q("));
      } else {
        CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      }
    }
  }
}

// PR #10016: retaining V0 alone turned local HFA candidates into an
// empty body after DCE. Display must preserve the tuple and its inputs,
// while strict output must assign every homogeneous field in ABI order.
static void test_display_local_hfa_candidates() {
  const uint32_t pair[] = {0x1e6e1000u, 0x1e601001u, enc_ret()};
  // #10016 / 4924831868. D2 can both feed D0 and be a result.
  const uint32_t shared[] = {0x1e6e1002u, 0x1e622840u, 0x1e601001u, enc_ret()};
  const uint32_t calc[] = {0x1e600960u, 0x1e6a1800u, 0x1e6029a1u, enc_ret()};
  // #10016 / 4934370197. D0:D3 are all results, but the arithmetic
  // still reads the incoming D10, D11 and D13.
  const uint32_t calc4[] = {calc[0], calc[1], calc[2], 0x1e6e1002u, 0x1e601003u, enc_ret()};
  // #10016 / 4933634791. Store the incoming Q0, then return D0:D1.
  const uint32_t vector[] = {0x3d800000u, pair[0], pair[1], enc_ret()};
  const uint32_t vector_calc[] = {0x3d800000u, calc[0], calc[1], calc[2], enc_ret()};
  const uint32_t overflow[] = {0x3d800007u, calc[0], calc[1], calc[2], enc_ret()};
  // #10016 / 4933638775. Save D10, store the entry value, change
  // D10, then BL self. The HFA entry stub cannot replay that snapshot.
  const uint32_t recursive[] = {0xa9be7bfdu, 0xfd000beau, 0xfd00000au, 0x1e6e100au,
                                0x97fffffcu, 0xfd400beau, pair[0], pair[1], 0xa8c27bfdu, enc_ret()};
  // #10016 / 4933824706. X1 cannot stand in for the caller's SP.
  const uint32_t incoming[] = {vector[0], 0xf94003e1u, 0xf9000801u, pair[0], pair[1], enc_ret()};
  struct Rejected { const uint32_t* words; uint32_t n; };
  for (auto test : {Rejected{recursive, 10u}, Rejected{overflow, 5u}, Rejected{incoming, 6u}}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = test.words;
    in.word_count = test.n;
    in.base_addr = kBase;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    if (test.words == incoming || test.words == recursive) {
      in.output_intent = IrV2OutputIntent::Display;
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
      if (test.words == incoming) {
        CHECK(res.text && std::strstr(res.text, "in_sp") && std::strstr(res.text, "__possible_hfa("));
      } else {
        CHECK(res.text && std::strstr(res.text, "(a1, __unknown_fp)") && !std::strstr(res.text, "(a1, ?)"));
        CHECK(res.validate.unknown_arg_count == 1u && res.validate.annotated_arg_count == 1u);
        CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      }
      out.reset();
      scratch.reset();
      in.output_intent = IrV2OutputIntent::Recompile;
    }
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
  }
  const uint32_t quad[] = {0x6d400400u, 0x6d410c02u, enc_ret()};
  const uint32_t gap[] = {0x1e6e1000u, 0x1e601002u, enc_ret()};
  const uint32_t triple[] = {0x1e2e1000u, 0x1e201001u, 0x1e211002u, enc_ret()};
  const uint32_t extra[] = {0x1e6e1000u, 0x1e601001u, 0x1e601003u, enc_ret()};
  const uint32_t mixed[] = {0x1e6e1000u, 0x1e601001u, 0x1e201002u, enc_ret()};
  const uint32_t both[] = {0xb4000080u, pair[0], pair[1], enc_ret(),
                           0x1e601000u, 0x1e6e1001u, enc_ret()};
  const uint32_t paths[] = {0xb4000080u, pair[0], pair[1], enc_ret(),
                            pair[0], pair[1], 0x1e601002u, enc_ret()};
  struct Case { const uint32_t* words; uint32_t n; const char* expression; const char* type; };
  for (Case test : {Case{pair, 3u, "__possible_hfa(1.0, 2.0)", "hex_ret_f64x2_t"},
                    Case{vector, 4u, "__possible_hfa(1.0, 2.0)", "hex_ret_f64x2_t"},
                    Case{vector_calc, 5u, "in_v13 + ", "hex_ret_f64x2_t"},
                    Case{shared, 4u, "__possible_hfa(", nullptr},
                    Case{calc, 4u, "in_v13 + ", "hex_ret_f64x2_t"},
                    Case{calc4, 6u, "in_v13 + ", "hex_ret_f64x4_t"},
                    Case{quad, 3u, "__possible_hfa(*a1, a1[1], a1[2], a1[3])", "hex_ret_f64x4_t"},
                    Case{triple, 4u, "__possible_hfa(", "hex_ret_f32x3_t"},
                    Case{gap, 3u, nullptr, nullptr},
                    Case{extra, 4u, "__possible_hfa(", nullptr},
                    Case{mixed, 4u, "__possible_hfa(", nullptr},
                    Case{both, 7u, "__possible_hfa(", "hex_ret_f64x2_t"},
                    Case{paths, 8u, "__possible_hfa(", nullptr}}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = test.words;
    in.word_count = test.n;
    in.base_addr = kBase;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.validate.ambiguous_return);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    const char* body = body_text(res.text);
    CHECK(body != nullptr);
    CHECK((std::strstr(body, "__possible_hfa(") != nullptr) == (test.expression != nullptr));
    if (test.expression) CHECK(std::strstr(body, test.expression) != nullptr);
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    if (!test.type) {
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok && res.failed_stage == IRV2_VALIDATE);
      continue;
    }
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && !res.validate.ambiguous_return && res.loss_flags == 0u);
    CHECK(res.text && std::strstr(res.text, test.type) && !std::strstr(res.text, "__possible_"));
    CHECK(std::strstr(res.text, "return __hfa;"));
    if (test.words == calc4) {
      CHECK(std::strstr(res.text, "fmov d1, d10") && std::strstr(res.text, "fmov d2, d11"));
      CHECK(std::strstr(res.text, "fmov d3, d13") && std::strstr(res.text, "v2 = in_v11 * fa1 / in_v10;"));
      CHECK(!std::strstr(res.text, "ldr q2, [sp") && !std::strstr(res.text, "ldr q3, [sp"));
      CHECK(std::strstr(res.text, "__hfa.f0 = v2;") && std::strstr(res.text, "__hfa.f1 = in_v13 + v2;"));
      CHECK(std::strstr(res.text, "__hfa.f2 = 1.0;") && std::strstr(res.text, "__hfa.f3 = 2.0;"));
      continue;
    }
    if (test.words != quad) {
      CHECK(std::strstr(res.text, "str q3, [sp, #32]") && std::strstr(res.text, "ldr q3, [sp, #32]"));
      CHECK((std::strstr(res.text, "ldr q2, [sp, #16]") != nullptr) == (test.words != triple));
    }
    if (test.words == vector || test.words == vector_calc) {
      CHECK(std::strstr(res.text, "hex_vec128_t fa1_q"));
      CHECK(std::strstr(res.text, "__hex_a64_store_q(a1, fa1);"));
      if (test.words == vector_calc) CHECK(std::strstr(res.text, "fmov d1, d10"));
    } else if (test.words == both) {
      const char* first = std::strstr(res.text, "return __hfa;");
      CHECK(first && std::strstr(first + 1u, "return __hfa;"));
      CHECK(std::strstr(res.text, "__hfa.f0 = 2.0;") && std::strstr(res.text, "__hfa.f1 = 1.0;"));
      CHECK(std::strstr(res.text, "__hfa.f0 = 1.0;") && std::strstr(res.text, "__hfa.f1 = 2.0;"));
    } else if (test.words == pair) {
      CHECK(std::strstr(res.text, "__hfa.f0 = 1.0;") && std::strstr(res.text, "__hfa.f1 = 2.0;"));
    } else if (test.words == calc) {
      // #10016 / 4924831868, corpus 811. The original input to the
      // division is D10, not the entry D1. Preserve D2 before remapping.
      const auto* saved = std::strstr(res.text, "str q2, [sp, #16]");
      CHECK(saved && std::strstr(saved, "fmov d1, d10") && std::strstr(saved, "fmov d2, d11"));
      CHECK(std::strstr(saved, "fmov d3, d13"));
      CHECK(std::strstr(res.text, "v2 = in_v11 * fa1 / in_v10;"));
      CHECK(std::strstr(res.text, "__hfa.f0 = v2;") && std::strstr(res.text, "__hfa.f1 = in_v13 + v2;"));
    } else if (test.words == quad) {
      CHECK(std::strstr(res.text, "__hfa.f0 = v2;") && std::strstr(res.text, "__hfa.f1 = v3;"));
      CHECK(std::strstr(res.text, "__hfa.f2 = v6;") && std::strstr(res.text, "__hfa.f3 = v7;"));
      // #10016: the TIL parameter name must survive an HFA temporary.
      const TilParamName param[] = {{1u, "__hfa", 5u}};
      TilSymbolTable til{};
      til.param_names = param;
      til.param_name_count = 1u;
      in.til_syms = &til;
      out.reset();
      scratch.reset();
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK && res.validate.ok);
      CHECK(std::strstr(res.text, "__hfa)") && !std::strstr(res.text, "return __hfa;"));
      CHECK(std::strstr(res.text, "return t_") && std::strstr(res.text, ".f3 = v7;"));
    } else {
      CHECK(std::strstr(res.text, "__hfa.f0 = 1.0") && std::strstr(res.text, "__hfa.f1 = 2.0"));
      CHECK(std::strstr(res.text, "__hfa.f2 = 3.0f;"));
    }
  }
}

// Regression: deferred_fp_width (polymorphic zero movi d0, #0) with a local
// HFA high piece (fmov d1, #1.0) MUST still trigger has_local_hfa_hi -> ret_abi_ambiguous.
static void test_deferred_fp_width_local_hfa_regression() {
  const uint32_t words[] = {
      0x2F00E400u,  // movi d0, #0 (ARR_1D polymorphic zero -> deferred_fp_width)
      0x1E6E1001u,  // fmov d1, #1.0 (local HFA upper piece v1)
      enc_ret(),
  };
  // Must not silently publish lossless scalar C; loss_flags must be set.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 3u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  }
  // Positive control: movi d0, #0; fmov d1, #1.0; fadd d0, d0, d1; ret
  // (d1 is consumed locally, not an unused HFA upper piece) must NOT set loss_flags.
  {
    const uint32_t consumed_d1[] = {
        0x2F00E400u,  // movi d0, #0
        0x1E6E1001u,  // fmov d1, #1.0
        0x1E612800u,  // fadd d0, d0, d1
        enc_ret(),
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = consumed_d1;
    in.word_count = 4u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(st == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) == 0u);
  }
}

// Regression: TERM_NONE in a non-void function emits __builtin_unreachable() when the
// last live instruction is OP_CALL/OP_ICALL (skipping trailing NOP/clobber), __builtin_trap()
// for any other truncated fallthrough, and emits neither in a void function.
static void test_term_none_noreturn_vs_fallthrough_trap() {
  // mode: 0=empty, 1=OP_CALL, 2=OP_ICALL, 3=OP_CALL+OP_NOP, 4=OP_CALL+live OP_ADD
  auto run_term_none_case = [](int mode, bool is_void_ret,
                               const char* must_have, const char* must_not_have) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

    IrInst insts[6]{};
    // block 0: param x0, branch on x0 == 0 -> block 2 (TERM_NONE), else -> block 1 (ret)
    insts[0].op = OP_PARAM;
    insts[0].width = 64u;
    insts[0].reg_class = REG_CLASS_GP;
    insts[0].slot = reg_slot_gp(0u);
    insts[0].imm = 0ULL;
    insts[0].block = 0u;
    insts[0].pc = kBase;
    insts[0].var_idx = -1;

    // block 1: const 1, return
    insts[1].op = OP_CONST;
    insts[1].width = 64u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[1].slot = reg_slot_gp(0u);
    insts[1].imm = 1ULL;
    insts[1].block = 1u;
    insts[1].pc = kBase + 8u;
    insts[1].var_idx = -1;

    uint32_t ic = 2u;
    if (mode >= 1) {
      insts[2].op = (mode == 2) ? OP_ICALL : OP_CALL;
      insts[2].width = 64u;
      insts[2].reg_class = REG_CLASS_GP;
      insts[2].slot = reg_slot_gp(0u);
      insts[2].src0 = (mode == 2) ? 0u : kNoVal;
      insts[2].src1 = kNoVal;
      insts[2].src2 = kNoVal;
      insts[2].imm = (mode == 2) ? 0ULL : (kBase + 0x200u);
      insts[2].block = 2u;
      insts[2].pc = kBase + 16u;
      insts[2].var_idx = -1;
      ic = 3u;
      if (mode == 3) {
        insts[3].op = OP_NOP;
        insts[3].width = 64u;
        insts[3].reg_class = REG_CLASS_GP;
        insts[3].src0 = kNoVal;
        insts[3].src1 = kNoVal;
        insts[3].src2 = kNoVal;
        insts[3].block = 2u;
        insts[3].pc = kBase + 20u;
        insts[3].var_idx = -1;
        ic = 4u;
      } else if (mode == 4) {
        insts[3].op = OP_ADD;
        insts[3].width = 64u;
        insts[3].reg_class = REG_CLASS_GP;
        insts[3].src0 = 2u;
        insts[3].src1 = 0u;
        insts[3].src2 = kNoVal;
        insts[3].block = 2u;
        insts[3].pc = kBase + 20u;
        insts[3].var_idx = -1;
        ic = 4u;
      }
    }

    BlockTerm terms[3]{};
    terms[0].op = TERM_COND_ZERO;
    terms[0].val = 0u;
    terms[0].cond = 0u;
    terms[0].succ_true = 2;
    terms[0].succ_false = 1;
    terms[0].pc = kBase + 4u;

    terms[1].op = TERM_RET;
    terms[1].val = is_void_ret ? kNoVal : 1u;
    terms[1].succ_true = -1;
    terms[1].succ_false = -1;
    terms[1].pc = kBase + 12u;

    terms[2].op = TERM_NONE;
    terms[2].val = kNoVal;
    terms[2].succ_true = -1;
    terms[2].succ_false = -1;
    terms[2].pc = kBase + 24u;

    uint64_t baddrs[3] = {kBase, kBase + 8u, kBase + 16u};
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &ic;
    in.inst_cap = 6u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.entry_block = 0u;
    in.block_addrs = baddrs;

    IrCBackendConfig cfg{};
    cfg.ret_type = is_void_ret ? CType::void_t() : CType::i(64u);
    const IrCBackendResult res = run_ir_c_backend(out, scratch, in, cfg);
    CHECK(res.ok && res.printed.ok && res.printed.text != nullptr && res.printed.text_len > 0u);
    if (must_have) CHECK(str_contains(res.printed.text, res.printed.text_len, must_have));
    if (must_not_have) CHECK(!str_contains(res.printed.text, res.printed.text_len, must_not_have));
  };

  // 1) Non-void TERM_NONE ending with OP_CALL / OP_ICALL / OP_CALL+OP_NOP -> __builtin_unreachable();
  run_term_none_case(1, false, "__builtin_unreachable();", "__builtin_trap");
  run_term_none_case(2, false, "__builtin_unreachable();", "__builtin_trap");
  run_term_none_case(3, false, "__builtin_unreachable();", "__builtin_trap");
  // 2) Non-void TERM_NONE empty or ending with live non-call op -> __builtin_trap();
  run_term_none_case(0, false, "__builtin_trap();", "__builtin_unreachable");
  run_term_none_case(4, false, "__builtin_trap();", "__builtin_unreachable");
  // 3) Void TERM_NONE (both call and empty) -> emits neither builtin.
  run_term_none_case(1, true, nullptr, "__builtin_unreachable");
  run_term_none_case(1, true, nullptr, "__builtin_trap");
  run_term_none_case(0, true, nullptr, "__builtin_unreachable");
  run_term_none_case(0, true, nullptr, "__builtin_trap");
}

// Regression: CALL_KIND_OBJC_MSG_SEND_STUB with unprototyped_stack_args_unknown must
// bypass fixed-arity ObjC sugar and record guessed_call_count (HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS).
static void test_objc_stack_unknown_bypasses_sugar_and_records_loss() {
  const TilAddrSymbol sym{kBase + 0x200u, "_objc_msgSend$foo", 17u};
  TilSymbolTable til{};
  til.addr_syms = &sym;
  til.addr_sym_count = 1u;
  for (bool stack_unknown : {false, true}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

    IrInst insts[4]{};
    insts[0].op = OP_PARAM;
    insts[0].width = 64u;
    insts[0].reg_class = REG_CLASS_GP;
    insts[0].slot = reg_slot_gp(0u);
    insts[0].imm = 0ULL;
    insts[0].block = 0u;
    insts[0].pc = kBase;
    insts[0].var_idx = -1;

    insts[1].op = OP_CALL;
    insts[1].width = 64u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[1].slot = reg_slot_gp(0u);
    insts[1].src0 = 0u;
    insts[1].src1 = kNoVal;
    insts[1].src2 = kNoVal;
    insts[1].imm = kBase + 0x200u;
    insts[1].block = 0u;
    insts[1].pc = kBase + 4u;
    insts[1].var_idx = -1;

    BlockTerm term{};
    term.op = TERM_RET;
    term.val = 1u;
    term.succ_true = -1;
    term.succ_false = -1;
    term.pc = kBase + 8u;

    SsaCallSite site{};
    site.call_inst_id = 1u;
    site.has_proto = false;
    site.unprototyped_stack_args_unknown = stack_unknown;
    SsaCallAbiTable abi{};
    abi.sites = &site;
    abi.count = 1u;

    uint64_t baddr = kBase;
    uint32_t ic = 2u;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &ic;
    in.inst_cap = 4u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.entry_block = 0u;
    in.block_addrs = &baddr;
    in.call_abi = &abi;
    in.til_syms = &til;

    IrCBackendConfig cfg{};
    cfg.ret_type = CType::i(64u);
    const IrCBackendResult res = run_ir_c_backend(out, scratch, in, cfg);
    CHECK(res.ok && res.printed.ok && res.printed.text != nullptr && res.printed.text_len > 0u);
    if (stack_unknown) {
      CHECK(!validate_ir_v2_c_output(res).ok);
      CHECK(res.unknown_arg_count == 1u);
      CHECK(str_contains(res.printed.text, res.printed.text_len, "unresolved stack arguments"));
      CHECK(res.guessed_call_count > 0u);
      CHECK(!str_contains(res.printed.text, res.printed.text_len, "foo]"));
    } else {
      CHECK(res.unknown_arg_count == 0u);
      CHECK(str_contains(res.printed.text, res.printed.text_len, "foo]"));
    }
  }
}

// Regression: OP_MEM_STORE of a mismatched-width FP call result (4-byte store of 64-bit
// double OP_CALL) evaluates src1 only once via bridge_scalar_fp_bits.
static void test_mem_store_fp_width_bridge_single_eval() {
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  IrInst insts[4]{};
  insts[0].op = OP_PARAM;
  insts[0].width = 64u;
  insts[0].reg_class = REG_CLASS_GP;
  insts[0].slot = reg_slot_gp(0u);
  insts[0].imm = 0ULL;
  insts[0].block = 0u;
  insts[0].pc = kBase;
  insts[0].var_idx = -1;

  insts[1].op = OP_CALL;
  insts[1].width = 64u;
  insts[1].reg_class = REG_CLASS_VEC;
  insts[1].slot = reg_slot_vec(0u);
  insts[1].src0 = kNoVal;
  insts[1].src1 = kNoVal;
  insts[1].src2 = kNoVal;
  insts[1].imm = kBase + 0x300u;
  insts[1].block = 0u;
  insts[1].pc = kBase + 4u;
  insts[1].var_idx = -1;

  insts[2].op = OP_MEM_STORE;
  insts[2].width = 32u;  // 4-byte store of 64-bit double result
  insts[2].reg_class = REG_CLASS_VEC;
  insts[2].src0 = 0u;
  insts[2].src1 = 1u;
  insts[2].src2 = kNoVal;
  insts[2].imm = 0ULL;
  insts[2].block = 0u;
  insts[2].pc = kBase + 8u;
  insts[2].var_idx = -1;

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = kNoVal;
  term.succ_true = -1;
  term.succ_false = -1;
  term.pc = kBase + 12u;

  uint64_t baddr = kBase;
  uint32_t ic = 3u;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &ic;
  in.inst_cap = 4u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = &baddr;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::void_t();
  const IrCBackendResult res = run_ir_c_backend(out, scratch, in, cfg);
  CHECK(res.ok && res.printed.ok && res.printed.text != nullptr && res.printed.text_len > 0u);
  // Count occurrences of the callee name inside the function body (after '{').
  const char* body = std::strchr(res.printed.text, '{');
  CHECK(body != nullptr);
  uint32_t call_hits = 0u;
  for (const char* p = body; (p = std::strstr(p, "sub_100300(")) != nullptr; p += 11u) {
    ++call_hits;
  }
  CHECK(call_hits == 1u);
}

// Regression: trailing missing GP slot followed only by an FP arg must NOT insert a
// bogus 0.0 FP placeholder that shifts the real FP arg from d0 into d1.
static void test_trailing_gp_hole_before_fp_arg_does_not_shift_fp_bank() {
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));

  IrInst insts[4]{};
  insts[0].op = OP_PARAM;
  insts[0].width = 64u;
  insts[0].reg_class = REG_CLASS_VEC;
  insts[0].slot = reg_slot_vec(0u);
  insts[0].imm = 0ULL;
  insts[0].block = 0u;
  insts[0].pc = kBase;
  insts[0].var_idx = -1;

  insts[1].op = OP_CALL_CLOBBER;
  insts[1].width = 64u;
  insts[1].reg_class = REG_CLASS_GP;
  insts[1].slot = reg_slot_gp(0u);
  insts[1].block = 0u;
  insts[1].pc = kBase + 4u;
  insts[1].var_idx = -1;

  uint32_t cargs[2] = {1u /*trailing GP clobber*/, 0u /*d0*/};
  insts[2].op = OP_CALL;
  insts[2].width = 64u;
  insts[2].reg_class = REG_CLASS_GP;
  insts[2].src0 = kNoVal;
  insts[2].src1 = kNoVal;
  insts[2].src2 = kNoVal;
  insts[2].call_arg_off = 0u;
  insts[2].call_arg_cnt = 2u;
  insts[2].imm = kBase + 0x400u;
  insts[2].block = 0u;
  insts[2].pc = kBase + 8u;
  insts[2].var_idx = -1;

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = 2u;
  term.succ_true = -1;
  term.succ_false = -1;
  term.pc = kBase + 12u;

  uint64_t baddr = kBase;
  uint32_t ic = 3u;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &ic;
  in.inst_cap = 4u;
  in.call_args = cargs;
  in.call_arg_count = 2u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = &baddr;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::i(64u);
  const IrCBackendResult res = run_ir_c_backend(out, scratch, in, cfg);
  CHECK(res.ok && res.printed.ok && res.printed.text != nullptr && res.printed.text_len > 0u);
  CHECK(res.guessed_call_count > 0u);
  CHECK(str_contains(res.printed.text, res.printed.text_len, "sub_100400(fa1)"));
  CHECK(!str_contains(res.printed.text, res.printed.text_len, "0.0, fa1"));
}

// PR #10016 regressions:
// 1. Corpus idx=826: `bl strtod; fcvt s0, d0; ret` (paired with `fmov s0, wzr; ret`)
//    consumes the callee's d0 only to compute the returned float; untouched v1..v3
//    call clobbers must NOT trigger HFA ret_abi_ambiguous.
// 2. An observable store using X0 does not prove it is not returned.
// 3. In contrast, X0 may choose the address of the returned FP load.
static void test_fp_return_from_ret_only_fcvt_and_consumed_gp_residue() {
  // Case 1: cbz x0, zero; stp x29,x30,[sp,#-16]!; bl target; fcvt s0,d0; ldp; ret; zero: fmov s0,wzr; ret
  {
    const uint32_t words[] = {
        0xB40000C0u,  // 0: cbz x0, +24 (-> 6)
        0xA9BF7BFDu,  // 1: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 2: bl target
        0x1E624000u,  // 3: fcvt s0, d0
        0xA8C17BFDu,  // 4: ldp x29, x30, [sp], #16
        enc_ret(),    // 5: ret
        0x1E2703E0u,  // 6: fmov s0, wzr
        enc_ret(),    // 7: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    // #10016 / 4924831904. The other path also returns X0 == 0.
    // A caller declaration can independently establish the FP result.
    IrV2Result unresolved{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &unresolved) == HEX_ERR_UNSUPPORTED);
    CHECK(!unresolved.validate.ok && unresolved.failed_stage == IRV2_VALIDATE);
    out.reset();
    scratch.reset();
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(user->set_func("f", 1u, "float", 5u) == HEX_OK);
    in.user_ctx = user.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "float "));
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) == 0u);
  }
  // Case 2: the callee's X0/X1 pair supplies a value and the destination
  // pointer. The enclosing return joins a loaded float and a float constant.
  {
    uint32_t words[] = {
        0x1E2E1000u,  // 0: fmov s0, #1.0
        0xB40000E1u,  // 1: cbz x1, +28 (-> 8)
        0xA9BF7BFDu,  // 2: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 3: bl target -> x0 (value), x1 (pointer)
        0xD3497C09u,  // 4: ubfx x9, x0, #9, #23 (consumes x0!)
        0xF9000029u,  // 5: str x9, [x1]
        0xBD400020u,  // 6: ldr s0, [x1] (result-only float return!)
        0xA8C17BFDu,  // 7: ldp x29, x30, [sp], #16
        enc_ret(),    // 8: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result ambiguous{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &ambiguous) == HEX_ERR_UNSUPPORTED);
    CHECK(!ambiguous.validate.ok && ambiguous.failed_stage == IRV2_VALIDATE);
    CHECK((ambiguous.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result display{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK);
    CHECK(display.validate.ok && display.validate.ambiguous_return && display.text);
    CHECK(str_contains(display.text, display.text_len, "/* unresolved GP/FP return */ float "));
    CHECK(str_contains(display.text, display.text_len, "target)("));
    CHECK(str_contains(display.text, display.text_len, ".r0"));
    CHECK(str_contains(display.text, display.text_len, ".r1"));
    CHECK(str_contains(display.text, display.text_len, "1.0f"));
    CHECK(str_contains(display.text, display.text_len, "*(uint64_t*)"));
    CHECK(str_contains(display.text, display.text_len, "*(float*)"));
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    CHECK(uctx->set_func("f", 1u, "float", 5u) == HEX_OK);
    in.user_ctx = uctx.get();
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && !res.validate.ambiguous_return && res.text != nullptr);
    CHECK(str_contains(res.text, res.text_len, "float "));
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) == 0u);
    CHECK(str_contains(res.text, res.text_len, ".r0"));
    CHECK(str_contains(res.text, res.text_len, ".r1"));
    CHECK(str_contains(res.text, res.text_len, "1.0f"));
    CHECK(str_contains(res.text, res.text_len, "*(float*)"));
    in.user_ctx = nullptr;
    // #10016: no width agreement, no independent GP use, and a possible
    // Swift multi-bank result must each prevent this inference.
    for (unsigned control = 0; control < 3; ++control) {
      words[0] = control == 0 ? 0x1E6E1000u : 0x1E2E1000u;
      words[4] = control == 1 ? 0xD2800049u : 0xD3497C09u;
      in.abi_variant = control == 2 ? Arm64AbiVariant::DARWIN_SWIFT_ARM64
                                    : Arm64AbiVariant::DARWIN_ARM64;
      out.reset();
      scratch.reset();
      IrV2Result rejected{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &rejected) == HEX_ERR_UNSUPPORTED);
      CHECK(!rejected.validate.ok && rejected.failed_stage == IRV2_VALIDATE);
      CHECK((rejected.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  }
  // A genuine result selection is not an independent side effect: X0
  // feeds the branch selecting the address used by the sole FP load.
  for (unsigned control = 0; control < 4u; ++control) {
    uint32_t words[] = {
        0x1E2E1000u,  // fmov s0, #1.0
        0xB4000181u,  // cbz x1, ret
        0xA9BF7BFDu, enc_bl(16),
        0xD503201Fu,  // nop
        0x1E270001u,  // fmov s1, w0
        0x1E202028u,  // fcmp s1, #0.0
        0x54000060u,  // b.eq use_x20
        0xAA1303E9u,  // mov x9, x19
        0x14000002u,  // b load
        0xAA1403E9u,  // mov x9, x20
        0xBD400120u,  // ldr s0, [x9]
        0xA8C17BFDu, enc_ret(),
    };
    if (control == 1u) words[4] = 0xF90002A0u;   // str x0, [x21]
    if (control == 2u) words[10] = words[8];    // same source on both sides
    if (control == 3u) words[5] = 0x1E270261u;  // fmov s1, w19 (unrelated)
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (control == 0u) {
      CHECK(status == HEX_OK && res.validate.ok && !res.validate.ambiguous_return);
      CHECK(str_contains(res.text, res.text_len, "float "));
      CHECK(str_contains(res.text, res.text_len, "in_x19"));
      CHECK(str_contains(res.text, res.text_len, "in_x20"));
      CHECK(str_contains(res.text, res.text_len, "1.0f"));
      // #10016 review 4923053744: a known integer caller overrides
      // the inferred FP selection even when both exits also define S0.
      auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
      CHECK(user->set_func("f", 1u, "uint64_t", 8u) == HEX_OK);
      in.user_ctx = user.get();
      out.reset();
      scratch.reset();
      IrV2Result gp{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &gp) == HEX_OK && gp.validate.ok);
      CHECK(str_contains(gp.text, gp.text_len, "uint64_t f("));
      CHECK(str_contains(gp.text, gp.text_len, "target("));
    } else {
      CHECK(status == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
    }
  }
}

// #10016 (4914923283): don't discard either existing scalar C output
// or the Display body when an untyped call also forwards X0 to the caller.
static void test_ret_only_fcvt_marks_ambiguous_display() {
  for (bool joined : {false, true}) {
    const uint32_t words[] = {
        0xB40000C0u, 0xA9BF7BFDu, enc_bl(16), 0x1E624000u, // cbz x0; stp; bl; fcvt s0,d0
        0xA8C17BFDu, joined ? 0x14000002u : enc_ret(), 0x1E2703E0u, enc_ret(),
    };
    const TypeDesc d = proto_type("double");
    TailProtoCtx ctx{kBase + 8u + 16u * 4u, &d};
    const SsaCallProtoLookup lookup{resolve_tail_proto, &ctx};
    for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      for (auto mode : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
        for (unsigned hint = 0; hint < 3u; ++hint) {
          hex::Arena out, scratch;
          out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
          scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
          IrV2Inputs in{};
          in.words = words;
          in.word_count = sizeof(words) / sizeof(words[0]);
          in.base_addr = kBase;
          in.abi_variant = abi;
          in.callee_name = resolve_tail_target;
          in.output_intent = mode;
          if (hint == 1u) in.protos = &lookup;
          auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
          if (hint == 2u) {
            CHECK(user->set_func("f", 1u, "float", 5u) == HEX_OK);
            in.user_ctx = user.get();
          }
          IrV2Result r{};
          const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
          if (mode == IrV2OutputIntent::Recompile && hint == 0u) {
            CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
            continue;
          }
          const bool label = mode == IrV2OutputIntent::Display && hint == 0u;
          CHECK(status == HEX_OK && r.validate.ok && r.text);
          CHECK(r.validate.ambiguous_return == label);
          CHECK((std::strstr(r.text, "/* unresolved GP/FP return */") != nullptr) == label);
          const char* body = body_text(r.text);
          CHECK(body && std::strstr(body, "target") && std::strstr(body, "return "));
          CHECK(std::strstr(body, "(float)") && std::strstr(body, "0.0f"));
        }
      }
    }
  }
}

// #10016: a vector PHI is stored at 128 bits. The exits it joins are
// scalar views, and a final FCVT must not be confused with a round trip.
static void test_shared_ret_fcvt_views() {
  const uint32_t joined[] = {
      0xB40000C0u, 0xA9BF7BFDu, enc_bl(16), 0x1E624000u, // cbz; save; bl; fcvt s0,d0
      0xA8C17BFDu, 0x14000002u, 0x1E2703E0u, enc_ret(),  // restore; b ret; fmov s0,wzr
  };
  const uint32_t reversed[] = {
      0xB4000060u, 0x1E2703E0u, 0x14000005u, 0xA9BF7BFDu,
      enc_bl(16), 0x1E624000u, 0xA8C17BFDu, enc_ret(),
  };
  // Independently store the call result before narrowing it for the join.
  const uint32_t used[] = {
      0xB4000120u, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xFD000120u, 0x1E624000u, 0xA8C27BFDu, 0x14000002u, 0x1E2703E0u, enc_ret(),
  };
  const uint32_t wide[] = {
      0xB4000120u, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xBD000120u, 0x1E22C000u, 0xA8C27BFDu, 0x14000002u, 0x9E6703E0u, enc_ret(),
  };
  const uint32_t mixed[] = {
      0xB4000120u, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xFD000120u, 0x1E624000u, 0xA8C27BFDu, 0x14000002u, 0x9E6703E0u, enc_ret(),
  };
  const uint32_t roundtrip[] = {
      0xB4000140u, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xFD000120u, 0x1E624000u, 0x1E22C000u, 0xA8C27BFDu, 0x14000002u,
      0x9E6703E0u, enc_ret(),
  };
  // A restoring FCVT after the PHI is still a real 64-bit consumer.
  const uint32_t after_join[] = {
      0xB4000120u, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xFD000120u, 0x1E624000u, 0xA8C27BFDu, 0x14000002u, 0x1E2703E0u,
      0x1E22C000u, enc_ret(),
  };
  auto check = [](const auto& words, const char* decl, const char* signature,
                  const char* operation, uint32_t inferred_bits = 0u) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.callee_name = resolve_tail_target;
    TypeDesc result{};
    result.type_name = inferred_bits == 32u ? "float" : "double";
    result.bits = inferred_bits;
    result.bytes = inferred_bits / 8u;
    TailProtoCtx ctx{kBase + 12u + 16u * 4u, &result};
    const SsaCallProtoLookup lookup{
        [](void* context, uint64_t target, uint32_t idx, CallPrototype* proto) {
          if (!resolve_tail_proto(context, target, idx, proto)) return false;
          proto->caller_inferred = true;
          return true;
        }, &ctx};
    if (inferred_bits) in.protos = &lookup;
    auto user = std::make_unique<hex::decompiler::UserDecompileContext>();
    if (decl) {
      CHECK(user->set_func("f", 1u, decl, static_cast<uint32_t>(std::strlen(decl))) == HEX_OK);
      in.user_ctx = user.get();
    }
    IrV2Result r{};
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (!signature) {
      CHECK(status == HEX_ERR_UNSUPPORTED && r.failed_stage == IRV2_VALIDATE);
      CHECK(!r.validate.ok && (r.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
      return;
    }
    CHECK(status == HEX_OK && r.validate.ok && !r.validate.ambiguous_return);
    CHECK((r.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) == 0u);
    CHECK(r.text && std::strstr(r.text, signature));
    const char* body = body_text(r.text);
    CHECK(body && std::strstr(body, "target") && std::strstr(body, "return "));
    CHECK(std::strstr(body, operation));
  };
  // #10016: a direct RET must preserve the same D0 source bits as a PHI arm.
  const uint32_t direct[] = {
      0xD503201Fu, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xFD000120u, 0x1E624000u, 0xA8C27BFDu, enc_ret(),
  };
  const uint32_t direct_roundtrip[] = {
      0xD503201Fu, 0xA9BE7BFDu, 0xF9000BE1u, enc_bl(16), 0xF9400BE9u,
      0xFD000120u, 0x1E624000u, 0x1E22C000u, 0xA8C27BFDu, enc_ret(),
  };
  check(direct, nullptr, "float sub_", "(float)", 64u);
  check(direct, nullptr, nullptr, nullptr, 32u);
  check(direct_roundtrip, nullptr, nullptr, nullptr);
  check(joined, "float", "float f(", "(float)");
  check(reversed, "float", "float f(", "(float)");
  check(joined, "uint64_t", "uint64_t f(", "target(");
  check(used, nullptr, "float sub_", "(float)");
  check(wide, nullptr, "double sub_", "(double)");
  // A guessed prototype must not silently zero-extend S0 into D0.
  check(used, nullptr, "float sub_", "(float)", 64u);
  check(wide, nullptr, "double sub_", "(double)", 32u);
  check(used, nullptr, nullptr, nullptr, 32u);
  check(wide, nullptr, nullptr, nullptr, 64u);
  // The store and the conversion have to agree on the input view too.
  uint32_t conflict[sizeof(used) / sizeof(used[0])];
  std::memcpy(conflict, used, sizeof(used));
  conflict[5] = 0xBD000120u;  // str s0, [x9], but fcvt reads d0
  check(conflict, nullptr, nullptr, nullptr);
  check(conflict, "float", nullptr, nullptr);
  // #10016 review 4922902933: a matching inferred D0 binding must
  // not override the actual S0 store on either RET shape.
  check(conflict, nullptr, nullptr, nullptr, 64u);
  uint32_t direct_conflict[sizeof(direct) / sizeof(direct[0])];
  std::memcpy(direct_conflict, direct, sizeof(direct));
  direct_conflict[5] = 0xBD000120u;
  check(direct_conflict, nullptr, nullptr, nullptr, 64u);
  conflict[5] = 0x3D800120u;  // str q0, [x9], not a scalar store
  check(conflict, nullptr, nullptr, nullptr);
  check(joined, nullptr, nullptr, nullptr);   // a sibling constant is not a declaration
  check(joined, "double", nullptr, nullptr);
  check(mixed, nullptr, nullptr, nullptr);    // not a sound void result either
  check(roundtrip, nullptr, nullptr, nullptr);
  check(after_join, nullptr, nullptr, nullptr);
}

static void test_recompile_keeps_roundtrip_hfa_ambiguity() {
  const uint32_t words[] = {
      0xB4000140u, 0xA9BE7BFDu, 0xF9000BE1u, 0x94000010u,
      0xF9400BE9u, 0xFD000120u, 0x1E624000u, 0x1E22C000u,
      0xA8C27BFDu, 0xD65F03C0u, 0x9E6703E0u, 0xD65F03C0u,
  };
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.callee_name = resolve_tail_target;
  in.output_intent = IrV2OutputIntent::Display;
  IrV2Result disp{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &disp) == HEX_OK);
  CHECK(disp.text && std::strstr(disp.text, "target("));
  CHECK(std::strstr(disp.text, "(float)"));
  out.reset();
  scratch.reset();
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result rec{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &rec) == HEX_ERR_UNSUPPORTED);
  CHECK(!rec.validate.ok && rec.failed_stage == IRV2_VALIDATE);
}


// PR #10016 (corpus 3839/3285/3822): a consumed 128-bit vector copy
// (`ldp q0, q1; stp q0, q1`) in `T& operator=(const T&)` is memcpy scratch,
// not a competing scalar/HFA FP return. Unconsumed `ldp q0, q1` or 64-bit
// scalar `ldp d0, d1; stp d0, d1` must remain rejected.
static void test_consumed_q_copy_not_computed_v0() {
  for (unsigned control = 0u; control < 3u; ++control) {
    uint32_t words[] = {
        0xA9BE4FF4u,  // 0: stp x20, x19, [sp, #-32]!
        0xA9017BFDu,  // 1: stp x29, x30, [sp, #16]
        0x910043FDu,  // 2: add x29, sp, #16
        0xAA0003F3u,  // 3: mov x19, x0
        0xB4000062u,  // 4: cbz x2, +12 (-> 7: copy_q)
        enc_bl(16),   // 5: bl release
        0x14000003u,  // 6: b +12 (-> 9: done)
        0xAD400420u,  // 7: ldp q0, q1, [x1]
        0xAD000660u,  // 8: stp q0, q1, [x19]
        0xAA1303E0u,  // 9: mov x0, x19
        0xA9417BFDu,  // 10: ldp x29, x30, [sp, #16]
        0xA8C24FF4u,  // 11: ldp x20, x19, [sp], #32
        enc_ret(),    // 12: ret
    };
    if (control == 1u) {
      words[8] = 0x3D800261u;  // str q1, [x19]: q1 live, q0 unconsumed
    } else if (control == 2u) {
      words[7] = 0x6D400420u;  // ldp d0, d1, [x1] (64-bit scalar)
      words[8] = 0x6D000660u;  // stp d0, d1, [x19]
    }
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (control == 0u) {
      CHECK(st == HEX_OK && res.validate.ok && !res.validate.ambiguous_return);
      CHECK(res.text != nullptr && str_contains(res.text, res.text_len, "return a1;"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  }
}

// PR #10016 (corpus 3018/3177/3091): a consumed GP call result that solely
// selects distinct table entries feeding a shared float load (across sibling
// branches) or scalar FP compute over that load (`fmul s0, s0, s8`) resolves
// to `float`, while side effects, identical arms, or unrelated conditions stay
// rejected.
static void test_call_selects_fp_table_in_sibling_or_mul() {
  // Case A: scalar FP mul over selected table load (corpus 3091).
  for (unsigned control = 0u; control < 4u; ++control) {
    uint32_t words[] = {
        0x1E2E1000u,  // 0: fmov s0, #1.0
        0xB40001A1u,  // 1: cbz x1, +52 (-> 14: ret)
        0xA9BF7BFDu,  // 2: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 3: bl target
        0xD503201Fu,  // 4: nop
        0x1E270001u,  // 5: fmov s1, w0
        0x1E202028u,  // 6: fcmp s1, #0.0
        0x54000060u,  // 7: b.eq +12 (-> 10)
        0xAA1303E9u,  // 8: mov x9, x19
        0x14000002u,  // 9: b +8 (-> 11)
        0xAA1403E9u,  // 10: mov x9, x20
        0xBD400120u,  // 11: ldr s0, [x9]
        0x1E280800u,  // 12: fmul s0, s0, s8
        0xA8C17BFDu,  // 13: ldp x29, x30, [sp], #16
        enc_ret(),    // 14: ret
    };
    if (control == 1u) words[4] = 0xF90002A0u;  // str x0, [x21]
    if (control == 2u) words[10] = words[8];    // identical arm source
    if (control == 3u) words[5] = 0x1E270261u;  // fmov s1, w19 (unrelated)
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (control == 0u) {
      CHECK(st == HEX_OK && res.validate.ok && !res.validate.ambiguous_return);
      CHECK(res.text != nullptr && str_contains(res.text, res.text_len, "float "));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
    }
  }
  // Case B: two sibling-branch RNG calls merging at a shared `ldr s0, [x9]`
  // (corpus 3018/3177), where neither call dominates the load.
  for (unsigned control = 0u; control < 3u; ++control) {
    uint32_t words[] = {
        0x1E2E1000u,  // 0: fmov s0, #1.0
        0xB40002C1u,  // 1: cbz x1, +88 (-> 23: ret)
        0xA9BF7BFDu,  // 2: stp x29, x30, [sp, #-16]!
        0xB4000122u,  // 3: cbz x2, +36 (-> 12: arm2)
        enc_bl(16),   // 4: bl target (arm1)
        0xD503201Fu,  // 5: nop
        0x1E270001u,  // 6: fmov s1, w0
        0x1E202028u,  // 7: fcmp s1, #0.0
        0x54000060u,  // 8: b.eq +12 (-> 11)
        0xAA1303E9u,  // 9: mov x9, x19
        0x1400000Bu,  // 10: b +44 (-> 21: load)
        0xAA1403E9u,  // 11: mov x9, x20
        0x14000009u,  // 12: b +36 (-> 21: load) -> wait, arm2 is 13!
        enc_bl(16),   // 13: bl target (arm2)
        0xD503201Fu,  // 14: nop
        0x1E270001u,  // 15: fmov s1, w0
        0x1E202028u,  // 16: fcmp s1, #0.0
        0x54000060u,  // 17: b.eq +12 (-> 20)
        0xAA1503E9u,  // 18: mov x9, x21
        0x14000002u,  // 19: b +8 (-> 21: load)
        0xAA1603E9u,  // 20: mov x9, x22
        0xBD400120u,  // 21: ldr s0, [x9]
        0xA8C17BFDu,  // 22: ldp x29, x30, [sp], #16
        enc_ret(),    // 23: ret
    };
    // Fix cbz x2 at word 3 -> word 13: delta = (13 - 3) * 4 = 40 -> imm19 = 10 -> 0xB4000142
    words[3] = 0xB4000142u;
    if (control == 1u) words[5] = 0xF90002E0u;   // str x0, [x23]
    if (control == 2u) words[15] = 0x1E270261u;  // fmov s1, w19 (unrelated in arm2)
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (control == 0u) {
      CHECK(st == HEX_OK && res.validate.ok && !res.validate.ambiguous_return);
      CHECK(res.text != nullptr && str_contains(res.text, res.text_len, "float "));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
    }
  }
}


// PR #10016 Round 2 (corpus 1957 / 3041): an unprototyped call whose D0 is
// explicitly moved via return-only `fmov d8, d0; ...; fmov d0, d8; ret` and
// merged with independent same-width return-only scalar FP defs (with zero
// entry V0 passthrough and branch-only GP sibling calls) resolves to `double`.
// Entry V0 passthrough, GP side-effect stores, Swift ABI, and single-call
// `bl; fmul s0, s8, s0; ret` (potential HFA) must remain fail-closed.
static void test_ret_only_fmov_unprototyped_call_fp_return() {
  for (uint32_t control = 0u; control < 4u; ++control) {
    // 0: positive (DARWIN_ARM64), 1: Swift ABI negative,
    // 2: entry d0 passthrough negative (fmov d8, d0 before bl),
    // 3: GP store side-effect on sibling call negative (str x0, [x2]).
    const uint32_t words[] = {
        0x6DBE23E9u,  // 0: stp d9, d8, [sp, #-32]!
        0xA9017BFDu,  // 1: stp x29, x30, [sp, #16]
        control == 2u ? 0x1E604008u : 0xD503201Fu,  // 2: fmov d8, d0 (entry V0!) | nop
        enc_bl(32),   // 3: bl check_a
        control == 3u ? 0xF9000040u : 0xD503201Fu,  // 4: str x0, [x2] | nop
        control == 2u ? 0xD503201Fu : 0x9E6703E8u,  // 5: nop | fmov d8, xzr
        0x7100201Fu,  // 6: cmp w0, #8
        0x54000101u,  // 7: b.ne +32 (-> 15: merge)
        0xFD400028u,  // 8: ldr d8, [x1]
        enc_bl(40),   // 9: bl check_b
        0x7100041Fu,  // 10: cmp w0, #1
        0x54000080u,  // 11: b.eq +16 (-> 15: merge)
        0x1E604100u,  // 12: fmov d0, d8
        enc_bl(48),   // 13: bl transform_fp
        0x1E604008u,  // 14: fmov d8, d0
        0x1E604100u,  // 15: merge: fmov d0, d8
        0xA9417BFDu,  // 16: ldp x29, x30, [sp, #16]
        0x6CC223E9u,  // 17: ldp d9, d8, [sp], #32
        enc_ret(),    // 18: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = (control == 1u) ? Arm64AbiVariant::DARWIN_SWIFT_ARM64
                                     : Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (control == 0u) {
      CHECK(st == HEX_OK && res.validate.ok && !res.validate.ambiguous_return);
      CHECK(res.text != nullptr && str_contains(res.text, res.text_len, "double "));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
    }
  }
  // Negative control (corpus 3041): single unprototyped call followed by
  // `fmul s0, s8, s0; ret` cannot disprove an HFA `(s0, s1)` return.
  {
    const uint32_t words[] = {
        0x6DBE23E9u,  // 0: stp d9, d8, [sp, #-32]!
        0xA9017BFDu,  // 1: stp x29, x30, [sp, #16]
        0xBD400028u,  // 2: ldr s8, [x1]
        enc_bl(16),   // 3: bl unprototyped_target
        0x1E200900u,  // 4: fmul s0, s8, s0
        0xA9417BFDu,  // 5: ldp x29, x30, [sp, #16]
        0x6CC223E9u,  // 6: ldp d9, d8, [sp], #32
        enc_ret(),    // 7: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}

// PR #10016 Round 2 (corpus 3170): multi-stage PHI selection chain where Stage 1
// selects a return-only FP load `s0` (which either returns directly via a
// call-free path or feeds Stage 2's `fmul s0, s8, s1` after a second selection
// call) resolves to `float` when zero non-spill stores/atomics are reachable.
// Observable stores in Stage 2, storing Stage 1's `s0`, or an opaque Stage 2
// call must all remain fail-closed.
static void test_multistage_phi_fp_selection_chain() {
  for (uint32_t control = 0u; control < 4u; ++control) {
    // 0: positive, 1: Stage 2 non-spill GP store (str w0, [x5]),
    // 2: Stage 1 s0 stored to memory (str s0, [x5]),
    // 3: Stage 2 opaque call with no FP selection (nop instead of fmul).
    const uint32_t words[] = {
        0x1E2E1000u,  // 0: fmov s0, #1.0
        0xB40002E2u,  // 1: cbz x2, +92 (-> 24: ret)
        0x6DBE23E9u,  // 2: stp d9, d8, [sp, #-32]!
        0xA9017BFDu,  // 3: stp x29, x30, [sp, #16]
        enc_bl(32),   // 4: bl rng1
        0x36000060u,  // 5: tbz w0, #0, +12 (-> 8: s1_alt)
        0xAA1303E9u,  // 6: mov x9, x19
        0x14000002u,  // 7: b +8 (-> 9: s1_ld)
        0x91001269u,  // 8: s1_alt: add x9, x19, #4
        0xBD400120u,  // 9: s1_ld: ldr s0, [x9]
        control == 2u ? 0xBD0002C0u : 0xD503201Fu,  // 10: str s0, [x22] | nop
        0xB4000174u,  // 11: cbz x20, +44 (-> 22: epilogue)
        0x1E204008u,  // 12: fmov s8, s0
        enc_bl(40),   // 13: bl rng2
        control == 1u ? 0xB90002C0u : 0xD503201Fu,  // 14: str w0, [x22] | nop
        control == 3u ? 0xD503201Fu : 0x36000060u,  // 15: nop | tbz w0, #0, +12 (-> 18)
        0xAA1503E9u,  // 16: mov x9, x21
        0x14000002u,  // 17: b +8 (-> 19)
        0x910012A9u,  // 18: add x9, x21, #4
        0xBD400121u,  // 19: ldr s1, [x9]
        control == 3u ? 0xD503201Fu : 0x1E210900u,  // 20: nop | fmul s0, s8, s1
        0xD503201Fu,  // 21: nop
        0xA9417BFDu,  // 22: epilogue: ldp x29, x30, [sp, #16]
        0x6CC223E9u,  // 23: ldp d9, d8, [sp], #32
        enc_ret(),    // 24: ret
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.callee_name = resolve_tail_target;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (control == 0u) {
      CHECK(st == HEX_OK && res.validate.ok && !res.validate.ambiguous_return);
      CHECK(res.text != nullptr && str_contains(res.text, res.text_len, "float "));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && res.failed_stage == IRV2_VALIDATE);
    }
  }
}


// #10016: Theorem T2 (sret in x8) must skip already-consumed GP leaves reached
// through a RET-only PHI (positive), while still failing closed when a branch
// computes an unused explicit GP return value into that PHI (negative).
static void test_sret_t2_consumed_gp_phi_vs_unused_gp_ret() {
  // Positive: stores through x8, loads x0=[x0], branches on x0 (consuming it),
  // calls unprototyped helper with explicit FP arg on one arm; joined x0 PHI
  // reaches RET. Theorem T2 resolves this as void (sret) in non-Swift ABI.
  const uint32_t pos_words[] = {
      0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
      0xf900011fu,  // str xzr, [x8]
      0xf9400000u,  // ldr x0, [x0]
      0xb4000060u,  // cbz x0, done (+3 words -> ldp)
      0x1e6e1000u,  // fmov d0, #1.0
      enc_bl(16),   // bl sub_...
      0xa8c17bfdu,  // done: ldp x29, x30, [sp], #16
      enc_ret(),
  };
  // Negative: stores through x8, branches on w1, computes unused `mov x0, #42`
  // on one arm and calls helper(1.0) on the other. Unused explicit GP return
  // leaf must block Theorem T2 and keep Recompile fail-closed.
  const uint32_t neg_words[] = {
      0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
      0xf900011fu,  // str xzr, [x8]
      0x34000081u,  // cbz w1, ret_gp (+4 words -> mov x0, #42)
      0x1e6e1000u,  // fmov d0, #1.0
      enc_bl(16),   // bl sub_...
      0x14000002u,  // b done (+2 words -> ldp)
      0xd2800540u,  // ret_gp: mov x0, #42
      0xa8c17bfdu,  // done: ldp x29, x30, [sp], #16
      enc_ret(),
  };
  for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                   Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = pos_words;
    in.word_count = sizeof(pos_words) / sizeof(pos_words[0]);
    in.base_addr = kBase;
    in.abi_variant = abi;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (abi == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
      CHECK(st == HEX_ERR_UNSUPPORTED);
    } else {
      CHECK(st == HEX_OK);
      CHECK(res.validate.ok && !res.validate.ambiguous_return);
      CHECK(str_contains(res.text, res.text_len, "void sub_"));
    }

    out.reset();
    scratch.reset();
    in.words = neg_words;
    in.word_count = sizeof(neg_words) / sizeof(neg_words[0]);
    const HexStatus neg_st = decompile_arm64_ir_v2(out, scratch, in, &res);
    CHECK(neg_st == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok && res.failed_stage == IRV2_VALIDATE);
  }
}

// #10016: Exact ArenaScope BFS in is_explicit_scalar_fp_def must not falsely
// flag >64-stage call-clobber PHI chains as explicit FP arguments (positive),
// while still detecting an explicit FP argument >64 PHI hops upstream (negative).
static void test_fp_arg_phi_exact_walk_over_64_arms() {
  auto build_chain = [](bool inject_fp_arg, uint32_t* w) -> uint32_t {
    uint32_t n = 0u;
    w[n++] = 0xa9bf7bfdu;  // stp x29, x30, [sp, #-16]!
    w[n++] = 0xf900003fu;  // str xzr, [x1] (non-stack side effect)
    if (inject_fp_arg) {
      w[n++] = 0x1e6e1000u;  // fmov d0, #1.0 (explicit FP arg >64 hops upstream)
    }
    // 40 diamond stages, each with an optional call creating a distinct V0
    // clobber + PHI (>80 distinct V0 SSA nodes in the upstream PHI graph).
    for (int i = 0; i < 40; ++i) {
      w[n++] = 0x34000042u;  // cbz w2, +2 (skip bl)
      w[n++] = enc_bl(200 + i);
    }
    // Final conditional opaque call reaching RET alongside the previous join.
    w[n++] = 0x34000042u;    // cbz w2, done
    w[n++] = enc_bl(300);
    w[n++] = 0xa8c17bfdu;    // done: ldp x29, x30, [sp], #16
    w[n++] = enc_ret();
    return n;
  };
  uint32_t pos[128], neg[128];
  const uint32_t pos_n = build_chain(false, pos);
  const uint32_t neg_n = build_chain(true, neg);
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = pos;
    in.word_count = pos_n;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && !res.validate.ambiguous_return);
  }
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = neg;
    in.word_count = neg_n;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok && res.failed_stage == IRV2_VALIDATE);
  }
}


// #10016 (Agent I, corpus 4939): CallExternSet backed by work_arena supports
// >256 distinct external callees without artificial declaration_conflict.
static void test_call_extern_set_exceeds_256_distinct_callees() {
  static uint32_t words[280];
  uint32_t n = 0u;
  words[n++] = 0xa9bf7bfdu;  // stp x29, x30, [sp, #-16]!
  for (uint32_t k = 0u; k < 270u; ++k) {
    // Each BL targets a distinct external address outside the function.
    words[n++] = enc_bl(static_cast<int32_t>(400u + k * 2u));
  }
  words[n++] = 0xa8c17bfdu;  // ldp x29, x30, [sp], #16
  words[n++] = enc_ret();
  std::unique_ptr<uint8_t[]> big_scratch(new uint8_t[8u * 1024u * 1024u]);
  for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(big_scratch.get(), 8u * 1024u * 1024u);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = "many_externs";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "extern "));
  }
}

// #10016 (Agent I, corpus 4582): unresolved 128-bit CLOBBER_KEEP_LO64 read
// (q15 after blr x8) is annotated with __hex_unknown_post_call_q in Display
// mode while Recompile stays strictly fail-closed.
static void test_display_unresolved_keep_lo64_vec128_snapshot() {
  const uint32_t words[] = {
      0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
      0xaa0003f3u,  // mov x19, x0
      0xd63f0100u,  // blr x8
      0x3d80026fu,  // str q15, [x19]
      0xaa1303e0u,  // mov x0, x19
      0xa8c17bfdu,  // ldp x29, x30, [sp], #16
      enc_ret(),
  };
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "keep_lo64_q15";
    in.name_len = 13u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.validate.unresolved_post_call_fp);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(res.text, res.text_len, "__hex_unknown_post_call_q("));
  }
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "keep_lo64_q15";
    in.name_len = 13u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}

// #10016 (Agent I, corpus 2545/2979/2988/3914): in Display mode, when a
// function has ambiguous_return, a post-call V1 read in an earlier non-RET
// block (whose V0 does not reach RET) is annotated via __hex_unknown_post_call_s,
// while Recompile stays strictly fail-closed.
static void test_display_ambiguous_return_non_ret_block_v1_snapshot() {
  const uint32_t words[] = {
      0xa9be4ff4u,  // stp x20, x19, [sp, #-32]!
      0xa9017bfdu,  // stp x29, x30, [sp, #16]
      0x910043fdu,  // add x29, sp, #16
      0xaa0003f3u,  // mov x19, x0
      0xb40000a1u,  // cbz x1, +20
      0xd63f0100u,  // blr x8 (non-RET block)
      0xf9000660u,  // str x0, [x19, #8] (uses GP return -> not HFA)
      0xbd000261u,  // str s1, [x19] (unresolved post-call v1)
      0x14000001u,  // b +4 (to non-RET merge block)
      0xb4000082u,  // cbz x2, +16
      0x1e6e1000u,  // fmov d0, #1.0 (creates ambiguous GP/FP return)
      0xaa1303e0u,  // mov x0, x19
      0x14000003u,  // b +12
      0x1e601000u,  // fmov d0, #2.0
      0xd2800020u,  // mov x0, #1
      0xa9417bfdu,  // ldp x29, x30, [sp, #16]
      0xa8c24ff4u,  // ldp x20, x19, [sp], #32
      enc_ret(),
  };
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "ambig_nonret_v1";
    in.name_len = 15u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.validate.unresolved_post_call_fp);
    CHECK(str_contains(res.text, res.text_len, "__hex_unknown_post_call_s("));
    CHECK(str_contains(res.text, res.text_len, "/* unresolved GP/FP return */"));
  }
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "ambig_nonret_v1";
    in.name_len = 15u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}

// #10016 (Agent I, corpus 2979/4128): Display-only STR Q of an OP_PHI whose
// incoming arms are all 32-bit scalar FP defs (architecturally zero-extending
// Vn) succeeds in Display mode while Recompile remains fail-closed.
static void test_display_str_q_scalar_fp_zero_ext_phi() {
  const uint32_t words[] = {
      0xb4000061u,  // cbz x1, +12
      0x1e2e1000u,  // fmov s0, #1.0
      0x14000002u,  // b +8
      0x1e201000u,  // fmov s0, #2.0
      0x3d800000u,  // str q0, [x0]
      0xd2800000u,  // mov x0, #0
      enc_ret(),
  };
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "str_q_fp_phi";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, "__hex_a64_store_q("));
  }
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "str_q_fp_phi";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}

// #10016 (Agent I, corpus 4607): a relative jump table whose base pointer is
// joined by an OP_PHI of static adrp+add global addresses emits __hex_jumpout
// in Display mode while Recompile remains strictly fail-closed.
static void test_display_jump_table_phi_static_base() {
  const uint32_t words[] = {
      0xb4000081u,  // cbz x1, +16
      0x9000000du,  // adrp x13, #0x1000
      0x910101adu,  // add x13, x13, #0x40
      0x14000003u,  // b +12
      0x9000000du,  // adrp x13, #0x1000
      0x910101adu,  // add x13, x13, #0x40
      0x1000008bu,  // adr x11, +16 (target inside function)
      0x786079acu,  // ldrh w12, [x13, x0, lsl #1]
      0x8b0c096bu,  // add x11, x11, x12, lsl #2
      0xd61f0160u,  // br x11
      0xd2800020u,  // mov x0, #1
      enc_ret(),
  };
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "jtbl_phi_base";
    in.name_len = 13u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.validate.unresolved_jump_table);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(res.text, res.text_len, "__hex_jumpout("));
  }
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "jtbl_phi_base";
    in.name_len = 13u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}

// #10016 (Agent I, corpus 4964/4965): in Display mode, a scalar V-register
// OP_PHI whose inferred type is 32-bit float but whose incoming arms are
// wider (e.g. 64-bit LDR D) widens its carrier storage to uint64_t so high
// lanes are preserved for lane-1 reads while float uses extract the low 32
// bits explicitly. Recompile stays strictly fail-closed.
static void test_display_widen_mixed_width_vec_phi() {
  const uint32_t words[] = {
      0xb4000062u,  // cbz x2, +12
      0xfd400000u,  // ldr d0, [x0]
      0x14000002u,  // b +8
      0xfd400020u,  // ldr d0, [x1]
      0x1e202801u,  // fadd s1, s0, s0 (32-bit float use)
      0xbd000061u,  // str s1, [x3]
      0x0e0c3c00u,  // umov w0, v0.s[1] (reads bits 32..63)
      enc_ret(),
  };
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "wide_vec_phi_lane1";
    in.name_len = 18u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "uint64_t v1;"));
    CHECK(str_contains(res.text, res.text_len, "((union { uint32_t from; float to; }){ .from = (uint32_t)v1 }).to"));
    CHECK(str_contains(res.text, res.text_len, "__hex_a64_neon_lane_get(32, 1, (unsigned __int128)v1)"));
  }
  {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "wide_vec_phi_lane1";
    in.name_len = 18u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.failed_stage == IRV2_VALIDATE);
  }
}


// #10016 (R11 H2): Single-source terminal BL in joined_call_results, dead x8
// revival, dirty v0 passthrough, and strict negative guards (non-BL bypass path
// and Swift swiftself SP-derived x20).
static void test_joined_single_bl_source_h2() {
  auto run = [](const uint32_t* words, uint32_t count, const char* name, IrV2Result* out_res) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Positive A: multi-block CFG converging on a single terminal BL with dirty v0.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        0xb4000080u,  // cbz x0, +16 (to w#7)
        0xd2800020u,  // mov x0, #1
        0x3dc00020u,  // ldr q0, [x1]
        0x14000003u,  // b +12 (to w#9)
        0xd2800040u,  // mov x0, #2
        0x3dc00040u,  // ldr q0, [x2]
        0x3d8003e0u,  // str q0, [sp] (keeps q0 PHI live into BL)
        0x94000080u,  // bl +0x200
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "h2_single_bl_join", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q2,q3,[sp,#128]"));
  }

  // Positive B: single-block multi-call with single terminal BL and dead computed x8.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        0x94000080u,  // bl +0x200
        0x3dc00020u,  // ldr q0, [x1]
        0x3d8003e0u,  // str q0, [sp]
        0x90000028u,  // adrp x8, +0x1000
        0x91004108u,  // add x8, x8, #16 (dead in non-call SSA, revived for resume_x8_val)
        0x94000090u,  // bl +0x240
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "h2_single_blk_dead_x8", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
  }

  // Negative A: path without a direct BL that modifies X0 reaches RET -> must fail closed.
  // (#10016 R16 Role A: a pure bypass leaving X0:X1/Q0..Q3 untouched is preserved by the
  // resume wrapper's entry bank; modifying X0 on the bypass path must still be rejected.)
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        0xb4000060u,  // cbz x0, +12 (skips BL to mov x0, #1)
        0x94000080u,  // bl +0x200
        0x14000002u,  // b +8 (to epilogue)
        0xd2800020u,  // mov x0, #1 (clobbers entry X0 on call-free path)
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "h2_neg_non_bl_bypass", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Negative B: Swift swiftself caller passing SP-derived x20 -> must fail closed.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9014ff4u,  // stp x20, x19, [sp, #16]
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        0x94000080u,  // bl +0x200
        0x3dc00020u,  // ldr q0, [x1]
        0x3d8003e0u,  // str q0, [sp]
        0x910023f4u,  // add x20, sp, #8 (SP-derived swiftself in x20)
        0x94000090u,  // bl +0x240
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "h2_neg_swiftself_x20", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}

// #10016 (R11 H3): Result-preserving tail stack-canary check (ADRP/LDR/SUBS/CSET/TBNZ
// using scratch x8..x15/xzr) in joined_call_results, plus negative guards when
// compare or cset clobbers return registers x0/x1.
static void test_joined_tail_stack_canary_h3() {
  auto run_mode = [](uint32_t subs_word, uint32_t cset_word, const char* name, IrV2Result* out_res) {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        0x90000028u,  // adrp x8, +0x1000
        0xf9400108u,  // ldr x8, [x8]
        0xf81f83a8u,  // stur x8, [x29, #-8]
        0x3dc00020u,  // ldr q0, [x1]
        0x3d8003e0u,  // str q0, [sp] (forces ret_abi_ambiguous + joined_call_results)
        0x94000080u,  // bl +0x200 (terminal result call)
        0xf85f83a9u,  // ldur x9, [x29, #-8]
        0x90000028u,  // adrp x8, +0x1000
        0xf9400108u,  // ldr x8, [x8]
        subs_word,    // subs x8/x0, x8, x9
        cset_word,    // cset w8/w1, eq
        0x37000068u,  // tbnz w8, #0, +12 (to epilogue w#15)
        0x14000001u,  // b +4 (to w#14)
        0x940000c0u,  // bl +0x300 (__stack_chk_fail)
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Positive: subs x8, x8, x9 (0xeb090108) + cset w8, eq (0x1a9f17e8) preserve X0,X1,Q0..Q3.
  {
    IrV2Result res{};
    CHECK(run_mode(0xeb090108u, 0x1a9f17e8u, "h3_canary_ok", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]"));
  }

  // Negative A: subs x1, x8, x9 (0xeb090101) clobbers X1 (second GP return reg) -> must fail closed.
  {
    IrV2Result res{};
    CHECK(run_mode(0xeb090101u, 0x1a9f17e8u, "h3_canary_clobber_x1_subs", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Negative B: cset w1, eq (0x1a9f17e1) clobbers X1 -> must fail closed.
  {
    IrV2Result res{};
    CHECK(run_mode(0xeb090108u, 0x1a9f17e1u, "h3_canary_clobber_x1", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}


// #10016 (R13 Wave 4 Agent B): joined_call_results R1a (non-result post-BL stores/ALU),
// R1b (callee-saved FP pair ldp d8..d15), R1c (pre/post-index stp/ldp GP & FP),
// plus strict negative guards (post-BL x0/s0/sp write, ldp d0,d1, mismatched imm,
// call-free skip path) and Display mode invariance.
static void test_joined_call_results_r13_w4_r1abc() {
  auto run = [](const uint32_t* words, uint32_t count, const char* name, IrV2Result* out_res,
                IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Pos 1 (R1a, 1590 shape): post-BL movz w8 + strb wzr, [x19, x8] + cmp w8, #1.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0xaa0103f4u,  // 5  mov x20, x1
        0x3dc00020u,  // 6  ldr q0, [x1]
        0x3d8003e0u,  // 7  str q0, [sp] (opaque join trigger)
        0x94000080u,  // 7  bl +0x200
        0x39408288u,  // 8  ldrb w8, [x20, #32]
        0x7100051fu,  // 9  cmp w8, #1 (DEC_SUB_IMM rd=31 SETS_FLAGS)
        0x54000081u,  // 10 b.ne +16 (to 14)
        0x94000090u,  // 11 bl +0x240
        0x5282ed08u,  // 12 mov w8, #0x1768 (DEC_MOVZ rd=8)
        0x38286a7fu,  // 13 strb wzr, [x19, x8] (DEC_MEM_STORE non-writeback)
        0xa9437bfdu,  // 14 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 15 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 16 add sp, sp, #64
        enc_ret(),    // 17 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_r1a_post_bl_store", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]"));

    IrV2Result rd{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_r1a_disp", &rd, IrV2OutputIntent::Display) == HEX_OK);
    CHECK(rd.text && !str_contains(rd.text, rd.text_len, "hex_bank"));
  }

  // Pos 2 (R1b, 3114 shape): callee-saved FP pair stp/ldp d9, d8, [sp, #16].
  {
    const uint32_t words[] = {
        0xd10143ffu,  // 0  sub sp, sp, #80
        0x6d0123e9u,  // 1  stp d9, d8, [sp, #16]
        0xa9034ff4u,  // 2  stp x20, x19, [sp, #48]
        0xa9047bfdu,  // 3  stp x29, x30, [sp, #64]
        0x910103fdu,  // 4  add x29, sp, #64
        0xaa0003f3u,  // 5  mov x19, x0
        0x34000060u,  // 6  cbz w0, +12 (to 9)
        0x94000080u,  // 7  bl +0x200
        0x14000002u,  // 8  b +8 (to 10)
        0x94000090u,  // 9  bl +0x240
        0xa9447bfdu,  // 10 ldp x29, x30, [sp, #64]
        0xa9434ff4u,  // 11 ldp x20, x19, [sp, #48]
        0x6d4123e9u,  // 12 ldp d9, d8, [sp, #16]
        0x910143ffu,  // 13 add sp, sp, #80
        enc_ret(),    // 14 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_r1b_fp_pair_ldp", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]"));
  }

  // Pos 3 (R1c, 1161 shape): GP pre-index stp x20, x19, [sp, #-32]! + post-index ldp [sp], #32.
  {
    const uint32_t words[] = {
        0xa9be4ff4u,  // 0  stp x20, x19, [sp, #-32]!
        0xa9017bfdu,  // 1  stp x29, x30, [sp, #16]
        0x910043fdu,  // 2  add x29, sp, #16
        0xaa0003f3u,  // 3  mov x19, x0
        0x34000060u,  // 4  cbz w0, +12 (to 7)
        0x94000080u,  // 5  bl +0x200
        0x14000002u,  // 6  b +8 (to 8)
        0x94000090u,  // 7  bl +0x240
        0xa9417bfdu,  // 8  ldp x29, x30, [sp, #16]
        0xa8c24ff4u,  // 9  ldp x20, x19, [sp], #32
        enc_ret(),    // 10 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_r1c_gp_prepost", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]"));
  }

  // Pos 4 (R1c, 1268 shape): FP pre-index stp d9, d8, [sp, #-64]! + post-index ldp d9, d8, [sp], #64.
  {
    const uint32_t words[] = {
        0x6dbc23e9u,  // 0  stp d9, d8, [sp, #-64]!
        0xa90157f6u,  // 1  stp x22, x21, [sp, #16]
        0xa9024ff4u,  // 2  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 3  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 4  add x29, sp, #48
        0xaa0003f3u,  // 5  mov x19, x0
        0x34000060u,  // 6  cbz w0, +12 (to 9)
        0x94000080u,  // 7  bl +0x200
        0x14000002u,  // 8  b +8 (to 10)
        0x94000090u,  // 9  bl +0x240
        0xa9437bfdu,  // 10 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 11 ldp x20, x19, [sp, #32]
        0xa94157f6u,  // 12 ldp x22, x21, [sp, #16]
        0x6cc423e9u,  // 13 ldp d9, d8, [sp], #64
        enc_ret(),    // 14 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_r1c_fp_prepost", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]"));
  }

  // Neg 1: post-BL write to x0/x1/s0/sp on an opaque joined call path -> must reject.
  const uint32_t bad_post_bl[] = {
      0x52800021u,  // mov w1, #1 (clobbers X1)
      0x91000500u,  // add x0, x8, #1 (clobbers X0)
      0x1e2e1000u,  // fmov s0, #1.0 (clobbers S0)
      0xf8008c08u,  // str x8, [x0, #8]! (pre-index writeback clobbers X0)
      0x9100411fu,  // add sp, x8, #16 (DEC_ADD_IMM rd=31 without SETS_FLAGS -> writes SP)
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_post_bl) / sizeof(bad_post_bl[0]); ++bi) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x34000060u,  // 5  cbz w0, +12 (to 8)
        0x94000080u,  // 6  bl +0x200
        0x14000003u,  // 7  b +12 (to 10)
        0x94000090u,  // 8  bl +0x240
        bad_post_bl[bi],  // 9  clobbers return reg or sp on arm B
        0xa9437bfdu,  // 10 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 11 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 12 add sp, sp, #64
        enc_ret(),    // 13 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_neg_post_bl", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 2: ldp d0, d1, [sp, #16] after BL on one arm (clobbers FP return regs d0, d1) -> must reject.
  {
    const uint32_t words[] = {
        0xd10143ffu,  // 0  sub sp, sp, #80
        0x6d0107e0u,  // 1  stp d0, d1, [sp, #16]
        0xa9034ff4u,  // 2  stp x20, x19, [sp, #48]
        0xa9047bfdu,  // 3  stp x29, x30, [sp, #64]
        0x910103fdu,  // 4  add x29, sp, #64
        0xaa0003f3u,  // 5  mov x19, x0
        0x34000060u,  // 6  cbz w0, +12 (to 9)
        0x94000080u,  // 7  bl +0x200
        0x14000003u,  // 8  b +12 (to 11)
        0x94000090u,  // 9  bl +0x240
        0x6d4107e0u,  // 10 ldp d0, d1, [sp, #16] (clobbers d0, d1!)
        0xa9447bfdu,  // 11 ldp x29, x30, [sp, #64]
        0xa9434ff4u,  // 12 ldp x20, x19, [sp, #48]
        0x910143ffu,  // 13 add sp, sp, #80
        enc_ret(),    // 14 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_neg_ldp_d0_d1", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 3: mismatched pre/post-index immediate (stp [sp, #-32]! vs ldp [sp], #16) -> must reject.
  {
    const uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f3u,
        0x34000060u, 0x94000080u, 0x14000002u, 0x94000090u,
        0xa9417bfdu, 0xa8c14ff4u, enc_ret(),
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_neg_imm_mismatch", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 4: call-free skip path that modifies X1 -> must reject.
  // (#10016 R16 Role A: pure passthrough 1044/1865 shape is now proven sound via
  // entry bank restoration; clobbering X1 on the call-free path must still reject.)
  {
    const uint32_t words[] = {
        0xa9be4ff4u,  // 0  stp x20, x19, [sp, #-32]!
        0xa9017bfdu,  // 1  stp x29, x30, [sp, #16]
        0x910043fdu,  // 2  add x29, sp, #16
        0xaa0003f3u,  // 3  mov x19, x0
        0x34000060u,  // 4  cbz w0, +12 (skip BL to mov x1, #1 at 7)
        0x94000080u,  // 5  bl +0x200
        0x14000002u,  // 6  b +8 (to epilogue at 8)
        0xd2800021u,  // 7  mov x1, #1 (clobbers entry X1 on call-free path)
        0xa9417bfdu,  // 8  ldp x29, x30, [sp, #16]
        0xa8c24ff4u,  // 9  ldp x20, x19, [sp], #32
        enc_ret(),    // 10 ret
    };
    IrV2Result res{};
    CHECK(run(words, sizeof(words) / sizeof(words[0]), "w4_neg_call_free_skip", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}

// #10016 (R14 Wave 2A Agent H3): UB-free wide CFG (>64 blocks) & >32 calls
// in joined_call_results (H3-A), plus SP-based 64-bit callee-saved DEC_MEM_LOAD
// post-index and FP restore rules (H1-A), with positive + negative controls.
namespace hex::decompiler::ir {
bool joined_call_results_for_test(hex::Arena& scratch_arena, const SsaFunction& fn);
}  // namespace hex::decompiler::ir

static void test_joined_call_results_r14_h3_h1a() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  auto run_join_check = [](const uint32_t* words, uint32_t count) -> int {
    hex::Arena scratch;
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    SsaFunction fn{};
    const HexStatus st = build_and_optimize_arm64_ssa(scratch, words, count, kBase, &opts, &fn);
    if (st != HEX_OK) return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };

  // Helper to build a >=70-block, >=35-call AAPCS64 function.
  // Prologue: sub sp, sp, #64; stp x20, x19, [sp, #32]; stp x29, x30, [sp, #48];
  //           add x29, sp, #48; mov x19, x0; mov x20, x1
  // 34 sequential cbz w20 diamonds (each adds 2 blocks + 1 BL, first BL sets x8=sp+0x10
  // so resumable_frame_general activates with has_unresolved_gap=true), followed by
  // a final 2-arm BL join (2 more BLs, 3 blocks) and epilogue (1 block) => 72 blocks, 36 calls.
  auto build_wide_cfg = [](uint32_t* w, uint32_t& n, bool early_call_free_skip,
                           uint32_t post_bl_extra_insn) {
    n = 0u;
    w[n++] = 0xd10143ffu;  // 0  sub sp, sp, #80
    w[n++] = 0xa90257f6u;  // 1  stp x22, x21, [sp, #32]
    w[n++] = 0xa9034ff4u;  // 2  stp x20, x19, [sp, #48]
    w[n++] = 0xa9047bfdu;  // 3  stp x29, x30, [sp, #64]
    w[n++] = 0x910103fdu;  // 4  add x29, sp, #64
    w[n++] = 0xaa0003f3u;  // 5  mov x19, x0
    w[n++] = 0xaa0103f4u;  // 6  mov x20, x1
    const uint32_t skip_patch_idx = n;
    if (early_call_free_skip) {
      w[n++] = 0x34000000u;  // placeholder: cbz w20, epilogue
    }
    // Unconditional first BL with X8 = SP+0 (and stack store [sp, #16]) so
    // resumable_frame_general activates cleanly without any X8 PHI.
    w[n++] = 0xf9000be0u;        // str x0, [sp, #16]
    w[n++] = 0x910003e8u;        // add x8, sp, #0 (X8 = SP+0 -> has_unresolved_gap)
    w[n++] = 0x940000f0u;        // bl (call #1)
    // 33 diamonds -> 66 blocks, 33 BLs
    for (uint32_t i = 0u; i < 33u; ++i) {
      w[n++] = 0x34000060u | 20u;  // cbz w20, +12 (skip mov + bl)
      w[n++] = 0xaa1303e0u;        // mov x0, x19
      w[n++] = 0x94000100u + i;    // bl
    }
    // Final 2-arm BL join (guarantees every path passes through BL unless early_call_free_skip)
    w[n++] = 0x34000080u | 20u;  // cbz w20, +16 (to arm B)
    w[n++] = 0xaa1303e0u;        // arm A: mov x0, x19
    w[n++] = 0x94000200u;        // arm A: bl
    const uint32_t arm_a_b_idx = n;
    w[n++] = 0x14000000u;        // placeholder: b epilogue
    w[n++] = 0xaa1303e0u;        // arm B: mov x0, x19
    w[n++] = 0x94000210u;        // arm B: bl
    if (post_bl_extra_insn) {
      w[n++] = post_bl_extra_insn;
    }
    if (early_call_free_skip) {
      // (#10016 R16 Role A): clobber X0 on the call-free skip path so wide-CFG
      // backward walk must still reject it.
      w[n++] = 0x14000002u;      // b +8 (arm B skips clobber to epilogue)
      const uint32_t clobber_idx = n;
      w[n++] = 0xd2800020u;      // mov x0, #1 (clobbers entry X0 on call-free path)
      const uint32_t diff = clobber_idx - skip_patch_idx;
      w[skip_patch_idx] = 0x34000000u | ((diff & 0x7ffffu) << 5u) | 20u;
    }
    const uint32_t epi_idx = n;
    w[arm_a_b_idx] = 0x14000000u | ((epi_idx - arm_a_b_idx) & 0x3ffffffu);
    w[n++] = 0xa9447bfdu;  // ldp x29, x30, [sp, #64]
    w[n++] = 0xa9434ff4u;  // ldp x20, x19, [sp, #48]
    w[n++] = 0xa94257f6u;  // ldp x22, x21, [sp, #32]
    w[n++] = 0x910143ffu;  // add sp, sp, #80
    w[n++] = enc_ret();    // ret
  };

  // Pos 1 (H3-A): 72-block / 36-call joined-result CFG (block indices >= 64 under UBSan).
  {
    uint32_t words[256];
    uint32_t n = 0u;
    build_wide_cfg(words, n, /*early_call_free_skip=*/false, /*post_bl_extra_insn=*/0u);
    CHECK(run_join_check(words, n) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, n, "r14_h3_wide_cfg_pos", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#176]"));

    // Display mode must remain untouched (no hex_bank).
    IrV2Result rd{};
    CHECK(run_decompile(words, n, "r14_h3_wide_cfg_disp", &rd, IrV2OutputIntent::Display) == HEX_OK);
    CHECK(rd.text && !str_contains(rd.text, rd.text_len, "hex_bank"));
  }

  // Neg 1 (H3-A): 70+-block call-free early-return path -> must reject.
  {
    uint32_t words[256];
    uint32_t n = 0u;
    build_wide_cfg(words, n, /*early_call_free_skip=*/true, /*post_bl_extra_insn=*/0u);
    CHECK(run_join_check(words, n) == 0);
    IrV2Result res{};
    CHECK(run_decompile(words, n, "r14_h3_wide_cfg_neg_callfree", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 2 (H3-A): 70+-block / 36-call post-BL `ldr x0, [sp]` clobber -> must reject.
  {
    uint32_t words[256];
    uint32_t n = 0u;
    build_wide_cfg(words, n, /*early_call_free_skip=*/false, /*post_bl_extra_insn=*/0xf94003e0u);
    CHECK(run_join_check(words, n) == 0);
    IrV2Result res{};
    CHECK(run_decompile(words, n, "r14_h3_wide_cfg_neg_ldrx0", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Pos 2 (H1-A): single-reg post-index `ldr d8, [sp], #0x20` epilogue restore.
  {
    const uint32_t words[] = {
        0xfc1e0fe8u,  // 0  str d8, [sp, #-0x20]!
        0xa9017bfdu,  // 1  stp x29, x30, [sp, #16]
        0x910043fdu,  // 2  add x29, sp, #16
        0x34000060u,  // 3  cbz w0, +12 (to 6)
        0x94000080u,  // 4  bl +0x200
        0x14000002u,  // 5  b +8 (to 7)
        0x94000090u,  // 6  bl +0x240
        0xa9417bfdu,  // 7  ldp x29, x30, [sp, #16]
        0xfc4207e8u,  // 8  ldr d8, [sp], #0x20
        enc_ret(),    // 9  ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Pos 3 (H1-A): single-reg post-index `ldr x19, [sp], #0x20` epilogue restore.
  {
    const uint32_t words[] = {
        0xf81e0ff3u,  // 0  str x19, [sp, #-0x20]!
        0xa9017bfdu,  // 1  stp x29, x30, [sp, #16]
        0x910043fdu,  // 2  add x29, sp, #16
        0xaa0003f3u,  // 3  mov x19, x0
        0x34000060u,  // 4  cbz w0, +12 (to 7)
        0x94000080u,  // 5  bl +0x200
        0x14000002u,  // 6  b +8 (to 8)
        0x94000090u,  // 7  bl +0x240
        0xa9417bfdu,  // 8  ldp x29, x30, [sp, #16]
        0xf84207f3u,  // 9  ldr x19, [sp], #0x20
        enc_ret(),    // 10 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Pos 4 (H1-A): non-writeback FP callee-saved `ldr d8, [sp, #0x10]` epilogue restore.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xfd000be8u,  // 1  str d8, [sp, #16]
        0xa9024ff4u,  // 2  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 3  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 4  add x29, sp, #48
        0x34000060u,  // 5  cbz w0, +12 (to 8)
        0x94000080u,  // 6  bl +0x200
        0x14000002u,  // 7  b +8 (to 9)
        0x94000090u,  // 8  bl +0x240
        0xa9437bfdu,  // 9  ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 10 ldp x20, x19, [sp, #32]
        0xfd400be8u,  // 11 ldr d8, [sp, #16]
        0x910103ffu,  // 12 add sp, sp, #64
        enc_ret(),    // 13 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Neg 3..5 (H1-A): disallowed DEC_MEM_LOAD variants on post-BL path -> must reject.
  //   - ldr x0, [sp], #0x20    (post-index into x0 -> clobbers return reg)
  //   - ldr x9, [x0, #0x18]!   (ADDR_PRE_INDEX -> clobbers x0 base; protects 3646)
  //   - ldr x19, [x1], #0x10   (post-index non-SP base x1 -> clobbers x1)
  const uint32_t bad_loads[] = {
      0xf84207e0u,  // ldr x0, [sp], #0x20
      0xf8418c09u,  // ldr x9, [x0, #0x18]!
      0xf8410433u,  // ldr x19, [x1], #0x10
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_loads) / sizeof(bad_loads[0]); ++bi) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0x34000060u,  // 4  cbz w0, +12 (to 7)
        0x94000080u,  // 5  bl +0x200
        0x14000003u,  // 6  b +12 (to 9)
        0x94000090u,  // 7  bl +0x240
        bad_loads[bi],  // 8  disallowed load on arm B
        0xa9437bfdu,  // 9  ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 10 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 11 add sp, sp, #64
        enc_ret(),    // 12 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 0);
    if (bi == 2u) {
      // Non-SP post-index leaves X0 as the opaque BL result (ret_abi_ambiguous=true),
      // so full Recompile decompilation must also fail closed.
      IrV2Result res{};
      CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                          "r14_h1a_neg_load", &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok);
    }
  }
}

// #10016 (R14 Wave 2B Agent H3): Fix H2-A — strictly non-result-clobbering
// post-BL instructions in joined_call_results: DEC_FP_CMP (fcmp), DEC_ATOMIC_LDXR /
// DEC_ATOMIC_STXR with scratch dest/status in x8..x28, and DEC_FP_MOV FP->GP
// (FP_MOV_TO_GP) into x8..x28, with strict negative controls.
static void test_joined_call_results_r14_h2a() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  auto run_join_check = [](const uint32_t* words, uint32_t count) -> int {
    hex::Arena scratch;
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    SsaFunction fn{};
    const HexStatus st = build_and_optimize_arm64_ssa(scratch, words, count, kBase, &opts, &fn);
    if (st != HEX_OK) return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };

  // Pos 1 (H2-A, 1289 shape): post-BL `fcmp s8, #0.0` (NZCV only).
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x34000080u,  // 5  cbz w0, +16 (to 9)
        0x94000080u,  // 6  bl +0x200
        0x1e202108u,  // 7  fcmp s8, #0.0
        0x14000002u,  // 8  b +8 (to 10)
        0x94000090u,  // 9  bl +0x240
        0xa9437bfdu,  // 10 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 11 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 12 add sp, sp, #64
        enc_ret(),    // 13 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r14_h2a_fcmp", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));

    IrV2Result rd{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r14_h2a_fcmp_disp", &rd,
                        IrV2OutputIntent::Display) == HEX_OK);
    CHECK(rd.text && !str_contains(rd.text, rd.text_len, "hex_bank"));
  }

  // Pos 2 (H2-A, 2758/2227/3990/4833 shape): post-BL LL/SC `ldaxr w9` + `sub w10` + `stlxr w11` + `cbnz w11`.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x3dc00020u,  // 5  ldr q0, [x1]
        0x3d8003e0u,  // 6  str q0, [sp] (keeps ret_abi_ambiguous=true across LL/SC loop)
        0x34000100u,  // 7  cbz w0, +32 (to 15)
        0x94000080u,  // 8  bl +0x200
        0xaa1303e8u,  // 9  mov x8, x19
        0x885ffd09u,  // 10 ldaxr w9, [x8]
        0x5100052au,  // 11 sub w10, w9, #1
        0x880bfd0au,  // 12 stlxr w11, w10, [x8]
        0x35ffffabu,  // 13 cbnz w11, -12 (to 10)
        0x14000002u,  // 14 b +8 (to 16)
        0x94000090u,  // 15 bl +0x240
        0xa9437bfdu,  // 16 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 17 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 18 add sp, sp, #64
        enc_ret(),    // 19 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r14_h2a_atomic", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
  }

  // Pos 3 (H2-A, 2313 shape): post-BL `fmov x8, d0` / `fmov x8, d8` (FP->GP into scratch x8).
  {
    const uint32_t words_d0[] = {
        0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
        0xaa0003f3u, 0x34000080u, 0x94000080u, 0x9e660008u,  // fmov x8, d0
        0x14000002u, 0x94000090u, 0xa9437bfdu, 0xa9424ff4u,
        0x910103ffu, enc_ret(),
    };
    CHECK(run_join_check(words_d0, sizeof(words_d0) / sizeof(words_d0[0])) == 1);

    const uint32_t words_d8[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x34000080u,  // 5  cbz w0, +16 (to 9)
        0x94000080u,  // 6  bl +0x200
        0x9e660108u,  // 7  fmov x8, d8
        0x14000002u,  // 8  b +8 (to 10)
        0x94000090u,  // 9  bl +0x240
        0xa9437bfdu,  // 10 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 11 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 12 add sp, sp, #64
        enc_ret(),    // 13 ret
    };
    CHECK(run_join_check(words_d8, sizeof(words_d8) / sizeof(words_d8[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words_d8, sizeof(words_d8) / sizeof(words_d8[0]), "r14_h2a_fmov_gp", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
  }

  // Neg 1..5 (H2-A): clobbering post-BL instructions -> joined_call_results MUST reject.
  //   - stlxr w0, w9, [x8]  (status reg w0 clobbers X0)
  //   - ldaxr x0, [x8]      (dest reg x0 clobbers X0)
  //   - fmov d1, d9         (FP dest d1 clobbers Q1)
  //   - fmul s0, s8, s0     (FP binop clobbers Q0)
  //   - fmov x0, d0         (FP->GP into x0 clobbers X0)
  const uint32_t bad_insns[] = {
      0x8800fd09u,  // stlxr w0, w9, [x8]
      0xc85ffd00u,  // ldaxr x0, [x8]
      0x1e604121u,  // fmov d1, d9
      0x1e200900u,  // fmul s0, s8, s0
      0x9e660000u,  // fmov x0, d0
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_insns) / sizeof(bad_insns[0]); ++bi) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x340000a0u,  // 5  cbz w0, +20 (to 10)
        0x94000080u,  // 6  bl +0x200
        0xaa1303e8u,  // 7  mov x8, x19
        bad_insns[bi],  // 8  clobbers return reg
        0x14000002u,  // 9  b +8 (to 11)
        0x94000090u,  // 10 bl +0x240
        0xa9437bfdu,  // 11 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 12 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 13 add sp, sp, #64
        enc_ret(),    // 14 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 0);
    if (bi == 2u) {
      // fmov d1, d9 leaves x0 as opaque BL result (ret_abi_ambiguous=true),
      // so full Recompile decompilation must also fail closed.
      IrV2Result res{};
      CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                          "r14_h2a_neg_fmov_d1", &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok);
    }
  }
}


// #10016 (R15 Wave 2A Role B + Cluster M-1):
// Strictly admit scratch-register DEC_BLR (x8..x15, plain 64-bit, flags==0)
// and non-writeback 64-bit GP DEC_LDP into x8..x28 in joined_call_results,
// requiring resume_x8_general when any BLR join source is present.
static void test_joined_call_results_r15_b_m1() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  auto run_join_check = [](const uint32_t* words, uint32_t count) -> int {
    hex::Arena scratch;
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    SsaFunction fn{};
    const HexStatus st = build_and_optimize_arm64_ssa(scratch, words, count, kBase, &opts, &fn);
    if (st != HEX_OK) return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };

  // Pos 1 (Role B — BLR X8, 3008/3185/4406 shape): 3-call fixed frame with
  // vtable `blr x8` joining with `bl` into RET.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x94000070u,  // 5  bl +0x1c0 (call 1)
        0x340000e0u,  // 6  cbz w0, +28 (to 13)
        0xf9400268u,  // 7  ldr x8, [x19]
        0xf9400908u,  // 8  ldr x8, [x8, #16]
        0xaa1303e0u,  // 9  mov x0, x19
        0xd63f0100u,  // 10 blr x8 (call 2 — join source)
        0x14000003u,  // 11 b +12 (to 14)
        0xd503201fu,  // 12 nop
        0x94000090u,  // 13 bl +0x240 (call 3 — join source)
        0xa9437bfdu,  // 14 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 15 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 16 add sp, sp, #64
        enc_ret(),    // 17 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r15_b_blr_x8", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));

    IrV2Result rd{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r15_b_blr_x8_disp", &rd,
                        IrV2OutputIntent::Display) == HEX_OK);
    CHECK(rd.text && !str_contains(rd.text, rd.text_len, "hex_bank"));
  }

  // Pos 2 (Role B — BLR X9 with distinct non-SP X8, 1289 shape):
  // `ldr x8, [x19, #224]; ldr x9, [x8, #16]; mov x0, x8; blr x9` joins with `bl`.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x94000070u,  // 5  bl +0x1c0 (call 1)
        0x340000e0u,  // 6  cbz w0, +28 (to 13)
        0xf9407268u,  // 7  ldr x8, [x19, #224]
        0xf9400909u,  // 8  ldr x9, [x8, #16]
        0xaa0803e0u,  // 9  mov x0, x8
        0xd63f0120u,  // 10 blr x9 (call 2 — join source)
        0x14000003u,  // 11 b +12 (to 14)
        0xd503201fu,  // 12 nop
        0x94000090u,  // 13 bl +0x240 (call 3 — join source)
        0xa9437bfdu,  // 14 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 15 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 16 add sp, sp, #64
        enc_ret(),    // 17 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r15_b_blr_x9", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
  }

  // Pos 3 (Cluster M-1 — 2574 shape): non-writeback 64-bit GP `ldp x22, x23, [x0]`
  // after BL, branching to epilogue on `b.eq`, joining with BLR X8 path.
  {
    const uint32_t words[] = {
        0xd10183ffu,  // 0  sub sp, sp, #96
        0xa9025ff8u,  // 1  stp x24, x23, [sp, #32]
        0xa90357f6u,  // 2  stp x22, x21, [sp, #48]
        0xa9044ff4u,  // 3  stp x20, x19, [sp, #64]
        0xa9057bfdu,  // 4  stp x29, x30, [sp, #80]
        0x910143fdu,  // 5  add x29, sp, #80
        0xaa0003f3u,  // 6  mov x19, x0
        0x3dc00020u,  // 7  ldr q0, [x1]
        0x3d8003e0u,  // 8  str q0, [sp] (keeps ret_abi_ambiguous=true across ldp)
        0x94000070u,  // 9  bl +0x1c0 (call 1 — join source)
        0xa9405e76u,  // 10 ldp x22, x23, [x19]
        0xeb1702dfu,  // 11 cmp x22, x23
        0x54000100u,  // 12 b.eq +32 (to 20)
        0x94000080u,  // 11 bl +0x200 (call 2)
        0xf9400268u,  // 12 ldr x8, [x19]
        0xf9400908u,  // 13 ldr x8, [x8, #16]
        0xaa1303e0u,  // 14 mov x0, x19
        0xd63f0100u,  // 15 blr x8 (call 3 — join source)
        0x14000002u,  // 16 b +8 (to 18)
        0xd503201fu,  // 17 nop
        0xa9457bfdu,  // 18 ldp x29, x30, [sp, #80]
        0xa9444ff4u,  // 19 ldp x20, x19, [sp, #64]
        0xa94357f6u,  // 20 ldp x22, x21, [sp, #48]
        0xa9425ff8u,  // 21 ldp x24, x23, [sp, #32]
        0x910183ffu,  // 22 add sp, sp, #96
        enc_ret(),    // 23 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]), "r15_m1_ldp_gp", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]"));
  }

  // Pos 4 (Cluster M-1): non-writeback 64-bit GP `ldp x8, x9, [x19, #16]` post-BL.
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
        0xaa0003f3u, 0x34000080u, 0x94000080u, 0xa9405c16u,  // ldp x22, x23, [x0] (2574)
        0x14000002u, 0x94000090u, 0xa9437bfdu, 0xa9424ff4u,
        0x910103ffu, enc_ret(),
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Neg 1..4 (Role B): unsafe BLR registers / PAC must be rejected by joined_call_results.
  //   - blr x0   (arg/return register < 8)
  //   - blr x19  (callee-saved register > 15)
  //   - blr x16  (IP0 / shim scratch register > 15)
  //   - blraa x8, x9 (PAC authenticated indirect call)
  const uint32_t bad_blrs[] = {
      0xd63f0000u,  // blr x0
      0xd63f0260u,  // blr x19
      0xd63f0200u,  // blr x16
      0xd73f0909u,  // blraa x8, x9
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_blrs) / sizeof(bad_blrs[0]); ++bi) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xaa0003f3u,  // 4  mov x19, x0
        0x94000070u,  // 5  bl +0x1c0
        0x34000080u,  // 6  cbz w0, +16 (to 10)
        bad_blrs[bi], // 7  disallowed BLR / PAC
        0x14000003u,  // 8  b +12 (to 11)
        0xd503201fu,  // 9  nop
        0x94000090u,  // 10 bl +0x240
        0xa9437bfdu,  // 11 ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 12 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 13 add sp, sp, #64
        enc_ret(),    // 14 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 0);
    if (bi < 2u) {
      IrV2Result res{};
      CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                          bi == 0u ? "r15_b_neg_blr_x0" : "r15_b_neg_blr_x19",
                          &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok);
    }
  }

  // Neg 5..9 (Cluster M-1): unsafe DEC_LDP variants must be rejected by joined_call_results.
  //   - ldp x0, x8, [x19]      (clobbers x0)
  //   - ldp x8, x29, [x19]     (clobbers x29 on non-SP)
  //   - ldp x8, x9, [x19], #16 (post-index writeback on non-SP)
  //   - ldp x8, x9, [x19, #16]! (pre-index writeback on non-SP)
  //   - ldp d8, d9, [x19]      (SIMD on non-SP)
  const uint32_t bad_ldps[] = {
      0xa9402260u,  // ldp x0, x8, [x19]
      0xa9407668u,  // ldp x8, x29, [x19]
      0xa8c12668u,  // ldp x8, x9, [x19], #16
      0xa9c12668u,  // ldp x8, x9, [x19, #16]!
      0x6d402668u,  // ldp d8, d9, [x19]
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_ldps) / sizeof(bad_ldps[0]); ++bi) {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
        0xaa0003f3u, 0x34000080u, 0x94000080u, bad_ldps[bi],
        0x14000002u, 0x94000090u, 0xa9437bfdu, 0xa9424ff4u,
        0x910103ffu, enc_ret(),
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 0);
    if (bi == 0u) {
      IrV2Result res{};
      CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                          "r15_m1_neg_ldp_x0", &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok);
    }
  }

  // Neg 10 (Role B — non-resume_x8_general gate, 1520 shape): single-call BLR X8
  // with Swift X20 context overwrite and ret_abi_ambiguous=true must fail closed
  // in Recompile even when joined_call_results recognizes the scratch BLR.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0xa9415288u,  // 4  ldp x8, x20, [x20, #16]
        0xad400400u,  // 5  ldp q0, q1, [x0]
        0xad0007e0u,  // 6  stp q0, q1, [sp]
        0x910003e0u,  // 7  mov x0, sp
        0xd63f0100u,  // 8  blr x8
        0xa9437bfdu,  // 9  ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 10 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 11 add sp, sp, #64
        enc_ret(),    // 12 ret
    };
    CHECK(run_join_check(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r15_b_neg_non_resume_x8", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}


// #10016 (R15 Wave 2B Role L — forward_joined_result_keep_x0):
// Admit strictly non-writeback 64-bit GP loads into X0 from SP/FP
// (`ldr x0, [sp, #off]` / `ldur x0, [x29, #off]`) in joined_call_results when
// the C helper preserves SSA X0 as its return value and the resume_x8_general
// epilogue restores ONLY x1 + q0..q3 (never clobbering X0 with `ldp x0,x1,[sp]`).
static void test_joined_call_results_r15_l_keep_x0() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Pos 1 (Cluster L-A — RefPtr dtor shape: 3083/3084/3186/3023/2989):
  // `bl` followed by `ldr x0, [sp, #8]`, `cbz x0, epilogue`, refcount dec,
  // `b.ne epilogue`, vtable `blr x8`.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0x94000070u,  // 5  bl +0x1c0
        0x910023e0u,  // 6  add x0, sp, #8
        0x52800028u,  // 7  mov w8, #1 (clobbers entry x8 so bl is not sret)
        0x1e2703e0u,  // 8  fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000080u,  // 9  bl +0x200
        0xf94007e0u,  // 10 ldr x0, [sp, #8]
        0xb4000100u,  // 11 cbz x0, +0x20 (to 19)
        0xb9400808u,  // 12 ldr w8, [x0, #8]
        0x71000508u,  // 13 subs w8, w8, #1
        0xb9000808u,  // 14 str w8, [x0, #8]
        0x54000081u,  // 15 b.ne +0x10 (to 19)
        0xf9400008u,  // 16 ldr x8, [x0]
        0xf9400508u,  // 17 ldr x8, [x8, #8]
        0xd63f0100u,  // 18 blr x8
        0xa9437bfdu,  // 19 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 20 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 21 add sp, sp, #0x40
        enc_ret(),    // 22 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r15_l_pos_refptr_sp", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
    CHECK(c.find("static void hex_body_") == std::string::npos);
  }

  // Pos 2 (Cluster L-B — std::function dtor shape with FP-relative `ldur x0, [x29, #-0x18]`):
  // `bl` followed by `ldur x0, [x29, #-0x18]`, SBO check, `cbz x0`, `blr x8`.
  {
    const uint32_t words[] = {
        0xd10143ffu,  // 0  sub sp, sp, #0x50
        0xa9034ff4u,  // 1  stp x20, x19, [sp, #0x30]
        0xa9047bfdu,  // 2  stp x29, x30, [sp, #0x40]
        0x910103fdu,  // 3  add x29, sp, #0x40
        0x910023f3u,  // 4  add x19, sp, #8
        0xf81e83a0u,  // 5  stur x0, [x29, #-0x18]
        0x94000070u,  // 6  bl +0x1c0
        0x910023e1u,  // 7  add x1, sp, #8
        0x52800028u,  // 8  mov w8, #1 (clobbers entry x8 so bl is not sret)
        0x1e2703e0u,  // 9  fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000080u,  // 10 bl +0x200
        0xf85e83a0u,  // 11 ldur x0, [x29, #-0x18]
        0xeb13001fu,  // 12 cmp x0, x19
        0x54000080u,  // 13 b.eq +0x10 (to 17)
        0xb40000e0u,  // 14 cbz x0, +0x1c (to 21)
        0x52800508u,  // 15 mov w8, #0x28
        0x14000002u,  // 16 b +8 (to 18)
        0x52800408u,  // 17 mov w8, #0x20
        0xf9400009u,  // 18 ldr x9, [x0]
        0xf8686928u,  // 19 ldr x8, [x9, x8]
        0xd63f0100u,  // 20 blr x8
        0xa9447bfdu,  // 21 ldp x29, x30, [sp, #0x40]
        0xa9434ff4u,  // 22 ldp x20, x19, [sp, #0x30]
        0x910143ffu,  // 23 add sp, sp, #0x50
        enc_ret(),    // 24 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r15_l_pos_stdfunc_fp", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
    CHECK(c.find("static void hex_body_") == std::string::npos);
  }

  // Neg 1: post-call `ldr x1, [sp, #8]` clobbering X1 alongside `ldr x0, [sp, #8]`
  // must STILL fail closed in Recompile.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0x94000070u,  // 5  bl +0x1c0
        0x910023e0u,  // 6  add x0, sp, #8
        0x52800028u,  // 7  mov w8, #1
        0x1e2703e0u,  // 8  fmov s0, wzr
        0x94000080u,  // 9  bl +0x200
        0xf94007e0u,  // 10 ldr x0, [sp, #8]
        0xf94007e1u,  // 11 ldr x1, [sp, #8] (FORBIDDEN X1 clobber)
        0xb4000100u,  // 12 cbz x0, +0x20 (to 20)
        0xb9400808u,  // 13 ldr w8, [x0, #8]
        0x71000508u,  // 14 subs w8, w8, #1
        0xb9000808u,  // 15 str w8, [x0, #8]
        0x54000081u,  // 16 b.ne +0x10 (to 20)
        0xf9400008u,  // 17 ldr x8, [x0]
        0xf9400508u,  // 18 ldr x8, [x8, #8]
        0xd63f0100u,  // 19 blr x8
        0xa9437bfdu,  // 20 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 21 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 22 add sp, sp, #0x40
        enc_ret(),    // 23 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r15_l_neg_ldr_x1", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 2..6: other forbidden post-call loads on the same 3-call resumable shape
  // must STILL fail closed in Recompile:
  //   0: ldr x0, [sp], #8      (post-index writeback)
  //   1: ldr x0, [sp, #8]!     (pre-index writeback)
  //   2: ldr q0, [sp, #16]     (SIMD Q0 clobber)
  //   3: ldr w0, [sp, #8]      (narrow 32-bit W0 load)
  //   4: ldr x0, [x19, #8]     (non-SP/FP base)
  const uint32_t bad_loads[] = {
      0xf84087e0u,  // ldr x0, [sp], #8
      0xf8408fe0u,  // ldr x0, [sp, #8]!
      0x3dc007e0u,  // ldr q0, [sp, #16]
      0xb9400be0u,  // ldr w0, [sp, #8]
      0xf9400660u,  // ldr x0, [x19, #8]
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_loads) / sizeof(bad_loads[0]); ++bi) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0x94000070u,  // 5  bl +0x1c0
        0x910023e0u,  // 6  add x0, sp, #8
        0x52800028u,  // 7  mov w8, #1
        0x1e2703e0u,  // 8  fmov s0, wzr
        0x94000080u,  // 9  bl +0x200
        bad_loads[bi],  // 10 forbidden load
        0xb4000100u,  // 11 cbz x0, +0x20 (to 19)
        0xb9400808u,  // 12 ldr w8, [x0, #8]
        0x71000508u,  // 13 subs w8, w8, #1
        0xb9000808u,  // 14 str w8, [x0, #8]
        0x54000081u,  // 15 b.ne +0x10 (to 19)
        0xf9400008u,  // 16 ldr x8, [x0]
        0xf9400508u,  // 17 ldr x8, [x8, #8]
        0xd63f0100u,  // 18 blr x8
        0xa9437bfdu,  // 19 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 20 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 21 add sp, sp, #0x40
        enc_ret(),    // 22 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r15_l_neg_bad_load", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 7: no-call path from entry to RET with `ldr x0, [sp, #8]` must STILL reject.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0xb4000080u,  // 5  cbz x0, +0x10 (to 9 — skips BL!)
        0x1e2703e0u,  // 6  fmov s0, wzr
        0x94000080u,  // 7  bl +0x200
        0x14000002u,  // 8  b +8 (to 10)
        0xf94007e0u,  // 9  ldr x0, [sp, #8] (no-call path!)
        0xa9437bfdu,  // 10 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 11 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 12 add sp, sp, #0x40
        enc_ret(),    // 13 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r15_l_neg_nocall_entry", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}


// #10016 (R16 Role A, 1044/1191/1865/3952/4638/3921):
// Admit call-free early-return paths from entry (b == 0) in joined_call_results
// along with DEC_FP_FROM_SP (`add x29, sp, #imm`) and entry-block callee-saved
// pre-index DEC_STP (`stp xA, xB, [sp, #-imm]!`), ONLY when every instruction on
// every path from entry (or last BL/BLR) to RET leaves X0:X1 and Q0..Q3 untouched
// (so the resume wrapper's entry bank restores the exact incoming registers on
// early return when x12 == 0). Reject any call-free path that writes X0, X1, or
// Q0..Q3, zero-BL functions, non-entry pre-index STP, or entry-reach + keep_x0.
static void test_joined_call_results_r16_a_entry_passthrough() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };
  auto check_joined = [](const uint32_t* words, uint32_t count) -> bool {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    opts.is_swift_abi = false;
    SsaFunction fn{};
    if (build_arm64_ssa(out, words, count, kBase, &opts, &fn) != HEX_OK) return false;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn);
  };

  // Pos 1 (1044 shape): pre-index prologue STP + DEC_FP_FROM_SP + early-return
  // without BL + optional BL + tail-call B.
  {
    const uint32_t words[] = {
        0xa9be4ff4u,  // 0  stp x20, x19, [sp, #-32]!
        0xa9017bfdu,  // 1  stp x29, x30, [sp, #16]
        0x910043fdu,  // 2  add x29, sp, #0x10
        0xaa0003f3u,  // 3  mov x19, x0
        0x39c0dc08u,  // 4  ldrsb w8, [x0, #55]
        0x36f80068u,  // 5  tbz w8, #31, +12 (to 8)
        0xf9401260u,  // 6  ldr x0, [x19, #32]
        0x94000080u,  // 7  bl +0x200
        0x39c07e68u,  // 8  ldrsb w8, [x19, #31]
        0x37f80088u,  // 9  tbnz w8, #31, +16 (to 13)
        0xa9417bfdu,  // 10 ldp x29, x30, [sp, #16]
        0xa8c24ff4u,  // 11 ldp x20, x19, [sp], #32
        enc_ret(),    // 12 ret
        0xf9400660u,  // 13 ldr x0, [x19, #8]
        0xa9417bfdu,  // 14 ldp x29, x30, [sp, #16]
        0xa8c24ff4u,  // 15 ldp x20, x19, [sp], #32
        0x14000077u,  // 16 b +0x1dc
    };
    CHECK(check_joined(words, sizeof(words) / sizeof(words[0])));
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_a_pos_1044_shape", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "2: ldp x0,x1,[sp]"));
  }

  // Pos 2 (3952 shape): sub sp + non-writeback STP + DEC_FP_FROM_SP + cbz x1 early return.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0 sub sp, sp, #48
        0xa9014ff4u,  // 1 stp x20, x19, [sp, #16]
        0xa9027bfdu,  // 2 stp x29, x30, [sp, #32]
        0x910083fdu,  // 3 add x29, sp, #32
        0xb4000041u,  // 4 cbz x1, +8 (to 6)
        0x94000080u,  // 5 bl +0x200
        0xa9427bfdu,  // 6 ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // 7 ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // 8 add sp, sp, #48
        enc_ret(),    // 9 ret
    };
    CHECK(check_joined(words, sizeof(words) / sizeof(words[0])));
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_a_pos_3952_shape", &res) == HEX_OK);
    CHECK(res.validate.ok && res.text && res.text_len > 0u);
    CHECK(str_contains(res.text, res.text_len, "2: ldp x0,x1,[sp]"));
  }

  // Neg 1: early-return path without BL overwrites X0 -> MUST reject.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0 sub sp, sp, #48
        0xa9027bfdu,  // 1 stp x29, x30, [sp, #32]
        0x910083fdu,  // 2 add x29, sp, #32
        0xb4000061u,  // 3 cbz x1, +12 (to 6)
        0x94000080u,  // 4 bl +0x200
        0x14000002u,  // 5 b +8 (to 7)
        0xd2800020u,  // 6 mov x0, #1
        0xa9427bfdu,  // 7 ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // 8 add sp, sp, #48
        enc_ret(),    // 9 ret
    };
    CHECK(!check_joined(words, sizeof(words) / sizeof(words[0])));
  }

  // Neg 2 (2635 shape): early-return path without BL overwrites X1 -> MUST reject.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0 sub sp, sp, #48
        0xa9027bfdu,  // 1 stp x29, x30, [sp, #32]
        0x910083fdu,  // 2 add x29, sp, #32
        0xa9400409u,  // 3 ldp x9, x1, [x0] (clobbers X1!)
        0xb4000049u,  // 4 cbz x9, +8 (to 6)
        0x94000080u,  // 5 bl +0x200
        0xa9427bfdu,  // 6 ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // 7 add sp, sp, #48
        enc_ret(),    // 8 ret
    };
    CHECK(!check_joined(words, sizeof(words) / sizeof(words[0])));
  }

  // Neg 3 (4415 shape): early-return path without BL overwrites Q0/S0 -> MUST reject.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0 sub sp, sp, #48
        0xa9027bfdu,  // 1 stp x29, x30, [sp, #32]
        0x910083fdu,  // 2 add x29, sp, #32
        0xbd400000u,  // 3 ldr s0, [x0] (clobbers V0/S0!)
        0xb4000041u,  // 4 cbz x1, +8 (to 6)
        0x94000080u,  // 5 bl +0x200
        0xa9427bfdu,  // 6 ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // 7 add sp, sp, #48
        enc_ret(),    // 8 ret
    };
    CHECK(!check_joined(words, sizeof(words) / sizeof(words[0])));
  }

  // Neg 4: zero BL sources across all paths -> MUST reject (sources == 0).
  {
    const uint32_t words[] = {
        0xa9be4ff4u,  // 0 stp x20, x19, [sp, #-32]!
        0xa9017bfdu,  // 1 stp x29, x30, [sp, #16]
        0x910043fdu,  // 2 add x29, sp, #16
        0xa9417bfdu,  // 3 ldp x29, x30, [sp, #16]
        0xa8c24ff4u,  // 4 ldp x20, x19, [sp], #32
        enc_ret(),    // 5 ret
    };
    CHECK(!check_joined(words, sizeof(words) / sizeof(words[0])));
  }

  // Neg 5: pre-index STP with non-SP base or non-callee-saved regs -> MUST reject.
  {
    const uint32_t words[] = {
        0xa9be07e0u,  // 0 stp x0, x1, [sp, #-32]! (x0/x1 not callee-saved)
        0xa9017bfdu,  // 1 stp x29, x30, [sp, #16]
        0x910043fdu,  // 2 add x29, sp, #16
        0xb4000041u,  // 3 cbz x1, +8 (to 5)
        0x94000080u,  // 4 bl +0x200
        0xa9417bfdu,  // 5 ldp x29, x30, [sp, #16]
        0x910083ffu,  // 6 add sp, sp, #32
        enc_ret(),    // 7 ret
    };
    CHECK(!check_joined(words, sizeof(words) / sizeof(words[0])));
  }

  // Neg 6: entry-reach combined with keep_x0 (`ldr x0, [sp, #8]`) -> MUST reject.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0 sub sp, sp, #48
        0xa9027bfdu,  // 1 stp x29, x30, [sp, #32]
        0x910083fdu,  // 2 add x29, sp, #32
        0xb4000041u,  // 3 cbz x1, +8 (to 5)
        0x94000080u,  // 4 bl +0x200
        0xf94007e0u,  // 5 ldr x0, [sp, #8] (triggers out_replaces_x0)
        0xa9427bfdu,  // 6 ldp x29, x30, [sp, #32]
        0x9100c3ffu,  // 7 add sp, sp, #48
        enc_ret(),    // 8 ret
    };
    CHECK(!check_joined(words, sizeof(words) / sizeof(words[0])));
  }
}


// #10016 (R16 Role L — proven callee-saved base register for keep_x0 + BL-only tail):
// Admit non-writeback 64-bit GP loads into X0 from callee-saved x19..x28
// when SSA provenance proves the base address has no OP_CALLEE_SAVED or
// OP_CALL_CLOBBER root, and allow forward_joined_result_keep_x0 on
// resume_x8_general frames with any resumable OP_ICALL site even when the
// terminal call is BL (not BLR).
static void test_joined_call_results_r16_l_proven_base() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Pos 1 (2399 shape): x19 initialized from entry param x1 (`mov x19, x1`),
  // escaped stack slot + prior BLs, then `ldr x0, [x19, #24]; cbz x0, epilogue; blr x8`.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0103f3u,  // 4  mov x19, x1
        0xf90007e0u,  // 5  str x0, [sp, #8]
        0x94000070u,  // 6  bl +0x1c0
        0x910023e0u,  // 7  add x0, sp, #8
        0x52800028u,  // 8  mov w8, #1 (clobbers entry x8 so bl is not sret)
        0x1e2703e0u,  // 9  fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000080u,  // 10 bl +0x200
        0xf94007e8u,  // 11 ldr x8, [sp, #8] (reads escaped stack slot -> resume_x8_general)
        0xf9000668u,  // 12 str x8, [x19, #8]
        0xf9400e60u,  // 13 ldr x0, [x19, #24]
        0xb4000080u,  // 14 cbz x0, +0x10 (to 18)
        0xf9400008u,  // 15 ldr x8, [x0]
        0xf9401908u,  // 16 ldr x8, [x8, #48]
        0xd63f0100u,  // 17 blr x8
        0xa9437bfdu,  // 18 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 19 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 20 add sp, sp, #0x40
        enc_ret(),    // 21 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_l_pos_cs_param_base", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
  }

  // Pos 2 (4354 shape): BL-only tail (no BLR on any path to RET) on a
  // resume_x8_general frame with an earlier BLR and proven `x19` (`mov x19, x0`).
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0003f3u,  // 4  mov x19, x0
        0xf90007e0u,  // 5  str x0, [sp, #8]
        0xf9400008u,  // 6  ldr x8, [x0]
        0xf9400508u,  // 7  ldr x8, [x8, #8]
        0xd63f0100u,  // 8  blr x8 (earlier indirect call -> has_icall_site)
        0x910023e0u,  // 9  add x0, sp, #8
        0x52800028u,  // 10 mov w8, #1
        0x1e2703e0u,  // 11 fmov s0, wzr
        0x94000080u,  // 12 bl +0x200
        0xf94007e8u,  // 13 ldr x8, [sp, #8] (reads escaped stack slot -> resume_x8_general)
        0xf9000668u,  // 14 str x8, [x19, #8]
        0xf9400e60u,  // 15 ldr x0, [x19, #24]
        0xb4000080u,  // 16 cbz x0, +0x10 (to 20)
        0x52800001u,  // 17 mov w1, #0
        0x94000090u,  // 18 bl +0x240 (BL-only tail!)
        0xf9000e7fu,  // 19 str xzr, [x19, #24]
        0xa9437bfdu,  // 20 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 21 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 22 add sp, sp, #0x40
        enc_ret(),    // 23 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_l_pos_bl_tail_cs_base", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
  }

  // Neg 1: unwritten callee-saved x19 (`OP_CALLEE_SAVED`) on BL-only tail
  // must STILL fail closed in Recompile.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0xf9400008u,  // 5  ldr x8, [x0]
        0xf9400508u,  // 6  ldr x8, [x8, #8]
        0xd63f0100u,  // 7  blr x8
        0x910023e0u,  // 8  add x0, sp, #8
        0x52800028u,  // 9  mov w8, #1
        0x1e2703e0u,  // 10 fmov s0, wzr
        0x94000080u,  // 11 bl +0x200
        0xf94007e8u,  // 12 ldr x8, [sp, #8]
        0xf9000668u,  // 13 str x8, [x19, #8]
        0xf9400e60u,  // 14 ldr x0, [x19, #24] (unwritten x19 = OP_CALLEE_SAVED)
        0xb4000060u,  // 15 cbz x0, +0xc (to 18)
        0x52800001u,  // 16 mov w1, #0
        0x94000090u,  // 17 bl +0x240
        0xa9437bfdu,  // 18 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 19 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 20 add sp, sp, #0x40
        enc_ret(),    // 21 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_l_neg_unwritten_cs", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 2: x19 copied from post-call clobbered x1 (`OP_CALL_CLOBBER`)
  // must STILL fail closed in Recompile.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0x94000070u,  // 5  bl +0x1c0
        0x910023e0u,  // 6  add x0, sp, #8
        0x52800028u,  // 7  mov w8, #1
        0x1e2703e0u,  // 8  fmov s0, wzr
        0x94000080u,  // 9  bl +0x200
        0xaa0103f3u,  // 10 mov x19, x1 (clobbered by bl -> OP_CALL_CLOBBER)
        0xf94007e8u,  // 11 ldr x8, [sp, #8]
        0xf9000668u,  // 12 str x8, [x19, #8]
        0xf9400e60u,  // 13 ldr x0, [x19, #24]
        0xb4000080u,  // 14 cbz x0, +0x10 (to 18)
        0xf9400008u,  // 15 ldr x8, [x0]
        0xf9401908u,  // 16 ldr x8, [x8, #48]
        0xd63f0100u,  // 17 blr x8
        0xa9437bfdu,  // 18 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 19 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 20 add sp, sp, #0x40
        enc_ret(),    // 21 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_l_neg_call_clobber_cs", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 3: no-call path from entry to RET with proven x19 (`ldr x0, [x19, #24]`)
  // must STILL fail closed in Recompile.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0103f3u,  // 4  mov x19, x1
        0xf90007e0u,  // 5  str x0, [sp, #8]
        0xb40000c0u,  // 6  cbz x0, +0x18 (to 12 — skips BL!)
        0x910023e0u,  // 7  add x0, sp, #8
        0x52800028u,  // 8  mov w8, #1
        0x1e2703e0u,  // 9  fmov s0, wzr
        0x94000080u,  // 10 bl +0x200
        0x14000002u,  // 11 b +8 (to 13)
        0xf9400e60u,  // 12 ldr x0, [x19, #24] (no-call path!)
        0xa9437bfdu,  // 13 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 14 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 15 add sp, sp, #0x40
        enc_ret(),    // 16 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_l_neg_nocall_cs", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 4: narrow 32-bit `ldr w0, [x19, #24]` from proven x19 must STILL reject.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0103f3u,  // 4  mov x19, x1
        0xf90007e0u,  // 5  str x0, [sp, #8]
        0x94000070u,  // 6  bl +0x1c0
        0x910023e0u,  // 7  add x0, sp, #8
        0x52800028u,  // 8  mov w8, #1
        0x1e2703e0u,  // 9  fmov s0, wzr
        0x94000080u,  // 10 bl +0x200
        0xf94007e8u,  // 11 ldr x8, [sp, #8]
        0xf9000668u,  // 12 str x8, [x19, #8]
        0xb9401a60u,  // 13 ldr w0, [x19, #24] (32-bit W0 load)
        0xb4000080u,  // 14 cbz x0, +0x10 (to 18)
        0xf9400008u,  // 15 ldr x8, [x0]
        0xf9401908u,  // 16 ldr x8, [x8, #48]
        0xd63f0100u,  // 17 blr x8
        0xa9437bfdu,  // 18 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 19 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 20 add sp, sp, #0x40
        enc_ret(),    // 21 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_l_neg_narrow_w0_cs", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}


// #10016 (R16 Role R — shrink-wrapped pre-prologue early-return + BL-only keep_x0):
// Pos 1: shrink-wrapped `cbz x1, ret` before save-only `stp x20, x19, [sp, #-0x30]!`
// Pos 2: shrink-wrapped `ldr x8, [x0, #16]; cbz x8, ret` before `sub sp, sp, #0x40`
// Pos 3: BL-only `joined_replaces_x0` (`ldr x0, [sp, #8]`) under `resume_x8_general`
// Neg 1..6: guard writing x0, guard writing q0, guard with writeback, guard to
// non-RET epilogue, post-prologue call-free skip, early-ret + joined_replaces_x0.
static void test_joined_call_results_r16_r_early_ret() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Pos 1: shrink-wrapped `cbz x1, ret` before save-only `stp x20, x19, [sp, #-0x20]!`.
  {
    const uint32_t words[] = {
        0xb40001c1u,  // 0  cbz x1, +0x38 (to 14: ret)
        0xa9be4ff4u,  // 1  stp x20, x19, [sp, #-0x20]!
        0xa9017bfdu,  // 2  stp x29, x30, [sp, #0x10]
        0x910043fdu,  // 3  add x29, sp, #0x10
        0xaa0003f3u,  // 4  mov x19, x0
        0x94000070u,  // 5  bl +0x1c0
        0xaa1303e0u,  // 6  mov x0, x19
        0x52800028u,  // 7  mov w8, #1
        0x94000080u,  // 8  bl +0x200
        0xaa1303e0u,  // 9  mov x0, x19
        0x1e2703e0u,  // 10 fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000090u,  // 11 bl +0x240
        0xa9417bfdu,  // 12 ldp x29, x30, [sp, #0x10]
        0xa8c24ff4u,  // 13 ldp x20, x19, [sp], #0x20
        enc_ret(),    // 14 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_r_pos_cbz_save_only", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
  }

  // Pos 2: shrink-wrapped `ldr x8, [x0, #16]; cbz x8, ret` before `sub sp, sp, #0x40`.
  {
    const uint32_t words[] = {
        0xf9400808u,  // 0  ldr x8, [x0, #16]
        0xb40001e8u,  // 1  cbz x8, +0x3c (to 16: ret)
        0xd10103ffu,  // 2  sub sp, sp, #0x40
        0xa9024ff4u,  // 3  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 4  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 5  add x29, sp, #0x30
        0xaa0003f3u,  // 6  mov x19, x0
        0x94000070u,  // 7  bl +0x1c0
        0xaa1303e0u,  // 8  mov x0, x19
        0x52800028u,  // 9  mov w8, #1
        0x94000080u,  // 10 bl +0x200
        0xaa1303e0u,  // 11 mov x0, x19
        0x1e2703e0u,  // 12 fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000090u,  // 13 bl +0x240
        0xa9437bfdu,  // 14 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 15 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 16 add sp, sp, #0x40 -- wait, target must be 17!
        enc_ret(),    // 17 ret
    };
    uint32_t w2[sizeof(words) / sizeof(words[0])];
    std::memcpy(w2, words, sizeof(words));
    w2[1] = 0xb4000208u;  // cbz x8, +0x40 (to 17: ret)
    IrV2Result res{};
    CHECK(run_decompile(w2, sizeof(w2) / sizeof(w2[0]),
                        "r16_r_pos_ldr_cbz_subsp", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
  }

  // Pos 3: BL-only `joined_replaces_x0` (`ldr x0, [sp, #8]` before epilogue, no BLR).
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf90007e0u,  // 4  str x0, [sp, #8]
        0x94000070u,  // 5  bl +0x1c0
        0x910023e0u,  // 6  add x0, sp, #8
        0x52800028u,  // 7  mov w8, #1
        0x1e2703e0u,  // 8  fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000080u,  // 9  bl +0x200
        0xf94007e0u,  // 10 ldr x0, [sp, #8]
        0xb4000040u,  // 11 cbz x0, +8 (to 13)
        0x94000090u,  // 12 bl +0x240
        0xa9437bfdu,  // 13 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 14 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 15 add sp, sp, #0x40
        enc_ret(),    // 16 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_r_pos_bl_only_keep_x0", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
  }

  // Neg 1..3: forbidden pre-prologue guard instructions (clobber x0, clobber q0,
  // or writeback pre-index load) must fail closed in Recompile.
  const uint32_t bad_guards[] = {
      0xf9400800u,  // ldr x0, [x0, #16]  (clobbers return reg x0)
      0x3dc00400u,  // ldr q0, [x0, #16]  (clobbers return reg q0)
      0xf8410c08u,  // ldr x8, [x0, #16]! (pre-index writeback)
  };
  for (uint32_t bi = 0u; bi < sizeof(bad_guards) / sizeof(bad_guards[0]); ++bi) {
    const uint32_t words[] = {
        bad_guards[bi],  // 0  forbidden guard op
        0xb4000201u,     // 1  cbz x1, +0x40 (to 17: ret)
        0xd10103ffu,     // 2  sub sp, sp, #0x40
        0xa9024ff4u,     // 3  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,     // 4  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,     // 5  add x29, sp, #0x30
        0xaa0003f3u,     // 6  mov x19, x0
        0x94000070u,     // 7  bl +0x1c0
        0xaa1303e0u,     // 8  mov x0, x19
        0x52800028u,     // 9  mov w8, #1
        0x94000080u,     // 10 bl +0x200
        0xaa1303e0u,     // 11 mov x0, x19
        0x1e2703e0u,     // 12 fmov s0, wzr
        0x94000090u,     // 13 bl +0x240
        0xa9437bfdu,     // 14 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,     // 15 ldp x20, x19, [sp, #0x20]
        0x910103ffu,     // 16 add sp, sp, #0x40
        enc_ret(),       // 17 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_r_neg_bad_guard", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 4: pre-prologue guard branching to non-RET epilogue (`add sp`) must reject.
  {
    const uint32_t words[] = {
        0xf9400808u,  // 0  ldr x8, [x0, #16]
        0xb40001e8u,  // 1  cbz x8, +0x3c (to 16: add sp, sp, #0x40 -- NOT ret!)
        0xd10103ffu,  // 2  sub sp, sp, #0x40
        0xa9024ff4u,  // 3  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 4  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 5  add x29, sp, #0x30
        0xaa0003f3u,  // 6  mov x19, x0
        0x94000070u,  // 7  bl +0x1c0
        0xaa1303e0u,  // 8  mov x0, x19
        0x52800028u,  // 9  mov w8, #1
        0x94000080u,  // 10 bl +0x200
        0xaa1303e0u,  // 11 mov x0, x19
        0x1e2703e0u,  // 12 fmov s0, wzr
        0x94000090u,  // 13 bl +0x240
        0xa9437bfdu,  // 14 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 15 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 16 add sp, sp, #0x40
        enc_ret(),    // 17 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_r_neg_guard_non_ret", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 5: shrink-wrapped early-ret combined with `joined_replaces_x0` must reject.
  {
    const uint32_t words[] = {
        0xb4000221u,  // 0  cbz x1, +0x44 (to 17: ret)
        0xd10103ffu,  // 1  sub sp, sp, #0x40
        0xa9024ff4u,  // 2  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 3  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 4  add x29, sp, #0x30
        0xf90007e0u,  // 5  str x0, [sp, #8]
        0x94000070u,  // 6  bl +0x1c0
        0x910023e0u,  // 7  add x0, sp, #8
        0x52800028u,  // 8  mov w8, #1
        0x1e2703e0u,  // 9  fmov s0, wzr
        0x94000080u,  // 10 bl +0x200
        0xf94007e0u,  // 11 ldr x0, [sp, #8]
        0xb4000040u,  // 12 cbz x0, +8 (to 14)
        0x94000090u,  // 13 bl +0x240
        0xa9437bfdu,  // 14 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 15 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 16 add sp, sp, #0x40
        enc_ret(),    // 17 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_r_neg_early_ret_and_keep_x0", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}


// #10016 (R16 Role H — pure scratch/callee-saved SBFM/UBFM/MADD/MSUB and
// flag-only CCMP_IMM/CCMP_REG in joined_call_results, plus X0/X1/V0/FP/BLR
// negative controls):
// Pos 1: DEC_SBFM (`asr x8, x8, #2`) on entry-passthrough + BL path (models 3931).
// Pos 2: DEC_UBFM (`lsr x9, x8, #3`) on post-BL path.
// Pos 3: DEC_CCMP_IMM (`ccmp w2, #0, #0, eq`) & DEC_CCMP_REG (`ccmp x10, x8, #0, eq`).
// Pos 4: DEC_MADD (`mul x9, x9, x10`) & DEC_MSUB (`msub w8, w9, w8, w20`).
// Neg 1..9: SBFM->x0, SBFM->x1, UBFM->x1, MADD->x1, MSUB->x29, MOVZ->x1 (1512),
//           FMUL->s0 (3041), UZP1->v0 (4618), BLR x25 (2964) MUST reject.
static void test_joined_call_results_r16_h_alu_ccmp() {
  auto run_join = [](const uint32_t* words, uint32_t count) -> int {
    hex::Arena ssa_arena, scratch;
    ssa_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    opts.check_executable_return_abi = true;
    SsaFunction fn{};
    if (build_and_optimize_arm64_ssa(ssa_arena, words, count, kBase, &opts, &fn) != HEX_OK)
      return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Pos 1: DEC_SBFM (`asr x8, x8, #2`) on entry-passthrough + BL path (models 3931).
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0003f3u,  // 4  mov x19, x0
        0xa9402029u,  // 5  ldp x9, x8, [x1]
        0xcb090108u,  // 6  sub x8, x8, x9
        0x9342fd08u,  // 7  asr x8, x8, #2 (DEC_SBFM -> x8)
        0xf100091fu,  // 8  cmp x8, #2
        0x54000081u,  // 9  b.ne +0x10 (to 13: epilogue)
        0xaa1303e0u,  // 10 mov x0, x19
        0x1e2703e0u,  // 11 fmov s0, wzr (forces ret_abi_ambiguous)
        0x94000070u,  // 12 bl +0x1c0
        0xa9437bfdu,  // 13 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 14 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 15 add sp, sp, #0x40
        enc_ret(),    // 16 ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 1);
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r16_h_pos_sbfm_entry", &res) == HEX_OK);
    CHECK(res.validate.ok);
  }

  // Pos 2: DEC_UBFM (`lsr x9, x8, #3`) on post-BL path.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0003f3u,  // 4  mov x19, x0
        0x1e2703e0u,  // 5  fmov s0, wzr
        0x94000070u,  // 6  bl +0x1c0
        0xf9400268u,  // 7  ldr x8, [x19]
        0xd343fd09u,  // 8  lsr x9, x8, #3 (DEC_UBFM -> x9)
        0xf9000669u,  // 9  str x9, [x19, #8]
        0xa9437bfdu,  // 10 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 11 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 12 add sp, sp, #0x40
        enc_ret(),    // 13 ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Pos 3: DEC_CCMP_IMM (`ccmp w2, #0, #0, eq`) & DEC_CCMP_REG (`ccmp x10, x8, #0, eq`).
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0003f3u,  // 4  mov x19, x0
        0xb9400008u,  // 5  ldr w8, [x0]
        0x6b01011fu,  // 6  cmp w8, w1
        0x7a400840u,  // 7  ccmp w2, #0, #0, eq (DEC_CCMP_IMM — flags only)
        0xfa480140u,  // 8  ccmp x10, x8, #0, eq (DEC_CCMP_REG — flags only)
        0x54000080u,  // 9  b.eq +0x10 (to 13: epilogue)
        0xaa1303e0u,  // 10 mov x0, x19
        0x1e2703e0u,  // 11 fmov s0, wzr
        0x94000070u,  // 12 bl +0x1c0
        0xa9437bfdu,  // 13 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 14 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 15 add sp, sp, #0x40
        enc_ret(),    // 16 ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Pos 4: DEC_MADD (`mul x9, x9, x10`) & DEC_MSUB (`msub w8, w9, w8, w20`).
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0003f3u,  // 4  mov x19, x0
        0xaa0103f4u,  // 5  mov x20, x1
        0x1e2703e0u,  // 6  fmov s0, wzr
        0x94000070u,  // 7  bl +0x1c0
        0xa9402a69u,  // 8  ldp x9, x10, [x19]
        0x9b0a7d29u,  // 9  mul x9, x9, x10 (DEC_MADD -> x9)
        0x1b08d128u,  // 10 msub w8, w9, w8, w20 (DEC_MSUB -> w8)
        0xf9000a68u,  // 11 str x8, [x19, #16]
        0xa9437bfdu,  // 12 ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 13 ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 14 add sp, sp, #0x40
        enc_ret(),    // 15 ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  // Neg 1..8: post-BL instructions that clobber X0, X1, V0, or FP (x29) MUST reject.
  const uint32_t bad_post_bl[] = {
      0x9342fd00u,  // Neg 1: asr x0, x8, #2 (DEC_SBFM -> x0)
      0x9342fd01u,  // Neg 2: asr x1, x8, #2 (DEC_SBFM -> x1 clobber)
      0xd343fd01u,  // Neg 3: lsr x1, x8, #3 (DEC_UBFM -> x1 clobber)
      0x9b0a7d21u,  // Neg 4: mul x1, x9, x10 (DEC_MADD -> x1 clobber)
      0x9b08d13du,  // Neg 5: msub x29, x9, x8, x20 (DEC_MSUB -> x29 FP clobber)
      0xd2f80001u,  // Neg 6: mov x1, #0xc000000000000000 (DEC_MOVZ -> x1, models 1512)
      0x1e200900u,  // Neg 7: fmul s0, s8, s0 (DEC_FP_BINOP -> s0/v0, models 3041)
      0x0e001800u,  // Neg 8: uzp1 v0.8b, v0.8b, v0.8b (DEC_SIMD_BINOP -> v0, models 4618)
  };
  for (uint32_t bad_word : bad_post_bl) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xaa0003f3u,  // 4  mov x19, x0
        0x1e2703e0u,  // 5  fmov s0, wzr
        0x94000070u,  // 6  bl +0x1c0
        bad_word,     // 7  clobbering op
        0xa9437bfdu,  // 8  ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 9  ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 10 add sp, sp, #0x40
        enc_ret(),    // 11 ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 0);
  }

  // Neg 9: DEC_BLR via callee-saved x25 (`blr x25`, models 2964) MUST reject.
  {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #0x40
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #0x20]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #0x30]
        0x9100c3fdu,  // 3  add x29, sp, #0x30
        0xf9400019u,  // 4  ldr x25, [x0]
        0xd63f0320u,  // 5  blr x25 (callee-saved register -> rejected)
        0xa9437bfdu,  // 6  ldp x29, x30, [sp, #0x30]
        0xa9424ff4u,  // 7  ldp x20, x19, [sp, #0x20]
        0x910103ffu,  // 8  add sp, sp, #0x40
        enc_ret(),    // 9  ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 0);
  }
}


// #10016 (R17 Role L — proven GP param base x0..x7 for keep_x0 on BLR hit_entry frames):
// Admit non-writeback 64-bit GP loads into X0 from proven incoming GP parameter
// registers x0..x7 (`ldr x0, [x1, #24]` / `ldr x0, [x0, #16]` / `ldr x0, [x0, #24]`)
// on resume_x8_general BLR frames where a call-free entry path exists and the wrapper
// keeps C-returned SSA X0 while restoring X1 + Q0..Q3 from entry hex_bank.
static void test_joined_call_results_r17_l_param_base_entry() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // Pos 1 (1053 shape): entry param x1 base (`ldr x0, [x1, #24]; cbz x0, epilogue`),
  // call-free entry path + escaped stack slot + BLR vtable call.
  {
    const uint32_t words[] = {
        0xd100c3ffu,
        0xa9014ff4u,
        0xa9027bfdu,
        0x910083fdu,
        0xaa0003f3u,
        0x3906201fu,
        0xa94ea408u,
        0xeb09011fu,
        0x54000100u,
        0x91040260u,
        0x97ffff44u,
        0xaa1303e0u,
        0xa9427bfdu,
        0xa9414ff4u,
        0x9100c3ffu,
        0x1400000du,
        0xf9400c20u,
        0xb40000e0u,
        0xf90003f3u,
        0xb9000bffu,
        0xf9400008u,
        0xf9401908u,
        0x910003e1u,
        0xd63f0100u,
        0xa9427bfdu,
        0xa9414ff4u,
        0x9100c3ffu,
        0xd65f03c0u,
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_pos_param_x1_cbz", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
  }

  // Pos 2 (2509 shape): entry param x0 base (`ldr x0, [x0, #16]; cmp x0, x1; b.ne epilogue`),
  // call-free entry path + escaped stack slot + BLR call.
  {
    const uint32_t words[] = {
        0xd10143ffu,
        0xa9034ff4u,
        0xa9047bfdu,
        0x910103fdu,
        0xaa0003f3u,
        0xf9400800u,
        0xeb01001fu,
        0x54000641u,
        0x97ef4ef9u,
        0xaa0003e1u,
        0x910063e0u,
        0x97bd4cdcu,
        0x910003f4u,
        0x910003e8u,
        0x910063e0u,
        0x97ffff35u,
        0x39c05fe8u,
        0xf94003e9u,
        0x7100011fu,
        0x9a94b120u,
        0x52800001u,
        0x52800202u,
        0x97bf3e41u,
        0xaa0003e1u,
        0x910003e0u,
        0x97bd9262u,
        0xf9400a60u,
        0x39c05fe8u,
        0xf94003e9u,
        0x7100011fu,
        0x910003e8u,
        0x9a88b121u,
        0x97ef4eceu,
        0x39405fe8u,
        0x13001d09u,
        0xf94007eau,
        0x7100013fu,
        0x9a88b148u,
        0xb5000088u,
        0xf9401269u,
        0x5280002au,
        0x3903512au,
        0xf100011fu,
        0x1a9f17e1u,
        0xf9401a60u,
        0xf9400008u,
        0xf9405108u,
        0x52800022u,
        0xd63f0100u,
        0x39c05fe8u,
        0x36f80068u,
        0xf94003e0u,
        0x9455c522u,
        0x39c0bfe8u,
        0x36f80068u,
        0xf9400fe0u,
        0x9455c51eu,
        0xa9447bfdu,
        0xa9434ff4u,
        0x910143ffu,
        0xd65f03c0u,
        0xaa0003f3u,
        0x14000006u,
        0xaa0003f3u,
        0x39c05fe8u,
        0x36f80068u,
        0xf94003e0u,
        0x9455c513u,
        0x39c0bfe8u,
        0x36f80068u,
        0xf9400fe0u,
        0x9455c50fu,
        0xaa1303e0u,
        0x9455c2ebu,
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_pos_param_x0_cmp", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
  }

  // Pos 3 (2458/2562/2602 shape): bare `ldr x0, [x0, #24]` on call-free entry path
  // with a sibling BLR path on a resume_x8_general frame.
  {
    const uint32_t words[] = {
        0xd10103ffu,
        0xa9024ff4u,
        0xa9037bfdu,
        0x9100c3fdu,
        0x90013588u,
        0xf9452108u,
        0xf9400108u,
        0xf9000fe8u,
        0xeb00003fu,
        0x54000880u,
        0xaa0103f3u,
        0xaa0003f4u,
        0xf9400c00u,
        0xf9400c28u,
        0xeb14001fu,
        0x540000c0u,
        0xeb13011fu,
        0x54000220u,
        0xf9000e88u,
        0xf9000e60u,
        0x14000039u,
        0xeb13011fu,
        0x54000320u,
        0xf9400008u,
        0xf9400d08u,
        0xaa1303e1u,
        0xd63f0100u,
        0xf9400e80u,
        0xf9400008u,
        0xf9401108u,
        0xd63f0100u,
        0xf9400e68u,
        0xf9000e88u,
        0x1400002bu,
        0xf9400109u,
        0xf9400d29u,
        0xaa0803e0u,
        0xaa1403e1u,
        0xd63f0120u,
        0xf9400e60u,
        0xf9400008u,
        0xf9401108u,
        0xd63f0100u,
        0xf9400e88u,
        0xf9000e68u,
        0xf9000e94u,
        0x1400001fu,
        0xf9400008u,
        0xf9400d08u,
        0x910003e1u,
        0xd63f0100u,
        0xf9400e80u,
        0xf9400008u,
        0xf9401108u,
        0xd63f0100u,
        0xf9000e9fu,
        0xf9400e60u,
        0xf9400008u,
        0xf9400d08u,
        0xaa1403e1u,
        0xd63f0100u,
        0xf9400e60u,
        0xf9400008u,
        0xf9401108u,
        0xd63f0100u,
        0xf9000e7fu,
        0xf9000e94u,
        0xf94003e8u,
        0xf9400d08u,
        0x910003e0u,
        0xaa1303e1u,
        0xd63f0100u,
        0xf94003e8u,
        0xf9401108u,
        0x910003e0u,
        0xd63f0100u,
        0xf9000e73u,
        0xf9400fe8u,
        0x90013589u,
        0xf9452129u,
        0xf9400129u,
        0xeb08013fu,
        0x540000a1u,
        0xa9437bfdu,
        0xa9424ff4u,
        0x910103ffu,
        0xd65f03c0u,
        0x9463bd73u,
        0x35000041u,
        0x9463baddu,
        0x97cb47ceu,
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_pos_param_x0_bare", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
  }

  // Neg 1: post-call clobbered x1 (`ldr x0, [x1, #24]` after BL) must FAIL CLOSED.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0  sub sp, sp, #0x30
        0xa9014ff4u,  // 1  stp x20, x19, [sp, #16]
        0xa9027bfdu,  // 2  stp x29, x30, [sp, #32]
        0x910083fdu,  // 3  add x29, sp, #0x20
        0xaa0003f3u,  // 4  mov x19, x0
        0x1e2703e0u,  // 5  fmov s0, wzr (triggers ret_abi_ambiguous=true)
        0x94000080u,  // 6  bl +0x200 (clobbers x1!)
        0xf9400c20u,  // 7  ldr x0, [x1, #24] (unproven clobbered x1)
        0xb40000e0u,  // 8  cbz x0, +0x1c (to 15)
        0xf90003f3u,  // 9  str x19, [sp]
        0x910003e1u,  // 10 mov x1, sp
        0xf9400008u,  // 11 ldr x8, [x0]
        0xf9401908u,  // 12 ldr x8, [x8, #48]
        0xd63f0100u,  // 13 blr x8
        0xd503201fu,  // 14 nop
        0xa9427bfdu,  // 15 ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // 16 ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // 17 add sp, sp, #0x30
        enc_ret(),    // 18 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_neg_clobbered_x1", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 2: narrow 32-bit `ldr w0, [x1, #24]` must FAIL CLOSED.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0  sub sp, sp, #0x30
        0xa9014ff4u,  // 1  stp x20, x19, [sp, #16]
        0xa9027bfdu,  // 2  stp x29, x30, [sp, #32]
        0x910083fdu,  // 3  add x29, sp, #0x20
        0xaa0003f3u,  // 4  mov x19, x0
        0xb9401820u,  // 5  ldr w0, [x1, #24] (narrow 32-bit!)
        0xb40000e0u,  // 6  cbz x0, +0x1c (to 13)
        0xf90003f3u,  // 7  str x19, [sp]
        0xb9000bffu,  // 8  str wzr, [sp, #8]
        0xf9400008u,  // 9  ldr x8, [x0]
        0xf9401908u,  // 10 ldr x8, [x8, #48]
        0x910003e1u,  // 11 mov x1, sp
        0xd63f0100u,  // 12 blr x8
        0xa9427bfdu,  // 13 ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // 14 ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // 15 add sp, sp, #0x30
        enc_ret(),    // 16 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_neg_narrow_w0_param", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 3: pre-index writeback `ldr x0, [x1, #24]!` must FAIL CLOSED.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0  sub sp, sp, #0x30
        0xa9014ff4u,  // 1  stp x20, x19, [sp, #16]
        0xa9027bfdu,  // 2  stp x29, x30, [sp, #32]
        0x910083fdu,  // 3  add x29, sp, #0x20
        0xaa0003f3u,  // 4  mov x19, x0
        0xf8418c20u,  // 5  ldr x0, [x1, #24]! (pre-index writeback!)
        0xb40000e0u,  // 6  cbz x0, +0x1c (to 13)
        0xf90003f3u,  // 7  str x19, [sp]
        0xb9000bffu,  // 8  str wzr, [sp, #8]
        0xf9400008u,  // 9  ldr x8, [x0]
        0xf9401908u,  // 10 ldr x8, [x8, #48]
        0x910003e1u,  // 11 mov x1, sp
        0xd63f0100u,  // 12 blr x8
        0xa9427bfdu,  // 13 ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // 14 ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // 15 add sp, sp, #0x30
        enc_ret(),    // 16 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_neg_preindex_param", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 4: BL-only (!saw_blr) call-free hit_entry with `ldr x0, [x1, #24]` must FAIL CLOSED.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0  sub sp, sp, #0x30
        0xa9014ff4u,  // 1  stp x20, x19, [sp, #16]
        0xa9027bfdu,  // 2  stp x29, x30, [sp, #32]
        0x910083fdu,  // 3  add x29, sp, #0x20
        0xf9400c20u,  // 4  ldr x0, [x1, #24]
        0xb4000060u,  // 5  cbz x0, +0xc (to 8 — call-free hit_entry)
        0x1e2703e0u,  // 6  fmov s0, wzr
        0x94000080u,  // 7  bl +0x200 (BL-only, no BLR!)
        0xa9427bfdu,  // 8  ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // 9  ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // 10 add sp, sp, #0x30
        enc_ret(),    // 11 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_neg_bl_only_hit_entry", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }

  // Neg 5: unproven scratch base x8 (`ldr x0, [x8, #24]`) must FAIL CLOSED.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // 0  sub sp, sp, #0x30
        0xa9014ff4u,  // 1  stp x20, x19, [sp, #16]
        0xa9027bfdu,  // 2  stp x29, x30, [sp, #32]
        0x910083fdu,  // 3  add x29, sp, #0x20
        0xaa0003f3u,  // 4  mov x19, x0
        0xf9400d00u,  // 5  ldr x0, [x8, #24] (scratch base x8!)
        0xb40000e0u,  // 6  cbz x0, +0x1c (to 13)
        0xf90003f3u,  // 7  str x19, [sp]
        0xb9000bffu,  // 8  str wzr, [sp, #8]
        0xf9400008u,  // 9  ldr x8, [x0]
        0xf9401908u,  // 10 ldr x8, [x8, #48]
        0x910003e1u,  // 11 mov x1, sp
        0xd63f0100u,  // 12 blr x8
        0xa9427bfdu,  // 13 ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // 14 ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // 15 add sp, sp, #0x30
        enc_ret(),    // 16 ret
    };
    IrV2Result res{};
    CHECK(run_decompile(words, sizeof(words) / sizeof(words[0]),
                        "r17_l_neg_scratch_x8_base", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}

// #10016 (R17 Role M): Admit non-FP 64-bit pre-index DEC_MEM_LOAD with rd/rn
// in x8..x28 (3602), non-writeback SP-based 32-bit FP callee-saved restores
// s8..s15 (2266), and non-FP writeback DEC_MEM_STORE with rn in x8..x28 (4442),
// while rejecting V0/Q0/S0/D0 overwrites, Q8 upper-half loads, non-SP FP loads,
// x0..x7/SP/FP/LR writeback bases, and FP writeback stores.
static void test_joined_call_results_r17_m() {
  auto run_join = [](const uint32_t* words, uint32_t count) -> int {
    hex::Arena ssa_arena, scratch;
    ssa_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    opts.check_executable_return_abi = true;
    SsaFunction fn{};
    if (build_and_optimize_arm64_ssa(ssa_arena, words, count, kBase, &opts, &fn) != HEX_OK)
      return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };

  auto check_post_bl = [&](uint32_t insn, int expected) {
    const uint32_t words[] = {
        0xd10103ffu,  // 0  sub sp, sp, #64
        0xa9024ff4u,  // 1  stp x20, x19, [sp, #32]
        0xa9037bfdu,  // 2  stp x29, x30, [sp, #48]
        0x9100c3fdu,  // 3  add x29, sp, #48
        0x34000060u,  // 4  cbz w0, +12 (to 7)
        0x94000080u,  // 5  bl +0x200
        0x14000003u,  // 6  b +12 (to 9)
        0x94000090u,  // 7  bl +0x240
        insn,         // 8  instruction under test
        0xa9437bfdu,  // 9  ldp x29, x30, [sp, #48]
        0xa9424ff4u,  // 10 ldp x20, x19, [sp, #32]
        0x910103ffu,  // 11 add sp, sp, #64
        enc_ret(),    // 12 ret
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == expected);
  };

  // Positive cases:
  check_post_bl(0xf8410e88u, 1);  // ldr x8, [x20, #16]! (3602: pre-index x8..x28)
  check_post_bl(0xbd4003ebu, 1);  // ldr s11, [sp] (2266: 32-bit SP callee-saved)
  check_post_bl(0x3800150au, 1);  // strb w10, [x8], #1 (4442: post-index GP store)

  // Negative controls:
  check_post_bl(0xf8418c09u, 0);  // ldr x9, [x0, #24]! (3646: writes x0)
  check_post_bl(0xf8410e81u, 0);  // ldr x1, [x20, #16]! (writes x1)
  check_post_bl(0xf8410fe8u, 0);  // ldr x8, [sp, #16]! (writes sp)
  check_post_bl(0xfc410e88u, 0);  // ldr d8, [x20, #16]! (FP pre-index)
  check_post_bl(0xbd4003e0u, 0);  // ldr s0, [sp] (overwrites v0)
  check_post_bl(0x3dc003e0u, 0);  // ldr q0, [sp] (2180/3218: overwrites q0)
  check_post_bl(0x3dc003e8u, 0);  // ldr q8, [sp] (128-bit upper half not callee-saved)
  check_post_bl(0xbd40028bu, 0);  // ldr s11, [x20] (non-SP FP load)
  check_post_bl(0x3800140au, 0);  // strb w10, [x0], #1 (writes x0)
  check_post_bl(0xf81f0feau, 0);  // str x10, [sp, #-16]! (writes sp)
  check_post_bl(0xfc008500u, 0);  // str d0, [x8], #8 (FP writeback store)
}

// #10016 (R17 Role H): Verify callee-saved GP (x8..x28) admission for pure
// DEC_ADRP (3488), DEC_SUB_REG (2635), DEC_COND_SEL, DEC_SDIV (4659), and
// DEC_UDIV in joined_call_results, plus negative controls for x0/x1/x29.
static void test_joined_call_results_r17_h_alu_div() {
  auto run_join = [](const uint32_t* words, uint32_t count) -> int {
    hex::Arena ssa_arena, scratch;
    ssa_arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    opts.check_executable_return_abi = true;
    SsaFunction fn{};
    if (build_and_optimize_arm64_ssa(ssa_arena, words, count, kBase, &opts, &fn) != HEX_OK)
      return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };

  const uint32_t pos_words[] = {
      0x90000036u,  // adrp x22, ... (3488 shape: callee-saved x22)
      0xeb010116u,  // subs x22, x8, x1 (2635 shape: callee-saved x22)
      0x9a891119u,  // csel x25, x8, x9, ne (callee-saved x25)
      0x1ac80e89u,  // sdiv w9, w20, w8 (4659 shape: scratch w9)
      0x9ac8092au,  // udiv x10, x9, x8 (scratch x10)
  };
  for (uint32_t w : pos_words) {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
        0xaa0003f3u, 0x1e2703e0u, 0x94000070u,
        w,
        0xa9437bfdu, 0xa9424ff4u, 0x910103ffu, enc_ret(),
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 1);
  }

  const uint32_t neg_words[] = {
      0x1ac80e80u,  // sdiv w0, w20, w8 (clobbers x0)
      0x1ac80e81u,  // sdiv w1, w20, w8 (clobbers x1)
      0x9ac80921u,  // udiv x1, x9, x8 (clobbers x1)
      0xeb080101u,  // subs x1, x8, x8 (clobbers x1)
      0x90000021u,  // adrp x1, ... (clobbers x1)
      0x9a891101u,  // csel x1, x8, x9, ne (clobbers x1)
      0x1ac80e9du,  // sdiv w29, w20, w8 (clobbers x29/FP)
  };
  for (uint32_t w : neg_words) {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
        0xaa0003f3u, 0x1e2703e0u, 0x94000070u,
        w,
        0xa9437bfdu, 0xa9424ff4u, 0x910103ffu, enc_ret(),
    };
    CHECK(run_join(words, sizeof(words) / sizeof(words[0])) == 0);
  }
}

// #10016 (3488). A call-free arm replaces only X0, and the direct BL
// result must reach the other input of the same return PHI.
static void test_joined_w0_literal() {
  uint32_t words[] = {
      0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu,  // save X20..X19 and FP/LR
      0xb4000060u, 0x94000080u, 0x14000002u,  // cbz x0, literal; bl; b done
      0x52800020u,                             // literal: mov w0, #1
      0xa9417bfdu, 0xa8c24ff4u, enc_ret(),     // done
  };
  auto run = [&](uint32_t literal, IrV2Result* res) {
    words[6] = literal;
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "w0_literal";
    in.name_len = 10u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, res);
  };
  IrV2Result res{};
  for (const uint32_t w : {0x52800020u, 0x52bfffe0u}) {
    CHECK(run(w, &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#96]\\nldp q2,q3,[sp,#128]") !=
          std::string::npos);
    CHECK(c.find("hex_resume_1:") != std::string::npos);
    CHECK(c.find(w == 0x52800020u ? " = 1;" : " = 0xFFFF0000;") != std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
  }
  for (const uint32_t w : {0x52800021u, 0xd2800020u, 0x72800020u}) {
    // W1, X0, or partial MOVK W0 writes are outside this proof.
    CHECK(run(w, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
  }
}

// #10016 (R18, 1566/1668). A direct-call reference replacement can return
// the original field, a reload after retain, or the last release's result.
static void test_joined_call_results_direct_guarded_field() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  for (const uint32_t off : {56u, 128u}) {
    const uint32_t imm = (off / 8u) << 10u;
    uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f4u,  // frame, x20 = x0
        0xf9400000u | imm, 0xeb01001fu, 0x54000120u,         // ldr x0,[x0,#off]; cmp x0,x1; b.eq done
        0xaa0103f3u, 0xb4000081u,                            // x19 = x1; cbz x1, check
        0xaa1303e0u, 0x94000080u, 0xf9400280u | imm,         // retain(x19); reload x0 from x20
        0xb4000040u, 0x94000090u, 0xf9000293u | imm,         // check: cbz x0, store; release; store
        0xa9417bfdu, 0xa8c24ff4u, enc_ret(),                 // done
    };
    IrV2Result res{};
    const uint32_t n = sizeof(words) / sizeof(words[0]);
    CHECK(run_decompile(words, n, "direct_guarded_field", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    CHECK(c.find("2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#96]\\nldp q2,q3,[sp,#128]") !=
          std::string::npos);
    CHECK(c.find("2: ldp x0,x1,[sp]") == std::string::npos);
    CHECK(c.find("hex_resume_1:") != std::string::npos);
    CHECK(c.find("hex_resume_2:") != std::string::npos);

    auto reject = [&](uint32_t at, uint32_t w) {
      const uint32_t saved = words[at];
      words[at] = w;
      CHECK(run_decompile(words, n, "direct_guarded_field_negative", &res) == HEX_ERR_UNSUPPORTED);
      CHECK(!res.validate.ok);
      words[at] = saved;
    };
    reject(5u, 0xeb01029fu);                // cmp x20,x1 does not test the loaded X0
    reject(11u, 0xf9400020u | imm);         // caller-clobbered X1 as reload base
    reject(11u, 0xf94002a0u | imm);         // unwritten X21 as reload base
    reject(12u, 0xb4000041u);               // CBZ tests X1 instead of the X0 reload
  }
}

// #10016 (4470): GP triples cross BLs and tail exits. An indirect
// HFA pair crosses two calls in D8 and D9. Both banks must be captured.
static void test_resume_saved_triples() {
  uint32_t words[] = {
      0xd10403ffu, 0x6d0923e9u, 0xa90a6ffcu, 0xa90b67fau, 0xa90c5ff8u, 0xa90d57f6u, 0xa90e4ff4u,
      0xa90f7bfdu, 0x9103c3fdu, 0xaa1403f3u, 0xaa0103f6u, 0xaa0003fbu, 0x9000e1c8u, 0xf9462d15u,
      0xf8756a97u, 0xb000e148u, 0xf946a914u, 0xaa1703e0u, 0x9434b556u, 0xb100069fu, 0x54004121u,
      0xf000eab9u, 0x911f4339u, 0xf9400f21u, 0xaa1903e0u, 0x97f2dc1fu, 0xf9400014u, 0x9402f7abu,
      0x7200001fu, 0x9a9f1368u, 0xf9403ef4u, 0x9a9f12c0u, 0xa90702e8u, 0x9434b46cu, 0xaa1703e0u,
      0x9434b53fu, 0xaa1403e0u, 0x9434b462u, 0xf8756a74u, 0xaa1403e0u, 0x9434b540u, 0x52800220u,
      0x52800021u, 0x94023011u, 0xaa0003f7u, 0xaa0103f8u, 0xaa0203fau, 0x94022539u, 0xaa1703e0u,
      0xaa1803e1u, 0x97f2dbd0u, 0xaa1403e0u, 0x9434b52eu, 0xaa1a03e0u, 0x9434b4f6u, 0xf000e1a8u,
      0xf946311cu, 0xf87c6a74u, 0xaa1403e0u, 0x9434b52du, 0x9434a8e4u, 0xfd006280u, 0x3903229fu,
      0xaa1403e0u, 0x9434b522u, 0xf000e1a8u, 0xf9463508u, 0x38286a7fu, 0xf9400f21u, 0xaa1903e0u,
      0x97f2dbf2u, 0xf000e1a8u, 0xf9461d08u, 0x8b080268u, 0xa9405d18u, 0xf9400014u, 0xaa1703e0u,
      0x9434b440u, 0xaa1803e0u, 0xaa1703e1u, 0x9402e9d3u, 0xaa0003f4u, 0xaa1703e0u, 0x9434b434u,
      0x36000674u, 0xf9400f21u, 0xaa1903e0u, 0x97f2dbe1u, 0xf9400014u, 0xaa1703e0u, 0x9434b433u,
      0xaa1803e0u, 0xaa1703e1u, 0x9402f590u, 0xaa0003f4u, 0xaa1703e0u, 0x9434b427u, 0x36000934u,
      0xb5000916u, 0xd2fc0008u, 0xa90623ffu, 0x910183f4u, 0x528005e0u, 0x9434a703u, 0xf94037e0u,
      0x9434b41eu, 0xd2800388u, 0xf2fa0008u, 0xd1002d08u, 0x90009ac9u, 0x911f0129u, 0xd1008129u,
      0xb2410129u, 0xa90627e8u, 0xaa1703e0u, 0x9434b41au, 0x910183f4u, 0xaa1803e0u, 0xaa1703e1u,
      0x9434a537u, 0xaa1703e0u, 0x9434b40eu, 0x90009ac8u, 0x91214108u, 0xd1008108u, 0xb2410101u,
      0x910183f4u, 0xd2800380u, 0xf2fa0000u, 0x9434a52du, 0xa9460fe2u, 0x528007c0u, 0x52800021u,
      0xaa1b03e4u, 0x14000066u, 0xd2fc0008u, 0xa90623ffu, 0x910183f4u, 0x528003e0u, 0x9434a6dfu,
      0xf94037e0u, 0x9434b3fau, 0xd2800388u, 0xf2fa0008u, 0xd1002d08u, 0x90009ac9u, 0x911f0129u,
      0xd1008129u, 0xb2410129u, 0xa90627e8u, 0xaa1703e0u, 0x9434b3f6u, 0x910183f4u, 0xaa1803e0u,
      0xaa1703e1u, 0x9434a513u, 0xaa1703e0u, 0x9434b3eau, 0x910183f4u, 0xd28d2400u, 0xf2a40e60u,
      0xf2cdcd20u, 0xf2ec2ec0u, 0xd28d2d81u, 0xf2a5cc81u, 0xf2fd8001u, 0x9434a508u, 0xa9460fe2u,
      0x52800540u, 0x14000041u, 0xf9400268u, 0xd000a9e9u, 0xf944d529u, 0xf9400129u, 0x8a080128u,
      0xf9411d08u, 0xaa1303f4u, 0xd63f0100u, 0x360002c0u, 0xf90003fbu, 0xaa1303f4u, 0x94000277u,
      0xb4000962u, 0xaa0003f9u, 0xaa0103fau, 0xaa0203fbu, 0xaa1303f4u, 0x9400017au, 0xaa1903e0u,
      0xaa1a03e1u, 0xaa1b03e2u, 0xa94f7bfdu, 0xa94e4ff4u, 0xa94d57f6u, 0xa94c5ff8u, 0xa94b67fau,
      0xa94a6ffcu, 0x6d4923e9u, 0x910403ffu, 0x17fdb63bu, 0xd2fc0008u, 0xa90623ffu, 0x910183f4u,
      0x52800980u, 0x9434a69eu, 0xa94627e8u, 0xa90627e8u, 0xd2800388u, 0xf2fa0008u, 0x91004900u,
      0x90009ac8u, 0x911f8108u, 0xd1008108u, 0xb2410101u, 0x910183f4u, 0x9434a4d7u, 0xaa1703e0u,
      0x9434b3b4u, 0x910183f4u, 0xaa1803e0u, 0xaa1703e1u, 0x9434a4d1u, 0xaa1703e0u, 0x9434b3a8u,
      0x90009ac8u, 0x91204108u, 0xd1008108u, 0xb2410101u, 0x910183f4u, 0xd2800380u, 0xf2fa0000u,
      0x9434a4c7u, 0xa9460fe2u, 0x52800600u, 0x52800021u, 0xd2800004u, 0xd2800005u, 0x52800006u,
      0x94022d6cu, 0xaa0003f5u, 0xaa0103f6u, 0xaa0203f7u, 0xaa1303f4u, 0x94000142u, 0xaa1503e0u,
      0xaa1603e1u, 0x97f2db0cu, 0xaa1703e0u, 0xa94f7bfdu, 0xa94e4ff4u, 0xa94d57f6u, 0xa94c5ff8u,
      0xa94b67fau, 0xa94a6ffcu, 0x6d4923e9u, 0x910403ffu, 0x1434b42cu, 0xd2800000u, 0x97fffbe2u,
      0xaa0003e1u, 0xaa1303e0u, 0x9434b3a3u, 0xb50000c0u, 0x9400327au, 0xaa0003e1u, 0xaa1303e0u,
      0x9434b39eu, 0xb40004c0u, 0x9000e148u, 0xf946b508u, 0xb100051fu, 0x54002341u, 0xf000eab4u,
      0x91212294u, 0x910023e1u, 0xaa1403e0u, 0xd2800002u, 0xd2800003u, 0x9434b36eu, 0x910183e1u,
      0xaa1403e0u, 0x97fda986u, 0xa947ebf9u, 0x910183e0u, 0xaa1903e1u, 0x97f2db1bu, 0xaa0003f4u,
      0xf9401b5bu, 0xaa1703e0u, 0x9434b36cu, 0xaa1803e0u, 0xaa1703e1u, 0xaa1903e2u, 0xaa1a03e3u,
      0xd63f0360u, 0xaa0003f4u, 0xaa1703e0u, 0x9434b35eu, 0xf000e1a8u, 0xf9464108u, 0xf8686a60u,
      0xf8286a74u, 0x9434b3feu, 0x910183e0u, 0x97f2db11u, 0xf000e1a8u, 0xf9463908u, 0x8b080274u,
      0x910123e1u, 0xaa1403e0u, 0xd2800002u, 0xd2800003u, 0x9434b34cu, 0xd000e1a2u, 0x9123c042u,
      0x910183e1u, 0xaa1403e0u, 0x97fdda7cu, 0xf9403fe8u, 0xb4000328u, 0x910183e0u, 0x910083e1u,
      0x97fda95du, 0xd000e1a1u, 0x9123c021u, 0x910183e0u, 0x97f2db24u, 0xf9401fe1u, 0x910083e0u,
      0x97f2daefu, 0xf9400017u, 0xa94106e0u, 0xf94012e2u, 0xa9017effu, 0x52800038u, 0xf90012f8u,
      0x940006d4u, 0xf90016ffu, 0x3900c2f8u, 0xf9001effu, 0x390102f8u, 0x910083e0u, 0x97f2daebu,
      0x14000005u, 0xd000e1a1u, 0x9123c021u, 0x910183e0u, 0x97f2db0fu, 0xf94003f8u, 0xd000a9f9u,
      0xf944d739u, 0xd000e1a2u, 0x9123c042u, 0x910183e1u, 0xaa1403e0u, 0x97fdda56u, 0xf9403fe8u,
      0xb4000268u, 0x910183e0u, 0x910083e1u, 0x97fda937u, 0xd000e1a1u, 0x9123c021u, 0x910183e0u,
      0x97f2dafeu, 0xf9401fe1u, 0x910083e0u, 0x97f2dac9u, 0xf9400014u, 0xd2800000u, 0xd2800001u,
      0x52800042u, 0x9403675du, 0x910083e0u, 0x97f2dacbu, 0x14000005u, 0xd000e1a1u, 0x9123c021u,
      0x910183e0u, 0x97f2daefu, 0x9000e148u, 0xf946b908u, 0xb100051fu, 0x54001481u, 0x940148d3u,
      0xf000e1a8u, 0xf9462908u, 0x8b080269u, 0xf9400528u, 0xa9000520u, 0xaa0803e0u, 0x9434b300u,
      0xf000e1a8u, 0xf9463d08u, 0x52800089u, 0x38286a69u, 0xf8756a74u, 0xaa1403e0u, 0x9434b3dau,
      0x9434a515u, 0xf000eaa8u, 0x39654108u, 0x360007c8u, 0xaa0003f7u, 0x9000e148u, 0xf946d108u,
      0xb100051fu, 0x54001301u, 0xf000eaa8u, 0xf944a518u, 0xd000e1a0u, 0x91240000u, 0x97f2da7bu,
      0x52800e01u, 0x528000e2u, 0x9434b2d0u, 0xaa0003f9u, 0xd00087e8u, 0x3dc38100u, 0x3d800400u,
      0xaa1403e0u, 0x9434b38du, 0xd28cac80u, 0xf2aeac40u, 0xf2c00ce0u, 0xd2fca001u, 0xaa1403e2u,
      0x94022bbau, 0xaa0003fau, 0xaa0103fbu, 0xaa1403e0u, 0x9434b37du, 0xb000a9f5u, 0xf946d6b5u,
      0xf9001f35u, 0x97ff0728u, 0xa9026f3au, 0xa9060335u, 0xd2800388u, 0xf2fa0008u, 0xa9042320u,
      0x90009ac8u, 0x9120c108u, 0xd1008108u, 0xb2410108u, 0xf9002b28u, 0xf0009aa0u, 0x910e7000u,
      0xb0ff9343u, 0x91000063u, 0x528001c1u, 0x52800042u, 0xaa1803e4u, 0xaa1703e5u, 0xaa1903e6u,
      0x9434a1c8u, 0xaa1403e0u, 0x9434b363u, 0xaa1903e0u, 0x9434b2bcu, 0xf94003f8u, 0xd000a9f9u,
      0xf944d739u, 0x14000003u, 0xaa1403e0u, 0x9434b391u, 0xf87c6a75u, 0xd000c9c0u, 0x91104000u,
      0x52800301u, 0x528000e2u, 0x9434b298u, 0xaa0003f4u, 0x91004000u, 0xaa1303e1u, 0x9434b39fu,
      0xa94d06a0u, 0xd0000008u, 0x91010108u, 0xa90d52a8u, 0x97ff0810u, 0xb40002d6u, 0xf87c6a74u,
      0xd000c9c0u, 0x91104000u, 0x52800301u, 0x528000e2u, 0x9434b288u, 0xaa0003f7u, 0x91004000u,
      0xaa1303e1u, 0x9434b38fu, 0xaa1403e0u, 0x9434b37bu, 0xaa1803e0u, 0xaa1603e1u, 0xaa1403e2u,
      0xaa1703e3u, 0x940102d5u, 0xaa1403e0u, 0x9434b36eu, 0xaa1703e0u, 0x1400001du, 0xf87c6a75u,
      0xf9400268u, 0xf9400329u, 0x8a080128u, 0xf9411116u, 0xaa1503e0u, 0x9434b36bu, 0xaa1303f4u,
      0xd63f02c0u, 0x1e604008u, 0x1e604029u, 0xd000c9c0u, 0x91104000u, 0x52800301u, 0x528000e2u,
      0x9434b269u, 0xaa0003f4u, 0x91004000u, 0xaa1303e1u, 0x9434b370u, 0x1e604100u, 0x1e604121u,
      0xaa1503e0u, 0xaa1403e1u, 0x940103c8u, 0xaa1503e0u, 0x9434b351u, 0xaa1403e0u, 0x9434b319u,
      0xa94f7bfdu, 0xa94e4ff4u, 0xa94d57f6u, 0xa94c5ff8u, 0xa94b67fau, 0xa94a6ffcu, 0x6d4923e9u,
      0x910403ffu, 0xd65f03c0u, 0x9000e140u, 0x91354000u, 0x900002c1u, 0x910f0021u, 0x9434b305u,
      0x17fffdf3u, 0x9000e140u, 0x9135c000u, 0x900002c1u, 0x91157021u, 0x9434b2ffu, 0x17ffff58u,
      0x9000e140u, 0x9135a000u, 0x900002c1u, 0x91143021u, 0x9434b2f9u, 0x17fffee2u, 0x9000e140u,
      0x91368000u, 0xb0000441u, 0x910fb021u, 0x9434b2f3u, 0x17ffff64u,
  };
  auto run = [&](IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    static uint8_t backing[4u * 1024u * 1024u];
    scratch.init_fixed(backing, sizeof(backing));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x100d96fb8ULL;
    in.name = "resume_saved_triples";
    in.name_len = 20u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result res{};
  CHECK(run(res) == HEX_OK && res.validate.ok && res.text);
  const std::string text(res.text, res.text_len);
  CHECK(text.find(" = (hex_ret_gp3_t){ hex_bank[0], hex_bank[1], hex_bank[2] }") != std::string::npos);
  CHECK(text.find(".f0, &hex_bank[22], 8)") != std::string::npos);
  CHECK(text.find(".f1, &hex_bank[24], 8)") != std::string::npos);
  auto reject = [&](unsigned index, uint32_t replacement) {
    const auto saved = words[index];
    words[index] = replacement;
    IrV2Result bad{};
    CHECK(run(bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
    words[index] = saved;
  };
  reject(513u, 0x1e204029u); // FMOV S9, S1 instead of D9, D1
  reject(45u, 0xaa0103f7u);  // aliases saved X0
}

// PR #10016 (2536). The same tagged range feeds the initial zero-trip
// check, the cursor PHI and the backedge after a byte transformation.
static void test_shared_byte_cursor() {
  uint32_t words[] = {
      0xd10183ffu, 0xa90357f6u, 0xa9044ff4u, 0xa9057bfdu, 0x910143fdu, 0xaa0003f3u,
      0xf9400800u, 0xeb01001fu, 0x54000841u, 0x97ea19adu, 0xaa0003e1u, 0x910063e0u,
      0x97b81790u, 0x910003f5u, 0x910003e8u, 0x910063e0u, 0x97ffff34u, 0x39405feau,
      0x13001d49u, 0xa9402fe8u, 0x8b0b010bu, 0x8b0a02aau, 0x7100013fu, 0x9a8ab174u,
      0x9a95b115u, 0xeb1402bfu, 0x54000100u, 0x39c002a0u, 0x94509064u, 0x380016a0u,
      0xeb1402bfu, 0x54ffff81u, 0x39405fe9u, 0xf94003e8u, 0x13001d29u, 0x7100013fu,
      0x910003f4u, 0x9a94b100u, 0x52800001u, 0x52800102u, 0x97ba08e4u, 0xaa0003e1u,
      0x910003e0u, 0x97b85d05u, 0xf9400a60u, 0x39c05fe8u, 0xf94003e9u, 0x7100011fu,
      0x9a94b121u, 0x97ea1972u, 0x39405fe8u, 0x13001d09u, 0xf94007eau, 0x7100013fu,
      0x9a88b148u, 0xb5000088u, 0xf9401269u, 0x5280002au, 0x3903512au, 0xf100011fu,
      0x1a9f17e1u, 0xf9401a60u, 0xf9400008u, 0xf9405108u, 0x52800022u, 0xd63f0100u,
      0x39c05fe8u, 0x36f80068u, 0xf94003e0u, 0x94508fc6u, 0x39c0bfe8u, 0x36f80068u,
      0xf9400fe0u, 0x94508fc2u, 0xa9457bfdu, 0xa9444ff4u, 0xa94357f6u, 0x910183ffu,
      0xd65f03c0u, 0xaa0003f3u, 0x14000007u, 0x14000001u, 0xaa0003f3u, 0x39c05fe8u,
      0x36f80068u, 0xf94003e0u, 0x94508fb5u, 0x39c0bfe8u, 0x36f80068u, 0xf9400fe0u,
      0x94508fb1u, 0xaa1303e0u, 0x94508d8du,
  };
  auto run = [&](IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x1011fed18ULL;
    in.name = "shared_byte_cursor";
    in.name_len = 18u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result res{};
  CHECK(run(res) == HEX_OK && res.validate.ok && res.text);
  const std::string text(res.text, res.text_len);
  CHECK(text.find("sub sp, sp, #80") != std::string::npos);
  CHECK(text.find("hex_resume_4:") != std::string::npos);
  CHECK(text.find("*(uint8_t*)") != std::string::npos);
  auto reject = [&](unsigned index, uint32_t replacement) {
    const auto saved = words[index];
    words[index] = replacement;
    IrV2Result bad{};
    CHECK(run(bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
    words[index] = saved;
  };
  reject(29u, 0x380026a0u); // step by two
  reject(29u, 0x780016a0u); // store a halfword
  reject(23u, 0x9a8aa174u); // end uses GE, start uses LT
  reject(26u, 0x54000101u); // reversed zero-trip guard
  reject(30u, 0xeb1302bfu); // compare the cursor against a different register
}

// #10016 (1520). An unaligned record tail overlaps the preceding pair.
// The LDP's second result is the Swift receiver even when ordinary DCE
// sees only the BLR target. The earlier single-pair negative stays closed.
static void test_receiver_record_tail() {
  for (unsigned mode = 0u; mode < 8u; ++mode) {
    uint32_t words[] = {
        0xd10143ffu, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu, // frame + 48-byte record
        0xa9415288u, // ldp x8,x20,[x20,#16]
        0xad400400u, 0xad0007e0u, // copy pair at offset zero
        0x3cc19000u, 0x3c8193e0u, // ldur/stur q0 at offset 25
        0x910003e0u, 0xd63f0100u, // mov x0,sp; blr x8
        0xa9447bfdu, 0xa9434ff4u, 0x910143ffu, enc_ret()
    };
    if (mode == 1u) {
      words[4] = 0xa9425288u; // different context field and payload extent
      words[7] = 0x3cc1f000u;
      words[8] = 0x3c81f3e0u;
    }
    if (mode == 2u) words[7] = 0x3cc1a000u; // mismatched source offset
    if (mode == 3u) words[8] = 0x3c8193e1u; // mismatched vector lane
    if (mode == 4u) words[4] = 0xa9415268u; // unrelated base X19
    if (mode == 5u) words[12] = 0xa9424ff4u; // wrong saved pair
    if (mode == 6u) words[10] = 0xd63f0120u; // call an unrelated register
    if (mode == 7u) {
      words[7] = 0x3cc21000u; // overrun into receiver save slot
      words[8] = 0x3c8213e0u;
    }
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "record_tail";
    in.name_len = 11u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (mode >= 2u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && res.validate.ok && res.text);
    const std::string text(res.text, res.text_len);
    CHECK(text.find("hex_bank[12] = (uint64_t)(") != std::string::npos);
    CHECK(text.find("hex_bank[8] = hex_bank[9]") != std::string::npos);
    CHECK(text.find("2: ldp x0,x1,[sp]") != std::string::npos);
    CHECK(text.find("ldp q6,q7,[sp,#272]", text.find("2: ldp x0,x1,[sp]")) != std::string::npos);
  }
}

static void test_nullable_receiver_dispatch() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // PR #10016, corpus 72. Clear the owner's flag before the nullable
  // receiver test. Preserve the selected X0 on both exits.
  uint32_t words[] = {
      0xf9400408u, 0xf940d509u, 0x3903513fu, 0xf9401400u, 0xb4000160u,
      0xd10083ffu, 0xa9017bfdu, 0x910043fdu, 0xf90007e8u, 0xf9400008u,
      0xf9401908u, 0x910023e1u, 0xd63f0100u, 0xa9417bfdu, 0x910083ffu, enc_ret()};
  constexpr uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  for (uint32_t off : {40u, 88u}) {
    words[3] = 0xf9400000u | ((off / 8u) << 10u);
    CHECK(run_decompile(words, n, "nullable_receiver", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string text(res.text ? res.text : "", res.text_len);
    CHECK(text.find("2: ldr x1,[sp,#8]") != std::string::npos);
    CHECK(text.find("hex_bank[8] = hex_bank[9]") != std::string::npos);
    CHECK(text.find("[212] = 0;") < text.find(" == 0)"));
    CHECK(text.find(" == 0)") != std::string::npos);
    CHECK(text.find("hex_resume_1:") != std::string::npos);
  }
  auto reject = [&](uint32_t pos, uint32_t bad) {
    const uint32_t saved = words[pos];
    words[pos] = bad;
    CHECK(run_decompile(words, n, "nullable_receiver_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[pos] = saved;
  };
  reject(1u, 0xf940d529u);   // read undefined X9
  reject(2u, 0x390353ffu);   // STRB to caller SP
  reject(4u, 0xb4000161u);   // branch on X1
  reject(14u, 0x910043ffu);  // unbalanced frame
}

static void test_forwarded_receiver_result() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // #10016, corpus 2108. BL retain(X20), then pass its X0 as X20
  // alongside the restored argument bank. The producer has no C users.
  uint32_t words[] = {
      0x6dbb23e9u, 0xa9015ff8u, 0xa90257f6u, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu,
      0xaa0403f3u, 0x1e604008u, 0xaa0303f5u, 0xaa0203f6u, 0xaa0103f7u, 0xaa0003f8u,
      0xaa1403e0u, enc_bl(400), 0xaa0003f4u, 0xaa1803e0u, 0xaa1703e1u, 0xaa1603e2u,
      0xaa1503e3u, 0x1e604100u, 0xaa1303e4u, enc_bl(500), 0xa9447bfdu, 0xa9434ff4u,
      0xa94257f6u, 0xa9415ff8u, 0x6cc523e9u, enc_ret()};
  constexpr uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "forwarded_receiver", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string c(res.text ? res.text : "", res.text_len);
  const auto resume = c.find("hex_resume_1:");
  const auto capture = c.find(" = (uint64_t)hex_bank[0];", resume);
  const auto transfer = c.find("hex_bank[16] = (uint64_t)(", capture);
  CHECK(resume < capture && capture < transfer && transfer < c.find("hex_bank[10] = 2;"));
  CHECK(c.find("hex_bank[10] = 2;") != std::string::npos);
  CHECK(c.find("hex_bank[39] = ") == std::string::npos);
  auto reject = [&](uint32_t pos, uint32_t bad) {
    const uint32_t saved = words[pos];
    words[pos] = bad;
    CHECK(run_decompile(words, n, "bad_receiver", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[pos] = saved;
  };
  reject(14u, 0xaa0103f4u);  // forward clobbered X1
  reject(12u, 0xaa1303e0u);  // first argument no longer comes from X20
  reject(25u, 0xa9415ff7u);  // mismatched restore
}

// #10016 (1322/2313). Each optional call replaces all result lanes. On a
// copy path, only the loaded Q lane replaces the entry/last-call bank.
static void test_joined_call_results_q_copy() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  uint32_t words[] = {
      0xa9bd57f6u, 0xa9014ff4u, 0xa9027bfdu, 0x910083fdu, // frame
      0xaa0103f3u, 0xaa0003f5u, 0xd2800408u, 0xd503201fu, // x19 = dst, x21 = src
      0xaa0103f4u, 0xf8008688u,                           // header, advance x20
      0x39c07c08u, 0x37f800c8u,                           // tag test
      0x3cc082a0u, 0xf84182a8u, 0xf9000a88u, 0x3d800280u, // copy Q0 and X8
      0x14000004u, 0xa9408aa1u, 0xaa1403e0u, 0x9400006du, // or call
      0x39c0dea8u, 0x37f800c8u,
      0x3cc202a0u, 0xf84302a8u, 0xf8030268u, 0x3c820260u,
      0x14000004u, 0xa9420aa1u, 0x91008260u, 0x94000063u,
      0x39c13ea8u, 0x37f800c8u,
      0x3cc382a0u, 0xf84482a8u, 0xf8048268u, 0x3c838260u,
      0x14000004u, 0xa9438aa1u, 0x9100e260u, 0x94000059u,
      0xa9427bfdu, 0xa9414ff4u, 0xa8c357f6u, enc_ret(),
  };
  const uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  auto check_copy = [&](const char* last_write) {
    CHECK(run_decompile(words, n, "joined_q_copy", &res) == HEX_OK);
    CHECK(res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    const auto load = c.rfind(" = __hex_a64_load_q(");
    const auto mirror = c.rfind(last_write);
    CHECK(load != std::string::npos && mirror != std::string::npos && load < mirror);
    CHECK(mirror < c.rfind("__hex_a64_store_q("));
    CHECK(c.find("2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]") !=
          std::string::npos);
  };
  check_copy("__builtin_memcpy(&hex_bank[22]");
  words[32] |= 3u;
  words[35] |= 3u;
  check_copy("__builtin_memcpy(&hex_bank[28]");
  words[32] &= ~3u;
  words[35] &= ~3u;
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    CHECK(run_decompile(words, n, "joined_q_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[at] = saved;
  };
  reject(32u, 0x3cc382c0u);  // Unwritten X22 base.
  reject(32u, 0x3cc38020u);  // Caller-clobbered X1 base.
  reject(32u, 0x3cc386a0u);  // Post-index writeback.
  reject(32u, 0xfc4382a0u);  // Partial D load.
  reject(35u, 0xd503201fu);  // Missing consuming store.
  reject(34u, 0x4e183c01u);  // UMOV overwrites X1.
  reject(34u, 0x4e183c28u);  // UMOV reads untouched Q1.
  words[34] = 0x4e183c08u;  // UMOV writes X8 only.
  check_copy("__builtin_memcpy(&hex_bank[22]");
}

// #10016 (4485). A direct call returns X0:X1:X2. Save all three,
// dispatch via BLR, then forward them with W3=0. One cleanup edge has
// X20=SP, the other X20=an object. Neither may reset to the entry X20.
static void test_resume_saved_triple() {
  uint32_t words[] = {
      0xd10183ffu, 0xa90167fau, 0xa9025ff8u, 0xa90357f6u, 0xa9044ff4u,
      0xa9057bfdu, 0x910143fdu, 0xaa1403f3u, 0xf000dadau, 0xd2fc0008u,
      0xa90023ffu, 0x910003f4u, 0xa9400fe2u, 0x52800900u, 0x52800021u,
      0x94001292u, 0xaa0003f7u, 0xaa0103f6u, 0xaa0203f5u, 0xf9474748u,
      0x8b080260u, 0x94001298u, 0xb4000340u, 0xaa0003f8u, 0x91004000u,
      0x9400129cu, 0xb4000280u, 0xaa0003f4u, 0xf9400f19u, 0x940012a0u,
      0xf9400728u, 0xaa1903e1u, 0xd63f0100u, 0xaa0003f9u, 0xaa1403e0u,
      0x940012a6u, 0xaa1703e0u, 0xaa1603e1u, 0xaa1503e2u, 0x52800003u,
      0xaa1903f4u, 0x940012acu, 0xaa1803e0u, 0x940012aeu, 0xaa1903e0u,
      0x14000002u, 0xaa1803e0u, 0x940012b2u, 0xaa1703e0u, 0xaa1603e1u,
      0x940012b5u, 0xaa1503e0u, 0x940012b7u, 0xa9457bfdu, 0xa9444ff4u,
      0xa94357f6u, 0xa9425ff8u, 0xa94167fau, 0x910183ffu, 0xd65f03c0u,
  };
  for (unsigned scenario = 0; scenario < 4u; ++scenario) {
    words[18] = scenario == 1 ? 0xaa0303f5u : 0xaa0203f5u;  // save X3 instead
    words[38] = scenario == 2 ? 0x2a1503e2u : 0xaa1503e2u;  // truncate X2
    words[46] = scenario == 3 ? 0xaa1803f4u : 0xaa1803e0u;  // unmirrored X20
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "saved_triple";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (scenario) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      CHECK(res.failed_stage == IRV2_VALIDATE);
      continue;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, "(hex_ret_gp3_t){ hex_bank[0], hex_bank[1], hex_bank[2] }"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[2] = (uint64_t)(v22);"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[0] = (uint64_t)(v22);"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[18] = (uint64_t)(stack_frame + 0);"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[18] = (uint64_t)(v34);"));
  }
}

// #10016, reduced 3249/3724. Both arms store an address in X8 before
// calling the same function. Only the implicit bank transfer uses their
// merged PHI. A declaration without a copy on each edge feeds the callee
// an indeterminate X8 (and may spill this indeterminate value earlier).
static void test_resume_x8_phi_copies() {
  const uint32_t words[] = {
      0xd10203ffu, 0xa90557f6u, 0xa9064ff4u, 0xa9077bfdu, 0x9101c3fdu,
      0xaa0003f3u, 0x94000400u, 0xf100001fu, 0x54000220u, 0x9000b848u,
      0xf944c108u, 0xf90017e8u, 0xd0008ac8u, 0xfd415100u, 0x90000008u,
      0x91320108u, 0xfd001be0u, 0x9000d7a9u, 0x912cc129u, 0xa903a7e8u,
      0xf90027f3u, 0x9000b840u, 0xf9455800u, 0x9100a3e1u, 0x14000013u,
      0xaa1303e0u, 0x943c9e95u, 0x3940e268u, 0x340002a8u, 0x9000b848u,
      0xf944c108u, 0xf9404a60u, 0xf90003e8u, 0xd0008ac8u, 0xfd415100u,
      0x90000008u, 0x91322108u, 0xfd0007e0u, 0x9000d7a9u, 0x912cc129u,
      0xa90127e8u, 0xf90013f3u, 0x910003e1u, 0x943bdc03u, 0xa9477bfdu,
      0xa9464ff4u, 0xa94557f6u, 0x910203ffu, 0xd65f03c0u, 0xaa1303e0u,
      0xa9477bfdu, 0xa9464ff4u, 0xa94557f6u, 0x910203ffu, 0x143e0a81u,
  };
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.name = "join_x8";
  in.name_len = 7u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK && res.validate.ok);
  CHECK(str_contains(res.text, res.text_len, "v3 = v45;"));
  CHECK(str_contains(res.text, res.text_len, "v3 = v22;"));
  CHECK(str_contains(res.text, res.text_len, "hex_bank[8] = (uint64_t)(v3);"));
  CHECK(!str_contains(res.text, res.text_len, "hex_bank[29] = (uint64_t)(v3);"));
}

// #10016 (2266). If neither optional call executes, each of S0..S3
// must have been mirrored before the branch, including cleared upper bits.
static void test_joined_scalar_bank() {
  uint32_t words[] = {
      0xd101c3ffu, 0x6d013befu, 0x6d0233edu, 0x6d032bebu, 0x6d0423e9u,
      0xa9054ff4u, 0xa9067bfdu, 0x910183fdu, 0xaa0003f3u,
      0xf9406c00u, 0xf9400008u, 0xf9400d08u, 0xd63f0100u,  // dispatch via BLR X8
      0xbd424660u, 0x1e2e1001u, 0x1e2e1002u, 0xbd424663u,  // LDR S0,S3 and FMOV S1,S2
      0xb4000053u, enc_bl(0x214), 0xb4000053u, enc_bl(0x244),
      0xa9467bfdu, 0xa9454ff4u, 0x6d4423e9u, 0x6d432bebu, 0x6d4233edu,
      0x6d413befu, 0x9101c3ffu, enc_ret(),
  };
  auto run = [&](bool ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "scalar_bank";
    in.name_len = 11u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!ok) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(st == HEX_OK && res.validate.ok);
    const std::string c(res.text, res.text_len);
    const auto first = c.find("hex_resume_1: ;");
    const auto split = c.find("if (", first);
    CHECK(first != std::string::npos && split != std::string::npos);
    for (const char* slot : {"22", "24", "26", "28"}) {
      const auto write = c.find(std::string("__builtin_memcpy(&hex_bank[") + slot + "], &", first);
      CHECK(write != std::string::npos && write < split);
    }
    CHECK(c.find("hex_bank[29] = 0;", first) < split);
  };
  run(true);
  const auto reject = [&](uint32_t i, uint32_t w) {
    const uint32_t old = words[i];
    words[i] = w;
    run(false);
    words[i] = old;
  };
  reject(16u, 0x1e2e1004u);  // no S3 mirror
  reject(13u, 0x1e6e1000u);  // D0, outside the scalar write proof
  reject(14u, 0x1e200901u);  // unsupported last FMUL into S1
  reject(20u, 0xd503201fu);  // no later dispatch to force write-through
  reject(27u, 0x910183ffu);  // incomplete stack restoration
}

// #10016 (3230). A loop exit can replace D9 via an X8 load. The
// separate guard leaves the final BL's X0:X1 and Q2:Q3 untouched.
static void test_guarded_saved_pair() {
  uint32_t words[] = {
      0xd10103ffu, 0x6d0123e9u, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
      0xaa0003f3u, 0xa90007e0u, 0x910023e0u,                 // save x0; pass sp+8
      enc_bl(0x100), 0x1e604009u, 0x1e604028u,              // d9 = d0; d8 = d1
      0xaa1303e0u, enc_bl(0x140), 0xb40000e0u,              // skip loop and override
      0xaa1303e0u, enc_bl(0x180), 0xb5ffffc0u,              // while (call(x19))
      0x90000008u, 0xf9400108u, 0xfd400109u,                // d9 = *x8
      0xaa1303e0u, enc_bl(0x1c0),                           // cleanup
      0xf94003e8u, 0xf94007e9u, 0xeb08013fu, 0x54000101u,   // guard
      0x1e604120u, 0x1e604101u,                             // d0 = d9; d1 = d8
      0xa9437bfdu, 0xa9424ff4u, 0x6d4123e9u, 0x910103ffu, enc_ret(), enc_bl(0x200),
  };
  auto run = [&](bool accept) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "saved_pair";
    in.name_len = 10u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!accept) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      CHECK(!str_contains(res.text, res.text_len, "hex_resume_"));
      return;
    }
    CHECK(st == HEX_OK && res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, ".f0, &hex_bank[22], 8);"));
    CHECK(str_contains(res.text, res.text_len, ".f1, &hex_bank[24], 8);"));
    CHECK(str_contains(res.text, res.text_len, "__builtin_memcpy(&hex_bank[22], &"));
    CHECK(str_contains(res.text, res.text_len, "__builtin_memcpy(&hex_bank[24], &"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[23] = 0;"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[25] = 0;"));
    CHECK(!str_contains(res.text, res.text_len, "hex_bank[27] = 0;"));
    CHECK(str_contains(res.text, res.text_len, "2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]"));
  };
  run(true);
  auto reject = [&](uint32_t i, uint32_t replacement) {
    const auto old = words[i];
    words[i] = replacement;
    run(false);
    words[i] = old;
  };
  reject(9u, 0x1e204009u);    // mixed S9 / D8 save
  reject(22u, 0xf94003e1u);   // guard clobbers X1
  reject(27u, 0x1e604102u);   // writes D2 instead of D1
  reject(27u, 0x1e604121u);   // same saved lane twice
  reject(31u, 0x9100c3ffu);   // incomplete SP restoration
}

// #10016 (2029, 3654). The GP pair stays live alongside a recomputed
// prefix of double lanes even across intervening untyped cleanup calls.
static void test_saved_double_results() {
  uint32_t quartet[] = {
      0x6dbb2bebu, 0x6d0123e9u, 0xa90257f6u, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu,
      0xaa0003f3u, enc_bl(0x200),                            // x19 = x0; call
      0x1e60400bu, 0x1e604028u, 0x1e604049u, 0x1e60406au,  // D0..3 to D11,8,9,10
      0xb5000053u, enc_bl(0x240), enc_bl(0x280),             // conditional cleanup
      0xd2f80888u, 0x9e670100u, 0x1e602960u,                 // d0 = d11 + -40
      0x1e604101u, 0x1e604122u, 0x1e604143u,                 // restore d1..d3
      0xa9447bfdu, 0xa9434ff4u, 0xa94257f6u, 0x6d4123e9u, 0x6cc52bebu, enc_ret(),
  };
  uint32_t pair[] = {
      0x6dba2bebu, 0x6d0123e9u, 0xa9025ff8u, 0xa90357f6u, 0xa9044ff4u, 0xa9057bfdu,
      0x910143fdu, 0xaa0003f3u, 0x92f00208u, 0x9e670108u, 0xd2e80888u, 0x9e670109u,
      enc_bl(0x400), 0x1e67100au, 0x1e6a280bu, enc_bl(0x440),  // forward X0; d11 = d0 + 24
      0xaa1303e0u, enc_bl(0x480), 0xaa0003f3u, enc_bl(0x4c0),
      0x1e6a2808u, 0xaa1303e0u, enc_bl(0x500),                // d8 = d0 + d10; cleanup
      0x1e682160u, 0x1e6b4d00u, 0xf0006b88u, 0xfd45d501u,    // fcmp; fcsel; load d1
      0x1e612800u, 0x1e604121u,                              // d0 += d1; d1 = d9
      0xa9457bfdu, 0xa9444ff4u, 0xa94357f6u, 0xa9425ff8u, 0x6d4123e9u, 0x6cc62bebu, enc_ret(),
  };
  auto run = [](const auto& words, uint32_t count) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "saved_d";
    in.name_len = 7u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!count) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(st == HEX_OK && res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, "2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]"));
    CHECK(str_contains(res.text, res.text_len, "fadd d0,d0,d1"));
    CHECK(str_contains(res.text, res.text_len, " = hex_ordered_add_"));
    CHECK(!str_contains(res.text, res.text_len, "\"=w\""));
    CHECK(str_contains(res.text, res.text_len, "__builtin_memcpy(&hex_bank[22], &"));
    CHECK(str_contains(res.text, res.text_len, "hex_bank[25] = 0;"));
    if (count == 4u) {
      CHECK(str_contains(res.text, res.text_len, ", &hex_bank[28], 8);"));
      CHECK(str_contains(res.text, res.text_len, "hex_bank[29] = 0;"));
    } else {
      CHECK(!str_contains(res.text, res.text_len, "hex_bank[29] = 0;"));
      CHECK(str_contains(res.text, res.text_len, "40.0;"));
    }
  };
  run(quartet, 4u);
  run(pair, 2u);
  auto reject = [&](auto& words, uint32_t index, uint32_t replacement) {
    const uint32_t saved = words[index];
    words[index] = replacement;
    run(words, 0u);
    words[index] = saved;
  };
  reject(quartet, 8u, 0x1e60402bu);   // first save reads D1 instead of D0
  reject(quartet, 16u, 0x9e670101u);  // literal targets D1
  reject(quartet, 19u, 0x1e604102u);  // overwrite D2 from the wrong saved register
  reject(quartet, 23u, 0xa94207f6u);  // LDP overwrites X1
  reject(pair, 24u, 0x1e6b4d01u);     // select into D1
  reject(pair, 26u, 0xfd45d502u);     // load clobbers D2
  reject(pair, 34u, 0x6cc52bebu);     // wrong stack restoration
}

// #10016 (3041). An address PHI supplies the saved S8 load. The
// final BL's S0 is multiplied while X0:X1 and Q1..Q3 pass through.
static void test_scaled_call_result() {
  uint32_t words[] = {
      0x6dbc23e9u, 0xa90157f6u, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
      0xaa0103f3u, 0xaa0003f4u,  // x19 = x1, x20 = x0
      enc_bl(0x204), enc_bl(0x208),
      0xb4000053u, 0xaa1303f4u, 0xaa1403e9u,  // x9 = x19 ? x19 : x20
      0xbd400128u, 0x91093260u,              // ldr s8,[x9]; add x0,x19,#588
      enc_bl(0x24c), 0x1e200900u,             // fmul s0,s8,s0
      0xa9437bfdu, 0xa9424ff4u, 0xa94157f6u, 0x6cc423e9u, enc_ret(),
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "scaled_call";
    in.name_len = 11u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(st == HEX_OK && res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]\\nldr q1,[sp,#192]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q2,q3,[sp,#208]\\nfmov s0,s0"));
    CHECK(str_contains(res.text, res.text_len, "hex_resume_3:"));
    CHECK(str_contains(res.text, res.text_len, "return v12 * v15;"));
  };
  run(true);
  const auto reject = [&](uint32_t i, uint32_t replacement) {
    const uint32_t saved = words[i];
    words[i] = replacement;
    run(false);
    words[i] = saved;
  };
  reject(12, 0xbd400129u);  // load into S9 instead of S8
  reject(15, 0x1e210900u);  // multiply by the call's S1
  reject(15, 0x1e200901u);  // overwrite S1
  reject(16, 0xa94307fdu);  // overwrite X1
  reject(19, 0x6cc523e9u);  // wrong SP restoration
}

// #10016, 826. An untyped BL's X0:X1 may be results even when FCVT S0,D0
// supplies an FP result. The other exit sets S0 to zero and leaves X0 intact.
static void test_guarded_fcvt_result() {
  uint32_t words[] = {
      0x39c09c08u,  // ldrsb w8,[x0,#39]
      0x37f80088u,  // tbnz w8,#31,5
      0x34000188u,  // cbz w8,14
      0x91004000u,  // add x0,x0,#16
      0x14000004u,  // b 8
      0xb9401808u,  // ldr w8,[x0,#24]
      0x34000108u,  // cbz w8,14
      0xf9400800u,  // ldr x0,[x0,#16]
      0xa9bf7bfdu,  // stp x29,x30,[sp,#-16]!
      0x910003fdu,  // mov x29,sp
      enc_bl(0x400),
      0x1e624000u,  // fcvt s0,d0
      0xa8c17bfdu,  // ldp x29,x30,[sp],#16
      enc_ret(),
      0x1e2703e0u,  // fmov s0,wzr
      enc_ret(),
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "guarded_fcvt";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    auto st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(st == HEX_OK && res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, "v2 = v7;"));
    CHECK(str_contains(res.text, res.text_len, "v2 = v4;"));
    CHECK(str_contains(res.text, res.text_len, "return (float)"));
    CHECK(str_contains(res.text, res.text_len, "return 0.0f"));
    CHECK(str_contains(res.text, res.text_len, "ldp x0,x1,[sp]\\nldr q1,[sp,#112]"));
    CHECK(str_contains(res.text, res.text_len, "ldp q2,q3,[sp,#128]"));
    CHECK(str_contains(res.text, res.text_len, "fmov s0,s0"));
  };
  run(true);
  const auto mutate = [&](uint32_t i, uint32_t replacement) {
    const uint32_t save = words[i];
    words[i] = replacement;
    run(false);
    words[i] = save;
  };
  mutate(12, 0xa8c27bfdu);  // SP mismatch
  mutate(4, 0x1400000au);   // changed X0 reaches no-call return
  mutate(14, 0x1e270100u);  // FMOV S0,W8, not guaranteed zero for other guards
}

// #10016 (2421, 2615): the no-call and call paths join at the sole
// stack-pair return. Both S loads must happen after the last call.
static void test_joined_stack_s_pair() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  uint32_t words[] = {
      0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu, // frame
      0xf9000fffu, 0xb4000120u,                           // zero [sp,#24], cbz x0, done
      0x910063e3u, 0x94000100u, 0x94000100u, 0x94000100u, // pass &slot and call
      0xbd400000u, 0x1e2c1001u, 0x1e210800u, 0xfd000fe0u, // scale s0, store d0
      0x2d4307e0u,                                         // done: ldp s0,s1,[sp,#24]
      0xa9437bfdu, 0xa9424ff4u, 0x910103ffu, enc_ret(),
  };
  const uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "joined_s_pair", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string c(res.text ? res.text : "", res.text_len);
  const auto restore = c.find("2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]");
  const auto result = c.find("ldr s0,[sp,#328]\\nldr s1,[sp,#332]");
  CHECK(restore != std::string::npos && result != std::string::npos && restore < result);
  CHECK(result < c.find("ldp x20,x19,[x29,#-16]"));
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    CHECK(run_decompile(words, n, "joined_s_pair_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[at] = saved;
  };
  reject(4u, 0xd503201fu);    // Uninitialized on the direct path.
  reject(4u, 0xf9000bffu);    // Initialization at a different offset.
  reject(5u, 0xb4000140u);    // Direct branch bypasses LDP.
  reject(11u, 0x1e2c1002u);   // FMOV writes S2, outside the overwritten pair.
  reject(14u, 0x2d430be0u);   // LDP S0,S2.
  reject(14u, 0x2d4207e0u);   // Different reload offset.
  reject(14u, 0x2d430400u);   // Non-SP base.
}

static void test_preserved_error_carrier() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // PR #10016, 1530. X21 is restored from X19 after both BLs,
  // with the incoming S0 kept live across the first call.
  uint32_t words[] = {
      0xfc1e0fe8u, 0xf90007f3u, 0xa9017bfdu, 0x910043fdu, 0xaa1503f3u, 0x1e204008u,
      0x528000a8u, 0x331d7008u, 0xaa0803e0u, enc_bl(700), 0x1e204100u, enc_bl(900),
      0xaa1303f5u, 0xa9417bfdu, 0xf94007f3u, 0xfc4207e8u, enc_ret()};
  constexpr uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "preserved_error", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string c(res.text ? res.text : "", res.text_len);
  CHECK(c.find("stp x19, x21, [x29,#-16]") != std::string::npos);
  CHECK(c.find("ldp x19,x21,[x29,#-16]") != std::string::npos);
  CHECK(c.find("hex_bank[13] =") == std::string::npos);
  CHECK(c.find("hex_resume_2:") != std::string::npos);
  auto reject = [&](uint32_t pos, uint32_t bad) {
    const uint32_t saved = words[pos];
    words[pos] = bad;
    CHECK(run_decompile(words, n, "bad_carrier", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[pos] = saved;
  };
  reject(6u, 0xf90003e0u);   // alias saved registers
  reject(10u, 0x1e204120u);  // read S9 instead of S8
  reject(12u, 0xaa1403f5u);  // restore X21 from a different register
  reject(15u, 0xfc4107e8u);  // unbalanced SP
}

// #10016 (2635). An append can skip every call with either the original
// X1 or the high half of a checked LDP in the second result register.
static void test_joined_scratch_comparisons() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // #10016 (4800). A short byte string can return the entry
  // pointer or call a helper. The other representation uses BLR + BL.
  uint32_t words[] = {
      0xd101c3ffu, 0xa9035ff8u, 0xa90457f6u, 0xa9054ff4u,
      0xa9067bfdu, 0x910183fdu, 0xaa0103f3u, 0xaa0003f4u,
      0xf9400015u, 0xf9400420u, 0x39c05c09u, 0x12001d28u,
      0x37f800c9u, 0x29465a88u, 0xf840e00au, 0xb400004au,
      0x94000123u, 0x14000005u, 0xf9400288u, 0x1e2703e0u,
      0xd63f0100u, 0x94000123u, 0xa9467bfdu, 0xa9454ff4u,
      0xa94457f6u, 0xa9435ff8u, 0x9101c3ffu, enc_ret()};
  constexpr uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "tagged_ptr", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string text(res.text ? res.text : "", res.text_len);
  CHECK(text.find("2: ldr x1,[sp,#8]") != std::string::npos);
  CHECK(text.find("__builtin_memcpy(&v") != std::string::npos);
  CHECK(text.find(" + 14), 8);") != std::string::npos);
  CHECK(text.find("hex_resume_3:") != std::string::npos);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    CHECK(run_decompile(words, n, "tagged_ptr_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[at] = saved;
  };
  reject(9u, 0xf9400421u);   // overwrite X1
  reject(10u, 0x39c05c29u); // tag not from X0
  reject(11u, 0x12001928u); // mask discards the sign bit
  reject(12u, 0x37f800c8u); // TBNZ tests the wrong register
  reject(13u, 0x29465a81u); // first LDP destination is W1
  reject(13u, 0x29461688u); // second LDP destination is W5
  reject(13u, 0x29c65a88u); // LDP with writeback
  reject(20u, 0x94000123u); // no indirect call

  // Test the post-call X2 alias independently of return inference.
  auto joined = [](uint32_t move, uint32_t cmp) -> int {
    const uint32_t code[] = {
        0x94000123u, move, 0x39805e88u, 0xb7f80088u, cmp, 0x54000040u,
        0x94000123u, enc_ret()};
    hex::Arena arena, scratch;
    arena.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    SsaBuildOptions opts{};
    opts.check_executable_return_abi = true;
    SsaFunction fn{};
    if (build_and_optimize_arm64_ssa(arena, code, 8u, kBase, &opts, &fn) != HEX_OK)
      return -1;
    return hex::decompiler::ir::joined_call_results_for_test(scratch, fn) ? 1 : 0;
  };
  CHECK(joined(0xaa0003e2u, 0xeb08005fu) == 1);
  CHECK(joined(0xaa0003e1u, 0xeb08005fu) == 0);
  CHECK(joined(0xaa0003e2u, 0xeb08007fu) == 0);
}

static void test_joined_nullable_global() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // #10016 (4650). With a non-null global, loop calls can leave X8
  // holding either a clobber or the saved address copied on the skip edge.
  uint32_t words[] = {
      0xd10303ffu, 0x6d042bebu, 0x6d0523e9u, 0xa9066ffcu,
      0xa90767fau, 0xa9085ff8u, 0xa90957f6u, 0xa90a4ff4u,
      0xa90b7bfdu, 0x9102c3fdu, 0xaa0003f4u, 0xd000b628u,
      0xf947fd00u, 0xb40004c0u, 0xaa0103f3u, 0xb000a141u,
      0x910ce021u, 0x9000a162u, 0x912ce042u, 0xd2800003u,
      0x943d565bu, 0xd2800017u, 0x510006f8u, 0x528e2408u,
      0x8b08029cu, 0x528e2208u, 0x8b08029bu, 0x528003d5u,
      0x0b1502f6u, 0xaa1303e0u, 0x52800001u, 0x52800002u,
      0x52800003u, 0x52801fe4u, 0x9405e422u, 0xaa1b03e8u,
      0xaa1803f9u, 0x71007edfu, 0x540000a0u, 0xaa1c03e8u,
      0xaa1703f9u, 0x71007adfu, 0x540000e1u, 0xf9400116u,
      0xaa1403e0u, 0x9404d43au, 0xaa1303e0u, 0xaa1603e1u,
      0x94000123u, 0x710006b5u, 0x54fffd41u, 0xa94b7bfdu,
      0xa94a4ff4u, 0xa94957f6u, 0xa9485ff8u, 0xa94767fau,
      0xa9466ffcu, 0x6d4523e9u, 0x6d442bebu, 0x910303ffu, enc_ret()};
  constexpr uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "nullable_global", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string text(res.text ? res.text : "", res.text_len);
  CHECK(text.find("2: ldr x1,[sp,#8]") != std::string::npos);
  const auto back = text.find("hex_resume_2: ;");
  const auto mirror = text.find("hex_bank[8] = (uint64_t)v", back);
  CHECK(back != std::string::npos && mirror != std::string::npos);
  const auto check = text.find("!= 30)", back);
  CHECK(check != std::string::npos && mirror < check);
  auto reject = [&](uint32_t at, uint32_t word) {
    const auto saved = words[at];
    words[at] = word;
    CHECK(run_decompile(words, n, "nullable_global_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[at] = saved;
  };
  reject(11u, 0x90000009u);  // ADRP defines X9 instead of X8
  reject(13u, 0xb40004c1u);  // test does not inspect X0
  reject(39u, 0xaa1c03e9u);  // no X8 copy at the join
  reject(40u, 0xaa1703e1u);  // the peer overwrites X1
  reject(41u, 0x71007ad8u);  // not a pure comparison
  reject(59u, 0x9102c3ffu);  // missing 16 bytes of SP restoration
}

static void test_joined_indexed_null() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  // #10016, 4659. The indirect path returns both banks from BLR.
  // The other path looks up X0 through a saved index, optionally calls
  // its helper, then prepares saved D constants before a second call.
  uint32_t words[] = {
      0xd10443ffu, 0x6d0833edu, 0x6d092bebu, 0x6d0a23e9u,
      0xa90b6ffcu, 0xa90c67fau, 0xa90d5ff8u, 0xa90e57f6u,
      0xa90f4ff4u, 0xa9107bfdu, 0x910403fdu, 0xaa0003f3u,
      0xaa0303f5u, 0xb5000082u, 0xf9400028u, 0xd63f0100u,
      0x1400000bu, 0x52801716u, 0xf8766a60u, 0xb4000040u,
      0x94000123u, 0xf00086e8u, 0xfd408908u, 0x1e6c1009u,
      0x1e65100au, 0xb4000055u, 0x94000123u, 0xa9507bfdu,
      0xa94f4ff4u, 0xa94e57f6u, 0xa94d5ff8u, 0xa94c67fau,
      0xa94b6ffcu, 0x6d4a23e9u, 0x6d492bebu, 0x6d4833edu,
      0x910443ffu, enc_ret()};
  constexpr uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "indexed_null", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string text(res.text ? res.text : "", res.text_len);
  CHECK(text.find("a1[23]") != std::string::npos);
  CHECK(text.find("2: ldr x1,[sp,#8]") != std::string::npos);
  CHECK(text.find("hex_resume_3:") != std::string::npos);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    CHECK(run_decompile(words, n, "indexed_null_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[at] = saved;
  };
  reject(18u, 0xf8766a61u);  // X1 clobber
  reject(18u, 0xf87e6a60u);  // LR as index
  reject(19u, 0xb4000041u);  // CBZ tests a different register
  reject(21u, 0xd503201fu);  // no ADRP for the constant load
  reject(22u, 0xfd408900u);  // load replaces D0
  reject(23u, 0x1e6c1000u);  // immediate replaces D0
}

static void test_joined_checked_x1_pair() {
  auto run_decompile = [](const uint32_t* words, uint32_t count, const char* name,
                          IrV2Result* out_res,
                          IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, out_res);
  };

  uint32_t words[] = {
      // frame and entry pointers
      0xd101c3ffu, 0xa9035ff8u, 0xa90457f6u, 0xa9054ff4u, 0xa9067bfdu,
      0x910183fdu, 0xaa0103f4u, 0xaa0003f3u,
      // capacity and range tests
      0xa9412408u, 0xeb09011fu, 0x54000541u, 0xa9400669u, 0xeb09002au,
      0x54000229u,
      // move existing elements if necessary
      0x9343fd49u, 0x91000529u, 0x9280002au, 0x9aca0d37u, 0x8b170c35u,
      0xeb010116u, 0x540000a0u, 0xaa1503e0u, 0xaa1603e2u, 0x94000070u,
      // update the bounds
      0xf9400668u, 0x8b170d08u, 0x8b1602a9u, 0xa900a668u, 0xaa0903e8u,
      0x14000017u,
      // allocate and copy to the new storage
      0xeb090108u, 0x9342fd08u, 0x9a9f1515u, 0xf9401260u, 0xf90013e0u,
      0xaa1503e1u, 0x94000080u, 0xd342fea8u, 0x8b080c08u, 0xa90023e0u,
      0x8b010c09u, 0xa90127e8u, 0xa9408a61u, 0x910003e0u, 0x94000090u,
      // swap and release
      0xad4007e0u, 0xad400e62u, 0xad000660u, 0xad000fe2u, 0x910003e0u,
      0x940000a0u,
      // append and restore
      0xf9400a68u, 0xf9400289u, 0xf9000109u, 0xf9400a68u, 0x91002108u,
      0xf9000a68u, 0xa9467bfdu, 0xa9454ff4u, 0xa94457f6u, 0xa9435ff8u,
      0x9101c3ffu, 0xd65f03c0u,
  };
  const uint32_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result res{};
  CHECK(run_decompile(words, n, "joined_x1_pair", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string c(res.text ? res.text : "", res.text_len);
  const auto mirror = c.find("hex_bank[1] = (uint64_t)v");
  const auto range_test = c.find(" <= (uint64_t)");
  CHECK(mirror != std::string::npos && range_test != std::string::npos && mirror < range_test);
  CHECK(c.find("2: ldp x0,x1,[sp]") != std::string::npos);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    CHECK(run_decompile(words, n, "joined_x1_negative", &res) == HEX_ERR_UNSUPPORTED);
    CHECK(!res.validate.ok);
    words[at] = saved;
  };
  reject(11u, 0xa94006a9u);  // Unproven X21 base.
  reject(11u, 0xa9408669u);  // LDP X9,X1 uses an unsupported offset.
  reject(11u, 0xa9400660u);  // LDP X0,X1 replaces both results.
  reject(12u, 0xeb09028au);  // Bounds check tests X20 instead of X1.

  // #10016 (3646): use a pre-index load instead of the initial LDP,
  // and pass that advanced pointer directly on the allocation path.
  for (uint32_t i = 33u; i > 8u; --i) words[i] = words[i - 1u];
  words[8] = 0xf8418c09u;   // ldr x9,[x0,#24]!
  words[9] = 0xf85f8008u;   // ldur x8,[x0,#-8]
  words[11] = 0x54000521u;  // b.ne append
  words[30] = 0x14000016u;  // b append
  CHECK(run_decompile(words, n, "joined_updated_x0", &res) == HEX_OK);
  CHECK(res.validate.ok);
  const std::string updated(res.text ? res.text : "", res.text_len);
  const auto advance = updated.find("hex_bank[0] = (uint64_t)v");
  const auto pair = updated.find("hex_bank[1] = (uint64_t)v");
  CHECK(advance != std::string::npos && pair != std::string::npos && advance < pair);
  reject(8u, 0xf8418409u);   // Post-index load changes which field is read.
  reject(8u, 0xf8418c29u);   // Writeback touches X1.
  reject(9u, 0xf85f8028u);   // Second load uses a different base.
  reject(10u, 0xeb09015fu);  // CMP tests X10, not the second bound.
}

// #10016 (1512). The branch order differs from call site order, each
// with a different tag. CBZ X0 may skip only the MOVZ of zero into X0.
static void test_guarded_gp_tags() {
  uint32_t words[] = {
      0xa9bf7bfdu, 0x910003fdu,                         // 16-byte frame
      0xb4000080u, 0xeb000028u, 0x540000a1u,            // cbz x0,tag; subs x8,x1,x0; b.ne size
      0xd2800000u, 0xd2f80001u, 0xa8c17bfdu, enc_ret(), // {0, 3 << 62}
      0xf100391fu, 0x5400010du, 0x12b00009u, 0xeb09011fu, 0x54000122u,
      enc_bl(0x400), 0xb2420021u, 0xa8c17bfdu, enc_ret(), // ORR tag 1
      enc_bl(0x500), 0x9240dc21u, 0xa8c17bfdu, enc_ret(), // AND mask
      enc_bl(0x600), 0xb2410021u, 0xa8c17bfdu, enc_ret(), // ORR tag 2
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "guarded_gp_tags";
    in.name_len = 15u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    CHECK(str_contains(res.text, res.text_len, "and x1,x1,#0xFFFFFFFFFFFFFF\\nmov x9,#1"));
    CHECK(str_contains(res.text, res.text_len, "orr x1,x1,#0x8000000000000000\\nmov x9,#2"));
    CHECK(str_contains(res.text, res.text_len, "orr x1,x1,#0x4000000000000000\\nmov x9,#3"));
    CHECK(str_contains(res.text, res.text_len, "str x9,[sp,#88]"));
    CHECK(str_contains(res.text, res.text_len, "cbnz x10,4f\\nmov x0,#0x0\\nmov x1,#0xC000000000000000"));
    CHECK(str_contains(res.text, res.text_len, "ldp q0,q1,[sp,#96]\\nldp q2,q3,[sp,#128]"));
  };
  run(true);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    run(false);
    words[at] = saved;
  };
  reject(2u, 0xb4000081u);   // CBZ X1 cannot prove X0 is zero.
  reject(2u, 0x34000080u);   // Nor can CBZ W0 prove the upper half.
  reject(5u, 0xd2800020u);   // Nonzero skipped literal.
  reject(15u, 0xb2420020u);  // X0 destination.
  reject(19u, 0x9240dc01u);  // Wrong mask source.
  reject(23u, 0x1e204000u);  // FP destination.
}

// #10016 (3040): preserve the advanced cursor, the entry pointer and the final D bits.
static void test_joined_double_copy() {
  uint32_t words[] = {
      // Save frame and test whether the destination has room.
      0xa9bc5ff8u, 0xa90157f6u, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
      0xaa0003f3u, 0xa940a015u, 0xeb0802bfu, 0x540000e2u,
      // Append one GP and D pair without a call.
      0xf9400028u, 0xf90002a8u, 0xfd400420u, 0xfd0006a0u, 0x910042b6u,
      0x14000030u,
      // Compute the required capacity and check for overflow.
      0xf9400274u, 0xcb1402a9u, 0x9344fd36u, 0x910006c9u, 0xd37cfd2au,
      0xb500060au, 0xcb140108u, 0x9343fd0au, 0xeb09015fu, 0x9a898149u,
      0xb27cebeau, 0xeb0a011fu, 0x92fe0008u, 0x9a883137u,
      // Save entry X1 in X24 across allocation, or select X0=0.
      0xb4000117u, 0xd37cfee8u, 0xb50004c8u, 0xaa0103f8u, 0xd37ceee0u,
      0x94000122u, 0xaa1803e1u, 0x14000002u, 0xd2800000u,
      // Append in the new storage.
      0x8b161009u, 0x8b171008u, 0xf940002au, 0xf900012au, 0xfd400420u,
      0xfd000520u, 0x91004136u, 0xeb15029fu, 0x54000160u,
      // Advance the old and new cursors over GP and D pairs.
      0xaa1403e9u, 0xaa0003eau, 0xf940012bu, 0xf900014bu, 0xfd400520u,
      0xfd000540u, 0x91004129u, 0x9100414au, 0xeb15013fu, 0x54ffff21u,
      // Commit the storage and optionally release the old one.
      0xa9005a60u, 0xf9000a68u, 0xb4000074u, 0xaa1403e0u, 0x9400013du,
      0xf9000676u,
      // Restore frame and overflow exits.
      0xa9437bfdu, 0xa9424ff4u, 0xa94157f6u, 0xa8c45ff8u, 0xd65f03c0u,
      0x94000144u, 0x94000145u,
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_double_copy";
    in.name_len = sizeof("joined_double_copy") - 1u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    const auto restore = c.find("hex_bank[1] = (uint64_t)a2;");
    CHECK(restore != std::string::npos && restore > c.find("hex_resume_1:"));
    CHECK(c.find("2: ldr x1,[sp,#8]") != std::string::npos);
    size_t pos = 0u;
    for (unsigned i = 0; i < 3u; ++i) {
      pos = c.find("__builtin_memcpy(&hex_bank[22], &v", pos);
      CHECK(pos != std::string::npos);
      pos = c.find("hex_bank[23] = 0;", pos);
      CHECK(pos != std::string::npos);
    }
  };
  run(true);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    run(false);
    words[at] = saved;
  };
  reject(32u, 0xaa0203f8u);  // X24 saves X2.
  reject(35u, 0xaa1703e1u);  // X1 restored from a different register.
  reject(37u, 0xd2800020u);  // Nonzero X0 alternative.
  reject(12u, 0xd503201fu);  // Missing D store.
  reject(42u, 0xfd400620u);  // Unproven D load base.
}

// #10016 (3218): preserve incoming X0 on the direct exit and the stack copy on cleanup.
static void test_joined_nullable_stack_copy() {
  uint32_t words[] = {
      // Early return and frame.
      0xb4000401u, 0xd102c3ffu, 0xa90667fau, 0xa9075ff8u, 0xa90857f6u,
      0xa9094ff4u, 0xa90a7bfdu, 0x910283fdu,
      // Keep destination in X23, alternate call returns directly.
      0xaa0103f3u, 0xaa0003f7u, 0x1e2703e0u, 0xb4000062u, 0x94000060u,
      0x1400000du,
      // Produce the stack value via X8.
      0x910003e8u, 0x52800041u, 0xaa0003e2u, 0x940000a0u,
      // Guard old X0 and release if non-null.
      0xf9401ee0u, 0xb4000060u, 0xf90022e0u, 0x94000090u,
      // Load Q0 and copy to the destination.
      0x3dc003e0u, 0x3c8382e0u, 0xf9400be8u, 0xf90026e8u,
      // Restore all saves.
      0xa94a7bfdu, 0xa9494ff4u, 0xa94857f6u, 0xa9475ff8u, 0xa94667fau,
      0x9102c3ffu, 0xd65f03c0u,
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_nullable_stack_copy";
    in.name_len = sizeof("joined_nullable_stack_copy") - 1u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    const auto load = c.find("hex_bank[0] = (uint64_t)v");
    const auto copy = c.find("__builtin_memcpy(&hex_bank[22], &v");
    CHECK(load != std::string::npos && copy != std::string::npos && load < copy);
    CHECK(c.find("2: ldp x0,x1,[sp]") != std::string::npos);
    CHECK(c.find("hex_bank[8] = (uint64_t)(stack_frame + 0)") != std::string::npos);
  };
  run(true);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    run(false);
    words[at] = saved;
  };
  reject(14u, 0x910043e8u);  // X8 points to a different stack slot.
  reject(18u, 0xf9401f60u);  // Unknown X27 as the old field base.
  reject(19u, 0xb4000061u);  // CBZ tests X1.
  reject(22u, 0x3dc007e0u);  // Reload a different stack slot.
  reject(23u, 0xd503201fu);  // Missing Q store.
}

// #10016 (4442): paired Q, post-index D and byte copies at the same join.
static void test_joined_copy_loops() {
  uint32_t words[] = {
      // Optional early RET and an independent call arm.
      0xb4000581u, 0xd102c3ffu, 0xa90667fau, 0xa9075ff8u, 0xa90857f6u,
      0xa9094ff4u, 0xa90a7bfdu, 0x910283fdu, 0xaa0103f3u, 0xaa0003f7u,
      0x1e2703e0u, 0xb4000062u, 0x94000060u, 0x14000019u,
      // Call returning through X8, nullable reload and copy.
      0x910003e8u, 0x52800041u, 0xaa0003e2u, 0x940000a0u, 0xf9401ee0u,
      0xb4000060u, 0xf90022e0u, 0x94000090u, 0x3dc003e0u, 0x3c8382e0u,
      0xf9400be8u, 0xf90026e8u,
      // LDP Q0,Q1 and matching STP.
      0x910042eau, 0x9101c2ecu, 0xad7f8540u, 0xad3f8580u,
      // LDR D0, STR D0, LDRB W11 and STRB W11 with writeback.
      0xaa1703eeu, 0x910202e9u, 0xfc4085c0u, 0xfc008520u, 0xaa1703eau,
      0x910222e8u, 0x3840154bu, 0x3800150bu,
      // Common epilogue.
      0xa94a7bfdu, 0xa9494ff4u, 0xa94857f6u, 0xa9475ff8u, 0xa94667fau,
      0x9102c3ffu, 0xd65f03c0u,
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_copy_loops";
    in.name_len = sizeof("joined_copy_loops") - 1u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    const auto high = c.find("__builtin_memcpy(&hex_bank[24], &v");
    CHECK(high != std::string::npos);
    const auto low = c.rfind("__builtin_memcpy(&hex_bank[22], &v", high);
    CHECK(low != std::string::npos && c.find(", 16);", low) < high);
    const auto d = c.find("__builtin_memcpy(&hex_bank[22], &v", high);
    CHECK(d != std::string::npos && c.find(", 8);", d) < c.find("hex_bank[23] = 0;", d));
    CHECK(c.find("hex_bank[23] = 0;", d) != std::string::npos);
  };
  run(true);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    run(false);
    words[at] = saved;
  };
  reject(29u, 0xad3f8d80u);  // Wrong high Q store.
  reject(29u, 0xd503201fu);  // Missing STP.
  reject(32u, 0xfc408400u);  // Load writes back X0.
  reject(33u, 0xfc008400u);  // Store writes back X0.
  reject(33u, 0xfc008521u);  // Wrong D store.
  reject(36u, 0x38401541u);  // LDRB writes W1.
  reject(37u, 0x3800150cu);  // Wrong byte store.
  reject(36u, 0x3840154au);  // Overlapping address and data registers.
}

// #10016 (3009): post-index X0 feeds either the inline copy or the loop call.
static void test_joined_cursor_store() {
  uint32_t words[] = {
      // Save frame, guard zero count.
      0xd10203ffu, 0xa9045ff8u, 0xa90557f6u, 0xa9064ff4u, 0xa9077bfdu,
      0x9101c3fdu, 0xf90003e0u, 0x390023ffu, 0xb40005c3u,
      // Reject overflow, allocate count * 32.
      0xaa0303f7u, 0xd37bfc68u, 0xb5000628u, 0xaa0203f4u, 0xaa0103f6u,
      0xaa0003f3u, 0xd37beae0u, 0x940000a0u,
      // Initialize bounds and spill the cursor.
      0xaa0003f5u, 0xa9000260u, 0x8b171408u, 0xf9000a68u, 0xa90303e0u,
      0x9100c3e8u, 0xa90123f3u, 0x9100e3e8u, 0xf90013e8u, 0x3900a3ffu,
      0xeb1402dfu, 0x54000300u, 0x910022d6u, 0xaa1503e8u, 0x1400000bu,
      // Copy 16+8 bytes inline.
      0x3dc002c0u, 0xf9400ac9u, 0xf9000809u, 0x3d800000u,
      // Advance the cursors and save X8.
      0x91008108u, 0xf9001fe8u, 0x910082d6u, 0x910082e9u, 0xeb14013fu,
      0x54000180u,
      // Copy the header via STR X9,[X0],#8. Inspect the tag.
      0xaa1603f7u, 0xf85f8ee9u, 0xaa0803e0u, 0xf8008409u, 0x39c07ee9u,
      0x36fffe29u,
      // Out-of-line copy and X8 reload.
      0xa9400ac1u, 0x940000a0u, 0xf9401fe8u, 0x17fffff1u,
      // Commit the end pointer, restore and return. Overflow traps.
      0xaa1503e8u, 0xf9000668u, 0xa9477bfdu, 0xa9464ff4u, 0xa94557f6u,
      0xa9445ff8u, 0x910203ffu, 0xd65f03c0u, 0x940000a0u, 0xd4200020u,
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_cursor_store";
    in.name_len = sizeof("joined_cursor_store") - 1u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    const auto header = c.find("hex_bank[0] = (uint64_t)v");
    const auto vec = c.find("__builtin_memcpy(&hex_bank[22], &v", header);
    CHECK(header != std::string::npos && vec != std::string::npos && header < vec);
    const auto id = header + sizeof("hex_bank[0] = (uint64_t)") - 1u;
    const auto stop = c.find(';', id);
    CHECK(stop != std::string::npos && stop > id);
    const auto dest = c.substr(id, stop - id);
    CHECK(c.find("__hex_a64_store_q(" + dest + ",", vec) != std::string::npos);
    CHECK(c.find("hex_bank[0] = (uint64_t)(" + dest + ");", vec) != std::string::npos);
  };
  run(true);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    run(false);
    words[at] = saved;
  };
  reject(45u, 0xf8010409u);  // STR advances by 16.
  reject(44u, 0xaa0903e0u);  // X0 and X8 do not agree.
  reject(35u, 0x3d800020u);  // Store through X1.
  reject(36u, 0x91006108u);  // Unexpected cursor stride.
  reject(50u, 0xf9401be8u);  // Reload from wrong slot.
  reject(37u, 0xf9001be8u);  // Save to wrong slot.
  reject(45u, 0xf8008429u);  // Writeback to X1.
  reject(35u, 0x3d800001u);  // Wrong Q store.
}

// #10016 (4415): carry the selected S0 and the S1/S2 running total through a join.
static void test_joined_scalar_selection() {
  uint32_t words[] = {
      // Spill D8 and the preserved GPs, then test the skip guard.
      0xd10243ffu, 0x6d0223e9u, 0xa9036ffcu, 0xa90467fau, 0xa9055ff8u,
      0xa90657f6u, 0xa9074ff4u, 0xa9087bfdu, 0x910203fdu, 0xb9577408u,
      0x51000508u, 0xb9177408u, 0xb9576008u, 0x51000508u, 0x7100051fu,
      0x54000668u,
      // Prepare the table, count and S8 target, then obtain the sample by BL.
      0xaa0003f3u, 0xaa0203f4u, 0x2a0303f5u, 0xbd400268u, 0x940000a0u,
      0x94000090u, 0x710006a8u, 0x540001cdu,
      // Extract mantissa bits and scale by 100. Compare the first weight.
      0xd3497c09u, 0x32091929u, 0x1e270120u, 0x1e3e1001u, 0x1e212800u,
      0x52a85909u, 0x1e270121u, 0x1e210800u, 0xbd400681u, 0x1e212000u,
      0x540000a5u,
      // Select a single entry or initialize the running sum.
      0xaa1403e9u, 0x14000013u, 0x8b28ce89u, 0x14000011u, 0xd280000au,
      0x1e2703e2u, 0x1e222821u, 0xd100050bu, 0xaa1403e9u, 0xeb0a017fu,
      0x54000120u,
      // Accumulate S1 += S2. Advance a pair of 32-bit values.
      0xbd400d22u, 0x1e222821u, 0x91002129u, 0x9100054au, 0x1e212000u,
      0x54ffff25u, 0xeb08015fu, 0x54000043u, 0x8b080e89u,
      // Load the selected S0. Return on a match with a populated field.
      0xbd400120u, 0x1e202100u, 0x54000061u, 0xf94bd668u, 0xb50000e8u,
      // Otherwise dispatch through a second member.
      0xf94bd268u, 0xf9402100u, 0xbd577a60u, 0xf9400008u, 0xf9404108u,
      0xd63f0100u,
      // Restore D8, the preserved GPs and SP.
      0xa9487bfdu, 0xa9474ff4u, 0xa94657f6u, 0xa9455ff8u, 0xa94467fau,
      0xa9436ffcu, 0x6d4223e9u, 0x910243ffu, 0xd65f03c0u,
  };
  auto run = [&](bool expect_ok) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_scalar_selection";
    in.name_len = sizeof("joined_scalar_selection") - 1u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (!expect_ok) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !res.validate.ok);
      return;
    }
    CHECK(status == HEX_OK && res.validate.ok);
    const std::string c(res.text ? res.text : "", res.text_len);
    const auto sample = c.find("hex_resume_2:");
    CHECK(sample != std::string::npos);
    auto mirrors = [&](const char* clear, const char* copy, unsigned n) {
      size_t pos = sample;
      for (unsigned i = 0u; i < n; ++i) {
        pos = c.find(clear, pos);
        CHECK(pos != std::string::npos);
        pos = c.find(copy, pos);
        CHECK(pos != std::string::npos);
        pos = c.find(", 4);", pos);
        CHECK(pos != std::string::npos);
      }
    };
    mirrors("hex_bank[23] = 0;", "__builtin_memcpy(&hex_bank[22], &v", 4u);
    mirrors("hex_bank[25] = 0;", "__builtin_memcpy(&hex_bank[24], &v", 5u);
    mirrors("hex_bank[27] = 0;", "__builtin_memcpy(&hex_bank[26], &v", 2u);
  };
  run(true);
  auto reject = [&](uint32_t at, uint32_t word) {
    const uint32_t saved = words[at];
    words[at] = word;
    run(false);
    words[at] = saved;
  };
  reject(19u, 0xd503201fu);  // Missing S8 initializer.
  reject(56u, 0x1e202108u);  // Compare with zero.
  reject(26u, 0x1e2702e0u);  // Uninitialized W23 as S0.
  reject(24u, 0xd3497c29u);  // X1 clobbered by BL.
  reject(28u, 0x1e222800u);  // S2 input before initialization.
  reject(31u, 0x1e210801u);  // Multiply changes S1.
  reject(32u, 0xbd400721u);  // Uninitialized X25 base.
  reject(37u, 0x8b28ce80u);  // Scaled address overwrites X0.
  reject(40u, 0x1e2703e3u);  // Zero S3 instead of S2.
  reject(46u, 0xbd400d23u);  // Load S3 instead of S2.
  reject(47u, 0x1e222800u);  // Update S0 instead of the accumulator.
  reject(55u, 0xbd400320u);  // Uninitialized X25 selected value.
  reject(55u, 0xfd400120u);  // D0 overwrite.
  reject(26u, 0x1e270100u);  // Move W8 rather than call-derived bits.
}

// independent-verify FINDINGS S1 (REG-IV-S1-VEC128-RETURN): Q0 results were
// published as `void f(uint64_t a1) { return; }` with no loss flag.
static void test_vec128_return_inference() {
  auto run = [](const uint32_t* words, uint32_t count, IrV2OutputIntent intent, IrV2Result* res) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = "vec_ret";
    in.name_len = 7u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, res);
  };
  const IrV2OutputIntent intents[] = {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile};
  for (const IrV2OutputIntent intent : intents) {
    {
      // add v0.4s, v1.4s, v0.4s; ret. (v0=0, v1=1) must return 1.
      const uint32_t words[] = {0x4ea08420u, enc_ret()};
      IrV2Result res{};
      CHECK(run(words, 2u, intent, &res) == HEX_OK);
      CHECK(res.loss_flags == 0u);
      CHECK(str_contains(res.text, res.text_len, "hex_vec128_t vec_ret(hex_vec128_t"));
      CHECK(str_contains(res.text, res.text_len, "__hex_a64_neon_bin(0, 32, 128,"));
      CHECK(!str_contains(res.text, res.text_len, "return;"));
    }
    {
      // ldr q0,[x1]; str q0,[x0]; ret: Q0 is copy residue, the result stays void.
      const uint32_t words[] = {0x3dc00020u, 0x3d800000u, enc_ret()};
      IrV2Result res{};
      CHECK(run(words, 3u, intent, &res) == HEX_OK);
      CHECK(str_contains(res.text, res.text_len, "void vec_ret("));
    }
  }
  {
    // REG-VEC128-SIBLING-PHI: ldp q0,q1,[x0]; cbz w2,+8; ldr q1,[x3];
    // str q1,[x1]; ret. Q1 is stored through a PHI, so Q0 is copy residue.
    const uint32_t words[] = {0xad400400u, 0x34000042u, 0x3dc00061u, 0x3d800021u, enc_ret()};
    IrV2Result res{};
    CHECK(run(words, 5u, IrV2OutputIntent::Display, &res) == HEX_OK);
    CHECK(str_contains(res.text, res.text_len, "void vec_ret("));
  }
  {
    // cbz w0,+12; add v0.4s,v1.4s,v0.4s; ret; mul v0.4s,v1.4s,v0.4s; ret.
    const uint32_t words[] = {0x34000060u, 0x4ea08420u, enc_ret(), 0x4ea09c20u, enc_ret()};
    IrV2Result res{};
    CHECK(run(words, 5u, IrV2OutputIntent::Recompile, &res) == HEX_OK);
    CHECK(str_contains(res.text, res.text_len, "hex_vec128_t vec_ret("));
    CHECK(!str_contains(res.text, res.text_len, "return;"));
  }
  {
    // uint32x4x2_t {a+b, a-b}: one root cannot return Q0 and Q1, so
    // Recompile must reject and Display must report the loss.
    const uint32_t words[] = {0x4ea08422u, 0x6ea18401u, 0x4ea21c40u, enc_ret()};
    IrV2Result res{};
    CHECK(run(words, 4u, IrV2OutputIntent::Recompile, &res) == HEX_ERR_UNSUPPORTED);
    IrV2Result shown{};
    CHECK(run(words, 4u, IrV2OutputIntent::Display, &shown) != HEX_OK || shown.loss_flags != 0u);
  }
  // Q0 at RET that is not the result. Each was once returned or rejected.
  const std::vector<std::vector<uint32_t>> residue = {
        // gcc -O3 iota loop (pointer in X3): only the loop PHI of V0 is stored.
        {0x4f000482u, 0x90000001u, 0x3dc00020u, 0x91400461u, 0xd503201fu, 0x4ea01c01u, 0x4ea28400u, 0x3c810461u, 0xeb03003fu, 0x54ffff81u, 0xd65f03c0u},
        // The minimal form of it.
        {0x4f000481u, 0x4f0004e0u, 0xd2800002u, 0x3ca26800u, 0x4ea18400u, 0x91004042u, 0xf104005fu, 0x54ffff81u, 0xd65f03c0u},
        // Copy loop that preloads the next Q0.
        {0x3dc00020u, 0xd2800002u, 0x3ca26800u, 0x91004042u, 0x3ce26820u, 0xf104005fu, 0x54ffff81u, 0xd65f03c0u},
        // Store loop behind a zero-trip guard.
        {0xb4000101u, 0x4f000481u, 0x4f0004e0u, 0x3ca26800u, 0x4ea18400u, 0x91004042u, 0xeb01005fu, 0x54ffff81u, 0xd65f03c0u},
        // ld2 {v0,v1}; str q1: V0 is filled beside a used V1.
        {0x4c408800u, 0x3d800021u, 0xd65f03c0u},
        // ld1 {v0,v1}; str q1.
        {0x4c40a000u, 0x3d800021u, 0xd65f03c0u},
        // ld3; str q1.
        {0x4c404000u, 0x3d800021u, 0xd65f03c0u},
        // ld3; str q2.
        {0x4c404000u, 0x3d800022u, 0xd65f03c0u},
        // ld4; str q3.
        {0x4c400000u, 0x3d800023u, 0xd65f03c0u},
        // ld2 [x2] with post-index; str q1.
        {0x4cdf8840u, 0x3d800021u, 0xd65f03c0u},
        // ldp q0,q1; str q1.
        {0xad400400u, 0x3d800021u, 0xd65f03c0u},
        // Guarded ld2; str q1.
        {0xb4000060u, 0x4c408800u, 0x3d800021u, 0xd65f03c0u},
        // A tail branch returns an unknown result on the other path.
        {0x34000060u, 0x4ea18400u, 0xd65f03c0u, 0x14100000u},
        // The same through BR.
        {0x34000060u, 0x4ea18400u, 0xd65f03c0u, 0xd61f0020u},
        // movi v0.2s,#0 defines a 64-bit value on one path.
        {0x34000060u, 0x0f000400u, 0x14000002u, 0x4ea18400u, 0xd65f03c0u},
  };
  for (const auto& words : residue) {
    IrV2Result res{};
    CHECK(run(words.data(), static_cast<uint32_t>(words.size()), IrV2OutputIntent::Recompile, &res) == HEX_OK);
    CHECK(str_contains(res.text, res.text_len, "void vec_ret("));
  }
  // Scratch in Q1 (consumed) or Q2 (not contiguous) does not make an HVA.
  const std::vector<std::vector<uint32_t>> plain = {
        {0x4ea18400u, 0xd65f03c0u},
        {0x4c408801u, 0x4ea18400u, 0xd65f03c0u},
        {0x3dc00001u, 0x4ea11c22u, 0x4ea18400u, 0xd65f03c0u},
        {0x3dc00000u, 0xd65f03c0u},
  };
  for (const auto& words : plain) {
    IrV2Result res{};
    CHECK(run(words.data(), static_cast<uint32_t>(words.size()), IrV2OutputIntent::Recompile, &res) == HEX_OK);
    CHECK(str_contains(res.text, res.text_len, "hex_vec128_t vec_ret("));
  }
  {
    // ld2 {v0.4s,v1.4s},[x0]; ret returns both registers.
    const uint32_t words[] = {0x4c408800u, enc_ret()};
    IrV2Result res{};
    CHECK(run(words, 2u, IrV2OutputIntent::Recompile, &res) == HEX_ERR_UNSUPPORTED);
  }
  {
    // {a+b, 0}: add v0.4s,v1.4s,v0.4s; movi v1.2d,#0; ret. Q1 is a result.
    const uint32_t words[] = {0x4ea08420u, 0x6f00e401u, enc_ret()};
    IrV2Result res{};
    CHECK(run(words, 3u, IrV2OutputIntent::Recompile, &res) == HEX_ERR_UNSUPPORTED);
  }
  {
    // cbz w0,+12; add v0.4s,v1.4s,v0.4s; ret; ret: the second RET returns the entry Q0.
    const uint32_t words[] = {0x34000060u, 0x4ea08420u, enc_ret(), enc_ret()};
    IrV2Result res{};
    CHECK(run(words, 4u, IrV2OutputIntent::Recompile, &res) == HEX_OK);
    CHECK(str_contains(res.text, res.text_len, "hex_vec128_t vec_ret("));
    CHECK(!str_contains(res.text, res.text_len, "return;"));
  }
  // A declared result: only the vector type we print is evidence for Q0.
  auto declared = [](const char* type, std::string* text) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    if (uctx->set_func("f", 1u, type, static_cast<uint32_t>(std::strlen(type))) != HEX_OK) return HEX_ERR_INVALID_ARG;
    const uint32_t words[] = {0x4ea18400u, enc_ret()};  // add v0.4s,v0.4s,v1.4s; ret
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 2u;
    in.base_addr = kBase;
    in.user_ctx = uctx.get();
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &res);
    if (st == HEX_OK) text->assign(res.text, res.text_len);
    return st;
  };
  std::string text;
  CHECK(declared("hex_vec128_t", &text) == HEX_OK && text.find("__hex_a64_neon_bin(") != std::string::npos);
  CHECK(declared("MyVec", &text) == HEX_OK);  // unresolved spelling: as before the inference
  CHECK(declared("long double", &text) == HEX_ERR_UNSUPPORTED);
}

// independent-verify FINDINGS S3 (REG-IV-S3-X0-WRITEBACK-RETURN),
// f_memory_alias_5 at -O1. Base writeback is a write of X0, but the return
// inference ignored it and published `void` with loss_flags == 0:
//   f(p, 0, 1) must leave X0 == p + 1; the output left it at p.
static void test_x0_writeback_return_inference() {
  auto run = [](const uint32_t* words, uint32_t count, IrV2OutputIntent intent, const char* ret,
                IrV2Result* res) {
    hex::Arena out, scratch;
    out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
    scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
    auto uctx = std::make_unique<hex::decompiler::UserDecompileContext>();
    if (ret && uctx->set_func("cur", 3u, ret, static_cast<uint32_t>(std::strlen(ret))) != HEX_OK)
      return HEX_ERR_INTERNAL;
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = "cur";
    in.name_len = 3u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    if (ret) in.user_ctx = uctx.get();
    return decompile_arm64_ir_v2(out, scratch, in, res);
  };
  const IrV2OutputIntent intents[] = {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile};
  // clang emits these exact words both for f_memory_alias_5 and for the same
  // source without `return p`, so neither `void` nor a pointer is proven.
  const uint32_t loop[] = {
      0x72000848u,  // ands w8, w2, #7
      0x540000c0u,  // b.eq end
      0x11000429u,  // add w9, w1, #1
      0x71000508u,  // subs w8, w8, #1
      0x38001401u,  // strb w1, [x0], #1
      0x2a0903e1u,  // mov w1, w9
      0x54ffff81u,  // b.ne loop
      enc_ret(),
  };
  // void copy(u32 *d, const u32 *s, u32 n) and its `return d` twin.
  const uint32_t copy[] = {
      0x340000a2u,  // cbz w2, end
      0xb8404428u,  // ldr w8, [x1], #4
      0x71000442u,  // subs w2, w2, #1
      0xb8004408u,  // str w8, [x0], #4
      0x54ffffa1u,  // b.ne loop
      enc_ret(),
  };
  const struct { const uint32_t* words; uint32_t count; } ambiguous[] = {{loop, 8u}, {copy, 6u}};
  for (const auto& a : ambiguous) {
    IrV2Result shown{};
    CHECK(run(a.words, a.count, IrV2OutputIntent::Display, nullptr, &shown) == HEX_OK);
    CHECK((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(shown.text, shown.text_len, "unresolved"));
    CHECK(!str_contains(shown.text, shown.text_len, "return;"));
    IrV2Result res{};
    CHECK(run(a.words, a.count, IrV2OutputIntent::Recompile, nullptr, &res) == HEX_ERR_UNSUPPORTED);
    // A declaration settles it either way.
    for (const IrV2OutputIntent intent : intents) {
      IrV2Result ptr{};
      CHECK(run(a.words, a.count, intent, "uint8_t *", &ptr) == HEX_OK);
      CHECK(ptr.loss_flags == 0u);
      CHECK(!str_contains(ptr.text, ptr.text_len, "return;"));
      CHECK(str_contains(ptr.text, ptr.text_len, "return "));
      IrV2Result none{};
      CHECK(run(a.words, a.count, intent, "void", &none) == HEX_OK);
      CHECK(none.loss_flags == 0u);
      CHECK(str_contains(none.text, none.text_len, "void cur("));
      CHECK(!str_contains(none.text, none.text_len, "return "));
    }
  }
  // Nothing reads the updated X0 except the caller: it is the result.
  const uint32_t post[] = {0xb8004401u, enc_ret()};                // str w1,[x0],#4
  const uint32_t pre[] = {0xb8004c01u, enc_ret()};                 // str w1,[x0,#4]!
  const uint32_t guarded[] = {0x34000041u, 0xb8004401u, enc_ret()};  // cbz w1,end; str; end: ret
  const struct { const uint32_t* words; uint32_t count; } results[] = {
      {post, 2u}, {pre, 2u}, {guarded, 3u}};
  for (const auto& r : results) {
    for (const IrV2OutputIntent intent : intents) {
      IrV2Result res{};
      CHECK(run(r.words, r.count, intent, nullptr, &res) == HEX_OK);
      CHECK(res.loss_flags == 0u);
      CHECK(str_contains(res.text, res.text_len, "* cur("));
      CHECK(!str_contains(res.text, res.text_len, "return;"));
    }
  }
  // Negative controls: X0 unchanged, writeback of another base, and a float
  // reduction whose cursor X0 competes with nothing (S0 is the result).
  const uint32_t plain[] = {0xb9000001u, enc_ret()};      // str w1,[x0]
  const uint32_t other[] = {0xb8004420u, enc_ret()};      // str w0,[x1],#4
  const uint32_t sum[] = {
      0x2f00e400u,  // movi d0, #0
      0xbc404401u,  // ldr s1, [x0], #4
      0x71000421u,  // subs w1, w1, #1
      0x1e212800u,  // fadd s0, s0, s1
      0x54ffffa1u,  // b.ne loop
      enc_ret(),
  };
  const struct { const uint32_t* words; uint32_t count; const char* sig; } kept[] = {
      {plain, 2u, "void cur("}, {other, 2u, "void cur("}, {sum, 6u, "float cur("}};
  for (const auto& k : kept) {
    for (const IrV2OutputIntent intent : intents) {
      IrV2Result res{};
      CHECK(run(k.words, k.count, intent, nullptr, &res) == HEX_OK);
      CHECK(res.loss_flags == 0u);
      CHECK(str_contains(res.text, res.text_len, k.sig));
    }
  }
}

// independent-verify FINDINGS S2 (REG-IV-S2-PHI-WIDTH), f_loop_phi_2 at -O1:
//   for (i = 0; i < (n & 31); ++i) { t = x; x = y; y = z; z = t; }
//   return x * 3 + y * 5 + z;
// The W counter arm narrowed a1/a2 and every PHI to uint32_t. Expected
// f(0x100000000, 0, 1) == 0x100000000; the old output returned 0.
static void test_rotating_phi_keeps_64_bit_params() {
  const uint32_t words[] = {
      0x12001048u,  // and w8, w2, #0x1f
      0x2a0203ebu,  // mov w11, w2
      0x11000508u,  // add w8, w8, #1
      0xaa0003eau,  // mov x10, x0
      0xaa0b03e9u,  // mov x9, x11
      0x71000508u,  // subs w8, w8, #1
      0xaa0103e0u,  // mov x0, x1
      0xaa0b03e1u,  // mov x1, x11
      0xaa0a03ebu,  // mov x11, x10
      0x54ffff41u,  // b.ne -24
      0x8b000808u,  // add x8, x0, x0, lsl #2
      0x8b0a054au,  // add x10, x10, x10, lsl #1
      0x8b080128u,  // add x8, x9, x8
      0x8b0a0100u,  // add x0, x8, x10
      enc_ret(),
  };
  hex::Arena out, scratch;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.name = "rotate";
  in.name_len = 6u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &res) == HEX_OK);
  CHECK(!str_contains(res.text, res.text_len, "int32_t a1"));
  CHECK(!str_contains(res.text, res.text_len, "int32_t a2"));
  CHECK(str_contains(res.text, res.text_len, "uint32_t a3") ||
        str_contains(res.text, res.text_len, "int32_t a3"));
}

// REG-SUB-NAME-CASE: the unnamed function 0x101AA6418 printed itself as
// `sub_101aa6418` while its callers print `sub_101AA6418`.
static void test_default_name_is_upper_case() {
  const uint32_t words[] = {0x52800020u, 0xd65f03c0u};  // mov w0, #1; ret
  hex::Arena out;
  out.init_fixed(g_out_buf1, sizeof(g_out_buf1));
  const char* text = nullptr;
  uint32_t text_len = 0u, linemap_count = 0u;
  const HexLineMapEntry* linemap = nullptr;
  CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline(
            words, 2u, 0x101aa6418ULL, nullptr, 0u, 0u, out, &text, &text_len,
            &linemap, &linemap_count) == HEX_OK);
  CHECK(str_contains(text, text_len, "sub_101AA6418("));
}

static void test_scalar_fp_mem_getter_proven_leaf() {
  constexpr uint64_t kCallee = 0x10090de18ULL;
  constexpr uint64_t kCaller = 0x10090de00ULL;
  // Positive 1: ldr s0, [x0, #4]; ret -> float(uint64_t), proven_leaf
  const uint32_t ldr_s0[] = {0xbd400400u, 0xd65f03c0u};
  // Positive 2: ldr d0, [x0, #8]; ret -> double(uint64_t), proven_leaf
  const uint32_t ldr_d0[] = {0xfd400400u, 0xd65f03c0u};
  // Negative controls: 128-bit load, post-index, writes S1, reads X1
  const uint32_t ldr_q0[] = {0x3dc00000u, 0xd65f03c0u};
  const uint32_t ldr_s0_post[] = {0xbc404400u, 0xd65f03c0u};
  const uint32_t ldr_s1[] = {0xbd400401u, 0xd65f03c0u};
  const uint32_t ldr_s0_x1[] = {0xbd400420u, 0xd65f03c0u};

  hex::Arena scratch, emit;
  scratch.init_fixed(g_scratch_buf1, sizeof(g_scratch_buf1));
  emit.init_fixed(g_out_buf1, sizeof(g_out_buf1));

  hex::decompiler::UserDecompileContext uctx{};
  uctx.reset();
  CHECK(hex::decompiler::passes::infer_arm64_leaf_proto(scratch, uctx, kCallee, ldr_s0, 2u) == HEX_OK);
  const auto* entry = uctx.lookup_call_proto(kCallee);
  CHECK(entry != nullptr);
  CHECK(entry->proven_leaf);
  CHECK(entry->arg_count == 1u);
  CHECK(entry->arg_kinds[0] == hex_known_sigs::PK_UINT64);
  CHECK(entry->ret_kind == hex_known_sigs::RET_FLOAT);

  // Caller calling kCallee with BL must have no UNKNOWN_CALL_ARGS loss.
  // stp x29, x30, [sp, #-16]!; bl kCallee; ldp x29, x30, [sp], #16; ret
  const uint32_t caller[] = {0xa9bf7bfdu, enc_bl(5), 0xa8c17bfdu, 0xd65f03c0u};
  hex::decompiler::DecompSession session{};
  session.emit = &emit;
  session.scratch = &scratch;
  session.uctx = &uctx;
  session.emit_flags = HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;
  CHECK(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
            session, caller, 4u, kCaller, "fp_getter_caller", 16u) == HEX_OK);
  CHECK((session.result.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) == 0u);
  CHECK(str_contains(session.result.text, session.result.text_len, "return "));

  uctx.reset();
  scratch.reset();
  CHECK(hex::decompiler::passes::infer_arm64_leaf_proto(scratch, uctx, kCallee, ldr_d0, 2u) == HEX_OK);
  entry = uctx.lookup_call_proto(kCallee);
  CHECK(entry != nullptr && entry->proven_leaf && entry->arg_count == 1u);
  CHECK(entry->arg_kinds[0] == hex_known_sigs::PK_UINT64);
  CHECK(entry->ret_kind == hex_known_sigs::RET_DOUBLE);

  for (const uint32_t* neg : {ldr_q0, ldr_s0_post, ldr_s1, ldr_s0_x1}) {
    uctx.reset();
    scratch.reset();
    CHECK(hex::decompiler::passes::infer_arm64_leaf_proto(scratch, uctx, kCallee, neg, 2u) == HEX_ERR_UNSUPPORTED);
    CHECK(uctx.lookup_call_proto(kCallee) == nullptr);
  }
}

static void test_verified_sret_x8_library_imports() {
  using namespace hex::decompiler::passes;
  using namespace hex::decomp::ir;
  using namespace hex::abi;

  struct Case {
    const char* sym;
    uint32_t expected_gp_args;
    uint32_t expected_gp_mask;
  };
  const Case cases[] = {
      {"__ZNSt3__19to_stringEi", 1u, (1u << 0) | (1u << 8)},
      {"__ZNSt3__1plIcNS_11char_traitsIcEENS_9allocatorIcEEEENS_12basic_stringIT_T0_T1_EEPKS6_RKS9_",
       2u, (1u << 0) | (1u << 1) | (1u << 8)},
      {"__ZNSt3__19to_stringEj", 1u, (1u << 0) | (1u << 8)},
      {"__ZNSt3__19to_stringEl", 1u, (1u << 0) | (1u << 8)},
      {"_$s8Dispatch0A3QoSV11unspecifiedACvgZ", 0u, (1u << 8)},
  };

  for (const auto& c : cases) {
    CallPrototype proto{};
    TypeDesc args[8]{};
    // Without verified_import proof, must fail closed.
    CHECK(!resolve_known_library_call_proto(c.sym, &proto, args, 8u, false));

    // With verified_import proof, must resolve as sret_x8 library_proto.
    proto = CallPrototype{};
    CHECK(resolve_known_library_call_proto(c.sym, &proto, args, 8u, true));
    CHECK(proto.library_proto);
    CHECK(proto.arg_count == c.expected_gp_args);
    CHECK(proto.has_return);
    CHECK(proto.ret.indirect_result);

    IrCallSiteMaterialization mat{};
    materialize_call_abi(Arm64AbiVariant::DARWIN_ARM64, 0x2000u, proto, mat);
    CHECK(mat.uses_x8_sret);
    CHECK(mat.ret.kind == CallReturnKind::SRET_X8);
    CHECK(mat.ret.sret_reg == 8u);
    CHECK(!mat.partial);
    CHECK(mat.gp_arg_mask == c.expected_gp_mask);
  }
}

int main() {
  test_scalar_fp_mem_getter_proven_leaf();
  test_default_name_is_upper_case();
  test_vec128_return_inference();
  test_x0_writeback_return_inference();
  test_rotating_phi_keeps_64_bit_params();
  test_joined_scalar_selection();
  test_joined_cursor_store();
  test_joined_copy_loops();
  test_joined_nullable_stack_copy();
  test_joined_double_copy();
  test_guarded_gp_tags();
  test_joined_scratch_comparisons();
  test_joined_nullable_global();
  test_joined_indexed_null();
  test_joined_checked_x1_pair();
  test_joined_stack_s_pair();
  test_preserved_error_carrier();
  test_forwarded_receiver_result();
  test_resume_saved_triples();
  test_shared_byte_cursor();
  test_receiver_record_tail();
  test_nullable_receiver_dispatch();
  test_joined_call_results_q_copy();
  test_guarded_fcvt_result();
  test_scaled_call_result();
  test_guarded_saved_pair();
  test_saved_double_results();
  test_joined_scalar_bank();
  test_resume_saved_triple();
  test_resume_x8_phi_copies();
  test_joined_call_results_direct_guarded_field();
  test_joined_w0_literal();
  test_backend_oom_never_misclassified_as_structure();
  test_local_movz_branch_prunes_opaque_return_arm();
  test_declared_fp_return_spellings();
  test_zero_register_branch_prunes_opaque_return_arm();
  test_explicit_void_shared_return_discards_bank_residue();
  test_verified_void_proto_phi_and_fp_interaction();
  test_explicit_ret_bank_fp_and_mismatch_guards();
  test_return_bank_independent_of_epilogue_layout();
  test_swift_fp_return_with_unchanged_x0_is_consistent();
  test_swift_passthrough_arg_with_other_bank_result();
  test_forwarded_v0_with_hi_piece_returns_this();
  test_repeated_direct_call_return_bank();
  test_selector_dispatch_does_not_share_return_bank();
  test_direct_gp_use_resolves_opaque_join();
  test_t1_resolves_gp_join_with_compare_only_d0();
  test_result_only_fp_def_competes_with_x0();
  test_consumed_x0_does_not_hide_fp_result();
  test_moved_argument_is_not_hidden_by_fp_leftover();
  test_void_call_x0_join_is_unwritten();
  test_gp_tailcall_exit_blocks_fp_return();
  test_joined_fp_forward_and_int_call_cvt();
  test_loop_carried_fp_is_not_hfa_piece();
  test_branch_to_entry_is_refused();
  test_undeclared_return_is_not_void();
  test_joined_forwarded_fp_survives_store();
  test_split_forwarded_fp_return_widths();
  test_phi_read_skipped_by_correlated_branch_is_not_direct();
  test_spill_walk_scratch();
  test_nullable_allocator_returns();
  test_saved_allocator_exit();
  test_pointer_flow();
  test_fresh_return_call_pc();
  test_known_c_library_declarations();
  test_memory_phi_does_not_merge_call_results();
  test_address_inputs();
  test_bare_symbol_spelling_does_not_fabricate_prototype();
  test_ret_abi_ambiguous_rejects_even_with_user_ret_hint();
  test_known_ptr_callee_followed_by_double_load_returns_double();
  test_return_only_fp_prototype();
  test_known_fp_callee_result_at_opaque_or_proven_call();
  test_known_fp_callee_return_forwarded_from_d0();
  test_scalar_fp_callee_join_preserves_return_bits();
  test_explicit_fp_return_view_requires_matching_width();
  test_svc_without_syscall_contract_is_rejected();
  test_phi_with_narrow_counter_keeps_pointer_param_wide();
  test_void_callee_residue_is_not_a_return_value();
  test_outgoing_stack_at_equal_or_distinct_sp_join();
  test_post_callargs_dce_dead_vs_live_x8_loop();
  test_recursive_call_uses_enclosing_arity();
  test_leaf_return_lanes();
  test_integer_formal_raw_view();
  test_return_42();
  test_gpr2_return_pieces_use_one_proven_call();
  test_wide_wrapper_return_requires_both_ret_pieces();
  test_tail_call_return_contract();
  test_mixed_tail_returns();
  test_verified_macho_imports();
  test_verified_swift_executor();
  test_swift_self_import();
  test_verified_swift_dictionary_bridge();
  test_verified_swift_compare();
  test_verified_macho_frame_pointer();
  test_verified_void_exits();
  test_verified_void_sibling();
  test_import_tail_returns();
  test_explicit_direct_tail_return_only();
  test_verified_bl_returns();
  test_indirect_branch_uses_select_register_width();
  test_indirect_branch_to_local_page_address();
  test_indirect_branch_self_loop();
  test_jump_table_and_unresolvable_local_branch();
  test_no_proto_clobber_g14();
  test_double_proto_call_arg();
  test_budget_and_empty_inputs();
  test_oom_1k_out_arena();
  test_determinism();
  test_known_noreturn_bl_cfg_termination();
  test_declared_return_multiword_int_func_vec_and_cgfloat();
  test_call_q_phi();
  test_display_local_hfa_candidates();
  test_display_local_fp_with_other_call_exit();
  test_display_shared_scalar_graph();
  test_display_local_fneg_with_other_call_exit();
  test_deferred_fp_width_local_hfa_regression();
  test_term_none_noreturn_vs_fallthrough_trap();
  test_objc_stack_unknown_bypasses_sugar_and_records_loss();
  test_mem_store_fp_width_bridge_single_eval();
  test_trailing_gp_hole_before_fp_arg_does_not_shift_fp_bank();
  test_fp_return_from_ret_only_fcvt_and_consumed_gp_residue();
  test_ret_only_fcvt_marks_ambiguous_display();
  test_shared_ret_fcvt_views();
  test_recompile_keeps_roundtrip_hfa_ambiguity();
  test_work_budget_stages_and_equivalence();
  test_consumed_q_copy_not_computed_v0();
  test_call_selects_fp_table_in_sibling_or_mul();
  test_ret_only_fmov_unprototyped_call_fp_return();
  test_multistage_phi_fp_selection_chain();
  test_sret_t2_consumed_gp_phi_vs_unused_gp_ret();
  test_fp_arg_phi_exact_walk_over_64_arms();
  test_call_extern_set_exceeds_256_distinct_callees();
  test_display_unresolved_keep_lo64_vec128_snapshot();
  test_display_ambiguous_return_non_ret_block_v1_snapshot();
  test_display_str_q_scalar_fp_zero_ext_phi();
  test_display_jump_table_phi_static_base();
  test_display_widen_mixed_width_vec_phi();
  test_joined_single_bl_source_h2();
  test_joined_tail_stack_canary_h3();
  test_joined_call_results_r13_w4_r1abc();
  test_joined_call_results_r14_h3_h1a();
  test_joined_call_results_r14_h2a();
  test_joined_call_results_r15_b_m1();
  test_joined_call_results_r15_l_keep_x0();
  test_joined_call_results_r16_a_entry_passthrough();
  test_joined_call_results_r16_l_proven_base();
  test_joined_call_results_r16_r_early_ret();
  test_joined_call_results_r16_h_alu_ccmp();
  test_joined_call_results_r17_l_param_base_entry();
  test_joined_call_results_r17_m();
  test_joined_call_results_r17_h_alu_div();
  test_verified_sret_x8_library_imports();
  std::printf("test_ir_decompile_native: %u checks passed\n", g_checks);
  return 0;
}
