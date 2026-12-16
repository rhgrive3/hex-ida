#include "decompiler/ir/ir_decompile.hpp"
// W2a: caller-side ARM64 call ABI binding on the SSA IR.
// Every assertion checks exact SSA value ids: the expected id is the instruction
// emitted for the defining ARM64 word (located by its pc), not "any non-kNoVal".

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <chrono>
#include <initializer_list>
#include <filesystem>
#include <string>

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
  char long_name[181];
  std::memset(long_name, 'A', 180u);
  long_name[180] = '\0';
  const char* long_names[] = {long_name};
  const uint32_t lengths[] = {180u};
  CHECK(build_type_call_site_meta(b.table, long_names, meta, 2u, lengths, 1u) == 1u);
  CHECK(meta[0].callee_name == long_name && meta[0].callee_name_len == 180u);
  CHECK(build_type_call_site_meta(b.table, long_names, meta, 2u, lengths, 0u) == 1u);
  CHECK(meta[0].callee_name == long_name && meta[0].callee_name_len == 0u);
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
  opts.is_swift_abi = (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words, n, kBase, &opts, &b.fn) == HEX_OK);
  b.table = SsaCallAbiTable{};
  CHECK(materialize_ssa_call_sites(b.fn, variant, nullptr, b.site_arena, &b.table) == HEX_OK);
}

static bool resolve_fixed(void* user, uint64_t /*target*/, uint32_t /*call_inst_id*/,
                          CallPrototype* out) {
  if (!user || !out) return false;
  *out = *static_cast<const CallPrototype*>(user);
  return true;
}

static void build_with_proto(Built& b, const uint32_t* words, uint32_t n,
                             Arm64AbiVariant variant, const SsaCallProtoLookup* lookup) {
  b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  b.fn = SsaFunction{};
  SsaBuildOptions opts{};
  opts.run_optimize = true;
  opts.preserve_unprototyped_call_args = true;
  opts.darwin_abi = (variant == Arm64AbiVariant::DARWIN_ARM64 ||
                     variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  opts.is_swift_abi = (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words, n, kBase, &opts, &b.fn) == HEX_OK);
  b.table = SsaCallAbiTable{};
  CHECK(materialize_ssa_call_sites(b.fn, variant, lookup, b.site_arena, &b.table) == HEX_OK);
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
    // Not a proven spill (`x19` is read as data). Both AAPCS64 (forwarded
    // incoming x1..x7 bank overflow) and Darwin ARM64 (anonymous stack varargs)
    // can pass stack args at [sp, #0]; a post-call reload of x19 does NOT prove
    // the slot was not read as a stack arg (PR #10016 review a9bbc3ed / 4868479988).
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    Built bd;
    build_unproto(bd, prog, 7u, true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(bd.table.count == 1u && bd.table.sites[0].unprototyped_stack_args_unknown);
    TypeDesc arg0 = t_int("uint64_t", 64u);
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = &arg0;
    proto.arg_count = 1u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    Built bp;
    build_with_proto(bp, prog, 7u, Arm64AbiVariant::AAPCS64, &lookup);
    CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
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
    // The slot escapes as a pointer argument (x0), so it is not a spill. Both
    // AAPCS64 (forwarded x1..x7 bank overflow) and Darwin ARM64 MUST fail closed
    // without a prototype; a known non-variadic prototype resolves cleanly.
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    Built bd;
    build_unproto(bd, prog, 7u, true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(bd.table.count == 1u && bd.table.sites[0].unprototyped_stack_args_unknown);
    TypeDesc arg0 = t_int("uint64_t", 64u);
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = &arg0;
    proto.arg_count = 1u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    Built bp;
    build_with_proto(bp, prog, 7u, Arm64AbiVariant::AAPCS64, &lookup);
    CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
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
  CHECK(b.fn.insts[b.table.sites[0].call_inst_id].call_arg_cnt == 8u);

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
  {
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Swift ABI (DARWIN_SWIFT_ARM64): wrappers forwarding unchanged x1..x7 can still
  // pass a 9th fixed argument on [sp], so [sp, #0..7] stores must remain checked.
  {
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_SWIFT_ARM64);
    CHECK(b.fn.is_swift_abi);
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
  // 1. PR #10016 review 047a99d6 / 4867976228: full x0..x7 prefix with ordinary
  //    store at [sp, #0] and post-call reload (NO SP pointer escape!) MUST fail
  //    closed without a prototype because an opaque callee may read/modify its
  //    incoming stack-argument slot; a known 8-arg non-variadic prototype proves
  //    zero stack arguments.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // 0
        enc_movz(8u, 77u),       // 1
        enc_str_x_sp(8u, 0u),    // 2: [sp, #0]
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),              // 11
        enc_ldr_x_sp(0u, 0u),    // 12: post-call reload does NOT rule out stack arg
        enc_add_sp(16u),         // 13
        enc_ret(),               // 14
    };
    Built b;
    build_unproto(b, prog, 15u, true);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);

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
    Built bp;
    build_with_proto(bp, prog, 15u, Arm64AbiVariant::AAPCS64, &lookup);
    CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 2. An opaque call can consume the same bytes both via x7 and on the stack.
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
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // 3. F-02 (MUST FAIL CLOSED): full x0..x7 prefix, unexplained store at [sp, #8]
  //    (even with [sp, #0] unwritten, e.g. 16B stack struct with uninit padding at [sp, #0])
  //    MUST set unprototyped_stack_args_unknown == true.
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
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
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
  // Review 4849534573: a reload at SP+0 does not classify SP+8 as a
  // caller local. The callee can read both stacked arguments and then
  // write the result through x0, which aliases the first slot.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 16),
        enc_add_x_sp(29u, 16u),
        enc_movz(8u, 99u), enc_movz(9u, 100u),
        enc_str_x_sp(8u, 0u), enc_str_x_sp(9u, 8u),
        enc_add_x_sp(0u, 0u),
        enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 16),
        enc_add_sp(32u), enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Review 4849534573 residual negative 1: 1-stack-arg variant where x0 = sp
  // aliases [sp, #0] and caller reloads [sp, #0] after the call. Callee may
  // consume arg 9 then overwrite [sp, #0] via x0, so must stay fail-closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 16),
        enc_add_x_sp(29u, 16u),
        enc_movz(8u, 99u),
        enc_str_x_sp(8u, 0u),
        enc_add_x_sp(0u, 0u),
        enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 16),
        enc_add_sp(32u), enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Review 4849534573 residual negative 2: partial 4-byte reload of an 8-byte
  // stack store at [sp, #0] cannot prove the upper 4 bytes are not a stack arg.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 16),
        enc_add_x_sp(29u, 16u),
        enc_movz(8u, 99u),
        enc_str_x_sp(8u, 0u),
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(16),
        0xB94003E0u,  // ldr w0, [sp, #0] (only 4 bytes of 8-byte store)
        enc_ldp_x_off(29u, 30u, 31u, 16),
        enc_add_sp(32u), enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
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

  // 3. F-02: Same >310-store chain writing unexplained [sp, #16] (without [sp, #0])
  //    MUST STILL fail closed (no L-gap bypass for off >= 8).
  prog[arg9_word + 1u] = enc_str_x_sp(8u, 16u);  // move store from [sp, #0] to [sp, #16]
  Built b_high;
  build_unproto(b_high, prog, n, true);
  CHECK(b_high.table.count == 1u && b_high.table.sites[0].unprototyped_stack_args_unknown);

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
    // F-04: str w8, [x9] writes [sp, #0..31] with unchanged OP_PARAMs in x0..x7 -> fail-closed.
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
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
  //    An unwritten [sp, #0] does not exclude it either: a 16-byte stack
  //    aggregate may leave its first eight bytes unwritten (F-02). Both this
  //    and 2b, which writes [sp, #0] first, stay open.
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
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count >= 1u);
      CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    }
    const uint32_t prog_b[] = {
        0xD100C3FFu,                      // 0: sub sp, sp, #48
        0xF9000BF4u,                      // 1: str x20, [sp, #16]
        0xA9027BFDu,                      // 2: stp x29, x30, [sp, #32]
        0x910083FDu,                      // 3: add x29, sp, #32
        0xF90003E9u,                      // 4: str x9, [sp]
        enc_bl(16),                       // 5: bl helper
        0xA9427BFDu,                      // 6: ldp x29, x30, [sp, #32]
        0x14000010u,                      // 7: b tail_helper
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog_b, sizeof(prog_b) / sizeof(prog_b[0]), true, variant);
      CHECK(b.table.count >= 1u);
      CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    }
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

  // 2. Positive (VEC v0 interior clobber, x0 unused): bl callee1; fmov d1, #1.0; bl callee2;
  //    mov x0, #0; ret. The function returns 0 instead of forwarding callee2:
  //    callee2 receives explicit FP arguments, so forwarding its result is
  //    ambiguous between X0 and D0 (PR #10016 adversarial review round 3,
  //    test_scalar_neon_fp_arg_keeps_forward_ambiguous); this case covers
  //    only the argument plan.
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1
        0x52800020u,        // mov w0, #1 (callee1 x0 unused)
        0x1E6E1001u,        // fmov d1, #1.0
        0x1E612802u,        // fadd d2, d0, d1 (gives d0 proven 64-bit double type while v0 stays OP_CALL_CLOBBER)
        enc_bl(32),         // bl callee2
        0xD2800000u,        // mov x0, #0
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
    in.word_count = 10u;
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
  //    Returns 0 rather than forwarding callee2, whose explicit FP arguments
  //    make a forwarded result ambiguous at the SSA stage first (PR #10016
  //    adversarial review round 3); the backend argument check is the target.
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,        // stp x29, x30, [sp, #-16]!
        0x910003FDu,        // mov x29, sp
        enc_bl(16),         // bl callee1 (returns x0)
        0x91000400u,        // add x0, x0, #1 (uses x0!)
        0x1E6E1001u,        // fmov d1, #1.0 (leaves v0 clobbered)
        enc_bl(32),         // bl callee2
        0xD2800000u,        // mov x0, #0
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
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK && res.validate.ok && res.text != nullptr);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(std::strstr(res.text, "?") == nullptr);
    CHECK(std::strstr(res.text, "1.0") != nullptr);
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

  // 4. Negative (PR #10016 review 0b527814-23fb-4eb8-bc3f-2a8b478060d6):
  //    An args-only prototype (proto_known=true, ret_proto_known=false) does NOT
  //    set IR_CALL_CLOBBER_RET_VAL on v0. A PHI joining a local double with that
  //    call's v0 MUST NOT be trimmed as a provably non-return clobber.
  {
    const uint32_t prog[] = {
        0x34000080u,        // 0: cbz w0, +4 (-> 4: else_blk)
        0x1E6E1000u,        // 1: fmov d0, #1.0
        0x52800020u,        // 2: mov w0, #1
        0x14000003u,        // 3: b +3 (-> 6: merge)
        enc_bl(16),         // 4: else_blk: bl args_only_proto_fn (target = kBase + 8*4)
        0x52800040u,        // 5: mov w0, #2 (x0 is overwritten; call_a's x0 unused)
        enc_bl(32),         // 6: merge: bl unknown_sink (target = kBase + 14*4)
        enc_ret(),          // 7: ret
    };
    const uint64_t kArgsOnlyTarget = kBase + 4u * 4u + 16u * 4u;
    auto roots_v2 = [](void* user, uint32_t /*call_inst_id*/, uint64_t target,
                       SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      const uint64_t expected = *static_cast<const uint64_t*>(user);
      if (target != expected || !out) return false;
      out->proto_known = true;
      out->ret_proto_known = false;
      out->proto_inferred = false;
      out->reg_mask = 1ULL;  // x0 arg only; return type unknown!
      out->ret_reg_mask = 0ULL;
      return true;
    };
    Built b{};
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = roots_v2;
    opts.call_arg_roots_user = const_cast<uint64_t*>(&kArgsOnlyTarget);
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, 8u, kBase, &opts, &b.fn) == HEX_OK);
    uint32_t call_b = kNoVal;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      if (!b.fn.insts[i].dead && b.fn.insts[i].op == OP_CALL && b.fn.insts[i].pc == kBase + 6u * 4u) {
        call_b = i;
      }
    }
    CHECK(call_b != kNoVal);
    // call_b MUST retain 2 args (x0 and the ambiguous v0 PHI, NOT trim v0 away!).
    CHECK(b.fn.insts[call_b].call_arg_cnt == 2u);
  }
}

// PR #10016 review a9bbc3ed / 4868479988 (HeyDeer):
// A saved register whose entry value is also read (e.g. Swift x20 context) is
// not a proven spill; a post-call reload into the same register does NOT prove
// that an opaque callee did not read [sp, #0] as an outgoing stack/vararg
// argument (a read-only callee leaves [sp, #0] intact for the restore).
// Unprototyped calls with possible stack arguments MUST fail closed; a known
// non-variadic prototype resolves cleanly.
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
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, 8u, true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
    CallPrototype proto{};
    proto.has_args = true;
    proto.arg_count = 0u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built bp;
      build_with_proto(bp, prog, 8u, variant, &lookup);
      CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
    }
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

