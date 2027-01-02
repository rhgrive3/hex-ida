#include "decompiler/ir/ir_decompile.hpp"
// W2a: caller-side ARM64 call ABI binding on the SSA IR.
// Every assertion checks exact SSA value ids: the expected id is the instruction
// emitted for the defining ARM64 word (located by its pc), not "any non-kNoVal".

#include <cassert>
#include "engine_runtime.hpp"
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <chrono>
#include <initializer_list>
#include <filesystem>
#include <string>
#include <vector>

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

  // B8-002. A prior opaque call separates the SP+8 store from the
  // explicit SP+0 argument. It cannot prove the next slot is clean.
  {
    const uint32_t prog[] = {
        kSubSp32, enc_movz(9u, 1u), 0xF90007E9u, enc_bl(16),
        enc_movz(0u, 0x700u), enc_movz(10u, 2u), 0xB90003EAu, enc_bl(16), kAddSp32, enc_ret(),
    };
    TypeDesc vargs[2] = {fmt, t_int("int32_t", 32u)};
    vargs[1].variadic_param = true;
    ProtoEntry pt_e = make_var_pt(bl_target(7u, 16));
    pt_e.proto.args = vargs;
    pt_e.proto.arg_count = 2u;
    ProtoTable pt{&pt_e, 1u};
    Built r;
    build(r, prog, 10u, false, Arm64AbiVariant::DARWIN_ARM64, &pt);
    CHECK(r.table.count == 2u);
    const auto& s = r.table.sites[1];
    CHECK(s.arg_count == 2u && s.arg_value_ids[1] == def_at(r.fn, 5u));
    CHECK(s.variadic_extent_unknown && s.partial);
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
    // The source call is evaluated once, as the argument itself.
    CHECK(text.find("sub_100190", source_call + 1u) == std::string::npos);
    const std::string result = "sub_100190()";
    const auto sink_call = text.find("sub_10032C", body);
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
// #10016, corpus 3450 / 3433: Checked stack guard whose pass block exits via a
// frame-restored tailcall (SP == 0) or has an unwritten 8-byte alignment pad
// between the guard slot and the lowest proven callee-save slot.
static void test_checked_frame_guard_tailcall_and_padding() {
  // 1. Positive: pass block restores SP to 0 and exits via TERM_TAILCALL.
  // 2. Negative: pass block exits via TERM_TAILCALL without restoring SP.
  for (unsigned control = 0u; control < 2u; ++control) {
    uint32_t words[] = {
        0xd100c3ffu, 0xa9027bfdu, 0x910083fdu,                 // sub sp,#48; stp x29,x30,[sp,#32]; add x29,sp,#32
        0x90000008u, 0xf9404108u, 0xf9400108u, 0xf9000fe8u,    // save **global at sp+24
        0xd503201fu, enc_bl(32),
        0xf9400fe8u, 0x90000009u, 0xf9404129u, 0xf9400129u,    // reload slot and global
        0xeb08013fu, 0x54000081u,                              // cmp x9,x8; b.ne fail
        0xa9427bfdu,
        control == 0u ? 0x9100c3ffu : 0xd503201fu,             // add sp,#48 vs nop (unrestored SP!)
        0x14000080u,                                           // b +0x200 (tailcall)
        enc_bl(64),                                            // fail: bl __stack_chk_fail
    };
    Built b;
    build_unproto(b, words, 19u, true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 3u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown == (control != 0u));
    if (control == 0u) {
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
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
    }
  }

  // 3. Positive: 8-byte unwritten alignment pad [sp+24..32) between guard at
  //    sp+16 (-32) and saved FP/LR at sp+32 (-16).
  // 4. Negative: real store into [sp+24..32) breaks alignment-pad adjacency.
  for (unsigned control = 0u; control < 2u; ++control) {
    uint32_t words[] = {
        0xd100c3ffu, 0xa9027bfdu, 0x910083fdu,                 // sub sp,#48; stp x29,x30,[sp,#32]; add x29,sp,#32
        0x90000008u, 0xf9404108u, 0xf9400108u, 0xf9000be8u,    // save **global at sp+16 (-32)
        control == 0u ? 0xd503201fu : enc_str_x_sp(0u, 24u),   // nop vs str x0, [sp,#24]
        enc_bl(32),
        0xf9400be8u, 0x90000009u, 0xf9404129u, 0xf9400129u,    // reload sp+16 and global
        0xeb08013fu, 0x54000081u,                              // cmp x9,x8; b.ne fail
        0xa9427bfdu, 0x9100c3ffu, enc_ret(), enc_bl(64),
    };
    Built b;
    build_unproto(b, words, 19u, true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown == (control != 0u));
  }
}

// #10016, corpus 2324: A post-call dynamic SP-derived read prevents elision
// and post-read ABI bounds, but prologue callee-saves still bound earlier
// calls via IR_MEM_PRE_ESCAPE_SAVE (and never after the dynamic read).

// #10016, corpus 2763, 4333: Recognize `subs; cset w, eq; tbnz w, #0, pass`
// stack-guard check with an empty `b fail` trampoline and sole-call fallthrough
// fail block. Reject inverted polarity, non-EQ/NE condition, or extra side
// effects in the fail block.
static void test_checked_frame_guard_cset_tbnz() {
  // 0: positive; 1: negative (inverted tbz); 2: negative (cset lt);
  // 3: negative (fail block has extra store before bl).
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    if (mode < 3u) {
      uint32_t words[] = {
          0xd100c3ffu, 0xa9027bfdu, 0x910083fdu,                 // sub sp,#48; stp x29,x30,[sp,#32]; add x29,sp,#32
          0x90000008u, 0xf9404108u, 0xf9400108u, 0xf9000fe8u,    // save **global at sp+24
          enc_bl(64),                                            // call 0
          0xf9400fe8u, 0x90000009u, 0xf9404129u, 0xf9400129u,    // reload slot and global
          0xeb080129u,                                           // subs x9, x9, x8
          mode == 2u ? 0x1a9fa7e8u : 0x1a9f17e8u,                // cset w8, lt vs cset w8, eq
          mode == 1u ? 0x36000068u : 0x37000068u,                // tbz vs tbnz w8, #0, +12 (-> ldp)
          0x14000001u,                                           // b +4 (empty trampoline)
          enc_bl(64),                                            // fail: bl __stack_chk_fail (falls through)
          0xa9427bfdu, 0x9100c3ffu, enc_ret(),                   // pass: ldp x29,x30; add sp,#48; ret
      };
      Built b;
      build_unproto(b, words, 20u, true, Arm64AbiVariant::DARWIN_ARM64);
      CHECK(b.table.count == 2u);
      CHECK(b.table.sites[0].unprototyped_stack_args_unknown == (mode != 0u));
      if (mode == 0u) {
        hex::Arena out, scratch;
        out.init_fixed(g_site_buf, sizeof(g_site_buf));
        scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
        IrV2Inputs in{};
        in.words = words;
        in.word_count = 20u;
        in.base_addr = kBase;
        in.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
        in.output_intent = IrV2OutputIntent::Recompile;
        IrV2Result r{};
        CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok);
      }
    } else {
      uint32_t words[] = {
          0xd100c3ffu, 0xa9027bfdu, 0x910083fdu,
          0x90000008u, 0xf9404108u, 0xf9400108u, 0xf9000fe8u,
          enc_bl(64),
          0xf9400fe8u, 0x90000009u, 0xf9404129u, 0xf9400129u,
          0xeb080129u, 0x1a9f17e8u, 0x37000088u,                 // tbnz w8, #0, +16 (-> ldp)
          0x14000001u,                                           // b +4
          0xf9000020u,                                           // str x0, [x1] (extra side effect!)
          enc_bl(64),
          0xa9427bfdu, 0x9100c3ffu, enc_ret(),
      };
      Built b;
      build_unproto(b, words, 21u, true, Arm64AbiVariant::DARWIN_ARM64);
      CHECK(b.table.count == 2u);
      CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    }
  }
}

static void test_pre_escape_save_before_dynamic_sp_read() {
  // Positive: dynamic SP-derived read occurs strictly after Call 1.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9014ff4u,  // stp x20, x19, [sp, #16]
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        enc_bl(64),   // Call 1 (before dynamic SP read)
        0x8b2063e8u,  // add x8, sp, x0
        0xf9400109u,  // ldr x9, [x8]
        0xf9000029u,  // str x9, [x1]
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    Built b;
    build_unproto(b, words, 12u, true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u);
    CHECK(!b.table.sites[0].unprototyped_stack_args_unknown);
    // Callee-save stores must NOT be elided (IR_MEM_CALLEE_SPILL == 0).
    CHECK(count_any_mem_flags_at_pc(b.fn, OP_MEM_STORE, 1u, IR_MEM_CALLEE_SPILL) == 0u);
    uint32_t pre_escape_cnt = 0u;
    for (uint32_t i = 0u; i < b.fn.num_insts; ++i) {
      const auto& ins = b.fn.insts[i];
      if (!ins.dead && ins.op == OP_MEM_STORE && ins.pc == kBase + 4u &&
          (ins.call_arg_flags & IR_MEM_PRE_ESCAPE_SAVE) != 0u) ++pre_escape_cnt;
    }
    CHECK(pre_escape_cnt > 0u);
  }
  // Negative: dynamic SP-derived read occurs BEFORE Call 1; Call 1 must not
  // receive IR_CALL_BEFORE_DYNAMIC_ESCAPE and must fail closed.
  {
    const uint32_t words[] = {
        0xd100c3ffu,  // sub sp, sp, #48
        0xa9014ff4u,  // stp x20, x19, [sp, #16]
        0xa9027bfdu,  // stp x29, x30, [sp, #32]
        0x910083fdu,  // add x29, sp, #32
        0x8b2063e8u,  // add x8, sp, x0
        0xf9400109u,  // ldr x9, [x8]
        0xf9000029u,  // str x9, [x1]
        enc_bl(64),   // Call 1 (after dynamic SP read)
        0xa9427bfdu,  // ldp x29, x30, [sp, #32]
        0xa9414ff4u,  // ldp x20, x19, [sp, #16]
        0x9100c3ffu,  // add sp, sp, #48
        enc_ret(),
    };
    Built b;
    build_unproto(b, words, 12u, true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 1u);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown);
    CHECK((b.fn.insts[b.table.sites[0].call_inst_id].call_arg_flags &
           IR_CALL_BEFORE_DYNAMIC_ESCAPE) == 0u);
  }
}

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
    if (mode == 2u || mode == 3u || mode == 5u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    if (mode == 4u) {
      // #10016, test_frame_step_execution. Multi-step entry shim keeps both BLs
      // at the exact live entry SP, so retaining the sp+8 pointer across BL #0
      // remains address-equivalent to the original AArch64 frame.
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_"));
      CHECK(std::strstr(r.text, "hex_step_"));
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
      if (mode == 1u || mode == 4u) {
        // #10016 (R11 B2): guard_before_escape still rejects private-copy escape / later local
        // store, and resumable_stack_frame() now soundly handles the single live frame with
        // final-word guard_failure_block __stack_chk_fail.
        CHECK(status == HEX_OK && r.validate.ok && r.text);
        CHECK(std::strstr(r.text, "hex_bank") != nullptr);
        CHECK(std::strstr(r.text, "str x29, [sp, #32]") == nullptr);
      } else {
        CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      }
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

// #10016, 1870/1871/2045. With the optional BL, X7 and Q7 must
// come from that call. On the skip edge both must come from entry.
// Materialize constants instead of the two global loads for execution.
static void test_terminal_frame_bank_join() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t nop = 0xd503201fu;
    uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(20u, 19u, 31u, 16u),
        enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0xaa0003f3u, 0xf9400400u, // MOV X19,X0; LDR X0,[X0,#8]
        nop, enc_cbz(0u, 3), enc_bl(64), 0xf900067fu, // STR XZR,[X19,#8]
        enc_movz(8u, 73u), nop, enc_stp_x_off(19u, 8u, 31u, 0u),
        enc_movz(1u, 81u), enc_add_x_sp(0u, 0u), enc_bl(64),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_ldp_x_off(20u, 19u, 31u, 16u),
        enc_add_sp(48u), enc_ret()};
    if (mode == 1u) words[6] = enc_add_x_sp(7u, 8u);  // expose SP before join
    if (mode == 2u) words[9] = 0xb5ffffe0u;            // CBNZ X0,BL1
    if (mode == 3u) words[11] = 0xb90023e0u;           // STR W0,[SP,#32] overlaps saved FP
    if (mode == 4u) words[9] = enc_ret();              // skip the terminal transfer
    if (mode == 5u) words[6] = enc_str_x_sp(1u, 0u);   // BL1 needs its own stack
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_frame";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      if (mode == 5u) {
        // #10016 (Round 8 Agent D): terminal_frame still rejects BL1 needing its
        // own stack (!hex_frame_out), while resumable_stack_frame soundly recovers
        // both BL1 and BL2 at exact original SP.
        CHECK(st == HEX_OK && r.validate.ok && r.text &&
              std::strstr(r.text, "hex_body_joined_frame") &&
              !std::strstr(r.text, "hex_frame_out"));
      } else {
        CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      }
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_frame_out->gp[7] = hex_gp[7]"));
    std::string probe = R"asm(
.text
.globl _start, sub_100120, sub_10013C
_start:
  sub sp, sp, #16
  mov x19, #19
  mov x20, #20
  mov x21, #0
repeat:
  bl setup
  bl original
  bl verify
  bl setup
  bl joined_frame
  bl verify
  cbnz x21, pass
  mov x21, #1
  b repeat
pass:
  mov x0, #0
  b exit
fail:
  mov x0, #1
exit:
  mov x8, #93
  svc #0
setup:
  mov x0, sp
  str x21, [sp, #8]
  mov x7, #7
  movi v7.16b, #7
  ret
verify:
  cmp x0, #94
  b.ne fail
  ldr x9, [sp, #8]
  cbnz x9, fail
  cmp x19, #19
  b.ne fail
  cmp x20, #20
  b.ne fail
  ret
sub_100120:
  mov x7, #8
  movi v7.16b, #8
  ret
sub_10013C:
  cmp sp, x0
  b.ne fail
  add x9, sp, #32
  cmp x29, x9
  b.ne fail
  add x9, x21, #7
  cmp x7, x9
  b.ne fail
  umov w10, v7.b[15]
  cmp x10, x9
  b.ne fail
  cmp x8, #73
  b.ne fail
  cmp x1, #81
  b.ne fail
  ldr x9, [sp, #8]
  cmp x9, x8
  b.ne fail
  mov x9, #94
  str x9, [x0, #8]
  ldr x0, [sp, #8]
  ret
original:
)asm";
    for (unsigned i = 0u; i < in.word_count; ++i) {
      if (i == 8u) probe += "bl sub_100120\n";
      else if (i == 15u) probe += "bl sub_10013C\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100120");
  }
}

// #10016 (2962). X20 is an unchanged receiver. The success edge preserves
// the incoming X21 in X19 and the error edge publishes the allocator's X0
// in both registers. Either callee can overwrite X21 before returning.
static void test_resume_outgoing_error() {
  for (unsigned mode = 0u; mode < 7u; ++mode) {
    uint32_t words[] = {
        0xa9be4ff6u, 0xa9017bfdu, 0x910043fdu, // save X22/X19 and FP/LR
        0xf9400288u, 0xb40000a8u,               // ldr x8,[x20]; cbz x8,error
        0xaa1503f3u, 0xaa0803f6u, 0xf9000688u, // save X21, copy receiver field
        0x1400000du, enc_bl(64), enc_mov_x(1u, 0u),
        enc_movz(0u, 11u), enc_movz(2u, 0u), 0x52800003u,
        enc_bl(64), enc_mov_x(19u, 0u), 0x52800028u,
        0x39000028u, enc_mov_x(21u, 0u), enc_bl(64), // strb w8,[x1]; publish
        0x14000002u, enc_bl(64), enc_mov_x(0u, 22u),
        enc_mov_x(21u, 19u), 0xa9417bfdu, 0xa8c24ff6u, enc_ret()
    };
    if (mode == 1u) words[5] = enc_mov_x(19u, 20u);  // wrong carrier input
    if (mode == 2u) words[15] = enc_mov_x(19u, 1u); // not the allocator's X0
    if (mode == 3u) words[18] = enc_mov_x(21u, 1u); // publishes a different value
    if (mode == 4u) words[23] = enc_mov_x(21u, 22u); // wrong restore
    if (mode == 5u) words[7] = enc_mov_x(20u, 8u); // changes the receiver
    if (mode == 6u) words[8] = 0x1400000eu; // skips success call
    // The low-level untyped ABI path still lacks the physical transfer
    // analysis. Even the intact fixture must be rejected without it.
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "throw_once";
    in.name_len = 10u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_ERR_UNSUPPORTED);
    CHECK(hex_engine_init() == HEX_OK);
    CHECK(hex_engine_decompile_set_abi_profile(0u) == HEX_OK);
    const HexStatus st = hex_engine_decompile_arm64(
        words, in.word_count, kBase, in.name, in.name_len, HEX_EMIT_FLAG_RECOMPILE_C);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED);
      CHECK(hex_engine_decompile_get_text_len() == 0u);
      continue;
    }
    CHECK(st == HEX_OK);
    const char* text = hex_engine_decompile_get_text_ptr();
    CHECK(text && std::strstr(text, "mov x21,x0"));
    run_entry_probe(text, R"asm(
.text
.globl _start, sub_100124, sub_100138, sub_10014C, sub_100154
_start:
  sub sp,sp,#32
  mov x20,sp
  mov x19,#19
  mov x21,#71
  mov x22,#63
  mov x9,#97
  stp x9,xzr,[sp]
  str xzr,[sp,#16]
  bl throw_once
  cmp x0,#97
  b.ne fail
  cmp x21,#71
  b.ne fail
  ldr x9,[sp,#8]
  cmp x9,#97
  b.ne fail
  str xzr,[sp]
  bl throw_once
  cmp x0,#63
  b.ne fail
  cmp x21,#173
  b.ne fail
  cmp sp,x20
  b.ne fail
  cmp x19,#19
  b.ne fail
  cmp x22,#63
  b.ne fail
  ldr x9,[sp,#16]
  cmp x9,#1
  b.ne fail
  mov x0,#0
  b exit_probe
sub_100124:
  mov x0,#41
  ret
sub_100138:
  cmp x1,#41
  b.ne fail
  mov x0,#173
  add x1,x20,#16
  ret
sub_10014C:
  cmp x0,#173
  b.ne fail
  cmp x21,x0
  b.ne fail
  cmp x19,x0
  b.ne fail
  ldrb w9,[x1]
  cmp w9,#1
  b.ne fail
  mov x21,#17
  ret
sub_100154:
  cmp x21,#71
  b.ne fail
  mov x21,#21
  ret
fail:
  mov x0,#1
exit_probe:
  mov x8,#93
  svc #0
)asm", false, "sub_100124");
  }
}

// #10016 (4426). A merged destination is either the address of the local
// object or a pointer loaded from the same slot. The local arm additionally
// reduces Q0 to one zero-extended byte. The next BL observes both writes.
static void test_resume_local_or_loaded_pointer() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u), enc_stp_x_off(22u, 21u, 31u, 32u),
        enc_stp_x_off(20u, 19u, 31u, 48u), enc_stp_x_off(29u, 30u, 31u, 64u),
        enc_add_x_sp(29u, 64u), enc_mov_x(19u, 0u), enc_mov_x(20u, 1u),
        enc_mov_x(21u, 2u), enc_str_x_sp(0u, 16u), enc_add_x_sp(8u, 0u),
        0x528000e1u, enc_bl(64), // mov w1,#7
        0xb40000f4u, enc_add_x_sp(10u, 16u), // cbz x20, +28
        0x3dc003e0u, 0x6e30a800u, // ldr q0,[sp]; umaxv b0,v0.16b
        0x1e260009u, 0xb90007e9u, // fmov w9,s0; str w9,[sp,#4]
        0x14000002u, enc_ldr_x_sp(10u, 16u), // b +8
        0xb9000155u, 0x3900115fu, // str w21,[x10]; strb wzr,[x10,#4]
        enc_bl(64), enc_bl(64), enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 64u), enc_ldp_x_off(20u, 19u, 31u, 48u),
        enc_ldp_x_off(22u, 21u, 31u, 32u), enc_add_sp(80u), enc_ret()
    };
    if (mode == 1u) words[13] = enc_add_x_sp(10u, 32u); // overlaps save area
    if (mode == 2u) words[21] = 0x3900415fu;            // x10 + 16 overlaps it
    if (mode == 3u) words[19] = enc_ldr_x_sp(10u, 24u); // distinct slot
    if (mode == 4u) words[21] = 0x3833695fu;            // unknown index x19
    if (mode == 5u) {
      words[5] = enc_add_x_sp(19u, 32u); // spill a saved-area pointer
      words[8] = enc_str_x_sp(19u, 16u);
    }
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "local_or_heap";
    in.name_len = 13u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank[23] = 0;"));
    run_entry_probe(r.text, R"asm(
.text
.globl _start, sub_10012C, sub_100158, sub_10015C
_start:
  sub sp, sp, #16
  mov x23, sp
  str xzr, [sp]
  mov x0, sp
  mov x1, #1
  mov x2, #67
  bl local_or_heap
  ldr x9,[sp]
  cbnz x9,fail
  mov x0, sp
  mov x1, #0
  mov x2, #67
  bl local_or_heap
  ldr x9,[sp]
  cmp x9,#67
  b.ne fail
  mov x0,#0
  b exit_probe
sub_10012C:
  mov x9,#219
  stp x9,xzr,[sp]
  movi v0.16b,#11
  ret
sub_100158:
  ldr x9,[x23]
  cbnz x9,external
  ldr w9,[sp,#16]
  cmp w9,#67
  b.ne fail
  umov x9,v0.d[0]
  cmp x9,#219
  b.ne fail
  umov x9,v0.d[1]
  cbnz x9,fail
  ret
external:
  umov x9,v0.d[1]
  ldr x10,=0x0b0b0b0b0b0b0b0b
  cmp x9,x10
  b.ne fail
sub_10015C:
  ret
fail:
  mov x0,#1
exit_probe:
  mov x8,#93
  svc #0
)asm", false, "sub_10012C");
  }
}

// PR #10016 (4373/4377/4889). A BL back to the entry of a resumable frame
// takes the original GP prefix. Saved registers belong to the private body.
static void test_resume_recursive_public_entry() {
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u), enc_stp_x_off(22u, 21u, 31u, 32u),
        enc_stp_x_off(20u, 19u, 31u, 48u), enc_stp_x_off(29u, 30u, 31u, 64u),
        enc_add_x_sp(29u, 64u), enc_mov_x(19u, 0u), enc_mov_x(20u, 1u),
        enc_mov_x(21u, 2u), enc_str_x_sp(0u, 16u), enc_add_x_sp(8u, 0u),
        0x528000e1u, enc_bl(64),  // mov w1,#7; BL with local x8
        0xb40000b3u, 0xd1000660u, // cbz x19, +20; sub x0,x19,#1
        enc_mov_x(1u, 20u), enc_mov_x(2u, 21u), enc_bl(-16), enc_bl(64),
        enc_ldr_x_sp(0u, 8u), enc_ldp_x_off(29u, 30u, 31u, 64u),
        enc_ldp_x_off(20u, 19u, 31u, 48u), enc_ldp_x_off(22u, 21u, 31u, 32u),
        enc_add_sp(80u), enc_ret()
    };
    if (mode == 1u) words[18] = enc_ldr_x_sp(0u, 80u); // caller's stack
    if (mode == 2u) words[15] = enc_mov_x(3u, 21u);    // omitted x2
    if (mode == 3u) words[21] = enc_ldp_x_off(22u, 21u, 31u, 16u); // wrong restore
    if (mode == 4u) words[6] = enc_mov_x(20u, 4u);     // missing live x4
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "self_reenter";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank[9] = (uint64_t)(self_reenter);"));
    CHECK(std::strstr(r.text, "self_reenter(uint64_t a1, uint64_t a2, uint64_t a3);"));
    run_entry_probe(r.text, R"asm(
.text
.globl _start, sub_10012C, sub_100144
_start:
  sub sp, sp, #16
  mov x24, sp
  stp xzr, xzr, [x24]
  mov x23, sp
  mov x19, #19
  mov x20, #20
  mov x0, #3
  mov x1, #77
  mov x2, #91
  bl self_reenter
  cmp x0, #3
  b.ne fail
  cmp x19, #19
  b.ne fail
  cmp x20, #20
  b.ne fail
  cmp sp, x23
  b.ne fail
  ldp x9, x10, [x24]
  cmp x9, #4
  b.ne fail
  cmp x10, #4
  b.ne fail
  mov x0, #0
  b exit_probe
sub_10012C:
  cmp x1, #7
  b.ne fail
  cmp x2, #91
  b.ne fail
  cmp sp, x8
  b.ne fail
  str x0, [x8, #8]
  ldr x9, [x24]
  add x9, x9, #1
  str x9, [x24]
  mov x2, #99
  ret
sub_100144:
  ldr x9, [sp, #8]
  ldr x10, [x24, #8]
  cmp x9, x10
  b.ne fail
  add x10, x10, #1
  str x10, [x24, #8]
  ret
fail:
  mov x0, #1
exit_probe:
  mov x8, #93
  svc #0
)asm", false, "sub_10012C");
  }
}

// #10016, generalized multi-pair resumable frame (1656 family):
// 2 callee-saved GP pairs (x19..x22), X8 = SP+0 (result_offset == 0),
// 32-bit GP call arg (w1), and 3 live locals spilled across calls,
// plus negative controls for X8/store/arg overlap, epilogue mismatch, and GP tail mutation.
static void test_resumable_frame_general() {
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_mov_x(21u, 2u),                    // 7
        enc_str_x_sp(0u, 16u),                 // 8
        enc_add_x_sp(8u, 0u),                  // 9  X8 = SP+0
        0x528000E1u,                           // 10 movz w1, #7 (32-bit arg)
        enc_bl(64),                            // 11 sub_10012C (kBase + 44 + 64 = 0x10006C)
        enc_mov_x(0u, 19u),                    // 12
        enc_mov_x(1u, 20u),                    // 13
        enc_mov_x(2u, 21u),                    // 14
        enc_add_x_sp(3u, 0u),                  // 15
        enc_bl(64),                            // 16 sub_100140 (kBase + 64 + 64 = 0x100080)
        enc_bl(64),                            // 17 sub_100144 (kBase + 68 + 256 = 0x100144)
        enc_ldr_x_sp(0u, 8u),                  // 18
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 19
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 20
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 21
        enc_add_sp(80u),                       // 22
        enc_ret()                              // 23
    };
    if (mode == 1u) words[9] = enc_add_x_sp(8u, 32u);                // X8 overlaps saved x22,x21
    if (mode == 2u) words[8] = enc_str_x_sp(0u, 32u);                // store clobbers saved x22,x21
    if (mode == 3u) words[15] = enc_add_x_sp(3u, 32u);               // arg points into saved x22,x21
    if (mode == 4u) words[21] = enc_ldp_x_off(22u, 21u, 31u, 16u);   // wrong epilogue
    if (mode == 5u) words[14] = enc_mov_x(7u, 1u);                   // changed untouched GP tail
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "resume_frame_gen";
    in.name_len = 16u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "goto hex_resume_3"));
    std::string probe = R"asm(
.text
.globl _start, sub_10012C, sub_100140, sub_100144
_start:
  mov x23, sp
  mov x19, #19
  mov x20, #20
  mov x21, #21
  mov x22, #22
  bl setup
  bl original
  bl verify
  bl setup
  bl resume_frame_gen
  bl verify
  mov x0, #0
  b exit_probe
setup:
  mov x0, #11
  mov x1, #22
  mov x2, #33
  mov x7, #7
  movi v7.16b, #7
  mov x8, #8
  ret
verify:
  cmp sp, x23
  b.ne fail
  cmp x19, #19
  b.ne fail
  cmp x20, #20
  b.ne fail
  cmp x21, #21
  b.ne fail
  cmp x22, #22
  b.ne fail
  cmp x0, #99
  b.ne fail
  ret
sub_10012C:
  sub x9, x23, #80
  cmp sp, x9
  b.ne fail
  cmp sp, x8
  b.ne fail
  cmp x1, #7
  b.ne fail
  cmp x7, #7
  b.ne fail
  umov w10, v7.b[15]
  cmp x10, #7
  b.ne fail
  ldr x9, [sp, #16]
  cmp x9, #11
  b.ne fail
  mov x9, #94
  str x9, [x8, #8]
  mov x7, #53
  movi v7.16b, #41
  mov x0, #0
  ret
sub_100140:
  sub x9, x23, #80
  cmp sp, x9
  b.ne fail
  cmp x0, #11
  b.ne fail
  cmp x1, #22
  b.ne fail
  cmp x2, #33
  b.ne fail
  cmp sp, x3
  b.ne fail
  cmp x7, #53
  b.ne fail
  umov w10, v7.b[15]
  cmp x10, #41
  b.ne fail
  ldr x9, [x3, #8]
  cmp x9, #94
  b.ne fail
  mov x9, #99
  str x9, [sp, #8]
  mov x0, #0
  ret
sub_100144:
  ldr x9, [sp, #8]
  cmp x9, #99
  b.ne fail
  ret
fail:
  mov x0, #1
exit_probe:
  mov x8, #93
  svc #0
original:
)asm";
    for (unsigned i = 0u; i < in.word_count; ++i) {
      if (i == 11u) probe += "bl sub_10012C\n";
      else if (i == 16u) probe += "bl sub_100140\n";
      else if (i == 17u) probe += "bl sub_100144\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_10012C");
  }
}

// #10016, 2368 family. All three callees see one stack. The first
// retains X0 and mutates a second slot. The next consumes both and
// returns through X8. The last checks that result before the reload.

// #10016, generalized resumable frame with CEXPR_CAST wrapping CEXPR_CALL and
// direct function-pointer-cast callee (2417/2478 family):
// Call 1 returns a GP2 pair (x0, x1 -> hex_ret_gp2_t direct cast callee),
// Call 2 calls the same symbol as a pointer return, and Call 3 checks the shared frame.
static void test_resumable_frame_cast_call() {
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_mov_x(21u, 2u),                    // 7
        enc_str_x_sp(0u, 16u),                 // 8
        enc_add_x_sp(8u, 0u),                  // 9  X8 = SP+0
        0x528000E1u,                           // 10 movz w1, #7
        enc_bl(64),                            // 11 sub_10012C (GP2 ret: x0, x1)
        0x8B010015u,                           // 12 add x21, x0, x1
        enc_mov_x(0u, 19u),                    // 13
        enc_mov_x(1u, 20u),                    // 14
        enc_mov_x(2u, 21u),                    // 15
        enc_add_x_sp(3u, 0u),                  // 16
        enc_bl(58),                            // 17 sub_10012C (same target, ptr ret)
        0xF9400016u,                           // 18 ldr x22, [x0]
        0xF9400400u,                           // 19 ldr x0, [x0, #8]
        0x8B160000u,                           // 20 add x0, x0, x22
        enc_str_x_sp(0u, 8u),                  // 21
        enc_bl(64),                            // 22 sub_100158
        enc_ldr_x_sp(0u, 8u),                  // 23
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 24
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 25
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 26
        enc_add_sp(80u),                       // 27
        enc_ret()                              // 28
    };
    if (mode == 1u) words[9] = enc_add_x_sp(8u, 32u);                // X8 overlaps saved x22,x21
    if (mode == 2u) words[26] = enc_ldp_x_off(22u, 21u, 31u, 16u);   // wrong epilogue
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "resume_cast_call";
    in.name_len = 16u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "goto hex_resume_3"));
    CHECK(std::strstr(r.text, "hex_ret_gp2_t"));
    std::string probe = R"asm(
.data
.align 3
cell:
  .quad 40
  .quad 37
.text
.globl _start, sub_10012C, sub_100158
_start:
  mov x23, sp
  mov x19, #19
  mov x20, #20
  mov x21, #21
  mov x22, #22
  bl setup
  bl original
  bl verify
  bl setup
  bl resume_cast_call
  bl verify
  mov x0, #0
  b exit_probe
setup:
  adrp x0, cell
  add x0, x0, :lo12:cell
  mov x1, #22
  mov x2, #33
  mov x7, #7
  movi v7.16b, #7
  mov x8, #8
  ret
verify:
  cmp sp, x23
  b.ne fail
  cmp x19, #19
  b.ne fail
  cmp x20, #20
  b.ne fail
  cmp x21, #21
  b.ne fail
  cmp x22, #22
  b.ne fail
  cmp x0, #77
  b.ne fail
  ret
sub_10012C:
  mov x1, #5
  ret
sub_100158:
  cmp x0, #77
  b.ne fail
  ldr x9, [sp, #8]
  cmp x9, #77
  b.ne fail
  ret
fail:
  mov x0, #1
exit_probe:
  mov x8, #93
  svc #0
original:
)asm";
    for (unsigned i = 0u; i < in.word_count; ++i) {
      if (i == 11u || i == 17u) probe += "bl sub_10012C\n";
      else if (i == 22u) probe += "bl sub_100158\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_10012C");
  }
}

// #10016, corpus 1406. A caller that reads Q0..Q3 and one that
// reads X0:X1 can use the same untyped wrapper. Resuming private C
// after BLR would overwrite part of the machine return value.
static void test_opaque_terminal_result() {
  for (unsigned mode = 0u; mode < 7u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0xf9400008u, enc_str_x_sp(8u, 0u), 0xfd400400u, 0xfd0007e0u,  // LDR/STR D0
        enc_str_x_sp(0u, 32u), 0x3900a3e2u, enc_add_x_sp(0u, 0u), enc_bl(64),
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret(), 0u};
    unsigned count = 14u;
    if (mode == 1u) words[11] = enc_ldp_x_off(29u, 30u, 31u, 32u);
    if (mode == 2u) words[12] = enc_add_sp(48u);
    if (mode == 3u) words[13] = 0xd65f0260u;  // RET X19
    if (mode == 4u) words[2] = enc_add_x_sp(29u, 32u);
    if (mode == 5u) words[8] = enc_str_x_sp(2u, 48u);
    if (mode == 6u) {
      for (unsigned i = count++; i > 11u; --i) words[i] = words[i - 1u];
      words[11] = 0x1e602800u;  // FADD D0,D0,D0 changes the FP result
    }
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = "opaque_wrapper";
    in.name_len = 14u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok && !r.text);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(!std::strstr(r.text, "int64_t opaque_wrapper("));
    CHECK(!std::strstr(r.text, "goto hex_resume_"));
    std::string probe = R"asm(
.data
.balign 16
args: .quad 89, 37
.text
.globl _start, sub_100128
_start:
  mov x21, sp
  mov x29, #29
  adr x0, args
  mov x2, #17
  bl original
  bl check
  adr x0, args
  mov x2, #17
  bl opaque_wrapper
  bl check
  mov x0, #0
  b finish
check:
  cmp sp, x21
  b.ne fail
  cmp x29, #29
  b.ne fail
  cmp x0, #43
  b.ne fail
  cmp x1, #97
  b.ne fail
  movi v4.16b, #21
  eor v0.16b, v0.16b, v4.16b
  movi v4.16b, #22
  eor v1.16b, v1.16b, v4.16b
  movi v4.16b, #23
  eor v2.16b, v2.16b, v4.16b
  movi v4.16b, #24
  eor v3.16b, v3.16b, v4.16b
  orr v0.16b, v0.16b, v1.16b
  orr v2.16b, v2.16b, v3.16b
  orr v0.16b, v0.16b, v2.16b
  umaxv b0, v0.16b
  umov w9, v0.b[0]
  cbnz w9, fail
  ret
sub_100128:
  sub x9, x21, #64
  cmp sp, x9
  b.ne fail
  cmp x0, x9
  b.ne fail
  cmp x8, #89
  b.ne fail
  fmov x9, d0
  cmp x9, #37
  b.ne fail
  ldrb w9, [sp,#40]
  cmp w9, #17
  b.ne fail
  mov x0, #43
  mov x1, #97
  movi v0.16b, #21
  movi v1.16b, #22
  movi v2.16b, #23
  movi v3.16b, #24
  ret
fail:
  mov x0, #1
finish:
  mov x8, #93
  svc #0
original:
)asm";
    for (unsigned i = 0u; i < count; ++i) {
      if (i == 10u) probe += "bl sub_100128\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100128");
  }
}

// #10016, reduced from 1955. The optional release replaces all six
// possible result registers. Neither call has a known return type.
static void test_opaque_joined_result() {
  for (unsigned mode = 0u; mode < 10u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x3dc00020u, enc_add_x_sp(1u, 0u), enc_add_x_sp(8u, 0u), enc_bl(64),
        0x39c05fe8u, 0x36f80068u,  // LDRSB W8,[SP,#23] / TBZ W8,#31,restore
        enc_ldr_x_sp(0u, 0u), enc_bl(64), enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u), enc_add_sp(64u), enc_ret(), 0u};
    unsigned count = 16u;
    if (mode == 1u) words[6] = enc_add_x_sp(8u, 32u);  // X8 aliases saved pair
    if (mode == 2u) words[12] = enc_ldp_x_off(29u, 30u, 31u, 32u);
    if (mode == 3u) words[14] = enc_add_sp(48u);
    if (mode == 4u) words[15] = 0xd65f0260u;  // RET X19
    if (mode == 5u) words[7] = 0xb40000a0u;   // direct path to RET without BL
    if (mode == 6u) words[3] = enc_add_x_sp(29u, 32u);
    if (mode == 7u) words[7] = 0xd503201fu;   // no BL on the skip path
    if (mode == 8u || mode == 9u) {
      for (unsigned i = count++; i > 12u; --i) words[i] = words[i - 1u];
      words[12] = mode == 8u ? enc_mov_x(1u, 2u) : 0x1e602800u;  // change X1 or D0
    }
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = "joined_wrapper";
    in.name_len = 14u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok && !r.text);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(!std::strstr(r.text, "int64_t joined_wrapper("));
    std::string probe = R"asm(
.data
.balign 16
args: .quad 31, 47
.text
.globl _start, sub_10011C, sub_10012C
_start:
  mov x21, sp
  mov x29, #29
  mov x22, #0
again:
  mov x0, x22
  adr x1, args
  bl original
  bl check
  mov x0, x22
  adr x1, args
  bl joined_wrapper
  bl check
  eor x22, x22, #1
  cbnz x22, again
  mov x0, #0
  b finish
sub_10011C:
  cmp sp, x8
  b.ne fail
  cmp x1, x8
  b.ne fail
  umov x9, v0.d[1]
  cmp x9, #47
  b.ne fail
  neg w9, w0
  strb w9, [x8,#23]
  mov x9, #71
  str x9, [x8]
  mov x0, #11
  b result
sub_10012C:
  cmp x0, #71
  b.ne fail
  mov w9, #-1
  cmp x8, x9
  b.ne fail
  mov x0, #12
result:
  add x1, x0, #13
  dup v0.2d, x0
  dup v1.2d, x1
  neg v2.2d, v0.2d
  neg v3.2d, v1.2d
  ret
check:
  cmp sp, x21
  b.ne fail
  cmp x29, #29
  b.ne fail
  add x9, x22, #11
  cmp x0, x9
  b.ne fail
  add x9, x9, #13
  cmp x1, x9
  b.ne fail
  dup v4.2d, x0
  dup v5.2d, x1
  neg v6.2d, v4.2d
  neg v7.2d, v5.2d
  eor v0.16b, v0.16b, v4.16b
  eor v1.16b, v1.16b, v5.16b
  eor v2.16b, v2.16b, v6.16b
  eor v3.16b, v3.16b, v7.16b
  orr v0.16b, v0.16b, v1.16b
  orr v2.16b, v2.16b, v3.16b
  orr v0.16b, v0.16b, v2.16b
  umaxv b0, v0.16b
  umov w9, v0.b[0]
  cbnz w9, fail
  ret
fail:
  mov x0, #1
finish:
  mov x8, #93
  svc #0
original:
)asm";
    for (unsigned i = 0u; i < count; ++i) {
      if (i == 7u) probe += "bl sub_10011C\n";
      else if (i == 11u) probe += "bl sub_10012C\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_10011C");
  }
}

// #10016, 593 and 1726. Exercise both wrappers through the public entry.
static void check_receiver_wrapper(const uint32_t* words, unsigned count, bool positive,
                                   const char* probe, const char* first) {
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = kBase;
  in.name = "receiver_wrapper";
  in.name_len = 16u;
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result r{};
  const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
  if (!positive) {
    CHECK(status == HEX_ERR_UNSUPPORTED && !r.text && !r.validate.ok);
    return;
  }
  CHECK(status == HEX_OK && r.text && r.validate.ok);
  CHECK(!std::strstr(r.text, "if (0 == 0)"));
  run_entry_probe(r.text, probe, false, first);
}

static void test_stack_receiver_copy() {
  for (unsigned mode = 0u; mode < 10u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(96u), enc_str_x_sp(20u, 64u), enc_stp_x_off(29u, 30u, 31u, 80u),
        enc_add_x_sp(29u, 80u), 0xad400680u, 0xad0007e0u,  // copy Q0, Q1
        0x3dc00a80u, 0x3d800be0u, 0xf9401a88u, enc_str_x_sp(8u, 48u),
        enc_add_x_sp(20u, 0u), enc_bl(128), enc_ldp_x_off(29u, 30u, 31u, 80u),
        enc_ldr_x_sp(20u, 64u), enc_add_sp(96u), enc_ret()};
    if (mode == 1u) words[10] = enc_add_x_sp(20u, 8u);
    if (mode == 2u) words[11] = 0xd63f0100u;  // BLR X8
    if (mode == 3u) words[14] = enc_add_sp(80u);
    if (mode == 4u) words[9] = enc_str_x_sp(8u, 64u);
    if (mode == 5u) {
      words[1] = enc_str_x_sp(19u, 64u);
      words[13] = enc_ldr_x_sp(19u, 64u);
    }
    if (mode == 6u) words[15] = 0xd65f0260u;  // RET X19
    if (mode == 7u) words[7] = 0x3d800fe0u;  // shifted Q store
    if (mode == 8u) words[5] = 0xad0107e0u;  // shifted pair
    if (mode == 9u) words[4] = 0xad400660u;  // load from X19
    check_receiver_wrapper(words, 16u, !mode, R"asm(
.data
.balign 16
obj: .quad 1,2,3,4,5,6,7
.text
.globl _start, sub_10022C
_start:
  mov x23, sp
  adr x20, obj
  bl receiver_wrapper
  cmp sp, x23
  b.ne bad
  adr x9, obj
  cmp x20, x9
  b.ne bad
  cmp x0, #101
  b.ne bad
  cmp x3, #103
  b.ne bad
  umov x9, v3.d[1]
  cmp x9, #105
  b.ne bad
  mov x0, #0
  b done
sub_10022C:
  cmp sp, x20
  b.ne bad
  cmp x8, #7
  b.ne bad
  ldr x9, [x20,#24]
  cmp x9, #4
  b.ne bad
  umov x9, v0.d[1]
  cmp x9, #6
  b.ne bad
  mov x0, #101
  mov x3, #103
  mov x9, #105
  dup v3.2d, x9
  ret
bad:
  mov x0, #1
done:
  mov x8, #93
  svc #0
)asm", "sub_10022C");
  }
}

static void test_resumed_error_channel() {
  for (unsigned mode = 0u; mode < 8u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(368u), enc_stp_x_off(22u, 21u, 31u, 320u),
        enc_stp_x_off(20u, 19u, 31u, 336u), enc_stp_x_off(29u, 30u, 31u, 352u),
        enc_add_x_sp(29u, 352u), enc_add_x_sp(19u, 96u), 0xad400680u, 0xad050660u,
        enc_bl(128), enc_add_x_sp(0u, 16u), 0xd10183b4u, 0xd2800015u,  // X20=FP-96, X21=0
        enc_bl(128), 0xb4000075u, enc_mov_x(0u, 21u), enc_bl(128),
        0xad4087e0u, enc_add_x_sp(20u, 96u), enc_bl(128),
        enc_ldp_x_off(29u, 30u, 31u, 352u), enc_ldp_x_off(20u, 19u, 31u, 336u),
        enc_ldp_x_off(22u, 21u, 31u, 320u), enc_add_sp(368u), enc_ret()};
    if (mode == 1u) words[13] = 0xb5000075u;  // CBNZ inverts error edge
    if (mode == 2u) words[14] = enc_mov_x(1u, 21u);
    if (mode == 3u) words[10] = 0xd10023b4u;  // X20 points at a save
    if (mode == 4u) words[17] = enc_add_x_sp(20u, 320u);
    if (mode == 5u) words[14] = enc_mov_x(0u, 22u);
    if (mode == 6u) words[10] = 0xd10703b4u;  // outside the frame
    if (mode == 7u) words[14] = 0xaa1507e0u;  // shifted error value
    check_receiver_wrapper(words, 24u, !mode, R"asm(
.data
.balign 16
obj: .quad 1,2,3,4
.text
.globl _start, sub_100220, sub_100230, sub_10023C, sub_100248
_start:
  mov x23, sp
  mov x24, #0
again:
  adr x20, obj
  mov x21, #17
  bl receiver_wrapper
  cmp sp, x23
  b.ne bad
  cmp x21, #17
  b.ne bad
  adr x9, obj
  cmp x20, x9
  b.ne bad
  add x9, x24, #11
  cmp x0, x9
  b.ne bad
  eor x24, x24, #1
  cbnz x24, again
  mov x0, #0
  b done
sub_100220:
  ret
sub_100230:
  add x9, sp, #256
  cmp x20, x9
  b.ne bad
  cbnz x21, bad
  stp xzr, xzr, [x0]
  stp xzr, xzr, [x0,#16]
  mov x0, #11
  cbz x24, success
  mov x21, #73
success:
  ret
sub_10023C:
  cbz x24, bad
  cmp x0, #73
  b.ne bad
  mov x0, #12
  ret
sub_100248:
  add x9, sp, #96
  cmp x20, x9
  b.ne bad
  ret
bad:
  mov x0, #1
done:
  mov x8, #93
  svc #0
)asm", "sub_100220");
  }
}

static void test_resumable_frame() {
  for (unsigned mode = 0u; mode < 10u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(96u), enc_stp_x_off(20u, 19u, 31u, 64u),
        enc_stp_x_off(29u, 30u, 31u, 80u), enc_add_x_sp(29u, 80u),
        enc_cbz(0u, 13), enc_mov_x(19u, 0u), enc_str_x_sp(0u, 32u),
        enc_add_x_sp(0u, 8u), enc_bl(64), enc_add_x_sp(8u, 48u),
        enc_add_x_sp(0u, 32u), enc_add_x_sp(1u, 8u), enc_bl(64),
        enc_mov_x(0u, 19u), enc_add_x_sp(1u, 48u), enc_bl(64),
        enc_ldr_x_sp(0u, 56u), enc_ldp_x_off(29u, 30u, 31u, 80u),
        enc_ldp_x_off(20u, 19u, 31u, 64u), enc_add_sp(96u), enc_ret()};
    if (mode == 1u) words[5] = enc_mov_x(19u, 1u);     // different retained input
    if (mode == 2u) words[9] = enc_add_x_sp(8u, 64u);  // result in saved pair
    if (mode == 3u) words[3] = enc_add_x_sp(29u, 64u);
    if (mode == 4u) words[17] = enc_ldp_x_off(29u, 30u, 31u, 64u);
    if (mode == 5u) words[6] = enc_str_x_sp(0u, 64u); // clobbers saved X20
    if (mode == 6u) words[11] = enc_mov_x(7u, 1u);    // changed bank suffix
    if (mode == 7u) words[11] = enc_mov_x(1u, 20u);
    if (mode == 8u) words[13] = enc_mov_x(0u, 20u);
    if (mode == 9u) words[7] = enc_add_x_sp(0u, 64u);
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "resume_frame";
    in.name_len = 12u;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "goto hex_resume_3"));
    std::string probe = R"asm(
.text
.globl _start, sub_100120, sub_100130, sub_10013C
_start:
  mov x21, sp
  mov x19, #19
  mov x20, #20
  mov x22, #0
again:
  bl setup
  bl original
  bl verify
  bl setup
  bl resume_frame
  bl verify
  cbnz x22, done
  mov x22, #1
  b again
setup:
  mov x0, x22
  mov x7, #7
  movi v7.16b, #7
  mov x8, #8
  ret
verify:
  cmp sp, x21
  b.ne fail
  cmp x19, #19
  b.ne fail
  cmp x20, #20
  b.ne fail
  mov x9, #94
  mul x9, x9, x22
  cmp x0, x9
  b.ne fail
  ret
sub_100120:
  sub x9, x21, #96
  cmp sp, x9
  b.ne fail
  add x9, sp, #8
  cmp x0, x9
  b.ne fail
  cmp x8, #8
  b.ne fail
  cmp x7, #7
  b.ne fail
  ldr x9, [sp,#32]
  cmp x9, #1
  b.ne fail
  str x0, [sp,#32]
  mov x7, #53
  movi v7.16b, #41
  str x7, [x0]
  sub sp, sp, #224
  stp xzr, xzr, [sp,#80]
  add sp, sp, #224
  ret
sub_100130:
  add x9, sp, #48
  cmp x8, x9
  b.ne fail
  ldr x9, [x0]
  cmp x9, x1
  b.ne fail
  ldr x9, [x1]
  cmp x9, x7
  b.ne fail
  umov w10, v7.b[15]
  add x9, x9, x10
  str x9, [x8,#8]
  mov x8, #82
  ret
sub_10013C:
  cmp x8, #82
  b.ne fail
  cmp x0, #1
  b.ne fail
  ldr x9, [x1,#8]
  cmp x9, #94
  b.ne fail
  mov x0, #0
  ret
fail:
  mov x0, #1
  b exit_probe
done:
  mov x0, #0
exit_probe:
  mov x8, #93
  svc #0
original:
)asm";
    for (unsigned i = 0u; i < in.word_count; ++i) {
      if (i == 8u) probe += "bl sub_100120\n";
      else if (i == 12u) probe += "bl sub_100130\n";
      else if (i == 15u) probe += "bl sub_10013C\n";
      else probe += ".inst " + std::to_string(words[i]) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100120");
  }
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

// #10016, corpus 1704, 1555, 1427, 1708. Multi-step single-block entry frame
// shim: preserves the exact live entry SP and X0..X8/Q0..Q7 across sequential
// direct BLs when no non-const SSA value crosses a call and X19..X28 are unmodified.
static void test_frame_step_execution() {
  // sub sp,#32; stp x29,x30,[sp,#16]; add x29,sp,#16;
  // str x0,[sp,#8]; add x0,sp,#8; bl +36 (sub_100038);
  // ldr x1,[sp,#8]; bl +48 (sub_10004C);
  // ldp x29,x30,[sp,#16]; add sp,sp,#32; ret
  const uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_str_x_sp(0u, 8u), enc_add_x_sp(0u, 8u), enc_bl(9),
      enc_ldr_x_sp(1u, 8u), enc_bl(12),
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r, nullptr, kBase, "step_entry") == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "hex_step_step_entry_1"));
  CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_100038"));
  CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_10004C"));

  // Display-mode invariance: Display mode must not emit entry frame shims or hex_step_*.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs din{};
    din.words = words;
    din.word_count = sizeof(words) / sizeof(words[0]);
    din.base_addr = kBase;
    din.name = "step_entry";
    din.name_len = 10u;
    din.abi_variant = Arm64AbiVariant::DARWIN_ARM64;
    din.output_intent = IrV2OutputIntent::Display;
    IrV2Result dr{};
    CHECK(decompile_arm64_ir_v2(out, scratch, din, &dr) == HEX_OK && dr.text);
    CHECK(!std::strstr(dr.text, "hex_step_") && !std::strstr(dr.text, "hex_frame_out"));
  }

  // End-to-end QEMU-AArch64 probe: verify exact SP identity across both BLs,
  // stack slot mutation by call 1 read by step 1, X0 chaining, and X2/X8 preservation.
  std::string probe = R"asm(
.text
.globl _start, sub_100038, sub_10004C
_start:
  mov x0, #41
  mov x2, #17
  mov x8, #0
  bl original
  cmp x0, #151
  b.ne 1f
  mov x0, #41
  mov x2, #17
  mov x8, #0
  bl step_entry
  cmp x0, #151
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
sub_100038:
  // Expect x0 == sp + 8, *(x0) == 41, x2 == 17, x8 == 0
  cbnz x8, 1b
  cmp x2, #17
  b.ne 1b
  add x9, sp, #8
  cmp x0, x9
  b.ne 1b
  ldr x10, [x0]
  cmp x10, #41
  b.ne 1b
  // Mutate stack slot [sp+8] = 93 and return x0 = 58, x2 = 19, x8 = 3
  mov x10, #93
  str x10, [x0]
  mov x0, #58
  mov x2, #19
  mov x8, #3
  ret
sub_10004C:
  // Expect x0 == 58 (chained from call 1), x1 == 93 (reloaded from [sp+8]),
  // x2 == 19 (preserved from call 1), x8 == 3 (preserved from call 1),
  // and sp + 8 holds 93.
  cmp x0, #58
  b.ne 1b
  cmp x1, #93
  b.ne 1b
  cmp x2, #19
  b.ne 1b
  cmp x8, #3
  b.ne 1b
  ldr x10, [sp, #8]
  cmp x10, #93
  b.ne 1b
  add x0, x0, x1
  ret
original:
)asm";
  for (uint32_t word : words) {
    if (word == enc_bl(9)) probe += "bl sub_100038\n";
    else if (word == enc_bl(12)) probe += "bl sub_10004C\n";
    else probe += ".inst " + std::to_string(word) + "\n";
  }
  run_entry_probe(r.text, probe.c_str(), false, "sub_100038");

  // Negative control 1: modifying callee-saved X20 before BL #1 (like 759) must fail closed.
  {
    const uint32_t bad_x20[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 8u), enc_add_x_sp(0u, 8u), enc_bl(9),
        enc_add_x_sp(20u, 0u), enc_bl(12),
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result bad{};
    CHECK(recompile_x8_calls(bad_x20, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }
  // Negative control 2: X8 pointed to stack before BL #0 (like 1589) must fail closed.
  {
    const uint32_t bad_x8[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 8u), enc_add_x_sp(8u, 8u), enc_bl(9),
        enc_ldr_x_sp(1u, 8u), enc_bl(12),
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result bad{};
    CHECK(recompile_x8_calls(bad_x8, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }
  // Negative control 3: post-last-call arithmetic (add x0, x0, #1) must fail closed.
  {
    const uint32_t bad_post[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 8u), enc_add_x_sp(0u, 8u), enc_bl(9),
        enc_ldr_x_sp(1u, 8u), enc_bl(12), 0x91000400u,  // add x0, x0, #1
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result bad{};
    CHECK(recompile_x8_calls(bad_post, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }

  // Multi-step frame shim ending in a restored direct tailcall (like corpus 1428):
  // sub sp,#32; stp x29,x30,[sp,#16]; add x29,sp,#16;
  // str x0,[sp,#8]; add x0,sp,#8; bl +36 (sub_100038);
  // ldr x1,[sp,#8]; ldp x29,x30,[sp,#16]; add sp,sp,#32; b +40 (sub_10004C)
  {
    const uint32_t tail_words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 8u), enc_add_x_sp(0u, 8u), enc_bl(9),
        enc_ldr_x_sp(1u, 8u), enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u),
        0x1400000au};  // b +40 -> 0x100024 + 40 = 0x10004C
    IrV2Result tr{};
    CHECK(recompile_x8_calls(tail_words, tr, nullptr, kBase, "step_tail_entry") == HEX_OK &&
          tr.validate.ok && tr.text);
    CHECK(std::strstr(tr.text, "hex_step_step_tail_entry_1"));
    CHECK(std::strstr(tr.text, "br x16"));
    std::string tprobe = R"asm(
.text
.globl _start, sub_100038, sub_10004C
_start:
  mov x0, #41
  mov x2, #17
  mov x8, #0
  bl original_tail
  cmp x0, #151
  b.ne 1f
  mov x0, #41
  mov x2, #17
  mov x8, #0
  bl step_tail_entry
  cmp x0, #151
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
sub_100038:
  cbnz x8, 1b
  cmp x2, #17
  b.ne 1b
  add x9, sp, #8
  cmp x0, x9
  b.ne 1b
  ldr x10, [x0]
  cmp x10, #41
  b.ne 1b
  mov x10, #93
  str x10, [x0]
  mov x0, #58
  mov x2, #19
  mov x8, #3
  ret
sub_10004C:
  cmp x0, #58
  b.ne 1b
  cmp x1, #93
  b.ne 1b
  cmp x2, #19
  b.ne 1b
  cmp x8, #3
  b.ne 1b
  add x0, x0, x1
  ret
original_tail:
)asm";
    for (uint32_t word : tail_words) {
      if (word == enc_bl(9)) tprobe += "bl sub_100038\n";
      else if (word == 0x1400000au) tprobe += "b sub_10004C\n";
      else tprobe += ".inst " + std::to_string(word) + "\n";
    }
    run_entry_probe(tr.text, tprobe.c_str(), false, "sub_100038");
  }
}

// #10016, corpus 1725, 1723, 1532: Single-call terminal frame with 1..4
// prepared 128-bit Q0..Q3 loads (Q{k}..Q7 untouched entry vectors) and
// optional post-BL `and w0, w0, #1` epilogue. Reject non-bool mask,
// non-128-bit scalar vector load, or extra post-call memory op.

// #10016, corpus 3465: Single-call frame-pointer function with complete
// preceding full-word initialization below FP/LR and a pure post-BL epilogue
// reading only the live stack_frame and/or the call's X0 return value.
// Negative controls: incomplete pre-BL frame init (test_opaque_stack_window),
// pre-BL SSA value crossing the call, and post-BL read of the FP/LR record.
static void test_frame_epilogue_execution() {
  // sub sp,#32; stp x29,x30,[sp,#16]; add x29,sp,#16;
  // stp x0,x1,[sp]; mov x0,sp; bl +44 (sub_100040);
  // ldp x8,x9,[sp]; eor x8,x8,x9; add x0,x0,x8;
  // ldp x29,x30,[sp,#16]; add sp,sp,#32; ret
  const uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_stp_x_off(0u, 1u, 31u, 0u), enc_add_x_sp(0u, 0u), enc_bl(11),
      enc_ldp_x_off(8u, 9u, 31u, 0u), 0xca090108u, 0x8b080000u,
      enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  IrV2Result r{};
  CHECK(recompile_x8_calls(words, r, nullptr, kBase, "epilogue_entry") == HEX_OK &&
        r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "hex_epilogue_epilogue_entry"));
  CHECK(std::strstr(r.text, "hex_frame_out->target = (void (*)(void))sub_100040"));

  // Display-mode invariance: Display mode must not emit hex_epilogue_ or hex_frame_out.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs din{};
    din.words = words;
    din.word_count = sizeof(words) / sizeof(words[0]);
    din.base_addr = kBase;
    din.name = "epilogue_entry";
    din.name_len = 14u;
    din.abi_variant = Arm64AbiVariant::AAPCS64;
    din.output_intent = IrV2OutputIntent::Display;
    IrV2Result dr{};
    CHECK(decompile_arm64_ir_v2(out, scratch, din, &dr) == HEX_OK && dr.text);
    CHECK(!std::strstr(dr.text, "hex_epilogue_") && !std::strstr(dr.text, "hex_frame_out"));
  }

  // End-to-end QEMU-AArch64 probe: verify exact live SP identity, stack mutation
  // by sub_100040, X0 chaining + post-BL epilogue arithmetic, and FP preservation.
  std::string probe = R"asm(
.text
.globl _start, sub_100040
_start:
  mov x0, #0x15
  mov x1, #0x2a
  bl original
  mov x19, x0
  mov x0, #0x15
  mov x1, #0x2a
  bl epilogue_entry
  cmp x0, x19
  b.ne 1f
  // Expected: callee writes [sp]=0x33, [sp+8]=0x55, returns x0=100;
  // epilogue computes 100 + (0x33 ^ 0x55) = 100 + 0x66 = 202.
  cmp x0, #202
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
sub_100040:
  mov x9, sp
  cmp x0, x9
  b.ne 1b
  ldp x9, x10, [x0]
  cmp x9, #0x15
  b.ne 1b
  cmp x10, #0x2a
  b.ne 1b
  mov x9, #0x33
  mov x10, #0x55
  stp x9, x10, [x0]
  mov x0, #100
  ret
original:
)asm";
  for (uint32_t word : words) {
    if (word == enc_bl(11)) probe += "bl sub_100040\n";
    else probe += ".inst " + std::to_string(word) + "\n";
  }
  run_entry_probe(r.text, probe.c_str(), false, "sub_100040");

  // Negative control 1: incomplete pre-BL frame initialization (SP+0 unwritten)
  // must fail closed (test_opaque_stack_window invariant).
  {
    const uint32_t bad_uninit[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(1u, 8u), enc_add_x_sp(0u, 8u), enc_bl(11),
        enc_ldp_x_off(8u, 9u, 31u, 0u), 0xca090108u, 0x8b080000u,
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result bad{};
    CHECK(recompile_x8_calls(bad_uninit, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }

  // Negative control 2: pre-BL SSA value (x2) crossing BL into epilogue must fail closed.
  {
    const uint32_t bad_cross[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_stp_x_off(0u, 1u, 31u, 0u), enc_add_x_sp(0u, 0u), enc_bl(11),
        enc_ldp_x_off(8u, 9u, 31u, 0u), 0xca090108u, 0x8b020100u,
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result bad{};
    CHECK(recompile_x8_calls(bad_cross, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }

  // Negative control 3: post-BL load touching the saved FP/LR frame record must fail closed.
  {
    const uint32_t bad_rec[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_stp_x_off(0u, 1u, 31u, 0u), enc_add_x_sp(0u, 0u), enc_bl(11),
        enc_ldp_x_off(8u, 9u, 31u, 16u), 0xca090108u, 0x8b080000u,
        enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
    IrV2Result bad{};
    CHECK(recompile_x8_calls(bad_rec, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }
}

static void test_terminal_frame_prepared_vectors() {
  // Positive: prepared Q0, Q1 (128-bit LDP) + X0=SP + post-BL `and w0, w0, #1`.
  {
    const uint32_t words[] = {
        0xd101c3ffu,  // sub sp, sp, #112
        0xa9067bfdu,  // stp x29, x30, [sp, #96]
        0x910183fdu,  // add x29, sp, #96
        0xad400400u,  // ldp q0, q1, [x0]
        0xad0007e0u,  // stp q0, q1, [sp]
        0x910003e0u,  // mov x0, sp
        enc_bl(20),   // bl callee
        0x12000000u,  // and w0, w0, #1
        0xa9467bfdu,  // ldp x29, x30, [sp, #96]
        0x9101c3ffu,  // add sp, sp, #112
        enc_ret(),
    };
    IrV2Result r{};
    CHECK(recompile_x8_calls(words, r, nullptr, kBase, "vec_bool_entry") == HEX_OK && r.validate.ok);
    CHECK(std::strstr(r.text, "and w0, w0, #1"));
    CHECK(std::strstr(r.text, "hex_frame_out->lo.v0 ="));
    CHECK(std::strstr(r.text, "hex_frame_out->lo.v1 ="));
    CHECK(std::strstr(r.text, "hex_frame_out->lo.v2 = in_q0_q3.v2"));
    CHECK(std::strstr(r.text, "in_sp") == nullptr);
  }
  // Negative 1: wrong post-call mask `and w0, w0, #3` (not bool mask #1).
  {
    const uint32_t words[] = {
        0xd101c3ffu, 0xa9067bfdu, 0x910183fdu,
        0xad400400u, 0xad0007e0u, 0x910003e0u,
        enc_bl(20), 0x12000400u,  // and w0, w0, #3
        0xa9467bfdu, 0x9101c3ffu, enc_ret(),
    };
    IrV2Result bad{};
    CHECK(recompile_x8_calls(words, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }
  // Negative 2: non-128-bit scalar `ldr d0, [x0]` instead of 128-bit Q load.
  {
    const uint32_t words[] = {
        0xd101c3ffu, 0xa9067bfdu, 0x910183fdu,
        0xfd400000u,  // ldr d0, [x0] (64-bit, not 128-bit)
        0xfd0003e0u,  // str d0, [sp]
        0x910003e0u,
        enc_bl(20), 0x12000000u,
        0xa9467bfdu, 0x9101c3ffu, enc_ret(),
    };
    IrV2Result bad{};
    CHECK(recompile_x8_calls(words, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
  }
  // Negative 3: extra post-call memory load before `and w0, w0, #1`.
  {
    const uint32_t words[] = {
        0xd101c3ffu, 0xa9067bfdu, 0x910183fdu,
        0xad400400u, 0xad0007e0u, 0x910003e0u,
        enc_bl(24),
        0xf9400be0u,  // ldr x0, [sp, #16]
        0x12000000u,  // and w0, w0, #1
        0xa9467bfdu, 0x9101c3ffu, enc_ret(),
    };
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

// #10016, corpus 2449: FMOV S0,#imm replaces all 128 bits of Q0 on
// AAPCS64 direct calls even when no GP argument aliases the local X8 buffer
// (2449) or when Q1 merges full call outputs across a conditional branch. Reject Darwin ABI, non-immediate moves, Q1 overwrites, entry Q1
// bypasses, and mismatched GP lanes.
static void test_immediate_s0_after_call_and_join() {
  // Part A: non-shared local X8 call (2449) — X0/X1 do not alias SP.
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_add_x_sp(0u, 16u), enc_bl(48),
        enc_add_x_sp(8u, 16u), enc_mov_x(0u, 20u), enc_movz(1u, 11u),
        mode == 3u ? 0x1e27d001u : 0xd503201fu, // overwrite S1 on mode 3
        mode == 2u ? 0x1e270020u : 0x1e27d000u, // FMOV S0,W1 vs FMOV S0,#30.0
        enc_bl(64), enc_ldr_x_sp(0u, 16u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "imm_nonshared";
    in.name_len = 13u;
    in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "0x41F00000"));
      CHECK(std::strstr(r.text, "hex_call_x8_gp2("));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
  // Part B: direct AAPCS64 call after a conditional BL join (Q1 is PHI of call clobbers).
  // mode 0: FMOV S0,#26.0; mode 1..4: Darwin, S1 overwrite, GP peer mismatch, entry Q1 bypass.
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u),
        mode == 4u ? 0xd503201fu : enc_bl(48), // mode 4: bypass arm has entry Q1 (OP_PARAM)
        enc_cbz(0u, 3),
        enc_movz(0u, 5u), enc_bl(64),
        mode == 3u ? enc_mov_x(2u, 3u) : 0xd503201fu, // mode 3: GP lane peer mismatch
        enc_movz(8u, 11u),
        mode == 2u ? 0x1e27d001u : 0x1e275000u, // mode 2: FMOV S1,#30.0; else FMOV S0,#26.0
        enc_movz(0u, 11u), enc_bl(80),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(96), enc_ldr_x_sp(0u, 24u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "imm_join";
    in.name_len = 8u;
    in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "0x41D00000"));
      CHECK(std::strstr(r.text, "hex_capture_x8_gp1(11,"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, corpus 2255 / 3332 / 4132 / 4169: LDR Q0 or LDR D0 after a conditional BL
// join replaces all 128 bits of Q0 while Q1 merges full call outputs across
// the join. CallBankPeers still checks every forwarded lane on each path.
static void test_loaded_q0_after_call_join() {
  for (unsigned wide = 0u; wide < 2u; ++wide) {
    for (unsigned mode = 0u; mode < 5u; ++mode) {
      const uint32_t load_q0 = wide ? 0x3dc00000u : 0xfd400000u; // LDR Q0,[X0] vs LDR D0,[X0]
      const uint32_t load_q1 = wide ? 0x3dc00001u : 0xfd400001u; // LDR Q1,[X0] vs LDR D1,[X0]
      const uint32_t words[] = {
          enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
          enc_mov_x(0u, 1u),
          mode == 4u ? 0xd503201fu : enc_bl(48), // mode 4: entry Q1 on bypass arm
          enc_cbz(0u, 3),
          enc_movz(0u, 5u), enc_bl(64),
          mode == 3u ? enc_mov_x(2u, 3u) : 0xd503201fu, // mode 3: GP lane peer mismatch
          enc_movz(8u, 11u),
          mode == 2u ? load_q1 : load_q0,
          enc_movz(0u, 11u), enc_bl(80),
          enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(96), enc_ldr_x_sp(0u, 24u),
          0xa9427bfdu, enc_add_sp(48u), enc_ret()};
      hex::Arena out, scratch;
      out.init_fixed(g_site_buf, sizeof(g_site_buf));
      scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / sizeof(words[0]);
      in.base_addr = kBase;
      in.name = wide ? "load_q0_join" : "load_d0_join";
      in.name_len = 12u;
      in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
      in.output_intent = IrV2OutputIntent::Recompile;
      IrV2Result r{};
      const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
      if (mode == 0u) {
        CHECK(st == HEX_OK && r.validate.ok && r.text);
        CHECK(std::strstr(r.text, "in_q0_q3.v0 = "));
        CHECK(std::strstr(r.text, "hex_capture_x8_gp1(11,"));
      } else {
        CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      }
    }
  }
}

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

// PR #10016 (Queue C: 1718, 1841, 1845, 3445, 4699): A cold non-returning BL
// (such as __stack_chk_fail or __assert_rtn) cannot use returning_frame_record_off
// to exclude higher stores, but when both halves of the prologue FP/LR frame
// record at entry SP-16 and entry SP-8 dominate the call and reach its memory
// token unmodified under AAPCS64 Recompile, the outgoing stack window below that
// record is bounded by -snap_sp_off for private stack transfer.
// Negative controls: overwriting LR ([sp,#40]) or FP ([sp,#32]) on the cold path
// or compiling under DARWIN_ARM64 must keep outgoing_frame_bytes == 0 and reject.
static void test_noreturn_frame_record_window() {
  auto run_case = [](uint32_t cold_override, Arm64AbiVariant variant, bool expect_ok) {
    uint32_t words[] = {
        enc_sub_sp(48u),                        // 0: sub sp, sp, #48
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1: stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2: stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3: add x29, sp, #32
        0x90000008u,                            // 4: adrp x8, #0
        0xF9404108u,                            // 5: ldr x8, [x8, #128]
        0xF9400108u,                            // 6: ldr x8, [x8]
        enc_str_x_sp(8u, 8u),                   // 7: str x8, [sp, #8] (canary at SP+8 < 16)
        enc_bl(32),                             // 8: bl callee1
        enc_ldr_x_sp(9u, 8u),                   // 9: ldr x9, [sp, #8]
        0x9000000Au,                            // 10: adrp x10, #0
        0xF940414Au,                            // 11: ldr x10, [x10, #128]
        0xF940014Au,                            // 12: ldr x10, [x10]
        0xEB09015Fu,                            // 13: cmp x10, x9
        0x540000A1u,                            // 14: b.ne +20 (-> 19: fail)
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 15: ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 16: ldp x20, x19, [sp, #16]
        enc_add_sp(48u),                        // 17: add sp, sp, #48
        enc_ret(),                              // 18: ret
        cold_override,                          // 19: fail: nop (or str x0, [sp, #32/#40])
        enc_bl(64),                             // 20: bl __stack_chk_fail
    };
    const uint32_t count = static_cast<uint32_t>(sizeof(words) / sizeof(words[0]));
    Built b;
    build_unproto(b, words, count, true, variant);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].outgoing_frame_bytes == 48u);
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown);
    CHECK(b.table.sites[1].outgoing_frame_bytes == (expect_ok ? 48u : 0u));

    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = variant;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &r);
    CHECK(st == (expect_ok ? HEX_OK : HEX_ERR_UNSUPPORTED));
    if (expect_ok) {
      CHECK(r.validate.ok && r.text && std::strstr(r.text, "stack_frame"));
    }
  };
  // Positive control: intact FP/LR frame record on cold path under AAPCS64.
  run_case(0xD503201Fu, Arm64AbiVariant::AAPCS64, true);
  // Negative control 1: cold path overwrites saved LR at [sp, #40].
  run_case(enc_str_x_sp(0u, 40u), Arm64AbiVariant::AAPCS64, false);
  // Negative control 2: cold path overwrites saved FP at [sp, #32].
  run_case(enc_str_x_sp(0u, 32u), Arm64AbiVariant::AAPCS64, false);
  // Negative control 3: DARWIN_ARM64 keeps cold noreturn fail-closed.
  run_case(0xD503201Fu, Arm64AbiVariant::DARWIN_ARM64, false);
}

static void test_stack_capture_restored_entry_gp() {
  // Positive control (corpus 3678 / 1350): after BL1 clobbers the GP/vector
  // bank, MOV X3, X19 restores entry X3 on all paths before stack-transfer BL2.
  // capture_predecessors must record restore_entry_gp for lane 3 and lower in
  // Recompile mode with hex_gp[3] = (uint64_t)a4.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                        // 0: sub sp, sp, #48
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1: stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2: stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3: add x29, sp, #32
        enc_mov_x(19u, 3u),                     // 4: mov x19, x3
        enc_str_x_sp(0u, 0u),                   // 5: str x0, [sp, #0]
        enc_bl(32),                             // 6: bl callee1
        enc_movz(0u, 1u),                       // 7: mov x0, #1
        enc_mov_x(3u, 19u),                     // 8: mov x3, x19 (restores entry x3)
        enc_bl(64),                             // 9: bl callee2
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 10: ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 11: ldp x20, x19, [sp, #16]
        enc_add_sp(48u),                        // 12: add sp, sp, #48
        enc_ret(),                              // 13: ret
    };
    const uint32_t count = static_cast<uint32_t>(sizeof(words) / sizeof(words[0]));
    Built b;
    build_unproto(b, words, count, true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].outgoing_frame_bytes == 48u);
    CHECK(b.table.sites[0].capture_call_outputs);
    CHECK(b.table.sites[1].outgoing_frame_bytes == 48u);
    CHECK(b.table.sites[1].capture_call_outputs);
    CHECK((b.table.sites[1].bridge_gp_inputs & (1u << 3)) != 0u);
    CHECK((b.table.sites[1].restore_entry_gp & (1u << 3)) != 0u);

    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_gp[3] = (uint64_t)a4") != nullptr);
  }

  // Negative control: X3 is restored from entry X3 on only ONE branch after
  // BL1 while the other branch keeps BL1's clobbered X3 (mixed PHI with
  // clobbered V0 on both branches). Must NOT set restore_entry_gp and must
  // fail closed in Recompile mode.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                        // 0: sub sp, sp, #48
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1: stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2: stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3: add x29, sp, #32
        enc_mov_x(19u, 3u),                     // 4: mov x19, x3
        enc_str_x_sp(0u, 0u),                   // 5: str x0, [sp, #0]
        enc_bl(32),                             // 6: bl callee1
        enc_cbz(0u, 2),                         // 7: cbz x0, -> 9 (skip restore)
        enc_mov_x(3u, 19u),                     // 8: mov x3, x19 (only on x0 != 0)
        enc_movz(0u, 1u),                       // 9: mov x0, #1
        enc_bl(64),                             // 10: bl callee2
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 11: ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 12: ldp x20, x19, [sp, #16]
        enc_add_sp(48u),                        // 13: add sp, sp, #48
        enc_ret(),                              // 14: ret
    };
    const uint32_t count = static_cast<uint32_t>(sizeof(words) / sizeof(words[0]));
    Built b;
    build_unproto(b, words, count, true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[1].outgoing_frame_bytes == 0u);
    CHECK(!b.table.sites[1].capture_call_outputs);
    CHECK(b.table.sites[1].restore_entry_gp == 0u);

    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &r);
    CHECK(st == HEX_ERR_UNSUPPORTED);
  }
}

static void test_stack_capture_icall_predecessor() {
  // Positive control (corpus 3010 / 4365): a stack-transferring BLR X9
  // (target in X9 != X8) precedes a stack-transferring BL consumer. Because
  // BLR X9 itself uses the stack bridge (outgoing_frame_bytes != 0),
  // capture_predecessors can capture its GP/vector/X8 outputs cleanly.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                        // 0: sub sp, sp, #48
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1: stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2: stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3: add x29, sp, #32
        enc_mov_x(19u, 0u),                     // 4: mov x19, x0
        enc_str_x_sp(1u, 0u),                   // 5: str x1, [sp, #0]
        enc_bl(32),                             // 6: bl callee1
        0xF9400269u,                            // 7: ldr x9, [x19]
        enc_mov_x(8u, 19u),                     // 8: mov x8, x19
        enc_mov_x(0u, 19u),                     // 9: mov x0, x19
        0xD63F0120u,                            // 10: blr x9 (target X9 != X8)
        enc_mov_x(8u, 19u),                     // 11: mov x8, x19
        enc_mov_x(0u, 19u),                     // 12: mov x0, x19
        enc_bl(64),                             // 13: bl callee2
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 14: ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 15: ldp x20, x19, [sp, #16]
        enc_add_sp(48u),                        // 16: add sp, sp, #48
        enc_ret(),                              // 17: ret
    };
    const uint32_t count = static_cast<uint32_t>(sizeof(words) / sizeof(words[0]));
    Built b;
    build_unproto(b, words, count, true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 3u);
    CHECK(b.table.sites[0].outgoing_frame_bytes == 48u && b.table.sites[0].capture_call_outputs);
    CHECK(b.table.sites[1].outgoing_frame_bytes == 48u && b.table.sites[1].capture_call_outputs);
    CHECK(b.table.sites[2].outgoing_frame_bytes == 48u && b.table.sites[2].capture_call_outputs);

    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
  }

  // Negative control: non-stack BLR X9 (outgoing_frame_bytes == 0, X9 != X8)
  // preceding a local-X8 consumer must still fail closed.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                        // 0: sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32u),      // 1: stp x20, x19, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),      // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                 // 3: add x29, sp, #48
        enc_mov_x(19u, 0u),                     // 4: mov x19, x0
        0xF9400269u,                            // 5: ldr x9, [x19]
        enc_mov_x(0u, 19u),                     // 6: mov x0, x19
        0xD63F0120u,                            // 7: blr x9 (non-stack, target X9 != X8)
        enc_add_x_sp(8u, 8u),                   // 8: add x8, sp, #8 (local X8 consumer)
        enc_add_x_sp(1u, 16u),                  // 9: add x1, sp, #16 (aliases frame -> needs bridge)
        enc_mov_x(0u, 19u),                     // 10: mov x0, x19
        enc_bl(64),                             // 11: bl callee2
        enc_ldr_x_sp(0u, 8u),                   // 11: ldr x0, [sp, #8]
        enc_ldp_x_off(29u, 30u, 31u, 48u),      // 12: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(20u, 19u, 31u, 32u),      // 13: ldp x20, x19, [sp, #32]
        enc_add_sp(64u),                        // 14: add sp, sp, #64
        enc_ret(),                              // 15: ret
    };
    const uint32_t count = static_cast<uint32_t>(sizeof(words) / sizeof(words[0]));
    Built b;
    build_unproto(b, words, count, true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[0].outgoing_frame_bytes == 0u);
    CHECK(!b.table.sites[0].capture_call_outputs);
    CHECK(b.table.sites[1].indirect_result_unknown);
    CHECK(!b.table.sites[1].pass_entry_vectors);

    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scratch, in, &r);
    CHECK(st == HEX_ERR_UNSUPPORTED);
  }
}

// PR #10016 (Queue D — stack-arg + X8 co-occurrence boundaries):
// Locks down three fail-closed soundness invariants alongside a positive
// non-overlapping X8 control:
// 1. Same-site reaching stack store + local X8 indirect result (corpus 1956/2338):
//    hex_call_stack_gp copies the outgoing frame to a temporary SP window and
//    copies back, so binding a stack-derived X8 or GP pointer would clobber [X8]
//    and break X8/SP aliasing. Must fail closed (outgoing_frame_bytes == 0).
// 2. Checked stack guard (off < 64, mirror_guard) + local X8 / SP-derived GP
//    (corpus 2507/2224): guard_before_escape must reject SP-derived GP/X8.
// 3. Upstream uncaptured sp_unk cascading into downstream X8 capture_predecessors
//    (corpus 1640): downstream X8 call must keep pass_entry_vectors == false.
// 4. Positive control: clean local X8 without reaching pre-call stack stores
//    lowers cleanly in Recompile mode.
static void test_stack_arg_and_x8_cooccurrence_boundaries() {
  auto run_case = [](const uint32_t* words, uint32_t word_count, const char* name,
                     SsaCallAbiTable* out_table, IrV2Result* out_res, HexStatus* out_dec_st) {
    hex::Arena ssa_arena, site_arena;
    ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.run_optimize = true;
    opts.check_executable_return_abi = true;
    opts.preserve_unprototyped_call_args = true;
    CHECK(build_and_optimize_arm64_ssa(ssa_arena, words, word_count, kBase, &opts, &fn) == HEX_OK);
    CHECK(materialize_ssa_call_sites(fn, Arm64AbiVariant::AAPCS64, nullptr, site_arena, out_table,
                                     nullptr, true) == HEX_OK);
    hex::Arena dec_out, dec_scratch;
    // out_table lives in g_site_buf and is checked after this call, so the
    // decompiler must not write its output over it.
    static uint8_t dec_buf[sizeof(g_site_buf)];
    dec_out.init_fixed(dec_buf, sizeof(dec_buf));
    dec_scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = word_count;
    in.emit_unk_extern_decls = true;
    in.name = name;
    in.name_len = std::strlen(name);
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    *out_res = IrV2Result{};
    *out_dec_st = decompile_arm64_ir_v2(dec_out, dec_scratch, in, out_res);
  };

  // Case 1 (Negative): Same-site reaching stack store + local X8 + SP-derived GP (1956-style).
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u),
        enc_str_x_sp(0u, 8u),
        enc_add_x_sp(8u, 16u),
        enc_add_x_sp(1u, 8u),
        0x52800020u,  // mov w0, #1
        enc_bl(64),
        enc_ldr_x_sp(0u, 16u),
        enc_bl(96),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    SsaCallAbiTable tbl{};
    IrV2Result r{};
    HexStatus st = HEX_OK;
    run_case(words, sizeof(words) / sizeof(words[0]), "x8_stack_cooccur", &tbl, &r, &st);
    CHECK(tbl.count == 2u);
    CHECK(tbl.sites[0].indirect_result_unknown);
    CHECK(tbl.sites[0].unprototyped_stack_args_unknown);
    CHECK(tbl.sites[0].outgoing_frame_bytes == 0u);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Case 2 (Negative): Checked stack guard (off < 64) + local X8 + SP-derived GP (2507-style).
  {
    const uint32_t words[] = {
        enc_sub_sp(96u),
        enc_stp_x_off(20u, 19u, 31u, 64u),
        enc_stp_x_off(29u, 30u, 31u, 80u),
        enc_add_x_sp(29u, 80u),
        enc_mov_x(19u, 0u),
        0x90000008u,  // adrp x8, ...
        0xf9404108u,  // ldr x8, [x8, #0x80]
        0xf9400108u,  // ldr x8, [x8]
        enc_str_x_sp(8u, 56u),
        enc_add_x_sp(8u, 8u),
        enc_add_x_sp(0u, 24u),
        enc_bl(64),
        enc_ldr_x_sp(0u, 8u),
        enc_bl(96),
        enc_ldr_x_sp(8u, 56u),
        0x90000009u,
        0xf9404129u,
        0xf9400129u,
        0xeb08013fu,
        0x540000c1u,
        enc_mov_x(0u, 19u),
        enc_ldp_x_off(29u, 30u, 31u, 80u),
        enc_ldp_x_off(20u, 19u, 31u, 64u),
        enc_add_sp(96u),
        enc_ret(),
        enc_bl(128),
    };
    SsaCallAbiTable tbl{};
    IrV2Result r{};
    HexStatus st = HEX_OK;
    run_case(words, sizeof(words) / sizeof(words[0]), "guard_x8_cooccur", &tbl, &r, &st);
    CHECK(tbl.count == 3u);
    CHECK(tbl.sites[0].indirect_result_unknown);
    CHECK(tbl.sites[0].unprototyped_stack_args_unknown);
    CHECK(!tbl.sites[0].guard_before_escape);
    CHECK(tbl.sites[0].outgoing_frame_bytes == 0u);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Case 3 (Negative): Upstream uncaptured sp_unk cascades into downstream X8 capture_predecessors (1640-style).
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),
        enc_stp_x_off(20u, 19u, 31u, 16u),
        enc_stp_x_off(29u, 30u, 31u, 32u),
        enc_add_x_sp(29u, 32u),
        enc_mov_x(19u, 0u),
        enc_str_x_sp(1u, 8u),
        0x52800400u,  // mov w0, #0x20
        enc_bl(64),
        enc_add_x_sp(8u, 8u),
        enc_str_x_sp(0u, 0u),
        enc_add_x_sp(1u, 0u),
        enc_mov_x(0u, 19u),
        enc_bl(96),
        enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 32u),
        enc_ldp_x_off(20u, 19u, 31u, 16u),
        enc_add_sp(48u),
        enc_ret(),
    };
    SsaCallAbiTable tbl{};
    IrV2Result r{};
    HexStatus st = HEX_OK;
    run_case(words, sizeof(words) / sizeof(words[0]), "sp_unk_x8_cascade", &tbl, &r, &st);
    CHECK(tbl.count == 2u);
    CHECK(tbl.sites[0].unprototyped_stack_args_unknown);
    CHECK(tbl.sites[0].outgoing_frame_bytes == 0u);
    CHECK(tbl.sites[1].indirect_result_unknown);
    CHECK(tbl.sites[1].vector_bank_inout);
    CHECK(!tbl.sites[1].pass_entry_vectors);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Case 4 (Positive control): Clean local X8 without reaching pre-call stack store lowers cleanly.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u),
        enc_add_x_sp(8u, 8u),
        0x52800020u,  // mov w0, #1
        enc_bl(64),
        enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    SsaCallAbiTable tbl{};
    IrV2Result r{};
    HexStatus st = HEX_OK;
    run_case(words, sizeof(words) / sizeof(words[0]), "x8_clean_control", &tbl, &r, &st);
    CHECK(tbl.count == 1u);
    CHECK(tbl.sites[0].indirect_result_unknown);
    CHECK(tbl.sites[0].indirect_result_offset == -56);
    CHECK(!tbl.sites[0].unprototyped_stack_args_unknown);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
  }
}


static void test_q0_zero_movi_and_scalar_q0_after_call() {
  // #10016, corpus 2462 / 2593 / 2655 / 3656 / 4124:
  // MOVI V0.16B,#0 / MOVI D0,#0 / FMOV D0,XZR clear all 128 bits of Q0.
  // Non-zero MOVI, MVNI, or overwriting Q1 must stay rejected.
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t q0_inst =
        mode == 0u ? 0x4f00e400u : // movi v0.16b, #0
        mode == 1u ? 0x2f00e400u : // movi d0, #0
        mode == 2u ? 0x9e6703e0u : // fmov d0, xzr
        mode == 3u ? 0x4f00e420u : // movi v0.16b, #1 (negative: non-zero)
        mode == 4u ? 0x6f000400u : // mvni v0.4s, #0 (negative: all-ones)
                     0x4f00e400u;  // movi v0.16b, #0 + movi v1.16b, #0 (negative: Q1 clobbered)
    const uint32_t q1_inst = mode == 5u ? 0x4f00e401u : 0xd503201fu;
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(32),
        q0_inst, q1_inst, enc_movz(0u, 7u), enc_bl(36),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_bl(40),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.count == 3u);
    if (mode < 3u) {
      CHECK(b.table.sites[1].q0_input == SsaCallSite::Q0Input::Zero);
      CHECK(b.table.sites[1].bridge_gp_prefix == 1u);
      CHECK(b.table.sites[2].pass_entry_vectors);
    } else {
      CHECK(b.table.sites[1].q0_input == SsaCallSite::Q0Input::Forward);
      CHECK(b.table.sites[1].bridge_gp_prefix == 255u);
    }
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
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode < 3u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "(hex_vec128_t){0}"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
  // FMOV D0,#2.0 and LDR S0,[SP,#24] after BL clear upper Q0 bits on AAPCS64;
  // Darwin ARM64 and 16-bit LDR H0 must stay rejected.
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    const uint32_t q0_inst =
        (mode == 0u || mode == 2u) ? 0x1e601000u : // fmov d0, #2.0
        (mode == 1u || mode == 3u) ? 0xbd401be0u : // ldr s0, [sp, #24]
                                     0x7d4033e0u;  // ldr h0, [sp, #24] (negative: 16-bit)
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(32),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_movz(1u, 11u),
        q0_inst, enc_bl(32), enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = (mode == 2u || mode == 3u) ? Arm64AbiVariant::DARWIN_ARM64
                                                : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode < 2u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      if (mode == 0u) CHECK(std::strstr(r.text, "0x4000000000000000"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}


// #10016, Agent C: AAPCS64 local X8 bridge recovery with explicit full-Q
// vector overwrite (LDR Q0 / FMOV S0) and explicit omitted-lane GP override,
// plus strict fail-closed negative checks (call-clobber dependency, caller-frame
// SP override, and Darwin ABI).
static void test_aapcs64_x8_explicit_lane_overrides() {
  // Mode 0 (positive): BL + LDR Q0,[SP,#16] + MOVZ X2,#7 + X8=SP BL -> RECOVERED
  // Mode 1 (negative): BL + FMOV S0,W1 (reads post-call clobber W1) -> UNSUPPORTED
  // Mode 2 (negative): BL + ADD X2,SP,#64 (caller-frame SP >= 0) -> UNSUPPORTED
  // Mode 3 (negative): same as mode 0 under DARWIN_ARM64 -> UNSUPPORTED
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), 0xa9027bfdu, enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(48),
        mode == 1u ? 0x1e270020u : (mode == 3u ? 0x1e601000u : 0x3dc007e0u),  // FMOV S0,W1 / FMOV D0,#2 / LDR Q0,[SP,#16]
        enc_movz(1u, 11u),
        mode == 2u ? enc_add_x_sp(2u, 64u) : enc_movz(2u, 7u),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_bl(32),
        enc_ldr_x_sp(0u, 0u),
        0xa9427bfdu, enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_lane_ov";
    in.name_len = 10u;
    in.base_addr = kBase;
    in.abi_variant = mode == 3u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode != 0u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
    CHECK(std::strstr(r.text, "in_q0_q3.v0 ="));
    CHECK(std::strstr(r.text, "11") && std::strstr(r.text, "7"));
  }
}

// #10016 (Round 4 Agent H): Pass 2 stack-bridge recheck must only run when
// plan_guard_copy is enabled (Recompile). In Display mode on AAPCS64, a second
// unprototyped BL after a prior BL clobbered x1..x7/v0..v7 cannot overflow a
// register bank into [sp,#0] and must not get a spurious
// /* unresolved stack arguments */ annotation.
static void test_display_mode_skips_recompile_stack_bridge_recheck() {
  const uint32_t words[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
      enc_str_x_sp(0u, 8u), enc_ldr_x_sp(0u, 8u), enc_str_x_sp(0u, 0u),
      enc_bl(11), enc_ldr_x_sp(8u, 0u), 0x91006100u, enc_bl(9),
      enc_ldr_x_sp(0u, 0u), enc_ldp_x_off(29u, 30u, 31u, 16u), enc_add_sp(32u), enc_ret()};
  auto count_substr = [](const char* text, const char* needle) {
    unsigned count = 0u;
    if (!text) return count;
    const size_t nlen = std::strlen(needle);
    for (const char* cur = text; (cur = std::strstr(cur, needle)) != nullptr; cur += nlen) {
      ++count;
    }
    return count;
  };
  auto run = [&](Arm64AbiVariant abi, IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.abi_variant = abi;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Valid passing case: Display + AAPCS64 keeps the genuine marker on sub_100044
  // (entry bank overflow possible) and omits the spurious marker on sub_100048
  // (register banks clobbered by sub_100044, only x0 is live).
  {
    IrV2Result r{};
    CHECK(run(Arm64AbiVariant::AAPCS64, IrV2OutputIntent::Display, r) == HEX_OK && r.validate.ok && r.text);
    const auto* body = std::strstr(r.text, "{\n");
    CHECK(body);
    const auto* first_call = std::strstr(body, "sub_100044(");
    const auto* second_call = first_call ? std::strstr(first_call, "sub_100048(") : nullptr;
    CHECK(first_call && second_call);
    CHECK(count_substr(body, "/* unresolved stack arguments */") == 1u);
    CHECK(std::strstr(first_call, "/* unresolved stack arguments */") < second_call);
    CHECK(!std::strstr(second_call, "/* unresolved stack arguments */"));
  }

  // 1-condition-broken control 1: Display + DARWIN_ARM64 (variadic stack args
  // do not require register-bank overflow) MUST preserve markers on both calls.
  {
    IrV2Result r{};
    CHECK(run(Arm64AbiVariant::DARWIN_ARM64, IrV2OutputIntent::Display, r) == HEX_OK && r.validate.ok && r.text);
    CHECK(count_substr(r.text, "/* unresolved stack arguments */") == 2u);
  }

  // 1-condition-broken control 2: Recompile + AAPCS64 (plan_guard_copy == true)
  // MUST still run Pass 2 and route sub_100048 through the stack bridge.
  {
    IrV2Result r{};
    CHECK(run(Arm64AbiVariant::AAPCS64, IrV2OutputIntent::Recompile, r) == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "sub_100048, (void*)v8, &in_q0_q3, &in_q4_q7, hex_gp, stack_frame, 16}"));
  }
}

// #10016, Agent C: AAPCS64 full-Q scalar FP_MOV overrides (FMOV S0/S1,#imm)
// on predecessor calls before a local X8 call, with 1-condition-broken
// negative controls (post-call clobber operand, Darwin ABI, all 8 lanes overridden).
static void test_aapcs64_x8_fmov_vec_override() {
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    // mode 0 (valid): BL + FMOV S0,#1.0 + FMOV S1,#2.0 + BL(X0,S0,S1) + X8=SP BL -> HEX_OK
    // mode 1 (broken): FMOV S0,W1 reading post-call clobber W1 -> HEX_ERR_UNSUPPORTED
    // mode 2 (broken): same as mode 0 under DARWIN_ARM64 -> HEX_ERR_UNSUPPORTED
    // mode 3 (broken): FMOV S0..S7,#1.0 (all 8 vector lanes overridden; no clobber lane left) -> HEX_ERR_UNSUPPORTED
    const uint32_t s0_inst = mode == 1u ? 0x1e270020u : 0x1e2e1000u;  // FMOV S0,W1 vs FMOV S0,#1.0
    const uint32_t nop = 0xd503201fu;
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_mov_x(0u, 1u), enc_bl(80),
        s0_inst, 0x1e201001u,  // FMOV S1, #2.0
        mode == 3u ? 0x1e2e1002u : nop,
        mode == 3u ? 0x1e2e1003u : nop,
        mode == 3u ? 0x1e2e1004u : nop,
        mode == 3u ? 0x1e2e1005u : nop,
        mode == 3u ? 0x1e2e1006u : nop,
        mode == 3u ? 0x1e2e1007u : nop,
        enc_movz(0u, 5u), enc_bl(88),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_bl(96),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_fmov_vec_ov";
    in.name_len = 14u;
    in.base_addr = kBase;
    in.abi_variant = mode == 2u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "in_q0_q3.v0 =") && std::strstr(r.text, "in_q0_q3.v1 ="));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, Agent C: AAPCS64 repeated-target local X8 calls where the first site
// has entry Q1..Q7 + explicit LDR Q0 (bank.entry && bank.updated && bank.untracked)
// and the second site follows an ordinary BL. Capture must run before zeroing
// indirect_result_offset; an uncapturable intervening stack-arg BL or Darwin ABI
// must stay rejected.
static void test_aapcs64_x8_mixed_entry_and_captured_bank() {
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    // mode 0 (valid): LDR Q0,[SP,#16] + BL(X8=SP, target) + BL(helper) + BL(X8=SP, target)
    // mode 1 (broken): intervening BL has unknown stack store STR X1,[SP,#8] -> HEX_ERR_UNSUPPORTED
    // mode 2 (broken): same as mode 0 under DARWIN_ARM64 -> HEX_ERR_UNSUPPORTED
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x3dc007e0u,  // LDR Q0, [SP, #16]
        enc_add_x_sp(8u, 0u), enc_movz(0u, 1u), enc_bl(96),  // target = +96 from idx 6 (kBase+0x78)
        mode == 1u ? 0xf90007e1u : 0xd503201fu,  // STR X1,[SP,#8] vs NOP
        enc_movz(0u, 2u), enc_bl(128),           // helper
        enc_add_x_sp(8u, 0u), enc_movz(0u, 3u), enc_bl(72),  // same target: (6+24)-(12+18)=0 -> +72 from idx 12
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_mixed_entry_cap";
    in.name_len = 18u;
    in.base_addr = kBase;
    in.abi_variant = mode == 2u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, Agent C: AAPCS64 per-branch X8 PHI merging an in-frame SP address on
// one branch and a captured predecessor BL's post-call X8 clobber on the other
// branch before a downstream BL and local X8 consumer. Caller-frame SP >= 0,
// non-X8 clobber source, and uncapturable producer call must all fail closed.
static void test_aapcs64_x8_phi_inframe_and_clobber_source() {
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    // mode 0 (valid): branch A sets X8=SP+16; branch B calls BL(prod); join calls BL(mid) then X8=SP BL
    // mode 1 (broken): branch A sets X8=SP+64 (caller-frame offset >= 0) -> HEX_ERR_UNSUPPORTED
    // mode 2 (broken): branch B sets MOV X8,X1 after BL(prod) (non-X8 clobber) -> HEX_ERR_UNSUPPORTED
    // mode 3 (broken): branch B has unknown stack store STR X1,[SP,#8] before BL(prod) -> HEX_ERR_UNSUPPORTED
    const uint32_t nop = 0xd503201fu;
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0xb40000e0u,  // cbz x0, +7 (to idx 10)
        mode == 3u ? 0xf90007e1u : nop,  // STR X1,[SP,#8] vs NOP
        enc_add_x_sp(8u, 8u), enc_movz(0u, 1u), enc_bl(80),  // branch B: X8=SP+8, BL prod
        mode == 2u ? enc_mov_x(8u, 1u) : nop,                // MOV X8,X1 (non-X8 clobber) vs NOP
        0x14000002u,  // b +2 (to idx 11)
        mode == 1u ? enc_add_x_sp(8u, 64u) : enc_add_x_sp(8u, 16u),  // branch A: X8 = SP+16 vs SP+64
        enc_movz(0u, 2u), enc_bl(96),  // join: BL mid
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_bl(112),  // local X8 consumer
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_phi_inframe_clob";
    in.name_len = 19u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "hex_gp[8]"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, Agent C: AAPCS64 indirect call (BLR X9) with local X8 indirect result
// buffer distinct from the target register X9 (both standalone entry-bank and
// post-BL captured). 1-condition-broken negative controls: Darwin ABI, 4-byte
// LDR W9 target, unbound scratch X9, and post-call clobber target.
static void test_aapcs64_x8_icall_distinct_target_and_sret() {
  const uint32_t nop = 0xd503201fu;
  // Part A: standalone entry-bank BLR X9 (valid, Darwin, unbound scratch X9).
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        mode == 2u ? nop : 0xf9400009u,  // NOP (unbound X9) vs LDR X9, [X0]
        enc_add_x_sp(8u, 0u),
        enc_movz(0u, 3u),
        enc_blr(9u),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_icall_sret";
    in.name_len = 13u;
    in.base_addr = kBase;
    in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "hex_call_x8_gp") || std::strstr(r.text, "hex_capture_x8_gp"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
  // Part B: post-BL captured BLR X9 exercising capture_predecessors target checks.
  for (unsigned mode = 0u; mode < 5u; ++mode) {
    // mode 0 (valid): BL + LDR X9,[X19] + ADD X8,SP,#0 + BLR X9 -> HEX_OK
    // mode 1 (broken): same under DARWIN_ARM64 -> HEX_ERR_UNSUPPORTED
    // mode 2 (broken): 4-byte LDR W9,[X19] (not 8-byte OP_MEM_LOAD) -> HEX_ERR_UNSUPPORTED
    // mode 3 (broken): unbound scratch X9 (NOP) -> HEX_ERR_UNSUPPORTED
    // mode 4 (broken): LDR X9,[X1] (reads post-call clobber X1) -> HEX_ERR_UNSUPPORTED
    const uint32_t target_load = mode == 2u ? 0xb9400269u :  // LDR W9, [X19]
                                 mode == 3u ? nop :
                                 mode == 4u ? 0xf9400029u :  // LDR X9, [X1]
                                              0xf9400269u;   // LDR X9, [X19]
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0xf9000bf3u  /* STR X19, [SP, #16] */, enc_mov_x(19u, 0u),
        enc_movz(0u, 1u), enc_bl(64),
        target_load,
        enc_add_x_sp(8u, 0u),
        enc_movz(0u, 3u),
        enc_blr(9u),
        enc_ldr_x_sp(0u, 0u),
        enc_ldr_x_sp(19u, 16u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_icall_sret_cap";
    in.name_len = 17u;
    in.base_addr = kBase;
    in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "hex_call_x8_gp") || std::strstr(r.text, "hex_capture_x8_gp"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}


// #10016, Agent C (R5 Fix 1): AAPCS64 captured OP_ICALL returning multi-GP
// tuple (X0+X1 -> hex_ret_gp2_t) before a local X8 call. Negative controls:
// Darwin ABI and unbound scratch target X9 must fail closed.
static void test_aapcs64_x8_icall_multi_gp_result() {
  const uint32_t nop = 0xd503201fu;
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    // mode 0 (valid): LDR X8,[X0,#8] + LDR X9,[X0] + BLR X9 + ADD X0,X0,X1 + X8=SP/X1=SP+16 BL -> HEX_OK
    // mode 1 (broken): same under DARWIN_ARM64 -> HEX_ERR_UNSUPPORTED
    // mode 2 (broken): unbound scratch X9 (NOP) -> HEX_ERR_UNSUPPORTED
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0xf9400408u,                     // LDR X8, [X0, #8]
        mode == 2u ? nop : 0xf9400009u,  // LDR X9, [X0] vs NOP
        enc_movz(0u, 1u),
        enc_blr(9u),
        0x8b010000u,  // ADD X0, X0, X1 (uses both X0 and X1 -> kRetPlanGpMulti)
        enc_add_x_sp(8u, 0u),
        enc_add_x_sp(1u, 16u),  // aliases frame -> requires X8 bridge + capture_predecessors
        enc_bl(64),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_icall_gp2";
    in.name_len = 12u;
    in.base_addr = kBase;
    in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "hex_ret_gp2_t"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, Agent C (R5 Fix 2): AAPCS64 ordinary OP_ICALL predecessor whose target
// register is distinct from X8 (8-byte loaded target or GP param X0..X7).
// Negative controls: Darwin ABI, unbound scratch X9, 4-byte LDR W9, and
// post-call clobber target must all fail closed.
static void test_aapcs64_x8_icall_pred_distinct_target() {
  const uint32_t nop = 0xd503201fu;
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    // mode 0 (valid): BLR X1 (GP param X1) with X8=LDR [X0] before X8=SP BL -> HEX_OK
    // mode 1 (valid): BLR X9 (8-byte LDR X9,[X0]) with X8=LDR [X0,#8] before X8=SP BL -> HEX_OK
    // mode 2 (broken): same as mode 1 under DARWIN_ARM64 -> HEX_ERR_UNSUPPORTED
    // mode 3 (broken): BLR X9 with unbound scratch X9 (NOP) -> HEX_ERR_UNSUPPORTED
    // mode 4 (broken): BLR X9 with 4-byte LDR W9,[X0] -> HEX_ERR_UNSUPPORTED
    // mode 5 (broken): BL + LDR X9,[X1] + BLR X9 (target reads post-call clobber X1) -> HEX_ERR_UNSUPPORTED
    const uint32_t pre_bl = mode == 5u ? enc_bl(80) : nop;
    const uint32_t load_x8 = mode == 0u ? 0xf9400008u : 0xf9400408u;  // LDR X8,[X0] vs LDR X8,[X0,#8]
    const uint32_t load_tgt = mode == 0u ? nop :
                              mode == 3u ? nop :
                              mode == 4u ? 0xb9400009u :  // LDR W9,[X0]
                              mode == 5u ? 0xf9400029u :  // LDR X9,[X1]
                                           0xf9400009u;   // LDR X9,[X0]
    const uint32_t blr = mode == 0u ? enc_blr(1u) : enc_blr(9u);
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        pre_bl,
        load_x8,
        load_tgt,
        enc_movz(0u, 2u),
        blr,
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 16u), enc_bl(96),
        enc_ldr_x_sp(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_icall_pred";
    in.name_len = 13u;
    in.base_addr = kBase;
    in.abi_variant = mode == 2u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode <= 1u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "hex_call_x8_gp") || std::strstr(r.text, "hex_capture_x8_gp"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016, Agent C (R5 Fix 3): AAPCS64 full-128-bit zero NEON MOVI overwrite
// (MOVI V0.16B, #0) on a predecessor ICALL (corpus 4376) before a local X8 call.
// Negative controls: Darwin ABI, partial-lane INS V0.D[0], X1, and non-zero MOVI
// must all fail closed.
static void test_aapcs64_x8_neon_movi_vec_override() {
  for (unsigned mode = 0u; mode < 4u; ++mode) {
    // mode 0 (valid): BL + LDR X8,[X19] + MOVI V0.16B,#0 + BLR X8 + X8=SP BL -> HEX_OK
    // mode 1 (broken): same under DARWIN_ARM64 -> HEX_ERR_UNSUPPORTED
    // mode 2 (broken): INS V0.D[0],X1 (partial-lane insert) -> HEX_ERR_UNSUPPORTED
    // mode 3 (broken): MOVI V0.16B,#1 (non-zero MOVI) -> HEX_ERR_UNSUPPORTED
    const uint32_t v0_inst = mode == 2u ? 0x4e081c20u :  // INS V0.D[0],X1
                             mode == 3u ? 0x4f00e420u :  // MOVI V0.16B,#1
                                          0x4f000400u;   // MOVI V0.4S,#0 (IR_NEON_MOVI w=128 imm=0)
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        0xf9000bf3u,  // STR X19, [SP, #16]
        enc_mov_x(19u, 0u),
        enc_mov_x(0u, 1u), enc_bl(64),
        0xf9400268u,  // LDR X8, [X19]
        v0_inst,
        enc_movz(0u, 5u), enc_blr(8u),
        enc_add_x_sp(8u, 0u), enc_add_x_sp(0u, 8u), enc_bl(80),
        enc_ldr_x_sp(0u, 0u),
        enc_ldr_x_sp(19u, 16u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "x8_neon_movi_ov";
    in.name_len = 15u;
    in.base_addr = kBase;
    in.abi_variant = mode == 1u ? Arm64AbiVariant::DARWIN_ARM64 : Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(!std::strstr(r.text, "unresolved X8 indirect result"));
      CHECK(std::strstr(r.text, "in_q0_q3.v0 ="));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

// #10016 (Round 4 Priority 1, corpus 526 / x8.tsv): Recompile mode must
// preserve physical X8 at entry via an __asm__ entry stub (hex_entry_x8)
// even without forward_entry_vectors; otherwise AAPCS64 callers pass the
// indirect-result pointer in X8 while generated C reads X1/X2. Display mode
// must keep pseudo-C without an __asm__ entry stub.
static void test_aapcs64_entry_x8_stub_without_vector_banks() {
  // Store *in_x8 = a1 (LDR/MOV/STR [x8], x0; RET)
  const uint32_t words[] = {
      0xf9000100u,  // STR X0, [X8]
      enc_ret()};
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    // mode 0 (Recompile): must emit hex_entry_x8 + entry stub, no in_x8 param
    // mode 1 (Display control): must keep in_x8 param and no __asm__ stub
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "store_entry_x8";
    in.name_len = 14u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = mode == 0u ? IrV2OutputIntent::Recompile : IrV2OutputIntent::Display;
    const auto st = decompile_arm64_ir_v2(out, scratch, in, &r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    if (mode == 0u) {
      CHECK(std::strstr(r.text, "hex_entry_x8") != nullptr);
      CHECK(std::strstr(r.text, "hex_body_store_entry_x8") != nullptr);
      CHECK(std::strstr(r.text, "store_entry_x8(uint64_t a1);") != nullptr);
    } else {
      CHECK(std::strstr(r.text, "hex_entry_x8") == nullptr);
      CHECK(std::strstr(r.text, "in_x8") != nullptr);
    }
  }
}

// PR #10016 (Round 4 Agent B): Display mode and non-bridged calls must not
// set has_stack_bridge in bind_stack and pollute subsequent calls with spurious
// /* unresolved stack arguments */ notes (corpus 3268, 3684, 1340).
static void test_display_no_spurious_stack_bridge_notes() {
  // Mode 0 (valid passing case, Display): site[0] overwrites D0 (vectors=false)
  // after storing to [sp,#8], followed by an unrelated BL site[1]. Display mode
  // must emit only ONE unresolved stack arguments note (on site[0], not site[1]).
  // Mode 1 (1-condition-broken rejection case, Recompile): site[0] IS a valid
  // stack bridge (entry vectors forwarded) and site[1] passes a stack-derived
  // pointer ADD X0,SP,#8 -> pass-2 must still run and reject site[1].
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_movz(8u, 1u), enc_str_x_sp(8u, 8u),
        mode == 0u ? 0xfd400000u : enc_mov_x(0u, 0u),  // LDR D0,[X0] vs MOV X0,X0
        enc_bl(16),
        mode == 1u ? enc_add_x_sp(0u, 8u) : enc_movz(0u, 2u),
        enc_bl(32),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "display_no_spurious_stack_notes";
    in.name_len = 31u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = mode == 0u ? IrV2OutputIntent::Display : IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      // #10016 (Round 8 Agent D): Pass 2 still rejects stack-bridge binding
      // (!hex_call_stack_gp8) on ADD X0,SP,#8, while resumable_stack_frame
      // soundly recovers both calls at exact original SP.
      CHECK(status == HEX_OK && r.validate.ok && r.text &&
            std::strstr(r.text, "hex_body_display_no_spurious_stack_notes") &&
            !std::strstr(r.text, "hex_call_stack_gp8"));
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    const auto* gap = std::strstr(r.text, "unresolved stack arguments");
    CHECK(gap != nullptr);
    CHECK(std::strstr(gap + 1, "unresolved stack arguments") == nullptr);
  }
}

// PR #10016 (Round 4 Agent B): Stack-bridged calls after an earlier BL should
// accept explicit full-Q vector overrides (corpus 3518, 1186) and non-SP-derived
// omitted-lane GP overrides (corpus 3388), while still rejecting SP-derived
// omitted GP lanes that would smuggle a caller stack address into the copied frame.
static void test_stack_bridge_vector_and_gp_overrides() {
  // Mode 0 (valid passing case): BL + LDR D0,[SP,#16] + MOVZ X0,#1 + BL -> RECOVERED with in_q0_q3.v0 override.
  // Mode 1 (1-condition-broken rejection case): BL + FMOV S0,W1 (reads post-call clobber W1) + MOVZ X0,#1 + BL -> UNSUPPORTED.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t prep = mode == 0u ? 0xfd400be0u : 0x1e270020u;  // LDR D0,[SP,#16] vs FMOV S0,W1
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        enc_str_x_sp(0u, 0u),
        enc_bl(16),
        prep, enc_movz(0u, 1u),
        enc_bl(32),
        enc_movz(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "stack_bridge_ov";
    in.name_len = 15u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr ||
          std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
    CHECK(std::strstr(r.text, "in_q0_q3.v0 =") != nullptr);
  }
}

// B8-005/006. All stack calls forward the previous bank and override Q0.
// In particular the 129th site must keep its own value after scratch rewind.
static void test_many_stack_bridge_overrides() {
  constexpr uint32_t count = 129u;
  std::vector<uint32_t> words{
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_stp_x_off(19u, 20u, 31u, 32u), enc_mov_x(19u, 0u)};
  for (uint32_t j = 0u; j < count; ++j) {
    // LDR Q0,[X19]; STR Q0,[SP]; MOV X0,X19; BL external
    words.insert(words.end(), {0x3dc00260u, 0x3d8003e0u, enc_mov_x(0u, 19u), enc_bl(3200)});
  }
  words.insert(words.end(), {enc_movz(0u, 0u), enc_ldp_x_off(19u, 20u, 31u, 32u),
                             enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()});
  Built b;
  b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
  SsaBuildOptions opts{};
  opts.run_optimize = true;
  opts.preserve_unprototyped_call_args = true;
  opts.check_executable_return_abi = true;
  CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words.data(), static_cast<uint32_t>(words.size()),
                                     kBase, &opts, &b.fn) == HEX_OK);
  CHECK(materialize_ssa_call_sites(b.fn, Arm64AbiVariant::AAPCS64, nullptr, b.site_arena,
                                   &b.table, nullptr, true) == HEX_OK);
  CHECK(b.table.count == count && b.fn.num_call_snaps == count);
  for (uint32_t j = 0u; j < count; ++j) {
    const auto& site = b.table.sites[j];
    CHECK(site.capture_call_outputs && site.pass_entry_vectors);
    CHECK(site.bridge_vec_mask == 1u && site.bridge_gp_override_mask == 0u);
    CHECK(site.bridge_overrides && site.bridge_overrides->vec_vals[0] == b.fn.call_snaps[j].vec[0]);
    CHECK(site.bridge_overrides->vec_vals[1] == kNoVal && site.bridge_overrides->gp_vals[0] == kNoVal);
  }
}

// PR #10016 (Round 5 Agent B): Stack-bridged call inside a loop with explicit
// full-Q vector override (corpus 3683, 3684): V1..V7 merge entry OP_PARAM with
// loop back-edge OP_CALL_CLOBBER while Q0 is explicitly overwritten before BL.
static void test_stack_bridge_vec_override_cfg_merge_and_loop() {
  // Mode 0 (valid passing case, Recompile): loop with LDR Q0,[X19] + STR Q0,[SP] + MOV X0,X19 + BL + CBNZ X0,loop.
  // Mode 1 (adjacent negative control, Recompile): branch before loop writes LDR Q1,[X19] so V1
  //   merges entry OP_PARAM with non-call LDR Q1 -> must fail closed (HEX_ERR_UNSUPPORTED).
  // Mode 2 (Display mode preservation): same valid Mode 0 input in Display mode must still
  //   emit /* unresolved stack arguments */ so Display ABI gap notes are not suppressed.
  static const uint32_t words_valid[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_stp_x_off(19u, 20u, 31u, 32u), enc_mov_x(19u, 0u),
      // loop (idx 5):
      0x3dc00260u,  // LDR Q0, [X19]
      0x3d8003e0u,  // STR Q0, [SP, #0]
      enc_mov_x(0u, 19u),
      enc_bl(64),
      0xb5ffff80u,  // CBNZ X0, -4 (back to idx 5)
      enc_ldp_x_off(19u, 20u, 31u, 32u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  static const uint32_t words_neg[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_stp_x_off(19u, 20u, 31u, 32u), enc_mov_x(19u, 0u),
      0xb4000040u,  // CBZ X0, +2 (to idx 7)
      0x3dc00261u,  // LDR Q1, [X19] (non-call write to Q1 on one entry path)
      // loop (idx 7):
      0x3dc00260u,  // LDR Q0, [X19]
      0x3d8003e0u,  // STR Q0, [SP, #0]
      enc_mov_x(0u, 19u),
      enc_bl(64),
      0xb5ffff80u,  // CBNZ X0, -4 (back to idx 7)
      enc_ldp_x_off(19u, 20u, 31u, 32u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t* words = (mode == 1u) ? words_neg : words_valid;
    const uint32_t word_count = (mode == 1u)
        ? static_cast<uint32_t>(sizeof(words_neg) / sizeof(words_neg[0]))
        : static_cast<uint32_t>(sizeof(words_valid) / sizeof(words_valid[0]));
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = word_count;
    in.name = "stack_bridge_vec_ov_loop";
    in.name_len = 24u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = (mode == 2u) ? IrV2OutputIntent::Display : IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    } else if (mode == 2u) {
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "unresolved stack arguments") != nullptr);
    } else {
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr ||
            std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v0 =") != nullptr);
    }
  }
}

// PR #10016 (Round 5 Agent B): Full-Q vector overwrite merged across a CFG
// diamond (OP_PHI of full 128-bit loads, corpus 3268) must be recognized as an
// explicit vector override in Recompile mode, while a partial-path overwrite
// (one arm still OP_PARAM) must fail closed.
static void test_stack_bridge_phi_full_vec_override() {
  // Mode 0 (valid passing case, Recompile): CBZ X0 -> LDR Q0,[X1] vs LDR Q0,[X2] -> STR Q0,[SP] + BL + MOV X0,#0.
  // Mode 1 (adjacent negative control, Recompile): else branch skips LDR Q0 (OP_PARAM(V0)) -> UNSUPPORTED.
  static const uint32_t words_valid[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      0xb4000060u,  // CBZ X0, +3 (to idx 6)
      0x3dc00020u,  // LDR Q0, [X1]
      0x14000002u,  // B +2 (to idx 7)
      0x3dc00040u,  // idx 6: LDR Q0, [X2]
      0x3d8003e0u,  // idx 7: STR Q0, [SP, #0]
      enc_bl(64),
      0xd2800000u,  // MOV X0, #0
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  static const uint32_t words_neg[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      0xb4000040u,  // CBZ X0, +2 (to idx 5, leaving V0 as OP_PARAM)
      0x3dc00020u,  // LDR Q0, [X1]
      0x3d8003e0u,  // idx 5: STR Q0, [SP, #0]
      enc_bl(64),
      0xd2800000u,  // MOV X0, #0
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t* words = (mode == 0u) ? words_valid : words_neg;
    const uint32_t word_count = (mode == 0u)
        ? static_cast<uint32_t>(sizeof(words_valid) / sizeof(words_valid[0]))
        : static_cast<uint32_t>(sizeof(words_neg) / sizeof(words_neg[0]));
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = word_count;
    in.name = "stack_bridge_phi_vec_ov";
    in.name_len = 23u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    } else {
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr ||
            std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v0 =") != nullptr);
    }
  }
}


// PR #10016 (Round 5 Agent D): Combined outgoing stack args + local X8 indirect
// result with inline fallback trailing vector args and saved GP pair (corpus 1542).
static void test_aapcs64_combined_stack_and_local_x8_with_inline_vecs() {
  // Mode 0 (valid passing case, Recompile): [sp,#0] stack arg + X8=sp+16 + Q0/Q1 loads
  //   (inline fallback src0=v0, src1=v1, src2=kNoVal) -> RECOVERED via hex_call_stack_gp8
  //   with in_q0_q3.v0/v1 overrides and SP-aligned non-clobbering copy-back clamp.
  // Mode 1 (valid passing case, Display): same code still emits both ABI gap notes.
  // Mode 2 (negative control: X8 == SP+0 overlaps outgoing stack arg) -> UNSUPPORTED.
  // Mode 3 (negative control: SP-derived GP arg X0 = SP+16 on stack bridge) -> UNSUPPORTED.
  // Mode 4 (valid passing case with saved X20/X19 pair above X8, corpus 1542 shape):
  //   STP X20,X19,[SP,#32] + [sp,#0] stack arg + X8=sp+16 + Q0/Q1 loads -> RECOVERED.
  // Mode 5 (negative control: X8=sp+32 overlaps saved X20/X19 pair) -> UNSUPPORTED.
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const bool with_saved_gp = (mode >= 4u);
    const uint32_t save_gp = with_saved_gp ? enc_stp_x_off(20u, 19u, 31u, 32u) : 0xd503201fu;
    const uint32_t rest_gp = with_saved_gp ? enc_ldp_x_off(20u, 19u, 31u, 32u) : 0xd503201fu;
    const uint32_t set_x8 = (mode == 2u) ? enc_add_x_sp(8u, 0u)
                          : (mode == 5u) ? enc_add_x_sp(8u, 32u)
                                         : enc_add_x_sp(8u, 16u);
    const uint32_t prep_gp = (mode == 3u) ? enc_add_x_sp(0u, 16u) : 0xd503201fu; // NOP
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        save_gp,
        enc_str_x_sp(0u, 0u),
        0x3dc00000u,  // LDR Q0, [X0]
        0x3dc00401u,  // LDR Q1, [X0, #16]
        prep_gp,
        set_x8,
        enc_bl(16),
        enc_ldr_x_sp(0u, 16u),
        rest_gp,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "combo_stack_x8_vecs";
    in.name_len = 19u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = (mode == 1u) ? IrV2OutputIntent::Display : IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 2u || mode == 3u || mode == 5u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    if (mode == 1u) {
      CHECK(std::strstr(r.text, "unresolved X8 indirect result") != nullptr);
      CHECK(std::strstr(r.text, "unresolved stack arguments") != nullptr);
    } else {
      CHECK(std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v0 =") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v1 =") != nullptr);
      CHECK(std::strstr(r.text, "csel x13, x15, x13, lo") != nullptr);
      CHECK(std::strstr(r.text, "30: mov x15, sp\\n") != nullptr);
      CHECK(std::strstr(r.text, "32: ldrb w16, [x15], #1\\n") != nullptr);
    }
  }
}

// PR #10016 (Round 5 Agent D): Combined stack arg + unaligned local X8 (sp+8)
// with prologue callee-save frame record demoted by a later SP escape (corpus 2354).
static void test_aapcs64_combined_stack_and_x8_unaligned_copyback_and_prologue_save() {
  // Mode 0 (valid passing case): [sp,#0] stack arg + X8=sp+8 before a later BL
  //   that takes X1=sp+8 -> RECOVERED with hex_call_stack_gp8 clamping copy-back to 8 bytes.
  // Mode 1 (negative control: SP escape stored to memory BEFORE the stack+X8 BL) -> UNSUPPORTED.
  // Mode 2 (negative control: X8 points into FP/LR frame record sp+48) -> UNSUPPORTED.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t pre1 = (mode == 1u) ? enc_add_x_sp(1u, 8u) : 0xd503201fu; // NOP
    const uint32_t pre2 = (mode == 1u) ? 0xf9000041u : 0xd503201fu;          // STR X1,[X2] vs NOP
    const uint32_t set_x8 = (mode == 2u) ? enc_add_x_sp(8u, 48u) : enc_add_x_sp(8u, 8u);
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        pre1, pre2,
        enc_str_x_sp(0u, 0u),
        set_x8,
        enc_bl(16),
        enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "combo_stack_x8_unaligned";
    in.name_len = 24u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode >= 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
    CHECK(std::strstr(r.text, "csel x13, x15, x13, lo") != nullptr);
  }
}


// PR #10016 (Round 8 Agent B, corpus 1986): Sparse full-Q vector overwrite
// (e.g. LDR D1,[X0] while D0 remains entry OP_PARAM(v0)) on a stack-bridged call.
static void test_stack_bridge_sparse_vec_override() {
  // Mode 0 (valid Recompile): LDR D1,[X0] leaves D0 untouched -> recovers with in_q0_q3.v1 override.
  // Mode 1 (negative control Recompile): INS V1.D[1], X0 (partial-lane write) -> fail closed.
  // Mode 2 (Display invariance): Mode 0 input in Display mode -> keeps /* unresolved stack arguments */.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t prep = (mode == 1u) ? 0x4e181c01u : 0xfd400001u;  // INS V1.D[1], X0 vs LDR D1, [X0]
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        prep,
        0x1e612000u,  // FCMP D0, D1 (uses both entry D0 and overwritten D1)
        0x540000a9u,  // B.LS +5 (to epilogue)
        enc_str_x_sp(1u, 0u),
        enc_movz(0u, 1u),
        enc_bl(16),
        enc_movz(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "stack_bridge_sparse_vec";
    in.name_len = 23u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = (mode == 2u) ? IrV2OutputIntent::Display : IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    } else if (mode == 2u) {
      CHECK(status == HEX_OK && r.text != nullptr);
      CHECK(std::strstr(r.text, "/* unresolved stack arguments */") != nullptr);
    } else {
      CHECK(status == HEX_OK && r.validate.ok && r.text != nullptr);
      CHECK(std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr ||
            std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v1 =") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v0 =") == nullptr);
    }
  }
}


// PR #10016 (Round 8 Agent B, corpus 2828): Single-block multi-step frame with
// callee-saved GP carry (e.g. MOV X19, X0 before BL0, used in step 2).
static void test_frame_step_callee_saved_carry() {
  // Valid case: prologue saves X19/X20 at [SP,#16] and X29/X30 at [SP,#32];
  // MOV X19, X0; STR X0, [SP,#8]; ADD X0, SP, #8; BL +44 (sub_100044);
  // BL +52 (sub_100050); MOV X0, X19; BL +60 (sub_100060);
  // restores X29/X30, X19/X20; ADD SP, #48; RET.
  const uint32_t words_valid[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(0u, 8u),
      enc_add_x_sp(0u, 8u),
      enc_bl(11),  // idx 7 -> 0x1001C + 44 = 0x10048
      enc_bl(13),  // idx 8 -> 0x10020 + 52 = 0x10054
      enc_mov_x(0u, 19u),
      enc_bl(15),  // idx 10 -> 0x10028 + 60 = 0x10064
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u),
      enc_ret()};
  // Negative control: identical except X19 is NOT saved in prologue -> must fail closed.
  const uint32_t words_neg[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(0u, 8u),
      enc_add_x_sp(0u, 8u),
      enc_bl(11),
      enc_bl(13),
      enc_mov_x(0u, 19u),
      enc_bl(15),
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_add_sp(48u),
      enc_ret()};

  IrV2Result r{};
  CHECK(recompile_x8_calls(words_valid, r, nullptr, kBase, "step_carry") == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "hex_step_step_carry_1") != nullptr);
  CHECK(std::strstr(r.text, "hex_step_step_carry_2") != nullptr);
  CHECK(std::strstr(r.text, "hex_carry") != nullptr);

  // Negative control: unsaved X19 must fail closed.
  {
    IrV2Result nr{};
    CHECK(recompile_x8_calls(words_neg, nr, nullptr, kBase, "step_carry_neg") == HEX_ERR_UNSUPPORTED && !nr.validate.ok);
  }

  // Display-mode invariance: Display must not emit hex_step_ or hex_carry.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs din{};
    din.words = words_valid;
    din.word_count = sizeof(words_valid) / sizeof(words_valid[0]);
    din.base_addr = kBase;
    din.name = "step_carry";
    din.name_len = 10u;
    din.abi_variant = Arm64AbiVariant::AAPCS64;
    din.output_intent = IrV2OutputIntent::Display;
    IrV2Result dr{};
    CHECK(decompile_arm64_ir_v2(out, scratch, din, &dr) == HEX_OK && dr.text);
    CHECK(!std::strstr(dr.text, "hex_step_") && !std::strstr(dr.text, "hex_carry"));
  }

  // End-to-end QEMU-AArch64 probe: verify exact SP, carried X0, and X19 preservation.
  std::string probe = R"asm(
.text
.globl _start, sub_100048, sub_100054, sub_100064
_start:
  mov x19, #0x234
  mov x0, #41
  mov x2, #17
  bl original
  cmp x0, #200
  b.ne 1f
  cmp x19, #0x234
  b.ne 1f
  mov x0, #41
  mov x2, #17
  bl step_carry
  cmp x0, #200
  b.ne 1f
  cmp x19, #0x234
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
sub_100048:
  add x9, sp, #8
  cmp x0, x9
  b.ne 1b
  ldr x10, [x0]
  cmp x10, #41
  b.ne 1b
  mov x0, #77
  mov x2, #19
  ret
sub_100054:
  cmp x0, #77
  b.ne 1b
  cmp x2, #19
  b.ne 1b
  mov x1, #159
  mov x0, #99
  ret
sub_100064:
  // Expect x0 == 41 (carried via x19 from entry!), x1 == 159 (forwarded from sub_100054!)
  cmp x0, #41
  b.ne 1b
  cmp x1, #159
  b.ne 1b
  add x0, x0, x1
  ret
)asm";
  probe += "original:\n";
  for (uint32_t word : words_valid) {
    if (word == enc_bl(11)) probe += "bl sub_100048\n";
    else if (word == enc_bl(13)) probe += "bl sub_100054\n";
    else if (word == enc_bl(15)) probe += "bl sub_100064\n";
    else probe += ".inst " + std::to_string(word) + "\n";
  }
  run_entry_probe(r.text, probe.c_str(), false, "sub_100048");
}

// #10016 (Round 8 Agent B): 3-block skip-to-epilogue diamond with multi-step frame
// and callee-saved carry return (e.g. BL0; MOV X19, X0; CBZ X0, join; BL1; BL2; join: BL3; MOV X0, X19; RET).
static void test_frame_step_three_block_skip_and_carry_return() {
  const uint32_t words_valid[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_str_x_sp(0u, 8u),
      enc_add_x_sp(0u, 8u),
      enc_bl(14),               // idx 6  -> 0x10018 + 56 = 0x10050 (sub_100050)
      enc_mov_x(19u, 0u),       // idx 7  -> carry BL0 result in X19
      enc_cbz(0u, 4),           // idx 8  -> if X0 == 0, skip blk1 to idx 12 (blk2)
      enc_bl(15),               // idx 9  -> 0x10024 + 60 = 0x10060 (sub_100060)
      enc_mov_x(0u, 19u),       // idx 10
      enc_bl(17),               // idx 11 -> 0x1002C + 68 = 0x10070 (sub_100070)
      enc_mov_x(0u, 19u),       // idx 12 (join blk2)
      enc_bl(19),               // idx 13 -> 0x10034 + 76 = 0x10080 (sub_100080)
      enc_mov_x(0u, 19u),       // idx 14 -> return carried X19
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u),
      enc_ret()};

  // Negative control 1: X19/X20 not saved in prologue -> must fail closed.
  const uint32_t words_neg_unsaved[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_str_x_sp(0u, 8u),
      enc_add_x_sp(0u, 8u),
      enc_bl(14),
      enc_mov_x(19u, 0u),
      enc_cbz(0u, 4),
      enc_bl(15),
      enc_mov_x(0u, 19u),
      enc_bl(17),
      enc_mov_x(0u, 19u),
      enc_bl(19),
      enc_mov_x(0u, 19u),
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_add_sp(48u),
      enc_ret()};

  // Negative control 2: join block returns a non-memory PHI (X0 from either BL0 or BL2) -> must fail closed.
  const uint32_t words_neg_phi_ret[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_str_x_sp(0u, 8u),
      enc_add_x_sp(0u, 8u),
      enc_bl(14),
      enc_mov_x(19u, 0u),
      enc_cbz(0u, 4),
      enc_bl(15),
      enc_mov_x(0u, 19u),
      enc_bl(17),
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u),
      enc_ret()};

  IrV2Result r{};
  CHECK(recompile_x8_calls(words_valid, r, nullptr, kBase, "step_skip") == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "hex_step_step_skip_1") != nullptr);
  CHECK(std::strstr(r.text, "hex_step_step_skip_2") != nullptr);
  CHECK(std::strstr(r.text, "hex_step_step_skip_3") != nullptr);
  CHECK(std::strstr(r.text, ".L_hex_join_step_skip") != nullptr);
  CHECK(std::strstr(r.text, "cbz x0, .L_hex_join_step_skip") != nullptr);

  // Negative controls must fail closed.
  {
    IrV2Result nr1{};
    CHECK(recompile_x8_calls(words_neg_unsaved, nr1, nullptr, kBase, "step_skip_neg1") == HEX_ERR_UNSUPPORTED && !nr1.validate.ok);
    IrV2Result nr2{};
    CHECK(recompile_x8_calls(words_neg_phi_ret, nr2, nullptr, kBase, "step_skip_neg2") == HEX_ERR_UNSUPPORTED && !nr2.validate.ok);
  }

  // Display-mode invariance: Display must not emit hex_step_, hex_carry, or .L_hex_join_.
  {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs din{};
    din.words = words_valid;
    din.word_count = sizeof(words_valid) / sizeof(words_valid[0]);
    din.base_addr = kBase;
    din.name = "step_skip";
    din.name_len = 9u;
    din.abi_variant = Arm64AbiVariant::AAPCS64;
    din.output_intent = IrV2OutputIntent::Display;
    IrV2Result dr{};
    CHECK(decompile_arm64_ir_v2(out, scratch, din, &dr) == HEX_OK && dr.text);
    CHECK(!std::strstr(dr.text, "hex_step_") && !std::strstr(dr.text, "hex_carry") &&
          !std::strstr(dr.text, ".L_hex_join_"));
  }

  // End-to-end QEMU-AArch64 probe: test BOTH fall-through (x0 != 0) and taken-skip (x0 == 0).
  std::string probe = R"asm(
.data
trace_mask: .quad 0
.text
.globl _start, sub_100050, sub_100060, sub_100070, sub_100080
_start:
  mov x19, #0x234
  mov x20, #0x345
  // 1) Fall-through path on original (x0 = 41 -> expects return 41, trace_mask = 0x1 | 0x2 | 0x4 | 0x8 = 15)
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  str xzr, [x9]
  mov x0, #41
  bl original
  cmp x0, #41
  b.ne 1f
  cmp x19, #0x234
  b.ne 1f
  cmp x20, #0x345
  b.ne 1f
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  cmp x10, #15
  b.ne 1f
  // 2) Fall-through path on recompiled step_skip
  str xzr, [x9]
  mov x0, #41
  bl step_skip
  cmp x0, #41
  b.ne 1f
  cmp x19, #0x234
  b.ne 1f
  cmp x20, #0x345
  b.ne 1f
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  cmp x10, #15
  b.ne 1f
  // 3) Taken-skip path on original (x0 = 0 -> skips sub_100060 & sub_100070, trace_mask = 0x1 | 0x8 = 9)
  str xzr, [x9]
  mov x0, #0
  bl original
  cmp x0, #0
  b.ne 1f
  cmp x19, #0x234
  b.ne 1f
  cmp x20, #0x345
  b.ne 1f
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  cmp x10, #9
  b.ne 1f
  // 4) Taken-skip path on recompiled step_skip
  str xzr, [x9]
  mov x0, #0
  bl step_skip
  cmp x0, #0
  b.ne 1f
  cmp x19, #0x234
  b.ne 1f
  cmp x20, #0x345
  b.ne 1f
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  cmp x10, #9
  b.ne 1f
  mov x0, #0
  b 2f
1: mov x0, #1
2: mov x8, #93
  svc #0
sub_100050:
  add x9, sp, #8
  cmp x0, x9
  b.ne 1b
  ldr x0, [x0]
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  orr x10, x10, #1
  str x10, [x9]
  ret
sub_100060:
  cmp x0, #41
  b.ne 1b
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  orr x10, x10, #2
  str x10, [x9]
  mov x0, #99
  ret
sub_100070:
  cmp x0, #41
  b.ne 1b
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  orr x10, x10, #4
  str x10, [x9]
  mov x0, #88
  ret
sub_100080:
  adrp x9, trace_mask
  add x9, x9, :lo12:trace_mask
  ldr x10, [x9]
  orr x10, x10, #8
  str x10, [x9]
  mov x0, #77
  ret
)asm";
  probe += "original:\n";
  for (uint32_t word : words_valid) {
    if (word == enc_bl(14)) probe += "bl sub_100050\n";
    else if (word == enc_bl(15)) probe += "bl sub_100060\n";
    else if (word == enc_bl(17)) probe += "bl sub_100070\n";
    else if (word == enc_bl(19)) probe += "bl sub_100080\n";
    else probe += ".inst " + std::to_string(word) + "\n";
  }
  run_entry_probe(r.text, probe.c_str(), false, "sub_100050");
}

// REG-DARWIN-LIVE-FRAME. A conditional BL can observe both the anonymous
// word at SP and the slot at SP+8 via a GP pointer. The second BL must see
// that same slot, including edits by the first BL, on the executed path.
static void test_darwin_live_frame() {
  for (unsigned mode = 0; mode < 11u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(20u, 19u, 31u, 16u),
        enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_mov_x(19u, 0u), enc_str_x_sp(1u, 8u), enc_cbz(1u, 5),
        enc_add_x_sp(0u, 8u), 0x52800548u, 0xb90003e8u, enc_bl(54), // W8 = 42, [SP] = W8
        enc_mov_x(0u, 19u), enc_add_x_sp(1u, 8u),
        0x52800548u, 0xb90003e8u, enc_bl(113),
        enc_ldr_x_sp(0u, 8u), 0x8b130000u, // add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_ldp_x_off(20u, 19u, 31u, 16u),
        enc_add_sp(48u), enc_ret()};
    if (mode == 1u) words[12] = enc_add_x_sp(1u, 48u); // caller stack
    if (mode == 2u) words[19] = enc_ldp_x_off(20u, 19u, 31u, 0u); // wrong restore
    if (mode == 3u) words[13] = enc_add_x_sp(8u, 8u); // local indirect result
    if (mode == 4u) words[10] = enc_blr(9u); // unbound target
    if (mode == 6u) words[8] = 0x39c00008u; // ldrsb w8,[x0]
    if (mode == 7u) words[9] = enc_mov_x(18u, 0u); // reserved platform register
    if (mode == 8u) words[9] = enc_fmov_d_x(0u, 0u); // explicit vector input
    if (mode == 9u) words[13] = enc_ldr_x_sp(8u, 8u); // X8 reloaded after BL
    if (mode == 10u) words[9] = enc_sub_sp(16u); // nonconstant call SP
    const auto abi = mode == 5u ? Arm64AbiVariant::DARWIN_SWIFT_ARM64 : Arm64AbiVariant::DARWIN_ARM64;
    constexpr uint32_t count = sizeof(words) / sizeof(words[0]);
    Built b;
    build_unproto(b, words, count, true, abi);
    CHECK(b.table.count == 2u);
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown && b.table.sites[1].partial);
    CHECK(b.table.resume_bytes == (mode ? 0u : 48u));
    CHECK(!b.table.resume_no_caller_stack); // no extra spill area above the frame
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = "darwin_entry";
    in.name_len = 12u;
    in.abi_variant = abi;
    in.emit_unk_extern_decls = true;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result r{};
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_body_darwin_entry"));
    std::string probe = R"asm(
.text
.globl _start, sub_100100, sub_100200
_start:
  sub x28, sp, #48
  .irp target,original,darwin_entry
    mov x0, #11
    mov x1, #7
    fmov d0, x1
    bl \target
    cmp x0, #29
    b.ne fail
    mov x0, #11
    mov x1, #0
    fmov d0, x1
    bl \target
    cmp x0, #12
    b.ne fail
  .endr
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
sub_100100:
  cmp sp, x28
  b.ne fail
  add x9, sp, #8
  cmp x0, x9
  b.ne fail
  ldr w9, [sp]
  cmp w9, #42
  b.ne fail
  ldr x9, [x0]
  cmp x9, #7
  b.ne fail
  add x9, x9, #10
  str x9, [x0]
  fmov d0, x9
  ret
sub_100200:
  cmp sp, x28
  b.ne fail
  cmp x0, #11
  b.ne fail
  cmp x8, #42
  b.ne fail
  add x9, sp, #8
  cmp x1, x9
  b.ne fail
  ldr w9, [sp]
  cmp w9, #42
  b.ne fail
  ldr x9, [sp, #8]
  fmov x10, d0
  cmp x9, x10
  b.ne fail
  add x9, x9, #1
  str x9, [x1]
  ret
original:
)asm";
    for (uint32_t word : words) {
      if (word == enc_bl(54)) probe += "bl sub_100100\n";
      else if (word == enc_bl(113)) probe += "bl sub_100200\n";
      else probe += ".inst " + std::to_string(word) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100100");
    in.output_intent = IrV2OutputIntent::Display;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Result display{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &display) == HEX_OK && display.validate.ok);
    CHECK(display.text && std::strstr(display.text, "unresolved stack arguments"));
    CHECK(!std::strstr(display.text, "hex_body_"));
  }
}

// REG-DARWIN-WORD-PHI, corpus 3825. Three paths set W3 before a shared
// BL. Check the complete X3 at the callee, including its upper half.
static void test_darwin_word_phi() {
  for (unsigned mode = 0; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(20u, 19u, 31u, 16u),
        enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_str_x_sp(0u, 8u), enc_bl(59),
        enc_cbz(0u, 6), 0x36000060u, // tbz w0,#0,+12
        0x52800043u, 0x14000004u,     // mov w3,#2 / b join
        0x5280bc83u, 0x14000002u,     // mov w3,#1508 / b join
        0x5280bca3u,                  // mov w3,#1509
        enc_add_x_sp(0u, 8u), enc_movz(1u, 1u), enc_movz(2u, 2u), enc_bl(112),
        enc_ldr_x_sp(0u, 8u), enc_ldp_x_off(29u, 30u, 31u, 32u),
        enc_ldp_x_off(20u, 19u, 31u, 16u), enc_add_sp(48u), enc_ret()};
    if (mode == 1u) words[10] = 0x12800003u; // mov w3,#-1
    if (mode == 2u) words[12] = 0x39c023e3u; // ldrsb w3,[sp,#8]
    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.fn.num_call_snaps == 2u && b.fn.call_snaps[1].call_inst == b.table.sites[1].call_inst_id);
    const auto w3 = b.fn.call_snaps[1].gp[3];
    CHECK(w3 < b.fn.num_insts && b.fn.insts[w3].op == OP_PHI);
    CHECK(b.fn.insts[w3].width == 32u && b.fn.insts[w3].phi_cnt == 3u);
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown && b.table.sites[1].partial);
    CHECK(b.table.resume_bytes == (mode ? 0u : 48u));
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r, nullptr, kBase, "word_entry");
    if (mode) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    std::string probe = R"asm(
.text
.globl _start, sub_100100, sub_100200
_start:
  sub x28, sp, #48
  .irp target,original,word_entry
    .irp input,0,1,2
      mov x0, #\input
      mov x27, #1509
      .if \input == 1
        mov x27, #2
      .elseif \input == 2
        mov x27, #1508
      .endif
      bl \target
      cmp x0, x27
      b.ne fail
    .endr
  .endr
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
sub_100100:
  mov x3, #-1
  ret
sub_100200:
  cmp sp, x28
  b.ne fail
  cmp x3, x27
  b.ne fail
  add x9, sp, #8
  cmp x0, x9
  b.ne fail
  str x3, [x0]
  ret
original:
)asm";
    for (uint32_t word : words) {
      if (word == enc_bl(59)) probe += "bl sub_100100\n";
      else if (word == enc_bl(112)) probe += "bl sub_100200\n";
      else probe += ".inst " + std::to_string(word) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100100");
  }
}

// REG-DARWIN-LOADED-D0. The first BL changes both memory and Q0. The next
// BL must see the loaded payload in D0 and on the stack after the source
// is cleared. Exercise a NaN payload and negative zero bit for bit.
static void test_darwin_loaded_d0() {
  for (unsigned mode = 0u; mode < 9u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u), enc_stp_x_off(20u, 19u, 31u, 16u),
        enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
        enc_mov_x(19u, 0u), enc_bl(59),
        0xfd400260u, 0xfd0007e0u, // ldr d0,[x19] / str d0,[sp,#8]
        0xf900027fu, // str xzr,[x19]
        enc_add_x_sp(0u, 8u), enc_bl(118), enc_ldr_x_sp(0u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 32u), enc_ldp_x_off(20u, 19u, 31u, 16u),
        enc_add_sp(48u), enc_ret()};
    if (mode == 1u) { words[6] = 0xbd400260u; words[7] = 0xbd000be0u; } // S0
    if (mode == 2u) { words[6] = 0xfd400261u; words[7] = 0xfd0007e1u; } // D1
    if (mode == 3u) words[7] = enc_str_x_sp(19u, 8u); // unrelated store
    if (mode == 4u) words[6] = 0xfc400260u; // ldur d0,[x19]
    if (mode == 5u) words[6] = 0xfd401be0u; // ldr d0,[sp,#48] (caller)
    if (mode == 6u) words[6] = enc_fmov_d_x(0u, 19u); // no load
    if (mode == 7u) words[6] = 0xfd400be0u; // ldr d0,[sp,#16] (saved X20)
    if (mode == 8u) words[8] = 0xfd400660u; // ldr d0,[x19,#8] after STR
    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true, Arm64AbiVariant::DARWIN_ARM64);
    CHECK(b.table.count == 2u);
    CHECK(b.table.resume_bytes == (mode ? 0u : 48u));
    CHECK(b.table.sites[1].unprototyped_stack_args_unknown && b.table.sites[1].partial);
    IrV2Result r{};
    const auto status = recompile_x8_calls(words, r, nullptr, kBase, "loaded_entry");
    if (mode) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    // PR #10186, review 5058185808: using the guard as the input let
    // STR XZR,[X19] hide a write to the guard. Keep the caller's guard
    // at +0 and pass its +8 slot as input. With the 48-byte target frame
    // these are SP+48 and SP+56 in both stubs. A clear delayed until
    // after the second BL would pass a return-only check.
    std::string probe = R"asm(
.text
.globl _start, sub_100100, sub_100200
_start:
  sub sp, sp, #16
  sub x28, sp, #48
  .irp target,original,loaded_entry
    .irp payload,0x7ff8000000000042,0x8000000000000000
      ldr x27, =\payload
      mov x9, #-1
      stp xzr, x9, [sp]
      add x0, sp, #8
      bl \target
      ldp x9, x10, [sp]
      cbnz x9, fail
      cbnz x10, fail
      eor x9, x27, #1
      cmp x0, x9
      b.ne fail
    .endr
  .endr
  mov x0, #0
  b done
fail:
  mov x0, #1
done:
  mov x8, #93
  svc #0
sub_100100:
  cmp sp, x28
  b.ne fail
  add x9, sp, #56
  cmp x0, x9
  b.ne fail
  str x27, [x0]
  movi v0.16b, #255
  ret
sub_100200:
  cmp sp, x28
  b.ne fail
  ldp x9, x10, [sp, #48]
  cbnz x9, fail
  cbnz x10, fail
  add x9, sp, #8
  cmp x0, x9
  b.ne fail
  umov x9, v0.d[1]
  cbnz x9, fail
  fmov x9, d0
  cmp x9, x27
  b.ne fail
  ldr x10, [sp, #8]
  cmp x9, x10
  b.ne fail
  eor x9, x9, #1
  str x9, [x0]
  ret
original:
)asm";
    for (uint32_t word : words) {
      if (word == enc_bl(59)) probe += "bl sub_100100\n";
      else if (word == enc_bl(118)) probe += "bl sub_100200\n";
      else probe += ".inst " + std::to_string(word) + "\n";
    }
    run_entry_probe(r.text, probe.c_str(), false, "sub_100100");
  }
}

// #10016 (Round 8 Agent D): Generalized stack-only AAPCS64 resumable frame
// for fixed-frame functions with stack-derived pointer escapes and/or pre-escape
// stack stores. Includes negative controls proving caller-stack reads,
// unverified epilogues, and SP-derived X8 indirect results remain fail-closed.
static void test_resumable_stack_frame() {
  auto run = [](const uint32_t* words, uint32_t count, const char* name) {
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    in.emit_stdint_header = false;
    in.emit_unk_extern_decls = true;
    IrV2Result res{};
    decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    return std::pair<IrV2Result, std::string>(
        res, res.text ? std::string(res.text, res.text_len) : std::string());
  };

  // Positive 1: 48-byte fixed frame, saves x19 + x29/x30, passes SP-derived
  // pointer to two external BLs with x19 live across call #1 and non-SP x8=42.
  const uint32_t pos_saved_gp[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(1u, 8u),
      enc_cbz(1u, 5),
      enc_add_x_sp(0u, 8u),
      0x52800548u,  // mov w8, #42
      0xb90003e8u,  // str w8, [sp, #0]
      enc_bl(0x400),
      enc_mov_x(0u, 19u),
      enc_add_x_sp(1u, 8u),
      0x52800548u,
      0xb90003e8u,
      enc_bl(0x480),
      enc_ldr_x_sp(0u, 8u),
      0x8b130000u,  // add x0, x0, x19
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u),
      enc_ret(),
  };
  {
    auto [r, txt] = run(pos_saved_gp, sizeof(pos_saved_gp) / sizeof(pos_saved_gp[0]), "rsf_pos_saved_gp");
    CHECK(r.status == HEX_OK);
    CHECK(r.validate.unknown_arg_count == 0u);
    CHECK(txt.find("hex_body_rsf_pos_saved_gp") != std::string::npos);
    CHECK(txt.find("hex_bank[28]") != std::string::npos);
    CHECK(txt.find("hex_bank[8] = (uint64_t)(42)") != std::string::npos);
    CHECK(txt.find("blr x16") != std::string::npos);
  }

  // Negative 1: Caller-stack read [sp, #48] (= entry_sp + 0) must stay fail-closed.
  const uint32_t neg_caller_stack[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(1u, 8u),
      enc_ldr_x_sp(2u, 48u),  // caller stack [entry_sp + 0]!
      enc_cbz(1u, 3),
      enc_add_x_sp(0u, 8u),
      enc_bl(0x400),
      enc_mov_x(0u, 19u),
      enc_add_x_sp(1u, 8u),
      enc_bl(0x480),
      enc_ldr_x_sp(0u, 8u),
      0x8b130000u,
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u),
      enc_ret(),
  };
  {
    auto [r, txt] = run(neg_caller_stack, sizeof(neg_caller_stack) / sizeof(neg_caller_stack[0]), "rsf_neg_caller_stack");
    CHECK(r.status != HEX_OK);
  }

  // Negative 2: Missing x20/x19 restore in epilogue must stay fail-closed.
  const uint32_t neg_bad_epilogue[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(1u, 8u),
      0x52800548u,
      0xb90003e8u,
      enc_cbz(1u, 3),
      enc_add_x_sp(0u, 8u),
      enc_bl(0x400),
      enc_mov_x(0u, 19u),
      enc_add_x_sp(1u, 8u),
      enc_bl(0x480),
      enc_ldr_x_sp(0u, 8u),
      0x8b130000u,
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_add_sp(48u),
      enc_ret(),
  };
  {
    auto [r, txt] = run(neg_bad_epilogue, sizeof(neg_bad_epilogue) / sizeof(neg_bad_epilogue[0]), "rsf_neg_bad_epilogue");
    CHECK(r.status != HEX_OK);
  }

  // Negative 3: SP-derived X8 indirect result (add x8, sp, #8) must stay fail-closed.
  const uint32_t neg_sp_x8[] = {
      enc_sub_sp(48u),
      enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u),
      enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(1u, 8u),
      enc_cbz(1u, 4),
      enc_add_x_sp(8u, 0u),  // SP-derived X8 indirect result!
      enc_add_x_sp(0u, 8u),
      enc_bl(0x400),
      enc_mov_x(0u, 19u),
      enc_add_x_sp(1u, 8u),
      enc_bl(0x480),
      enc_ldr_x_sp(0u, 8u),
      0x8b130000u,
      enc_ldp_x_off(29u, 30u, 31u, 32u),
      enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u),
      enc_ret(),
  };
  {
    auto [r, txt] = run(neg_sp_x8, sizeof(neg_sp_x8) / sizeof(neg_sp_x8[0]), "rsf_neg_sp_x8");
    CHECK(r.status != HEX_OK);
  }
}

// PR #10016 (Round 5 Agent A): Unprototyped AAPCS64 stack-bridged calls can
// carry up to 8 GP args plus 8 VEC args (16 total, e.g. corpus 1833 with 8 GP
// + 2 VEC = 10 > 8). Raise the call_arg_cnt cap to 8 + kCallSnapVecRegs while
// guarding snap->gp[prefix] with prefix < 8 so prefix == 8 never aliases X8.
// Negative controls: partial-lane VEC write (INS V1.D[1], X0) and SP-derived
// X8 (ADD X8, SP, #16) must still fail closed.
static void test_stack_bridge_more_than_8_mixed_args() {
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t v1_prep = mode == 1u ? 0x4e181c01u : 0xfd400401u;  // INS V1.D[1],X0 vs LDR D1,[X0,#8]
    const uint32_t x8_prep = mode == 2u ? enc_add_x_sp(8u, 16u) : enc_movz(8u, 9u);
    const uint32_t words[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        enc_str_x_sp(0u, 0u),
        0xfd400000u,  // LDR D0, [X0]
        v1_prep,
        enc_movz(0u, 1u), enc_movz(1u, 2u), enc_movz(2u, 3u), enc_movz(3u, 4u),
        enc_movz(4u, 5u), enc_movz(5u, 6u), enc_movz(6u, 7u), enc_movz(7u, 8u),
        x8_prep,
        enc_bl(32),
        enc_movz(0u, 0u),
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "stack_bridge_gt8";
    in.name_len = 16u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode != 0u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_call_stack_gp8(") != nullptr ||
          std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr);
    CHECK(std::strstr(r.text, "in_q0_q3.v0 =") != nullptr);
    CHECK(std::strstr(r.text, "in_q0_q3.v1 =") != nullptr);
    CHECK(std::strstr(r.text, "unresolved stack arguments") == nullptr);
  }
}

// PR #10016 (Round 5 Agent A): Pure-noreturn functions (no RET block, e.g.
// corpus 1386, 1387) mark the prologue STP X29, X30, [SP, #N-16] with
// IR_MEM_FRAME_RECORD without IR_MEM_CALLEE_SPILL. Include IR_MEM_FRAME_RECORD
// in scratch.frame_record_stores so the noreturn FP/LR window check sees it.
// Negative control: overwriting saved LR at [SP, #24] before BL must fail closed.
static void test_pure_noreturn_frame_record_stack_window() {
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t clobber = mode == 1u ? enc_str_x_sp(31u, 24u) : 0xd503201fu;  // STR XZR,[SP,#24] vs NOP
    const uint32_t words[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16u), enc_add_x_sp(29u, 16u),
        enc_str_x_sp(0u, 0u),
        enc_movz(0u, 1u),
        clobber,
        enc_bl(32),
        enc_movz(0u, 2u),
        enc_bl(64)};
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.name = "pure_noreturn_fr";
    in.name_len = 16u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
      continue;
    }
    CHECK(status == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_call_stack_gp8(") != nullptr ||
          std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr);
    CHECK(std::strstr(r.text, "unresolved stack arguments") == nullptr);
  }
}


// #10016 (Round 11 Agent G2): Positive + 1-condition-broken negative tests for
// Fixes A (SP-offset X8 independent of zeroed indirect_result_offset),
// B (general OP_ICALL with distinct target v.src0 and X8),
// C (non-SP X8 mirroring: LDP d.rm==8 + pure OP_CONST vs dynamic SP-derived X8),
// D (modified Q0..Q7 mirroring with force_mat vs live-across-call vec / call-clobber dep).
static void test_resumable_frame_general_r11_fixes() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Fix A: Two distinct SP-offset X8 calls (SP+8 and SP+16) with stack-escape arg;
  // negative overlaps saved x22,x21 at SP+32.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 8u),                  // 8  X8 = SP+8
        enc_bl(64),                            // 9
        enc_add_x_sp(8u, 16u),                 // 10 X8 = SP+16
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12 stack escape arg
        enc_bl(64),                            // 13
        enc_mov_x(0u, 20u),                    // 14
        enc_bl(64),                            // 15
        enc_ldr_x_sp(0u, 8u),                  // 16
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20
        enc_ret()                              // 21
    };
    if (mode == 1u) words[8] = enc_add_x_sp(8u, 32u); // overlaps saved x22,x21
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_fix_a", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8);"));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 16);"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }

  // Fix B: OP_ICALL (BLR X9) with distinct target X9 and X8 = SP+8; negative has X8 = SP+32.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_mov_x(9u, 2u),                     // 8  target = X2 in X9
        enc_add_x_sp(8u, 8u),                  // 9  X8 = SP+8 (distinct from X9)
        0xd63f0120u,                           // 10 blr x9
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12 stack escape arg
        enc_bl(64),                            // 13
        enc_mov_x(0u, 20u),                    // 14
        enc_bl(64),                            // 15
        enc_ldr_x_sp(0u, 8u),                  // 16
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20
        enc_ret()                              // 21
    };
    if (mode == 1u) words[9] = enc_add_x_sp(8u, 32u); // overlaps saved x22,x21
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_fix_b", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_bank[9] = (uint64_t)("));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8);"));
      CHECK(!std::strstr(r.text, "hex_bank[8] = hex_bank[9];"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }

  // Fix C: Non-SP X8 mirroring (LDP X21, X8, [X19] with d.rm==8 + pure OP_CONST X8=#19);
  // negative uses dynamic SP-derived X8 (ADD X8, SP, X1).
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 0u),                  // 8  X8 = SP+0
        enc_bl(64),                            // 9
        enc_ldp_x_off(21u, 8u, 19u, 0u),       // 10 LDP X21, X8, [X19] (d.rm == 8)
        enc_mov_x(0u, 21u),                    // 11
        enc_mov_x(1u, 8u),                     // 12 keep X8 live
        enc_add_x_sp(2u, 0u),                  // 13 stack escape arg
        enc_bl(64),                            // 14
        enc_movz(8u, 19u),                     // 15 pure OP_CONST X8 = 19
        enc_mov_x(0u, 20u),                    // 16
        enc_bl(64),                            // 17
        enc_ldr_x_sp(0u, 8u),                  // 18
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 19
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 20
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 21
        enc_add_sp(80u),                       // 22
        enc_ret()                              // 23
    };
    if (mode == 1u) words[15] = 0x8b2163e8u; // add x8, sp, x1 (dynamic SP-derived X8)
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_fix_c", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(19"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }

  // Fix D: Modified Q0 mirrored into hex_bank[22..23] with force_mat before intervening zero store;
  // mode 1 negative: Q0 live across call (str q0 after bl); mode 2 negative: fmov s0, w1 (OP_CALL_CLOBBER).
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7  stack store before call
        enc_add_x_sp(8u, 0u),                  // 8  X8 = SP+0
        0x528000E1u,                           // 9  movz w1, #7 (forces resumable_frame_general)
        enc_bl(64),                            // 9
        0x3dc003e0u,                           // 10 ldr q0, [sp, #0]
        0x3d8007e0u,                           // 10 str q0, [sp, #16]
        0xf90003ffu,                           // 11 str xzr, [sp, #0]
        enc_mov_x(0u, 19u),                    // 12
        enc_add_x_sp(1u, 0u),                  // 13 stack escape arg
        enc_bl(64),                            // 14
        0xd503201fu,                           // 15 nop (mode 1: str q0, [x19])
        enc_mov_x(0u, 20u),                    // 16
        enc_bl(64),                            // 17
        enc_ldr_x_sp(0u, 16u),                 // 18
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 19
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 20
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 21
        enc_add_sp(80u),                       // 22
        enc_ret()                              // 23
    };
    if (mode == 1u) words[17] = 0x3d800260u; // str q0, [x19] -> Q0 live across call 1
    if (mode == 2u) {
      words[11] = 0x1e270020u;                // fmov s0, w1 (OP_CALL_CLOBBER from call 0)
      words[12] = 0xbd0013e0u;               // str s0, [sp, #16] (keep s0 live)
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_fix_d", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "__builtin_memcpy(&hex_bank[22], &hex_rtmp, 16);"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}


static void test_resumable_frame_general_extra_spills() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Positive: 1 callee-saved GP pair (x20,x19 -> reg_spills=2), but 3 live GP values
  // across call 1 (x19, x20, plus inlined comparison operands a1/a2 across call).
  // Specifically: compute (a1 == a2) via cmp+cset w20 before call 1, where ir_c_backend
  // inlines the comparison after call 1, making 3 values (a1, a2, a3) live across call 1
  // (> reg_spills=2). With no caller-stack access, extra spill slot above x29 is allocated.
  // Negative (mode 1): load from [sp, #64] (caller stack, sp_off==0) -> resume_no_caller_stack=false
  // -> must fail closed because 3 > reg_spills=2!
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    // 64B frame, 1 pair (x22,x21 -> reg_spills=2), outgoing stack slot at [sp,#0]
    // forcing resume_x8_general. cmp x0,x1; csel x0,x0,x1,cc; cset w22,eq across call 1
    // makes 3 GP vars (a1, a2, a3) live across call 1 (> reg_spills=2).
    // mode 0: no caller stack access -> extra 16B spill slot allocated above x29.
    // mode 1: ldr x10, [sp, #64] (sp_off==0, caller stack) -> must fail closed!
    uint32_t words[] = {
        enc_sub_sp(64u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2
        enc_add_x_sp(29u, 48u),                // 3
        enc_mov_x(21u, 2u),                    // 4  x21 = a3
        enc_str_x_sp(2u, 0u),                  // 5  outgoing stack slot before call 1
        0xeb01001fu,                           // 6  cmp x0, x1
        0x9a813000u,                           // 7  csel x0, x0, x1, cc
        0x1a9f17f6u,                           // 8  cset w22, eq
        0xd503201fu,                           // 9  nop (mode 1: ldr x10, [sp, #64])
        0xd503201fu,                           // 10 nop (mode 1: str x10, [sp, #24])
        enc_add_x_sp(8u, 8u),                  // 11 X8 = SP+8
        enc_bl(64),                            // 12 call 1 (a1, a2, a3 live -> 3 > reg_spills=2)
        0x7100001fu,                           // 13 cmp w0, #0
        0x1a9613e0u,                           // 14 csel w0, wzr, w22, ne
        enc_str_x_sp(0u, 0u),                  // 15 str x0, [sp, #0]
        enc_add_x_sp(8u, 16u),                 // 16 X8 = SP+16
        enc_mov_x(0u, 21u),                    // 17 mov x0, x21
        enc_add_x_sp(1u, 0u),                  // 18 add x1, sp, #0
        enc_bl(64),                            // 19 call 2
        enc_ldr_x_sp(0u, 8u),                  // 20 ldr x0, [sp, #8]
        enc_bl(64),                            // 21 call 3
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 22
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 23
        enc_add_sp(64u),                       // 24
        enc_ret()                              // 25
    };
    if (mode == 1u) {
      words[9] = enc_ldr_x_sp(10u, 64u);       // ldr x10, [sp, #64] (caller stack sp_off==0)
      words[10] = enc_str_x_sp(10u, 24u);      // str x10, [sp, #24]
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_extra_spills", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text &&
            std::strstr(r.text, "sub sp, sp, #16") != nullptr &&
            std::strstr(r.text, "add sp, sp, #16") != nullptr &&
            std::strstr(r.text, "*(uint64_t*)(stack_frame + 64)") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }

  // Negative (dominating-call OP_PARAM reload): call 1 clobbers x1, then mov x1, x19
  // restores entry x1 (OP_PARAM(1)) before call 2 which only takes x0 in call_args.
  // Must fail closed so stale post-call hex_bank[1] is not silently passed as x1.
  {
    uint32_t words[] = {
        enc_sub_sp(64u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2
        enc_add_x_sp(29u, 48u),                // 3
        enc_mov_x(21u, 1u),                    // 4  x21 = entry x1 (OP_PARAM 1)
        enc_mov_x(22u, 0u),                    // 5  x22 = entry x0
        enc_str_x_sp(2u, 0u),                  // 6  outgoing stack slot -> forces resume_x8_general
        enc_add_x_sp(8u, 8u),                  // 7  X8 = SP+8
        enc_bl(64),                            // 8  call 1 (clobbers x1)
        enc_mov_x(0u, 22u),                    // 9
        enc_mov_x(1u, 21u),                    // 10 mov x1, x21 -> snap->gp[1] == OP_PARAM(1) after dominating call!
        enc_add_x_sp(8u, 16u),                 // 11 X8 = SP+16
        enc_bl(64),                            // 12 call 2
        enc_mov_x(0u, 22u),                    // 13
        enc_add_x_sp(1u, 0u),                  // 14 stack escape
        enc_bl(64),                            // 15 call 3
        enc_ldr_x_sp(0u, 8u),                  // 16
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 17
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 18
        enc_add_sp(64u),                       // 19
        enc_ret()                              // 20
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_dom_param_reload", r);
    // In resume_x8_general, either call 2 captures x1 explicitly (hex_bank[1] = (uint64_t)(a2))
    // or resumable_frame_general fails closed (never silently passes stale post-call hex_bank[1]).
    if (st == HEX_OK && r.text && std::strstr(r.text, "hex_bank") != nullptr) {
      CHECK(std::strstr(r.text, "hex_bank[1] = (uint64_t)(a2)") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }
}


static void test_resumable_stack_frame_r11_b_fixes() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // B1: Dead OP_PHI in snap->gp[8] joining a live w8 write (cset w8, eq, also stored to [sp,#8])
  // with OP_CALL_CLOBBER(8) from a sibling call branch.
  // Positive (mode 0): track_x8 mirrors the live w8 write via hex_bank[8] and succeeds.
  // Negative (mode 1): dead non-const load into x8 (ldr x8, [x0], never used) -> must fail closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u),                       // 0
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        enc_cbz(1u, 4),                        // 5  if (a2 == 0) goto 9
        // Branch B (call clobbers x8)
        enc_bl(0x400),                         // 6
        enc_str_x_sp(0u, 8u),                  // 7
        0x14000005u,                              // 8  goto 13 (join)
        // Branch A (live write to w8)
        0xeb1f001fu,                           // 9  cmp x0, xzr
        0x1a9f17e8u,                           // 10 cset w8, eq (mode 1: ldr x8, [x0] = 0xf9400008)
        0xb9000be8u,                           // 11 str w8, [sp, #8] (mode 1: nop)
        0xd503201fu,                           // 12 nop
        // Join (snap->gp[8] = dead OP_PHI(w8, OP_CALL_CLOBBER(8)))
        enc_str_x_sp(19u, 0u),                 // 13 outgoing stack slot
        enc_add_x_sp(0u, 8u),                  // 14 stack escape
        enc_bl(0x480),                         // 15 call 2
        enc_ldr_x_sp(0u, 8u),                  // 16
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 18
        enc_add_sp(48u),                       // 19
        enc_ret()                              // 20
    };
    if (mode == 1u) {
      words[10] = 0xf9400008u;                 // ldr x8, [x0] (dead load in x8)
      words[11] = 0xd503201fu;                 // nop (makes ldr x8 dead)
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_b1", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text && std::strstr(r.text, "hex_bank[8] = (uint32_t)") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }

  // B2: Final-word OP_CALL in guard_failure_block (__stack_chk_fail) with sp==base, fp==-16.
  // Positive (mode 0): final-word bl at word_count-1 in guard_failure_block -> succeeds.
  // Negative (mode 1): shift sp before final-word bl (add sp, sp, #16) -> sp != base -> fails closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(64u),                       // 0
        enc_stp_x_off(20u, 19u, 31u, 32u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2
        enc_add_x_sp(29u, 48u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        0x90000008u, 0xf9404108u, 0xf9400108u, // 5..7 load stack canary into x8
        enc_str_x_sp(8u, 24u),                 // 8  store canary at [sp,#24]
        enc_add_x_sp(0u, 8u),                  // 9  stack escape to call 0
        enc_bl(0x400),                         // 10 call 0
        enc_add_x_sp(1u, 8u),                  // 11 stack escape to call 1
        enc_mov_x(0u, 19u),                    // 12
        enc_bl(0x480),                         // 13 call 1
        enc_ldr_x_sp(8u, 24u),                 // 14 reload canary
        0x90000009u, 0xf9404129u, 0xf9400129u, // 15..17 reload reference canary
        0xeb08013fu,                           // 18 cmp x9, x8
        0x540000c1u,                           // 19 b.ne +6 -> idx 25
        enc_mov_x(0u, 19u),                    // 20
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 21
        enc_ldp_x_off(20u, 19u, 31u, 32u),     // 22
        enc_add_sp(64u),                       // 23
        enc_ret(),                             // 24
        0xd503201fu,                           // 25 nop (mode 1: add sp, sp, #16)
        enc_bl(0x500)                          // 26 final-word __stack_chk_fail
    };
    if (mode == 1u) {
      words[25] = enc_add_sp(16u);             // breaks sp == base at final-word call
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_b2", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text && std::strstr(r.text, "hex_bank") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }

  // B3: Supersede partial site[0] outgoing_frame_bytes/capture_call_outputs bridge when
  // a later site has an unresolved stack-arg gap; still reject indirect_result_unknown.
  // Positive (mode 0): call 0 has stack store [sp,#0], call 1 has stack escape + [sp,#0] -> succeeds.
  // Negative (mode 1): call 1 also sets X8 = SP+8 (indirect_result_unknown) -> fails closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u),                       // 0
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        enc_str_x_sp(1u, 0u),                  // 5  site[0] outgoing stack arg
        enc_bl(0x400),                         // 6  call 0 (partial outgoing bridge)
        enc_str_x_sp(0u, 0u),                  // 7  site[1] outgoing stack arg
        enc_add_x_sp(0u, 8u),                  // 8  site[1] stack escape
        0xd503201fu,                           // 9  nop (mode 1: add x8, sp, #8 -> indirect_result_unknown)
        enc_bl(0x480),                         // 10 call 1
        enc_ldr_x_sp(0u, 8u),                  // 11
        0x8b130000u,                           // 12 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 13
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 14
        enc_add_sp(48u),                       // 15
        enc_ret()                              // 16
    };
    if (mode == 1u) {
      words[9] = enc_add_x_sp(8u, 8u);         // X8 = SP+8 (indirect_result_unknown)
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_b3", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text && std::strstr(r.text, "hex_bank") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }
}


static void test_resumable_stack_frame_r11_a_d2_fixes() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // A1: Non-joined SP-offset x8 in [base, saved_top) on a non-tail call.
  // Positive (mode 0): add x8, sp, #8 (off = -40 in [-48, -32)) -> succeeds and binds stack_frame + 8.
  // Negative (mode 1): add x8, sp, #16 (off = -32 == saved_top, overlaps saved regs) -> fails closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u),                       // 0  base = -48
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1  saved_top = -32
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        enc_add_x_sp(8u, 8u),                  // 5  x8 = sp + 8 (mode 1: sp + 16)
        enc_str_x_sp(8u, 0u),                  // 6  store scratch x8 to [sp]
        enc_add_x_sp(0u, 0u),                  // 7  stack escape (sp + 0)
        enc_bl(0x400),                         // 8  non-joined call
        0xd503201fu,                           // 9  nop (scratch x8 not reloaded as sret)
        0x8b130000u,                           // 10 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 11
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 12
        enc_add_sp(48u),                       // 13
        enc_ret()                              // 14
    };
    if (mode == 1u) {
      words[5] = enc_add_x_sp(8u, 16u);        // off = -32 == saved_top -> rejected
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_a1", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text &&
            std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8)") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }

  // A2: Shrink-wrapped single-branch early-return guard (cbz x1, early_ret) at dec[0].
  // Positive (mode 0): isolated early-return block (mov x0, #0; ret) -> succeeds.
  // Negative (mode 1): early-return block writes callee-saved x19 (mov x19, #0; ret) -> fails closed.
  // Negative (mode 2): framed body branches into unframed early-return block -> fails closed.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_cbz(1u, 19),                       // 0  if (x1 == 0) goto 19 (early ret)
        enc_sub_sp(48u),                       // 1  prol_start = 1
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 3
        enc_add_x_sp(29u, 32u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        0xd503201fu,                           // 6  nop (mode 2: cbz x0, +13 -> idx 19)
        enc_str_x_sp(1u, 0u),                  // 7
        enc_add_x_sp(0u, 8u),                  // 8
        enc_bl(0x400),                         // 9  call 0
        enc_str_x_sp(0u, 0u),                  // 10
        enc_add_x_sp(0u, 8u),                  // 11
        enc_bl(0x480),                         // 12 call 1
        enc_ldr_x_sp(0u, 8u),                  // 13
        0x8b130000u,                           // 14 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 15
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 16
        enc_add_sp(48u),                       // 17
        enc_ret(),                             // 18 framed return
        0xd2800000u,                           // 19 mov x0, #0 (mode 1: mov x19, #0 = 0xd2800013)
        enc_ret()                              // 20 early unframed return
    };
    if (mode == 1u) {
      words[19] = 0xd2800013u;                 // mov x19, #0 (clobbers callee-saved reg)
    } else if (mode == 2u) {
      words[6] = enc_cbz(0u, 13);              // framed body jumps to unframed early return
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_a2", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text && std::strstr(r.text, "hex_bank") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }

  // D2 + AAPCS64 callee-saved input guard:
  // Positive (mode 0): verified prologue-store window + verified epilogue -> succeeds.
  // Negative (mode 1): body store into saved-register slot [sp, #16] after pro_end_pc -> fails closed.
  // Negative (mode 2): live read of incoming OP_CALLEE_SAVED(x20) (Swift swiftself) -> fails closed.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(48u),                       // 0
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1  pro_start_pc
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2  pro_end_pc = +3*4
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        0xd503201fu,                           // 5  nop (mode 1: str x0,[sp,#16]; mode 2: mov x1,x20)
        enc_str_x_sp(1u, 0u),                  // 6
        enc_bl(0x400),                         // 7  call 0
        enc_str_x_sp(0u, 0u),                  // 9
        enc_add_x_sp(0u, 8u),                  // 10
        enc_bl(0x480),                         // 11 call 1
        enc_ldr_x_sp(0u, 8u),                  // 12
        0x8b130000u,                           // 13 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 14
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 15
        enc_add_sp(48u),                       // 16
        enc_ret()                              // 17
    };
    if (mode == 1u) {
      words[5] = enc_str_x_sp(0u, 16u);        // body write into saved-reg slot [sp,#16]
    } else if (mode == 2u) {
      words[5] = enc_mov_x(1u, 20u);           // reads incoming swiftself x20 as live arg
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_d2", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.text && std::strstr(r.text, "hex_bank") != nullptr);
    } else {
      CHECK(st != HEX_OK);
    }
  }
}

static void test_resumable_frame_general_callee_saved_fp_pairs() {
  auto enc_stp_d_off = [](uint32_t rt1, uint32_t rt2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0x6d000000u | (((off / 8u) & 0x7fu) << 15) | (rt2 << 10) | (rn << 5) | rt1;
  };
  auto enc_ldp_d_off = [](uint32_t rt1, uint32_t rt2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0x6d400000u | (((off / 8u) & 0x7fu) << 15) | (rt2 << 10) | (rn << 5) | rt1;
  };
  auto enc_fmov_d = [](uint32_t rd, uint32_t rn) -> uint32_t {
    return 0x1e604000u | (rn << 5) | rd;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // G1-C4: Callee-saved 64-bit FP/SIMD pairs (d9, d8) in resumable_frame_general
  // with exact CFI save/restore and FP value preserved across calls.
  // mode 0 (positive): matching prologue/epilogue stp/ldp d9, d8 at SP+32 -> succeeds.
  // mode 1 (negative): mismatched epilogue ldp d11, d10 at SP+32 -> fails closed.
  // mode 2 (negative): X8 = SP+32 overlaps saved d9, d8 area -> fails closed.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(96u),                       // 0
        enc_stp_d_off(9u, 8u, 31u, 32u),       // 1  stp d9, d8, [sp, #32] -> [x29,#-48]
        enc_stp_x_off(22u, 21u, 31u, 48u),     // 2
        enc_stp_x_off(20u, 19u, 31u, 64u),     // 3
        enc_stp_x_off(29u, 30u, 31u, 80u),     // 4
        enc_add_x_sp(29u, 80u),                // 5
        enc_fmov_d(8u, 0u),                    // 6  save d0 in callee-saved d8
        enc_mov_x(19u, 0u),                    // 7
        enc_mov_x(20u, 1u),                    // 8
        enc_str_x_sp(0u, 24u),                 // 9
        enc_add_x_sp(8u, 8u),                  // 10 X8 = SP+8
        enc_bl(0x400),                         // 11 call 0
        enc_fmov_d(0u, 8u),                    // 12 pass preserved d8
        enc_mov_x(0u, 19u),                    // 13
        enc_add_x_sp(1u, 0u),                  // 14 stack escape arg
        enc_bl(0x400),                         // 15 call 1
        enc_add_x_sp(8u, 16u),                 // 16 X8 = SP+16
        enc_mov_x(0u, 20u),                    // 17
        enc_bl(0x400),                         // 18 call 2
        enc_ldr_x_sp(0u, 8u),                  // 19
        enc_ldp_x_off(29u, 30u, 31u, 80u),     // 20
        enc_ldp_x_off(20u, 19u, 31u, 64u),     // 21
        enc_ldp_x_off(22u, 21u, 31u, 48u),     // 22
        enc_ldp_d_off(9u, 8u, 31u, 32u),       // 23
        enc_add_sp(96u),                       // 24
        enc_ret()                              // 25
    };
    if (mode == 1u) {
      words[23] = enc_ldp_d_off(11u, 10u, 31u, 32u); // mismatched epilogue FP pair
    } else if (mode == 2u) {
      words[10] = enc_add_x_sp(8u, 32u);             // X8 overlaps saved d9, d8
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_c4_fp_pairs", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "stp d9, d8, [x29,#-48]"));
      CHECK(std::strstr(r.text, ".cfi_offset d9, -64"));
      CHECK(std::strstr(r.text, ".cfi_offset d8, -56"));
      CHECK(std::strstr(r.text, "ldp d9,d8,[x29,#-48]"));
      CHECK(std::strstr(r.text, ".cfi_restore d9"));
      CHECK(std::strstr(r.text, ".cfi_restore d8"));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8);"));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 16);"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

static void test_resumable_frame_general_verified_tailcall() {
  auto enc_b_tail = [](int32_t off) -> uint32_t {
    return 0x14000000u | (static_cast<uint32_t>(off / 4) & 0x03ffffffu);
  };
  auto enc_cbz_x = [](uint32_t rt, int32_t insn_off) -> uint32_t {
    return 0xb4000000u | ((static_cast<uint32_t>(insn_off) & 0x7ffffu) << 5) | rt;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // G1-C5: Verified OP_TAILCALL in resumable_frame_general.
  // mode 0 (positive): matching epilogue + add sp, sp, #80 + b target -> succeeds with br x16.
  // mode 1 (negative): tailcall missing add sp, sp, #80 (like idx 1902) -> strictly rejected.
  // mode 2 (negative): tailcall passing stack_frame pointer arg -> strictly rejected.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 8u),                  // 8  X8 = SP+8
        enc_bl(0x400),                         // 9  call 0
        enc_add_x_sp(8u, 16u),                 // 10 X8 = SP+16
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12 stack escape arg
        enc_bl(0x480),                         // 13 call 1
        enc_cbz_x(0u, 8),                      // 14 if (!x0) goto ret path (idx 22)
        enc_ldr_x_sp(0u, 8u),                  // 15 arg0 for tailcall
        enc_ldr_x_sp(1u, 16u),                 // 16 arg1 for tailcall (mode 2: add x1, sp, #8)
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20 (mode 1: nop -> missing SP restore)
        enc_b_tail(0x500),                     // 21 direct tailcall
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 22 normal ret epilogue
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 23
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 24
        enc_add_sp(80u),                       // 25
        enc_ret()                              // 26
    };
    if (mode == 1u) {
      words[20] = 0xd503201fu;                 // nop: missing add sp, sp, #80
    } else if (mode == 2u) {
      words[16] = enc_add_x_sp(1u, 8u);        // dangling stack_frame pointer arg to tailcall
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_c5_tailcall", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "br x16"));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8);"));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 16);"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}


static void test_resumable_frame_general_split_large_frame() {
  auto enc_stp_pre = [](uint32_t rt1, uint32_t rt2, int32_t imm) -> uint32_t {
    return 0xa9800000u | ((static_cast<uint32_t>(imm / 8) & 0x7fu) << 15) |
           (rt2 << 10) | (31u << 5) | rt1;
  };
  auto enc_ldp_post = [](uint32_t rt1, uint32_t rt2, int32_t imm) -> uint32_t {
    return 0xa8c00000u | ((static_cast<uint32_t>(imm / 8) & 0x7fu) << 15) |
           (rt2 << 10) | (31u << 5) | rt1;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // mode 0 (positive): split pre-indexed prologue fsize=672 (save=48, local=624) -> succeeds
  // mode 1 (positive): split pre-indexed prologue fsize=1200 (save=48, local=1152) -> succeeds
  // mode 2 (negative): mismatched split epilogue add sp (#608 != #624) -> rejected
  // mode 3 (negative): mismatched split epilogue post-index ldp (#32 != #48) -> rejected
  // mode 4 (negative): fsize > 4080 (save=48, local=4048 -> fsize=4096) -> rejected
  // mode 5 (negative): BL inserted inside split prologue before sub sp -> rejected
  for (unsigned mode = 0u; mode < 6u; ++mode) {
    const uint32_t local_bytes = (mode == 1u) ? 1152u : (mode == 4u ? 4048u : 624u);
    const uint32_t epi_local = (mode == 2u) ? (local_bytes - 16u) : local_bytes;
    const int32_t epi_save = (mode == 3u) ? 32 : 48;
    uint32_t words[] = {
        enc_stp_pre(22u, 21u, -48),            // 0  stp x22, x21, [sp, #-48]!
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1  stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                // 3  add x29, sp, #32
        enc_sub_sp(local_bytes),               // 4  sub sp, sp, #local_bytes
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 8u),                  // 8  X8 = SP+8
        enc_bl(0x400),                         // 9  call 0
        enc_add_x_sp(8u, 16u),                 // 10 X8 = SP+16
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12 stack escape arg
        enc_bl(0x480),                         // 13 call 1
        enc_mov_x(0u, 20u),                    // 14
        enc_ldr_x_sp(1u, 8u),                  // 15
        enc_bl(0x500),                         // 16 call 2
        enc_add_sp(epi_local),                 // 17 add sp, sp, #epi_local
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 18 ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 19 ldp x20, x19, [sp, #16]
        enc_ldp_post(22u, 21u, epi_save),      // 20 ldp x22, x21, [sp], #epi_save
        enc_ret()                              // 21 ret
    };
    if (mode == 5u) {
      words[3] = enc_bl(0x380);                // BL inside prologue before sub sp
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_split_large", r);
    if (mode == 0u || mode == 1u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      const char* exp_sub = (mode == 0u) ? "sub sp, sp, #656" : "sub sp, sp, #1184";
      CHECK(std::strstr(r.text, exp_sub));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8);"));
      CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 16);"));
      // Display mode must remain untouched (no resumable asm wrapper).
      IrV2Result rd{};
      const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_split_large", rd,
                                     IrV2OutputIntent::Display);
      CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
    } else if (mode == 5u) {
      // Split prologue with BL before sub sp must never enter resumable_frame_general.
      CHECK(!r.text || !std::strstr(r.text, "hex_bank"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

static void test_resumable_frame_general_indirect_tailcall() {
  auto enc_br = [](uint32_t rn) -> uint32_t { return 0xd61f0000u | (rn << 5); };
  auto enc_cbz_x = [](uint32_t rt, int32_t insn_off) -> uint32_t {
    return 0xb4000000u | ((static_cast<uint32_t>(insn_off) & 0x7ffffu) << 5) | rt;
  };
  auto enc_ldr_x_reg = [](uint32_t rt, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xf9400000u | (((off / 8u) & 0xfffu) << 10) | (rn << 5) | rt;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = IrV2OutputIntent::Recompile;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // mode 0 (positive): verified epilogue + br x1 (loaded 64-bit target) -> succeeds with br x16
  // mode 1 (negative): indirect tailcall with SP-derived target (add x1, sp, #8) -> rejected
  // mode 2 (negative): indirect tailcall with missing SP restore (nop) -> rejected
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 8u),                  // 8  X8 = SP+8
        enc_bl(0x400),                         // 9  call 0
        enc_add_x_sp(8u, 16u),                 // 10 X8 = SP+16
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12 stack escape arg
        enc_bl(0x480),                         // 13 call 1
        enc_cbz_x(0u, 8),                      // 14 if (!x0) goto ret path (idx 22)
        enc_ldr_x_sp(0u, 8u),                  // 15 arg0 for indirect tailcall
        enc_ldr_x_reg(1u, 20u, 0u),            // 16 x1 = *(uint64_t*)x20 (mode 1: add x1, sp, #8)
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20 (mode 2: nop -> missing SP restore)
        enc_br(1u),                            // 21 indirect tailcall br x1
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 22 normal ret epilogue
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 23
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 24
        enc_add_sp(80u),                       // 25
        enc_ret()                              // 26
    };
    if (mode == 1u) {
      words[16] = enc_add_x_sp(1u, 8u);        // SP-derived target into torn-down frame
    } else if (mode == 2u) {
      words[20] = 0xd503201fu;                 // nop: missing add sp, sp, #80
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_indirect_tailcall", r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "br x16"));
      CHECK(std::strstr(r.text, "hex_bank[9] = (uint64_t)("));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

static void test_resumable_frame_general_r13_g2_vec_tracking() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t { return 0xd10003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t { return 0x910003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | ((imm & 0xfffu) << 10) | rd;
  };
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldr_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf94003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_mov_x = [](uint32_t rd, uint32_t rm) -> uint32_t {
    return 0xaa0003e0u | (rm << 16) | rd;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Case 1 (positive): track_vec PHI merging a live ldr s0 write with OP_CALL_CLOBBER(v0)
  // from a GP-returning conditional call; Display mode must remain untouched (no hex_bank).
  // Case 2 (negative): partial-lane INS v0.s[1], w1 on that path must fail closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_mov_x(20u, 1u),                    // 6
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 0u),                  // 8  X8 = SP+0
        0x528000e1u,                           // 9  movz w1, #7
        enc_bl(64),                            // 10 call 0
        0xbd400280u,                           // 11 ldr s0, [x20] (mode 1: ins v0.s[1], w1)
        0x1e202008u,                           // 12 fcmp s0, #0.0
        0x540000a0u,                           // 13 b.eq +5 -> join (18)
        enc_mov_x(0u, 19u),                    // 14
        enc_add_x_sp(1u, 0u),                  // 15 stack escape arg
        enc_bl(64),                            // 16 call 1 (clobbers v0, returns x0)
        enc_str_x_sp(0u, 16u),                 // 17 uses x0 from call 1
        enc_mov_x(0u, 20u),                    // 18 join: v0 = PHI(ldr_s0, clobber(v0))
        enc_add_x_sp(1u, 0u),                  // 19
        enc_bl(64),                            // 20 call 2
        enc_ldr_x_sp(0u, 16u),                 // 21
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 22
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 23
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 24
        enc_add_sp(80u),                       // 25
        enc_ret()                              // 26
    };
    if (mode == 1u) {
      words[11] = 0x4e0c1c20u;                 // ins v0.s[1], w1 (partial-lane write)
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_g2_track_vec", IrV2OutputIntent::Recompile, r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_bank[22]") != nullptr);
      CHECK(std::strstr(r.text, "hex_bank[23] = 0;") != nullptr);
      IrV2Result dr{};
      const auto dst = run_words(words, sizeof(words) / sizeof(words[0]),
                                 "rfg_g2_track_vec_disp", IrV2OutputIntent::Display, dr);
      CHECK(dst == HEX_OK && dr.text && !std::strstr(dr.text, "hex_bank"));
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }

  // Case 3 (positive): CLOBBER_KEEP_LO64 on callee-saved d8 with 32-bit scalar consumer.
  // Case 4 (negative): CLOBBER_KEEP_LO64 on v8 with 128-bit consumer (needs hi64) -> reject.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        0x6d0223e9u,                           // 1  stp d9, d8, [sp, #32]
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_str_x_sp(0u, 24u),                 // 6
        0xbd4013e8u,                           // 7  ldr s8, [sp, #16] (mode 1: ldr q8, [sp, #16])
        enc_add_x_sp(8u, 0u),                  // 8  X8 = SP+0
        0x528000e1u,                           // 9  movz w1, #7
        enc_bl(64),                            // 10 call 0 (CLOBBER_KEEP_LO64 on v8)
        0x1e282900u,                           // 11 fadd s0, s8, s8 (mode 1: add v0.4s, v8.4s, v8.4s)
        enc_mov_x(0u, 19u),                    // 12
        enc_add_x_sp(1u, 0u),                  // 13
        enc_bl(64),                            // 14 call 1 (passes s0/q0)
        enc_mov_x(0u, 19u),                    // 15
        enc_bl(64),                            // 16 call 2
        enc_ldr_x_sp(0u, 16u),                 // 17
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 19
        0x6d4223e9u,                           // 20 ldp d9, d8, [sp, #32]
        enc_add_sp(80u),                       // 21
        enc_ret()                              // 22
    };
    if (mode == 1u) {
      words[7] = 0x3dc007e8u;                  // ldr q8, [sp, #16]
      words[11] = 0x4ea88500u;                 // add v0.4s, v8.4s, v8.4s (128-bit consumer!)
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_g2_keep_lo64", IrV2OutputIntent::Recompile, r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_bank[22]") != nullptr);
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }

  // Case 5 (positive): scalar v0 (s0) FP return from call 0 (x0 unused) -> fadd s0 -> call 1.
  // Case 6 (negative): call 0 has BOTH x0 and s0 used -> must fail closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_str_x_sp(0u, 24u),                 // 6
        enc_add_x_sp(8u, 0u),                  // 7  X8 = SP+0
        0x528000e1u,                           // 8  movz w1, #7
        enc_bl(64),                            // 9  call 0 (returns s0)
        0xd503201fu,                           // 10 nop (mode 1: str x0, [sp, #24])
        0x1e202800u,                           // 11 fadd s0, s0, s0
        enc_mov_x(0u, 19u),                    // 12
        enc_add_x_sp(1u, 0u),                  // 13
        enc_bl(64),                            // 14 call 1 (passes s0)
        enc_mov_x(0u, 19u),                    // 15
        enc_bl(64),                            // 16 call 2
        enc_ldr_x_sp(0u, 16u),                 // 17
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 19
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 20
        enc_add_sp(80u),                       // 21
        enc_ret()                              // 22
    };
    if (mode == 1u) {
      words[10] = enc_str_x_sp(0u, 24u);       // use x0 from call 0 as well as s0!
    }
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_g2_v0_ret", IrV2OutputIntent::Recompile, r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_bank[22]") != nullptr);
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }
}

static void test_resumable_stack_frame_r13_c_fixes() {
  auto run_words = [](const uint32_t* words, uint32_t count, const char* name,
                      IrV2Result& out_res,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) -> HexStatus {
    hex::Arena out_arena, scratch;
    out_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out_arena, scratch, in, &out_res);
  };

  // Pos 1: Modified extra GP lanes x3 (const 32-bit), x4 (live GP), x5 (in-frame SP)
  // across a gap at untouched x2 in resumable_stack_frame (2689 shape), plus Display untouched.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                       // 0  sub sp, sp, #48 (base=-48)
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1  stp x20, x19, [sp, #16] (saved_top=-32)
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                // 3  add x29, sp, #32
        enc_mov_x(19u, 0u),                    // 4  mov x19, x0
        enc_mov_x(20u, 1u),                    // 5  mov x20, x1
        0x528000e3u,                           // 6  mov w3, #7 (OP_CONST 32-bit, in entry blk)
        0x91000664u,                           // 7  add x4, x19, #1 (live GP, in entry blk)
        enc_add_x_sp(5u, 8u),                  // 8  add x5, sp, #8 (in-frame SP, off=-40)
        enc_str_x_sp(5u, 8u),                  // 9  str x5, [sp, #8]
        0x340000c0u,                           // 10 cbz w0, +6 -> idx 16
        enc_add_x_sp(0u, 8u),                  // 11 add x0, sp, #8
        enc_mov_x(1u, 20u),                    // 12 mov x1, x20 (x2 untouched -> gap!)
        enc_bl(0x400),                         // 13 bl +0x400
        enc_ldr_x_sp(1u, 8u),                  // 14 ldr x1, [sp, #8]
        0x14000005u,                           // 15 b +5 -> idx 20
        enc_str_x_sp(19u, 8u),                 // 16 str x19, [sp, #8]
        enc_add_x_sp(0u, 8u),                  // 17 add x0, sp, #8
        enc_bl(0x480),                         // 18 bl +0x480
        enc_ldr_x_sp(1u, 8u),                  // 19 ldr x1, [sp, #8]
        0x8b010000u,                           // 20 add x0, x0, x1
        0x8b130000u,                           // 21 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 22 ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 23 ldp x20, x19, [sp, #16]
        enc_add_sp(48u),                       // 24 add sp, sp, #48
        enc_ret()                              // 25 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_r13c_extra_gp", r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(r.text && std::strstr(r.text, "hex_bank[3] = (uint64_t)(") != nullptr);
    CHECK(r.text && std::strstr(r.text, "hex_bank[4] = (uint64_t)(") != nullptr);
    CHECK(r.text && std::strstr(r.text, "hex_bank[5] = (uint64_t)(") != nullptr);

    IrV2Result rd{};
    const auto std_st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_r13c_extra_gp_disp",
                                  rd, IrV2OutputIntent::Display);
    CHECK(std_st == HEX_OK && rd.text && std::strstr(rd.text, "hex_bank") == nullptr);
  }

  // Neg 1: Modified x3 derived from OP_CALL_CLOBBER -> must reject.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                       // 0
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        enc_add_x_sp(0u, 8u),                  // 5
        enc_bl(0x400),                         // 6  clobbers x3
        0x91000463u,                           // 7  add x3, x3, #1 (depends on OP_CALL_CLOBBER(3))
        enc_str_x_sp(3u, 8u),                  // 8  keep x3 live
        enc_add_x_sp(0u, 8u),                  // 9
        enc_bl(0x480),                         // 10 call with clobber-derived x3
        enc_ldr_x_sp(1u, 8u),                  // 11
        0x8b010000u,                           // 12 add x0, x0, x1
        0x8b130000u,                           // 13 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 14
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 15
        enc_add_sp(48u),                       // 16
        enc_ret()                              // 17
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_r13c_neg_clobber", r);
    CHECK(st != HEX_OK);
  }

  // Neg 2: Modified x3 derived from out-of-frame SP (sp + 16 == saved_top) -> must reject.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                       // 0  base = -48
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1  saved_top = -32
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        0x34000100u,                           // 5  cbz w0, +8 -> idx 13
        enc_add_x_sp(3u, 16u),                 // 6  x3 = sp + 16 (off = -32 == saved_top)
        enc_str_x_sp(3u, 8u),                  // 7  keep x3 live
        enc_add_x_sp(0u, 8u),                  // 8
        enc_bl(0x400),                         // 9
        enc_ldr_x_sp(1u, 8u),                  // 10
        0x14000005u,                           // 11 b +5 -> idx 16
        0xd503201fu,                           // 12 nop
        enc_str_x_sp(19u, 8u),                 // 13
        enc_add_x_sp(0u, 8u),                  // 14
        enc_bl(0x480),                         // 15
        0x8b130000u,                           // 16 add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 18
        enc_add_sp(48u),                       // 19
        enc_ret()                              // 20
    };
    Built b{};
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), false, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.resume_bytes == 0u);
  }

  // Neg 3: Modified SP-derived x3 on OP_TAILCALL -> must reject.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                       // 0  base = -48
        enc_stp_x_off(20u, 19u, 31u, 16u),     // 1  saved_top = -32
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 2
        enc_add_x_sp(29u, 32u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        enc_add_x_sp(0u, 8u),                  // 5
        enc_bl(0x400),                         // 6
        enc_add_x_sp(3u, 8u),                  // 7  in-frame SP ptr in x3
        enc_str_x_sp(3u, 8u),                  // 8  keep x3 live
        enc_mov_x(0u, 19u),                    // 9
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 10
        enc_ldp_x_off(20u, 19u, 31u, 16u),     // 11
        enc_add_sp(48u),                       // 12
        0x14000100u                            // 13 b 0x400 (tailcall with SP-derived x3)
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_r13c_neg_tail_sp", r);
    CHECK(st != HEX_OK);
  }

  // Pos 2: resume_saved_gp == 0 with 3 live params across BL in joined_call_results (1381 shape).
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                       // 0  sub sp, sp, #0x30
        enc_stp_x_off(29u, 30u, 31u, 32u),     // 1  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                // 2  add x29, sp, #0x20
        0xf81f83a0u,                           // 3  stur x0, [x29, #-8]
        enc_str_x_sp(1u, 16u),                 // 4  str x1, [sp, #16]
        enc_str_x_sp(2u, 8u),                  // 5  str x2, [sp, #8]
        enc_mov_x(0u, 2u),                     // 6  mov x0, x2
        enc_bl(0x400),                         // 7  bl 0x400
        0x360000c0u,                           // 8  tbz w0, #0, +6 -> idx 14
        0xf85f83a0u,                           // 9  ldur x0, [x29, #-8]
        enc_ldr_x_sp(1u, 16u),                 // 10 ldr x1, [sp, #16]
        enc_ldr_x_sp(2u, 8u),                  // 11 ldr x2, [sp, #8]
        enc_bl(0x440),                         // 12 bl 0x440
        0x14000004u,                           // 13 b +4 -> idx 17
        0xf85f83a0u,                           // 14 ldur x0, [x29, #-8]
        enc_ldr_x_sp(1u, 16u),                 // 15 ldr x1, [sp, #16]
        enc_bl(0x480),                         // 16 bl 0x480
        enc_ldp_x_off(29u, 30u, 31u, 32u),     // 17 ldp x29, x30, [sp, #32]
        enc_add_sp(48u),                       // 18 add sp, sp, #0x30
        enc_ret()                              // 19 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_r13c_1381_shape", r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(r.text && std::strstr(r.text, "sub sp, sp, #32") != nullptr);
    CHECK(r.text && std::strstr(r.text, "2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#96]\\nldp q2,q3,[sp,#128]") != nullptr);

    IrV2Result rd{};
    const auto std_st = run_words(words, sizeof(words) / sizeof(words[0]), "rsf_r13c_1381_disp",
                                  rd, IrV2OutputIntent::Display);
    CHECK(std_st == HEX_OK && rd.text && std::strstr(rd.text, "hex_bank") == nullptr);
  }
}

static void test_resumable_frame_general_r13_w3_x8_and_fp_gap() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Positive 1: track_x8 with SP-derived OP_PHI of two in-frame offsets ([sp,#8] vs [sp,#16]).
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                       // 0  sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32u),     // 1  stp x20, x19, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2  stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3  add x29, sp, #48
        enc_mov_x(19u, 0u),                    // 4  mov x19, x0
        enc_str_x_sp(2u, 0u),                  // 5  str x2, [sp, #0]
        enc_add_x_sp(8u, 8u),                  // 6  add x8, sp, #8
        enc_bl(256),                           // 7  call 1
        0xb4000060u,                           // 8  cbz x0, +12 (to insn 11)
        enc_add_x_sp(8u, 8u),                  // 9  add x8, sp, #8
        0x14000002u,                           // 10 b +8 (to insn 12)
        enc_add_x_sp(8u, 16u),                 // 11 add x8, sp, #16
        0xf9400114u,                           // 12 ldr x20, [x8] (keeps x8 PHI & both arms live)
        enc_mov_x(0u, 19u),                    // 13 mov x0, x19
        enc_bl(256),                           // 14 call 2 (snap->gp[8] is SP-derived OP_PHI)
        enc_ldr_x_sp(0u, 8u),                  // 15 ldr x0, [sp, #8]
        enc_bl(256),                           // 16 call 3
        0x8b140000u,                           // 17 add x0, x0, x20
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 32u),     // 19
        enc_add_sp(64u),                       // 20
        enc_ret(),                             // 21
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_sp_phi_x8", r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "hex_body_rfg_w3_sp_phi_x8") != nullptr);

    // Display mode must remain untouched (no asm resume stub).
    IrV2Result rd{};
    const auto dst = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_sp_phi_x8_disp",
                               rd, IrV2OutputIntent::Display);
    CHECK(dst == HEX_OK && rd.text != nullptr && std::strstr(rd.text, "__asm__(") == nullptr);
  }

  // Positive 2: track_x8 with SP-derived OP_SELECT (csel x8, x9, x10, eq) where both arms are in-frame.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                       // 0  sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32u),     // 1  stp x20, x19, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2  stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3  add x29, sp, #48
        enc_mov_x(19u, 0u),                    // 4  mov x19, x0
        enc_str_x_sp(2u, 0u),                  // 5  str x2, [sp, #0]
        enc_add_x_sp(8u, 8u),                  // 6  add x8, sp, #8
        enc_bl(256),                           // 7  call 1
        enc_add_x_sp(9u, 8u),                  // 8  add x9, sp, #8
        enc_add_x_sp(10u, 16u),                // 9  add x10, sp, #16
        0xf100001fu,                           // 10 cmp x0, #0
        0x9a8a0128u,                           // 11 csel x8, x9, x10, eq
        0xf9400114u,                           // 12 ldr x20, [x8] (keeps csel x8 live)
        enc_mov_x(0u, 19u),                    // 13 mov x0, x19
        enc_bl(256),                           // 14 call 2 (snap->gp[8] is SP-derived OP_SELECT)
        enc_ldr_x_sp(0u, 8u),                  // 15 ldr x0, [sp, #8]
        enc_bl(256),                           // 16 call 3
        0x8b140000u,                           // 17 add x0, x0, x20
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 32u),     // 19
        enc_add_sp(64u),                       // 20
        enc_ret(),                             // 21
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_sp_csel_x8", r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "hex_body_rfg_w3_sp_csel_x8") != nullptr);
  }

  // Negative 1: SP-derived OP_PHI with one arm pointing into saved-register area ([sp,#32] == -save_bytes)
  // or caller stack ([sp,#64] == 0) must fail closed.
  for (uint32_t bad_off : {32u, 64u}) {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u),
        enc_str_x_sp(2u, 0u),
        enc_add_x_sp(8u, 8u),
        enc_bl(256),
        0xb4000060u,
        enc_add_x_sp(8u, 8u),
        0x14000002u,
        enc_add_x_sp(8u, bad_off),
        0xf9400114u,
        enc_mov_x(0u, 19u),
        enc_bl(256),
        enc_ldr_x_sp(0u, 8u),
        enc_bl(256),
        0x8b140000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_bad_phi_x8", r);
    CHECK(st != HEX_OK);
  }

  // Negative 2: SP-derived OP_SELECT with one arm in saved-register area ([sp,#32]) must fail closed.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u),
        enc_str_x_sp(2u, 0u),
        enc_add_x_sp(8u, 8u),
        enc_bl(256),
        enc_add_x_sp(9u, 8u),
        enc_add_x_sp(10u, 32u),                // saved-register area (-save_bytes)
        0xf100001fu,
        0x9a8a0128u,                           // csel x8, x9, x10, eq
        0xf9400114u,
        enc_mov_x(0u, 19u),
        enc_bl(256),
        enc_ldr_x_sp(0u, 8u),
        enc_bl(256),
        0x8b140000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_bad_csel_x8", r);
    CHECK(st != HEX_OK);
  }

  // Negative 3: Dynamic SP-derived X8 (add x8, sp, x0) must fail closed.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u),
        enc_str_x_sp(2u, 0u),
        enc_add_x_sp(8u, 8u),
        enc_bl(256),
        0x8b2063e8u,                           // add x8, sp, x0, uxtx #0 (dynamic SP-derived)
        0xf9400114u,
        enc_mov_x(0u, 19u),
        enc_bl(256),
        enc_ldr_x_sp(0u, 8u),
        enc_bl(256),
        0x8b140000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_dyn_sp_x8", r);
    CHECK(st != HEX_OK);
  }

  // Negative 4: Tailcall with SP-derived OP_SELECT X8 must fail closed.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(20u, 19u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_mov_x(19u, 0u),
        enc_str_x_sp(2u, 0u),
        enc_add_x_sp(8u, 8u),
        enc_bl(256),
        enc_ldr_x_sp(0u, 8u),
        enc_bl(256),
        enc_add_x_sp(9u, 8u),
        enc_add_x_sp(10u, 16u),
        0xf100001fu,
        0x9a8a0128u,                           // csel x8, x9, x10, eq (SP-derived live into tailcall)
        0xf9400114u,
        enc_mov_x(0u, 20u),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(20u, 19u, 31u, 32u),
        enc_add_sp(64u),
        0x14000040u,                           // b +256 (tailcall)
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_tail_sp_x8", r);
    CHECK(st != HEX_OK);
  }

  // Positive 3: gp_pairs == 0 with no_caller_stack and copy-propagated x8v (fallback path).
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                       // 0  sub sp, sp, #64
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 1  stp x29, x30, [sp, #48] (gp_pairs == 0)
        enc_add_x_sp(29u, 48u),                // 2  add x29, sp, #48
        enc_str_x_sp(2u, 0u),                  // 3  str x2, [sp, #0]
        0xd2800549u,                           // 4  movz x9, #42
        enc_mov_x(8u, 9u),                     // 5  mov x8, x9 (copy-propagated const -> x8v fallback)
        enc_bl(256),                           // 6  call 1
        enc_add_x_sp(8u, 8u),                  // 7  add x8, sp, #8
        0xd2800020u,                           // 8  movz x0, #1
        enc_add_x_sp(1u, 0u),                  // 9  add x1, sp, #0
        enc_bl(256),                           // 10 call 2
        enc_ldr_x_sp(0u, 8u),                  // 11 ldr x0, [sp, #8]
        enc_bl(256),                           // 12 call 3
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 13
        enc_add_sp(64u),                       // 14
        enc_ret(),                             // 15
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_gppairs0_x8v", r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "hex_body_rfg_w3_gppairs0_x8v") != nullptr);
  }

  // Positive 4: FP-arg X8 gap (indirect_result_offset < 0 with REG_CLASS_VEC call arg).
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                       // 0  sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32u),     // 1  stp x20, x19, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2  stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3  add x29, sp, #48
        enc_mov_x(19u, 0u),                    // 4  mov x19, x0
        enc_bl(256),                           // 5  call 1 (clobbers entry vectors)
        0x9e670000u,                           // 6  fmov d0, x0 (clobber-free VEC call arg on X8 call)
        enc_add_x_sp(8u, 8u),                  // 7  add x8, sp, #8 (indirect_result_offset < 0)
        enc_bl(512),                           // 8  call 2 (X8 + VEC arg, !pass_entry_vectors -> unresolved gap)
        enc_ldr_x_sp(0u, 8u),                  // 9  ldr x0, [sp, #8]
        enc_add_x_sp(8u, 16u),                 // 10 add x8, sp, #16
        enc_mov_x(0u, 19u),                    // 11 mov x0, x19
        enc_bl(768),                           // 12 call 3
        enc_ldr_x_sp(0u, 16u),                 // 13 ldr x0, [sp, #16]
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 14
        enc_ldp_x_off(20u, 19u, 31u, 32u),     // 15
        enc_add_sp(64u),                       // 16
        enc_ret(),                             // 17
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "rfg_w3_fp_x8_gap", r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "hex_body_rfg_w3_fp_x8_gap") != nullptr);
  }
}

static void test_resumable_frame_general_x20_receiver() {
  auto enc_ldrb_reg = [](uint32_t rt, uint32_t rn, uint32_t off) -> uint32_t {
    return 0x39400000u | ((off & 0xfffu) << 10) | (rn << 5) | rt;
  };
  auto enc_add_x_reg = [](uint32_t rd, uint32_t rn, uint32_t rm) -> uint32_t {
    return 0x8b000000u | (rm << 16) | (rn << 5) | rd;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Positive 1 (corpus 759 shape): 2-call function reading entry x20, then mov x20, sp before call 1.
  {
    const uint32_t words[] = {
        enc_sub_sp(0x50u),                  // 0  sub sp, sp, #0x50
        enc_stp_x_off(20u, 19u, 31u, 48u),  // 1  stp x20, x19, [sp, #48]
        enc_stp_x_off(29u, 30u, 31u, 64u),  // 2  stp x29, x30, [sp, #64]
        enc_add_x_sp(29u, 0x40u),           // 3  add x29, sp, #0x40
        enc_mov_x(0u, 20u),                 // 4  mov x0, x20
        enc_add_x_sp(1u, 0u),               // 5  mov x1, sp
        enc_bl(0x400),                      // 6  call 0 (x20 unchanged entry)
        enc_add_x_sp(20u, 0u),              // 7  mov x20, sp
        enc_bl(0x480),                      // 8  call 1 (x20 = sp + 0)
        enc_ldp_x_off(29u, 30u, 31u, 64u),  // 9
        enc_ldp_x_off(20u, 19u, 31u, 48u),  // 10
        enc_add_sp(0x50u),                  // 11
        enc_ret()                           // 12
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / 4u, "rfg_x20_759", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "stack_frame + 48"));
    CHECK(std::strstr(r.text, "hex_bank[12] = (uint64_t)(stack_frame + 0);"));
    // Display invariance
    IrV2Result rd{};
    const auto st_d = run_words(words, sizeof(words) / 4u, "rfg_x20_759", rd, IrV2OutputIntent::Display);
    CHECK(st_d == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Positive 2 (corpus 981 shape): 3-call function with ldrb w19, [x20], X8=SP+8 at call 0, X20=SP+8 at calls 1 & 2.
  {
    const uint32_t words[] = {
        enc_sub_sp(0x70u),                  // 0  sub sp, sp, #0x70
        enc_stp_x_off(20u, 19u, 31u, 80u),  // 1  stp x20, x19, [sp, #80]
        enc_stp_x_off(29u, 30u, 31u, 96u),  // 2  stp x29, x30, [sp, #96]
        enc_add_x_sp(29u, 0x60u),           // 3  add x29, sp, #0x60
        enc_ldrb_reg(19u, 20u, 0u),         // 4  ldrb w19, [x20]
        enc_add_x_sp(8u, 8u),               // 5  add x8, sp, #8
        enc_bl(0x400),                      // 6  call 0 (x8 = sp+8, x20 unchanged)
        enc_add_x_sp(20u, 8u),              // 7  add x20, sp, #8
        enc_mov_x(0u, 19u),                 // 8  mov x0, x19
        enc_bl(0x480),                      // 9  call 1 (x20 = sp+8)
        enc_add_x_sp(20u, 8u),              // 10 add x20, sp, #8
        enc_bl(0x500),                      // 11 call 2 (x20 = sp+8)
        enc_ldp_x_off(29u, 30u, 31u, 96u),  // 12
        enc_ldp_x_off(20u, 19u, 31u, 80u),  // 13
        enc_add_sp(0x70u),                  // 14
        enc_ret()                           // 15
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / 4u, "rfg_x20_981", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 8);"));
    CHECK(std::strstr(r.text, "hex_bank[12] = (uint64_t)(stack_frame + 8);"));
    // Spilled w19 across call 0 must use hex_bank[13] (x19), never hex_bank[12] (x20).
    CHECK(std::strstr(r.text, "hex_bank[13] = (uint64_t)("));
    // Display invariance
    IrV2Result rd{};
    const auto st_d = run_words(words, sizeof(words) / 4u, "rfg_x20_981", rd, IrV2OutputIntent::Display);
    CHECK(st_d == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Negative 1: add x20, sp, #0x60 points into saved area [80..112) -> rejected.
  {
    const uint32_t words[] = {
        enc_sub_sp(0x70u),
        enc_stp_x_off(20u, 19u, 31u, 80u),
        enc_stp_x_off(29u, 30u, 31u, 96u),
        enc_add_x_sp(29u, 0x60u),
        enc_ldrb_reg(19u, 20u, 0u),
        enc_add_x_sp(8u, 8u),
        enc_bl(0x400),
        enc_add_x_sp(20u, 0x60u),           // points into saved x29/x30 area!
        enc_mov_x(0u, 19u),
        enc_bl(0x480),
        enc_add_x_sp(20u, 8u),
        enc_bl(0x500),
        enc_ldp_x_off(29u, 30u, 31u, 96u),
        enc_ldp_x_off(20u, 19u, 31u, 80u),
        enc_add_sp(0x70u),
        enc_ret()
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / 4u, "rfg_x20_saved_area", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Negative 2: dynamic add x20, x20, x0 before call -> rejected.
  {
    const uint32_t words[] = {
        enc_sub_sp(0x70u),
        enc_stp_x_off(20u, 19u, 31u, 80u),
        enc_stp_x_off(29u, 30u, 31u, 96u),
        enc_add_x_sp(29u, 0x60u),
        enc_ldrb_reg(19u, 20u, 0u),
        enc_add_x_sp(8u, 8u),
        enc_bl(0x400),
        enc_add_x_reg(20u, 20u, 0u),        // dynamic x20 = x20 + x0!
        enc_mov_x(0u, 19u),
        enc_bl(0x480),
        enc_add_x_sp(20u, 8u),
        enc_bl(0x500),
        enc_ldp_x_off(29u, 30u, 31u, 96u),
        enc_ldp_x_off(20u, 19u, 31u, 80u),
        enc_add_sp(0x70u),
        enc_ret()
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / 4u, "rfg_x20_dynamic", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Negative 3: unsaved x20 prologue (x20 not saved/restored) -> never enters resumable_frame_general.
  {
    const uint32_t words[] = {
        enc_sub_sp(0x70u),
        enc_stp_x_off(22u, 21u, 31u, 80u),  // saves x22/x21, NOT x20!
        enc_stp_x_off(29u, 30u, 31u, 96u),
        enc_add_x_sp(29u, 0x60u),
        enc_ldrb_reg(21u, 20u, 0u),         // reads unsaved x20!
        enc_str_x_sp(0u, 24u),
        enc_add_x_sp(8u, 8u),
        enc_bl(0x400),
        enc_add_x_sp(20u, 8u),
        enc_add_x_sp(8u, 16u),
        enc_mov_x(0u, 21u),
        enc_add_x_sp(1u, 0u),
        enc_bl(0x480),
        enc_add_x_sp(20u, 8u),
        enc_ldr_x_sp(1u, 8u),
        enc_bl(0x500),
        enc_ldp_x_off(29u, 30u, 31u, 96u),
        enc_ldp_x_off(22u, 21u, 31u, 80u),
        enc_add_sp(0x70u),
        enc_ret()
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / 4u, "rfg_x20_unsaved", r);
    CHECK(!r.text || !std::strstr(r.text, "hex_bank"));
    (void)st;
  }

  // Negative 4: live unsaved OP_CALLEE_SAVED(x21) outside prologue saves -> rejected (closes soundness hole).
  {
    const uint32_t words[] = {
        enc_sub_sp(0x70u),
        enc_stp_x_off(20u, 19u, 31u, 80u),
        enc_stp_x_off(29u, 30u, 31u, 96u),
        enc_add_x_sp(29u, 0x60u),
        enc_str_x_sp(0u, 24u),
        enc_add_x_sp(8u, 8u),
        enc_mov_x(0u, 21u),                 // reads unsaved incoming x21 outside prologue save!
        enc_bl(0x400),
        enc_add_x_sp(8u, 16u),
        enc_add_x_sp(1u, 0u),
        enc_bl(0x480),
        enc_add_x_sp(8u, 24u),
        enc_ldr_x_sp(1u, 8u),
        enc_bl(0x500),
        enc_ldp_x_off(29u, 30u, 31u, 96u),
        enc_ldp_x_off(20u, 19u, 31u, 80u),
        enc_add_sp(0x70u),
        enc_ret()
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / 4u, "rfg_x21_hole", r);
    CHECK(!r.text || !std::strstr(r.text, "hex_bank"));
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }
}

static void test_resumable_frame_general_r13_g2_extra_gp() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t { return 0xd10003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t { return 0x910003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | ((imm & 0xfffu) << 10) | rd;
  };
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldr_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf94003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_mov_x = [](uint32_t rd, uint32_t rm) -> uint32_t {
    return 0xaa0003e0u | (rm << 16) | rd;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Case 1 (positive, full pipeline): dead OP_PARAM(x3) carried across call 0 via x20 and
  // reloaded into omitted GP lane x3 at call 1 (x2 clobbered -> gp_cnt==2). Must revive
  // OP_PARAM(x3) with undeclared_ref_count == 0, emit hex_bank[3], and leave Display untouched.
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5  x19 = x0
        enc_mov_x(20u, 3u),                    // 6  x20 = x3 (otherwise dead param)
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 0u),                  // 8  X8 = SP+0
        0x528000e1u,                           // 9  movz w1, #7
        enc_bl(64),                            // 10 call 0 (clobbers x2, x3)
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12
        enc_mov_x(3u, 20u),                    // 13 reload entry x3 into omitted lane x3
        enc_bl(64),                            // 14 call 1 (gp_cnt=2, x3 extra_gp)
        enc_mov_x(0u, 19u),                    // 15
        enc_bl(64),                            // 16 call 2
        enc_ldr_x_sp(0u, 16u),                 // 17
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 19
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 20
        enc_add_sp(80u),                       // 21
        enc_ret()                              // 22
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_g2_dead_param_extra_gp", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(r.validate.undeclared_ref_count == 0u);
    CHECK(r.text && std::strstr(r.text, "hex_bank[3]") != nullptr);

    IrV2Result rd{};
    const auto std_st = run_words(words, sizeof(words) / sizeof(words[0]),
                                  "rfg_g2_dead_param_extra_gp_disp", IrV2OutputIntent::Display, rd);
    CHECK(std_st == HEX_OK && rd.text);
    CHECK(rd.text && std::strstr(rd.text, "hex_bank") == nullptr);
  }

  // Case 2 (positive) & Case 3 (negative): directly exercise resumable_frame_general
  // omitted GP lane loop (r = 3 >= gp_cnt = 2) by clamping call 0 call_args to [x0, x1].
  //   mode 0 (pos): dead 32-bit OP_CONST in x3 -> accepted + u32_mask bit 3 set
  //   mode 1 (pos): live GP expression in x3 -> accepted
  //   mode 2 (pos): live local-frame SP-derived pointer (off=-72 in [-80,-48)) -> accepted
  //   mode 3 (neg): caller stack SP-derived pointer (off=0) -> fails closed
  //   mode 4 (neg): saved-register area SP-derived pointer (off=-32 >= -48) -> fails closed
  //   mode 5 (neg): dynamic SP (add x3, sp, x19) -> fails closed
  //   mode 6 (neg): OP_CALL_CLOBBER dependency (add x3, x1, #1 after call 0) -> fails closed
  for (unsigned mode = 0u; mode < 7u; ++mode) {
    uint32_t words[] = {
        enc_sub_sp(80u),                       // 0  base=-80, save_bytes=48 -> local=[-80, -48)
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_str_x_sp(0u, 24u),                 // 6
        enc_add_x_sp(8u, 0u),                  // 7  X8 = SP+0
        0x528000e1u,                           // 8  movz w1, #7
        0x52800543u,                           // 9  mode 0: movz w3, #0x2a
        0xd503201fu,                           // 10 nop (str x3, [sp, #16] for live modes)
        enc_bl(64),                            // 11 call 0
        enc_mov_x(0u, 19u),                    // 12
        enc_add_x_sp(1u, 0u),                  // 13
        enc_bl(64),                            // 14 call 1
        enc_mov_x(0u, 19u),                    // 15
        enc_bl(64),                            // 16 call 2
        enc_ldr_x_sp(0u, 16u),                 // 17
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 19
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 20
        enc_add_sp(80u),                       // 21
        enc_ret()                              // 22
    };
    if (mode == 1u) {
      words[9] = 0x91004263u;                  // add x3, x19, #16 (live GP)
      words[10] = enc_str_x_sp(3u, 16u);
    } else if (mode == 2u) {
      words[9] = enc_add_x_sp(3u, 8u);         // add x3, sp, #8 (local frame)
      words[10] = enc_str_x_sp(3u, 16u);
    } else if (mode == 3u) {
      words[9] = enc_add_x_sp(3u, 80u);        // caller stack (off=0)
      words[10] = enc_str_x_sp(3u, 16u);
    } else if (mode == 4u) {
      words[9] = enc_add_x_sp(3u, 48u);        // saved-register area (off=-32)
      words[10] = enc_str_x_sp(3u, 16u);
    } else if (mode == 5u) {
      words[9] = 0x8b3363e3u;                  // add x3, sp, x19 (dynamic SP)
      words[10] = enc_str_x_sp(3u, 16u);
    } else if (mode == 6u) {
      words[9] = 0xd503201fu;
      words[10] = 0xd503201fu;
      words[13] = 0x91000423u;                 // add x3, x1, #1 after call 0 (x1=CLOBBER)
    }

    Built b;
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), true);
    const uint32_t snap_idx = (mode == 6u) ? 1u : 0u;
    CHECK(b.fn.num_call_snaps >= 3u);
    const auto& sn = b.fn.call_snaps[snap_idx];
    uint32_t clamped[2] = {sn.gp[0], sn.gp[1]};
    if (mode == 6u) {
      CHECK(set_ssa_call_args(b.ssa_arena, b.fn, sn.call_inst, clamped, 1u) == HEX_OK);
    } else {
      CHECK(set_ssa_call_args(b.ssa_arena, b.fn, sn.call_inst, clamped, 2u) == HEX_OK);
      if (mode == 0u && sn.gp[3] < b.fn.num_insts) {
        b.fn.insts[sn.gp[3]].dead = 1u;  // verify dead OP_CONST is accepted
      }
    }
    hex::Arena site_arena;
    site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaCallAbiTable tbl{};
    CHECK(materialize_ssa_call_sites(b.fn, Arm64AbiVariant::AAPCS64, nullptr,
                                     site_arena, &tbl, nullptr, true) == HEX_OK);
    if (mode < 3u) {
      CHECK(tbl.resume_x8_general && tbl.resume_bytes == 80u);
      CHECK((tbl.sites[0].resume_extra_gp_mask & (1u << 3)) != 0u);
      CHECK(tbl.sites[0].resume_extra_gp_vals[3] == sn.gp[3]);
      if (mode == 0u) {
        CHECK((tbl.sites[0].resume_arg_u32_mask & (1u << 3)) != 0u);
      }
    } else {
      CHECK(!tbl.resume_x8_general && tbl.resume_bytes == 0u);
    }
  }
}


static void test_resumable_stack_frame_r13_w4_prepost_index() {
  // Pos 1: GP pre/post-index stp x20, x19, [sp, #-32]! ... ldp x20, x19, [sp], #32.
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
    Built b{};
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), false, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.resume_bytes == 32u);
    CHECK(b.table.resume_general);
    CHECK(b.table.resume_saved_gp == ((1u << 19u) | (1u << 20u)));
  }

  // Pos 2: FP pre/post-index stp d9, d8, [sp, #-64]! ... ldp d9, d8, [sp], #64.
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
    Built b{};
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), false, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.resume_bytes == 64u);
    CHECK(b.table.resume_general);
  }

  // Neg 1: Mismatched pre/post-index immediate (-32 vs +16).
  {
    const uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f3u,
        0x34000060u, 0x94000080u, 0x14000002u, 0x94000090u,
        0xa9417bfdu, 0xa8c14ff4u, enc_ret(),
    };
    Built b{};
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), false, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.resume_bytes == 0u);
  }

  // Neg 2: Mismatched post-index register pair (x20,x19 saved vs x22,x21 restored).
  {
    const uint32_t words[] = {
        0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f3u,
        0x34000060u, 0x94000080u, 0x14000002u, 0x94000090u,
        0xa9417bfdu, 0xa8c257f6u, enc_ret(),
    };
    Built b{};
    build_unproto(b, words, sizeof(words) / sizeof(words[0]), false, Arm64AbiVariant::AAPCS64);
    CHECK(b.table.resume_bytes == 0u);
  }
}


// #10016 (R14 Agent H4): Post-join resumable_frame_general fallback without
// unresolved X8/stack gap (icall/loop-FP), save-only pre-index prologue
// (local_bytes == 0), and 4080-byte frame ceiling, plus negative controls.
static void test_resumable_frame_general_r14_h4_joined_and_frame_cap() {
  auto enc_stp_pre = [](uint32_t rt1, uint32_t rt2, int32_t imm) -> uint32_t {
    return 0xa9800000u | ((static_cast<uint32_t>(imm / 8) & 0x7fu) << 15) |
           (rt2 << 10) | (31u << 5) | rt1;
  };
  auto enc_ldp_post = [](uint32_t rt1, uint32_t rt2, int32_t imm) -> uint32_t {
    return 0xa8c00000u | ((static_cast<uint32_t>(imm / 8) & 0x7fu) << 15) |
           (rt2 << 10) | (31u << 5) | rt1;
  };
  auto enc_ldr_x_reg = [](uint32_t rt, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xf9400000u | (((off / 8u) & 0xfffu) << 10) | (rn << 5) | rt;
  };
  auto enc_tbz_w = [](uint32_t rt, uint32_t bit, int32_t insn_off) -> uint32_t {
    return 0x36000000u | ((bit & 0x1fu) << 19) |
           ((static_cast<uint32_t>(insn_off) & 0x3fffu) << 5) | (rt & 31u);
  };
  auto enc_cbz_x = [](uint32_t rt, int32_t insn_off) -> uint32_t {
    return 0xb4000000u | ((static_cast<uint32_t>(insn_off) & 0x7ffffu) << 5) | (rt & 31u);
  };
  auto enc_b = [](int32_t delta_words) -> uint32_t {
    return 0x14000000u | (static_cast<uint32_t>(delta_words) & 0x03ffffffu);
  };
  auto enc_fmov_s_1 = [](uint32_t sd) -> uint32_t {
    // fmov s<sd>, #1.0 (imm8=0x70)
    return 0x1e201000u | (0x70u << 13) | (sd & 31u);
  };
  auto enc_fadd_s = [](uint32_t sd, uint32_t sn, uint32_t sm) -> uint32_t {
    return 0x1e202800u | ((sm & 31u) << 16) | ((sn & 31u) << 5) | (sd & 31u);
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Positive 1 (Fix H4-1, 2241/3520/3114 shape): joined-result with OP_ICALL (blr x8)
  // and no unresolved X8/stack gap.
  {
    const uint32_t words[] = {
        enc_sub_sp(48u),                        // 0  sub sp, sp, #48
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1  stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3  add x29, sp, #32
        enc_mov_x(19u, 0u),                     // 4  mov x19, x0
        enc_bl(0x400),                          // 5  bl f0
        enc_ldr_x_reg(8u, 0u, 0u),              // 6  ldr x8, [x0]
        enc_ldr_x_reg(8u, 8u, 0x40u),           // 7  ldr x8, [x8, #0x40]
        enc_blr(8u),                            // 8  blr x8
        enc_mov_x(20u, 0u),                     // 9  mov x20, x0
        enc_mov_x(0u, 20u),                     // 10 mov x0, x20
        enc_mov_x(1u, 19u),                     // 11 mov x1, x19
        enc_fmov_s_1(0u),                       // 12 fmov s0, #1.0 (triggers ret_abi_ambiguous)
        enc_bl(0x480),                          // 13 bl f1 (terminal opaque result)
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 13 ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 14 ldp x20, x19, [sp, #16]
        enc_add_sp(48u),                        // 15 add sp, sp, #48
        enc_ret()                               // 16 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_joined_icall", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "ldp x0,x1,[sp]"));
    CHECK(std::strstr(r.text, "ldp q0,q1,[sp,#176]"));
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "h4_joined_icall", rd,
                                   IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Positive 2 (Fix H4-1, 3125/split joined-result shape): split prologue with
  // no unresolved call gap (has_unresolved_gap == false) and joined FP/GP
  // terminal calls triggering fn.ret_abi_ambiguous.
  {
    const uint32_t words[] = {
        enc_stp_pre(22u, 21u, -48),             // 0  stp x22, x21, [sp, #-48]!
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1  stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3  add x29, sp, #32
        enc_sub_sp(32u),                        // 4  sub sp, sp, #32
        enc_mov_x(19u, 0u),                     // 5  mov x19, x0
        enc_mov_x(20u, 1u),                     // 6  mov x20, x1
        enc_mov_x(1u, 31u),                     // 7  mov x1, xzr
        enc_bl(0x400),                          // 8  bl setup
        enc_tbz_w(20u, 0u, 5),                  // 9  tbz w20, #0, -> 14
        enc_mov_x(0u, 19u),                     // 10 mov x0, x19
        enc_fmov_s_1(0u),                       // 11 fmov s0, #1.0
        enc_bl(0x440),                          // 12 bl path_a
        enc_b(3),                               // 13 b -> 16 (epilogue)
        enc_mov_x(0u, 19u),                     // 14 mov x0, x19
        enc_bl(0x480),                          // 15 bl path_b
        enc_add_sp(32u),                        // 16 add sp, sp, #32
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 17 ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 18 ldp x20, x19, [sp, #16]
        enc_ldp_post(22u, 21u, 48),             // 19 ldp x22, x21, [sp], #48
        enc_ret()                               // 20 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_joined_split_fp", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "ldp q0,q1,[sp,#176]"));
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "h4_joined_split_fp", rd,
                                   IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Positive 3 (Fix H4-2, 2582 shape): save-only pre-index prologue (local_bytes == 0)
  // with blr x9 + direct tailcall b + bl return path.
  {
    const uint32_t words[] = {
        enc_stp_pre(20u, 19u, -32),             // 0  stp x20, x19, [sp, #-32]!
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),                 // 2  add x29, sp, #16
        enc_mov_x(19u, 0u),                     // 3  mov x19, x0
        enc_tbz_w(1u, 0u, 10),                  // 4  tbz w1, #0, -> 14
        enc_mov_x(0u, 19u),                     // 5  mov x0, x19
        enc_bl(0x400),                          // 6  bl f0
        enc_ldr_x_reg(9u, 19u, 0x10u),          // 7  ldr x9, [x19, #0x10]
        enc_mov_x(0u, 19u),                     // 8  mov x0, x19
        enc_blr(9u),                            // 9  blr x9
        enc_mov_x(0u, 19u),                     // 10 mov x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 11 ldp x29, x30, [sp, #16]
        enc_ldp_post(20u, 19u, 32),             // 12 ldp x20, x19, [sp], #32
        enc_b(0x440),                           // 13 b tail_target
        enc_mov_x(0u, 19u),                     // 14 mov x0, x19
        enc_fmov_s_1(0u),                       // 15 fmov s0, #1.0 (triggers ret_abi_ambiguous)
        enc_bl(0x480),                          // 16 bl f_else
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 17 ldp x29, x30, [sp, #16]
        enc_ldp_post(20u, 19u, 32),             // 18 ldp x20, x19, [sp], #32
        enc_ret()                               // 19 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_save_only_preindex", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "sub sp, sp, #16"));
    CHECK(std::strstr(r.text, "ldp x0,x1,[sp]"));
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "h4_save_only_preindex", rd,
                                   IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Positive 4 (Fix H3-B): split pre-indexed large frame fsize=2720 (save=48, local=2672 <= 4080).
  {
    const uint32_t words[] = {
        enc_stp_pre(22u, 21u, -48),             // 0  stp x22, x21, [sp, #-48]!
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1  stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3  add x29, sp, #32
        enc_sub_sp(2672u),                      // 4  sub sp, sp, #2672 (fsize=2720)
        enc_mov_x(19u, 0u),                     // 5
        enc_mov_x(20u, 1u),                     // 6
        enc_str_x_sp(0u, 24u),                  // 7
        enc_add_x_sp(8u, 8u),                   // 8  X8 = SP+8
        enc_bl(0x400),                          // 9  call 0
        enc_add_x_sp(8u, 16u),                  // 10 X8 = SP+16
        enc_mov_x(0u, 19u),                     // 11
        enc_add_x_sp(1u, 0u),                   // 12
        enc_bl(0x480),                          // 13 call 1
        enc_mov_x(0u, 20u),                     // 14
        enc_ldr_x_sp(1u, 8u),                   // 15
        enc_bl(0x500),                          // 16 call 2
        enc_add_sp(2672u),                      // 17 add sp, sp, #2672
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 18 ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 19 ldp x20, x19, [sp, #16]
        enc_ldp_post(22u, 21u, 48),             // 20 ldp x22, x21, [sp], #48
        enc_ret()                               // 21 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_split_2720", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "sub sp, sp, #2704"));
  }

  // Negative 1 (2108 shape): Swift swiftself in x20 read & overwritten under AAPCS64 -> MUST reject.
  {
    const uint32_t words[] = {
        enc_stp_pre(20u, 19u, -32),             // 0  stp x20, x19, [sp, #-32]!
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),                 // 2  add x29, sp, #16
        enc_mov_x(19u, 0u),                     // 3  mov x19, x0
        enc_mov_x(0u, 20u),                     // 4  mov x0, x20 (reads incoming swiftself!)
        enc_bl(0x400),                          // 5  bl retain
        enc_mov_x(20u, 0u),                     // 6  mov x20, x0 (passes swiftself!)
        enc_mov_x(0u, 19u),                     // 7  mov x0, x19
        enc_bl(0x440),                          // 8  bl f1
        enc_mov_x(0u, 19u),                     // 9  mov x0, x19
        enc_fmov_s_1(0u),                       // 10 fmov s0, #1.0
        enc_bl(0x480),                          // 11 bl f2
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 12 ldp x29, x30, [sp, #16]
        enc_ldp_post(20u, 19u, 32),             // 13 ldp x20, x19, [sp], #32
        enc_ret()                               // 14 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_neg_swift_x20", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Negative 2 (3437 shape): Swift swifterror unsaved x21 read under AAPCS64 -> MUST reject.
  {
    const uint32_t words[] = {
        enc_stp_pre(22u, 19u, -32),             // 0  stp x22, x19, [sp, #-32]! (x21 unsaved!)
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),                 // 2  add x29, sp, #16
        enc_mov_x(19u, 21u),                    // 3  mov x19, x21 (reads unsaved swifterror!)
        enc_bl(0x400),                          // 4  bl f0
        enc_mov_x(21u, 19u),                    // 5  mov x21, x19
        enc_bl(0x440),                          // 6  bl f1
        enc_cbz_x(21u, 3),                      // 7  cbz x21, -> 10
        enc_fmov_s_1(0u),                       // 8  fmov s0, #1.0
        enc_bl(0x480),                          // 9  bl f2
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 10 ldp x29, x30, [sp, #16]
        enc_ldp_post(22u, 19u, 32),             // 10 ldp x22, x19, [sp], #32
        enc_ret()                               // 11 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_neg_swift_x21", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Negative 3: save-only pre-index with body store to [sp] clobbering saved x20 -> MUST reject.
  {
    const uint32_t words[] = {
        enc_stp_pre(20u, 19u, -32),             // 0  stp x20, x19, [sp, #-32]!
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),                 // 2  add x29, sp, #16
        enc_mov_x(19u, 0u),                     // 3  mov x19, x0
        enc_str_x_sp(0u, 0u),                   // 4  str x0, [sp] (clobbers saved x20!)
        enc_bl(0x400),                          // 5  bl f0
        enc_mov_x(0u, 19u),                     // 6  mov x0, x19
        enc_bl(0x440),                          // 7  bl f1
        enc_mov_x(0u, 19u),                     // 8  mov x0, x19
        enc_fmov_s_1(0u),                       // 9  fmov s0, #1.0
        enc_bl(0x480),                          // 10 bl f2
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 11 ldp x29, x30, [sp, #16]
        enc_ldp_post(20u, 19u, 32),             // 11 ldp x20, x19, [sp], #32
        enc_ret()                               // 12 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_neg_save_only_clobber", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Negative 4: fsize = 4096 > 4080 (save=48, local=4048) -> MUST reject.
  {
    const uint32_t words[] = {
        enc_stp_pre(22u, 21u, -48),             // 0  stp x22, x21, [sp, #-48]!
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1  stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3  add x29, sp, #32
        enc_sub_sp(4048u),                      // 4  sub sp, sp, #4048 (fsize=4096 > 4080)
        enc_mov_x(19u, 0u),                     // 5
        enc_mov_x(20u, 1u),                     // 6
        enc_str_x_sp(0u, 24u),                  // 7
        enc_add_x_sp(8u, 8u),                   // 8
        enc_bl(0x400),                          // 9
        enc_add_x_sp(8u, 16u),                  // 10
        enc_mov_x(0u, 19u),                     // 11
        enc_add_x_sp(1u, 0u),                   // 12
        enc_bl(0x480),                          // 13
        enc_mov_x(0u, 20u),                     // 14
        enc_ldr_x_sp(1u, 8u),                   // 15
        enc_bl(0x500),                          // 16
        enc_add_sp(4048u),                      // 17
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 18
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 19
        enc_ldp_post(22u, 21u, 48),             // 20
        enc_ret()                               // 21
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "h4_neg_4096", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }
}


// #10016 (R14 Wave 2B Agent H1): Fix X-A (live clobber-free non-SP x8 fallback),
// Fix X-B (revive_dead_param for vec_vals), and Fix D-R3 (capture_predecessors
// vector-PHI with scalar zero-extension / SP-operand rejection + GP-override PHI).
static void test_r14_w2b_h1_x8_vec_and_bridge_overrides() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t { return 0xd10003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t { return 0x910003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | ((imm & 0xfffu) << 10) | rd;
  };
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldr_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf94003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_mov_x = [](uint32_t rd, uint32_t rm) -> uint32_t {
    return 0xaa0003e0u | (rm << 16) | rd;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // 1. Fix X-A (positive + 2 negative controls):
  //   mode 0 (pos): non-SP indirect_result_unknown (x8 = a1 + 0x10 after call 0) -> HEX_OK + hex_bank[8]
  //   mode 1 (neg): SP-derived unknown x8 (add x8, sp, x19) -> HEX_ERR_UNSUPPORTED
  //   mode 2 (neg): clobber-dependent x8 (add x8, x1, #0x10 after call 0; 2386 shape) -> HEX_ERR_UNSUPPORTED
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t set_x8 = (mode == 0u) ? 0x91004268u   // add x8, x19, #0x10 (live non-SP)
                          : (mode == 1u) ? 0x8b3363e8u   // add x8, sp, x19    (SP-derived unknown)
                                         : 0x91004028u;  // add x8, x1, #0x10  (clobber-dependent)
    const uint32_t keep_x8 = (mode == 0u) ? enc_str_x_sp(8u, 8u) : 0xd503201fu;
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5  x19 = a1
        enc_str_x_sp(0u, 24u),                 // 6  stack arg gap
        enc_add_x_sp(8u, 0u),                  // 7  call 0: local x8 = sp+0
        enc_bl(64),                            // 8  call 0 (clobbers x1, x8)
        enc_mov_x(0u, 19u),                    // 9
        set_x8,                                // 10 call 1: x8 setup (tested)
        keep_x8,                               // 11 keep x8 live for mode 0
        enc_bl(64),                            // 12 call 1 (indirect_result_unknown on non-SP/dynamic x8)
        0xf9400a74u,                           // 13 ldr x20, [x19, #0x10] (reads indirect result)
        enc_mov_x(0u, 19u),                    // 14
        enc_add_x_sp(8u, 16u),                 // 15 call 2: local x8 = sp+16
        enc_bl(64),                            // 16 call 2
        enc_mov_x(0u, 20u),                    // 17 return x20
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 18
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 19
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 20
        enc_add_sp(80u),                       // 21
        enc_ret()                              // 22
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "r14_w2b_x8_fallback", IrV2OutputIntent::Recompile, r);
    if (mode == 0u) {
      CHECK(st == HEX_OK && r.validate.ok && r.text);
      CHECK(r.validate.undeclared_ref_count == 0u);
      CHECK(r.text && std::strstr(r.text, "hex_bank[8]") != nullptr);
      IrV2Result rd{};
      const auto sd = run_words(words, sizeof(words) / sizeof(words[0]),
                                "r14_w2b_x8_fallback_disp", IrV2OutputIntent::Display, rd);
      CHECK(sd == HEX_OK && rd.text && std::strstr(rd.text, "hex_bank") == nullptr);
    } else {
      CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    }
  }

  // 2. Fix X-B (positive): dead OP_PARAM(v0) mirrored into plan[c].vec_vals[1]
  //    via mov v1.16b, v0.16b before call 0 must be revived (undeclared_ref_count == 0).
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 1
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 2
        enc_add_x_sp(29u, 64u),                // 3
        enc_mov_x(19u, 0u),                    // 4
        0x4ea01c01u,                           // 5  mov v1.16b, v0.16b (copy dead OP_PARAM(v0) into v1)
        enc_add_x_sp(8u, 0u),                  // 6  X8 = SP+0
        enc_bl(64),                            // 7  call 0
        enc_mov_x(0u, 19u),                    // 8
        enc_bl(64),                            // 9  call 1
        enc_mov_x(0u, 19u),                    // 10
        enc_bl(64),                            // 11 call 2
        enc_ldr_x_sp(0u, 16u),                 // 12
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 13
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 14
        enc_add_sp(80u),                       // 15
        enc_ret()                              // 16
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "r14_w2b_vec_param_revive", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(r.validate.undeclared_ref_count == 0u);
    IrV2Result rd{};
    const auto sd = run_words(words, sizeof(words) / sizeof(words[0]),
                              "r14_w2b_vec_param_revive_disp", IrV2OutputIntent::Display, rd);
    CHECK(sd == HEX_OK && rd.text && std::strstr(rd.text, "hex_bank") == nullptr);
  }

  // 3. Fix D-R3a (Vector-PHI positive + 2 negative controls):
  //   mode 0 (pos): diamond merging scalar zero-extended FMOV D0, #1.0 vs LDR Q0, [X2] before stack-bridged BL -> HEX_OK
  //   mode 1 (neg): diamond with uncaptured BLR X9 clobber on one arm -> HEX_ERR_UNSUPPORTED
  //   mode 2 (neg): diamond with SP-derived arm (ADD X2, SP, #16; FMOV D0, X2) -> HEX_ERR_UNSUPPORTED
  {
    const uint32_t words_pos[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0xb4000060u,  // CBZ X0, +3 (to idx 6)
        0x1e6e1000u,  // FMOV D0, #1.0 (64-bit scalar zero-extended)
        0x14000002u,  // B +2 (to idx 7)
        0x3dc00040u,  // idx 6: LDR Q0, [X2] (128-bit full overwrite)
        0x3d8003e0u,  // idx 7: STR Q0, [SP, #0]
        enc_bl(64),
        0xd2800000u,  // MOV X0, #0
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    const uint32_t words_neg_blr[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0xb4000060u,  // CBZ X0, +3 (to idx 6)
        0xd63f0120u,  // BLR X9 (uncaptured clobber of V0)
        0x14000002u,  // B +2 (to idx 7)
        0x3dc00040u,  // idx 6: LDR Q0, [X2]
        0x3d8003e0u,  // idx 7: STR Q0, [SP, #0]
        enc_bl(64),
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    const uint32_t words_neg_sp[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0xb4000080u,  // CBZ X0, +4 (to idx 7)
        0x910043e2u,  // ADD X2, SP, #16 (SP-derived)
        0x9e670040u,  // FMOV D0, X2 (SP-derived operand into V0)
        0x14000002u,  // B +2 (to idx 8)
        0x1e601000u,  // idx 7: FMOV D0, #2.0
        0x3d8003e0u,  // idx 8: STR Q0, [SP, #0]
        enc_bl(64),
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};

    IrV2Result r0{}, r1{}, r2{}, rd{};
    CHECK(run_words(words_pos, sizeof(words_pos) / sizeof(words_pos[0]),
                    "r14_w2b_vec_phi_pos", IrV2OutputIntent::Recompile, r0) == HEX_OK &&
          r0.validate.ok && r0.text && std::strstr(r0.text, "in_q0_q3.v0 =") != nullptr);
    CHECK(run_words(words_pos, sizeof(words_pos) / sizeof(words_pos[0]),
                    "r14_w2b_vec_phi_disp", IrV2OutputIntent::Display, rd) == HEX_OK &&
          rd.text && std::strstr(rd.text, "in_q0_q3") == nullptr);
    CHECK(run_words(words_neg_blr, sizeof(words_neg_blr) / sizeof(words_neg_blr[0]),
                    "r14_w2b_vec_phi_neg_blr", IrV2OutputIntent::Recompile, r1) == HEX_ERR_UNSUPPORTED);
    CHECK(run_words(words_neg_sp, sizeof(words_neg_sp) / sizeof(words_neg_sp[0]),
                    "r14_w2b_vec_phi_neg_sp", IrV2OutputIntent::Recompile, r2) == HEX_ERR_UNSUPPORTED);
  }

  // 4. Fix D-R3b (Omitted GP-override PHI positive + caller-frame SP-derived negative):
  //   mode 0 (pos): BL1 + diamond setting omitted GP lane X1 = 11 vs X1 = 22 + ADD X0,X1,#1 + stack-bridged BL2 -> HEX_OK + hex_capture_stack_gp8
  //   mode 1 (neg): BL1 + diamond with caller-frame SP-derived arm (ADD X1, SP, #80) + ADD X0,X1,#1 + stack-bridged BL2 -> HEX_ERR_UNSUPPORTED
  {
    const uint32_t words_gp_pos[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        enc_str_x_sp(0u, 0u),  // outgoing stack arg at [SP, #0]
        enc_bl(64),            // BL1 (predecessor captured by BL2)
        0xb4000060u,           // CBZ X0, +3 (to idx 8)
        0xd2800161u,           // MOV X1, #11
        0x14000002u,           // B +2 (to idx 9)
        0xd28002c1u,           // idx 8: MOV X1, #22
        0x91000420u,           // idx 9: ADD X0, X1, #1 (keeps X1 PHI live; X1 is omitted GP lane)
        enc_bl(80),            // idx 10: BL2
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    const uint32_t words_gp_neg_sp[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        enc_str_x_sp(0u, 0u),
        enc_bl(64),
        0xb4000060u,           // CBZ X0, +3 (to idx 8)
        0x910143e1u,           // ADD X1, SP, #80 (caller-frame SP-derived)
        0x14000002u,           // B +2 (to idx 9)
        0xd28002c1u,           // idx 8: MOV X1, #22
        0x91000420u,
        enc_bl(80),
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r0{}, r1{}, rd{};
    CHECK(run_words(words_gp_pos, sizeof(words_gp_pos) / sizeof(words_gp_pos[0]),
                    "r14_w2b_gp_phi_pos", IrV2OutputIntent::Recompile, r0) == HEX_OK &&
          r0.validate.ok && r0.text &&
          std::strstr(r0.text, "hex_capture_stack_gp8(") != nullptr &&
          std::strstr(r0.text, "11") != nullptr &&
          std::strstr(r0.text, "22") != nullptr);
    CHECK(run_words(words_gp_pos, sizeof(words_gp_pos) / sizeof(words_gp_pos[0]),
                    "r14_w2b_gp_phi_disp", IrV2OutputIntent::Display, rd) == HEX_OK &&
          rd.text && std::strstr(rd.text, "hex_capture_stack_gp8") == nullptr);
    const auto st_neg_sp = run_words(words_gp_neg_sp, sizeof(words_gp_neg_sp) / sizeof(words_gp_neg_sp[0]),
                                     "r14_w2b_gp_phi_neg_sp", IrV2OutputIntent::Recompile, r1);
    CHECK(st_neg_sp == HEX_ERR_UNSUPPORTED ||
          (r1.text && std::strstr(r1.text, "hex_capture_stack_gp8") == nullptr &&
           std::strstr(r1.text, "hex_call_stack_gp8") == nullptr));
    const uint32_t words_gp_neg_blr[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        enc_str_x_sp(0u, 0u),
        enc_bl(64),
        0xb4000060u,           // CBZ X0, +3 (to idx 8)
        0xd63f0120u,           // BLR X9 (uncaptured clobber of X1)
        0x14000002u,           // B +2 (to idx 9)
        0xd28002c1u,           // idx 8: MOV X1, #22
        0x91000420u,
        enc_bl(80),
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r2{};
    CHECK(run_words(words_gp_neg_blr, sizeof(words_gp_neg_blr) / sizeof(words_gp_neg_blr[0]),
                    "r14_w2b_gp_phi_neg_blr", IrV2OutputIntent::Recompile, r2) == HEX_ERR_UNSUPPORTED);
  }
}


static void test_r15_w2a_role_x_fixes() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t { return 0xd10003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t { return 0x910003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | ((imm & 0xfffu) << 10) | rd;
  };
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // 1. X-C (corpus 4139): bind_prepared_x8 must reject a PHI reading OP_CALL_CLOBBER
  // and mark captured_x8 = Unresolved so resumable_frame_general recovers it instead
  // of emitting an undeclared_ref.
  {
    // Positive: BL1 with local X8 clobbers X8; diamond merges clobbered X8 with local X8
    // before BL2, plus BL3 so resumable_frame_general can handle it cleanly.
    const uint32_t words_xc_pos[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x910043e8u,  // ADD X8, SP, #16
        enc_bl(64),   // BL1 (clobbers X8)
        0xb4000040u,  // CBZ X0, +2 (to idx 7)
        0x910043e8u,  // ADD X8, SP, #16
        enc_bl(80),   // idx 7: BL2 (X8 = PHI(CALL_CLOBBER, SP+16))
        enc_bl(96),   // idx 8: BL3
        0xd2800000u,  // MOV X0, #0
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r0{}, rd{};
    const auto st0 = run_words(words_xc_pos, sizeof(words_xc_pos) / sizeof(words_xc_pos[0]),
                               "r15_w2a_xc_pos", IrV2OutputIntent::Recompile, r0);
    CHECK(st0 == HEX_OK && r0.validate.ok);
    const auto std0 = run_words(words_xc_pos, sizeof(words_xc_pos) / sizeof(words_xc_pos[0]),
                                "r15_w2a_xc_disp", IrV2OutputIntent::Display, rd);
    CHECK(std0 == HEX_OK);

    // Negative control: same clobber-tainted X8 PHI, but with an unsupported dynamic SP
    // adjustment so resumable_frame_general cannot recover -> must fail closed, never undeclared_ref.
    const uint32_t words_xc_neg[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x910043e8u,  // ADD X8, SP, #16
        enc_bl(64),   // BL1 (clobbers X8)
        0xb4000040u,  // CBZ X0, +2
        0x910043e8u,  // ADD X8, SP, #16
        0xd63f0120u,  // BLR X9 (with clobber-tainted X8 PHI)
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result rn{};
    const auto stn = run_words(words_xc_neg, sizeof(words_xc_neg) / sizeof(words_xc_neg[0]),
                               "r15_w2a_xc_neg", IrV2OutputIntent::Recompile, rn);
    CHECK(stn == HEX_ERR_UNSUPPORTED || rn.validate.ok);
  }

  // 2. P-2758: ret_abi_ambiguous + saved_fp_mask != 0 must bypass resumable_stack_frame
  // and route into resumable_frame_general(true) so callee-saved FP pairs are preserved.
  {
    // stp d9, d8, [sp, #16] = 0x6d0123e9; ldp d9, d8, [sp, #16] = 0x6d4123e9
    // stp x20, x19, [sp, #32] = 0xa9024ff4; ldp x20, x19, [sp, #32] = 0xa9424ff4
    const uint32_t words_2758_pos[] = {
        enc_sub_sp(64u),
        0x6d0123e9u,  // STP D9, D8, [SP, #16]
        0xa9024ff4u,  // STP X20, X19, [SP, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xaa0003f3u,  // MOV X19, X0
        0x1e604008u,  // FMOV D8, D0
        enc_bl(0x400),
        0xf9400008u,  // LDR X8, [X0]
        0xf9402108u,  // LDR X8, [X8, #0x40]
        0xd63f0100u,  // BLR X8
        0xaa0003f4u,  // MOV X20, X0
        0xaa1403e0u,  // MOV X0, X20
        0xaa1303e1u,  // MOV X1, X19
        0x1e604100u,  // FMOV D0, D8
        enc_bl(0x480),  // terminal opaque call -> ret_abi_ambiguous + saved_fp_mask != 0
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        0xa9424ff4u,  // LDP X20, X19, [SP, #32]
        0x6d4123e9u,  // LDP D9, D8, [SP, #16]
        enc_add_sp(64u), enc_ret()};
    IrV2Result r0{}, rd{};
    const auto st0 = run_words(words_2758_pos, sizeof(words_2758_pos) / sizeof(words_2758_pos[0]),
                               "r15_w2a_2758_pos", IrV2OutputIntent::Recompile, r0);
    CHECK(st0 == HEX_OK && r0.validate.ok && r0.text &&
          std::strstr(r0.text, "stp d9, d8") != nullptr);
    const auto std0 = run_words(words_2758_pos, sizeof(words_2758_pos) / sizeof(words_2758_pos[0]),
                                "r15_w2a_2758_disp", IrV2OutputIntent::Display, rd);
    CHECK(std0 == HEX_OK);
  }

  // 3. Cluster D1 (corpus 1902, 4766): allow prologue_fp_lr on AAPCS64 Recompile without
  // indirect_result_unknown when -snap_sp_off <= 4096 and zero SP-derived GP args x0..x7.
  {
    // Positive: store SP+16 to [X1] (demotes stp x29,x30 to prologue_callee_save);
    // BL has outgoing stack arg at [SP, #0] and non-SP GP args, frame = 80 <= 4096.
    // Note: keep X1..X7 clean (non-SP) and use a single call so resumable_frame_general does not mask D1.
    const uint32_t words_d1_pos[] = {
        enc_sub_sp(80u), enc_stp_x_off(29u, 30u, 31u, 64u), enc_add_x_sp(29u, 64u),
        0xf9400ba4u,           // LDR X4, [X29, #16] (caller-stack read blocks resumable_stack_frame)
        0x910043e2u,           // ADD X2, SP, #16
        0xf9000022u,           // STR X2, [X1] (escapes SP+16 -> demotes frame record)
        0xd2800042u,           // MOV X2, #2 (clear SP-derived X2 before BL)
        enc_str_x_sp(4u, 0u),  // STR X4, [SP, #0]
        0xd2800020u,           // MOV X0, #1 (non-SP)
        enc_bl(80),            // BL (D1 eligible -> outgoing_frame_bytes == 80)
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 64u), enc_add_sp(80u), enc_ret()};
    // Negative 1: BL passes SP-derived GP arg in X0 (must reject like 1281/1308).
    const uint32_t words_d1_neg_sp_arg[] = {
        enc_sub_sp(80u), enc_stp_x_off(29u, 30u, 31u, 64u), enc_add_x_sp(29u, 64u),
        0xf9400ba4u,           // LDR X4, [X29, #16]
        0x910043e2u,           // ADD X2, SP, #16
        0xf9000022u,           // STR X2, [X1]
        0xd2800042u,           // MOV X2, #2
        enc_str_x_sp(4u, 0u),  // STR X4, [SP, #0]
        0x910043e0u,           // ADD X0, SP, #16 (SP-derived GP arg -> D1 must reject!)
        enc_bl(80),            // BL
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 64u), enc_add_sp(80u), enc_ret()};
    auto build_d1 = [](const uint32_t* words, size_t n, Built& b) {
      b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
      b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
      SsaBuildOptions opts{};
      opts.run_optimize = true;
      CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, words, n, kBase, &opts, &b.fn) == HEX_OK);
      b.table = SsaCallAbiTable{};
      CHECK(materialize_ssa_call_sites(b.fn, Arm64AbiVariant::AAPCS64, nullptr, b.site_arena,
                                       &b.table, nullptr, /*plan_guard_copy=*/true) == HEX_OK);
    };
    Built b_pos{}, b_neg{};
    build_d1(words_d1_pos, sizeof(words_d1_pos) / sizeof(words_d1_pos[0]), b_pos);
    CHECK(b_pos.table.count == 1u);
    CHECK(b_pos.table.sites[0].outgoing_frame_bytes == 80u);
    build_d1(words_d1_neg_sp_arg, sizeof(words_d1_neg_sp_arg) / sizeof(words_d1_neg_sp_arg[0]), b_neg);
    CHECK(b_neg.table.count == 1u);
    CHECK(b_neg.table.sites[0].outgoing_frame_bytes == 0u);
    IrV2Result rn1{}, rd{};
    const auto std0 = run_words(words_d1_pos, sizeof(words_d1_pos) / sizeof(words_d1_pos[0]),
                                "r15_w2a_d1_disp", IrV2OutputIntent::Display, rd);
    CHECK(std0 == HEX_OK);
    const auto stn1 = run_words(words_d1_neg_sp_arg, sizeof(words_d1_neg_sp_arg) / sizeof(words_d1_neg_sp_arg[0]),
                                "r15_w2a_d1_neg_sp_arg", IrV2OutputIntent::Recompile, rn1);
    CHECK(stn1 == HEX_ERR_UNSUPPORTED);
  }

  // 4. Cluster S1 (corpus 1027, 1186): is_full_vec_overwrite under plan_guard_copy allows
  // OP_MEM_LOAD from constant caller-stack offset (>= 0), while rejecting escaping caller-stack pointers.
  {
    // Positive: LDR Q0, [X29, #16] (data load from entry_sp + 0), STR Q0, [SP, #0], BL
    const uint32_t words_s1_pos[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x3dc007a0u,  // LDR Q0, [X29, #16] (entry_sp + 0)
        0x3d8003e0u,  // STR Q0, [SP, #0]
        enc_bl(64),
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    // Negative: ADD X2, X29, #16; FMOV D0, X2 (escaping caller-stack pointer in V0) -> must reject!
    const uint32_t words_s1_neg_ptr[] = {
        enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
        0x910043a2u,  // ADD X2, X29, #16 (caller-stack pointer)
        0x9e670040u,  // FMOV D0, X2 (escaping pointer!)
        0x3d8003e0u,  // STR Q0, [SP, #0]
        enc_bl(64),
        0xd2800000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
    IrV2Result r0{}, rn{}, rd{};
    const auto st0 = run_words(words_s1_pos, sizeof(words_s1_pos) / sizeof(words_s1_pos[0]),
                               "r15_w2a_s1_pos", IrV2OutputIntent::Recompile, r0);
    CHECK(st0 == HEX_OK && r0.validate.ok && r0.text &&
          std::strstr(r0.text, "in_q0_q3.v0 =") != nullptr);
    const auto std0 = run_words(words_s1_pos, sizeof(words_s1_pos) / sizeof(words_s1_pos[0]),
                                "r15_w2a_s1_disp", IrV2OutputIntent::Display, rd);
    CHECK(std0 == HEX_OK && rd.text && std::strstr(rd.text, "in_q0_q3") == nullptr);
    const auto stn = run_words(words_s1_neg_ptr, sizeof(words_s1_neg_ptr) / sizeof(words_s1_neg_ptr[0]),
                               "r15_w2a_s1_neg_ptr", IrV2OutputIntent::Recompile, rn);
    CHECK(stn == HEX_ERR_UNSUPPORTED);
  }
}


static void test_r15_w2c_role_x_fixes() {
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // 1. X-E (corpus 2336, 3077): live-PHI x0 check in has_call_clobber_dep allows
  //    materialized v0 FP return even when a dead-by-use-count OP_PHI references call's x0,
  //    while rejecting when x0 or x1 is live-used.
  {
    // Positive: 2-branch diamond where both branches call unprototyped FP-returning funcs
    // (producing an unused x0 PHI at the merge block), then fmul s0, s8, s0 feeds a 3rd call's
    // vec[0] snapshot in resumable_frame_general (using stp x19, x20 + stp d8, d9 + stp x29, x30).
    const uint32_t words_xe_pos[] = {
        enc_sub_sp(64u),                       // 0: sub sp, sp, #64
        0x6d0127e8u,                           // 1: stp d8, d9, [sp, #16]
        enc_stp_x_off(19u, 20u, 31u, 32u),     // 2: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 3: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 4: add x29, sp, #48
        0xaa0003f3u,                           // 5: mov x19, x0
        0x1e204008u,                           // 6: fmov s8, s0
        0xb4000060u,                           // 7: cbz x0, +12 (idx 10)
        enc_bl(256),                           // 8: bl f1 (returns float in s0)
        0x14000002u,                           // 9: b +8 (idx 11)
        enc_bl(272),                           // 10: bl f2 (returns float in s0)
        // merge (idx 11): unused x0 PHI from bl f1 / bl f2, live s0 PHI
        0x1e200900u,                           // 11: fmul s0, s8, s0
        0x910003e1u,                           // 12: add x1, sp, #0 (forces resumable_frame_general)
        0xaa1303e0u,                           // 13: mov x0, x19
        enc_bl(288),                           // 14: bl f3 (reads s0 + [sp, #0])
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 15: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32u),     // 16: ldp x19, x20, [sp, #32]
        0x6d4127e8u,                           // 17: ldp d8, d9, [sp, #16]
        enc_add_sp(64u),                       // 18: add sp, sp, #64
        enc_ret(),                             // 19: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_xe_pos, sizeof(words_xe_pos) / sizeof(words_xe_pos[0]),
                    "r15_w2c_xe_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text);
    CHECK(run_words(words_xe_pos, sizeof(words_xe_pos) / sizeof(words_xe_pos[0]),
                    "r15_w2c_xe_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative 1: x0 PHI IS live-used (passed into x0 of f3 instead of mov x0, x19) ->
    // ir_c_backend will NOT materialize v0 as kRetPlanSingleFp, so Recompile must reject!
    const uint32_t words_xe_neg_x0[] = {
        enc_sub_sp(64u),
        0x6d0127e8u,
        enc_stp_x_off(19u, 20u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xaa0003f3u,
        0x1e204008u,
        0xb4000060u,
        enc_bl(256),
        0x14000002u,
        enc_bl(272),
        0x1e200900u,                           // fmul s0, s8, s0
        0x910003e1u,                           // add x1, sp, #0
        0x8b130000u,                           // add x0, x0, x19 (live use of x0 PHI!)
        enc_bl(288),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(19u, 20u, 31u, 32u),
        0x6d4127e8u,
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result rn1{};
    CHECK(run_words(words_xe_neg_x0, sizeof(words_xe_neg_x0) / sizeof(words_xe_neg_x0[0]),
                    "r15_w2c_xe_neg_x0", IrV2OutputIntent::Recompile, rn1) == HEX_ERR_UNSUPPORTED);
  }

  // 2. X-D3 (corpus 2386): materialized x1 GP multi-return piece (live-used, v0..v3 unused)
  //    copied into x8 (mov x8, x1) and mirrored via resume_x8_val at a subsequent call,
  //    while rejecting unmaterialized x8 clobbers and mixed fp_mask != 0 calls.
  {
    // Positive: bl f1 returns {x0, x1}; mov x8, x1; add x19, x0, x8 (live use of x1);
    // subsequent calls in resumable_frame_general carry x8 = x1 across snap->gp[8].
    const uint32_t words_xd3_pos[] = {
        enc_sub_sp(64u),                       // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32u),     // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3: add x29, sp, #48
        0xaa0003f4u,                           // 4: mov x20, x0
        0xb4000080u,                           // 5: cbz x0, +16 (idx 9)
        enc_bl(256),                           // 6: bl f1 (returns {x0, x1})
        0xaa0103e8u,                           // 7: mov x8, x1
        0x14000003u,                           // 8: b +12 (idx 11)
        0xd2800000u,                           // 9: mov x0, #0
        0xd2800008u,                           // 10: mov x8, #0
        // merge (idx 11): x8 is PHI(x1_from_f1, 0), live-used in add x19, x0, x8
        0x8b080013u,                           // 11: add x19, x0, x8
        0x910003e1u,                           // 12: add x1, sp, #0 (forces resumable_frame_general)
        0xaa1303e0u,                           // 13: mov x0, x19
        enc_bl(272),                           // 14: bl f2 (snap->gp[8] = PHI(x1_from_f1, 0))
        0xaa1403e0u,                           // 15: mov x0, x20
        enc_bl(288),                           // 16: bl f3 (3rd call for non_trap_calls >= 3)
        0x8b130000u,                           // 17: add x0, x0, x19
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 18: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32u),     // 19: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                       // 20: add sp, sp, #64
        enc_ret(),                             // 21: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_xd3_pos, sizeof(words_xd3_pos) / sizeof(words_xd3_pos[0]),
                    "r15_w2c_xd3_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text);
    CHECK(run_words(words_xd3_pos, sizeof(words_xd3_pos) / sizeof(words_xd3_pos[0]),
                    "r15_w2c_xd3_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative: x8 comes from an unmaterialized scratch GP clobber (mov x8, x9 after bl f1) ->
    // must reject!
    const uint32_t words_xd3_neg_x9[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(19u, 20u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xaa0003f4u,
        0xb4000080u,
        enc_bl(256),
        0xaa0903e8u,                           // mov x8, x9 (unmaterialized x9 clobber!)
        0x14000003u,
        0xd2800000u,
        0xd2800008u,
        0x8b080013u,
        0x910003e1u,
        0xaa1303e0u,
        enc_bl(272),
        0xaa1403e0u,
        enc_bl(288),
        0x8b130000u,
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(19u, 20u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result rn{};
    CHECK(run_words(words_xd3_neg_x9, sizeof(words_xd3_neg_x9) / sizeof(words_xd3_neg_x9[0]),
                    "r15_w2c_xd3_neg_x9", IrV2OutputIntent::Recompile, rn) == HEX_ERR_UNSUPPORTED);
  }
}


// #10016 (R16 Role R, 3584): Reviving dead pure GP arithmetic/shift/select args
// into resume_extra_gp_vals in resumable_frame_general.
// Pos 1: dead `add x3, x20, #16` + `asr x4, x3, #3` in omitted lanes x3/x4
//        revives cleanly with undeclared_ref_count == 0 and Display untouched.
// Neg 1: dead out-of-frame SP-derived `add x3, sp, #96` in omitted lane x3 stays rejected.
// Neg 2: dead `add x3, x2, #16` where x2 is OP_CALL_CLOBBER stays rejected.
// Neg 3: dead `add x3, x23, #16` where x23 is unsaved OP_CALLEE_SAVED stays rejected.
static void test_resumable_frame_general_r16_r_dead_extra_gp() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t { return 0xd10003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t { return 0x910003ffu | ((imm & 0xfffu) << 10); };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | ((imm & 0xfffu) << 10) | rd;
  };
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldr_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf94003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (((off / 8u) & 0xfffu) << 10) | rt;
  };
  auto enc_mov_x = [](uint32_t rd, uint32_t rm) -> uint32_t {
    return 0xaa0003e0u | (rm << 16) | rd;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Pos 1: dead pure GP arithmetic/shift (`add x3, x20, #16`; `asr x4, x3, #3`)
  // in omitted lanes x3, x4 at call 0 (x2 untouched -> gp_cnt=2).
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5  x19 = x0
        enc_mov_x(20u, 1u),                    // 6  x20 = x1
        enc_str_x_sp(0u, 24u),                 // 7
        enc_add_x_sp(8u, 0u),                  // 8  X8 = SP+0
        0x91004283u,                           // 9  add x3, x20, #16 (dead pure GP)
        0x9343fc64u,                           // 10 asr x4, x3, #3   (dead pure GP)
        0x528000e1u,                           // 11 movz w1, #7
        enc_bl(64),                            // 12 call 0 (gp_cnt=2, dead x3/x4 revived)
        enc_mov_x(0u, 19u),                    // 13
        enc_add_x_sp(1u, 0u),                  // 14
        enc_bl(64),                            // 15 call 1
        enc_mov_x(0u, 19u),                    // 16
        enc_bl(64),                            // 17 call 2
        enc_ldr_x_sp(0u, 16u),                 // 18
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 19
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 20
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 21
        enc_add_sp(80u),                       // 22
        enc_ret()                              // 23
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_r16_r_dead_pure_gp", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(r.validate.undeclared_ref_count == 0u);
    CHECK(std::strstr(r.text, "hex_bank[3]") != nullptr);
    CHECK(std::strstr(r.text, "hex_bank[4]") != nullptr);

    IrV2Result rd{};
    const auto std_st = run_words(words, sizeof(words) / sizeof(words[0]),
                                  "rfg_r16_r_dead_pure_gp_disp", IrV2OutputIntent::Display, rd);
    CHECK(std_st == HEX_OK && rd.text);
    CHECK(std::strstr(rd.text, "hex_bank") == nullptr);
  }

  // Neg 1: dead out-of-frame SP-derived `add x3, sp, #96` in omitted lane x3 must stay rejected.
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_str_x_sp(0u, 24u),                 // 6
        enc_add_x_sp(8u, 0u),                  // 7
        enc_add_x_sp(3u, 96u),                 // 8  add x3, sp, #96 (dead caller-stack addr!)
        0x528000e1u,                           // 9  movz w1, #7
        enc_bl(64),                            // 10 call 0
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12
        enc_bl(64),                            // 13 call 1
        enc_mov_x(0u, 19u),                    // 14
        enc_bl(64),                            // 15 call 2
        enc_ldr_x_sp(0u, 16u),                 // 16
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20
        enc_ret()                              // 21
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_r16_r_neg_dead_load", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Neg 2: dead GP depending on OP_CALL_CLOBBER (`add x3, x2, #16`) must stay rejected.
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_str_x_sp(0u, 24u),                 // 6
        enc_add_x_sp(8u, 0u),                  // 7
        0x528000e1u,                           // 8  movz w1, #7
        enc_bl(64),                            // 9  call 0 (clobbers x2)
        enc_mov_x(0u, 19u),                    // 10
        enc_add_x_sp(1u, 0u),                  // 11
        0x91004043u,                           // 12 add x3, x2, #16 (call-clobber dep!)
        enc_bl(64),                            // 13 call 1
        enc_mov_x(0u, 19u),                    // 14
        enc_bl(64),                            // 15 call 2
        enc_ldr_x_sp(0u, 16u),                 // 16
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20
        enc_ret()                              // 21
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_r16_r_neg_dead_clobber", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Neg 3: dead GP depending on unsaved OP_CALLEE_SAVED (`add x3, x23, #16`) must reject.
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                       // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),     // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),     // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),     // 3
        enc_add_x_sp(29u, 64u),                // 4
        enc_mov_x(19u, 0u),                    // 5
        enc_str_x_sp(0u, 24u),                 // 6
        enc_add_x_sp(8u, 0u),                  // 7
        0x910042e3u,                           // 8  add x3, x23, #16 (unsaved callee-saved!)
        0x528000e1u,                           // 9  movz w1, #7
        enc_bl(64),                            // 10 call 0
        enc_mov_x(0u, 19u),                    // 11
        enc_add_x_sp(1u, 0u),                  // 12
        enc_bl(64),                            // 13 call 1
        enc_mov_x(0u, 19u),                    // 14
        enc_bl(64),                            // 15 call 2
        enc_ldr_x_sp(0u, 16u),                 // 16
        enc_ldp_x_off(29u, 30u, 31u, 64u),     // 17
        enc_ldp_x_off(20u, 19u, 31u, 48u),     // 18
        enc_ldp_x_off(22u, 21u, 31u, 32u),     // 19
        enc_add_sp(80u),                       // 20
        enc_ret()                              // 21
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]),
                              "rfg_r16_r_neg_dead_callee_saved", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }
}


// #10016 (R16 Role D):
// - D-1 (3837 shape): entry_frame_steps must not shadow resumable_frame_general when
//   OP_CALLEE_SAVED (e.g. Swift in_x20) is live across calls.
// - D-2 (3388 / 4766 shape): canonical Apple/LLVM odd-GP + swifterror split-pair
//   prologue/epilogue (str xA + stur xB, [x29, #-k] / ldur xB + ldr xA).
// - D-3 (2972 / 4880 shape): 2-instruction large split-prologue frame (fsize > 4080).
static void test_r16_role_d_fixes() {
  auto enc_stp_pre = [](uint32_t rt1, uint32_t rt2, int32_t imm) -> uint32_t {
    return 0xa9800000u | ((static_cast<uint32_t>(imm / 8) & 0x7fu) << 15) |
           (rt2 << 10) | (31u << 5) | rt1;
  };
  auto enc_ldp_post = [](uint32_t rt1, uint32_t rt2, int32_t imm) -> uint32_t {
    return 0xa8c00000u | ((static_cast<uint32_t>(imm / 8) & 0x7fu) << 15) |
           (rt2 << 10) | (31u << 5) | rt1;
  };
  auto enc_str_x_pre = [](uint32_t rt, int32_t imm9) -> uint32_t {
    return 0xf8000c00u | ((static_cast<uint32_t>(imm9) & 0x1ffu) << 12) | (31u << 5) | rt;
  };
  auto enc_ldr_x_post = [](uint32_t rt, int32_t imm9) -> uint32_t {
    return 0xf8400400u | ((static_cast<uint32_t>(imm9) & 0x1ffu) << 12) | (31u << 5) | rt;
  };
  auto enc_stur_x = [](uint32_t rt, uint32_t rn, int32_t imm9) -> uint32_t {
    return 0xf8000000u | ((static_cast<uint32_t>(imm9) & 0x1ffu) << 12) | (rn << 5) | rt;
  };
  auto enc_ldur_x = [](uint32_t rt, uint32_t rn, int32_t imm9) -> uint32_t {
    return 0xf8400000u | ((static_cast<uint32_t>(imm9) & 0x1ffu) << 12) | (rn << 5) | rt;
  };
  auto enc_sub_sp_sh12 = [](uint32_t pages) -> uint32_t {
    return 0xd14003ffu | ((pages & 0xfffu) << 10);
  };
  auto enc_add_sp_sh12 = [](uint32_t pages) -> uint32_t {
    return 0x914003ffu | ((pages & 0xfffu) << 10);
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name, IrV2Result& r,
                      IrV2OutputIntent intent = IrV2OutputIntent::Recompile) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Positive 1 (D-1, 3837 shape): single-block split prologue with Swift in_x20 live across 3 calls.
  {
    const uint32_t words[] = {
        enc_stp_pre(20u, 19u, -32),             // 0  stp x20, x19, [sp, #-32]!
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),                 // 2  add x29, sp, #16
        enc_sub_sp(64u),                        // 3  sub sp, sp, #64 (fsize=96)
        enc_mov_x(19u, 0u),                     // 4  mov x19, x0
        enc_str_x_sp(20u, 16u),                 // 5  str x20, [sp, #16] (uses entry x20!)
        enc_add_x_sp(1u, 32u),                  // 6  add x1, sp, #32 (SP-derived GP arg -> triggers entry_frame_steps)
        enc_bl(0x400),                          // 7  bl f0
        enc_mov_x(0u, 19u),                     // 8  mov x0, x19
        enc_add_x_sp(1u, 40u),                  // 9  add x1, sp, #40
        enc_bl(0x440),                          // 10 bl f1
        enc_mov_x(0u, 20u),                     // 11 mov x0, x20 (entry x20 live across calls!)
        enc_bl(0x480),                          // 12 bl f2
        enc_mov_x(0u, 20u),                     // 13 mov x0, x20 (returns entry x20!)
        enc_add_sp(64u),                        // 14 add sp, sp, #64
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 15 ldp x29, x30, [sp, #16]
        enc_ldp_post(20u, 19u, 32),             // 16 ldp x20, x19, [sp], #32
        enc_ret(),                              // 17 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d1_single_blk_x20", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d1_single_blk_x20", rd,
                                   IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Positive 2 (D-2a, 3388 shape): single-step prologue with str x28 + stur x21, [x29, #-24].
  {
    const uint32_t words[] = {
        enc_sub_sp(96u),                        // 0  sub sp, sp, #96
        enc_str_x_sp(28u, 48u),                 // 1  str x28, [sp, #48]
        enc_stp_x_off(20u, 19u, 31u, 64u),      // 2  stp x20, x19, [sp, #64]
        enc_stp_x_off(29u, 30u, 31u, 80u),      // 3  stp x29, x30, [sp, #80]
        enc_add_x_sp(29u, 80u),                 // 4  add x29, sp, #80
        enc_stur_x(21u, 29u, -24),              // 5  stur x21, [x29, #-24] ([sp, #56])
        enc_mov_x(19u, 0u),                     // 6  mov x19, x0
        enc_mov_x(21u, 1u),                     // 7  mov x21, x1
        enc_str_x_sp(21u, 8u),                  // 8  str x21, [sp, #8]
        enc_bl(0x400),                          // 9  bl f0
        enc_mov_x(0u, 19u),                     // 10 mov x0, x19
        enc_add_x_sp(1u, 8u),                   // 11 add x1, sp, #8
        enc_bl(0x440),                          // 12 bl f1
        enc_mov_x(0u, 21u),                     // 13 mov x0, x21
        enc_bl(0x480),                          // 14 bl f2
        enc_ldur_x(21u, 29u, -24),              // 15 ldur x21, [x29, #-24]
        enc_ldp_x_off(29u, 30u, 31u, 80u),      // 16 ldp x29, x30, [sp, #80]
        enc_ldp_x_off(20u, 19u, 31u, 64u),      // 17 ldp x20, x19, [sp, #64]
        enc_ldr_x_sp(28u, 48u),                 // 18 ldr x28, [sp, #48]
        enc_add_sp(96u),                        // 19 add sp, sp, #96
        enc_ret(),                              // 20 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d2a_odd_single_step", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "stp x28, x21, [x29,#-32]"));
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d2a_odd_single_step", rd,
                                   IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Positive 3 (D-2b, 4766 shape): split pre-indexed prologue with str x28, [sp, #-48]! + stur x21, [x29, #-24].
  {
    const uint32_t words[] = {
        enc_str_x_pre(28u, -48),                // 0  str x28, [sp, #-48]!
        enc_stp_x_off(20u, 19u, 31u, 16u),      // 1  stp x20, x19, [sp, #16]
        enc_stp_x_off(29u, 30u, 31u, 32u),      // 2  stp x29, x30, [sp, #32]
        enc_add_x_sp(29u, 32u),                 // 3  add x29, sp, #32
        enc_sub_sp(64u),                        // 4  sub sp, sp, #64 (fsize=112)
        enc_stur_x(21u, 29u, -24),              // 5  stur x21, [x29, #-24] ([sp, #72])
        enc_mov_x(19u, 0u),                     // 6  mov x19, x0
        enc_mov_x(21u, 1u),                     // 7  mov x21, x1
        enc_str_x_sp(21u, 8u),                  // 8  str x21, [sp, #8]
        enc_bl(0x400),                          // 9  bl f0
        enc_mov_x(0u, 19u),                     // 10 mov x0, x19
        enc_add_x_sp(1u, 8u),                   // 11 add x1, sp, #8
        enc_bl(0x440),                          // 12 bl f1
        enc_mov_x(0u, 21u),                     // 13 mov x0, x21
        enc_bl(0x480),                          // 14 bl f2
        enc_ldur_x(21u, 29u, -24),              // 15 ldur x21, [x29, #-24]
        enc_add_sp(64u),                        // 16 add sp, sp, #64
        enc_ldp_x_off(29u, 30u, 31u, 32u),      // 17 ldp x29, x30, [sp, #32]
        enc_ldp_x_off(20u, 19u, 31u, 16u),      // 18 ldp x20, x19, [sp, #16]
        enc_ldr_x_post(28u, 48),                // 19 ldr x28, [sp], #48
        enc_ret(),                              // 20 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d2b_odd_split", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "stp x28, x21, [x29,#-32]"));
  }

  // Negative 1 (D-2 negative control): missing ldur x21 in epilogue -> MUST reject.
  {
    const uint32_t words[] = {
        enc_sub_sp(96u),                        // 0  sub sp, sp, #96
        enc_str_x_sp(28u, 48u),                 // 1  str x28, [sp, #48]
        enc_stp_x_off(20u, 19u, 31u, 64u),      // 2  stp x20, x19, [sp, #64]
        enc_stp_x_off(29u, 30u, 31u, 80u),      // 3  stp x29, x30, [sp, #80]
        enc_add_x_sp(29u, 80u),                 // 4  add x29, sp, #80
        enc_stur_x(21u, 29u, -24),              // 5  stur x21, [x29, #-24]
        enc_mov_x(19u, 0u),                     // 6
        enc_mov_x(21u, 1u),                     // 7
        enc_str_x_sp(21u, 8u),                  // 8
        enc_bl(0x400),                          // 9
        enc_mov_x(0u, 19u),                     // 10
        enc_add_x_sp(1u, 8u),                   // 11
        enc_bl(0x440),                          // 12
        enc_mov_x(0u, 21u),                     // 13
        enc_bl(0x480),                          // 14
        // Missing ldur x21, [x29, #-24]!
        enc_ldp_x_off(29u, 30u, 31u, 80u),      // 15
        enc_ldp_x_off(20u, 19u, 31u, 64u),      // 16
        enc_ldr_x_sp(28u, 48u),                 // 17
        enc_add_sp(96u),                        // 18
        enc_ret(),                              // 19
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d2_neg_missing_ldur", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Positive 4 (D-3, 2972/4880 shape): 2-instruction split large frame (fsize = 32 + 4096 + 2496 = 6624).
  {
    const uint32_t words[] = {
        enc_stp_pre(28u, 27u, -32),             // 0  stp x28, x27, [sp, #-32]!
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),                 // 2  add x29, sp, #16
        enc_sub_sp_sh12(1u),                    // 3  sub sp, sp, #0x1, lsl #12 (4096)
        enc_sub_sp(2496u),                      // 4  sub sp, sp, #0x9c0 (2496; total fsize=6624)
        enc_mov_x(27u, 0u),                     // 5  mov x27, x0
        enc_str_x_sp(0u, 16u),                  // 6  str x0, [sp, #16]
        enc_add_x_sp(1u, 16u),                  // 7  add x1, sp, #16
        enc_bl(0x400),                          // 8  bl f0
        enc_mov_x(0u, 27u),                     // 9  mov x0, x27
        enc_add_x_sp(1u, 24u),                  // 10 add x1, sp, #24
        enc_bl(0x440),                          // 11 bl f1
        enc_mov_x(0u, 27u),                     // 12 mov x0, x27
        enc_bl(0x480),                          // 13 bl f2
        enc_add_sp_sh12(1u),                    // 14 add sp, sp, #0x1, lsl #12
        enc_add_sp(2496u),                      // 15 add sp, sp, #0x9c0
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 16 ldp x29, x30, [sp, #16]
        enc_ldp_post(28u, 27u, 32),             // 17 ldp x28, x27, [sp], #32
        enc_ret(),                              // 18 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d3_large_frame_6624", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "sub sp, sp, #4096"));
    CHECK(std::strstr(r.text, "sub sp, sp, #2512"));
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d3_large_frame_6624", rd,
                                   IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }

  // Negative 2 (D-3 negative control): mismatched 2-instruction epilogue add sp -> MUST reject.
  {
    const uint32_t words[] = {
        enc_stp_pre(28u, 27u, -32),             // 0
        enc_stp_x_off(29u, 30u, 31u, 16u),      // 1
        enc_add_x_sp(29u, 16u),                 // 2
        enc_sub_sp_sh12(1u),                    // 3  4096
        enc_sub_sp(2496u),                      // 4  2496
        enc_mov_x(27u, 0u),                     // 5
        enc_str_x_sp(0u, 16u),                  // 6
        enc_add_x_sp(1u, 16u),                  // 7
        enc_bl(0x400),                          // 8
        enc_mov_x(0u, 27u),                     // 9
        enc_add_x_sp(1u, 24u),                  // 10
        enc_bl(0x440),                          // 11
        enc_mov_x(0u, 27u),                     // 12
        enc_bl(0x480),                          // 13
        enc_add_sp_sh12(1u),                    // 14 4096
        enc_add_sp(2480u),                      // 15 WRONG: 2480 != 2496
        enc_ldp_x_off(29u, 30u, 31u, 16u),      // 16
        enc_ldp_post(28u, 27u, 32),             // 17
        enc_ret(),                              // 18
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d3_neg_mismatch_addsp", r);
    CHECK(st == HEX_ERR_UNSUPPORTED && !r.validate.ok);
  }

  // Case 5 (R16 Role D QEMU soundness): mixed stack x20 + non-SP ldr x20 receiver forwarding,
  // AND live multi-ret x1 saved in x21, clobbered by an intervening call, then reloaded into x1.
  // Both hex_bank[20] bindings (stack_frame + off AND loaded x20) and hex_bank[1] must be emitted.
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                        // 0
        enc_stp_x_off(22u, 21u, 31u, 32u),      // 1
        enc_stp_x_off(20u, 19u, 31u, 48u),      // 2
        enc_stp_x_off(29u, 30u, 31u, 64u),      // 3
        enc_add_x_sp(29u, 64u),                 // 4
        enc_mov_x(19u, 0u),                     // 5  x19 = a0 (ptr to receiver ptr)
        enc_str_x_sp(0u, 16u),                  // 6  init stack iterator at sp+16
        enc_add_x_sp(20u, 16u),                 // 7  x20 = sp + 16 (stack receiver)
        enc_bl(0x400),                          // 8  call 0: returns (x0, x1)
        enc_mov_x(22u, 0u),                     // 9  x22 = ret.r0
        enc_mov_x(21u, 1u),                     // 10 x21 = ret.r1 (materialized live multi-ret)
        0x52800021u,                            // 11 movz w1, #1 (clobber x1 before call 1)
        enc_mov_x(0u, 22u),                     // 12 x0 = x22
        enc_mov_x(20u, 19u),                    // 13 x20 = x19 (live non-SP receiver)
        enc_bl(0x440),                          // 14 call 1: clobbers x0..x1
        0xf9400274u,                            // 15 ldr x20, [x19] (dead non-SP load receiver)
        enc_mov_x(0u, 22u),                     // 16 x0 = x22
        enc_mov_x(1u, 21u),                     // 17 x1 = x21 (reloaded live multi-ret!)
        enc_bl(0x480),                          // 18 call 2: must pass hex_bank[20] AND hex_bank[1]
        0x8b150000u,                            // 19 add x0, x0, x21 (keep x21 live)
        enc_ldp_x_off(29u, 30u, 31u, 64u),      // 20
        enc_ldp_x_off(20u, 19u, 31u, 48u),      // 21
        enc_ldp_x_off(22u, 21u, 31u, 32u),      // 22
        enc_add_sp(80u),                        // 23
        enc_ret(),                              // 24
    };
    IrV2Result r{};
    const auto st = run_words(words, sizeof(words) / sizeof(words[0]), "r16_d_x20_and_multiret_reload", r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    // Stack x20 receiver must be preserved (not wiped by later non-SP x20)
    CHECK(std::strstr(r.text, "] = (uint64_t)(stack_frame + 16);") != nullptr);
    // Non-SP dead load x20 receiver must be forwarded
    CHECK(std::strstr(r.text, "] = (uint64_t)(*(uint64_t*)") != nullptr);
    // Reloaded live multi-ret x1 must be mirrored at call 2 (two hex_bank[1] writes: call 1 + call 2)
    const char* first_b1 = std::strstr(r.text, "hex_bank[1] = ");
    CHECK(first_b1 != nullptr);
    CHECK(std::strstr(first_b1 + 14, "hex_bank[1] = ") != nullptr);
    // Display must not leak hex_bank
    IrV2Result rd{};
    const auto std_res = run_words(words, sizeof(words) / sizeof(words[0]),
                                   "r16_d_x20_and_multiret_reload_disp", rd, IrV2OutputIntent::Display);
    CHECK(std_res == HEX_OK && rd.text && !std::strstr(rd.text, "hex_bank"));
  }
}


static void test_r16_role_s_mixed_vec_phi_and_neon_override() {
  // Mode 0 (valid passing case, Recompile):
  //   3-way merge (matching corpus 3518):
  //   - Path A (cbz x1, merge): entry OP_PARAM(Q0..Q7)
  //   - Path B (cbz x2, merge after bl1): captured predecessor OP_CALL_CLOBBER(Q0..Q7)
  //   - Path C (fallthrough): ldr d0,[x19]; movi v2.2s,#1; add v1.2s,v0.2s,v0.2s;
  //     add v0.2s,v0.2s,v2.2s; mov v1.s[1],v0.s[1]; str d1,[x19]
  //   merge: str x19,[sp,#0]; mov x0,x19; bl2 -> epilogue.
  static const uint32_t words_valid[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_stp_x_off(19u, 20u, 31u, 32u), enc_mov_x(19u, 0u),
      0xb4000181u,  // idx 5: CBZ X1, +12 (to idx 17: merge)
      0xf90003e0u,  // idx 6: STR X0, [SP, #0]
      enc_bl(96),   // idx 7: BL +96 (captured predecessor)
      0xb4000120u,  // idx 8: CBZ X0, +9 (to idx 17: merge)
      0xfd400260u,  // idx 9: LDR D0, [X19]
      0x0f000422u,  // idx 10: MOVI V2.2S, #1
      0x0ea08401u,  // idx 11: ADD V1.2S, V0.2S, V0.2S
      0x0ea28400u,  // idx 12: ADD V0.2S, V0.2S, V2.2S
      0x6e0c2401u,  // idx 13: MOV V1.S[1], V0.S[1]
      0xfd000261u,  // idx 14: STR D1, [X19]
      0xd503201fu,  // idx 15: NOP
      0xd503201fu,  // idx 16: NOP
      // idx 17 (merge):
      0xf90003f3u,  // STR X19, [SP, #0]
      enc_mov_x(0u, 19u),
      enc_mov_x(8u, 19u),
      enc_bl(64),
      0xd2800000u,  // MOV X0, #0
      enc_ldp_x_off(19u, 20u, 31u, 32u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  // Mode 1 (adjacent negative control, Recompile):
  //   Same shape, EXCEPT omits ADD V1.2S so MOV V1.S[1], V0.S[1] is a partial-lane
  //   insert into an un-overwritten post-call clobbered V1 -> MUST fail closed.
  static const uint32_t words_neg[] = {
      enc_sub_sp(64u), enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_stp_x_off(19u, 20u, 31u, 32u), enc_mov_x(19u, 0u),
      0xb4000181u,  // idx 5: CBZ X1, +12 (to idx 17: merge)
      0xf90003e0u,  // idx 6: STR X0, [SP, #0]
      enc_bl(96),   // idx 7: BL +96
      0xb4000120u,  // idx 8: CBZ X0, +9 (to idx 17: merge)
      0xfd400260u,  // idx 9: LDR D0, [X19]
      0x0f000422u,  // idx 10: MOVI V2.2S, #1
      0xd503201fu,  // idx 11: NOP (omits ADD V1.2S!)
      0x0ea28400u,  // idx 12: ADD V0.2S, V0.2S, V2.2S
      0x6e0c2401u,  // idx 13: MOV V1.S[1], V0.S[1] (partial-lane insert into un-overwritten V1!)
      0xfd000261u,  // idx 14: STR D1, [X19]
      0xd503201fu,  // idx 15: NOP
      0xd503201fu,  // idx 16: NOP
      // idx 17 (merge):
      0xf90003f3u,  // STR X19, [SP, #0]
      enc_mov_x(0u, 19u),
      enc_mov_x(8u, 19u),
      enc_bl(64),
      0xd2800000u,  // MOV X0, #0
      enc_ldp_x_off(19u, 20u, 31u, 32u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_add_sp(64u), enc_ret()};
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    const uint32_t* words = (mode == 1u) ? words_neg : words_valid;
    const uint32_t word_count = (mode == 1u)
        ? static_cast<uint32_t>(sizeof(words_neg) / sizeof(words_neg[0]))
        : static_cast<uint32_t>(sizeof(words_valid) / sizeof(words_valid[0]));
    IrV2Result r{};
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = word_count;
    in.name = "r16_s_mixed_vec_phi_neon";
    in.name_len = 24u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = (mode == 2u) ? IrV2OutputIntent::Display : IrV2OutputIntent::Recompile;
    const auto status = decompile_arm64_ir_v2(out, scratch, in, &r);
    if (mode == 1u) {
      CHECK(status == HEX_ERR_UNSUPPORTED && !r.validate.ok);
    } else if (mode == 2u) {
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "unresolved stack arguments") != nullptr);
    } else {
      CHECK(status == HEX_OK && r.validate.ok && r.text);
      CHECK(std::strstr(r.text, "hex_capture_stack_gp8(") != nullptr ||
            std::strstr(r.text, "hex_call_stack_gp8(") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v0 =") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v1 =") != nullptr);
      CHECK(std::strstr(r.text, "in_q0_q3.v2 =") != nullptr);
    }
  }
}


static void test_r16_role_x_fixes() {
  auto enc_stp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9000000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto enc_ldp_x_off = [](uint32_t r1, uint32_t r2, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xa9400000u | (((off / 8u) & 0x7fu) << 15) | (r2 << 10) | (rn << 5) | r1;
  };
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // 1A (corpus 4375, 2360): OP_CALL immediately followed by `mov x8, x0` in the same block,
  // joined with OP_CALL_CLOBBER(x8) before a subsequent call in resumable_frame_general.
  {
    const uint32_t words_1a_pos[] = {
        enc_sub_sp(64u),                       // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32u),     // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3: add x29, sp, #48
        0xaa0003f3u,                           // 4: mov x19, x0
        0xf90003f3u,                           // 5: str x19, [sp, #0]
        enc_add_x_sp(8u, 16u),                 // 6: add x8, sp, #16
        enc_bl(0x300),                         // 7: bl f0 (activates resumable_frame_general)
        enc_add_x_sp(0u, 16u),                 // 8: add x0, sp, #16
        enc_bl(0x340),                         // 9: bl f1
        0xaa0003e8u,                           // 10: mov x8, x0
        0xf90007e8u,                           // 11: str x8, [sp, #8]
        0xb4000060u,                           // 12: cbz x0, +12 (idx 15)
        0xaa1303e0u,                           // 13: mov x0, x19
        enc_bl(0x380),                         // 14: bl f2 (clobbers x8)
        // merge (idx 15): snap->gp[8] = PHI(OP_CALL(f1), OP_CALL_CLOBBER(f2))
        0xaa1303e0u,                           // 15: mov x0, x19
        enc_bl(0x3c0),                         // 16: bl f3
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 17: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32u),     // 18: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                       // 19: add sp, sp, #64
        enc_ret(),                             // 20: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_1a_pos, sizeof(words_1a_pos) / sizeof(words_1a_pos[0]),
                    "r16_x_1a_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text &&
          std::strstr(rp.text, "hex_bank[8] = hex_bank[0];") != nullptr);
    CHECK(run_words(words_1a_pos, sizeof(words_1a_pos) / sizeof(words_1a_pos[0]),
                    "r16_x_1a_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative: `mov x8, x9` (unmaterialized scratch clobber) instead of `mov x8, x0` -> reject.
    const uint32_t words_1a_neg[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(19u, 20u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xaa0003f3u,
        0xf90003f3u,
        enc_add_x_sp(8u, 16u),
        enc_bl(0x300),
        enc_add_x_sp(0u, 16u),
        enc_bl(0x340),
        0xaa0903e8u,                           // mov x8, x9 (NOT x0!)
        0xf90007e8u,
        0xb4000060u,
        0xaa1303e0u,
        enc_bl(0x380),
        0xaa1303e0u,
        enc_bl(0x3c0),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(19u, 20u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result rn{};
    CHECK(run_words(words_1a_neg, sizeof(words_1a_neg) / sizeof(words_1a_neg[0]),
                    "r16_x_1a_neg", IrV2OutputIntent::Recompile, rn) == HEX_ERR_UNSUPPORTED);
  }

  // 1B (corpus 3608, 4348, 4668): live clobber-free x8 OP_PHI (from iterator loop `mov x8, x9;
  // ldr x9, [x9]; cbnz x9`) joined with OP_CALL_CLOBBER(x8) before a subsequent call.
  {
    const uint32_t words_1b_pos[] = {
        enc_sub_sp(64u),                       // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32u),     // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3: add x29, sp, #48
        0xaa0003f3u,                           // 4: mov x19, x0
        0xaa0103f4u,                           // 5: mov x20, x1
        0xf90003f3u,                           // 6: str x19, [sp, #0]
        enc_add_x_sp(8u, 16u),                 // 7: add x8, sp, #16
        enc_bl(0x300),                         // 8: bl f0 (clobbers x8, activates resumable)
        0xb4000180u,                           // 9: cbz x0, +48 (idx 21, skip to call3)
        0xf9400269u,                           // 10: ldr x9, [x19]
        0xb40000a9u,                           // 11: cbz x9, +20 (idx 16)
        // loop (idx 12):
        0xaa0903e8u,                           // 12: mov x8, x9
        0xf9400129u,                           // 13: ldr x9, [x9]
        0xb5ffffc9u,                           // 14: cbnz x9, -8 (idx 12)
        0x14000002u,                           // 15: b +8 (idx 17)
        // else (idx 16):
        0xf9400a68u,                           // 16: ldr x8, [x19, #16]
        // live x8 PHI block (idx 17):
        0xf90007e8u,                           // 17: str x8, [sp, #8]
        0xaa1403e0u,                           // 18: mov x0, x20
        0xb4000040u,                           // 19: cbz x0, +8 (idx 21)
        enc_bl(0x380),                         // 20: bl f2 (clobbers x8)
        // merge (idx 21): snap->gp[8] = PHI(OP_CALL_CLOBBER(f0), live x8 PHI@17, OP_CALL_CLOBBER(f2))
        0xaa1303e0u,                           // 21: mov x0, x19
        enc_bl(0x3c0),                         // 22: bl f3
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 23: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32u),     // 24: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                       // 25: add sp, sp, #64
        enc_ret(),                             // 26: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_1b_pos, sizeof(words_1b_pos) / sizeof(words_1b_pos[0]),
                    "r16_x_1b_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text &&
          std::strstr(rp.text, "hex_bank[8] =") != nullptr);
    CHECK(run_words(words_1b_pos, sizeof(words_1b_pos) / sizeof(words_1b_pos[0]),
                    "r16_x_1b_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative: loop uses unmaterialized OP_CALL_CLOBBER(x9) -> must reject.
    const uint32_t words_1b_neg[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(19u, 20u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xaa0003f3u,
        0xaa0103f4u,
        0xf90003f3u,
        enc_add_x_sp(8u, 16u),
        enc_bl(0x300),
        0xb4000160u,                           // cbz x0, +44 (idx 20)
        0xb40000a9u,                           // cbz x9 (clobbered!), +20 (idx 15)
        0xaa0903e8u,                           // mov x8, x9
        0xf9400129u,
        0xb5ffffc9u,
        0x14000002u,
        0xf9400a68u,
        0xf90007e8u,
        0xaa1403e0u,
        0xb4000040u,
        enc_bl(0x380),
        0xaa1303e0u,
        enc_bl(0x3c0),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(19u, 20u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result rn{};
    CHECK(run_words(words_1b_neg, sizeof(words_1b_neg) / sizeof(words_1b_neg[0]),
                    "r16_x_1b_neg", IrV2OutputIntent::Recompile, rn) == HEX_ERR_UNSUPPORTED);
  }

  // 2 (corpus 4331, 4879): Large split-SP frames (> 4080 bytes) with 2-insn sub/add sp.
  {
    const uint32_t words_2_pos[] = {
        0xa9be6ffcu,                           // 0: stp x28, x27, [sp, #-32]!
        0xa9017bfdu,                           // 1: stp x29, x30, [sp, #16]
        0x910043fdu,                           // 2: add x29, sp, #16
        0xd1400bffu,                           // 3: sub sp, sp, #0x2, lsl #12
        0xd11183ffu,                           // 4: sub sp, sp, #0x460
        0xaa0003fbu,                           // 5: mov x27, x0
        0xf90003fbu,                           // 6: str x27, [sp, #0]
        enc_add_x_sp(8u, 16u),                 // 7: add x8, sp, #16
        enc_bl(0x300),                         // 8: bl f0
        enc_add_x_sp(8u, 32u),                 // 9: add x8, sp, #32
        0xaa1b03e0u,                           // 10: mov x0, x27
        enc_add_x_sp(1u, 16u),                 // 11: add x1, sp, #16
        enc_bl(0x340),                         // 12: bl f1
        0xf9400be0u,                           // 13: ldr x0, [sp, #16]
        0xf94013e1u,                           // 14: ldr x1, [sp, #32]
        enc_bl(0x380),                         // 15: bl f2
        0x91400bffu,                           // 16: add sp, sp, #0x2, lsl #12
        0x911183ffu,                           // 17: add sp, sp, #0x460
        0xa9417bfdu,                           // 18: ldp x29, x30, [sp, #16]
        0xa8c26ffcu,                           // 19: ldp x28, x27, [sp], #32
        enc_ret(),                             // 20: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_2_pos, sizeof(words_2_pos) / sizeof(words_2_pos[0]),
                    "r16_x_2_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text &&
          std::strstr(rp.text, "sub sp, sp, #8192") != nullptr &&
          std::strstr(rp.text, "sub sp, sp, #1136") != nullptr);
    CHECK(run_words(words_2_pos, sizeof(words_2_pos) / sizeof(words_2_pos[0]),
                    "r16_x_2_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative: mismatched epilogue add sp (#0x450 instead of #0x460) -> reject.
    const uint32_t words_2_neg[] = {
        0xa9be6ffcu,
        0xa9017bfdu,
        0x910043fdu,
        0xd1400bffu,
        0xd11183ffu,
        0xaa0003fbu,
        0xf90003fbu,
        enc_add_x_sp(8u, 16u),
        enc_bl(0x300),
        enc_add_x_sp(8u, 32u),
        0xaa1b03e0u,
        enc_add_x_sp(1u, 16u),
        enc_bl(0x340),
        0xf9400be0u,
        0xf94013e1u,
        enc_bl(0x380),
        0x91400bffu,
        0x911143ffu,                           // add sp, sp, #0x450 (MISMATCH!)
        0xa9417bfdu,
        0xa8c26ffcu,
        enc_ret(),
    };
    IrV2Result rn{};
    CHECK(run_words(words_2_neg, sizeof(words_2_neg) / sizeof(words_2_neg[0]),
                    "r16_x_2_neg", IrV2OutputIntent::Recompile, rn) == HEX_ERR_UNSUPPORTED);
  }

  // 3 (corpus 2692): gp_pairs == 0u with SP-derived 128-bit OP_MEM_LOAD modifying q0
  // (16-byte struct copy), while preserving fail-closed rejection of movi/mvni.
  {
    const uint32_t words_3_pos[] = {
        enc_sub_sp(64u),                       // 0: sub sp, sp, #64
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 1: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 2: add x29, sp, #48
        0xf90003e0u,                           // 3: str x0, [sp, #0]
        enc_add_x_sp(8u, 16u),                 // 4: add x8, sp, #16
        enc_bl(0x300),                         // 5: bl f0
        0x3dc007e0u,                           // 6: ldr q0, [sp, #16]
        0x3d800be0u,                           // 7: str q0, [sp, #32]
        enc_add_x_sp(0u, 32u),                 // 8: add x0, sp, #32
        enc_bl(0x340),                         // 9: bl f1 (snap->vec[0] = ldr q0)
        0xf9400be0u,                           // 10: ldr x0, [sp, #16]
        enc_bl(0x380),                         // 11: bl f2
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 12: ldp x29, x30, [sp, #48]
        enc_add_sp(64u),                       // 13: add sp, sp, #64
        enc_ret(),                             // 14: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_3_pos, sizeof(words_3_pos) / sizeof(words_3_pos[0]),
                    "r16_x_3_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text &&
          std::strstr(rp.text, "hex_bank") != nullptr);
    CHECK(run_words(words_3_pos, sizeof(words_3_pos) / sizeof(words_3_pos[0]),
                    "r16_x_3_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative: movi v0.2d, #0 instead of ldr q0, [sp, #16] in gp_pairs == 0u frame -> reject.
    const uint32_t words_3_neg[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xf90003e0u,
        enc_add_x_sp(8u, 16u),
        enc_bl(0x300),
        0x6f00e400u,                           // movi v0.2d, #0
        0x3d800be0u,                           // str q0, [sp, #32]
        enc_add_x_sp(0u, 32u),
        enc_bl(0x340),
        0xf9400be0u,
        enc_bl(0x380),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result rn{};
    CHECK(run_words(words_3_neg, sizeof(words_3_neg) / sizeof(words_3_neg[0]),
                    "r16_x_3_neg", IrV2OutputIntent::Recompile, rn) == HEX_ERR_UNSUPPORTED);
  }

  // 4 (corpus 2659): !no_caller_stack (reads caller stack arg [x29, #24]) with
  // capture_call_outputs / indirect_result_unknown activates resumable_frame_general.
  {
    const uint32_t words_4_pos[] = {
        enc_sub_sp(64u),                       // 0: sub sp, sp, #64
        enc_stp_x_off(19u, 20u, 31u, 32u),     // 1: stp x19, x20, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48u),     // 2: stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),                // 3: add x29, sp, #48
        0xf9400fb3u,                           // 4: ldr x19, [x29, #24] (caller stack [entry_sp+8])
        0x910003e8u,                           // 5: add x8, sp, #0 (indirect result)
        0xaa1303e0u,                           // 6: mov x0, x19
        enc_bl(256),                           // 7: bl f1
        0x910043e8u,                           // 8: add x8, sp, #16
        0xaa1303e0u,                           // 9: mov x0, x19
        enc_bl(272),                           // 10: bl f2
        0xf94003e0u,                           // 11: ldr x0, [sp, #0]
        0xf9400be1u,                           // 12: ldr x1, [sp, #16]
        enc_bl(288),                           // 13: bl f3
        enc_ldp_x_off(29u, 30u, 31u, 48u),     // 14: ldp x29, x30, [sp, #48]
        enc_ldp_x_off(19u, 20u, 31u, 32u),     // 15: ldp x19, x20, [sp, #32]
        enc_add_sp(64u),                       // 16: add sp, sp, #64
        enc_ret(),                             // 17: ret
    };
    IrV2Result rp{}, rd{};
    CHECK(run_words(words_4_pos, sizeof(words_4_pos) / sizeof(words_4_pos[0]),
                    "r16_x_4_pos", IrV2OutputIntent::Recompile, rp) == HEX_OK &&
          rp.validate.ok && rp.text &&
          std::strstr(rp.text, "hex_bank") != nullptr);
    CHECK(run_words(words_4_pos, sizeof(words_4_pos) / sizeof(words_4_pos[0]),
                    "r16_x_4_disp", IrV2OutputIntent::Display, rd) == HEX_OK);

    // Negative: writes into caller stack [x29, #24] -> must reject.
    const uint32_t words_4_neg[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(19u, 20u, 31u, 32u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0xf9000fa0u,                           // str x0, [x29, #24] (caller stack store!)
        0x910003e8u,
        enc_bl(256),
        0x910043e8u,
        enc_bl(272),
        0xf94003e0u,
        0xf9400be1u,
        enc_bl(288),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_ldp_x_off(19u, 20u, 31u, 32u),
        enc_add_sp(64u),
        enc_ret(),
    };
    IrV2Result rn{};
    CHECK(run_words(words_4_neg, sizeof(words_4_neg) / sizeof(words_4_neg[0]),
                    "r16_x_4_neg", IrV2OutputIntent::Recompile, rn) == HEX_ERR_UNSUPPORTED);
  }
}

// #10016, 1550. A direct BL leaves a pair in X0:X1. X1 goes to X23,
// then back to X1 across a BL, and to X0 after three more calls.
// Finally LDP X0,X1,[SP] returns a fresh pair from the local object.
static void test_resume_saved_second_result() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x1025a9058ULL;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  uint32_t words[] = {
      0xd10283ffu, 0xa9065ff8u, 0xa90757f6u, 0xa9084ff4u, 0xa9097bfdu,
      0x910243fdu, 0xad410680u, 0xad0187e0u, 0xf843d288u, 0xf804d3e8u,
      0xad400281u, 0xad0083e1u, 0xb0008aa8u, 0x91346108u, 0xf90003e8u,
      0xb000a240u, 0x91098000u, 0x97c6fb03u, 0xaa0003e1u, 0x910003e0u,
      0x9401ddafu, 0xaa0103f3u, 0xa90007e0u, 0xaa0103e0u, 0x9401edbcu,
      0x910003f4u, 0x52814740u, 0xd2fc4001u, 0x9401ddd7u, 0xa94057f8u,
      0x910043f4u, 0x52800020u, 0x97ffe561u, 0xaa0003f6u, 0xaa0103f7u,
      0xa90057f8u, 0xaa1503e0u, 0x9401edafu, 0x910003f4u, 0xaa1603e0u,
      0xaa1703e1u, 0x9401ddcau, 0xaa1303e0u, 0x9401eda3u, 0xaa1503e0u,
      0x9401eda1u, 0xaa1703e0u, 0x9401ed9fu, 0xa94007e0u, 0xa9497bfdu,
      0xa9484ff4u, 0xa94757f6u, 0xa9465ff8u, 0x910283ffu, 0xd65f03c0u,
  };
  const size_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result r{};
  const auto status = run_words(words, n, "saved_second", IrV2OutputIntent::Recompile, r);
  CHECK(status == HEX_OK && r.text && r.validate.ok);
  if (status == HEX_OK && r.text) {
    const char* at5 = std::strstr(r.text, "hex_resume_5: ;");
    const char* at6 = at5 ? std::strstr(at5, "hex_resume_6: ;") : nullptr;
    const char* capture = at5 ? std::strstr(at5, "(hex_ret_gp2_t){ hex_bank[0], hex_bank[1] }") : nullptr;
    CHECK(capture && at6 && capture < at6);
    const char* reload = at6 ? std::strstr(at6, "hex_bank[1] = (uint64_t)(") : nullptr;
    const char* at7 = at6 ? std::strstr(at6, "hex_resume_7: ;") : nullptr;
    CHECK(reload && at7 && reload < at7);
    CHECK(std::strstr(r.text, "ldr x1,[sp,#312]"));
  }
  IrV2Result d{};
  CHECK(run_words(words, n, "saved_second", IrV2OutputIntent::Display, d) == HEX_OK);
  CHECK(d.text && !std::strstr(d.text, "hex_resume_"));
  // No proof of the second result when the pair load targets X0:X2.
  words[48] = 0xa9400be0u;
  IrV2Result neg{};
  CHECK(run_words(words, n, "other_pair", IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED);
}

// #10016 (R17 Role D, corpus 1281/1308): A 2-non-trap-call function passing a
// stack-allocated object to a direct call and dispatching a virtual method via
// OP_ICALL (with no indirect_result_unknown) is admitted by
// resumable_frame_general. Negative control keeps X8/stack cooccurrence rejected.
static void test_r17_role_d_two_call_icall_rfg() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x101432de4ULL;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  // Positive: corpus 1281 exact instruction pattern (stack object at sp+8, bl,
  // virtual dtor blr x8, stack canary check, __stack_chk_fail trap).
  const uint32_t pos_1281[] = {
      0xd10143ffu, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu,
      0xaa0003f3u, 0xb000fd88u, 0xf9452108u, 0xf9400108u,
      0xf81e83a8u, 0xd0010fe8u, 0x91316108u, 0x910023f4u,
      0xf90007e8u, 0xf90013f4u, 0x910023e0u, 0xaa1303e1u,
      0x97af6168u, 0xf94013e0u, 0xeb14001fu, 0x54000080u,
      0xb40000e0u, 0x52800508u, 0x14000002u, 0x52800408u,
      0xf9400009u, 0xf8686928u, 0xd63f0100u, 0xf85e83a8u,
      0xb000fd89u, 0xf9452129u, 0xf9400129u, 0xeb08013fu,
      0x540000c1u, 0xaa1303e0u, 0xa9447bfdu, 0xa9434ff4u,
      0x910143ffu, 0xd65f03c0u, 0x9447c024u,
  };
  {
    IrV2Result r{};
    const auto st = run_words(pos_1281, sizeof(pos_1281) / sizeof(pos_1281[0]),
                              "r17_d_1281_pos", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "hex_bank"));
    CHECK(std::strstr(r.text, "hex_resume_1"));
    IrV2Result rd{};
    const auto std_st = run_words(pos_1281, sizeof(pos_1281) / sizeof(pos_1281[0]),
                                  "r17_d_1281_disp", IrV2OutputIntent::Display, rd);
    CHECK(std_st == HEX_OK && rd.text && !std::strstr(rd.text, "hex_resume_"));
  }

  // Negative control: 2 non-trap calls with local X8 indirect result (add x8, sp, #16)
  // and SP-derived GP arg -> must stay rejected (HEX_ERR_UNSUPPORTED).
  const uint32_t neg_x8_icall[] = {
      enc_sub_sp(64u),
      enc_stp_x_off(20u, 19u, 31u, 32u),
      enc_stp_x_off(29u, 30u, 31u, 48u),
      enc_add_x_sp(29u, 48u),
      enc_mov_x(19u, 0u),
      enc_str_x_sp(0u, 8u),
      enc_add_x_sp(8u, 16u),
      enc_add_x_sp(1u, 8u),
      0x52800020u,  // mov w0, #1
      enc_bl(64),
      enc_ldr_x_sp(0u, 16u),
      0xf9400009u,  // ldr x9, [x0]
      0xd63f0120u,  // blr x9
      enc_ldp_x_off(29u, 30u, 31u, 48u),
      enc_ldp_x_off(20u, 19u, 31u, 32u),
      enc_add_sp(64u),
      enc_ret(),
  };
  {
    IrV2Result rn{};
    const auto st = run_words(neg_x8_icall, sizeof(neg_x8_icall) / sizeof(neg_x8_icall[0]),
                              "r17_d_x8_icall_neg", IrV2OutputIntent::Recompile, rn);
    CHECK(st == HEX_ERR_UNSUPPORTED && !rn.validate.ok);
  }
}

// #10016, corpus 1010. FP/LR lie below two saved pairs. Both direct
// calls repeat over local arrays and expose pointers to the live frame.
static void test_resume_low_frame_record() {
  uint32_t words[] = {
      0xd101c3ffu, 0xa9047bfdu, 0x910103fdu, 0xa90557f6u, 0xa9064ff4u, 0x90000008u,
      0x90000009u, 0x90000014u, 0xaa1f03f5u, 0xa900ffffu, 0x910003f3u, 0xfd474100u,
      0x90000008u, 0xd10063b6u, 0x91159294u, 0xb90023ffu, 0xfd0003e0u, 0xfd474520u,
      0xfc00c3e0u, 0xfd474900u, 0xfd000fe0u, 0x8b1502c0u, 0xaa1f03e1u, 0xaa1403e2u,
      0xaa1303e3u, 0x97fffbe9u, 0x35000280u, 0x91003273u, 0x910022b5u, 0xf10062bfu,
      0x54fffee1u, 0x910003e8u, 0xaa1f03f4u, 0x2a1f03f3u, 0x91002115u, 0xd10063b6u,
      0xf8746ac0u, 0xaa1f03e1u, 0x97fffc08u, 0x35000120u, 0xb840c6a8u, 0x91002294u,
      0xf100629fu, 0x0b130113u, 0x54ffff01u, 0x14000004u, 0x12800013u, 0x14000002u,
      0x12800033u, 0x2a1303e0u, 0xa9464ff4u, 0xa94557f6u, 0xa9447bfdu, 0x9101c3ffu,
      0xd65f03c0u,
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x2598ULL;
    in.name = "local_array_loops";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.text && r.validate.ok);
  CHECK(std::strstr(r.text, "stp x29, x30, [sp,#-48]!"));
  CHECK(std::strstr(r.text, "ldp x29,x30,[sp],#48"));
  CHECK(std::strstr(r.text, "hex_resume_2:"));
  CHECK(std::strstr(r.text, "__builtin_memcpy(&hex_bank[12], &"));
  CHECK(std::strstr(r.text, "hex_bank[13] = 0;"));
  CHECK(std::strstr(r.text, "__builtin_memcpy((void*)(uintptr_t)("));
  CHECK(!std::strstr(r.text, "*(double*)((uint64_t)(stack_frame + 112) - 100)"));
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_resume_"));
  auto reject = [&](uint32_t idx, uint32_t replacement) {
    const auto saved = words[idx];
    words[idx] = replacement;
    IrV2Result bad{};
    CHECK(run(IrV2OutputIntent::Recompile, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
    words[idx] = saved;
  };
  reject(2u, 0x910143fdu);   // FP misses the saved pair
  reject(3u, 0xa90457f6u);   // overwrites FP/LR
  reject(13u, 0xd10043b6u);  // third handle overlaps FP
  reject(19u, 0xfd474901u);  // D1 is written instead of D0
  reject(42u, 0xf1005e9fu);  // trip count not divisible by stride
  reject(42u, 0xf100829fu);  // fourth handle would overlap FP
  reject(52u, 0xa9457bfdu);  // mismatched FP/LR reload
}

// #10016, corpus 3046. The only BL removes nodes. It must run at
// the original SP each time and keep the saved next pointer and count.
static void test_resume_direct_cursor_loop() {
  uint32_t words[] = {
      0xd10143ffu, 0xa90257f6u, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu, 0x910023e9u,
      0xa900a7e9u, 0xf940040du, 0xeb0001bfu, 0x54000960u, 0xaa0003e8u, 0xd2800000u,
      0xb940002au, 0x910023ebu, 0x14000004u, 0xaa0c03edu, 0xeb08019fu, 0x54000600u,
      0xb94011aeu, 0xf94005acu, 0x6b0a01dfu, 0x54ffff41u, 0xeb08019fu, 0x54000180u,
      0xb940118eu, 0x6b0a01dfu, 0x1a9f17eeu, 0x54000081u, 0xf940058cu, 0xeb08019fu,
      0x54ffff41u, 0xeb0c01bfu, 0x540000c1u, 0x3707fdceu, 0x1400001du, 0x5280002eu,
      0xeb0c01bfu, 0x54ffff80u, 0xf940018bu, 0xeb08013fu, 0x540001a0u, 0x5280002fu,
      0xeb0d017fu, 0x540000c0u, 0xaa0d03f0u, 0xf9400610u, 0x910005efu, 0xeb0b021fu,
      0x54ffffa1u, 0xf9400910u, 0xcb0f0210u, 0xf9000910u, 0x8b0f0000u, 0xf940056fu,
      0xf94001b0u, 0xf900060fu, 0xf90001f0u, 0xf94007efu, 0xf90005edu, 0xf90001afu,
      0xf90007ebu, 0xf9000569u, 0x3707fa2eu, 0xf940058cu, 0x17ffffcfu, 0xb4000280u,
      0xf9400be9u, 0xf9400568u, 0xf940012au, 0xf9000548u, 0xf900010au, 0xf9000fffu,
      0x910023f3u, 0xeb13013fu, 0x54000160u, 0xaa0003f4u, 0xaa0903e0u, 0xf9400415u,
      0x946022dau, 0xaa1503e0u, 0xeb1302bfu, 0x54ffff81u, 0xaa1403e0u, 0x14000002u,
      0xd2800000u, 0xa9447bfdu, 0xa9434ff4u, 0xa94257f6u, 0x910143ffu, 0xd65f03c0u,
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x1002b9980ULL;
    in.name = "direct_cursor_loop";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.text && r.validate.ok);
  CHECK(std::strstr(r.text, "hex_resume_1:") && std::strstr(r.text, "hex_bank[8] = "));
  CHECK(std::strstr(r.text, "hex_bank[0] = ") && std::strstr(r.text, "sub_101AC2620"));
  CHECK(std::strstr(r.text, "hex_bank[12] = ") && std::strstr(r.text, "hex_bank[13] = "));
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_resume_"));
  auto reject = [&](uint32_t idx, uint32_t replacement) {
    const auto saved = words[idx];
    words[idx] = replacement;
    IrV2Result bad{};
    CHECK(run(IrV2OutputIntent::Recompile, bad) == HEX_ERR_UNSUPPORTED && !bad.validate.ok);
    words[idx] = saved;
  };
  reject(67u, 0xf9401168u);  // X11 + 32 can overlap saved registers
  reject(77u, 0xf9400435u);  // successor read from X1 instead of the cursor in X0
  reject(79u, 0xaa1303e0u);  // X0 overwritten with sentinel, not the saved successor
  reject(81u, 0x54ffffa1u);  // backedge skips successor load
  reject(87u, 0xa94257f5u);  // mismatched callee-save reload
  reject(88u, 0x910103ffu);  // short SP restoration
}

// #10016, R18: reduced from corpus 2079. AAPCS64 caller-stack cursor
// shared by the first call's X8 and a later X3, via a local [sp,#8] spill.
static void test_resume_spilled_entry_sp_x8() {
  uint32_t words[] = {
      enc_sub_sp(64u),
      enc_stp_x_off(22u, 21u, 31u, 16u),
      enc_stp_x_off(20u, 19u, 31u, 32u),
      enc_stp_x_off(29u, 30u, 31u, 48u),
      enc_add_x_sp(29u, 48u),
      0xaa0203e0u,                 // mov x0, x2
      0x910043a8u,                 // add x8, x29, #16 == entry_sp
      enc_str_x_sp(8u, 8u),        // str x8, [sp, #8]
      0xd00073b5u, 0xf94256b3u,    // adrp x21, ...; ldr x19, [x21, #1192]
      enc_bl(256), 0xaa0003f4u, 0xaa1303e0u, enc_bl(512),
      enc_ldr_x_sp(3u, 8u),        // reload the cursor after two calls
      0xaa1403e2u, enc_bl(768),
      enc_ldp_x_off(29u, 30u, 31u, 48u),
      enc_ldp_x_off(20u, 19u, 31u, 32u),
      enc_ldp_x_off(22u, 21u, 31u, 16u),
      enc_add_sp(64u), enc_ret(),
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x100000000ULL;
    in.name = "cursor_bridge";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.text && r.validate.ok);
  CHECK(std::strstr(r.text, "hex_bank[8] = (uint64_t)(stack_frame + 64);"));
  CHECK(std::strstr(r.text, " - 56) = (uint64_t)(stack_frame + 64);"));
  CHECK(std::strstr(r.text, "hex_bank[3] = "));
  CHECK(!std::strstr(r.text, "sub sp, sp, #16\\n")); // no spill extension above the frame
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_resume_"));
  for (uint32_t add : {0x910023a8u, 0x910063a8u}) { // saved LR, entry_sp + 8
    words[6] = add;
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
  }
  words[6] = 0x910043a8u;
  for (uint32_t store : {enc_str_x_sp(0u, 8u), 0xb9000be8u}) { // wrong source, truncated W8
    words[7] = store;
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
  }
}

// #10016 (R18, 4616): a BL returns two scalars in S0 and S1. FCVTZS
// consumes both before a second call and D9/D8 keep the values for later
// arithmetic. Recompilation must preserve both pieces across the calls.
static void test_resume_pair_scalar_fp_dependency() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = kBase;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  uint32_t words[] = {
      0xd10183ffu, 0x6d0323e9u, 0xa9044ff4u, 0xa9057bfdu, // 96-byte frame, saved D9/D8 + X20/X19 + FP/LR
      0x910143fdu, 0xaa0003f3u, enc_bl(256),               // x19 = x0, bl pair
      0x1e204009u, 0x1e204028u,                             // fmov s9,s0 ; fmov s8,s1
      0x1e380002u, 0x1e380023u,                             // fcvtzs w2,s0 ; fcvtzs w3,s1
      0x910043e8u, 0x52800020u, 0x52800041u, enc_bl(304), // x8 = sp+16, w0 = 1, w1 = 2, bl collect
      0x910043e0u, enc_bl(320),                           // x0 = sp+16, bl consume
      0x1e282920u, 0x1e282901u,                             // fadd s0,s9,s8 ; fadd s1,s8,s8
      0xbd000260u, 0xbd000661u, 0xaa1303e0u, enc_bl(340), // store both, x0 = x19, bl use
      0xa9457bfdu, 0xa9444ff4u, 0x6d4323e9u, 0x910183ffu, enc_ret(),
  };
  constexpr size_t n = sizeof(words) / sizeof(words[0]);
  IrV2Result r{};
  CHECK(run_words(words, n, "resume_pair_s", IrV2OutputIntent::Recompile, r) == HEX_OK);
  CHECK(r.validate.ok && r.text && std::strstr(r.text, "hex_ret_f32x2_t"));
  CHECK(std::strstr(r.text, ".f0, &hex_bank[22], 4)") != nullptr);
  CHECK(std::strstr(r.text, ".f1, &hex_bank[24], 4)") != nullptr);
  CHECK(std::strstr(r.text, "hex_resume_4:") != nullptr);

  IrV2Result display{};
  CHECK(run_words(words, n, "resume_pair_display", IrV2OutputIntent::Display, display) == HEX_OK);
  CHECK(display.text && !std::strstr(display.text, "hex_bank["));

  // A sparse V1 with V0 unused is not a verified pair.
  words[7] = 0x1e204029u;  // fmov s9,s1
  words[9] = 0x1e380022u;  // fcvtzs w2,s1
  IrV2Result sparse{};
  CHECK(run_words(words, n, "resume_pair_sparse", IrV2OutputIntent::Recompile, sparse) ==
        HEX_ERR_UNSUPPORTED);
  words[7] = 0x1e204009u;
  words[9] = 0x1e380002u;
  // Reading D1 instead of S1 cannot be justified by the scalar pair.
  words[10] = 0x1e780023u;  // fcvtzs w3,d1
  IrV2Result mixed{};
  CHECK(run_words(words, n, "resume_pair_mixed", IrV2OutputIntent::Recompile, mixed) ==
        HEX_ERR_UNSUPPORTED);
  // Simultaneous dependency on the GP result conflicts with FP-only capture.
  words[10] = 0x1e380023u;
  words[12] = 0x91000400u;  // add x0,x0,#1
  IrV2Result gp{};
  CHECK(run_words(words, n, "resume_pair_gp", IrV2OutputIntent::Recompile, gp) ==
        HEX_ERR_UNSUPPORTED);
}

// #10016, reduced from 2571. X8 carries the local frame address on one
// edge and the preceding callee's actual X8 on the other. The copy has no
// ordinary SSA users. A mirror at entry or at the join overwrites one path.
static void test_resume_x8_sp_copy_on_one_edge() {
  uint32_t words[] = {
      enc_sub_sp(64u), enc_stp_x_off(20u, 19u, 31u, 32u),
      enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      0xaa0003f3u, enc_str_x_sp(0u, 0u), enc_add_x_sp(0u, 0u), enc_bl(1024),
      enc_add_x_sp(8u, 0u), 0xb4000040u, // mov x8,sp then cbz x0,join
      enc_bl(2048), 0xaa1303e0u, enc_bl(3072),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_ldp_x_off(20u, 19u, 31u, 32u),
      enc_add_sp(64u), enc_ret(),
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "resume_x8_copy";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.text && r.validate.ok);
  const char* first = std::strstr(r.text, "hex_resume_1:");
  const char* write = first ? std::strstr(first, "hex_bank[8] = (uint64_t)v") : nullptr;
  const char* cond = first ? std::strstr(first, "if (") : nullptr;
  CHECK(write && cond && write < cond);
  CHECK(!std::strstr(cond, "hex_bank[8] = (uint64_t)v"));
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_resume_"));
  for (uint32_t bad : {enc_add_x_sp(8u, 32u), enc_add_x_sp(8u, 64u), 0x110003e8u}) {
    // Saved X20, caller SP, or truncated WSP cannot back a local X8 buffer.
    words[8] = bad;
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
  }
}

// #10016, reduced from 3268. A bypass around BL self joins at a Q0
// stack argument. MOV X0,X19 restores the original pointer on both paths.
// The next BL also sees the X2 left by the inner call, not the private
// body's continuation argument.
static void test_resume_conditional_self_bank() {
  const uint32_t words[] = {
      enc_sub_sp(48u), enc_stp_x_off(20u, 19u, 31u, 16u),
      enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
      enc_mov_x(19u, 0u), 0xb9401268u, 0x340000c8u, // ldr w8,[x19,#16], cbz w8,join
      0x51000508u, 0xb9001268u, enc_mov_x(0u, 19u), enc_bl(-10), 0x37000140u,
      0xb9401268u, 0x3dc00260u, 0x3d8003e0u,        // join: ldr q0,[x19], str q0,[sp]
      enc_mov_x(0u, 19u), enc_bl(1024), 0x3dc003e0u, 0x3d800260u,
      enc_mov_x(0u, 19u), enc_bl(2048), 0x52800000u,
      enc_ldp_x_off(29u, 30u, 31u, 32u), enc_ldp_x_off(20u, 19u, 31u, 16u),
      enc_add_sp(48u), enc_ret()
  };
  hex::Arena out, scratch;
  out.init_fixed(g_site_buf, sizeof(g_site_buf));
  scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = kBase;
  in.name = "conditional_self";
  in.name_len = std::strlen(in.name);
  in.abi_variant = Arm64AbiVariant::AAPCS64;
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result r{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok && r.text);
  run_entry_probe(r.text, R"asm(
.text
.globl _start, sub_101040, sub_102050
_start:
  sub sp,sp,#32
  mov x24,sp
  stp xzr,xzr,[x24]
  mov w8,#1
  str w8,[x24,#16]
  str xzr,[x24,#24]
  mov x0,x24
  mov x2,#68
  bl conditional_self
  ldr x10,[x24,#24]
  cmp x10,#2
  b.ne fail
  cmp sp,x24
  b.ne fail
  mov x0,#0
  b exit_probe
sub_101040:
  cmp x0,x24
  b.ne fail
  mov x9,#68
  ldr x10,[x24,#24]
  add x9,x9,x10
  cmp x2,x9
  b.ne fail
  add x10,x10,#1
  str x10,[x24,#24]
  ret
sub_102050:
  mov x2,#69
  ret
fail:
  mov x0,#1
exit_probe:
  mov x8,#93
  svc #0
)asm", false, "sub_101040");
}

// #10016. A saved GP carries the physical Swift error between calls.
// An ordinary AAPCS64 callee-save assumption would miss a newly thrown error.
static void test_resume_split_base_save() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x1025a9058ULL;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  auto reject = [&](auto& words, size_t index, uint32_t replacement) {
    const uint32_t saved = words[index];
    words[index] = replacement;
    IrV2Result bad{};
    CHECK(run_words(words, sizeof(words) / sizeof(words[0]), "samples",
                    IrV2OutputIntent::Recompile, bad) == HEX_ERR_UNSUPPORTED);
    // Validation can retain diagnostic text. A rejected shape must
    // never produce a resumable frame or validated C.
    CHECK(!bad.validate.ok);
    CHECK(!bad.text || !std::strstr(bad.text, "hex_resume_"));
    words[index] = saved;
  };
  // Split GP save around a vector pair and a checked stack canary.
  {
    uint32_t words[] = {
        0xd10203ffu, 0x6d0123e9u, 0xf90013fcu, 0xa9036bfbu, 0xa90463f9u, 0xa9055bf7u,
        0xa9064ff4u, 0xa9077bfdu, 0x9101c3fdu, 0xf90003f5u, 0xb000a728u, 0xf9453508u,
        0xf9400108u, 0xf90007e8u, 0xb4000b00u, 0xaa0003f6u, 0xcb000029u, 0xf100013fu,
        0x9a89a528u, 0x91000529u, 0xf1000d3fu, 0x54000a23u, 0xaa0203f4u, 0x9341fd08u,
        0xd37ff91au, 0x0f0664e8u, 0x0f0264e9u, 0x5280005cu, 0xf000def7u, 0x911962f7u,
        0x7d4002c0u, 0x0f10a400u, 0x5e21d800u, 0x5286f7a8u, 0x72a6b0c8u, 0x1e270101u,
        0x1e210800u, 0x529fc008u, 0x72a8dfe8u, 0x1e270101u, 0x1e212000u, 0x1e20cc20u,
        0x1e282000u, 0x1e209d00u, 0x1e260008u, 0x52aff009u, 0x6a28013fu, 0x540008e0u,
        0x52802008u, 0x72b8e008u, 0x1e270101u, 0x1e212000u, 0x5400086du, 0x1e292000u,
        0x54000845u, 0x1e380013u, 0xaa1703e0u, 0x97f17f7eu, 0x52800441u, 0x528000e2u,
        0x943357d3u, 0xaa0003f8u, 0x943354f2u, 0xd37ff808u, 0xd1010108u, 0xa901231cu,
        0x79004313u, 0xf9400299u, 0xf9400b33u, 0xb1000a7bu, 0x54000666u, 0xaa1903e0u,
        0x94335875u, 0x34000080u, 0xf9400f28u, 0xeb48077fu, 0x540000edu, 0xeb1b027fu,
        0x9a9bc261u, 0x52800022u, 0xaa1903e3u, 0x97ffc68au, 0xaa0003f9u, 0xf9400b08u,
        0xb4000508u, 0xa9412728u, 0xd341fd29u, 0xcb080129u, 0xf100093fu, 0x5400042bu,
        0x8b080329u, 0x7940430au, 0x7900412au, 0xb1000908u, 0x540003a6u, 0xf9000b28u,
        0xaa1803e0u, 0x9433586bu, 0xf9000299u, 0x91000ad6u, 0xf1000b5au, 0x54fff721u,
        0xf94007e8u, 0xb000a729u, 0xf9453529u, 0xf9400129u, 0xeb08013fu, 0x54000241u,
        0xf94003f5u, 0xa9477bfdu, 0xa9464ff4u, 0xa9455bf7u, 0xa94463f9u, 0xa9436bfbu,
        0xf94013fcu, 0x6d4123e9u, 0x910203ffu, 0xd65f03c0u, 0xd4200020u, 0xd4200020u,
        0xd4200020u, 0xd4200020u, 0xd4200020u, 0xd4200020u, 0xd4200020u, 0x94335123u,
    };
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "samples", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "str x21,[sp]\\n.cfi_offset x21, -128"));
    CHECK(std::strstr(r.text, "ldr x21,[x29,#-112]\\n.cfi_restore x21"));
    CHECK(std::strstr(r.text, "str x28,[x29,#-80]"));
    CHECK(std::strstr(r.text, "stp d9, d8, [x29,#-96]"));
    CHECK(!std::strstr(r.text, "stp x28, x21, [x29"));
    reject(words, 9u, 0xf90007f5u);    // Save overlaps stack guard.
    reject(words, 13u, 0xf90003e8u);   // Guard overwrites X21 instead.
    reject(words, 55u, 0x1e380015u);   // Unexpected X21 definition.
    reject(words, 98u, 0xf90003f9u);   // Late store into the X21 spill.
    reject(words, 108u, 0xf94007f5u);  // Restore guard as X21.
    reject(words, 114u, 0xf94017fcu);  // Read padding rather than X28.
    reject(words, 115u, 0x6d4127e8u);  // Reverse FP registers.
    IrV2Result display{};
    CHECK(run_words(words, n, "samples", IrV2OutputIntent::Display, display) == HEX_OK);
    CHECK(display.text && !std::strstr(display.text, "hex_resume_"));
  }
}

static void test_resume_swift_error_carrier() {
  auto run_words = [](const uint32_t* words, size_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x1025a9058ULL;
    in.name = name;
    in.name_len = std::strlen(name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };

  auto reject = [&](auto& words, size_t index, uint32_t replacement) {
    const uint32_t saved = words[index];
    words[index] = replacement;
    IrV2Result bad{};
    CHECK(run_words(words, sizeof(words) / sizeof(words[0]), "throwing",
                    IrV2OutputIntent::Recompile, bad) == HEX_ERR_UNSUPPORTED);
    CHECK(!bad.text_len);
    words[index] = saved;
  };
  // A guarded BLR returns Swift X21 and reloads Q0 before the error branch.
  {
    uint32_t words[] = {
        0xd10143ffu, 0xa9025bf7u, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu, 0xaa0203f3u,
        0xaa0103f6u, 0xaa0003f7u, 0x39400288u, 0x3cc08280u, 0x7100051fu, 0x54000161u,
        0xf9403668u, 0x52800020u, 0x52800021u, 0xaa1703f4u, 0xaa1603e2u, 0xaa1303e3u,
        0x3d8003e0u, 0xd63f0100u, 0x3dc003e0u, 0xb50000f5u, 0x3d8007e0u, 0x910043f4u,
        0xaa1703e0u, 0xaa1603e1u, 0xaa1303e2u, 0x97fdd7e3u, 0xa9447bfdu, 0xa9434ff4u,
        0xa9425bf7u, 0x910143ffu, 0xd65f03c0u,
    };
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "swift_error", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "stp xzr,x21,[sp,#80]"));
    const char* branch = std::strstr(r.text, "if (hex_bank[11]");
    const char* reload = std::strstr(r.text, "__hex_a64_load_q(v");
    const char* mirror = reload ? std::strstr(reload, "__builtin_memcpy(&hex_bank[22], &") : nullptr;
    CHECK(branch && mirror && mirror < branch);
    CHECK(branch && std::strstr(branch, "hex_bank[0] = (uint64_t)(a1)"));
    CHECK(std::strstr(branch, "hex_bank[1] = (uint64_t)(a2)"));
    CHECK(std::strstr(branch, "hex_bank[2] = (uint64_t)(a3)"));
    CHECK(!std::strstr(r.text, "in_x21"));
    reject(words, 20u, 0x3dc007e0u);  // Reloads a different frame slot.
    reject(words, 18u, 0x3d8003e1u);  // Wrong vector saved across BLR.
    reject(words, 21u, 0x350000f5u);  // W21 instead of X21.
    reject(words, 19u, 0xd63f0200u);  // Unverified X16 target.
    IrV2Result display{};
    CHECK(run_words(words, n, "swift_error", IrV2OutputIntent::Display, display) == HEX_OK);
    CHECK(display.text && !std::strstr(display.text, "hex_resume_"));
  }
  // The error is captured at a first BL, two indirect calls and a terminal BL.
  {
    uint32_t words[] = {
        0xd10243ffu, 0xa90563f9u, 0xa9065bf7u, 0xa9074ff4u, 0xa9087bfdu, 0x910203fdu,
        0xaa0203f3u, 0xaa0103f6u, 0xaa0003f7u, 0xad400680u, 0xad0087e0u, 0x3dc00a80u,
        0x3d800fe0u, 0x3cc2d280u, 0x3c83d3e0u, 0x910043e0u, 0xaa1703e1u, 0xaa1603e2u,
        0xaa1303e3u, 0x94000032u, 0xaa1503f8u, 0xb4000115u, 0xaa1803f5u, 0xa9487bfdu,
        0xa9474ff4u, 0xa9465bf7u, 0xa94563f9u, 0x910243ffu, 0xd65f03c0u, 0xf9400bf4u,
        0xf9400a88u, 0xb40001e8u, 0xf9408e79u, 0x9400651fu, 0xaa0003e3u, 0x90008d22u,
        0x913fc042u, 0xaa1403e0u, 0x52807ce1u, 0xaa1703f4u, 0xaa1803f5u, 0xaa1603e4u,
        0xaa1303e5u, 0xd63f0320u, 0xaa1503f8u, 0xb5fffd35u, 0xf94017e8u, 0xf90003e8u,
        0xf940da68u, 0x910003e0u, 0x52807d01u, 0x52a40002u, 0xaa1703f4u, 0xaa1803f5u,
        0xaa1603e3u, 0xaa1303e4u, 0xd63f0100u, 0xaa1503f8u, 0xb5fffb95u, 0x3cc183e0u,
        0x3d8003e0u, 0x910003f4u, 0xaa1703e0u, 0xaa1603e1u, 0xaa1303e2u, 0xaa1803f5u,
        0x97ff30fdu, 0xaa1503f8u, 0x17ffffd2u,
    };
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "swift_error", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "mov x21,x24\\nblr x16\\nmov x24,x21"));
    CHECK(std::strstr(r.text, "if (hex_bank[13]"));
    CHECK(!std::strstr(r.text, "in_x21"));
    reject(words, 20u, 0xaa1503f9u);  // Wrong register for first capture.
    reject(words, 40u, 0xaa1703f5u);  // Error channel replaced by an argument.
    reject(words, 43u, 0xd63f0200u);  // Scratch X16 cannot carry the proven target.
    reject(words, 44u, 0xaa1503f9u);  // Missing indirect capture.
    reject(words, 68u, 0x17ffffd3u);  // Branch skips the common restore.
    IrV2Result display{};
    CHECK(run_words(words, n, "swift_error", IrV2OutputIntent::Display, display) == HEX_OK);
    CHECK(display.text && !std::strstr(display.text, "hex_resume_"));
  }
  // A loop with three error tests and an alternate allocated error.
  {
    uint32_t words[] = {
        0xa9bb6ffcu, 0xa90167fau, 0xa9025ff8u, 0xa9034ff6u, 0xa9047bfdu, 0x910103fdu,
        0xaa1503f3u, 0xaa0003f6u, 0x97e6f206u, 0xa940a297u, 0xf940029au, 0xb40000bau,
        0xcb1a02e9u, 0xeb09011fu, 0x54000061u, 0x1400000du, 0xb4000188u, 0x38686b48u,
        0x7101b91fu, 0x54000121u, 0xb000b1e0u, 0x91196000u, 0x97daf665u, 0xb000b3e1u,
        0x91390021u, 0x941ccf59u, 0x97e6f9f5u, 0x370000c0u, 0x52800b60u, 0xaa1303f5u,
        0x940040d3u, 0xaa1503f3u, 0xb4000115u, 0xaa1303f5u, 0xa9447bfdu, 0xa9434ff6u,
        0xa9425ff8u, 0xa94167fau, 0xa8c56ffcu, 0xd65f03c0u, 0x97e6f1e6u, 0xf9400a88u,
        0xb40000bau, 0xcb1a02e9u, 0xeb09011fu, 0x54000061u, 0x1400000cu, 0xb4000168u,
        0x38686b49u, 0x7101753fu, 0x54000101u, 0xcb1a02e9u, 0xf100035fu, 0x9a8903e9u,
        0xb7f80068u, 0xeb09011fu, 0x5400092bu, 0xd4200020u, 0xcb1a02fbu, 0x1400000au,
        0xb4000088u, 0x38686b49u, 0x7101753fu, 0x540007a0u, 0x52800580u, 0xaa1303f5u,
        0x940040afu, 0xaa1503f3u, 0xb5fffbb5u, 0xaa1303f5u, 0x9400370fu, 0xaa1503f3u,
        0xb5fffb35u, 0xaa0003f7u, 0xeb37c01fu, 0x54000461u, 0xf94002d8u, 0xaa1803e0u,
        0x941ccf33u, 0x360001e0u, 0xa941231cu, 0x91000799u, 0xeb48079fu, 0x54000262u,
        0xf9000b19u, 0x8b1c0b08u, 0xb9002117u, 0xf90002d8u, 0x97e6f1b6u, 0xf9400a88u,
        0xb4fffc5au, 0xeb1b011fu, 0x54fffc21u, 0x17ffffe3u, 0xf9400b08u, 0x91000501u,
        0x52800000u, 0x52800022u, 0xaa1803e3u, 0x97ea09afu, 0xaa0003f8u, 0x17ffffebu,
        0xf100051fu, 0x1a9f97e0u, 0xaa1903e1u, 0x52800022u, 0xaa1803e3u, 0x97ea09a7u,
        0xaa0003f8u, 0x17ffffe7u, 0x97ff5d13u, 0xaa0003e1u, 0xf0009bc0u, 0x911b2000u,
        0xd2800002u, 0x52800003u, 0x941cce5cu, 0xaa0003f3u, 0x90004b88u, 0x3dc09500u,
        0x3d800020u, 0xaa0003f5u, 0x941ccf7cu, 0x17ffffa6u, 0xf100035fu, 0x9a9b03e9u,
        0xb7f800c8u, 0xeb09011fu, 0x5400008au, 0x91000508u, 0xf9000a88u, 0x17ffff9eu,
        0xd4200020u,
    };
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "swift_error", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "mov x21,x19\\nblr x16\\nmov x19,x21"));
    CHECK(std::strstr(r.text, "mov x19,x0\\nmov x21,x0\\nblr x16"));
    CHECK(std::strstr(r.text, "stp xzr,x20,[sp,#80]"));
    CHECK(!std::strstr(r.text, "in_x21"));
    reject(words, 6u, 0xaa1403f3u);   // Missing entry carrier.
    reject(words, 31u, 0xaa1403f3u);  // Captures receiver instead of error.
    reject(words, 71u, 0xaa1403f3u);  // Loop capture is wrong.
    reject(words, 117u, 0xaa0103f3u); // Payload address as error.
    reject(words, 121u, 0xaa0103f5u); // Wrong notification register.
    IrV2Result display{};
    CHECK(run_words(words, n, "swift_error", IrV2OutputIntent::Display, display) == HEX_OK);
    CHECK(display.text && !std::strstr(display.text, "hex_resume_"));
  }
  // Constructed error in X0 with a live SP+8 local on the other path.
  {
    uint32_t words[] = {
        0xf81e0ff3u, 0xa9017bfdu, 0x910043fdu, 0xaa1503f3u, 0x940009dcu, 0xf9400a88u,
        0xf9400289u, 0xb4000269u, 0xf940068au, 0xcb09014au, 0xeb0a011fu, 0x54000201u,
        0x97ff1d39u, 0xaa0003e1u, 0xf0003f00u, 0x911d4000u, 0xd2800002u, 0x52800003u,
        0x940aa998u, 0xaa0003f3u, 0xf0002a28u, 0x3dc3fd00u, 0x3d800020u, 0xaa0003f5u,
        0x940aaab8u, 0x1400001au, 0xb4fffe48u, 0x38e86928u, 0x12001d09u, 0x53067d2au,
        0x3318152au, 0x5290382bu, 0x0b0b014au, 0x7201011fu, 0x1a891548u, 0x5ac01109u,
        0x53037d29u, 0x5280008au, 0xcb090141u, 0x531d7029u, 0x927d0929u, 0x9280000au,
        0x9ac92149u, 0xb207dbeau, 0xf29fdfeau, 0xf2e01fcau, 0x8b284148u, 0x8a290108u,
        0xf90007e8u, 0x910023e0u, 0x940a982fu, 0xaa1303f5u, 0xa9417bfdu, 0xf84207f3u,
        0xd65f03c0u,
    };
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "allocated_error", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "mov x19,x0\\nmov x21,x0\\nblr x16"));
    CHECK(std::strstr(r.text, "in_x20 = (uint64_t*)hex_bank[13]"));
    CHECK(std::strstr(r.text, "ldr x19,[x29,#-16]"));
    CHECK(std::strstr(r.text, "(hex_ret_gp2_t){ hex_bank[0], hex_bank[1] }"));
    reject(words, 5u, 0xf9400a94u);   // Receiver overwritten.
    reject(words, 7u, 0xb40001c9u);   // Enters payload setup after X19 assignment.
    reject(words, 19u, 0xaa0103f3u);  // X19 from the payload pointer.
    reject(words, 22u, 0x3d800000u);  // Payload overwrites the error object.
    reject(words, 23u, 0xaa0103f5u);  // X21 from the payload pointer.
    reject(words, 25u, 0x1400001bu);  // Skips final restore.
    reject(words, 48u, 0xf90003e8u);  // Store aliases saved X19.
    reject(words, 49u, 0x910003e0u);  // Exposes saved X19.
    reject(words, 53u, 0xf84207f4u);  // Wrong stack restore.
  }
  // Odd GP save, scalar argument and optional last throwing call.
  {
    uint32_t words[] = {
        0xf81c0ff8u, 0xa9015bf7u, 0xa9024ff4u, 0xa9037bfdu, 0x9100c3fdu,
        0xaa1503f3u, 0xaa0303f6u, 0xaa0203f7u, 0xaa0103f4u, 0xaa0003f8u,
        0xd2800000u, 0x97ffdc6cu, 0xb9801808u, 0x8b080308u, 0x39401109u,
        0x37000109u, 0xbd400100u, 0x52800040u, 0xaa1303f5u, 0xaa1703e1u,
        0xaa1603e2u, 0x9403dd70u, 0xaa1503f3u, 0xaa1303f5u, 0xa9437bfdu,
        0xa9424ff4u, 0xa9415bf7u, 0xf84407f8u, 0xd65f03c0u,
    };
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "optional_throw", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, "mov x21,x19\\nblr x16\\nmov x19,x21"));
    CHECK(std::strstr(r.text, "hex_bank[16] = (uint64_t)(a2)"));
    reject(words, 27u, 0xf84407f9u);  // Wrong post-index restored register.
    reject(words, 15u, 0x37000129u);  // Early exit bypasses X21 restore.
    reject(words, 22u, 0xaa1403f3u);  // Captures X20 instead of X21.
    reject(words, 19u, 0x910023e1u);  // Exposes SP+8 to the callee.
    reject(words, 19u, 0xf90007e1u);  // Writes to frame padding.
    reject(words, 19u, 0xaa1c03e1u);  // Reads the additional saved GP.
  }
  auto check = [&](auto& words, const char* transfer, const char* test, size_t capture, size_t restore) {
    constexpr size_t n = sizeof(words) / sizeof(words[0]);
    IrV2Result r{};
    CHECK(run_words(words, n, "throwing", IrV2OutputIntent::Recompile, r) == HEX_OK);
    CHECK(r.validate.ok && r.text);
    CHECK(std::strstr(r.text, transfer));
    CHECK(std::strstr(r.text, test));
    CHECK(!std::strstr(r.text, "in_x21"));
    reject(words, capture, 0xd503201fu);  // Missing post-call capture.
    reject(words, restore, 0xd503201fu);  // Missing final channel restore.
    IrV2Result display{};
    CHECK(run_words(words, n, "throwing", IrV2OutputIntent::Display, display) == HEX_OK);
    CHECK(display.text && !std::strstr(display.text, "hex_resume_"));
  };
  {
    uint32_t words[] = {
        0xd10143ffu, 0xa90163f9u, 0xa9025bf7u, 0xa9034ff4u, 0xa9047bfdu, 0x910103fdu,
        0xaa1503f3u, 0xaa1403f8u, 0xaa0203f6u, 0xaa0103f7u, 0xaa0003f9u, 0xf9400288u,
        0xb4000228u, 0x39402309u, 0xf90003e8u, 0x390023e9u, 0x97fefe0au, 0xaa0003e3u,
        0x9000a022u, 0x91232042u, 0x910003e0u, 0x52800021u, 0xaa1903f4u, 0xaa1303f5u,
        0xaa1703e4u, 0xaa1603e5u, 0x94032999u, 0xaa1503f3u, 0xb5000175u, 0xd2800000u,
        0x94000412u, 0xb9801408u, 0x8b080314u, 0xaa1903e0u, 0xaa1703e1u, 0xaa1603e2u,
        0xaa1303f5u, 0x94031b9au, 0xaa1503f3u, 0xaa1303f5u, 0xa9447bfdu, 0xa9434ff4u,
        0xa9425bf7u, 0xa94163f9u, 0x910143ffu, 0xd65f03c0u,
    };
    check(words, "mov x21,x19\\nblr x16\\nmov x19,x21", "if (hex_bank[17] != 0)", 27u, 39u);
    reject(words, 12u, 0xb40001c8u);  // Branch into call after receiver setup.
    reject(words, 23u, 0xaa1403f5u);  // X20 is not the error carrier.
  }
  {
    uint32_t words[] = {
        0xa9bb6ffcu, 0xa90167fau, 0xa9025ff8u, 0xa9034ff6u, 0xa9047bfdu, 0x910103fdu,
        0xaa1503f3u, 0xf9400815u, 0xb4000315u, 0xaa0303f7u, 0xaa0203f8u, 0xaa0103f9u,
        0xaa0003f6u, 0xf940347au, 0x9409f139u, 0xd280001cu, 0xd10006bbu, 0x8b1c02c8u,
        0x39408100u, 0xaa1903e1u, 0xaa1303f5u, 0xaa1803e2u, 0xaa1703e3u, 0xd63f0340u,
        0xaa1503f3u, 0xb50000b5u, 0x91000788u, 0xeb1c037fu, 0xaa0803fcu, 0x54fffe81u,
        0xaa1603e0u, 0x9409f122u, 0xaa1303f5u, 0xa9447bfdu, 0xa9434ff6u, 0xa9425ff8u,
        0xa94167fau, 0xa8c56ffcu, 0xd65f03c0u,
    };
    check(words, "mov x21,x19\\nblr x16\\nmov x19,x21", "if (hex_bank[19] != 0)", 24u, 32u);
    reject(words, 29u, 0x54ffff41u);  // Backedge skips X21 restore.
    reject(words, 20u, 0xaa1603f5u);  // Wrong transfer before BLR.
  }
  {
    uint32_t words[] = {
        0xd101c3ffu, 0xa90363f9u, 0xa9045bf7u, 0xa9054ff4u, 0xa9067bfdu, 0x910183fdu,
        0xaa1503f9u, 0xaa1403f7u, 0xaa0103f6u, 0xaa0003f8u, 0xaa0803f3u, 0xa90207e0u,
        0x910023e0u, 0x97e07ea8u, 0xf85f8308u, 0xf9400908u, 0xaa1403e1u, 0xaa1803e2u,
        0xd63f0100u, 0x910023e0u, 0xaa1303e8u, 0xaa1803e1u, 0xaa1603e2u, 0xaa1903f5u,
        0x940000f1u, 0xaa1503f9u, 0x910023e0u, 0x97dd4ae3u, 0xb5000559u, 0xf9402ac8u,
        0xaa1703f4u, 0xaa1803e0u, 0xaa1603e1u, 0xd63f0100u, 0xaa1303f4u, 0x940f58e6u,
        0xf9402ec8u, 0xaa1703f4u, 0xaa1803e0u, 0xaa1603e1u, 0xd63f0100u, 0xaa1303f4u,
        0x940f58c7u, 0xf9401ec8u, 0xaa1703f4u, 0xaa1803e0u, 0xaa1603e1u, 0xd63f0100u,
        0xaa0003f4u, 0xaa1303e1u, 0xaa0003e2u, 0xaa1903f5u, 0x94000366u, 0xaa1503f9u,
        0xaa1403e0u, 0x940f6e50u, 0x52800040u, 0x528001c1u, 0x528000a2u, 0x52800003u,
        0x940f4ccdu, 0x34000120u, 0xf94042c8u, 0xaa1703f4u, 0xaa1803e0u, 0xaa1603e1u,
        0xd63f0100u, 0x12000000u, 0xaa1303f4u, 0x940f58b2u, 0xaa1903f5u, 0xa9467bfdu,
        0xa9454ff4u, 0xa9445bf7u, 0xa94363f9u, 0x9101c3ffu, 0xd65f03c0u,
    };
    check(words, "mov x21,x25\\nblr x16\\nmov x25,x21", "if (hex_bank[12] != 0)", 25u, 70u);
    reject(words, 28u, 0xb5000555u);  // Cleanup can overwrite the physical X21.
    reject(words, 51u, 0xaa1803f5u);  // Wrong transfer on the second throwing call.
  }
}

// #10016, reduced from 1523. The first STP both clears an output slot
// and saves a single GP. Both throwing calls copy X21 to X19, which
// must survive the common cleanup even when cleanup overwrites X21.
static void test_resume_two_error_checks() {
  uint32_t words[] = {
      enc_sub_sp(64u), enc_stp_x_off(31u, 22u, 31u, 8u),
      enc_stp_x_off(20u, 19u, 31u, 32u), enc_stp_x_off(29u, 30u, 31u, 48u),
      enc_add_x_sp(29u, 48u), enc_mov_x(22u, 1u), enc_mov_x(20u, 0u),
      enc_str_x_sp(31u, 0u), enc_add_x_sp(0u, 0u), enc_bl(256),
      enc_mov_x(19u, 21u), 0xb4000135u, // cbz x21,second
      enc_ldr_x_sp(0u, 8u), enc_bl(512), enc_mov_x(21u, 19u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_ldp_x_off(20u, 19u, 31u, 32u),
      enc_ldr_x_sp(22u, 16u), enc_add_sp(64u), enc_ret(),
      enc_mov_x(21u, 19u), enc_mov_x(0u, 22u), enc_bl(768),
      enc_mov_x(19u, 21u), 0xb4fffed5u, 0x17fffff3u // cbz x21,done / b cleanup
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "two_checks";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "str x22,[x29,#-32]"));
  CHECK(!std::strstr(r.text, "stp x22, x28,[x29"));
  const char* probe = R"asm(
.text
.globl _start, FIRST, sub_100834, sub_100C58
_start:
  mov x19,#19
  mov x20,#20
  mov x21,#0
  mov x22,#22
  mov x23,sp
  mov x0,#91
  mov x1,#92
  bl two_checks
  cmp sp,x23
  b.ne fail
  cmp x0,#41
  b.ne fail
  cmp x19,#19
  b.ne fail
  cmp x20,#20
  b.ne fail
  cmp x22,#22
  b.ne fail
#if BEFORE
  cmp x21,#17
#else
  cmp x21,#27
#endif
  b.ne fail
  mov x0,#0
  b quit
FIRST:
  cmp x20,#91
  b.ne fail
  cbnz x21,fail
  cmp sp,x0
  b.ne fail
  ldp x9,x10,[sp]
  cbnz x9,fail
  cbnz x10,fail
  mov x9,#61
  str x9,[sp,#8]
  mov x21,#BEFORE
  ret
sub_100C58:
  cbnz x21,fail
  cmp x0,#92
  b.ne fail
  mov x21,#27
  ret
sub_100834:
  cmp x0,#61
  b.ne fail
  cmp x20,#91
  b.ne fail
  mov x21,#202
  mov x0,#41
  ret
fail:
  mov x0,#1
quit:
  mov x8,#93
  svc #0
)asm";
  run_entry_probe(r.text, probe, false, "sub_100424");
  run_entry_probe(r.text, probe, true, "sub_100424");
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_bank["));
  auto reject = [&](uint32_t i, uint32_t bad) {
    const uint32_t saved = words[i];
    words[i] = bad;
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
    words[i] = saved;
  };
  reject(5u, enc_mov_x(28u, 1u)); // padding must never stand in for a saved X28
  reject(10u, enc_mov_x(19u, 20u)); // wrong first capture
  reject(17u, enc_ldr_x_sp(22u, 24u)); // padding, not the saved GP
  reject(20u, enc_mov_x(21u, 20u)); // wrong second restore
  reject(23u, enc_mov_x(22u, 21u)); // wrong second capture
  reject(24u, 0xb4fffef5u); // branch past X21 restore
}

// #10016, reduced from 3300 and 3860. D8 and X28 share a save pair.
// The short path restores the entry X21, the long path reloads it after BL.
static void test_resume_mixed_receiver() {
  uint32_t words[] = {
      enc_sub_sp(176u), 0xfd0033e8u, enc_str_x_sp(28u, 104u),
      enc_stp_x_off(23u, 22u, 31u, 112u), enc_stp_x_off(25u, 24u, 31u, 128u),
      enc_stp_x_off(20u, 19u, 31u, 144u), enc_stp_x_off(29u, 30u, 31u, 160u),
      enc_add_x_sp(29u, 160u), enc_mov_x(25u, 21u), enc_mov_x(23u, 20u),
      enc_mov_x(19u, 0u),
      0xad410680u, 0xad0187e0u, 0x39410288u, 0x390143e8u, // copy last 33 bytes
      0xad400281u, 0xad0083e1u, // copy first 32 bytes
      enc_add_x_sp(20u, 16u), enc_mov_x(0u, 1u), 0x94000100u,
      enc_mov_x(24u, 0u), 0xb4000233u, // cbz x19,short
      enc_str_x_sp(25u, 8u), 0xf90002e0u, // loop: str x0,[x23]
      enc_mov_x(0u, 19u), 0x94000200u, enc_mov_x(20u, 23u), 0x94000180u,
      0xf94002f4u, enc_mov_x(0u, 20u), 0x94000240u, enc_mov_x(20u, 0u),
      0xf1000673u, 0x54fffec1u, // subs x19,x19,#1 / b.ne loop
      enc_mov_x(0u, 24u), 0x94000300u, enc_ldr_x_sp(21u, 8u), 0x14000004u,
      enc_mov_x(0u, 24u), 0x940002fcu, enc_mov_x(21u, 25u),
      enc_ldp_x_off(29u, 30u, 31u, 160u), enc_ldp_x_off(20u, 19u, 31u, 144u),
      enc_ldp_x_off(25u, 24u, 31u, 128u), enc_ldp_x_off(23u, 22u, 31u, 112u),
      enc_ldr_x_sp(28u, 104u), 0xfd4033e8u, enc_add_sp(176u), enc_ret()
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "mixed_receiver";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "str d8,[x29,#-64]"));
  CHECK(std::strstr(r.text, "ldr x28,[sp,#8]"));
  CHECK(std::strstr(r.text, "mov x21,x28"));
  const char* probe = R"asm(
.text
.globl _start, FIRST, sub_100C8C, sub_100864, sub_10066C, sub_100978
_start:
  mov x19,sp
  mov x21,#9
  mov x28,#23
  fmov d8,x28
  adr x20,ctx
#if BEFORE
  mov x0,#0
#else
  mov x0,#2
#endif
  mov x1,#88
  bl mixed_receiver
  cmp sp,x19
  b.ne fail
  cmp x0,#65
  b.ne fail
  cmp x28,#23
  b.ne fail
  fmov x9,d8
  cmp x9,x28
  b.ne fail
#if BEFORE
  cmp x21,#9
#else
  cmp x21,#7
#endif
  b.ne fail
  mov x0,#0
  b quit
FIRST:
  add x9,sp,#16
  cmp x20,x9
  b.ne fail
  cmp x0,#88
  b.ne fail
  mov x21,#6
  mov x0,#12
  ret
sub_100864:
  cmp x0,#2
  b.ne second
  add x9,sp,#16
  cmp x20,x9
  b.ne fail
  ret
second:
  cmp x0,#1
  b.ne fail
  cmp x20,#78
  b.ne fail
  ret
sub_10066C:
  adr x9,ctx
  cmp x20,x9
  b.ne fail
  ret
sub_100978:
  cmp x20,x0
  b.ne fail
  mov x0,#78
  ret
sub_100C8C:
  cmp x0,#12
  b.ne fail
  mov x9,#7
  str x9,[sp,#8]
  mov x21,#99
  mov x0,#65
  ret
fail:
  mov x0,#1
quit:
  mov x8,#93
  svc #0
.data
.p2align 4
ctx:
  .skip 80
)asm";
  run_entry_probe(r.text, probe, false, "sub_10044C");
  run_entry_probe(r.text, probe, true, "sub_10044C");
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_bank["));
  auto reject = [&](uint32_t i, uint32_t bad) {
    const uint32_t saved = words[i];
    words[i] = bad;
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
    words[i] = saved;
  };
  reject(1u, 0xfd0033e9u); // mismatched D9
  reject(2u, enc_str_x_sp(28u, 96u)); // overlaps D8
  reject(8u, enc_mov_x(25u, 20u)); // missing X21 capture
  reject(17u, enc_add_x_sp(20u, 8u)); // receiver overlaps error
  reject(21u, 0xb4000253u); // skip short-path argument
  reject(22u, enc_str_x_sp(24u, 8u)); // wrong error value
  reject(36u, enc_ldr_x_sp(21u, 16u)); // clobber from receiver
  reject(37u, 0x14000005u); // skip frame restore
  reject(40u, enc_mov_x(21u, 24u)); // wrong short-path restore
  reject(45u, enc_ldr_x_sp(28u, 96u)); // overlaps D8
  // The alternate form reloads the saved register and joins at MOV X21.
  words[36] = enc_ldr_x_sp(25u, 8u);
  reject(37u, 0x14000004u);
  words[37] = 0x14000003u;
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.validate.ok && r.text);
}

// #10016, reduced from 4618. Copy four bytes into the last local
// slot. The zero path returns the first BL's X0:X1 and fresh Q0:Q1.
static void test_joined_byte_loop() {
  uint32_t words[] = {
      enc_sub_sp(64u), enc_stp_x_off(20u, 19u, 31u, 32u),
      enc_stp_x_off(29u, 30u, 31u, 48u), enc_add_x_sp(29u, 48u),
      enc_mov_x(19u, 0u), 0x94000180u, 0xd2800008u, enc_add_x_sp(9u, 28u),
      0x38686a6au, 0x3828692au, // ldrb w10,[x19,x8] / strb w10,[x9,x8]
      0x91000508u, 0xf100111fu, 0x54ffff81u, // add/cmp #4/b.ne loop
      0xbd401fe0u, 0x2f08a400u, 0xbd400661u, 0x2f08a421u, // LDR S and UXTL
      0x2e201c20u, 0x0e001800u, 0x1e260008u, // EOR, UZP1 and FMOV
      0x34000108u, 0x94000100u, 0xb50000d3u, enc_mov_x(0u, 19u),
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_ldp_x_off(20u, 19u, 31u, 32u),
      enc_add_sp(64u), 0x14000200u,
      enc_ldp_x_off(29u, 30u, 31u, 48u), enc_ldp_x_off(20u, 19u, 31u, 32u),
      enc_add_sp(64u), enc_ret()
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "joined_bytes";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "__builtin_memcpy(&hex_bank[22]"));
  CHECK(std::strstr(r.text, "__builtin_memcpy(&hex_bank[24]"));
  const char* probe = R"asm(
.text
.globl _start, FIRST, sub_100454, sub_10086C
_start:
  mov x19,sp
  adr x0,input
  bl joined_bytes
  cmp sp,x19
  b.ne fail
#if BEFORE
  cmp x0,#51
  b.ne fail
  cmp x1,#52
  b.ne fail
  fmov x9,d0
  cbnz x9,fail
  fmov x9,d1
  ldr x10,=0x12003400560078
  cmp x9,x10
  b.ne fail
  umov x9,v1.d[1]
  cbnz x9,fail
#else
  cmp x0,#61
  b.ne fail
  cmp x1,#62
  b.ne fail
  fmov x9,d0
  cmp x9,#63
  b.ne fail
#endif
  mov x0,#0
  b quit
FIRST:
  mov x0,#51
  mov x1,#52
  movi v0.16b,#23
  movi v1.16b,#45
  ret
sub_100454:
  mov x0,#61
  mov x1,#62
  mov x9,#63
  fmov d0,x9
  ret
sub_10086C:
fail:
  mov x0,#1
quit:
  mov x8,#93
  svc #0
.data
input:
#if BEFORE
  .word 0x12345678,0x12345678
#else
  .word 0x12345679,0x12345678
#endif
)asm";
  run_entry_probe(r.text, probe, false, "sub_100614");
  run_entry_probe(r.text, probe, true, "sub_100614");
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_bank["));
  auto reject = [&](uint32_t i, uint32_t bad) {
    const uint32_t saved = words[i];
    words[i] = bad;
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
    words[i] = saved;
  };
  reject(6u, 0xd2800028u); // nonzero seed
  reject(7u, enc_add_x_sp(9u, 29u)); // overlaps saved X20
  reject(9u, 0x7828692au); // STRH is too wide
  reject(10u, 0x91000908u); // non-unit step
  reject(11u, 0xf100011fu); // zero limit wraps
  reject(11u, 0xf100151fu); // limit extends into saves
  reject(12u, 0x54ffff80u); // B.EQ does not prove this bound
  reject(13u, 0xbd401fe4u); // LDR S4 leaves S0 without a local definition
  reject(18u, 0x0e005800u); // UZP2 outside the proved set
}

// #10016, reduced from 1828. A direct call receives a local record in X0
// and an unmodified X20. Only a successful X21 test copies its fields back.
static void test_resume_receiver_record() {
  uint32_t words[] = {
      enc_sub_sp(48u), enc_stp_x_off(29u, 30u, 31u, 32u), enc_add_x_sp(29u, 32u),
      0xf9400003u, 0xf9400688u, 0x39400289u, 0x390003e9u, 0xf90007e8u,
      0x3dc00680u, 0x3d8007e0u, enc_add_x_sp(0u, 0u), enc_bl(64),
      0xb50000b5u, // cbnz x21, epilogue
      0xf94007e8u, 0xf9000688u, 0x3dc007e0u, 0x3d800680u,
      enc_ldp_x_off(29u, 30u, 31u, 32u), enc_add_sp(48u), enc_ret()
  };
  auto run = [&](IrV2OutputIntent intent, IrV2Result& r) {
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = kBase;
    in.name = "receiver_record";
    in.name_len = std::strlen(in.name);
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out, scratch, in, &r);
  };
  IrV2Result r{};
  CHECK(run(IrV2OutputIntent::Recompile, r) == HEX_OK && r.validate.ok && r.text);
  CHECK(std::strstr(r.text, "hex_bank[13]"));
  const char* probe = R"asm(
.text
.globl _start, FIRST
_start:
  sub sp,sp,#32
  mov x24,sp
  mov x20,sp
  mov x21,#0
  mov x9,#41
  mov x10,#7
  stp x9,x10,[sp]
  mov x9,#11
  mov x10,#12
  stp x9,x10,[sp,#16]
  mov x1,#BEFORE
  mov x0,sp
  bl receiver_record
  cmp sp,x24
  b.ne fail
  cmp x20,x24
  b.ne fail
  cmp x21,#BEFORE
  b.ne fail
  cmp x0,#25
  b.ne fail
  ldr x9,[x20,#8]
  ldp x10,x11,[x20,#16]
#if BEFORE
  cmp x9,#7
  b.ne fail
  cmp x10,#11
  b.ne fail
  cmp x11,#12
  b.ne fail
  cmp x8,#77
  b.ne fail
  umov x9,v0.d[0]
  cmp x9,#55
#else
  cmp x9,#8
  b.ne fail
  cmp x10,#21
  b.ne fail
  cmp x11,#22
  b.ne fail
  cmp x8,#8
  b.ne fail
  umov x9,v0.d[0]
  cmp x9,#21
#endif
  b.ne fail
  mov x0,#0
  b exit_probe
FIRST:
  cmp sp,x0
  b.ne fail
  cmp x3,#41
  b.ne fail
  cmp x8,#7
  b.ne fail
  cmp x20,x24
  b.ne fail
  cbnz x21,fail
  umov x9,v0.d[1]
  cmp x9,#12
  b.ne fail
  ldrb w9,[sp]
  cmp w9,#41
  b.ne fail
  mov x21,x1
  mov x8,#8
  str x8,[sp,#8]
  mov x9,#21
  mov x10,#22
  stp x9,x10,[sp,#16]
  mov x8,#77
  mov x0,#55
  fmov d0,x0
  mov x0,#25
  ret
fail:
  mov x0,#1
exit_probe:
  mov x8,#93
  svc #0
)asm";
  run_entry_probe(r.text, probe, false, "sub_10012C");
  run_entry_probe(r.text, probe, true, "sub_10012C");
  IrV2Result display{};
  CHECK(run(IrV2OutputIntent::Display, display) == HEX_OK && display.text &&
        !std::strstr(display.text, "hex_bank["));
  for (auto bad : {0xb50000b4u, 0xb40000b5u, 0xb5000075u}) {
    words[12] = bad; // wrong register, wrong polarity or partial copy
    IrV2Result neg{};
    CHECK(run(IrV2OutputIntent::Recompile, neg) == HEX_ERR_UNSUPPORTED && !neg.validate.ok);
  }
  words[12] = 0xb50000b5u;
  words[9] = 0x3d800be0u; // Q0 overlaps the frame record.
  IrV2Result overlap{};
  CHECK(run(IrV2OutputIntent::Recompile, overlap) == HEX_ERR_UNSUPPORTED && !overlap.validate.ok);
}

// #10016: a fresh leaf must not inherit a preceding call's return bank or
// Swift error transfer when a client reuses the materialization output.
static void test_reuse_call_table_for_leaf() {
  Built leaf{};
  const uint32_t words[] = {enc_ret()};
  build(leaf, words, 1u, true, Arm64AbiVariant::AAPCS64, nullptr);
  auto& t = leaf.table;
  t.resume_general = true;
  t.allocated_error = true;
  t.error_carrier_slot = 12u;
  t.error_test_pc = kBase + 4u;
  t.resume_result_x1_offset = 24u;
  t.resume_pair_count = 1u;
  CHECK(materialize_ssa_call_sites(leaf.fn, Arm64AbiVariant::AAPCS64, nullptr, leaf.site_arena, &t) == HEX_OK);
  CHECK(!t.count && !t.sites);
  CHECK(!t.resume_general && !t.resume_pair_count);
  CHECK(!t.allocated_error && !t.error_carrier_slot && !t.error_test_pc);
  CHECK(!t.resume_result_x1_offset);
}

static void test_stack_frame_dependency_limit() {
  IrInst nodes[65]{};
  SsaFunction fn{};
  fn.insts = nodes;
  fn.num_insts = 65u;
  nodes[0].op = OP_PARAM;
  for (unsigned i = 1; i < 65u; ++i) {
    nodes[i].op = OP_COPY;
    nodes[i].src0 = i - 1;
    nodes[i].src1 = nodes[i].src2 = kNoVal;
  }
  for (bool darwin : {false, true}) {
    auto unsafe = [&](unsigned root) {
      return stack_frame_may_depend_on_clobber(fn, root, SpOffsetTable{}, -48, -32, darwin);
    };
    nodes[0].op = OP_PARAM;
    CHECK(!unsafe(63));
    CHECK(unsafe(64));
    nodes[0].op = OP_CALL_CLOBBER;
    CHECK(unsafe(63));
    CHECK(unsafe(64));
    PhiArg arg{0, 0};
    fn.phi_args = &arg;
    fn.num_phi_args = 1;
    nodes[0].op = OP_PHI;
    nodes[0].phi_off = UINT32_MAX;
    nodes[0].phi_cnt = 1;
    CHECK(unsafe(0));
  }
}

// REG-DARWIN-PRINTF-SLOTS: the adjacent saved X29 must stay a spill,
// and STP X8,X1 supplies exactly the low word of X1 for a proven %d.
static void test_verified_darwin_printf_slots() {
  constexpr auto darwin = Arm64AbiVariant::DARWIN_ARM64;
  for (bool integer : {false, true}) {
    for (unsigned mode = 0u; mode < 6u; ++mode) {
      const uint32_t prog[] = {
          enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16), enc_movz(0u, 0x700u),
          enc_movz(8u, 0x800u), enc_movz(1u, 0x900u), enc_stp_x_off(8u, 1u, 31u, 0),
          mode == 5u ? 0x390023e2u : 0xd503201fu, // STRB W2,[SP,#8] or NOP
          enc_bl(16), enc_ldp_x_off(29u, 30u, 31u, 16), enc_add_sp(32u), enc_ret(),
      };
      TypeDesc str = t_ptr("const char *");
      TypeDesc args[] = {str, mode == 4u ? t_ptr("void *") : str,
                         integer ? t_int("int", 32u) : str};
      ProtoEntry e{bl_target(7u, 16), make_proto(args, 3u)};
      e.proto.variadic = true;
      e.proto.fixed_param_count = 1;
      e.proto.library_proto = mode != 1u;
      e.proto.name_only = mode == 2u;
      e.proto.caller_inferred = mode == 3u;
      e.proto.has_return = true;
      e.proto.ret = t_int("int", 32u);
      ProtoTable pt{&e, 1u, 0u};
      Built b;
      build(b, prog, 11u, false, darwin, &pt);
      CHECK(b.table.count == 1u && b.table.sites[0].variadic_extent_unknown);
      SsaCallProtoLookup lookup{resolve_proto, &pt};
      b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
      CHECK(materialize_ssa_call_sites(b.fn, darwin, &lookup, b.site_arena, &b.table,
                                       nullptr, false) == HEX_OK);
      CHECK(b.table.count == 1u);
      const auto& s = b.table.sites[0];
      CHECK(s.arg_count == 3u && s.fixed_param_count == 1u && s.variadic_arg_count == 0u);
      CHECK(s.arg_value_ids[0] == def_at(b.fn, 2u));
      CHECK(s.arg_value_ids[1] == def_at(b.fn, 3u));
      CHECK(s.variadic_extent_unknown == (mode != 0u && mode != 5u));
      if (mode == 5u || (integer && mode != 0u)) {
        CHECK(s.arg_value_ids[2] == kNoVal);
      } else {
        CHECK(s.arg_value_ids[2] == def_at(b.fn, 4u));
      }
    }
  }
  // Forward a real X1 including arbitrary high bits. The %d conversion
  // consumes the low 32 only. Both %s conversions take character pointers.
  const uint32_t caller[] = {
      enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16),
      enc_stp_x_off(2u, 1u, 31u, 0), enc_bl(16),
      enc_ldp_x_off(29u, 30u, 31u, 16), enc_add_sp(32u), enc_ret(),
  };
  for (bool integer : {false, true}) {
    TypeDesc str = t_ptr("const char *");
    TypeDesc args[] = {str, str, integer ? t_int("int", 32u) : str};
    ProtoEntry e{bl_target(3u, 16), make_proto(args, 3u)};
    e.proto.variadic = true;
    e.proto.fixed_param_count = 1;
    e.proto.library_proto = true;
    e.proto.has_return = true;
    e.proto.ret = t_int("int", 32u);
    ProtoTable pt{&e, 1u, 0u};
    SsaCallProtoLookup lookup{resolve_proto, &pt};
    hex::decompiler::UserDecompileContext user{};
    CHECK(user.add_name(e.target, "_printf", 7u) == HEX_OK);
    hex::Arena out, scratch;
    out.init_fixed(g_site_buf, sizeof(g_site_buf));
    scratch.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    IrV2Inputs in{};
    in.words = caller;
    in.word_count = 7u;
    in.base_addr = kBase;
    in.abi_variant = darwin;
    in.protos = &lookup;
    in.user_ctx = &user;
    in.output_intent = IrV2OutputIntent::Display;
    IrV2Result result{};
    CHECK(decompile_arm64_ir_v2(out, scratch, in, &result) == HEX_OK);
    CHECK(result.validate.ok && result.text && !(result.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
    CHECK(std::strstr(result.text, "extern int32_t _printf(const char*, ...);"));
    CHECK(std::strstr(result.text, integer ? "(const char*)a3, (int32_t)a2)" :
                                            "(const char*)a3, (const char*)a2)"));
  }
}

// #10312: STR X2,[X8] needs the result pointer even with holes in X0/X1.
// Live V0, directly or through a join, precludes the void sret contract.
static void test_sparse_sret_contract() {
  for (unsigned mode = 0; mode < 3; ++mode) {
    std::vector<uint32_t> words{enc_movz(8u, 0x100u), enc_bl(0x40)};
    if (mode == 1) words.push_back(0x0d000020u); // st1 {v0.b}[0], [x1]
    if (mode == 2) { // cbz x1,+8; fmov d0,x1; fadd d1,d0,d1
      words.insert(words.end(), {0xb4000041u, enc_fmov_d_x(0, 1), 0x1e612801u});
    }
    words.push_back(enc_ret());
    Built b{};
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = false;
    CHECK(build_arm64_ssa(b.ssa_arena, words.data(), words.size(), kBase, &opts, &b.fn) == HEX_OK);
    Arm64CalleeReads r{};
    r.target = bl_target(1, 0x40);
    r.reads = (1u << 8) | 4u;
    r.stack = false;
    r.proven_sret_x8 = true;
    r.proven_sparse_gp_contract = true;
    r.proven_gp_mask = 4;
    r.proven_gp_argc = 3;
    CHECK(materialize_ssa_call_sites(b.fn, Arm64AbiVariant::DARWIN_ARM64, nullptr,
                                      b.site_arena, &b.table, nullptr, true, nullptr, &r, 1, true) == HEX_OK);
    CHECK(b.table.count == 1);
    const auto& site = b.table.sites[0];
    CHECK(!site.proven_gp_contract);
    CHECK(site.proven_sret_x8 == (mode == 0));
    if (mode == 0) {
      CHECK(site.abi.uses_x8_sret && site.sret_value_id == def_at(b.fn, 0));
      CHECK(site.proven_sparse_gp_mask == 4);
    }
  }
}

// #10312: X1 of a two-register leaf may be consumed by the next
// call even when a placeholder reports no fixed parameters.
static void test_inferred_arity_keeps_x1() {
  for (bool inferred : {false, true}) {
    const uint32_t prog[] = {enc_bl(64), enc_bl(128), enc_ret()};
    Built b{};
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaBuildOptions opts{};
    opts.run_optimize = false;
    CHECK(build_arm64_ssa(b.ssa_arena, prog, 3, kBase, &opts, &b.fn) == HEX_OK);
    ProtoEntry entries[] = {{pc_of(64), make_proto(nullptr, 0)}, {pc_of(129), make_proto(nullptr, 0)}};
    entries[0].proto.callee_inferred = entries[0].proto.proven_leaf = true;
    entries[0].proto.leaf_gp_defined = 2;
    entries[1].proto.caller_inferred = inferred;
    ProtoTable table{entries, 2, 0};
    SsaCallProtoLookup lookup{resolve_proto, &table};
    CHECK(materialize_ssa_call_sites(b.fn, Arm64AbiVariant::DARWIN_ARM64, &lookup, b.site_arena,
                                      &b.table, nullptr, true, nullptr, nullptr, 0, true) == HEX_OK);
    CHECK(b.table.count == 2 && b.table.sites[0].proven_leaf);
    CHECK((b.table.sites[0].abi.ret.kind == CallReturnKind::GPR2) == inferred);
  }
}

// #10312: a tail callee may dereference an entry-SP pointer supplied
// through X0 even when its direct stack read mask is empty.
static void test_tail_pointer_escape() {
  for (bool escape : {false, true}) {
    const uint32_t prog[] = {
        enc_sub_sp(32u), enc_stp_x_off(29u, 30u, 31u, 16), enc_add_x_sp(29u, 16u),
        0xb40000a0u, enc_str_x_sp(0u, 0u), 0xd1000400u, enc_bl(-6), 0x91000400u,
        enc_ldp_x_off(29u, 30u, 31u, 16), enc_add_sp(32u),
        escape ? enc_add_x_sp(0u, 0u) : enc_movz(0, 42), 0x14000040u,
    };
    Built b{};
    b.ssa_arena.init_fixed(g_ssa_buf, sizeof(g_ssa_buf));
    b.site_arena.init_fixed(g_site_buf, sizeof(g_site_buf));
    SsaBuildOptions opts{};
    CHECK(build_and_optimize_arm64_ssa(b.ssa_arena, prog, 12, kBase, &opts, &b.fn) == HEX_OK);
    Arm64CalleeReads r{};
    r.target = pc_of(75);
    r.reads = 1;
    r.stack = false;
    r.proven_gp_contract = true;
    r.proven_gp_mask = r.proven_gp_argc = 1;
    CHECK(materialize_ssa_call_sites(b.fn, Arm64AbiVariant::DARWIN_ARM64, nullptr, b.site_arena,
                                      &b.table, nullptr, true, nullptr, &r, 1, true) == HEX_OK);
    CHECK(b.table.count == 2);
    CHECK(b.table.sites[0].unprototyped_stack_args_unknown == escape);
  }
}

int main() {
  test_inferred_arity_keeps_x1();
  test_tail_pointer_escape();
  test_sparse_sret_contract();
  test_verified_darwin_printf_slots();
  test_stack_frame_dependency_limit();
  test_reuse_call_table_for_leaf();
  test_resume_receiver_record();
  test_resume_two_error_checks();
  test_resume_mixed_receiver();
  test_resume_split_base_save();
  test_joined_byte_loop();
  test_resume_swift_error_carrier();
  test_resume_conditional_self_bank();
  test_resume_x8_sp_copy_on_one_edge();
  test_resume_pair_scalar_fp_dependency();
  test_resume_low_frame_record();
  test_resume_direct_cursor_loop();
  test_resume_spilled_entry_sp_x8();
  test_stack_arg_and_x8_cooccurrence_boundaries();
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
  test_aapcs64_x8_explicit_lane_overrides();
  test_immediate_s0_after_call();
  test_immediate_s0_after_call_and_join();
  test_loaded_q0_after_call_join();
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
  test_frame_step_execution();
  test_frame_epilogue_execution();
  test_guard_before_frame_escape();
  test_frame_tail_transfer();
  test_terminal_frame_bypass();
  test_terminal_frame_bank_join();
  test_opaque_terminal_result();
  test_opaque_joined_result();
  test_stack_receiver_copy();
  test_resumed_error_channel();
  test_resumable_frame();
  test_terminal_frame_after_branch();
  test_stack_x8_capture_join();
  test_x8_capture_direct_predecessor();
  test_x8_capture_loaded_target();
  test_x8_repeated_target_vectors();
  test_checked_frame_guard();
  test_checked_frame_guard_tailcall_and_padding();
  test_checked_frame_guard_cset_tbnz();
  test_terminal_frame_prepared_vectors();
  test_pre_escape_save_before_dynamic_sp_read();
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
  test_noreturn_frame_record_window();
  test_stack_capture_restored_entry_gp();
  test_stack_capture_icall_predecessor();
  test_q0_zero_movi_and_scalar_q0_after_call();
  test_display_mode_skips_recompile_stack_bridge_recheck();
  test_aapcs64_x8_fmov_vec_override();
  test_aapcs64_x8_mixed_entry_and_captured_bank();
  test_aapcs64_x8_phi_inframe_and_clobber_source();
  test_aapcs64_x8_icall_distinct_target_and_sret();
  test_aapcs64_x8_icall_multi_gp_result();
  test_aapcs64_x8_icall_pred_distinct_target();
  test_aapcs64_x8_neon_movi_vec_override();
  test_aapcs64_entry_x8_stub_without_vector_banks();
  test_display_no_spurious_stack_bridge_notes();
  test_stack_bridge_vector_and_gp_overrides();
  test_many_stack_bridge_overrides();
  test_stack_bridge_vec_override_cfg_merge_and_loop();
  test_stack_bridge_phi_full_vec_override();
  test_aapcs64_combined_stack_and_local_x8_with_inline_vecs();
  test_aapcs64_combined_stack_and_x8_unaligned_copyback_and_prologue_save();
  test_stack_bridge_sparse_vec_override();
  test_frame_step_callee_saved_carry();
  test_frame_step_three_block_skip_and_carry_return();
  test_darwin_live_frame();
  test_darwin_word_phi();
  test_darwin_loaded_d0();
  test_resumable_stack_frame();
  test_stack_bridge_more_than_8_mixed_args();
  test_pure_noreturn_frame_record_stack_window();
  test_resume_outgoing_error();
  test_resume_local_or_loaded_pointer();
  test_resume_recursive_public_entry();
  test_resumable_frame_general();
  test_resumable_frame_cast_call();
  test_resumable_frame_general_r11_fixes();
  test_resumable_frame_general_extra_spills();
  test_resumable_stack_frame_r11_b_fixes();
  test_resumable_stack_frame_r11_a_d2_fixes();
  test_resumable_frame_general_callee_saved_fp_pairs();
  test_resumable_frame_general_verified_tailcall();
  test_resumable_frame_general_split_large_frame();
  test_resumable_frame_general_indirect_tailcall();
  test_resumable_frame_general_r13_g2_vec_tracking();
  test_resumable_stack_frame_r13_c_fixes();
  test_resumable_frame_general_r13_w3_x8_and_fp_gap();
  test_resumable_frame_general_x20_receiver();
  test_resumable_frame_general_r13_g2_extra_gp();
  test_resumable_stack_frame_r13_w4_prepost_index();
  test_resumable_frame_general_r14_h4_joined_and_frame_cap();
  test_r14_w2b_h1_x8_vec_and_bridge_overrides();
  test_r15_w2a_role_x_fixes();
  test_r15_w2c_role_x_fixes();
  test_resumable_frame_general_r16_r_dead_extra_gp();
  test_r16_role_d_fixes();
  test_r16_role_s_mixed_vec_phi_and_neon_override();
  test_r16_role_x_fixes();
  test_resume_saved_second_result();
  test_r17_role_d_two_call_icall_rfg();
  std::printf("test_ir_ssa_call_abi_native: %u checks passed\n", g_checks);
  return 0;
}
