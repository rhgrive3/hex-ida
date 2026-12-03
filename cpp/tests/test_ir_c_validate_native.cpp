#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_validate.hpp"
#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {

alignas(16) uint8_t g_val_arena[2 * 1024 * 1024];

static IrInst mk_inst(IrOp op, uint8_t width, uint32_t blk, uint64_t pc) {
  IrInst ins{};
  ins.op = op;
  ins.width = width;
  ins.block = blk;
  ins.src0 = kNoVal;
  ins.src1 = kNoVal;
  ins.src2 = kNoVal;
  ins.mem_token = kNoVal;
  ins.pc = pc;
  ins.var_idx = -1;
  return ins;
}

static bool contains(const CPrintResult& p, const char* needle) {
  if (!p.text || !needle) return false;
  return std::strstr(p.text, needle) != nullptr;
}

// 1. E2: SELECT operand ordering (src0 = cond, src1 = true, src2 = false)
static void test_e2_select_operand_order() {
  hex::Arena arena;
  arena.init_fixed(g_val_arena, sizeof(g_val_arena));

  IrInst insts[8]{};
  insts[0] = mk_inst(OP_PARAM, 64, 0, 0x1000);
  insts[0].imm = 0;  // a1 (cond)
  insts[1] = mk_inst(OP_CONST, 64, 0, 0x1004);
  insts[1].imm = 111;  // true val
  insts[2] = mk_inst(OP_CONST, 64, 0, 0x1008);
  insts[2].imm = 222;  // false val
  insts[3] = mk_inst(OP_SELECT, 64, 0, 0x100c);
  insts[3].src0 = 0;  // cond = a1
  insts[3].src1 = 1;  // true = 111
  insts[3].src2 = 2;  // false = 222

  BlockTerm terms[1]{};
  terms[0].op = TERM_RET;
  terms[0].val = 3;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;
  terms[0].pc = 0x1010;

  uint32_t cnt = 4;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &cnt;
  in.inst_cap = 8;
  in.block_terms = terms;
  in.block_count = 1;
  in.entry_block = 0;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::i(64);
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  assert(res.ok);
  assert(res.unhandled_op_count == 0u);
  assert(contains(res.printed, "111"));
  assert(contains(res.printed, "222"));
  assert(contains(res.printed, "? 111 : 222"));
  assert(validate_ir_v2_c_output(res).ok);
}

// 2. E4: OP_FP_MOV with immediate bits (1.0 double = 0x3ff0000000000000)
static void test_e4_fp_mov_immediate() {
  hex::Arena arena;
  arena.init_fixed(g_val_arena, sizeof(g_val_arena));

  IrInst insts[4]{};
  insts[0] = mk_inst(OP_FP_MOV, 64, 0, 0x2000);
  insts[0].reg_class = REG_CLASS_VEC;
  insts[0].imm = 0x3ff0000000000000ULL;  // 1.0

  BlockTerm terms[1]{};
  terms[0].op = TERM_RET;
  terms[0].val = 0;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;
  terms[0].pc = 0x2004;

  uint32_t cnt = 1;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &cnt;
  in.inst_cap = 4;
  in.block_terms = terms;
  in.block_count = 1;
  in.entry_block = 0;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::f(64);
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  assert(res.ok);
  assert(!contains(res.printed, "return 0;"));
  assert(validate_ir_v2_c_output(res).ok);
}

// Interpret just the assignments on a synthetic back-edge, using symbolic
// tokens for the original values. This checks copy ordering without depending
// on temporary names or requiring the pseudocode to be compiled.
static void collect_edge_assignments(const CStmt* stmt, uint32_t edge,
                                     const CStmt** out, uint32_t cap, uint32_t& n) {
  if (!stmt) return;
  if (stmt->kind == CSTMT_ASSIGN && stmt->source_block == edge) {
    assert(n < cap);
    out[n++] = stmt;
  }
  if (stmt->kind == CSTMT_BLOCK) {
    for (uint32_t i = 0u; i < stmt->stmt_count; ++i) {
      collect_edge_assignments(stmt->stmts[i], edge, out, cap, n);
    }
  }
  collect_edge_assignments(stmt->body, edge, out, cap, n);
  collect_edge_assignments(stmt->else_body, edge, out, cap, n);
}