// #10016, corpus 1660. A later conditional stack address must keep
// saves observable, but cannot turn them into arguments of an earlier BL.
static void test_sp_escape_reaches_call() {
  for (bool loop : {false, true}) {
    const uint32_t prog[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32),
        enc_stp_x_off(29u, 30u, 31u, 48),
        enc_add_x_sp(29u, 48u),
        enc_bl(32),
        enc_add_x_sp(8u, 8u),
        0xF100001Fu,  // cmp x0, #0
        0x9A881020u,  // csel x0, x1, x8, ne
        enc_bl(64),
        loop ? enc_cbz(0u, -5) : 0xD503201Fu,
        enc_ldp_x_off(29u, 30u, 31u, 48),
        enc_ldp_x_off(20u, 19u, 31u, 32),
        enc_add_sp(64u),
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown == loop);
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_FRAME_RECORD) == 0u);
  }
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
    // PR #10016 review a9bbc3ed / 4868479988: unbounded SP escape via CSEL
    // withholds both IR_MEM_CALLEE_SPILL and IR_MEM_PROLOGUE_CALLEE_SAVE, so
    // post-call reloads of x20/x19/x29/x30 cannot prove zero outgoing stack
    // args without a prototype; a known non-variadic prototype resolves cleanly.
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    TypeDesc arg0 = t_int("uint64_t", 64u);
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = &arg0;
    proto.arg_count = 1u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    Built bp;
    build_with_proto(bp, prog, sizeof(prog) / sizeof(prog[0]), Arm64AbiVariant::AAPCS64, &lookup);
    CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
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

  // 4. Warm-path frame restore does not exclude an opaque cold call
  //    consuming those same stack slots. The symbol in the comment is not a prototype.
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
    // PR #10016 review a9bbc3ed / 4868479988: dynamic unbounded SP escape
    // (`add x0, sp, x1`) withholds IR_MEM_CALLEE_SPILL / IR_MEM_PROLOGUE_CALLEE_SAVE
    // on `stp x29, x30, [sp, #-32]!`, so `bl helper` MUST fail closed without a
    // prototype (post-call reload does not prove zero outgoing stack args).
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    // C1-1: Under AAPCS64, prior `bl helper` clobbers x1..x7/v0..v7, so the cold call
    // cannot overflow register banks and cannot take stack arguments. Darwin/Swift below
    // still fail closed because anonymous variadic args start at [sp, #0].
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built darwin;
      build_unproto(darwin, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(darwin.table.count == 2u);
      CHECK(darwin.table.sites[0].unprototyped_stack_args_unknown);
      CHECK(darwin.table.sites[1].unprototyped_stack_args_unknown);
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
        0xFD0003E8u,                        // 10: cold: str d8, [sp, #0]   (9th double)
        0xFD0007E9u,                        // 11: str d9, [sp, #8]         (10th double)
        enc_bl(16),                         // 12: bl cold_fp11_overflow
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built darwin;
      build_unproto(darwin, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(darwin.table.count == 1u && darwin.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // 7b. Same frame, and nothing initializes [sp, #0..7] before the cold call.
  //     That is no proof the saved words are private: a 16-byte stack
  //     aggregate may leave its first eight bytes unwritten (F-02) and carry
  //     a saved register's value above them (PR #10016 review threads
  //     4837077589 and 4838360609). The call stays open in every variant, as
  //     do a byte store to [sp] (7c) and an escaped stack pointer (7d, 7e).
  {
    const uint32_t prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 16),   // 1: stp x19, x20, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        ldr_x20_x20,                        // 4: ldr x20, [x20]
        0xB40000A0u,                        // 5: cbz x0, +20 (-> 10: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 6: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 16),   // 7: ldp x19, x20, [sp, #16]
        0x910103FFu,                        // 8: add sp, sp, #64
        enc_ret(),                          // 9: ret
        enc_bl(16),                         // 10: cold: bl cold_noreturn
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
    // 7c. A one-byte write at [sp, #0] on the cold path may start the stack arguments.
    uint32_t c_prog[12];
    for (uint32_t i = 0u; i < 10u; ++i) c_prog[i] = prog[i];
    c_prog[10] = 0x390003E8u;  // strb w8, [sp]
    c_prog[11] = enc_bl(16);
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, c_prog, 12u, true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
    // 7d. An earlier helper receives SP + 40, above the saves; it may still
    //     index backwards into [sp, #0..7], so the cold call stays uncertain.
    const uint32_t d_prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 16),   // 1: stp x19, x20, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 40u),              // 4: add x0, sp, #40
        enc_bl(64),                         // 5: bl helper
        0xB40000A0u,                        // 6: cbz x0, +20 (-> 11: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 16),   // 8: ldp x19, x20, [sp, #16]
        0x910103FFu,                        // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_bl(16),                         // 11: cold: bl cold_noreturn
    };
    {
      Built b_darwin;
      build_unproto(b_darwin, d_prog, sizeof(d_prog) / sizeof(d_prog[0]), true,
                    Arm64AbiVariant::DARWIN_ARM64);
      CHECK(b_darwin.table.count == 2u && b_darwin.table.sites[1].unprototyped_stack_args_unknown);
      // C1-1: Under AAPCS64, prior `bl helper` clobbers x1..x7/v0..v7 so cold call cannot overflow.
      Built b_aapcs;
      build_unproto(b_aapcs, d_prog, sizeof(d_prog) / sizeof(d_prog[0]), true,
                    Arm64AbiVariant::AAPCS64);
      CHECK(b_aapcs.table.count == 2u && !b_aapcs.table.sites[1].unprototyped_stack_args_unknown);
    }
    // 7e. The stack address escapes through memory instead of a call argument.
    const uint32_t e_prog[] = {
        0xD10103FFu,                        // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 16),   // 1: stp x19, x20, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(8u, 40u),              // 4: add x8, sp, #40
        0xF9000028u,                        // 5: str x8, [x1]
        0xB40000A0u,                        // 6: cbz x0, +20 (-> 11: cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 16),   // 8: ldp x19, x20, [sp, #16]
        0x910103FFu,                        // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_bl(16),                         // 11: cold: bl cold_noreturn
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built e;
      build_unproto(e, e_prog, sizeof(e_prog) / sizeof(e_prog[0]), true, variant);
      CHECK(e.table.count == 1u && e.table.sites[0].unprototyped_stack_args_unknown);
    }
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
  //    Five FP arguments are explicitly written after the prior call; only
  //    v5..v7 remain, so a four-member HFA must overflow onto the stack.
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
        0x1E6E1000u, 0x1E6E1001u, 0x1E6E1002u, 0x1E6E1003u, 0x1E6E1004u, // fmov d0..d4,#1.0
        enc_bl(16),                         // 16: cold: bl cold_hfa_overflow
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u && b.table.sites[1].unprototyped_stack_args_unknown);
    const uint32_t cid = b.table.sites[1].call_inst_id;
    const IrInst& call = b.fn.insts[cid];
    // Check actual materialized FP values, not just the saved-store flag.
    uint32_t matches = 0u;
    for (uint32_t i = 0u; i < call.call_arg_cnt; ++i) {
      const uint32_t arg = b.fn.call_args[call.call_arg_off + i];
      if (arg < b.fn.num_insts && b.fn.insts[arg].reg_class == REG_CLASS_VEC &&
          b.fn.insts[arg].op == OP_FP_MOV && b.fn.insts[arg].subop == FP_MOV_IMM) ++matches;
    }
    CHECK(matches == 5u);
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

  // Moving the proven D0 result into D1 is real setup of a distinct
  // argument register, unlike leaving D0 untouched after g().
  const uint32_t moved[] = {
      enc_bl(16),
      0x1E604001u, // fmov d1,d0
      0x1E6E1000u, // fmov d0,#1.0
      enc_bl(32),
      enc_movz(0u, 7u),
      enc_ret(),
  };
  Built explicit_move;
  explicit_move.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  CHECK(build_and_optimize_arm64_ssa(explicit_move.ssa_arena, moved,
      sizeof(moved) / sizeof(moved[0]), kBase, &opts, &explicit_move.fn) == HEX_OK);
  const uint32_t moved_sink = call_at(explicit_move.fn, 3u);
  CHECK(moved_sink < explicit_move.fn.num_insts);
  const IrInst& moved_call = explicit_move.fn.insts[moved_sink];
  CHECK(moved_call.call_arg_cnt == 2u);
  CHECK(explicit_move.fn.call_args[moved_call.call_arg_off] != kNoVal);
  CHECK(explicit_move.fn.call_args[moved_call.call_arg_off + 1u] != kNoVal);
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
    CHECK(!b.fn.ret_is_fp && b.fn.ret_abi_ambiguous);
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
    CHECK(st == HEX_OK && res.validate.ok && res.text != nullptr && res.text_len > 0u);
    CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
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

  // Distinct RETs must not lose the opaque or GP return just because another
  // exit forwards a proven double. Both double exits are the positive control.
  {
    const uint32_t prog[] = {
        0xB4000060u, // cbz x0, -> 3
        enc_bl(16),  // known double
        enc_ret(),
        enc_bl(32),  // opaque, GP, or double
        enc_ret(),
    };
    for (uint32_t mode = 0u; mode < 3u; ++mode) {
      Built b;
      b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      SsaBuildOptions opts{};
      opts.run_optimize = true;
      opts.preserve_unprototyped_call_args = true;
      opts.call_arg_roots_user = &mode;
      opts.call_arg_roots_v2 = [](void* user, uint32_t, uint64_t target,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
        const uint32_t mode = *static_cast<const uint32_t*>(user);
        const bool first = target == kBase + 4u + 16u * 4u;
        if (!first && mode == 0u) return false;
        out->proto_known = true;
        out->ret_proto_known = true;
        const bool fp = first || mode == 2u;
        out->ret_reg_mask = fp ? (1ULL << SsaBuildOptions::kCallArgRootVecShift) : 1ULL;
        out->ret_fp_bits = fp ? 64u : 0u;
        return true;
      };
      CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                         kBase, &opts, &b.fn) == HEX_OK);
      if (mode == 2u) {
        CHECK(b.fn.has_ret_val && b.fn.ret_is_fp && !b.fn.ret_abi_ambiguous);
      } else {
        CHECK(b.fn.ret_abi_ambiguous && b.fn.has_ret_val);
      }
      for (uint32_t block = 0u; block < b.fn.num_blocks; ++block)
        if (b.fn.cfg.reachable_mask[block] && b.fn.terms[block].op == TERM_RET)
          CHECK(b.fn.terms[block].val != kNoVal);

      const SsaCallProtoLookup lookup{
        [](void* user, uint64_t target, uint32_t, CallPrototype* out) -> bool {
          const uint32_t mode = *static_cast<const uint32_t*>(user);
          const bool first = target == kBase + 4u + 16u * 4u;
          if (!first && mode == 0u) return false;
          *out = make_proto(nullptr, 0u);
          out->has_return = true;
          out->ret = first || mode == 2u ? t_double() : t_int("int64_t", 64u);
          return true;
        }, &mode};
      alignas(16) static uint8_t output[512u * 1024u];
      alignas(16) static uint8_t scratch[1024u * 1024u];
      hex::Arena oa, sa;
      oa.init_fixed(output, sizeof(output));
      sa.init_fixed(scratch, sizeof(scratch));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.protos = &lookup;
      IrV2Result result{};
      const HexStatus status = decompile_arm64_ir_v2(oa, sa, in, &result);
      if (mode == 2u) {
        CHECK(status == HEX_OK && result.text != nullptr);
        CHECK(std::strstr(result.text, "return ") != nullptr);
      } else {
        CHECK(status == HEX_OK && result.validate.ok && result.text != nullptr && result.text_len > 0u);
        CHECK((result.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
      }
    }
  }

  // A known zero-argument void call must not invent X0 consumption
  // from its legacy inline operands on the other exit.
  {
    const uint32_t prog[] = {
        enc_bl(16),   // g: double(void)
        0xB4000073u, // cbz x19, -> 4
        enc_bl(32),   // h: void(void)
        0x1E6E1000u, // fmov d0,#1.0
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      if (target == kBase + 16u * 4u) {
        out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
        out->ret_fp_bits = 64u;
      } else {
        out->ret_is_void = true;
      }
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                         kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.has_ret_val && b.fn.ret_is_fp && !b.fn.ret_abi_ambiguous);
  }
  // A declared GP wrapper and proven GP callee agree; an unused SCVTF
  // must not replace the declared result.
  {
    const uint32_t prog[] = {enc_bl(16), 0x9E620000u, enc_ret()};
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.explicit_ret_bank = SsaBuildOptions::ExplicitRetBank::GP;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                         kBase, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.has_ret_val && !b.fn.ret_is_fp && !b.fn.ret_abi_ambiguous);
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

  // Opaque D0 forwarding cannot be resolved by an unchanged entry X0/D0:
  // `double f(long c, double x) { if (c) return g(); return x; }` fits it
  // exactly as well as a GP result does.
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
  // HFA: `struct P { double x, y; } f(long c, double x) { if (c) return k();
  // return (struct P){x, 2.0}; }`. Only the D1 definition explains the
  // fmov, so it is FP evidence even with a GP arm next to the opaque one.
  for (bool gp_arm : {false, true}) {
    const uint32_t prog[] = {
        0xB4000060u,  // cbz x0, -> 3
        enc_bl(16),
        enc_ret(),
        gp_arm ? 0xD28000E0u : 0xD503201Fu,  // mov x0, #7 | nop
        0x1E601001u,  // fmov d1, #2.0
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

  // 11. Positive: variadic prototype `double g(int, ...)` where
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


static void test_hva1_128bit_not_misclassified_as_scalar_fp() {
  // Known callee returning 1-element 128-bit HVA (struct { float32x4_t v; } in v0).
  // After fixing ir_decompile.cpp:244 (!mat.ret.is_aggregate), ret_fp_bits must
  // remain 0u and call_ret_is_scalar_fp must NOT fire for 128-bit HVA.
  const uint32_t prog[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      enc_bl(16),   // bl get_hva1 (target = kBase + 4 + 64)
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),    // ret
  };
  static MemberDesc hva_member{};
  hva_member.type_name = "float32x4_t";
  hva_member.bits = 128u;
  hva_member.bytes = 16u;
  hva_member.byte_offset = 0u;
  hva_member.alignment = 16u;
  static TypeDesc hva_ret{};
  hva_ret.type_name = "struct Hva1";
  hva_ret.bits = 128u;
  hva_ret.bytes = 16u;
  hva_ret.has_explicit_bytes = true;
  hva_ret.alignment = 16u;
  hva_ret.is_aggregate = TriBool::TRUE_VAL;
  hva_ret.is_hva = TriBool::TRUE_VAL;
  hva_ret.has_layout = true;
  hva_ret.members = &hva_member;
  hva_ret.member_count = 1u;

  auto resolve_hva1 = [](void*, uint64_t target, uint32_t, CallPrototype* out) -> bool {
    if (target != kBase + 4ULL + 16ULL * 4ULL) return false;
    *out = CallPrototype{};
    out->has_args = true;
    out->has_return = true;
    out->fixed_param_count = -1;
    out->ret = hva_ret;
    return true;
  };
  const SsaCallProtoLookup lookup{resolve_hva1, nullptr};
  hex::decompiler::UserDecompileContext uctx{};
  CHECK(uctx.set_func("f", 1u, "double", 6u) == HEX_OK);

  alignas(16) static uint8_t out_buf[256u * 1024u];
  alignas(16) static uint8_t scratch_buf[256u * 1024u];
  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = sizeof(prog) / sizeof(prog[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.protos = &lookup;
  in.user_ctx = &uctx;
  IrV2Result res{};
  // Forwarding a 128-bit HVA as a declared scalar double MUST fail closed.
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_ERR_UNSUPPORTED);
}

static void test_swift_multi_return_preserves_x0_alongside_d0() {
  // Unprototyped Swift callee returns (Int, Double) in (x0, d0).
  // Caller stores d0 to [x19] (live non-ret use of d0) and returns x0.
  const uint32_t prog[] = {
      0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
      0xAA0003F3u,  // mov x19, x0
      enc_bl(16),   // bl swift_returns_int_and_double
      0xFD000260u,  // str d0, [x19]
      0xA8C17BFDu,  // ldp x29, x30, [sp], #16
      enc_ret(),    // ret
  };
  // Positive: DARWIN_SWIFT_ARM64 must preserve x0 alongside live d0 use.
  {
    alignas(16) static uint8_t buf[256u * 1024u];
    hex::Arena a;
    a.init_fixed(buf, sizeof(buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.darwin_abi = true;
    opts.is_swift_abi = true;
    CHECK(build_arm64_ssa(a, prog, sizeof(prog) / sizeof(prog[0]), kBase, &opts, &fn) == HEX_OK);
    CHECK(optimize_arm64_ssa(a, fn) == HEX_OK);
    CHECK(fn.is_swift_abi);
    CHECK(fn.has_ret_val && !fn.ret_is_fp);
  }
  // Negative / Contrast: AAPCS64 (C ABI) enforces GP/FP mutual exclusion -> void.
  {
    alignas(16) static uint8_t buf[256u * 1024u];
    hex::Arena a;
    a.init_fixed(buf, sizeof(buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.darwin_abi = false;
    opts.is_swift_abi = false;
    CHECK(build_arm64_ssa(a, prog, sizeof(prog) / sizeof(prog[0]), kBase, &opts, &fn) == HEX_OK);
    CHECK(optimize_arm64_ssa(a, fn) == HEX_OK);
    CHECK(!fn.is_swift_abi);
    CHECK(!fn.has_ret_val);
  }
}

static void test_swift_scvtf_x0_to_d0_preserves_gp_component() {
  // Swift ABI can return both GP (x0) and FP (d0) simultaneously.
  // Computing X0 and D0 without a signature could mean a scalar or
  // a Swift multi-register result. Do not publish either guess as proven.
  const uint32_t prog[] = {
      0x9B017C00u,  // 0: mul x0, x0, x1
      0x9E620000u,  // 1: scvtf d0, x0
      enc_ret(),    // 2: ret
  };
  alignas(16) static uint8_t buf[256u * 1024u];
  hex::Arena a;
  a.init_fixed(buf, sizeof(buf));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.run_optimize = true;
  opts.darwin_abi = true;
  opts.is_swift_abi = true;
  CHECK(build_and_optimize_arm64_ssa(a, prog, sizeof(prog) / sizeof(prog[0]), kBase, &opts, &fn) == HEX_OK);
  CHECK(!fn.ret_is_fp && fn.ret_abi_ambiguous);
  const uint32_t load[] = {
      0x91002000u, // add x0,x0,#8
      0xFD400000u, // ldr d0,[x0]
      enc_ret(),
  };
  a.reset();
  fn = SsaFunction{};
  CHECK(build_and_optimize_arm64_ssa(a, load, sizeof(load) / sizeof(load[0]), kBase, &opts, &fn) == HEX_OK);
  CHECK(!fn.ret_is_fp && fn.ret_abi_ambiguous);
  // With X0 unchanged, a D0 load addressed from X0 is classified like any
  // other D0 computation over an unchanged X0 (SCVTF D0,X0; a load from X20):
  // the incoming X0 is not a result component, so D0 is the scalar result.
  const uint32_t unchanged[] = {0xFD400000u, enc_ret()};
  a.reset();
  fn = SsaFunction{};
  CHECK(build_and_optimize_arm64_ssa(a, unchanged, sizeof(unchanged) / sizeof(unchanged[0]), kBase, &opts, &fn) == HEX_OK);
  CHECK(fn.ret_is_fp && !fn.ret_abi_ambiguous);
}

static void test_darwin_local_struct_vs_straddling_and_large_non_timeout() {
  // Opaque Darwin call: pointer argument and anonymous stack argument may alias.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // sub sp, sp, #16
        0x52800168u,             // mov w8, #11
        0x528002C9u,             // mov w9, #22
        0xB90003E8u,             // str w8, [sp, #0]
        0xB90007E9u,             // str w9, [sp, #4]
        0x910003E0u,             // mov x0, sp
        enc_bl(16),              // bl ext_fn
        enc_add_sp(16u),         // add sp, sp, #16
        enc_ret(),               // ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    // Positive control: an authoritative fixed pointer-only prototype excludes
    // anonymous stack arguments without guessing from the address.
    const TypeDesc arg = t_ptr("void *");
    ProtoEntry e{bl_target(6u, 16), make_proto(&arg, 1u)};
    ProtoTable pt{&e, 1u, 0u};
    Built known;
    build(known, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64, &pt);
    CHECK(known.table.count == 1u && known.table.sites[0].has_proto);
    CHECK(!known.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Negative A: Straddling 8-byte store stur x9, [sp, #4] (end = 12 > 8) must fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),         // sub sp, sp, #16
        enc_movz(9u, 42u),       // mov x9, #42
        0xF80043E9u,             // stur x9, [sp, #4]
        0x910003E0u,             // mov x0, sp
        enc_bl(16),              // bl ext_fn
        enc_add_sp(16u),         // add sp, sp, #16
        enc_ret(),               // ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Performance / Non-timeout: Large Darwin function with many high-offset local
  // stores/loads (>= sp+8) and many unprototyped calls must complete fast without
  // false rejection.
  {
    static uint32_t big[1024];
    uint32_t nw = 0u;
    big[nw++] = enc_sub_sp(256u);  // sub sp, sp, #256
    for (uint32_t rep = 0u; rep < 60u; ++rep) {
      const uint32_t slot = 1u + (rep % 20u);  // [sp, #8] .. [sp, #160]
      big[nw++] = enc_movz(9u, rep + 1u);
      big[nw++] = 0xF90003E9u | (slot << 10u);  // str x9, [sp, #slot*8]
      big[nw++] = enc_movz(0u, rep);
      big[nw++] = enc_bl(400);                  // bl unproto_helper
      big[nw++] = 0xF94003E8u | (slot << 10u);  // ldr x8, [sp, #slot*8]
    }
    big[nw++] = enc_add_sp(256u);
    big[nw++] = enc_ret();

    alignas(16) static uint8_t big_buf[2u * 1024u * 1024u];
    hex::Arena a;
    a.init_fixed(big_buf, sizeof(big_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.darwin_abi = true;
    CHECK(build_arm64_ssa(a, big, nw, kBase, &opts, &fn) == HEX_OK);
    CHECK(optimize_arm64_ssa(a, fn) == HEX_OK);
    SsaCallAbiTable tbl{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, nullptr, a, &tbl) == HEX_OK);
    CHECK(tbl.count == 60u);
    // F-02: dead/unreloaded stores at [sp, #8..160] must fail closed while still
    // completing fast without O(calls * stores * loads) timeout.
    for (uint32_t ci = 0u; ci < tbl.count; ++ci) {
      CHECK(tbl.sites[ci].unprototyped_stack_args_unknown);
    }
  }
}

static void test_possible_bank_overflow_with_positional_hole() {
  // AAPCS64: 7 GP args (x0..x6) where x2 is a kNoVal positional hole (unwritten
  // clobber from a prior call whose x0 was NOT used), plus an unexplained stack
  // store at [sp, #0]. Must still detect gp_prefix == 7 >= 7 (possible_bank_overflow).
  const uint32_t prog[] = {
      enc_sub_sp(32u),     // 0: sub sp, sp, #32
      enc_movz(0u, 1u),    // 1: mov x0, #1
      enc_movz(1u, 2u),    // 2: mov x1, #2
      enc_movz(3u, 4u),    // 3: mov x3, #4
      enc_movz(4u, 5u),    // 4: mov x4, #5
      enc_movz(5u, 6u),    // 5: mov x5, #6
      enc_movz(6u, 7u),    // 6: mov x6, #7
      enc_movz(9u, 99u),   // 7: mov x9, #99
      enc_str_x_sp(9u, 0u),// 8: str x9, [sp, #0]
      enc_bl(16),          // 9: bl target (call_args has 7 GP entries)
      enc_add_sp(32u),     // 10: add sp, sp, #32
      enc_ret(),           // 11: ret
  };
  alignas(16) static uint8_t buf[256u * 1024u];
  hex::Arena a;
  a.init_fixed(buf, sizeof(buf));
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.run_optimize = true;
  opts.preserve_unprototyped_call_args = true;
  CHECK(build_arm64_ssa(a, prog, sizeof(prog) / sizeof(prog[0]), kBase, &opts, &fn) == HEX_OK);
  CHECK(optimize_arm64_ssa(a, fn) == HEX_OK);
  // Inject a kNoVal positional hole at x2 in fn.call_args to verify hole-safe
  // bank overflow detection directly.
  uint32_t call_id = kNoVal;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (!fn.insts[i].dead && fn.insts[i].op == OP_CALL) { call_id = i; break; }
  }
  CHECK(call_id != kNoVal);
  const IrInst& ci = fn.insts[call_id];
  CHECK(ci.call_arg_cnt >= 7u);
  fn.call_args[ci.call_arg_off + 2u] = kNoVal;

  SsaCallAbiTable tbl{};
  CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, nullptr, a, &tbl) == HEX_OK);
  CHECK(tbl.count == 1u);
  CHECK(tbl.sites[0].unprototyped_stack_args_unknown);

  // Also test FP bank overflow (5 FP args v0..v4) with a kNoVal positional hole at v1.
  const uint32_t fp_prog[] = {
      enc_sub_sp(32u),
      0xFD400260u, 0xFD400661u, 0xFD400A62u, 0xFD400E63u, 0xFD401264u,
      enc_movz(9u, 77u),
      enc_str_x_sp(9u, 0u),
      enc_bl(16),
      enc_add_sp(32u),
      enc_ret(),
  };
  a.reset();
  SsaFunction fp_fn{};
  CHECK(build_arm64_ssa(a, fp_prog, sizeof(fp_prog) / sizeof(fp_prog[0]), kBase, &opts, &fp_fn) == HEX_OK);
  CHECK(optimize_arm64_ssa(a, fp_fn) == HEX_OK);
  uint32_t fp_call_id = kNoVal;
  for (uint32_t i = 0u; i < fp_fn.num_insts; ++i) {
    if (!fp_fn.insts[i].dead && fp_fn.insts[i].op == OP_CALL) { fp_call_id = i; break; }
  }
  CHECK(fp_call_id != kNoVal);
  const IrInst& fci = fp_fn.insts[fp_call_id];
  CHECK(fci.call_arg_cnt >= 5u);
  fp_fn.call_args[fci.call_arg_off + fci.call_arg_cnt - 4u] = kNoVal;
  SsaCallAbiTable fp_tbl{};
  CHECK(materialize_ssa_call_sites(fp_fn, Arm64AbiVariant::AAPCS64, nullptr, a, &fp_tbl) == HEX_OK);
  CHECK(fp_tbl.count == 1u);
  CHECK(fp_tbl.sites[0].unprototyped_stack_args_unknown);

  // Boundary negative (F-4): after a dominating call clobbers x6..x7 and v4..v7
  // (so no entry OP_PARAMs can be forwarded per F-04), gp=6 (with hole at x2) +
  // fp=4 (with hole at v1) is strictly below overflow thresholds (7 / 5).
  {
    const uint32_t neg_prog[] = {
        enc_sub_sp(32u),
        enc_bl(64),                                          // dominating call clobbers x6..x7, v4..v7
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u),
        enc_movz(3u, 4u), enc_movz(4u, 5u), enc_movz(5u, 6u),
        0xFD400260u, 0xFD400661u, 0xFD400A62u, 0xFD400E63u,  // ldr d0..d3, [x19, #...]
        enc_movz(9u, 88u),
        enc_str_x_sp(9u, 0u),
        enc_bl(16),
        enc_add_sp(32u),
        enc_ret(),
    };
    a.reset();
    SsaFunction neg_fn{};
    CHECK(build_arm64_ssa(a, neg_prog, sizeof(neg_prog) / sizeof(neg_prog[0]), kBase, &opts, &neg_fn) == HEX_OK);
    CHECK(optimize_arm64_ssa(a, neg_fn) == HEX_OK);
    uint32_t cid = kNoVal;
    for (uint32_t i = 0u; i < neg_fn.num_insts; ++i) {
      if (!neg_fn.insts[i].dead && neg_fn.insts[i].op == OP_CALL) cid = i;  // 2nd call
    }
    CHECK(cid != kNoVal);
    const IrInst& nci = neg_fn.insts[cid];
    CHECK(nci.call_arg_cnt == 10u);  // 6 GP + 4 FP
    neg_fn.call_args[nci.call_arg_off + 2u] = kNoVal;      // hole at x2
    neg_fn.call_args[nci.call_arg_off + 6u + 1u] = kNoVal; // hole at v1
    SsaCallAbiTable neg_tbl{};
    CHECK(materialize_ssa_call_sites(neg_fn, Arm64AbiVariant::AAPCS64, nullptr, a, &neg_tbl) == HEX_OK);
    CHECK(neg_tbl.count == 2u);
    CHECK(!neg_tbl.sites[1].unprototyped_stack_args_unknown);

    // Fail-closed boundary (F-4): cnt > 16 (exceeds GP 8 + FP 8 banks) must fail closed.
    uint32_t* over_args = a.alloc<uint32_t>(17u);
    CHECK(over_args != nullptr);
    for (uint32_t k = 0u; k < 17u; ++k) over_args[k] = kNoVal;
    neg_fn.call_args = over_args;
    neg_fn.num_call_args = 17u;
    neg_fn.insts[cid].call_arg_off = 0u;
    neg_fn.insts[cid].call_arg_cnt = 17u;
    SsaCallAbiTable over_tbl{};
    CHECK(materialize_ssa_call_sites(neg_fn, Arm64AbiVariant::AAPCS64, nullptr, a, &over_tbl) == HEX_OK);
    CHECK(over_tbl.count == 2u);
    CHECK(over_tbl.sites[1].unprototyped_stack_args_unknown);
  }
}


static void test_ir_decompile_gpr2_and_hfa2_ret_roots() {
  // 1. GPR2 (__int128) return: ret_reg_mask must include BOTH x0 (bit 0) and x1 (bit 1).
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        enc_bl(16),   // bl get_i128 (target = kBase + 4 + 64)
        0xA8C17BFDu,  // ldp x29, x30, [sp], #16
        enc_ret(),    // ret (returns x0)
    };
    auto resolve_i128 = [](void*, uint64_t target, uint32_t, CallPrototype* out) -> bool {
      if (target != kBase + 4ULL + 16ULL * 4ULL) return false;
      *out = CallPrototype{};
      out->has_args = true;
      out->has_return = true;
      out->fixed_param_count = -1;
      out->ret.type_name = "__int128";
      out->ret.bits = 128u;
      out->ret.bytes = 16u;
      out->ret.alignment = 16u;
      out->ret.is_signed = TriBool::TRUE_VAL;
      return true;
    };
    const SsaCallProtoLookup lookup{resolve_i128, nullptr};
    alignas(16) static uint8_t out_buf[256u * 1024u];
    alignas(16) static uint8_t scratch_buf[256u * 1024u];
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = sizeof(prog) / sizeof(prog[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    CHECK(res.text != nullptr && std::strstr(res.text, "return ") != nullptr);
  }
  // 2. HFA-2 (struct { float a, b; }) return: must NOT be blocked by !mat.ret.is_aggregate,
  //    and forwarding it as a declared scalar float must fail closed because v1 is also returned.
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        enc_bl(16),   // bl get_hfa2
        0xA8C17BFDu,  // ldp x29, x30, [sp], #16
        enc_ret(),    // ret
    };
    static MemberDesc hfa_members[2] = {};
    hfa_members[0].type_name = "float";
    hfa_members[0].bits = 32u;
    hfa_members[0].bytes = 4u;
    hfa_members[0].byte_offset = 0u;
    hfa_members[0].alignment = 4u;
    hfa_members[1].type_name = "float";
    hfa_members[1].bits = 32u;
    hfa_members[1].bytes = 4u;
    hfa_members[1].byte_offset = 4u;
    hfa_members[1].alignment = 4u;
    static TypeDesc hfa_ret{};
    hfa_ret.type_name = "struct Hfa2";
    hfa_ret.bits = 64u;
    hfa_ret.bytes = 8u;
    hfa_ret.has_explicit_bytes = true;
    hfa_ret.alignment = 4u;
    hfa_ret.is_aggregate = TriBool::TRUE_VAL;
    hfa_ret.is_hfa = TriBool::TRUE_VAL;
    hfa_ret.has_layout = true;
    hfa_ret.members = hfa_members;
    hfa_ret.member_count = 2u;

    auto resolve_hfa2 = [](void*, uint64_t target, uint32_t, CallPrototype* out) -> bool {
      if (target != kBase + 4ULL + 16ULL * 4ULL) return false;
      *out = CallPrototype{};
      out->has_args = true;
      out->has_return = true;
      out->fixed_param_count = -1;
      out->ret = hfa_ret;
      return true;
    };
    const SsaCallProtoLookup lookup{resolve_hfa2, nullptr};
    hex::decompiler::UserDecompileContext uctx{};
    CHECK(uctx.set_func("f", 1u, "float", 5u) == HEX_OK);
    alignas(16) static uint8_t out_buf[256u * 1024u];
    alignas(16) static uint8_t scratch_buf[256u * 1024u];
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = sizeof(prog) / sizeof(prog[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.user_ctx = &uctx;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_ERR_UNSUPPORTED);
  }
}


static void test_swift_known_fp_only_proto_in_phi_join() {
  // F-2: In Swift ABI (DARWIN_SWIFT_ARM64), a known FP-only prototype (double foo())
  // joined via PHI with an explicit scalar double (fmov d0, #1.0) MUST be classified
  // as FP (not fall through to evidence |= kGp).
  const uint32_t prog[] = {
      0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
      0x34000060u,  // 1: cbz w0, +12 (-> word 4)
      enc_bl(16),   // 2: bl known_double (target = kBase + 8 + 64)
      0x14000002u,  // 3: b +8 (-> word 5)
      0x1E6E1000u,  // 4: fmov d0, #1.0
      0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
      enc_ret(),    // 6: ret
  };
  auto resolve_known_double = [](void*, uint64_t target, uint32_t, CallPrototype* out) -> bool {
    if (target != kBase + 8ULL + 16ULL * 4ULL) return false;
    *out = CallPrototype{};
    out->has_args = true;
    out->has_return = true;
    out->fixed_param_count = -1;
    out->ret = t_double();
    return true;
  };
  const SsaCallProtoLookup lookup{resolve_known_double, nullptr};
  alignas(16) static uint8_t out_buf[256u * 1024u];
  alignas(16) static uint8_t scratch_buf[256u * 1024u];
  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Inputs in{};
  in.words = prog;
  in.word_count = sizeof(prog) / sizeof(prog[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
  in.swift_abi = true;
  in.protos = &lookup;
  IrV2Result res{};
  CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
  CHECK(res.text != nullptr && std::strstr(res.text, "double ") != nullptr);
}

static void test_ir_decompile_swift_multi_known_proto_and_naming() {
  alignas(16) static uint8_t out_buf[256u * 1024u];
  alignas(16) static uint8_t scratch_buf[256u * 1024u];
  hex::Arena out_arena, scratch_arena;

  // (a) F-3: in.abi_variant == DARWIN_SWIFT_ARM64 with in.swift_abi == false
  // must propagate is_swift_abi to both SSA and C backend naming (swift_self for x20).
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0xAA1403E0u,  // 1: mov x0, x20 (reads Swift self register x20)
        0x91000400u,  // 2: add x0, x0, #1
        0xA8C17BFDu,  // 3: ldp x29, x30, [sp], #16
        enc_ret(),    // 4: ret
    };
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = sizeof(prog) / sizeof(prog[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    in.swift_abi = false;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    CHECK(res.text != nullptr && std::strstr(res.text, "swift_self") != nullptr);
  }

  // (b) F-6: Known SWIFT_MULTI prototype (24B aggregate returned in x0, x1, x2)
  // passes through resolve_call_arg_roots_v2 (ir_decompile.cpp:245,274-282) with
  // ret_proto_known == true and ret_reg_mask covering x0..x2 (not blocked by !is_aggregate).
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 1: bl swift_multi_ret (target = kBase + 4 + 64)
        0xA8C17BFDu,  // 2: ldp x29, x30, [sp], #16
        enc_ret(),    // 3: ret
    };
    auto resolve_swift_multi = [](void*, uint64_t target, uint32_t, CallPrototype* out) -> bool {
      if (target != kBase + 4ULL + 16ULL * 4ULL) return false;
      *out = CallPrototype{};
      out->has_args = true;
      out->has_return = true;
      out->fixed_param_count = -1;
      out->ret.type_name = "struct SwiftTriple";
      out->ret.is_aggregate = TriBool::TRUE_VAL;
      out->ret.bits = 192u;
      out->ret.bytes = 24u;
      out->ret.has_explicit_bytes = true;
      out->ret.alignment = 8u;
      return true;
    };
    CallPrototype proto{};
    CHECK(resolve_swift_multi(nullptr, kBase + 4ULL + 16ULL * 4ULL, 0u, &proto));
    hex::decomp::ir::IrCallSiteMaterialization mat{};
    hex::decomp::ir::materialize_call_abi(
        Arm64AbiVariant::DARWIN_SWIFT_ARM64, kBase + 4ULL + 16ULL * 4ULL, proto, mat);
    CHECK(mat.ret.kind == hex::decomp::ir::CallReturnKind::SWIFT_MULTI);
    CHECK(mat.ret.is_aggregate && !mat.ret.partial);
    CHECK(mat.ret.reg_count == 3u && mat.gp_ret_mask == 0x7u);

    // Forwarding a 24B SWIFT_MULTI aggregate as an implicit scalar return fails closed
    // cleanly at validation rather than silently dropping x1..x2.
    const SsaCallProtoLookup lookup{resolve_swift_multi, nullptr};
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = sizeof(prog) / sizeof(prog[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    in.swift_abi = false;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_ERR_UNSUPPORTED);
  }
}



static uint32_t count_call_arg_flags_at_pc(const SsaFunction& fn, IrOp op, uint32_t word_idx, uint16_t flag) {
  const uint64_t pc = pc_of(word_idx);
  uint32_t n = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (!fn.insts[i].dead && fn.insts[i].op == op && fn.insts[i].pc == pc &&
        (fn.insts[i].call_arg_flags & flag) != 0u) {
      ++n;
    }
  }
  return n;
}

static void test_pr10016_stack_escape_prologue_save_and_escaped_ptr_bounds() {
  auto enc_movz_w = [](uint32_t rd, uint32_t imm16) -> uint32_t {
    return 0x52800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
  };
  auto enc_str_w_sp = [](uint32_t rt, uint32_t imm_bytes) -> uint32_t {
    return 0xB90003E0u | (((imm_bytes / 4u) & 0xFFFu) << 10u) | (rt & 31u);
  };
  auto enc_stur_x_sp = [](uint32_t rt, int32_t imm9) -> uint32_t {
    return 0xF80003E0u | ((static_cast<uint32_t>(imm9) & 0x1FFu) << 12u) | (rt & 31u);
  };
  auto enc_cmp_x_zero = [](uint32_t rn) -> uint32_t {
    return 0xF100001Fu | ((rn & 31u) << 5u);
  };
  auto enc_csel_x_ne = [](uint32_t rd, uint32_t rn, uint32_t rm) -> uint32_t {
    return 0x9A801000u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
  };

  // [NEG-10] Clang top-of-frame stp x29,x30,[sp,#48] + stp x19,x20,[sp,#32]
  //         + fixed-offset &local escape + cold noreturn bl __stack_chk_fail.
  //         Must keep C-elision flags (IR_MEM_CALLEE_SPILL / IR_MEM_FRAME_RECORD) == 0,
  //         set IR_MEM_PROLOGUE_CALLEE_SAVE, but keep the opaque cold call uncertain.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 16u),              // 4: add x0, sp, #16 (&local)
        enc_bl(32),                         // 5: bl helper
        enc_cbz(0u, 5),                     // 6: cbz x0, -> 11 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 8: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                    // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_bl(64),                         // 11: cold: bl __stack_chk_fail
    };
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::AAPCS64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
      CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_CALLEE_SPILL) == 0u);
      CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_FRAME_RECORD) == 0u);
      CHECK(count_call_arg_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_PROLOGUE_CALLEE_SAVE) == 2u);
      CHECK(count_call_arg_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_PROLOGUE_CALLEE_SAVE) == 2u);
      CHECK(b.table.count == 2u);
      CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
      if (variant == Arm64AbiVariant::DARWIN_ARM64) {
        CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
      } else {
        CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
      }
    }
  }

  // [NEG-11] Prologue x19..x22 (4 callee-saved regs) + fixed-offset &local + cold noreturn.
  {
    const uint32_t prog[] = {
        enc_sub_sp(80u),                    // 0: sub sp, sp, #80
        enc_stp_x_off(21u, 22u, 31u, 32),   // 1: stp x21, x22, [sp, #32]
        enc_stp_x_off(19u, 20u, 31u, 48),   // 2: stp x19, x20, [sp, #48]
        enc_stp_x_off(29u, 30u, 31u, 64),   // 3: stp x29, x30, [sp, #64]
        enc_add_x_sp(29u, 64u),             // 4: add x29, sp, #64
        enc_add_x_sp(0u, 16u),              // 5: add x0, sp, #16 (&local)
        enc_bl(32),                         // 6: bl helper
        enc_cbz(0u, 6),                     // 7: cbz x0, -> 13 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 64),   // 8: ldp x29, x30, [sp, #64]
        enc_ldp_x_off(19u, 20u, 31u, 48),   // 9: ldp x19, x20, [sp, #48]
        enc_ldp_x_off(21u, 22u, 31u, 32),   // 10: ldp x21, x22, [sp, #32]
        enc_add_sp(80u),                    // 11: add sp, sp, #80
        enc_ret(),                          // 12: ret
        enc_bl(64),                         // 13: cold: bl __stack_chk_fail
    };
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::AAPCS64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
      CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_CALLEE_SPILL) == 0u);
      CHECK(count_call_arg_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_PROLOGUE_CALLEE_SAVE) == 2u);
      CHECK(count_call_arg_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_PROLOGUE_CALLEE_SAVE) == 2u);
      CHECK(b.table.count == 2u);
      CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
      if (variant == Arm64AbiVariant::DARWIN_ARM64) {
        CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
      } else {
        CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
      }
    }
  }

  // [NEG-1] Cold noreturn with prologue x19,x20 at [sp, #0] (off < 8) + fixed-offset &local:
  //         off >= 8LL guard MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 0),    // 1: stp x19, x20, [sp, #0] (off == 0 < 8!)
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 24u),              // 4: add x0, sp, #24 (&local)
        enc_bl(32),                         // 5: bl helper
        enc_cbz(0u, 5),                     // 6: cbz x0, -> 11 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 0),    // 8: ldp x19, x20, [sp, #0]
        enc_add_sp(64u),                    // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_bl(64),                         // 11: cold: bl cold_vararg
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
  }

  // [NEG-2] Cold noreturn with prologue x19,x20 at [sp, #32] (off >= 8) + fixed-offset &local,
  //         but cold path writes a non-frame store to [sp, #0] under AAPCS64 (!check_all_stores):
  //         [sp, #0..7] cleanliness guard MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 16u),              // 4: add x0, sp, #16 (&local)
        enc_bl(32),                         // 5: bl helper
        enc_cbz(0u, 5),                     // 6: cbz x0, -> 11 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 8: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                    // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_movz(8u, 77u),                  // 11: cold: mov x8, #77
        enc_str_x_sp(8u, 0u),               // 12: str x8, [sp, #0] (dirties [sp, #0..7]!)
        enc_bl(64),                         // 13: bl cold_fn
    };
    Built b_darwin;
    build_unproto(b_darwin, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b_darwin.table.count == 2u);
    CHECK(!b_darwin.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(b_darwin.table.sites[1].unprototyped_stack_args_unknown);
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
  }

  // An interior pointer can observe the saved pair via negative offsets.
  // The same prologue without an escape retains the ordinary spill proof.
  for (bool escape : {false, true}) {
    const uint32_t prog[] = {
        enc_stp_x_pre(29u, 30u, 31u, -32),
        enc_add_x_sp(29u, 0u),
        escape ? enc_add_x_sp(0u, 16u) : enc_movz(0u, 1u),
        enc_bl(16),
        enc_ldp_x_post(29u, 30u, 31u, 32),
        enc_ret(),
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD) ==
            (escape ? 0u : 2u));
      if (escape) {
        CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD) == 0u);
        CHECK(count_call_arg_flags_at_pc(b.fn, OP_MEM_STORE, 0u, IR_MEM_PROLOGUE_CALLEE_SAVE) == 2u);
      }
    }
  }

  // [NEG-3] Direct escape of saved slot ([sp, #48] frame record and [sp, #32] x19 save):
  //         MUST NOT mark escaped slot as IR_MEM_FRAME_RECORD, IR_MEM_CALLEE_SPILL,
  //         or IR_MEM_PROLOGUE_CALLEE_SAVE; cold call seeing directly escaped x19 MUST fail closed.
  {
    const uint32_t prog_fp[] = {
        enc_sub_sp(64u),                    // 0
        enc_stp_x_off(29u, 30u, 31u, 48),   // 1: [-16, 0)
        enc_add_x_sp(0u, 48u),              // 2: direct escape of [sp, #48]!
        enc_bl(16),                         // 3: bl helper
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 4
        enc_add_sp(64u),                    // 5
        enc_ret(),                          // 6
    };
    Built b_fp;
    build_unproto(b_fp, prog_fp, sizeof(prog_fp) / sizeof(prog_fp[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(count_any_mem_flags_at_pc(b_fp.fn, OP_MEM_STORE, 1u, IR_MEM_FRAME_RECORD) == 0u);
    CHECK(count_any_mem_flags_at_pc(b_fp.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_call_arg_flags_at_pc(b_fp.fn, OP_MEM_STORE, 1u, IR_MEM_PROLOGUE_CALLEE_SAVE) < 2u);

    const uint32_t prog_x19[] = {
        enc_sub_sp(64u),                    // 0
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: x19 at [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2
        enc_add_x_sp(29u, 48u),             // 3
        enc_add_x_sp(0u, 32u),              // 4: direct escape of x19 slot [sp, #32]!
        enc_bl(32),                         // 5: bl helper
        enc_cbz(0u, 5),                     // 6: cbz x0, -> 11 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 8
        enc_add_sp(64u),                    // 9
        enc_ret(),                          // 10
        enc_bl(64),                         // 11: cold: bl cold_fn
    };
    Built b_x19;
    build_unproto(b_x19, prog_x19, sizeof(prog_x19) / sizeof(prog_x19[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(count_any_mem_flags_at_pc(b_x19.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_call_arg_flags_at_pc(b_x19.fn, OP_MEM_STORE, 1u, IR_MEM_PROLOGUE_CALLEE_SAVE) < 2u);
    CHECK(b_x19.table.count == 2u);
    CHECK(b_x19.table.sites[1].unprototyped_stack_args_unknown);
  }

  // [NEG-4] CSEL dynamic SP escape MUST block IR_MEM_CALLEE_SPILL, IR_MEM_FRAME_RECORD,
  //         AND IR_MEM_PROLOGUE_CALLEE_SAVE, keeping cold noreturn call fail-closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0
        enc_stp_x_off(20u, 19u, 31u, 32),   // 1
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2
        enc_add_x_sp(29u, 48u),             // 3
        enc_add_x_sp(8u, 8u),               // 4: add x8, sp, #8
        enc_cmp_x_zero(0u),                 // 5: cmp x0, #0
        enc_csel_x_ne(0u, 1u, 8u),          // 6: csel x0, x1, x8, ne
        enc_bl(32),                         // 7: bl helper
        enc_cbz(0u, 5),                     // 8: cbz x0, -> 13 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 9
        enc_ldp_x_off(20u, 19u, 31u, 32),   // 10
        enc_add_sp(64u),                    // 11
        enc_ret(),                          // 12
        enc_bl(64),                         // 13: cold: bl cold_fn
    };
    Built b_darwin;
    build_unproto(b_darwin, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b_darwin.table.count == 2u);
    CHECK(b_darwin.table.sites[1].unprototyped_stack_args_unknown);
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 2u, IR_MEM_FRAME_RECORD) == 0u);
    CHECK(count_call_arg_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_PROLOGUE_CALLEE_SAVE) == 0u);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
  }

  // [NEG-13] The pointer and stack argument can alias in Darwin.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),       // 0: sub sp, sp, #16
        enc_movz_w(8u, 11u),   // 1: mov w8, #11
        enc_movz_w(9u, 22u),   // 2: mov w9, #22
        enc_str_w_sp(8u, 0u),  // 3: str w8, [sp, #0]  ([0, 4))
        enc_str_w_sp(9u, 4u),  // 4: str w9, [sp, #4]  ([4, 8)) -> 0 <= off && end <= 8
        enc_add_x_sp(0u, 0u),  // 5: mov x0, sp
        enc_bl(16),            // 6: bl ext_fn (unprototyped)
        enc_add_sp(16u),       // 7: add sp, sp, #16
        enc_ret(),             // 8: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // [NEG-5] Straddling 8-byte store stur x9, [sp, #4] (off=4, end=12 > 8):
  //         MUST fail closed even when x0 = sp + 0 is passed!
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),        // 0: sub sp, sp, #16
        enc_movz(9u, 42u),      // 1: mov x9, #42
        enc_stur_x_sp(9u, 4),   // 2: stur x9, [sp, #4] ([4, 12) -> crosses 8B boundary!)
        enc_add_x_sp(0u, 0u),   // 3: mov x0, sp
        enc_bl(16),             // 4: bl ext_fn
        enc_add_sp(16u),        // 5: add sp, sp, #16
        enc_ret(),              // 6: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // [NEG-6] Dead register residue in snapshot (x3 = sp + 0) NOT in fn.call_args[]:
  //         Self-recursive call uses only x0 (OP_PARAM 0 -> call_arg_cnt == 1),
  //         while snap->gp[3] still holds sp + 0 from an earlier add x3, sp, #0.
  //         Condition (1) (gp_val in fn.call_args[]) MUST reject [sp, #4].
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),       // 0: sub sp, sp, #16
        enc_add_x_sp(3u, 0u),  // 1: add x3, sp, #0 (residue in snap->gp[3])
        enc_str_x_rn(3u, 19u), // 2: str x3, [x19] (keeps add x3, sp, #0 live)
        enc_movz_w(9u, 22u),   // 3: mov w9, #22
        enc_str_w_sp(9u, 4u),  // 4: str w9, [sp, #4]
        enc_cbz(0u, 3),        // 5: cbz x0, -> 8 (uses OP_PARAM x0 only -> self-call gp_count == 1)
        enc_movz(0u, 0u),      // 6: mov x0, #0
        enc_bl(-7),            // 7: bl self (fn.call_args = [x0] only; x3 NOT in call_args!)
        enc_add_sp(16u),       // 8: add sp, sp, #16
        enc_ret(),             // 9: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u);
    const uint32_t cid = b.table.sites[0].call_inst_id;
    CHECK(cid < b.fn.num_insts && b.fn.insts[cid].call_arg_cnt == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // [NEG-7] Atomic store (stlr x8, [sp]) dirtying [sp, #0..7] on cold path under AAPCS64:
  //         has_reaching_nonframe_store_in_range() MUST catch OP_ATOMIC_STORE and fail closed.
  {
    const uint32_t stlr_x8_sp = 0xC89FFC00u | (31u << 5u) | 8u;  // stlr x8, [sp]
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 16u),              // 4: add x0, sp, #16 (&local)
        enc_bl(32),                         // 5: bl helper
        enc_cbz(0u, 5),                     // 6: cbz x0, -> 11 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 8: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                    // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_movz(8u, 99u),                  // 11: cold: mov x8, #99
        stlr_x8_sp,                         // 12: stlr x8, [sp] (OP_ATOMIC_STORE at [sp, #0..7]!)
        enc_bl(64),                         // 13: bl cold_fn
    };
    Built b_darwin;
    build_unproto(b_darwin, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b_darwin.table.count == 2u);
    CHECK(!b_darwin.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(b_darwin.table.sites[1].unprototyped_stack_args_unknown);
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
  }

  // [NEG-8] Escaped [sp, #0] passed to preceding OP_CALL (add x0, sp, #0; bl init_arg_at_sp0):
  //         preceding call may write [sp, #0..7], so cold noreturn call MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 0u),               // 4: add x0, sp, #0 (escapes [sp, #0]!)
        enc_bl(32),                         // 5: bl init_arg_at_sp0 (may write [sp, #0..7]!)
        enc_cbz(0u, 5),                     // 6: cbz x0, -> 11 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 7: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 8: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                    // 9: add sp, sp, #64
        enc_ret(),                          // 10: ret
        enc_bl(64),                         // 11: cold: bl cold_vararg
    };
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::AAPCS64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 2u);
      CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
      if (variant == Arm64AbiVariant::DARWIN_ARM64) {
        CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
      } else {
        CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
      }
    }
  }

  // [NEG-9] Escaped [sp, #0] + non-SP-derived store (str x8, [x0] after bl get_ptr):
  //         non-SP store may alias [sp, #0..7], so cold noreturn call MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 0u),               // 4: add x0, sp, #0 (escapes [sp, #0]!)
        enc_bl(32),                         // 5: bl get_ptr
        enc_movz(8u, 55u),                  // 6: mov x8, #55
        enc_str_x_rn(8u, 0u),               // 7: str x8, [x0] (non-SP-derived store!)
        enc_cbz(0u, 5),                     // 8: cbz x0, -> 13 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 9: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 10: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                    // 11: add sp, sp, #64
        enc_ret(),                          // 12: ret
        enc_bl(64),                         // 13: cold: bl cold_vararg
    };
    Built b_darwin;
    build_unproto(b_darwin, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b_darwin.table.count == 2u);
    CHECK(b_darwin.table.sites[1].unprototyped_stack_args_unknown);
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
  }

  // [NEG-12] Non-SP-derived store to unrelated pointer [x21] when only [sp, #16] (>= 8) escapes:
  //         The earlier helper could access [sp, #0..7] through a negative offset.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32),   // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),   // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 3: add x29, sp, #48
        enc_add_x_sp(0u, 16u),              // 4: add x0, sp, #16 (sp_rel == 16 >= 8)
        enc_bl(32),                         // 5: bl helper
        enc_str_x_rn(0u, 21u),              // 6: str x0, [x21] (unrelated heap/param store)
        enc_cbz(0u, 5),                     // 7: cbz x0, -> 12 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 8: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32),   // 9: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                    // 10: add sp, sp, #64
        enc_ret(),                          // 11: ret
        enc_bl(64),                         // 12: cold: bl __stack_chk_fail
    };
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::AAPCS64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 2u);
      CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
      if (variant == Arm64AbiVariant::DARWIN_ARM64) {
        CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
      } else {
        CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
      }
    }
  }
}



