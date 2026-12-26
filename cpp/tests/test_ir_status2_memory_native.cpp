#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "hex_abi.hpp"
#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_expr_simplify.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/ir_sp_analysis.hpp"
#include "decompiler/ir/ir_ssa_types.hpp"
#include "decompiler/ir/ir_type_env.hpp"
#include "decompiler/ir/ir_types.hpp"
#include "decompiler/ir/ir_c_backend.hpp"

using namespace hex::decompiler::ir;

namespace {

void test_compact_ir_type_map_multi_chunk() {
  static uint8_t result_buf[2u * 1024u * 1024u];
  static uint8_t scratch_buf[2u * 1024u * 1024u];
  hex::Arena result_arena;
  hex::Arena scratch_arena;
  result_arena.init_fixed(result_buf, sizeof(result_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  // Build an SsaFunction with 200 distinct struct-offset types (> 3 chunks of 64)
  // plus 5,000 untyped/copy instructions to verify compact IrTypeMap memory.
  constexpr uint32_t kNumDistinct = 200u;
  constexpr uint32_t kTotalInsts = 5000u;

  SsaFunction fn{};
  fn.num_blocks = 1u;
  fn.num_insts = kTotalInsts;
  fn.inst_cap = kTotalInsts;
  fn.insts = result_arena.alloc<IrInst>(kTotalInsts);
  assert(fn.insts != nullptr);
  for (uint32_t i = 0u; i < kTotalInsts; ++i) {
    fn.insts[i] = IrInst{};
    fn.insts[i].block = 0u;
    fn.insts[i].op = OP_CONST;
    fn.insts[i].width = 64u;
    fn.insts[i].imm = i;
  }
  // Entry param x0
  fn.insts[0].op = OP_PARAM;
  fn.insts[0].reg_class = REG_CLASS_GP;
  fn.insts[0].slot = reg_slot_gp(0u);
  fn.insts[0].imm = 0u;

  // 200 distinct OP_ADD(x0, const_i) -> struct offset types if x0 is ptr
  for (uint32_t k = 1u; k <= kNumDistinct; ++k) {
    const uint32_t cid = k * 2u;
    const uint32_t aid = k * 2u + 1u;
    fn.insts[cid].op = OP_CONST;
    fn.insts[cid].width = 64u;
    fn.insts[cid].imm = k * 8u;

    fn.insts[aid].op = OP_ADD;
    fn.insts[aid].width = 64u;
    fn.insts[aid].src0 = 0u;
    fn.insts[aid].src1 = cid;
  }

  TypeEnv env{};
  env.reset();
  const IrType ptr_ty = IrType::ptr(1u, "TestStruct", 10u);
  env.add_constraint("a1", 2u, ptr_ty, TypeSource::USER_CONTEXT, 0u);

  const size_t before_used = result_arena.used();
  IrTypeMap map{};
  TypePropStats stats{};
  const HexStatus st = propagate_ssa_types(fn, env, result_arena, scratch_arena, &map, nullptr, &stats);
  assert(st == HEX_OK);
  const size_t map_bytes = result_arena.used() - before_used;

  // Dense 5000 * 112B would be 560,000 bytes; compact should be < 100,000 bytes.
  assert(map.compact_ids != nullptr);
  assert(map.unique_count > kNumDistinct);
  assert(map_bytes < 100000u);

  assert(map.type_of(0u).equals(ptr_ty));
  for (uint32_t k = 1u; k <= kNumDistinct; ++k) {
    const uint32_t aid = k * 2u + 1u;
    const IrType got = map.type_of(aid);
    assert(got.kind == TypeKind::STRUCT_OFFSET);
    assert(got.struct_offset == static_cast<int32_t>(k * 8u));
  }
  // Out-of-bounds returns unknown
  assert(map.type_of(kTotalInsts + 5u).is_unknown());
}

void test_sparse_inst_map_multi_chunk_and_oob() {
  static uint8_t buf[512u * 1024u];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));

  constexpr uint32_t kCap = 1000u;
  SparseInstMap<PtrAccessInfo> sparse{};
  assert(sparse.init(arena, kCap));

  for (uint32_t i = 0u; i < 200u; ++i) {
    PtrAccessInfo pai{};
    pai.kind = PTR_EXPR_ARRAY_INDEX;
    pai.base_val = i + 10u;
    pai.index_val = i;
    pai.scale = 8u;
    bool oom = false;
    assert(sparse.set(arena, i * 4u, pai, &oom));
    assert(!oom);
  }

  for (uint32_t i = 0u; i < kCap; ++i) {
    const PtrAccessInfo& got = sparse.get(i);
    if ((i % 4u) == 0u && (i / 4u) < 200u) {
      assert(got.kind == PTR_EXPR_ARRAY_INDEX);
      assert(got.base_val == (i / 4u) + 10u);
      assert(got.scale == 8u);
    } else {
      assert(got.kind == PTR_EXPR_UNKNOWN);
      assert(got.base_val == kNoVal);
    }
  }

  // Out-of-cap write should be ignored without flagging OOM (matches dense cap check).
  PtrAccessInfo extra{};
  extra.kind = PTR_EXPR_STRUCT_FIELD;
  bool oom = false;
  assert(sparse.set(arena, kCap + 5u, extra, &oom));
  assert(!oom);
  assert(sparse.get(kCap + 5u).kind == PTR_EXPR_UNKNOWN);
}

void test_simplify_sparse_matches_dense() {
  static uint8_t arena_buf[512u * 1024u];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrInst insts_dense[4]{};
  insts_dense[0].op = OP_PARAM; insts_dense[0].width = 64u;
  insts_dense[1].op = OP_CONST; insts_dense[1].width = 64u; insts_dense[1].imm = 16u;
  insts_dense[2].op = OP_ADD; insts_dense[2].width = 64u; insts_dense[2].src0 = 0u; insts_dense[2].src1 = 1u;
  insts_dense[3].op = OP_MEM_LOAD; insts_dense[3].width = 64u; insts_dense[3].mem_bytes = 8u; insts_dense[3].src0 = 2u;

  IrInst insts_sparse[4]{};
  std::memcpy(insts_sparse, insts_dense, sizeof(insts_dense));

  PtrAccessInfo dense_pa[4]{};
  ExprSimplifyOutputs dense_out{};
  dense_out.ptr_accesses = dense_pa;
  dense_out.ptr_access_cap = 4u;
  uint32_t cnt_d = 4u;
  ExprSimplifyConfig cfg{};
  simplify_ir_expressions(insts_dense, &cnt_d, 4u, nullptr, 0u, &cfg, &dense_out, nullptr);

  SparseInstMap<PtrAccessInfo> sparse_pa{};
  assert(sparse_pa.init(arena, 4u));
  ExprSimplifyOutputs sparse_out{};
  sparse_out.sparse_arena = &arena;
  sparse_out.ptr_accesses_sparse = &sparse_pa;
  uint32_t cnt_s = 4u;
  simplify_ir_expressions(insts_sparse, &cnt_s, 4u, nullptr, 0u, &cfg, &sparse_out, nullptr);

  assert(!sparse_out.sparse_oom);
  assert(cnt_d == cnt_s);
  assert(sparse_pa.get(3u).kind == dense_pa[3].kind);
  assert(sparse_pa.get(3u).base_val == dense_pa[3].base_val);
  assert(sparse_pa.get(3u).field_offset == dense_pa[3].field_offset);
}


void test_sparse_inst_map_sticky_oom() {
  // Small arena: enough for init(cap=200) + chunk 0, but not chunk 1 (at count=64).
  // 200*4 (800B) + 5*8 (40B) + 64*sizeof(PtrAccessInfo) (2048B) = ~2888B.
  static uint8_t small_buf[3600u];
  hex::Arena arena;
  arena.init_fixed(small_buf, sizeof(small_buf));

  constexpr uint32_t kCap = 200u;
  SparseInstMap<PtrAccessInfo> sparse_a{};
  SparseInstMap<FoldedCmp> sparse_b{};
  assert(sparse_a.init(arena, kCap));
  // Fill chunk 0 of sparse_a (63 entries: id 1..63).
  PtrAccessInfo pai{};
  pai.kind = PTR_EXPR_DIRECT;
  bool sticky_oom = false;
  for (uint32_t i = 0u; i < 63u; ++i) {
    assert(sparse_a.set(arena, i, pai, &sticky_oom));
    assert(!sticky_oom);
  }
  // 64th distinct entry requires chunk 1 (~2048B) -> OOMs and sets sticky_oom = true.
  assert(!sparse_a.set(arena, 63u, pai, &sticky_oom));
  assert(sticky_oom);

  // Subsequent set() hitting an already-populated slot or out-of-cap MUST NOT clear sticky_oom.
  assert(sparse_a.set(arena, 0u, pai, &sticky_oom));
  assert(sticky_oom);
  assert(sparse_a.set(arena, kCap + 10u, pai, &sticky_oom));
  assert(sticky_oom);
  (void)sparse_b;
}


void test_c_backend_90k_inst_within_36mib_scratch() {
  constexpr uint32_t kN = 90000u;
  static uint8_t out_buf[4u * 1024u * 1024u];
  static uint8_t scr_buf[36u * 1024u * 1024u];
  hex::Arena out_arena, scr_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scr_arena.init_fixed(scr_buf, sizeof(scr_buf));

  IrInst* insts = scr_arena.alloc<IrInst>(kN);
  assert(insts != nullptr);
  for (uint32_t i = 0u; i < kN; ++i) {
    insts[i] = IrInst{};
    insts[i].block = 0u;
    insts[i].op = OP_CONST;
    insts[i].width = 64u;
    insts[i].imm = i;
    insts[i].pc = 0x10000ULL + i * 4ULL;
  }
  insts[0].op = OP_PARAM;
  insts[0].reg_class = REG_CLASS_GP;
  insts[0].slot = reg_slot_gp(0u);
  insts[0].imm = 0u;

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = 0u;
  term.succ_true = term.succ_false = -1;
  term.pc = 0x10000ULL + kN * 4ULL;
  uint64_t baddr = 0x10000ULL;

  uint32_t cnt = kN;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &cnt;
  in.inst_cap = kN;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &baddr;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);

