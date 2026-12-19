// PR #9993 remaining-audit lane C1: executable evidence for historical audit
// hunks in cpp/src/decompiler/ir/** (semantic ledger rows listed per test).
// Every check drives production code (decoder, SSA builder, call ABI binder,
// SSA type propagation); nothing is re-implemented here.

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>

#include "../include/hex_abi.hpp"
#include "../src/abi/arm64_abi_classifier.hpp"
#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_decompile.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"
#include "../src/decompiler/ir/ir_ssa_call_abi.hpp"
#include "../src/decompiler/ir/ir_ssa_types.hpp"
#include "../src/decompiler/ir/ir_type_env.hpp"
#include "../src/decompiler/ir/ir_types.hpp"

using namespace hex::decompiler::ir;
using hex::abi::Arm64AbiVariant;
using hex::abi::CallPrototype;
using hex::abi::RegBank;
using AbiRegRef = hex::abi::RegRef;
using hex::abi::TriBool;
using hex::abi::TypeDesc;

namespace {

uint32_t g_checks = 0u;
#define CHECK(c)                                                          \
  do {                                                                    \
    if (!(c)) std::fprintf(stderr, "CHECK failed at line %d: %s\n", __LINE__, #c); \
    assert(c);                                                            \
    ++g_checks;                                                           \
  } while (0)

constexpr uint64_t kBase = 0x100000ULL;
constexpr uint32_t kRet = 0xD65F03C0u;
constexpr uint32_t kMovX0_1 = 0xD2800020u;  // mov x0, #1

alignas(16) uint8_t g_ssa_buf[8u * 1024u * 1024u];
alignas(16) uint8_t g_site_buf[2u * 1024u * 1024u];
alignas(16) uint8_t g_out_buf[1024u * 1024u];
alignas(16) uint8_t g_scratch_buf[2u * 1024u * 1024u];

uint64_t pc_of(uint32_t idx) { return kBase + 4ULL * idx; }

uint32_t inst_at(const SsaFunction& fn, uint32_t idx, IrOp op) {
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].pc == pc_of(idx) && fn.insts[i].op == op) return i;
  }
  return kNoVal;
}

void build_ssa(hex::Arena& arena, const uint32_t* words, uint32_t n, bool optimize, SsaFunction* fn) {
  arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  *fn = SsaFunction{};
  SsaBuildOptions opts{};
  opts.run_optimize = optimize;
  CHECK(build_and_optimize_arm64_ssa(arena, words, n, kBase, &opts, fn) == HEX_OK);
}