static void test_return_ssa_audit_regressions() {
  auto enc_b_w = [](int32_t delta_words) -> uint32_t {
    return 0x14000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
  };
  auto enc_cbz_w = [](uint32_t rt, int32_t delta_words) -> uint32_t {
    return 0x34000000u | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | (rt & 31u);
  };
  auto enc_movz_w = [](uint32_t rd, uint32_t imm16) -> uint32_t {
    return 0x52800000u | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
  };
  auto enc_add_w = [](uint32_t rd, uint32_t rn, uint32_t rm) -> uint32_t {
    return 0x0B000000u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
  };
  auto enc_ldr_w_rn = [](uint32_t rt, uint32_t rn) -> uint32_t {
    return 0xB9400000u | ((rn & 31u) << 5u) | (rt & 31u);
  };
  auto enc_str_w_rn = [](uint32_t rt, uint32_t rn) -> uint32_t {
    return 0xB9000000u | ((rn & 31u) << 5u) | (rt & 31u);
  };
  auto enc_ldr_d_rn = [](uint32_t dt, uint32_t rn) -> uint32_t {
    return 0xFD400000u | ((rn & 31u) << 5u) | (dt & 31u);
  };
  auto enc_str_d_rn = [](uint32_t dt, uint32_t rn) -> uint32_t {
    return 0xFD000000u | ((rn & 31u) << 5u) | (dt & 31u);
  };
  auto enc_fmov_d_imm = [](uint32_t rd, uint32_t imm8) -> uint32_t {
    return 0x1E601000u | ((imm8 & 0xFFu) << 13u) | (rd & 31u);
  };
  auto enc_fadd_d = [](uint32_t rd, uint32_t rn, uint32_t rm) -> uint32_t {
    return 0x1E602800u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
  };
  auto enc_fcmp_d = [](uint32_t rn, uint32_t rm) -> uint32_t {
    return 0x1E602000u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u);
  };

  // 1. Neither pure GP computations nor observable GP loads on a sibling
  //    path establish the return ABI of an opaque callee on another path.
  {
    // [NEG-A] Opaque call vs GP constant: both return banks can reach RET.
    const uint32_t prog_const[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 3),                   // 1: cbz w0, -> 4
        enc_bl(16),                         // 2: bl unproto
        enc_b_w(2),                         // 3: b -> 5
        enc_movz_w(0u, 0u),                 // 4: mov w0, #0 (pure GP)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 5
        enc_ret(),                          // 6
    };
    Built b;
    build_unproto(b, prog_const, sizeof(prog_const) / sizeof(prog_const[0]), true);
    CHECK(b.fn.ret_abi_ambiguous);

    // [NEG-B] Opaque call vs pure GP addition is equally unresolved.
    const uint32_t prog_add[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 3),                   // 1: cbz w0, -> 4
        enc_bl(16),                         // 2: bl unproto
        enc_b_w(2),                         // 3: b -> 5
        enc_add_w(0u, 1u, 2u),              // 4: add w0, w1, w2 (pure GP)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 5
        enc_ret(),                          // 6
    };
    Built b_add;
    build_unproto(b_add, prog_add, sizeof(prog_add) / sizeof(prog_add[0]), true);
    CHECK(b_add.fn.ret_abi_ambiguous);

    // Resolver-proven GP return: positive control for the same join.
    Built b_known_gp;
    b_known_gp.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions gp_opts{};
    gp_opts.run_optimize = true;
    gp_opts.preserve_unprototyped_call_args = true;
    gp_opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b_known_gp.ssa_arena, prog_const,
          sizeof(prog_const) / sizeof(prog_const[0]), kBase, &gp_opts, &b_known_gp.fn) == HEX_OK);
    CHECK(!b_known_gp.fn.ret_abi_ambiguous);
    CHECK(b_known_gp.fn.has_ret_val && !b_known_gp.fn.ret_is_fp);

    // [NEG-A] volatile ldr w0, [x1] counterexample:
    //   double f(int c, volatile int *mmio, double x) {
    //     if (c) return unknown_d(); (void)*mmio; return x;
    //   }
    const uint32_t prog_ldr[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 3),                   // 1: cbz w0, -> 4
        enc_bl(16),                         // 2: bl unknown_d
        enc_b_w(2),                         // 3: b -> 5
        enc_ldr_w_rn(0u, 1u),               // 4: ldr w0, [x1] (OP_MEM_LOAD)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 5
        enc_ret(),                          // 6
    };
    Built b_ldr;
    build_unproto(b_ldr, prog_ldr, sizeof(prog_ldr) / sizeof(prog_ldr[0]), true);
    CHECK(b_ldr.fn.ret_abi_ambiguous);

    // [NEG-B] atomic load ldar w0, [x1] (OP_ATOMIC_LOAD, 0x88DFFC20) MUST fail closed.
    const uint32_t prog_ldar[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 3),                   // 1: cbz w0, -> 4
        enc_bl(16),                         // 2: bl unknown_d
        enc_b_w(2),                         // 3: b -> 5
        0x88DFFC20u,                        // 4: ldar w0, [x1] (OP_ATOMIC_LOAD)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 5
        enc_ret(),                          // 6
    };
    Built b_ldar;
    build_unproto(b_ldar, prog_ldar, sizeof(prog_ldar) / sizeof(prog_ldar[0]), true);
    CHECK(b_ldar.fn.ret_abi_ambiguous);
  }

  // 2. In AAPCS64 the store reads the opaque call's X0 as a value, so that
  //    callee returns in the GP bank and its D0 is clobber residue: joined
  //    with a GP load, the shared RET is a GP result. Swift can return X0 and
  //    D0 together, so there the join stays open.
  {
    const uint32_t prog[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 4),                   // 1: cbz w0, -> 5
        enc_bl(16),                         // 2: bl unproto
        enc_str_w_rn(0u, 19u),              // 3: str w0, [x19] (live_non_ret GP use!)
        enc_b_w(2),                         // 4: b -> 6
        enc_ldr_w_rn(0u, 1u),               // 5: ldr w0, [x1]
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 6
        enc_ret(),                          // 7
    };
    Built b_c;
    build_unproto(b_c, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!b_c.fn.ret_abi_ambiguous && b_c.fn.has_ret_val && !b_c.fn.ret_is_fp);

    Built b_swift;
    b_swift.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.is_swift_abi = true;
    CHECK(build_and_optimize_arm64_ssa(b_swift.ssa_arena, prog, sizeof(prog) / sizeof(prog[0]),
                                       kBase, &opts, &b_swift.fn) == HEX_OK);
    CHECK(b_swift.fn.ret_abi_ambiguous);
  }

  // 3. 2-store counterexample (id=4826444449) with pure GP sibling + stored fmov d0
  //    vs fcmp-only d0 scratch:
  {
    // [NEG] Pure GP `mov w0, #7` + stored `fmov d0, #1.0; str d0, [x20]` vs `bl opaque`:
    //       The stored FP value and opaque callee must remain ambiguous.
    const uint32_t prog_2store[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 5),                   // 1: cbz w0, -> 6
        enc_movz_w(0u, 7u),                 // 2: mov w0, #7 (pure GP, no non-ret use)
        enc_fmov_d_imm(0u, 0x70u),          // 3: fmov d0, #1.0
        enc_str_d_rn(0u, 20u),              // 4: str d0, [x20] (stored!)
        enc_b_w(2),                         // 5: b -> 7
        enc_bl(16),                         // 6: bl opaque
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 7
        enc_ret(),                          // 8
    };
    Built b_2store;
    build_unproto(b_2store, prog_2store, sizeof(prog_2store) / sizeof(prog_2store[0]), true);
    CHECK(b_2store.fn.ret_abi_ambiguous);

    // [NEG] A flag-only FP use does not prove the opaque callee's return ABI.
    const uint32_t prog_fcmp[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 5),                   // 1: cbz w0, -> 6
        enc_movz_w(0u, 7u),                 // 2: mov w0, #7 (pure GP)
        enc_fmov_d_imm(0u, 0x70u),          // 3: fmov d0, #1.0
        enc_fcmp_d(0u, 1u),                 // 4: fcmp d0, d1 (flag_used only!)
        enc_b_w(2),                         // 5: b -> 7
        enc_bl(16),                         // 6: bl opaque
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 7
        enc_ret(),                          // 8
    };
    Built b_fcmp;
    build_unproto(b_fcmp, prog_fcmp, sizeof(prog_fcmp) / sizeof(prog_fcmp[0]), true);
    CHECK(b_fcmp.fn.ret_abi_ambiguous);
  }

  // 4. F4 `has_live_fp_hi_piece`: Scalar-2 (`bl unproto_get_ptr; ldr d0, [x0]; ret`)
  //    vs HFA-2 (same-call v0 dependency) and C-used (live consumer of v1).
  {
    // [POS] Scalar-2: x0 is float-load address residue, d0 comes from OP_MEM_LOAD
    //       (independent of unproto_get_ptr's v0), v1..v3 clobbers are unused.
    const uint32_t prog_scalar2[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_bl(16),                         // 1: bl unproto_get_ptr
        enc_ldr_d_rn(0u, 0u),               // 2: ldr d0, [x0]
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 3
        enc_ret(),                          // 4
    };
    Built b_s2;
    build_unproto(b_s2, prog_scalar2, sizeof(prog_scalar2) / sizeof(prog_scalar2[0]), true);
    CHECK(!b_s2.fn.ret_abi_ambiguous);
    CHECK(b_s2.fn.has_ret_val && b_s2.fn.ret_is_fp && b_s2.fn.ret_width == 64u);

    // [NEG-A] HFA-2: d0 depends on unproto_make_pair's v0 while v1 is untouched clobber.
    const uint32_t prog_hfa2[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_bl(16),                         // 1: bl unproto_make_pair
        enc_fmov_d_imm(2u, 0x70u),          // 2: fmov d2, #1.0
        enc_fadd_d(0u, 0u, 2u),             // 3: fadd d0, d0, d2 (uses call's v0!)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 4
        enc_ret(),                          // 5
    };
    Built b_hfa2;
    build_unproto(b_hfa2, prog_hfa2, sizeof(prog_hfa2) / sizeof(prog_hfa2[0]), true);
    CHECK(!b_hfa2.fn.ret_is_fp);

    // [NEG-B] C-used: v1 clobber from unproto_get_ptr is actually stored (`str d1, [x19]`).
    const uint32_t prog_cused[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_bl(16),                         // 1: bl unproto_get_ptr
        enc_str_d_rn(1u, 19u),              // 2: str d1, [x19] (live consumer of v1!)
        enc_ldr_d_rn(0u, 0u),               // 3: ldr d0, [x0]
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 4
        enc_ret(),                          // 5
    };
    Built b_cused;
    build_unproto(b_cused, prog_cused, sizeof(prog_cused) / sizeof(prog_cused[0]), true);
    CHECK(!b_cused.fn.ret_is_fp);
  }

  // 5. Dominator-tree asymmetric PHI pairing (`fp.block != v.block`) + `kNeutral`:
  {
    // [POS-A] Case 2 (fp.block strictly dominates v.block):
    //   First diamond merges d0 = PHI(1.0, 2.0) in B_mid;
    //   Second diamond (dominated by B_mid) merges x0 = PHI(param_x0, call_known_double).
    //   Without dominator pairing, fp_arm was dropped to kNoVal -> false kAmbiguous!
    const uint32_t prog_dom_pos[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(1u, 3),                   // 1: cbz w1, -> 4
        enc_fmov_d_imm(0u, 0x70u),          // 2: fmov d0, #1.0
        enc_b_w(2),                         // 3: b -> 5
        enc_fmov_d_imm(0u, 0x00u),          // 4: fmov d0, #2.0
        enc_cbz_w(2u, 2),                   // 5: B_mid (d0 PHI here): cbz w2, -> 7
        enc_bl(16),                         // 6: bl known_double
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 7: B_ret (x0 PHI here, dominated by B_mid)
        enc_ret(),                          // 8
    };
    Built b_dom_pos;
    b_dom_pos.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts_fp{};
    opts_fp.run_optimize = true;
    opts_fp.preserve_unprototyped_call_args = true;
    opts_fp.call_arg_roots_v2 = [](void*, uint32_t, uint64_t,
                                   SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
      out->ret_fp_bits = 64u;
      return true;
    };
    CHECK(build_and_optimize_arm64_ssa(b_dom_pos.ssa_arena, prog_dom_pos,
                                       sizeof(prog_dom_pos) / sizeof(prog_dom_pos[0]),
                                       kBase, &opts_fp, &b_dom_pos.fn) == HEX_OK);
    CHECK(!b_dom_pos.fn.ret_abi_ambiguous);
    CHECK(b_dom_pos.fn.has_ret_val && b_dom_pos.fn.ret_is_fp && b_dom_pos.fn.ret_width == 64u);

    // [NEG-A] Case 2 negative: dominating d0 PHI (1.0 vs 2.0) reaches a later x0 PHI
    //   merging `mov w0, #7` and `bl opaque`. Dominator pairing MUST preserve d0 PHI
    //   into the `mov w0, #7` arm; opaque forwarding remains ambiguous.
    const uint32_t prog_dom_neg[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(1u, 3),                   // 1: cbz w1, -> 4
        enc_fmov_d_imm(0u, 0x70u),          // 2: fmov d0, #1.0
        enc_b_w(2),                         // 3: b -> 5
        enc_fmov_d_imm(0u, 0x00u),          // 4: fmov d0, #2.0
        enc_cbz_w(2u, 3),                   // 5: B_mid (d0 PHI here): cbz w2, -> 8
        enc_movz_w(0u, 7u),                 // 6: mov w0, #7 (pure GP, but paired with d0 PHI!)
        enc_b_w(2),                         // 7: b -> 9
        enc_bl(16),                         // 8: bl opaque
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 9: B_ret (x0 PHI here)
        enc_ret(),                          // 10
    };
    Built b_dom_neg;
    build_unproto(b_dom_neg, prog_dom_neg, sizeof(prog_dom_neg) / sizeof(prog_dom_neg[0]), true);
    CHECK(b_dom_neg.fn.ret_abi_ambiguous);

    // [POS-B] kNeutral (`if (c) return sin(x); return x;`):
    //   Arm 1: known double sin(x) -> kFp.
    //   Arm 2: untouched (OP_PARAM x0, OP_PARAM v0) -> kNeutral (NOT kGp!).
    //   Must NOT raise false kGp|kFp ambiguity!
    const uint32_t prog_neutral[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_cbz_w(0u, 2),                   // 1: cbz w0, -> 3
        enc_bl(16),                         // 2: bl sin (known double)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 3
        enc_ret(),                          // 4
    };
    Built b_neutral;
    b_neutral.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(b_neutral.ssa_arena, prog_neutral,
                                       sizeof(prog_neutral) / sizeof(prog_neutral[0]),
                                       kBase, &opts_fp, &b_neutral.fn) == HEX_OK);
    CHECK(!b_neutral.fn.ret_abi_ambiguous);
  }

  // 6. `all_clobbered_residue` (L7155-7214): protects stored GP return and unprototyped GP call,
  //    while still clearing `has_ret_val` for provably void + FP-return call pairs.
  {
    auto resolve_calc_d_at_5 = [](void*, uint32_t, uint64_t target,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      if (target != kBase + 5ULL * 4ULL + 16ULL * 4ULL) return false;
      out->proto_known = true;
      out->ret_proto_known = true;
      out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
      out->ret_fp_bits = 64u;
      return true;
    };

    // [NEG-A] Stored GP return (`add w0, w1, w2; str w0, [x3]; ret`) + FP call (`bl calc_d; str d0, [x4]; ret`):
    //         has_real_use[w0] == 1 MUST NOT cause all_clobbered_residue to wipe has_ret_val!
    const uint32_t prog_stored_gp[] = {
        enc_cbz_w(0u, 5),       // 0: cbz w0, -> 5
        enc_add_w(0u, 1u, 2u),  // 1: add w0, w1, w2
        enc_str_w_rn(0u, 3u),   // 2: str w0, [x3]
        enc_ret(),              // 3: ret
        0xD503201Fu,            // 4: nop
        enc_bl(16),             // 5: bl calc_d (known double)
        enc_str_d_rn(0u, 4u),   // 6: str d0, [x4]
        enc_ret(),              // 7: ret
    };
    Built b_sgp;
    b_sgp.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts_sgp{};
    opts_sgp.run_optimize = true;
    opts_sgp.preserve_unprototyped_call_args = true;
    opts_sgp.call_arg_roots_v2 = resolve_calc_d_at_5;
    CHECK(build_and_optimize_arm64_ssa(b_sgp.ssa_arena, prog_stored_gp,
                                       sizeof(prog_stored_gp) / sizeof(prog_stored_gp[0]),
                                       kBase, &opts_sgp, &b_sgp.fn) == HEX_OK);
    CHECK(b_sgp.fn.has_ret_val);

    // [NEG-B] Unprototyped GP call (`bl unproto_get_int; ret`) + FP call (`bl calc_d; str d0, [x4]; ret`):
    //         unprototyped call MUST NOT be treated as clobbered residue!
    const uint32_t prog_unproto_gp[] = {
        enc_cbz_w(0u, 5),       // 0: cbz w0, -> 5
        enc_bl(32),             // 1: bl unproto_get_int
        0xD503201Fu,            // 2: nop
        enc_ret(),              // 3: ret
        0xD503201Fu,            // 4: nop
        enc_bl(16),             // 5: bl calc_d (known double)
        enc_str_d_rn(0u, 4u),   // 6: str d0, [x4]
        enc_ret(),              // 7: ret
    };
    Built b_ugp;
    b_ugp.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(b_ugp.ssa_arena, prog_unproto_gp,
                                       sizeof(prog_unproto_gp) / sizeof(prog_unproto_gp[0]),
                                       kBase, &opts_sgp, &b_ugp.fn) == HEX_OK);
    CHECK(b_ugp.fn.has_ret_val);

    // [POS] Prototyped void call (`ret_proto_known && ret_reg_mask == 0`) + FP call:
    //       both arms are provably non-GP residue -> has_ret_val == false!
    Built b_void;
    b_void.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts_void{};
    opts_void.run_optimize = true;
    opts_void.preserve_unprototyped_call_args = true;
    opts_void.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                                     SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      if (target == kBase + 1ULL * 4ULL + 32ULL * 4ULL) {
        out->proto_known = true;
        out->ret_proto_known = true;
        out->ret_is_void = true;
        out->ret_reg_mask = 0ULL;  // void
        return true;
      }
      if (target == kBase + 5ULL * 4ULL + 16ULL * 4ULL) {
        out->proto_known = true;
        out->ret_proto_known = true;
        out->ret_reg_mask = 1ULL << SsaBuildOptions::kCallArgRootVecShift;
        out->ret_fp_bits = 64u;
        return true;
      }
      return false;
    };
    CHECK(build_and_optimize_arm64_ssa(b_void.ssa_arena, prog_unproto_gp,
                                       sizeof(prog_unproto_gp) / sizeof(prog_unproto_gp[0]),
                                       kBase, &opts_void, &b_void.fn) == HEX_OK);
    CHECK(!b_void.fn.has_ret_val);
  }

  // 7. 128-node exploration cap fail-closed tests:
  //    (a) `v0_depends_on_call_v0` in `has_live_fp_hi_piece`: chain of 135 fadd d0
  //        instructions after `bl unproto_get_ptr; ldr d0, [x0]` exceeds 128-node cap
  //        and MUST fail closed (`!ret_is_fp`).
  {
    uint32_t prog_cap_fp[145];
    uint32_t n = 0u;
    prog_cap_fp[n++] = enc_stp_x_pre(29u, 30u, 31u, -16);
    prog_cap_fp[n++] = enc_bl(200);
    prog_cap_fp[n++] = enc_ldr_d_rn(0u, 0u);
    prog_cap_fp[n++] = enc_fmov_d_imm(2u, 0x70u);
    for (uint32_t k = 0u; k < 135u; ++k) {
      prog_cap_fp[n++] = enc_fadd_d(0u, 0u, 2u);
    }
    prog_cap_fp[n++] = enc_ldp_x_post(29u, 30u, 31u, 16);
    prog_cap_fp[n++] = enc_ret();
    Built b_cap_fp;
    build_unproto(b_cap_fp, prog_cap_fp, n, true);
    CHECK(!b_cap_fp.fn.ret_is_fp);
  }

  //    (b) Dynamic ReturnPair worklist: 60/72/90 chained pure-integer x0 diamonds
  //        MUST succeed without false ambiguity, while a late-appearing opaque call
  //        at the end of 90 diamonds MUST still be caught as ret_abi_ambiguous.
  for (uint32_t kDiamonds : {60u, 72u, 90u}) {
    uint32_t prog_diam[2u + 90u * 3u + 2u];
    uint32_t n = 0u;
    prog_diam[n++] = enc_movz_w(0u, 1u);
    for (uint32_t k = 0u; k < kDiamonds; ++k) {
      prog_diam[n++] = enc_cbz_w(1u, 2);       // cbz w1, -> skip add
      prog_diam[n++] = enc_add_w(0u, 0u, 2u);  // add w0, w0, w2
      prog_diam[n++] = enc_add_w(1u, 1u, 2u);  // add w1, w1, w2 (merge block)
    }
    prog_diam[n++] = enc_ret();
    Built b_diam;
    build_unproto(b_diam, prog_diam, n, true);
    CHECK(!b_diam.fn.ret_abi_ambiguous);
    CHECK(b_diam.fn.has_ret_val && !b_diam.fn.ret_is_fp);
  }
  {
    // 90 diamonds followed by a late opaque call branch: MUST still reject as ambiguous!
    constexpr uint32_t kDiamonds = 90u;
    uint32_t prog_late[2u + kDiamonds * 3u + 8u];
    uint32_t n = 0u;
    prog_late[n++] = enc_movz_w(0u, 1u);
    for (uint32_t k = 0u; k < kDiamonds; ++k) {
      prog_late[n++] = enc_cbz_w(1u, 2);
      prog_late[n++] = enc_add_w(0u, 0u, 2u);
      prog_late[n++] = enc_add_w(1u, 1u, 2u);
    }
    prog_late[n++] = enc_cbz_w(1u, 2);
    prog_late[n++] = enc_bl(16);
    prog_late[n++] = enc_ret();
    Built b_late;
    build_unproto(b_late, prog_late, n, true);
    CHECK(b_late.fn.ret_abi_ambiguous);
  }
  // 8. BUG-1 (`10_scalar_fp_unproto_gp_call`) & BUG-4 (`14_hfa_float4_arg`) positive/negative:
  {
    // [POS-BUG1] bl opaque_gp_calc; ucvtf d1, x0; fmov d0, #1.5; fmadd d0, d8, d0, d1; ret
    //            x0 (OP_CALL) is used solely by OP_FP_UCVTF, and ret_vec[b] is unused scalar fmadd d0.
    //            MUST infer scalar double return (NOT int64_t) so fmadd d0 is NOT DCE'd!
    const uint32_t prog_bug1[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_bl(16),                         // 1: bl opaque_gp_calc
        0x9E630001u,                        // 2: ucvtf d1, x0
        0x1E6F1000u,                        // 3: fmov d0, #1.5
        0x1F400500u,                        // 4: fmadd d0, d8, d0, d1
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 5
        enc_ret(),                          // 6
    };
    Built b_bug1;
    build_unproto(b_bug1, prog_bug1, sizeof(prog_bug1) / sizeof(prog_bug1[0]), true);
    CHECK(!b_bug1.fn.ret_abi_ambiguous);
    CHECK(b_bug1.fn.has_ret_val && b_bug1.fn.ret_is_fp && b_bug1.fn.ret_width == 64u);

    // [POS-BUG4] sxtw x0, w1; fmov d3, x0; fmadd s1, s3, s4, s1; fmadd s0, s2, s0, s1; ret
    //            x0 (OP_SEXT, non-const) is used solely by fmov d3, x0, which feeds fmadd s1 -> fmadd s0.
    //            MUST infer scalar float return (NOT int64_t)!
    const uint32_t prog_bug4[] = {
        0x93407C20u,  // 0: sxtw x0, w1
        0x9E670003u,  // 1: fmov d3, x0
        0x1F040461u,  // 2: fmadd s1, s3, s4, s1 (consumes s3 from fmov d3, x0!)
        0x1F000440u,  // 3: fmadd s0, s2, s0, s1 (consumes s1!)
        enc_ret(),    // 4: ret
    };
    Built b_bug4;
    build_unproto(b_bug4, prog_bug4, sizeof(prog_bug4) / sizeof(prog_bug4[0]), true);
    CHECK(!b_bug4.fn.ret_abi_ambiguous);
    CHECK(b_bug4.fn.has_ret_val && b_bug4.fn.ret_is_fp && b_bug4.fn.ret_width == 32u);

    // [NEG-A] Integer function that stores (double)r to *out_d and returns r:
    //         `add x0, x1, #1; scvtf d0, x0; str d0, [x2]; ret`
    //         ret_vec[b] has non_ret_used == 1 -> MUST stay GP return (!ret_is_fp)!
    const uint32_t prog_neg_stored_fp[] = {
        enc_add_x_imm(0u, 1u, 1u),  // 0: add x0, x1, #1
        0x9E620000u,                // 1: scvtf d0, x0
        enc_str_d_rn(0u, 2u),       // 2: str d0, [x2]
        enc_ret(),                  // 3: ret
    };
    Built b_neg_stored;
    build_unproto(b_neg_stored, prog_neg_stored_fp,
                  sizeof(prog_neg_stored_fp) / sizeof(prog_neg_stored_fp[0]), true);
    CHECK(b_neg_stored.fn.has_ret_val && !b_neg_stored.fn.ret_is_fp);

    // [NEG-B] Integer function that only compares (double)r with fcmp and returns r:
    //         `add x0, x1, #1; scvtf d0, x0; fcmp d0, d1; ret`
    //         ret_vec[b] has non_ret_used == 1 (flag_used) -> MUST stay GP return (!ret_is_fp)!
    const uint32_t prog_neg_fcmp_fp[] = {
        enc_add_x_imm(0u, 1u, 1u),  // 0: add x0, x1, #1
        0x9E620000u,                // 1: scvtf d0, x0
        enc_fcmp_d(0u, 1u),         // 2: fcmp d0, d1
        enc_ret(),                  // 3: ret
    };
    Built b_neg_fcmp;
    build_unproto(b_neg_fcmp, prog_neg_fcmp_fp,
                  sizeof(prog_neg_fcmp_fp) / sizeof(prog_neg_fcmp_fp[0]), true);
    CHECK(b_neg_fcmp.fn.has_ret_val && !b_neg_fcmp.fn.ret_is_fp);

    // [NEG-C] x0 has a non-FP use (`str x0, [x2]`) in addition to `ucvtf d1, x0`:
    //         is_gp_only_for_fp_transfer == false -> MUST stay GP return (!ret_is_fp)!
    const uint32_t prog_neg_gp_used[] = {
        enc_add_x_imm(0u, 1u, 1u),  // 0: add x0, x1, #1
        enc_str_x_rn(0u, 2u),       // 1: str x0, [x2] (non-FP use of x0!)
        0x9E630001u,                // 2: ucvtf d1, x0
        0x1E6F1000u,                // 3: fmov d0, #1.5
        0x1F400500u,                // 4: fmadd d0, d8, d0, d1
        enc_ret(),                  // 5: ret
    };
    Built b_neg_gp_used;
    build_unproto(b_neg_gp_used, prog_neg_gp_used,
                  sizeof(prog_neg_gp_used) / sizeof(prog_neg_gp_used[0]), true);
    CHECK(b_neg_gp_used.fn.has_ret_val && !b_neg_gp_used.fn.ret_is_fp);
    // [NEG-R2-1A] Cross-block earlier rv_id: fadd d0 in Block 0, then Block 1 does
    //             `add w0, w0, w1; scvtf d1, w0; str d1, [x2]; b B2`, Block 2 does `ret`.
    //             rv_id is NOT in block b (and predates x0_id) -> MUST NOT infer FP!
    const uint32_t prog_r2_1a[] = {
        enc_fadd_d(0u, 0u, 1u),             // 0 (B0): fadd d0, d0, d1 (earlier rv_id)
        enc_cbz_w(3u, 4),                   // 1 (B0): cbz w3, -> 5 (B2)
        enc_add_w(0u, 0u, 1u),              // 2 (B1): add w0, w0, w1
        0x1E620001u,                        // 3 (B1): scvtf d1, w0
        enc_str_d_rn(1u, 2u),               // 4 (B1): str d1, [x2]
        enc_ret(),                          // 5 (B2): ret
    };
    Built b_r2_1a;
    build_unproto(b_r2_1a, prog_r2_1a, sizeof(prog_r2_1a) / sizeof(prog_r2_1a[0]), true);
    CHECK(!b_r2_1a.fn.ret_is_fp);

    // [NEG-R2-1B] Same-block unrelated rv_id + stored ucvtf:
    //             `bl get_int; ucvtf d1, x0; str d1, [x19]; fadd d0, d8, d9; ret`
    //             d1 is stored (live_non_ret) and does NOT feed fadd d0, d8, d9 -> MUST NOT infer FP!
    const uint32_t prog_r2_1b[] = {
        enc_stp_x_pre(29u, 30u, 31u, -16),  // 0
        enc_bl(16),                         // 1: bl get_int
        0x9E630001u,                        // 2: ucvtf d1, x0
        enc_str_d_rn(1u, 19u),              // 3: str d1, [x19] (stored, unrelated to d0!)
        enc_fadd_d(0u, 8u, 9u),             // 4: fadd d0, d8, d9 (independent of d1!)
        enc_ldp_x_post(29u, 30u, 31u, 16),  // 5
        enc_ret(),                          // 6
    };
    Built b_r2_1b;
    build_unproto(b_r2_1b, prog_r2_1b, sizeof(prog_r2_1b) / sizeof(prog_r2_1b[0]), true);
    CHECK(!b_r2_1b.fn.ret_is_fp);

    // [NEG-R2-2] Const-tree integer + scvtf store (`mov w0, #1; scvtf d1, w0; str d1, [x1]`):
    //            `is_const_tree` path in `x0_fp_residue_one` MUST stay restricted to FP_MOV_FROM_GP!
    const uint32_t prog_r2_2[] = {
        enc_movz_w(0u, 1u),                 // 0: mov w0, #1 (const tree!)
        0x1E620001u,                        // 1: scvtf d1, w0
        enc_str_d_rn(1u, 1u),               // 2: str d1, [x1]
        enc_fadd_d(0u, 8u, 9u),             // 3: fadd d0, d8, d9
        enc_ret(),                          // 4: ret
    };
    Built b_r2_2;
    build_unproto(b_r2_2, prog_r2_2, sizeof(prog_r2_2) / sizeof(prog_r2_2[0]), true);
    CHECK(b_r2_2.fn.has_ret_val && !b_r2_2.fn.ret_is_fp);
  }
}





static void test_track_a_delta_regressions() {
  // Item 2: Split-RET virtual exit join (strict fe7d2af56 policy)
  {
    // [NEG-1] Split-RET opaque call vs pure GP constant -> MUST reject as ambiguous (fe7d2af56 parity)
    const uint32_t prog_split_const[] = {
        0xB5000061u,      // 0: cbnz x1, #12 (word 3)
        enc_movz(0u, 1u), // 1: mov x0, #1
        enc_ret(),        // 2: ret
        0xA9BF7BFDu,      // 3: stp x29, x30, [sp, #-16]!
        0x910003FDu,      // 4: mov x29, sp
        enc_bl(16),       // 5: bl opaque_fn
        0xA8C17BFDu,      // 6: ldp x29, x30, [sp], #16
        enc_ret(),        // 7: ret
    };
    Built b;
    build_unproto(b, prog_split_const, sizeof(prog_split_const) / sizeof(prog_split_const[0]), true);
    CHECK(b.fn.ret_abi_ambiguous);

    // [NEG-2] Split-RET opaque call vs scalar FP compute -> MUST reject as ambiguous
    const uint32_t prog_split_fp[] = {
        0xB50000A1u,  // 0: cbnz x1, #20 (word 5)
        0x1E609002u,  // 1: fmov d2, #2.5
        0x1E6E1001u,  // 2: fmov d1, #1.0
        0x1F420400u,  // 3: fmadd d0, d0, d2, d1
        enc_ret(),    // 4: ret
        0xA9BF7BFDu,  // 5: stp x29, x30, [sp, #-16]!
        0x910003FDu,  // 6: mov x29, sp
        enc_bl(16),   // 7: bl opaque_fn
        0xA8C17BFDu,  // 8: ldp x29, x30, [sp], #16
        enc_ret(),    // 9: ret
    };
    Built b2;
    build_unproto(b2, prog_split_fp, sizeof(prog_split_fp) / sizeof(prog_split_fp[0]), true);
    CHECK(b2.fn.ret_abi_ambiguous);

    // [POS-1] Split-RET pure GP vs pure GP -> accepted as GP
    const uint32_t prog_gp2[] = {
        0xB5000061u,      // 0: cbnz x1, #12 (word 3)
        enc_movz(0u, 1u), // 1: mov x0, #1
        enc_ret(),        // 2: ret
        0x91001400u,      // 3: add x0, x0, #5
        enc_ret(),        // 4: ret
    };
    Built bg;
    build_unproto(bg, prog_gp2, sizeof(prog_gp2) / sizeof(prog_gp2[0]), true);
    CHECK(!bg.fn.ret_abi_ambiguous && bg.fn.has_ret_val && !bg.fn.ret_is_fp);

    // [POS-2] Split-RET pure FP vs pure FP -> accepted as FP
    const uint32_t prog_fp2[] = {
        0xB5000061u,  // 0: cbnz x1, #12 (word 3)
        0x1E612800u,  // 1: fadd d0, d0, d1
        enc_ret(),    // 2: ret
        0x1E613800u,  // 3: fsub d0, d0, d1
        enc_ret(),    // 4: ret
    };
    Built bf;
    build_unproto(bf, prog_fp2, sizeof(prog_fp2) / sizeof(prog_fp2[0]), true);
    CHECK(!bf.fn.ret_abi_ambiguous && bf.fn.has_ret_val && bf.fn.ret_is_fp);
  }

  // Item 3: M3 BUG-3 (explicit scalar FP arg to unproto direct return) & BUG-5 (local HFA v1..v3)
  {
    const uint32_t prog_bug3[] = {
        0x1E602800u,  // fadd d0, d0, d0
        0xA9BF7BFDu, 0x910003FDu, enc_bl(16), 0xA8C17BFDu, enc_ret(),
    };
    Built b; build_unproto(b, prog_bug3, 6u, true);
    CHECK(b.fn.ret_abi_ambiguous && !b.fn.ret_is_fp);

    const uint32_t prog_bug3_mixed[] = {
        0x91000400u,  // add x0, x0, #1
        0x1E602800u,  // fadd d0, d0, d0
        0xA9BF7BFDu, 0x910003FDu, enc_bl(16), 0xA8C17BFDu, enc_ret(),
    };
    Built bm; build_unproto(bm, prog_bug3_mixed, 7u, true);
    CHECK(bm.fn.ret_abi_ambiguous && !bm.fn.ret_is_fp);

    const uint32_t prog_bug3_ldr[] = {
        0xFD400000u,  // ldr d0, [x0]
        0xA9BF7BFDu, 0x910003FDu, enc_bl(16), 0xA8C17BFDu, enc_ret(),
    };
    Built bl; build_unproto(bl, prog_bug3_ldr, 6u, true);
    CHECK(bl.fn.ret_abi_ambiguous && !bl.fn.ret_is_fp);

    // Local HFA 2-double & 3-double (d2 unused) -> fail closed
    const uint32_t prog_hfa2[] = {
        0x1E604002u, 0x1E612800u, 0x1E613841u, enc_ret(),
    };
    Built bh2; build_unproto(bh2, prog_hfa2, 4u, true);
    CHECK(bh2.fn.ret_abi_ambiguous && !bh2.fn.ret_is_fp);

    const uint32_t prog_hfa3[] = {
        0x1E612801u,  // fadd d1, d0, d1 (consumed)
        0x1E613802u,  // fsub d2, d0, d1 (unused 3rd HFA component!)
        0x1E602820u,  // fadd d0, d1, d0
        enc_ret(),
    };
    Built bh3; build_unproto(bh3, prog_hfa3, 4u, true);
    CHECK(bh3.fn.ret_abi_ambiguous && !bh3.fn.ret_is_fp);
  }

  // Item 4: M1 Theorem T1 (kProvenNonFpClobber) & Theorem T2 (sret x8)
  {
    // T1: arm 0 calls known-GP callee (proving v0 is undefined clobber), arm 1 calls opaque
    const uint32_t prog_t1[] = {
        0xB4000081u,  // 0: cbz x1, #16 (word 4)
        enc_bl(32),   // 1: bl known_gp
        0x91000400u,  // 2: add x0, x0, #1
        0x14000002u,  // 3: b -> 5
        enc_bl(64),   // 4: bl opaque
        enc_ret(),    // 5: ret
    };
    Built bt1;
    bt1.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t target,
                                SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
      if (target == bl_target(1u, 32)) {
        out->proto_known = true;
        out->ret_proto_known = true;
        out->ret_reg_mask = 1ULL;  // GP x0 only
        return true;
      }
      return false;
    };
    CHECK(build_and_optimize_arm64_ssa(bt1.ssa_arena, prog_t1, 6u, kBase, &opts, &bt1.fn) == HEX_OK);
    CHECK(!bt1.fn.ret_abi_ambiguous && bt1.fn.has_ret_val && !bt1.fn.ret_is_fp);

    // T2: sret in x8 (store to [x8] + opaque call with no explicit return compute) -> void
    const uint32_t prog_t2[] = {
        0xF9000100u,  // 0: str x0, [x8]
        0x1E602800u,  // 1: fadd d0, d0, d0
        0xA9BF7BFDu,  // 2: stp x29, x30, [sp, #-16]!
        0x910003FDu,  // 3: mov x29, sp
        enc_bl(16),   // 4: bl opaque
        0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
        enc_ret(),    // 6: ret
    };
    Built bt2;
    build_unproto(bt2, prog_t2, 7u, true);
    CHECK(!bt2.fn.ret_abi_ambiguous && !bt2.fn.has_ret_val);
  }

  // Item 5: Swift ABI FP load with X0 unchanged, addressed from X20 or X0.
  // An unchanged X0 could be a tuple component in either case (`(x, self.v)`
  // compiles to `ldr d0, [x20, #0x10]; ret` exactly as `self.v` does), so the
  // load's base register is no evidence; both publish the scalar double.
  {
    const uint32_t prog_self_ldr[] = {
        0xFD400A80u,  // 0: ldr d0, [x20, #0x10] (x0 completely unused)
        enc_ret(),    // 1: ret
    };
    Built bs_ok;
    bs_ok.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions sopts{};
    sopts.darwin_abi = true;
    sopts.is_swift_abi = true;
    sopts.run_optimize = true;
    CHECK(build_and_optimize_arm64_ssa(bs_ok.ssa_arena, prog_self_ldr, 2u, kBase, &sopts, &bs_ok.fn) == HEX_OK);
    CHECK(!bs_ok.fn.ret_abi_ambiguous && bs_ok.fn.has_ret_val && bs_ok.fn.ret_is_fp && bs_ok.fn.ret_width == 64u);

    const uint32_t prog_x0_ldr[] = {
        0xFD400000u,  // 0: ldr d0, [x0]
        enc_ret(),    // 1: ret
    };
    Built bs_amb;
    bs_amb.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(bs_amb.ssa_arena, prog_x0_ldr, 2u, kBase, &sopts, &bs_amb.fn) == HEX_OK);
    CHECK(!bs_amb.fn.ret_abi_ambiguous && bs_amb.fn.has_ret_val && bs_amb.fn.ret_is_fp &&
          bs_amb.fn.ret_width == 64u);

    const uint32_t prog_x0_off_ldr[] = {
        0x91002008u,  // 0: add x8, x0, #8
        0xFD400100u,  // 1: ldr d0, [x8]
        enc_ret(),    // 2: ret
    };
    Built bs_amb2;
    bs_amb2.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(bs_amb2.ssa_arena, prog_x0_off_ldr, 3u, kBase, &sopts, &bs_amb2.fn) == HEX_OK);
    CHECK(!bs_amb2.fn.ret_abi_ambiguous && bs_amb2.fn.has_ret_val && bs_amb2.fn.ret_is_fp &&
          bs_amb2.fn.ret_width == 64u);
  }

  // Item 6: Stage 1b MOVZ shift (aux == 0 vs aux != 0) & FMOV X8, D0 dynamic overwrite before BR X8
  {
    // Positive: MOVZ X8, #0 (shift 0, imm 0) + BR X8 (base_addr = 0x0 -> word 0, wait use base_addr=0x1000, imm=0x1008)
    const uint32_t prog_movz_ok[] = {
        0xD2820108u,  // 0 (0x1000): movz x8, #0x1008 (aux=0)
        0xD61F0100u,  // 1 (0x1004): br x8 -> word 2 (0x1008)
        enc_movz(0u, 7u),  // 2 (0x1008): mov w0, #7
        enc_ret(),           // 3 (0x100C): ret
    };
    Built bm_ok;
    bm_ok.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions mopts{};
    mopts.run_optimize = true;
    CHECK(build_and_optimize_arm64_ssa(bm_ok.ssa_arena, prog_movz_ok, 4u, 0x1000ULL, &mopts, &bm_ok.fn) == HEX_OK);
    CHECK(bm_ok.fn.terms[0].op == TERM_BR);  // Resolved straight-line branch to word 2!

    // Negative: MOVZ X8, #0x1008, LSL #16 (aux=1) + BR X8 MUST NOT misresolve to 0x1008!
    const uint32_t prog_movz_shifted[] = {
        0xD2A20108u,  // 0 (0x1000): movz x8, #0x1008, lsl #16 (hw=1 -> aux=1)
        0xD61F0100u,  // 1 (0x1004): br x8
        enc_movz(0u, 7u),
        enc_ret(),
    };
    Built bm_sh;
    bm_sh.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(bm_sh.ssa_arena, prog_movz_shifted, 4u, 0x1000ULL, &mopts, &bm_sh.fn) == HEX_OK);
    CHECK(bm_sh.fn.terms[0].op != TERM_BR);

    // Negative: MOVZ X8, #0x100C; FMOV X8, D0; BR X8 (dynamic FP-to-GP overwrite MUST block resolution!)
    const uint32_t prog_movz_fmov[] = {
        0xD2820188u,  // 0 (0x1000): movz x8, #0x100C
        0x9E660008u,  // 1 (0x1004): fmov x8, d0 (overwrites x8 dynamically!)
        0xD61F0100u,  // 2 (0x1008): br x8
        enc_movz(0u, 7u),  // 3 (0x100C)
        enc_ret(),
    };
    Built bm_fm;
    bm_fm.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(bm_fm.ssa_arena, prog_movz_fmov, 5u, 0x1000ULL, &mopts, &bm_fm.fn) == HEX_OK);
    CHECK(bm_fm.fn.terms[0].op != TERM_BR);
  }
}

static void test_track_b_f02_f03_f04_regressions() {
  // F-02 Negative: ordinary store at [sp, #8] with unwritten [sp, #0] MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_movz(9u, 99u),
        enc_str_x_sp(9u, 8u),
        enc_bl(16),
        enc_add_sp(32u),
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // F-02 Negative (PR #10016 review 047a99d6 / 4867976228): ordinary store at
  // [sp, #8] reloaded after an unprototyped bank-full call MUST fail closed
  // (opaque callee may read/modify incoming stack arg); known 8-arg non-variadic
  // prototype resolves cleanly.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_movz(9u, 99u),
        enc_str_x_sp(9u, 8u),
        enc_bl(16),
        enc_ldr_x_sp(0u, 8u),
        enc_add_sp(32u),
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);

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
    Built bp;
    build_with_proto(bp, prog, sizeof(prog) / sizeof(prog[0]), Arm64AbiVariant::AAPCS64, &lookup);
    CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
  }

  // F-03 Negative: Darwin cold noreturn call with stp x29, x30, [sp, #0] (even when
  // IR_MEM_FRAME_RECORD is set, with or without mov x29, sp, and even with x19, x20 at [sp, #16]).
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_stp_x_off(29u, 30u, 31u, 0),
        enc_cbz(0u, 4),
        enc_ldp_x_off(29u, 30u, 31u, 0),
        enc_add_sp(16u),
        enc_ret(),
        enc_bl(16),
    };
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 0),
        enc_add_x_sp(29u, 0u),
        enc_stp_x_off(19u, 20u, 31u, 16),
        enc_cbz(0u, 5),
        enc_ldp_x_off(19u, 20u, 31u, 16),
        enc_ldp_x_off(29u, 30u, 31u, 0),
        enc_add_sp(32u),
        enc_ret(),
        enc_bl(16),
    };
    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // F-04 Negative: AAPCS64 wrapper forwarding unchanged in_x0..x7 + ordinary store at [sp, #0]
  // (call_arg_cnt == 0) MUST fail closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),
        enc_movz(9u, 42u),
        enc_str_x_sp(9u, 0u),
        enc_bl(16),
        enc_add_sp(16u),
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // R1-F3 PROBE 5: str x0, [x8]; cbz x1, L_call; ldr x0, [x2]; ret; L_call: bl opaque; ret
  // Theorem T2 MUST NOT collapse to void when another reachable TERM_RET loads x0 from memory.
  {
    const uint32_t prog[] = {
        0xF9000100u,  // str x0, [x8]
        enc_cbz(1u, 3),
        0xF9400040u,  // ldr x0, [x2]
        enc_ret(),
        enc_bl(16),   // L_call: bl opaque
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.fn.ret_abi_ambiguous);
  }

  // R1-F5 PROBE 3: cbz x0, L_fp; mov x0, #1; ret; L_fp: fmov d0, #1.0; ret
  // Split-RET cross-bank GP vs explicit FP conflict MUST fail closed (ret_abi_ambiguous).
  {
    const uint32_t prog[] = {
        enc_cbz(0u, 3),
        enc_movz(0u, 1u),
        enc_ret(),
        0x1E6E1000u,  // L_fp: fmov d0, #1.0
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.fn.ret_abi_ambiguous);
  }

  // R1-F4 CE-07 verification with proper scalar double prototype (has_layout == false):
  // bl known_double; fmov d1, d0; fmov d0, #1.0; bl opaque_sink; mov x0, #0; ret
  // Must succeed end-to-end and preserve both d0 and d1 arguments to opaque_sink.
  {
    const uint32_t prog[] = {
        enc_bl(100),      // 0: bl known_double
        0x1E604001u,      // 1: fmov d1, d0
        0x1E6E1000u,      // 2: fmov d0, #1.0
        enc_bl(200),      // 3: bl opaque_sink
        enc_movz(0u, 0u), // 4: mov x0, #0
        enc_ret(),        // 5: ret
    };
    ProtoEntry e{};
    e.target = bl_target(0u, 100);
    e.proto = make_proto(nullptr, 0u);
    e.proto.has_return = true;
    e.proto.ret = t_double();
    ProtoTable pt{&e, 1u, 0u};
    SsaCallProtoLookup lookup{resolve_proto, &pt};
    hex::Arena out_arena, scratch_arena;
    static uint8_t ce07_out[2u * 1024u * 1024u];
    static uint8_t ce07_scr[4u * 1024u * 1024u];
    out_arena.init_fixed(ce07_out, sizeof(ce07_out));
    scratch_arena.init_fixed(ce07_scr, sizeof(ce07_scr));
    IrV2Inputs in{};
    in.words = prog;
    in.word_count = sizeof(prog) / sizeof(prog[0]);
    in.base_addr = kBase;
    in.name = "ce07_proper_double";
    in.name_len = 18u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    IrV2Result res{};
    CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    CHECK(res.validate.ok && res.validate.unknown_arg_count == 0u);
    CHECK(res.text != nullptr);
    // Both d0 (1.0) and d1 (known_double() result) must reach the
    // actual opaque sink invocation, in this order, not merely its signature.
    const std::string text(res.text, res.text_len);
    const auto body = text.find('{', text.find("ce07_proper_double("));
    CHECK(body != std::string::npos);
    const auto source_call = text.find("sub_100190", body);
    CHECK(source_call != std::string::npos);
    const auto source_line = text.rfind('\n', source_call);
    const auto eq = text.rfind('=', source_call);
    CHECK(eq != std::string::npos && source_line != std::string::npos && eq > source_line);
    const auto ident_end = text.find_last_not_of(" \t", eq - 1u);
    CHECK(ident_end != std::string::npos && ident_end > source_line);
    const auto delim = text.find_last_not_of(
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_", ident_end);
    CHECK(delim != std::string::npos);
    const std::string result = text.substr(delim + 1u, ident_end - delim);
    CHECK(!result.empty());
    const auto sink_call = text.find("sub_10032C", source_call + 1u);
    CHECK(sink_call != std::string::npos);
    const auto sink_end = text.find(';', sink_call);
    CHECK(sink_end != std::string::npos);
    const std::string invocation = text.substr(sink_call, sink_end - sink_call);
    CHECK(invocation.find("(1.0, " + result + ")") != std::string::npos ||
          invocation.find("(1.000000, " + result + ")") != std::string::npos);
  }

  // R2-M7-1: DEC_FP_CVT_INT VEC-writing subop (scvtf d8, x1) MUST NOT be treated
  // as overwriting GP x8 by insn_writes_gp_reg; br x8 still resolves to 0x100C.
  {
    const uint32_t prog_br[] = {
        0xD2820188u,       // 0 (0x1000): movz x8, #0x100C
        0x9E620028u,       // 1 (0x1004): scvtf d8, x1 (writes VEC d8, NOT GP x8)
        0xD61F0100u,       // 2 (0x1008): br x8 -> resolves to 0x100C!
        enc_movz(0u, 7u),  // 3 (0x100C)
        enc_ret(),
    };
    Built b;
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog_br, sizeof(prog_br) / sizeof(prog_br[0]),
                                       0x1000ULL, &opts, &b.fn) == HEX_OK);
    CHECK(b.fn.terms[0].op == TERM_BR);

    // FP-to-FP move (fmov d8, d0) writes VEC d8, NOT GP x8; br x8 MUST still resolve.
    const uint32_t prog_br_fmov[] = {
        0xD2820188u,       // 0 (0x1000): movz x8, #0x100C
        0x1E604008u,       // 1 (0x1004): fmov d8, d0 (writes VEC d8, NOT GP x8)
        0xD61F0100u,       // 2 (0x1008): br x8 -> resolves to 0x100C!
        enc_movz(0u, 7u),  // 3 (0x100C)
        enc_ret(),
    };
    Built bf;
    bf.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(bf.ssa_arena, prog_br_fmov,
                                       sizeof(prog_br_fmov) / sizeof(prog_br_fmov[0]),
                                       0x1000ULL, &opts, &bf.fn) == HEX_OK);
    CHECK(bf.fn.terms[0].op == TERM_BR);

    // Control: movz x0, #0; scvtf d0, x1; cbz x0, +12 -> GP x0 stays constant 0 (not overwritten by scvtf).
    const uint32_t prog_cbz[] = {
        enc_movz(0u, 0u),  // 0: movz x0, #0
        0x9E620020u,       // 1: scvtf d0, x1
        enc_cbz(0u, 3),    // 2: cbz x0, #12
        enc_movz(0u, 99u), // 3
        enc_ret(),         // 4
        enc_movz(0u, 7u),  // 5
        enc_ret(),         // 6
    };
    Built bc;
    bc.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    CHECK(build_and_optimize_arm64_ssa(bc.ssa_arena, prog_cbz, sizeof(prog_cbz) / sizeof(prog_cbz[0]),
                                       kBase, &opts, &bc.fn) == HEX_OK);
    CHECK(bc.fn.terms[0].op == TERM_COND_ZERO);
    const uint32_t cond_val = bc.fn.terms[0].val;
    CHECK(cond_val < bc.fn.num_insts && bc.fn.insts[cond_val].op == OP_CONST &&
          bc.fn.insts[cond_val].imm == 0ULL);
  }

  // M4-R3-F2: CE-M4-1C (cbz w2, #12; bl known_double; ret; mul x0, x0, x1; scvtf d0, x0; ret)
  // AAPCS64/Darwin MUST accept as double return; Swift ABI MUST remain fail-closed.
  {
    const uint32_t prog[] = {
        0x34000062u,  // 0: cbz w2, #12 (word 3)
        enc_bl(100),  // 1: bl known_double
        enc_ret(),    // 2: ret
        0x9B017C00u,  // 3: mul x0, x0, x1
        0x9E620000u,  // 4: scvtf d0, x0
        enc_ret(),    // 5: ret
    };
    ProtoEntry e{};
    e.target = bl_target(1u, 100);
    e.proto = make_proto(nullptr, 0u);
    e.proto.has_return = true;
    e.proto.ret = t_double();
    ProtoTable pt{&e, 1u, 0u};
    SsaCallProtoLookup lookup{resolve_proto, &pt};
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      hex::Arena out_arena, scratch_arena;
      static uint8_t m4_out[2u * 1024u * 1024u];
      static uint8_t m4_scr[4u * 1024u * 1024u];
      out_arena.init_fixed(m4_out, sizeof(m4_out));
      scratch_arena.init_fixed(m4_scr, sizeof(m4_scr));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.name = "ce_m4_1c";
      in.name_len = 8u;
      in.abi_variant = variant;
      in.protos = &lookup;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.text != nullptr);
      CHECK(std::strstr(res.text, "double ce_m4_1c(") != nullptr);
    }
    // Swift ABI must remain fail-closed (mul x0 + scvtf d0 could be multi-return (int, double)).
    {
      hex::Arena out_arena, scratch_arena;
      static uint8_t sw_out[2u * 1024u * 1024u];
      static uint8_t sw_scr[4u * 1024u * 1024u];
      out_arena.init_fixed(sw_out, sizeof(sw_out));
      scratch_arena.init_fixed(sw_scr, sizeof(sw_scr));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.name = "ce_m4_1c_swift";
      in.name_len = 14u;
      in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
      in.protos = &lookup;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
  }
}


