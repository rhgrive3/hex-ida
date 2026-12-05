#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <vector>

#include "../src/analysis/til_engine.hpp"
#include "../src/decompiler/ir/ir_type_env.hpp"
#include "../src/decompiler/ir/ir_types.hpp"
#include "../src/decompiler/user_context.hpp"
#include "../src/semantics/resident_ir.hpp"

namespace {

using hex::Arena;
using hex::decompiler::UserDecompileContext;
using hex::decompiler::ir::IrCallRetKind;
using hex::decompiler::ir::IrCallSiteMeta;
using hex::decompiler::ir::IrType;
using hex::decompiler::ir::IrTypeMap;
using hex::decompiler::ir::TypeEnv;
using hex::decompiler::ir::TypeKind;
using hex::decompiler::ir::TypePropConfig;
using hex::decompiler::ir::TypePropStats;
using hex::decompiler::ir::TypeSource;
using hex::decompiler::ir::propagate_ir_types;
using hex::ir::IrBlock;
using hex::ir::IrFunction;
using hex::ir::IrInst;
using hex::ir::kNone;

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
    h ^= b;
    h *= 0x01000193u;
  }
  return h;
}

// Build a single-symbol TIL blob for `double frexp(double x, int32_t* exp)` (or struct return).
uint32_t build_single_sig_til_blob(
    uint8_t* buf,
    uint32_t cap,
    const char* sym_name,
    HexTypeId ret_hid,
    uint8_t arity,
    const HexTypeId* param_hids) {
  memset(buf, 0, cap);
  const uint32_t sym_len = slen(sym_name);
  const char* type_name = "DummyStruct";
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

struct IrHarness {
  std::vector<uint8_t> persist_buf;
  std::vector<uint8_t> result_buf;
  std::vector<uint8_t> scratch_buf;
  Arena persist;
  Arena result;
  Arena scratch;
  IrFunction fn;
  std::vector<std::vector<uint32_t>> per_block_insts;

  IrHarness()
      : persist_buf(256 * 1024), result_buf(256 * 1024), scratch_buf(256 * 1024) {
    persist.init_fixed(persist_buf.data(), persist_buf.size());
    result.init_fixed(result_buf.data(), result_buf.size());
    scratch.init_fixed(scratch_buf.data(), scratch_buf.size());
    fn.init(&persist, 0u);
  }

  uint32_t add_block() {
    const uint32_t bid = static_cast<uint32_t>(fn.blocks.size());
    IrBlock blk{};
    blk.idom = kNone;
    blk.ipdom = kNone;
    blk.scc_id = bid;
    blk.loop_header = kNone;
    assert(fn.blocks.push_back(blk));
    assert(fn.reachable_mask.push_back(1u));
    per_block_insts.emplace_back();
    fn.header.block_count = static_cast<uint32_t>(fn.blocks.size());
    ++fn.reachable_count;
    return bid;
  }

  uint32_t alloc_val() { return fn.header.value_count++; }

  uint32_t add_inst(
      uint32_t block_id,
      uint16_t op,
      uint16_t flags,
      uint32_t ssa_dst,
      uint32_t ssa_a0,
      uint32_t ssa_a1 = kNone,
      uint32_t ssa_a2 = kNone) {
    const uint32_t id = static_cast<uint32_t>(fn.insts.size());
    IrInst ins{};
    ins.op = op;
    ins.flags = flags;
    ins.dst_val = ssa_dst;
    ins.arg0 = ssa_a0;
    ins.arg1 = ssa_a1;
    ins.arg2 = ssa_a2;
    ins.aux_offset = kNone;
    ins.origin_idx = id;
    assert(fn.insts.push_back(ins));
    assert(fn.inst_block.push_back(block_id));
    assert(fn.inst_ssa_dst.push_back(ssa_dst));
    assert(fn.inst_ssa_arg0.push_back(ssa_a0));
    assert(fn.inst_ssa_arg1.push_back(ssa_a1));
    assert(fn.inst_ssa_arg2.push_back(ssa_a2));
    per_block_insts[block_id].push_back(id);
    return id;
  }

  void finalize_ssa() {
    fn.block_inst_off.clear();
    fn.block_inst_ids.clear();
    uint32_t cursor = 0u;
    assert(fn.block_inst_off.push_back(0u));
    for (size_t b = 0; b < per_block_insts.size(); ++b) {
      fn.blocks[b].first_inst = cursor;
      fn.blocks[b].inst_count = static_cast<uint32_t>(per_block_insts[b].size());
      for (uint32_t iid : per_block_insts[b]) {
        assert(fn.block_inst_ids.push_back(iid));
        ++cursor;
      }
      assert(fn.block_inst_off.push_back(cursor));
    }
    fn.header.inst_count = static_cast<uint32_t>(fn.insts.size());
    fn.header.cfg_ready = 1u;
    fn.header.ssa_ready = 1u;
  }
};

void test_frexp_til_only_no_pollution() {
  assert(hex_type_arena_init() == HEX_OK);
  static uint8_t blob[1024];
  const HexTypeId f64 = hex_type_make(TIL_TYPE_F64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId i32_ptr = hex_type_make(TIL_TYPE_I32, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId params[2] = {f64, i32_ptr};
  const uint32_t blob_len = build_single_sig_til_blob(blob, sizeof(blob), "frexp", f64, 2u, params);
  assert(hex_til_load(blob, blob_len) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_x0 = h.alloc_val();
  const uint32_t v_x1 = h.alloc_val();
  const uint32_t v_call_x0 = h.alloc_val();
  // HEX_IR_OP_CALL with GP inline operands (x0, x1) and x0 dst.
  const uint32_t call_iid = h.add_inst(b0, HEX_IR_OP_CALL, 0u, v_call_x0, v_x0, v_x1);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(env.has_til());

  IrCallSiteMeta meta{};
  meta.inst_id = call_iid;
  meta.callee_name = "frexp";
  meta.callee_name_len = 5u;

  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.til_calls_resolved == 1u);
  assert(env.get_conflict_count() == 0u);

  // Arg 1 (int*) is in x0 (v_x0); x1 (v_x1) is untouched; x0 return (v_call_x0) is not double.
  assert(map.type_of(v_x0).kind == TypeKind::PTR && map.type_of(v_x0).ptr_depth == 1u);
  assert(map.source_of(v_x0) == TypeSource::TIL);
  assert(map.type_of(v_x1).is_unknown());
  assert(map.type_of(v_call_x0).is_unknown());

  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

void test_frexp_with_abi_meta_fp_return() {
  assert(hex_type_arena_init() == HEX_OK);
  static uint8_t blob[1024];
  const HexTypeId f64 = hex_type_make(TIL_TYPE_F64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId i32_ptr = hex_type_make(TIL_TYPE_I32, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId params[2] = {f64, i32_ptr};
  const uint32_t blob_len = build_single_sig_til_blob(blob, sizeof(blob), "frexp", f64, 2u, params);
  assert(hex_til_load(blob, blob_len) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_d0_arg = h.alloc_val();
  const uint32_t v_x0_arg = h.alloc_val();
  const uint32_t v_x1_unrelated = h.alloc_val();
  const uint32_t v_call_x0 = h.alloc_val();
  const uint32_t v_d0_ret = h.alloc_val();
  const uint32_t call_iid = h.add_inst(b0, HEX_IR_OP_CALL, 0u, v_call_x0, v_x0_arg, v_x1_unrelated);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_active_til();

  IrCallSiteMeta meta{};
  meta.inst_id = call_iid;
  meta.callee_name = "frexp";
  meta.callee_name_len = 5u;
  meta.arg_count = 2u;
  meta.arg_ssa_ids[0] = v_d0_arg;
  meta.arg_ssa_ids[1] = v_x0_arg;
  meta.has_abi_args = 1u;
  meta.has_abi_ret = 1u;
  meta.ret_kind = static_cast<uint8_t>(IrCallRetKind::FP_SCALAR);
  meta.ret_value_count = 1u;
  meta.ret_value_ids[0] = v_d0_ret;

  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);

  assert(map.type_of(v_d0_arg).kind == TypeKind::DOUBLE && map.source_of(v_d0_arg) == TypeSource::TIL);
  assert(map.type_of(v_x0_arg).kind == TypeKind::PTR && map.source_of(v_x0_arg) == TypeSource::TIL);
  assert(map.type_of(v_d0_ret).kind == TypeKind::DOUBLE && map.source_of(v_d0_ret) == TypeSource::TIL);
  assert(map.type_of(v_call_x0).is_unknown());
  assert(map.type_of(v_x1_unrelated).is_unknown());

  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

void test_sret_x8_and_ret_fp_guard() {
  assert(hex_type_arena_init() == HEX_OK);
  static uint8_t blob[1024];
  const HexTypeId struct_ret = hex_type_make(TIL_CORE_MIN, 0u, 0u, 0u, HEX_TYPE_KIND_STRUCT, 0u);
  const uint32_t blob_len = build_single_sig_til_blob(blob, sizeof(blob), "make_big", struct_ret, 0u, nullptr);
  assert(hex_til_load(blob, blob_len) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_x8 = h.alloc_val();
  const uint32_t v_call_x0 = h.alloc_val();
  const uint32_t v_ret_x0 = h.alloc_val();
  const uint32_t call_iid = h.add_inst(b0, HEX_IR_OP_CALL, 0u, v_call_x0, kNone);
  h.add_inst(b0, HEX_IR_OP_RET, 0u, kNone, v_ret_x0);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(env.add_abi_hint("return", 6u, IrType::float64(), 0u, true));

  IrCallSiteMeta meta{};
  meta.inst_id = call_iid;
  meta.callee_name = "make_big";
  meta.callee_name_len = 8u;
  meta.has_abi_args = 1u;
  meta.has_abi_ret = 1u;
  meta.ret_kind = static_cast<uint8_t>(IrCallRetKind::SRET_X8);
  meta.sret_value_id = v_x8;

  TypePropConfig cfg{};
  cfg.call_sites = &meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, nullptr) == HEX_OK);

  // sret x8 receives pointer to struct; x0 at CALL and x0 at RET are not polluted.
  assert(map.type_of(v_x8).kind == TypeKind::PTR && map.source_of(v_x8) == TypeSource::TIL);
  assert(map.type_of(v_call_x0).is_unknown());
  assert(map.type_of(v_ret_x0).is_unknown());

  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

}  // namespace

int main() {
  test_frexp_til_only_no_pollution();
  test_frexp_with_abi_meta_fp_return();
  test_sret_x8_and_ret_fp_guard();
  printf("[PASS] test_ir_types_abi_pollution_native (3 checks)\n");
  return 0;
}
