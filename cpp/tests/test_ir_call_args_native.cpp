// Wave 2A: Variable-length CALL arguments, multi-register pieces, and stack arg resolution.

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>

#include "../include/hex_abi.hpp"
#include "../src/abi/arm64_abi_classifier.hpp"
#include "../src/decompiler/ir/ir_call_abi.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"
#include "../src/decompiler/ir/ir_decompile.hpp"
#include "../src/decompiler/ir/ir_naming.hpp"
#include "../src/decompiler/user_context.hpp"
#include "../src/decompiler/ir/ir_ssa_call_abi.hpp"
#include "../src/semantics/resident_ir.hpp"
#include "../src/decompiler/ir_optimizer.hpp"

using namespace hex::decompiler::ir;
using hex::abi::Arm64AbiVariant;
using hex::abi::CallPrototype;
using hex::abi::MemberDesc;
using hex::abi::TriBool;
using hex::abi::TypeDesc;

static uint32_t g_checks = 0u;
#define CHECK(c)   \
  do {             \
    assert(c);     \
    ++g_checks;    \
  } while (0)

static constexpr uint64_t kBase = 0x100000ULL;

static uint8_t g_ssa_buf[4u * 1024u * 1024u];
static uint8_t g_site_buf[2u * 1024u * 1024u];
static uint8_t g_ir_buf[2u * 1024u * 1024u];

static inline uint32_t enc_ret() { return 0xD65F03C0u; }
static inline uint32_t enc_movz_x(uint32_t rd, uint32_t imm16) {
  return 0xD2800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}
static inline uint32_t enc_bl(int32_t delta_words) {
  return 0x94000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
static inline uint32_t enc_b(int32_t delta_words) {
  return 0x14000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
static inline uint32_t enc_fmov_d_one(uint32_t d) {
  return 0x1E601000u | (0x70u << 13u) | (d & 31u);
}
static inline uint32_t enc_fmov_s_one(uint32_t s) {
  return 0x1E201000u | (0x70u << 13u) | (s & 31u);
}
static inline uint32_t enc_sub_sp(uint32_t imm12) {
  return 0xD10003FFu | ((imm12 & 0xFFFu) << 10u);
}
static inline uint32_t enc_add_sp(uint32_t imm12) {
  return 0x910003FFu | ((imm12 & 0xFFFu) << 10u);
}
static inline uint32_t enc_str_x_sp(uint32_t rt, uint32_t imm_bytes) {
  return 0xF90003E0u | (((imm_bytes / 8u) & 0xFFFu) << 10u) | (rt & 31u);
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
    if (fn.insts[i].pc == pc &&
        (fn.insts[i].op == OP_CALL || fn.insts[i].op == OP_ICALL || fn.insts[i].op == OP_TAILCALL)) {
      return i;
    }
  }
  return kNoVal;
}

static TypeDesc t_int(const char* name, uint32_t bits) {
  TypeDesc t{};
  t.type_name = name;
  t.bits = bits;
  t.bytes = bits / 8u;
  t.is_signed = TriBool::TRUE_VAL;
  return t;
}

static TypeDesc t_float() {
  TypeDesc t{};
  t.type_name = "float";
  t.bits = 32u;
  t.bytes = 4u;
  return t;
}

static TypeDesc t_double() {
  TypeDesc t{};
  t.type_name = "double";
  t.bits = 64u;
  t.bytes = 8u;
  return t;
}

static bool resolve_fixed(void* user, uint64_t, uint32_t, CallPrototype* out) {
  const CallPrototype* p = static_cast<const CallPrototype*>(user);
  if (!p || !out) return false;
  *out = *p;
  return true;
}

// 1. Unprototyped 6-arg GP call preserves x0..x5 across DCE and populates fn.call_args.
static void test_unprototyped_6_gp_args() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 10u),
      enc_movz_x(1u, 20u),
      enc_movz_x(2u, 30u),
      enc_movz_x(3u, 40u),
      enc_movz_x(4u, 50u),
      enc_movz_x(5u, 60u),
      enc_bl(16),
      enc_ret(),
  };

  hex::Arena arena;
  arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(arena, prog, 8u, kBase, &opts, &fn) == HEX_OK);

  const uint32_t cid = call_at(fn, 6u);
  CHECK(cid != kNoVal);
  const IrInst& call = fn.insts[cid];
  CHECK(call.call_arg_cnt == 6u);
  for (uint32_t i = 0u; i < 6u; ++i) {
    const uint32_t def = def_at(fn, i);
    CHECK(def != kNoVal);
    CHECK(fn.insts[def].dead == 0u);
    CHECK(fn.insts[def].use_count >= 1u);
    CHECK(fn.call_args[call.call_arg_off + i] == def);
  }
}

// 2. Mixed GP + FP/SIMD args (x0..x3, d0..d3) all preserved and attached.
static void test_mixed_gp_fp_8_args() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 1u),
      enc_movz_x(1u, 2u),
      enc_movz_x(2u, 3u),
      enc_movz_x(3u, 4u),
      enc_fmov_d_one(0u),
      enc_fmov_d_one(1u),
      enc_fmov_d_one(2u),
      enc_fmov_d_one(3u),
      enc_bl(16),
      enc_ret(),
  };

  hex::Arena arena;
  arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(arena, prog, 10u, kBase, &opts, &fn) == HEX_OK);

  const uint32_t cid = call_at(fn, 8u);
  CHECK(cid != kNoVal);
  const IrInst& call = fn.insts[cid];
  CHECK(call.call_arg_cnt == 8u);
  for (uint32_t i = 0u; i < 8u; ++i) {
    const uint32_t def = def_at(fn, i);
    CHECK(def != kNoVal);
    CHECK(fn.insts[def].dead == 0u);
    CHECK(fn.call_args[call.call_arg_off + i] == def);
  }
}

// 3. Multi-register args: __int128 (x0:x1) + HFA4 float (s0..s3) = 6 register pieces.
static void test_multi_reg_int128_and_hfa4() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 0x11u),
      enc_movz_x(1u, 0x22u),
      enc_fmov_s_one(0u),
      enc_fmov_s_one(1u),
      enc_fmov_s_one(2u),
      enc_fmov_s_one(3u),
      enc_bl(16),
      enc_ret(),
  };

  const TypeDesc fl = t_float();
  const MemberDesc hfa_members[4] = {
      {"float", 32u, 4u, 0u, 4u, nullptr, 0u, 0u, 0u},
      {"float", 32u, 4u, 4u, 4u, nullptr, 0u, 0u, 0u},
      {"float", 32u, 4u, 8u, 4u, nullptr, 0u, 0u, 0u},
      {"float", 32u, 4u, 12u, 4u, nullptr, 0u, 0u, 0u},
  };
  TypeDesc hfa4{};
  hfa4.type_name = "float4";
  hfa4.bits = 128u;
  hfa4.bytes = 16u;
  hfa4.alignment = 4u;
  hfa4.element_bits = 32u;
  hfa4.is_hfa = TriBool::TRUE_VAL;
  hfa4.is_aggregate = TriBool::TRUE_VAL;
  hfa4.has_layout = true;
  hfa4.members = hfa_members;
  hfa4.member_count = 4u;
  (void)fl;

  const TypeDesc args[2] = {t_int("__int128", 128u), hfa4};
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 2u;
  proto.fixed_param_count = -1;

  hex::Arena ssa_arena, site_arena;
  ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));

  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 8u, kBase, &opts, &fn) == HEX_OK);

  SsaCallProtoLookup lookup{resolve_fixed, &proto};
  SsaCallAbiTable table{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table) == HEX_OK);
  CHECK(table.count == 1u);
  const SsaCallSite& s = table.sites[0];
  CHECK(s.has_proto && !s.partial);
  CHECK(s.arg_count == 2u);
  CHECK(s.arg_piece_value_ids[0][0] == def_at(fn, 0u));
  CHECK(s.arg_piece_value_ids[0][1] == def_at(fn, 1u));
  CHECK(s.arg_piece_value_ids[1][0] == def_at(fn, 2u));
  CHECK(s.arg_piece_value_ids[1][1] == def_at(fn, 3u));
  CHECK(s.arg_piece_value_ids[1][2] == def_at(fn, 4u));
  CHECK(s.arg_piece_value_ids[1][3] == def_at(fn, 5u));

  CHECK(attach_call_args_to_ssa(ssa_arena, fn, table) == HEX_OK);
  const IrInst& call = fn.insts[s.call_inst_id];
  CHECK(call.call_arg_cnt == 6u);
  for (uint32_t i = 0u; i < 6u; ++i) {
    CHECK(fn.call_args[call.call_arg_off + i] == def_at(fn, i));
  }
}

// 4. 9th and 10th stack args resolved via [sp + 0] and [sp + 8], plus OP_TAILCALL snapshot.
static void test_stack_args_9th_10th_and_tailcall() {
  const uint32_t prog[] = {
      enc_sub_sp(16u),       // 0
      enc_movz_x(0u, 1u),    // 1
      enc_movz_x(1u, 2u),    // 2
      enc_movz_x(2u, 3u),    // 3
      enc_movz_x(3u, 4u),    // 4
      enc_movz_x(4u, 5u),    // 5
      enc_movz_x(5u, 6u),    // 6
      enc_movz_x(6u, 7u),    // 7
      enc_movz_x(7u, 8u),    // 8
      enc_movz_x(8u, 99u),   // 9
      enc_movz_x(9u, 100u),  // 10
      enc_str_x_sp(8u, 0u),  // 11: [sp, #0] = 99
      enc_str_x_sp(9u, 8u),  // 12: [sp, #8] = 100
      enc_bl(16),            // 13
      enc_add_sp(16u),       // 14
      enc_b(32),             // 15: OP_TAILCALL
  };

  TypeDesc args[10];
  for (uint32_t i = 0u; i < 10u; ++i) args[i] = t_int("uint64_t", 64u);
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 10u;
  proto.fixed_param_count = -1;

  hex::Arena ssa_arena, site_arena;
  ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));

  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 16u, kBase, &opts, &fn) == HEX_OK);
  CHECK(fn.num_call_snaps == 2u);  // OP_CALL + OP_TAILCALL

  SsaCallProtoLookup lookup{resolve_fixed, &proto};
  SsaCallAbiTable table{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table) == HEX_OK);
  CHECK(table.count == 2u);

  const SsaCallSite& s = table.sites[0];
  CHECK(s.has_proto && !s.partial);
  CHECK(s.arg_count == 10u);
  for (uint32_t i = 0u; i < 8u; ++i) {
    CHECK(s.arg_value_ids[i] == def_at(fn, 1u + i));
  }
  CHECK(s.arg_value_ids[8] == def_at(fn, 9u));
  CHECK(s.arg_value_ids[9] == def_at(fn, 10u));

  CHECK(attach_call_args_to_ssa(ssa_arena, fn, table) == HEX_OK);
  const IrInst& call = fn.insts[s.call_inst_id];
  CHECK(call.call_arg_cnt == 10u);
  CHECK(fn.call_args[call.call_arg_off + 8u] == def_at(fn, 9u));
  CHECK(fn.call_args[call.call_arg_off + 9u] == def_at(fn, 10u));

  // Verify OP_TAILCALL also has a snapshot and site entry.
  const SsaCallSite& tc = table.sites[1];
  CHECK(fn.insts[tc.call_inst_id].op == OP_TAILCALL);
}