static void test_pr_bbsvd_padded_saved_reg_stack_arg_and_control() {
  // 1. Regression (MUST FAIL CLOSED): leading 8-byte padding at [sp, #0] +
  //    `str x19, [sp, #8]` (saved register value without spill proof or post-call
  //    reload) before an unprototyped call MUST NOT drop the stack argument.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),          // 0: sub sp, sp, #32
        enc_str_x_sp(19u, 8u),    // 1: str x19, [sp, #8] (leading 8B padding at [sp, #0])
        enc_bl(16),               // 2: bl opaque_vararg
        enc_add_sp(32u),          // 3: add sp, sp, #32
        enc_ret(),                // 4: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
    // #10016: Display identifies the gap. Recompile must reject a missing argument.
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      hex::Arena out_arena, scratch_arena;
      static uint8_t bbsvd_out[2u * 1024u * 1024u];
      static uint8_t bbsvd_scr[4u * 1024u * 1024u];
      out_arena.init_fixed(bbsvd_out, sizeof(bbsvd_out));
      scratch_arena.init_fixed(bbsvd_scr, sizeof(bbsvd_scr));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.name = "padded_x19_vararg";
      in.name_len = 17u;
      in.abi_variant = variant;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
      CHECK(res.validate.ok && res.text != nullptr && res.text_len > 0u);
      CHECK((res.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      CHECK(std::strstr(res.text, "in_x19") != nullptr);
      out_arena.init_fixed(bbsvd_out, sizeof(bbsvd_out));
      scratch_arena.init_fixed(bbsvd_scr, sizeof(bbsvd_scr));
      in.output_intent = IrV2OutputIntent::Recompile;
      IrV2Result strict{};
      CHECK(std::strstr(res.text, "unresolved stack arguments") != nullptr);
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &strict) == HEX_ERR_UNSUPPORTED);
      CHECK(!strict.validate.ok && strict.validate.unknown_arg_count == 1u);
      CHECK(strict.failed_stage == IRV2_VALIDATE && strict.text != nullptr && strict.text_len > 0u);
      CHECK((strict.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
      CHECK(std::strstr(strict.text, "in_x19") != nullptr);
    }
  }

  // 2. Positive control A: normal callee-saved spill + epilogue restore at [sp, #8]
  //    is proven IR_MEM_CALLEE_SPILL and treated as local.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),          // 0: sub sp, sp, #32
        enc_str_x_sp(19u, 8u),    // 1: str x19, [sp, #8]
        enc_bl(16),               // 2: bl opaque
        enc_ldr_x_sp(19u, 8u),    // 3: ldr x19, [sp, #8]
        enc_add_sp(32u),          // 4: add sp, sp, #32
        enc_ret(),                // 5: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 1u);
      CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // 3. Negative control B (PR #10016 review a9bbc3ed / 4868479988):
  //    saved-value store not marked IR_MEM_CALLEE_SPILL (due to non-spill entry
  //    use `ldr x19, [x19]`) CANNOT be proved local solely by a post-call reload
  //    into x19 without a prototype (opaque callee may read [sp, #8] as a padded
  //    stack/vararg argument without modifying it); a known non-variadic prototype
  //    resolves cleanly.
  {
    const uint32_t ldr_x19_x19 = 0xF9400000u | (19u << 5u) | 19u;
    const uint32_t prog[] = {
        enc_sub_sp(32u),          // 0: sub sp, sp, #32
        enc_str_x_sp(19u, 8u),    // 1: str x19, [sp, #8]
        ldr_x19_x19,              // 2: ldr x19, [x19]
        enc_bl(16),               // 3: bl opaque
        enc_ldr_x_sp(19u, 8u),    // 4: ldr x19, [sp, #8]
        enc_add_sp(32u),          // 5: add sp, sp, #32
        enc_ret(),                // 6: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(count_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
    CallPrototype proto{};
    proto.has_args = true;
    proto.arg_count = 0u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built bp;
      build_with_proto(bp, prog, sizeof(prog) / sizeof(prog[0]), variant, &lookup);
      CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
    }
  }
}

static void test_pr_agiz_512_slots_calls_reloads_perf_and_soundness() {
  static constexpr uint32_t kSlots = 512u;
  static constexpr uint32_t kCalls = 512u;
  static uint8_t perf_ssa_buf[32u * 1024u * 1024u];
  static uint8_t perf_site_buf[8u * 1024u * 1024u];

  // 1. Performance + positive soundness via live returning frame record at
  //    [sp, #0..15] with 512 local stores above it ([sp, #16..4104]) + 512 calls:
  //    chain compression answers all 512 frame-record reachability queries in
  //    linear time without any unsound post-call reload heuristic.
  {
    static uint32_t prog[16u + kSlots + kCalls];
    uint32_t w = 0u;
    prog[w++] = 0xD1400BFFu;               // sub sp, sp, #8192 (2 << 12)
    prog[w++] = enc_stp_x_off(29u, 30u, 31u, 0);  // stp x29, x30, [sp, #0]
    prog[w++] = enc_add_x_sp(29u, 0u);     // add x29, sp, #0
    prog[w++] = enc_movz(8u, 7u);
    for (uint32_t i = 0u; i < kSlots; ++i) {
      prog[w++] = enc_str_x_sp(8u, 16u + i * 8u);
    }
    for (uint32_t c = 0u; c < kCalls; ++c) {
      prog[w++] = enc_bl(4096);
    }
    prog[w++] = enc_ldp_x_off(29u, 30u, 31u, 0);  // ldp x29, x30, [sp, #0]
    prog[w++] = 0x91400BFFu;               // add sp, sp, #8192 (2 << 12)
    prog[w++] = enc_ret();

    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(perf_ssa_buf, sizeof(perf_ssa_buf));
    site_arena.init_fixed(perf_site_buf, sizeof(perf_site_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    SsaFunction fn{};
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, w, kBase, &opts, &fn) == HEX_OK);

    SsaCallAbiTable table{};
    SsaCallAbiWorkStats work{};
    const auto t0 = std::chrono::steady_clock::now();
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, nullptr, site_arena,
                                     &table, &work) == HEX_OK);
    const auto t1 = std::chrono::steady_clock::now();
    const auto elapsed_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(t1 - t0).count();
    std::printf("  [perf] 512 local stores above frame record + 512 calls: %lld ms\n",
                static_cast<long long>(elapsed_ms));
    CHECK(table.count == kCalls);
    for (uint32_t c = 0u; c < kCalls; ++c) {
      CHECK(!table.sites[c].unprototyped_stack_args_unknown);
    }
    CHECK(work.fallback_queries == 0u);
    // Count actual frame-record candidates; the removed reload heuristic
    // has no meaningful counter. Each call examines at most the two frame stores.
    CHECK(work.frame_record_candidates >= kCalls);
    CHECK(work.frame_record_candidates <= static_cast<uint64_t>(kCalls) * 2u);
    CHECK(work.reach_walk_nodes <= static_cast<uint64_t>(kCalls) * 4u);
    CHECK(work.incoming_nodes <= static_cast<uint64_t>(kCalls) * fn.num_insts);
    std::printf("  [work] queries=%llu walk=%llu incoming=%llu frame_records=%llu killers=%llu\n",
                static_cast<unsigned long long>(work.reach_queries),
                static_cast<unsigned long long>(work.reach_walk_nodes),
                static_cast<unsigned long long>(work.incoming_nodes),
                static_cast<unsigned long long>(work.frame_record_candidates),
                static_cast<unsigned long long>(work.killer_candidates));
  }

  // 2. Soundness negative (PR #10016 review a9bbc3ed / 4868479988):
  //    512 non-spill saved-reg (x19) stores + 512 unprototyped Darwin calls +
  //    512 exact same-reg reloads MUST fail closed for all 512 calls (a callee
  //    may read [sp, #0..] as anonymous varargs without modifying the slots).
  {
    static uint32_t prog[8u + kSlots + kCalls + 2u * kSlots];
    uint32_t w = 0u;
    prog[w++] = 0xD14007FFu;       // sub sp, sp, #4096 (1 << 12)
    for (uint32_t i = 0u; i < kSlots; ++i) {
      prog[w++] = enc_str_x_sp(19u, i * 8u);
    }
    prog[w++] = 0xF9400269u;       // ldr x9, [x19] (non-spill entry use of x19)
    for (uint32_t c = 0u; c < kCalls; ++c) {
      prog[w++] = enc_bl(4096);
    }
    for (uint32_t i = 0u; i < kSlots; ++i) {
      prog[w++] = enc_ldr_x_sp(19u, i * 8u);
      prog[w++] = 0x8B130000u;     // add x0, x0, x19
    }
    prog[w++] = 0x8B090000u;       // add x0, x0, x9
    prog[w++] = 0x914007FFu;       // add sp, sp, #4096 (1 << 12)
    prog[w++] = enc_ret();

    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(perf_ssa_buf, sizeof(perf_ssa_buf));
    site_arena.init_fixed(perf_site_buf, sizeof(perf_site_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    SsaFunction fn{};
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, prog, w, kBase, &opts, &fn) == HEX_OK);

    SsaCallAbiTable table{};
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::DARWIN_ARM64, nullptr, site_arena,
                                     &table) == HEX_OK);
    CHECK(table.count == kCalls);
    for (uint32_t c = 0u; c < kCalls; ++c) {
      CHECK(table.sites[c].unprototyped_stack_args_unknown);
    }
  }

  // 3. Soundness negative (PR #10016 review a9bbc3ed / 4868479988):
  //    store1 [sp,#16] (saved x19) -> call1 -> store2 [sp,#16] -> call2 ->
  //    ldr x19, [sp,#16]. Neither call1 nor call2 may rely on the post-call2
  //    same-register reload to exclude [sp,#16]: both MUST fail closed!
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),           // 0: sub sp, sp, #32
        0xF9400269u,               // 1: ldr x9, [x19] (non-spill entry use of x19)
        enc_str_x_sp(19u, 16u),    // 2: str x19, [sp, #16] (store1)
        enc_bl(64),                // 3: bl call1
        enc_str_x_sp(19u, 16u),    // 4: str x19, [sp, #16] (store2)
        enc_bl(80),                // 5: bl call2
        enc_ldr_x_sp(19u, 16u),    // 6: ldr x19, [sp, #16]
        0x8B130000u,               // 7: add x0, x0, x19
        0x8B090000u,               // 8: add x0, x0, x9
        enc_add_sp(32u),           // 9: add sp, sp, #32
        enc_ret(),                 // 10: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
  }
}



static void test_pr10016_aapcs64_reloaded_prefix_bound_and_controls() {
  // Review 4849534573 (commit 5e2791ae): a post-call reload at [sp, #0..7] does
  // NOT establish a suffix boundary excluding [sp, #8..15], because AAPCS64
  // permits callees to modify stacked parameter storage. Both AAPCS64 and Darwin
  // stay fail-closed when an unexplained store at [sp, #8..15] reaches the call.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 16),
        enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 8u),
        enc_ldr_x_sp(0u, 8u),
        enc_str_x_sp(0u, 0u),
        enc_bl(64),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 16),
        enc_add_sp(32u),
        enc_ret(),
    };
    Built b_aapcs;
    build_unproto(b_aapcs, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b_aapcs.table.count == 1u);
    CHECK(b_aapcs.table.sites[0].unprototyped_stack_args_unknown);

    Built b_darwin;
    build_unproto(b_darwin, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b_darwin.table.count == 1u);
    CHECK(b_darwin.table.sites[0].unprototyped_stack_args_unknown);
  }

  // Negative (AAPCS64): [sp, #8..15] is reloaded after a returning call while
  // [sp, #0..7] is NOT reloaded. The bound K <= 8 still leaves [sp, #0..7] in
  // the outgoing stack-argument range, so AAPCS64 MUST stay fail-closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 16),
        enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 0u),
        enc_str_x_sp(0u, 8u),
        enc_bl(64),
        enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 16),
        enc_add_sp(32u),
        enc_ret(),
    };
    Built b_neg;
    build_unproto(b_neg, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b_neg.table.count == 1u);
    CHECK(b_neg.table.sites[0].unprototyped_stack_args_unknown);
  }
}

static void test_pr10016_c1_recovery_and_soundness_controls() {
  // C1-1 Positive (AAPCS64) & Negative controls (Darwin + AAPCS64 bank-overflow):
  // Standard Clang frame with callee-saved spills and a prior clobbering call:
  // under AAPCS64, the post-clobber call cannot overflow register banks, so
  // callee-saved spills cannot be stack args; under Darwin/Swift it stays fail-closed.
  {
    const uint32_t prog[] = {
        enc_sub_sp(96u),                    // 0: sub sp, sp, #96
        enc_stp_x_off(24u, 19u, 31u, 64),   // 1: stp x24, x19, [sp, #64]
        enc_stp_x_off(29u, 30u, 31u, 80),   // 2: stp x29, x30, [sp, #80]
        enc_add_x_sp(29u, 80u),             // 3: add x29, sp, #80
        enc_add_x_sp(0u, 16u),              // 4: add x0, sp, #16
        enc_bl(64),                         // 5: bl first_helper (clobbers x1..x7, v0..v7)
        enc_cbz(0u, 6),                     // 6: cbz x0, -> 12 (cold)
        enc_ldp_x_off(29u, 30u, 31u, 80),   // 7: ldp x29, x30, [sp, #80]
        enc_ldp_x_off(24u, 19u, 31u, 64),   // 8: ldp x24, x19, [sp, #64]
        enc_add_sp(96u),                    // 9: add sp, sp, #96
        enc_ret(),                          // 10: ret
        0xD503201Fu,                        // 11: nop
        enc_bl(128),                        // 12: cold: bl __stack_chk_fail
    };
    Built b_aapcs;
    build_unproto(b_aapcs, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b_aapcs.table.count == 2u);
    CHECK(!b_aapcs.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(!b_aapcs.table.sites[1].unprototyped_stack_args_unknown);

    for (auto variant : {Arm64AbiVariant::DARWIN_ARM64, Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b_darwin;
      build_unproto(b_darwin, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b_darwin.table.count == 2u);
      CHECK(!b_darwin.table.sites[0].unprototyped_stack_args_unknown);
      CHECK(b_darwin.table.sites[1].unprototyped_stack_args_unknown);
    }
  }

  // Negative Control (AAPCS64 wrapper forwarding trailing arg regs):
  // `wrap(a0..a7)` calling `target(1, 2, a2..a7, 42)` only modifies x0..x1
  // while x2..x7 remain untouched entry params and `[sp] = 42` is a constant
  // 9th stack argument. Must fail closed!
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_movz(9u, 42u),                  // 3: mov x9, #42
        enc_str_x_sp(9u, 0u),               // 4: str x9, [sp, #0]
        enc_movz(0u, 1u),                   // 5: mov x0, #1
        enc_movz(1u, 2u),                   // 6: mov x1, #2
        enc_bl(64),                         // 7: bl target
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 8: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 9: add sp, sp, #32
        enc_ret(),                          // 10: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // C1-2 Negative Control (AAPCS64): Wrapper modifying x0 (call_arg_cnt == 1) while
  // copying an incoming caller stack arg from [sp_entry, #0] ([sp, #32]) to [sp, #0]
  // MUST fail closed!
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_ldr_x_sp(8u, 32u),              // 3: ldr x8, [sp, #32] (incoming caller stack arg!)
        enc_str_x_sp(8u, 0u),               // 4: str x8, [sp, #0]
        enc_movz(0u, 1u),                   // 5: mov x0, #1 (call_arg_cnt == 1)
        enc_bl(64),                         // 6: bl forwarded_target
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 7: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 8: add sp, sp, #32
        enc_ret(),                          // 9: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }

  // Positive Control (AAPCS64 non-overflowing call after prior call clobbers
  // x2..x7 and v0..v7): a local stack store `[sp, #0]` before a 2-arg call
  // MUST NOT be rejected as an unknown stack argument and must decompile cleanly.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_bl(64),                         // 3: bl setup (clobbers x0..x7, v0..v7)
        enc_movz(9u, 42u),                  // 4: mov x9, #42
        enc_str_x_sp(9u, 0u),               // 5: str x9, [sp, #0] (local, not reloaded)
        enc_movz(0u, 1u),                   // 6: mov x0, #1
        enc_movz(1u, 2u),                   // 7: mov x1, #2
        enc_bl(96),                         // 8: bl two_arg_fn (bank overflow impossible)
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 9: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 10: add sp, sp, #32
        enc_ret(),                          // 11: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
    {
      hex::Arena out_arena, scratch_arena;
      static uint8_t pos_out[2u * 1024u * 1024u];
      static uint8_t pos_scr[4u * 1024u * 1024u];
      out_arena.init_fixed(pos_out, sizeof(pos_out));
      scratch_arena.init_fixed(pos_scr, sizeof(pos_scr));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.name = "pos_post_clobber_local";
      in.name_len = 22u;
      in.abi_variant = Arm64AbiVariant::AAPCS64;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    }
  }

  // Original out-parameter fixture (`str xzr, [sp, #0]; mov x0, sp; bl init_local; ldr x0, [sp, #0]`):
  // PR #10016 review 047a99d6 / 4867976228:
  // (a) With a KNOWN non-variadic prototype `void init_local(uint64_t *p)`,
  //     the call provably takes zero stack arguments and decompiles E2E on both ABIs.
  // (b) Without a prototype, the exact same bytes MUST fail closed on AAPCS64,
  //     DARWIN_ARM64, and DARWIN_SWIFT_ARM64 (an opaque callee may consume [sp, #0]
  //     as a stack/variadic argument and/or overwrite it via x0).
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_str_x_sp(31u, 0u),              // 3: str xzr, [sp, #0]
        enc_add_x_sp(0u, 0u),               // 4: mov x0, sp (original x0=sp out-param!)
        enc_bl(64),                         // 5: bl init_local
        enc_ldr_x_sp(0u, 0u),               // 6: ldr x0, [sp, #0]
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 7: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 8: add sp, sp, #32
        enc_ret(),                          // 9: ret
    };
    // (a) Known non-variadic prototype positive (preserves original x0=sp out-param!)
    TypeDesc arg0 = t_int("uint64_t", 64u);
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = &arg0;
    proto.arg_count = 1u;
    proto.variadic = false;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.is_void = true;
    SsaCallProtoLookup lookup{resolve_fixed, &proto};
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built bp;
      build_with_proto(bp, prog, sizeof(prog) / sizeof(prog[0]), variant, &lookup);
      CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
      hex::Arena out_arena, scratch_arena;
      static uint8_t pos2_out[2u * 1024u * 1024u];
      static uint8_t pos2_scr[4u * 1024u * 1024u];
      out_arena.init_fixed(pos2_out, sizeof(pos2_out));
      scratch_arena.init_fixed(pos2_scr, sizeof(pos2_scr));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.name = "pos_reloaded_zero_local_proto";
      in.name_len = 29u;
      in.abi_variant = variant;
      in.protos = &lookup;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    }
    // (b) Unprototyped negative on the exact same x0=sp bytes
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // Negative Control (PR #10016 review 047a99d6 / 4867976228 — NO SP escape!):
  // `[sp] = 99; mov x0, #1; bl opaque; ldr x0, [sp]` has NO escaping SP pointer,
  // yet a full post-call reload still cannot prove caller-locality because an
  // opaque callee may read or modify its own incoming stack-argument slot.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_movz(9u, 99u),                  // 3: mov x9, #99
        enc_str_x_sp(9u, 0u),               // 4: str x9, [sp, #0]
        enc_movz(0u, 1u),                   // 5: mov x0, #1 (NO SP escape!)
        enc_bl(64),                         // 6: bl opaque
        enc_ldr_x_sp(0u, 0u),               // 7: ldr x0, [sp, #0] (full-slot reload)
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 8: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 9: add sp, sp, #32
        enc_ret(),                          // 10: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // Negative Control (PR #10016 review a9bbc3ed / 4868479988 — HeyDeer):
  // Storing entry x19 (also used in ordinary computation) to [sp, #0] as a 9th
  // AAPCS64 arg (with full x0..x7 prefix) or Darwin anonymous vararg and
  // reloading x19 after an opaque call MUST fail closed without a prototype;
  // a known 8-arg non-variadic prototype resolves cleanly.
  {
    const uint32_t prog[] = {
        enc_sub_sp(16u),          // 0: sub sp, sp, #16
        0xF9400269u,              // 1: ldr x9, [x19] (ordinary use of entry x19)
        enc_str_x_sp(19u, 0u),    // 2: str x19, [sp, #0]
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        enc_bl(64),               // 11: bl opaque
        enc_ldr_x_sp(19u, 0u),    // 12: ldr x19, [sp, #0] (same-reg reload!)
        0x8B090000u,              // 13: add x0, x0, x9
        enc_add_sp(16u),          // 14: add sp, sp, #16
        enc_ret(),                // 15: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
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
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built bp;
      build_with_proto(bp, prog, sizeof(prog) / sizeof(prog[0]), variant, &lookup);
      CHECK(bp.table.count == 1u && !bp.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // Negative Control (PR #10016 review 047a99d6-40d7-48e4-b923-00bb77e62b51):
  // `[sp] = 99; x0 = sp; bl target; ldr x0, [sp]` with <7 explicitly written GP
  // args MUST fail closed on BOTH DARWIN_ARM64 (anonymous vararg at [sp, #0]
  // aliased by x0) and AAPCS64 (forwarded incoming x1..x7 fill the GP bank so
  // [sp, #0] is stacked arg 9 aliased by x0).
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_movz(9u, 99u),                  // 3: mov x9, #99
        enc_str_x_sp(9u, 0u),               // 4: str x9, [sp, #0]
        enc_add_x_sp(0u, 0u),               // 5: mov x0, sp (aliases [sp, #0]!)
        enc_bl(64),                         // 6: bl variadic_or_forwarded_target
        enc_ldr_x_sp(0u, 0u),               // 7: ldr x0, [sp, #0]
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 8: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 9: add sp, sp, #32
        enc_ret(),                          // 10: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // Negative Control (Darwin zero-valued variadic arg aliasing a pointer arg):
  // `str xzr, [sp]; mov x0, sp; bl consume` can pass both `p = sp` and a zero
  // anonymous variadic argument at `[sp]`. Must fail closed on Darwin & AAPCS64.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_str_x_sp(31u, 0u),              // 3: str xzr, [sp, #0]
        enc_add_x_sp(0u, 0u),               // 4: mov x0, sp
        enc_bl(64),                         // 5: bl consume
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 6: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 7: add sp, sp, #32
        enc_ret(),                          // 8: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                         Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }

  // C1-3 Negative Controls (DARWIN_ARM64 MUST FAIL CLOSED):
  // (a) Unwritten [sp, #0] (leading padding) + `str xzr, [sp, #8]` + `mov x1, sp`:
  //     [sp, #0] is NOT zero-initialized, so [sp, #8] could be a padded stack argument!
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(29u, 30u, 31u, 48),   // 1: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 2: add x29, sp, #48
        enc_str_x_sp(31u, 8u),              // 3: str xzr, [sp, #8] ([sp, #0] unwritten!)
        enc_add_x_sp(1u, 0u),               // 4: mov x1, sp
        enc_bl(64),                         // 5: bl opaque_vararg
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 6: ldp x29, x30, [sp, #48]
        enc_add_sp(64u),                    // 7: add sp, sp, #64
        enc_ret(),                          // 8: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // (b) Saved callee-saved register `str x19, [sp, #8]` (unreloaded, BC_FS) even with
  //     standard frame record at [sp, #48] and `mov x1, sp` MUST still fail closed!
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(29u, 30u, 31u, 48),   // 1: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 2: add x29, sp, #48
        enc_str_x_sp(19u, 8u),              // 3: str x19, [sp, #8] (saved reg, never reloaded)
        enc_add_x_sp(1u, 0u),               // 4: mov x1, sp
        enc_bl(64),                         // 5: bl opaque_vararg
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 6: ldp x29, x30, [sp, #48]
        enc_add_sp(64u),                    // 7: add sp, sp, #64
        enc_ret(),                          // 8: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
}

static void test_c2_c3_agiw_regressions() {
  // 1. PRRT_kwDOTzQT387A_gIW: has_unused_local_hfa_hi_piece distinguishes
  //    loop-carried PHI-consumed FP values from return-only PHI merges.
  {
    // [POS-A_gIW] Loop updates d1 via header PHI feeding `str d1, [x0]` and
    //             `fadd d1, d1, d0`; exit computes scalar `fadd d0, d0, d0; ret`.
    const uint32_t prog_loop_phi_used[] = {
        0xD503201Fu,  // 0: nop  (entry preheader)
        0xFD000001u,  // 1: str  d1, [x0]
        0x1E602821u,  // 2: fadd d1, d1, d0
        0xF1000421u,  // 3: subs x1, x1, #1
        0x54FFFFA1u,  // 4: b.ne -> 1
        0x1E602800u,  // 5: fadd d0, d0, d0
        enc_ret(),    // 6: ret
    };
    Built b_pos;
    build_unproto(b_pos, prog_loop_phi_used,
                  sizeof(prog_loop_phi_used) / sizeof(prog_loop_phi_used[0]), true);
    CHECK(!b_pos.fn.ret_abi_ambiguous && b_pos.fn.has_ret_val &&
          b_pos.fn.ret_is_fp && b_pos.fn.ret_width == 64u);

    // [NEG-A_gIW-1] Return-only PHI merge of unused HFA hi-piece (d1) -> fail closed.
    const uint32_t prog_ret_only_phi[] = {
        0xB4000061u,  // 0: cbz  x1, -> 3
        0x1E612801u,  // 1: fadd d1, d0, d1
        0x14000002u,  // 2: b    -> 4
        0x1E613801u,  // 3: fsub d1, d0, d1
        0x1E602800u,  // 4: fadd d0, d0, d0
        enc_ret(),    // 5: ret
    };
    Built b_neg1;
    build_unproto(b_neg1, prog_ret_only_phi,
                  sizeof(prog_ret_only_phi) / sizeof(prog_ret_only_phi[0]), true);
    CHECK(b_neg1.fn.ret_abi_ambiguous && !b_neg1.fn.ret_is_fp);

    // [NEG-A_gIW-2] Loop-exit redefines d1 without any non-RET consumer -> fail closed.
    const uint32_t prog_post_loop_hfa[] = {
        0xD503201Fu,  // 0: nop  (entry preheader)
        0xFD000001u,  // 1: str  d1, [x0]
        0x1E602821u,  // 2: fadd d1, d1, d0
        0xF1000421u,  // 3: subs x1, x1, #1
        0x54FFFFA1u,  // 4: b.ne -> 1
        0x1E603821u,  // 5: fsub d1, d1, d0 (unused HFA hi-piece!)
        0x1E602800u,  // 6: fadd d0, d0, d0
        enc_ret(),    // 7: ret
    };
    Built b_neg2;
    build_unproto(b_neg2, prog_post_loop_hfa,
                  sizeof(prog_post_loop_hfa) / sizeof(prog_post_loop_hfa[0]), true);
    CHECK(b_neg2.fn.ret_abi_ambiguous && !b_neg2.fn.ret_is_fp);
  }

  // 2. Cluster C2: resolve_joined_evidence / kJoinOpaqueForward
  {
    // [POS-C2-1] Non-FP call followed by conditional branch & second call (ev=0x10).
    const uint32_t prog_c2_post_br[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 1: bl call1
        0xB4000053u,  // 2: cbz x19, -> 4 (call1 block ends in conditional branch)
        enc_bl(32),   // 3: bl call2
        0xA8C17BFDu,  // 4: ldp x29, x30, [sp], #16
        enc_ret(),    // 5: ret
    };
    Built b_c2_1;
    build_unproto(b_c2_1, prog_c2_post_br,
                  sizeof(prog_c2_post_br) / sizeof(prog_c2_post_br[0]), true);
    CHECK(!b_c2_1.fn.ret_abi_ambiguous && !b_c2_1.fn.ret_is_fp);

    // [NEG-C2-1] Swift ABI must remain fail-closed for the exact same control flow.
    {
      Built b_swift;
      b_swift.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      SsaBuildOptions opts{};
      opts.run_optimize = true;
      opts.preserve_unprototyped_call_args = true;
      opts.is_swift_abi = true;
      CHECK(build_and_optimize_arm64_ssa(
                b_swift.ssa_arena, prog_c2_post_br,
                sizeof(prog_c2_post_br) / sizeof(prog_c2_post_br[0]),
                kBase, &opts, &b_swift.fn) == HEX_OK);
      CHECK(b_swift.fn.ret_abi_ambiguous);
    }

    // [POS-C2-2] Consumed GP scratch arm after prior call clobber (ev=0x11, no OP_PARAM(v0)).
    const uint32_t prog_c2_consumed_gp[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        enc_bl(16),   // 1: bl call1 (clobbers d0)
        0xF9400680u,  // 2: ldr x0, [x20, #8]
        0xB4000040u,  // 3: cbz x0, -> 5 (x0 consumed by branch!)
        enc_bl(32),   // 4: bl call2
        0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
        enc_ret(),    // 6: ret
    };
    Built b_c2_2;
    build_unproto(b_c2_2, prog_c2_consumed_gp,
                  sizeof(prog_c2_consumed_gp) / sizeof(prog_c2_consumed_gp[0]), true);
    CHECK(!b_c2_2.fn.ret_abi_ambiguous && !b_c2_2.fn.ret_is_fp);

    // [NEG-C2-2] Presence of scalar FP ops in the function keeps opaque join fail-closed.
    const uint32_t prog_c2_with_fp[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0x1E632842u,  // 1: fadd d2, d2, d3
        enc_bl(16),   // 2: bl call1
        0xB4000053u,  // 3: cbz x19, -> 5
        enc_bl(32),   // 4: bl call2
        0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
        enc_ret(),    // 6: ret
    };
    Built b_c2_fp;
    build_unproto(b_c2_fp, prog_c2_with_fp,
                  sizeof(prog_c2_with_fp) / sizeof(prog_c2_with_fp[0]), true);
    CHECK(b_c2_fp.fn.ret_abi_ambiguous);

    // [NEG-C2-3] Unconsumed GP constant arm vs opaque call stays fail-closed even with non-stack store.
    const uint32_t prog_c2_unconsumed_const[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0xB4000081u,  // 1: cbz x1, -> 5
        0xF9000062u,  // 2: str x2, [x3]
        enc_movz(0u, 1u),  // 3: mov x0, #1 (unconsumed GP constant!)
        0x14000002u,  // 4: b -> 6
        enc_bl(16),   // 5: bl opaque
        0xA8C17BFDu,  // 6: ldp x29, x30, [sp], #16
        enc_ret(),    // 7: ret
    };
    Built b_c2_uc;
    build_unproto(b_c2_uc, prog_c2_unconsumed_const,
                  sizeof(prog_c2_unconsumed_const) / sizeof(prog_c2_unconsumed_const[0]), true);
    CHECK(b_c2_uc.fn.ret_abi_ambiguous);
  }

  // 3. Cluster C3: is_copy_only_fp_load in call_forwards_d0_with_explicit_fp_arg
  {
    // [NEG-C3-3] PR #10016 review thread 4848150430: a store does not
    // consume D0, so `ldr d0, [x0, #8]; str d0, [x1, #8]; bl foo; ret` is
    // also `double f(double *p, double *q) { q[1] = p[1]; return foo(p[1]); }`
    // with `double foo(double)`. The stored load still reaches V0 at the
    // unprototyped call, so the forwarded D0 stays ambiguous (this was
    // wrongly expected to resolve to a GP return).
    const uint32_t prog_c3_copy[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0xFD400400u,  // 1: ldr d0, [x0, #8]
        0xFD000420u,  // 2: str d0, [x1, #8]
        enc_bl(16),   // 3: bl foo
        0xA8C17BFDu,  // 4: ldp x29, x30, [sp], #16
        enc_ret(),    // 5: ret
    };
    Built b_c3_neg3;
    build_unproto(b_c3_neg3, prog_c3_copy,
                  sizeof(prog_c3_copy) / sizeof(prog_c3_copy[0]), true);
    CHECK(b_c3_neg3.fn.ret_abi_ambiguous && !b_c3_neg3.fn.ret_is_fp);

    // [POS-C3] The same copy through d16, which is not an argument register:
    // the load never reaches V0-V7 at the call, so the plain forward keeps
    // the single-path GP resolution.
    const uint32_t prog_c3_copy_d16[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0xFD400410u,  // 1: ldr d16, [x0, #8]
        0xFD000430u,  // 2: str d16, [x1, #8]
        enc_bl(16),   // 3: bl foo
        0xA8C17BFDu,  // 4: ldp x29, x30, [sp], #16
        enc_ret(),    // 5: ret
    };
    Built b_c3_pos;
    build_unproto(b_c3_pos, prog_c3_copy_d16,
                  sizeof(prog_c3_copy_d16) / sizeof(prog_c3_copy_d16[0]), true);
    CHECK(!b_c3_pos.fn.ret_abi_ambiguous && !b_c3_pos.fn.ret_is_fp);

    // [POS-C3-KNOWN-ARGS] PR #10016 adversarial review round 1: the copy-only
    // exclusion itself. foo's argument prototype is known and takes only
    // x0/x1 (its return prototype is unknown), so the stored `ldr d0` is not
    // an argument and the plain forward keeps the single-path GP resolution.
    // [NEG-C3-KNOWN-FP-ARG] The same prototype with a D0 argument makes the
    // load a real FP argument, and the forwarded D0 stays ambiguous. Only the
    // argument mask differs between the two.
    for (const bool takes_d0 : {false, true}) {
      Built b_known;
      b_known.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      SsaBuildOptions opts{};
      opts.run_optimize = true;
      opts.preserve_unprototyped_call_args = true;
      static bool s_takes_d0 = false;
      s_takes_d0 = takes_d0;
      opts.call_arg_roots_v2 = [](void*, uint32_t, uint64_t,
                                  SsaBuildOptions::SsaCallArgRootInfo* out) -> bool {
        out->proto_known = true;
        out->ret_proto_known = false;
        out->reg_mask = 0x3ULL;  // x0, x1
        if (s_takes_d0) out->reg_mask |= 1ULL << SsaBuildOptions::kCallArgRootVecShift;
        return true;
      };
      const uint32_t prog_c3_phi[] = {
          0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
          0xB4000062u,  // cbz x2, join (keep input D0 on this arm)
          0xFD400400u,  // ldr d0, [x0, #8]
          0xFD000420u,  // str d0, [x1, #8]
          enc_bl(16),   // join: bl foo
          0xA8C17BFDu,  // ldp x29, x30, [sp], #16
          enc_ret(),
      };
      for (const bool joined : {false, true}) {
        b_known.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
        const uint32_t* words = joined ? prog_c3_phi : prog_c3_copy;
        const uint32_t count = joined
            ? sizeof(prog_c3_phi) / sizeof(prog_c3_phi[0])
            : sizeof(prog_c3_copy) / sizeof(prog_c3_copy[0]);
        CHECK(build_and_optimize_arm64_ssa(b_known.ssa_arena, words, count,
                                           kBase, &opts, &b_known.fn) == HEX_OK);
        if (takes_d0) {
          CHECK(b_known.fn.ret_abi_ambiguous && !b_known.fn.ret_is_fp);
        } else {
          CHECK(!b_known.fn.ret_abi_ambiguous && !b_known.fn.ret_is_fp);
        }
      }
    }

    // [NEG-C3-1] `ldr d0` used by both store and FP arithmetic -> genuine FP arg, fail closed.
    const uint32_t prog_c3_fp_used[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0xFD400400u,  // 1: ldr d0, [x0, #8]
        0xFD000420u,  // 2: str d0, [x1, #8]
        0x1E622802u,  // 3: fadd d2, d0, d2
        enc_bl(16),   // 4: bl foo
        0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
        enc_ret(),    // 6: ret
    };
    Built b_c3_neg1;
    build_unproto(b_c3_neg1, prog_c3_fp_used,
                  sizeof(prog_c3_fp_used) / sizeof(prog_c3_fp_used[0]), true);
    CHECK(b_c3_neg1.fn.ret_abi_ambiguous && !b_c3_neg1.fn.ret_is_fp);

    // [NEG-C3-2] Unstored `ldr d0, [x0, #8]` passed directly to opaque call -> fail closed.
    const uint32_t prog_c3_unstored[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0xFD400400u,  // 1: ldr d0, [x0, #8]
        enc_bl(16),   // 2: bl foo
        0xA8C17BFDu,  // 3: ldp x29, x30, [sp], #16
        enc_ret(),    // 4: ret
    };
    Built b_c3_neg2;
    build_unproto(b_c3_neg2, prog_c3_unstored,
                  sizeof(prog_c3_unstored) / sizeof(prog_c3_unstored[0]), true);
    CHECK(b_c3_neg2.fn.ret_abi_ambiguous && !b_c3_neg2.fn.ret_is_fp);
  }
}

// PR #10016 adversarial review round 1. A scalar S/D result of a NEON op is
// an explicit FP argument: `double g(float64x2_t v) { return
// ((double (*)(double))foo)(vgetq_lane_f64(v, 1)); }` compiles to `mov d0,
// v0.d[1]; bl foo` and was published as `int64_t g` returning foo's X0.
// Each shape below forwards foo's result directly and must stay ambiguous;
// the same lane extract into d16 (not an argument register) is the control.
static void test_scalar_neon_fp_arg_keeps_forward_ambiguous() {
  const uint32_t lane_ops[] = {
      0x5E180420u,  // mov d0, v1.d[1]
      0x5E080420u,  // dup d0, v1.d[0]
      0x5E0C0420u,  // mov s0, v1.s[1]
      0x5FC29820u,  // fmul d0, d1, v2.d[1]
      // Round 2: 64-bit NEON results in other arrangements, which the C
      // backend passes as a double argument.
      0x6EB03800u,  // uaddlv d0, v0.4s
      0x0E21D400u,  // fadd v0.2s, v0.2s, v1.2s
      0x4EB1B800u,  // addv s0, v0.4s
      0x6F00E400u,  // movi v0.2d, #0 (full-width SIMD argument)
      0x3DC00000u,  // ldr q0, [x0] (full-width SIMD argument)
  };
  for (const uint32_t op : lane_ops) {
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0x910003FDu,  // 1: mov x29, sp
        op,           // 2: scalar NEON result in d0/s0
        enc_bl(16),   // 3: bl foo (unprototyped)
        0xA8C17BFDu,  // 4: ldp x29, x30, [sp], #16
        enc_ret(),    // 5: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous && !b.fn.ret_is_fp);
  }
  {
    // Round 2: a computed NEON V0 does not hide an explicit double in V1
    // (`double foo(float64x2_t, double)` called as foo(vdupq_n_f64(0), a+b)).
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0x910003FDu,  // 1: mov x29, sp
        0x1E612801u,  // 2: fadd d1, d0, d1
        0x6F00E400u,  // 3: movi v0.2d, #0
        enc_bl(16),   // 4: bl foo (unprototyped)
        0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
        enc_ret(),    // 6: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous && !b.fn.ret_is_fp);
  }
  {
    // Round 3: V0 is an earlier callee's clobber (its double result passed
    // on), so it does not hide the explicit 1.0 in V1: `foo(bar(), 1.0)`.
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0x910003FDu,  // 1: mov x29, sp
        enc_bl(64),   // 2: bl bar (unprototyped)
        0x1E6E1001u,  // 3: fmov d1, #1.0
        enc_bl(64),   // 4: bl foo (unprototyped)
        0xA8C17BFDu,  // 5: ldp x29, x30, [sp], #16
        enc_ret(),    // 6: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(b.fn.ret_abi_ambiguous && !b.fn.ret_is_fp);
  }
  {
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // 0: stp x29, x30, [sp, #-16]!
        0x910003FDu,  // 1: mov x29, sp
        0x5E180430u,  // 2: mov d16, v1.d[1] (not an argument register)
        enc_bl(16),   // 3: bl foo (unprototyped)
        0xA8C17BFDu,  // 4: ldp x29, x30, [sp], #16
        enc_ret(),    // 5: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!b.fn.ret_abi_ambiguous && !b.fn.ret_is_fp);
  }
  {
    // Fixed GP-only metadata excludes a leftover Q0. An inferred mask is
    // not evidence of absence; a real vector argument remains ambiguous.
    const uint32_t prog[] = {0xA9BF7BFDu, 0x910003FDu, 0x3DC00000u,
                             enc_bl(16), 0xA8C17BFDu, enc_ret()};
    for (unsigned mode = 0u; mode < 3u; ++mode) {
      auto roots = [](void* user, uint32_t, uint64_t,
                      SsaBuildOptions::SsaCallArgRootInfo* info) -> bool {
        const unsigned m = *static_cast<unsigned*>(user);
        *info = SsaBuildOptions::SsaCallArgRootInfo{};
        info->proto_known = true;
        info->proto_inferred = m == 2u;
        info->reg_mask = m == 1u ? (1ULL << SsaBuildOptions::kCallArgRootVecShift) : 1ULL;
        return true;
      };
      hex::Arena arena;
      arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      SsaBuildOptions opts{};
      opts.run_optimize = true;
      opts.preserve_unprototyped_call_args = true;
      opts.call_arg_roots_v2 = roots;
      opts.call_arg_roots_user = &mode;
      SsaFunction fn{};
      CHECK(build_and_optimize_arm64_ssa(arena, prog, sizeof(prog)/sizeof(prog[0]),
                                       kBase, &opts, &fn) == HEX_OK);
      CHECK(fn.ret_abi_ambiguous == (mode != 0u));
    }
  }
  {
    // The identical full-width computation outside V0-V7 is not evidence
    // of an explicit call argument.
    const uint32_t prog[] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        0x910003FDu,  // mov x29, sp
        0x6F00E410u,  // movi v16.2d, #0
        enc_bl(16),   // bl foo (unprototyped)
        0xA8C17BFDu,  // ldp x29, x30, [sp], #16
        enc_ret(),
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true);
    CHECK(!b.fn.ret_abi_ambiguous && !b.fn.ret_is_fp);
  }
}

// PR #10016 adversarial review round 4. gcc -O2 for `struct P { double x, y; }
// f(const double *a, long n)` accumulating `p.x += a[i]; p.y += a[i] * a[i];`
// keeps p.y in d1 (`fmadd d1, d2, d2, d1`), whose only consumer is its own
// loop PHI. It is the HFA's second piece, returned in D1 and unused
// otherwise, so the return must stay ambiguous; `double f` dropped p.y. The
// control stores the accumulator each iteration (`str d1, [x2]`), a real
// sink, and keeps the scalar double return.
static void test_self_loop_fp_accumulator_is_hfa_piece() {
  const uint32_t prog_self_loop[] = {
      0x2F00E401u,  // 0: movi d1, #0
      0xF100003Fu,  // 1: cmp x1, #0
      0x5400012Du,  // 2: b.le -> 11
      0x1E604020u,  // 3: fmov d0, d1
      0x8B010C01u,  // 4: add x1, x0, x1, lsl #3
      0xFC408402u,  // 5: ldr d2, [x0], #8
      0x1F420441u,  // 6: fmadd d1, d2, d2, d1
      0x1E622800u,  // 7: fadd d0, d0, d2
      0xEB01001Fu,  // 8: cmp x0, x1
      0x54FFFF81u,  // 9: b.ne -> 5
      enc_ret(),    // 10: ret
      0x1E604020u,  // 11: fmov d0, d1
      enc_ret(),    // 12: ret
  };
  Built b_self;
  build_unproto(b_self, prog_self_loop, sizeof(prog_self_loop) / sizeof(prog_self_loop[0]), true);
  CHECK(b_self.fn.ret_abi_ambiguous && !b_self.fn.ret_is_fp);

  const uint32_t prog_stored[] = {
      0x2F00E401u,  // 0: movi d1, #0
      0xF100003Fu,  // 1: cmp x1, #0
      0x5400014Du,  // 2: b.le -> 12
      0x1E604020u,  // 3: fmov d0, d1
      0x8B010C01u,  // 4: add x1, x0, x1, lsl #3
      0xFC408402u,  // 5: ldr d2, [x0], #8
      0x1F420441u,  // 6: fmadd d1, d2, d2, d1
      0xFD000041u,  // 7: str d1, [x2]
      0x1E622800u,  // 8: fadd d0, d0, d2
      0xEB01001Fu,  // 9: cmp x0, x1
      0x54FFFF61u,  // 10: b.ne -> 5
      enc_ret(),    // 11: ret
      0x1E604020u,  // 12: fmov d0, d1
      enc_ret(),    // 13: ret
  };
  Built b_stored;
  build_unproto(b_stored, prog_stored, sizeof(prog_stored) / sizeof(prog_stored[0]), true);
  CHECK(!b_stored.fn.ret_abi_ambiguous && b_stored.fn.has_ret_val && b_stored.fn.ret_is_fp &&
        b_stored.fn.ret_width == 64u);
}

// PR #10016 adversarial review round 4. Under Swift a function can return
// X0 and D0 together, so another argument moved into X0 is a written GP
// result next to the local FP value and the return is ambiguous: Swift
// `(n, a + b) -> (Int, Double)` compiles to `fadd d0, d0, d1; mov x0, x1;
// ret` and was published as `double f` dropping n. Controls with the entry
// X0 untouched keep the scalar double return.
static void test_swift_moved_param_x0_is_written() {
  auto build_swift = [](Built& b, const uint32_t* words, uint32_t n) {
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    b.fn = SsaFunction{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.preserve_unprototyped_call_args = true;
    opts.darwin_abi = true;
    opts.is_swift_abi = true;
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words, n, kBase, &opts, &b.fn) == HEX_OK);
  };
  const uint32_t moved_x1[] = {0x1E612800u /* fadd d0, d0, d1 */, 0xAA0103E0u /* mov x0, x1 */,
                               enc_ret()};
  const uint32_t load_moved_x1[] = {0xFD400000u /* ldr d0, [x0] */, 0xAA0103E0u /* mov x0, x1 */,
                                    enc_ret()};
  const uint32_t moved_self[] = {0x1E612800u /* fadd d0, d0, d1 */, 0xAA1403E0u /* mov x0, x20 */,
                                 enc_ret()};
  for (const uint32_t* prog : {moved_x1, load_moved_x1, moved_self}) {
    Built b;
    build_swift(b, prog, 3u);
    CHECK(b.fn.ret_abi_ambiguous);
  }
  const uint32_t untouched[] = {0x1E612800u /* fadd d0, d0, d1 */, enc_ret()};
  const uint32_t load_untouched[] = {0xFD400000u /* ldr d0, [x0] */, enc_ret()};
  for (const uint32_t* prog : {untouched, load_untouched}) {
    Built b;
    build_swift(b, prog, 2u);
    CHECK(!b.fn.ret_abi_ambiguous && b.fn.has_ret_val && b.fn.ret_is_fp && b.fn.ret_width == 64u);
  }
}

static void test_self_recursive_stack_args_proof() {
  // Positive (AAPCS64 & DARWIN_ARM64): direct self-recursive function storing
  // an unreloaded local at [sp, #0] while never accessing [entry_sp + 0..).
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        0xB40000A0u,                        // 3: cbz x0, +20 (-> 8: epilogue)
        enc_str_x_sp(0u, 0u),               // 4: str x0, [sp, #0] (local, not reloaded)
        0xD1000400u,                        // 5: sub x0, x0, #1
        enc_bl(-6),                         // 6: bl self (word 6 - 6 = word 0 = kBase)
        0x91000400u,                        // 7: add x0, x0, #1
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 8: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 9: add sp, sp, #32
        enc_ret(),                          // 10: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
      hex::Arena out_arena, scratch_arena;
      static uint8_t s_out[2u * 1024u * 1024u];
      static uint8_t s_scr[4u * 1024u * 1024u];
      out_arena.init_fixed(s_out, sizeof(s_out));
      scratch_arena.init_fixed(s_scr, sizeof(s_scr));
      IrV2Inputs in{};
      in.words = prog;
      in.word_count = sizeof(prog) / sizeof(prog[0]);
      in.base_addr = kBase;
      in.name = "self_rec_no_stack_args";
      in.name_len = 22u;
      in.abi_variant = variant;
      IrV2Result res{};
      CHECK(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res) == HEX_OK);
    }
  }
  // Negative 1 (MUST FAIL CLOSED): self-recursive function reads [entry_sp, #0]
  // (at [sp, #32] after sub sp, #32) -> callee DOES read stack arguments!
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_ldr_x_sp(8u, 32u),              // 3: ldr x8, [sp, #32] (entry_sp + 0!)
        0xB40000A0u,                        // 4: cbz x0, +20 (-> 9)
        enc_str_x_sp(8u, 0u),               // 5: str x8, [sp, #0] (outgoing stack arg!)
        0xD1000400u,                        // 6: sub x0, x0, #1
        enc_bl(-7),                         // 7: bl self (word 7 - 7 = word 0 = kBase)
        0x8B080000u,                        // 8: add x0, x0, x8
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 9: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 10: add sp, sp, #32
        enc_ret(),                          // 11: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }
  // Negative 2 (MUST FAIL CLOSED): Darwin self-recursive variadic function
  // escapes entry_sp + 0 (`add x8, sp, #32; str x8, [sp, #8]` = va_start).
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_add_x_sp(8u, 32u),              // 3: add x8, sp, #32 (entry_sp + 0 = va_list!)
        enc_str_x_sp(8u, 8u),               // 4: str x8, [sp, #8]
        0xB40000A0u,                        // 5: cbz x0, +20 (-> 10)
        enc_str_x_sp(0u, 0u),               // 6: str x0, [sp, #0]
        0xD1000400u,                        // 7: sub x0, x0, #1
        enc_bl(-8),                         // 8: bl self (word 8 - 8 = word 0 = kBase)
        0x91000400u,                        // 9: add x0, x0, #1
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 10: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 11: add sp, sp, #32
        enc_ret(),                          // 12: ret
    };
    Built b;
    build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
  }
  // Negative 3 (PR #10016 review 20e0efb8 / Devin BUG_0003, MUST FAIL CLOSED):
  // `ld2 {v16.2d, v17.2d}, [x10]` with x10 = entry_sp - 16 accesses 32 bytes
  // [entry_sp - 16, entry_sp + 16), straddling entry_sp into caller stack args!
  // Single-register mem_bytes (16) would falsely see hi == 0 <= 0.
  {
    const uint32_t prog[] = {
        enc_sub_sp(32u),                    // 0: sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16),   // 1: stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),             // 2: add x29, sp, #16
        enc_add_x_sp(10u, 16u),             // 3: add x10, sp, #16 (entry_sp - 16!)
        0x4C408D50u,                        // 4: ld2 {v16.2d, v17.2d}, [x10] (reads [-16, +16)!)
        0x4E183E08u,                        // 5: umov x8, v16.d[1] (reads upper lane from entry_sp!)
        0xB40000A0u,                        // 6: cbz x0, +20 (-> 11)
        enc_str_x_sp(8u, 0u),               // 7: str x8, [sp, #0]
        0xD1000400u,                        // 8: sub x0, x0, #1
        enc_bl(-9),                         // 9: bl self
        0x8B080000u,                        // 10: add x0, x0, x8
        enc_ldp_x_off(29u, 30u, 31u, 16),   // 11: ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                    // 12: add sp, sp, #32
        enc_ret(),                          // 13: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }
  // Positive control for LD2 strictly within frame: `sub sp, #64; add x10, sp, #16`
  // -> x10 = entry_sp - 48, 32-byte span [-48, -16) <= 0.
  {
    const uint32_t prog[] = {
        enc_sub_sp(64u),                    // 0: sub sp, sp, #64
        enc_stp_x_off(29u, 30u, 31u, 48),   // 1: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),             // 2: add x29, sp, #48
        enc_add_x_sp(10u, 16u),             // 3: add x10, sp, #16 (entry_sp - 48)
        0x4C408D50u,                        // 4: ld2 {v16.2d, v17.2d}, [x10] ([-48, -16))
        0x4E183E08u,                        // 5: umov x8, v16.d[1]
        0xB40000A0u,                        // 6: cbz x0, +20 (-> 11)
        enc_str_x_sp(8u, 0u),               // 7: str x8, [sp, #0]
        0xD1000400u,                        // 8: sub x0, x0, #1
        enc_bl(-9),                         // 9: bl self
        0x8B080000u,                        // 10: add x0, x0, x8
        enc_ldp_x_off(29u, 30u, 31u, 48),   // 11: ldp x29, x30, [sp, #48]
        enc_add_sp(64u),                    // 12: add sp, sp, #64
        enc_ret(),                          // 13: ret
    };
    for (auto variant : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
      Built b;
      build_unproto(b, prog, sizeof(prog) / sizeof(prog[0]), true, variant);
      CHECK(b.table.count == 1u && !b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }
}

// #10016, corpus 1032. Preserve the stack guard store and comparison,
// including the failure edge, without passing the guard as a vararg.
static void test_checked_frame_guard() {
  for (unsigned control = 0; control < 6u; ++control) {
    uint32_t words[] = {
        0xd100c3ffu, 0xa9027bfdu, 0x910083fdu,                 // allocate 48, save fp/lr
        0x90000008u, 0xf9404108u, 0xf9400108u, 0xf9000fe8u,  // save **global at sp+24
        0xd503201fu, enc_bl(32),
        0xf9400fe8u, 0x90000009u, 0xf9404129u, 0xf9400129u,  // reload slot and global
        0xeb08013fu, 0x54000081u,                             // cmp x9,x8; b.ne fail
        0xa9427bfdu, 0x9100c3ffu, enc_ret(), enc_bl(64),
    };
    if (control == 1u) words[11] = 0xf9404529u; // a different global
    if (control == 2u) words[14] = 0x54000080u; // wrong edge
    if (control == 3u) words[7] = enc_str_x_sp(0u, 0u); // real outgoing argument
    if (control == 4u) words[7] = enc_str_x_sp(0u, 24u); // overwritten guard
    // Review 4923359858: Darwin va_arg of { unsigned long :64, n; }
    // reads SP+8 with no store at SP. The comparison alone is insufficient.
    if (control == 5u) {
      words[0] = 0xd10083ffu; words[1] = 0xa9017bfdu; words[2] = 0x910043fdu;
      words[6] = enc_str_x_sp(8u, 8u); words[9] = 0xf94007e8u;
      words[15] = 0xa9417bfdu; words[16] = 0x910083ffu;
    }
    Built b;
    build_unproto(b, words, 19u, true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown == (control != 0u));
    if (control && control != 5u) continue;
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown == (control == 5u));
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 6u, IR_MEM_CALLEE_SPILL) == 0u);
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 19u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    if (control == 5u) {
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_ERR_UNSUPPORTED);
      continue;
    }
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "sub_1000A0(") && std::strstr(r.text, "sub_100148("));
    CHECK(std::strstr(r.text, " != ") && !std::strstr(r.text, "unresolved stack"));
  }
}

