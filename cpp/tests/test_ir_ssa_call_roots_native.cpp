// W3a: keep pre-call argument registers live through DCE via SsaBuildOptions::call_arg_roots.

#include <cassert>
#include <cstdint>
#include <cstdio>

#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

static uint32_t g_checks = 0u;
#define CHECK(c)   \
  do {             \
    assert(c);     \
    ++g_checks;    \
  } while (0)

static constexpr uint64_t kBase = 0x100000ULL;

static uint8_t g_buf1[1024u * 1024u];
static uint8_t g_buf2[1024u * 1024u];

static inline uint32_t enc_ret() { return 0xD65F03C0u; }
static inline uint32_t enc_movz(uint32_t rd, uint32_t imm16) {
  return 0xD2800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}
static inline uint32_t enc_add_imm(uint32_t rd, uint32_t rn, uint32_t imm12) {
  return 0x91000000u | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
}
static inline uint32_t enc_bl(int32_t delta_words) {
  return 0x94000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
static inline uint32_t enc_b(int32_t delta_words) {
  return 0x14000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
static inline uint32_t enc_br(uint32_t rn) {
  return 0xD61F0000u | ((rn & 31u) << 5u);
}
static inline uint32_t enc_cmp_w_imm(uint32_t rn, uint32_t imm12) {
  return 0x7100001Fu | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u);
}
static inline uint32_t enc_b_ne(int32_t delta_words) {
  return 0x54000001u | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u);
}
static inline uint32_t enc_blr(uint32_t rn) {
  return 0xD63F0000u | ((rn & 31u) << 5u);
}
// FMOV Dd, #1.0 (imm8 = 0x70 -> 1.0)
static inline uint32_t enc_fmov_d_one(uint32_t d) {
  return 0x1E601000u | (0x70u << 13u) | (d & 31u);
}

static inline uint64_t pc_of(uint32_t word_idx) { return kBase + 4ULL * word_idx; }

static uint32_t def_at(const SsaFunction& fn, uint32_t word_idx) {
  const uint64_t pc = pc_of(word_idx);
  uint32_t found = kNoVal;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].op == OP_PHI) continue;
    if (fn.insts[i].pc == pc) found = i;
  }
  return found;
}

static uint32_t call_at(const SsaFunction& fn, uint32_t word_idx) {
  const uint64_t pc = pc_of(word_idx);
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].pc == pc && (fn.insts[i].op == OP_CALL || fn.insts[i].op == OP_ICALL)) return i;
  }
  return kNoVal;
}

struct CallbackRecord {
  uint64_t fixed_mask = 0ULL;
  uint32_t call_count = 0u;
  uint32_t last_call_inst = kNoVal;
  uint64_t last_target = 0xDEADDEADULL;
};

static uint64_t cb_record(void* user, uint32_t call_inst_id, uint64_t target) {
  CallbackRecord* rec = static_cast<CallbackRecord*>(user);
  ++rec->call_count;
  rec->last_call_inst = call_inst_id;
  rec->last_target = target;
  return rec->fixed_mask;
}

// 1. mov x3, #7; bl f; ret -> without callback #7 is dead; with mask (1<<3) dead == 0.
static void test_gp_arg_x3_kept_alive() {
  const uint32_t prog[] = {
      enc_movz(3u, 7u),  // 0: mov x3, #7
      enc_bl(16),        // 1: bl f
      enc_ret(),         // 2: ret
  };

  hex::Arena a_no_cb;
  a_no_cb.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn_no_cb{};
  SsaBuildOptions opts_no_cb{};
  CHECK(build_and_optimize_arm64_ssa(a_no_cb, prog, 3u, kBase, &opts_no_cb, &fn_no_cb) == HEX_OK);
  const uint32_t x3_no_cb = def_at(fn_no_cb, 0u);
  CHECK(x3_no_cb != kNoVal);
  CHECK(fn_no_cb.insts[x3_no_cb].dead == 1u);

  hex::Arena a_cb;
  a_cb.init_fixed(g_buf2, sizeof(g_buf2));
  SsaFunction fn_cb{};
  CallbackRecord rec{};
  rec.fixed_mask = (1u << 3u);
  SsaBuildOptions opts_cb{};
  opts_cb.call_arg_roots = cb_record;
  opts_cb.call_arg_roots_user = &rec;
  CHECK(build_and_optimize_arm64_ssa(a_cb, prog, 3u, kBase, &opts_cb, &fn_cb) == HEX_OK);

  const uint32_t x3_cb = def_at(fn_cb, 0u);
  const uint32_t c1 = call_at(fn_cb, 1u);
  CHECK(x3_cb != kNoVal && c1 != kNoVal);
  CHECK(fn_cb.insts[x3_cb].dead == 0u);
  // Snapshots must not be counted in use_count.
  CHECK(fn_cb.insts[x3_cb].use_count == 0u);
  CHECK(rec.call_count >= 1u);
  CHECK(rec.last_call_inst == c1);
  CHECK(rec.last_target == pc_of(1u) + 16ULL * 4ULL);
}

