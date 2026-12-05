// W2a: caller-side ARM64 call ABI binding on the SSA IR.
// Every assertion checks exact SSA value ids: the expected id is the instruction
// emitted for the defining ARM64 word (located by its pc), not "any non-kNoVal".

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "../include/hex_abi.hpp"
#include "../src/abi/arm64_abi_classifier.hpp"
#include "../src/decompiler/ir/ir_call_abi.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"
#include "../src/decompiler/ir/ir_ssa_call_abi.hpp"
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

int main() {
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
  std::printf("test_ir_ssa_call_abi_native: %u checks passed\n", g_checks);
  return 0;
}
