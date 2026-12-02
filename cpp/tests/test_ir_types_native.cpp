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
using hex::decompiler::ir::IrCallSiteMeta;
using hex::decompiler::ir::IrType;
using hex::decompiler::ir::IrTypeMap;
using hex::decompiler::ir::IrValueName;
using hex::decompiler::ir::TypeConflict;
using hex::decompiler::ir::TypeEnv;
using hex::decompiler::ir::TypeKind;
using hex::decompiler::ir::TypePropConfig;
using hex::decompiler::ir::TypePropStats;
using hex::decompiler::ir::TypeSource;
using hex::decompiler::ir::join_ir_types;
using hex::decompiler::ir::make_mem_type_flags;
using hex::decompiler::ir::propagate_ir_types;
using hex::ir::IrBlock;
using hex::ir::IrFunction;
using hex::ir::IrInst;
using hex::ir::IrPhi;
using hex::ir::IrPhiIncoming;
using hex::ir::kNone;

uint32_t slen(const char* s) {
  return static_cast<uint32_t>(strlen(s));
}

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

// Build a valid TIL1 binary blob containing:
// - symbol "malloc": (uint64_t) -> void*
// - type TID = TIL_CORE_MIN (0x0040): struct MyStruct (16B)
uint32_t build_test_til_blob(uint8_t* buf, uint32_t cap) {
  memset(buf, 0, cap);

  const char* sym_name = "malloc";
  const uint32_t sym_len = slen(sym_name);
  const char* type_name = "MyStruct";
  const uint32_t type_len = slen(type_name);

  const uint32_t hash_off = HEX_TIL1_HASH_INDEX_OFFSET;  // 552
  const uint32_t type_off = hash_off + 12u;              // 564
  const uint32_t sig_off = type_off + 12u;               // 576
  const uint32_t str_off = sig_off + 16u;                // 592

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
  write_u32_le(buf + 8u, 1u);   // entry_count
  write_u32_le(buf + 12u, 0u);  // sel_count
  write_u32_le(buf + 16u, 1u);  // type_count
  write_u32_le(buf + 20u, sig_off);
  write_u32_le(buf + 24u, str_off);
  write_u32_le(buf + 28u, 0u);

  const uint64_t h = fnv1a_64(sym_name, sym_len);
  const uint32_t bucket = static_cast<uint32_t>(h >> 56u);
  for (uint32_t b = 0u; b <= 256u; ++b) {
    const uint16_t val = (b <= bucket) ? 0u : 1u;
    write_u16_le(buf + HEX_TIL1_BUCKET_DIR_OFFSET + b * 2u, val);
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

  const HexTypeId ret_void_ptr =
      hex_type_make(TIL_TYPE_VOID, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId param_u64 =
      hex_type_make(TIL_TYPE_U64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  write_u32_le(buf + sig_off + 0u, sym_name_off);
  write_u32_le(buf + sig_off + 4u, ret_void_ptr);
  buf[sig_off + 8u] = 0x20u;
  buf[sig_off + 9u] = 1u;
  buf[sig_off + 10u] = 0xFFu;
  buf[sig_off + 11u] = 0u;
  write_u32_le(buf + sig_off + 12u, param_u64);

  memcpy(buf + str_off + sym_name_off, sym_name, sym_len + 1u);
  memcpy(buf + str_off + type_name_off, type_name, type_len + 1u);

  const uint32_t cksum = fnv1a_32_til_blob(buf, total_len);
  write_u32_le(buf + 32u, cksum);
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

  explicit IrHarness(
      size_t persist_bytes = 256 * 1024,
      size_t result_bytes = 256 * 1024,
      size_t scratch_bytes = 256 * 1024)
      : persist_buf(persist_bytes), result_buf(result_bytes), scratch_buf(scratch_bytes) {
    persist.init_fixed(persist_buf.data(), persist_buf.size());
    result.init_fixed(result_buf.data(), result_buf.size());
    scratch.init_fixed(scratch_buf.data(), scratch_buf.size());
    fn.init(&persist, 0u);
  }

  uint32_t add_block(uint32_t idom = kNone, bool reachable = true) {
    const uint32_t bid = static_cast<uint32_t>(fn.blocks.size());
    IrBlock blk{};
    blk.idom = idom;
    blk.ipdom = kNone;
    blk.scc_id = bid;
    blk.loop_header = kNone;
    assert(fn.blocks.push_back(blk));
    assert(fn.reachable_mask.push_back(reachable ? 1u : 0u));
    per_block_insts.emplace_back();
    fn.header.block_count = static_cast<uint32_t>(fn.blocks.size());
    if (reachable) ++fn.reachable_count;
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
      uint32_t ssa_a2 = kNone,
      uint64_t imm = 0ULL) {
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
    ins.imm64_or_sym = imm;
    assert(fn.insts.push_back(ins));
    assert(fn.inst_block.push_back(block_id));
    assert(fn.inst_ssa_dst.push_back(ssa_dst));
    assert(fn.inst_ssa_arg0.push_back(ssa_a0));
    assert(fn.inst_ssa_arg1.push_back(ssa_a1));
    assert(fn.inst_ssa_arg2.push_back(ssa_a2));
    per_block_insts[block_id].push_back(id);
    fn.header.inst_count = static_cast<uint32_t>(fn.insts.size());
    return id;
  }

  uint32_t add_phi(
      uint32_t block_id,
      uint32_t var_id,
      uint32_t ssa_val,
      const std::vector<IrPhiIncoming>& incoming) {
    const uint32_t pid = static_cast<uint32_t>(fn.phis.size());
    IrPhi phi{};
    phi.block_id = block_id;
    phi.var_id = var_id;
    phi.ssa_value_id = ssa_val;
    phi.incoming_offset = static_cast<uint32_t>(fn.phi_incoming.size());
    phi.incoming_count = static_cast<uint32_t>(incoming.size());
    for (const auto& inc : incoming) assert(fn.phi_incoming.push_back(inc));
    assert(fn.phis.push_back(phi));
    return pid;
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
    fn.header.cfg_ready = 1u;
    fn.header.ssa_ready = 1u;
  }
};

// 1. user_context seed propagation (var types, struct field bindings, ret type, G9 UNKNOWN)
void test_user_context_seed_propagation(void) {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("a1", 2u, "const char *", 12u) == HEX_OK);
  assert(uctx.bind_var_struct("player", 6u, "Player", 6u) == HEX_OK);
  assert(uctx.add_struct_field("Player", 6u, 0x10u, "hp", 2u, "int32_t", 7u, 4u) == HEX_OK);
  assert(uctx.set_func("get_hp", 6u, "double", 6u) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_a1 = h.alloc_val();       // 0: seeded "const char *"
  const uint32_t v_a1_copy = h.alloc_val();  // 1: MOV from v_a1
  const uint32_t v_player = h.alloc_val();   // 2: seeded struct Player
  const uint32_t v_hp = h.alloc_val();       // 3: LOAD [v_player + 0x10] -> int32_t (USER_CONTEXT)
  const uint32_t v_hp_copy = h.alloc_val();  // 4: MOV from v_hp
  const uint32_t v_ret_src = h.alloc_val();  // 5: backward-seeded via MOV -> RET double
  const uint32_t v_ret = h.alloc_val();      // 6: RET operand -> double (USER_CONTEXT)
  const uint32_t v_untyped = h.alloc_val();  // 7: no evidence -> UNKNOWN (G9)
  const uint32_t v_const = h.alloc_val();    // 8: bare CONST -> UNKNOWN (G9)

  h.add_inst(b0, HEX_IR_OP_MOV, 0u, v_a1_copy, v_a1);
  h.add_inst(b0, HEX_IR_OP_LOAD, make_mem_type_flags(32u, false), v_hp, v_player, kNone, kNone, 0x10ULL);
  h.add_inst(b0, HEX_IR_OP_MOV, 0u, v_hp_copy, v_hp);
  h.add_inst(b0, HEX_IR_OP_MOV, 0u, v_ret, v_ret_src);
  h.add_inst(b0, HEX_IR_OP_RET, 0u, kNone, v_ret);
  h.add_inst(b0, HEX_IR_OP_CONST, 0u, v_const, kNone, kNone, kNone, 42ULL);
  h.add_inst(b0, HEX_IR_OP_BIN, HEX_IR_BIN_ADD, v_untyped, v_const, v_const);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);

  const IrValueName names[] = {
      {v_a1, "a1", 2u},
      {v_player, "player", 6u},
  };
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 2u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.budget_exhausted == 0u);
  assert(env.get_conflict_count() == 0u);

  // a1 & its copy -> const char *
  assert(map.type_of(v_a1).kind == TypeKind::PTR);
  assert(map.type_of(v_a1).is_const == 1u);
  assert(map.source_of(v_a1) == TypeSource::USER_CONTEXT);
  assert(map.type_of(v_a1_copy).kind == TypeKind::PTR);
  assert(map.type_of(v_a1_copy).is_const == 1u);

  // player -> STRUCT_OFFSET("Player", 0); LOAD +0x10 -> int32_t (USER_CONTEXT)
  assert(map.type_of(v_player).kind == TypeKind::STRUCT_OFFSET);
  assert(strcmp(map.type_of(v_player).name, "Player") == 0);
  assert(map.type_of(v_hp).kind == TypeKind::INT_N && map.type_of(v_hp).bit_width == 32u);
  assert(map.source_of(v_hp) == TypeSource::USER_CONTEXT);
  assert(map.type_of(v_hp_copy).kind == TypeKind::INT_N && map.type_of(v_hp_copy).bit_width == 32u);

  // RET backward propagation -> v_ret & v_ret_src are DOUBLE
  assert(map.type_of(v_ret).kind == TypeKind::DOUBLE);
  assert(map.source_of(v_ret) == TypeSource::USER_CONTEXT);
  assert(map.type_of(v_ret_src).kind == TypeKind::DOUBLE);

  // G9: values without evidence stay UNKNOWN
  assert(map.type_of(v_const).is_unknown());
  assert(map.source_of(v_const) == TypeSource::NONE);
  assert(map.type_of(v_untyped).is_unknown());
  assert(map.source_of(v_untyped) == TypeSource::NONE);

  hex_engine_user_ctx_reset();
}

// 2. TIL prototype propagation (return & argument seeding + bidirectional propagation)
void test_til_prototype_propagation(void) {
  assert(hex_type_arena_init() == HEX_OK);
  uint8_t blob[1024];
  const uint32_t blob_len = build_test_til_blob(blob, sizeof(blob));
  assert(hex_til_load(blob, blob_len) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_size_in = h.alloc_val();   // 0: backward-propagated from call arg
  const uint32_t v_size_arg = h.alloc_val();  // 1: malloc arg0 -> uint64_t (TIL)
  const uint32_t v_ptr = h.alloc_val();       // 2: malloc ret -> void* (TIL)
  const uint32_t v_ptr_copy = h.alloc_val();  // 3: MOV from v_ptr -> void*

  h.add_inst(b0, HEX_IR_OP_MOV, 0u, v_size_arg, v_size_in);
  const uint32_t call_iid = h.add_inst(b0, HEX_IR_OP_CALL, 0u, v_ptr, v_size_arg);
  h.add_inst(b0, HEX_IR_OP_MOV, 0u, v_ptr_copy, v_ptr);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(env.has_til());

  IrCallSiteMeta call_meta{};
  call_meta.inst_id = call_iid;
  call_meta.callee_name = "malloc";
  call_meta.callee_name_len = 6u;
  call_meta.arg_count = 1u;
  call_meta.arg_ssa_ids[0] = v_size_arg;

  TypePropConfig cfg{};
  cfg.call_sites = &call_meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.til_calls_resolved == 1u);
  assert(stats.til_calls_unmounted == 0u);
  assert(env.get_conflict_count() == 0u);

  // Return value and copy -> PTR(depth=1)
  assert(map.type_of(v_ptr).kind == TypeKind::PTR && map.type_of(v_ptr).ptr_depth == 1u);
  assert(map.source_of(v_ptr) == TypeSource::TIL);
  assert(map.type_of(v_ptr_copy).kind == TypeKind::PTR && map.type_of(v_ptr_copy).ptr_depth == 1u);

  // Argument and its source -> UINT_N(64)
  assert(map.type_of(v_size_arg).kind == TypeKind::UINT_N && map.type_of(v_size_arg).bit_width == 64u);
  assert(map.source_of(v_size_arg) == TypeSource::TIL);
  assert(map.type_of(v_size_in).kind == TypeKind::UINT_N && map.type_of(v_size_in).bit_width == 64u);

  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

// 3. PHI join (forward merge, refinement, backward propagation, and conflict detection)
void test_phi_join_and_bidirectional_propagation(void) {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("branch_a", 8u, "int32_t", 7u) == HEX_OK);
  assert(uctx.add_var_type("ptr_named", 9u, "Player *", 8u) == HEX_OK);
  assert(uctx.add_var_type("fp_branch", 9u, "double", 6u) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t b1 = h.add_block(b0);
  const uint32_t b2 = h.add_block(b0);
  const uint32_t b3 = h.add_block(b0);

  // Case A: int32_t + UNKNOWN -> PHI is int32_t, and UNKNOWN branch gets int32_t backward
  const uint32_t v_a = h.alloc_val();
  const uint32_t v_b_unk = h.alloc_val();
  const uint32_t v_phi1 = h.alloc_val();
  h.add_phi(b3, 1u, v_phi1, {{b1, v_a}, {b2, v_b_unk}});

  // Case B: generic PTR(1) + named PTR(1, "Player *") -> PHI refines to named PTR without conflict
  const uint32_t v_ptr_gen = h.alloc_val();
  const uint32_t v_ptr_named = h.alloc_val();
  const uint32_t v_dummy_ld = h.alloc_val();
  const uint32_t v_phi2 = h.alloc_val();
  h.add_inst(b1, HEX_IR_OP_LOAD, make_mem_type_flags(64u, false), v_dummy_ld, v_ptr_gen);
  h.add_phi(b3, 2u, v_phi2, {{b1, v_ptr_gen}, {b2, v_ptr_named}});

  // Case C: incompatible PHI (USER_CONTEXT double vs INFERRED int32_t) -> double wins + conflict
  const uint32_t v_fp = h.alloc_val();
  const uint32_t v_i32_src = h.alloc_val();
  const uint32_t v_i32_sext = h.alloc_val();
  const uint32_t v_phi3 = h.alloc_val();
  h.add_inst(b2, HEX_IR_OP_UN, static_cast<uint16_t>(HEX_IR_UN_SEXT32 | HEX_IR_FLAG_WIDTH32), v_i32_sext, v_i32_src);
  h.add_phi(b3, 3u, v_phi3, {{b1, v_fp}, {b2, v_i32_sext}});
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);

  const IrValueName names[] = {
      {v_a, "branch_a", 8u},
      {v_ptr_named, "ptr_named", 9u},
      {v_fp, "fp_branch", 9u},
      {v_phi3, "merged_conflict", 15u},
  };
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 4u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);

  // Case A verified
  assert(map.type_of(v_phi1).kind == TypeKind::INT_N && map.type_of(v_phi1).bit_width == 32u);
  assert(map.type_of(v_b_unk).kind == TypeKind::INT_N && map.type_of(v_b_unk).bit_width == 32u);

  // Case B verified: refined to named PTR, zero conflicts from Case B
  assert(map.type_of(v_phi2).kind == TypeKind::PTR);
  assert(map.type_of(v_phi2).name_len > 0u);
  assert(map.type_of(v_ptr_gen).kind == TypeKind::PTR);
  assert(map.type_of(v_ptr_gen).name_len > 0u);

  // Case C verified: DOUBLE (USER_CONTEXT) beat INT_N (INFERRED) and recorded conflict
  assert(map.type_of(v_phi3).kind == TypeKind::DOUBLE);
  assert(env.get_conflict_count() >= 1u);
  bool found_phi_conflict = false;
  for (uint32_t i = 0u; i < env.get_conflict_count(); ++i) {
    const TypeConflict& c = env.get_conflicts()[i];
    if (strcmp(c.symbol, "merged_conflict") == 0 &&
        c.winner_source == TypeSource::USER_CONTEXT &&
        c.loser_source == TypeSource::INFERRED &&
        c.winner_type.kind == TypeKind::DOUBLE &&
        c.loser_type.kind == TypeKind::INT_N) {
      found_phi_conflict = true;
    }
  }
  assert(found_phi_conflict);

  // Also test join_ir_types directly
  bool jc = false;
  const IrType j1 = join_ir_types(IrType::unknown(), IrType::float32(), &jc);
  assert(!jc && j1.kind == TypeKind::FLOAT);
  const IrType j2 = join_ir_types(IrType::int_n(32u), IrType::float64(), &jc);
  assert(jc && j2.kind == TypeKind::INT_N);

  hex_engine_user_ctx_reset();
}