// 2. fmov d0, #1.0; bl f; ret -> mask (1<<16) keeps v0 value alive.
static void test_vec_arg_v0_kept_alive() {
  const uint32_t prog[] = {
      enc_fmov_d_one(0u),  // 0: fmov d0, #1.0
      enc_bl(16),          // 1: bl f
      enc_ret(),           // 2: ret
  };

  hex::Arena a_no_cb;
  a_no_cb.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn_no_cb{};
  SsaBuildOptions opts_no_cb{};
  CHECK(build_and_optimize_arm64_ssa(a_no_cb, prog, 3u, kBase, &opts_no_cb, &fn_no_cb) == HEX_OK);
  const uint32_t d0_no_cb = def_at(fn_no_cb, 0u);
  CHECK(d0_no_cb != kNoVal);
  CHECK(fn_no_cb.insts[d0_no_cb].dead == 1u);

  hex::Arena a_cb;
  a_cb.init_fixed(g_buf2, sizeof(g_buf2));
  SsaFunction fn_cb{};
  CallbackRecord rec{};
  rec.fixed_mask = (1ULL << SsaBuildOptions::kCallArgRootVecShift);
  SsaBuildOptions opts_cb{};
  opts_cb.call_arg_roots = cb_record;
  opts_cb.call_arg_roots_user = &rec;
  CHECK(build_and_optimize_arm64_ssa(a_cb, prog, 3u, kBase, &opts_cb, &fn_cb) == HEX_OK);

  const uint32_t d0_cb = def_at(fn_cb, 0u);
  CHECK(d0_cb != kNoVal);
  CHECK(fn_cb.insts[d0_cb].dead == 0u);
}

// 3. Source of a kept value (e.g. x1 param in add x3, x1, #1) is also kept live via worklist.
static void test_transitive_source_kept_alive() {
  const uint32_t prog[] = {
      enc_add_imm(3u, 4u, 1u),  // 0: add x3, x4, #1
      enc_bl(16),               // 1: bl f
      enc_ret(),                // 2: ret
  };

  hex::Arena a_no_cb;
  a_no_cb.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn_no_cb{};
  SsaBuildOptions opts_no_cb{};
  CHECK(build_and_optimize_arm64_ssa(a_no_cb, prog, 3u, kBase, &opts_no_cb, &fn_no_cb) == HEX_OK);
  const uint32_t add_no_cb = def_at(fn_no_cb, 0u);
  CHECK(add_no_cb != kNoVal);
  CHECK(fn_no_cb.insts[add_no_cb].dead == 1u);
  const uint32_t x4_param_no_cb = fn_no_cb.insts[add_no_cb].src0;
  CHECK(x4_param_no_cb != kNoVal && fn_no_cb.insts[x4_param_no_cb].op == OP_PARAM);
  CHECK(fn_no_cb.insts[x4_param_no_cb].dead == 1u);

  hex::Arena a_cb;
  a_cb.init_fixed(g_buf2, sizeof(g_buf2));
  SsaFunction fn_cb{};
  CallbackRecord rec{};
  rec.fixed_mask = (1u << 3u);
  SsaBuildOptions opts_cb{};
  opts_cb.call_arg_roots = cb_record;
  opts_cb.call_arg_roots_user = &rec;
  CHECK(build_and_optimize_arm64_ssa(a_cb, prog, 3u, kBase, &opts_cb, &fn_cb) == HEX_OK);

  const uint32_t add_cb = def_at(fn_cb, 0u);
  CHECK(add_cb != kNoVal);
  CHECK(fn_cb.insts[add_cb].dead == 0u);
  const uint32_t x4_param_cb = fn_cb.insts[add_cb].src0;
  CHECK(x4_param_cb != kNoVal && fn_cb.insts[x4_param_cb].op == OP_PARAM);
  CHECK(fn_cb.insts[x4_param_cb].dead == 0u);
  CHECK(fn_cb.insts[x4_param_cb].use_count == 1u);
}