// #10016 review 4923537849: five FP arguments leave only three
// registers for a four-double HFA. Its last field can share SP+24.
static void test_guard_hfa_window() {
  for (unsigned count : {4u, 5u}) {
    for (unsigned off : {24u, 56u, 72u}) {
      const unsigned frame = off + 8u;
      // Review 4924150584: a four-vector HVA can consume all 64 bytes.
      const uint32_t words[] = {
          enc_sub_sp(frame + 16u), enc_stp_x_off(29u, 30u, 31u, frame), enc_add_x_sp(29u, frame),
          0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, off),
          0x1e6e1000u, 0x1e6e1001u, 0x1e6e1002u, 0x1e6e1003u,
          count == 5u ? 0x1e6e1004u : 0xd503201fu, enc_bl(32),
          enc_ldr_x_sp(8u, off), 0x90000009u, 0xf9404129u, 0xf9400129u,
          0xeb08013fu, 0x54000081u, enc_ldp_x_off(29u, 30u, 31u, frame),
          enc_add_sp(frame + 16u), enc_ret(), enc_bl(64),
      };
      Built b;
      build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::DARWIN_ARM64);
      CHECK(b.table.count == 2u);
      // #10016: with four writes D4 is still forwarded from entry.
      CHECK(b.table.sites[0].unprototyped_stack_args_unknown == (off < 64u));
      CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
    }

    // A guard above the HVA does not make a reloaded field within it local.
    const uint32_t words[] = {
        enc_sub_sp(96u), enc_stp_x_off(29u, 30u, 31u, 80), enc_add_x_sp(29u, 80u),
        0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 72u),
        enc_str_x_sp(0u, 48u), enc_add_x_sp(0u, 8u),
        0x1e6e1000u, 0x1e6e1001u, 0x1e6e1002u, 0x1e6e1003u,
        count == 5u ? 0x1e6e1004u : 0xd503201fu, enc_bl(32),
        enc_ldr_x_sp(0u, 48u), enc_ldr_x_sp(8u, 72u),
        0x90000009u, 0xf9404129u, 0xf9400129u, 0xeb08013fu, 0x54000081u,
        enc_ldp_x_off(29u, 30u, 31u, 80), enc_add_sp(96u), enc_ret(), enc_bl(64),
    };
    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
  }
}

// #10016, corpus 1198. A call writes an indirect result via X8, then
// the caller reads a field of the local object. A standard GP argument
// copied from X8 can instead be an ordinary output pointer.
static void test_unprototyped_indirect_result() {
  for (unsigned c = 0; c < 8u; ++c) {
    uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, 0xd503201fu,
        enc_add_x_sp(c == 1u ? 0u : 8u, 0u), enc_bl(32),
        enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    if (c == 2u) words[6] = 0xd503201fu; // no read of the object
    // #10016, X0 and X8 may name the same result area.
    // Whether the callee writes through X0 or X8, preserve both.
    if (c == 3u || c == 4u) {
      words[3] = enc_add_x_sp(8u, 0u);
      words[4] = c == 3u ? enc_mov_x(0u, 8u) : enc_add_x_sp(0u, 8u);
    }
    // A shared buffer still needs X8 when explicitly prepared as a
    // result, either independently or via a copy from the argument.
    if (c >= 5u) {
      words[3] = enc_add_x_sp(0u, 0u);
      words[4] = c == 5u ? enc_add_x_sp(8u, 0u) : enc_mov_x(8u, 0u);
    }
    if (c == 7u) {
      words[3] = enc_add_x_sp(8u, 0u);
      words[4] = enc_add_x_sp(0u, 48u); // points into caller frame
    }
    const bool hidden = c == 0u || c >= 3u;
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = 10u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    CHECK((std::strstr(r.text, "unresolved X8 indirect result") != nullptr) == hidden);
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Recompile;
    if (c == 0u) {
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "__attribute__((swiftcall))"));
      CHECK(std::strstr(r.text, "__attribute__((swift_indirect_result))"));
      CHECK(std::strstr(r.text, "sub_100094(stack_frame, a1, a2, a3, a4, a5, a6, a7, a8, in_q0_q3, in_q4_q7)"));
      CHECK(!std::strstr(r.text, "unresolved X8"));
      // Passing the entry bank explicitly preserves D0 even when Clang
      // zero-initializes stack_frame with a vector store before BL.
      CHECK(std::strstr(r.text, "hex_ret_v128x4_t in_q0_q3, hex_ret_v128x4_t in_q4_q7)"));
    } else if (c == 4u) {
      // #10016. X0 aliases X8+8. Writing through X0+16 must
      // change the field read through SP+24, with no noalias call.
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "hex_call_x8_gp8((uint64_t)((uint64_t*)((uint64_t)(stack_frame + 48) - 40)), a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_100094, stack_frame, &in_q0_q3, &in_q4_q7});"));
      CHECK(std::strstr(r.text, "*(uint64_t*)((uint64_t)(stack_frame + 48) - 24)"));
      CHECK(!std::strstr(r.text, "unresolved X8"));
      CHECK(!std::strstr(r.text, "sub_100094(stack_frame"));
    } else if (c == 3u || c == 5u || c == 6u) {
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "hex_call_x8_gp8((uint64_t)(stack_frame), a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_100094, stack_frame, &in_q0_q3, &in_q4_q7});"));
      CHECK(std::strstr(r.text, "ldp x16, x8, [x20]"));
      CHECK(!std::strstr(r.text, "unresolved X8"));
    } else {
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == (hidden ? HEX_ERR_UNSUPPORTED : HEX_OK));
    }
  }
}

// #10016: X8 points eight bytes into a local array. Binding this
// address must preserve X0, and must not discard a second live GP result.
static void test_x8_local_result_binding() {
  for (unsigned c = 0u; c < 4u; ++c) {
    // At -O0 -ftrivial-auto-var-init=zero, the large frame introduces
    // memset(frame, 0, 1536). The callee can copy X2 to X8+16, so the
    // register must be an explicit operand even after MOV X0,X1.
    const uint32_t frame = c == 3u ? 1536u : 48u;
    const uint32_t words[] = {
        enc_sub_sp(frame), 0xa9027bfdu, 0x910083fdu,
        enc_mov_x(0u, 1u), enc_add_x_sp(8u, 8u),
        c == 2u ? 0xd63f0120u : enc_bl(32), // blr x9 or bl target
        enc_ldr_x_sp(c == 1u ? 1u : 0u, 24u),
        c == 1u ? 0x8b010000u : 0xd503201fu, // add x0,x0,x1
        0xa9427bfdu, enc_add_sp(frame), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (c == 0u || c == 3u) {
      CHECK(st == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "__attribute__((swiftcall)) void sub_100094("));
      CHECK(std::strstr(r.text, "void* __attribute__((swift_indirect_result)), uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, hex_ret_v128x4_t, hex_ret_v128x4_t)"));
      CHECK(std::strstr(r.text, "sub_100094(stack_frame + 8, a2, a2, a3, a4, a5, a6, a7, a8, in_q0_q3, in_q4_q7);"));
      CHECK((r.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    } else if (c == 1u) {
      // The callee writes through X8 and returns a separate X0 status.
      CHECK(st == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, " = hex_call_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call)"));
      CHECK(std::strstr(r.text, "sub_100094, stack_frame + 8, &in_q0_q3, &in_q4_q7}"));
      CHECK(std::strstr(r.text, "return v4 + v6;"));
      CHECK(!std::strstr(r.text, "unresolved X8"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok && r.failed_stage == IRV2_VALIDATE);
    }
  }
}

// #10016. The FP sum belongs to the first call. Its X0 is used
// by ADD before the two opaque result producers. Moving the sum to
// either producer, even beside a consumed GP load, is competing evidence.
static void test_join_local_fp_scratch() {
  constexpr uint32_t add_fp = 0x1e612800u; // fadd d0,d0,d1
  constexpr uint32_t nop = 0xd503201fu;
  for (unsigned arm = 0u; arm < 4u; ++arm) {
    const uint32_t words[] = {
        0xa9bf7bfdu, add_fp, enc_bl(48), 0x91000400u, // add x0,x0,#1
        arm == 1u ? add_fp : nop, enc_bl(16),
        arm == 2u ? 0xf9400680u : nop,               // ldr x0,[x20,#8]
        arm == 2u ? 0xb4000060u : 0xb4000073u,      // cbz x0/x19, epilogue
        arm == 3u ? add_fp : nop, enc_bl(32), 0xa8c17bfdu, enc_ret()};
    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true);
    CHECK(b.fn.ret_abi_ambiguous == (arm == 1u || arm == 3u));
    CHECK(!b.fn.ret_is_fp);
  }
}

// #10016, corpus 2072. The last BL is for its effects and leaves
// arbitrary bits in X0. The wrapper returns the value saved in D9.
static void test_fp_reload_across_opaque_call() {
  for (bool single : {false, true}) {
    uint32_t words[] = {
        0x6dbe23e9u, 0xa9017bfdu, 0x910043fdu, // save D9,D8 and frame record
        single ? 0xbd400009u : 0xfd400009u,    // ldr s9/d9,[x0]
        enc_bl(32), single ? 0x1e204120u : 0x1e604120u, // fmov s0/d0,s9/d9
        0xd503201fu, 0xa9417bfdu, 0x6cc223e9u, enc_ret()};
    for (unsigned variant = 0; variant < 3u; ++variant) {
      if (variant == 2u) words[6] = 0xd2800020u; // mov x0,#1
      hex::Arena out, scratch;
      out.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.abi_variant = variant == 1u ? Arm64AbiVariant::DARWIN_SWIFT_ARM64 : Arm64AbiVariant::AAPCS64;
      in.output_intent = IrV2OutputIntent::Recompile;
      IrV2Result r{};
      const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
      if (variant == 1u) {
        CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      } else if (variant == 2u) {
        CHECK(st == HEX_OK && r.validate.ok && std::strstr(r.text, "return 1;"));
      } else {
        CHECK(st == HEX_OK && r.validate.ok);
        CHECK(std::strstr(r.text, single ? "float v5;" : "double v5;"));
        const auto* load = std::strstr(r.text, "v5 = *a1;");
        const auto* call = load ? std::strstr(load, "sub_100090(") : nullptr;
        CHECK(call && std::strstr(call, "return v5;"));
      }
    }
  }
}

// #10016: LDRSB W1 of 0xff produces 0x00000000ffffffff. The
// X1 form produces 0xffffffffffffffff. Also retain a live X0 status.
static void test_x8_gp_register_bits() {
  for (unsigned k = 0; k < 5u; ++k) {
    const bool direct = k >= 3u;
    const bool writes_w = k == 0u || k == 3u;
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu,
        writes_w ? 0x39c00041u : 0x39800041u, enc_add_x_sp(8u, 0u),
        direct ? 0xd503201fu : enc_mov_x(0u, 8u), enc_bl(31), enc_ldr_x_sp(k == 2u ? 1u : 0u, 24u),
        k == 2u ? 0x8b010000u : 0xd503201fu, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    if (direct) {
      CHECK(std::strstr(r.text, "swift_indirect_result)), uint64_t, uint64_t, int8_t*"));
      CHECK(std::strstr(r.text, writes_w ?
          "sub_100094(stack_frame, a1, (uint64_t)(uint32_t)v4, a3," :
          "sub_100094(stack_frame, a1, (uint64_t)v4, a3,"));
      continue;
    }
    CHECK(std::strstr(r.text, "hex_call_x8_gp8((uint64_t)(stack_frame)"));
    CHECK((std::strstr(r.text, "(uint64_t)(uint32_t)v4") != nullptr) == (k == 0u));
    CHECK((std::strstr(r.text, " = hex_call_x8_gp8(") != nullptr) == (k == 2u));
    CHECK(std::strstr(r.text, ".cfi_offset x30, -24") && std::strstr(r.text, ".cfi_endproc"));
  }
}

// #10016: a scalar store must not consume the D0 argument of BL.
static void test_x8_active_fp_input() {
  const uint32_t words[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, 0xfd000040u, // str d0,[x2]
      enc_mov_x(0u, 1u), enc_add_x_sp(8u, 0u), enc_bl(31), enc_ldr_x_sp(0u, 24u),
      0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result r{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "in_q0_q3.v0"));
  CHECK(std::strstr(r.text, "*a3 = fa1;"));
  CHECK(std::strstr(r.text, "sub_100094(stack_frame, a2, a2, a3, a4, a5, a6, a7, a8, in_q0_q3, in_q4_q7);"));
}

template <size_t N>
static HexStatus recompile_x8_calls(const uint32_t (&words)[N], IrV2Result& r,
                                    const TilSymbolTable* til = nullptr, uint64_t base = kBase,
                                    const char* name = nullptr,
                                    const hex::decompiler::UserDecompileContext* user = nullptr) {
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = base;
  in.name = name;
  in.name_len = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
  in.user_ctx = user;
  in.til_syms = til;
  in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
  in.output_intent = IrV2OutputIntent::Recompile;
  return decompile_arm64_ir_v2(out, scratch, in, &r);
}

// #10016 / 4867976228, corpus 495 and 700. A callee can read the
// same word via its stack arguments and a GP pointer. Saved X29/X30
// above that word remain observable via positive displacements.
static void test_frame_gp_alias() {
  for (uint32_t mode = 0u; mode < 7u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_add_x_sp(0u, 8u), 0xd503201fu, enc_bl(64),
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    if (mode == 1u) words[5] = enc_add_x_sp(1u, 0u);
    if (mode == 2u) words[5] = enc_str_x_sp(0u, 0u);  // embedded pointer
    if (mode == 3u) words[4] = enc_add_x_sp(0u, 16u); // frame record
    if (mode == 4u) words[5] = enc_bl(32);            // may retain the pointer
    if (mode == 5u) words[5] = enc_add_x_sp(8u, 0u);  // independent result
    if (mode == 6u) words[4] = enc_add_x_sp(7u, 8u);  // no trailing inputs
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u && mode < 6u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_"));
    CHECK(std::strstr(r.text, "hex_frame_out->hi.v3 = in_q4_q7.v3"));
    // #10016 / 4938781440. The actual frame is the private
    // parameter. No masked rebasing may survive in the helper.
    CHECK(std::strstr(r.text, "unsigned char *stack_frame, hex_frame_call *hex_frame_out"));
    CHECK(std::strstr(r.text, "mov x9, sp\\nsub sp, sp, #256"));
    CHECK(std::strstr(r.text, "stp x9, x10, [sp, #32]"));
    CHECK(std::strstr(r.text, "add sp, sp, #256\\nblr x16"));
    CHECK(!std::strstr(r.text, "sub x0, x0, x12") && !std::strstr(r.text, "add x0, sp, x0"));
    CHECK(std::strstr(r.text, "str x29, [sp, #16]"));
    CHECK(std::strstr(r.text, "str x30, [sp, #24]"));
  }
  // The entry shim supports a direct return or a single reload.
  // A comparison using the post-BL pointer requires more lowering.
  const uint32_t compare[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_str_x_sp(1u, 8u), enc_add_x_sp(0u, 8u), enc_bl(64),
      enc_add_x_sp(1u, 8u), 0xeb01001fu, 0x9a9f17e0u,
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  IrV2Result result{};
  CHECK(recompile_x8_calls(compare, result) == HEX_ERR_UNSUPPORTED && !result.validate.ok);
}

// #10016 / 4932422445, corpus 739 and 478. A complete X20/X19
// save pair can also be read as stacked arguments. Neither value
// comes from the caller's argument stack. The second BL observes
// writes by the first, even if this function never reads the slot.
static void test_private_gp_save_area() {
  for (unsigned mode = 0; mode < 5u; ++mode) {
    uint32_t words[] = {
        0xa9be4ff4u,  // stp x20,x19,[sp,#-32]!
        enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        0xf9400294u, 0xd503201fu, enc_bl(32), enc_bl(48),
        enc_ldp_x_off(29u, 30u, 31u, 16u), 0xa8c24ff4u, enc_ret()};
    if (mode == 1u) words[0] = 0xf81e0ff4u;           // only X20
    if (mode == 2u) words[4] = enc_str_x_sp(0u, 0u);  // overlapping argument
    if (mode == 3u) words[4] = enc_add_x_sp(0u, 8u);  // exposed alias
    if (mode == 4u) words[6] = enc_bl(-6);            // recursive call
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    // #10016 / 4932422433. A recursive edge cannot supply the entry
    // shim's private parameters. Reject the binding before C printing.
    if (mode == 4u) CHECK(r.validate.unknown_arg_count > 0u);
    if (mode) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "in_q4_q7);"));
    CHECK(std::strstr(r.text, "str x19, [sp, #16]") && std::strstr(r.text, "str x20, [sp, #24]"));
    CHECK(std::strstr(r.text, "hex_entry_x20, uint64_t in_x19, uint64_t in_x20)"));
    CHECK(std::strstr(r.text, "*(uint64_t*)stack_frame = in_x20;"));
    CHECK(std::strstr(r.text, "- 24) = in_x19;"));
    const auto* first = std::strstr(r.text, "stack_frame, 16}");
    CHECK(first && std::strstr(first + 1, "stack_frame, 16}"));
  }
}

// #10016, corpus 767 and 963. STR X20,[SP,#-32]! saves one
// full argument word and leaves the second word as padding. Keep the
// actual entry register even if it is later used to load the BLR target.
static void test_single_gp_window() {
  for (unsigned mode = 0; mode < 10u; ++mode) {
    uint32_t words[] = {
        0xf81e0ff4u, enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        0xf9400294u, 0xd503201fu, 0xd503201fu, enc_bl(32),
        enc_ldp_x_off(29u, 30u, 31u, 16u), 0xf84207f4u, enc_ret()};
    if (mode == 1u) {
      words[4] = 0xf9400288u;  // LDR X8,[X20]
      words[5] = 0xf9403908u;  // LDR X8,[X8,#112]
      words[6] = enc_blr(8u);
    }
    if (mode == 2u) words[3] = 0xb9400294u;            // LDR W20 is not a pointer load
    if (mode == 3u) words[8] = 0xa8c24ff4u;            // LDP X20,X19 reads padding
    if (mode == 4u) words[8] = 0xf84207f3u;            // restored into X19
    if (mode == 5u) words[4] = enc_str_x_sp(0u, 8u);  // padding is an argument
    if (mode == 6u) words[4] = enc_add_x_sp(0u, 0u);  // exposed slot
    if (mode == 7u) words[4] = enc_str_x_sp(0u, 0u);  // overlapping store
    if (mode == 8u) words[4] = enc_bl(48);             // a second call
    if (mode == 9u) words[4] = enc_mov_x(20u, 2u);   // changed receiver
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "str x20, [sp, #16]"));
    CHECK(std::strstr(r.text, "*(uint64_t*)stack_frame = (uint64_t)in_x20;"));
    const auto* load = std::strstr(r.text, "*in_x20;");
    CHECK(load && !std::strstr(load + 1, "*in_x20;"));
    CHECK(std::strstr(load, "stack_frame, 16}, (uint64_t)(v4))"));
    CHECK(!std::strstr(r.text, "unresolved stack arguments"));
  }
}