// 4. Pointer + offset -> STRUCT_OFFSET propagation & load/store width + sign-extension constraints
void test_pointer_offset_to_struct_offset_and_mem_ops(void) {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.bind_var_struct("entity", 6u, "Entity", 6u) == HEX_OK);
  assert(uctx.add_struct_field("Entity", 6u, 0x18u, "vel_x", 5u, "float", 5u, 4u) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_base = h.alloc_val();      // 0: struct Entity (offset 0)
  const uint32_t v_off10 = h.alloc_val();     // 1: CONST 0x10
  const uint32_t v_off8 = h.alloc_val();      // 2: CONST 0x08
  const uint32_t v_sub1 = h.alloc_val();      // 3: v_base + 0x10 -> STRUCT_OFFSET("Entity", 0x10)
  const uint32_t v_sub2 = h.alloc_val();      // 4: v_sub1 + 0x08 -> STRUCT_OFFSET("Entity", 0x18, 32)
  const uint32_t v_vel = h.alloc_val();       // 5: LOAD [v_sub2] -> float (USER_CONTEXT)
  const uint32_t v_raw_ptr = h.alloc_val();   // 6: untyped base -> PTR via LOAD
  const uint32_t v_s16 = h.alloc_val();       // 7: signed 16-bit LOAD -> INT_N(16)
  const uint32_t v_vec = h.alloc_val();       // 8: 128-bit VEC LOAD -> VEC(128)
  const uint32_t v_s32_in = h.alloc_val();    // 9: SEXT32 arg -> INT_N(32)
  const uint32_t v_s64_out = h.alloc_val();   // 10: SEXT32 dst -> INT_N(64)
  const uint32_t v_u32_in = h.alloc_val();    // 11: ZEXT32 arg -> UINT_N(32)
  const uint32_t v_u64_out = h.alloc_val();   // 12: ZEXT32 dst -> UINT_N(64)
  const uint32_t v_asr_in = h.alloc_val();    // 13: ASR(width32) -> INT_N(32)
  const uint32_t v_asr_out = h.alloc_val();   // 14: ASR(width32) -> INT_N(32)

  h.add_inst(b0, HEX_IR_OP_CONST, 0u, v_off10, kNone, kNone, kNone, 0x10ULL);
  h.add_inst(b0, HEX_IR_OP_CONST, 0u, v_off8, kNone, kNone, kNone, 0x08ULL);
  h.add_inst(b0, HEX_IR_OP_BIN, HEX_IR_BIN_ADD, v_sub1, v_base, v_off10);
  h.add_inst(b0, HEX_IR_OP_BIN, HEX_IR_BIN_ADD, v_sub2, v_sub1, v_off8);
  h.add_inst(b0, HEX_IR_OP_LOAD, make_mem_type_flags(32u, false), v_vel, v_sub2);
  h.add_inst(b0, HEX_IR_OP_LOAD, make_mem_type_flags(16u, true), v_s16, v_raw_ptr);
  h.add_inst(b0, HEX_IR_OP_LOAD, make_mem_type_flags(128u, false, false, true), v_vec, v_raw_ptr);
  h.add_inst(b0, HEX_IR_OP_UN, HEX_IR_UN_SEXT32, v_s64_out, v_s32_in);
  h.add_inst(b0, HEX_IR_OP_UN, HEX_IR_UN_ZEXT32, v_u64_out, v_u32_in);
  h.add_inst(b0, HEX_IR_OP_BIN, static_cast<uint16_t>(HEX_IR_BIN_ASR | HEX_IR_FLAG_WIDTH32), v_asr_out, v_asr_in, v_off8);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);

  const IrValueName names[] = {{v_base, "entity", 6u}};
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.struct_offsets_inferred >= 2u);
  assert(env.get_conflict_count() == 0u);

  // Chained STRUCT_OFFSET propagation
  assert(map.type_of(v_sub1).kind == TypeKind::STRUCT_OFFSET);
  assert(map.type_of(v_sub1).struct_offset == 0x10);
  assert(strcmp(map.type_of(v_sub1).name, "Entity") == 0);

  assert(map.type_of(v_sub2).kind == TypeKind::STRUCT_OFFSET);
  assert(map.type_of(v_sub2).struct_offset == 0x18);
  assert(map.type_of(v_sub2).bit_width == 32u);
  assert(strcmp(map.type_of(v_sub2).name, "Entity") == 0);

  // LOAD through STRUCT_OFFSET resolves user_context struct field -> float
  assert(map.type_of(v_vel).kind == TypeKind::FLOAT && map.type_of(v_vel).bit_width == 32u);
  assert(map.source_of(v_vel) == TypeSource::USER_CONTEXT);

  // Raw pointer inferred as PTR, signed 16-bit load -> INT_N(16), vec load -> VEC(128)
  assert(map.type_of(v_raw_ptr).kind == TypeKind::PTR);
  assert(map.type_of(v_s16).kind == TypeKind::INT_N && map.type_of(v_s16).bit_width == 16u);
  assert(map.type_of(v_vec).kind == TypeKind::VEC && map.type_of(v_vec).bit_width == 128u);

  // SEXT32 / ZEXT32 / ASR
  assert(map.type_of(v_s32_in).kind == TypeKind::INT_N && map.type_of(v_s32_in).bit_width == 32u);
  assert(map.type_of(v_s64_out).kind == TypeKind::INT_N && map.type_of(v_s64_out).bit_width == 64u);
  assert(map.type_of(v_u32_in).kind == TypeKind::UINT_N && map.type_of(v_u32_in).bit_width == 32u);
  assert(map.type_of(v_u64_out).kind == TypeKind::UINT_N && map.type_of(v_u64_out).bit_width == 64u);
  assert(map.type_of(v_asr_in).kind == TypeKind::INT_N && map.type_of(v_asr_in).bit_width == 32u);
  assert(map.type_of(v_asr_out).kind == TypeKind::INT_N && map.type_of(v_asr_out).bit_width == 32u);

  hex_engine_user_ctx_reset();
}