// Opt-in guesses retain the dependency of x3, but never treat x9 as an argument.
static void test_unprototyped_x3_keeps_x4_source_but_not_x9() {
  const uint32_t prog[] = {
      enc_add_imm(3u, 4u, 1u), enc_movz(9u, 7u), enc_bl(16), enc_ret(),
  };
  hex::Arena arena;
  arena.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(arena, prog, 4u, kBase, &opts, &fn) == HEX_OK);

  const uint32_t x3 = def_at(fn, 0u);
  const uint32_t x9 = def_at(fn, 1u);
  const uint32_t call = call_at(fn, 2u);
  CHECK(x3 != kNoVal && x9 != kNoVal && call != kNoVal);
  const uint32_t x4 = fn.insts[x3].src0;
  CHECK(x4 < fn.num_insts && fn.insts[x4].op == OP_PARAM);
  CHECK(fn.insts[x4].reg_class == REG_CLASS_GP && fn.insts[x4].imm == 4u);
  CHECK(fn.insts[x3].dead == 0u && fn.insts[x4].dead == 0u);
  CHECK(fn.insts[x9].dead == 1u);
  const IrInst& ins = fn.insts[call];
  CHECK(ins.call_arg_cnt == 4u && fn.call_args != nullptr);
  CHECK(ins.call_arg_off <= fn.num_call_args &&
        ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off);
  CHECK(fn.call_args[ins.call_arg_off + 3u] == x3);
}

// 4. blr x9 (OP_ICALL) invokes callback with target == 0.
static void test_icall_target_is_zero() {
  const uint32_t prog[] = {
      enc_movz(4u, 99u),  // 0: mov x4, #99
      enc_blr(9u),        // 1: blr x9
      enc_ret(),          // 2: ret
  };

  hex::Arena arena;
  arena.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn{};
  CallbackRecord rec{};
  rec.fixed_mask = (1u << 4u);
  SsaBuildOptions opts{};
  opts.call_arg_roots = cb_record;
  opts.call_arg_roots_user = &rec;
  CHECK(build_and_optimize_arm64_ssa(arena, prog, 3u, kBase, &opts, &fn) == HEX_OK);

  const uint32_t c1 = call_at(fn, 1u);
  const uint32_t x4 = def_at(fn, 0u);
  CHECK(c1 != kNoVal && x4 != kNoVal);
  CHECK(fn.insts[c1].op == OP_ICALL);
  CHECK(rec.call_count >= 1u);
  CHECK(rec.last_call_inst == c1);
  CHECK(rec.last_target == 0ULL);
  CHECK(fn.insts[x4].dead == 0u);
}

// 5. Null callback matches zero-mask callback (num_insts / dead / use_count).
static void test_null_callback_matches_zero_mask() {
  const uint32_t prog[] = {
      enc_movz(0u, 1u),   // 0
      enc_movz(3u, 7u),   // 1
      enc_fmov_d_one(2u), // 2
      enc_bl(16),         // 3
      enc_ret(),          // 4
  };

  hex::Arena a1;
  a1.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn1{};
  SsaBuildOptions opts1{};  // call_arg_roots == nullptr
  CHECK(build_and_optimize_arm64_ssa(a1, prog, 5u, kBase, &opts1, &fn1) == HEX_OK);

  hex::Arena a2;
  a2.init_fixed(g_buf2, sizeof(g_buf2));
  SsaFunction fn2{};
  CallbackRecord rec{};
  rec.fixed_mask = 0u;
  SsaBuildOptions opts2{};
  opts2.call_arg_roots = cb_record;
  opts2.call_arg_roots_user = &rec;
  CHECK(build_and_optimize_arm64_ssa(a2, prog, 5u, kBase, &opts2, &fn2) == HEX_OK);

  CHECK(fn1.num_insts == fn2.num_insts);
  CHECK(fn1.live_inst_count == fn2.live_inst_count);
  for (uint32_t i = 0u; i < fn1.num_insts; ++i) {
    CHECK(fn1.insts[i].dead == fn2.insts[i].dead);
    CHECK(fn1.insts[i].use_count == fn2.insts[i].use_count);
  }
}

