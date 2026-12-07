#include "decompiler/ir/ir_decompile.hpp"
// W2a: caller-side ARM64 call ABI binding on the SSA IR.
// Every assertion checks exact SSA value ids: the expected id is the instruction
// emitted for the defining ARM64 word (located by its pc), not "any non-kNoVal".

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>

#include "../include/hex_abi.hpp"
#include "../src/abi/arm64_abi_classifier.hpp"
#include "../src/decompiler/ir/ir_call_abi.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"
#include "../src/decompiler/ir/ir_ssa_call_abi.hpp"
#include "../src/decompiler/ir/ir_sp_analysis.hpp"
#include "../src/decompiler/ir/ir_types.hpp"

using namespace hex::decompiler::ir;
using hex::abi::Arm64AbiVariant;
using hex::abi::CallPrototype;
using hex::abi::MemberDesc;
using hex::abi::TriBool;
using hex::abi::TypeDesc;
using hex::decomp::ir::CallArgBindingKind;
using hex::decomp::ir::CallReturnKind;

static uint32_t g_checks = 0u;
#define CHECK(c)   \
  do {             \
    assert(c);     \
    ++g_checks;    \
  } while (0)

static constexpr uint64_t kBase = 0x100000ULL;

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------
static inline uint32_t enc_ret() { return 0xD65F03C0u; }
static inline uint32_t enc_movz(uint32_t rd, uint32_t imm16) {
  return 0xD2800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}
static inline uint32_t enc_bl(int32_t delta_words) {
  return 0x94000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}
static inline uint32_t enc_blr(uint32_t rn) { return 0xD63F0000u | ((rn & 31u) << 5u); }
// FMOV Dd, Xn
static inline uint32_t enc_fmov_d_x(uint32_t d, uint32_t n) { return 0x9E670000u | ((n & 31u) << 5u) | (d & 31u); }

static inline uint64_t pc_of(uint32_t word_idx) { return kBase + 4ULL * word_idx; }
static inline uint64_t bl_target(uint32_t word_idx, int32_t delta) {
  return pc_of(word_idx) + static_cast<uint64_t>(static_cast<int64_t>(delta) * 4);
}

// Highest-id non-PHI instruction emitted for the word at `word_idx` (= its result def).
static uint32_t def_at(const SsaFunction& fn, uint32_t word_idx) {
  const uint64_t pc = pc_of(word_idx);
  uint32_t found = kNoVal;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].op == OP_PHI) continue;
    if (fn.insts[i].pc == pc) found = i;
  }
  return found;
}

// The OP_CALL / OP_ICALL emitted for the word at `word_idx`.
static uint32_t call_at(const SsaFunction& fn, uint32_t word_idx) {
  const uint64_t pc = pc_of(word_idx);
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].pc == pc && (fn.insts[i].op == OP_CALL || fn.insts[i].op == OP_ICALL)) return i;
  }
  return kNoVal;
}

// ---------------------------------------------------------------------------
// Prototypes
// ---------------------------------------------------------------------------
static TypeDesc t_int(const char* name, uint32_t bits) {
  TypeDesc t{};
  t.type_name = name;
  t.bits = bits;
  t.bytes = bits / 8u;
  t.is_signed = TriBool::TRUE_VAL;
  return t;
}
static TypeDesc t_ptr(const char* name) {
  TypeDesc t{};
  t.type_name = name;
  t.bits = 64u;
  t.bytes = 8u;
  t.is_pointer = TriBool::TRUE_VAL;
  return t;
}
static TypeDesc t_double() {
  TypeDesc t{};
  t.type_name = "double";
  t.bits = 64u;
  t.bytes = 8u;
  return t;
}

static CallPrototype make_proto(const TypeDesc* args, uint32_t n) {
  CallPrototype p{};
  p.args = args;
  p.arg_count = n;
  p.has_args = true;
  p.fixed_param_count = -1;
  return p;
}

struct ProtoEntry {
  uint64_t target;   // 0 matches OP_ICALL
  CallPrototype proto;
};
struct ProtoTable {
  const ProtoEntry* entries;
  uint32_t count;
  uint32_t calls_seen;
};