  const IrCBackendResult res = run_ir_c_backend(out_arena, scr_arena, in, cfg);
  assert(!res.arena_oom);
  assert(res.ok);
  // Previously dense CType[90k] alone took 2.88 MiB; total scratch used should stay well under 36 MiB.
  assert(scr_arena.used() < 36u * 1024u * 1024u);
}

void test_sparse_ctype_map_sticky_oom() {
  static uint8_t small_buf[3600u];
  hex::Arena arena;
  arena.init_fixed(small_buf, sizeof(small_buf));

  constexpr uint32_t kCap = 200u;
  SparseInstMap<CType> sparse_ct{};
  assert(sparse_ct.init(arena, kCap));
  bool sticky_oom = false;
  for (uint32_t i = 0u; i < 63u; ++i) {
    assert(sparse_ct.set(arena, i, CType::u(64u), &sticky_oom));
    assert(!sticky_oom);
  }
  assert(!sparse_ct.set(arena, 63u, CType::u(64u), &sticky_oom));
  assert(sticky_oom);
  assert(sparse_ct.set(arena, 0u, CType::u(32u), &sticky_oom));
  assert(sticky_oom);
}


// PR #10016 (corpus 4970 OOM regression):
// On large functions (~90k SSA insts), dead-lifetime Stage 3/3b scratch tables
// (LL/SC token_phi_uses/effect_count, SpOffsetTable is_const/const_val,
// MemSsaScratch, and 4B-per-inst vec128_store_uses) must be released before
// Stage 4 AST construction so 90k-inst lowering fits well under the 36 MiB
// scratch cap, while an undersized scratch arena must still fail closed with
// arena_oom == true.
void test_c_backend_reclaims_stage3_and_sp_scratch() {
  constexpr uint32_t kN = 90000u;
  static uint8_t out_buf[4u * 1024u * 1024u];
  static uint8_t scr_buf[36u * 1024u * 1024u];

  auto build_input = [](hex::Arena& scr_arena, uint32_t* io_cnt, BlockTerm* term, uint64_t* baddr) {
    IrInst* insts = scr_arena.alloc<IrInst>(kN);
    assert(insts != nullptr);
    for (uint32_t i = 0u; i < kN; ++i) {
      insts[i] = IrInst{};
      insts[i].block = 0u;
      insts[i].op = OP_CONST;
      insts[i].width = 64u;
      insts[i].imm = i;
      insts[i].pc = 0x10000ULL + i * 4ULL;
    }
    // Entry SP parameter (x31 / kSlotSP) + entry x0 param so Stage 3b SP analysis
    // and callee-spill classification execute on the full 90k-inst table.
    insts[0].op = OP_PARAM;
    insts[0].reg_class = REG_CLASS_GP;
    insts[0].slot = kSlotSP;
    insts[0].imm = 31u;

    insts[1].op = OP_PARAM;
    insts[1].reg_class = REG_CLASS_GP;
    insts[1].slot = reg_slot_gp(0u);
    insts[1].imm = 0u;

    *term = BlockTerm{};
    term->op = TERM_RET;
    term->val = 1u;
    term->succ_true = term->succ_false = -1;
    term->pc = 0x10000ULL + kN * 4ULL;
    *baddr = 0x10000ULL;

    *io_cnt = kN;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = io_cnt;
    in.inst_cap = kN;
    in.block_terms = term;
    in.block_count = 1u;
    in.block_addrs = baddr;
    return in;
  };

  // Valid passing case: 90k insts + Stage 3b SP analysis must leave < 19 MiB
  // of persistent backend scratch beyond the input IrInst array (was ~19.5 MiB
  // before reclaiming Stage 3/3b dead-lifetime tables).
  {
    hex::Arena out_arena, scr_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scr_arena.init_fixed(scr_buf, sizeof(scr_buf));
    uint32_t cnt = 0u;
    BlockTerm term{};
    uint64_t baddr = 0u;
    const IrCBackendInput in = build_input(scr_arena, &cnt, &term, &baddr);
    const size_t after_insts = scr_arena.used();
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(64u);

    const IrCBackendResult res = run_ir_c_backend(out_arena, scr_arena, in, cfg);
    assert(!res.arena_oom);
    assert(res.ok);
    const size_t backend_retained = scr_arena.used() - after_insts;
    assert(backend_retained < 19u * 1024u * 1024u);
  }

  // 1-condition-broken negative control: if scratch capacity is cut below the
  // required Stage 3b peak (input IrInst array + 1 MiB), backend must fail
  // closed with arena_oom == true and ok == false.
  {
    hex::Arena out_arena, scr_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    const size_t tight_cap = static_cast<size_t>(kN) * sizeof(IrInst) + 1024u * 1024u;
    scr_arena.init_fixed(scr_buf, tight_cap);
    uint32_t cnt = 0u;
    BlockTerm term{};
    uint64_t baddr = 0u;
    const IrCBackendInput in = build_input(scr_arena, &cnt, &term, &baddr);
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(64u);

    const IrCBackendResult res = run_ir_c_backend(out_arena, scr_arena, in, cfg);
    assert(res.arena_oom);
    assert(!res.ok);
  }
}

}  // namespace