// 6. Determinism: running twice produces identical results.
static void test_determinism() {
  const uint32_t prog[] = {
      enc_add_imm(3u, 1u, 1u),  // 0
      enc_fmov_d_one(0u),       // 1
      enc_movz(8u, 42u),        // 2: x8 (sret)
      enc_bl(16),               // 3
      enc_ret(),                // 4
  };

  CallbackRecord rec1{};
  rec1.fixed_mask = (1ULL << 3u) | (1ULL << 8u) | (1ULL << SsaBuildOptions::kCallArgRootVecShift);
  SsaBuildOptions opts1{};
  opts1.call_arg_roots = cb_record;
  opts1.call_arg_roots_user = &rec1;
  hex::Arena a1;
  a1.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn1{};
  CHECK(build_and_optimize_arm64_ssa(a1, prog, 5u, kBase, &opts1, &fn1) == HEX_OK);

  CallbackRecord rec2{};
  rec2.fixed_mask = (1ULL << 3u) | (1ULL << 8u) | (1ULL << SsaBuildOptions::kCallArgRootVecShift);
  SsaBuildOptions opts2{};
  opts2.call_arg_roots = cb_record;
  opts2.call_arg_roots_user = &rec2;
  hex::Arena a2;
  a2.init_fixed(g_buf2, sizeof(g_buf2));
  SsaFunction fn2{};
  CHECK(build_and_optimize_arm64_ssa(a2, prog, 5u, kBase, &opts2, &fn2) == HEX_OK);

  CHECK(fn1.num_insts == fn2.num_insts);
  CHECK(fn1.live_inst_count == fn2.live_inst_count);
  CHECK(rec1.call_count == rec2.call_count);
  for (uint32_t i = 0u; i < fn1.num_insts; ++i) {
    CHECK(fn1.insts[i].dead == fn2.insts[i].dead);
    CHECK(fn1.insts[i].use_count == fn2.insts[i].use_count);
  }
}

// 7. Regression (#9935): Swift x20..x22 (bits 20..22) must NOT collide with v4..v6 (bits 36..38).
static void test_swift_x20_x22_no_collision_with_v4_v6() {
  const uint32_t prog[] = {
      enc_movz(20u, 11u),  // 0: mov x20, #11 (Swift self/context)
      enc_movz(21u, 22u),  // 1: mov x21, #22 (Swift error)
      enc_movz(22u, 33u),  // 2: mov x22, #33 (Swift async)
      enc_fmov_d_one(4u),  // 3: fmov d4, #1.0 (v4)
      enc_fmov_d_one(5u),  // 4: fmov d5, #1.0 (v5)
      enc_fmov_d_one(6u),  // 5: fmov d6, #1.0 (v6)
      enc_bl(16),          // 6: bl f
      enc_ret(),           // 7: ret
  };

  // Mark only x20..x22 live -> x20..x22 stay live, v4..v6 are eliminated.
  {
    hex::Arena a;
    a.init_fixed(g_buf1, sizeof(g_buf1));
    SsaFunction fn{};
    CallbackRecord rec{};
    rec.fixed_mask = 0x00700000ULL;  // bits 20..22 = x20..x22
    SsaBuildOptions opts{};
    opts.is_swift_abi = true;
    opts.call_arg_roots = cb_record;
    opts.call_arg_roots_user = &rec;
    CHECK(build_and_optimize_arm64_ssa(a, prog, 8u, kBase, &opts, &fn) == HEX_OK);
    CHECK(fn.insts[def_at(fn, 0u)].dead == 0u);  // x20 live
    CHECK(fn.insts[def_at(fn, 1u)].dead == 0u);  // x21 live
    CHECK(fn.insts[def_at(fn, 2u)].dead == 0u);  // x22 live
    CHECK(fn.insts[def_at(fn, 3u)].dead == 1u);  // v4 dead (no collision!)
    CHECK(fn.insts[def_at(fn, 4u)].dead == 1u);  // v5 dead
    CHECK(fn.insts[def_at(fn, 5u)].dead == 1u);  // v6 dead
  }

  // Mark only v4..v6 live -> v4..v6 stay live, x20..x22 are eliminated.
  {
    hex::Arena a;
    a.init_fixed(g_buf2, sizeof(g_buf2));
    SsaFunction fn{};
    CallbackRecord rec{};
    rec.fixed_mask = (0x70ULL << SsaBuildOptions::kCallArgRootVecShift);  // v4..v6
    SsaBuildOptions opts{};
    opts.is_swift_abi = true;
    opts.call_arg_roots = cb_record;
    opts.call_arg_roots_user = &rec;
    CHECK(build_and_optimize_arm64_ssa(a, prog, 8u, kBase, &opts, &fn) == HEX_OK);
    CHECK(fn.insts[def_at(fn, 0u)].dead == 1u);  // x20 dead
    CHECK(fn.insts[def_at(fn, 1u)].dead == 1u);  // x21 dead
    CHECK(fn.insts[def_at(fn, 2u)].dead == 1u);  // x22 dead
    CHECK(fn.insts[def_at(fn, 3u)].dead == 0u);  // v4 live
    CHECK(fn.insts[def_at(fn, 4u)].dead == 0u);  // v5 live
    CHECK(fn.insts[def_at(fn, 5u)].dead == 0u);  // v6 live
  }
}


