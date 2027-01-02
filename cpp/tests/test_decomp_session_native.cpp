#include <cassert>
#include <initializer_list>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../src/engine_runtime.hpp"
#include "../src/decompiler/known_call_sigs_table.hpp"
#include "../src/decompiler/decomp_session.hpp"
#include "../src/decompiler/passes/arm64_ir_pipeline.hpp"

static void test_session_direct_ir_pipeline() {
  alignas(16) static uint8_t emit_buf[1024u * 1024u];
  alignas(16) static uint8_t scratch_buf[1536u * 1024u];

  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(emit_buf, sizeof(emit_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  // cbz x0, +12; mov w0, #1; ret; mov w0, #2; ret (known ir_pipeline vector)
  const uint32_t words[] = {
      0xB4000060u,
      0x52800020u,
      0xD65F03C0u,
      0x52800040u,
      0xD65F03C0u,
  };

  hex::decompiler::DecompSession s1{};
  s1.emit = &emit_arena;
  s1.scratch = &scratch_arena;
  s1.emit_flags = HEX_EMIT_FLAG_NONE;

  const HexStatus st1 = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      s1, words, 5u, 0x1000u, "sess_fn", 7u);
  assert(st1 == HEX_OK);
  assert(s1.result.text != nullptr);
  assert(s1.result.text_len > 0u);
  // Scratch arena must be reclaimed by ArenaScope.
  assert(scratch_arena.used() == 0u);

  // Copy output to verify 2-run byte-exact determinism against legacy adapter.
  char copy1[4096];
  assert(s1.result.text_len < sizeof(copy1));
  std::memcpy(copy1, s1.result.text, s1.result.text_len);
  const uint32_t len1 = s1.result.text_len;

  emit_arena.reset();
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(&scratch_arena);
  const char* legacy_txt = nullptr;
  uint32_t legacy_len = 0u;
  const HexLineMapEntry* legacy_lm = nullptr;
  uint32_t legacy_lm_cnt = 0u;
  const HexStatus st2 = hex::decompiler::passes::try_emit_arm64_ir_pipeline(
      words, 5u, 0x1000u, "sess_fn", 7u, HEX_EMIT_FLAG_NONE,
      emit_arena, &legacy_txt, &legacy_len, &legacy_lm, &legacy_lm_cnt);
  assert(st2 == HEX_OK);
  assert(legacy_len == len1);
  assert(std::memcmp(copy1, legacy_txt, len1) == 0);
  hex::decompiler::passes::set_ir_pipeline_scratch_arena(nullptr);

  // C1-CAND-002: repeated successful calls must retain only emitted results.
  const size_t result_bytes = emit_arena.used();
  emit_arena.reset();
  assert(emit_arena.alloc_bytes(3u));
  const char* first = nullptr;
  for (unsigned i = 0; i < 4; ++i) {
    const size_t before = emit_arena.used();
    s1.scratch = (i & 1u) ? &emit_arena : nullptr;
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        s1, words, 5u, 0x1000u, "sess_fn", 7u) == HEX_OK);
    assert(emit_arena.used() - before <= result_bytes + 15u);
    assert(s1.result.text_len == len1);
    if (!first) first = s1.result.text;
    assert(std::memcmp(copy1, first, len1) == 0);
    assert(std::memcmp(copy1, s1.result.text, len1) == 0);
  }
}