// 5. Type conflict diagnostics (higher-precedence wins, violation recorded in TypeEnv)
void test_type_conflict_diagnostics(void) {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("pinned_ptr", 10u, "const char *", 12u) == HEX_OK);

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_pinned = h.alloc_val();   // 0: USER_CONTEXT const char *, also SEXT32 arg (INT_32)
  const uint32_t v_sext = h.alloc_val();     // 1: SEXT32 dst
  const uint32_t v_dwarf = h.alloc_val();    // 2: DWARF double, also ZEXT32 arg (UINT_32)
  const uint32_t v_zext = h.alloc_val();     // 3: ZEXT32 dst

  h.add_inst(b0, HEX_IR_OP_UN, HEX_IR_UN_SEXT32, v_sext, v_pinned);
  h.add_inst(b0, HEX_IR_OP_UN, HEX_IR_UN_ZEXT32, v_zext, v_dwarf);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);
  assert(env.add_dwarf_hint_cstr("dwarf_fp", "double"));

  const IrValueName names[] = {
      {v_pinned, "pinned_ptr", 10u},
      {v_dwarf, "dwarf_fp", 8u},
  };
  TypePropConfig cfg{};
  cfg.value_names = names;
  cfg.value_name_count = 2u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);

  // Higher-precedence types must remain intact
  assert(map.type_of(v_pinned).kind == TypeKind::PTR && map.source_of(v_pinned) == TypeSource::USER_CONTEXT);
  assert(map.type_of(v_dwarf).kind == TypeKind::DOUBLE && map.source_of(v_dwarf) == TypeSource::DWARF);

  // Both conflicts must be recorded in TypeEnv
  assert(env.get_conflict_count() == 2u);
  assert(stats.conflict_count == 2u);

  const TypeConflict& c0 = env.get_conflicts()[0];
  assert(strcmp(c0.symbol, "pinned_ptr") == 0);
  assert(c0.winner_source == TypeSource::USER_CONTEXT);
  assert(c0.loser_source == TypeSource::INFERRED);
  assert(c0.winner_type.kind == TypeKind::PTR);
  assert(c0.loser_type.kind == TypeKind::INT_N && c0.loser_type.bit_width == 32u);

  const TypeConflict& c1 = env.get_conflicts()[1];
  assert(strcmp(c1.symbol, "dwarf_fp") == 0);
  assert(c1.winner_source == TypeSource::DWARF);
  assert(c1.loser_source == TypeSource::INFERRED);
  assert(c1.winner_type.kind == TypeKind::DOUBLE);
  assert(c1.loser_type.kind == TypeKind::UINT_N && c1.loser_type.bit_width == 32u);

  hex_engine_user_ctx_reset();
}