// 5. Resident IR emit_call_abi_to_ir preserves 5+ args via aux_offset continuation nodes.
static void test_resident_ir_5_plus_args() {
  TypeDesc args[7];
  for (uint32_t i = 0u; i < 7u; ++i) args[i] = t_int("uint64_t", 64u);
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 7u;
  proto.fixed_param_count = -1;

  hex::decomp::ir::IrCallSiteMaterialization mat{};
  hex::decomp::ir::materialize_call_abi(Arm64AbiVariant::AAPCS64, 0x200000ULL, proto, mat);
  CHECK(mat.arg_count == 7u);

  hex::Arena ir_arena;
  ir_arena.init_fixed(g_ir_buf, sizeof(g_ir_buf));
  hex::ir::IrStore store;
  store.init(&ir_arena);

  HexIrHandle h = 0u;
  CHECK(store.create(0u, &h) == HEX_OK);
  uint32_t b0 = 0u;
  CHECK(store.add_block(h, &b0) == HEX_OK);
  uint32_t next_var = 1u;
  CHECK(hex::decomp::ir::emit_call_abi_to_ir(store, h, b0, 1u, mat, &next_var) == HEX_OK);

  const hex::ir::IrFunction* fn = store.lookup(h);
  CHECK(fn != nullptr && mat.call_inst_id < fn->insts.size());
  const hex::ir::IrInst& call_inst = fn->insts[mat.call_inst_id];
  CHECK(call_inst.op == HEX_IR_OP_CALL);
  CHECK(call_inst.arg0 == mat.args[0].ir_value_id);
  CHECK(call_inst.arg1 == mat.args[1].ir_value_id);
  CHECK(call_inst.arg2 == mat.args[2].ir_value_id);
  CHECK(call_inst.aux_offset != HEX_IR_NONE);

  // Walk aux_offset continuation nodes: should yield args 3, 4, 5, 6.
  uint32_t collected[7];
  uint32_t n = 0u;
  collected[n++] = call_inst.arg0;
  collected[n++] = call_inst.arg1;
  collected[n++] = call_inst.arg2;
  uint32_t cur = call_inst.aux_offset;
  while (cur != HEX_IR_NONE) {
    CHECK(cur < fn->insts.size());
    const hex::ir::IrInst& cont = fn->insts[cur];
    CHECK(cont.op == HEX_IR_OP_NOP);
    if (cont.arg0 != HEX_IR_NONE) collected[n++] = cont.arg0;
    if (cont.arg1 != HEX_IR_NONE) collected[n++] = cont.arg1;
    if (cont.arg2 != HEX_IR_NONE) collected[n++] = cont.arg2;
    cur = cont.aux_offset;
  }
  CHECK(n == 7u);
  for (uint32_t i = 0u; i < 7u; ++i) {
    CHECK(collected[i] == mat.args[i].ir_value_id);
  }
  CHECK(store.run_cfg_and_ssa(h) == HEX_OK);
  static uint8_t opt_scratch_buf[1024 * 1024];
  hex::Arena opt_scratch;
  opt_scratch.init_fixed(opt_scratch_buf, sizeof(opt_scratch_buf));
  auto* mut = store.lookup_mut(h);
  CHECK(mut != nullptr);
  CHECK(hex::decomp::optimize_ir(*mut, opt_scratch, 4u, nullptr) == HEX_OK);
  for (uint32_t i = 0u; i < 7u; ++i) {
    uint32_t count = 0u;
    for (uint32_t j = 0u; j < mut->header.inst_count; ++j) {
      if (mut->insts[j].op == HEX_IR_OP_STATE_READ && mut->insts[j].dst_val == collected[i]) ++count;
    }
    CHECK(count == 1u);
  }
  CHECK(store.release(h) == HEX_OK);
}


static const char* fixed_callee_name(void*, uint64_t, uint32_t* out_len) {
  if (out_len) *out_len = 6u;
  return "target";
}

static bool str_contains(const char* haystack, uint32_t len, const char* needle) {
  if (!haystack || !needle) return false;
  const size_t nlen = std::strlen(needle);
  if (nlen == 0u || len < nlen) return false;
  for (uint32_t i = 0u; i + nlen <= len; ++i) {
    if (std::memcmp(haystack + i, needle, nlen) == 0) return true;
  }
  return false;
}

// 6. End-to-end decompile_arm64_ir_v2: prototyped __int128 arg preserves both x0 and x1.
static void test_decompile_int128_c_output() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 0x11u),
      enc_movz_x(1u, 0x22u),
      enc_bl(16),
      enc_ret(),
  };

  const TypeDesc args[1] = {t_int("__int128", 128u)};
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 1u;
  proto.fixed_param_count = -1;
  proto.ret.is_void = true;

  SsaCallProtoLookup lookup{resolve_fixed, &proto};

  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 4u;
  in.base_addr = kBase;
  in.name = "int128_caller";
  in.name_len = 13u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  in.callee_name = fixed_callee_name;

  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.validate.unknown_arg_count == 0u);
  CHECK(str_contains(res.text, res.text_len, "17"));
  CHECK(str_contains(res.text, res.text_len, "34"));
  CHECK(str_contains(res.text, res.text_len, "__int128"));
}

// 7. End-to-end decompile_arm64_ir_v2: prototyped 9th stack arg resolves [sp, #0] cleanly.
static void test_decompile_stack_arg_9th_c_output() {
  const uint32_t prog[] = {
      enc_sub_sp(16u),
      enc_movz_x(0u, 1u),
      enc_movz_x(1u, 2u),
      enc_movz_x(2u, 3u),
      enc_movz_x(3u, 4u),
      enc_movz_x(4u, 5u),
      enc_movz_x(5u, 6u),
      enc_movz_x(6u, 7u),
      enc_movz_x(7u, 8u),
      enc_movz_x(8u, 99u),
      enc_str_x_sp(8u, 0u),
      enc_bl(16),
      enc_add_sp(16u),
      enc_ret(),
  };

  TypeDesc args[9];
  for (uint32_t i = 0u; i < 9u; ++i) args[i] = t_int("uint64_t", 64u);
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 9u;
  proto.fixed_param_count = -1;
  proto.ret.is_void = true;

  SsaCallProtoLookup lookup{resolve_fixed, &proto};

  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 14u;
  in.base_addr = kBase;
  in.name = "stack9_caller";
  in.name_len = 13u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  in.callee_name = fixed_callee_name;

  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.validate.unknown_arg_count == 0u);
  CHECK(!str_contains(res.text, res.text_len, "?"));
  CHECK(str_contains(res.text, res.text_len, "99"));
}


// 8. End-to-end decompile_arm64_ir_v2: unprototyped 5-arg GP call emits all 5 args.
static void test_decompile_unprototyped_5_gp_args_c_output() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 11u),
      enc_movz_x(1u, 22u),
      enc_movz_x(2u, 33u),
      enc_movz_x(3u, 44u),
      enc_movz_x(4u, 55u),
      enc_bl(16),
      enc_ret(),
  };

  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 7u;
  in.base_addr = kBase;
  in.name = "unproto5_caller";
  in.name_len = 15u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;

  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.validate.unknown_arg_count == 0u);
  CHECK(str_contains(res.text, res.text_len, "11"));
  CHECK(str_contains(res.text, res.text_len, "22"));
  CHECK(str_contains(res.text, res.text_len, "33"));
  CHECK(str_contains(res.text, res.text_len, "44"));
  CHECK(str_contains(res.text, res.text_len, "55"));
}


// 9. Prototyped 1-arg callee (e.g. strlen) must NOT retain unwritten entry OP_PARAM(x1/x2).
static bool resolve_1arg_u64(void* user, uint64_t target, uint32_t, CallPrototype* out) {
  const uint64_t expected = *static_cast<const uint64_t*>(user);
  if (target != expected) return false;
  static const TypeDesc kArg1[1] = {t_int("uint64_t", 64u)};
  out->has_args = true;
  out->arg_count = 1u;
  out->args = kArg1;
  out->has_return = true;
  out->ret = t_int("uint64_t", 64u);
  return true;
}

static void test_prototyped_1arg_no_spurious_params_and_stdint_header() {
  // sub sp, sp, #16; add x0, x0, #1; bl +16; add x0, x0, #1; add sp, sp, #16; ret
  const uint32_t prog[] = {
      0x91000400u,  // add x0, x0, #1
      enc_bl(16),   // bl target
      0x91000400u,  // add x0, x0, #1
      enc_ret(),
  };
  uint64_t target = kBase + 4u + 16u * 4u;
  SsaCallProtoLookup lookup{};
  lookup.resolve = resolve_1arg_u64;
  lookup.user = &target;

  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 4u;
  in.base_addr = kBase;
  in.name = "one_arg_caller";
  in.name_len = 14u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  in.callee_name = fixed_callee_name;
  in.emit_stdint_header = true;

  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(str_contains(res.text, res.text_len, "#include <stdint.h>"));
  CHECK(!str_contains(res.text, res.text_len, "a2"));
  CHECK(!str_contains(res.text, res.text_len, "a3"));
}

// 10. Pointer-typed 8-byte stack load used as array base must emit typed pointer-to-pointer deref.
static void test_spilled_array_base_load_typed_ptr() {
  // sub sp, sp, #32; str x0, [sp, #8]; str w1, [sp, #4];
  // ldrsw x0, [sp, #4]; lsl x0, x0, #2; ldr x1, [sp, #8]; add x0, x1, x0;
  // ldr s0, [x0]; add sp, sp, #32; ret
  const uint32_t prog[] = {
      0xd10083ffu,  // sub sp, sp, #32
      0xf90007e0u,  // str x0, [sp, #8]
      0xb90007e1u,  // str w1, [sp, #4]
      0xb98007e0u,  // ldrsw x0, [sp, #4]
      0xd37ef400u,  // lsl x0, x0, #2
      0xf94007e1u,  // ldr x1, [sp, #8]
      0x8b000020u,  // add x0, x1, x0
      0xbd400000u,  // ldr s0, [x0]
      0x910083ffu,  // add sp, sp, #32
      enc_ret(),
  };

  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 10u;
  in.base_addr = kBase;
  in.name = "load_float_idx";
  in.name_len = 14u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;

  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(!str_contains(res.text, res.text_len, "(*(uint64_t*)") && !str_contains(res.text, res.text_len, "(*(uint64_t *)"));
  CHECK(str_contains(res.text, res.text_len, "float"));
}


// 9. End-to-end decompile_arm64_ir_v2: 0-arg prototyped callee emits target() with 0 args and void caller.
static void test_decompile_zero_arg_proto_no_spurious_params() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 11u),
      enc_movz_x(1u, 22u),
      enc_bl(16),
      enc_ret(),
  };

  CallPrototype proto{};
  proto.has_args = true;
  proto.arg_count = 0u;
  proto.fixed_param_count = -1;
  proto.ret = t_int("int32_t", 32u);

  SsaCallProtoLookup lookup{resolve_fixed, &proto};

  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = 4u;
  in.base_addr = kBase;
  in.name = "zero_arg_caller";
  in.name_len = 15u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  in.callee_name = fixed_callee_name;

  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.validate.unknown_arg_count == 0u);
  CHECK(str_contains(res.text, res.text_len, "zero_arg_caller(void)"));
  CHECK(str_contains(res.text, res.text_len, "target()"));
  CHECK(!str_contains(res.text, res.text_len, "a1"));
  CHECK(!str_contains(res.text, res.text_len, "11"));
  CHECK(!str_contains(res.text, res.text_len, "22"));
}

// 10. Variadic prototype binds fixed arg (x0) + written variadic args (x1, x2).
static void test_variadic_proto_binding_and_call_args() {
  const uint32_t prog[] = {
      enc_movz_x(0u, 1u),
      enc_movz_x(1u, 2u),
      enc_movz_x(2u, 3u),
      enc_bl(16),
      enc_ret(),
  };

  TypeDesc ptr_t{};
  ptr_t.type_name = "const char *";
  ptr_t.bits = 64u;
  ptr_t.bytes = 8u;
  ptr_t.is_pointer = TriBool::TRUE_VAL;

  const TypeDesc args[1] = {ptr_t};
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 1u;
  proto.variadic = true;
  proto.fixed_param_count = 1;
  proto.ret = t_int("int32_t", 32u);

  hex::Arena ssa_arena, site_arena;
  ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));

  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  auto v2_cb = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
    out->proto_known = true;
    out->is_variadic = true;
    out->reg_mask = 1ULL;
    return true;
  };
  opts.call_arg_roots_v2 = v2_cb;
  CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 5u, kBase, &opts, &fn) == HEX_OK);

  SsaCallProtoLookup lookup{resolve_fixed, &proto};
  SsaCallAbiTable table{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table) == HEX_OK);
  CHECK(table.count == 1u);
  const SsaCallSite& s = table.sites[0];
  CHECK(s.has_proto);
  CHECK(s.arg_count == 1u);
  CHECK(s.arg_value_ids[0] == def_at(fn, 0u));
  CHECK(s.variadic_arg_count == 2u);
  CHECK(s.variadic_arg_ids[0] == def_at(fn, 1u));
  CHECK(s.variadic_arg_ids[1] == def_at(fn, 2u));

  CHECK(attach_call_args_to_ssa(ssa_arena, fn, table) == HEX_OK);
  const IrInst& call = fn.insts[s.call_inst_id];
  CHECK(call.call_arg_cnt == 3u);
  CHECK(fn.call_args[call.call_arg_off + 0u] == def_at(fn, 0u));
  CHECK(fn.call_args[call.call_arg_off + 1u] == def_at(fn, 1u));
  CHECK(fn.call_args[call.call_arg_off + 2u] == def_at(fn, 2u));
}