static uint32_t local_index(const CFuncAst& fn, hex::StringView name) {
  for (uint32_t i = 0u; i < fn.local_count; ++i) {
    const auto other = fn.locals[i].name;
    if (name.size() == other.size() &&
        std::memcmp(name.data(), other.data(), name.size()) == 0) return i;
  }
  assert(false && "edge assignment must reference a declared local");
  return 0u;
}

static void check_parallel_cycle(const IrCBackendResult& res, uint32_t edge,
                                 const uint64_t* phi_pcs, uint32_t count, CType type) {
  const CFuncAst& fn = res.func_ast;
  assert(fn.local_count <= 32u && count <= 4u);
  int values[32];
  for (auto& v : values) v = -1;
  uint32_t phi_local[4]{};
  for (uint32_t k = 0u; k < count; ++k) {
    bool found = false;
    for (uint32_t i = 0u; i < fn.local_count; ++i) {
      if (fn.locals[i].source_addr != phi_pcs[k]) continue;
      assert(fn.locals[i].type.equals(type));
      phi_local[k] = i;
      values[i] = static_cast<int>(k);
      found = true;
      break;
    }
    assert(found);
  }

  const CStmt* copies[16]{};
  uint32_t n = 0u;
  collect_edge_assignments(fn.body, edge, copies, 16u, n);
  assert(n > count);  // a cycle cannot be executed as a naive sequence
  for (uint32_t i = 0u; i < n; ++i) {
    const CStmt* st = copies[i];
    assert(st->expr && st->rhs);
    assert(st->expr->kind == CEXPR_VAR && st->rhs->kind == CEXPR_VAR);
    const uint32_t dst = local_index(fn, st->expr->text);
    const uint32_t src = local_index(fn, st->rhs->text);
    // A temporary must preserve the actual type, including FP or pointer.
    assert(fn.locals[dst].type.equals(type));
    assert(fn.locals[src].type.equals(type));
    assert(st->expr->type.equals(type) && st->rhs->type.equals(type));
    assert(values[src] >= 0);  // no uninitialized temporary read
    values[dst] = values[src];
  }
  for (uint32_t k = 0u; k < count; ++k) {
    assert(values[phi_local[k]] == static_cast<int>((k + 1u) % count));
  }
}