// ---------------------------------------------------------------------------
// Rows 51 (B4) / 52 (B6) / 53 (B6): arm64_decode PAC and BTI encodings.
// The B4/B6 base decoder rejected every word below (DEC_INVALID); the current
// decoder must decode the key-B zero-modifier branches with their exact role,
// treat BTI as a landing pad, and keep every other PAC/AUT form opaque (raw
// word) so that downstream stages fail closed instead of guessing semantics.
// Encodings B6 decoded as DEC_PAC but that have no consumer (PACM, ERETAA/B,
// RETA*SPPC*, PACI*SPPC, LDRAA/LDRAB) must stay rejected end to end: B6's SSA
// lifted any unrecognised DEC_PAC subop through its authenticated-tailcall
// branch, which would turn LDRAA (a load) into a tail call.
// ---------------------------------------------------------------------------
void test_pac_decode_rows_51_52_53() {
  struct Expect {
    uint32_t w;
    uint8_t subop;
    uint8_t rd, rn, rm;
    bool tailcall;
  };
  const Expect pac[] = {
      {0xD61F0C3Fu, PAC_BRABZ, 0u, 1u, 0u, true},    // BRABZ x1   (row 51: bit 10 = key B)
      {0xD63F0C3Fu, PAC_BLRABZ, 0u, 1u, 0u, false},  // BLRABZ x1
      {0xD61F083Fu, PAC_BRAAZ, 0u, 1u, 0u, true},    // BRAAZ x1   (control: key A unchanged)
      {0xD63F083Fu, PAC_BLRAAZ, 0u, 1u, 0u, false},  // BLRAAZ x1
      {0xD503231Fu, PAC_DATA_Z, 30u, 31u, 0u, false},  // PACIAZ
      {0xD503235Fu, PAC_DATA_Z, 30u, 31u, 0u, false},  // PACIBZ
      {0xD503239Fu, PAC_DATA_Z, 30u, 31u, 0u, false},  // AUTIAZ
      {0xD50323DFu, PAC_DATA_Z, 30u, 31u, 0u, false},  // AUTIBZ
      {0xD503211Fu, PAC_DATA, 17u, 16u, 0u, false},    // PACIA1716
      {0xD503215Fu, PAC_DATA, 17u, 16u, 0u, false},    // PACIB1716
      {0xD503219Fu, PAC_DATA, 17u, 16u, 0u, false},    // AUTIA1716
      {0xD50321DFu, PAC_DATA, 17u, 16u, 0u, false},    // AUTIB1716
      {0xDAC10020u, PAC_DATA, 0u, 1u, 0u, false},      // PACIA x0, x1
      {0xDAC11C20u, PAC_DATA, 0u, 1u, 0u, false},      // AUTDB x0, x1
      {0xDAC123E0u, PAC_DATA_Z, 0u, 31u, 0u, false},   // PACIZA x0
      {0xDAC13FE0u, PAC_DATA_Z, 0u, 31u, 0u, false},   // AUTDZB x0
      {0x9AC23020u, PAC_GA, 0u, 1u, 2u, false},        // PACGA x0, x1, x2
  };
  for (const Expect& e : pac) {
    DecInsn d{};
    CHECK(decode_arm64_word(e.w, 0x1000u, 0x1000u, 64u, &d));
    CHECK(d.kind == DEC_PAC && d.subop == e.subop && d.imm_u == e.w);
    CHECK(d.rn == e.rn && d.rm == e.rm);
    if (e.subop == PAC_DATA || e.subop == PAC_DATA_Z || e.subop == PAC_GA) CHECK(d.rd == e.rd);
    CHECK(((d.flags & DEC_FLAG_TAILCALL) != 0u) == e.tailcall);
  }
  // BTI / BTI c / BTI j / BTI jc are landing pads (B6 BTI hunk).
  for (uint32_t w : {0xD503241Fu, 0xD503245Fu, 0xD503249Fu, 0xD50324DFu}) {
    DecInsn d{};
    CHECK(decode_arm64_word(w, 0x1000u, 0x1000u, 64u, &d) && d.kind == DEC_NOP);
  }
  // B6-only decodes without any consumer: rejected by the decoder and by the
  // complete pipeline (no silent NOP, load or tail call).
  const uint32_t rejected[] = {
      0xD50324FFu,  // PACM
      0xD69F0BFFu, 0xD69F0FFFu,  // ERETAA / ERETAB
      0xD65F0BE5u, 0xD65F0FE5u,  // RETAASPPCR / RETABSPPCR x5
      0x5500003Fu, 0x5520003Fu,  // RETAASPPC / RETABSPPC
      0xDAC1A3FEu, 0xDAC1A7FEu,  // PACIASPPC / PACIBSPPC
      0xF8200420u, 0xF8A00420u, 0xF8200C20u, 0xF8600C20u,  // LDRAA / LDRAB (offset, pre-index)
  };
  for (uint32_t w : rejected) {
    DecInsn d{};
    CHECK(!decode_arm64_word(w, 0x1000u, 0x1000u, 64u, &d) && d.kind == DEC_INVALID);
    const uint32_t words[] = {kMovX0_1, w, kRet};
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_out_buf, sizeof(g_out_buf));
    scratch_arena.init_fixed(g_scratch_buf, sizeof(g_scratch_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 3u;
    in.base_addr = 0x2000u;
    in.name = "pac_reject";
    in.name_len = 10u;
    IrV2Result out{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out) == HEX_ERR_UNSUPPORTED);
  }
}

