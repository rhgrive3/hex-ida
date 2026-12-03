#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../src/engine_runtime.hpp"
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

int main() {
  test_session_direct_ir_pipeline();
  test_session_null_emit_fail_closed();
  test_default_session_exports_and_lifetime_contract();
  test_abi_variant_of_and_real_til_view();
  test_session_uctx_and_budget_forwarding();
  std::puts("test_decomp_session_native: PASS");
  return 0;
}