static bool resolve_proto(void* user, uint64_t target, uint32_t call_inst_id, CallPrototype* out) {
  (void)call_inst_id;
  ProtoTable* t = static_cast<ProtoTable*>(user);
  ++t->calls_seen;
  for (uint32_t i = 0u; i < t->count; ++i) {
    if (t->entries[i].target == target) {
      *out = t->entries[i].proto;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
static uint8_t g_ssa_buf[4u * 1024u * 1024u];
static uint8_t g_site_buf[2u * 1024u * 1024u];

struct Built {
  hex::Arena ssa_arena;
  hex::Arena site_arena;
  SsaFunction fn;
  SsaCallAbiTable table;
};

static void build(Built& b, const uint32_t* words, uint32_t n, bool optimize, Arm64AbiVariant variant,
                  ProtoTable* protos, uint8_t* ssa_buf = g_ssa_buf, size_t ssa_cap = sizeof(g_ssa_buf),
                  uint8_t* site_buf = g_site_buf, size_t site_cap = sizeof(g_site_buf)) {
  b.ssa_arena.init_fixed(ssa_buf, ssa_cap);
  b.site_arena.init_fixed(site_buf, site_cap);
  b.fn = SsaFunction{};
  SsaBuildOptions opts{};
  opts.run_optimize = optimize;
  CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words, n, kBase, &opts, &b.fn) == HEX_OK);
  SsaCallProtoLookup lookup{resolve_proto, protos};
  b.table = SsaCallAbiTable{};
  CHECK(materialize_ssa_call_sites(b.fn, variant, protos ? &lookup : nullptr, b.site_arena, &b.table) == HEX_OK);
}

static void check_unused_args_unbound(const SsaCallSite& s) {
  for (uint32_t a = s.arg_count; a < hex::abi::kMaxClassifierArgs; ++a) CHECK(s.arg_value_ids[a] == kNoVal);
}

// ---------------------------------------------------------------------------
// 1. Three int args: x0..x2 bound, int return = call value.
// ---------------------------------------------------------------------------
static void test_three_int_args(bool optimize) {
  const int32_t delta = 0x40;
  const uint32_t prog[] = {
      enc_movz(0u, 0x111u),  // 0
      enc_movz(1u, 0x222u),  // 1
      enc_movz(2u, 0x333u),  // 2
      enc_bl(delta),         // 3
      enc_ret(),             // 4
  };
  const uint64_t tgt = bl_target(3u, delta);
  const TypeDesc args[3] = {t_int("int32_t", 32u), t_int("int64_t", 64u), t_ptr("char *")};
  ProtoEntry e{tgt, make_proto(args, 3u)};
  e.proto.has_return = true;
  e.proto.ret = t_int("int32_t", 32u);
  ProtoTable pt{&e, 1u, 0u};

  Built b;
  build(b, prog, 5u, optimize, Arm64AbiVariant::DARWIN_ARM64, &pt);
  const uint32_t call = call_at(b.fn, 3u);
  CHECK(call != kNoVal && b.fn.insts[call].op == OP_CALL);
  CHECK(b.table.count == 1u);
  CHECK(pt.calls_seen == 1u);
  const SsaCallSite& s = b.table.sites[0];
  CHECK(s.call_inst_id == call);
  CHECK(s.target == tgt);
  CHECK(s.has_proto);
  CHECK(!s.partial);
  CHECK(s.arg_count == 3u);
  const uint32_t v0 = def_at(b.fn, 0u), v1 = def_at(b.fn, 1u), v2 = def_at(b.fn, 2u);
  CHECK(b.fn.insts[v0].op == OP_CONST && b.fn.insts[v0].imm == 0x111u);
  CHECK(b.fn.insts[v1].op == OP_CONST && b.fn.insts[v1].imm == 0x222u);
  CHECK(b.fn.insts[v2].op == OP_CONST && b.fn.insts[v2].imm == 0x333u);
  CHECK(s.arg_value_ids[0] == v0);
  CHECK(s.arg_value_ids[1] == v1);
  CHECK(s.arg_value_ids[2] == v2);
  // Must agree with the call's own x0..x2 operands.
  CHECK(b.fn.insts[call].src0 == v0 && b.fn.insts[call].src1 == v1 && b.fn.insts[call].src2 == v2);
  CHECK(s.abi.args[0].ir_value_id == v0 && s.abi.args[2].ir_value_id == v2);
  CHECK(s.abi.args[0].kind == CallArgBindingKind::REG);
  check_unused_args_unbound(s);
  CHECK(s.sret_value_id == kNoVal);
  CHECK(s.abi.ret.kind == CallReturnKind::GPR1);
  CHECK(s.ret_value_count == 1u);
  CHECK(s.ret_value_ids[0] == call);
  CHECK(s.abi.ret.ir_value_ids[0] == call);
  CHECK(s.ret_value_ids[1] == kNoVal);

  // Type adapter.
  IrCallSiteMeta meta[2];
  const char* names[1] = {"callee3"};
  CHECK(build_type_call_site_meta(b.table, names, meta, 2u) == 1u);
  CHECK(meta[0].inst_id == call);
  CHECK(meta[0].callee_name == names[0]);
  CHECK(meta[0].arg_count == 3u);
  CHECK(meta[0].arg_ssa_ids[0] == v0 && meta[0].arg_ssa_ids[1] == v1 && meta[0].arg_ssa_ids[2] == v2);
  for (uint32_t a = 3u; a < HEX_TIL1_MAX_ARITY; ++a) CHECK(meta[0].arg_ssa_ids[a] == kNoVal);
  CHECK(build_type_call_site_meta(b.table, nullptr, meta, 0u) == 0u);
}

// ---------------------------------------------------------------------------
// 2. Five int args: x3, x4 bound through the pre-call register state.
// ---------------------------------------------------------------------------
static void test_five_int_args(bool optimize) {
  const int32_t delta = 0x80;
  const uint32_t prog[] = {
      enc_movz(4u, 0x504u),  // 0  x4 first (out of order)
      enc_movz(0u, 0x500u),  // 1
      enc_movz(1u, 0x501u),  // 2
      enc_movz(3u, 0x503u),  // 3
      enc_movz(2u, 0x502u),  // 4
      enc_movz(9u, 0x999u),  // 5  unrelated register
      enc_bl(delta),         // 6
      enc_ret(),             // 7
  };
  const uint64_t tgt = bl_target(6u, delta);
  const TypeDesc args[5] = {t_int("int64_t", 64u), t_int("int64_t", 64u), t_int("int64_t", 64u),
                            t_int("int64_t", 64u), t_int("int32_t", 32u)};
  ProtoEntry e{tgt, make_proto(args, 5u)};
  ProtoTable pt{&e, 1u, 0u};

  Built b;
  build(b, prog, 8u, optimize, Arm64AbiVariant::AAPCS64, &pt);
  const uint32_t call = call_at(b.fn, 6u);
  CHECK(b.table.count == 1u);
  const SsaCallSite& s = b.table.sites[0];
  CHECK(s.call_inst_id == call);
  CHECK(s.has_proto && !s.partial);
  CHECK(s.arg_count == 5u);
  CHECK(s.arg_value_ids[0] == def_at(b.fn, 1u));
  CHECK(s.arg_value_ids[1] == def_at(b.fn, 2u));
  CHECK(s.arg_value_ids[2] == def_at(b.fn, 4u));
  CHECK(s.arg_value_ids[3] == def_at(b.fn, 3u));
  CHECK(s.arg_value_ids[4] == def_at(b.fn, 0u));
  CHECK(b.fn.insts[s.arg_value_ids[3]].imm == 0x503u);
  CHECK(b.fn.insts[s.arg_value_ids[4]].imm == 0x504u);
  CHECK(s.abi.args[3].regs[0].index == 3u && s.abi.args[4].regs[0].index == 4u);
  check_unused_args_unbound(s);
  // Void return.
  CHECK(s.abi.ret.kind == CallReturnKind::VOID);
  CHECK(s.ret_value_count == 0u && s.ret_value_ids[0] == kNoVal);
}

// ---------------------------------------------------------------------------
// 3. printf-like variadic on Darwin: anonymous args go to the stack -> partial.
// ---------------------------------------------------------------------------
static void test_variadic_darwin() {
  const int32_t delta = 0x100;
  const uint32_t prog[] = {
      enc_movz(0u, 0x700u),  // 0  fmt
      enc_movz(1u, 0x701u),  // 1  (Darwin: anon int is NOT passed in x1)
      enc_bl(delta),         // 2
      enc_ret(),             // 3
  };
  const uint64_t tgt = bl_target(2u, delta);
  TypeDesc args[2] = {t_ptr("const char *"), t_int("int32_t", 32u)};
  args[1].variadic_param = true;
  ProtoEntry e{tgt, make_proto(args, 2u)};
  e.proto.variadic = true;
  e.proto.fixed_param_count = 1;
  e.proto.has_return = true;
  e.proto.ret = t_int("int32_t", 32u);
  ProtoTable pt{&e, 1u, 0u};

  Built b;
  build(b, prog, 4u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
  const uint32_t call = call_at(b.fn, 2u);
  CHECK(b.table.count == 1u);
  const SsaCallSite& s = b.table.sites[0];
  CHECK(s.call_inst_id == call);
  CHECK(s.has_proto);
  CHECK(s.partial);
  CHECK(s.arg_count == 2u);
  CHECK(s.abi.args[0].kind == CallArgBindingKind::REG);
  CHECK(s.arg_value_ids[0] == def_at(b.fn, 0u));
  CHECK(s.abi.args[1].kind == CallArgBindingKind::STACK);
  CHECK(s.arg_value_ids[1] == kNoVal);          // never bound to x1
  CHECK(s.arg_value_ids[1] != def_at(b.fn, 1u));
  CHECK(s.arg_piece_value_ids[1][0] == kNoVal);
  CHECK(s.ret_value_count == 1u && s.ret_value_ids[0] == call);

  // The same prototype on AAPCS64 passes the anonymous int in x1.
  Built b2;
  pt.calls_seen = 0u;
  build(b2, prog, 4u, false, Arm64AbiVariant::AAPCS64, &pt);
  const SsaCallSite& s2 = b2.table.sites[0];
  // The classifier keeps AAPCS64 anonymous-arg facts partial; the binding itself is exact.
  CHECK(s2.abi.partial && s2.partial);
  CHECK(s2.abi.args[1].kind == CallArgBindingKind::REG);
  CHECK(s2.arg_value_ids[1] == def_at(b2.fn, 1u));
}

// An adjacent 32-bit local does not prove another Darwin argument.
static void test_darwin_variadic_local_is_not_an_argument() {
  const int32_t delta = 0x100;
  const uint32_t prog[] = {
      0xd10043ffu, enc_movz(0u, 0x700u), enc_movz(1u, 3u),
      0xb90003e1u, enc_movz(2u, 7u), 0xb9000be2u,
      enc_bl(delta), 0x910043ffu, enc_ret(),
  };
  TypeDesc args[2] = {t_ptr("const char *"), t_int("int32_t", 32u)};
  args[1].variadic_param = true;
  ProtoEntry e{bl_target(6u, delta), make_proto(args, 2u)};
  e.proto.variadic = true;
  e.proto.fixed_param_count = 1;
  e.proto.has_return = true;
  e.proto.ret = t_int("int32_t", 32u);
  ProtoTable pt{&e, 1u, 0u};
  Built b;
  build(b, prog, 9u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
  CHECK(b.table.count == 1u);
  const SsaCallSite& site = b.table.sites[0];
  CHECK(site.has_proto && site.arg_count == 2u);
  CHECK(site.arg_value_ids[1] != kNoVal);
  CHECK(site.variadic_extent_unknown && site.partial);
  CHECK(site.variadic_arg_count == 0u);
}

// Inferred anonymous GP and FP arguments cannot be ordered from register banks.
static void test_variadic_mixed_bank_order() {
  const int32_t delta = 0x100;
  const uint32_t prog[] = {
      enc_movz(0u, 0x700u),
      enc_movz(9u, 0x3ff0u),
      enc_fmov_d_x(0u, 9u),
      enc_movz(1u, 7u),
      enc_bl(delta),
      enc_ret(),
  };
  TypeDesc args[1] = {t_ptr("const char *")};
  ProtoEntry e{bl_target(4u, delta), make_proto(args, 1u)};
  e.proto.variadic = true;
  e.proto.fixed_param_count = 1;
  e.proto.has_return = true;
  e.proto.ret = t_int("int32_t", 32u);
  ProtoTable pt{&e, 1u, 0u};
  Built b;
  build(b, prog, 6u, false, Arm64AbiVariant::AAPCS64, &pt);
  CHECK(b.table.count == 1u);
  const SsaCallSite& site = b.table.sites[0];
  CHECK(site.has_proto && site.partial && site.variadic_order_unknown);
  CHECK(site.variadic_arg_count == 2u);
  CHECK(site.variadic_arg_ids[0] == def_at(b.fn, 3u));
  CHECK(site.variadic_arg_ids[1] == def_at(b.fn, 2u));
}

// ---------------------------------------------------------------------------
// 4. Two doubles / HFA {double,double}: d0, d1 bound.
// ---------------------------------------------------------------------------
static void test_doubles_and_hfa() {
  const int32_t delta = 0x200;
  const uint32_t prog[] = {
      enc_movz(9u, 0x3FF0u),     // 0
      enc_movz(10u, 0x4000u),    // 1
      enc_fmov_d_x(0u, 9u),      // 2  d0 := x9
      enc_fmov_d_x(1u, 10u),     // 3  d1 := x10
      enc_bl(delta),             // 4  f(double, double)
      enc_bl(delta + 4),         // 5  g(struct HFA_double_2) -> double
      enc_ret(),                 // 6
  };
  const uint64_t tgt_f = bl_target(4u, delta);
  const uint64_t tgt_g = bl_target(5u, delta + 4);

  const TypeDesc dd[2] = {t_double(), t_double()};
  static const MemberDesc hm[2] = {
      {"double", 64u, 8u, 0u, 8u, nullptr, 0u, 1u, 0u},
      {"double", 64u, 8u, 8u, 8u, nullptr, 0u, 1u, 0u},
  };
  TypeDesc hfa{};
  hfa.type_name = "struct HFA_double_2";
  hfa.bits = 128u;
  hfa.bytes = 16u;
  hfa.alignment = 8u;
  hfa.element_bits = 64u;
  hfa.is_hfa = TriBool::TRUE_VAL;
  hfa.is_aggregate = TriBool::TRUE_VAL;
  hfa.has_layout = true;
  hfa.members = hm;
  hfa.member_count = 2u;

  ProtoEntry e[2] = {{tgt_f, make_proto(dd, 2u)}, {tgt_g, make_proto(&hfa, 1u)}};
  e[1].proto.has_return = true;
  e[1].proto.ret = t_double();
  ProtoTable pt{e, 2u, 0u};

  Built b;
  build(b, prog, 7u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
  const uint32_t d0 = def_at(b.fn, 2u), d1 = def_at(b.fn, 3u);
  CHECK(d0 != kNoVal && d1 != kNoVal && d0 != d1);
  CHECK(b.table.count == 2u);

  const SsaCallSite& f = b.table.sites[0];
  CHECK(f.call_inst_id == call_at(b.fn, 4u));
  CHECK(f.has_proto && !f.partial);
  CHECK(f.arg_count == 2u);
  CHECK(f.abi.args[0].regs[0].bank == hex::abi::RegBank::FP && f.abi.args[0].regs[0].index == 0u);
  CHECK(f.abi.args[1].regs[0].bank == hex::abi::RegBank::FP && f.abi.args[1].regs[0].index == 1u);
  CHECK(f.arg_value_ids[0] == d0);
  CHECK(f.arg_value_ids[1] == d1);

  // g: f clobbers v0..v7 (W1 OP_CALL_CLOBBER), so g's HFA pieces are f's post-call v0/v1.
  const uint32_t fcall = call_at(b.fn, 4u), gcall = call_at(b.fn, 5u);
  const uint32_t fv0 = find_call_defined_value(b.fn, fcall, hex::abi::RegRef{hex::abi::RegBank::FP, 0u});
  const uint32_t fv1 = find_call_defined_value(b.fn, fcall, hex::abi::RegRef{hex::abi::RegBank::FP, 1u});
  CHECK(fv0 != kNoVal && fv1 != kNoVal && fv0 != fv1 && fv0 != d0 && fv1 != d1);
  CHECK(b.fn.insts[fv0].op == OP_CALL_CLOBBER && b.fn.insts[fv0].src0 == fcall);
  const SsaCallSite& g = b.table.sites[1];
  CHECK(g.call_inst_id == gcall);
  CHECK(g.has_proto);
  CHECK(g.arg_count == 1u);
  CHECK(g.abi.args[0].reg_count == 2u);
  CHECK(g.arg_value_ids[0] == fv0);
  CHECK(g.arg_piece_value_ids[0][0] == fv0);
  CHECK(g.arg_piece_value_ids[0][1] == fv1);
  CHECK(g.arg_piece_value_ids[0][2] == kNoVal);
  // double return lives in v0: bound to g's own OP_CALL_CLOBBER of v0 -> exact.
  CHECK(g.abi.ret.kind == CallReturnKind::FP_SCALAR);
  CHECK(g.ret_value_count == 1u);
  const uint32_t gv0 = find_call_defined_value(b.fn, gcall, hex::abi::RegRef{hex::abi::RegBank::FP, 0u});
  CHECK(gv0 != kNoVal && g.ret_value_ids[0] == gv0);
  CHECK(!g.partial);
}

// ---------------------------------------------------------------------------
// 5. No prototype: has_proto = false, partial, arg_count = 0 (G9).
// ---------------------------------------------------------------------------
static void test_no_proto() {
  const uint32_t prog[] = {
      enc_movz(0u, 0x10u),  // 0
      enc_bl(0x300),        // 1  unknown callee
      enc_bl(0x304),        // 2  known callee
      enc_ret(),            // 3
  };
  const TypeDesc a1[1] = {t_int("int64_t", 64u)};
  ProtoEntry e{bl_target(2u, 0x304), make_proto(a1, 1u)};
  ProtoTable pt{&e, 1u, 0u};

  Built b;
  build(b, prog, 4u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
  CHECK(b.table.count == 2u);
  const uint32_t c1 = call_at(b.fn, 1u), c2 = call_at(b.fn, 2u);
  const SsaCallSite& u = b.table.sites[0];
  CHECK(u.call_inst_id == c1);
  CHECK(u.target == bl_target(1u, 0x300));
  CHECK(!u.has_proto && u.partial);
  CHECK(u.arg_count == 0u && u.ret_value_count == 0u);
  check_unused_args_unbound(u);
  CHECK(u.ret_value_ids[0] == kNoVal);
  // The known call sees x0 = result of the unknown call.
  const SsaCallSite& k = b.table.sites[1];
  CHECK(k.call_inst_id == c2);
  CHECK(k.has_proto && !k.partial);
  CHECK(k.arg_value_ids[0] == c1);

  // has_args = false counts as "no prototype".
  ProtoEntry e2{bl_target(2u, 0x304), CallPrototype{}};
  ProtoTable pt2{&e2, 1u, 0u};
  Built b2;
  build(b2, prog, 4u, false, Arm64AbiVariant::DARWIN_ARM64, &pt2);
  CHECK(!b2.table.sites[1].has_proto && b2.table.sites[1].partial && b2.table.sites[1].arg_count == 0u);

  // Null lookup.
  Built b3;
  build(b3, prog, 4u, false, Arm64AbiVariant::DARWIN_ARM64, nullptr);
  CHECK(b3.table.count == 2u);
  CHECK(!b3.table.sites[0].has_proto && !b3.table.sites[1].has_proto);

  IrCallSiteMeta meta[2];
  CHECK(build_type_call_site_meta(b3.table, nullptr, meta, 2u) == 2u);
  CHECK(meta[0].inst_id == c1 && meta[0].arg_count == 0u && meta[0].callee_name == nullptr);
  CHECK(meta[0].arg_ssa_ids[0] == kNoVal);
}

// ---------------------------------------------------------------------------
// 6. blr indirect call.
// ---------------------------------------------------------------------------
static void test_blr() {
  const uint32_t prog[] = {
      enc_movz(16u, 0x4000u),  // 0  target
      enc_movz(0u, 0x41u),     // 1
      enc_movz(1u, 0x42u),     // 2
      enc_blr(16u),            // 3
      enc_ret(),               // 4
  };
  const TypeDesc args[2] = {t_int("int64_t", 64u), t_int("int64_t", 64u)};
  ProtoEntry e{0ULL, make_proto(args, 2u)};
  e.proto.has_return = true;
  e.proto.ret = t_int("int64_t", 64u);
  ProtoTable pt{&e, 1u, 0u};

  Built b;
  build(b, prog, 5u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
  const uint32_t call = call_at(b.fn, 3u);
  CHECK(call != kNoVal && b.fn.insts[call].op == OP_ICALL);
  CHECK(b.fn.insts[call].src0 == def_at(b.fn, 0u));
  CHECK(b.table.count == 1u);
  const SsaCallSite& s = b.table.sites[0];
  CHECK(s.call_inst_id == call);
  CHECK(s.target == 0ULL);
  CHECK(s.has_proto && !s.partial);
  CHECK(s.arg_value_ids[0] == def_at(b.fn, 1u));
  CHECK(s.arg_value_ids[1] == def_at(b.fn, 2u));
  CHECK(s.ret_value_count == 1u && s.ret_value_ids[0] == call);
}

// ---------------------------------------------------------------------------
// 7. Determinism + error paths.
// ---------------------------------------------------------------------------
static uint8_t g_ssa_buf2[4u * 1024u * 1024u];
static uint8_t g_site_buf2[2u * 1024u * 1024u];

static bool sites_equal(const SsaCallSite& x, const SsaCallSite& y) {
  if (x.call_inst_id != y.call_inst_id || x.target != y.target || x.has_proto != y.has_proto ||
      x.partial != y.partial || x.arg_count != y.arg_count || x.ret_value_count != y.ret_value_count ||
      x.sret_value_id != y.sret_value_id)
    return false;
  if (std::memcmp(x.arg_value_ids, y.arg_value_ids, sizeof(x.arg_value_ids)) != 0) return false;
  if (std::memcmp(x.arg_piece_value_ids, y.arg_piece_value_ids, sizeof(x.arg_piece_value_ids)) != 0) return false;
  if (std::memcmp(x.ret_value_ids, y.ret_value_ids, sizeof(x.ret_value_ids)) != 0) return false;
  if (x.abi.arg_count != y.abi.arg_count || x.abi.ret.kind != y.abi.ret.kind) return false;
  for (uint32_t a = 0u; a < x.abi.arg_count; ++a) {
    if (x.abi.args[a].kind != y.abi.args[a].kind || x.abi.args[a].ir_value_id != y.abi.args[a].ir_value_id)
      return false;
  }
  return true;
}

static void test_determinism() {
  const uint32_t prog[] = {
      enc_movz(0u, 0x1u),   // 0
      enc_movz(1u, 0x2u),   // 1
      enc_movz(2u, 0x3u),   // 2
      enc_movz(3u, 0x4u),   // 3
      enc_bl(0x400),        // 4  proto (4 args)
      enc_movz(16u, 0x8u),  // 5
      enc_blr(16u),         // 6  proto (1 arg)
      enc_bl(0x500),        // 7  no proto
      enc_ret(),            // 8
  };
  const TypeDesc a4[4] = {t_int("int64_t", 64u), t_int("int64_t", 64u), t_int("int64_t", 64u),
                          t_int("int64_t", 64u)};
  const TypeDesc a1[1] = {t_int("int64_t", 64u)};
  ProtoEntry e[2] = {{bl_target(4u, 0x400), make_proto(a4, 4u)}, {0ULL, make_proto(a1, 1u)}};
  ProtoTable pt{e, 2u, 0u};

  Built r1, r2;
  build(r1, prog, 9u, true, Arm64AbiVariant::DARWIN_ARM64, &pt);
  build(r2, prog, 9u, true, Arm64AbiVariant::DARWIN_ARM64, &pt, g_ssa_buf2, sizeof(g_ssa_buf2), g_site_buf2,
        sizeof(g_site_buf2));
  CHECK(r1.table.count == 3u && r2.table.count == 3u);
  for (uint32_t i = 0u; i < 3u; ++i) CHECK(sites_equal(r1.table.sites[i], r2.table.sites[i]));
  // Exact ids in the optimized run.
  const uint32_t c4 = call_at(r1.fn, 4u), c6 = call_at(r1.fn, 6u), c7 = call_at(r1.fn, 7u);
  CHECK(r1.table.sites[0].call_inst_id == c4 && r1.table.sites[1].call_inst_id == c6 &&
        r1.table.sites[2].call_inst_id == c7);
  CHECK(r1.table.sites[0].arg_value_ids[3] == def_at(r1.fn, 3u));
  CHECK(r1.table.sites[1].arg_value_ids[0] == c4);  // x0 after the first call
  CHECK(!r1.table.sites[2].has_proto && r1.table.sites[2].partial);

  // OOM on a too-small site arena.
  static uint8_t tiny[64];
  Built r3;
  r3.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  r3.site_arena.init_fixed(tiny, sizeof(tiny));
  SsaBuildOptions opts{};
  CHECK(build_and_optimize_arm64_ssa(r3.ssa_arena, prog, 9u, kBase, &opts, &r3.fn) == HEX_OK);
  SsaCallProtoLookup lookup{resolve_proto, &pt};
  CHECK(materialize_ssa_call_sites(r3.fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, r3.site_arena, &r3.table) ==
        HEX_ERR_OOM);
  CHECK(materialize_ssa_call_sites(r3.fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, r3.site_arena, nullptr) ==
        HEX_ERR_INVALID_ARG);

  // No calls -> empty table.
  const uint32_t leaf[] = {enc_movz(0u, 1u), enc_ret()};
  Built r4;
  build(r4, leaf, 2u, true, Arm64AbiVariant::DARWIN_ARM64, &pt);
  CHECK(r4.table.count == 0u && r4.table.sites == nullptr);
  CHECK(r4.fn.num_call_snaps == 0u);
}

// Helper: 9-arg prototype (8 GP + 1 stack arg at [sp, #0] or [sp, #8]) or 10-arg.
static TypeDesc t_struct_indirect(const char* name, uint32_t bytes) {
  static const MemberDesc kMembers[5] = {
      {"uint64_t", 64u, 8u, 0u, 8u, nullptr, 0u, 1u, 0u},
      {"uint64_t", 64u, 8u, 8u, 8u, nullptr, 0u, 1u, 0u},
      {"uint64_t", 64u, 8u, 16u, 8u, nullptr, 0u, 1u, 0u},
      {"int32_t", 32u, 4u, 24u, 4u, nullptr, 0u, 1u, 0u},
      {"int32_t", 32u, 4u, 28u, 4u, nullptr, 0u, 1u, 0u},
  };
  TypeDesc t{};
  t.type_name = name;
  t.bits = bytes * 8u;
  t.bytes = bytes;
  t.alignment = 8u;
  t.is_aggregate = TriBool::TRUE_VAL;
  t.is_hfa = TriBool::FALSE_VAL;
  t.is_hva = TriBool::FALSE_VAL;
  t.has_layout = true;
  t.has_explicit_bytes = true;
  t.members = kMembers;
  t.member_count = 5u;
  return t;
}

static void test_stack_arg_reaching_definitions() {
  // 8 GP args (x0..x7) + 9th arg on stack at [sp, #0] (8 bytes) + optional 10th arg at [sp, #8].
  const TypeDesc args9_u64[9] = {
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("uint64_t", 64u),
  };
  const TypeDesc args10_u64[10] = {
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("uint64_t", 64u), t_int("uint64_t", 64u),
  };
  const TypeDesc args9_i32[9] = {
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("int32_t", 32u),
  };
  const TypeDesc args9_indirect[9] = {
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u), t_int("uint64_t", 64u),
      t_struct_indirect("Big32", 32u),
  };

  auto make_pt = [](uint64_t target, const TypeDesc* args, uint32_t n) {
    ProtoEntry e{};
    e.target = target;
    e.proto.has_args = true;
    e.proto.args = args;
    e.proto.arg_count = n;
    e.proto.fixed_param_count = static_cast<int32_t>(n);
    e.proto.has_return = true;
    e.proto.ret = t_int("uint64_t", 64u);
    return e;
  };

  // Common ARM64 encodings:
  // sub sp, sp, #32  = 0xD10083FF
  // add sp, sp, #32  = 0x910083FF
  // str xN, [sp, #0] = 0xF90003E0 | N
  // str xN, [sp, #8] = 0xF90007E0 | N
  // str wN, [sp, #0] = 0xB90003E0 | N
  // strb wN, [sp, #4]= 0x390013E0 | N
  // str qN, [sp, #0] = 0x3D8003E0 | N
  // str xN, [xM]     = 0xF9000000 | (M << 5) | N
  // add x8, sp, x3   = 0x8B2363E8
  // st1 {v0.16b}, [sp]=0x4C007FE0
  // stxr w8, x1, [sp]= 0xC8087FE1
  // cbz x1, +delta   = 0xB4000001 | ((delta & 0x7FFFF) << 5)
  static constexpr uint32_t kSubSp32 = 0xD10083FFu;
  static constexpr uint32_t kAddSp32 = 0x910083FFu;

  // 1a. Exact-width 8B stack arg: str x9, [sp, #0]; bl f
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 42u), 0xF90003E9u, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(3u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 6u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.abi.args[8].kind == CallArgBindingKind::STACK);
    CHECK(s.arg_value_ids[8] == def_at(r.fn, 1u));
    CHECK(!s.partial);
  }

  // 1b. Exact-width 4B Darwin compact stack arg: str w9, [sp, #0]; bl f
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 7u), 0xB90003E9u, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(3u, 16), args9_i32, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 6u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == def_at(r.fn, 1u));
    CHECK(!s.partial);
  }

  // 2. Narrow store (4B) for wide (8B) arg -> fail closed (kNoVal, partial)
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 42u), 0xB90003E9u, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(3u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 6u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }

  // 3. Wide 16B store (str q0, [sp, #0]) for 8B arg -> fail closed (kNoVal, partial)
  {
    const uint32_t prog[] = {kSubSp32, 0x3D8003E0u, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(2u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 5u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }

  // 4. Partial byte overwrite (str x9, [sp, #0]; strb w10, [sp, #4]) -> fail closed
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_movz(10u, 2u), 0x390013EAu,
                             enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(5u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 8u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }

  // 5. Overlapping wide overwrite (str x9, [sp, #8]; str q0, [sp, #0]) for arg at +8 -> fail closed
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90007E9u, 0x3D8003E0u, enc_bl(16),
                             kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(4u, 16), args10_u64, 10u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 7u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[9] == kNoVal && s.partial);
  }

  // 6. Repeated store to same slot (str x9, [sp, #0]; str x10, [sp, #0]) -> latest (x10)
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_movz(10u, 2u), 0xF90003EAu,
                             enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(5u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 8u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == def_at(r.fn, 3u) && !s.partial);
  }

  // 7. Disjoint store after target store (str x9, [sp, #0]; str x10, [sp, #8]) -> x9
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_movz(10u, 2u), 0xF90007EAu,
                             enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(5u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 8u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == def_at(r.fn, 1u) && !s.partial);
  }

  // 8. Unknown-base alias store (str x9, [sp, #0]; str x10, [x11]) -> fail closed
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_movz(10u, 2u),
                             0xF900016Au, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(5u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 8u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }

  // 9. Dynamic SP-offset store (str x9, [sp, #0]; add x8, sp, x3; str x10, [x8]) -> fail closed
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, 0x8B2363E8u, enc_movz(10u, 2u),
                             0xF900010Au, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(6u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 9u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }

  // 10a. NEON store (st1 {v0.16b}, [sp]) after str x9, [sp, #0] -> fail closed
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, 0x4C007FE0u, enc_bl(16),
                             kAddSp32, enc_ret()};
    hex::Arena sa, ta;
    sa.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    ta.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = false;
    const HexStatus st = build_and_optimize_arm64_ssa(sa, prog, 7u, kBase, &opts, &fn);
    if (st == HEX_OK) {
      ProtoEntry pt_e = make_pt(bl_target(4u, 16), args9_u64, 9u);
      ProtoTable pt{&pt_e, 1u};
      SsaCallProtoLookup lk{resolve_proto, &pt};
      SsaCallAbiTable tbl{};
      CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, &lk, ta, &tbl) == HEX_OK);
      CHECK(tbl.sites[0].arg_value_ids[8] == kNoVal && tbl.sites[0].partial);
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED);
    }
  }

  // 10b. Atomic store (stxr w8, x10, [sp]) after str x9, [sp, #0] -> fail closed
  {
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_movz(10u, 2u), 0xC8087FEAu,
                             enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(5u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 8u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }

  // 11. INDIRECT_STACK: 8B pointer slot (b.bytes=32, slot=8B): 8B store succeeds, 4B store fails closed.
  {
    const uint32_t prog_ok[] = {kSubSp32, enc_movz(9u, 99u), 0xF90003E9u, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_ok_e = make_pt(bl_target(3u, 16), args9_indirect, 9u);
    ProtoTable pt_ok{&pt_ok_e, 1u};
    Built r_ok;
    build(r_ok, prog_ok, 6u, false, Arm64AbiVariant::AAPCS64, &pt_ok);
    CHECK(r_ok.table.sites[0].abi.args[8].kind == CallArgBindingKind::INDIRECT_STACK);
    CHECK(r_ok.table.sites[0].arg_value_ids[8] == def_at(r_ok.fn, 1u) && !r_ok.table.sites[0].partial);

    const uint32_t prog_bad[] = {kSubSp32, enc_movz(9u, 99u), 0xB90003E9u, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_bad_e = make_pt(bl_target(3u, 16), args9_indirect, 9u);
    ProtoTable pt_bad{&pt_bad_e, 1u};
    Built r_bad;
    build(r_bad, prog_bad, 6u, false, Arm64AbiVariant::AAPCS64, &pt_bad);
    CHECK(r_bad.table.sites[0].arg_value_ids[8] == kNoVal && r_bad.table.sites[0].partial);
  }

  // 12. Diamond CFG convergence: store [sp, #0] before branch; one branch stores disjoint [sp, #8]
  {
    // 0: sub sp, sp, #32
    // 1: movz x9, #55
    // 2: str x9, [sp, #0]
    // 3: cbz x1, +3 (-> 6)
    // 4: movz x10, #77
    // 5: str x10, [sp, #8]
    // 6: bl f
    // 7: add sp, sp, #32
    // 8: ret
    const uint32_t prog[] = {kSubSp32, enc_movz(9u, 55u), 0xF90003E9u, 0xB4000061u,
                             enc_movz(10u, 77u), 0xF90007EAu, enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(6u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 9u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == def_at(r.fn, 1u) && !s.partial);
  }

  // 13. One-sided CFG store: only fall-through branch stores [sp, #0] -> fail closed
  {
    // 0: sub sp, sp, #32
    // 1: cbz x1, +3 (-> 4)
    // 2: movz x9, #55
    // 3: str x9, [sp, #0]
    // 4: bl f
    // 5: add sp, sp, #32
    // 6: ret
    const uint32_t prog[] = {kSubSp32, 0xB4000061u, enc_movz(9u, 55u), 0xF90003E9u,
                             enc_bl(16), kAddSp32, enc_ret()};
    ProtoEntry pt_e = make_pt(bl_target(4u, 16), args9_u64, 9u);
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 7u, false, Arm64AbiVariant::AAPCS64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_value_ids[8] == kNoVal && s.partial);
  }
}

static void test_darwin_variadic_partial_overwrite() {
  static constexpr uint32_t kSubSp32 = 0xD10083FFu;
  static constexpr uint32_t kAddSp32 = 0x910083FFu;
  TypeDesc fmt = t_ptr("const char *");

  auto make_var_pt = [&](uint64_t target) {
    ProtoEntry e{};
    e.target = target;
    e.proto.has_args = true;
    e.proto.args = &fmt;
    e.proto.arg_count = 1u;
    e.proto.variadic = true;
    e.proto.fixed_param_count = 1;
    e.proto.has_return = true;
    e.proto.ret = t_int("int32_t", 32u);
    return e;
  };

  // 1. Exact counterexample: str x9, [sp]; str w10, [sp]; bl variadic_func -> fail closed!
  {
    const uint32_t prog[] = {
        kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_movz(10u, 2u), 0xB90003EAu,
        enc_bl(16), kAddSp32, enc_ret(),
    };
    ProtoEntry pt_e = make_var_pt(bl_target(5u, 16));
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 8u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.variadic_arg_count == 0u);
    CHECK(s.partial);
  }

  // 2. Clean 4-byte store with explicit variadic_param: str w10, [sp]; bl variadic_func -> resolves w10!
  {
    const uint32_t prog[] = {
        kSubSp32, enc_movz(10u, 2u), 0xB90003EAu, enc_bl(16), kAddSp32, enc_ret(),
    };
    TypeDesc vargs[2] = {fmt, t_int("int32_t", 32u)};
    vargs[1].variadic_param = true;
    ProtoEntry pt_e = make_var_pt(bl_target(3u, 16));
    pt_e.proto.args = vargs;
    pt_e.proto.arg_count = 2u;
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 6u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_count == 2u && s.arg_value_ids[1] == def_at(r.fn, 1u));
    CHECK(!s.variadic_extent_unknown);
  }

  // 3. Clean 8-byte store with explicit variadic_param: str x9, [sp]; bl variadic_func -> resolves x9!
  {
    const uint32_t prog[] = {
        kSubSp32, enc_movz(9u, 1u), 0xF90003E9u, enc_bl(16), kAddSp32, enc_ret(),
    };
    TypeDesc vargs[2] = {fmt, t_int("int64_t", 64u)};
    vargs[1].variadic_param = true;
    ProtoEntry pt_e = make_var_pt(bl_target(3u, 16));
    pt_e.proto.args = vargs;
    pt_e.proto.arg_count = 2u;
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 6u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.arg_count == 2u && s.arg_value_ids[1] == def_at(r.fn, 1u));
    CHECK(!s.variadic_extent_unknown);
  }

  // 4. OP_PHI merge of 8-byte arm vs 4-byte arm -> fail closed (variadic_arg_count == 0, partial == true)!
  {
    // 0: sub sp, sp, #32
    // 1: movz x9, #1
    // 2: cbz x1, +3 (-> 5)
    // 3: str x9, [sp, #0]    (8-byte arm)
    // 4: b +2 (-> 6)
    // 5: str w9, [sp, #0]    (4-byte arm)
    // 6: bl variadic_func
    // 7: add sp, sp, #32
    // 8: ret
    const uint32_t prog[] = {
        kSubSp32, enc_movz(9u, 1u), 0xB4000061u, 0xF90003E9u, 0x14000002u,
        0xB90003E9u, enc_bl(16), kAddSp32, enc_ret(),
    };
    ProtoEntry pt_e = make_var_pt(bl_target(6u, 16));
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 9u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
    const SsaCallSite& s = r.table.sites[0];
    CHECK(s.variadic_arg_count == 0u);
    CHECK(s.partial);
  }
}