// ---------------------------------------------------------------------------
// Row 72 (B9, ir_ssa.cpp DEC_SIMD_BINOP read width).
// Regression ID PR9993-B9-72. Input: BL; ADD V0.8B, V8.8B, V8.8B; RET.
// A 64-bit NEON operation reads only d8, which AAPCS64 preserves across calls
// (CLOBBER_KEEP_LO64), so its source must be the pre-call v8 value. The B9
// base read every DEC_SIMD_BINOP operand as 128 bits and saw the call clobber.
// Control: the Q-form (128-bit) read must still see the clobber.
// ---------------------------------------------------------------------------
void test_simd_binop_read_width_row_72() {
  for (int q = 0; q < 2; ++q) {
    const uint32_t add = q ? 0x4E288500u : 0x0E288500u;  // ADD V0.{16B,8B}, V8, V8
    DecInsn d{};
    CHECK(decode_arm64_word(add, pc_of(1u), kBase, 3u, &d));
    CHECK(d.kind == DEC_SIMD_BINOP && d.width == (q ? 128u : 64u));
    const uint32_t words[] = {0x94000004u, add, kRet};  // BL +16; ADD; RET
    hex::Arena arena;
    SsaFunction fn{};
    build_ssa(arena, words, 3u, false, &fn);
    const uint32_t op = inst_at(fn, 1u, OP_NEON_INTRINSIC);
    CHECK(op != kNoVal);
    const IrInst& ins = fn.insts[op];
    CHECK(ins.src0 != kNoVal && ins.src0 < fn.num_insts && ins.src1 == ins.src0);
    const IrInst& src = fn.insts[ins.src0];
    if (q) {
      CHECK(src.op == OP_CALL_CLOBBER && src.subop == CLOBBER_KEEP_LO64);
    } else {
      CHECK(src.op != OP_CALL_CLOBBER);
      CHECK((src.op == OP_PARAM || src.op == OP_CALLEE_SAVED) && src.reg_class == REG_CLASS_VEC &&
            src.imm == 8u);
    }
  }
}

// ---------------------------------------------------------------------------
// Rows 74 (B5) / 75 (B7) / 76 (B8) / 77 (B8): ir_ssa_call_abi guards.
// ---------------------------------------------------------------------------
TypeDesc t_i64() {
  TypeDesc t{};
  t.type_name = "int64_t";
  t.bits = 64u;
  t.bytes = 8u;
  t.is_signed = TriBool::TRUE_VAL;
  return t;
}
TypeDesc t_void() {
  TypeDesc t{};
  t.type_name = "void";
  t.is_void = true;
  return t;
}

struct ProtoBox {
  CallPrototype proto;
};
bool resolve_box(void* user, uint64_t, uint32_t, CallPrototype* out) {
  *out = static_cast<ProtoBox*>(user)->proto;
  return true;
}