// #10016, corpus 1071, 3444 and 3849. The entry X20/X19 pair
// belongs just below the frame record. Both calls can also observe
// the separate words at SP+0 and SP+8, including writes by the first BL.
static void test_gp_save_suffix() {
  for (unsigned mode = 0; mode < 8u; ++mode) {
    const uint32_t size = mode == 1u ? 144u : 48u;
    uint32_t words[] = {
        enc_sub_sp(size), enc_stp_x_off(20u, 19u, 31u, size - 32u),
        enc_stp_x_off(29u, 30u, 31u, size - 16u), enc_add_x_sp(29u, size - 16u),
        enc_stp_x_off(0u, 1u, 31u, 0), 0xd503201fu, enc_bl(32), enc_bl(48),
        enc_ldr_x_sp(0u, 8u), enc_ldp_x_off(29u, 30u, 31u, size - 16u),
        enc_ldp_x_off(20u, 19u, 31u, size - 32u), enc_add_sp(size), enc_ret()};
    if (mode == 2u) words[5] = enc_str_x_sp(0u, 16u);  // overlap
    if (mode == 3u) words[5] = 0xf800c3e0u;            // STUR X0,[SP,#12] straddles SP+16
    if (mode == 4u) words[5] = enc_add_x_sp(0u, 8u);   // exposed frame
    if (mode == 5u) words[1] = enc_str_x_sp(20u, 16u); // incomplete pair
    if (mode == 6u) words[5] = enc_str_x_sp(20u, 16u); // duplicate save
    if (mode == 7u) words[5] = enc_str_x_sp(2u, 8u);   // ends exactly at SP+16
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u && mode <= 6u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "str x19, [sp, #16]") && std::strstr(r.text, "str x20, [sp, #24]"));
    CHECK(std::strstr(r.text, "- 32) = in_x20;") && std::strstr(r.text, "- 24) = in_x19;"));
    CHECK(std::strstr(r.text, "*(uint64_t*)stack_frame = a1;"));
    if (mode == 7u) CHECK(std::strstr(r.text, "- 40) = a3;"));
    const auto* window = mode == 1u ? "stack_frame, 128}" : "stack_frame, 32}";
    const auto* first = std::strstr(r.text, window);
    CHECK(first && std::strstr(first + 1, window));
  }
}

// #10016 / 4929568017. A 64 KiB reservation below the frame
// record is not 64 KiB of stacked arguments. A later load from SP+40
// still requires copy-back even if the only explicit store is at SP+8.
static void test_sparse_stack_window() {
  // #10016 / 4933060031. Skipping the only BL is safe. A back edge
  // to that same BL could consume writes outside the 16-byte prefix.
  for (bool repeat : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(16u), enc_stp_x_off(29u, 30u, 31u, 0u), enc_add_x_sp(29u, 0u),
        enc_sub_sp(16u) | (1u << 22u), enc_str_x_sp(1u, 8u), enc_mov_x(0u, 2u),
        enc_cbz(0u, 3), enc_bl(32), repeat ? enc_cbz(0u, -1) : 0xd503201fu,
        enc_ldr_x_sp(0u, 8u), enc_add_sp(16u) | (1u << 22u),
        enc_ldp_x_off(29u, 30u, 31u, 0u), enc_add_sp(16u), enc_ret()};
    IrV2Result r{};
    const auto st = recompile_x8_calls(words, r);
    if (repeat) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    } else {
      CHECK(st == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "uint8_t stack_frame[16];"));
      CHECK(std::strstr(r.text, "stack_frame, 16, 65520}"));
    }
  }
  for (unsigned offset : {8u, 40u, 4096u}) {
    const uint32_t words[] = {
        enc_sub_sp(16u), enc_stp_x_off(29u, 30u, 31u, 0u), enc_add_x_sp(29u, 0u),
        enc_sub_sp(16u) | (1u << 22u), enc_str_x_sp(1u, 8u), enc_mov_x(0u, 2u),
        enc_bl(32), enc_ldr_x_sp(0u, offset), enc_add_sp(16u) | (1u << 22u),
        enc_ldp_x_off(29u, 30u, 31u, 0u), enc_add_sp(16u), enc_ret()};
    IrV2Result r{};
    if (offset == 4096u) {
      // A copy crossing the limit cannot be truncated to fit the mirror.
      CHECK(recompile_x8_calls(words, r) == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      hex::Arena out, scratch;
      out.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
      in.output_intent = IrV2OutputIntent::Display;
      IrV2Result display{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK && display.validate.ok);
      CHECK(std::strstr(display.text, "sub_100098(") && std::strstr(display.text, "return "));
      continue;
    }
    CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok);
    // #10016 / 4931960300, 4932158615, 4932158867. A nonlocal
    // exit skips cleanup. Keep only the mirrored bytes in automatic
    // storage and leave the actual body visible to the C metrics.
    CHECK(!std::strstr(r.text, "uint8_t stack_frame[65552];"));
    CHECK(std::strstr(r.text, offset == 8u ? "uint8_t stack_frame[16];" : "uint8_t stack_frame[48];"));
    CHECK(!std::strstr(r.text, "stack_frame + 65552"));
    CHECK(!std::strstr(r.text, "__builtin_calloc") && !std::strstr(r.text, "cleanup("));
    CHECK(std::strstr(r.text, offset == 8u ? "stack_frame, 16," : "stack_frame, 48,"));
    CHECK(!std::strstr(r.text, "stack_frame, 65536}"));
    // #10016. The callee may still write SP+16 in the first case.
    CHECK(std::strstr(r.text, offset == 8u ? "stack_frame, 16, 65520}" : "stack_frame, 48, 65488}"));
    CHECK(std::strstr(r.text, "ldr x14, [x20, #56]"));
    CHECK(std::strstr(r.text, "stp xzr, xzr, [sp, #-16]!"));
    CHECK(std::strstr(r.text, "mov sp, x29"));
  }
}

// #10016 / 4929567996, 4929568008. A BL with a padded argument
// at SP+8 can still read [X20+8] and store the result through X8.
static void test_stack_entry_context() {
  uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_str_x_sp(1u, 8u), enc_mov_x(0u, 2u), enc_bl(32), enc_ldr_x_sp(0u, 8u),
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64,
                   Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = abi;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "stp x8, x20, [sp, #-32]!"));
    CHECK(std::strstr(r.text, "void *hex_entry_x8, uint64_t hex_entry_x20)"));
    CHECK(std::strstr(r.text, "sub_100094, hex_entry_x8, &in_q0_q3, &in_q4_q7, 0, stack_frame, 16}, hex_entry_x20)"));
    const auto* self = std::strstr(r.text, "ldr x20, [x29, #32]");
    const auto* call = self ? std::strstr(self, "blr x16") : nullptr;
    CHECK(call && std::strstr(call, "ldr x20, [x29, #16]"));
    CHECK(!std::strstr(r.text, "sub_100094, 0,"));
    if (abi == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
      // A new self value is not the entry context.
      words[4] = enc_mov_x(20u, 2u);
      out.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      IrV2Result changed{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &changed) == HEX_ERR_UNSUPPORTED && !changed.validate.ok);
    }
  }
}

// PR #10016, corpus 1383, review 4929569951. The same callee may
// read and change SP+0 twice. Test the updated GP bank and stack at
// the second site, including the X8 value reloaded from that area.
static void test_reused_stack_arguments() {
  uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_str_x_sp(0u, 8u), enc_ldr_x_sp(0u, 8u), enc_str_x_sp(0u, 0u),
      enc_bl(11), enc_ldr_x_sp(8u, 0u), 0x91006100u, enc_bl(8),
      enc_ldr_x_sp(0u, 0u), enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = abi;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    const auto* first = std::strstr(r.text, "hex_stack_call){(void (*)(void))sub_100044,");
    CHECK(first && std::strstr(first, "hex_gp, stack_frame, 16}"));
    const auto* next = std::strstr(first, "hex_call_stack_gp8(v8 + 24, hex_gp[1],");
    CHECK(next && std::strstr(next, "sub_100044, (void*)v8, &in_q0_q3, &in_q4_q7, hex_gp, stack_frame, 16}"));
    CHECK(std::strstr(next, "return v11;") && !std::strstr(first, "sub_100044("));
  }
  // #10016. A distinct target can consume the same updated SP+0.
  words[9] = enc_bl(9);
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result reused{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &reused) == HEX_OK && reused.validate.ok);
  CHECK(std::strstr(reused.text, "sub_100048, (void*)v8, &in_q0_q3, &in_q4_q7, hex_gp, stack_frame, 16}"));
  words[9] = enc_bl(8);
  // The second BL now also receives a pointer into the stack window.
  // A register-only fallback or an unrebased copy loses the alias.
  words[8] = enc_add_x_sp(0u, 8u);
  IrV2Result darwin{};
  CHECK(recompile_x8_calls(words, darwin) == HEX_ERR_UNSUPPORTED && !darwin.validate.ok);
}

// #10016 / 4929887193. Only the second BL has a stacked argument,
// yet both target the same address and supply an explicit X8.
static void test_mixed_x8_stack_target() {
  uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_mov_x(8u, 1u), enc_mov_x(0u, 2u), enc_bl(32), enc_str_x_sp(0u, 8u),
      enc_ldr_x_sp(8u, 8u), enc_ldr_x_sp(0u, 8u), enc_bl(28), enc_ldr_x_sp(0u, 8u),
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok);
  const auto* first = std::strstr(r.text, "hex_vector_call){(void (*)(void))sub_100094, (void*)a2,");
  const auto* second = first ? std::strstr(first, "hex_stack_call){(void (*)(void))sub_100094, (void*)v7,") : nullptr;
  CHECK(second && std::strstr(second, "hex_gp, stack_frame, 16}"));
  CHECK(std::strstr(second, "return v12;"));
  const auto* symbol = std::strstr(r.text, "sub_100094(");
  CHECK(symbol && !std::strstr(symbol + 1, "sub_100094("));
  // #10016. The ordinary predecessor can forward the entry result pointer.
  words[3] = 0xd503201fu;
  IrV2Result entry{};
  CHECK(recompile_x8_calls(words, entry) == HEX_OK && entry.validate.ok);
  CHECK(std::strstr(entry.text, "hex_vector_call){(void (*)(void))sub_100094, hex_entry_x8,"));
  CHECK(std::strstr(entry.text, "hex_stack_call){(void (*)(void))sub_100094, (void*)v7,"));
}

// #10016, corpus 2291 and 4199. The first BL takes an X8 buffer and
// returns an X0 status. The next BL to the same symbol uses an ordinary
// GP call. Only the latter determines the C declaration of the target.
static void test_x8_bridge_and_direct_call() {
  for (bool both : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_mov_x(0u, 1u),
        enc_add_x_sp(8u, 8u), enc_bl(32), enc_ldr_x_sp(1u, 24u), 0x8b010000u,
        both ? enc_add_x_sp(8u, 8u) : 0xd503201fu, enc_bl(28), enc_ldr_x_sp(1u, 24u),
        0x8b010000u, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok && r.text);
    const auto* bridge = std::strstr(r.text, "hex_vector_call){(void (*)(void))sub_100094, stack_frame + 8,");
    CHECK(bridge);
    if (both) {
      CHECK(std::strstr(r.text, "swift_indirect_result"));
      CHECK(std::strstr(bridge + 1, "hex_vector_call){(void (*)(void))sub_100094, stack_frame + 8,"));
    } else {
      CHECK(std::strstr(r.text, "extern uint64_t sub_100094();"));
      CHECK(!std::strstr(r.text, "swift_indirect_result"));
      CHECK(std::strstr(bridge, " = sub_100094(v4 + v6, v6);"));
      CHECK(std::strstr(bridge, "return v8 + v10;"));
    }
  }
}

// #10016 / 4929569951. The two paths are disjoint. No stack store
// reaches the second BL, which still uses the direct C declaration.
static void test_stack_bridge_and_direct_call() {
  const uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      0xb40000a0u, enc_str_x_sp(0u, 8u), enc_str_x_sp(0u, 0u), enc_bl(11), 0x14000003u,
      0x91006020u, enc_bl(8), 0xd2800020u, enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result r{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "extern uint64_t sub_100044();"));
  const auto* transfer = std::strstr(r.text, "hex_stack_call){(void (*)(void))sub_100044,");
  CHECK(transfer && std::strstr(transfer, "stack_frame, 16}"));
  CHECK(std::strstr(r.text, "sub_100044(a2 + 24);"));
}

// #10016, corpus 1913. When CBZ skips the first call the second
// consumes entry X1..X7 and Q0..Q7. Otherwise it consumes the first
// call's outputs, including its write to SP+8. A new MOV to X1 must
// be materialized as a separate PHI, never treated as an entry lane.
static void test_stack_entry_join() {
  for (const uint32_t middle : {0xd503201fu, 0xd2800061u, enc_mov_x(1u, 2u), 0x1e2703e0u}) {
    const uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_cbz(0u, 3), enc_bl(32), middle,
        enc_ldr_x_sp(0u, 8u), 0xd2800188u, enc_bl(64), enc_bl(68), enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (middle == enc_mov_x(1u, 2u) || middle == 0x1e2703e0u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* seed = std::strstr(r.text, "hex_gp[7] = (uint64_t)a8;");
    CHECK(seed);
    const auto* first = std::strstr(seed, "sub_100094, hex_entry_x8,");
    CHECK(first);
    const auto* next = std::strstr(first, "hex_capture_stack_gp8(");
    CHECK(next && std::strstr(next, "sub_100124, (void*)12,"));
    CHECK(std::strstr(next, "sub_100138, (void*)hex_gp[8],"));
    CHECK(!std::strstr(first, "hex_gp[7] = "));
    if (middle == 0xd2800061u) {
      CHECK(std::strstr(r.text, "v1 = a2;") && std::strstr(first, "v1 = 3;"));
      CHECK(std::strstr(next, ", v1, hex_gp[2],"));
    } else {
      CHECK(std::strstr(r.text, "hex_gp[1] = (uint64_t)a2;"));
      CHECK(std::strstr(next, ", hex_gp[1], hex_gp[2],"));
    }
  }
}

// PR #10016, corpus 1552. The first BL can overwrite SP+8, X1 and
// Q0. Feed all three to the second BL even when it has the same target.
static void test_opaque_stack_chain() {
  for (unsigned mode : {0u, 1u, 2u, 3u}) {
    const uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_mov_x(0u, 2u), mode == 1u ? 0xd63f0120u : enc_bl(32),
        enc_ldr_x_sp(0u, 8u), mode == 3u ? enc_blr(19u) : enc_bl(mode == 2u ? 30 : 48), enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 1u) {  // An indirect producer has no captured register bank.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const auto* first = std::strstr(r.text, "sub_100094, hex_entry_x8, &in_q0_q3, &in_q4_q7, hex_gp, stack_frame, 16}, hex_entry_x20)");
    CHECK(first && std::strstr(first, "hex_capture_stack_gp8(v7, hex_gp[1], hex_gp[2], hex_gp[3], hex_gp[4], hex_gp[5], hex_gp[6], hex_gp[7],"));
    const auto* second = std::strstr(first, "hex_capture_stack_gp8(");
    CHECK(second && std::strstr(second, mode == 3u ? "(void (*)(void))in_x19," : mode == 2u ? "sub_100094," : "sub_1000DC,"));
    // #10016 / 4937271996. Both direct and indirect consumers
    // must see the X8 written by the first, direct BL.
    CHECK(std::strstr(r.text, "uint64_t hex_gp[9];"));
    CHECK(std::strstr(r.text, "str x8, [x11, #64]"));
    CHECK(std::strstr(second, "(void*)hex_gp[8], &in_q0_q3, &in_q4_q7, hex_gp, stack_frame, 16}"));
    CHECK(!std::strstr(r.text, "unresolved stack") && std::strstr(second, "return v10;"));
  }
  // #10016 / 4932422445. BLR X9 selects one of two saved target
  // addresses. A mixed PHI with the loaded argument is not such a proof.
  for (bool mixed : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_mov_x(0u, 2u), enc_bl(32), enc_ldr_x_sp(0u, 8u),
        enc_mov_x(9u, 19u), enc_cbz(0u, 2), enc_mov_x(9u, mixed ? 0u : 21u),
        enc_blr(9u), enc_ldr_x_sp(0u, 8u), enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result result{};
    const auto st = recompile_x8_calls(words, result);
    if (mixed) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !result.validate.ok);
    } else {
      CHECK(st == HEX_OK && result.validate.ok);
      CHECK(std::strstr(result.text, "str x19, [sp, #16]") && std::strstr(result.text, "str x21, [sp, #24]"));
      CHECK(std::strstr(result.text, " = in_x19;") && std::strstr(result.text, " = in_x21;"));
      CHECK(std::strstr(result.text, "(void (*)(void))v"));
    }
  }
  // #10016 / 4931948641. Only SP+8 is touched here, but the first
  // callee can write SP+16 and the second callee can consume it.
  const uint32_t chain[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_str_x_sp(1u, 8u), enc_mov_x(0u, 2u), enc_bl(32),
      enc_ldr_x_sp(0u, 8u), enc_blr(19u), enc_ldr_x_sp(0u, 8u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(chain, r) == HEX_OK && r.validate.ok);
  const auto* first = std::strstr(r.text, "hex_gp, stack_frame, 48}");
  CHECK(first && std::strstr(first + 1, "hex_gp, stack_frame, 48}"));
  CHECK(!std::strstr(r.text, "__builtin_calloc"));
}

// PR #10016 / 4930033542, corpus 1198. BLR through the first
// object's method must see the guarded window and the real X8,
// whether X8 holds the callee itself or a separate argument.
static void test_indirect_stack_window() {
  for (bool via_x8 : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 24u),
        via_x8 ? 0xf9400c08u : 0xf9400c09u, via_x8 ? 0xd63f0100u : 0xd63f0120u,
        enc_ldr_x_sp(8u, 24u), 0x90000009u, 0xf9404129u, 0xf9400129u,
        0xeb08013fu, 0x54000081u, enc_ldp_x_off(29u, 30u, 31u, 32u),
        enc_add_sp(48u), enc_ret(), enc_bl(64)};
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "hex_call_stack_gp8("));
    CHECK(std::strstr(r.text, via_x8 ? "&(hex_stack_call){(void (*)(void))v10, v10,"
                                     : "&(hex_stack_call){(void (*)(void))v10, (void*)v7,"));
    CHECK(std::strstr(r.text, "stack_frame, 32}, hex_entry_x20)"));
    CHECK(std::strstr(r.text, " != ") && std::strstr(r.text, "__builtin_unreachable()"));
    // #10016. A BLR has no immediate target, including at base zero.
    IrV2Result zero{};
    CHECK(recompile_x8_calls(words, zero, nullptr, 0u) == HEX_OK && zero.validate.ok);
    CHECK(std::strstr(zero.text, "hex_stack_call){(void (*)(void))v10,"));
    CHECK(std::strstr(zero.text, "stack_frame, 32}, hex_entry_x20)"));
  }
  // As in 1198, a later X8 address does not reach the first BLR.
  // Publish only the original entry signature and forward X19/X20
  // into the copied save area. An earlier alias still rules it out.
  for (bool alias : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 24u),
        0xf9400c08u, alias ? enc_add_x_sp(0u, 8u) : 0xd503201fu, 0xd63f0100u,
        enc_add_x_sp(8u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 8u),
        enc_ldr_x_sp(8u, 24u), 0x90000009u, 0xf9404129u, 0xf9400129u,
        0xeb08013fu, 0x540000a1u, enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u), enc_add_sp(64u), enc_ret(), enc_bl(64)};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (alias) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "in_q4_q7);"));
    CHECK(std::strstr(r.text, "str x19, [sp, #16]") && std::strstr(r.text, "str x20, [sp, #24]"));
    CHECK(std::strstr(r.text, "hex_entry_x20, uint64_t in_x19, uint64_t in_x20)"));
    CHECK(std::strstr(r.text, "stack_frame, 48}, hex_entry_x20)"));
    CHECK(std::strstr(r.text, "sub_1000B0(stack_frame + 8"));
  }
}

// #10016 / 4930033542. Only the guard at SP+24 needs mirroring.
// X20 restored through either PHI arm is still the original self.
// An overwritten or escaping self cannot use the entry snapshot.
static void test_swift_guard_context() {
  for (unsigned mode : {0u, 1u, 2u, 3u}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 24u),
        enc_mov_x(9u, 20u), mode < 2u ? 0xb4000040u : 0xd503201fu,
        mode == 3u ? enc_add_x_sp(20u, 8u) : enc_mov_x(20u, mode == 0u ? 9u : 7u),
        enc_bl(32), enc_ldr_x_sp(8u, 24u), 0x90000009u, 0xf9404129u, 0xf9400129u,
        0xeb08013fu, 0x54000081u, enc_ldp_x_off(29u, 30u, 31u, 32u),
        enc_add_sp(48u), enc_ret(), enc_bl(64)};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "stack_frame, 32}, hex_entry_x20)"));
      CHECK(std::strstr(r.text, " != ") && std::strstr(r.text, "__builtin_unreachable()"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok && r.validate.unknown_arg_count > 0u);
      out.reset();
      scratch.reset();
      in.output_intent = IrV2OutputIntent::Display;
      IrV2Result display{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK && display.validate.ok);
      CHECK(std::strstr(display.text, "unresolved stack arguments"));
    }
  }
}

// PR #10016 / 4924167773 and 4924831895. An untouched V0..V4
// prefix can push a four-member aggregate onto the stack even when
// all the materialized arguments are in GP registers.
static void test_forwarded_guard_window() {
  for (unsigned off : {24u, 56u, 72u}) {
    for (bool gp_full : {false, true}) {
      const unsigned frame = off + 8u;
      uint32_t words[] = {
          enc_sub_sp(frame + 16u), enc_stp_x_off(29u, 30u, 31u, frame), enc_add_x_sp(29u, frame),
          0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, off),
          0xd503201fu, 0xd503201fu, 0xd503201fu, 0xd503201fu, 0xd503201fu, 0xd503201fu, 0xd503201fu,
          enc_bl(32), enc_ldr_x_sp(8u, off), 0x90000009u, 0xf9404129u, 0xf9400129u,
          0xeb08013fu, 0x54000081u, enc_ldp_x_off(29u, 30u, 31u, frame),
          enc_add_sp(frame + 16u), enc_ret(), enc_bl(64)};
      if (gp_full) {
        for (unsigned i = 0u; i < 7u; ++i) words[7u + i] = enc_mov_x(i, 7u);
      }
      IrV2Result r{};
      CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, " != ") && std::strstr(r.text, "__builtin_unreachable()"));
      CHECK((std::strstr(r.text, "hex_call_stack_gp8(") != nullptr) == (off < 64u));
      if (off < 64u) {
        CHECK(std::strstr(r.text, off == 24u ? "stack_frame, 32}" : "stack_frame, 64}"));
        CHECK(std::strstr(r.text, "&in_q0_q3, &in_q4_q7,"));
        CHECK(std::strstr(r.text, "str q16, [x12], #16"));
      }
      // #10016. A prepared D0 and incoming D1..D4 occupy five slots.
      // Even the upper half of the last Q lane can be read independently.
      if (!gp_full && off < 64u) {
        for (bool mixed : {true, false}) {
          words[7] = mixed ? 0x1e6e1000u : 0xd503201fu;
          if (!mixed) {
            words[0] = enc_sub_sp(frame + 32u);
            words[22] = enc_add_sp(frame + 32u);
          }
          IrV2Result strict{};
          CHECK(recompile_x8_calls(words, strict) == HEX_ERR_UNSUPPORTED && !strict.validate.ok);
          hex::Arena out, scratch;
          out.init_fixed(g_site_buf, sizeof(g_site_buf));
          scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
          IrV2Inputs in{};
          in.words = words;
          in.word_count = sizeof(words) / sizeof(words[0]);
          in.base_addr = kBase;
          in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
          in.output_intent = IrV2OutputIntent::Display;
          IrV2Result display{};
          CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK && display.validate.ok);
          CHECK(std::strstr(display.text, "unresolved stack arguments") && std::strstr(display.text, " != "));
        }
      }
    }
  }
  // SP+48 is a possible HVA field below the guard, even though X0
  // also points into the frame. A disjoint copy cannot preserve aliases.
  const uint32_t words[] = {
      enc_sub_sp(96u), enc_stp_x_off(29u, 30u, 31u, 80u), enc_add_x_sp(29u, 80u),
      0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 72u),
      enc_str_x_sp(0u, 48u), enc_add_x_sp(0u, 8u), enc_bl(32),
      enc_ldr_x_sp(0u, 48u), enc_ldr_x_sp(8u, 72u), 0x90000009u, 0xf9404129u, 0xf9400129u,
      0xeb08013fu, 0x54000081u, enc_ldp_x_off(29u, 30u, 31u, 80u), enc_add_sp(96u), enc_ret(), enc_bl(64)};
  Built b;
  build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::DARWIN_ARM64);
  CHECK(b.table.count == 2u && b.table.sites[0].unprototyped_stack_args_unknown);
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r) == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.output_intent = IrV2OutputIntent::Display;
  IrV2Result display{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK && display.validate.ok);
  CHECK(std::strstr(display.text, "unresolved stack arguments") && std::strstr(display.text, "return "));
}

// PR #10016 / 4867976228. A read-only or writable padded argument
// can reside at SP+8 even if it is reloaded after BL. Reproduce both
// directions of the transfer and keep address aliases unresolved.
static void test_opaque_stack_window() {
  for (unsigned bytes : {16u, 32u}) {
    for (bool alias : {false, true}) {
      const uint32_t words[] = {
          enc_sub_sp(bytes + 16u), enc_stp_x_off(29u, 30u, 31u, bytes),
          enc_add_x_sp(29u, bytes), enc_str_x_sp(1u, bytes - 8u),
          alias ? enc_add_x_sp(0u, bytes - 8u) : enc_mov_x(0u, 2u),
          enc_bl(32), enc_ldr_x_sp(0u, bytes - 8u),
          enc_ldp_x_off(29u, 30u, 31u, bytes), enc_add_sp(bytes + 16u), enc_ret()};
      IrV2Result r{};
      const auto status = recompile_x8_calls(words, r);
      if (alias) {
        CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
        continue;
      }
      CHECK(status == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "hex_call_stack_gp8(a3, a2, a3, a4, a5, a6, a7, a8,"));
      CHECK(std::strstr(r.text, bytes == 16u ? "stack_frame, 16}" : "stack_frame, 32}"));
      CHECK(std::strstr(r.text, "str q16, [sp, #-16]!"));
      CHECK(std::strstr(r.text, "ldr q16, [sp], #16"));
      CHECK(std::strstr(r.text, "str q16, [x12], #16"));
      CHECK(std::strstr(r.text, "return ") && !std::strstr(r.text, "unresolved stack arguments"));
    }
  }
}

// #10016, corpus 2310 and 2617. Capture the bank returned by BLR X8
// before the next BL writes through X8 and reads the returned X1/Q0.
static void test_x8_capture_loaded_target() {
  for (uint32_t load : {0xf9400008u, 0xb9400008u, 0xf9400009u}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        load, enc_blr(load & 31u),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (load != 0xf9400008u) {  // LDR W8 or a target distinct from X8.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const auto* read = std::strstr(r.text, "v4 = (void*)(uintptr_t)*a1;");
    CHECK(read && !std::strstr(read + std::strlen("v4 = (void*)(uintptr_t)*a1;"), "*a1"));
    const auto* producer = std::strstr(read, "(void (*)(void))v4, v4, &in_q0_q3, &in_q4_q7, hex_gp}");
    CHECK(producer && std::strstr(producer, "sub_10009C, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}"));
    CHECK(std::strstr(r.text, "ldr x1, [x11, #8]"));

    // #10016 / 4934513594. The target can read [X20+8]. Passing
    // the bridge context in X20 would expose the wrong object.
    const uint32_t method[] = {0xf9400680u, enc_ret()};  // LDR X0,[X20,#8]
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.base_addr = kBase;
    in.words = method;
    in.word_count = 2u;
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK);
    CHECK(std::strstr(r.text, "swift_self[1]"));
    out.reset();
    scratch.reset();
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_ERR_UNSUPPORTED);
    CHECK(!r.validate.ok && r.validate.unknown_arg_count > 0u);
    out.reset();
    scratch.reset();
    in.output_intent = IrV2OutputIntent::Display;
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK);
    CHECK(std::strstr(r.text, "unresolved X8 indirect result") && !std::strstr(r.text, "hex_vector_call"));
  }
}

// #10016, corpus 2512 and 2620. Both calls can change X8 before
// the join. The consumer must see the selected call's register, not
// either input pointer, even when both GP prefixes fill X0..X7.
static void test_x8_capture_join() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), 0xb4000080u,
        mode == 2u ? 0xd2800068u : enc_mov_x(8u, mode == 5u ? 3u : 2u),
        mode == 3u ? enc_blr(9u) : enc_bl(48), 0x14000003u,
        mode == 1u ? 0xd503201fu : mode == 4u ? enc_add_x_sp(8u, 0u) : enc_mov_x(8u, 1u),
        enc_bl(56), enc_bl(32), enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64),
        enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 1u || mode == 3u || mode == 4u) {
      // Missing X8 input, unknown indirect target or escaped SP.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "uint64_t hex_gp[9];"));
    CHECK(std::strstr(r.text, "str x8, [x11, #64]"));
    const auto* save = std::strstr(r.text, "= (uint64_t)hex_gp[8];");
    CHECK(save);
    const auto* other = std::strstr(save + 1u, "= (uint64_t)hex_gp[8];");
    CHECK(other && !std::strstr(other + 1u, "= (uint64_t)hex_gp[8];"));
    CHECK(std::strstr(other, "sub_1000A4, (void*)v2, &in_q0_q3"));
    CHECK(!std::strstr(r.text, "unresolved"));
    if (mode == 0u) {
      TilAddrSymbol symbol{kBase + 0xd4u, "hex_gp", 6u};
      TilSymbolTable til{};
      til.addr_syms = &symbol;
      til.addr_sym_count = 1u;
      CHECK(recompile_x8_calls(words, r, &til) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "uint64_t hex_gp_1[9];"));
      CHECK(std::strstr(r.text, "(void (*)(void))hex_gp, (void*)a3,"));
      CHECK(std::strstr(r.text, "= (uint64_t)hex_gp_1[8];"));
      symbol = TilAddrSymbol{kBase + 0xd4u, "hex_capture_x8_gp8", 18u};
      CHECK(recompile_x8_calls(words, r, &til) == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, 2384, 2437, 4123. One or both branches pass a local X8.
// A subsequent BL needs the selected post-call X8, not the local address.
static void test_local_x8_capture_join() {
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        mode == 2u ? 0xd503201fu : enc_bl(96), 0xb40000a0u,
        mode == 1u ? enc_add_x_sp(8u, 8u) : enc_mov_x(8u, 2u),
        mode == 1u ? enc_add_x_sp(0u, 0u) : 0xd503201fu, enc_bl(48), 0x14000004u,
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), mode == 3u ? enc_blr(9u) : enc_bl(56),
        enc_bl(32), enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64),
        enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u) {  // No saved suffix, or an unbound indirect target.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "sub_10010C, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}"));
    CHECK(std::strstr(r.text, mode ? "sub_1000DC, stack_frame + 8," : "sub_1000DC, (void*)hex_gp[2],"));
    const auto* arm = std::strstr(r.text, "= (uint64_t)hex_gp[8];");
    CHECK(arm);
    const auto* other = std::strstr(arm + 1u, "= (uint64_t)hex_gp[8];");
    CHECK(other && !std::strstr(other + 1u, "= (uint64_t)hex_gp[8];"));
    CHECK(std::strstr(other, "sub_1000B0, (void*)v2, &in_q0_q3"));
  }
}

// #10016, corpus 2441. The second call reads the register left
// by BLR X8, then supplies its own X8 to the merge. A new MOV
// replaces the first result. A second captured BL supplies a fresh X8.
static void test_forward_captured_x8() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t load = mode == 3u ? 0xb9400008u : mode == 4u ? 0xf9400009u : 0xf9400008u;
    const uint32_t middle = mode == 1u ? 0xd503201fu : mode == 2u ? 0xd2800068u :
                            mode == 5u ? enc_bl(96) : 0x14000001u;
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), 0xb40000c0u,
        load, enc_blr(load & 31u), middle, enc_bl(48), 0x14000003u,
        enc_mov_x(8u, 1u), enc_bl(56), enc_bl(32), enc_add_x_sp(8u, 0u),
        enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 3u || mode == 4u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* target = std::strstr(r.text, "(void (*)(void))v7, v7, &in_q0_q3");
    const auto* next = target ? std::strstr(target, mode == 2u ? "sub_1000DC, (void*)3," :
                                            "sub_1000DC, (void*)hex_gp[8],") : nullptr;
    if (mode < 2u) CHECK(std::strstr(r.text, "extern uint64_t sub_1000DC();"));
    CHECK(next);
    if (mode == 5u) {
      const auto* middle_call = std::strstr(target, "sub_100198, (void*)hex_gp[8],");
      CHECK(middle_call && middle_call < next);
    }
    const auto* saved = std::strstr(next, "v2 = (uint64_t)hex_gp[8];");
    CHECK(saved && std::strstr(saved, "sub_1000AC, (void*)v2,"));
    if (mode == 0u) {
      TilAddrSymbol symbol{kBase + 0xdcu, "hex_gp", 6u};
      TilSymbolTable til{};
      til.addr_syms = &symbol;
      til.addr_sym_count = 1u;
      CHECK(recompile_x8_calls(words, r, &til) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "hex_gp, (void*)hex_gp_1[8],"));
    }
  }
}

// #10016 / 4937295500, 4937306206. The BLR result survives two
// branches or a conditional non-stack store. A BLR through an
// unrelated register on one path cannot supply a known bank.
static void test_loaded_x8_paths() {
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), 0xb40000e0u,
        0xf9400008u, enc_blr(8u), mode ? enc_cbz(0u, 2) : 0x14000001u,
        mode == 2u ? enc_blr(9u) : mode ? enc_str_x_rn(0u, 19u) : 0x14000001u,
        enc_bl(48), 0x14000003u, enc_mov_x(8u, 1u), enc_bl(56), enc_bl(32),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 2u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    if (mode == 1u) {
      CHECK(std::strstr(r.text, "str x19, [sp, #16]"));
      CHECK(std::strstr(r.text, "*in_x19 = "));
    }
    const auto* consumer = std::strstr(r.text, "sub_1000E0, (void*)hex_gp[8],");
    CHECK(consumer && std::strstr(consumer, "v2 = (uint64_t)hex_gp[8];"));
    CHECK(std::strstr(consumer, "sub_1000B0, (void*)v2,"));
  }
}

// #10016, corpus 1894. The first BL returns the source for MOV X1,X2.
// The second BL sees that value even if X2 is replaced by X7 in between.
static void test_stack_gp_source_lanes() {
  for (unsigned mode = 0u; mode < 7u; ++mode) {
    const uint32_t first = mode == 1u ? enc_mov_x(1u, 7u) :
                           mode == 4u ? enc_mov_x(1u, 9u) :
                           mode == 5u ? 0x2a0203e1u : enc_mov_x(1u, 2u);
    const uint32_t second = mode == 2u ? enc_mov_x(2u, 7u) :
                            mode == 3u ? enc_mov_x(7u, 1u) :
                            mode == 6u ? enc_cbz(0u, 2) : 0xd503201fu;
    const uint32_t words[] = {
        enc_sub_sp(32u), 0xa9017bfdu, enc_add_x_sp(29u, 16u), enc_str_x_sp(1u, 8u),
        enc_mov_x(0u, 2u), enc_bl(32), first, second, mode == 6u ? enc_mov_x(1u, 7u) : 0xd503201fu,
        enc_ldr_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 8u), 0xa9417bfdu, enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 4u || mode == 6u) {  // X9 is unsaved. A join has no unique source lane.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* producer = std::strstr(r.text, "sub_100094, hex_entry_x8,");
    CHECK(producer);
    const auto* call = std::strstr(producer, "hex_capture_stack_gp8(");
    CHECK(call && std::strstr(call, "sub_100128, (void*)hex_gp[8],"));
    if (mode == 5u) {  // MOV W1,W2 must clear the high half.
      CHECK(std::strstr(producer, "(hex_ret_gp3_t){hex_gp[0], hex_gp[1], hex_gp[2]})"));
      CHECK(std::strstr(producer, ".r2;"));
      CHECK(std::strstr(call, "(uint64_t)(uint32_t)"));
    } else {
      CHECK(std::strstr(call, mode == 1u ? ", hex_gp[7], hex_gp[2], hex_gp[3]," :
                              mode == 2u ? ", hex_gp[2], hex_gp[7], hex_gp[3]," :
                                           ", hex_gp[2], hex_gp[2], hex_gp[3],"));
    }
    CHECK(std::strstr(call, mode == 3u ? "hex_gp[6], hex_gp[2], &(" : "hex_gp[6], hex_gp[7], &("));
  }
}

// #10016, MOV X8,X1 selects a different saved register than an
// untouched X8. X9 is outside the captured bank.
static void test_stack_x8_source_lane() {
  for (unsigned lane : {1u, 7u, 8u, 9u}) {
    const uint32_t words[] = {
        enc_sub_sp(32u), 0xa9017bfdu, enc_add_x_sp(29u, 16u), enc_str_x_sp(1u, 8u),
        enc_mov_x(0u, 2u), enc_bl(32), lane == 8u ? 0xd503201fu : enc_mov_x(8u, lane),
        enc_ldr_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 8u),
        0xa9417bfdu, enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (lane == 9u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, lane == 1u ? "sub_100120, (void*)hex_gp[1]," :
                              lane == 7u ? "sub_100120, (void*)hex_gp[7]," :
                                           "sub_100120, (void*)hex_gp[8],"));
  }
}

// #10016 / 4937068357. A direct call after the merge leaves
// X8 = 0x1000. Each subsequent BL must see its own predecessor's
// X8 unless an explicit write replaces it.
static void test_direct_x8_chain() {
  for (uint32_t middle : {enc_bl(64), 0x14000001u, 0xd2800068u, enc_blr(9u)}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), 0xb40000c0u,
        0xf9400008u, enc_blr(8u), 0x14000001u, enc_bl(48), 0x14000003u,
        enc_mov_x(8u, 1u), enc_bl(56), enc_bl(32), middle, enc_bl(68),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (middle == enc_blr(9u)) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    auto* saved = std::strstr(r.text, "sub_1000AC, (void*)v2,");
    CHECK(saved);
    if (middle == enc_bl(64)) {
      saved = std::strstr(saved, "sub_100130, (void*)hex_gp[8],");
      CHECK(saved);
    }
    CHECK(std::strstr(saved, middle == 0xd2800068u ? "sub_100144, (void*)3," :
                                                     "sub_100144, (void*)hex_gp[8],"));
  }
}