// 3. E1: PHI out-of-SSA parallel copy — diamond merge & cyclic swap (a, b = b, a)
static void test_e1_phi_diamond_and_cyclic_swap() {
  // 3a: Diamond merge (conditional_value)
  {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));

    IrInst insts[8]{};
    insts[0] = mk_inst(OP_PARAM, 64, 0, 0x3000);
    insts[0].imm = 0;
    insts[1] = mk_inst(OP_CONST, 64, 1, 0x3008);
    insts[1].imm = 10;
    insts[2] = mk_inst(OP_CONST, 64, 2, 0x3010);
    insts[2].imm = 20;
    insts[3] = mk_inst(OP_PHI, 64, 3, 0x3018);
    insts[3].phi_off = 0;
    insts[3].phi_cnt = 2;

    PhiArg phis[2] = {{1, 1}, {2, 2}};
    BlockTerm terms[4]{};
    terms[0] = {TERM_COND_ZERO, 64, 1, 0, 0, 1, 2, 0x3004};
    terms[1] = {TERM_BR, 64, 0, 0, kNoVal, 3, -1, 0x300c};
    terms[2] = {TERM_BR, 64, 0, 0, kNoVal, 3, -1, 0x3014};
    terms[3] = {TERM_RET, 64, 0, 0, 3, -1, -1, 0x301c};

    uint32_t cnt = 4;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 8;
    in.phi_args = phis;
    in.phi_arg_count = 2;
    in.block_terms = terms;
    in.block_count = 4;
    in.entry_block = 0;

    const IrCBackendResult res = run_ir_c_backend(arena, in);
    assert(res.ok);
    assert(res.phi_copy_count == 2u);
    assert(res.unassigned_phi_count == 0u);
    assert(contains(res.printed, "= 10;"));
    assert(contains(res.printed, "= 20;"));
    assert(validate_ir_v2_c_output(res).ok);
  }

  // 3b: Cyclic PHI swap (a, b = b, a) in loop back-edge must emit __phi_tmp
  {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));

    IrInst insts[8]{};
    insts[0] = mk_inst(OP_PARAM, 64, 0, 0x4000);
    insts[0].imm = 0;
    insts[1] = mk_inst(OP_PARAM, 64, 0, 0x4004);
    insts[1].imm = 1;
    insts[2] = mk_inst(OP_PHI, 64, 1, 0x4008);  // phi_a: entry->0, back->phi_b (3)
    insts[2].phi_off = 0;
    insts[2].phi_cnt = 2;
    insts[3] = mk_inst(OP_PHI, 64, 1, 0x400c);  // phi_b: entry->1, back->phi_a (2)
    insts[3].phi_off = 2;
    insts[3].phi_cnt = 2;
    insts[4] = mk_inst(OP_ADD, 64, 2, 0x4014);
    insts[4].src0 = 2;
    insts[4].src1 = 3;

    PhiArg phis[4] = {{0, 0}, {1, 3}, {0, 1}, {1, 2}};
    BlockTerm terms[3]{};
    terms[0] = {TERM_BR, 64, 0, 0, kNoVal, 1, -1, 0x4006};
    terms[1] = {TERM_COND_ZERO, 64, 1, 0, 2, 1, 2, 0x4010};
    terms[2] = {TERM_RET, 64, 0, 0, 4, -1, -1, 0x4018};

    uint32_t cnt = 5;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 8;
    in.phi_args = phis;
    in.phi_arg_count = 4;
    in.block_terms = terms;
    in.block_count = 3;
    in.entry_block = 0;

    const IrCBackendResult res = run_ir_c_backend(arena, in);
    assert(res.ok);
    assert(res.phi_copy_count == 4u);
    assert(res.phi_split_edges == 1u);
    assert(res.unassigned_phi_count == 0u);
    assert(contains(res.printed, "__phi_tmp"));
    assert(validate_ir_v2_c_output(res).ok);
  }

  // 3c: 3-cycle PHI permutation (a <- b, b <- c, c <- a) must emit b = c BEFORE c = __phi_tmp
  {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));

    IrInst insts[10]{};
    insts[0] = mk_inst(OP_PARAM, 64, 0, 0x4000);
    insts[0].imm = 0;
    insts[1] = mk_inst(OP_PARAM, 64, 0, 0x4004);
    insts[1].imm = 1;
    insts[2] = mk_inst(OP_PARAM, 64, 0, 0x4008);
    insts[2].imm = 2;
    insts[3] = mk_inst(OP_PHI, 64, 1, 0x400c);  // a (id=3): entry->0, back->b (4)
    insts[3].phi_off = 0;
    insts[3].phi_cnt = 2;
    insts[4] = mk_inst(OP_PHI, 64, 1, 0x4010);  // b (id=4): entry->1, back->c (5)
    insts[4].phi_off = 2;
    insts[4].phi_cnt = 2;
    insts[5] = mk_inst(OP_PHI, 64, 1, 0x4014);  // c (id=5): entry->2, back->a (3)
    insts[5].phi_off = 4;
    insts[5].phi_cnt = 2;
    insts[6] = mk_inst(OP_ADD, 64, 2, 0x401c);
    insts[6].src0 = 3;
    insts[6].src1 = 4;
    insts[7] = mk_inst(OP_ADD, 64, 2, 0x4020);
    insts[7].src0 = 6;
    insts[7].src1 = 5;

    PhiArg phis[6] = {{0, 0}, {1, 4}, {0, 1}, {1, 5}, {0, 2}, {1, 3}};
    BlockTerm terms[3]{};
    terms[0] = {TERM_BR, 64, 0, 0, kNoVal, 1, -1, 0x400a};
    terms[1] = {TERM_COND_ZERO, 64, 1, 0, 3, 1, 2, 0x4018};
    terms[2] = {TERM_RET, 64, 0, 0, 7, -1, -1, 0x4024};

    uint32_t cnt = 8;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 10;
    in.phi_args = phis;
    in.phi_arg_count = 6;
    in.block_terms = terms;
    in.block_count = 3;
    in.entry_block = 0;

    const IrCBackendResult res = run_ir_c_backend(arena, in);
    assert(res.ok);
    assert(res.phi_copy_count == 6u);
    assert(res.phi_split_edges == 1u);
    assert(res.unassigned_phi_count == 0u);
    assert(contains(res.printed, "__phi_tmp"));
    assert(validate_ir_v2_c_output(res).ok);

    const uint64_t pcs[3] = {0x400cULL, 0x4010ULL, 0x4014ULL};
    check_parallel_cycle(res, 3u, pcs, 3u, CType::u(64u));
  }
}