static inline uint32_t enc_sub_sp(uint32_t imm12) {
  return 0xD10003FFu | ((imm12 & 0xFFFu) << 10u);
}
static inline uint32_t enc_add_sp(uint32_t imm12) {
  return 0x910003FFu | ((imm12 & 0xFFFu) << 10u);
}
static inline uint32_t enc_add_x_sp(uint32_t rd, uint32_t imm12) {
  return 0x910003E0u | ((imm12 & 0xFFFu) << 10u) | (rd & 31u);
}
static inline uint32_t enc_add_x_imm(uint32_t rd, uint32_t rn, uint32_t imm12) {
  return 0x91000000u | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
}
static inline uint32_t enc_mov_x(uint32_t rd, uint32_t rm) {
  return 0xAA0003E0u | ((rm & 31u) << 16u) | (rd & 31u);
}
static inline uint32_t enc_str_x_sp(uint32_t rt, uint32_t imm_bytes) {
  return 0xF90003E0u | (((imm_bytes / 8u) & 0xFFFu) << 10u) | (rt & 31u);
}
static inline uint32_t enc_ldr_x_sp(uint32_t rt, uint32_t imm_bytes) {
  return 0xF94003E0u | (((imm_bytes / 8u) & 0xFFFu) << 10u) | (rt & 31u);
}
static inline uint32_t enc_str_x_rn(uint32_t rt, uint32_t rn) {
  return 0xF9000000u | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_str_x_pre(uint32_t rt, uint32_t rn, int32_t imm9) {
  return 0xF8000C00u | ((static_cast<uint32_t>(imm9) & 0x1FFu) << 12u) | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_ldr_x_post(uint32_t rt, uint32_t rn, int32_t imm9) {
  return 0xF8400400u | ((static_cast<uint32_t>(imm9) & 0x1FFu) << 12u) | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_stp_x_pre(uint32_t rt, uint32_t rt2, uint32_t rn, int32_t imm_bytes) {
  return 0xA9800000u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
         ((rt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_ldp_x_post(uint32_t rt, uint32_t rt2, uint32_t rn, int32_t imm_bytes) {
  return 0xA8C00000u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
         ((rt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_stp_x_off(uint32_t rt, uint32_t rt2, uint32_t rn, int32_t imm_bytes) {
  return 0xA9000000u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
         ((rt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_ldp_x_off(uint32_t rt, uint32_t rt2, uint32_t rn, int32_t imm_bytes) {
  return 0xA9400000u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
         ((rt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}
static inline uint32_t enc_stp_d_pre(uint32_t dt, uint32_t dt2, uint32_t rn, int32_t imm_bytes) {
  return 0x6D800000u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
         ((dt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (dt & 31u);
}
static inline uint32_t enc_ldp_d_post(uint32_t dt, uint32_t dt2, uint32_t rn, int32_t imm_bytes) {
  return 0x6CC00000u | ((static_cast<uint32_t>(imm_bytes / 8) & 0x7Fu) << 15u) |
         ((dt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (dt & 31u);
}
static inline uint32_t enc_stp_q_pre(uint32_t qt, uint32_t qt2, uint32_t rn, int32_t imm_bytes) {
  return 0xAD800000u | ((static_cast<uint32_t>(imm_bytes / 16) & 0x7Fu) << 15u) |
         ((qt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (qt & 31u);
}
static inline uint32_t enc_ldp_q_post(uint32_t qt, uint32_t qt2, uint32_t rn, int32_t imm_bytes) {
  return 0xACC00000u | ((static_cast<uint32_t>(imm_bytes / 16) & 0x7Fu) << 15u) |
         ((qt2 & 31u) << 10u) | ((rn & 31u) << 5u) | (qt & 31u);
}
static inline uint32_t enc_movi_q_zero(uint32_t q) {
  return 0x6F00E400u | (q & 31u);
}
static inline uint32_t enc_cbz(uint32_t rt, int32_t delta_words) {
  return 0xB4000000u | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | (rt & 31u);
}
static inline uint32_t enc_brk(uint32_t imm16) {
  return 0xD4200000u | ((imm16 & 0xFFFFu) << 5u);
}

static void build_unproto(Built& b, const uint32_t* words, uint32_t n, bool optimize,
                          Arm64AbiVariant variant = Arm64AbiVariant::AAPCS64) {
  b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  b.fn = SsaFunction{};
  SsaBuildOptions opts{};
  opts.run_optimize = optimize;
  opts.preserve_unprototyped_call_args = true;
  opts.darwin_abi = (variant == Arm64AbiVariant::DARWIN_ARM64 ||
                     variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words, n, kBase, &opts, &b.fn) == HEX_OK);
  b.table = SsaCallAbiTable{};
  CHECK(materialize_ssa_call_sites(b.fn, variant, nullptr, b.site_arena, &b.table) == HEX_OK);
}

static uint32_t count_mem_flags_at_pc(const SsaFunction& fn, IrOp op, uint32_t word_idx, uint8_t mask,
                                      bool allow_dead = false) {
  const uint64_t pc = pc_of(word_idx);
  uint32_t cnt = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if ((!ins.dead || allow_dead) && ins.op == op && ins.pc == pc && (ins.mem_flags & mask) == mask) ++cnt;
  }
  return cnt;
}

static uint32_t count_any_mem_flags_at_pc(const SsaFunction& fn, IrOp op, uint32_t word_idx, uint8_t mask) {
  const uint64_t pc = pc_of(word_idx);
  uint32_t cnt = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.op == op && ins.pc == pc && (ins.mem_flags & mask) != 0u) ++cnt;
  }
  return cnt;
}

static void test_callee_saved_spill_marking() {
  // 1a. Pre-index stp x29, x30, [sp, #-32]! + str x19, [sp, #16] + bl + restore -> proven.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(29u, 30u, 31u, -32),  // 0
        enc_str_x_sp(19u, 16u),             // 1
        enc_add_x_sp(29u, 0u),              // 2: mov x29, sp
        enc_movz(19u, 7u),                  // 3
        enc_bl(16),                         // 4
        enc_ldr_x_sp(19u, 16u),             // 5
        enc_ldp_x_post(29u, 30u, 31u, 32),  // 6
        enc_ret(),                          // 7
    };
    Built b_unopt;
    build_unproto(b_unopt, prog, 8u, false);
    CHECK(count_mem_flags_at_pc(b_unopt.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD) == 2u);
    CHECK(count_mem_flags_at_pc(b_unopt.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 1u);
    CHECK(count_mem_flags_at_pc(b_unopt.fn, OP_MEM_LOAD, 5u, IR_MEM_CALLEE_SPILL) == 1u);
    CHECK(count_mem_flags_at_pc(b_unopt.fn, OP_MEM_LOAD, 6u, IR_MEM_CALLEE_SPILL) == 2u);

    Built b;
    build_unproto(b, prog, 8u, true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD) == 2u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 1u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 5u, IR_MEM_CALLEE_SPILL, true) == 1u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 6u, IR_MEM_CALLEE_SPILL, true) == 2u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1b. sub sp, sp, #32 + offset stp x29, x30, [sp, #16] -> proven frame record & spill.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1
        enc_add_x_sp(29u, 16u),             // 2
        enc_bl(16),                         // 3
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 4
        enc_add_sp(32u),                    // 5
        enc_ret(),                          // 6
    };
    Built b;
    build_unproto(b, prog, 7u, true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD) == 2u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 4u, IR_MEM_CALLEE_SPILL, true) == 2u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1c. Single str x19, [sp, #-16]! / ldr x19, [sp], #16 -> proven spill (NOT frame record).
  {
    const uint32_t prog[] = {
        enc_str_x_pre(19u, 31u, -16),       // 0
        enc_movz(19u, 9u),                  // 1
        enc_bl(16),                         // 2
        enc_ldr_x_post(19u, 31u, 16),       // 3
        enc_ret(),                          // 4
    };
    Built b;
    build_unproto(b, prog, 5u, true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL) == 1u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_FRAME_RECORD) == 0u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 3u, IR_MEM_CALLEE_SPILL, true) == 1u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1d. FP callee-saved stp d8, d9, [sp, #-16]! across bl (CLOBBER_KEEP_LO64) -> proven spill.
  {
    const uint32_t prog[] = {
        enc_stp_d_pre(8u, 9u, 31u, -16),    // 0
        enc_fmov_d_x(8u, 0u),               // 1
        enc_bl(16),                         // 2
        enc_ldp_d_post(8u, 9u, 31u, 16),    // 3
        enc_ret(),                          // 4
    };
    Built b;
    build_unproto(b, prog, 5u, true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL) == 2u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 3u, IR_MEM_CALLEE_SPILL, true) == 2u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1e. SIMD callee-saved stp q8, q9, [sp, #-32]! + movi v8.2d, #0 + bl + ldp q8, q9 -> proven spill.
  {
    const uint32_t prog[] = {
        enc_stp_q_pre(8u, 9u, 31u, -32),    // 0
        enc_movi_q_zero(8u),                // 1
        enc_bl(16),                         // 2
        enc_ldp_q_post(8u, 9u, 31u, 32),    // 3
        enc_ret(),                          // 4
    };
    Built b;
    build_unproto(b, prog, 5u, true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL) == 2u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 3u, IR_MEM_CALLEE_SPILL, true) == 2u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1f. Shrink-wrapped spill in block b != 0 -> proven spill.
  {
    const uint32_t prog[] = {
        enc_cbz(0u, 6),                     // 0 -> 6 (early return)
        enc_str_x_pre(19u, 31u, -16),       // 1 (b != 0)
        enc_movz(19u, 5u),                  // 2
        enc_bl(16),                         // 3
        enc_ldr_x_post(19u, 31u, 16),       // 4
        enc_ret(),                          // 5
        enc_movz(0u, 1u),                   // 6
        enc_ret(),                          // 7
    };
    Built b;
    build_unproto(b, prog, 8u, true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 1u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 4u, IR_MEM_CALLEE_SPILL, true) == 1u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1g. Non-returning entry frame record (stp x29, x30, [sp, #-16]!; bl abort; brk #0) -> IR_MEM_FRAME_RECORD.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_add_x_sp(29u, 0u),              // 1
        enc_bl(16),                         // 2
        enc_brk(0u),                        // 3
    };
    Built b;
    build_unproto(b, prog, 4u, false);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_FRAME_RECORD) == 2u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 2a. Counterexample: unrestored x19 at [sp, #0] -> NOT callee spill & stack_args_unknown == true.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),                    // 0
        enc_str_x_sp(19u, 0u),              // 1
        enc_bl(16),                         // 2
        enc_add_sp(16u),                    // 3
        enc_ret(),                          // 4
    };
    Built b;
    build_unproto(b, prog, 5u, true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 2b. Counterexample: clobbered spill slot before restore -> NOT callee spill.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),                    // 0
        enc_str_x_sp(19u, 0u),              // 1
        enc_movz(8u, 1u),                   // 2
        enc_str_x_sp(8u, 0u),               // 3: overwrites [sp, #0]
        enc_ldr_x_sp(19u, 0u),              // 4
        enc_add_sp(16u),                    // 5
        enc_ret(),                          // 6
    };
    Built b;
    build_unproto(b, prog, 7u, false);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 4u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 2c. Counterexample: data-read of x19 -> NOT callee spill.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),                    // 0
        enc_str_x_sp(19u, 0u),              // 1
        enc_mov_x(0u, 19u),                 // 2: reads entry x19!
        enc_bl(16),                         // 3
        enc_ldr_x_sp(19u, 0u),              // 4
        enc_add_sp(16u),                    // 5
        enc_ret(),                          // 6
    };
    Built b;
    build_unproto(b, prog, 7u, true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 4u, IR_MEM_CALLEE_SPILL) == 0u);
    // Not a proven spill, but the full reload of [sp, #0] after the call
    // proves the slot is not an outgoing argument: AAPCS64 callees may
    // overwrite their stack arguments, so the caller could not reload x19.
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 2d. Counterexample: data-read of spill slot -> NOT callee spill.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),                    // 0
        enc_str_x_sp(19u, 0u),              // 1
        enc_ldr_x_sp(0u, 0u),               // 2: reads [sp, #0] as x0!
        enc_bl(16),                         // 3
        enc_ldr_x_sp(19u, 0u),              // 4
        enc_add_sp(16u),                    // 5
        enc_ret(),                          // 6
    };
    Built b;
    build_unproto(b, prog, 7u, true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 4u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 2e. Counterexample: alias/escape of spill address into call arg -> NOT callee spill.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),                    // 0
        enc_str_x_sp(19u, 0u),              // 1
        enc_add_x_sp(0u, 0u),               // 2: x0 = &spill_slot
        enc_bl(16),                         // 3
        enc_ldr_x_sp(19u, 0u),              // 4
        enc_add_sp(16u),                    // 5
        enc_ret(),                          // 6
    };
    Built b;
    build_unproto(b, prog, 7u, true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 4u, IR_MEM_CALLEE_SPILL) == 0u);
    // The slot escapes as a pointer argument (x0), so it is not a spill; the
    // full reload after the call still proves it is not a stack argument.
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 2f. Counterexample: loop memory cycle with store overwriting spill slot -> NOT callee spill.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),                    // 0
        enc_str_x_sp(19u, 0u),              // 1
        enc_movz(8u, 1u),                   // 2: loop header
        enc_str_x_sp(8u, 0u),               // 3: overwrites [sp, #0] in loop
        enc_cbz(0u, -2),                    // 4: loop back to 2
        enc_ldr_x_sp(19u, 0u),              // 5
        enc_add_sp(16u),                    // 6
        enc_ret(),                          // 7
    };
    Built b;
    build_unproto(b, prog, 8u, false);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 5u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 2g. Counterexample: stp q8, q9 across bl on exit without restoring q8 -> NOT callee spill.
  {
    const uint32_t prog[] = {
        enc_stp_q_pre(8u, 9u, 31u, -32),    // 0
        enc_cbz(0u, 3),                     // 1 -> 4
        enc_bl(16),                         // 2: clobbers upper 64b of v8/v9
        enc_ret(),                          // 3: returns without restoring q8/q9!
        enc_ldp_q_post(8u, 9u, 31u, 32),    // 4
        enc_ret(),                          // 5
    };
    Built b;
    build_unproto(b, prog, 6u, false);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL) == 0u);
  }
}

static void test_full_fp_prefix_local_vs_outgoing_stack_args() {
  // Load nine independent doubles; v0..v7 exhaust the FP bank while
  // the ordinary v16 store occupies the first outgoing stack slot.
  const uint32_t prog[] = {
      enc_sub_sp(16u),
      0xFD400260u, 0xFD400661u, 0xFD400A62u, 0xFD400E63u,
      0xFD401264u, 0xFD401665u, 0xFD401A66u, 0xFD401E67u,
      0xFD402270u, // ldr d16, [x19, #64]
      0xFD0003F0u, // str d16, [sp]
      enc_bl(16),
      enc_add_sp(16u),
      enc_ret(),
  };
  Built b;
  build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
  CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);

  // Same FP register prefix, but the ordinary spill occurs after the call:
  // it cannot be an outgoing argument to that earlier call.
  const uint32_t local[] = {
      enc_sub_sp(16u),
      0xFD400260u, 0xFD400661u, 0xFD400A62u, 0xFD400E63u,
      0xFD401264u, 0xFD401665u, 0xFD401A66u, 0xFD401E67u,
      enc_bl(16),
      0xFD402270u, 0xFD0003F0u, 0xFD4003E0u,
      enc_add_sp(16u),
      enc_ret(),
  };
  Built b_local;
  build_unproto(b_local, local, sizeof(local) / sizeof(local[0]), true, Arm64AbiVariant::AAPCS64);
  CHECK(b_local.table.count == 1u && !b_local.table.sites[0].unprototyped_stack_args_unknown);
}

static void test_partial_fp_bank_hfa_overflow() {
  // Five independent double arguments followed by a four-double HFA.
  // The remaining three FP registers cannot hold the HFA, which is stored
  // in its entirety at the first outgoing stack slot.
  const uint32_t prog[] = {
      enc_sub_sp(32u),
      0xFD400260u, 0xFD400661u, 0xFD400A62u, 0xFD400E63u, 0xFD401264u,
      0xFD401670u, 0xFD401A71u, 0xFD401E72u, 0xFD402273u,
      0xFD0003F0u, 0xFD0007F1u, 0xFD000BF2u, 0xFD000FF3u,
      enc_bl(16), enc_add_sp(32u), enc_ret(),
  };
  Built b;
  build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
  CHECK(b.table.count == 1u);
  CHECK(b.fn.insts[b.table.sites[0].call_inst_id].call_arg_cnt == 5u);
  CHECK(b.table.sites[0].unprototyped_stack_args_unknown);

  const uint32_t local[] = {
      enc_sub_sp(32u),
      0xFD400260u, 0xFD400661u, 0xFD400A62u, 0xFD400E63u, 0xFD401264u,
      enc_bl(16),
      0xFD401670u, 0xFD0003F0u, 0xFD4003E0u,
      enc_add_sp(32u), enc_ret(),
  };
  Built l;
  build_unproto(l, local, sizeof(local) / sizeof(local[0]), true, Arm64AbiVariant::AAPCS64);
  CHECK(l.table.count == 1u);
  CHECK(!l.table.sites[0].unprototyped_stack_args_unknown);
}

static void test_darwin_opaque_sparse_vararg_stack_store() {
  // x0 is the sole fixed argument; the anonymous uint64_t is on the stack.
  const uint32_t prog[] = {
      enc_sub_sp(16u), enc_movz(0u, 1u), enc_movz(9u, 42u),
      enc_str_x_sp(9u, 0u), enc_bl(16), enc_add_sp(16u), enc_ret(),
  };
  for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // A nonescaping ordinary local stored only after the opaque call is not
  // an argument to that call; the memory SSA traversal excludes it.
  const uint32_t local[] = {
      enc_sub_sp(16u), enc_movz(0u, 1u), enc_bl(16),
      enc_movz(9u, 42u), enc_str_x_sp(9u, 0u), enc_ldr_x_sp(0u, 0u),
      enc_add_sp(16u), enc_ret(),
  };
  Built l;
  build_unproto(l, local, sizeof(local) / sizeof(local[0]), true, Arm64AbiVariant::DARWIN_ARM64);
  CHECK(l.table.count == 1u && !l.table.sites[0].unprototyped_stack_args_unknown);
}

static void test_full_gp_prefix_local_vs_outgoing_stack_args() {
  // 1. L-after: full x0..x7 prefix, local at [sp, #0] stored before call and reloaded after call -> safe!
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // 0
        enc_movz(8u, 77u),       // 1
        enc_str_x_sp(8u, 0u),    // 2: local at [sp, #0]
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),              // 11
        enc_ldr_x_sp(0u, 0u),    // 12: reload after call -> L-after!
        enc_add_sp(16u),         // 13
        enc_ret(),               // 14
    };
    Built b;
    build_unproto(b, prog, 15u, true);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 2. L-escaped-ptr: full x0..x7 prefix, local at [sp, #0], x7 = &local -> safe!
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // 0
        enc_movz(8u, 77u),       // 1
        enc_str_x_sp(8u, 0u),    // 2
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u),
        enc_add_x_sp(7u, 0u),    // 10: x7 = &local at [sp, #0]
        enc_bl(16),              // 11
        enc_add_sp(16u),         // 12
        enc_ret(),               // 13
    };
    Built b;
    build_unproto(b, prog, 14u, true);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 3. L-gap: full x0..x7 prefix, store ONLY at [sp, #8] (nothing at [sp, #0]) -> safe!
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // 0
        enc_movz(8u, 77u),       // 1
        enc_str_x_sp(8u, 8u),    // 2: [sp, #8] only
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),              // 11
        enc_add_sp(16u),         // 12
        enc_ret(),               // 13
    };
    Built b;
    build_unproto(b, prog, 14u, true);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 4. Fail-closed: real 9th stack arg at [sp, #0] with post-call overwrite before ldr -> unknown == true!
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // 0
        enc_movz(8u, 99u),       // 1
        enc_str_x_sp(8u, 0u),    // 2: 9th stack arg
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),              // 11
        enc_movz(9u, 55u),       // 12
        enc_str_x_sp(9u, 0u),    // 13: overwrites [sp, #0] after call!
        enc_ldr_x_sp(0u, 0u),    // 14: reads post-call store, NOT pre-call store!
        enc_add_sp(16u),         // 15
        enc_ret(),               // 16
    };
    Built b;
    build_unproto(b, prog, 17u, true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 5. Fail-closed: real 9th & 10th stack args -> unknown == true!
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // 0
        enc_movz(8u, 99u),       // 1
        enc_movz(9u, 100u),      // 2
        enc_str_x_sp(8u, 0u),    // 3
        enc_str_x_sp(9u, 8u),    // 4
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),              // 13
        enc_add_sp(16u),         // 14
        enc_ret(),               // 15
    };
    Built b;
    build_unproto(b, prog, 16u, true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
}