// 6. Unmounted TIL safe degradation (G9: remains UNKNOWN, zero crashes)
void test_unmounted_til_degradation(void) {
  assert(hex_type_arena_init() == HEX_OK);
  for (uint32_t s = 0u; s < 4u; ++s) {
    assert(hex_til_unmount_pack(s) == HEX_OK);
  }
  assert(!hex::til::is_mounted());

  IrHarness h;
  const uint32_t b0 = h.add_block();
  const uint32_t v_arg = h.alloc_val();
  const uint32_t v_ret = h.alloc_val();
  const uint32_t call_iid = h.add_inst(b0, HEX_IR_OP_CALL, 0u, v_ret, v_arg);
  h.finalize_ssa();

  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(!env.has_til());

  IrCallSiteMeta call_meta{};
  call_meta.inst_id = call_iid;
  call_meta.callee_name = "malloc";
  call_meta.callee_name_len = 6u;
  call_meta.arg_count = 1u;
  call_meta.arg_ssa_ids[0] = v_arg;

  TypePropConfig cfg{};
  cfg.call_sites = &call_meta;
  cfg.call_site_count = 1u;

  IrTypeMap map{};
  TypePropStats stats{};
  assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  assert(stats.converged == 1u);
  assert(stats.til_calls_resolved == 0u);
  assert(stats.til_calls_unmounted == 1u);
  assert(map.type_of(v_arg).is_unknown() && map.source_of(v_arg) == TypeSource::NONE);
  assert(map.type_of(v_ret).is_unknown() && map.source_of(v_ret) == TypeSource::NONE);
  assert(env.get_conflict_count() == 0u);
}