static bool cb_v2_fixed(void* user, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) {
  *out = *static_cast<const SsaBuildOptions::SsaCallArgRootInfo*>(user);
  return true;
}

// 8. 0-arg prototyped call (proto_known=true, reg_mask=0) kills unused x0/x1 and entry params.
static void test_zero_arg_proto_known_kills_unused_regs() {
  const uint32_t prog[] = {
      enc_movz(0u, 11u),  // 0: mov x0, #11
      enc_movz(1u, 22u),  // 1: mov x1, #22
      enc_bl(16),         // 2: bl rand (0-arg proto)
      enc_movz(0u, 0u),   // 3: mov x0, #0 (discard rand return)
      enc_ret(),          // 4: ret
  };
  hex::Arena a;
  a.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn{};
  SsaBuildOptions::SsaCallArgRootInfo info{};
  info.proto_known = true;
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  opts.call_arg_roots_v2 = cb_v2_fixed;
  opts.call_arg_roots_user = &info;
  CHECK(build_and_optimize_arm64_ssa(a, prog, 5u, kBase, &opts, &fn) == HEX_OK);

  const uint32_t c2 = call_at(fn, 2u);
  CHECK(c2 != kNoVal);
  CHECK(fn.insts[def_at(fn, 0u)].dead == 1u);
  CHECK(fn.insts[def_at(fn, 1u)].dead == 1u);
  CHECK(fn.insts[c2].call_arg_cnt == 0u);
  CHECK(fn.insts[c2].src0 == kNoVal && fn.insts[c2].src1 == kNoVal);
}

// 9. Direct & indirect OP_TAILCALL with 0-arg proto_known kills x0, keeps indirect target.
static void test_tailcall_direct_and_indirect_proto_known() {
  // Direct tailcall
  {
    const uint32_t prog[] = {
        enc_movz(0u, 11u),  // 0: mov x0, #11
        enc_b(16),          // 1: b target (0-arg proto)
    };
    hex::Arena a;
    a.init_fixed(g_buf1, sizeof(g_buf1));
    SsaFunction fn{};
    SsaBuildOptions::SsaCallArgRootInfo info{};
    info.proto_known = true;
    SsaBuildOptions opts{};
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = cb_v2_fixed;
    opts.call_arg_roots_user = &info;
    CHECK(build_and_optimize_arm64_ssa(a, prog, 2u, kBase, &opts, &fn) == HEX_OK);
    CHECK(fn.insts[def_at(fn, 0u)].dead == 1u);
  }
  // Indirect tailcall
  {
    const uint32_t prog[] = {
        enc_movz(0u, 11u),  // 0: mov x0, #11
        enc_movz(9u, 99u),  // 1: mov x9, #99 (target)
        enc_br(9u),         // 2: br x9 (0-arg proto)
    };
    hex::Arena a;
    a.init_fixed(g_buf2, sizeof(g_buf2));
    SsaFunction fn{};
    SsaBuildOptions::SsaCallArgRootInfo info{};
    info.proto_known = true;
    SsaBuildOptions opts{};
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = cb_v2_fixed;
    opts.call_arg_roots_user = &info;
    CHECK(build_and_optimize_arm64_ssa(a, prog, 3u, kBase, &opts, &fn) == HEX_OK);
    CHECK(fn.insts[def_at(fn, 0u)].dead == 1u);
    CHECK(fn.insts[def_at(fn, 1u)].dead == 0u);
  }
}