static IrV2Result decompile_words(const uint32_t* prog, uint32_t count, const char* name,
                                  HexStatus expected = HEX_OK,
                                  IrV2OutputIntent intent = IrV2OutputIntent::Display,
                                  const SsaCallProtoLookup* protos = nullptr,
                                  const TilSymbolTable* symbols = nullptr,
                                  const hex::decompiler::UserDecompileContext* user = nullptr) {
  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.protos = protos;
  in.til_syms = symbols;
  in.user_ctx = user;
  in.words = prog;
  in.word_count = count;
  in.base_addr = kBase;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = intent;
  IrV2Result res{};
  const HexStatus actual = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  if (actual != expected) {
    std::fprintf(stderr, "%s: expected status %d, got %d (stage %d, unknown args %u)\n",
                 name, static_cast<int>(expected), static_cast<int>(actual),
                 static_cast<int>(res.failed_stage), res.validate.unknown_arg_count);
  }
  CHECK(actual == expected);
  return res;
}

// #10016: the recursive callee consumes X2 at entry and X1 in ADD.
// A preceding BL kills both. Their positions are known even at the end.
static void test_recursive_trailing_gp_holes() {
  const uint32_t words[] = {
      0xb4000102u, 0xa9bf7bfdu, 0x8b010000u, enc_bl(16),
      enc_movz_x(0, 5), enc_bl(-5), 0x91000400u, 0xa8c17bfdu, enc_ret(),
  };
  const auto d = decompile_words(words, 9, "rec_hole");
  CHECK(d.validate.ok && d.text);
  CHECK(std::strstr(d.text, "rec_hole(5, __unknown_gp, __unknown_gp)"));
  CHECK(d.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  const auto r = decompile_words(words, 9, "rec_hole", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  CHECK(!r.validate.ok && r.validate.unknown_arg_count > 0u);
}

// #10016: the base case returns incoming X19. X1 selects whether the
// next invocation receives the same X19 or 7. No other use keeps the PHI live.
static void test_recursive_saved_input() {
  const uint32_t words[] = {
      0xb4000160u, 0xa9be4ff4u, 0xa9017bfdu, 0xb4000041u, enc_movz_x(19, 7),
      0xd1000400u, enc_bl(-6), 0x91000400u, 0xa9417bfdu, 0xa8c24ff4u, enc_ret(),
      0xaa1303e0u, enc_ret(),
  };
  for (auto mode : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    const auto r = decompile_words(words, 13, "rec_saved", HEX_OK, mode);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "return in_x19;"));
    CHECK(std::strstr(r.text, "v1 = in_x19;") && std::strstr(r.text, "v1 = 7;"));
    CHECK(std::strstr(r.text, "rec_saved(a1 - 1, a2, v1)"));
    CHECK(!std::strstr(r.text, "__unknown_gp"));
  }
}