// #10016, corpus 2356 and 2412. Only one arm crosses two extra
// blocks. A second BL kills the saved value. MOV X8,#3 replaces it.
static void test_x8_capture_through_branches() {
  for (uint32_t middle : {0x14000001u, enc_bl(98), 0xd2800068u, enc_blr(9u)}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), 0xb40000c0u,
        enc_mov_x(8u, 2u), enc_bl(48), 0x14000001u, middle, 0x14000003u,
        enc_mov_x(8u, 1u), enc_bl(56), enc_bl(32), enc_add_x_sp(8u, 0u),
        enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (middle == enc_blr(9u)) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const char* save = std::strstr(r.text, "= (uint64_t)hex_gp[8];");
    CHECK(save);
    const auto* other = std::strstr(save + 1u, "= (uint64_t)hex_gp[8];");
    CHECK((other != nullptr) == (middle != 0xd2800068u));
    if (middle == enc_bl(98)) {
      const char* last = std::strstr(r.text, "sub_1001A4, (void*)hex_gp[8],");
      CHECK(last && std::strstr(last, "= (uint64_t)hex_gp[8];"));
    }
    CHECK(std::strstr(save, "sub_1000AC, (void*)v2, &in_q0_q3"));
    if (!other) CHECK(std::strstr(r.text, "v2 = 3;"));
  }
}

// #10016, corpus 1712. Only one path executes the middle BL. Its
// output X8 must survive stack copy-back and replace the prepared X8
// on that path alone. Retain the alias and unknown-input checks.
static void test_stack_x8_capture_join() {
  for (uint32_t setup : {enc_ldr_x_sp(8u, 8u), 0xd2800068u, enc_add_x_sp(8u, 0u), 0xd503201fu}) {
    const uint32_t words[] = {
        enc_sub_sp(32u), 0xa9017bfdu, enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_bl(80), setup, 0xb4000060u,
        enc_ldr_x_sp(0u, 8u), enc_bl(48), enc_ldr_x_sp(0u, 8u), enc_bl(32),
        enc_ldr_x_sp(0u, 8u), 0xa9417bfdu, enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (setup == enc_add_x_sp(8u, 0u) || setup == 0xd503201fu) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "uint64_t hex_gp[9];"));
    CHECK(std::strstr(r.text, "hex_capture_stack_gp8:"));
    CHECK(!std::strstr(r.text, "hex_call_stack_gp8"));
    const auto* restore = std::strstr(r.text, "ldr x20, [x29, #16]");
    CHECK(restore && std::strstr(restore, "str x8, [x11, #64]"));
    const auto* producer = std::strstr(r.text, ")sub_1000E0,");
    const auto* saved = producer ? std::strstr(producer, "v1 = (uint64_t)hex_gp[8];") : nullptr;
    CHECK(saved && std::strstr(saved, "sub_1000A8, (void*)v1,"));
    for (const char* name : {"hex_capture_stack_gp8", "hex_capture_stack_call"}) {
      IrV2Result conflict{};
      CHECK(recompile_x8_calls(words, conflict, nullptr, kBase, name) == HEX_ERR_UNSUPPORTED &&
            !conflict.validate.ok);
    }
  }
}

// #10016, corpus 1371 and 3344. Only the captured general registers
// provide both operands of the ADD. In particular, a BL returning X3
// cannot be modeled as a C call returning a 32-byte struct via X8.
static void test_stack_gp_results() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const bool indirect = mode == 1u;
    const uint32_t lane = (mode >= 2u && mode <= 4u) ? mode : 1u;
    const uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, enc_add_x_sp(29u, 16u), 0xf9400281u,
        mode == 5u ? enc_add_x_sp(0u, 0u) : indirect ? 0xf9400008u : enc_mov_x(19u, 0u),
        indirect ? enc_blr(8u) : enc_bl(32), 0x8b000000u | (lane << 16u),
        0xa9417bfdu, 0xa8c24ff4u, enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 4u) {  // X4 is outside the inferred tuple, or SP escapes.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const char* call = std::strstr(r.text, " = (hex_call_stack_gp8(");
    CHECK(call && !std::strstr(call + 1, " = (hex_call_stack_gp8("));
    CHECK(std::strstr(call, "hex_gp, stack_frame, 16}"));
    const char* result = std::strstr(call, lane == 3u ?
        ", (hex_ret_gp4_t){hex_gp[0], hex_gp[1], hex_gp[2], hex_gp[3]})" : lane == 2u ?
        ", (hex_ret_gp3_t){hex_gp[0], hex_gp[1], hex_gp[2]})" :
        ", (hex_ret_gp2_t){hex_gp[0], hex_gp[1]})");
    CHECK(result && std::strstr(result, ".r0;"));
    CHECK(std::strstr(result, lane == 3u ? ".r3;" : lane == 2u ? ".r2;" : ".r1;"));
    CHECK(!std::strstr(r.text, "unresolved"));
  }
  const uint32_t chain[] = {
      0xa9be4ff4u, 0xa9017bfdu, enc_add_x_sp(29u, 16u), 0xf9400281u,
      enc_mov_x(19u, 0u), enc_bl(48), enc_bl(32), 0x8b010000u,
      0xa9417bfdu, 0xa8c24ff4u, enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(chain, r) == HEX_OK && r.validate.ok);
  const auto* first = std::strstr(r.text, " = hex_capture_stack_gp8(");
  CHECK(first);
  const auto* second = std::strstr(first, " = (hex_capture_stack_gp8(");
  CHECK(second && std::strstr(second, ", hex_gp[1], hex_gp[2]"));
  CHECK(std::strstr(second, "(void*)hex_gp[8], &in_q0_q3,"));
  CHECK(std::strstr(second, ", (hex_ret_gp2_t){hex_gp[0], hex_gp[1]})"));
}

// #10016, corpus 3348 and 3529. The second BL both consumes
// the saved GP suffix and replaces it. Snapshot once, before the last BL.
static void test_register_gp_results() {
  for (uint32_t lane = 1u; lane <= 4u; ++lane) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(48), enc_bl(32), 0x8b000001u | (lane << 16u),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (lane == 4u) {  // X4 has no matching tuple member.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const auto* call = std::strstr(r.text, " = (hex_capture_x8_gp1(");
    CHECK(call && !std::strstr(call + 1, " = (hex_capture_x8_gp1("));
    CHECK(std::strstr(call, "(void*)hex_gp[8], &in_q0_q3, &in_q4_q7, hex_gp}), "));
    const auto* tuple = std::strstr(call, lane == 3u ?
        "(hex_ret_gp4_t){hex_gp[0], hex_gp[1], hex_gp[2], hex_gp[3]})" : lane == 2u ?
        "(hex_ret_gp3_t){hex_gp[0], hex_gp[1], hex_gp[2]})" :
        "(hex_ret_gp2_t){hex_gp[0], hex_gp[1]})");
    CHECK(tuple && std::strstr(tuple, ".r0;"));
    const auto* member = std::strstr(tuple, lane == 3u ? ".r3;" : lane == 2u ? ".r2;" : ".r1;");
    CHECK(member && std::strstr(member, "hex_capture_x8_gp2("));
  }
}

// #10016 / 4938051212. BL receives all eight GP registers and
// produces a tuple before the next BL overwrites that same bank.
static void test_eight_gp_results() {
  for (uint32_t lane = 1u; lane <= 4u; ++lane) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(32), 0x8b000001u | (lane << 16u),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (lane == 4u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* call = std::strstr(r.text, "_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8,");
    CHECK(call && !std::strstr(call + 1, "_x8_gp8("));
    const auto* tuple = std::strstr(call, "&in_q4_q7, hex_gp}), (hex_ret_gp");
    CHECK(tuple && std::strstr(tuple, ".r0;"));
    CHECK(std::strstr(tuple, lane == 3u ? ".r3;" : lane == 2u ? ".r2;" : ".r1;"));
  }
}

// #10016 / 4938051203. Read Q0 after the helper copies the stack
// back. A live X0, D1 or an unbound stack window is not a scalar D0.
static void test_stack_fp_result() {
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(64u), 0xa9024ff4u, 0xa9037bfdu, enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u), mode == 4u ? enc_add_x_sp(0u, 8u) : enc_mov_x(0u, 1u),
        enc_str_x_sp(1u, 8u), enc_bl(32),
        mode == 1u ? 0xbd000260u : mode == 2u ? 0xfd000261u : 0xfd000260u,
        mode == 3u ? 0xf9000660u : 0xd503201fu, enc_ldr_x_sp(0u, 8u),
        0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* call = std::strstr(r.text, " = (hex_call_stack_gp8(");
    CHECK(call && !std::strstr(call + 1u, " = (hex_call_stack_gp8("));
    const auto* bits = std::strstr(call, mode ? "uint32_t from; float to;" : "uint64_t from; double to;");
    CHECK(bits && std::strstr(bits, ".from = in_q0_q3.v0"));
    CHECK(std::strstr(bits, "*a1 = "));
  }
}

static void run_entry_probe(const char* text, const char* assembly, bool local_write,
                            const char* first_symbol);

// #10016 / 4938781448. The first BL returns a NaN payload in Q0.
// The second consumes that lane, clobbers it and writes an X8 result.
static void run_fp_result_probe(const char* text, bool single, bool forwarded) {
  std::string probe = R"asm(
.text
.globl _start, FIRST
_start:
  sub sp, sp, #16
  str xzr, [sp]
  mov x0, sp
  mov x1, #41
  mov x7, #19
  bl fp_entry
  cmp x0, #61
  b.ne 1f
  ldr x0, [sp]
#if BEFORE
  ldr w1, =0x7fc00051
#else
  ldr x1, =0x7ff800007fc00051
#endif
  cmp x0, x1
  cset x0, ne
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
FIRST:
  cmp x0, #41
  b.ne 1b
)asm";
  probe += forwarded ? "cmp x7, #19\n" : "cmp x7, #41\n";
  probe += R"asm(
  b.ne 1b
  ldr x9, =0x7ff800007fc00051
  fmov d0, x9
  mov x0, #57
  ret
.globl sub_100130, sub_100148
sub_100130:
sub_100148:
  fmov x9, d0
  ldr x10, =0x7ff800007fc00051
  cmp x9, x10
  b.ne 1b
  movi v0.16b, #0
  mov x9, #61
  str x9, [x8, #24]
  ret
)asm";
  run_entry_probe(text, probe.c_str(), single, forwarded ? "sub_10009C" : "sub_1000B4");
}

// #10016 / 4938781448. With all GP arguments explicit, a direct BL
// still writes the saved vector bank. Store S0/D0 before the next BL.
static void test_eight_gp_fp_result() {
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(64u), 0xa9024ff4u, 0xa9037bfdu, enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u), enc_mov_x(0u, 1u), enc_mov_x(1u, 2u), enc_mov_x(2u, 3u),
        enc_mov_x(3u, 4u), enc_mov_x(4u, 5u), enc_mov_x(5u, 6u), enc_mov_x(6u, 7u),
        enc_mov_x(7u, 0u), enc_bl(32),
        mode == 1u ? 0xbd000260u : mode == 2u ? 0xfd000261u : 0xfd000260u,
        mode == 3u ? 0xf9000660u : 0xd503201fu,
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r, nullptr, kBase, "fp_entry");
    if (mode >= 2u) { // D1 or a live X0.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    run_fp_result_probe(r.text, mode == 1u, false);
    const auto* call = std::strstr(r.text, "_x8_gp8(a2, a3, a4, a5, a6, a7, a8, a2,");
    CHECK(call && !std::strstr(call + 1u, "_x8_gp8("));
    const auto* bits = std::strstr(call, mode ? "uint32_t from; float to;" : "uint64_t from; double to;");
    CHECK(bits && std::strstr(bits, ".from = in_q0_q3.v0"));
    CHECK(std::strstr(bits, "*a1 = "));
  }
}

// #10016, corpus 3594. BL writes both X0 and Q0, but only S0 or D0
// is stored. Extract its raw low bits before the next BL reuses Q0.
static void test_register_fp_result() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(64u), 0xa9024ff4u, 0xa9037bfdu, enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u), enc_mov_x(0u, 1u), mode == 4u ? 0xd503201fu : enc_bl(46),
        mode == 3u ? enc_blr(9u) : enc_bl(32),
        mode == 1u ? 0xbd000260u : mode == 2u ? 0xfd000261u : 0xfd000260u,
        mode == 5u ? 0xf9000660u : 0xd503201fu,
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r, nullptr, kBase, "fp_entry");
    // #10016 / 4938781448. With no preceding call X1..X7 are
    // forwarded directly. The vector bank is still saved after BL.
    if (mode == 4u) {
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      const auto* call = std::strstr(r.text, "_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8,");
      CHECK(call && !std::strstr(call + 1u, "_x8_gp8("));
      CHECK(std::strstr(call, ".from = in_q0_q3.v0"));
      run_fp_result_probe(r.text, false, true);
      continue;
    }
    if (mode >= 2u) {  // D1, an unbound target, or simultaneous X0 use.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const auto* call = std::strstr(r.text, " = (hex_capture_x8_gp1(");
    CHECK(call && !std::strstr(call + 1u, " = (hex_capture_x8_gp1("));
    const auto* bits = std::strstr(call, mode ?
        "hex_gp}), ((union { uint32_t from; float to; })" :
        "hex_gp}), ((union { uint64_t from; double to; })");
    CHECK(bits && std::strstr(bits, ".from = in_q0_q3.v0"));
    const auto* store = std::strstr(bits, "*a1 = ");
    CHECK(store && std::strstr(store, "hex_capture_x8_gp1("));
  }
}

// #10016, corpus 1063, 1516 and 2694. A subsequent LDR can
// infer a pointer or pointer-to-pointer for a captured X0. Both
// register bridges return raw X0, even for a BLR or a separate X8 write.
static void test_bridge_pointer_result() {
  for (unsigned mode = 0; mode < 4u; ++mode) {
    const bool indirect = mode == 1u;
    const uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, enc_add_x_sp(29u, 16u), 0xf9400281u,
        mode == 3u ? enc_add_x_sp(0u, 0u) : indirect ? 0xf9400008u : enc_mov_x(19u, 0u),
        indirect ? enc_blr(8u) : enc_bl(32), 0xf9400000u,
        mode == 2u ? 0xf9400000u : 0xd503201fu, 0xa9417bfdu, 0xa8c24ff4u, enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 3u) {  // SP escapes to the target.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const char* call = std::strstr(r.text, mode == 2u ? "(void**)hex_call_stack_gp8(" :
                                                       "(uint64_t*)hex_call_stack_gp8(");
    CHECK(call);
    const auto* invoke = std::strstr(call, "hex_call_stack_gp8(");
    CHECK(invoke && !std::strstr(invoke + 1, "hex_call_stack_gp8("));
    CHECK(std::strstr(call, "stack_frame, 16}"));
    CHECK(!std::strstr(r.text, "unresolved"));
  }
  for (unsigned mode = 0; mode < 4u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        mode == 1u || mode == 2u ? 0xf9400008u : enc_mov_x(0u, 1u),
        mode == 1u ? enc_blr(8u) : mode == 2u ? enc_blr(9u) : enc_bl(32),
        mode == 3u ? 0xf9400002u : 0xf9400001u, enc_add_x_sp(0u, 8u),
        enc_add_x_sp(8u, 0u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u) {  // Unbound BLR target or a second GP result.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "(uint64_t*)hex_call_x8_gp8("));
    CHECK(std::strstr(r.text, "sub_1000A0, stack_frame, &in_q0_q3"));
    CHECK(!std::strstr(r.text, "unresolved"));
  }
  // The target writes [X8+24] and returns a pointer in X0.
  const uint32_t shared[] = {
      enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), enc_add_x_sp(8u, 0u),
      enc_add_x_sp(0u, 8u), enc_bl(32), 0xf9400000u, enc_ldr_x_sp(1u, 24u),
      0x8b010000u, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(shared, r) == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "(uint64_t*)hex_call_x8_gp8("));
  CHECK(std::strstr(r.text, "sub_100094, stack_frame, &in_q0_q3"));

  // #10016 / 4935504272. The first BL can read [X20+8] as Swift
  // self. The vector-only helper would expose its X8 slot instead.
  for (const auto intent : {IrV2OutputIntent::Recompile, IrV2OutputIntent::Display}) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = shared;
    in.word_count = sizeof(shared) / sizeof(shared[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    in.output_intent = intent;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (intent == IrV2OutputIntent::Display) {
      CHECK(status == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "unresolved X8 indirect result"));
    } else {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      CHECK(r.validate.unknown_arg_count > 0u);
    }
    CHECK(!r.text || !std::strstr(r.text, "hex_call_x8_gp8("));
  }
}

static void run_entry_probe(const char* text, const char* assembly, bool local_write,
                            const char* first_symbol) {
  namespace fs = std::filesystem;
  char path[] = "/tmp/hex-vector-entry-XXXXXX";
  CHECK(mkdtemp(path));
  const fs::path dir(path);
  auto* f = std::fopen((dir / "entry.c").c_str(), "w");
  CHECK(f && std::fputs(text, f) >= 0);
  CHECK(std::fclose(f) == 0);
  f = std::fopen((dir / "probe.S").c_str(), "w");
  CHECK(f && std::fprintf(f, "#define FIRST %s\n", first_symbol) > 0);
  CHECK(f && std::fputs(assembly, f) >= 0);
  CHECK(std::fclose(f) == 0);
  const std::string cmd = "cd " + dir.string() +
      " && (if command -v aarch64-linux-gnu-ld >/dev/null; then ld=aarch64-linux-gnu-ld; else ld=ld.lld; fi; "
      "if command -v clang-18 >/dev/null; then cc=clang-18; else cc=clang; fi; "
      "$cc -target aarch64-linux-gnu -std=gnu11 -O2 -ffreestanding -include stdint.h -c entry.c && "
      "$cc -target aarch64-linux-gnu -DBEFORE=" + (local_write ? "17" : "0") + " -c probe.S && "
      "$ld -static -o probe entry.o probe.o && qemu-aarch64 ./probe)";
  const int status = std::system(cmd.c_str());
  fs::remove_all(dir);
  CHECK(status == 0);
}

// #10016, corpus 1204. The second BL can read the saved FP and LR
// via SP+8. The earlier call must see the guard at SP+24, including
// with incoming vector lanes. A pointer already visible to that BL
// would make a private copy invalid.
static void test_guard_before_frame_escape() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    // The shorter frame cannot include all 64 bytes of the HVA.
    const unsigned frame = mode == 5u ? 48u : 64u;
    const unsigned saves = mode == 5u ? 8u : 32u;
    const uint32_t words[] = {
        enc_sub_sp(frame), enc_stp_x_off(20u, 19u, 31u, saves),
        enc_stp_x_off(29u, 30u, 31u, frame - 16u),
        enc_add_x_sp(29u, mode == 2u ? 32u : frame - 16u), enc_mov_x(19u, 0u),
        0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 24u),
        mode == 1u ? enc_add_x_sp(0u, 8u) : 0x52800400u,
        enc_bl(32), enc_add_x_sp(1u, 8u),
        mode == 4u ? enc_str_x_sp(0u, 8u) : enc_mov_x(0u, 19u), enc_bl(64),
        enc_ldr_x_sp(8u, 24u), 0x90000009u, 0xf9404129u, 0xf9400129u, 0xeb08013fu,
        0x540000c1u, enc_mov_x(0u, 19u), enc_ldp_x_off(29u, 30u, 31u, mode == 3u ? 32u : frame - 16u),
        enc_ldp_x_off(20u, 19u, 31u, saves), enc_add_sp(frame), enc_ret(), enc_bl(96)};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.emit_unk_extern_decls = true;
    in.name = "guard_entry";
    in.name_len = 11u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      if (mode == 4u) {
        // #10016, corpus 1300. A later local store triggers the
        // executable copy-back check. In Display only the first call
        // relies on the incoming vector bank and the guard.
        in.output_intent = IrV2OutputIntent::Display;
        IrV2Result display{};
        CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK && display.validate.ok);
        const auto* gap = std::strstr(display.text, "unresolved stack arguments");
        CHECK(gap && std::strstr(gap, "sub_100134(") &&
              !std::strstr(gap + 1, "unresolved stack arguments"));
      }
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "stack_frame, 64}"));
    CHECK(std::strstr(r.text, "str x29, [sp, #32]") && std::strstr(r.text, "str x30, [sp, #40]"));
    const char* probe = R"asm(
.data
.balign 8
.globl unk_100000
unk_100000:
  .space 128
  .quad guard_value
guard_value:
  .quad 83
.text
.globl _start, sub_1000A8, sub_100134, sub_1001E4
_start:
  mov x0, sp
  mov x21, sp
  mov x19, #51
  mov x20, #52
  mov x29, #71
  movi v7.16b, #91
  bl guard_entry
returned:
  mov x9, #BEFORE
  cbnz x9, fail
  cmp x0, x21
  b.ne fail
  cmp x29, #71
  b.ne fail
pass:
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
sub_1000A8:
  cmp x0, #32
  b.ne fail
  // #10016 / 4939453155. The last vector of a stacked HVA
  // contains the caller's saved FP/LR, even at the first BL.
  ldp x9, x10, [sp, #48]
  cmp x9, #71
  b.ne fail
  adr x11, returned
  cmp x10, x11
  b.ne fail
  umov w9, v7.b[15]
  cmp w9, #91
  b.ne fail
  ldr x9, [sp, #24]
  cmp x9, #83
  b.ne fail
  add x9, x9, #BEFORE
  str x9, [sp, #24]
  ret
sub_100134:
  // #10016 / 4939459880. X1 points into the original frame.
  add x9, x1, #56
  cmp x9, x0
  b.ne fail
  ldp x9, x10, [x1, #24]
  cmp x9, #52
  b.ne fail
  cmp x10, #51
  b.ne fail
  ldp x9, x10, [x1, #40]
  cmp x9, #71
  b.ne fail
  adr x11, returned
  cmp x10, x11
  b.ne fail
  ldr x9, [x1, #16]
  sub x9, x9, #BEFORE
  cmp x9, #83
  b.ne fail
  ret
sub_1001E4:
  mov x9, #BEFORE
  cbnz x9, pass
  b fail
)asm";
    run_entry_probe(r.text, probe, false, "sub_1000A8");
    run_entry_probe(r.text, probe, true, "sub_1000A8");
  }
}

// #10016 / 4936074143. The first BL writes through the caller's X8.
// A different local buffer receives the second result alongside X0.
static void test_vector_entry_x8_execution(const char* text, bool local_write = false,
                                           const char* first_symbol = "sub_1000D0") {
  run_entry_probe(text, R"asm(
.text
.globl _start, FIRST, sub_10009C
_start:
  sub sp, sp, #16
  str xzr, [sp]
  mov x8, sp
  mov x1, #17
  bl vector_entry
  cmp x0, #122
  b.ne 1f
  ldr x1, [sp]
  cmp x1, #18
  b.ne 1f
  mov x0, #0
  b 2f
FIRST:
  cbz x8, 1f
  ldr x2, [x8]
  cmp x2, #BEFORE
  b.ne 1f
  add x0, x0, #1
  str x0, [x8]
  mov x0, #88
  ret
sub_10009C:
  cmp x0, #88
  b.ne 1f
  mov x1, #23
  str x1, [x8, #24]
  mov x0, #99
  ret
1: mov x0, #1
2: mov x8, #93
  svc #0
)asm", local_write, first_symbol);
}

// #10016, corpus 1878, 1879 and 1982. After BL a direct B forwards
// the returned registers, not the arguments that entered the wrapper.
// Check X0/X1, X8, D0, Q7, original LR and the restored caller SP.
static void test_frame_tail_transfer() {
  for (unsigned mode = 0u; mode < 9u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        mode == 7u ? 0x9e670001u : 0xd503201fu, // FMOV D1,X0
        mode == 6u ? 0xd503201fu : mode == 1u ? 0xfd400021u : 0xfd400020u, // LDR D1/D0,[X1]
        mode == 6u ? enc_str_x_sp(1u, 0u) : mode == 1u ? 0xfd0003e1u : 0xfd0003e0u, // STR D1/D0,[SP]
        enc_str_x_sp(0u, 8u), enc_add_x_sp(0u, 8u), enc_bl(32),
        mode == 2u ? enc_mov_x(0u, 1u) : enc_ldp_x_off(29u, 30u, 31u, mode == 3u ? 0u : 16u),
        enc_add_sp(mode == 4u ? 16u : 32u), mode == 5u ? 0xd61f0120u : 0x14000040u};
    // #10016 / 4939459887. If X1 == entry SP - 16, hoisting the
    // frame record before LDR D0,[X1] changes the input to BL.
    if (mode == 8u) {
      words[1] = 0xfd400020u;
      words[2] = enc_stp_x_off(29u, 30u, 31u, 16u);
      words[4] = enc_add_x_sp(29u, 16u);
    }
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r, nullptr, kBase, "frame_entry");
    if (mode && mode != 6u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "b \" HEX_A64_SYMBOL(sub_10012C)"));
    CHECK(std::strstr(r.text, "hex_frame_out->lo.v0 = "));
    if (mode == 6u) {
      CHECK(std::strstr(r.text, "hex_frame_out->lo.v0 = in_q0_q3.v0;"));
      continue;
    }
    std::string probe = R"asm(
.text
.globl _start, sub_1000A0, sub_10012C
_start:
  sub sp, sp, #16
  mov x19, sp
  mov x29, #71
  ldr x9, =0x7ff800007fc00051
  str x9, [sp]
  bl prepare
  bl original
  cmp x0, #91
  b.ne fail
  bl prepare
  bl frame_entry
  cmp x0, #91
  b.ne fail
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
prepare:
  mov x0, #41
  mov x1, sp
  mov x8, #13
  movi v0.16b, #255
  movi v7.16b, #17
  ret
sub_1000A0:
  add x9, sp, #8
  cmp x0, x9
  b.ne fail
  cmp x1, x19
  b.ne fail
  cmp x8, #13
  b.ne fail
  ldr x9, [x0]
  cmp x9, #41
  b.ne fail
  ldr x9, [sp]
  ldr x10, =0x7ff800007fc00051
  cmp x9, x10
  b.ne fail
  fmov x9, d0
  cmp x9, x10
  b.ne fail
  umov x9, v0.d[1]
  cbnz x9, fail
  umov w9, v7.b[15]
  cmp w9, #17
  b.ne fail
  mov x0, #59
  mov x1, #97
  mov x8, #83
  fmov d0, x1
  movi v7.16b, #19
  ret
sub_10012C:
  cmp sp, x19
  b.ne fail
  cmp x29, #71
  b.ne fail
  cmp x0, #59
  b.ne fail
  cmp x1, #97
  b.ne fail
  cmp x8, #83
  b.ne fail
  fmov x9, d0
  cmp x9, #97
  b.ne fail
  umov w9, v7.b[15]
  cmp w9, #19
  b.ne fail
  mov x0, #91
  ret
original:
)asm";
    for (const auto word : words) {
      if (word == enc_bl(32)) probe += "bl sub_1000A0\n";
      else if (word == 0x14000040u) probe += "b sub_10012C\n";
      else probe += ".inst " + std::to_string(word) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_1000A0");
    // #10016 / 4939159354. The resolved external name must survive the
    // assembly branch, including a user override of the TIL symbol.
    const uint64_t target = kBase + 0x12cu;
    TilAddrSymbol sym{target, "target_func", 11u};
    TilSymbolTable til{};
    til.addr_syms = &sym;
    til.addr_sym_count = 1u;
    CHECK(recompile_x8_calls(words, r, &til, kBase, "frame_entry") == HEX_OK && r.validate.ok);
    CHECK(r.text && std::strstr(r.text, "b \" HEX_A64_SYMBOL(target_func)") &&
          !std::strstr(r.text, "sub_10012C"));
    for (size_t at = 0u; (at = probe.find("sub_10012C", at)) != std::string::npos;)
      probe.replace(at, 10u, "target_func");
    run_entry_probe(r.text, probe.c_str(), false, "sub_1000A0");
    hex::decompiler::UserDecompileContext user{};
    CHECK(user.add_name(target, "hex_body_frame_entry", 20u) == HEX_OK);
    CHECK(recompile_x8_calls(words, r, &til, kBase, "frame_entry", &user) == HEX_OK && r.validate.ok);
    CHECK(r.text && std::strstr(r.text, "b \" HEX_A64_SYMBOL(hex_body_frame_entry)") &&
          std::strstr(r.text, "bl \" HEX_A64_SYMBOL(hex_body_frame_entry_1)"));
    const std::string truncated(kIrCallSymbolCap, 'a');
    for (const char* invalid : {"frame_entry", "target-func", "sub_1000A0", "for",
                                "objc_msgSend$foo:", truncated.c_str()}) {
      sym = TilAddrSymbol{target, invalid, static_cast<uint32_t>(std::strlen(invalid))};
      CHECK(recompile_x8_calls(words, r, &til, kBase, "frame_entry") == HEX_ERR_UNSUPPORTED &&
            !r.validate.ok);
    }
  }
}

// #10016 / 4938781432. A conditional early return would leave
// the private preparation record undefined on the bypass edge.
static void test_terminal_frame_bypass() {
  const uint32_t words[] = {
      enc_cbz(2u, 2), enc_ret(),
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_stp_x_off(0u, 1u, 31u, 0u), enc_add_x_sp(0u, 0u), enc_bl(64),
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r) == HEX_ERR_UNSUPPORTED && !r.validate.ok);
}

// #10016, corpus 1038. A conditional store precedes a common
// prologue. Only the returning block allocates the outgoing frame.
static void test_terminal_frame_after_branch() {
  for (unsigned mode = 0u; mode < 8u; ++mode) {
    uint32_t words[] = {
        mode == 1u ? enc_add_x_sp(9u, 0u) : mode >= 3u ? 0x90000009u : 0xd503201fu,
        mode >= 3u ? 0xf9400129u : 0xd503201fu, // LDR X9,[global]
        mode == 4u ? 0xf9400129u : 0xd503201fu, // LDR X9,[X9] may alias FP/LR
        enc_cbz(mode >= 3u ? 9u : 2u, 2), enc_str_x_rn(mode == 1u ? 9u : 31u, 3u),
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_stp_x_off(0u, 1u, 31u, 0u), enc_add_x_sp(0u, 0u), enc_bl(64),
        mode == 2u ? enc_str_x_rn(0u, 3u) : 0xd503201fu,
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    // #10016 / 4939636052. FMOV D16,X2 and UMOV/SMOV W9,V16.B[1]
    // only extract register bits. LD1R before extraction can read the
    // old frame record through X2 and must block early FP/LR saves.
    if (mode >= 5u) {
      words[0] = mode == 7u ? 0x0d40c050u : 0x9e670050u;
      words[1] = mode == 6u ? 0x0e032e09u : 0x0e033e09u;
      words[2] = 0xd503201fu;
      words[3] = 0x34000049u; // CBZ W9,+8
    }
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode == 1u || mode == 2u || mode == 4u || mode == 7u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_"));
    CHECK(std::strstr(r.text, "hex_frame_out->hi.v3 = in_q4_q7.v3"));
    CHECK(std::strstr(r.text, "add sp, sp, #256\\nblr x16"));
  }
}

// #10016, corpus 499. X0 aliases SP+8. The returned word is the
// callee's write, not the old argument or the callee's X0.
static void test_frame_result_reload() {
  uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_mov_x(8u, 0u), enc_add_x_sp(0u, 8u), enc_str_x_sp(8u, 8u), enc_str_x_sp(1u, 0u),
      enc_ldr_x_sp(9u, 0u), enc_movz(8u, 0u), 0xeb090101u, enc_bl(5), enc_ldr_x_sp(0u, 8u),
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r, nullptr, kBase, "reload_entry") == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_"));
  CHECK(std::strstr(r.text, "hex_frame_out->hi.v3 = in_q4_q7.v3"));
  std::string probe = R"asm(
.text
.globl _start, sub_10003C
_start:
  mov x0, #41
  mov x1, #7
  bl original
  cmp x0, #93
  b.ne 1f
  mov x0, #41
  mov x1, #7
  bl reload_entry
  cmp x0, #93
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
sub_10003C:
  cbnz x8, 1b
  cmn x1, #7
  b.ne 1b
  add x9, sp, #8
  cmp x0, x9
  b.ne 1b
  ldr x10, [x0]
  cmp x10, #41
  b.ne 1b
  mov x10, #93
  str x10, [x0]
  mov x0, #57
  ret
original:
)asm";
  for (uint32_t word : words) {
    if (word == enc_bl(5)) probe += "bl sub_10003C\n";
    else probe += ".inst " + std::to_string(word) + "\n";
  }
  run_entry_probe(r.text, probe.c_str(), false, "sub_10003C");
  for (uint32_t load : {enc_ldr_x_sp(0u, 0u), enc_ldr_x_sp(0u, 16u), 0xf9400000u}) {
    words[11] = load;  // Different slot, saved frame record or returned address.
    IrV2Result bad{};
    CHECK(recompile_x8_calls(words, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }
}

// #10016 / 4938219629, 4938781425, 4938781432, 4938781440.
// Observe FP, an untouched word, a caller argument above the frame,
// and a forwarded pointer to the incoming SP, in both executions.
static void test_frame_gp_alias_execution() {
  for (unsigned mode = 0; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_add_x_sp(mode == 2u ? 7u : 0u, 8u),
        mode == 1u ? enc_add_x_sp(1u, 0u) : 0xd503201fu, enc_bl(64),
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r, nullptr, kBase, "alias_entry") == HEX_OK && r.validate.ok);
    std::string probe = R"asm(
.text
.globl _start, sub_100118
_start:
  sub sp, sp, #16
  mov x29, #71
  bl prepare
  bl original
  cmp x0, #1
  b.ne 1f
  bl prepare
  bl alias_entry
  cmp x0, #1
  b.ne 1f
  cmp x29, #71
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
prepare:
  mov x1, #37
  mov x2, sp
  mov x3, #83
  str x3, [sp]
  mov x3, #59
  str x3, [sp, #-32]!
  add sp, sp, #32
  ret
sub_100118:
)asm";
    if (mode == 2u) probe += "mov x0, x7\n";
    if (mode == 1u) probe += "cmp sp, x1\nb.ne 1b\n";
    probe += R"asm(
  sub x9, x29, #8
  cmp x9, x0
  b.ne 1b
  ldr x9, [x0]
  cmp x9, #37
  b.ne 1b
  ldur x9, [x0, #-8]
  cmp x9, #59
  b.ne 1b
  ldr x9, [x0, #24]
  cmp x9, #83
  b.ne 1b
  add x9, x0, #24
  cmp x9, x2
  cset x0, eq
  ret
original:
)asm";
    for (uint32_t word : words) {
      if (word == enc_bl(64)) probe += "bl sub_100118\n";
      else probe += ".inst " + std::to_string(word) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100118");
    CHECK(std::strstr(r.text, "add x29, x9, #16\\n.cfi_def_cfa x29, 16"));
    CHECK(std::strstr(r.text, "mov sp, x29\\n.cfi_def_cfa_register sp"));
    CHECK(std::strstr(r.text, ".cfi_restore x29\\n.cfi_restore x30"));
    for (uint32_t setup : {enc_add_x_sp(29u, 0u), 0xd503201fu}) {
      words[2] = setup;
      IrV2Result bad{};
      CHECK(recompile_x8_calls(words, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
    }
  }
}



// #10016 / 4936074143. X8 must refer to one buffer both in
// the function body and in the first BL. The next BL uses a new X8.
static void test_vector_entry_x8_local_view() {
  const uint32_t words[] = {
      enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
      0xf9000101u, // STR X1,[X8]
      enc_mov_x(0u, 1u), enc_bl(47), 0xd2800041u, enc_add_x_sp(8u, 0u), enc_bl(31),
      enc_ldr_x_sp(1u, 24u), 0x8b010000u, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r, nullptr, kBase, "vector_entry") == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "uint64_t* in_x8 = (uint64_t*)hex_entry_x8;"));
  CHECK(std::strstr(r.text, "*in_x8 = a2;"));
  CHECK(std::strstr(r.text, "sub_1000D0, hex_entry_x8, &in_q0_q3,"));
  test_vector_entry_x8_execution(r.text, true);
}

// #10016, corpus 778 and 2327. A stack call can replace X8 even
// when the body needs the original X8. A pointer into the copied
// argument area would alias the callee's stack and must stay rejected.
static void test_stack_entry_x8_local_view() {
  const uint32_t setup[] = {0xd2800548u, enc_mov_x(8u, 0u), 0xd503201fu, enc_add_x_sp(8u, 8u)};
  const char* expected[] = {"sub_10009C, (void*)42,", "sub_10009C, (void*)a1,",
                            "sub_10009C, hex_entry_x8,", nullptr};
  for (unsigned i = 0u; i < 4u; ++i) {
    const uint32_t words[] = {
        enc_sub_sp(32u), 0xa9017bfdu, enc_add_x_sp(29u, 16u),
        0xf9000101u, 0xf90007e1u, // STR X1,[X8] and STR X1,[SP,#8]
        setup[i], enc_mov_x(0u, 2u), enc_bl(32),
        enc_ldr_x_sp(0u, 8u), 0xa9417bfdu, enc_add_sp(32u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (!expected[i]) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "uint64_t* in_x8 = (uint64_t*)hex_entry_x8;"));
    CHECK(std::strstr(r.text, "*in_x8 = a2;"));
    CHECK(std::strstr(r.text, "hex_call_stack_gp8(a3,"));
    CHECK(std::strstr(r.text, expected[i]));
  }
}

// #10016, corpus 2555. FMOV S0,WZR replaces the whole register
// after one of two BLs. The remaining lanes must come from the same
// call on each path, even when the second BL was skipped.
static void test_zero_after_call_join() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(48), enc_cbz(0u, 3),
        enc_movz(0u, 5u), enc_bl(64),
        mode == 2u ? 0x1e604041u : mode == 3u ? enc_mov_x(2u, 3u) : 0xd503201fu,
        enc_movz(8u, 11u),
        mode == 1u ? 0x1e270020u : mode == 4u ? 0x1e2703e1u : 0x1e2703e0u,
        enc_movz(0u, 11u), enc_bl(80),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(96), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "zero_join";
    in.name_len = 9u;
    in.base_addr = kBase;
    in.abi_variant = mode == 5u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "(in_q0_q3.v0 = (hex_vec128_t){0}, hex_capture_x8_gp1(11,"));
    const char* probe = R"asm(
.text
.globl _start, sub_1000D0, sub_10011C, sub_100170, sub_1001BC
_start:
  mov x1, #37
  bl zero_join
  cmp x0, #79
  b.ne fail
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
sub_1000D0:
  cmp x0, #37
  b.ne fail
  movi v0.16b, #255
  movi v1.16b, #41
  mov x1, #43
  mov x0, #BEFORE
  ret
sub_10011C:
  cmp x0, #5
  b.ne fail
  cmp x1, #43
  b.ne fail
  movi v0.16b, #99
  movi v1.16b, #53
  mov x1, #59
  ret
sub_100170:
  cmp x0, #11
  b.ne fail
  cmp x8, #11
  b.ne fail
  umov x9, v0.d[0]
  cbnz x9, fail
  umov x9, v0.d[1]
  cbnz x9, fail
  umov w9, v1.b[15]
#if BEFORE
  cmp w9, #53
  b.ne fail
  cmp x1, #59