// 10. Variadic proto keeps fixed + written variadic args, kills unwritten OP_PARAM(x2).
static void test_variadic_proto_keeps_written_variadic_args_only() {
  const uint32_t prog[] = {
      enc_movz(0u, 1u),    // 0: x0 (fixed)
      enc_movz(1u, 2u),    // 1: x1 (written variadic)
      enc_fmov_d_one(0u),  // 2: d0 (written variadic)
      enc_bl(16),          // 3: bl printf(fmt, ...)
      enc_ret(),           // 4: ret
  };
  hex::Arena a;
  a.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn{};
  SsaBuildOptions::SsaCallArgRootInfo info{};
  info.proto_known = true;
  info.is_variadic = true;
  info.reg_mask = 1ULL;  // x0 fixed, variadic
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  opts.call_arg_roots_v2 = cb_v2_fixed;
  opts.call_arg_roots_user = &info;
  CHECK(build_and_optimize_arm64_ssa(a, prog, 5u, kBase, &opts, &fn) == HEX_OK);
  CHECK(fn.insts[def_at(fn, 0u)].dead == 0u);
  CHECK(fn.insts[def_at(fn, 1u)].dead == 0u);
  CHECK(fn.insts[def_at(fn, 2u)].dead == 0u);
  // Entry OP_PARAM for x2 must NOT be kept alive by legacy src2.
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].op == OP_PARAM && fn.insts[i].reg_class == REG_CLASS_GP && fn.insts[i].imm == 2ULL) {
      CHECK(fn.insts[i].dead == 1u);
    }
  }
}

// 11. Loop OP_PHI(OP_PARAM, OP_CALL_CLOBBER) is NOT rooted as a written unprototyped arg.
static void test_loop_clobber_phi_not_rooted_as_unproto_arg() {
  const uint32_t prog[] = {
      enc_movz(9u, 0u),     // 0: preheader
      enc_bl(16),           // 1: loop: bl unknown
      enc_cmp_w_imm(0u, 0), // 2: cmp w0, #0
      enc_b_ne(-2),         // 3: b.ne loop
      enc_ret(),            // 4: ret
  };
  hex::Arena a;
  a.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(a, prog, 5u, kBase, &opts, &fn) == HEX_OK);
  uint32_t saw_x3_phi = 0u;
  uint32_t saw_clobber = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].op == OP_PHI && fn.insts[i].slot == kSlotX0 + 3u) {
      ++saw_x3_phi;
      CHECK(fn.insts[i].dead == 1u);
    }
    if (fn.insts[i].op == OP_CALL_CLOBBER && fn.insts[i].reg_class == REG_CLASS_GP && fn.insts[i].imm == 3ULL) {
      ++saw_clobber;
      CHECK(fn.insts[i].dead == 1u);
    }
  }
  CHECK(saw_x3_phi > 0u);
  CHECK(saw_clobber > 0u);
}

int main() {
  test_gp_arg_x3_kept_alive();
  test_vec_arg_v0_kept_alive();
  test_transitive_source_kept_alive();
  test_unprototyped_x3_keeps_x4_source_but_not_x9();
  test_icall_target_is_zero();
  test_null_callback_matches_zero_mask();
  test_determinism();
  test_swift_x20_x22_no_collision_with_v4_v6();
  test_zero_arg_proto_known_kills_unused_regs();
  test_tailcall_direct_and_indirect_proto_known();
  test_variadic_proto_keeps_written_variadic_args_only();
  test_loop_clobber_phi_not_rooted_as_unproto_arg();
  std::printf("test_ir_ssa_call_roots_native: %u checks passed\n", g_checks);
  return 0;
}
