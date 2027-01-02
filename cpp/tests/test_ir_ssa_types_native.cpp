// W2b: type propagation over the SSA IR (propagate_ssa_types).
// Ports the ARM64-expressible scenarios of test_ir_types_native.cpp and adds
// SSA-specific checks (loads, FP ops, calls, budget, determinism, unknown ops).

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <vector>
#include <cstdlib>

#include "../include/hex_abi.hpp"
#include "../src/analysis/til_engine.hpp"
#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_decompile.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"
#include "../src/decompiler/ir/ir_ssa_types.hpp"
#include "../src/decompiler/ir/ir_type_env.hpp"
#include "../src/decompiler/ir/ir_types.hpp"
#include "../src/decompiler/decomp_session.hpp"
#include "../src/decompiler/user_context.hpp"

namespace {

using hex::Arena;
using hex::decompiler::UserDecompileContext;
using hex::decompiler::ir::build_and_optimize_arm64_ssa;
using hex::decompiler::ir::IrCallSiteMeta;
using hex::decompiler::ir::IrInst;
using hex::decompiler::ir::IrOp;
using hex::decompiler::ir::IrType;
using hex::decompiler::ir::IrTypeMap;
using hex::decompiler::ir::IrValueName;
using hex::decompiler::ir::kNoVal;
using hex::decompiler::ir::propagate_ssa_types;
using hex::decompiler::ir::SsaFunction;
using hex::decompiler::ir::TypeConflict;
using hex::decompiler::ir::TypeEnv;
using hex::decompiler::ir::TypeKind;
using hex::decompiler::ir::TypePropConfig;
using hex::decompiler::ir::TypePropStats;
using hex::decompiler::ir::TypeSource;
namespace sir = hex::decompiler::ir;

constexpr uint64_t kBase = 0x100000ULL;
uint32_t g_checks = 0u;

// ---------------------------------------------------------------------------
// ARM64 encoders
// ---------------------------------------------------------------------------
uint32_t enc_ret() { return 0xD65F03C0u; }
uint32_t enc_b(int32_t d) { return 0x14000000u | (static_cast<uint32_t>(d) & 0x03FFFFFFu); }
uint32_t enc_bl(int32_t d) { return 0x94000000u | (static_cast<uint32_t>(d) & 0x03FFFFFFu); }
uint32_t enc_blr(uint32_t rn) { return 0xD63F0000u | ((rn & 31u) << 5u); }
uint32_t enc_cbz_x(uint32_t rt, int32_t d) {
  return 0xB4000000u | ((static_cast<uint32_t>(d) & 0x7FFFFu) << 5u) | (rt & 31u);
}
uint32_t enc_mov_x(uint32_t rd, uint32_t rm) {
  return 0xAA0003E0u | ((rm & 31u) << 16u) | (rd & 31u);
}
uint32_t enc_add_x_imm(uint32_t rd, uint32_t rn, uint32_t imm12) {
  return 0x91000000u | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
}
uint32_t enc_add_x_reg(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0x8B000000u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}
uint32_t enc_adrp(uint32_t rd, int32_t page_delta) {
  const uint32_t u = static_cast<uint32_t>(page_delta) & 0x1FFFFFu;
  return 0x90000000u | ((u & 3u) << 29u) | (((u >> 2u) & 0x7FFFFu) << 5u) | (rd & 31u);
}
uint32_t mem_uoff(uint32_t opc, uint32_t rt, uint32_t rn, uint32_t imm_bytes, uint32_t scale) {
  return opc | (((imm_bytes / scale) & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}
uint32_t enc_ldr_x(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xF9400000u, rt, rn, off, 8u); }
uint32_t enc_ldr_w(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xB9400000u, rt, rn, off, 4u); }
uint32_t enc_ldrb_w(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0x39400000u, rt, rn, off, 1u); }
uint32_t enc_ldrsw_x(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xB9800000u, rt, rn, off, 4u); }
uint32_t enc_ldrsh_w(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0x79C00000u, rt, rn, off, 2u); }
uint32_t enc_ldr_s(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xBD400000u, rt, rn, off, 4u); }
uint32_t enc_ldr_q(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0x3DC00000u, rt, rn, off, 16u); }
uint32_t enc_str_x(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xF9000000u, rt, rn, off, 8u); }
uint32_t enc_str_w(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xB9000000u, rt, rn, off, 4u); }
uint32_t enc_strb_w(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0x39000000u, rt, rn, off, 1u); }
uint32_t enc_str_s(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xBD000000u, rt, rn, off, 4u); }
uint32_t enc_str_d(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0xFD000000u, rt, rn, off, 8u); }
uint32_t enc_str_q(uint32_t rt, uint32_t rn, uint32_t off = 0u) { return mem_uoff(0x3D800000u, rt, rn, off, 16u); }
uint32_t enc_sxtw(uint32_t rd, uint32_t rn) { return 0x93407C00u | ((rn & 31u) << 5u) | (rd & 31u); }
uint32_t enc_uxth(uint32_t rd, uint32_t rn) { return 0x53003C00u | ((rn & 31u) << 5u) | (rd & 31u); }
uint32_t enc_asr_w(uint32_t rd, uint32_t rn, uint32_t sh) {
  return 0x13007C00u | ((sh & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}
uint32_t enc_fadd_d(uint32_t rd, uint32_t rn, uint32_t rm) {
  return 0x1E602800u | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}
uint32_t enc_scvtf_s_w(uint32_t rd, uint32_t rn) { return 0x1E220000u | ((rn & 31u) << 5u) | (rd & 31u); }
uint32_t enc_fcvtzs_w_d(uint32_t rd, uint32_t rn) { return 0x1E780000u | ((rn & 31u) << 5u) | (rd & 31u); }

// ---------------------------------------------------------------------------
// TIL fixture (same blob as test_ir_types_native.cpp): malloc: (uint64_t) -> void*
// ---------------------------------------------------------------------------
uint32_t slen(const char* s) { return static_cast<uint32_t>(strlen(s)); }

void write_u16_le(uint8_t* p, uint16_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
}

void write_u32_le(uint8_t* p, uint32_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
  p[2] = static_cast<uint8_t>((v >> 16u) & 0xFFu);
  p[3] = static_cast<uint8_t>((v >> 24u) & 0xFFu);
}

uint64_t fnv1a_64(const char* s, uint32_t n) {
  uint64_t h = 0xcbf29ce484222325ULL;
  for (uint32_t i = 0u; i < n; ++i) {
    h ^= static_cast<uint8_t>(s[i]);
    h *= 0x100000001b3ULL;
  }
  return h;
}

uint32_t fnv1a_32_til_blob(const uint8_t* data, uint32_t len) {
  uint32_t h = 0x811c9dc5u;
  for (uint32_t i = 0u; i < len; ++i) {
    const uint8_t b = (i >= 0x20u && i <= 0x23u) ? 0u : data[i];
    h ^= static_cast<uint32_t>(b);
    h *= 0x01000193u;
  }
  return h;
}

uint32_t build_test_til_blob(uint8_t* buf, uint32_t cap, const char* sym_name = "malloc") {
  memset(buf, 0, cap);
  const uint32_t sym_len = slen(sym_name);
  const char* type_name = "MyStruct";
  const uint32_t type_len = slen(type_name);

  const uint32_t hash_off = HEX_TIL1_HASH_INDEX_OFFSET;
  const uint32_t type_off = hash_off + 12u;
  const uint32_t sig_off = type_off + 12u;
  const uint32_t str_off = sig_off + 16u;
  const uint32_t sym_name_off = 0u;
  const uint32_t type_name_off = sym_len + 1u;
  const uint32_t total_len = str_off + type_name_off + type_len + 1u;
  assert(total_len <= cap);

  buf[0] = HEX_TIL1_MAGIC_0;
  buf[1] = HEX_TIL1_MAGIC_1;
  buf[2] = HEX_TIL1_MAGIC_2;
  buf[3] = HEX_TIL1_MAGIC_3;
  write_u16_le(buf + 4u, HEX_TIL1_VERSION);
  write_u16_le(buf + 6u, HEX_TIL_FLAG_IS_CORE);
  write_u32_le(buf + 8u, 1u);
  write_u32_le(buf + 12u, 0u);
  write_u32_le(buf + 16u, 1u);
  write_u32_le(buf + 20u, sig_off);
  write_u32_le(buf + 24u, str_off);
  write_u32_le(buf + 28u, 0u);

  const uint64_t h = fnv1a_64(sym_name, sym_len);
  const uint32_t bucket = static_cast<uint32_t>(h >> 56u);
  for (uint32_t b = 0u; b <= 256u; ++b) {
    write_u16_le(buf + HEX_TIL1_BUCKET_DIR_OFFSET + b * 2u, (b <= bucket) ? 0u : 1u);
  }
  write_u32_le(buf + hash_off + 0u, static_cast<uint32_t>(h & 0xFFFFFFFFu));
  write_u32_le(buf + hash_off + 4u, static_cast<uint32_t>(h >> 32u));
  write_u32_le(buf + hash_off + 8u, sig_off);

  write_u16_le(buf + type_off + 0u, HEX_TYPE_KIND_STRUCT);
  buf[type_off + 2u] = 128u;
  buf[type_off + 3u] = 0u;
  write_u16_le(buf + type_off + 4u, TIL_TYPE_UNKNOWN);
  write_u16_le(buf + type_off + 6u, 0u);
  write_u32_le(buf + type_off + 8u, type_name_off);

  const HexTypeId ret_void_ptr = hex_type_make(TIL_TYPE_VOID, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId param_u64 = hex_type_make(TIL_TYPE_U64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  write_u32_le(buf + sig_off + 0u, sym_name_off);
  write_u32_le(buf + sig_off + 4u, ret_void_ptr);
  buf[sig_off + 8u] = 0x20u;
  buf[sig_off + 9u] = 1u;
  buf[sig_off + 10u] = 0xFFu;
  buf[sig_off + 11u] = 0u;
  write_u32_le(buf + sig_off + 12u, param_u64);

  memcpy(buf + str_off + sym_name_off, sym_name, sym_len + 1u);
  memcpy(buf + str_off + type_name_off, type_name, type_len + 1u);
  write_u32_le(buf + 32u, fnv1a_32_til_blob(buf, total_len));
  return total_len;
}

void mount_test_til(const char* sym_name = "malloc") {
  assert(hex_type_arena_init() == HEX_OK);
  static uint8_t blob[1024];
  const uint32_t blob_len = build_test_til_blob(blob, sizeof(blob), sym_name);
  assert(hex_til_load(blob, blob_len) == HEX_OK);
}

// ---------------------------------------------------------------------------
// SSA harness
// ---------------------------------------------------------------------------
struct SsaHarness {
  std::vector<uint8_t> ssa_buf;
  std::vector<uint8_t> result_buf;
  std::vector<uint8_t> scratch_buf;
  Arena ssa_arena;
  Arena result;
  Arena scratch;
  SsaFunction fn;

  SsaHarness() : ssa_buf(8u << 20u), result_buf(1u << 20u), scratch_buf(1u << 20u) {
    ssa_arena.init_fixed(ssa_buf.data(), ssa_buf.size());
    result.init_fixed(result_buf.data(), result_buf.size());
    scratch.init_fixed(scratch_buf.data(), scratch_buf.size());
  }

  void build(const uint32_t* words, uint32_t count) {
    assert(build_and_optimize_arm64_ssa(ssa_arena, words, count, kBase, nullptr, &fn) == HEX_OK);
  }

  bool live(uint32_t i) const { return i < fn.num_insts && fn.insts[i].dead == 0u; }

  uint32_t gp_param(uint32_t reg) const {
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& in = fn.insts[i];
      if ((in.op == sir::OP_PARAM || in.op == sir::OP_CALLEE_SAVED) && in.block == 0u &&
          in.reg_class == sir::REG_CLASS_GP && in.imm == reg) {
        return i;
      }
    }
    assert(false);
    return kNoVal;
  }

  uint32_t vec_param(uint32_t v) const {
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& in = fn.insts[i];
      if ((in.op == sir::OP_PARAM || in.op == sir::OP_CALLEE_SAVED) && in.block == 0u &&
          in.reg_class == sir::REG_CLASS_VEC && in.imm == v) {
        return i;
      }
    }
    assert(false);
    return kNoVal;
  }

  // n-th (0-based) live instruction with `op`.
  uint32_t nth(IrOp op, uint32_t n = 0u) const {
    uint32_t seen = 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (live(i) && fn.insts[i].op == op) {
        if (seen == n) return i;
        ++seen;
      }
    }
    assert(false);
    return kNoVal;
  }

  uint32_t count_live(IrOp op) const {
    uint32_t c = 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (live(i) && fn.insts[i].op == op) ++c;
    }
    return c;
  }

  uint32_t phi_for_slot(uint32_t slot) const {
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (live(i) && fn.insts[i].op == sir::OP_PHI && fn.insts[i].slot == slot) return i;
    }
    assert(false);
    return kNoVal;
  }

  uint32_t ret_val() const {
    for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
      if (fn.terms[b].op == sir::TERM_RET) return fn.terms[b].val;
    }
    assert(false);
    return kNoVal;
  }
};

bool is_kind(const IrTypeMap& m, uint32_t v, TypeKind k, uint16_t bits = 0u) {
  if (v >= m.value_count) return false;
  const IrType& t = m.type_of(v);
  return t.kind == k && (bits == 0u || t.bit_width == bits);
}

// ---------------------------------------------------------------------------
// 1. user_context seeds (var types, struct fields, return type, G9 UNKNOWN)
// ---------------------------------------------------------------------------
void test_user_context_seed_propagation() {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("a1", 2u, "const char *", 12u) == HEX_OK);
  assert(uctx.bind_var_struct("player", 6u, "Player", 6u) == HEX_OK);
  assert(uctx.add_struct_field("Player", 6u, 0x10u, "hp", 2u, "int32_t", 7u, 4u) == HEX_OK);
  assert(uctx.set_func("get_hp", 6u, "int32_t", 7u) == HEX_OK);

  const uint32_t prog[] = {
      enc_ldrb_w(3u, 0u),        // w3 = *(uint8*)a1        (a1 = x0, implicit name)
      enc_strb_w(3u, 2u),        // *(x2) = w3
      enc_ldr_w(0u, 1u, 0x10u),  // w0 = player->hp
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 4u);
  const uint32_t x0 = h.gp_param(0u);
  const uint32_t x1 = h.gp_param(1u);
  const uint32_t x5 = h.gp_param(5u);
  const uint32_t hp = h.nth(sir::OP_MEM_LOAD, 1u);
  assert(h.ret_val() == hp);

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);
  const IrValueName names[] = {{x1, "player", 6u}};
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(map.value_count == h.fn.num_insts);
  assert(stats.converged == 1u && stats.budget_exhausted == 0u);
  assert(env.get_conflict_count() == 0u);

  // a1 (x0, implicitly named) -> const char * from user_context.
  assert(is_kind(map, x0, TypeKind::PTR) && map.type_of(x0).is_const == 1u);
  assert(map.source_of(x0) == TypeSource::USER_CONTEXT);

  // player -> STRUCT_OFFSET("Player", 0); [player + 0x10] -> int32_t (USER_CONTEXT).
  assert(is_kind(map, x1, TypeKind::STRUCT_OFFSET));
  assert(strcmp(map.type_of(x1).name, "Player") == 0);
  assert(is_kind(map, hp, TypeKind::INT_N, 32u));
  assert(map.source_of(hp) == TypeSource::USER_CONTEXT);
  const uint32_t hp_addr = h.fn.insts[hp].src0;
  assert(is_kind(map, hp_addr, TypeKind::STRUCT_OFFSET));
  assert(map.type_of(hp_addr).struct_offset == 0x10);
  assert(strcmp(map.type_of(hp_addr).name, "Player") == 0);

  // G9: constants and unused params stay UNKNOWN.
  const uint32_t c16 = h.fn.insts[hp_addr].src1;
  assert(h.fn.insts[c16].op == sir::OP_CONST);
  assert(map.type_of(c16).is_unknown() && map.source_of(c16) == TypeSource::NONE);
  assert(map.type_of(x5).is_unknown() && map.source_of(x5) == TypeSource::NONE);
  ++g_checks;
  hex_engine_user_ctx_reset();
}