static void test_deep_unbounded_sp_and_memory_ssa() {
  // >24-hop SP adjustment chain + >300 disjoint stores before & after 9th stack arg at [sp, #0].
  static uint32_t prog[512];
  uint32_t n = 0u;
  // 26 sequential SP decrements by 16 (416 bytes total, >24 SP hops!)
  for (uint32_t i = 0u; i < 26u; ++i) {
    prog[n++] = enc_sub_sp(16u);
  }
  // Compute x10 = sp via 26 chained add x10, x10, #0 / sub x10 hops (>16 hops!)
  prog[n++] = enc_add_x_sp(10u, 0u);
  for (uint32_t i = 0u; i < 25u; ++i) {
    prog[n++] = enc_add_x_imm(10u, 10u, 0u);
  }
  const uint32_t arg9_word = n;
  prog[n++] = enc_movz(8u, 0x777u);
  prog[n++] = enc_str_x_rn(8u, 10u);  // [sp, #0] via 26-hop x10!
  // Emit 310 disjoint stores at [sp, #16] (>256 and >128 cap!)
  prog[n++] = enc_movz(9u, 0x999u);
  for (uint32_t i = 0u; i < 310u; ++i) {
    prog[n++] = enc_str_x_sp(9u, 16u);
  }
  // Write x0..x7
  for (uint32_t r = 0u; r < 8u; ++r) {
    prog[n++] = enc_movz(r, static_cast<uint32_t>(r + 1u));
  }
  const uint32_t bl_word = n;
  prog[n++] = enc_bl(32);
  for (uint32_t i = 0u; i < 26u; ++i) {
    prog[n++] = enc_add_sp(16u);
  }
  prog[n++] = enc_ret();

  TypeDesc args9[9];
  for (uint32_t i = 0u; i < 9u; ++i) args9[i] = t_int("uint64_t", 64u);
  ProtoEntry pt_e{};
  pt_e.target = bl_target(bl_word, 32);
  pt_e.proto = make_proto(args9, 9u);
  ProtoTable pt{&pt_e, 1u, 0u};

  // 1. Prototyped 9th arg must resolve through >300 disjoint stores & >24-hop SP chain!
  Built b;
  build(b, prog, n, false, Arm64AbiVariant::AAPCS64, &pt);
  CHECK(b.table.count == 1u);
  const SsaCallSite& s = b.table.sites[0];
  CHECK(s.has_proto && !s.partial);
  CHECK(s.arg_value_ids[8] == def_at(b.fn, arg9_word));

  // 2. Unprototyped with >300 disjoint stores below call SP (at [sp, #16] -> safe by L-gap, vs [sp, #0]):
  // Here [sp, #0] IS written at arg9_word (>310 stores deep!), so unprototyped MUST find it (unknown == true)!
  Built b_unproto;
  build_unproto(b_unproto, prog, n, true);
  CHECK(b_unproto.table.count == 1u && b_unproto.table.sites[0].unprototyped_stack_args_unknown);

  // 3. Same >310-store chain WITHOUT writing [sp, #0] (only [sp, #16]) -> unprototyped_stack_args_unknown == false!
  prog[arg9_word + 1u] = enc_str_x_sp(8u, 16u);  // move store from [sp, #0] to [sp, #16]
  Built b_safe;
  build_unproto(b_safe, prog, n, true);
  CHECK(b_safe.table.count == 1u && !b_safe.table.sites[0].unprototyped_stack_args_unknown);

  // 4. Darwin variadic 4-byte store at [sp, #0] followed by >300 disjoint stores -> clean upper 4 bytes!
  static uint32_t dprog[400];
  uint32_t dn = 0u;
  dprog[dn++] = enc_sub_sp(32u);
  dprog[dn++] = enc_movz(0u, 0x700u);
  const uint32_t wval_word = dn;
  dprog[dn++] = enc_movz(8u, 42u);
  dprog[dn++] = 0xB90003E8u;  // str w8, [sp, #0]
  dprog[dn++] = enc_movz(9u, 11u);
  for (uint32_t i = 0u; i < 310u; ++i) {
    dprog[dn++] = enc_str_x_sp(9u, 16u);
  }
  const uint32_t dbl_word = dn;
  dprog[dn++] = enc_bl(32);
  dprog[dn++] = enc_add_sp(32u);
  dprog[dn++] = enc_ret();

  TypeDesc vargs[2] = {t_ptr("const char *"), t_int("int32_t", 32u)};
  vargs[1].variadic_param = true;
  ProtoEntry dpt_e{};
  dpt_e.target = bl_target(dbl_word, 32);
  dpt_e.proto = make_proto(vargs, 2u);
  dpt_e.proto.variadic = true;
  dpt_e.proto.fixed_param_count = 1;
  ProtoTable dpt{&dpt_e, 1u, 0u};

  Built bd;
  build(bd, dprog, dn, false, Arm64AbiVariant::DARWIN_ARM64, &dpt);
  CHECK(bd.table.count == 1u);
  CHECK(bd.table.sites[0].arg_value_ids[1] == def_at(bd.fn, wval_word));
  CHECK(!bd.table.sites[0].variadic_extent_unknown);
}