#else
  cmp w9, #41
  b.ne fail
  cmp x1, #43
#endif
  b.ne fail
  mov x1, #73
  ret
sub_1001BC:
  cmp x1, #73
  b.ne fail
  add x9, x8, #8
  cmp x9, x0
  b.ne fail
  mov x9, #79
  str x9, [x8, #24]
  ret
)asm";
    run_entry_probe(r.text, probe, false, "sub_1000D0");
    run_entry_probe(r.text, probe, true, "sub_1000D0");
  }
}

// #10016, corpus 2233. FMOV S0,WZR replaces all of Q0 after
// BL. Q1 and X1 must still carry that BL's outputs into the next call.
static void test_x8_zero_q0_after_call() {
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), mode == 3u ? enc_blr(9u) : enc_bl(32),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u),
        mode == 4u ? 0x1e604041u : 0xd503201fu,
        mode == 1u ? 0x1e270020u : mode == 2u ? 0x1e2e1000u : 0x1e2703e0u,
        enc_bl(32), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode) { // W1, 1.0f, unknown producer, or a second vector write.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    const auto* first = std::strstr(r.text, "hex_call_x8_gp8(a2, a2,");
    CHECK(first && std::strstr(first, "(in_q0_q3.v0 = (hex_vec128_t){0}, hex_call_x8_gp1("));
    CHECK(std::strstr(r.text, "sub_1000A4, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}));"));
    CHECK(std::strstr(r.text, "ldr x1, [x11, #8]"));
  }
}

// #10016, corpus 4181. After BL, FMOV S0,#30.0 or #25.0 supplies
// the last argument while X8 and X0 address different local slots.
static void test_immediate_s0_after_call() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), mode == 3u ? enc_blr(9u) : enc_bl(32),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_movz(1u, 11u),
        mode == 4u ? 0x1e27d001u : 0xd503201fu, // also replace S1
        mode == 1u ? 0x1e273000u : mode == 2u ? 0x1e270020u : 0x1e27d000u,
        enc_bl(32), enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "immediate_entry";
    in.name_len = 15u;
    in.abi_variant = mode == 5u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode >= 2u) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, mode ? "0x41C80000" : "0x41F00000"));
    std::string probe = R"asm(
.text
.globl _start, sub_100090, sub_1000A8
_start:
  bl original
  cmp x0, #83
  b.ne fail
  bl immediate_entry
  cmp x0, #83
  b.ne fail
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
sub_100090:
  mov x2, #79
  movi v0.16b, #255
  movi v1.16b, #17
  movi v7.16b, #31
  ret
sub_1000A8:
  add x9, x8, #16
  cmp x9, x0
  b.ne fail
  cmp x1, #11
  b.ne fail
  cmp x2, #79
  b.ne fail
  umov w9, v1.b[15]
  cmp w9, #17
  b.ne fail
  umov w9, v7.b[15]
  cmp w9, #31
  b.ne fail
  umov x9, v0.d[1]
  cbnz x9, fail
  fmov x9, d0
#if BEFORE
  mov x10, #0x41c80000
#else
  mov x10, #0x41f00000
#endif
  cmp x9, x10
  b.ne fail
  mov x9, #83
  str x9, [x8]
  ret
original:
)asm";
    for (unsigned i = 0u; i < in.word_count; ++i) {
      if (i == 4u) probe += "bl sub_100090\n";
      else if (i == 10u) probe += "bl sub_1000A8\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), mode == 1u, "sub_100090");
  }
}

// #10016, corpus 3954 and 4344. A direct call between two BLs
// consumes a freshly loaded Q0. Q1..Q7 must still come from the
// first call and the final BL must see the second call's Q0.
static void test_loaded_q0_after_call() {
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), mode == 2u ? enc_blr(9u) : enc_bl(48),
        mode == 3u ? 0x3dc00401u : 0xd503201fu,
        mode == 4u ? 0x3dc00001u : 0x3dc00000u,
        mode == 1u ? enc_add_x_sp(8u, 0u) : 0xd503201fu,
        mode == 1u ? enc_add_x_sp(0u, 8u) : enc_movz(0u, 11u),
        enc_bl(32),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 2u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* put = std::strstr(r.text, "in_q0_q3.v0 = ");
    CHECK(put && !std::strstr(put + 1, "in_q0_q3.v0 = "));
    const auto* call = std::strstr(put, "sub_1000A4, ");
    CHECK(call && std::strstr(call, "sub_100130, stack_frame, &in_q0_q3,"));
  }
}

// #10016, corpus 2451, 2592, 3627 and 4069. LDR D0,[X0] keeps
// the low 64 bits and clears the rest of Q0. FMOV S0,WZR clears
// both halves. Omitted X1 and Q1 still belong to the previous BL.
static void test_scalar_q0_after_call() {
  for (unsigned mode = 0u; mode < 7u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), mode == 3u ? enc_blr(9u) : enc_bl(48),
        mode == 4u ? 0xfd400401u : 0xd503201fu,
        mode == 2u ? 0x1e2703e0u : mode == 5u ? 0xfd400001u :
        mode == 6u ? 0x1e270020u : 0xfd400000u,
        mode == 1u ? enc_add_x_sp(8u, 0u) : 0xd503201fu,
        mode == 1u ? enc_add_x_sp(0u, 8u) : enc_movz(0u, 11u), enc_bl(32),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(64), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (mode >= 3u) {  // Indirect producer, changed Q1, wrong lane, nonzero source.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* put = std::strstr(r.text, "in_q0_q3.v0 = ");
    CHECK(put && !std::strstr(put + 1, "in_q0_q3.v0 = "));
    const auto* bits = std::strstr(put, mode == 2u ? "(hex_vec128_t){0}" :
        "(unsigned __int128)((union { double from; uint64_t to; })");
    CHECK(bits && std::strstr(bits, "sub_1000A4, "));
    CHECK(std::strstr(bits, "sub_100130, stack_frame, &in_q0_q3,"));
  }
}

// #10016 / 4936351945. The target is an external symbol, even
// when its name is also the default spelling of a private stub input.
static void test_entry_symbol_collisions() {
  const uint32_t words[] = {
      enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), enc_str_x_rn(1u, 8u),
      enc_mov_x(0u, 1u), enc_bl(47), 0xd2800041u, enc_add_x_sp(8u, 0u), enc_bl(31),
      enc_ldr_x_sp(1u, 24u), 0x8b010000u, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  for (const char* symbol : {"hex_entry_x8", "hex_entry_x20", "hex_body_vector_entry"}) {
    const TilAddrSymbol sym{kBase + 0xd0u, symbol, static_cast<uint32_t>(std::strlen(symbol))};
    TilSymbolTable til{};
    til.addr_syms = &sym;
    til.addr_sym_count = 1u;
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r, &til, kBase, "vector_entry") == HEX_OK && r.validate.ok);
    const auto target = std::string("(void (*)(void))") + symbol + ", ";
    CHECK(std::strstr(r.text, target.c_str()));
    test_vector_entry_x8_execution(r.text, true, symbol);
    if (std::strcmp(symbol, "hex_entry_x8") == 0) {
      CHECK(std::strstr(r.text, "void *hex_entry_x8_1, uint64_t hex_entry_x20"));
      CHECK(std::strstr(r.text, "in_x8 = (uint64_t*)hex_entry_x8_1;"));
      CHECK(std::strstr(r.text, "hex_entry_x8, hex_entry_x8_1, &in_q0_q3"));
    } else if (std::strcmp(symbol, "hex_entry_x20") == 0) {
      CHECK(std::strstr(r.text, "void *hex_entry_x8, uint64_t hex_entry_x20_1"));
    } else {
      CHECK(std::strstr(r.text, "static int64_t hex_body_vector_entry_1("));
      CHECK(std::strstr(r.text, "HEX_A64_SYMBOL(hex_body_vector_entry_1)"));
    }
  }
}

// #10016 / 4936351969. The only GP use of the X0 result is the
// address or value of a store. The memory token is not a register.
static void test_x8_store_only_status() {
  for (bool address : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(64u), 0xa9024ff4u, 0xa9037bfdu, enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u), enc_mov_x(0u, 1u), enc_bl(46),
        0xd2800041u, enc_add_x_sp(8u, 0u), enc_bl(30),
        address ? enc_str_x_rn(19u, 0u) : enc_str_x_rn(0u, 19u),
        enc_ldr_x_sp(0u, 24u), 0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "hex_call_x8_gp8("));
    CHECK(std::strstr(r.text, "hex_call_x8_gp2("));
    CHECK(std::strstr(r.text, "sub_10009C, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}"));
    CHECK(std::strstr(r.text, address ? "*v7 = a1;" : "*a1 = v7;"));
    CHECK(std::strstr(r.text, "return v9;"));
  }
}

// #10016 / 4937295478. ST1 {V8.D}[0],[X0] and LDAR XZR,[X0]
// both consume the address in X0. Only the low halves of V8..V15
// survive opaque calls. A full vector or an upper lane is unknown.
static void test_x8_memory_address() {
  for (uint32_t memory : {0x0d008408u, 0x0d00840fu, 0xc8dffc1fu, 0x4d008408u, 0x4c007008u}) {
    const uint32_t words[] = {
        enc_sub_sp(64u), 0xa9024ff4u, 0xa9037bfdu, enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u), enc_mov_x(0u, 1u), enc_bl(46),
        0xd2800041u, enc_add_x_sp(8u, 0u), enc_bl(30), memory,
        enc_ldr_x_sp(0u, 24u), 0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (memory == 0x4d008408u || memory == 0x4c007008u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* call = std::strstr(r.text, "sub_10009C, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}");
    CHECK(call);
    if (memory == 0xc8dffc1fu) {
      CHECK(std::strstr(call, "__atomic_load_n((uint64_t*)v7,"));
    } else {
      const bool d8 = memory == 0x0d008408u;
      CHECK(std::strstr(r.text, d8 ? "str d8, [sp, #16]" : "str d15, [sp, #16]"));
      CHECK(std::strstr(call, "__hex_neon_st_lane((void*)v8,"));
      CHECK(std::strstr(call, d8 ? ".from = in_v8 }).to, 8, 0);" : ".from = in_v15 }).to, 8, 0);"));
    }
  }
}

// #10016, corpus 1127. X0 reaches an ADD or one arm of a return
// PHI. The non-aliasing X8 result alone cannot describe both outputs.
static void test_x8_status_after_call() {
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        mode == 1u ? 0xf9400008u : enc_mov_x(0u, 1u),
        mode == 1u ? enc_blr(8u) : mode == 2u ? enc_blr(9u) : enc_bl(48),
        mode == 4u ? 0x1e604020u : 0xd2800041u, enc_add_x_sp(8u, 0u), enc_bl(32),
        enc_ldr_x_sp(mode == 3u ? 0u : 1u, 24u), mode == 3u ? 0xd503201fu : 0x8b010000u,
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r, nullptr, kBase, "vector_entry");
    if (mode == 2u || mode == 4u) { // Unproven BLR or overwritten vector input.
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    if (mode == 3u) {
      CHECK(std::strstr(r.text, "sub_10009C(stack_frame, v4, 2);"));
      CHECK(!std::strstr(r.text, "hex_call_x8_gp"));
      continue;
    }
    const auto* producer = std::strstr(r.text, " = hex_call_x8_gp8(");
    CHECK(producer);
    if (mode == 0u) {
      test_vector_entry_x8_execution(r.text);
      CHECK(std::strstr(producer, "sub_1000D0, hex_entry_x8, &in_q0_q3,"));
      CHECK(std::strstr(r.text, "stp x8, x20, [sp, #-32]!"));
    } else {
      CHECK(!std::strstr(r.text, "hex_entry_x8"));
    }
    const auto* consumer = std::strstr(producer, " = hex_call_x8_gp2(");
    CHECK(consumer && std::strstr(consumer, "sub_10009C, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}"));
    CHECK(std::strstr(consumer, mode == 1u ? "return v6 + v8;" : "return v5 + v7;"));
  }
  const uint32_t joined[] = {
      enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u), enc_mov_x(0u, 1u), enc_bl(48),
      0xd2800041u, enc_add_x_sp(8u, 0u), enc_bl(32), enc_ldr_x_sp(1u, 24u),
      0xb4000041u, enc_bl(64), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(joined, r) == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "v6 = hex_call_x8_gp2("));
  CHECK(std::strstr(r.text, "v1 = v6;"));
  CHECK(std::strstr(r.text, "sub_100128(v6, v8)"));
}

// #10016, corpus 1324. A constructor with an interior argument
// can observe X1/Q0 returned by the previous untyped direct call.
static void test_x8_capture_direct_predecessor() {
  for (unsigned variant : {0u, 1u, 2u}) {
    const bool indirect = variant == 1u;
    const bool chain = variant == 2u;
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_mov_x(0u, 1u),
        indirect ? 0xd63f0120u : enc_bl(32),
        chain ? enc_mov_x(1u, 0u) : 0xd503201fu,
        chain ? enc_bl(48) : 0xd503201fu, enc_add_x_sp(8u, 0u),
        enc_add_x_sp(0u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (indirect) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    // #10016 / 4936074143. Preserve the caller frame record before
    // the stub installs its own, including for an interior X0 alias.
    const auto* saved = std::strstr(r.text, "str x29, [sp, #16]");
    CHECK(saved && std::strstr(saved, "str x30, [sp, #24]"));
    CHECK(std::strstr(saved, "add x29, sp, #32"));
    if (chain) {
      CHECK(std::strstr(r.text, "hex_capture_x8_gp2(v4, v4, &(hex_vector_call){(void (*)(void))sub_1000D8, (void*)hex_gp[8], &in_q0_q3, &in_q4_q7, hex_gp});"));
    }
    CHECK(std::strstr(r.text, chain ?
        "hex_capture_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_100090, hex_entry_x8, &in_q0_q3, &in_q4_q7, hex_gp});" :
        "hex_call_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_100090, hex_entry_x8, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(std::strstr(r.text, "sub_1000A4, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(std::strstr(r.text, "ldr x1, [x11, #8]"));
    CHECK(!std::strstr(r.text, "hex_gp[1] ="));
    CHECK(!std::strstr(r.text, "unresolved"));
  }
}

// #10016 / 4928663727 and 4928663950. After the first BL changes
// X1 from 7 to 99, MOV X1,X19 restores 7. The second target's
// symbol must also stay addressable if named like the GP buffer.
static void test_x8_restored_argument_and_symbol() {
  const uint32_t words[] = {
      enc_sub_sp(64u), 0xa9024ff4u, 0xa9037bfdu, enc_add_x_sp(29u, 48u),
      enc_mov_x(19u, 1u), enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(32),
      enc_ldr_x_sp(0u, 24u), enc_mov_x(1u, 19u), enc_add_x_sp(8u, 0u), enc_bl(28),
      enc_ldr_x_sp(0u, 24u), 0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64u), enc_ret()};
  // Conditional restoration must not unconditionally pick the
  // previous BL's output, or unconditionally restore the entry value.
  uint32_t conditional[18];
  std::memcpy(conditional, words, 9u * sizeof(uint32_t));
  conditional[9] = 0xb4000040u; // CBZ X0 bypasses MOV X1,X19
  std::memcpy(conditional + 10u, words + 9u, 8u * sizeof(uint32_t));
  conditional[12] = enc_bl(27);
  Built mixed;
  build_unproto(mixed, conditional, 18u, true, Arm64AbiVariant::DARWIN_ARM64);
  CHECK(mixed.table.count == 2u);
  CHECK(!mixed.table.sites[1].pass_entry_vectors);
  IrV2Result unresolved{};
  CHECK(recompile_x8_calls(conditional, unresolved) == HEX_ERR_UNSUPPORTED && !unresolved.validate.ok);
  for (bool named : {false, true}) {
    const TilAddrSymbol sym{kBase + 0x9cu, "hex_gp", 6u};
    TilSymbolTable til{};
    til.addr_syms = &sym;
    til.addr_sym_count = 1u;
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r, named ? &til : nullptr) == HEX_OK && r.validate.ok);
    const char* first = std::strstr(r.text, "hex_call_x8_gp8((uint64_t)");
    CHECK(first);
    if (named) {
      CHECK(!std::strstr(r.text, "uint64_t hex_gp[8]"));
      CHECK(std::strstr(r.text, "uint64_t hex_gp_1[8];"));
      CHECK(std::strstr(first, "(void (*)(void))hex_gp, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp_1}"));
    }
    CHECK(std::strstr(first, named ? "hex_gp_1[1] = (uint64_t)a2, hex_call_x8_gp1(" :
                                     "hex_gp[1] = (uint64_t)a2, hex_call_x8_gp1("));
  }
}

// #10016 / 4928805205. A result buffer can be supplied by the
// caller in X1. The first BL writes there, not to a null pointer.
static void test_capture_nonlocal_x8() {
  const uint32_t words[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_mov_x(0u, 1u),
      enc_mov_x(8u, 1u), enc_bl(32), enc_add_x_sp(8u, 0u),
      enc_add_x_sp(0u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
      0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r) == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "(void (*)(void))sub_100094, (void*)a2, &in_q0_q3, &in_q4_q7, hex_gp}"));
  CHECK(!std::strstr(r.text, "sub_100094, 0,"));
  CHECK(std::strstr(r.text, "sub_1000A0, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp}"));
}

// PR #10016 / 4929016482. The address calculation feeds only X8
// at the first call. Neither a GP argument nor a load keeps it alive.
static void test_computed_capture_address() {
  const uint32_t add[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_mov_x(0u, 1u),
      0x91002028u, enc_bl(32), enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u),
      enc_bl(32), enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(add, r) == HEX_OK && r.validate.ok);
  CHECK(std::strstr(r.text, "sub_100094, (void*)(a2 + 8), &in_q0_q3"));
  CHECK(std::strstr(r.text, "sub_1000A0, stack_frame, &in_q0_q3"));

  // CBZ X3 selects X1+16 instead of X1+8. Reviving just the PHI
  // would leave both operands dead.
  const uint32_t branch[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_mov_x(0u, 1u),
      0xb4000063u, 0x91002028u, 0x14000002u, 0x91004028u, enc_bl(29),
      enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(29), enc_ldr_x_sp(0u, 24u),
      0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  IrV2Result joined{};
  CHECK(recompile_x8_calls(branch, joined) == HEX_OK && joined.validate.ok);
  CHECK(std::strstr(joined.text, "if (a4 == 0)"));
  CHECK(std::strstr(joined.text, "a2 + 16;") && std::strstr(joined.text, "a2 + 8;"));
  CHECK(std::strstr(joined.text, "sub_100094, (void*)v1, &in_q0_q3"));
}

// #10016. Both arms write X1 and Q0. Only the arm actually taken
// can supply their values to the constructor at the join.
static void test_x8_capture_predecessor_join() {
  for (bool indirect : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, 0xb4000080u,
        enc_mov_x(0u, 1u), enc_bl(32), 0x14000003u, enc_mov_x(0u, 2u),
        indirect ? 0xd63f0120u : enc_bl(36), enc_add_x_sp(8u, 0u),
        enc_add_x_sp(0u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r);
    if (indirect) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "if (a1 == 0)"));
    CHECK(std::strstr(r.text, "hex_call_x8_gp8(a3, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_1000B0, hex_entry_x8, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(std::strstr(r.text, "hex_call_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_100094, hex_entry_x8, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(std::strstr(r.text, "sub_1000AC, stack_frame, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(!std::strstr(r.text, "hex_gp[1] ="));
  }
}

// #10016, corpus 3030. The first BL leaves V0..V7 unmodified
// on entry, but a second call to the same target has clobbered V0.
// Both calls must agree on one register signature.
static void test_x8_repeated_target_vectors() {
  for (bool same : {false, true}) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu,
        enc_mov_x(0u, 1u), enc_add_x_sp(8u, 8u), enc_bl(32),
        enc_ldr_x_sp(0u, 24u), enc_add_x_sp(8u, 8u), enc_bl(same ? 29 : 32),
        enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].indirect_result_offset == -40);
    CHECK(b.table.sites[1].indirect_result_offset == -40);
    CHECK(b.table.sites[0].forwards_entry_vectors);
    CHECK(b.table.sites[0].pass_entry_vectors);
    CHECK(b.table.sites[1].pass_entry_vectors);
    CHECK(!b.table.sites[1].forwards_entry_vectors);
    CHECK(b.table.sites[0].vector_bank_inout);
    CHECK(b.table.sites[1].vector_bank_inout);

    // Only one path calls the first target. At the join, V0 is a PHI
    // of the entry value and a clobber, while X0 is the field or zero.
    uint32_t joined[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, 0xb40000c0u,
        enc_mov_x(0u, 1u), enc_add_x_sp(8u, 8u), enc_bl(32),
        enc_ldr_x_sp(0u, 24u), 0x14000002u, 0xd2800000u,
        enc_add_x_sp(8u, 8u), enc_bl(same ? 27 : 32),
        enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = joined;
    in.word_count = sizeof(joined) / sizeof(joined[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "swift_indirect_result"));
    CHECK(std::strstr(r.text, "hex_ret_v128x4_t in_q0_q3, hex_ret_v128x4_t in_q4_q7)"));
    // #10016 / 4924499392. A callee writing D0 to X8+16 and
    // doubling D0 must see 7.0 after the first BL and 3.5 when
    // that BL is skipped. Both calls use the live bank by address.
    CHECK(std::strstr(r.text, "uint64_t hex_call_x8_gp1("));
    // #10016 / 4927999910. On the bypass X1..X7 come from entry.
    // On the other edge the first BL may have changed all seven.
    CHECK(std::strstr(r.text, "hex_gp[1] = (uint64_t)a2;"));
    CHECK(std::strstr(r.text, "hex_gp[7] = (uint64_t)a8;"));
    CHECK(std::strstr(r.text, "ldr x1, [x11, #8]"));
    CHECK(std::strstr(r.text, "stp x6, x7, [x11, #48]"));
    CHECK(std::strstr(r.text, "uint64_t hex_call_x8_gp8("));
    CHECK(std::strstr(r.text,
        "hex_call_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call){(void (*)(void))sub_100098, stack_frame + 8, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(std::strstr(r.text, same ?
        "hex_call_x8_gp1(v1, &(hex_vector_call){(void (*)(void))sub_100098, stack_frame + 8, &in_q0_q3, &in_q4_q7, hex_gp});" :
        "hex_call_x8_gp1(v1, &(hex_vector_call){(void (*)(void))sub_1000AC, stack_frame + 8, &in_q0_q3, &in_q4_q7, hex_gp});"));
    CHECK(!std::strstr(r.text, "sub_100098(stack_frame"));
    CHECK(std::strstr(r.text, "ldp q0, q1, [x9]"));
    CHECK(std::strstr(r.text, "stp q0, q1, [x9]"));
    CHECK(std::strstr(r.text, "stp q6, q7, [x10, #32]"));
    if (same) {
      // X0 aliases the result at the first site, then carries an integer.
      // Applying the common declaration to the second site broke Clang.
      joined[4] = enc_add_x_sp(8u, 8u);
      joined[5] = enc_mov_x(0u, 8u);
      out.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      IrV2Result alias{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &alias) == HEX_OK && alias.validate.ok);
      CHECK(std::strstr(alias.text, "hex_call_x8_gp8((uint64_t)("));
      CHECK(std::strstr(alias.text, "hex_call_x8_gp1(v1, &(hex_vector_call)"));
    }
  }
  // #10016. The other branch's ordinary BL overwrites Q0..Q7. Only
  // a common callee declaration connects that branch to the first two BLs.
  for (bool same_target : {false, true}) {
    const uint32_t separate[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, 0xb4000100u,
        enc_mov_x(0u, 1u), enc_add_x_sp(8u, 8u), enc_bl(32),
        enc_ldr_x_sp(0u, 24u), enc_add_x_sp(8u, 8u), enc_bl(29), 0x14000005u,
        enc_bl(64), 0xd2800000u, enc_add_x_sp(8u, 8u), enc_bl(same_target ? 24 : 32),
        enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    Built branch;
    build_unproto(branch, separate, sizeof(separate) / sizeof(separate[0]), true,
                  Arm64AbiVariant::DARWIN_ARM64);
    CHECK(branch.table.count == 4u);
    for (uint32_t i : {0u, 1u, 3u}) {
      const auto& site = branch.table.sites[i];
      CHECK(site.indirect_result_unknown);
      CHECK(site.indirect_result_offset == (same_target ? 0 : -40));
      CHECK(site.vector_bank_inout == (!same_target && i < 2u));
      CHECK(site.pass_entry_vectors == (i == 0u || (!same_target && i == 1u)));
    }
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = separate;
    in.word_count = sizeof(separate) / sizeof(separate[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (same_target) {
      CHECK(status == HEX_ERR_UNSUPPORTED);
    } else {
      CHECK(status == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "sub_1000B8(stack_frame + 8, 0);"));
      CHECK(std::strstr(r.text, "hex_call_x8_gp8(a2, a2, a3, a4, a5, a6, a7, a8, &(hex_vector_call)"));
    }
  }
  // An ordinary BL on the last PHI arm cannot hide an X8 producer
  // on the other arm. The joined callee would lose the updated bank.
  uint32_t mixed[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, 0xb4000120u,
      enc_mov_x(0u, 1u), enc_add_x_sp(8u, 8u), enc_bl(32),
      enc_ldr_x_sp(0u, 24u), enc_add_x_sp(8u, 8u), enc_bl(29),
      enc_ldr_x_sp(0u, 24u), 0x14000003u, enc_bl(64), 0xd2800000u,
      enc_add_x_sp(8u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
      0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  // One static BL can consume entry values and its own previous outputs.
  const uint32_t loop[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_mov_x(0u, 1u),
      enc_add_x_sp(8u, 8u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
      0xb5ffffa0u, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  for (unsigned variant = 0; variant < 3u; ++variant) {
    const bool cyclic = variant == 0u;
    if (variant == 2u) mixed[9] = enc_bl(40); // All targets distinct, same PHI.
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = cyclic ? loop : mixed;
    in.word_count = cyclic ? sizeof(loop) / sizeof(loop[0]) : sizeof(mixed) / sizeof(mixed[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (cyclic) {
      CHECK(st == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "sub_100094, stack_frame + 8, &in_q0_q3, &in_q4_q7, hex_gp}"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
  // #10016, corpus 2259: only the nonzero X0 edge rules out the
  // ordinary BL arm (which sets X0 to zero), leaving a complete bank.
  uint32_t guarded[sizeof(mixed) / sizeof(mixed[0]) + 1u];
  std::memcpy(guarded, mixed, 14u * sizeof(uint32_t));
  std::memcpy(guarded + 15u, mixed + 14u, sizeof(mixed) - 14u * sizeof(uint32_t));
  for (uint32_t guard : {0xb4000080u, 0xb5000080u, 0xb4000081u}) { // CBZ X0, CBNZ X0, CBZ X1
    guarded[14] = guard;
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = guarded;
    in.word_count = sizeof(guarded) / sizeof(guarded[0]);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (guard == 0xb4000080u) {
      CHECK(st == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "sub_1000C0, stack_frame + 8, &in_q0_q3, &in_q4_q7, hex_gp}"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
  // An unrelated BL between same-target calls can overwrite every lane.
  // Reusing either the entry bank or the first target's outputs is wrong.
  const uint32_t intervening[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu,
      enc_mov_x(0u, 1u), enc_add_x_sp(8u, 8u), enc_bl(32),
      enc_ldr_x_sp(0u, 24u), enc_bl(64),
      enc_ldr_x_sp(0u, 24u), enc_add_x_sp(8u, 8u), enc_bl(27),
      enc_ldr_x_sp(0u, 24u), 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
  Built b;
  build_unproto(b, intervening, sizeof(intervening) / sizeof(intervening[0]), true,
                Arm64AbiVariant::DARWIN_ARM64);
  CHECK(b.table.count == 3u);
  CHECK(b.table.sites[0].indirect_result_unknown && b.table.sites[2].indirect_result_unknown);
  CHECK(!b.table.sites[0].vector_bank_inout && !b.table.sites[2].vector_bank_inout);
  CHECK(b.table.sites[2].indirect_result_offset == 0);
}

// #10016: the SP+0 store is reachable only on the successful exit.
// It cannot be an argument to the earlier call or to the failure call.
static void test_guard_with_later_local_store() {
  const uint32_t words[] = {
      enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu,
      0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, 24u), enc_bl(32),
      enc_ldr_x_sp(8u, 24u), 0x90000009u, 0xf9404129u, 0xf9400129u,
      0xeb08013fu, 0x540000a1u, enc_str_x_sp(0u, 0u),
      0xa9427bfdu, enc_add_sp(48u), enc_ret(), enc_bl(64),
  };
  Built b;
  build_unproto(b, words, 19u, true, Arm64AbiVariant::DARWIN_ARM64);
  CHECK(b.table.count == 2u);
  CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
  CHECK(!b.table.sites[1].unprototyped_stack_args_unknown);
}

// #10016: a guarded local passed by address has a field at SP+32.
// Independent outgoing arguments below it must remain visible.
static void test_guarded_object_fields() {
  auto check = [](unsigned control, unsigned frame) {
    // #10016 / 4931948652. The reload at +32 cannot rule out a
    // stacked Q lane covering +40. Keep both successful variants
    // with the field and guard beyond the last possible lane.
    const bool wide = frame == 96u;
    uint32_t words[] = {
        enc_sub_sp(frame), enc_stp_x_off(29u, 30u, 31u, frame - 16u), enc_add_x_sp(29u, frame - 16u),
        0x90000008u, 0xf9404108u, 0xf9400108u, enc_str_x_sp(8u, frame - 24u),
        enc_str_x_sp(0u, frame - 32u), enc_add_x_sp(0u, 8u), 0xd503201fu, enc_bl(32),
        enc_ldr_x_sp(0u, frame - 32u), enc_ldr_x_sp(8u, frame - 24u),
        0x90000009u, 0xf9404129u, 0xf9400129u,
        0xeb08013fu, 0x54000081u, enc_ldp_x_off(29u, 30u, 31u, frame - 16u), enc_add_sp(frame),
        enc_ret(), enc_bl(64), enc_bl(96),
    };
    if (control == 1u) words[8] = 0xd503201fu; // no by-address object evidence
    if (control == 2u) words[9] = enc_str_x_sp(1u, 8u); // possible padded argument
    if (control == 3u) words[9] = enc_str_x_sp(1u, 0u); // first outgoing word
    if (control == 4u) words[11] = 0xd503201fu; // no evidence of field reuse
    if (control == 6u) { // last lane of a four-double aggregate
      words[7] = enc_str_x_sp(0u, 24u);
      words[11] = enc_ldr_x_sp(0u, 24u);
    }
    const bool cleanup = control == 5u;
    const bool unknown = !wide || (control != 0u && !cleanup);
    const uint32_t count = cleanup ? 23u : 22u;
    Built b;
    build_unproto(b, words, count, true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == (cleanup ? 3u : 2u));
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown == unknown);
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == (unknown ? HEX_ERR_UNSUPPORTED : HEX_OK));
    if (unknown) {
      out.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      in.output_intent = IrV2OutputIntent::Display;
      r = {};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
      CHECK(std::strstr(r.text, "unresolved stack arguments") && std::strstr(r.text, " != "));
    }
    if (cleanup) CHECK(std::strstr(r.text, "sub_100154(") && std::strstr(r.text, "sub_1001D8("));
    CHECK(std::strstr(r.text, "sub_1000A8("));
    if (control != 1u) CHECK(std::strstr(r.text, "stack_frame"));
  };
  for (unsigned control = 0u; control < 7u; ++control) {
    check(control, 64u);
    check(control, 96u);
  }
}

// #10016: X8 can be set in a predecessor and the object read in a
// successor. A later store cannot initialize that read.
static void test_x8_result_memory_paths() {
  for (unsigned c = 0u; c < 7u; ++c) {
    uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, 0x910083fdu, enc_add_x_sp(8u, 0u),
        0xd503201fu, enc_bl(32), 0xd503201fu, enc_ldr_x_sp(0u, 24u),
        0xd503201fu, 0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    if (c == 0u) words[6] = 0xb4000053u; // cbz x19, skip load
    if (c == 1u) words[8] = 0x390063ffu; // strb wzr,[sp,#24] after load
    if (c == 2u) words[6] = enc_str_x_sp(0u, 24u); // complete overwrite before load
    if (c == 3u) words[6] = 0x390063ffu; // partial overwrite
    if (c == 4u) words[4] = 0xb4000093u; // cbz x19, skip call and load
    if (c == 6u) words[4] = enc_mov_x(0u, 8u); // declared result takes precedence
    ProtoEntry entry{bl_target(5u, 32), {}};
    entry.proto.has_return = true;
    entry.proto.ret = t_struct_indirect("struct Result", 32u);
    ProtoTable proto{&entry, 1u, 0u};
    Built b;
    build(b, words, 12u, true, Arm64AbiVariant::DARWIN_ARM64, c >= 5u ? &proto : nullptr);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].indirect_result_unknown == (c != 2u));
    CHECK(b.table.sites[0].sret_value_id == kNoVal);
  }
}

// #10016: a spill at SP+16 in the other arm cannot bound the 32-byte
// result. Conversely the actual epilogue restores are not result reads.
static void test_x8_spill_paths() {
  const uint32_t branch[] = {
      enc_sub_sp(64), 0xa9037bfdu, 0x9100c3fdu, 0xb40000e0u, // cbz x0, word 10
      enc_str_x_sp(19u, 16u), enc_movz(19u, 1u), enc_ldr_x_sp(19u, 16u),
      0xa9437bfdu, enc_add_sp(64), enc_ret(),
      enc_add_x_sp(8u, 0u), enc_bl(32), enc_ldr_x_sp(0u, 24u),
      0xa9437bfdu, enc_add_sp(64), enc_ret(),
  };
  const uint32_t restore[] = {
      enc_sub_sp(64), 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
      enc_add_x_sp(8u, 8u), enc_bl(32),
      0xa9437bfdu, 0xa9424ff4u, enc_add_sp(64), enc_ret(),
  };
  Built b;
  build_unproto(b, restore, 10u, true, Arm64AbiVariant::DARWIN_ARM64);
  CHECK(b.table.count == 1u);
  CHECK(!b.table.sites[0].indirect_result_unknown);
  build_unproto(b, branch, 16u, true, Arm64AbiVariant::DARWIN_ARM64);
  CHECK(b.table.count == 1u);
  CHECK(b.table.sites[0].indirect_result_unknown);
}

// #10016 review 4924150592: a tail branch has no post-call FP result
// definition, but its declared indirect result still needs X8.
static void test_x8_tail_result_only() {
  const uint32_t words[] = {0x14000010u};  // b target
  ProtoEntry entry{kBase + 64u, {}};
  entry.proto.has_return = true;
  entry.proto.ret = t_struct_indirect("struct Result", 32u);
  ProtoTable proto{&entry, 1u, 0u};
  Built b;
  build(b, words, 1u, true, Arm64AbiVariant::DARWIN_ARM64, &proto);
  CHECK(b.table.count == 1u);
  CHECK(b.table.sites[0].indirect_result_unknown);
  CHECK(!b.table.sites[0].ret_only_bound);
}

int main() {
  test_x8_tail_result_only();
  test_x8_spill_paths();
  test_x8_result_memory_paths();
  test_guarded_object_fields();
  test_guard_with_later_local_store();
  test_unprototyped_indirect_result();
  test_x8_local_result_binding();
  test_join_local_fp_scratch();
  test_fp_reload_across_opaque_call();
  test_x8_gp_register_bits();
  test_x8_active_fp_input();
  test_x8_restored_argument_and_symbol();
  test_private_gp_save_area();
  test_gp_save_suffix();
  test_single_gp_window();
  test_sparse_stack_window();
  test_stack_entry_context();
  test_reused_stack_arguments();
  test_mixed_x8_stack_target();
  test_x8_bridge_and_direct_call();
  test_stack_bridge_and_direct_call();
  test_opaque_stack_chain();
  test_stack_entry_join();
  test_indirect_stack_window();
  test_swift_guard_context();
  test_forwarded_guard_window();
  test_opaque_stack_window();
  test_capture_nonlocal_x8();
  test_computed_capture_address();
  test_x8_status_after_call();
  test_entry_symbol_collisions();
  test_x8_store_only_status();
  test_x8_memory_address();
  test_vector_entry_x8_local_view();
  test_stack_entry_x8_local_view();
  test_x8_zero_q0_after_call();
  test_zero_after_call_join();
  test_immediate_s0_after_call();
  test_loaded_q0_after_call();
  test_scalar_q0_after_call();
  test_x8_capture_predecessor_join();
  test_bridge_pointer_result();
  test_stack_gp_results();
  test_register_gp_results();
  test_eight_gp_results();
  test_stack_fp_result();
  test_eight_gp_fp_result();
  test_register_fp_result();
  test_x8_capture_join();
  test_local_x8_capture_join();
  test_x8_capture_through_branches();
  test_forward_captured_x8();
  test_direct_x8_chain();
  test_loaded_x8_paths();
  test_stack_x8_source_lane();
  test_stack_gp_source_lanes();
  test_frame_gp_alias();
  test_frame_gp_alias_execution();
  test_frame_result_reload();
  test_guard_before_frame_escape();
  test_frame_tail_transfer();
  test_terminal_frame_bypass();
  test_terminal_frame_after_branch();
  test_stack_x8_capture_join();
  test_x8_capture_direct_predecessor();
  test_x8_capture_loaded_target();
  test_x8_repeated_target_vectors();
  test_checked_frame_guard();
  test_guard_hfa_window();
  test_self_recursive_stack_args_proof();
  test_swift_moved_param_x0_is_written();
  test_self_loop_fp_accumulator_is_hfa_piece();
  test_scalar_neon_fp_arg_keeps_forward_ambiguous();
  test_entry_sp_narrowing_offsets();
  test_dynamic_sp_relative_offsets();
  test_saved_value_reloaded_after_call_is_not_stack_arg();
  test_sp_escape_reaches_call();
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
  test_hva1_128bit_not_misclassified_as_scalar_fp();
  test_swift_multi_return_preserves_x0_alongside_d0();
  test_swift_scvtf_x0_to_d0_preserves_gp_component();
  test_darwin_local_struct_vs_straddling_and_large_non_timeout();
  test_possible_bank_overflow_with_positional_hole();
  test_ir_decompile_gpr2_and_hfa2_ret_roots();
  test_swift_known_fp_only_proto_in_phi_join();
  test_ir_decompile_swift_multi_known_proto_and_naming();
  test_pr10016_stack_escape_prologue_save_and_escaped_ptr_bounds();
  test_return_ssa_audit_regressions();
  test_track_a_delta_regressions();
  test_track_b_f02_f03_f04_regressions();
  test_pr_bbsvd_padded_saved_reg_stack_arg_and_control();
  test_pr_agiz_512_slots_calls_reloads_perf_and_soundness();
  test_pr10016_c1_recovery_and_soundness_controls();
  test_pr10016_aapcs64_reloaded_prefix_bound_and_controls();
  test_c2_c3_agiw_regressions();
  std::printf("test_ir_ssa_call_abi_native: %u checks passed\n", g_checks);
  return 0;
}