// 7. Work budget cap enforcement & convergence with sufficient budget
void test_work_budget_cap(void) {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.add_var_type("seed0", 5u, "int64_t", 7u) == HEX_OK);

  constexpr uint32_t kChainLen = 32u;
  IrHarness h;
  const uint32_t b0 = h.add_block();
  std::vector<uint32_t> vals;
  vals.reserve(kChainLen + 1u);
  for (uint32_t i = 0u; i <= kChainLen; ++i) {
    vals.push_back(h.alloc_val());
  }
  for (uint32_t i = 0u; i < kChainLen; ++i) {
    h.add_inst(b0, HEX_IR_OP_MOV, 0u, vals[i + 1u], vals[i]);
  }
  h.finalize_ssa();

  const IrValueName names[] = {{vals[0], "seed0", 5u}};

  // 7a. Exhaust budget early (budget = 5 < chain length)
  {
    TypeEnv env;
    env.reset();
    env.attach_user_context(&uctx);
    TypePropConfig cfg{};
    cfg.work_budget = 5u;
    cfg.value_names = names;
    cfg.value_name_count = 1u;

    IrTypeMap map{};
    TypePropStats stats{};
    const HexStatus st = propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats);
    assert(st == HEX_ERR_RESOURCE_LIMIT);
    assert(stats.budget_exhausted == 1u);
    assert(stats.converged == 0u);
    assert(stats.work_steps == 5u);
    assert(map.type_of(vals[0]).kind == TypeKind::INT_N && map.type_of(vals[0]).bit_width == 64u);
    assert(map.type_of(vals[kChainLen]).is_unknown());
  }

  // 7b. Sufficient budget converges completely
  {
    h.result.reset();
    TypeEnv env;
    env.reset();
    env.attach_user_context(&uctx);
    TypePropConfig cfg{};
    cfg.work_budget = 4096u;
    cfg.value_names = names;
    cfg.value_name_count = 1u;

    IrTypeMap map{};
    TypePropStats stats{};
    const HexStatus st = propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats);
    assert(st == HEX_OK);
    assert(stats.budget_exhausted == 0u);
    assert(stats.converged == 1u);
    assert(map.type_of(vals[kChainLen]).kind == TypeKind::INT_N);
    assert(map.type_of(vals[kChainLen]).bit_width == 64u);
  }

  hex_engine_user_ctx_reset();
}