void test_call_abi_rows_74_75_76_77() {
  // Null instruction storage (B7): no dereference, explicit status.
  {
    SsaFunction empty{};
    hex::Arena site;
    site.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaCallAbiTable t{};
    CHECK(materialize_ssa_call_sites(empty, Arm64AbiVariant::AAPCS64, nullptr, site, &t) == HEX_OK);
    CHECK(t.count == 0u && t.sites == nullptr);
    empty.num_insts = 3u;
    CHECK(materialize_ssa_call_sites(empty, Arm64AbiVariant::AAPCS64, nullptr, site, &t) ==
          HEX_ERR_INVALID_ARG);
    CHECK(find_call_defined_value(empty, 0u, AbiRegRef{RegBank::GP, 0u}) == kNoVal);
  }

  // mov x0,#1 ; bl +16 ; ret
  const uint32_t prog[] = {kMovX0_1, 0x94000004u, kRet};
  hex::Arena arena;
  SsaFunction fn{};
  build_ssa(arena, prog, 3u, false, &fn);
  const uint32_t call = inst_at(fn, 1u, OP_CALL);
  CHECK(call != kNoVal);
  CHECK(find_call_defined_value(fn, call, AbiRegRef{RegBank::GP, 0u}) == call);
  // Banks other than GP/FP never name a call-defined value (B5/B7).
  CHECK(find_call_defined_value(fn, call, AbiRegRef{static_cast<RegBank>(3), 0u}) == kNoVal);
  CHECK(find_call_defined_value(fn, call, AbiRegRef{static_cast<RegBank>(3), 1u}) == kNoVal);
  uint32_t x1_def = find_call_defined_value(fn, call, AbiRegRef{RegBank::GP, 1u});
  CHECK(x1_def != kNoVal && fn.insts[x1_def].op == OP_CALL_CLOBBER);

  ProtoBox box{};
  SsaCallProtoLookup lookup{resolve_box, &box};
  hex::Arena site;

  // Return-only prototype (B8): bind the return, bind no argument, stay partial.
  box.proto = CallPrototype{};
  box.proto.has_return = true;
  box.proto.ret = t_i64();
  box.proto.fixed_param_count = -1;
  site.init_fixed(g_site_buf, sizeof(g_site_buf));
  SsaCallAbiTable t{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, site, &t) == HEX_OK);
  CHECK(t.count == 1u);
  CHECK(t.sites[0].has_proto && t.sites[0].arg_count == 0u && t.sites[0].partial);
  CHECK(t.sites[0].ret_value_count == 1u && t.sites[0].ret_value_ids[0] == call);
  CHECK(t.sites[0].swift_error_value_id == kNoVal);  // clear_site (row 76/77)

  // #9993 B8 + #10016: an explicit two-piece return does not establish
  // the argument list. Bind both values without treating it as an FP result.
  box.proto.ret.type_name = "__int128";
  box.proto.ret.bits = 128u;
  box.proto.ret.bytes = box.proto.ret.alignment = 16u;
  site.init_fixed(g_site_buf, sizeof(g_site_buf));
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, site, &t) == HEX_OK);
  CHECK(t.count == 1u && t.sites[0].has_proto && t.sites[0].partial);
  CHECK(t.sites[0].arg_count == 0u && !t.sites[0].ret_only_bound);
  CHECK(t.sites[0].ret_value_count == 2u && t.sites[0].ret_value_ids[0] == call);
  CHECK(t.sites[0].ret_value_ids[1] == x1_def);

  // Swift throwing void call (B5/B8): the error register is bound or the site
  // is partial; it is never silently treated as preserved.
  box.proto = CallPrototype{};
  box.proto.has_args = true;
  box.proto.has_return = true;
  box.proto.ret = t_void();
  box.proto.swift_throws = true;
  box.proto.fixed_param_count = -1;
  site.init_fixed(g_site_buf, sizeof(g_site_buf));
  t = SsaCallAbiTable{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_SWIFT_ARM64, &lookup, site, &t) == HEX_OK);
  CHECK(t.count == 1u && t.sites[0].has_proto);
  CHECK(t.sites[0].abi.ret.swift_throws && t.sites[0].abi.ret.swift_error_reg == 21u);
  const uint32_t ev = t.sites[0].swift_error_value_id;
  CHECK(ev == find_call_defined_value(fn, call, AbiRegRef{RegBank::GP, 21u}));
  if (ev == kNoVal) {
    CHECK(t.sites[0].partial);
  } else {
    CHECK(fn.insts[ev].op == OP_CALL_CLOBBER && fn.insts[ev].src0 == call && fn.insts[ev].imm == 21u);
  }

  // Missing call snapshots (B7 find_snapshot guard): partial, no dereference.
  {
    SsaFunction nosnap = fn;
    nosnap.call_snaps = nullptr;
    box.proto = CallPrototype{};
    const TypeDesc arg = t_i64();
    box.proto.args = &arg;
    box.proto.arg_count = 1u;
    box.proto.has_args = true;
    box.proto.fixed_param_count = -1;
    site.init_fixed(g_site_buf, sizeof(g_site_buf));
    t = SsaCallAbiTable{};
    CHECK(materialize_ssa_call_sites(nosnap, Arm64AbiVariant::DARWIN_ARM64, &lookup, site, &t) == HEX_OK);
    CHECK(t.count == 1u && t.sites[0].partial && t.sites[0].arg_value_ids[0] == kNoVal);
  }

  // Dead call (B5/B7/B8): neither a site nor a call-defined value.
  fn.insts[call].dead = 1u;
  CHECK(find_call_defined_value(fn, call, AbiRegRef{RegBank::GP, 0u}) == kNoVal);
  CHECK(find_call_defined_value(fn, call, AbiRegRef{RegBank::GP, 1u}) == kNoVal);
  site.init_fixed(g_site_buf, sizeof(g_site_buf));
  t = SsaCallAbiTable{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, site, &t) == HEX_OK);
  CHECK(t.count == 0u);
  fn.insts[call].dead = 0u;
  // Dead clobber: not returned as the call-defined value.
  fn.insts[x1_def].dead = 1u;
  CHECK(find_call_defined_value(fn, call, AbiRegRef{RegBank::GP, 1u}) == kNoVal);
  fn.insts[x1_def].dead = 0u;
}