static void test_unknown_stack_store_from_distinct_sp_join() {
  struct Case {
    uint32_t first_arm;
    uint32_t store;
    uint32_t call_sp;
    bool unknown;
  };
  const Case cases[] = {
      {0xd10083ffu, 0xf9000ff3u, 0x910003bfu, false}, // store [-8, 0)
      {0xd10043ffu, 0xf9000ff3u, 0x910003bfu, true},  // one arm stores [+8, +16)
      {0xd10083ffu, 0xf801c3f3u, 0x910003bfu, true},  // store [-4, +4)
      {0xd10083ffu, 0xf90013f3u, 0x910003bfu, true},  // store [0, +8)
      {0xd10083ffu, 0xf9000ff3u, 0x910083ffu, false}, // existing same-root proof
  };
  for (size_t i = 0u; i < sizeof(cases) / sizeof(cases[0]); ++i) {
    const Case& c = cases[i];
    const uint32_t words[] = {
        0xa9bf7bfdu, 0x910003fdu, 0xb4000060u, c.first_arm, 0x14000003u,
        0xd10043ffu, 0xd10043ffu, c.store, c.call_sp, 0x94000037u,
        0x910003bfu, 0xa8c17bfdu, 0xd65f03c0u,
    };
    Built b{};
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    if (build_and_optimize_arm64_ssa(b.ssa_arena, words, sizeof(words) / sizeof(words[0]),
                                    kBase, &opts, &b.fn) != HEX_OK ||
        materialize_ssa_call_sites(b.fn, Arm64AbiVariant::AAPCS64, nullptr,
                                   b.site_arena, &b.table) != HEX_OK ||
        b.table.count != 1u) {
      std::fprintf(stderr, "store-SP join fixture %zu failed to build\n", i);
      std::abort();
    }
    const auto& site = b.table.sites[0];
    if (site.target != kBase + 0x100u || site.has_proto || !site.partial ||
        site.arg_count != 0u || site.unprototyped_stack_args_unknown != c.unknown) {
      std::fprintf(stderr, "store-SP join fixture %zu: wrong call evidence\n", i);
      std::abort();
    }
  }
}


static void test_fp_anchor_and_dynamic_sp_interval() {
  // 1. Positive: FP (x29) anchored at entry_sp - 16 survives VLA (sub sp, sp, x0),
  //    so [x29, #-4] resolves to exact entry-SP offset -20 even while sp is SP_OVERDEFINED.
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 48),   // 1: stp x19, x20, [sp, #48] ([-16, 0))
        enc_add_x_sp(29u, 48u),             // 2: add x29, sp, #48 (fp = entry_sp - 16)
        0xCB2063FFu,                        // 3: sub sp, sp, x0 (VLA -> sp is SP_OVERDEFINED)
        0xB85FC3A8u,                        // 4: ldur w8, [x29, #-4] (addr = entry_sp - 20)
        0xB81FC3A8u,                        // 5: stur w8, [x29, #-4]
        0xD100C3BFu,                        // 6: sub sp, x29, #48 (restore sp from fp!)
        enc_ldp_x_off(19u, 20u, 31u, 48),   // 7: ldp x19, x20, [sp, #48]
        0x910103FFu,                        // 8: add sp, sp, #64
        enc_ret(),                          // 9: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), false);
    SpOffsetTable sp_table{};
    CHECK(compute_sp_offsets(b.site_arena, b.site_arena, b.fn.insts, b.fn.num_insts,
                             b.fn.phi_args, b.fn.num_phi_args, &sp_table));
    bool saw_fp_load = false;
    bool saw_fp_store = false;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      const IrInst& ins = b.fn.insts[i];
      if (ins.dead) continue;
      if (ins.op == OP_MEM_LOAD && ins.pc == kBase + 4u * 4u) {
        CHECK(sp_table.has_offset(ins.src0) && sp_table.offset_of(ins.src0) == -20LL);
        saw_fp_load = true;
      }
      if (ins.op == OP_MEM_STORE && ins.pc == kBase + 5u * 4u) {
        CHECK(sp_table.has_offset(ins.src0) && sp_table.offset_of(ins.src0) == -20LL);
        saw_fp_store = true;
      }
    }
    CHECK(saw_fp_load && saw_fp_store);
  }

  // 2. Positive: Bounded local array access `and x9, x0, #7; lsl #2; add x9, sp, x9; str w8, [x9]`
  //    accesses [-64, -32), strictly disjoint from callee-saved spill [-16, 0) -> proven spill!
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 48),   // 1: stp x19, x20, [sp, #48] ([-16, 0))
        0x92400809u,                        // 2: and x9, x0, #7
        0xD37EF529u,                        // 3: lsl x9, x9, #2  -> [0, 28]
        0x8B2963E9u,                        // 4: add x9, sp, x9  -> [-64, -36]
        0xB9000128u,                        // 5: str w8, [x9]    -> writes [-64, -32)
        enc_movz(19u, 42u),                 // 6: mov x19, #42
        enc_bl(16),                         // 7: bl external
        enc_ldp_x_off(19u, 20u, 31u, 48),   // 8: ldp x19, x20, [sp, #48]
        0x910103FFu,                        // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 2u);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 8u, IR_MEM_CALLEE_SPILL, true) == 2u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 3. Negative (MUST REJECT): Bounded local array `and x9, x0, #15; lsl #2` accesses [-64, 0),
  //    which OVERLAPS [-16, 0) -> MUST NOT mark IR_MEM_CALLEE_SPILL!
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 48),   // 1: stp x19, x20, [sp, #48] ([-16, 0))
        0x92400C09u,                        // 2: and x9, x0, #15
        0xD37EF529u,                        // 3: lsl x9, x9, #2  -> [0, 60]
        0x8B2963E9u,                        // 4: add x9, sp, x9  -> [-64, -4]
        0xB9000128u,                        // 5: str w8, [x9]    -> writes [-64, 0) OVERLAPS [-16, 0)!
        enc_movz(19u, 42u),                 // 6: mov x19, #42
        enc_bl(16),                         // 7: bl external
        enc_ldp_x_off(19u, 20u, 31u, 48),   // 8: ldp x19, x20, [sp, #48]
        0x910103FFu,                        // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 8u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 4. Negative (MUST REJECT): Unbounded dynamic SP-derived write `add x9, sp, x0, uxtx` -> MUST NOT mark spill!
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 48),   // 1: stp x19, x20, [sp, #48]
        0x8B2063E9u,                        // 2: add x9, sp, x0 (unbounded!)
        0xB9000128u,                        // 3: str w8, [x9]
        enc_movz(19u, 42u),                 // 4: mov x19, #42
        enc_bl(16),                         // 5: bl external
        enc_ldp_x_off(19u, 20u, 31u, 48),   // 6: ldp x19, x20, [sp, #48]
        0x910103FFu,                        // 7: add sp, sp, #64
        enc_ret(),                          // 8: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 6u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 5. Negative (MUST REJECT): Dynamic SP-derived pointer passed to call (even if bounded) -> MUST NOT mark spill!
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 48),   // 1: stp x19, x20, [sp, #48]
        0x92400801u,                        // 2: and x1, x0, #7
        0xD37EF421u,                        // 3: lsl x1, x1, #2
        0x8B2163E0u,                        // 4: add x0, sp, x1  (escapes to bl!)
        enc_bl(16),                         // 5: bl external
        enc_ldp_x_off(19u, 20u, 31u, 48),   // 6: ldp x19, x20, [sp, #48]
        0x910103FFu,                        // 7: add sp, sp, #64
        enc_ret(),                          // 8: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_LOAD, 6u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 6. Negative (MUST REJECT): Clobbered x29 (reloaded from memory) must be SP_OVERDEFINED!
  {
    IrInst insts[4]{};
    insts[0].op = OP_PARAM; insts[0].reg_class = REG_CLASS_SP; insts[0].slot = kSlotSP; insts[0].width = 64u;
    insts[1].op = OP_ADD; insts[1].width = 64u; insts[1].src0 = 0u; insts[1].src1 = 2u; // x29 = sp + (-16)
    insts[2].op = OP_CONST; insts[2].width = 64u; insts[2].imm = static_cast<uint64_t>(-16LL);
    insts[3].op = OP_MEM_LOAD; insts[3].width = 64u; insts[3].src0 = 1u; insts[3].mem_bytes = 8u; // clobbered x29
    hex::Arena arena;
    uint8_t buf[16384];
    arena.init_fixed(buf, sizeof(buf));
    SpOffsetTable sp_table{};
    CHECK(compute_sp_offsets(arena, arena, insts, 4u, nullptr, 0u, &sp_table));
    CHECK(sp_table.has_offset(1u) && sp_table.offset_of(1u) == -16LL);
    CHECK(!sp_table.has_offset(3u));
  }
}

static void test_wp2_cold_frame_record_and_prologue_callee_save() {
  // 1. Positive: Cold-block (b_s > 0) noreturn stp x29, x30, [sp, #-16]!
  //    must receive IR_MEM_FRAME_RECORD and clear unprototyped_stack_args_unknown.
  {
    const uint32_t prog[] = {
        0xB4000080u,                      // 0: cbz x0, +0x10 (to block 1 at idx 4)
        0xAA0003E1u,                      // 1: mov x1, x0
        0xD61F0020u,                      // 2: br x1 (tailcall)
        0xD65F03C0u,                      // 3: ret (dead/separator)
        0xA9BF7BFDu,                      // 4: stp x29, x30, [sp, #-16]!
        0x910003FDu,                      // 5: add x29, sp, #0
        enc_bl(16),                       // 6: bl noreturn_helper
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 4u, IR_MEM_FRAME_RECORD) == 2u);
    bool saw_bl_ok = false;
    for (uint32_t i = 0u; i < b.table.count; ++i) {
      if (b.table.sites[i].target == kBase + 6u * 4u + 64u) {
        CHECK(!b.table.sites[i].unprototyped_stack_args_unknown);
        saw_bl_ok = true;
      }
    }
    CHECK(saw_bl_ok);
  }

  // 2. Negative: Prologue stp x20, x19, [sp, #-32]! is never reloaded, so the
  //    saved slot is not proven to be a callee save and may be a stack argument.
  {
    const uint32_t prog[] = {
        0xA9BE4FF4u,                      // 0: stp x20, x19, [sp, #-32]!
        0xA9017BFDu,                      // 1: stp x29, x30, [sp, #16]
        0x910043FDu,                      // 2: add x29, sp, #16
        enc_bl(16),                       // 3: bl helper1
        0xA9417BFDu,                      // 4: ldp x29, x30, [sp, #16]
        0x14000010u,                      // 5: b tail_helper (without ldp x20, x19)
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count >= 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 3. Negative (MUST REJECT): stp x20, x19, [sp, #0] AFTER stp x29, x30 (e.g. stack arg push)
  //    must STILL set unprototyped_stack_args_unknown == true.
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,                      // 0: stp x29, x30, [sp, #-16]!
        0x910003FDu,                      // 1: add x29, sp, #0
        0xD10043FFu,                      // 2: sub sp, sp, #16
        0xA9004FF4u,                      // 3: stp x20, x19, [sp, #0] (after frame record!)
        enc_bl(16),                       // 4: bl helper
        0x910043FFu,                      // 5: add sp, sp, #16
        0xA8C17BFDu,                      // 6: ldp x29, x30, [sp], #16
        enc_ret(),                        // 7: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
}

static void test_prototyped_wide_return_clobber_into_unproto_call() {
  // bl callee1 (at +0x40), mov w2, #1000, bl callee2 (at +0x80), ret
  const uint32_t prog[] = {
      0xA9BF7BFDu,        // 0: stp x29, x30, [sp, #-16]!
      0x910003FDu,        // 1: mov x29, sp
      enc_bl(16),         // 2: bl kBase + 0x48 (callee1)
      0x52807D02u,        // 3: mov w2, #1000
      enc_bl(32),         // 4: bl kBase + 0x90 (callee2, unprototyped)
      0xA8C17BFDu,        // 5: ldp x29, x30, [sp], #16
      enc_ret(),          // 6: ret
  };
  const uint64_t callee1_addr = kBase + 2u * 4u + 16u * 4u;

  struct RootCtx {
    uint64_t target;
    bool has_wide_ret;
  };
  auto roots_v2 = [](void* user, uint32_t, uint64_t target,
                     SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
    const RootCtx* ctx = static_cast<const RootCtx*>(user);
    *out = SsaBuildOptions::SsaCallArgRootInfo{};
    if (ctx->has_wide_ret && target == ctx->target) {
      out->proto_known = true;
      out->reg_mask = 1ULL;        // x0 arg
      out->ret_reg_mask = 1ULL << 1u;  // x1 128-bit return high half
    }
    return true;
  };

  // Positive: callee1 returns (x0, x1) -> x1 is IR_CALL_CLOBBER_RET_VAL, NOT kNoVal!
  {
    RootCtx ctx{callee1_addr, true};
    hex::Arena arena;
    arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = roots_v2;
    opts.call_arg_roots_user = &ctx;
    SsaFunction fn{};
    CHECK(build_and_optimize_arm64_ssa(arena, prog, 7u, kBase, &opts, &fn) == HEX_OK);
    uint32_t call2_id = kNoVal;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_CALL && fn.insts[i].pc == kBase + 4u * 4u) {
        call2_id = i;
      }
    }
    CHECK(call2_id != kNoVal);
    const IrInst& c2 = fn.insts[call2_id];
    CHECK(c2.call_arg_cnt == 3u);
    CHECK(fn.call_args[c2.call_arg_off + 0u] != kNoVal);
    CHECK(fn.call_args[c2.call_arg_off + 1u] != kNoVal);
    CHECK(fn.insts[fn.call_args[c2.call_arg_off + 1u]].op == OP_CALL_CLOBBER);
    CHECK((fn.insts[fn.call_args[c2.call_arg_off + 1u]].call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u);
    CHECK(fn.call_args[c2.call_arg_off + 2u] != kNoVal);
  }

  // Negative (MUST FAIL-CLOSE): callee1 unprototyped -> x1 is kNoVal!
  {
    RootCtx ctx{callee1_addr, false};
    hex::Arena arena;
    arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = roots_v2;
    opts.call_arg_roots_user = &ctx;
    SsaFunction fn{};
    CHECK(build_and_optimize_arm64_ssa(arena, prog, 7u, kBase, &opts, &fn) == HEX_OK);
    uint32_t call2_id = kNoVal;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_CALL && fn.insts[i].pc == kBase + 4u * 4u) {
        call2_id = i;
      }
    }
    CHECK(call2_id != kNoVal);
    const IrInst& c2 = fn.insts[call2_id];
    CHECK(c2.call_arg_cnt == 3u);
    CHECK(fn.call_args[c2.call_arg_off + 0u] != kNoVal);
    CHECK(fn.call_args[c2.call_arg_off + 1u] != kNoVal);
    CHECK(fn.call_args[c2.call_arg_off + 2u] != kNoVal);
  }
}