// B5-004: X1 left by g is unknown, but a mapped h reads only X0/X2.
// The evidence is the same with a separate, borrowed or absent scratch arena.
static void test_session_callee_code() {
  alignas(16) static uint8_t emit_buf[4u * 1024u * 1024u], scratch_buf[2u * 1024u * 1024u];
  const uint32_t words[] = {
      0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f3u, 0xf9401000u,
      0x940000fbu, 0xa9420a60u, 0xa9417bfdu, 0xa8c24ff4u, 0x14000107u};
  const uint32_t g[] = {0x91000400u, 0xd65f03c0u};
  const uint32_t h[] = {0x8b020000u, 0xd65f03c0u};
  hex::Arena out, scratch;
  scratch.init_fixed(scratch_buf, sizeof(scratch_buf));
  // The optional proof must not crowd out a two-instruction function.
  // In the leaf case even an unrelated map used to cost 32 KiB.
  auto shared = [&](const uint32_t* code, size_t capacity, unsigned count) {
    hex::decompiler::DecompSession s{};
    out.init_fixed(emit_buf, capacity);
    s.emit = s.scratch = &out;
    s.emit_flags = HEX_EMIT_FLAG_RECOMPILE_C;
    s.callee_code.count = count;
    s.callee_code.regions[0] = {0x1400u, g, 2u};
    const auto st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        s, code, 2u, 0x1000u, "f", 1u);
    assert(st == HEX_OK || (st == HEX_ERR_OOM && !out.used()));
    return st;
  };
  assert(shared(g, 458752u, 0u) == HEX_OK);
  const auto used = out.used();
  assert(shared(g, 458752u, 1u) == HEX_OK && out.used() == used);
  // BL 0x1400; RET. Find the smallest working shared arena for this
  // build. The callee table cannot remain allocated during the retry.
  const uint32_t direct[] = {0x94000100u, 0xd65f03c0u};
  size_t lo = 0, hi = sizeof(emit_buf);
  while (hi - lo > 1u) {
    const auto mid = lo + (hi - lo) / 2u;
    if (shared(direct, mid, 0u) == HEX_OK) hi = mid;
    else lo = mid;
  }
  assert(shared(direct, hi, 0u) == HEX_OK);
  assert(shared(direct, hi, 1u) == HEX_OK);

  for (int i = 0; i < 3; ++i) {
    hex::decompiler::DecompSession s{};
    s.emit = &out;
    s.scratch = i == 0 ? &scratch : i == 1 ? &out : nullptr;
    s.emit_flags = HEX_EMIT_FLAG_RECOMPILE_C;
    s.callee_code.regions[0] = {0x1400u, g, 2u};
    s.callee_code.regions[1] = {0x1440u, h, 2u};
    for (unsigned count = 1u; count <= 2u; ++count) {
      out.init_fixed(emit_buf, sizeof(emit_buf));
      s.callee_code.count = count;
      const auto st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          s, words, 10u, 0x1000u, "f", 1u);
      assert(st == (count == 2u ? HEX_OK : HEX_ERR_UNSUPPORTED));
      assert((s.result.text != nullptr) == (count == 2u));
      assert(!scratch.used());
      if (count == 1u) assert(!out.used());
    }
  }
}

static void test_session_null_emit_fail_closed() {
  const uint32_t words[] = {0xD65F03C0u};
  hex::decompiler::DecompSession s{};
  s.emit = nullptr;
  const HexStatus st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      s, words, 1u, 0x1000u, "f", 1u);
  assert(st == HEX_ERR_INVALID_ARG);
  assert(s.result.text == nullptr);
  assert(s.result.text_len == 0u);
}

static void test_default_session_exports_and_lifetime_contract() {
  assert(hex_engine_init() == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_NONE);

  // Call 1: T0 path (add w0, w0, w1; ret)
  const uint32_t t0_words[] = {0x0B010000u, 0xD65F03C0u};
  assert(hex_engine_decompile_arm64(t0_words, 2u, 0x1000u, "add_fn", 6u, HEX_EMIT_FLAG_NONE) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  const char* p1 = hex_engine_decompile_get_text_ptr();
  const uint32_t l1 = hex_engine_decompile_get_text_len();
  assert(p1 != nullptr && l1 > 0u);

  // Call 2: invalid input resets default session result cleanly.
  assert(hex_engine_decompile_arm64(nullptr, 0u, 0x1000u, "bad", 3u, HEX_EMIT_FLAG_NONE) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_decompile_get_text_ptr() == nullptr);
  assert(hex_engine_decompile_get_text_len() == 0u);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_NONE);

  // Call 3: WorkBudget accounting check
  hex::decompiler::WorkBudget budget{};
  budget.max_steps = 10u;
  assert(budget.consume(6u));
  assert(!budget.exceeded);
  assert(budget.consume(4u));
  assert(!budget.exceeded);
  assert(!budget.consume(1u));
  assert(budget.exceeded);
}