// 8. Two-run determinism (byte-exact types, sources, stats, and conflicts)
void test_two_run_determinism(void) {
  assert(hex_type_arena_init() == HEX_OK);
  uint8_t blob[1024];
  const uint32_t blob_len = build_test_til_blob(blob, sizeof(blob));
  assert(hex_til_load(blob, blob_len) == HEX_OK);

  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();
  assert(uctx.bind_var_struct("obj", 3u, "Obj", 3u) == HEX_OK);
  assert(uctx.add_struct_field("Obj", 3u, 0x08u, "score", 5u, "int32_t", 7u, 4u) == HEX_OK);
  assert(uctx.add_var_type("pinned", 6u, "float", 5u) == HEX_OK);

  auto run_once = [&](IrHarness& h, TypeEnv& env, IrTypeMap& map, TypePropStats& stats) {
    const uint32_t b0 = h.add_block();
    const uint32_t b1 = h.add_block(b0);
    const uint32_t b2 = h.add_block(b0);
    const uint32_t b3 = h.add_block(b0);

    const uint32_t v_obj = h.alloc_val();
    const uint32_t v_off = h.alloc_val();
    const uint32_t v_ptr = h.alloc_val();
    const uint32_t v_score = h.alloc_val();
    const uint32_t v_sz = h.alloc_val();
    const uint32_t v_mem = h.alloc_val();
    const uint32_t v_pinned = h.alloc_val();
    const uint32_t v_sext = h.alloc_val();
    const uint32_t v_phi = h.alloc_val();
    const uint32_t v_unk = h.alloc_val();

    h.add_inst(b0, HEX_IR_OP_CONST, 0u, v_off, kNone, kNone, kNone, 8ULL);
    h.add_inst(b0, HEX_IR_OP_BIN, HEX_IR_BIN_ADD, v_ptr, v_obj, v_off);
    h.add_inst(b1, HEX_IR_OP_LOAD, make_mem_type_flags(32u, false), v_score, v_ptr);
    const uint32_t call_iid = h.add_inst(b2, HEX_IR_OP_CALL, 0u, v_mem, v_sz);
    h.add_inst(b2, HEX_IR_OP_UN, HEX_IR_UN_SEXT32, v_sext, v_pinned);
    h.add_phi(b3, 1u, v_phi, {{b1, v_score}, {b2, v_unk}});
    h.finalize_ssa();

    env.reset();
    env.attach_active_til();
    env.attach_user_context(&uctx);

    const IrValueName names[] = {
        {v_obj, "obj", 3u},
        {v_pinned, "pinned", 6u},
    };
    IrCallSiteMeta call_meta{};
    call_meta.inst_id = call_iid;
    call_meta.callee_name = "malloc";
    call_meta.callee_name_len = 6u;
    call_meta.arg_count = 1u;
    call_meta.arg_ssa_ids[0] = v_sz;

    TypePropConfig cfg{};
    cfg.value_names = names;
    cfg.value_name_count = 2u;
    cfg.call_sites = &call_meta;
    cfg.call_site_count = 1u;

    assert(propagate_ir_types(h.fn, env, h.result, h.scratch, &map, &cfg, &stats) == HEX_OK);
  };

  IrHarness h1, h2;
  TypeEnv env1, env2;
  IrTypeMap map1{}, map2{};
  TypePropStats st1{}, st2{};
  run_once(h1, env1, map1, st1);
  run_once(h2, env2, map2, st2);

  assert(memcmp(&st1, &st2, sizeof(TypePropStats)) == 0);
  assert(map1.value_count == map2.value_count);
  for (uint32_t v = 0u; v < map1.value_count; ++v) {
    assert(map1.type_of(v).equals(map2.type_of(v)));
    assert(map1.source_of(v) == map2.source_of(v));
  }
  assert(env1.get_conflict_count() == env2.get_conflict_count());
  assert(env1.get_conflict_count() == 1u);
  for (uint32_t i = 0u; i < env1.get_conflict_count(); ++i) {
    const TypeConflict& a = env1.get_conflicts()[i];
    const TypeConflict& b = env2.get_conflicts()[i];
    assert(a.var_id == b.var_id);
    assert(strcmp(a.symbol, b.symbol) == 0);
    assert(a.winner_source == b.winner_source);
    assert(a.loser_source == b.loser_source);
    assert(a.winner_type.equals(b.winner_type));
    assert(a.loser_type.equals(b.loser_type));
  }

  hex_engine_user_ctx_reset();
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

}  // namespace

int main(void) {
  test_user_context_seed_propagation();
  test_til_prototype_propagation();
  test_phi_join_and_bidirectional_propagation();
  test_pointer_offset_to_struct_offset_and_mem_ops();
  test_type_conflict_diagnostics();
  test_unmounted_til_degradation();
  test_work_budget_cap();
  test_two_run_determinism();
  printf("test_ir_types_native: ALL PASS\n");
  return 0;
}