// ---------------------------------------------------------------------------
// ARM64-ABI-R2-C01: STRB consumes one byte of a copied x1, while
// the return still needs the entire value, e.g. 0x1234 rather than 0x34.
void test_narrow_store_of_copy() {
  for (bool wide_return : {false, true}) {
    SsaHarness h;
    IrInst insts[4]{};
    for (auto& ins : insts) {
      ins.width = 64u;
      ins.reg_class = sir::REG_CLASS_GP;
      ins.src0 = ins.src1 = ins.src2 = ins.mem_token = kNoVal;
    }
    insts[0].op = insts[1].op = sir::OP_PARAM;
    insts[1].imm = 1u;
    insts[2].op = sir::OP_COPY;
    insts[2].src0 = 1u;
    insts[3].op = sir::OP_MEM_STORE;
    insts[3].mem_bytes = 1u;
    insts[3].width = 8u;
    insts[3].src0 = 0u;
    insts[3].src1 = 2u;
    sir::BlockTerm term{};
    term.op = sir::TERM_RET;
    term.val = 2u;
    term.width = 64u;
    h.fn = {};
    h.fn.insts = insts;
    h.fn.num_insts = 4u;
    h.fn.terms = &term;
    h.fn.num_blocks = 1u;
    h.fn.has_ret_val = wide_return;
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    if (wide_return) assert(map.type_of(2u).is_unknown() || map.type_of(2u).bit_width == 64u);
    else assert(is_kind(map, 2u, TypeKind::UINT_N, 8u));
  }
}

// REG-NARROW-STORE-COMPUTED (#10223): sub w9,w1,w0; strh w9,[x0]; lsr w10,w9,#16.
void test_narrow_store_of_computed_value() {
  for (bool high_half_read : {false, true}) {
    SsaHarness h;
    IrInst insts[6]{};
    for (auto& ins : insts) {
      ins.width = 32u;
      ins.reg_class = sir::REG_CLASS_GP;
      ins.src0 = ins.src1 = ins.src2 = ins.mem_token = kNoVal;
    }
    insts[0].op = insts[1].op = sir::OP_PARAM;
    insts[0].width = 64u;
    insts[1].imm = 1u;
    insts[2].op = sir::OP_MUL;
    insts[2].src0 = insts[2].src1 = 1u;
    insts[3].op = sir::OP_MEM_STORE;
    insts[3].mem_bytes = 2u;
    insts[3].width = 16u;
    insts[3].src0 = 0u;
    insts[3].src1 = 2u;
    insts[4].op = sir::OP_CONST;
    insts[4].imm = 16u;
    insts[5].op = sir::OP_LSR;
    insts[5].src0 = 2u;
    insts[5].src1 = 4u;
    sir::BlockTerm term{};
    term.op = sir::TERM_RET;
    term.val = 5u;
    term.width = 32u;
    h.fn = {};
    h.fn.insts = insts;
    h.fn.num_insts = high_half_read ? 6u : 5u;
    h.fn.terms = &term;
    h.fn.num_blocks = 1u;
    h.fn.has_ret_val = high_half_read;
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    if (high_half_read) assert(map.type_of(2u).is_unknown() || map.type_of(2u).bit_width >= 32u);
    else assert(is_kind(map, 2u, TypeKind::UINT_N, 16u));
  }
}

void test_pointer_load_width_and_offset() {
  // PR #10194 D4-R8-001. A pointer-to-pointer supplies a type only
  // for a complete pointer accessed at the base.
  hex_engine_user_ctx_reset();
  auto& ctx = hex::decompiler::get_user_decompile_context();
  assert(ctx.add_var_type("a1", 2u, "int **", 6u) == HEX_OK);
  for (uint32_t offset : {0u, 16u}) {
    for (bool wide : {false, true}) {
      const uint32_t prog[] = {
          wide ? enc_ldr_x(0, 0, offset) : enc_ldr_w(0, 0, offset), enc_ret()};
      SsaHarness h;
      h.build(prog, 2u);
      TypeEnv env;
      env.reset();
      env.attach_user_context(&ctx);
      IrTypeMap map{};
      assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, nullptr) == HEX_OK);
      const auto ty = map.type_of(h.ret_val());
      if (wide && !offset) assert(ty.kind == TypeKind::PTR && ty.ptr_depth == 1);
      else assert(ty.kind == TypeKind::UINT_N && ty.bit_width == (wide ? 64 : 32));
    }
  }
  hex_engine_user_ctx_reset();
}

// 1b. FP return type is not forced onto x0 (TERM_RET carries x0 only)
// ---------------------------------------------------------------------------
void test_fp_return_type_not_applied_to_x0() {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.set_func("get_d", 5u, "double", 6u) == HEX_OK);
  const uint32_t prog[] = {enc_ldr_w(0u, 1u), enc_ret()};
  SsaHarness h;
  h.build(prog, 2u);
  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, &stats) == HEX_OK);
  assert(is_kind(map, h.ret_val(), TypeKind::UINT_N, 32u));
  assert(env.get_conflict_count() == 0u);
  ++g_checks;
  hex_engine_user_ctx_reset();
}

// ---------------------------------------------------------------------------
// 2. TIL prototype via call_sites meta (args + result)
// ---------------------------------------------------------------------------
void test_til_call_from_call_site_meta() {
  mount_test_til();
  const uint32_t prog[] = {
      enc_bl(16),             // x0 = malloc(x0)
      enc_str_x(0u, 19u),     // *(x19) = x0
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 3u);
  const uint32_t call = h.nth(sir::OP_CALL);
  const uint32_t x0 = h.gp_param(0u);
  assert(h.fn.insts[call].src0 == x0);

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(env.has_til());

  IrCallSiteMeta meta{};
  meta.inst_id = call;
  meta.callee_name = "malloc";
  meta.callee_name_len = 6u;
  meta.arg_count = 1u;
  meta.arg_ssa_ids[0] = x0;
  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.til_calls_resolved == 1u && stats.til_calls_unmounted == 0u);
  assert(env.get_conflict_count() == 0u);

  assert(is_kind(map, call, TypeKind::PTR) && map.type_of(call).ptr_depth == 1u);
  assert(map.source_of(call) == TypeSource::TIL);
  assert(is_kind(map, x0, TypeKind::UINT_N, 64u));
  assert(map.source_of(x0) == TypeSource::TIL);
  // Returned value is also x0 at RET.
  assert(h.ret_val() == call);
  ++g_checks;

  // Fallback without arg ids: args come from the call's ABI operands (x0..x2).
  {
    SsaHarness h2;
    h2.build(prog, 3u);
    const uint32_t call2 = h2.nth(sir::OP_CALL);
    IrCallSiteMeta m2{};
    m2.inst_id = call2;
    m2.callee_name = "malloc";
    m2.callee_name_len = 6u;
    TypePropConfig cfg2{};
    cfg2.call_sites = &m2;
    cfg2.call_site_count = 1u;
    TypeEnv env2;
    env2.reset();
    env2.attach_active_til();
    IrTypeMap map2{};
    assert(propagate_ssa_types(h2.fn, env2, h2.result, h2.scratch, &map2, &cfg2, nullptr) == HEX_OK);
    assert(is_kind(map2, h2.gp_param(0u), TypeKind::UINT_N, 64u));
    assert(map2.type_of(h2.gp_param(1u)).is_unknown());  // arity 1: x1 untouched
    assert(is_kind(map2, call2, TypeKind::PTR));
    ++g_checks;
  }
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

// ---------------------------------------------------------------------------
// Long registered names must resolve the entire TIL key on both metadata and
// direct-user-context paths, including the NUL-terminated length fallback.
void test_long_call_symbol_til_lookup() {
  char sym[181];
  memset(sym, 'A', 180u);
  sym[180] = '\0';
  mount_test_til(sym);
  const uint32_t prog[] = {enc_bl(16), enc_str_x(0u, 19u), enc_ret()};
  for (uint32_t mode = 0u; mode < 3u; ++mode) {
    SsaHarness h;
    h.build(prog, 3u);
    const uint32_t call = h.nth(sir::OP_CALL);
    TypeEnv env;
    env.reset();
    env.attach_active_til();
    hex::decompiler::UserDecompileContext ctx{};
    ctx.reset();
    assert(ctx.add_name(h.fn.insts[call].imm, sym, 180u) == HEX_OK);
    env.attach_user_context(&ctx);
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = sym;
    meta.callee_name_len = mode == 1u ? 180u : 0u;
    TypePropConfig cfg{};
    if (mode != 2u) {
      cfg.call_sites = &meta;
      cfg.call_site_count = 1u;
    }
    IrTypeMap map{};
    TypePropStats stats{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
    assert(stats.til_calls_resolved == 1u);
    assert(is_kind(map, call, TypeKind::PTR) && map.source_of(call) == TypeSource::TIL);
    ++g_checks;
  }
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

// 3. PHI join: forward merge, backward propagation, named refinement, conflict
// ---------------------------------------------------------------------------
const uint32_t kPhiProg[] = {
    enc_cbz_x(2u, 6),           // 0: if (x2 == 0) goto 6
    enc_ldrsw_x(0u, 1u),        // 1: x0 = int32 load
    enc_ldrsw_x(4u, 1u, 4u),    // 2: x4 = int32 load
    enc_str_w(31u, 10u),        // 3: *(int*)x10 = 0     -> x10 is a pointer
    enc_mov_x(7u, 10u),         // 4: x7 = x10
    enc_b(4),                   // 5: goto 9
    enc_mov_x(0u, 3u),          // 6: x0 = x3 (unknown)
    enc_mov_x(4u, 5u),          // 7: x4 = x5 ("pinned", Player *)
    enc_mov_x(7u, 9u),          // 8: x7 = x9 ("ptr_named", Player *)
    enc_str_x(4u, 6u),          // 9: *(x6) = x4
    enc_str_x(7u, 6u, 8u),      // 10: *(x6 + 8) = x7
    enc_ret(),                  // 11: return x0
};
constexpr uint32_t kPhiProgLen = sizeof(kPhiProg) / sizeof(kPhiProg[0]);

// REG-SSA-MEM-PHI: use the same call IDs in a memory join and a real
// register join. Only the latter relates the types of the two results.
void test_memory_phi_is_not_a_value_join() {
  using namespace hex::decompiler::ir;
  for (auto cls : {REG_CLASS_MEM, REG_CLASS_GP}) {
    SsaHarness h;
    IrInst insts[4]{};
    for (auto& ins : insts) {
      ins.reg_class = REG_CLASS_GP;
      ins.width = 64u;
      ins.src0 = ins.src1 = ins.src2 = kNoVal;
    }
    insts[0].op = insts[1].op = OP_CALL;
    insts[2].op = OP_MEM_LOAD;
    insts[2].src0 = 0u;
    insts[2].width = 32u;
    insts[2].mem_bytes = 4u;
    insts[3].op = OP_PHI;
    insts[3].reg_class = cls;
    insts[3].slot = cls == REG_CLASS_MEM ? kSlotMemToken : kSlotX0;
    insts[3].phi_cnt = 2u;
    PhiArg args[] = {{0u, 0u}, {1u, 1u}};
    SsaFunction fn{};
    fn.insts = insts;
    fn.num_insts = 4u;
    fn.num_blocks = 3u;
    fn.phi_args = args;
    fn.num_phi_args = 2u;
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(map.type_of(0u).kind == TypeKind::PTR);
    const auto expected = cls == REG_CLASS_MEM ? TypeKind::UNKNOWN : TypeKind::PTR;
    assert(map.type_of(1u).kind == expected && map.type_of(3u).kind == expected);
    ++g_checks;
  }
}

void test_phi_join_and_bidirectional_propagation() {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("pinned", 6u, "Player *", 8u) == HEX_OK);
  assert(uctx.add_var_type("ptr_named", 9u, "Player *", 8u) == HEX_OK);

  SsaHarness h;
  h.build(kPhiProg, kPhiProgLen);
  const uint32_t phi_x0 = h.phi_for_slot(sir::kSlotX0);
  const uint32_t phi_x4 = h.phi_for_slot(4u);
  const uint32_t phi_x7 = h.phi_for_slot(7u);
  const uint32_t x3 = h.gp_param(3u);
  const uint32_t x5 = h.gp_param(5u);
  const uint32_t x9 = h.gp_param(9u);
  const uint32_t x10 = h.gp_param(10u);
  assert(h.ret_val() == phi_x0);

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);
  const IrValueName names[] = {
      {x5, "pinned", 6u},
      {x9, "ptr_named", 9u},
      {phi_x4, "merged_conflict", 15u},
  };
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 3u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);

  // Case A: int32 + UNKNOWN -> PHI int32 and the unknown incoming gets int32.
  assert(is_kind(map, phi_x0, TypeKind::INT_N, 32u));
  assert(is_kind(map, x3, TypeKind::INT_N, 32u));

  // Case B: generic PTR (x10) + named PTR (x9) -> PHI refines to named, x10 refined too.
  assert(is_kind(map, phi_x7, TypeKind::PTR) && map.type_of(phi_x7).name_len > 0u);
  assert(is_kind(map, x10, TypeKind::PTR) && map.type_of(x10).name_len > 0u);

  // Case C: USER_CONTEXT PTR vs INFERRED int32 -> PTR wins and a conflict is recorded.
  assert(is_kind(map, phi_x4, TypeKind::PTR));
  bool found = false;
  for (uint32_t i = 0u; i < env.get_conflict_count(); ++i) {
    const TypeConflict& c = env.get_conflicts()[i];
    if (strcmp(c.symbol, "merged_conflict") == 0 && c.winner_source == TypeSource::USER_CONTEXT &&
        c.loser_source == TypeSource::INFERRED && c.winner_type.kind == TypeKind::PTR &&
        c.loser_type.kind == TypeKind::INT_N) {
      found = true;
    }
  }
  assert(found);
  ++g_checks;
  hex_engine_user_ctx_reset();
}