// A cyclic float/pointer PHI copy must use typed temporaries on the selected
// edge, not a uint64_t local or an unconditional predecessor assignment.
static void test_phi_typed_cycle() {
  for (uint32_t pointer_case = 0u; pointer_case < 2u; ++pointer_case) {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    IrInst insts[8]{};
    insts[0] = mk_inst(OP_PARAM, 64u, 0u, 0x4100);
    insts[1] = mk_inst(OP_PARAM, 64u, 0u, 0x4104);
    insts[2] = mk_inst(OP_PARAM, 64u, 0u, 0x4108);
    insts[3] = mk_inst(OP_PHI, 64u, 1u, 0x4110);
    insts[4] = mk_inst(OP_PHI, 64u, 1u, 0x4114);
    insts[2].slot = reg_slot_gp(2u);
    for (uint32_t k = 0u; k < 2u; ++k) {
      insts[k].slot = insts[k + 3u].slot =
          pointer_case ? reg_slot_gp(static_cast<uint8_t>(k)) : reg_slot_vec(static_cast<uint8_t>(k));
      insts[k].reg_class = insts[k + 3u].reg_class =
          pointer_case ? REG_CLASS_GP : REG_CLASS_VEC;
      insts[k + 3u].phi_off = k * 2u;
      insts[k + 3u].phi_cnt = 2u;
    }
    PhiArg phis[4] = {{0, 0}, {1, 4}, {0, 1}, {1, 3}};
    BlockTerm terms[3]{};
    terms[0] = {TERM_BR, 64, 0, 0, kNoVal, 1, -1, 0x410c};
    terms[1] = {TERM_COND_ZERO, 64, 1, 0, 2, 1, 2, 0x4118};
    terms[2] = {TERM_RET, 64, 0, 0, 3, -1, -1, 0x411c};
    IrType ty[8];
    TypeSource src[8];
    for (uint32_t i = 0u; i < 8u; ++i) {
      ty[i] = IrType::unknown();
      src[i] = TypeSource::NONE;
    }
    if (pointer_case) {
      for (uint32_t k = 0u; k < 2u; ++k) {
        ty[k] = ty[k + 3u] = parse_c_type("int32_t *");
        src[k] = src[k + 3u] = TypeSource::USER_CONTEXT;
      }
    }
    uint32_t cnt = 5u;
    IrTypeMap types{cnt, ty, src};
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 8u;
    in.phi_args = phis;
    in.phi_arg_count = 4u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.types = &types;
    IrCBackendConfig cfg{};
    cfg.ret_type = pointer_case ? CType::ptr_to(CType::i(32u)) : CType::f(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    assert(res.ok && validate_ir_v2_c_output(res).ok);
    assert(res.phi_copy_count == 4u && res.phi_split_edges == 1u);
    const uint64_t pcs[2] = {0x4110ULL, 0x4114ULL};
    check_parallel_cycle(res, 3u, pcs, 2u, cfg.ret_type);
  }
}

// 4. E3: Explicit handling for ROR, CLZ, RBIT, REV, EXTR, BFM, FP_ABS, FP_SQRT, NEON/SYS/PAC
static void test_e3_explicit_ops_zero_unhandled() {
  const IrOp ops[] = {
      OP_ROR, OP_CLZ, OP_RBIT, OP_REV, OP_EXTR, OP_BFM,
      OP_FP_ABS, OP_FP_SQRT, OP_FP_MADD, OP_FP_MSUB,
      OP_ATOMIC_RMW, OP_ATOMIC_CAS, OP_NEON_INTRINSIC, OP_SYS_INTRINSIC, OP_PAC_INTRINSIC,
  };
  for (IrOp op : ops) {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));

    IrInst insts[6]{};
    insts[0] = mk_inst(OP_PARAM, 64, 0, 0x5000);
    insts[0].imm = 0;
    insts[1] = mk_inst(OP_PARAM, 64, 0, 0x5004);
    insts[1].imm = 1;
    insts[2] = mk_inst(OP_PARAM, 64, 0, 0x5008);
    insts[2].imm = 2;
    insts[3] = mk_inst(op, 64, 0, 0x500c);
    insts[3].src0 = 0;
    insts[3].src1 = 1;
    insts[3].src2 = 2;
    insts[3].imm = 4;

    BlockTerm terms[1]{};
    terms[0] = {TERM_RET, 64, 0, 0, 3, -1, -1, 0x5010};

    uint32_t cnt = 4;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 6;
    in.block_terms = terms;
    in.block_count = 1;
    in.entry_block = 0;

    const IrCBackendResult res = run_ir_c_backend(arena, in);
    assert(res.ok);
    assert(res.unhandled_op_count == 0u);
    assert(validate_ir_v2_c_output(res).ok);
  }
}