// ---------------------------------------------------------------------------
// Rows 78 (B8) / 79 (B9): ir_ssa_types negation of a constant byte offset.
// Regression ID PR9993-B8-78. Input: mov x1,#INT64_MIN ; ldr x4,[x0] ;
// sub x2,x0,x1 ; ldr x3,[x2] ; str x0,[x2] ; ret. `-const_val` on INT64_MIN
// is signed-overflow UB in decompose_addr and in the pointer-arithmetic
// transfer; the current code refuses to decompose that offset. Run under
// `--sanitize` (CXX=g++ on hosts without the clang ASan runtime): removing
// either INT64_MIN guard makes UBSan halt here (lane C1 mutation evidence).
// ---------------------------------------------------------------------------
void test_ssa_types_int64_min_offset_rows_78_79() {
  const uint32_t prog[] = {0xD2F00001u, 0xF9400004u, 0xCB010002u, 0xF9400043u, 0xF9000040u, kRet};
  // 0 mov x1,#INT64_MIN; 1 ldr x4,[x0] (x0 is a pointer); 2 sub x2,x0,x1;
  // 3 ldr x3,[x2]; 4 str x0,[x2]; 5 ret
  for (int optimize = 0; optimize < 2; ++optimize) {
    hex::Arena arena;
    SsaFunction fn{};
    build_ssa(arena, prog, 6u, optimize != 0, &fn);
    if (!optimize) {
      const uint32_t sub = inst_at(fn, 2u, OP_SUB);
      CHECK(sub != kNoVal);
      const uint32_t c = fn.insts[sub].src1;
      CHECK(c < fn.num_insts && fn.insts[c].op == OP_CONST && fn.insts[c].imm == 0x8000000000000000ULL);
    }
    static uint8_t res_buf[1u << 20u];
    static uint8_t scr_buf[1u << 20u];
    hex::Arena res, scr;
    res.init_fixed(res_buf, sizeof(res_buf));
    scr.init_fixed(scr_buf, sizeof(scr_buf));
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    TypePropStats stats{};
    CHECK(propagate_ssa_types(fn, env, res, scr, &map, nullptr, &stats) == HEX_OK);
    CHECK(map.value_count == fn.num_insts);
  }
}

// #9993 B4/69 + B7/70: switch cases occupy the PHI-argument pool even
// when all case values map to a single deduplicated successor. A back
// edge to the entry also has a virtual (caller) PHI input.
void test_switch_with_entry_phis_rows_69_70() {
  static uint32_t targets[65536];
  const uint32_t words[] = {0x94000008u, 0xD61F0260u, kRet};  // call; switch (x19); return
  for (bool loop : {false, true}) {
    for (bool optimize : {false, true}) {
      for (uint32_t n : {1u, 420u, 524u, 525u, 65535u, 65536u}) {
        for (uint32_t i = 0; i < n; ++i) targets[i] = loop ? 0u : 2u;
        hex::Arena arena;
        arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
        SsaSwitchHint hint{};
        hint.br_word_idx = 1;
        hint.target_idxs = targets;
        hint.target_count = n;
        SsaBuildOptions opts{};
        opts.switch_hint_count = 1;
        opts.switch_hints = &hint;
        opts.run_optimize = optimize;
        SsaFunction fn{};
        const auto status = build_and_optimize_arm64_ssa(arena, words, 3, kBase, &opts, &fn);
        if (n > UINT16_MAX) {
          CHECK(status == HEX_ERR_RESOURCE_LIMIT);
          continue;
        }
        CHECK(status == HEX_OK);
        CHECK(fn.num_edges == 1 && fn.terms[0].op == TERM_SWITCH);
        CHECK(fn.switch_target_counts[0] == n && fn.num_phi_args <= fn.phi_arg_cap);
        const auto id = inst_at(fn, 1u, OP_SWITCH);
        CHECK(id < fn.num_insts);
        const auto& sw = fn.insts[id];
        CHECK(sw.phi_cnt == n && sw.phi_off + n == fn.num_phi_args);
        CHECK((sw.phi_off > 0) == loop);
        const int32_t dest = loop ? 0 : 1;
        for (uint32_t k : {0u, n / 2, n - 1}) {
          const auto& label = fn.switch_targets[0][k];
          CHECK(label.value == k && label.target_block == dest);
          const auto& arg = fn.phi_args[sw.phi_off + k];
          CHECK(arg.pred_blk == k && arg.val == static_cast<uint32_t>(dest));
        }
      }
    }
  }
}

}  // namespace

int main() {
  test_switch_with_entry_phis_rows_69_70();
  test_pac_decode_rows_51_52_53();
  test_simd_binop_read_width_row_72();
  test_call_abi_rows_74_75_76_77();
  test_ssa_types_int64_min_offset_rows_78_79();
  std::printf("[PASS] test_pr9993_lane_c1_ir_native (%u checks)\n", g_checks);
  return 0;
}