// ---------------------------------------------------------------------------
// 4. Nested PHI with a narrow sibling must preserve concrete wide producers.
// ---------------------------------------------------------------------------
void test_nested_phi_concrete_width_floor() {
  const uint32_t prog[] = {
      enc_cbz_x(1u, 3), enc_ldr_w(0u, 0u), enc_b(7),
      enc_cbz_x(2u, 3), enc_ldr_x(0u, 0u, 8u), enc_b(2),
      enc_ldr_x(0u, 0u, 16u), enc_str_x(0u, 3u), enc_b(1), enc_ret(),
  };
  SsaHarness h;
  h.build(prog, sizeof(prog) / sizeof(prog[0]));
  const uint32_t outer = h.ret_val();
  assert(h.live(outer) && h.fn.insts[outer].op == sir::OP_PHI);
  TypeEnv env;
  env.reset();
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, &stats) == HEX_OK);
  const IrInst& phi = h.fn.insts[outer];
  bool nested = false;
  for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
    const uint32_t iv = h.fn.phi_args[phi.phi_off + k].val;
    if (h.live(iv) && h.fn.insts[iv].op == sir::OP_PHI) {
      nested = true;
      assert(map.type_of(iv).bit_width == 64u);
    }
  }
  assert(nested);
  assert(map.type_of(outer).bit_width == 64u);
  ++g_checks;
}

// ---------------------------------------------------------------------------
// 5. Pointer + offset -> STRUCT_OFFSET, struct field loads, widths, SEXT/ZEXT/ASR
// ---------------------------------------------------------------------------
void test_pointer_offset_and_mem_ops() {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.bind_var_struct("entity", 6u, "Entity", 6u) == HEX_OK);
  assert(uctx.add_struct_field("Entity", 6u, 0x18u, "vel_x", 5u, "float", 5u, 4u) == HEX_OK);

  const uint32_t prog[] = {
      enc_add_x_imm(1u, 0u, 0x10u),  // x1 = entity + 0x10
      enc_ldr_s(0u, 1u, 8u),         // s0 = *(float*)(x1 + 8)    -> Entity.vel_x
      enc_ldrsh_w(2u, 3u),           // w2 = *(int16*)x3
      enc_ldr_q(1u, 3u, 16u),        // q1 = *(v128*)(x3 + 16)
      enc_sxtw(4u, 5u),              // x4 = sext(w5)
      enc_uxth(6u, 7u),              // w6 = zext16(w7)
      enc_asr_w(8u, 9u, 3u),         // w8 = w9 >> 3 (arith)
      enc_ldrsw_x(10u, 3u, 32u),     // x10 = *(int32*)(x3 + 32)
      enc_str_s(0u, 12u),
      enc_str_w(2u, 12u, 4u),
      enc_str_q(1u, 12u, 16u),
      enc_str_x(4u, 12u, 32u),
      enc_str_w(6u, 12u, 40u),
      enc_str_w(8u, 12u, 44u),
      enc_str_x(10u, 12u, 48u),
      enc_str_x(1u, 12u, 56u),       // keep x1 live
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, sizeof(prog) / sizeof(prog[0]));
  const uint32_t x0 = h.gp_param(0u);
  const uint32_t x3 = h.gp_param(3u);
  const uint32_t x5 = h.gp_param(5u);
  const uint32_t x7 = h.gp_param(7u);
  const uint32_t x9 = h.gp_param(9u);
  const uint32_t ld_vel = h.nth(sir::OP_MEM_LOAD, 0u);
  const uint32_t ld_s16 = h.nth(sir::OP_MEM_LOAD, 1u);
  const uint32_t ld_vec = h.nth(sir::OP_MEM_LOAD, 2u);
  const uint32_t ld_s32 = h.nth(sir::OP_MEM_LOAD, 3u);
  const uint32_t sext = h.nth(sir::OP_SEXT);
  const uint32_t zext = h.nth(sir::OP_ZEXT);
  const uint32_t asr = h.nth(sir::OP_ASR);

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);
  const IrValueName names[] = {{x0, "entity", 6u}};
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.struct_offsets_inferred >= 2u);
  assert(env.get_conflict_count() == 0u);

  // x1 = entity + 0x10 and the load address x1 + 8 are STRUCT_OFFSETs of Entity.
  const uint32_t x1v = h.fn.insts[h.nth(sir::OP_MEM_STORE, 7u)].src1;
  assert(is_kind(map, x1v, TypeKind::STRUCT_OFFSET));
  assert(map.type_of(x1v).struct_offset == 0x10);
  assert(strcmp(map.type_of(x1v).name, "Entity") == 0);
  const uint32_t vel_addr = h.fn.insts[ld_vel].src0;
  assert(is_kind(map, vel_addr, TypeKind::STRUCT_OFFSET));
  assert(map.type_of(vel_addr).struct_offset == 0x18);
  assert(map.type_of(vel_addr).bit_width == 32u);

  // Struct field load -> float (USER_CONTEXT).
  assert(is_kind(map, ld_vel, TypeKind::FLOAT, 32u));
  assert(map.source_of(ld_vel) == TypeSource::USER_CONTEXT);

  // Raw base -> PTR; ldrsh -> int16; ldr q -> vec128; ldrsw -> int32.
  assert(is_kind(map, x3, TypeKind::PTR));
  assert(is_kind(map, ld_s16, TypeKind::INT_N, 16u));
  assert(is_kind(map, ld_vec, TypeKind::VEC, 128u));
  assert(is_kind(map, ld_s32, TypeKind::INT_N, 32u));

  // SEXT / ZEXT / ASR.
  assert(is_kind(map, sext, TypeKind::INT_N, 64u));
  assert(is_kind(map, x5, TypeKind::INT_N, 32u));
  assert(is_kind(map, zext, TypeKind::UINT_N, 32u));
  assert(is_kind(map, x7, TypeKind::UINT_N, 16u));
  assert(is_kind(map, asr, TypeKind::INT_N, 32u));
  assert(is_kind(map, x9, TypeKind::INT_N, 32u));
  ++g_checks;
  hex_engine_user_ctx_reset();
}

// ---------------------------------------------------------------------------
// 5. Conflicts: user_context / DWARF seeds override inference and are recorded
// ---------------------------------------------------------------------------
void test_type_conflict_diagnostics() {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("pinned_ptr", 10u, "const char *", 12u) == HEX_OK);

  const uint32_t prog[] = {
      enc_sxtw(2u, 0u),        // wants x0 = int32
      enc_uxth(3u, 1u),        // wants x1 = uint16
      enc_str_x(2u, 4u),
      enc_str_w(3u, 4u, 8u),
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 5u);
  const uint32_t x0 = h.gp_param(0u);
  const uint32_t x1 = h.gp_param(1u);

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);
  assert(env.add_dwarf_hint_cstr("dwarf_fp", "double"));
  const IrValueName names[] = {{x0, "pinned_ptr", 10u}, {x1, "dwarf_fp", 8u}};
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 2u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);

  assert(is_kind(map, x0, TypeKind::PTR) && map.source_of(x0) == TypeSource::USER_CONTEXT);
  assert(is_kind(map, x1, TypeKind::DOUBLE) && map.source_of(x1) == TypeSource::DWARF);

  assert(env.get_conflict_count() == 2u);
  assert(stats.conflict_count == 2u);
  const TypeConflict& c0 = env.get_conflicts()[0];
  assert(strcmp(c0.symbol, "pinned_ptr") == 0);
  assert(c0.winner_source == TypeSource::USER_CONTEXT && c0.loser_source == TypeSource::INFERRED);
  assert(c0.winner_type.kind == TypeKind::PTR);
  assert(c0.loser_type.kind == TypeKind::INT_N && c0.loser_type.bit_width == 32u);
  const TypeConflict& c1 = env.get_conflicts()[1];
  assert(strcmp(c1.symbol, "dwarf_fp") == 0);
  assert(c1.winner_source == TypeSource::DWARF && c1.loser_source == TypeSource::INFERRED);
  assert(c1.winner_type.kind == TypeKind::DOUBLE);
  assert(c1.loser_type.kind == TypeKind::UINT_N && c1.loser_type.bit_width == 16u);
  ++g_checks;
  hex_engine_user_ctx_reset();
}

// ---------------------------------------------------------------------------
// 6. Unmounted TIL: safe degradation (G9)
// ---------------------------------------------------------------------------
void test_unmounted_til_degradation() {
  assert(hex_type_arena_init() == HEX_OK);
  for (uint32_t s = 0u; s < 4u; ++s) assert(hex_til_unmount_pack(s) == HEX_OK);
  assert(!hex::til::is_mounted());

  const uint32_t prog[] = {enc_bl(16), enc_ret()};
  SsaHarness h;
  h.build(prog, 2u);
  const uint32_t call = h.nth(sir::OP_CALL);
  const uint32_t x0 = h.gp_param(0u);

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(!env.has_til());
  IrCallSiteMeta meta{};
  meta.inst_id = call;
  meta.callee_name = "malloc";
  meta.callee_name_len = 6u;
  meta.arg_count = 1u;
  meta.arg_ssa_ids[0] = x0;
  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.til_calls_resolved == 0u && stats.til_calls_unmounted == 1u);
  assert(map.type_of(x0).is_unknown() && map.source_of(x0) == TypeSource::NONE);
  assert(map.type_of(call).is_unknown() && map.source_of(call) == TypeSource::NONE);
  assert(env.get_conflict_count() == 0u);
  ++g_checks;
}

// ---------------------------------------------------------------------------
// 7. Work budget: RESOURCE_LIMIT with deterministic partial results
// ---------------------------------------------------------------------------
void test_work_budget_cap() {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("seed0", 5u, "int64_t", 7u) == HEX_OK);

  constexpr uint32_t kChain = 32u;
  uint32_t prog[kChain + 1u];
  for (uint32_t i = 0u; i < kChain; ++i) prog[i] = enc_add_x_reg(0u, 0u, 1u);  // x0 += x1
  prog[kChain] = enc_ret();

  auto run = [&](uint32_t budget, IrTypeMap* map, TypePropStats* stats, SsaHarness& h) {
    h.build(prog, kChain + 1u);
    TypeEnv env;
    env.reset();
    env.attach_user_context(&uctx);
    const IrValueName names[] = {{h.gp_param(0u), "seed0", 5u}};
    TypePropConfig cfg{};
    cfg.work_budget = budget;
    cfg.value_names = names;
    cfg.value_name_count = 1u;
    return propagate_ssa_types(h.fn, env, h.result, h.scratch, map, &cfg, stats);
  };

  {
    SsaHarness h1, h2;
    IrTypeMap m1{}, m2{};
    TypePropStats s1{}, s2{};
    assert(run(5u, &m1, &s1, h1) == HEX_ERR_RESOURCE_LIMIT);
    assert(run(5u, &m2, &s2, h2) == HEX_ERR_RESOURCE_LIMIT);
    assert(s1.budget_exhausted == 1u && s1.converged == 0u && s1.work_steps == 5u);
    assert(memcmp(&s1, &s2, sizeof(s1)) == 0);
    for (uint32_t v = 0u; v < m1.value_count; ++v) {
      assert(m1.type_of(v).equals(m2.type_of(v)) && m1.source_of(v) == m2.source_of(v));
    }
    assert(is_kind(m1, h1.gp_param(0u), TypeKind::INT_N, 64u));  // seed applied
    assert(m1.type_of(h1.ret_val()).is_unknown());                // chain end not reached
    ++g_checks;
  }
  {
    SsaHarness h;
    IrTypeMap m{};
    TypePropStats s{};
    assert(run(4096u, &m, &s, h) == HEX_OK);
    assert(s.converged == 1u && s.budget_exhausted == 0u);
    assert(h.count_live(sir::OP_ADD) == kChain);
    assert(is_kind(m, h.ret_val(), TypeKind::INT_N, 64u));
    assert(is_kind(m, h.gp_param(1u), TypeKind::INT_N, 64u));
    ++g_checks;
  }
  {
    // max_iterations cap also yields RESOURCE_LIMIT.
    SsaHarness h;
    h.build(prog, kChain + 1u);
    TypeEnv env;
    env.reset();
    env.attach_user_context(&uctx);
    const IrValueName names[] = {{h.gp_param(0u), "seed0", 5u}};
    TypePropConfig cfg{};
    cfg.max_iterations = 1u;
    cfg.value_names = names;
    cfg.value_name_count = 1u;
    IrTypeMap m{};
    TypePropStats s{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &m, &cfg, &s) == HEX_ERR_RESOURCE_LIMIT);
    assert(s.budget_exhausted == 1u && s.iterations == 1u);
    ++g_checks;
  }
  hex_engine_user_ctx_reset();
}

// ---------------------------------------------------------------------------
// 8. Loads through x0, pointer chasing, FP ops, globals, indirect calls
// ---------------------------------------------------------------------------
void test_atomic_address_is_not_narrowed_by_w_view() {
  for (IrOp atomic : {sir::OP_ATOMIC_STORE, sir::OP_ATOMIC_RMW, sir::OP_ATOMIC_CAS}) {
    for (IrOp extension : {sir::OP_ZEXT, sir::OP_SEXT}) {
      SsaHarness h;
      h.fn = SsaFunction{};
      IrInst insts[5]{};
      for (IrInst& ins : insts) {
        ins.width = 64u;
        ins.reg_class = sir::REG_CLASS_GP;
        ins.src0 = ins.src1 = ins.src2 = ins.mem_token = kNoVal;
      }
      insts[0].op = sir::OP_PARAM;
      insts[0].imm = 0u;
      insts[1].op = extension;
      insts[1].src0 = 0u;
      insts[1].imm = 32u;
      insts[2].op = sir::OP_CONST;
      insts[2].width = 32u;
      insts[2].imm = 7u;
      insts[3].op = sir::OP_CONST;
      insts[3].width = 32u;
      insts[3].imm = 9u;
      insts[4].op = atomic;
      insts[4].width = 32u;
      insts[4].mem_bytes = 4u;
      insts[4].src0 = 0u;
      insts[4].src1 = 2u;
      if (atomic == sir::OP_ATOMIC_CAS) insts[4].src2 = 3u;
      h.fn.insts = insts;
      h.fn.num_insts = 5u;
      TypeEnv env;
      env.reset();
      IrTypeMap map{};
      const HexStatus status = propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, nullptr);
      if (status != HEX_OK || !is_kind(map, 0u, TypeKind::PTR) || env.get_conflict_count() != 0u) {
        fprintf(stderr, "atomic address narrowed by W view: op=%u extension=%u\n",
                     static_cast<unsigned>(atomic), static_cast<unsigned>(extension));
        std::abort();
      }
      ++g_checks;
    }
  }
}

void test_load_makes_base_pointer() {
  const uint32_t prog[] = {
      enc_ldr_x(1u, 0u),       // x1 = *x0            -> x0 pointer
      enc_ldr_x(2u, 1u, 8u),   // x2 = *(x1 + 8)      -> x1 pointer (absorbs uint64)
      enc_str_x(2u, 3u),
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 4u);
  TypeEnv env;
  env.reset();
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, &stats) == HEX_OK);
  const uint32_t x0 = h.gp_param(0u);
  const uint32_t ld1 = h.nth(sir::OP_MEM_LOAD, 0u);
  const uint32_t ld2 = h.nth(sir::OP_MEM_LOAD, 1u);
  // x0 loads pointer ld1 (which is uniformly dereferenced as uint64_t), so Phase 2b refines x0 to void** and ld1 to uint64_t*.
  assert(is_kind(map, x0, TypeKind::PTR) && map.type_of(x0).ptr_depth == 2u);
  assert(map.source_of(x0) == TypeSource::INFERRED);
  assert(is_kind(map, ld1, TypeKind::PTR) && map.type_of(ld1).ptr_depth == 1u);
  assert(is_kind(map, ld2, TypeKind::UINT_N, 64u));
  assert(env.get_conflict_count() == 0u);
  ++g_checks;
}