static void test_abi_variant_of_and_real_til_view() {
  using hex::abi::Arm64AbiVariant;
  using hex::decompiler::AbiProfile;
  using hex::decompiler::abi_variant_of;

  assert(abi_variant_of(nullptr) == Arm64AbiVariant::AAPCS64);

  AbiProfile p0{};
  p0.target_kind = 0u;
  assert(abi_variant_of(&p0) == Arm64AbiVariant::AAPCS64);

  AbiProfile p1{};
  p1.target_kind = 1u;
  assert(abi_variant_of(&p1) == Arm64AbiVariant::DARWIN_ARM64);

  AbiProfile p2{};
  p2.target_kind = 2u;
  assert(abi_variant_of(&p2) == Arm64AbiVariant::DARWIN_SWIFT_ARM64);

  AbiProfile p_swift{};
  p_swift.swift_abi = true;
  assert(abi_variant_of(&p_swift) == Arm64AbiVariant::DARWIN_SWIFT_ARM64);

  const hex::til::TilView empty_til = hex::til::TilView::empty();
  hex::decompiler::DecompSession s{};
  s.til = &empty_til;
  s.abi = &p1;
  assert(s.til->is_empty());
  assert(abi_variant_of(s.abi) == Arm64AbiVariant::DARWIN_ARM64);
}