static void test_sound_prologue_fp_simd_str_shrinkwrap_and_darwin_variadic() {
  // 1. Negative: Prologue FP/SIMD stp d9, d8, [sp, #-48]! before stp x29, x30, [sp, #32].
  //    The saves are never reloaded, so they are not proven callee saves.
  {
    const uint32_t prog[] = {
        0x6DBD23E9u,                      // 0: stp d9, d8, [sp, #-48]!
        0xA9014FF4u,                      // 1: stp x20, x19, [sp, #16]
        0xA9027BFDu,                      // 2: stp x29, x30, [sp, #32]
        0x910083FDu,                      // 3: add x29, sp, #32
        enc_bl(16),                       // 4: bl helper
        0xA9427BFDu,                      // 5: ldp x29, x30, [sp, #32]
        0x14000010u,                      // 6: b tail_helper (without restoring d8/d9/x19/x20)
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count >= 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 2. Negative: sub sp, sp, #48; str x20, [sp, #16]; stp x29, x30, [sp, #32]; add x29, sp, #32.
  //    x20 is never reloaded, so its slot is not proven to be a callee save.
  {
    const uint32_t prog[] = {
        0xD100C3FFu,                      // 0: sub sp, sp, #48
        0xF9000BF4u,                      // 1: str x20, [sp, #16]
        0xA9027BFDu,                      // 2: stp x29, x30, [sp, #32]
        0x910083FDu,                      // 3: add x29, sp, #32
        enc_bl(16),                       // 4: bl helper
        0xA9427BFDu,                      // 5: ldp x29, x30, [sp, #32]
        0x14000010u,                      // 6: b tail_helper
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count >= 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 3. Negative: Shrink-wrapped cold-block prologue (block > 0) with stp x20, x19 before stp x29, x30.
  //    The saves are never reloaded, so the call may read them as stack arguments.
  {
    const uint32_t prog[] = {
        0xB4000080u,                      // 0: cbz x0, +0x10 (to block 1 at idx 4)
        0xAA0003E1u,                      // 1: mov x1, x0
        0xD61F0020u,                      // 2: br x1 (tailcall)
        0xD65F03C0u,                      // 3: ret
        0xA9BE4FF4u,                      // 4: stp x20, x19, [sp, #-32]!
        0xA9017BFDu,                      // 5: stp x29, x30, [sp, #16]
        0x910043FDu,                      // 6: add x29, sp, #16
        enc_bl(16),                       // 7: bl cold_helper
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    bool saw_cold = false;
    for (uint32_t i = 0u; i < b.table.count; ++i) {
      if (b.table.sites[i].target == kBase + 7u * 4u + 64u) {
        CHECK(b.table.sites[i].unprototyped_stack_args_unknown);
        saw_cold = true;
      }
    }
    CHECK(saw_cold);
  }

  // 4. Negative (Darwin variadic MUST FAIL CLOSED): < 8 GP args (only x0), with str x20, [sp, #0]
  //    AFTER frame record (outgoing variadic stack arg slot) -> unprototyped_stack_args_unknown == true!
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,                      // 0: stp x29, x30, [sp, #-16]!
        0x910003FDu,                      // 1: add x29, sp, #0
        0xD10043FFu,                      // 2: sub sp, sp, #16
        0xF90003F4u,                      // 3: str x20, [sp, #0] (Darwin variadic [sp + 0] arg!)
        enc_bl(16),                       // 4: bl unprototyped_printf_like
        0x910043FFu,                      // 5: add sp, sp, #16
        0xA8C17BFDu,                      // 6: ldp x29, x30, [sp], #16
        enc_ret(),                        // 7: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
}

static void test_aapcs64_call_return_plan_unproto_args() {
  // 1. Positive (GP x1 interior clobber): bl callee1; mov w2, #1000; bl callee2; ret
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1
        0x52807D02u,        // mov w2, #1000
        enc_bl(32),         // bl callee2
        0xA8C17BFDu,        // ldp x29, x30, [sp], #16
        enc_ret(),          // ret
    };
    hex::Arena out_arena, scratch_arena;
    static uint8_t out_buf[2u * 1024u * 1024u];
    static uint8_t scr_buf[4u * 1024u * 1024u];
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scr_buf, sizeof(scr_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = 7u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    CHECK(res.validate.unknown_arg_count == 0u);
    CHECK(res.text != nullptr && std::strstr(res.text, "hex_ret_gp2_t") != nullptr);
  }

  // 2. Positive (VEC v0 interior clobber, x0 unused): bl callee1; fmov d1, #1.0; bl callee2; ret
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1
        0x52800020u,        // mov w0, #1 (callee1 x0 unused)
        0x1E6E1001u,        // fmov d1, #1.0
        0x1E612802u,        // fadd d2, d0, d1 (gives d0 proven 64-bit double type while v0 stays OP_CALL_CLOBBER)
        enc_bl(32),         // bl callee2
        0xA8C17BFDu,        // ldp x29, x30, [sp], #16
        enc_ret(),          // ret
    };
    hex::Arena out_arena, scratch_arena;
    static uint8_t out_buf[2u * 1024u * 1024u];
    static uint8_t scr_buf[4u * 1024u * 1024u];
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scr_buf, sizeof(scr_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = 9u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    CHECK(res.validate.unknown_arg_count == 0u);
  }

  // 3. Negative (MUST FAIL-CLOSE): non-return scratch x4 clobber before x5 write -> x4 is kNoVal!
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1
        0x528000E5u,        // mov w5, #7 (leaves x1..x4 clobbered)
        enc_bl(32),         // bl callee2
        0xA8C17BFDu,        // ldp x29, x30, [sp], #16
        enc_ret(),          // ret
    };
    Built b{};
    build_unproto(b, prog, 7u, true);
    uint32_t call2_id = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL && b.fn.insts[i].pc == kBase + 4u * 4u) {
        call2_id = i;
      }
    }
    CHECK(call2_id != kNoVal);
    const IrInst& c2 = b.fn.insts[call2_id];
    CHECK(c2.call_arg_cnt == 6u);
    CHECK(b.fn.call_args[c2.call_arg_off + 4u] == kNoVal);  // x4 MUST stay kNoVal!
  }

  // 4. Negative (MUST FAIL-CLOSE): trailing x1 clobber (bl callee1; mov w0, #1; bl callee2) -> NOT 2 args!
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1
        0x52800020u,        // mov w0, #1
        enc_bl(32),         // bl callee2
        0xA8C17BFDu,        // ldp x29, x30, [sp], #16
        enc_ret(),          // ret
    };
    Built b{};
    build_unproto(b, prog, 7u, true);
    uint32_t call2_id = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL && b.fn.insts[i].pc == kBase + 4u * 4u) {
        call2_id = i;
      }
    }
    CHECK(call2_id != kNoVal);
    CHECK(b.fn.insts[call2_id].call_arg_cnt == 1u);
  }

  // 5. Negative (MUST FAIL-CLOSE): v0 clobber when x0 of callee1 IS live -> CallReturnPlan skips v0 -> unknown_arg_count > 0!
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1 (returns x0)
        0x91000400u,        // add x0, x0, #1 (uses x0!)
        0x1E6E1001u,        // fmov d1, #1.0 (leaves v0 clobbered)
        enc_bl(32),         // bl callee2
        0xA8C17BFDu,        // ldp x29, x30, [sp], #16
        enc_ret(),          // ret
    };
    hex::Arena out_arena, scratch_arena;
    static uint8_t out_buf[2u * 1024u * 1024u];
    static uint8_t scr_buf[4u * 1024u * 1024u];
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scr_buf, sizeof(scr_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = 8u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_ERR_UNSUPPORTED);
    CHECK(res.validate.unknown_arg_count > 0u);
  }
}


static void test_trailing_nonreturn_clobber_phi_trimming() {
  // 1. Positive: VEC v0 trailing OP_PHI(fmov d0, CLOBBER(call_a)) where call_a has x0 live-used -> trimmed!
  {
    const uint32_t prog[] = {
        0x34000080u,        // 0: cbz w0, +4 (-> 4: else_blk)
        0x1E6E1000u,        // 1: fmov d0, #1.0
        0x52800020u,        // 2: mov w0, #1
        0x14000003u,        // 3: b +3 (-> 6: merge)
        enc_bl(16),         // 4: else_blk: bl call_a
        0x91000400u,        // 5: add x0, x0, #1 (uses call_a's x0!)
        enc_bl(32),         // 6: merge: bl call_b
        enc_ret(),          // 7: ret
    };
    Built b{};
    build_unproto(b, prog, 8u, true);
    uint32_t call_b = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL && b.fn.insts[i].pc == kBase + 6u * 4u) {
        call_b = i;
      }
    }
    CHECK(call_b != kNoVal);
    CHECK(b.fn.insts[call_b].call_arg_cnt == 1u);
    CHECK(b.fn.call_args[b.fn.insts[call_b].call_arg_off] != kNoVal);
  }

  // 2. Negative (MUST FAIL-CLOSE): VEC v0 trailing OP_PHI where call_a's x0 is UNUSED -> NOT trimmed!
  {
    const uint32_t prog[] = {
        0x34000080u,        // 0: cbz w0, +4 (-> 4: else_blk)
        0x1E6E1000u,        // 1: fmov d0, #1.0
        0x52800020u,        // 2: mov w0, #1
        0x14000003u,        // 3: b +3 (-> 6: merge)
        enc_bl(16),         // 4: else_blk: bl call_a (could return double in d0!)
        0x52800040u,        // 5: mov w0, #2 (call_a's x0 is UNUSED!)
        enc_bl(32),         // 6: merge: bl call_b
        enc_ret(),          // 7: ret
    };
    Built b{};
    build_unproto(b, prog, 8u, true);
    uint32_t call_b = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL && b.fn.insts[i].pc == kBase + 6u * 4u) {
        call_b = i;
      }
    }
    CHECK(call_b != kNoVal);
    CHECK(b.fn.insts[call_b].call_arg_cnt == 2u);
    CHECK(b.fn.call_args[b.fn.insts[call_b].call_arg_off + 1u] == kNoVal);
  }

  // 3. Negative (MUST FAIL-CLOSE): Interior VEC v0 OP_PHI when v1 is written -> NEVER trimmed!
  {
    const uint32_t prog[] = {
        0x34000080u,        // 0: cbz w0, +4 (-> 4: else_blk)
        0x1E6E1000u,        // 1: fmov d0, #1.0
        0x52800020u,        // 2: mov w0, #1
        0x14000003u,        // 3: b +3 (-> 6: merge)
        enc_bl(16),         // 4: else_blk: bl call_a
        0x91000400u,        // 5: add x0, x0, #1 (uses call_a's x0)
        0x1E6E1001u,        // 6: merge: fmov d1, #1.0 (v1 is live -> v0 is interior!)
        enc_bl(32),         // 7: bl call_b
        enc_ret(),          // 8: ret
    };
    Built b{};
    build_unproto(b, prog, 9u, true);
    uint32_t call_b = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL && b.fn.insts[i].pc == kBase + 7u * 4u) {
        call_b = i;
      }
    }
    CHECK(call_b != kNoVal);
    CHECK(b.fn.insts[call_b].call_arg_cnt == 3u);
    CHECK(b.fn.call_args[b.fn.insts[call_b].call_arg_off + 1u] == kNoVal);  // v0 stays kNoVal!
  }
}

// A saved register whose entry value is also read (Swift x20 context) is not a
// proven spill, but a full reload of its slot after the call still proves the
// slot is not an outgoing stack argument (AAPCS64: callees may overwrite them).
static void test_saved_value_reloaded_after_call_is_not_stack_arg() {
  const uint32_t ldr_x20_x20 = 0xF9400000u | (20u << 5u) | 20u;  // ldr x20, [x20]
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(20u, 19u, 31u, -32),  // 0
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1
        enc_add_x_sp(29u, 16u),             // 2
        ldr_x20_x20,                        // 3
        enc_bl(16),                         // 4
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 5
        enc_ldp_x_post(20u, 19u, 31u, 32),  // 6
        enc_ret(),                          // 7
    };
    Built b;
    build_unproto(b, prog, 8u, true);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Counterexample: the saved x20 slot at [sp, #0] is never reloaded.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(20u, 19u, 31u, -32),  // 0
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1
        enc_add_x_sp(29u, 16u),             // 2
        ldr_x20_x20,                        // 3
        enc_bl(16),                         // 4
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 5
        enc_add_sp(32u),                    // 6
        enc_ret(),                          // 7
    };
    Built b;
    build_unproto(b, prog, 8u, true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Counterexample: the caller rewrites the saved x20 slot after the call, so
  // the later reload does not read memory as the call left it.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(20u, 19u, 31u, -32),  // 0
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1
        enc_add_x_sp(29u, 16u),             // 2
        ldr_x20_x20,                        // 3
        enc_bl(16),                         // 4
        enc_str_x_sp(31u, 0u),              // 5 str xzr, [sp]
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 6
        enc_ldp_x_post(20u, 19u, 31u, 32),  // 7
        enc_ret(),                          // 8
    };
    Built b;
    build_unproto(b, prog, 9u, true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Counterexample: the saved x20 slot is reloaded into a different register.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(20u, 19u, 31u, -32),  // 0
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1
        enc_add_x_sp(29u, 16u),             // 2
        ldr_x20_x20,                        // 3
        enc_bl(16),                         // 4
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 5
        enc_ldp_x_post(19u, 20u, 31u, 32),  // 6
        enc_ret(),                          // 7
    };
    Built b;
    build_unproto(b, prog, 8u, true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
}


static void test_dynamic_sp_relative_offsets() {
  IrInst inst[20]{};
  for (auto& i : inst) {
    i.op = OP_PARAM;
    i.width = 64u;
    i.reg_class = REG_CLASS_GP;
    i.src0 = i.src1 = kNoVal;
  }
  uint8_t state[20]{};
  int64_t offsets[20]{};
  uint8_t is_const[20]{};
  uint64_t values[20]{};
  SpOffsetTable table{};
  table.inst_count = 20u;
  table.state = state;
  table.offset = offsets;
  table.is_const = is_const;
  table.const_val = values;
  // Two independent opaque dynamic bases, plus known immediates.
  for (uint32_t i = 2u; i <= 5u; ++i) {
    inst[i].op = OP_CONST;
    is_const[i] = 1u;
  }
  values[2] = 16u;
  values[3] = 8u;
  values[4] = INT64_MAX;
  values[5] = 1u;
  auto set = [&](uint32_t i, IrOp op, uint32_t a, uint32_t b, uint8_t width = 64u) {
    inst[i].op = op;
    inst[i].src0 = a;
    inst[i].src1 = b;
    inst[i].width = width;
  };
  set(6u, OP_SUB, 0u, 2u);       // dynamic base - 16
  set(7u, OP_ADD, 3u, 0u);       // dynamic base + 8 (commuted)
  set(8u, OP_COPY, 7u, kNoVal);
  set(9u, OP_ADD, 1u, 3u);       // different dynamic base
  set(10u, OP_COPY, 10u, kNoVal); // malformed cycle
  set(11u, OP_ADD, 0u, 4u);
  set(12u, OP_ADD, 11u, 5u);     // offset overflow
  set(13u, OP_COPY, 0u, kNoVal, 32u); // narrowing is not transparent
  set(14u, OP_ADD, 6u, 3u);      // direct ancestor
  set(15u, OP_ADD, 0u, 2u);      // dynamic full-width store address
  set(16u, OP_ADD, 0u, 2u);      // full-width sibling call SP
  inst[16u].reg_class = REG_CLASS_SP;
  set(17u, OP_ADD, 0u, 2u, 32u); // WSP loses the high half of the base
  inst[17u].reg_class = REG_CLASS_SP;
  set(18u, OP_ADD, 17u, 3u);     // same already-truncated base
  set(19u, OP_ADD, 17u, 3u);
  inst[19u].reg_class = REG_CLASS_SP;
  struct Case { uint32_t a, b; bool ok; int64_t delta; };
  const Case cases[] = {
      {8u, 6u, true, 24}, {6u, 8u, true, -24},
      {7u, 9u, false, 0}, {10u, 0u, false, 0},
      {12u, 0u, false, 0}, {13u, 0u, false, 0},
      {14u, 6u, true, 8}, {0u, 0u, true, 0},
      {11u, 6u, false, 0}, {6u, 0u, true, -16}, {0u, 6u, true, 16},
      {15u, 16u, true, 0}, {15u, 17u, false, 0}, {17u, 15u, false, 0},
      {18u, 19u, true, 0}, {18u, 17u, true, 8},
  };
  for (const auto& c : cases) {
    int64_t delta = 123;
    const bool ok = table.relative_offset(inst, c.a, c.b, &delta);
    if (ok != c.ok || (ok ? delta != c.delta : delta != 123)) {
      std::fprintf(stderr, "dynamic SP relative offset failed: %u vs %u\n", c.a, c.b);
      std::abort();
    }
    ++g_checks;
  }
}