void test_fp_ops() {
  const uint32_t prog[] = {
      enc_fadd_d(13u, 14u, 15u),  // d13 = d14 + d15
      enc_scvtf_s_w(16u, 17u),    // s16 = (float)(int32)w17
      enc_fcvtzs_w_d(18u, 19u),   // w18 = (int32)d19
      enc_str_d(13u, 0u),
      enc_str_s(16u, 0u, 8u),
      enc_str_w(18u, 0u, 12u),
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 7u);
  TypeEnv env;
  env.reset();
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, &stats) == HEX_OK);
  const uint32_t fadd = h.nth(sir::OP_FP_ADD);
  const uint32_t scvtf = h.nth(sir::OP_FP_SCVTF);
  const uint32_t fcvtzs = h.nth(sir::OP_FP_FCVTZS);
  assert(is_kind(map, fadd, TypeKind::DOUBLE));
  assert(is_kind(map, h.vec_param(14u), TypeKind::DOUBLE));
  assert(is_kind(map, h.vec_param(15u), TypeKind::DOUBLE));
  assert(is_kind(map, scvtf, TypeKind::FLOAT, 32u));
  assert(is_kind(map, h.gp_param(17u), TypeKind::INT_N, 32u));
  assert(is_kind(map, fcvtzs, TypeKind::INT_N, 32u));
  assert(is_kind(map, h.vec_param(19u), TypeKind::DOUBLE));
  assert(env.get_conflict_count() == 0u);
  ++g_checks;
}

void test_global_and_indirect_call() {
  const uint32_t prog[] = {
      enc_adrp(1u, 2),             // x1 = page(G)
      enc_add_x_imm(1u, 1u, 0x40u),// x1 = &G
      enc_ldr_x(8u, 1u),           // x8 = G (function pointer)
      enc_blr(8u),                 // call x8
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 5u);
  TypeEnv env;
  env.reset();
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, nullptr, &stats) == HEX_OK);
  const uint32_t adrp = h.nth(sir::OP_ADDR_GLOBAL);
  const uint32_t ld = h.nth(sir::OP_MEM_LOAD);
  const uint32_t icall = h.nth(sir::OP_ICALL);
  assert(is_kind(map, adrp, TypeKind::PTR));
  const uint32_t addr = h.fn.insts[ld].src0;
  assert(is_kind(map, addr, TypeKind::PTR));        // global address, not a struct offset
  assert(h.fn.insts[icall].src0 == ld);
  assert(is_kind(map, ld, TypeKind::FUNC));         // absorbs the width-only uint64
  assert(env.get_conflict_count() == 0u);
  ++g_checks;
}

// ---------------------------------------------------------------------------
// 9. Unknown ops produce and propagate nothing
// ---------------------------------------------------------------------------
void test_unknown_op_stays_unknown() {
  mount_test_til();
  const uint32_t prog[] = {
      enc_bl(16),              // x0 = malloc(x0)
      enc_add_x_reg(5u, 0u, 6u),
      enc_str_x(5u, 7u),
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 4u);
  const uint32_t call = h.nth(sir::OP_CALL);
  const uint32_t add = h.nth(sir::OP_ADD);
  assert(h.fn.insts[add].src0 == call);
  // Turn the ADD into an op unknown to the solver.
  h.fn.insts[add].op = static_cast<IrOp>(250u);

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  IrCallSiteMeta meta{};
  meta.inst_id = call;
  meta.callee_name = "malloc";
  meta.callee_name_len = 6u;
  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(is_kind(map, call, TypeKind::PTR));
  assert(map.type_of(h.gp_param(6u)).is_unknown());      // no flow through the unknown op
  // The stored value gets only width evidence from the store, never the call's type.
  assert(is_kind(map, add, TypeKind::UINT_N, 64u));
  ++g_checks;
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

// ---------------------------------------------------------------------------
// 9b. OP_CALL_CLOBBER values stay UNKNOWN (no pre-call or return-type flow)
// ---------------------------------------------------------------------------
void test_call_clobber_stays_unknown() {
  mount_test_til();
  const uint32_t prog[] = {
      enc_ldrsw_x(1u, 2u),     // x1 = int32 (pre-call value, passed as arg x1)
      enc_bl(16),              // x0 = malloc(x0); x1 clobbered
      enc_str_x(0u, 19u),      // keep the call result live
      enc_mov_x(0u, 1u),       // return the clobbered x1
      enc_ret(),
  };
  SsaHarness h;
  h.build(prog, 5u);
  const uint32_t call = h.nth(sir::OP_CALL);
  const uint32_t pre = h.nth(sir::OP_MEM_LOAD);
  const uint32_t rv = h.ret_val();
  assert(h.fn.insts[rv].op == sir::OP_CALL_CLOBBER);
  assert(h.fn.insts[rv].subop == sir::CLOBBER_FULL && h.fn.insts[rv].src0 == call);

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  IrCallSiteMeta meta{};
  meta.inst_id = call;
  meta.callee_name = "malloc";
  meta.callee_name_len = 6u;
  meta.arg_count = 1u;
  meta.arg_ssa_ids[0] = h.gp_param(0u);
  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(is_kind(map, call, TypeKind::PTR) && map.source_of(call) == TypeSource::TIL);
  assert(is_kind(map, pre, TypeKind::INT_N, 32u));
  assert(map.type_of(rv).is_unknown() && map.source_of(rv) == TypeSource::NONE);
  // Every clobber value of this call is UNKNOWN.
  for (uint32_t i = 0u; i < h.fn.num_insts; ++i) {
    if (h.live(i) && h.fn.insts[i].op == sir::OP_CALL_CLOBBER) {
      assert(map.type_of(i).is_unknown());
    }
  }
  assert(env.get_conflict_count() == 0u);
  ++g_checks;
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

// ---------------------------------------------------------------------------
// 10. Two-run determinism (types, sources, stats, conflicts)
// ---------------------------------------------------------------------------
void test_two_run_determinism() {
  mount_test_til();
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("pinned", 6u, "Player *", 8u) == HEX_OK);
  assert(uctx.add_var_type("ptr_named", 9u, "Player *", 8u) == HEX_OK);

  auto run_once = [&](SsaHarness& h, TypeEnv& env, IrTypeMap& map, TypePropStats& stats) {
    h.build(kPhiProg, kPhiProgLen);
    env.reset();
    env.attach_active_til();
    env.attach_user_context(&uctx);
    const IrValueName names[] = {
        {h.gp_param(5u), "pinned", 6u},
        {h.gp_param(9u), "ptr_named", 9u},
        {h.phi_for_slot(4u), "merged_conflict", 15u},
    };
    TypePropConfig cfg{};
    cfg.value_names = names;
    cfg.value_name_count = 3u;
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  };

  SsaHarness h1, h2;
  TypeEnv env1, env2;
  IrTypeMap m1{}, m2{};
  TypePropStats s1{}, s2{};
  run_once(h1, env1, m1, s1);
  run_once(h2, env2, m2, s2);

  assert(memcmp(&s1, &s2, sizeof(TypePropStats)) == 0);
  assert(m1.value_count == m2.value_count);
  for (uint32_t v = 0u; v < m1.value_count; ++v) {
    assert(m1.type_of(v).equals(m2.type_of(v)));
    assert(m1.source_of(v) == m2.source_of(v));
  }
  assert(env1.get_conflict_count() == env2.get_conflict_count());
  assert(env1.get_conflict_count() >= 1u);
  for (uint32_t i = 0u; i < env1.get_conflict_count(); ++i) {
    const TypeConflict& a = env1.get_conflicts()[i];
    const TypeConflict& b = env2.get_conflicts()[i];
    assert(a.var_id == b.var_id);
    assert(strcmp(a.symbol, b.symbol) == 0);
    assert(a.winner_source == b.winner_source && a.loser_source == b.loser_source);
    assert(a.winner_type.equals(b.winner_type) && a.loser_type.equals(b.loser_type));
  }
  ++g_checks;
  hex_engine_user_ctx_reset();
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

uint32_t build_single_sig_til_blob(
    uint8_t* buf,
    uint32_t cap,
    const char* sym_name,
    HexTypeId ret_hid,
    uint8_t arity,
    const HexTypeId* param_hids) {
  memset(buf, 0, cap);
  const uint32_t sym_len = slen(sym_name);
  const char* type_name = "MyStruct";
  const uint32_t type_len = slen(type_name);

  const uint32_t hash_off = HEX_TIL1_HASH_INDEX_OFFSET;
  const uint32_t type_off = hash_off + 12u;
  const uint32_t sig_off = type_off + 12u;
  const uint32_t sig_bytes = 12u + static_cast<uint32_t>(arity) * 4u;
  const uint32_t str_off = sig_off + sig_bytes;
  const uint32_t sym_name_off = 0u;
  const uint32_t type_name_off = sym_len + 1u;
  const uint32_t total_len = str_off + type_name_off + type_len + 1u;
  assert(total_len <= cap);

  buf[0] = HEX_TIL1_MAGIC_0;
  buf[1] = HEX_TIL1_MAGIC_1;
  buf[2] = HEX_TIL1_MAGIC_2;
  buf[3] = HEX_TIL1_MAGIC_3;
  write_u16_le(buf + 4u, HEX_TIL1_VERSION);
  write_u16_le(buf + 6u, HEX_TIL_FLAG_IS_CORE);
  write_u32_le(buf + 8u, 1u);
  write_u32_le(buf + 12u, 0u);
  write_u32_le(buf + 16u, 1u);
  write_u32_le(buf + 20u, sig_off);
  write_u32_le(buf + 24u, str_off);
  write_u32_le(buf + 28u, 0u);

  const uint64_t h = fnv1a_64(sym_name, sym_len);
  const uint32_t bucket = static_cast<uint32_t>(h >> 56u);
  for (uint32_t b = 0u; b <= 256u; ++b) {
    write_u16_le(buf + HEX_TIL1_BUCKET_DIR_OFFSET + b * 2u, (b <= bucket) ? 0u : 1u);
  }
  write_u32_le(buf + hash_off + 0u, static_cast<uint32_t>(h & 0xFFFFFFFFu));
  write_u32_le(buf + hash_off + 4u, static_cast<uint32_t>(h >> 32u));
  write_u32_le(buf + hash_off + 8u, sig_off);

  write_u16_le(buf + type_off + 0u, HEX_TYPE_KIND_STRUCT);
  buf[type_off + 2u] = 24u;
  write_u16_le(buf + type_off + 4u, TIL_TYPE_UNKNOWN);
  write_u32_le(buf + type_off + 8u, type_name_off);

  write_u32_le(buf + sig_off + 0u, sym_name_off);
  write_u32_le(buf + sig_off + 4u, ret_hid);
  buf[sig_off + 8u] = 0x20u;
  buf[sig_off + 9u] = arity;
  buf[sig_off + 10u] = 0xFFu;
  buf[sig_off + 11u] = 0u;
  for (uint8_t k = 0u; k < arity; ++k) {
    write_u32_le(buf + sig_off + 12u + static_cast<uint32_t>(k) * 4u, param_hids[k]);
  }

  memcpy(buf + str_off + sym_name_off, sym_name, sym_len + 1u);
  memcpy(buf + str_off + type_name_off, type_name, type_len + 1u);
  write_u32_le(buf + 32u, fnv1a_32_til_blob(buf, total_len));
  return total_len;
}

void test_til_mixed_abi_frexp_and_returns() {
  assert(hex_type_arena_init() == HEX_OK);
  static uint8_t blob[1024];
  const HexTypeId f64 = hex_type_make(TIL_TYPE_F64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId i32_ptr = hex_type_make(TIL_TYPE_I32, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId u128 = hex_type_make(TIL_TYPE_U128, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId struct_ret = hex_type_make(TIL_CORE_MIN, 0u, 0u, 0u, HEX_TYPE_KIND_STRUCT, 0u);
  const HexTypeId frexp_params[2] = {f64, i32_ptr};

  // Prog:
  //   0: add x1, x1, #1        (0x91000421) -> x1 live before call
  //   1: fmov d2, d0           (0x1E604002) -> d0 param live in call_snaps->vec[0]
  //   2: bl frexp              (0x94000010)
  //   3: fmov x2, d0           (0x9E660002) -> reads v0 OP_CALL_CLOBBER without FP_ADD inference
  //   4: ret
  const uint32_t prog[] = {
      0x91000421u,
      0x1E604002u,
      0x94000010u,
      0x9E660002u,
      enc_ret(),
  };

  auto build_unopt = [&](SsaHarness& h) {
    sir::SsaBuildOptions opts{};
    opts.run_optimize = false;
    assert(sir::build_and_optimize_arm64_ssa(
               h.ssa_arena, prog, 5u, kBase, &opts, &h.fn) == HEX_OK);
  };
  auto find_clobber = [](const SsaFunction& fn, uint32_t call_id, uint8_t rc, uint64_t reg) {
    for (uint32_t i = call_id + 1u; i < fn.num_insts; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead == 0u && ins.op == sir::OP_CALL_CLOBBER && ins.src0 == call_id &&
          ins.subop == sir::CLOBBER_FULL && ins.reg_class == rc && ins.imm == reg) {
        return i;
      }
    }
    assert(false);
    return kNoVal;
  };
  auto find_vec_param = [](const SsaFunction& fn, uint64_t reg) {
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.op == sir::OP_PARAM && ins.block == 0u &&
          ins.reg_class == sir::REG_CLASS_VEC && ins.imm == reg) {
        return i;
      }
    }
    assert(false);
    return kNoVal;
  };

  // 1. TIL-only frexp(double, int*): arg_count == 0, has_abi_ret == 0.
  {
    const uint32_t len = build_single_sig_til_blob(blob, sizeof(blob), "frexp", f64, 2u, frexp_params);
    assert(hex_til_load(blob, len) == HEX_OK);
    SsaHarness h;
    build_unopt(h);
    const uint32_t call = h.nth(sir::OP_CALL);
    const uint32_t x0 = h.gp_param(0u);
    const uint32_t x1_arg = h.nth(sir::OP_ADD);
    const uint32_t d0_param = find_vec_param(h.fn, 0u);
    const uint32_t d0_ret = find_clobber(h.fn, call, sir::REG_CLASS_VEC, 0u);

    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "frexp";
    meta.callee_name_len = 5u;
    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);
    assert(is_kind(map, d0_param, TypeKind::DOUBLE, 64u) && map.source_of(d0_param) == TypeSource::TIL);
    assert(is_kind(map, x0, TypeKind::PTR) && map.source_of(x0) == TypeSource::TIL);
    assert(map.type_of(x1_arg).is_unknown());
    assert(map.type_of(call).is_unknown());  // x0 NOT polluted with double!
    assert(is_kind(map, d0_ret, TypeKind::DOUBLE, 64u) && map.source_of(d0_ret) == TypeSource::TIL);
    assert(hex_til_unmount_pack(0u) == HEX_OK);
    ++g_checks;
  }

  // 2. SsaCallAbiTable-backed frexp(double, int*): FP_SCALAR return -> v0 clobber, x0 untouched.
  {
    const uint32_t len = build_single_sig_til_blob(blob, sizeof(blob), "frexp", f64, 2u, frexp_params);
    assert(hex_til_load(blob, len) == HEX_OK);
    SsaHarness h;
    build_unopt(h);
    const uint32_t call = h.nth(sir::OP_CALL);
    const uint32_t x0 = h.gp_param(0u);
    const uint32_t x1_arg = h.nth(sir::OP_ADD);
    const uint32_t d0_param = find_vec_param(h.fn, 0u);
    const uint32_t d0_ret = find_clobber(h.fn, call, sir::REG_CLASS_VEC, 0u);

    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "frexp";
    meta.callee_name_len = 5u;
    meta.arg_count = 2u;
    meta.arg_ssa_ids[0] = d0_param;
    meta.arg_ssa_ids[1] = x0;
    meta.has_abi_args = 1u;
    meta.has_abi_ret = 1u;
    meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::FP_SCALAR);
    meta.ret_value_count = 1u;
    meta.ret_value_ids[0] = d0_ret;
    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);
    assert(is_kind(map, d0_param, TypeKind::DOUBLE, 64u) && map.source_of(d0_param) == TypeSource::TIL);
    assert(is_kind(map, x0, TypeKind::PTR) && map.source_of(x0) == TypeSource::TIL);
    assert(map.type_of(x1_arg).is_unknown());
    assert(map.type_of(call).is_unknown());
    assert(is_kind(map, d0_ret, TypeKind::DOUBLE, 64u) && map.source_of(d0_ret) == TypeSource::TIL);
    assert(hex_til_unmount_pack(0u) == HEX_OK);
    ++g_checks;
  }

  // 3. HFA_HVA return (real HFA aggregate TIL struct {double, double}) -> v0/v1 typed as DOUBLE, x0 untouched.
  {
    const uint32_t len = build_single_sig_til_blob(blob, sizeof(blob), "hfa_fn", struct_ret, 0u, nullptr);
    // Patch TIL type record 0 (TIL_CORE_MIN) to 16-byte (2x double) HFA struct with pointee_tid = TIL_TYPE_F64.
    const uint32_t type_off = HEX_TIL1_HASH_INDEX_OFFSET + 12u;
    blob[type_off + 2u] = 16u;
    write_u16_le(blob + type_off + 4u, TIL_TYPE_F64);
    write_u32_le(blob + 32u, fnv1a_32_til_blob(blob, len));
    assert(hex_til_load(blob, len) == HEX_OK);
    SsaHarness h;
    build_unopt(h);
    const uint32_t call = h.nth(sir::OP_CALL);
    const uint32_t d0_ret = find_clobber(h.fn, call, sir::REG_CLASS_VEC, 0u);
    const uint32_t d1_ret = find_clobber(h.fn, call, sir::REG_CLASS_VEC, 1u);

    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "hfa_fn";
    meta.callee_name_len = 6u;
    meta.has_abi_args = 1u;
    meta.has_abi_ret = 1u;
    meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::HFA_HVA);
    meta.ret_value_count = 2u;
    meta.ret_value_ids[0] = d0_ret;
    meta.ret_value_ids[1] = d1_ret;
    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);
    assert(is_kind(map, d0_ret, TypeKind::DOUBLE, 64u) && map.source_of(d0_ret) == TypeSource::TIL);
    assert(is_kind(map, d1_ret, TypeKind::DOUBLE, 64u) && map.source_of(d1_ret) == TypeSource::TIL);
    assert(map.type_of(call).is_unknown());
    assert(hex_til_unmount_pack(0u) == HEX_OK);
    ++g_checks;
  }

  // 4. GPR2 (u128) return -> x0 and x1 clobber typed as UINT_N(64).
  {
    const uint32_t len = build_single_sig_til_blob(blob, sizeof(blob), "u128_fn", u128, 0u, nullptr);
    assert(hex_til_load(blob, len) == HEX_OK);
    SsaHarness h;
    build_unopt(h);
    const uint32_t call = h.nth(sir::OP_CALL);
    const uint32_t x1_ret = find_clobber(h.fn, call, sir::REG_CLASS_GP, 1u);

    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "u128_fn";
    meta.callee_name_len = 7u;
    meta.has_abi_args = 1u;
    meta.has_abi_ret = 1u;
    meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::GPR2);
    meta.ret_value_count = 2u;
    meta.ret_value_ids[0] = call;
    meta.ret_value_ids[1] = x1_ret;
    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);
    assert(is_kind(map, call, TypeKind::UINT_N, 64u) && map.source_of(call) == TypeSource::TIL);
    assert(is_kind(map, x1_ret, TypeKind::UINT_N, 64u) && map.source_of(x1_ret) == TypeSource::TIL);
    assert(hex_til_unmount_pack(0u) == HEX_OK);
    ++g_checks;
  }

  // 5. SRET_X8 return -> x8 sret pointer typed as PTR, x0 untouched.
  {
    const uint32_t len = build_single_sig_til_blob(blob, sizeof(blob), "sret_fn", struct_ret, 0u, nullptr);
    assert(hex_til_load(blob, len) == HEX_OK);
    SsaHarness h;
    build_unopt(h);
    const uint32_t call = h.nth(sir::OP_CALL);
    const uint32_t x8 = h.gp_param(8u);

    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "sret_fn";
    meta.callee_name_len = 7u;
    meta.has_abi_args = 1u;
    meta.has_abi_ret = 1u;
    meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::SRET_X8);
    meta.sret_value_id = x8;
    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);
    assert(is_kind(map, x8, TypeKind::PTR) && map.source_of(x8) == TypeSource::TIL);
    assert(map.type_of(call).is_unknown());
    assert(hex_til_unmount_pack(0u) == HEX_OK);
    ++g_checks;
  }
}