// ARM64-MEM-005. Check the predecessor step shared by save and restore walks.
static void test_memory_inputs() {
  uint32_t stamps[2]{}, list[2]{};
  MemSsaScratch ms{stamps, list, 2, 0};
  PhiArg args[] = {{0, 0}, {1, 1}};
  IrInst i{};
  i.op = OP_PHI;
  i.phi_cnt = 2;
  uint32_t tail = 0;
  auto check = [&] {
    tail = 0;
    ms.next_stamp();
    return ms.enqueue_memory_inputs(i, args, 2, tail);
  };
  assert(check() && tail == 2 && list[0] == 0 && list[1] == 1);
  args[1].val = 0;
  assert(check() && tail == 1);
  args[1].val = kNoVal;
  assert(!check());
  i.phi_off = 1;
  assert(!check());
  i.phi_cnt = 0;
  assert(!check());
  i.op = OP_COPY;
  i.src0 = 2;
  assert(!check());
  i.src0 = 1;
  assert(check() && tail == 1 && list[0] == 1);
  i.op = OP_MEM_STORE;
  i.mem_token = kNoVal;
  assert(!check());
  i.mem_token = 0;
  assert(check() && tail == 1 && list[0] == 0);
}

int main() {
  test_memory_inputs();
  test_compact_ir_type_map_multi_chunk();
  test_sparse_inst_map_multi_chunk_and_oob();
  test_simplify_sparse_matches_dense();
  test_sparse_inst_map_sticky_oom();
  test_c_backend_90k_inst_within_36mib_scratch();
  test_sparse_ctype_map_sticky_oom();
  test_c_backend_reclaims_stage3_and_sp_scratch();
  std::printf("test_ir_status2_memory_native: ALL PASSED\n");
  return 0;
}