static void test_entry_sp_narrowing_offsets() {
  IrInst inst[7]{};
  for (auto& i : inst) {
    i.op = OP_PARAM;
    i.width = 64u;
    i.reg_class = REG_CLASS_GP;
    i.src0 = i.src1 = i.src2 = kNoVal;
  }
  inst[0].reg_class = REG_CLASS_SP;
  inst[0].slot = kSlotSP;
  inst[1].op = OP_CONST;
  inst[1].imm = 16u;
  inst[2].op = OP_SUB; inst[2].src0 = 0u; inst[2].src1 = 1u;
  inst[2].reg_class = REG_CLASS_SP;
  inst[3] = inst[2]; inst[3].width = 32u;
  inst[4].op = OP_COPY; inst[4].src0 = 0u;
  inst[4].reg_class = REG_CLASS_SP; inst[4].width = 32u;
  inst[5].op = OP_ADD; inst[5].src0 = 3u; inst[5].src1 = 1u;
  inst[5].reg_class = REG_CLASS_SP;
  inst[6].op = OP_ADD; inst[6].src0 = 2u; inst[6].src1 = 1u;
  inst[6].reg_class = REG_CLASS_SP;
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  SpOffsetTable table{};
  int64_t delta = 123;
  if (!compute_sp_offsets(out, scratch, inst, 7u, nullptr, 0u, &table) ||
      !table.has_offset(2u) || table.offset[2u] != -16 ||
      !table.has_offset(6u) || table.offset[6u] != 0 ||
      table.has_offset(3u) || table.has_offset(4u) || table.has_offset(5u) ||
      table.relative_offset(inst, 2u, 3u, &delta) || delta != 123 ||
      !table.relative_offset(inst, 5u, 3u, &delta) || delta != 16) {
    std::fprintf(stderr, "entry SP narrowing offset regression\n");
    std::abort();
  }
  ++g_checks;
}

static void test_sp_escape_select_and_cold_noreturn_saves() {
  const uint32_t ldr_x20_x20 = 0xF9400000u | (20u << 5u) | 20u;  // ldr x20, [x20]
  // 1. Negative (MUST FAIL CLOSED - interior pointer / backwards access):
  //    [sp, #0] spill + CSEL(x0, sp + 32) passed to BL helper must keep [sp, #0]
  //    observable because the callee may access earlier bytes via negative displacement.
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 0),    // 1: stp x20, x19, [sp, #0] ([-64, -48))
        enc_stp_x_off(29u, 30u, 31u, 16),   // 2: stp x29, x30, [sp, #16] ([-48, -32))
        enc_add_x_sp(29u, 16u),             // 3: add x29, sp, #16
        0x910083E8u,                        // 4: add x8, sp, #32 (entry_sp - 32)
        0xF100001Fu,                        // 5: cmp x0, #0
        0x9A881020u,                        // 6: csel x0, x1, x8, ne
        enc_bl(16),                         // 7: bl helper
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 8: ldp x29, x30, [sp, #16]
        enc_ldp_x_off(20u, 19u, 31u, 0),    // 9: ldp x20, x19, [sp, #0]
        0x910103FFu,                        // 10: add sp, sp, #64
        enc_ret(),                          // 11: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_FRAME_RECORD) == 0u);
    CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 1b. Negative (MUST FAIL CLOSED): STP x29, x30, [sp, #48] + CSEL(x0, sp + 8) passed to BL helper
  //     must NOT elide [sp, #48] because helper can read *(ptr + 40) = sp + 48.
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32),   // 1: stp x20, x19, [sp, #32] ([-32, -16))
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48] ([-16, 0))
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        0x910023E8u,                        // 4: add x8, sp, #8 (entry_sp - 56)
        0xF100001Fu,                        // 5: cmp x0, #0
        0x9A881020u,                        // 6: csel x0, x1, x8, ne
        enc_bl(16),                         // 7: bl helper
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 8: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(20u, 19u, 31u, 32),   // 9: ldp x20, x19, [sp, #32]
        0x910103FFu,                        // 10: add sp, sp, #64
        enc_ret(),                          // 11: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_FRAME_RECORD) == 0u);
  }

  // 2. Negative: genuinely dynamic SP escape (add x0, sp, x1; bl helper) stays conservative.
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32),   // 1: stp x20, x19, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        0x8B2163E0u,                        // 4: add x0, sp, x1
        enc_bl(16),                         // 5: bl helper
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 6: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(20u, 19u, 31u, 32),   // 7: ldp x20, x19, [sp, #32]
        0x910103FFu,                        // 8: add sp, sp, #64
        enc_ret(),                          // 9: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
  }

  // 3. Negative (MUST FAIL CLOSED): non-Darwin AAPCS64 cold non-returning call where
  //    a shared warm-path save/restore at [sp, #8] is also a potential 10th double arg
  //    (d0..d7 + [sp, #0] + [sp, #8]) with NO GP prefix (!full_gp_prefix).
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 0),    // 1: stp x19, x20, [sp, #0] (x20 at [sp, #8])
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        ldr_x20_x20,                        // 4: ldr x20, [x20]
        0xB40000A0u,                        // 5: cbz x0, +20 (-> 10: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 6: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 0),    // 7: ldp x19, x20, [sp, #0]
        0x910103FFu,                        // 8: add sp, sp, #64
        enc_ret(),                          // 9: ret
        enc_bl(16),                         // 10: cold: bl cold_fp10_overflow
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 4. Positive: GCC-style frame record stp x29, x30 at [sp, #0] restored on returning path
  //    with a cold non-returning __stack_chk_fail block (even under dynamic SP escape).
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(29u, 30u, 31u, -32),  // 0: stp x29, x30, [sp, #-32]!
        enc_add_x_sp(29u, 0u),              // 1: mov x29, sp
        0x8B2163E0u,                        // 2: add x0, sp, x1 (dynamic SP escape)
        enc_bl(16),                         // 3: bl helper
        0xB4000060u,                        // 4: cbz x0, +12 (-> 7: cold)
        enc_ldp_x_post(29u, 30u, 31u, 32),  // 5: ldp x29, x30, [sp], #32
        enc_ret(),                          // 6: ret
        enc_bl(32),                         // 7: cold: bl __stack_chk_fail
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built darwin;
      build_unproto(darwin, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(darwin.table.count == 2u);
      CHECK(!darwin.table.sites[0].unprototyped_stack_args_unknown);
      CHECK(!darwin.table.sites[1].unprototyped_stack_args_unknown);
    }
  }

  // 5. Negative (MUST FAIL CLOSED): cold non-returning call when saved x20 sits at [sp, #0]
  //    (off < 8 Darwin variadic slot!) must STILL set unprototyped_stack_args_unknown.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(20u, 19u, 31u, -32),  // 0: stp x20, x19, [sp, #-32]!
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        ldr_x20_x20,                        // 3: ldr x20, [x20]
        0xB4000080u,                        // 4: cbz x0, +16 (-> 8: cold)
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 5: ldp x29, x30, [sp, #16]
        enc_ldp_x_post(20u, 19u, 31u, 32),  // 6: ldp x20, x19, [sp], #32
        enc_ret(),                          // 7: ret
        enc_bl(16),                         // 8: cold: bl cold_vararg
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 6. Negative (MUST FAIL CLOSED): Darwin ARM64 cold non-returning call where x20 is saved at
  //    [sp, #8], restored on the normal path, and the cold path writes [sp, #0] and calls an
  //    unprototyped noreturn function (x20 at SP+8 could be the 2nd variadic stack arg!).
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(19u, 20u, 31u, -32),  // 0: stp x19, x20, [sp, #-32]! (x20 at [sp, #8])
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        ldr_x20_x20,                        // 3: ldr x20, [x20]
        0xB4000080u,                        // 4: cbz x0, +16 (-> 8: cold)
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 5: ldp x29, x30, [sp, #16]
        enc_ldp_x_post(19u, 20u, 31u, 32),  // 6: ldp x19, x20, [sp], #32
        enc_ret(),                          // 7: ret
        enc_movz(8u, 42u),                  // 8: cold: mov x8, #42
        enc_str_x_sp(8u, 0u),               // 9: str x8, [sp, #0]
        enc_bl(16),                         // 10: bl cold_noreturn_vararg
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 7. Negative (MUST FAIL CLOSED): non-Darwin AAPCS64 cold non-returning call where
  //    a shared warm-path save/restore at [sp, #16] can be the 11th double argument
  //    (d0..d7 + [sp, #0] + [sp, #8] + [sp, #16]) with NO GP prefix.
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 16),   // 1: stp x19, x20, [sp, #16] (x19 at [sp, #16], x20 at [sp, #24])
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        ldr_x20_x20,                        // 4: ldr x20, [x20]
        0xB40000A0u,                        // 5: cbz x0, +20 (-> 10: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 6: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 16),   // 7: ldp x19, x20, [sp, #16]
        0x910103FFu,                        // 8: add sp, sp, #64
        enc_ret(),                          // 9: ret
        enc_bl(16),                         // 10: cold: bl cold_fp11_overflow
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 8. Negative (MUST FAIL CLOSED): non-Darwin AAPCS64 cold non-returning call with
  //    x0..x6 live (x7 unused, !full_gp_prefix) and v4..v7 clobbered (!full_fp_prefix),
  //    where a saved x20 at [sp, #8] can hold the upper 64 bits of a 16-byte __int128
  //    stack argument at [sp, #0..#15].
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 0),    // 1: stp x19, x20, [sp, #0] (x20 at [sp, #8])
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_bl(32),                         // 4: bl prior_helper (clobbers v4..v7)
        ldr_x20_x20,                        // 5: ldr x20, [x20]
        0xB4000100u,                        // 6: cbz x0, +32 (-> 14: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 0),    // 8: ldp x19, x20, [sp, #0]
        0x910103FFu,                        // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        0xD503201Fu,                        // 11: nop
        0xD503201Fu,                        // 12: nop
        0xD503201Fu,                        // 13: nop
        enc_movz(0u, 1u),                   // 14: cold: mov x0, #1
        enc_movz(1u, 2u),                   // 15: mov x1, #2
        enc_movz(2u, 3u),                   // 16: mov x2, #3
        enc_movz(3u, 4u),                   // 17: mov x3, #4
        enc_movz(4u, 5u),                   // 18: mov x4, #5
        enc_movz(5u, 6u),                   // 19: mov x5, #6
        enc_movz(6u, 7u),                   // 20: mov x6, #7 (x7 left untouched)
        enc_bl(24),                         // 21: bl cold_i128_overflow
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u && b.table.sites[1].unprototyped_stack_args_unknown);
  }

  // 9. Negative (MUST FAIL CLOSED): non-Darwin AAPCS64 cold non-returning call where
  //    v4..v7 are clobbered (!full_fp_prefix) and v0..v3 are live, so an HFA that does
  //    not fit in remaining FP regs overflows to [sp, #0..] overlapping saved x20 at [sp, #8].
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 0),    // 1: stp x19, x20, [sp, #0] (x20 at [sp, #8])
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_bl(32),                         // 4: bl prior_helper (clobbers v4..v7)
        ldr_x20_x20,                        // 5: ldr x20, [x20]
        0xB40000A0u,                        // 6: cbz x0, +20 (-> 11: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 0),    // 8: ldp x19, x20, [sp, #0]
        0x910103FFu,                        // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_bl(16),                         // 11: cold: bl cold_hfa_overflow
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u && b.table.sites[1].unprototyped_stack_args_unknown);
  }
}

static void test_known_fp_return_is_not_proof_of_opaque_arg() {
  const uint32_t prog[] = {
      enc_bl(16),              // known double g(void)
      enc_movz(0u, 42u),
      enc_bl(32),              // opaque sink
      enc_movz(0u, 7u),
      enc_ret(),
  };
  Built b;
  b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  SsaBuildOptions opts{};
  opts.run_optimize = true;
  opts.preserve_unprototyped_call_args = true;
  opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                             SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
    if (target != kBase + 64u) return false;
    out->proto_known = true;
    out->ret_proto_known = true;
    out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
    out->ret_fp_bits = 64u;
    return true;
  };
  CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                     kBase, &opts, &b.fn) == HEX_OK);
  uint32_t sink = kNoVal;
  for (uint32_t i = 0u; i < b.fn.num_insts; ++i)
    if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL &&
        b.fn.insts[i].pc == kBase + 8u) sink = i;
  CHECK(sink != kNoVal);
  const IrInst& call = b.fn.insts[sink];
  CHECK(call.call_arg_cnt == 2u);
  CHECK(b.fn.call_args[call.call_arg_off] != kNoVal);
  CHECK(b.fn.call_args[call.call_arg_off + 1u] == kNoVal);
}