void test_til_fallback_honors_arm64_target_abi() {
  using hex::abi::Arm64AbiVariant;
  assert(hex_type_arena_init() == HEX_OK);
  static uint8_t blob[1024];
  const HexTypeId u64 = hex_type_make(TIL_TYPE_U64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId u128 = hex_type_make(TIL_TYPE_U128, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId i32_ptr = hex_type_make(TIL_TYPE_I32, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId params[]{u64, u128, i32_ptr};
  const uint32_t len = build_single_sig_til_blob(blob, sizeof(blob), "take_wide", i32_ptr, 3u, params);
  assert(hex_til_load(blob, len) == HEX_OK);

  const uint32_t words[]{enc_bl(16), enc_ret()};
  enum class Meta { TIL_FALLBACK, CLASSIFIED, EMPTY };
  auto check = [&](Arm64AbiVariant variant, bool use_default, Meta site) {
    SsaHarness h;
    sir::SsaBuildOptions opts{};
    opts.run_optimize = false;
    opts.darwin_abi = variant != Arm64AbiVariant::AAPCS64;
    opts.is_swift_abi = variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    assert(sir::build_and_optimize_arm64_ssa(h.ssa_arena, words, 2u, kBase, &opts, &h.fn) == HEX_OK);
    assert(h.fn.num_call_snaps == 1u);
    const auto& snapshot = h.fn.call_snaps[0];
    const uint32_t call = h.nth(sir::OP_CALL);
    assert(snapshot.call_inst == call);
    for (uint32_t r = 0u; r <= 4u; ++r) assert(snapshot.gp[r] == h.gp_param(r));

    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "take_wide";
    meta.callee_name_len = 9u;
    if (site == Meta::EMPTY) {
      meta.has_abi_args = 1u;
      meta.has_abi_ret = 1u;
      meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::VOID);
    } else if (site == Meta::CLASSIFIED) {
      // Independent ABI metadata is authoritative even on a different host
      // ABI: this site explicitly supplies the registers of an AAPCS callee.
      meta.has_abi_args = 1u;
      meta.arg_count = 3u;
      meta.arg_ssa_ids[0] = snapshot.gp[0];
      meta.arg_ssa_ids[1] = snapshot.gp[2];
      meta.arg_ssa_ids[2] = snapshot.gp[4];
      meta.arg_piece_counts[1] = 2u;
      meta.arg_piece_ssa_ids[1][0] = snapshot.gp[2];
      meta.arg_piece_ssa_ids[1][1] = snapshot.gp[3];
      meta.has_abi_ret = 1u;
      meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::GPR1);
      meta.ret_value_count = 1u;
      meta.ret_value_ids[0] = call;
    }

    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;
    if (!use_default) cfg.abi_variant = variant;
    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrTypeMap map{};
    TypePropStats stats{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
    assert(stats.til_calls_resolved == 1u);
    if (site == Meta::EMPTY) {
      // A known absence of arguments/return is not missing classification.
      for (uint32_t r = 0u; r <= 4u; ++r) assert(map.source_of(snapshot.gp[r]) != TypeSource::TIL);
      assert(map.source_of(call) != TypeSource::TIL);
      ++g_checks;
      return;
    }
    const bool darwin = site == Meta::TIL_FALLBACK && variant != Arm64AbiVariant::AAPCS64;
    const uint32_t first_wide = darwin ? 1u : 2u;
    const uint32_t pointer = darwin ? 3u : 4u;
    const uint32_t unused = darwin ? 4u : 1u;
    assert(is_kind(map, snapshot.gp[0], TypeKind::UINT_N, 64u));
    for (uint32_t r = first_wide; r < first_wide + 2u; ++r) {
      assert(is_kind(map, snapshot.gp[r], TypeKind::UINT_N, 64u));
      assert(map.source_of(snapshot.gp[r]) == TypeSource::TIL);
    }
    assert(is_kind(map, snapshot.gp[pointer], TypeKind::PTR));
    assert(map.source_of(snapshot.gp[pointer]) == TypeSource::TIL);
    assert(map.source_of(snapshot.gp[unused]) != TypeSource::TIL);
    assert(is_kind(map, call, TypeKind::PTR) && map.source_of(call) == TypeSource::TIL);
    ++g_checks;
  };
  check(Arm64AbiVariant::AAPCS64, true, Meta::TIL_FALLBACK);
  check(Arm64AbiVariant::AAPCS64, false, Meta::TIL_FALLBACK);
  hex::decompiler::AbiProfile unknown_target{};
  unknown_target.target_kind = 99u;
  const auto unknown_abi = hex::decompiler::abi_variant_of(&unknown_target);
  assert(unknown_abi == Arm64AbiVariant::AAPCS64);
  check(unknown_abi, false, Meta::TIL_FALLBACK);
  check(Arm64AbiVariant::DARWIN_ARM64, false, Meta::TIL_FALLBACK);
  check(Arm64AbiVariant::DARWIN_SWIFT_ARM64, false, Meta::TIL_FALLBACK);
  check(Arm64AbiVariant::DARWIN_ARM64, false, Meta::CLASSIFIED);
  check(Arm64AbiVariant::DARWIN_ARM64, false, Meta::EMPTY);
  assert(hex_til_unmount_pack(0u) == HEX_OK);

  // A TIL size alone does not prove the aggregate's ABI layout. No fallback
  // may manufacture an X8 result here; an explicit site's X8 remains authority.
  const auto triple = hex_type_make(TIL_CORE_MIN, 0u, 0u, 0u, HEX_TYPE_KIND_STRUCT, 0u);
  const uint32_t triple_len = build_single_sig_til_blob(
      blob, sizeof(blob), "produce_triple", triple, 0u, nullptr);
  blob[HEX_TIL1_HASH_INDEX_OFFSET + 12u + 2u] = 192u;  // Type records encode bits.
  write_u32_le(blob + 32u, fnv1a_32_til_blob(blob, triple_len));
  assert(hex_til_load(blob, triple_len) == HEX_OK);
  HexTypeRecord aggregate_record{};
  assert(hex::til::lookup_type(TIL_CORE_MIN, &aggregate_record));
  assert(aggregate_record.byte_size == 24u && aggregate_record.member_count == 0u);
  auto check_return = [&](Arm64AbiVariant variant, bool explicit_indirect) {
    SsaHarness h;
    sir::SsaBuildOptions opts{};
    opts.run_optimize = false;
    opts.darwin_abi = variant != Arm64AbiVariant::AAPCS64;
    opts.is_swift_abi = variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    assert(sir::build_and_optimize_arm64_ssa(h.ssa_arena, words, 2u, kBase, &opts, &h.fn) == HEX_OK);
    const uint32_t x8 = h.gp_param(8u);
    const uint32_t call = h.nth(sir::OP_CALL);
    IrCallSiteMeta meta{};
    meta.inst_id = call;
    meta.callee_name = "produce_triple";
    meta.callee_name_len = 14u;
    if (explicit_indirect) {
      meta.has_abi_ret = 1u;
      meta.ret_kind = static_cast<uint8_t>(sir::IrCallRetKind::SRET_X8);
      meta.sret_value_id = x8;
    }
    TypePropConfig cfg{};
    cfg.call_sites = &meta;
    cfg.call_site_count = 1u;
    cfg.abi_variant = variant;
    TypeEnv env;
    env.reset();
    env.attach_active_til();
    IrTypeMap map{};
    TypePropStats stats{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
    assert(stats.til_calls_resolved == 1u);
    assert((map.source_of(x8) == TypeSource::TIL) == explicit_indirect);
    if (explicit_indirect) assert(is_kind(map, x8, TypeKind::PTR));
    ++g_checks;
  };
  check_return(Arm64AbiVariant::AAPCS64, false);
  check_return(Arm64AbiVariant::DARWIN_ARM64, false);
  check_return(Arm64AbiVariant::DARWIN_SWIFT_ARM64, false);
  check_return(Arm64AbiVariant::DARWIN_SWIFT_ARM64, true);
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

void test_neon_vec128_param_and_negative_guards() {
  TypeEnv env;
  env.reset();
  // 1) Positive: ADD V0.4S, V0.4S, V1.4S constrains v0/v1 OP_PARAMs and result to VEC(128).
  {
    SsaHarness h;
    const uint32_t words[] = {0x4EA18400u, enc_str_q(0u, 0u), enc_ret()};
    h.build(words, 3u);
    const uint32_t v0 = h.vec_param(0u);
    const uint32_t v1 = h.vec_param(1u);
    const uint32_t vadd = h.nth(sir::OP_NEON_INTRINSIC);
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(is_kind(map, v0, TypeKind::VEC) && map.type_of(v0).bit_width == 128u);
    assert(is_kind(map, v1, TypeKind::VEC) && map.type_of(v1).bit_width == 128u);
    assert(is_kind(map, vadd, TypeKind::VEC) && map.type_of(vadd).bit_width == 128u);
    ++g_checks;
  }

  // 2) Negative: FADD D0, D0, D1 stays DOUBLE(64), never promoted to VEC(128).
  {
    SsaHarness h;
    const uint32_t words[] = {enc_fadd_d(0u, 0u, 1u), enc_ret()};
    h.build(words, 2u);
    const uint32_t d0 = h.vec_param(0u);
    const uint32_t d1 = h.vec_param(1u);
    const uint32_t fadd = h.nth(sir::OP_FP_ADD);
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(is_kind(map, d0, TypeKind::DOUBLE) && map.type_of(d0).bit_width == 64u);
    assert(is_kind(map, d1, TypeKind::DOUBLE) && map.type_of(d1).bit_width == 64u);
    assert(is_kind(map, fadd, TypeKind::DOUBLE) && map.type_of(fadd).bit_width == 64u);
    ++g_checks;
  }

  // 3) Negative: LD1 {v0.16b}, [x0] does NOT constrain GP pointer x0 to VEC.
  {
    SsaHarness h;
    const uint32_t words[] = {0x4C407000u, enc_str_q(0u, 1u), enc_ret()};
    h.build(words, 3u);
    const uint32_t x0 = h.gp_param(0u);
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(!is_kind(map, x0, TypeKind::VEC));
    ++g_checks;
  }
}

void test_interned_types_grow_beyond_value_count() {
  // Exactly one chunk's worth of distinct concrete types plus the mandatory
  // unknown sentinel used to exceed the fixed pointer-array capacity.
  static TypeEnv env;
  env.reset();
  SsaHarness h;
  constexpr uint32_t count = IrTypeMap::kChunkSize;
  IrInst values[count]{};
  SsaFunction fn{};
  fn.insts = values;
  fn.num_insts = count;
  for (uint32_t i = 0u; i < count; ++i) {
    values[i].op = sir::OP_CONST;
    values[i].width = 64u;
    values[i].src0 = values[i].src1 = values[i].src2 = values[i].mem_token = kNoVal;
    char name[32];
    const int len = snprintf(name, sizeof(name), "type_%u", i);
    assert(len > 0);
    const IrType type = IrType::ptr(1u, name, static_cast<uint32_t>(len));
    assert(env.add_constraint(name, type, TypeSource::USER_CONTEXT, i));
  }
  IrTypeMap map{};
  assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
  assert(map.unique_count == count + 1u);
  assert(map.chunk_cap >= 2u);
  for (uint32_t i = 0u; i < count; ++i) {
    char name[32];
    const int len = snprintf(name, sizeof(name), "type_%u", i);
    assert(map.type_of(i).equals(IrType::ptr(1u, name, static_cast<uint32_t>(len))));
  }
  ++g_checks;
}

void test_aliased_result_and_scratch_arena_compaction() {
  // Regression for UAF when propagate_ssa_types() is called with &result_arena == &scratch_arena
  // (as in decompile_arm64_ir_v2) and unique_count exceeds IrTypeMap::kChunkSize (64).
  static uint8_t aliased_buf[4 * 1024 * 1024];

  // Subcase A: > 1 chunk without growing type_chunks table (num_chunks <= initial_chunk_cap).
  // Subcase B: > 2 chunks AND grows type_chunks table (count == kChunkSize * 2,
  // with value_count == count so unique_count == count + 1 exceeds initial chunk_cap
  // when count is an exact multiple of kChunkSize).
  const uint32_t counts[] = {IrTypeMap::kChunkSize + 16u, IrTypeMap::kChunkSize * 2u};
  for (uint32_t count : counts) {
    static TypeEnv env;
    env.reset();
    hex::Arena aliased;
    aliased.init_fixed(aliased_buf, sizeof(aliased_buf));

    IrInst* values = aliased.alloc<IrInst>(count);
    assert(values != nullptr);
    memset(values, 0, sizeof(IrInst) * count);
    SsaFunction fn{};
    fn.insts = values;
    fn.num_insts = count;
    for (uint32_t i = 0u; i < count; ++i) {
      values[i].op = sir::OP_CONST;
      values[i].width = 64u;
      values[i].src0 = values[i].src1 = values[i].src2 = values[i].mem_token = kNoVal;
      char name[32];
      const int len = snprintf(name, sizeof(name), "alias_t_%u", i);
      assert(len > 0);
      const IrType type = IrType::ptr(1u, name, static_cast<uint32_t>(len));
      assert(env.add_constraint(name, type, TypeSource::USER_CONTEXT, i));
    }

    const size_t before_used = aliased.used();
    IrTypeMap map{};
    assert(propagate_ssa_types(fn, env, aliased, aliased, &map) == HEX_OK);
    assert(map.unique_count == count + 1u);
    assert(map.chunk_cap >= 2u);
    const size_t after_used = aliased.used();
    const uint32_t initial_chunk_cap = 1u + (count - 1u) / IrTypeMap::kChunkSize;
    const uint32_t num_chunks =
        (map.unique_count + IrTypeMap::kChunkSize - 1u) >> IrTypeMap::kChunkShift;
    const size_t expected_persistent =
        static_cast<size_t>(count) * sizeof(uint32_t) +
        static_cast<size_t>(count) * sizeof(TypeSource) +
        static_cast<size_t>(initial_chunk_cap) * sizeof(IrType*) +
        static_cast<size_t>(num_chunks) * IrTypeMap::kChunkSize * sizeof(IrType) +
        ((num_chunks > initial_chunk_cap)
             ? (static_cast<size_t>(num_chunks) * sizeof(IrType*))
             : 0u);
    // Allow alignment padding for the persistent allocations, while strictly rejecting
    // retention of solver scratch intermediates (hash_buckets alone is 2048 B, plus
    // per-value tables > 5 KiB for both counts).
    constexpr size_t kMaxAlignSlack = 256u;
    const size_t retained = after_used - before_used;
    assert(retained >= expected_persistent);
    assert(retained <= expected_persistent + kMaxAlignSlack);

    // Simulate downstream run_ir_c_backend allocating and scribbling over the same arena.
    uint8_t* clobber = aliased.alloc<uint8_t>(256u * 1024u);
    assert(clobber != nullptr);
    memset(clobber, 0xA5, 256u * 1024u);

    for (uint32_t i = 0u; i < count; ++i) {
      char name[32];
      const int len = snprintf(name, sizeof(name), "alias_t_%u", i);
      const IrType got = map.type_of(i);
      const IrType expected = IrType::ptr(1u, name, static_cast<uint32_t>(len));
      assert(got.equals(expected));
      assert(got.is_const == 0u);
    }
    ++g_checks;
  }
}

void test_sdiv_udiv_does_not_narrow_wider_read_operand() {
  using namespace hex::decompiler::ir;
  TypeEnv env;
  env.reset();
  // Positive control: 64-bit OP_CALL result read by both 32-bit OP_SDIV (low
  // 32 bits) and a 64-bit load address (full 64 bits) must NOT be narrowed to
  // int32_t; it must keep pointer type.
  {
    SsaHarness h;
    IrInst insts[4]{};
    for (auto& in : insts) { in.src0 = kNoVal; in.src1 = kNoVal; in.src2 = kNoVal; }
    insts[0].op = OP_CALL;
    insts[0].width = 64u;
    insts[0].reg_class = REG_CLASS_GP;
    insts[1].op = OP_CONST;
    insts[1].width = 32u;
    insts[1].imm = 100u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[2].op = OP_SDIV;
    insts[2].width = 32u;
    insts[2].src0 = 1u;
    insts[2].src1 = 0u;
    insts[2].reg_class = REG_CLASS_GP;
    insts[3].op = OP_MEM_LOAD;
    insts[3].width = 32u;
    insts[3].mem_bytes = 4u;
    insts[3].src0 = 0u;
    insts[3].reg_class = REG_CLASS_GP;

    SsaFunction fn{};
    fn.insts = insts;
    fn.num_insts = 4u;
    fn.num_blocks = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
    const IrType t0 = map.type_of(0u);
    assert(t0.kind == TypeKind::PTR);
    const IrType t2 = map.type_of(2u);
    assert(t2.kind == TypeKind::INT_N && t2.bit_width == 32u);
    ++g_checks;
  }
  // Negative control: 64-bit OP_CALL result ONLY read by 32-bit OP_SDIV (no
  // wider read) is still inferred as int32_t.
  {
    SsaHarness h;
    IrInst insts[3]{};
    for (auto& in : insts) { in.src0 = kNoVal; in.src1 = kNoVal; in.src2 = kNoVal; }
    insts[0].op = OP_CALL;
    insts[0].width = 64u;
    insts[0].reg_class = REG_CLASS_GP;
    insts[1].op = OP_CONST;
    insts[1].width = 32u;
    insts[1].imm = 100u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[2].op = OP_SDIV;
    insts[2].width = 32u;
    insts[2].src0 = 1u;
    insts[2].src1 = 0u;
    insts[2].reg_class = REG_CLASS_GP;

    SsaFunction fn{};
    fn.insts = insts;
    fn.num_insts = 3u;
    fn.num_blocks = 1u;

    IrTypeMap map{};
    assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
    const IrType t0 = map.type_of(0u);
    assert(t0.kind == TypeKind::INT_N && t0.bit_width == 32u);
    ++g_checks;
  }
}

void test_integer_fp_conversion_preserves_shared_carrier_width() {
  using namespace hex::decompiler::ir;
  TypeEnv env;
  env.reset();
  const IrOp conversions[] = {OP_FP_SCVTF, OP_FP_UCVTF};
  for (const IrOp conversion : conversions) {
    for (const uint32_t input_width : {32u, 64u}) {
      SsaHarness h;
      IrInst insts[4]{};
      for (auto& in : insts) { in.src0 = kNoVal; in.src1 = kNoVal; in.src2 = kNoVal; }
      insts[0].op = OP_CALL;
      insts[0].width = 64u;
      insts[0].reg_class = REG_CLASS_GP;
      insts[1].op = OP_CONST;
      insts[1].width = 32u;
      insts[1].imm = 100u;
      insts[1].reg_class = REG_CLASS_GP;
      insts[2].op = conversion == OP_FP_SCVTF ? OP_SDIV : OP_UDIV;
      insts[2].width = 32u;
      insts[2].src0 = 1u;
      insts[2].src1 = 0u;
      insts[2].reg_class = REG_CLASS_GP;
      insts[3].op = conversion;
      insts[3].width = 32u;
      insts[3].imm = input_width;
      insts[3].src0 = 0u;
      insts[3].reg_class = REG_CLASS_VEC;
      SsaFunction fn{};
      fn.insts = insts;
      fn.num_insts = 4u;
      fn.num_blocks = 1u;
      IrTypeMap map{};
      assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
      const TypeKind kind = conversion == OP_FP_SCVTF ? TypeKind::INT_N : TypeKind::UINT_N;
      assert(is_kind(map, 0u, kind, input_width));
      assert(is_kind(map, 2u, kind, 32u));
      assert(is_kind(map, 3u, TypeKind::FLOAT, 32u));
      ++g_checks;
    }
  }
}

void test_right_shift_does_not_narrow_shared_address() {
  using namespace hex::decompiler::ir;
  TypeEnv env;
  env.reset();
  const IrOp shifts[] = {OP_ASR, OP_LSR};
  for (const IrOp shift : shifts) {
    for (const bool address_use : {false, true}) {
      SsaHarness h;
      IrInst insts[4]{};
      for (auto& in : insts) { in.src0 = kNoVal; in.src1 = kNoVal; in.src2 = kNoVal; }
      insts[0].op = OP_CALL;
      insts[0].width = 64u;
      insts[0].reg_class = REG_CLASS_GP;
      insts[1].op = OP_CONST;
      insts[1].width = 32u;
      insts[1].imm = 1u;
      insts[1].reg_class = REG_CLASS_GP;
      insts[2].op = shift;
      insts[2].width = 32u;
      insts[2].src0 = 0u;
      insts[2].src1 = 1u;
      insts[2].reg_class = REG_CLASS_GP;
      insts[3].op = OP_MEM_LOAD;
      insts[3].width = 32u;
      insts[3].mem_bytes = 4u;
      insts[3].src0 = 0u;
      insts[3].reg_class = REG_CLASS_GP;
      SsaFunction fn{};
      fn.insts = insts;
      fn.num_insts = address_use ? 4u : 3u;
      fn.num_blocks = 1u;
      IrTypeMap map{};
      assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
      const TypeKind kind = shift == OP_ASR ? TypeKind::INT_N : TypeKind::UINT_N;
      if (address_use) {
        assert(map.type_of(0u).kind == TypeKind::PTR);
      } else {
        assert(is_kind(map, 0u, kind, 32u));
      }
      assert(is_kind(map, 2u, kind, 32u));
      ++g_checks;
    }
  }
}

void test_neg_does_not_narrow_shared_fp_conversion_input() {
  // Regression PR #10014 review (ir_ssa_types.cpp:812): NEG W of a call result
  // that SCVTF S, X also reads must keep the carrier int64_t (0x100000000 ->
  // 4294967296.0f, not 0.0f). Negative control: a NEG-only use still narrows.
  using namespace hex::decompiler::ir;
  TypeEnv env;
  env.reset();
  for (const bool wide_use : {false, true}) {
    SsaHarness h;
    IrInst insts[3]{};
    for (auto& in : insts) { in.src0 = kNoVal; in.src1 = kNoVal; in.src2 = kNoVal; }
    insts[0].op = OP_CALL;
    insts[0].width = 64u;
    insts[0].reg_class = REG_CLASS_GP;
    insts[1].op = OP_NEG;
    insts[1].width = 32u;
    insts[1].src0 = 0u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[2].op = OP_FP_SCVTF;
    insts[2].width = 32u;
    insts[2].imm = 64u;
    insts[2].src0 = 0u;
    insts[2].reg_class = REG_CLASS_VEC;
    SsaFunction fn{};
    fn.insts = insts;
    fn.num_insts = wide_use ? 3u : 2u;
    fn.num_blocks = 1u;
    IrTypeMap map{};
    assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(is_kind(map, 0u, TypeKind::INT_N, wide_use ? 64u : 32u));
    assert(is_kind(map, 1u, TypeKind::INT_N, 32u));
    ++g_checks;
  }
}

// REG-SSA-MIXED-SIGN. LDR and LDRS* share a storage width but have
// different extension semantics. The storage type must not depend on order.
void test_mixed_integer_pointees() {
  struct Pair { uint32_t u, s; const char* elem; };
  for (const Pair& p : {Pair{0x39400001u, 0x39802002u, "uint8_t"},
                        Pair{0x79400001u, 0x79801002u, "uint16_t"},
                        Pair{0xB9400001u, 0xB9800802u, "uint32_t"}}) {
    for (bool reverse : {false, true}) {
      const uint32_t prog[] = {reverse ? p.s : p.u, reverse ? p.u : p.s,
                               0x8B010040u, enc_ret()};  // add x0, x2, x1
      SsaHarness h;
      h.build(prog, 4u);
      TypeEnv env;
      env.reset();
      IrTypeMap map{};
      assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
      assert(map.type_of(h.gp_param(0u)).equals(
          IrType::ptr(1u, p.elem, static_cast<uint32_t>(strlen(p.elem)))));
      ++g_checks;
    }
  }
}

// REG-SSA-FP-PARAM. Use ABI positions even for sparse live parameters.
// Explicit names take precedence and GP arguments use a separate namespace.
void test_implicit_vec_param_names() {
  const uint32_t prog[] = {enc_fadd_d(2u, 0u, 7u), enc_str_d(2u, 0u), enc_ret()};
  SsaHarness h;
  h.build(prog, 3u);
  TypeEnv env;
  env.reset();
  assert(env.add_dwarf_hint_cstr("fa1", "double"));
  assert(env.add_dwarf_hint_cstr("fa8", "double"));
  assert(env.add_dwarf_hint_cstr("a1", "double *"));
  IrTypeMap map{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
  for (uint32_t reg : {0u, 7u}) {
    assert(map.source_of(h.vec_param(reg)) == TypeSource::DWARF);
    assert(is_kind(map, h.vec_param(reg), TypeKind::DOUBLE));
  }
  assert(is_kind(map, h.gp_param(0u), TypeKind::PTR));
  env.reset();
  assert(env.add_dwarf_hint_cstr("fa8", "float"));
  const IrValueName names[] = {{h.vec_param(7u), "weight", 6u}};
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 1u;
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map, &cfg) == HEX_OK);
  assert(map.source_of(h.vec_param(7u)) == TypeSource::INFERRED);
  assert(is_kind(map, h.vec_param(7u), TypeKind::DOUBLE));
  ++g_checks;
}

void test_pr2_uniform_pointees_and_cmp_signedness() {
  // 1. Positive: uniform 32-bit aligned loads at +0 and +8 -> uint32_t*
  {
    const uint32_t prog[] = {
        0xB9400001u,  // ldr w1, [x0]
        0xB9400802u,  // ldr w2, [x0, #8]
        0x0B020020u,  // add w0, w1, w2
        enc_ret(),
    };
    SsaHarness h;
    h.build(prog, 4u);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    const uint32_t x0 = h.gp_param(0u);
    assert(is_kind(map, x0, TypeKind::PTR) && map.type_of(x0).ptr_depth == 1u);
    assert(strncmp(map.type_of(x0).name, "uint32_t", 8u) == 0 && map.type_of(x0).name_len == 8u);
    ++g_checks;
  }
  // 2. Negative: heterogeneous derefs (u32 at +0, u64 at +8) must remain unnamed void*
  {
    const uint32_t prog[] = {
        0xB9400001u,  // ldr w1, [x0]
        0xF9400402u,  // ldr x2, [x0, #8]
        0x8B010040u,  // add x0, x2, x1
        enc_ret(),
    };
    SsaHarness h;
    h.build(prog, 4u);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    const uint32_t x0 = h.gp_param(0u);
    assert(is_kind(map, x0, TypeKind::PTR) && map.type_of(x0).ptr_depth == 1u);
    assert(map.type_of(x0).name_len == 0u);
    ++g_checks;
  }
  // 3. Negative: unaligned 32-bit deref at +2 (ldur w1, [x0, #2]) must remain unnamed void*
  {
    const uint32_t prog[] = {
        0xB8402000u,  // ldur w0, [x0, #2]
        enc_ret(),
    };
    SsaHarness h;
    h.build(prog, 2u);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    const uint32_t x0 = h.gp_param(0u);
    assert(is_kind(map, x0, TypeKind::PTR) && map.type_of(x0).ptr_depth == 1u);
    assert(map.type_of(x0).name_len == 0u);
    ++g_checks;
  }
  // 4. Positive: signed OP_FLAG_SUB comparison (cmp w0, w1; b.lt) infers int32_t
  {
    const uint32_t prog[] = {
        0x6B01001Fu,  // cmp w0, w1
        0x5400006Bu,  // b.lt +12
        0x52800020u,  // mov w0, #1
        enc_ret(),
        0x52800000u,  // mov w0, #0
        enc_ret(),
    };
    SsaHarness h;
    h.build(prog, 6u);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    const uint32_t x0 = h.gp_param(0u);
    const uint32_t x1 = h.gp_param(1u);
    assert(is_kind(map, x0, TypeKind::INT_N, 32u));
    assert(is_kind(map, x1, TypeKind::INT_N, 32u));
    ++g_checks;
  }
  // 5. Negative: 32-bit signed cmp on an operand also read at 64-bit must NOT narrow to int32_t
  {
    const uint32_t prog[] = {
        0x6B01001Fu,  // cmp w0, w1
        0x9A81B000u,  // csel x0, x0, x1, lt  (64-bit read of x0 and x1!)
        enc_ret(),
    };
    SsaHarness h;
    h.build(prog, 3u);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    const uint32_t x0 = h.gp_param(0u);
    assert(!is_kind(map, x0, TypeKind::INT_N, 32u));
    ++g_checks;
  }
}

// REG-SPILL-FLAG-EVIDENCE: a successful low-memory solve must not
// interpret an unavailable terminator flag table as equality-only B.EQ.
// CMP w2,w1; B.LO and SDIV w0,w2,w1 disagree about the untouched spill.
// Find the minimum successful arena for this build rather than hardcoding
// a platform-specific byte count. Returning HEX_ERR_OOM is never a pass.
void test_spill_sign_budget_conflict() {
  const uint32_t words[] = {0xd10043ffu, 0xb9000fe0u, 0xb9400fe2u, 0x6b01005fu,
      0x54000063u, 0x1ac10c40u, 0x14000002u, 0x52800000u, 0x910043ffu, 0xd65f03c0u};
  SsaHarness h;
  h.build(words, 10u);
  const uint32_t arg = h.gp_param(0u);
  auto solve = [&](size_t bytes) {
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    h.result.init_fixed(h.result_buf.data(), h.result_buf.size());
    h.scratch.init_fixed(h.scratch_buf.data(), bytes);
    const HexStatus st = propagate_ssa_types(h.fn, env, h.result, h.scratch, &map);
    if (st == HEX_ERR_OOM) return false;
    assert(st == HEX_OK);
    assert(is_kind(map, arg, TypeKind::UINT_N, 32u));
    return true;
  };
  size_t lo = 1u, hi = h.scratch_buf.size();
  assert(!solve(lo));
  assert(solve(hi));
  while (hi - lo > 1u) {
    const size_t mid = lo + (hi - lo) / 2u;
    if (solve(mid)) hi = mid;
    else lo = mid;
  }
  assert(solve(hi));
  assert(hi + h.fn.num_insts <= h.scratch_buf.size());
  assert(solve(hi + h.fn.num_insts));
  ++g_checks;
}

// REG-NARROW-SIGNED-SPILL: GCC -O0 signed char / short division
// sign-extending the exact entry spill before arithmetic proves a signed
// interpretation of that narrow carrier. A signed result after modular
// arithmetic alone cannot prove input signedness.
void test_narrow_signed_spills() {
  const uint32_t sign8[] = {0xd10043ffu,0x39003fe0u,0x39003be1u,0x39c03fe1u,
      0x39c03be0u,0x1ac00c20u,0x910043ffu,0xd65f03c0u};
  const uint32_t sign16[] = {0xd10043ffu,0x79001fe0u,0x79001be1u,0x79c01fe1u,
      0x79c01be0u,0x1ac00c20u,0x910043ffu,0xd65f03c0u};
  const uint32_t extend8[] = {0xd10043ffu,0x39003fe0u,0x39403fe0u,0x13001c00u,
      0x910043ffu,0xd65f03c0u};
  const uint32_t ambiguous8[] = {0xd10043ffu,0x39003fe0u,0x39003be1u,0x39403fe1u,
      0x39403be0u,0x0b000020u,0x12001c00u,0x13001c00u,0x910043ffu,0xd65f03c0u};
  auto check = [&](const uint32_t* words,uint32_t count,TypeKind kind,uint16_t width,unsigned n) {
    SsaHarness h;
    h.build(words,count);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn,env,h.result,h.scratch,&map)==HEX_OK);
    for(unsigned r=0;r<n;++r) assert(is_kind(map,h.gp_param(r),kind,width));
    ++g_checks;
  };
  check(sign8,8u,TypeKind::INT_N,8u,2u);
  check(sign16,8u,TypeKind::INT_N,16u,2u);
  check(extend8,6u,TypeKind::INT_N,8u,1u);
  check(ambiguous8,10u,TypeKind::UINT_N,8u,2u);
  const uint32_t wider8[] = {0xd10043ffu,0x39003fe0u,0x39803fe1u,0x8b010000u,
      0x910043ffu,0xd65f03c0u};
  const uint32_t wider16[] = {0xd10043ffu,0x79001fe0u,0x79801fe1u,0x8b010000u,
      0x910043ffu,0xd65f03c0u};
  const uint32_t ptr8[] = {0xd10043ffu,0x39003fe0u,0x39803fe1u,0xf9400000u,
      0x8b010000u,0x910043ffu,0xd65f03c0u};
  const uint32_t overlap16[] = {0xd10043ffu,0x79001fe0u,0x39003fe1u,0x79c01fe0u,
      0x910043ffu,0xd65f03c0u};
  const uint32_t mixed8[] = {0xd10043ffu,0x39003fe0u,0x39c03fe1u,0x39403fe2u,
      0x6b02003fu,0x5400006bu,0x13001c40u,0x14000002u,0x53001c20u,
      0x910043ffu,0xd65f03c0u};
  auto inferred = [&](const uint32_t* words, uint32_t count) {
    SsaHarness h;
    h.build(words,count);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn,env,h.result,h.scratch,&map)==HEX_OK);
    return map.type_of(h.gp_param(0u));
  };
  // Never narrow an independently full-width value, including an address.
  const auto w8 = inferred(wider8,6u), w16 = inferred(wider16,6u);
  assert(w8.is_unknown() || w8.bit_width == 64u);
  assert(w16.is_unknown() || w16.bit_width == 64u);
  assert(inferred(ptr8,7u).kind == TypeKind::PTR);
  assert(inferred(overlap16,6u).kind == TypeKind::UINT_N);
  assert(inferred(mixed8,11u).kind == TypeKind::UINT_N);
  const uint32_t mix_load8[] = {0xd10043ffu,0x39003fe0u,0x39403fe0u,
      0x39c03fe1u,0x0b010000u,0x910043ffu,0xd65f03c0u};
  const uint32_t mix_load16[] = {0xd10043ffu,0x79001fe0u,0x79401fe0u,
      0x79c01fe1u,0x0b010000u,0x910043ffu,0xd65f03c0u};
  assert(inferred(mix_load8,7u).kind == TypeKind::UINT_N);
  assert(inferred(mix_load16,7u).kind == TypeKind::UINT_N);
  // Unlike sign interpretation, the source declaration is not encoded.
  // GCC emits identical STRB/LDRSB or STRH/LDRSH for signed inputs and
  // unsigned inputs explicitly converted to signed. Respect metadata.
  for (auto width : {8u, 16u}) {
    UserDecompileContext uctx{};
    uctx.reset();
    const char* type = width == 8u ? "uint8_t" : "uint16_t";
    assert(uctx.add_var_type("a1", 2u, type, static_cast<uint32_t>(strlen(type))) == HEX_OK);
    SsaHarness h;
    h.build(width == 8u ? sign8 : sign16, 8u);
    TypeEnv env;
    env.reset();
    env.attach_user_context(&uctx);
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(is_kind(map, h.gp_param(0u), TypeKind::UINT_N, static_cast<uint16_t>(width)));
    assert(map.source_of(h.gp_param(0u)) == TypeSource::USER_CONTEXT);
    assert(is_kind(map, h.gp_param(1u), TypeKind::INT_N, static_cast<uint16_t>(width)));
  }
  ++g_checks;
}