static void test_session_uctx_and_budget_forwarding() {
  alignas(16) static uint8_t emit_buf[1024u * 1024u];
  alignas(16) static uint8_t scratch_buf[1536u * 1024u];

  hex::Arena emit_arena;
  hex::Arena scratch_arena;
  emit_arena.init_fixed(emit_buf, sizeof(emit_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  // add w0, w0, w1; ret
  const uint32_t words[] = {0x0B010000u, 0xD65F03C0u};

  // (a) Explicit session.uctx is forwarded to decompile_arm64_ir_v2 and sets user_ctx_applied.
  hex::decompiler::UserDecompileContext uctx{};
  uctx.reset();
  assert(uctx.set_func("custom_add_v2", 13u, nullptr, 0u) == HEX_OK);

  hex::decompiler::DecompSession s{};
  s.emit = &emit_arena;
  s.scratch = &scratch_arena;
  s.uctx = &uctx;

  const HexStatus st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      s, words, 2u, 0x2000u, "orig_fn", 7u);
  assert(st == HEX_OK);
  assert(s.result.user_ctx_applied == true);
  assert(s.result.last_tier == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  assert(s.result.text != nullptr && std::strstr(s.result.text, "custom_add_v2") != nullptr);
  assert(scratch_arena.used() == 0u);

  // (b) Tight WorkBudget triggers HEX_ERR_RESOURCE_LIMIT through ir_v2.
  emit_arena.reset();
  hex::decompiler::DecompSession s_budget{};
  s_budget.emit = &emit_arena;
  s_budget.scratch = &scratch_arena;
  s_budget.budget.max_steps = 1u;
  const HexStatus st_lim = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      s_budget, words, 2u, 0x2000u, "orig_fn", 7u);
  assert(st_lim == HEX_ERR_RESOURCE_LIMIT);
  assert(s_budget.budget.exceeded == true);
  assert(s_budget.result.text == nullptr);
  assert(scratch_arena.used() == 0u);
}

// #10312: when global and session declarations disagree, only the
// selected context can supply transitive evidence about the wrapper.
static void test_session_wrapper_contract() {
  using namespace hex_known_sigs;
  alignas(16) static uint8_t emit[2u << 20], scratch[4u << 20];
  const uint32_t caller[] = {0xa9bf7bfdu, 0xd2800020u, 0xd2800041u, 0x940000fdu, 0xa8c17bfdu, 0xd65f03c0u};
  const uint32_t wrapper[] = {0xa9bf7bfdu, 0x940000ffu, 0xa8c17bfdu, 0xd65f03c0u};
  hex::decompiler::UserDecompileContext local{};
  auto& global = hex::decompiler::get_user_decompile_context();
  const uint8_t kinds[] = {PK_UINT64, PK_UINT64};
  for (unsigned n : {1u, 2u}) {
    global.reset();
    local.reset();
    assert(global.add_call_proto(0x1800, 3 - n, RET_UINT64, 0, kinds, 3 - n) == HEX_OK);
    assert(local.add_call_proto(0x1800, n, RET_UINT64, 0, kinds, n) == HEX_OK);
    hex::Arena arena, work;
    arena.init_fixed(emit, sizeof(emit));
    work.init_fixed(scratch, sizeof(scratch));
    hex::decompiler::DecompSession s{};
    s.emit = &arena;
    s.scratch = &work;
    s.uctx = &local;
    s.emit_flags = HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;
    s.callee_code.count = 1;
    s.callee_code.regions[0] = {0x1400, wrapper, 4};
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        s, caller, 6, 0x1000, "f", 1) == HEX_OK);
    assert(std::strstr(s.result.text, n == 1 ? "sub_1400(1)" : "sub_1400(1, 2)"));
  }
  global.reset();

  // #10312: to_string(int) forwards X8. Its wrapper must not become a
  // one-GP scalar contract. strlen has no indirect result and can do so.
  auto has_scalar_contract = [&](const char* name, unsigned flags, unsigned ret) {
    local.reset();
    assert(local.add_name(0x1800, name, std::strlen(name)) == HEX_OK);
    const uint8_t kind = std::strcmp(name, "_strlen") == 0 ? PK_PTR : PK_INT;
    const unsigned n = (flags & 2u) ? 0u : 1u;
    assert(local.add_call_proto(0x1800, n, ret, flags, n ? &kind : nullptr, n) == HEX_OK);
    hex::Arena arena, work;
    arena.init_fixed(emit, sizeof(emit));
    work.init_fixed(scratch, sizeof(scratch));
    hex::decompiler::DecompSession s{};
    s.emit = &arena;
    s.scratch = &work;
    s.uctx = &local;
    s.emit_flags = HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;
    s.callee_code.count = 1;
    s.callee_code.regions[0] = {0x1400, wrapper, 4};
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        s, caller, 6, 0x1000, "f", 1) == HEX_OK);
    return std::strstr(s.result.text, "sub_1400(uint64_t)") != nullptr;
  };
  constexpr auto to_string_name = "__ZNSt3__19to_stringEi";
  assert(!has_scalar_contract(to_string_name, 2u | 4u, RET_UINT64));
  assert(has_scalar_contract("_strlen", 2u | 4u, RET_UINT64));
  // #10312: even a fixed prototype for a verified import only lists
  // explicit parameters. Its return kind cannot express the X8 input.
  assert(!has_scalar_contract(to_string_name, 4u, RET_UINT64));
  assert(!has_scalar_contract(to_string_name, 4u, RET_VOID));
  assert(has_scalar_contract("_strlen", 4u, RET_UINT64));
  // A user-provided label alone cannot add a hidden argument.
  assert(has_scalar_contract(to_string_name, 0u, RET_UINT64));
  // A verified transitive stub may be present without a name. The
  // explicit argument survives alongside X8, with no fabricated X0 result.
  local.reset();
  assert(local.add_call_proto(0x1800, 1, RET_UINT64, 0, kinds, 1) == HEX_OK);
  hex::decompiler::ir::Arm64KnownCallee stub{0x1800, 0x101, 0};
  local.extra_known_callees = &stub;
  local.extra_known_callee_count = 1;
  hex::decompiler::ir::Arm64KnownCallee summary{};
  assert(hex::decompiler::passes::summarize_explicit_arm64_callee(local, local.call_protos[0], summary));
  assert(summary.reads == 0x101 && summary.written == 0 && summary.v0_ret_bits == 0);
  stub.target += 4;
  assert(hex::decompiler::passes::summarize_explicit_arm64_callee(local, local.call_protos[0], summary));
  assert(summary.reads == 1 && summary.written == 1);
  for (const char* name : {"_CGRectIsEmpty", "_CGRectIsNull", "_CGRectEqualToRect"}) {
    hex::abi::CallPrototype proto{};
    hex::abi::TypeDesc args[8]{};
    assert(hex::decompiler::passes::resolve_known_library_call_proto(name, &proto, args, 8, true));
    assert(proto.ret.bits == 8 && proto.ret.is_signed == hex::abi::TriBool::FALSE_VAL);
    assert(std::strcmp(proto.ret.type_name, "bool") == 0);
  }
}

int main() {
  test_session_wrapper_contract();
  test_session_direct_ir_pipeline();
  test_session_callee_code();
  test_session_null_emit_fail_closed();
  test_default_session_exports_and_lifetime_contract();
  test_abi_variant_of_and_real_til_view();
  test_session_uctx_and_budget_forwarding();
  std::puts("test_decomp_session_native: PASS");
  return 0;
}