static void test_fp_return_excludes_clobbered_x0() {
  // 1. Positive: two consecutive unprototyped FP-returning calls (sincosf_stret pattern);
  //    the second call must NOT steal the first call's clobbered x0 as a GP argument.
  {
    const uint32_t prog[] = {
        0xAA0103F3u,  // 0: mov x19, x1
        0xBD400260u,  // 1: ldr s0, [x19]
        enc_bl(16),   // 2: bl fp_fn1
        0x1E204008u,  // 3: fmov s8, s0
        0x1E204029u,  // 4: fmov s9, s1
        0xBD000668u,  // 5: str s8, [x19, #4]
        0xBD000A69u,  // 6: str s9, [x19, #8]
        0xBD400260u,  // 7: ldr s0, [x19]
        enc_bl(32),   // 8: bl fp_fn2
        enc_ret(),    // 9: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    uint32_t call1 = kNoVal, call2 = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL) {
        if (b.fn.insts[i].pc == kBase + 2u * 4u) call1 = i;
        if (b.fn.insts[i].pc == kBase + 8u * 4u) call2 = i;
      }
    }
    CHECK(call1 != kNoVal && call2 != kNoVal);
    // call2 must take only s0 (1 arg), not call1's clobbered x0.
    CHECK(b.fn.insts[call2].call_arg_cnt == 1u);
    CHECK(b.fn.call_args[b.fn.insts[call2].call_arg_off] != call1);
  }

  // 2. Positive: void caller with FP-returning blr x8 whose clobbered x0 flows to TERM_RET.
  {
    const uint32_t prog[] = {
        0xAA0103F3u,  // 0: mov x19, x1
        0x1E204048u,  // 1: fmov s8, s2
        0x1E204069u,  // 2: fmov s9, s3
        0xD63F0100u,  // 3: blr x8
        0x1E202100u,  // 4: fcmp s8, s0
        0x1E210520u,  // 5: fccmp s9, s1, #0, eq
        0x54000061u,  // 6: b.ne +12 (-> 9: ret)
        0x52800028u,  // 7: mov w8, #1
        0x39000268u,  // 8: strb w8, [x19]
        enc_ret(),    // 9: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!b.fn.has_ret_val);
  }

  // 3. Positive: double caller with scalar FP-returning bl followed by live fmov x8, d0; str x8, [x19]; fadd d0, d0, d0; ret.
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl fp_fn
        0x9E660008u,  // 1: fmov x8, d0
        0xF9000268u,  // 2: str x8, [x19]
        0x1E602800u,  // 3: fadd d0, d0, d0
        enc_ret(),    // 4: ret
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = (1ULL << SsaBuildOptions::kCallArgRootVecShift);  // scalar d0
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.ret_is_fp && b.fn.ret_width == 64u);
  }

  // 4. Negative: call whose x0 HAS a real architectural consumer (add x0, x0, #1)
  //    must NOT be cleared as a clobbered FP-only return.
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl dual_fn
        0x1E612800u,  // 1: fadd d0, d0, d1
        0x91000400u,  // 2: add x0, x0, #1
        enc_ret(),    // 3: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.has_ret_val && !b.fn.ret_is_fp);
  }

  // 5. Negative (MUST FAIL CLOSED): HFA {float, float} wrapper `BL pair; FADD S0, S0, S1; RET`
  //    leaves s1 live/untouched from the call; must NOT collapse to scalar float return!
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl pair
        0x1E212800u,  // 1: fadd s0, s0, s1
        enc_ret(),    // 2: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!b.fn.ret_is_fp);
  }

  // 6. Negative (MUST FAIL CLOSED): GP-returning wrapper with dead FP scratch (`bl g; fabs d0, d0; ret`)
  //    with unprototyped g must NOT erase x0 or select d0 as the function result (marks ambiguous).
  //    With a GP prototype for g, it resolves cleanly to x0 without ambiguity.
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl g
        0x1E60C000u,  // 1: fabs d0, d0
        enc_ret(),    // 2: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.has_ret_val && !b.fn.ret_is_fp);
    CHECK(b.fn.ret_abi_ambiguous);

    Built b_gp;
    b_gp.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL;  // x0 GP return
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b_gp.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b_gp.fn) == HEX_OK);
    CHECK(b_gp.fn.has_ret_val && !b_gp.fn.ret_is_fp && !b_gp.fn.ret_abi_ambiguous);
  }

  // 7. Negative/Positive: `bl g; fadd d0, d0, d0; ret` with unprototyped g must fail closed
  //    (ret_abi_ambiguous = true) rather than silently picking x0 and deleting fadd;
  //    with an FP prototype for g, it resolves cleanly to d0!
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl g
        0x1E602800u,  // 1: fadd d0, d0, d0
        enc_ret(),    // 2: ret
    };
    Built b_unproto;
    build_unproto(b_unproto, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b_unproto.fn.ret_abi_ambiguous);
    CHECK(!b_unproto.fn.ret_is_fp);

    Built b_fp;
    b_fp.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = (1ULL << SsaBuildOptions::kCallArgRootVecShift);  // d0 FP return
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b_fp.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b_fp.fn) == HEX_OK);
    CHECK(b_fp.fn.has_ret_val && b_fp.fn.ret_is_fp && b_fp.fn.ret_width == 64u);
    CHECK(!b_fp.fn.ret_abi_ambiguous);
  }

  // 8. Negative (MUST FAIL CLOSED): HFA forwarding wrapper using only s0 while preserving s1
  //    untouched (`bl pair; fmov s8, s0; str s8, [x19]; fadd s0, s0, s0; ret`) must NOT
  //    collapse to scalar float when pair's return is not known to be scalar!
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl pair
        0x1E204008u,  // 1: fmov s8, s0
        0xBD000268u,  // 2: str s8, [x19]
        0x1E202800u,  // 3: fadd s0, s0, s0
        enc_ret(),    // 4: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!b.fn.ret_is_fp);
  }

  // 9. Negative (MUST FAIL CLOSED): args-only prototype (has_args=true, has_return=false)
  //    with `BL g; FADD D0, D0, D0; RET` through actual decompile_arm64_ir_v2 resolver
  //    must NOT bypass the ambiguous-return guard!
  {
    const uint32_t prog[] = {
        enc_bl(16),   // 0: bl g
        0x1E602800u,  // 1: fadd d0, d0, d0
        enc_ret(),    // 2: ret
    };
    TypeDesc arg0 = t_int("int64_t", 64u);
    ProtoEntry pe{};
    pe.target = bl_target(0u, 16);
    pe.proto = make_proto(&arg0, 1u);
    pe.proto.has_return = false;  // args-only declaration!
    ProtoTable pt{&pe, 1u, 0u};
    SsaCallProtoLookup lookup{resolve_proto, &pt};

    hex::Arena out_arena, scratch_arena;
    static uint8_t out_buf[262144];
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

    IrV2Inputs in{};
    in.words = prog;
    in.word_count = sizeof(prog) / sizeof(prog[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    CHECK(st == HEX_ERR_UNSUPPORTED);
  }

  // 10. Negative (MUST FAIL CLOSED): definite X0 return block + ambiguous call-FP return block
  //     must report ret_abi_ambiguous in BOTH block orders!
  {
    // Order A: definite X0 return first, ambiguous call-FP return second.
    const uint32_t prog_a[] = {
        0xB4000060u,  // 0: cbz x0, +12 (-> 3: ambig)
        enc_movz(0u, 1u),  // 1: mov x0, #1
        enc_ret(),    // 2: ret (definite X0)
        enc_bl(16),   // 3: bl g
        0x1E602800u,  // 4: fadd d0, d0, d0
        enc_ret(),    // 5: ret (ambiguous)
    };
    Built ba;
    build_unproto(ba, prog_a, sizeof(prog_a) / sizeof(prog_a[0]), true);
    CHECK(ba.fn.ret_abi_ambiguous);

    // Order B: ambiguous call-FP return first, definite X0 return second.
    const uint32_t prog_b[] = {
        0xB4000080u,  // 0: cbz x0, +16 (-> 4: def)
        enc_bl(16),   // 1: bl g
        0x1E602800u,  // 2: fadd d0, d0, d0
        enc_ret(),    // 3: ret (ambiguous)
        enc_movz(0u, 1u),  // 4: mov x0, #1
        enc_ret(),    // 5: ret (definite X0)
    };
    Built bb;
    build_unproto(bb, prog_b, sizeof(prog_b) / sizeof(prog_b[0]), true);
    CHECK(bb.fn.ret_abi_ambiguous);
  }

  // Identical shared-RET code can forward a GP or FP result. Prototypes
  // decide the bank; untyped calls with no independent evidence stay unknown.
  {
    const uint32_t prog[] = {
        0xB4000060u,  // cbz x0, -> 3
        enc_bl(16),
        0x14000002u,  // b -> 4
        enc_bl(32),
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous);
    for (bool fp : {false, true}) {
      Built typed;
      typed.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      SsaBuildOptions opts{};
      opts.run_optimize = true;
      opts.preserve_unprototyped_call_args = true;
      opts.call_arg_roots_user = &fp;
      opts.call_arg_roots_v2 = [](void* user, uint32_t, uint64_t,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
        const bool fp = *static_cast<const bool*>(user);
        out->proto_known = true;
        out->ret_proto_known = true;
        out->ret_reg_mask = fp ? (1ULL << SsaBuildOptions::kCallArgRootVecShift) : 1ULL;
        out->ret_fp_bits = fp ? 64u : 0u;
        return true;
      };
      CHECK(build_and_optimize_arm64_ssa(typed.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                         kBase, &opts, &typed.fn) == HEX_OK);
      CHECK(typed.fn.has_ret_val && typed.fn.ret_is_fp == fp && !typed.fn.ret_abi_ambiguous);
    }
  }

  // Shared epilogue: X0 and D0 each join two distinct call definitions.
  // With opaque returns we cannot prove which register bank is the result.
  {
    const uint32_t prog[] = {
        0xB4000060u,  // cbz x0, -> 3
        enc_bl(16),   // call A
        0x14000002u,  // b -> 4
        enc_bl(32),   // call B
        0x1E602800u,  // fadd d0, d0, d0
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous);

    // Distinct authoritative GP and FP return prototypes on the two arms
    // do not prove one scalar return bank for the joined wrapper.
    Built mixed;
    mixed.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                               SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = target == kBase + 4u + 16u * 4u
          ? 1ULL : (1ULL << SsaBuildOptions::kCallArgRootVecShift);
      out->ret_fp_bits = 64u;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(mixed.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &mixed.fn) == HEX_OK);
    CHECK(mixed.fn.ret_abi_ambiguous);
  }

  // A single opaque X0 definition and a D0-only PHI merging the callee
  // value with a literal are competing return-bank evidence.
  {
    const uint32_t prog[] = {
        0xAA0003F3u,  // mov x19, x0
        enc_bl(16),
        0xB4000053u,  // cbz x19, -> 4
        0x1E6E1000u,  // fmov d0, #1.0
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous);
  }

  // Opaque D0 forwarding cannot be resolved by an unchanged entry X0.
  {
    const uint32_t prog[] = {
        0xB4000040u,  // cbz x0, -> 2
        enc_bl(16),
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous);
  }

  // The known integer helper may be called only for side effects. Its
  // X0 is not proof against an explicit D0 and opaque D0 forwarding.
  {
    const uint32_t prog[] = {
        0xB4000080u,  // cbz x0, -> 4
        enc_bl(16),   // known int helper
        0x1E6E1000u,  // fmov d0, #1.0
        0x14000002u,  // b -> 5
        enc_bl(32),   // opaque helper
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                               SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      if (target != kBase + 4u + 16u * 4u) return false;
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.ret_abi_ambiguous);
  }

  // Both banks can have observable consumers without proving the caller's
  // return bank. A known GP helper and two stores must not resolve an
  // opaque forwarding arm to an integer return.
  {
    const uint32_t prog[] = {
        0xAA0103F3u,  // mov x19, x1
        0xAA0203F4u,  // mov x20, x2
        0xB40000C0u,  // cbz x0, -> 8
        enc_bl(16),   // known uint64_t helper
        0xF9000260u,  // str x0, [x19]
        0x1E6E1000u,  // fmov d0, #1.0
        0xFD000280u,  // str d0, [x20]
        0x14000002u,  // b -> 9
        enc_bl(32),   // opaque helper
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                               SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      if (target != kBase + 12u + 16u * 4u) return false;
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.ret_abi_ambiguous);
  }

  // A known double return and a same-width literal converge at one RET.
  // The literal arm's untouched X0 parameter is not a GP return definition.
  {
    const uint32_t prog[] = {
        0xB4000060u,  // cbz x0, -> 3
        enc_bl(16),   // known double g()
        0x14000002u,  // b -> 4
        0x1E6E1000u,  // fmov d0, #1.0
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
      out->ret_fp_bits = 64u;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.has_ret_val && b.fn.ret_is_fp && b.fn.ret_width == 64u);
    CHECK(!b.fn.ret_abi_ambiguous);
  }

  // A common post-join D0 definition is not a missing predecessor value.
  {
    const uint32_t prog[] = {
        0xB4000040u,  // cbz x0, -> 2
        enc_bl(16),   // optional known double g()
        0x1E6E1000u,  // shared fmov d0, #1.0
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
      out->ret_fp_bits = 64u;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.has_ret_val && b.fn.ret_is_fp && b.fn.ret_width == 64u);
    CHECK(!b.fn.ret_abi_ambiguous);
  }

  // An untouched entry X0 on one arm may genuinely return the integer
  // parameter. A D0 store on that arm is observable scratch, not a mixed
  // FP return, and must not invalidate the authoritative GP-return arm.
  {
    const uint32_t prog[] = {
        0xB4000060u,  // cbz x0, -> 3
        enc_bl(16),   // known int g()
        0x14000003u,  // b -> 5
        0x1E6E1000u,  // fmov d0, #1.0
        0xFD000020u,  // str d0, [x1]
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.has_ret_val && !b.fn.ret_is_fp && !b.fn.ret_abi_ambiguous);
  }

  // A known scalar callee result may be both stored and returned. Check
  // that the returned SSA root is the same value used by the store.
  {
    const uint32_t prog[] = {
        0xAA0003F3u,  // mov x19, x0 (preserve destination pointer)
        enc_bl(16),
        0xFD000260u,  // str d0, [x19]
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t, SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
      out->ret_fp_bits = 64u;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.has_ret_val && b.fn.ret_is_fp && b.fn.ret_width == 64u);
    uint32_t stored = kNoVal, returned = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i)
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_MEM_STORE) stored = b.fn.insts[i].src1;
    for (uint32_t i = 0u; i < b.fn.num_blocks; ++i)
      if (b.fn.cfg.reachable_mask[i] && b.fn.terms[i].op == TERM_RET) returned = b.fn.terms[i].val;
    CHECK(stored != kNoVal && returned == stored);

    Built unknown;
    build_unproto(unknown, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!unknown.fn.ret_is_fp);
  }

  // 11. Positive (PRRT_kwDOTzQT387Ai9U1): variadic prototype `double g(int, ...)` where
  //     wrapper stores d0 and returns d0 + d0 (must keep fadd d0, d0, d0 in final C, NOT x0).
  //     Also test return-only prototype (has_args=false, has_return=true) and Swift-throws
  //     scalar double prototype (swift_throws=true).
  {
    const uint32_t prog[] = {
        enc_movz(0u, 1u),  // 0: mov w0, #1
        enc_bl(16),        // 1: bl g
        0xFD000260u,       // 2: str d0, [x19]
        0x1E602800u,       // 3: fadd d0, d0, d0
        enc_ret(),         // 4: ret
    };
    auto check_decompile_double = [&](const CallPrototype& p, Arm64AbiVariant var) {
      ProtoEntry pe{};
      pe.target = bl_target(1u, 16);
      pe.proto = p;
      ProtoTable pt{&pe, 1u, 0u};
      SsaCallProtoLookup lookup{resolve_proto, &pt};

      hex::Arena out_arena, scratch_arena;
      static uint8_t out_buf[262144];
      out_arena.init_fixed(out_buf, sizeof(out_buf));
      scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));

      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.abi_variant = var;
      in.protos = &lookup;
      IrV2Result res{};
      const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
      CHECK(st == HEX_OK && res.text != nullptr);
      CHECK(std::strstr(res.text, "double ") != nullptr);
      CHECK(std::strstr(res.text, " + ") != nullptr);
    };

    // (a) Variadic `double g(int, ...)`
    TypeDesc varg0 = t_int("int32_t", 32u);
    CallPrototype pv = make_proto(&varg0, 1u);
    pv.variadic = true;
    pv.fixed_param_count = 1;
    pv.has_return = true;
    pv.ret = t_double();
    check_decompile_double(pv, Arm64AbiVariant::AAPCS64);

    // (b) Return-only prototype (`has_args=false, has_return=true`)
    CallPrototype pr{};
    pr.has_args = false;
    pr.has_return = true;
    pr.ret = t_double();
    check_decompile_double(pr, Arm64AbiVariant::AAPCS64);

    // (c) Swift-throws scalar double prototype (`swift_throws=true`)
    CallPrototype ps{};
    ps.has_args = true;
    ps.arg_count = 1u;
    ps.args = &varg0;
    ps.swift_throws = true;
    ps.has_return = true;
    ps.ret = t_double();
    check_decompile_double(ps, Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  }
}

int main() {
  test_entry_sp_narrowing_offsets();
  test_dynamic_sp_relative_offsets();
  test_saved_value_reloaded_after_call_is_not_stack_arg();
  test_sp_escape_select_and_cold_noreturn_saves();
  test_fp_return_excludes_clobbered_x0();
  test_known_fp_return_is_not_proof_of_opaque_arg();
  test_full_fp_prefix_local_vs_outgoing_stack_args();
  test_partial_fp_bank_hfa_overflow();
  test_darwin_opaque_sparse_vararg_stack_store();
  test_callee_saved_spill_marking();
  test_full_gp_prefix_local_vs_outgoing_stack_args();
  test_deep_unbounded_sp_and_memory_ssa();
  test_unknown_stack_store_from_distinct_sp_join();
  test_three_int_args(false);
  test_three_int_args(true);
  test_five_int_args(false);
  test_five_int_args(true);
  test_variadic_darwin();
  test_darwin_variadic_local_is_not_an_argument();
  test_variadic_mixed_bank_order();
  test_doubles_and_hfa();
  test_no_proto();
  test_blr();
  test_determinism();
  test_stack_arg_reaching_definitions();
  test_darwin_variadic_partial_overwrite();
  test_fp_anchor_and_dynamic_sp_interval();
  test_wp2_cold_frame_record_and_prologue_callee_save();
  test_prototyped_wide_return_clobber_into_unproto_call();
  test_sound_prologue_fp_simd_str_shrinkwrap_and_darwin_variadic();
  test_aapcs64_call_return_plan_unproto_args();
  test_trailing_nonreturn_clobber_phi_trimming();
  std::printf("test_ir_ssa_call_abi_native: %u checks passed\n", g_checks);
  return 0;
}