// REG-SSA-INDEXED-PARAM. HumanEval-Decompile he-000 compiled with AArch64
// GCC 14.2.0. At O2 X0 and X0-4 both feed LDR S,[base,index,LSL #2].
// At O0 X0 reaches both ADDs via the same entry block spill and two reloads.
void test_indexed_param_layout() {
  const uint32_t optimized[] = {
      0x7100003fu, 0x5400022du, 0xd1001004u, 0xd2800023u, 0x6b03003fu, 0x540001adu,
      0xbc63789fu, 0xaa0303e2u, 0xbc62781eu, 0x91000442u, 0x7ebed7feu, 0x1e2023d0u,
      0x54000104u, 0x6b02003fu, 0x54ffff4cu, 0x91000463u, 0x6b03003fu, 0x54fffeacu,
      0x52800000u, 0xd65f03c0u, 0x52800020u, 0xd65f03c0u,
  };
  const uint32_t signed_index[] = {
      0x7100003fu, 0x540002cdu, 0x93407c25u, 0xd2800023u, 0xd1001004u, 0x6b03003fu,
      0x5400026du, 0xbc63789eu, 0xaa0303e2u, 0xbc62781fu, 0x7ebfd7dfu, 0x1e2023f0u,
      0x540001e4u, 0x91000442u, 0x6b02003fu, 0x54ffff4cu, 0x91000462u, 0xeb05007fu,
      0x54000060u, 0xaa0203e3u, 0x17fffff1u, 0x52800000u, 0x14000006u, 0x52800000u,
      0x14000004u, 0x52800000u, 0x14000002u, 0x52800020u, 0xd65f03c0u,
  };
  const uint32_t spilled[] = {
      0xd10083ffu, 0xf90007e0u, 0xb90007e1u, 0xbd0003e0u, 0xb9001fffu, 0x14000021u,
      0xb9401fe0u, 0x11000400u, 0xb9001be0u, 0x14000016u, 0xb9801fe0u, 0xd37ef400u,
      0xf94007e1u, 0x8b000020u, 0xbd40001eu, 0xb9801be0u, 0xd37ef400u, 0xf94007e1u,
      0x8b000020u, 0xbd40001fu, 0x1e3f3bdfu, 0x1e20c3ffu, 0xbd4003feu, 0x1e3f23d0u,
      0x5400004cu, 0x14000003u, 0x52800020u, 0x14000010u, 0xb9401be0u, 0x11000400u,
      0xb9001be0u, 0xb9401be1u, 0xb94007e0u, 0x6b00003fu, 0x54fffd0bu, 0xb9401fe0u,
      0x11000400u, 0xb9001fe0u, 0xb9401fe1u, 0xb94007e0u, 0x6b00003fu, 0x54fffbabu,
      0x52800000u, 0x910083ffu, 0xd65f03c0u,
  };
  auto inspect = [](const uint32_t* words, uint32_t count, bool expect_float) {
    SsaHarness h;
    h.build(words, count);
    TypeEnv env;
    env.reset();
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    const uint32_t param = h.gp_param(0);
    if (expect_float) {
      assert(map.type_of(param).equals(IrType::ptr(1u, "float", 5u)));
      assert(map.source_of(param) == TypeSource::INFERRED);
      assert(env.resolve("a1").equals(map.type_of(param)));
      assert(map.type_of(h.gp_param(1)).kind != TypeKind::PTR);
    } else {
      assert(map.type_of(param).kind != TypeKind::PTR);
    }
    ++g_checks;
  };
  inspect(optimized, sizeof(optimized) / 4u, true);
  inspect(spilled, sizeof(spilled) / 4u, true);
  inspect(signed_index, sizeof(signed_index) / 4u, true);

  // Keep both stores live even for the rejected mixed-width case.
  constexpr uint32_t str_s = 0xbc217800u;  // str s0,[x0,x1,lsl #2]
  const uint32_t tagged[] = {str_s, 0xb2400000u, enc_ret()};  // orr x0,x0,#1
  const uint32_t integer[] = {str_s, enc_add_x_reg(0, 0, 2), enc_ret()};
  const uint32_t mixed[] = {str_s, 0xfc227800u, enc_ret()};  // str d0,[x0,x2,lsl #3]
  const uint32_t unaligned[] = {enc_add_x_imm(0, 0, 2), str_s, enc_ret()};
  const uint32_t wrong_scale[] = {0x8b010c02u, enc_str_s(0, 2), enc_ret()}; // x0+(x1<<3)
  const uint32_t narrow[] = {0x0b010802u, enc_str_s(0, 2), enc_ret()}; // w0+(w1<<2)
  const uint32_t escape[] = {str_s, enc_bl(64), enc_ret()};
  for (auto words : {tagged, integer, mixed, unaligned, wrong_scale, narrow, escape})
    inspect(words, 3u, false);
  uint32_t overlap[sizeof(spilled) / 4u];
  memcpy(overlap, spilled, sizeof(spilled));
  overlap[2] = enc_str_w(1, 31, 12);  // overwrite high half of saved X0
  inspect(overlap, sizeof(overlap) / 4u, false);

  SsaHarness h;
  h.build(optimized, sizeof(optimized) / 4u);
  TypeEnv env;
  env.reset();
  assert(env.add_dwarf_hint_cstr("a1", "uint64_t"));
  IrTypeMap map{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
  assert(map.source_of(h.gp_param(0)) == TypeSource::DWARF && map.indexed_gp_mask == 0u);
  assert(map.type_of(h.gp_param(0)).kind == TypeKind::UINT_N);

  // A full X1 with only bit 62 set has byte displacement 0, not
  // 2^62 float elements. Exercise the production solver AND printer.
  const uint32_t shifted[] = {0xbc617800u, enc_ret()};  // ldr s0,[x0,x1,lsl #2]
  for (auto mode : {sir::IrV2OutputIntent::Display, sir::IrV2OutputIntent::Recompile}) {
    SsaHarness render;
    sir::IrV2Inputs in{};
    in.words = shifted;
    in.word_count = 2;
    in.base_addr = kBase;
    in.name = "indexed";
    in.name_len = 7;
    in.output_intent = mode;
    sir::IrV2Result result{};
    assert(sir::decompile_arm64_ir_v2(render.result, render.ssa_arena, in, &result) == HEX_OK);
    assert(strstr(result.text, "indexed(float* a1, uint64_t a2)") != nullptr);
    assert(strstr(result.text, "(uint64_t)a1 + (a2 << 2)") != nullptr);
    assert(strstr(result.text, "a1[") == nullptr);
    ++g_checks;

    // One recovered pointer, two independent index domains. The SXTW
    // access can use a signed subscript. The full X1 access must still
    // wrap to zero displacement for X1 = 1<<61 (REG-SSA-INDEXED-PARAM).
    const uint32_t mixed_indices[] = {
        0xf861d802u,  // ldr x2,[x0,w1,sxtw #3]
        0xf8617803u,  // ldr x3,[x0,x1,lsl #3]
        enc_add_x_reg(0, 2, 3), enc_ret(),
    };
    in.words = mixed_indices;
    in.word_count = 4;
    assert(sir::decompile_arm64_ir_v2(render.result, render.ssa_arena, in, &result) == HEX_OK);
    assert(strstr(result.text, "uint64_t* a1") != nullptr);
    assert(strstr(result.text, "a1[(int32_t)a2]") != nullptr);
    assert(strstr(result.text, "(uint64_t)a1 + ((uint64_t)a2 << 3)") != nullptr);
    ++g_checks;
  }
}

// REG-SSA-LAYOUT-LINK. AArch64 GCC 14.2 O2 linked-lists.c. Keep the five
// distinct loads and the +40 backedge observation, without inferring a
// five-element array, a final struct size or a cross-image type identity.
void test_linked_layout() {
  const uint32_t sum[] = {
      0xa9400801u, 0x8b020021u, 0xa9410c02u, 0x8b020021u, 0xf9401002u, 0x8b030020u,
      0x8b020000u, 0xd65f03c0u,
  };
  const uint32_t compute[] = {
      0xa9be7bfdu, 0x910003fdu, 0xa90153f3u, 0xb40001c0u, 0xaa0003f3u, 0xd2800014u,
      0xd503201fu, 0xd503201fu, 0xaa1303e0u, 0x97ffffefu, 0xf9401673u, 0x8b000294u,
      0xb5ffff93u, 0xaa1403e0u, 0xa94153f3u, 0xa8c27bfdu, 0xd65f03c0u, 0xd2800014u,
      0xaa1403e0u, 0xa94153f3u, 0xa8c27bfdu, 0xd65f03c0u,
  };
  auto collect = [](const uint32_t* words, uint32_t count, uint64_t base,
                    const sir::SsaDataLayout* callee = nullptr) {
    SsaHarness h;
    assert(build_and_optimize_arm64_ssa(h.ssa_arena, words, count, base, nullptr, &h.fn) == HEX_OK);
    TypeEnv env;
    env.reset();
    sir::SsaLayoutAnalysis layouts{};
    layouts.callees = callee;
    layouts.callee_count = callee ? 1u : 0u;
    env.layouts = &layouts;
    IrTypeMap map{};
    assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(layouts.result.complete);
    return layouts.result;
  };
  auto fields = collect(sum, sizeof(sum) / 4u, 0x860u);
  assert(fields.count == 5);
  const auto linked = collect(compute, sizeof(compute) / 4u, 0x880u, &fields);
  assert(linked.count == 6);
  uint32_t offsets = 0;
  for (uint32_t i = 0; i < linked.count; ++i) {
    const auto& f = linked.accesses[i];
    assert(!f.write && !f.stride && f.bytes == 8u && f.gp == 0u);
    assert(f.offset >= 0 && f.offset <= 40 && f.offset % 8 == 0);
    assert(f.self_link == (f.offset == 40));
    if (f.self_link) assert(f.function == 0x880u && f.pc == 0x8a8u);
    else assert(f.function == 0x860u && f.call_pc == 0x8a4u);
    offsets |= 1u << (f.offset / 8);
  }
  assert(offsets == 63u);
  fields.abi = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  assert(collect(compute, sizeof(compute) / 4u, 0x880u, &fields).count == 1u);
  fields.abi = hex::abi::Arm64AbiVariant::AAPCS64;
  fields.function += 4;
  assert(collect(compute, sizeof(compute) / 4u, 0x880u, &fields).count == 1u);
  const uint32_t store[] = {0xbc217800u, enc_ret()};
  const auto writes = collect(store, 2u, kBase);
  assert(writes.count == 1u && writes.accesses[0].write && writes.accesses[0].stride == 4u);
  ++g_checks;
}

// REG-SSA-LOOP-INDEX. cbz x2,exit / strb w3,[x0,w1,uxtw] / add w1,w1,#1
// / subs x2,x2,#1 / b.ne loop / exit: ret. X0 is used only as a byte base.
void test_loop_index() {
  const uint32_t words[] = {
      enc_cbz_x(2, 5), 0x38214803u, 0x11000421u, 0xf1000442u, 0x54ffffa1u, enc_ret(),
  };
  SsaHarness h;
  h.build(words, 6);
  TypeEnv env{};
  IrTypeMap map{};
  assert(propagate_ssa_types(h.fn, env, h.result, h.scratch, &map) == HEX_OK);
  assert(map.type_of(h.gp_param(0)).equals(IrType::ptr(1u, "uint8_t", 7u)));
  ++g_checks;
}

// REG-SSA-LOOP-INDEX. Compare actual A64 SSA before and after the read-only
// analysis, including memory tokens and branches that skip all iterations.
void test_loop_index_layout() {
  using Ext = sir::SsaLoopIndex::Extension;
  auto inspect = [](const uint32_t* words, uint32_t count, bool byte_base, bool complete = true) {
    SsaHarness h;
    h.build(words, count);
    auto& fn = h.fn;
    if (!complete) fn.loops.complete = 0;
    std::vector<uint8_t> insts(fn.num_insts * sizeof(IrInst));
    std::vector<uint8_t> terms(fn.num_blocks * sizeof(sir::BlockTerm));
    memcpy(insts.data(), fn.insts, insts.size());
    memcpy(terms.data(), fn.terms, terms.size());
    TypeEnv env{};
    sir::SsaLayoutAnalysis layouts{};
    env.layouts = &layouts;
    IrTypeMap map{};
    assert(propagate_ssa_types(fn, env, h.result, h.scratch, &map) == HEX_OK);
    assert(map.type_of(h.gp_param(0)).equals(IrType::ptr(1u, "uint8_t", 7u)) == byte_base);
    assert(memcmp(insts.data(), fn.insts, insts.size()) == 0);
    assert(memcmp(terms.data(), fn.terms, terms.size()) == 0);
    const auto& out = layouts.result;
    assert(out.complete);
    for (uint32_t i = 0; i < out.count; ++i) {
      const auto& index = out.accesses[i].index;
      assert(index.header == 1u && index.initial == h.gp_param(1));
      assert(h.live(index.phi) && fn.insts[index.phi].op == sir::OP_PHI);
      assert(fn.insts[index.phi].slot == 1u && fn.insts[index.phi].block == index.header);
    }
    ++g_checks;
    return out;
  };
  // LDRB then STRB. UINT32_MAX + 1 wraps before UXTW on the next access.
  const uint32_t copy[] = {enc_cbz_x(2, 6), 0x38614804u, 0x38214804u, 0x11000421u,
                           0xf1000442u, 0x54ffff81u, enc_ret()};
  const auto pair = inspect(copy, 7, true);
  assert(pair.count == 2u);
  for (uint32_t i = 0; i < 2; ++i) {
    const auto& f = pair.accesses[i];
    assert(f.index.extension == Ext::Uxtw && f.index.bits == 32u && f.index.step == 1);
    assert(f.bytes == 1 && f.stride == 1 && f.nominal_step_bytes() == 1);
    assert(f.pc == kBase + (f.write ? 8u : 4u));
  }
  assert(pair.accesses[0].write != pair.accesses[1].write);
  // SXTW with a second exit before SUB W1,W1,#1.
  const uint32_t reverse[] = {enc_cbz_x(2, 6), 0x3821c803u, 0x34000083u, 0x51000421u,
                              0xf1000442u, 0x54ffff81u, enc_ret()};
  const auto desc = inspect(reverse, 7, true);
  assert(desc.count == 1 && desc.accesses[0].index.extension == Ext::Sxtw);
  assert(desc.accesses[0].index.bits == 32u && desc.accesses[0].nominal_step_bytes() == -1);
  // X1 advances by three. The byte scale, storage width and step are independent.
  uint32_t words[] = {enc_cbz_x(2, 5), 0xb8217803u, enc_add_x_imm(1, 1, 3),
                      0xf1000442u, 0x54ffffa1u, enc_ret(), enc_ret()};
  const auto scaled = inspect(words, 6, false);
  assert(scaled.count == 1 && scaled.accesses[0].index.extension == Ext::None);
  const auto& f = scaled.accesses[0];
  assert(f.index.bits == 64 && f.index.step == 3 && f.bytes == 4 && f.stride == 4);
  assert(f.nominal_step_bytes() == 12);
  words[1] = 0x38216803u;  // STRB [X0,X1] with gaps
  assert(inspect(words, 6, false).accesses[0].index.step == 3);
  words[2] = enc_add_x_imm(1, 1, 1);
  assert(inspect(words, 6, true).count == 1);
  assert(inspect(words, 6, false, false).count == 0);  // incomplete loop discovery
  for (auto mode : {sir::IrV2OutputIntent::Display, sir::IrV2OutputIntent::Recompile}) {
    SsaHarness render;
    sir::IrV2Inputs in{};
    in.words = words;
    in.word_count = 6;
    in.base_addr = kBase;
    in.name = "walk";
    in.name_len = 4;
    in.output_intent = mode;
    sir::IrV2Result result{};
    assert(sir::decompile_arm64_ir_v2(render.result, render.ssa_arena, in, &result) == HEX_OK);
    assert(strstr(result.text, "walk(uint8_t* a1, uint64_t a2") != nullptr);
    assert(strstr(result.text, "(uint64_t)a1 + ") != nullptr);
    assert(strstr(result.text, "a1[") == nullptr);
    const uint32_t uxtw[] = {enc_cbz_x(2, 5), 0x38214803u, 0x11000421u,
                             0xf1000442u, 0x54ffffa1u, enc_ret()};
    in.words = uxtw;
    SsaHarness wrender;
    assert(sir::decompile_arm64_ir_v2(wrender.result, wrender.ssa_arena, in, &result) == HEX_OK);
    assert(strstr(result.text, "walk(uint8_t* a1, uint32_t a2") != nullptr);
    assert(strstr(result.text, "a1[") != nullptr);
  }
  words[2] = 0x11000421u;  // W update cannot describe a first full X access.
  assert(inspect(words, 6, false).count == 0);
  words[1] = 0xb8214803u;  // STR W3,[X0,W1,UXTW] overlaps successive words.
  const auto overlap = inspect(words, 6, false);
  assert(overlap.count == 1 && overlap.accesses[0].bytes == 4);
  assert(overlap.accesses[0].nominal_step_bytes() == 1);
  words[1] = 0x38214803u;
  words[2] = 0x0b030021u;  // ADD W1,W1,W3 has a variable step.
  assert(inspect(words, 6, false).count == 0);
  words[2] = 0x11000441u;  // ADD W1,W2,#1 updates from a different PHI.
  assert(inspect(words, 6, false).count == 0);
  words[2] = 0x11000421u;
  words[5] = enc_bl(64);  // X0 escapes in a call snapshot.
  assert(inspect(words, 7, false).count == 0);
}

void test_invalid_and_empty() {
  TypeEnv env;
  env.reset();
  SsaHarness h;
  SsaFunction empty{};
  assert(propagate_ssa_types(empty, env, h.result, h.scratch, nullptr) == HEX_ERR_INVALID_ARG);
  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ssa_types(empty, env, h.result, h.scratch, &map, nullptr, &stats) == HEX_OK);
  assert(map.value_count == 0u && stats.converged == 1u);
  ++g_checks;
}

}  // namespace