// #10016, idx 3253: a void recursive call followed by a use of X0
// must not become a C assignment of a void expression.
static void test_recursive_void_gp_use() {
  const uint32_t words[] = {0xa9bf7bfdu, enc_bl(-1), 0xa8c17bfdu, enc_b(48)};
  const auto d = decompile_words(words, 4, "rec_void");
  CHECK(d.validate.ok && d.validate.unresolved_post_call_gp && d.text);
  const char* body = std::strchr(d.text, '{');
  const char* call = body ? std::strstr(body, "rec_void();") : nullptr;
  CHECK(call && !std::strstr(body, "= rec_void("));
  CHECK(!std::strstr(call + 1, "rec_void("));
  CHECK(std::strstr(call, "__hex_unknown_post_call_x(0x100004, 0)"));
  CHECK(d.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN);
  const auto r = decompile_words(words, 4, "rec_void", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  CHECK(!r.validate.ok && r.validate.unresolved_post_call_gp);
}

// #10016, corpus 1338, 1481 and 2328. X0 remains live while
// another lane is tested or stored. One FCMP expands to several
// comparisons, all of which must read the very same snapshot.
static void test_display_post_call_scalar() {
  // REG-FCMP-VALUE-PREDICATE (#10223): EQ is one C comparison, so the lane is
  // read once in place. VS keeps the explicit four-way test and its snapshot.
  const uint32_t equal[] = {enc_bl(16), 0x1e202008u, 0x9a9f0000u, enc_ret()}; // fcmp s0,#0; csel x0,x0,xzr,eq
  const auto e = decompile_words(equal, 4u, "fp_equal");
  CHECK(e.validate.ok && e.validate.unresolved_post_call_fp && (e.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  CHECK(std::strstr(e.text, "extern float __hex_unknown_post_call_s("));
  const auto* e_call = std::strstr(e.text, "= sub_100040(");
  const auto* e_read = e_call ? std::strstr(e_call, "__hex_unknown_post_call_s(0x100000, 0) == 0.0f") : nullptr;
  CHECK(e_read && !std::strstr(e_read + 4, "__hex_unknown_post_call_s("));
  CHECK(!std::strstr(e_call + 3, "sub_100040("));
  decompile_words(equal, 4u, "fp_equal", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  const uint32_t cmp[] = {enc_bl(16), 0x1e202008u, 0x9a9f6000u, enc_ret()}; // fcmp s0,#0; csel x0,x0,xzr,vs
  const auto f = decompile_words(cmp, 4u, "fp_compare");
  CHECK(f.validate.ok && f.validate.unresolved_post_call_fp && (f.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  CHECK(std::strstr(f.text, "extern float __hex_unknown_post_call_s("));
  const auto* call = std::strstr(f.text, "= sub_100040(");
  const auto* value = call ? std::strstr(call, " = __hex_unknown_post_call_s(0x100000, 0);") : nullptr;
  CHECK(value && !std::strstr(value + 4, "__hex_unknown_post_call_s("));
  CHECK(std::strstr(value, "== 0.0f") && std::strstr(value, "< 0.0f") && std::strstr(value, "> 0.0f"));
  CHECK(!std::strstr(call + 3, "sub_100040("));
  decompile_words(cmp, 4u, "fp_compare", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  const uint32_t copy[] = {enc_bl(16), 0x1e604008u, 0xfd000268u, 0x91000400u, enc_ret()};
  const auto d = decompile_words(copy, 5u, "fp_copy");
  CHECK(d.validate.ok && d.validate.unresolved_post_call_fp && (d.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  CHECK(std::strstr(d.text, "extern double __hex_unknown_post_call_d("));
  CHECK(std::strstr(d.text, "*in_x19 = (double)__hex_unknown_post_call_d(0x100000, 0);") && std::strstr(d.text, " + 1;"));
  decompile_words(copy, 5u, "fp_copy", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  const uint32_t flags[] = {enc_bl(16), 0xf100011fu, 0x9a9f0000u, enc_ret()}; // cmp x8,#0
  const auto x = decompile_words(flags, 4u, "gp_cmp");
  CHECK(x.validate.ok && x.validate.unresolved_post_call_gp);
  CHECK(std::strstr(x.text, "v1 = sub_100040("));
  CHECK(std::strstr(x.text, "return (uint64_t)__hex_unknown_post_call_x(0x100000, 8) == 0 ? v1 : 0;"));
  decompile_words(flags, 4u, "gp_cmp", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // #10016. CMP X8,#1 followed by CSEL VS expands into multiple
  // NZCV expressions, all of which must read the same post-BL X8.
  const uint32_t overflow[] = {enc_bl(16), 0xf100051fu, 0x9a9f6000u, enc_ret()};
  const auto vs = decompile_words(overflow, 4u, "gp_overflow");
  CHECK(vs.validate.ok && vs.validate.unresolved_post_call_gp);
  const auto* snapshot = std::strstr(vs.text, " = __hex_unknown_post_call_x(0x100000, 8);");
  CHECK(snapshot && !std::strstr(snapshot + 4, "__hex_unknown_post_call_x("));
  CHECK(std::strstr(snapshot, " ? "));
  decompile_words(overflow, 4u, "gp_overflow", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // CMN X8,#1; B.CS needs X8 on both sides of the folded comparison.
  const uint32_t carry[] = {enc_bl(16), 0xb100051fu, 0x54000062u, enc_movz_x(0u, 7u),
                            enc_ret(), enc_movz_x(0u, 9u), enc_ret()};
  const auto cs = decompile_words(carry, 7u, "gp_carry");
  CHECK(cs.validate.unresolved_post_call_gp);
  CHECK(std::strstr(cs.text, "v2 = __hex_unknown_post_call_x(0x100000, 8);"));
  CHECK(std::strstr(cs.text, "if (v2 + (uint64_t)1 < v2)"));
  decompile_words(carry, 7u, "gp_carry", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // #10016, corpus 2522. Post-call D0 converted with FCVTZS stays Display-only.
  const uint32_t fcvtzs[] = {enc_bl(16), 0x9e780001u, 0x8b010000u, enc_ret()};
  const auto cvt = decompile_words(fcvtzs, 4u, "fp_fcvtzs");
  CHECK(cvt.validate.ok && cvt.validate.unresolved_post_call_fp &&
        (cvt.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  CHECK(std::strstr(cvt.text, "__hex_unknown_post_call_d(0x100000, 0)"));
  CHECK(std::strstr(cvt.text, "__hex_a64_fp_to_int("));
  decompile_words(fcvtzs, 4u, "fp_fcvtzs", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // #10016, corpus 2570/2792. Multiple same-block reads of post-call D0 share one snapshot.
  const uint32_t fmul[] = {enc_bl(16), 0x1e600801u, 0xfd000261u, 0x91000400u, enc_ret()};
  const auto sq = decompile_words(fmul, 5u, "fp_multi_use");
  CHECK(sq.validate.ok && sq.validate.unresolved_post_call_fp &&
        (sq.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  const auto* dsnap = std::strstr(sq.text, " = __hex_unknown_post_call_d(0x100000, 0);");
  CHECK(dsnap && !std::strstr(dsnap + 4, "__hex_unknown_post_call_d("));
  CHECK(std::strstr(dsnap, " * "));
  decompile_words(fmul, 5u, "fp_multi_use", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // #10016. Scalar FP PHI merges a known D0 edge with an unresolved post-call D0 edge.
  const uint32_t fp_phi[] = {0x1e6e1000u, 0xb4000040u, enc_bl(16), 0xfd000260u,
                             0x91000400u, enc_ret()};
  const auto fp_m = decompile_words(fp_phi, 6u, "fp_phi_post_call");
  CHECK(fp_m.validate.ok && fp_m.validate.unresolved_post_call_fp &&
        (fp_m.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  const auto* pbody = std::strchr(fp_m.text, '{');
  const auto* psnap = pbody ? std::strstr(pbody, "__hex_unknown_post_call_d(0x100008, 0)") : nullptr;
  CHECK(psnap && !std::strstr(psnap + 1, "__hex_unknown_post_call_d("));
  CHECK(std::strstr(pbody, "*in_x19 = "));
  decompile_words(fp_phi, 6u, "fp_phi_post_call", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // #10016, corpus 4280/4884. Post-call GP UDIV stays Display-only.
  const uint32_t udiv[] = {enc_bl(16), 0x9ad30908u, 0xf9000268u, enc_movz_x(0u, 1u), enc_ret()};
  const auto dv = decompile_words(udiv, 5u, "gp_udiv");
  CHECK(dv.validate.ok && dv.validate.unresolved_post_call_gp &&
        (dv.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  CHECK(std::strstr(dv.text, "__hex_unknown_post_call_x(0x100000, 8)"));
  CHECK(std::strstr(dv.text, " / "));
  decompile_words(udiv, 5u, "gp_udiv", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
}

// #10016: a branch can consume the post-call X8 even though its value is
// outside the standard result registers. Keep the original call and its use.
static void test_display_post_call_gp() {
  const uint32_t branch[] = {enc_bl(16), 0xD61F0100u};  // bl; br x8
  const uint32_t call[] = {enc_bl(16), 0xD63F0120u, enc_movz_x(0u, 1u), enc_ret()}; // bl; blr x9; mov x0,#1; ret
  for (bool tail : {true, false}) {
    const auto* prog = tail ? branch : call;
    const uint32_t count = tail ? 2u : 4u;
    const auto d = decompile_words(prog, count, "consume_gp");
    CHECK(d.validate.ok && d.validate.unresolved_post_call_gp);
    CHECK((d.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    const char* body = std::strchr(d.text, '{');
    CHECK(body && std::strstr(body, "sub_100040("));
    const auto* reg = std::strstr(body, "__hex_unknown_post_call_x(");
    CHECK(reg && std::strstr(reg, tail ? ", 8)" : ", 9)"));
    CHECK(!std::strstr(reg + 1, "__hex_unknown_post_call_x("));
    const auto r = decompile_words(prog, count, "consume_gp", HEX_ERR_UNSUPPORTED,
                                   IrV2OutputIntent::Recompile);
    CHECK(!r.validate.ok && r.validate.unhandled_op_count > 0u);
  }
  // A narrow store consumes only the low halfword of the unknown value.
  const uint32_t store[] = {enc_bl(16), 0x79000268u, enc_movz_x(0u, 1u), enc_ret()}; // strh w8,[x19]
  const auto stored = decompile_words(store, 4u, "store_gp");
  CHECK(stored.validate.ok && stored.validate.unresolved_post_call_gp);
  CHECK((stored.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  const char* dst = std::strstr(stored.text, "uint16_t* in_x19");
  CHECK(dst && std::strstr(dst, "*in_x19 = __hex_unknown_post_call_x(0x100000, 8);"));
  const auto strict = decompile_words(store, 4u, "store_gp", HEX_ERR_UNSUPPORTED,
                                      IrV2OutputIntent::Recompile);
  CHECK(!strict.validate.ok && strict.validate.unhandled_op_count > 0u);
  // Corpus 1439: a select between two post-call address expressions.
  uint32_t computed[] = {enc_bl(16), 0xd503201fu, 0x7100001fu, 0x8b0a0129u,
                         0x9a890108u, 0xd61f0100u}; // cmp w0,0; add x9,x9,x10; csel x8,x8,x9,eq; br x8
  const auto d = decompile_words(computed, 6u, "computed_branch");
  CHECK(d.validate.unresolved_post_call_gp && std::strstr(d.text, " ? "));
  CHECK(std::strstr(d.text, ", 8)") && std::strstr(d.text, ", 9)") && std::strstr(d.text, ", 10)"));
  decompile_words(computed, 6u, "computed_branch", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  computed[1] = 0xf9000268u; // str x8,[x19]: same input escapes through a store
  const auto shared = decompile_words(computed, 6u, "shared_branch");
  CHECK(shared.validate.unresolved_post_call_gp && (shared.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  const auto* x8 = std::strstr(shared.text, "v2 = (void*)__hex_unknown_post_call_x(0x100000, 8);");
  CHECK(x8 && !std::strstr(std::strchr(x8, ';'), "__hex_unknown_post_call_x(0x100000, 8)"));
  CHECK(std::strstr(x8, "*in_x19 = (uint64_t)v2;") && std::strstr(x8, " ? v2 : "));
  decompile_words(computed, 6u, "shared_branch", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // #10016. Show bit tests and shifts of a post-call scratch register
  // without treating it as an ABI return in executable C.
  for (const uint32_t op : {0xca000108u, 0xaa000108u, 0xd341fd08u, 0x9341fd08u}) {
    const uint32_t bits[] = {enc_bl(16), op, 0xf9000268u, enc_movz_x(0u, 1u), enc_ret()};
    const auto shown = decompile_words(bits, 5u, "scratch_bits");
    CHECK(shown.validate.unresolved_post_call_gp && std::strstr(shown.text, "*in_x19 = "));
    CHECK(std::strstr(shown.text, "__hex_unknown_post_call_x(0x100000, 8)"));
    decompile_words(bits, 5u, "scratch_bits", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  }
  // #10016, corpus 1007. Only the BL path has an unknown X8. A PHI
  // must read a single snapshot taken after that call.
  const uint32_t merged[] = {enc_movz_x(8u, 42u), 0xb4000040u, enc_bl(16), 0xf9000268u,
                             enc_movz_x(0u, 1u), enc_ret()};
  const auto phi = decompile_words(merged, 6u, "phi_gp");
  CHECK(phi.validate.ok && phi.validate.unresolved_post_call_gp);
  CHECK(phi.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN);
  const auto* body = std::strchr(phi.text, '{');
  const auto* call_site = body ? std::strstr(body, "sub_100048(") : nullptr;
  const auto* snap = call_site ? std::strstr(call_site, "__hex_unknown_post_call_x(0x100008, 8)") : nullptr;
  CHECK(snap && !std::strstr(snap + 1, "__hex_unknown_post_call_x("));
  CHECK(std::strstr(body, "42;") && std::strstr(body, "*in_x19 = "));
  decompile_words(merged, 6u, "phi_gp", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
  // A second use in a successor block reads the same snapshot, once named.
  const uint32_t split[] = {enc_bl(16), 0xf9000268u, 0xb4000040u, 0xf9000668u,
                            enc_movz_x(0u, 1u), enc_ret()};
  const auto across = decompile_words(split, 6u, "nonlocal_snapshot");
  CHECK(across.validate.unresolved_post_call_gp && (across.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN));
  const auto* once = std::strstr(across.text, "v2 = __hex_unknown_post_call_x(0x100000, 8);");
  CHECK(once && !std::strstr(once + 6, "__hex_unknown_post_call_x("));
  CHECK(std::strstr(once, "*in_x19 = v2;") && std::strstr(once, "in_x19[1] = v2;"));
  decompile_words(split, 6u, "nonlocal_snapshot", HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
}

// 13. A register hole can be AAPCS64 128-bit alignment. Retain the
// later values in SSA and do not accept a shortened C call.
static void test_unprototyped_args_preserve_aligned_register_hole() {
  const uint32_t prog[] = {
      enc_bl(16),            // x1 is call-clobbered
      enc_movz_x(0u, 0x55u),
      enc_movz_x(2u, 0x77u),
      enc_movz_x(3u, 0x88u),
      enc_bl(32),
      enc_ret(),
  };
  {
    hex::Arena arena;
    arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(arena, prog, 6u, kBase, &opts, &fn) == HEX_OK);
    const uint32_t id = call_at(fn, 4u);
    CHECK(id != kNoVal);
    const IrInst& c = fn.insts[id];
    CHECK(c.call_arg_cnt == 4u);
    CHECK(fn.call_args[c.call_arg_off + 1u] == kNoVal);
    const uint32_t lo = fn.call_args[c.call_arg_off + 2u];
    const uint32_t hi = fn.call_args[c.call_arg_off + 3u];
    CHECK(lo < fn.num_insts && !fn.insts[lo].dead && fn.insts[lo].imm == 0x77u);
    CHECK(hi < fn.num_insts && !fn.insts[hi].dead && fn.insts[hi].imm == 0x88u);
  }
  // #10016. Preserve later arguments without inventing a value for X1.
  {
    const IrV2Result res = decompile_words(prog, 6u, "aligned_hole_caller", HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(!str_contains(res.text, res.text_len, "?"));
    CHECK(str_contains(res.text, res.text_len, "extern volatile uint64_t __unknown_gp;"));
    CHECK(str_contains(res.text, res.text_len, "85, __unknown_gp, 119, 136") ||
          str_contains(res.text, res.text_len, "0x55, __unknown_gp, 0x77, 0x88"));
    CHECK(!str_contains(res.text, res.text_len, "0ULL"));
    // PR #10016 review (Cubic PRRT_kwDOTzQT387DPDPW / Kilo PRRT_kwDOTzQT387DPHDa /
    // HeyDeer PRRT_kwDOTzQT387DPBN5): Recompile mode MUST fail closed rather than
    // fabricating a 0ULL placeholder for an interior unknown register hole.
    const auto recompile = decompile_words(prog, 6u, "aligned_hole_caller",
                                          HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
    CHECK(!recompile.validate.ok && recompile.validate.unknown_arg_count > 0u);
    CHECK((recompile.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(recompile.text != nullptr && str_contains(recompile.text, recompile.text_len, "?"));
  }
  // Consecutive internal GP holes (x1, x2 clobbered; x0=0x55, x3=0x88):
  {
    const uint32_t dbl_hole[] = {
        enc_bl(16),            // x1, x2 are call-clobbered
        enc_movz_x(0u, 0x55u),
        enc_movz_x(3u, 0x88u),
        enc_bl(32),
        enc_ret(),
    };
    const IrV2Result r_disp = decompile_words(dbl_hole, 5u, "double_hole", HEX_OK);
    CHECK(r_disp.validate.ok && r_disp.text != nullptr && r_disp.text_len > 0u);
    CHECK((r_disp.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(!str_contains(r_disp.text, r_disp.text_len, "?"));
    CHECK(str_contains(r_disp.text, r_disp.text_len, "85, __unknown_gp, __unknown_gp, 136") ||
          str_contains(r_disp.text, r_disp.text_len, "0x55, __unknown_gp, __unknown_gp, 0x88"));
    CHECK(!str_contains(r_disp.text, r_disp.text_len, "0ULL"));
  }
  // Internal FP-bank hole (v4 clobbered outside HFA v0..v3; x0=0x55, d0=1.0, d5=2.0):
  // must preserve the FP argument bank and explicitly mark the hole.
  {
    const uint32_t fp_hole[] = {
        enc_bl(16),            // v4 is call-clobbered (outside HFA return regs v0..v3)
        enc_movz_x(0u, 0x55u),
        0x1E6E1000u,           // fmov d0, #1.0
        0x1E601005u,           // fmov d5, #2.0
        enc_bl(32),
        enc_ret(),
    };
    const IrV2Result r_fp = decompile_words(fp_hole, 6u, "fp_hole_caller", HEX_OK);
    CHECK(r_fp.validate.ok && r_fp.text != nullptr && r_fp.text_len > 0u);
    CHECK((r_fp.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(!str_contains(r_fp.text, r_fp.text_len, "?"));
    CHECK(!str_contains(r_fp.text, r_fp.text_len, "0ULL"));
    CHECK(str_contains(r_fp.text, r_fp.text_len, "extern volatile double __unknown_fp;"));
    CHECK(str_contains(r_fp.text, r_fp.text_len, "__unknown_fp, 2.0"));
    CHECK(!str_contains(r_fp.text, r_fp.text_len, "0.0, 2.0"));
  }
}

// 14. A q-register memory copy may also be an argument. Width alone
// is not evidence that the value should disappear from the call.
// Set x0 = 0 before ret so the enclosing function's return bank is
// unambiguously GP (orthogonal to NEG-C3-3 return-bank ambiguity).
static void test_unprototyped_args_preserve_q_candidate() {
  const uint32_t prog[] = {
      0x3DC00000u,  // ldr q0, [x0]
      0x3D800020u,  // str q0, [x1]
      enc_bl(16),
      enc_movz_x(0u, 0u),
      enc_ret(),
  };
  {
    hex::Arena arena;
    arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(arena, prog, 5u, kBase, &opts, &fn) == HEX_OK);
    const uint32_t id = call_at(fn, 2u);
    CHECK(id != kNoVal);
    const IrInst& c = fn.insts[id];
    CHECK((c.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u);
    bool kept = false;
    for (uint32_t k = 0u; k < c.call_arg_cnt; ++k) {
      const uint32_t v = fn.call_args[c.call_arg_off + k];
      if (v < fn.num_insts && !fn.insts[v].dead && fn.insts[v].width == 128u) kept = true;
    }
    CHECK(kept);
  }
  const IrV2Result res = decompile_words(prog, 5u, "qcopy_caller", HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.text != nullptr && std::strstr(res.text, "hex_vec128_t") != nullptr);
}

// #9993 review 4988092434: a known GP aggregate result still needs a
// return plan when the arguments are inferred. Only X0 is used, so the
// two-word case cannot reconstruct the aggregate from both X0 and X1.
static void test_gp_return_only_unplanned_aggregate() {
  const uint32_t prog[] = {enc_movz_x(0u, 7u), enc_bl(16), 0x91000400u, enc_ret()}; // add x0,x0,#1
  const MemberDesc members[] = {
      {"uint64_t", 64u, 8u, 0u, 8u, nullptr, 0u, 0u, 0u},
      {"uint64_t", 64u, 8u, 8u, 8u, nullptr, 0u, 0u, 0u},
  };
  for (uint32_t words : {1u, 2u}) {
    CallPrototype proto{};
    proto.has_return = true;
    proto.fixed_param_count = -1;
    proto.ret.type_name = words == 1u ? "struct One" : "struct Pair";
    proto.ret.bits = 64u * words;
    proto.ret.bytes = 8u * words;
    proto.ret.alignment = 8u;
    proto.ret.has_explicit_bytes = true;
    proto.ret.is_aggregate = TriBool::TRUE_VAL;
    proto.ret.has_layout = true;
    proto.ret.members = members;
    proto.ret.member_count = words;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena ssa, sites;
    ssa.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    sites.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaBuildOptions opts{};
    opts.preserve_unprototyped_call_args = true;
    SsaFunction fn{};
    CHECK(build_and_optimize_arm64_ssa(ssa, prog, 4u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, sites, &table) == HEX_OK);
    CHECK(table.count == 1u);
    const auto& site = table.sites[0];
    CHECK(site.has_proto && !site.has_arg_proto() && site.gp_return_only);
    CHECK(site.abi.ret.is_aggregate && site.abi.ret.reg_count == words);
    const auto strict = decompile_words(prog, 4u, "gp_struct", HEX_ERR_UNSUPPORTED,
                                        IrV2OutputIntent::Recompile, &lookup);
    CHECK(!strict.validate.ok && strict.validate.unhandled_op_count > 0u);
    // #9993 review 4988629040: a resolved selector proves neither a
    // scalar return nor a usable aggregate layout for Objective-C sugar.
    const TilAddrSymbol stub{kBase + 0x44u, "_objc_msgSend$foo", 17u};
    TilSymbolTable symbols{};
    symbols.addr_syms = &stub;
    symbols.addr_sym_count = 1u;
    static hex::decompiler::UserDecompileContext c_syntax{};
    c_syntax.objc_c_syntax = true;
    for (bool use_c : {false, true}) {
      const auto* user = use_c ? &c_syntax : nullptr;
      const auto objc = decompile_words(prog, 4u, "objc_struct", HEX_ERR_UNSUPPORTED,
                                        IrV2OutputIntent::Recompile, &lookup, &symbols, user);
      CHECK(!objc.validate.ok && objc.failed_stage == IRV2_VALIDATE);
      CHECK(objc.validate.unknown_arg_count > 0u);
      if (words == 1u) {
        CallPrototype integer = proto;
        integer.ret = t_int("uint64_t", 64u);
        SsaCallProtoLookup scalar_lookup{resolve_fixed, &integer};
        const auto scalar = decompile_words(prog, 4u, "objc_scalar", HEX_OK,
                                            IrV2OutputIntent::Recompile, &scalar_lookup, &symbols, user);
        CHECK(scalar.validate.ok && scalar.guessed_call_count > 0u);
        CHECK(str_contains(scalar.text, scalar.text_len, use_c ? "objc_msgSend(" : "foo]"));
      }
    }
  }
}

// #9993 review 4987848667. A declaration for X0 or X0:X1 alone says
// nothing about whether the callee needs the unresolved vector argument.
static void check_gp_return_only_simd_gap(const uint32_t* prog, uint32_t count, uint64_t target) {
  struct Result { uint64_t target; uint32_t bits; };
  for (uint32_t bits : {64u, 128u}) {
    Result result{target, bits};
    SsaCallProtoLookup lookup{[](void* user, uint64_t addr, uint32_t, CallPrototype* out) {
      const auto& r = *static_cast<const Result*>(user);
      if (addr != r.target) return false;
      *out = CallPrototype{};
      out->has_return = true;
      out->ret = t_int(r.bits == 64u ? "int64_t" : "__int128", r.bits);
      out->ret.alignment = r.bits / 8u;
      out->fixed_param_count = -1;
      return true;
    }, &result};
    if (target == kBase + 0x50u) {
      // #9993 review 4987848667, positive control for the join below.
      // Replace the clobbering BL with NOP. Both edges now deliver Q0.
      // Treating a GP result as an argument list used to pass the 128
      // bits in integer registers and reject this valid vector call.
      CHECK(count == 7u && prog[2] == enc_bl(20));
      const uint32_t kept[] = {prog[0], prog[1], 0xd503201fu, prog[3], prog[4], prog[5], prog[6]};
      const auto good = decompile_words(kept, 7u, "gp_with_q0", HEX_OK,
                                        IrV2OutputIntent::Recompile, &lookup);
      CHECK(good.validate.ok && good.validate.unknown_arg_count == 0u);
      // The arguments are still inferred, even though Q0 is available.
      CHECK(good.guessed_call_count == 1u && good.validate.annotated_arg_count == 0u);
      CHECK((good.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      CHECK(str_contains(good.text, good.text_len, bits == 64u
          ? "uint64_t (*)(uint64_t, hex_vec128_t))sub_100050)(7,"
          : "__int128 (*)(uint64_t, hex_vec128_t))sub_100050)(7,"));
    }
    const auto d = decompile_words(prog, count, "gp_only", HEX_OK, IrV2OutputIntent::Display, &lookup);
    CHECK(d.validate.ok && d.validate.unknown_arg_count > 0u);
    CHECK(d.validate.annotated_arg_count == d.validate.unknown_arg_count);
    CHECK(str_contains(d.text, d.text_len, "/* unresolved SIMD argument */"));
    CHECK((d.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    const auto r = decompile_words(prog, count, "gp_only", HEX_ERR_UNSUPPORTED,
                                   IrV2OutputIntent::Recompile, &lookup);
    // IRV2_VALIDATE may retain rejected text for diagnostics.
    CHECK(!r.validate.ok && r.failed_stage == IRV2_VALIDATE && r.loss_flags != 0u);
    CHECK(r.validate.annotated_arg_count == 0u);
    if (target == kBase + 0x50u) {
      CHECK(r.validate.unknown_arg_count > 0u);
      CHECK((r.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    }
  }
}

// #10016, reduced from corpus idx 1052. Q0 reaches the second BL on
// only one path. The other contains an opaque call that clobbers it.
static void test_missing_wide_candidate_at_join() {
  const uint32_t prog[] = {
      0x3DC00000u,  // ldr q0, [x0]
      0xB4000041u,  // cbz x1, next (independent of the load address)
      enc_bl(20),
      enc_movz_x(0u, 7u),
      enc_bl(16),
      enc_movz_x(0u, 0u),
      enc_ret(),
  };
  check_gp_return_only_simd_gap(prog, 7u, kBase + 0x50u);
  const auto disp = decompile_words(prog, 7u, "maybe_vector");
  CHECK(disp.validate.ok && disp.validate.unknown_arg_count > 0u);
  CHECK(disp.validate.unknown_arg_count == disp.validate.annotated_arg_count);
  CHECK((disp.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  CHECK(str_contains(disp.text, disp.text_len, "sub_100058("));
  CHECK(str_contains(disp.text, disp.text_len, "sub_100050(7 /* unresolved SIMD argument */)"));
  const auto rec = decompile_words(prog, 7u, "maybe_vector", HEX_ERR_UNSUPPORTED,
                                   IrV2OutputIntent::Recompile);
  CHECK(!rec.validate.ok && rec.validate.unknown_arg_count > 0u);
  CHECK(rec.validate.annotated_arg_count == 0u);
}

// 15. The stack area is an implicit input of an untyped call. An entry
// callee-saved register stored at the call SP may be the ninth argument.
static void test_unprototyped_call_may_read_saved_stack_argument() {
  const uint32_t prog[] = {
      enc_sub_sp(16u),
      0xAA1303E0u,  // mov x0, x19
      enc_movz_x(1u, 1u),
      enc_movz_x(2u, 2u),
      enc_movz_x(3u, 3u),
      enc_movz_x(4u, 4u),
      enc_movz_x(5u, 5u),
      enc_movz_x(6u, 6u),
      enc_movz_x(7u, 7u),
      enc_str_x_sp(19u, 0u),
      enc_bl(16),
      enc_add_sp(16u),
      enc_ret(),
  };
  {
    hex::Arena arena, site_arena;
    arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(arena, prog, 13u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, nullptr, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u);
    CHECK(!table.sites[0].has_proto && table.sites[0].unprototyped_stack_args_unknown);
  }
  {
    const auto res = decompile_words(prog, 13u, "saved_stack_arg_caller", HEX_OK,
                                     IrV2OutputIntent::Display);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(res.guessed_call_count > 0u);
    CHECK(!str_contains(res.text, res.text_len, "?"));
    CHECK(str_contains(res.text, res.text_len, "sub_"));
  }
  {
    // Guard (PR #10016 HeyDeer PRRT_kwDOTzQT387DPBN3 / Kilo PRRT_kwDOTzQT387DPHDZ):
    // Recompile mode must fail closed when outgoing stack arguments are unknown
    // rather than silently dropping stack arguments from the emitted C call.
    const auto res = decompile_words(prog, 13u, "saved_stack_arg_caller", HEX_ERR_UNSUPPORTED,
                                     IrV2OutputIntent::Recompile);
    CHECK(!res.validate.ok && res.validate.unknown_arg_count > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  }
}

static void test_tail_call_after_stack_restore() {
  const uint32_t prog[] = {
      enc_sub_sp(16u),
      enc_str_x_sp(19u, 0u),
      enc_add_sp(16u),
      enc_movz_x(0u, 7u),
      enc_b(32),
  };
  const IrV2Result res = decompile_words(prog, 5u, "restored_tail_call");
  CHECK(res.validate.ok && res.validate.unknown_arg_count == 0u);
}

static void test_overwritten_saved_stack_store() {
  const uint32_t caller[] = {
      enc_sub_sp(16u),
      enc_str_x_sp(19u, 0u),
      enc_str_x_sp(31u, 0u),
      enc_bl(32),
      enc_add_sp(16u),
      enc_ret(),
  };
  // F-04: forwarding unchanged incoming x0..x7 with an ordinary store at [sp, #0]
  // can pass [sp, #0] as the 9th stack argument, so record loss.
  const IrV2Result call = decompile_words(caller, 6u, "overwritten_stack_arg", HEX_OK);
  CHECK(call.validate.ok && call.text != nullptr && call.text_len > 0u);
  CHECK(call.guessed_call_count > 0u);
  CHECK((call.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  CHECK(str_contains(call.text, call.text_len, "sub_"));

  const uint32_t with_outgoing_stack_arg[] = {
      enc_sub_sp(16u),
      enc_movz_x(0u, 1u), enc_movz_x(1u, 2u),
      enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
      enc_movz_x(4u, 5u), enc_movz_x(5u, 6u),
      enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
      enc_str_x_sp(19u, 0u),
      enc_str_x_sp(31u, 0u),
      enc_bl(32),
      enc_add_sp(16u),
      enc_ret(),
  };
  const IrV2Result outgoing_arg = decompile_words(
      with_outgoing_stack_arg, 14u, "replacement_stack_arg", HEX_OK);
  CHECK(outgoing_arg.validate.ok && outgoing_arg.text != nullptr && outgoing_arg.text_len > 0u);
  CHECK(outgoing_arg.guessed_call_count > 0u);
  CHECK((outgoing_arg.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  CHECK(str_contains(outgoing_arg.text, outgoing_arg.text_len, "sub_"));

  const uint32_t reader[] = {
      enc_sub_sp(16u),
      enc_str_x_sp(19u, 0u),
      enc_movz_x(8u, 7u),
      enc_str_x_sp(8u, 0u),
      0xF94003E0u,  // ldr x0, [sp]
      enc_add_sp(16u),
      enc_ret(),
  };
  const IrV2Result read = decompile_words(reader, 7u, "overwritten_spill");
  CHECK(read.validate.ok);
  CHECK(!str_contains(read.text, read.text_len, "in_x19"));
}

// 16. The inline x0..x2 operands of an unprototyped call are a guessed list
// too. x1 is the entry x1 on one path and call-clobbered on the other: it is
// not set up for the tail call, so it must not keep that PHI alive.
static void test_unprototyped_inline_args_end_at_partly_clobbered_phi() {
  const uint32_t prog[] = {
      0xB4000042u,  // 0: cbz x2, 2
      enc_bl(16),   // 1: x1 is call-clobbered on this path
      enc_b(32),    // 2: unprototyped tail call
  };
  const IrV2Result res = decompile_words(prog, 3u, "phi_clobber_caller");
  CHECK(res.validate.ok);
  CHECK(res.validate.unhandled_op_count == 0u);
  CHECK(res.validate.unknown_arg_count == 0u);
}

// 17. Proven callee-saved spills and frame records are excluded from unprototyped stack arg suspicion,
// while unrestored/clobbered/data-read/escaped spills remain uncertain.
static void test_callee_saved_spills_and_counterexamples() {
  const auto enc_add_x_sp = [](uint32_t rd, uint32_t imm12) -> uint32_t {
    return 0x910003E0u | ((imm12 & 0xFFFu) << 10u) | (rd & 31u);
  };
  const auto enc_ldr_x_sp = [](uint32_t rt, uint32_t imm_bytes) -> uint32_t {
    return 0xF94003E0u | (((imm_bytes / 8u) & 0xFFFu) << 10u) | (rt & 31u);
  };
  const auto enc_stp_x_off = [](uint32_t rt, uint32_t rt2, int32_t imm_bytes) -> uint32_t {
    return 0xA90003E0u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
           ((rt2 & 31u) << 10u) | (rt & 31u);
  };
  const auto enc_ldp_x_off = [](uint32_t rt, uint32_t rt2, int32_t imm_bytes) -> uint32_t {
    return 0xA94003E0u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
           ((rt2 & 31u) << 10u) | (rt & 31u);
  };
  const auto enc_stp_d_pre = [](uint32_t dt, uint32_t dt2, int32_t imm_bytes) -> uint32_t {
    return 0x6D8003E0u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
           ((dt2 & 31u) << 10u) | (dt & 31u);
  };
  const auto enc_ldp_d_post = [](uint32_t dt, uint32_t dt2, int32_t imm_bytes) -> uint32_t {
    return 0x6CC003E0u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
           ((dt2 & 31u) << 10u) | (dt & 31u);
  };
  const auto enc_stp_q_pre = [](uint32_t qt, uint32_t qt2, int32_t imm_bytes) -> uint32_t {
    return 0xAD8003E0u | ((static_cast<uint32_t>(imm_bytes / 16) & 0x7Fu) << 15u) |
           ((qt2 & 31u) << 10u) | (qt & 31u);
  };
  const auto enc_ldp_q_post = [](uint32_t qt, uint32_t qt2, int32_t imm_bytes) -> uint32_t {
    return 0xACC003E0u | ((static_cast<uint32_t>(imm_bytes / 16) & 0x7Fu) << 15u) |
           ((qt2 & 31u) << 10u) | (qt & 31u);
  };

  // Positive: sub sp + offset stp x29, x30 + str x19 -> safe and clean C output.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 16),
        enc_str_x_sp(19u, 0u),
        enc_add_x_sp(29u, 16u),
        enc_movz_x(19u, 7u),
        enc_bl(16),
        enc_ldr_x_sp(19u, 0u),
        enc_ldp_x_off(29u, 30u, 16),
        enc_add_sp(32u),
        enc_ret(),
    };
    const IrV2Result res = decompile_words(prog, 10u, "offset_frame_spill");
    CHECK(res.validate.ok && res.validate.unknown_arg_count == 0u);
  }

  // Positive: FP stp d8, d9 across bl -> marked IR_MEM_CALLEE_SPILL, not stack_args_unknown.
  {
    const uint32_t prog[] = {
        enc_stp_d_pre(8u, 9u, -16),
        0x9E670008u,  // fmov d8, x0
        enc_bl(16),
        enc_ldp_d_post(8u, 9u, 16),
        enc_ret(),
    };
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 5u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, nullptr, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u && !table.sites[0].unprototyped_stack_args_unknown);
  }

  // Positive: SIMD stp q8, q9 across bl -> marked IR_MEM_CALLEE_SPILL, not stack_args_unknown.
  {
    const uint32_t prog[] = {
        enc_stp_q_pre(8u, 9u, -32),
        0x6F00E408u,  // movi v8.2d, #0
        enc_bl(16),
        enc_ldp_q_post(8u, 9u, 32),
        enc_ret(),
    };
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 5u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, nullptr, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u && !table.sites[0].unprototyped_stack_args_unknown);
  }

  // Loss-reporting counterexample: unrestored x19 at [sp, #0] before bl.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_str_x_sp(19u, 0u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    const IrV2Result res = decompile_words(prog, 5u, "unrestored_x19", HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK(res.guessed_call_count > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(str_contains(res.text, res.text_len, "in_x19"));
  }

  // PR #10016 / Cubic P1 (PRRT_kwDOTzQT387DPDPT): when an unprototyped call may
  // read outgoing stack arguments (full x0..x7 + stack store -> unresolved_saved_stack),
  // an ordinary IR_MEM_CALLEE_SPILL store must NOT be elided (unlike IR_MEM_FRAME_RECORD),
  // and Recompile mode MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        0xA9017BFDu,                   // stp x29, x30, [sp, #16]
        enc_str_x_sp(19u, 8u),         // str x19, [sp, #8] callee-saved spill
        enc_movz_x(8u, 77u),
        enc_str_x_sp(8u, 0u),          // str x8, [sp, #0] outgoing stack arg candidate
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        0xF94007F3u,                   // ldr x19, [sp, #8] restore x19
        0xA9417BFDu,                   // ldp x29, x30, [sp, #16] restore x29, x30
        enc_add_sp(32u),
        enc_ret(),
    };
    const IrV2Result disp = decompile_words(prog, 18u, "cubic_p1_spill_preserved",
                                            HEX_OK, IrV2OutputIntent::Display);
    CHECK(disp.validate.ok && disp.text != nullptr && disp.text_len > 0u);
    CHECK((disp.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(str_contains(disp.text, disp.text_len, "in_x19"));
    const IrV2Result rec = decompile_words(prog, 18u, "cubic_p1_spill_preserved",
                                           HEX_ERR_UNSUPPORTED, IrV2OutputIntent::Recompile);
    CHECK(!rec.validate.ok && rec.validate.unknown_arg_count > 0u);
  }
}

// 18. Full x0..x7 prefix distinguishes proven caller locals (L-after, L-escaped-ptr, L-gap)
// from real 9th/10th outgoing stack arguments.
static void test_full_gp_prefix_locals_vs_stack_args_e2e() {
  const auto enc_add_x_sp = [](uint32_t rd, uint32_t imm12) -> uint32_t {
    return 0x910003E0u | ((imm12 & 0xFFFu) << 10u) | (rd & 31u);
  };
  const auto enc_ldr_x_sp = [](uint32_t rt, uint32_t imm_bytes) -> uint32_t {
    return 0xF94003E0u | (((imm_bytes / 8u) & 0xFFFu) << 10u) | (rt & 31u);
  };

  // L-after: [sp, #0] reloaded by caller after bl.
  // PR #10016 review 047a99d6 / 4867976228: full x0..x7 prefix with ordinary
  // store at [sp, #0] and post-call reload (no SP escape) MUST report loss
  // without a prototype because an opaque callee may read/modify its incoming
  // stack-argument slot; a known 8-arg non-variadic prototype resolves cleanly.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 77u),
        enc_str_x_sp(8u, 0u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_ldr_x_sp(0u, 0u),
        enc_add_sp(16u),
        enc_ret(),
    };
    const IrV2Result res = decompile_words(prog, 15u, "l_after_caller", HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK(res.guessed_call_count > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(str_contains(res.text, res.text_len, "sub_"));

    TypeDesc args[8];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 8u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = 15u;
    in.base_addr = kBase;
    in.name = "l_after_caller_proto";
    in.name_len = 20u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.callee_name = fixed_callee_name;
    IrV2Result pres{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &pres) == HEX_OK);
    CHECK(pres.validate.ok && pres.validate.unknown_arg_count == 0u);
  }

  // The pointer at x7 does not prove that the same bytes are absent
  // from the opaque callee's outgoing stack argument area.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 77u),
        enc_str_x_sp(8u, 0u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u),
        enc_add_x_sp(7u, 0u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    const IrV2Result res = decompile_words(prog, 14u, "l_escaped_caller", HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK(res.guessed_call_count > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(str_contains(res.text, res.text_len, "sub_"));
  }

  // L-gap: store at [sp, #8] with uninitialized [sp, #0] -> F-02 loss reporting.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 77u),
        enc_str_x_sp(8u, 8u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    const IrV2Result res = decompile_words(prog, 14u, "l_gap_caller", HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK(res.guessed_call_count > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(str_contains(res.text, res.text_len, "sub_"));
  }

  // Counterexample: real 9th stack arg at [sp, #0] with post-call overwrite before ldr -> record loss.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 99u),
        enc_str_x_sp(8u, 0u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_movz_x(9u, 55u),
        enc_str_x_sp(9u, 0u),
        enc_ldr_x_sp(0u, 0u),
        enc_add_sp(16u),
        enc_ret(),
    };
    const IrV2Result res = decompile_words(prog, 17u, "real_9th_overwrite", HEX_OK);
    CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK(res.guessed_call_count > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(str_contains(res.text, res.text_len, "sub_"));
  }
}

// 19. Unbounded memory SSA (>300 disjoint stores) and >24-hop SP adjustment chain.
static void test_deep_sp_and_store_chain_call_args() {
  static uint32_t prog[450];
  uint32_t n = 0u;
  for (uint32_t i = 0u; i < 26u; ++i) prog[n++] = enc_sub_sp(16u);
  const uint32_t arg9_word = n;
  prog[n++] = enc_movz_x(8u, 0x123u);
  prog[n++] = enc_str_x_sp(8u, 0u);
  prog[n++] = enc_movz_x(9u, 0x456u);
  for (uint32_t i = 0u; i < 310u; ++i) prog[n++] = enc_str_x_sp(9u, 16u);
  for (uint32_t r = 0u; r < 8u; ++r) prog[n++] = enc_movz_x(r, r + 1u);
  prog[n++] = enc_bl(32);
  for (uint32_t i = 0u; i < 26u; ++i) prog[n++] = enc_add_sp(16u);
  prog[n++] = enc_ret();

  TypeDesc args[9];
  for (uint32_t i = 0u; i < 9u; ++i) args[i] = t_int("uint64_t", 64u);
  CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 9u;
  proto.fixed_param_count = -1;

  hex::Arena ssa_arena, site_arena;
  ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, n, kBase, &opts, &fn) == HEX_OK);

  SsaCallProtoLookup lookup{resolve_fixed, &proto};
  SsaCallAbiTable table{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table) == HEX_OK);
  CHECK(table.count == 1u && !table.sites[0].partial);
  CHECK(table.sites[0].arg_value_ids[8] == def_at(fn, arg9_word));
}

// 19. Non-Swift AAPCS64/Darwin GP returns use only x0..x1 (never x2..x3), so a
// trailing PHI joining a written x2 with a prior call's clobbered x2 is provably
// dead scratch and trims cleanly; under Swift ABI (which returns in x0..x3) and
// for non-Swift x1 (2-reg 128-bit GP return), the trailing hole stays fail-closed.
static void test_trailing_nonreturn_clobber_trim_aapcs64_vs_swift() {
  // if (x0) { mov x2, #7; str x2, [x1]; } else { bl helper; }
  // mov x0, #1; mov x1, #2; bl target; ret
  // At bl target: x0,x1 are written; x2 is PHI(7, OP_CALL_CLOBBER(helper, x2)).
  const uint32_t prog_x2[] = {
      0xB4000080u,            // 0: cbz x0, +16 (-> 4)
      enc_movz_x(2u, 7u),     // 1: mov x2, #7
      0xF9000022u,            // 2: str x2, [x1]
      0x14000002u,            // 3: b +8 (-> 5)
      enc_bl(64),             // 4: bl helper (clobbers x0..x7)
      enc_movz_x(0u, 1u),     // 5: mov x0, #1
      enc_movz_x(1u, 2u),     // 6: mov x1, #2
      enc_bl(128),            // 7: bl target
      enc_ret(),              // 8: ret
  };
  // Positive (AAPCS64 & DARWIN_ARM64): x2 is never a GP return reg -> trimmed to 2 args.
  for (int di = 0; di < 2; ++di) {
    const bool darwin = (di != 0);
    hex::Arena ssa_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.darwin_abi = darwin;
    opts.is_swift_abi = false;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog_x2, 9u, kBase, &opts, &fn) == HEX_OK);
    const uint32_t call_id = call_at(fn, 7u);
    CHECK(call_id != kNoVal);
    CHECK(fn.insts[call_id].call_arg_cnt == 2u);
    CHECK(fn.call_args[fn.insts[call_id].call_arg_off + 0u] != kNoVal);
    CHECK(fn.call_args[fn.insts[call_id].call_arg_off + 1u] != kNoVal);
  }
  // Negative (Swift ABI): x2 IS a possible Swift GP return reg (x0..x3) -> trailing hole preserved.
  {
    hex::Arena ssa_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.darwin_abi = true;
    opts.is_swift_abi = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog_x2, 9u, kBase, &opts, &fn) == HEX_OK);
    const uint32_t call_id = call_at(fn, 7u);
    CHECK(call_id != kNoVal);
    CHECK(fn.insts[call_id].call_arg_cnt == 3u);
    CHECK(fn.call_args[fn.insts[call_id].call_arg_off + 2u] == kNoVal);
  }
  // Negative (non-Swift x1): x1 CAN be the 2nd register of a 16-byte GP return -> stays hole.
  {
    const uint32_t prog_x1[] = {
        0xB4000080u,            // 0: cbz x0, +16 (-> 4)
        enc_movz_x(1u, 7u),     // 1: mov x1, #7
        0xF9000041u,            // 2: str x1, [x2]
        0x14000002u,            // 3: b +8 (-> 5)
        enc_bl(64),             // 4: bl helper (could return 16B struct in x0..x1)
        enc_movz_x(0u, 1u),     // 5: mov x0, #1
        enc_bl(128),            // 6: bl target
        enc_ret(),              // 7: ret
    };
    hex::Arena ssa_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.is_swift_abi = false;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog_x1, 8u, kBase, &opts, &fn) == HEX_OK);
    const uint32_t call_id = call_at(fn, 6u);
    CHECK(call_id != kNoVal);
    CHECK(fn.insts[call_id].call_arg_cnt == 2u);
    CHECK(fn.call_args[fn.insts[call_id].call_arg_off + 1u] == kNoVal);
  }
  // Positive (cascading trim): trimming x3 exposes unwritten clobbered x2 -> trims to 2 args.
  {
    const uint32_t prog_cascade[] = {
        0xB4000080u,            // 0: cbz x0, +16 (-> 4)
        enc_movz_x(3u, 9u),     // 1: mov x3, #9
        0xF9000023u,            // 2: str x3, [x1]
        0x14000002u,            // 3: b +8 (-> 5)
        enc_bl(64),             // 4: bl helper (clobbers x2, x3)
        enc_movz_x(0u, 1u),     // 5: mov x0, #1
        enc_movz_x(1u, 2u),     // 6: mov x1, #2
        enc_bl(128),            // 7: bl target
        enc_ret(),              // 8: ret
    };
    hex::Arena ssa_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.is_swift_abi = false;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog_cascade, 9u, kBase, &opts, &fn) == HEX_OK);
    const uint32_t call_id = call_at(fn, 7u);
    CHECK(call_id != kNoVal);
    CHECK(fn.insts[call_id].call_arg_cnt == 2u);
    CHECK(fn.call_args[fn.insts[call_id].call_arg_off + 0u] != kNoVal);
    CHECK(fn.call_args[fn.insts[call_id].call_arg_off + 1u] != kNoVal);
  }
}

// #10016 (Round 5 Agent H): a 128-bit post-call vector register read (STR Q or
// NEON consumer on V0..V7 after an unprototyped call) is an unresolved vector
// lane in Display mode, while Recompile and known-prototype calls fail closed.
static void test_display_post_call_vec128_q() {
  // Case 1: STR Q1, [X19] after unprototyped BL; GP return X0 = 1.
  {
    const uint32_t prog[] = {
        enc_bl(16),          // bl sub_100040 (clobbers v4)
        0x3D800264u,         // str q4, [x19]
        enc_movz_x(0u, 1u),  // mov x0, #1
        enc_ret(),
    };
    const auto disp = decompile_words(prog, 4u, "post_call_q_store");
    CHECK(disp.validate.ok && disp.validate.unresolved_post_call_fp);
    CHECK((disp.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(disp.text, disp.text_len,
                       "extern unsigned __int128 __hex_unknown_post_call_q(uint64_t call_pc, uint32_t reg);"));
    CHECK(str_contains(disp.text, disp.text_len, "__hex_unknown_post_call_q(0x100000, 4)"));

    // Negative control 1: Recompile mode must fail closed with no helper leak.
    const auto rec = decompile_words(prog, 4u, "post_call_q_store", HEX_ERR_UNSUPPORTED,
                                     IrV2OutputIntent::Recompile);
    CHECK(!rec.validate.ok && rec.validate.unhandled_op_count > 0u);
    CHECK(!rec.text || !str_contains(rec.text, rec.text_len, "__hex_unknown_post_call_q"));

    // Negative control 2: Known-prototype void call provably clobbers V4;
    // even Display mode must fail closed rather than treating it as unresolved.
    CallPrototype proto{};
    proto.has_args = true;
    proto.arg_count = 0u;
    proto.fixed_param_count = -1;
    proto.ret.type_name = "void";
    proto.ret.bits = 0u;
    proto.ret.bytes = 0u;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = 4u;
    in.base_addr = kBase;
    in.name = "post_call_q_known_void";
    in.name_len = 22u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Display;
    in.protos = &lookup;
    IrV2Result known{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &known);
    CHECK(st == HEX_ERR_UNSUPPORTED);
    CHECK(!known.validate.ok && known.validate.unhandled_op_count > 0u);
  }
  // Case 2: 128-bit NEON consumer (ADD V0.16B, V0.16B, V1.16B) after BL.
  {
    const uint32_t prog[] = {
        enc_bl(16),          // bl sub_100040 (clobbers v0, v4)
        0x4E248400u,         // add v0.16b, v0.16b, v4.16b
        0x3D800260u,         // str q0, [x19]
        enc_movz_x(0u, 1u),  // mov x0, #1
        enc_ret(),
    };
    const auto disp = decompile_words(prog, 5u, "post_call_q_neon");
    CHECK(disp.validate.ok && disp.validate.unresolved_post_call_fp);
    CHECK((disp.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    CHECK(str_contains(disp.text, disp.text_len, "__hex_unknown_post_call_q(0x100000, 4)"));
    const auto rec = decompile_words(prog, 5u, "post_call_q_neon", HEX_ERR_UNSUPPORTED,
                                     IrV2OutputIntent::Recompile);
    CHECK(!rec.validate.ok && rec.validate.unhandled_op_count > 0u);
  }
}

// #10016 (Round 5 Agent H): an unprototyped call with IR_CALL_ARG_UNPROTOTYPED_WIDE
// whose vector argument is narrowed during lowering (e.g. PHI of Q0 and D0)
// should be explicitly annotated as /* unresolved SIMD argument */ in Display
// mode while remaining fail-closed in Recompile mode.
static void test_display_narrowed_unprototyped_wide_simd_arg() {
  // #10016 (Round 5 Agent H, corpus idx 2576): an unprototyped call with
  // IR_CALL_ARG_UNPROTOTYPED_WIDE whose vector arg lowers without hex_vec128_t
  // must be annotated /* unresolved SIMD argument */ in Display mode while
  // remaining fail-closed in Recompile mode.
  const uint32_t prog[] = {
      0x6dbc23e9u, 0xa90157f6u, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu, 0xaa0803f3u, 0x4f00e402u, 0xad008902u,
      0x3d800102u, 0xbd400402u, 0x1e203848u, 0x1e202108u, 0x1e212801u, 0x540000adu, 0x1e211902u, 0x1e280048u,
      0x11000515u, 0x14000002u, 0x52800035u, 0xbd400002u, 0x1e203849u, 0x1e202128u, 0x5400018du, 0x1e211920u,
      0x1e24c000u, 0x1e2e1001u, 0x1e212800u, 0x1e380014u, 0x34000115u, 0x93407ea1u, 0xaa1303e0u, 0x97f1df64u,
      0x3dc00260u, 0x14000004u, 0x52800034u, 0x35ffff55u, 0x4f00e400u, 0x9e660000u, 0x4e183c08u, 0xcb000102u,
      0xf100045fu, 0x5400006bu, 0xaa1403e1u, 0x94479206u, 0x1b157e88u, 0x93407d01u, 0x91006260u, 0x94000027u,
      0xa9402668u, 0xeb09011fu, 0x54000320u, 0xf9400e6au, 0x510006abu, 0x1e220163u, 0x1e231900u, 0x5100068bu,
      0x1e220162u, 0x1e221921u, 0x1e220822u, 0x1e3c1004u, 0x1e240842u, 0x1e230803u, 0x1e240863u, 0x3940010bu,
      0x340000ebu, 0x1e204044u, 0x2c810d44u, 0x1e242824u, 0x5100056bu, 0x72001d7fu, 0x54ffff81u, 0x1e232803u,
      0x91000508u, 0xeb09011fu, 0x54fffea1u, 0xa9437bfdu, 0xa9424ff4u, 0xa94157f6u, 0x6cc423e9u, 0xd65f03c0u,
      0x14000001u, 0xaa0003f4u, 0xaa1303e0u, 0x97b401a8u, 0xaa1403e0u, 0x94478bf4u
  };
  const uint32_t n = static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0]));
  // The call at the join targets sub_100158.
  check_gp_return_only_simd_gap(prog, n, kBase + 0x158u);
  const auto disp = decompile_words(prog, n, "narrowed_wide_simd");
  CHECK(disp.validate.ok && disp.validate.unknown_arg_count > 0u);
  CHECK(disp.validate.unknown_arg_count == disp.validate.annotated_arg_count);
  CHECK((disp.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  CHECK(str_contains(disp.text, disp.text_len, "/* unresolved SIMD argument */"));

  // Negative control: Recompile mode must fail closed with zero annotations.
  const auto rec = decompile_words(prog, n, "narrowed_wide_simd", HEX_ERR_UNSUPPORTED,
                                   IrV2OutputIntent::Recompile);
  CHECK(!rec.validate.ok && rec.loss_flags != 0u && rec.text_len == 0u);
  CHECK(rec.validate.annotated_arg_count == 0u);
}

// Wave 2 (Track B1 + B2): narrow scalar stack arg resolution, return-only SRET_X8
// callee_unread_x8 suppression, in-frame return-only SRET_X8 offset binding in
// Recompile mode, and fail-closed unmapped BLR with x8.
static void test_wave2_stack_args_and_x8_sret() {
  const auto enc_str_w_sp = [](uint32_t rt, uint32_t imm_bytes) -> uint32_t {
    return 0xB90003E0u | (((imm_bytes / 4u) & 0xFFFu) << 10u) | (rt & 31u);
  };
  const auto enc_add_x_sp = [](uint32_t rd, uint32_t imm12) -> uint32_t {
    return 0x910003E0u | ((imm12 & 0xFFFu) << 10u) | (rd & 31u);
  };
  const auto enc_ldr_x_sp = [](uint32_t rt, uint32_t imm_bytes) -> uint32_t {
    return 0xF94003E0u | (((imm_bytes / 8u) & 0xFFFu) << 10u) | (rt & 31u);
  };
  const auto enc_blr = [](uint32_t rn) -> uint32_t {
    return 0xD63F0000u | ((rn & 31u) << 5u);
  };

  // 1a. Positive: narrow 4B STR W0, [sp, #0] for prototyped int32_t 9th stack arg.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 42u),
        enc_str_w_sp(8u, 0u),  // 4-byte store at [sp, #0]
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    TypeDesc args[9];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    args[8] = t_int("int32_t", 32u);
    args[8].is_signed = TriBool::TRUE_VAL;
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 9u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    for (IrV2OutputIntent intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      hex::Arena out_arena, scratch_arena;
      out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = 14u;
      in.base_addr = kBase;
      in.name = "narrow_stack_i32";
      in.name_len = 16u;
      in.abi_variant = Arm64AbiVariant::AAPCS64;
      in.output_intent = intent;
      in.protos = &lookup;
      in.callee_name = fixed_callee_name;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.validate.unknown_arg_count == 0u);
    }
  }

  // 1b. Negative: mismatched partial 4B store for a 16B stack struct MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 42u),
        enc_str_w_sp(8u, 0u),  // only 4 bytes written into a 16-byte struct slot
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    MemberDesc members[2] = {};
    members[0].type_name = "uint64_t";
    members[0].bits = 64u;
    members[0].bytes = 8u;
    members[0].byte_offset = 0u;
    members[0].alignment = 8u;
    members[1].type_name = "uint64_t";
    members[1].bits = 64u;
    members[1].bytes = 8u;
    members[1].byte_offset = 8u;
    members[1].alignment = 8u;
    TypeDesc big_struct{};
    big_struct.type_name = "struct Pair16";
    big_struct.bits = 128u;
    big_struct.bytes = 16u;
    big_struct.alignment = 8u;
    big_struct.is_aggregate = TriBool::TRUE_VAL;
    big_struct.members = members;
    big_struct.member_count = 2u;
    TypeDesc args[9];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    args[8] = big_struct;
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 9u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 14u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u && table.sites[0].partial && table.sites[0].arg_value_ids[8] == kNoVal);
  }

  // 2. Positive: direct call with add x8, sp, #off where callee_reads proves never_reads_gp(8)
  //    clears indirect_result_unknown even on return-only SRET_X8 prototype.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_add_x_sp(8u, 0u),
        enc_bl(16),
        enc_ldr_x_sp(0u, 0u),
        enc_add_sp(32u),
        enc_ret(),
    };
    MemberDesc members[3] = {};
    for (uint32_t k = 0u; k < 3u; ++k) {
      members[k].type_name = "uint64_t";
      members[k].bits = 64u;
      members[k].bytes = 8u;
      members[k].byte_offset = k * 8u;
      members[k].alignment = 8u;
    }
    TypeDesc sret_ty{};
    sret_ty.type_name = "struct Triple24";
    sret_ty.bits = 192u;
    sret_ty.bytes = 24u;
    sret_ty.alignment = 8u;
    sret_ty.is_aggregate = TriBool::TRUE_VAL;
    sret_ty.members = members;
    sret_ty.member_count = 3u;
    CallPrototype ret_only{};
    ret_only.has_return = true;
    ret_only.has_args = false;
    ret_only.ret = sret_ty;
    SsaCallProtoLookup lookup{resolve_fixed, &ret_only};

    const uint64_t callee_addr = kBase + 2u * 4u + 16u * 4u;
    Arm64CalleeReads cr{};
    cr.target = callee_addr;
    cr.reads = 0u;  // proves callee never reads x0..x8 or v0..v7
    cr.stack = false;

    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 6u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table,
                                     nullptr, true, nullptr, &cr, 1u) == HEX_OK);
    CHECK(table.count == 1u && table.sites[0].callee_unread_x8);
    CHECK(!table.sites[0].indirect_result_unknown);
  }

  // 3. Return-only SRET_X8 with in-frame add x8, sp, #off and no callee_reads proof:
  //    MUST set indirect_result_unknown AND compute indirect_result_offset < 0 in Recompile mode.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_add_x_sp(8u, 0u),
        enc_bl(16),
        enc_ldr_x_sp(0u, 0u),
        enc_add_sp(32u),
        enc_ret(),
    };
    MemberDesc members[3] = {};
    for (uint32_t k = 0u; k < 3u; ++k) {
      members[k].type_name = "uint64_t";
      members[k].bits = 64u;
      members[k].bytes = 8u;
      members[k].byte_offset = k * 8u;
      members[k].alignment = 8u;
    }
    TypeDesc sret_ty{};
    sret_ty.type_name = "struct Triple24";
    sret_ty.bits = 192u;
    sret_ty.bytes = 24u;
    sret_ty.alignment = 8u;
    sret_ty.is_aggregate = TriBool::TRUE_VAL;
    sret_ty.members = members;
    sret_ty.member_count = 3u;
    CallPrototype ret_only{};
    ret_only.has_return = true;
    ret_only.has_args = false;
    ret_only.ret = sret_ty;
    SsaCallProtoLookup lookup{resolve_fixed, &ret_only};

    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 6u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table,
                                     nullptr, true) == HEX_OK);
    CHECK(table.count == 1u && table.sites[0].indirect_result_unknown);
    CHECK(table.sites[0].indirect_result_offset < 0);
  }

  // 4. Negative: unmapped/indirect BLR with x8 stays fail-closed (unknown_arg_count > 0).
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_add_x_sp(8u, 0u),
        enc_blr(19u),
        enc_ldr_x_sp(0u, 0u),
        enc_add_sp(32u),
        enc_ret(),
    };
    const IrV2Result rec = decompile_words(prog, 6u, "unmapped_blr_x8", HEX_ERR_UNSUPPORTED,
                                           IrV2OutputIntent::Recompile);
    CHECK(!rec.validate.ok && rec.validate.unknown_arg_count > 0u);
    CHECK(rec.validate.annotated_arg_count == 0u);
  }

  // 5. Wave 4: actually exercise resolve_stack_arg_from_token narrow-scalar branch
  //    (expected_bytes == 8, scalar_bytes == 4, store_bytes == 4) via STR W8, [sp, #0]
  //    for a scalar arg whose ABI slot reports bytes == 8, bits == 32.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz_x(8u, 77u),
        enc_str_w_sp(8u, 0u),  // 4-byte store into 8-byte slot
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    TypeDesc args[9];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    args[8] = t_int("int32_t", 32u);
    args[8].is_signed = TriBool::TRUE_VAL;
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 9u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 14u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lookup, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u && !table.sites[0].partial && table.sites[0].arg_value_ids[8] != kNoVal);
  }

  // 6. Wave 4: actually exercise resolve_stack_arg_from_token wide-store branch
  //    (store_bytes == 8 > expected_bytes == 4) using DARWIN_ARM64 where an int32_t/uint32_t
  //    stack arg has expected_bytes == 4.
  //    (a) Positive: explicit OP_SEXT (LDR W8 + SXTW X8, W8) stored via STR X8, [sp, #0] at rel_off == 0.
  // #10244: SXTB, SXTH, UXTB and UXTH only preserve part of the low word.
  const uint32_t extensions[] = {0x93407D08u, 0x93401D08u, 0x93403D08u, 0xD3401D08u, 0xD3403D08u};
  for (const uint32_t ext : extensions) {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        0xB9400008u,           // ldr w8, [x0, #0] (32-bit GP value)
        ext,
        enc_str_x_sp(8u, 0u),  // 8-byte store covering [sp, #0..7]
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    TypeDesc args[9];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    args[8] = t_int("int32_t", 32u);
    args[8].is_signed = TriBool::TRUE_VAL;
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 9u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = false;  // preserve OP_SEXT node before folding
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 15u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, site_arena, &table) == HEX_OK);
    if (ext != 0x93407D08u) {
      CHECK(table.count == 1u && table.sites[0].partial);
      CHECK(table.sites[0].arg_value_ids[8] == kNoVal);
      continue;
    }
    CHECK(table.count == 1u && !table.sites[0].partial);
    CHECK(table.sites[0].abi.args[8].bytes == 4u);
    const uint32_t sv_id = table.sites[0].arg_value_ids[8];
    CHECK(sv_id != kNoVal && fn.insts[sv_id].width == 32u);
  }

  //    (b) Negative (fail-closed): non-extended 8-byte store (STR X0, [sp, #0]) for 4-byte stack arg.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_str_x_sp(0u, 0u),  // 8-byte raw OP_PARAM store covering 4-byte arg
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    TypeDesc args[9];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    args[8] = t_int("uint32_t", 32u);
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 9u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 13u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u && table.sites[0].abi.args[8].bytes == 4u);
    CHECK(table.sites[0].partial && table.sites[0].arg_value_ids[8] == kNoVal);
  }

  //    (c) Negative (fail-closed): non-zero rel_off (10th int32_t arg at [sp, #4] covered by 8B STR X8, [sp, #0]).
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        0xB9400008u,           // ldr w8, [x0, #0]
        0x93407D08u,           // sxtw x8, w8 (OP_SEXT 64 <- 32)
        enc_str_x_sp(8u, 0u),  // covers [sp, #0..7], so args[9] at [sp, #4] has rel_off == 4
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    TypeDesc args[10];
    for (uint32_t k = 0u; k < 8u; ++k) args[k] = t_int("uint64_t", 64u);
    args[8] = t_int("int32_t", 32u);
    args[8].is_signed = TriBool::TRUE_VAL;
    args[9] = t_int("int32_t", 32u);
    args[9].is_signed = TriBool::TRUE_VAL;
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = 10u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = false;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, 15u, kBase, &opts, &fn) == HEX_OK);
    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, site_arena, &table) == HEX_OK);
    CHECK(table.count == 1u && table.sites[0].abi.args[9].stack_offset == 4u);
    CHECK(table.sites[0].abi.args[9].bytes == 4u);
    CHECK(table.sites[0].partial && table.sites[0].arg_value_ids[9] == kNoVal);
  }
}

int main() {
  test_wave2_stack_args_and_x8_sret();
  test_trailing_nonreturn_clobber_trim_aapcs64_vs_swift();
  test_callee_saved_spills_and_counterexamples();
  test_full_gp_prefix_locals_vs_stack_args_e2e();
  test_deep_sp_and_store_chain_call_args();
  test_unprototyped_inline_args_end_at_partly_clobbered_phi();
  test_unprototyped_args_preserve_aligned_register_hole();
  test_unprototyped_args_preserve_q_candidate();
  test_recursive_trailing_gp_holes();
  test_recursive_saved_input();
  test_recursive_void_gp_use();
  test_display_post_call_gp();
  test_display_post_call_scalar();
  test_display_post_call_vec128_q();
  test_display_narrowed_unprototyped_wide_simd_arg();
  test_gp_return_only_unplanned_aggregate();
  test_missing_wide_candidate_at_join();
  test_unprototyped_call_may_read_saved_stack_argument();
  test_tail_call_after_stack_restore();
  test_overwritten_saved_stack_store();
  test_unprototyped_6_gp_args();
  test_mixed_gp_fp_8_args();
  test_multi_reg_int128_and_hfa4();
  test_stack_args_9th_10th_and_tailcall();
  test_resident_ir_5_plus_args();
  test_decompile_int128_c_output();
  test_decompile_stack_arg_9th_c_output();
  test_decompile_unprototyped_5_gp_args_c_output();
  test_decompile_zero_arg_proto_no_spurious_params();
  test_variadic_proto_binding_and_call_args();
  test_prototyped_1arg_no_spurious_params_and_stdint_header();
  test_spilled_array_base_load_typed_ptr();
  std::printf("test_ir_call_args_native: %u checks passed\n", g_checks);
  return 0;
}