// 5. E7 + Validator fail-closed tests
static void test_validator_fail_closed_and_void_return() {
  // 5a. Void return never emits return <expr>
  {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    IrInst insts[2]{};
    insts[0] = mk_inst(OP_CONST, 64, 0, 0x6000);
    insts[0].imm = 42;
    BlockTerm terms[1]{};
    terms[0] = {TERM_RET, 64, 0, 0, 0, -1, -1, 0x6004};
    uint32_t cnt = 1;
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 2;
    in.block_terms = terms;
    in.block_count = 1;
    in.entry_block = 0;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::void_t();
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    assert(res.ok);
    assert(!contains(res.printed, "return 42;"));
    assert(validate_ir_v2_c_output(res).ok);
  }

  // 5b. Validator rejects unhandled ops, unassigned PHI, truncated output, and void return-value
  {
    IrCBackendResult bad{};
    bad.unhandled_op_count = 1u;
    assert(!validate_ir_v2_c_output(bad).ok);
  }
  {
    IrCBackendResult bad{};
    bad.unassigned_phi_count = 1u;
    assert(!validate_ir_v2_c_output(bad).ok);
  }
  {
    IrCBackendResult bad{};
    bad.printed.truncated = true;
    assert(!validate_ir_v2_c_output(bad).ok);
  }
  {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    CAstBuilder b(&arena);
    IrCBackendResult bad{};
    bad.func_ast.ret_type = CType::void_t();
    bad.func_ast.body = b.make_return(b.make_const_int(7, CType::i(64)));
    const IrCValidateResult vr = validate_ir_v2_c_output(bad);
    assert(!vr.ok);
    assert(vr.void_return_value_count == 1u);
  }
}

}  // namespace

int main() {
  test_e2_select_operand_order();
  test_e4_fp_mov_immediate();
  test_e1_phi_diamond_and_cyclic_swap();
  test_phi_typed_cycle();
  test_e3_explicit_ops_zero_unhandled();
  test_validator_fail_closed_and_void_return();
  std::printf("test_ir_c_validate_native: ALL PASS\n");
  return 0;
}