int main(void) {
  test_atomic_address_is_not_narrowed_by_w_view();
  test_user_context_seed_propagation();
  test_narrow_store_of_copy();
  test_narrow_store_of_computed_value();
  test_pointer_load_width_and_offset();
  test_fp_return_type_not_applied_to_x0();
  test_til_call_from_call_site_meta();
  test_long_call_symbol_til_lookup();
  test_phi_join_and_bidirectional_propagation();
  test_memory_phi_is_not_a_value_join();
  test_nested_phi_concrete_width_floor();
  test_pointer_offset_and_mem_ops();
  test_type_conflict_diagnostics();
  test_unmounted_til_degradation();
  test_work_budget_cap();
  test_load_makes_base_pointer();
  test_fp_ops();
  test_global_and_indirect_call();
  test_unknown_op_stays_unknown();
  test_call_clobber_stays_unknown();
  test_two_run_determinism();
  test_til_mixed_abi_frexp_and_returns();
  test_til_fallback_honors_arm64_target_abi();
  test_neon_vec128_param_and_negative_guards();
  test_interned_types_grow_beyond_value_count();
  test_aliased_result_and_scratch_arena_compaction();
  test_sdiv_udiv_does_not_narrow_wider_read_operand();
  test_integer_fp_conversion_preserves_shared_carrier_width();
  test_right_shift_does_not_narrow_shared_address();
  test_neg_does_not_narrow_shared_fp_conversion_input();
  test_implicit_vec_param_names();
  test_mixed_integer_pointees();
  test_pr2_uniform_pointees_and_cmp_signedness();
  test_indexed_param_layout();
  test_linked_layout();
  test_loop_index();
  test_loop_index_layout();
  test_invalid_and_empty();
  test_narrow_signed_spills();
  test_spill_sign_budget_conflict();
  printf("test_ir_ssa_types_native: ALL PASS (%u checks)\n", g_checks);
  return 0;
}
