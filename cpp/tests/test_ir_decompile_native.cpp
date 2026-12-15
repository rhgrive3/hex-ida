#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <memory>

#include "abi/arm64_abi_classifier.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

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
  };
  const Case cases[] = {
      {plain, 1u, &i64, "int64_t wrapper(", "return target();", false},
      {framed, 4u, &i64, "int64_t wrapper(", "return target();", false},
      {plain, 1u, &f64, "double wrapper(", "return target();", false},
      {plain, 1u, &f64, "double_t wrapper(", "return target();", false, false, "double_t"},
      {plain, 1u, &no_value, "void wrapper(", "target();", false},
      {plain, 1u, nullptr, "void wrapper(", "target(", true},
      {plain, 1u, &i64, "void wrapper(", "target(", true, true},
      {plain, 1u, &i64, "void wrapper(", "return;", false, false, "void"},
      {plain, 1u, &i64, "void wrapper(", "return;", false, false, "void "},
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
    if (test.inferred || test.caller_ret) {
      static hex::decompiler::UserDecompileContext user_ctx{};
      user_ctx.reset();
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
    CHECK(str_contains(res.text, res.text_len, test.signature));
    CHECK(str_contains(res.text, res.text_len, test.sequence));
    CHECK(((res.loss_flags & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL) != 0u) == test.unknown);
    if ((test.callee_type == &no_value && !test.caller_ret) ||
        (test.caller_ret && std::strncmp(test.caller_ret, "void", 4u) == 0)) {
      CHECK(str_contains(res.text, res.text_len, "return;"));
      CHECK(!str_contains(res.text, res.text_len, "return target();"));
    }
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

  // 8193 words -> HEX_ERR_RESOURCE_LIMIT + IRV2_BUDGET.
  {
    static uint32_t big_prog[8193u];
    for (uint32_t i = 0u; i < 8192u; ++i) big_prog[i] = 0xD503201Fu;  // nop
    big_prog[8192u] = enc_ret();

    IrV2Inputs in{};
    in.words = big_prog;
    in.word_count = 8193u;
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
      0x3860692Bu,  // 4: ldrb w11, [x9, x0]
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
      0x3860692Bu,  // 5: ldrb w11, [x9, x0]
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
    CHECK(str_contains(res.text, res.text_len, "= target("));
    CHECK(str_contains(res.text, res.text_len, "return "));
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
    CHECK(str_contains(res.text, res.text_len, "= sub_100044("));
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
                    Case{quad, 3u, "__possible_hfa(v2, v3, v6, v7)", "hex_ret_f64x4_t"},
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

int main() {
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
  test_void_call_x0_join_is_unwritten();
  test_gp_tailcall_exit_blocks_fp_return();
  test_joined_fp_forward_and_int_call_cvt();
  test_loop_carried_fp_is_not_hfa_piece();
  test_branch_to_entry_is_refused();
  test_undeclared_return_is_not_void();
  test_joined_forwarded_fp_survives_store();
  test_split_forwarded_fp_return_widths();
  test_phi_read_skipped_by_correlated_branch_is_not_direct();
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
  test_return_42();
  test_gpr2_return_pieces_use_one_proven_call();
  test_wide_wrapper_return_requires_both_ret_pieces();
  test_tail_call_return_contract();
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
  std::printf("test_ir_decompile_native: %u checks passed\n", g_checks);
  return 0;
}
