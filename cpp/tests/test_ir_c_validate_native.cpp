#include <initializer_list>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_validate.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ctype_bridge.hpp"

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

  // 3c: 3-cycle PHI permutation (a <- b, b <- c, c <- a) must save every incoming value before writing any destination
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
    assert(res.phi_temp_count == 3u);
    assert(res.unassigned_phi_count == 0u);
    assert(contains(res.printed, "__phi_tmp"));
    assert(validate_ir_v2_c_output(res).ok);

    // All three typed temporary assignments precede the first copy back.
    const char* txt = res.printed.text;
    assert(txt != nullptr);
    const char* save1 = std::strstr(txt, "__phi_tmp1 = ");
    const char* save2 = std::strstr(txt, "__phi_tmp2 = ");
    const char* save3 = std::strstr(txt, "__phi_tmp3 = ");
    const char* read1 = std::strstr(txt, "= __phi_tmp1;");
    const char* read2 = std::strstr(txt, "= __phi_tmp2;");
    const char* read3 = std::strstr(txt, "= __phi_tmp3;");
    assert(save1 && save2 && save3 && read1 && read2 && read3);
    assert(save1 < save2 && save2 < save3);
    assert(save3 < read1 && save3 < read2 && save3 < read3);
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
    CAstBuilder type_builder(&arena);
    cfg.ret_type = pointer_case ? ctype_from_ir_type(type_builder, ty[3]) : CType::f(64u);
    assert(!pointer_case || cfg.ret_type.ptr_depth == 1u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    assert(res.ok && validate_ir_v2_c_output(res).ok);
    assert(res.phi_copy_count == 4u && res.phi_split_edges == 1u);
    const uint64_t pcs[2] = {0x4110ULL, 0x4114ULL};
    check_parallel_cycle(res, 3u, pcs, 2u, cfg.ret_type);
  }
}

// 4. E3: Explicit lowering; opaque PAC remains diagnostic-only.
static void test_e3_explicit_ops_zero_unhandled() {
  const IrOp ops[] = {
      OP_ROR, OP_CLZ, OP_RBIT, OP_REV, OP_EXTR, OP_BFM,
      OP_FP_ABS, OP_FP_SQRT, OP_FP_MADD, OP_FP_MSUB,
      OP_ATOMIC_RMW, OP_ATOMIC_CAS, OP_NEON_INTRINSIC, OP_SYS_INTRINSIC, OP_PAC_INTRINSIC,
  };
  const size_t valid_count = sizeof(ops) / sizeof(ops[0]);
  for (size_t op_idx = 0; op_idx <= valid_count + 1; ++op_idx) {
    const bool malformed_rev = op_idx == valid_count;
    const bool malformed_clz = op_idx == valid_count + 1;
    const IrOp op = malformed_rev ? OP_REV : malformed_clz ? OP_CLZ : ops[op_idx];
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
    if (op == OP_CLZ) {
      insts[3].reg_class = REG_CLASS_GP;
      insts[3].subop = malformed_clz ? BITOP_RBIT : BITOP_CLZ;
      insts[3].src1 = insts[3].src2 = kNoVal;
    }
    if (op == OP_REV) {
      insts[3].reg_class = REG_CLASS_GP;
      insts[3].subop = malformed_rev ? BITOP_CLZ : BITOP_REV;
      insts[3].src1 = insts[3].src2 = kNoVal;
    }
    // D8-R1-004: the zero tag means LDXR. Exercise the actual RMW tag.
    if (op == OP_ATOMIC_RMW) insts[3].subop = ATOMIC_LDADD;
    if (op == OP_ATOMIC_CAS) {
      insts[3].reg_class = REG_CLASS_GP;
      insts[3].subop = ATOMIC_CAS;
    }
    if (op == OP_NEON_INTRINSIC) {
      insts[0].reg_class = insts[1].reg_class = insts[3].reg_class = REG_CLASS_VEC;
      insts[0].width = insts[1].width = insts[3].width = 128u;
      insts[3].vec_arrangement = ARR_4S;
      insts[3].subop = IR_NEON_FADD;
      insts[3].src2 = kNoVal;
    }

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
    if (op == OP_PAC_INTRINSIC) {
      assert(res.unhandled_op_count == 1u);
      assert(contains(res.printed, "__hex_pac_op"));
      assert(!validate_ir_v2_c_output(res).ok);
    } else if (op == OP_NEON_INTRINSIC || malformed_rev || malformed_clz) {
      assert(res.unhandled_op_count != 0u);
      assert(!validate_ir_v2_c_output(res).ok);
    } else {
      assert(res.unhandled_op_count == 0u);
      assert(validate_ir_v2_c_output(res).ok);
    }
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

  // B6-004: the validator's depth limit is a rejection, never success.
  for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    CAstBuilder b(&arena);
    IrCBackendResult res{};
    res.func_ast.ret_type = CType::void_t();
    CStmt*& body = res.func_ast.body;
    body = b.make_return(b.make_const_int(42));
    for (unsigned i = 0u; i < 130u; ++i) body = b.make_block(&body, 1u);
    const auto deep = validate_ir_v2_c_output(res, intent);
    assert(!deep.ok && deep.incomplete_ast);
    body = b.make_while(b.make_const_int(1), b.make_block(nullptr, 0u));
    const auto spin = validate_ir_v2_c_output(res, intent);
    assert(spin.ok && spin.empty_loop_body_count == 1u);
    body->body = nullptr;
    const auto missing = validate_ir_v2_c_output(res, intent);
    assert(!missing.ok && missing.incomplete_ast);
  }
}


// A PHI with one missing incoming edge must not pass merely because a local
// was declared or another predecessor happened to assign it.
static void test_missing_phi_predecessor_rejected() {
  hex::Arena arena;
  arena.init_fixed(g_val_arena, sizeof(g_val_arena));
  IrInst insts[8]{};
  insts[0] = mk_inst(OP_PARAM, 64, 0, 0x7000);
  insts[0].slot = reg_slot_gp(0u);
  insts[1] = mk_inst(OP_CONST, 64, 1, 0x7008);
  insts[1].imm = 42u;
  insts[2] = mk_inst(OP_PHI, 64, 3, 0x7018);
  insts[2].phi_cnt = 1u;
  PhiArg phis[1] = {{1u, 1u}};
  BlockTerm terms[4]{};
  terms[0] = {TERM_COND_ZERO, 64, 1, 0, 0, 1, 2, 0x7004};
  terms[1] = {TERM_BR, 64, 0, 0, kNoVal, 3, -1, 0x700c};
  terms[2] = {TERM_BR, 64, 0, 0, kNoVal, 3, -1, 0x7014};
  terms[3] = {TERM_RET, 64, 0, 0, 2, -1, -1, 0x701c};
  uint32_t cnt = 3;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &cnt;
  in.inst_cap = 8u;
  in.phi_args = phis;
  in.phi_arg_count = 1u;
  in.block_terms = terms;
  in.block_count = 4u;
  const auto res = run_ir_c_backend(arena, in);
  assert(res.ok);
  assert(res.unassigned_phi_count > 0u);
  assert(!validate_ir_v2_c_output(res).ok);
}

static bool same_name(hex::StringView a, hex::StringView b) {
  return a.size() == b.size() && std::memcmp(a.data(), b.data(), a.size()) == 0;
}

// Execute the limited straight-line AST subset of this fixture. In particular,
// reading a local before its defining assignment is a test failure.
static uint64_t eval_chain(const CFuncAst& fn, const CExpr* e, const uint64_t* args,
                           const uint64_t* vals, const bool* initialized) {
  assert(e);
  switch (e->kind) {
    case CEXPR_VAR: {
      for (uint32_t i = 0; i < fn.param_count; ++i) {
        if (same_name(fn.params[i].name, e->text)) return args[i];
      }
      const uint32_t i = local_index(fn, e->text);
      assert(initialized[i]);
      return vals[i];
    }
    case CEXPR_CONST_INT: return e->int_val;
    case CEXPR_CAST: return eval_chain(fn, e->lhs, args, vals, initialized);
    case CEXPR_BINARY: {
      const auto a = eval_chain(fn, e->lhs, args, vals, initialized);
      const auto b = eval_chain(fn, e->rhs, args, vals, initialized);
      if (e->op == CBIN_ADD) return a + b;
      if (e->op == CBIN_BIT_XOR) return a ^ b;
      assert(false && "unexpected chain binary operation");
      break;
    }
    default: assert(false && "unexpected chain expression");
  }
  return 0u;
}

static void test_long_ssa_chain_defined_before_use() {
  hex::Arena arena;
  arena.init_fixed(g_val_arena, sizeof(g_val_arena));
  IrInst insts[96]{};
  insts[0] = mk_inst(OP_PARAM, 64, 0, 0x8000);
  insts[0].slot = reg_slot_gp(0u);
  insts[1] = mk_inst(OP_PARAM, 64, 0, 0x8004);
  insts[1].slot = reg_slot_gp(1u);
  for (uint32_t i = 2u; i < 74u; ++i) {
    insts[i] = mk_inst(i % 2u == 0u ? OP_ADD : OP_XOR, 64, 0, 0x8000 + 4u * i);
    insts[i].src0 = i == 2u ? 0u : i - 1u;
    insts[i].src1 = 1u;
  }
  uint32_t cnt = 74u;
  BlockTerm term{TERM_RET, 64, 0, 0, 73, -1, -1, 0x8128};
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &cnt;
  in.inst_cap = 96u;
  in.block_terms = &term;
  in.block_count = 1u;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);
  const auto res = run_ir_c_backend(arena, in, cfg);
  assert(res.ok && validate_ir_v2_c_output(res).ok);
  const auto& fn = res.func_ast;
  assert(fn.param_count == 2u && fn.local_count > 0u && fn.local_count <= 96u);
  assert(fn.body && fn.body->kind == CSTMT_BLOCK);
  const uint64_t samples[][2] = {{0u, 1u}, {0xfffffffffffffff0ULL, 0x1020304050607080ULL},
                                 {0x8000000000000000ULL, 0xffffffffffffffffULL}};
  for (const auto& args : samples) {
    uint64_t vals[96]{};
    bool initialized[96]{};
    uint64_t expected = args[0];
    for (uint32_t i = 2u; i < 74u; ++i) {
      expected = i % 2u == 0u ? expected + args[1] : expected ^ args[1];
    }
    bool returned = false;
    for (uint32_t i = 0; i < fn.body->stmt_count; ++i) {
      const auto* st = fn.body->stmts[i];
      if (st->kind == CSTMT_ASSIGN) {
        assert(st->expr && st->expr->kind == CEXPR_VAR);
        const uint32_t dst = local_index(fn, st->expr->text);
        vals[dst] = eval_chain(fn, st->rhs, args, vals, initialized);
        initialized[dst] = true;
      } else if (st->kind == CSTMT_RETURN) {
        assert(eval_chain(fn, st->expr, args, vals, initialized) == expected);
        returned = true;
      } else {
        assert(st->kind == CSTMT_COMMENT);
      }
    }
    assert(returned);
  }
}

// AUDIT-R1-D-002 negative control: at this revision atomic CAS does not
// use the regular load/store pointer summaries. The real backend preserves
// a full-width index and only emits a narrow cast when the IR asks for one.
// Probe the emitted pointer expression without dereferencing an address.
static void test_atomic_signed_index_width() {
  constexpr uint8_t source_widths[] = {64u, 32u};
  for (const uint8_t src_bits : source_widths) {
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    IrInst insts[12]{};
    const auto set = [&](uint32_t i, IrOp op, uint32_t a = kNoVal, uint32_t b = kNoVal) {
      insts[i] = mk_inst(op, 64u, 0u, 0x9200u + 4u * i);
      insts[i].reg_class = REG_CLASS_GP;
      insts[i].src0 = a;
      insts[i].src1 = b;
    };
    for (uint32_t i = 0; i < 4u; ++i) {
      set(i, OP_PARAM);
      insts[i].slot = reg_slot_gp(i);
      insts[i].imm = i;
    }
    set(4, OP_SEXT, 1);
    insts[4].imm = src_bits;
    set(5, OP_CONST);
    insts[5].imm = 3;
    set(6, OP_SHL, 4, 5);
    set(7, OP_ADD, 0, 6);
    set(8, OP_ATOMIC_CAS, 7, 2);
    insts[8].src2 = 3u;
    insts[8].subop = ATOMIC_CAS;
    insts[8].mem_bytes = 8u;
    uint32_t count = 9u;
    BlockTerm term{TERM_RET, 64, 0, 0, 8, -1, -1, 0x9224};
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &count;
    in.inst_cap = 12u;
    in.block_terms = &term;
    in.block_count = 1u;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(64u);
    const auto res = run_ir_c_backend(arena, in, cfg);
    assert(res.ok && validate_ir_v2_c_output(res).ok);
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
    assert(contains(res.printed, "(int32_t)") == (src_bits == 32u));
  }
}

static void test_atomic_cas_fail_closed_and_diag() {
  auto make_cas_base = [](IrInst* insts) {
    insts[0] = mk_inst(OP_PARAM, 64, 0, 0x9000);
    insts[0].slot = reg_slot_gp(0u);
    insts[0].imm = 0u;
    insts[1] = mk_inst(OP_PARAM, 64, 0, 0x9004);
    insts[1].slot = reg_slot_gp(1u);
    insts[1].imm = 1u;
    insts[2] = mk_inst(OP_PARAM, 64, 0, 0x9008);
    insts[2].slot = reg_slot_gp(2u);
    insts[2].imm = 2u;
    insts[3] = mk_inst(OP_ATOMIC_CAS, 64, 0, 0x900c);
    insts[3].reg_class = REG_CLASS_GP;
    insts[3].subop = ATOMIC_CAS;
    insts[3].mem_bytes = 8u;
    insts[3].mem_flags = 0u;
    insts[3].src0 = 0u;
    insts[3].src1 = 1u;
    insts[3].src2 = 2u;
  };
  auto run_cas = [](IrInst* insts, uint32_t cnt, uint32_t ret_val,
                    const IrCBackendConfig& cfg = {},
                    const TilSymbolTable* symbols = nullptr) -> IrCBackendResult {
    static BlockTerm term{};
    term = {TERM_RET, 64, 0, 0, ret_val, -1, -1, 0x9010};
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = 8u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.entry_block = 0u;
    in.til_syms = symbols;
    IrCBackendConfig c = cfg;
    c.ret_type = CType::u(64u);
    return run_ir_c_backend(arena, in, c);
  };

  // Unmaterialized OP_ATOMIC_CAS (REG_CLASS_MEM) with live use must fail closed
  // on both statement emission and build_inst_rhs (baseline had unhandled==1 and
  // emitted a second __hex_atomic_cas(19, ...) without width/mem_flags or bump).
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[3].reg_class = REG_CLASS_MEM;
    insts[3].mem_flags = IR_MEM_ACQUIRE | IR_MEM_RELEASE;
    const auto res = run_cas(insts, 4u, 3u);
    assert(res.ok && !validate_ir_v2_c_output(res).ok);
    assert(res.unhandled_op_count == 2u);
    assert(res.func_ast.diagnostic_unsupported_calls);
    assert(!contains(res.printed, "__atomic_compare_exchange_n"));
    assert(contains(res.printed, "__hex_atomic_cas(19, 8, 64, 0xC, a1, a2, a3)"));
  }

  // Unmaterialized CAS with missing src0 must mark slot 0 as __hex_unknown
  // without truncating src1/src2 or fabricating NULL.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[3].reg_class = REG_CLASS_MEM;
    insts[3].mem_flags = IR_MEM_RELEASE;
    insts[3].src0 = kNoVal;
    const auto res = run_cas(insts, 4u, 3u);
    assert(res.ok && !validate_ir_v2_c_output(res).ok);
    assert(res.unhandled_op_count == 2u);
    assert(!contains(res.printed, "__atomic_compare_exchange_n"));
    assert(contains(res.printed, "__hex_atomic_cas(19, 8, 64, 0x8, __hex_unknown, a2, a3)"));
  }

  // Negative controls that wrongly validated green on baseline 39f0a3ea:
  struct NegCase {
    const char* expect_sub;
    void (*mutate)(IrInst*);
  };
  const NegCase neg_cases[] = {
      {"__hex_atomic_cas(19, 8, 64, 0, __hex_unknown, a2, a3)", [](IrInst* ins) { ins[3].src0 = kNoVal; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, __hex_unknown, a3)", [](IrInst* ins) { ins[3].src1 = kNoVal; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, a2, __hex_unknown)", [](IrInst* ins) { ins[3].src2 = kNoVal; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, __hex_unknown, a3)", [](IrInst* ins) { ins[3].src1 = 3u; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, a2, __hex_unknown)", [](IrInst* ins) { ins[2].dead = 1u; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[1].reg_class = REG_CLASS_VEC; }},
      {"__hex_atomic_cas(19, 3, 32, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_bytes = 3u; ins[3].width = 32u; }},
      {"__hex_atomic_cas(19, 16, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_bytes = 16u; }},
      {"__hex_atomic_cas(19, 0, 0, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_bytes = 0u; ins[3].width = 0u; }},
      {"__hex_atomic_cas(19, 0, 24, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_bytes = 0u; ins[3].width = 24u; }},
      {"__hex_atomic_cas(19, 0, 128, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_bytes = 0u; ins[3].width = 128u; }},
      {"__hex_atomic_cas(19, 8, 32, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_bytes = 8u; ins[3].width = 32u; }},
      {"__hex_atomic_cas(19, 8, 64, 0x14, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_flags = IR_MEM_VOLATILE | IR_MEM_ACQUIRE; }},
      {"__hex_atomic_cas(19, 8, 64, 0x1, a1, a2, a3)", [](IrInst* ins) { ins[3].mem_flags = IR_MEM_SIGNED; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].is_signed_hint = 1u; }},
      {"__hex_atomic_cas(0, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].subop = ATOMIC_LDXR; }},
      {"__hex_atomic_cas(10, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].subop = ATOMIC_LDADD; }},
      {"__hex_atomic_cas(18, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].subop = ATOMIC_SWP; }},
      {"__hex_atomic_cas(99, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].subop = 99u; }},
      {"__hex_atomic_cas(19, 8, 64, 0, a1, a2, a3)", [](IrInst* ins) { ins[3].reg_class = REG_CLASS_VEC; }},
  };
  for (const auto& nc : neg_cases) {
    IrInst insts[8]{};
    make_cas_base(insts);
    nc.mutate(insts);
    const auto res = run_cas(insts, 4u, 3u);
    assert(res.ok);
    assert(res.unhandled_op_count != 0u);
    assert(!validate_ir_v2_c_output(res).ok);
    assert(res.func_ast.diagnostic_unsupported_calls);
    assert(!contains(res.printed, "__atomic_compare_exchange_n"));
    assert(contains(res.printed, nc.expect_sub));
  }

  // Positive controls: widths 1/2/4/8, mem_bytes=0 width fallback (32/64), and orderings.
  struct PosCase {
    uint8_t mem_bytes;
    uint8_t width;
    uint8_t mem_flags;
    const char* ptr_ty;
    const char* succ;
    const char* fail;
  };
  const PosCase pos_cases[] = {
      {1u, 32u, 0u, "(uint8_t*)", "__ATOMIC_RELAXED", "__ATOMIC_RELAXED"},
      {2u, 32u, IR_MEM_ACQUIRE, "(uint16_t*)", "__ATOMIC_ACQUIRE", "__ATOMIC_ACQUIRE"},
      {4u, 32u, IR_MEM_RELEASE, "(uint32_t*)", "__ATOMIC_RELEASE", "__ATOMIC_RELAXED"},
      {8u, 64u, IR_MEM_ACQUIRE | IR_MEM_RELEASE, "(uint64_t*)", "__ATOMIC_ACQ_REL", "__ATOMIC_ACQUIRE"},
      {0u, 32u, 0u, "(uint32_t*)", "__ATOMIC_RELAXED", "__ATOMIC_RELAXED"},
      {0u, 64u, IR_MEM_ACQUIRE, "(uint64_t*)", "__ATOMIC_ACQUIRE", "__ATOMIC_ACQUIRE"},
  };
  for (const auto& pc : pos_cases) {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[3].mem_bytes = pc.mem_bytes;
    insts[3].width = pc.width;
    insts[3].mem_flags = pc.mem_flags;
    const auto res = run_cas(insts, 4u, 3u);
    assert(res.ok && res.unhandled_op_count == 0u && validate_ir_v2_c_output(res).ok);
    assert(!res.func_ast.diagnostic_unsupported_calls);
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
    assert(contains(res.printed, pc.ptr_ty));
    assert(contains(res.printed, pc.succ));
    assert(contains(res.printed, pc.fail));
  }

  // Copy-chain edge cases past follow_copies()'s 16-hop limit & HEX-AUD-010 narrowing copy.
  auto run_cas_big = [](IrInst* insts, uint32_t cnt, uint32_t cap, uint32_t ret_val) -> IrCBackendResult {
    static BlockTerm term{};
    term = {TERM_RET, 64, 0, 0, ret_val, -1, -1, 0x9090};
    hex::Arena arena;
    arena.init_fixed(g_val_arena, sizeof(g_val_arena));
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &cnt;
    in.inst_cap = cap;
    in.block_terms = &term;
    in.block_count = 1u;
    in.entry_block = 0u;
    IrCBackendConfig c{};
    c.ret_type = CType::u(64u);
    return run_ir_c_backend(arena, in, c);
  };
  // 17-hop OP_COPY chain ending in REG_CLASS_VEC must fail closed.
  {
    IrInst insts[24]{};
    make_cas_base(insts);
    insts[1].reg_class = REG_CLASS_VEC;
    uint32_t prev = 1u;
    for (uint32_t k = 0u; k < 17u; ++k) {
      const uint32_t id = 4u + k;
      insts[id] = mk_inst(OP_COPY, 64u, 0u, 0x9100u + k * 4u);
      insts[id].reg_class = REG_CLASS_GP;
      insts[id].src0 = prev;
      prev = id;
    }
    insts[3].src1 = prev;
    const auto res = run_cas_big(insts, 21u, 24u, 3u);
    assert(res.ok && res.unhandled_op_count != 0u && !validate_ir_v2_c_output(res).ok);
    assert(!contains(res.printed, "__atomic_compare_exchange_n"));
  }
  // PR #10088: Broken copy chains fail closed and leave the compare operand unknown.
  // The 32-bit copy checks a dangling source hidden behind a narrowing conversion.
  struct BrokenCopyCase {
    uint8_t width;
    uint32_t src;
    uint32_t next_src;
  };
  const BrokenCopyCase broken_copies[] = {
      {64u, kNoVal, 1u},  // Missing source.
      {64u, 6u, 1u},      // Past the last instruction, inside inst_cap.
      {64u, 4u, 1u},      // Self-reference.
      {64u, 5u, 4u},      // Two-copy cycle.
      {32u, 5u, kNoVal},  // Dangling source after a narrowing copy.
  };
  bool copy_diagnostics_ok = true;
  for (const auto& broken : broken_copies) {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[4] = mk_inst(OP_COPY, broken.width, 0u, 0x9200u);
    insts[4].reg_class = REG_CLASS_GP;
    insts[4].src0 = broken.src;
    insts[5] = mk_inst(OP_COPY, 64u, 0u, 0x9204u);
    insts[5].reg_class = REG_CLASS_GP;
    insts[5].src0 = broken.next_src;
    insts[3].src1 = 4u;
    const auto res = run_cas_big(insts, 6u, 8u, 3u);
    assert(res.ok && res.unhandled_op_count != 0u && !validate_ir_v2_c_output(res).ok);
    assert(!contains(res.printed, "__atomic_compare_exchange_n"));
    if (!contains(res.printed, "__hex_atomic_cas(19, 8, 64, 0, a1, __hex_unknown, a3)")) {
      std::fprintf(stderr, "CAS diagnostic for copy sources %u and %u:\n%s\n",
                   broken.src, broken.next_src, res.printed.text);
      copy_diagnostics_ok = false;
    }
  }
  assert(copy_diagnostics_ok);
  // HEX-AUD-010 valid width-32 narrowing OP_COPY of 64-bit param remains admitted.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[4] = mk_inst(OP_COPY, 32u, 0u, 0x9300u);
    insts[4].reg_class = REG_CLASS_GP;
    insts[4].src0 = 1u;
    insts[3].mem_bytes = 4u;
    insts[3].width = 32u;
    insts[3].src1 = 4u;
    const auto res = run_cas_big(insts, 5u, 8u, 3u);
    assert(res.ok && res.unhandled_op_count == 0u && validate_ir_v2_c_output(res).ok);
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
  }

  // Unused valid CAS still emits once and validates clean.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[3].mem_flags = IR_MEM_RELEASE;
    const auto res = run_cas(insts, 4u, 0u);
    assert(res.ok && res.unhandled_op_count == 0u && validate_ir_v2_c_output(res).ok);
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
  }

  // SP-class operand (e.g. comparing against stack pointer) remains admitted.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[1].reg_class = REG_CLASS_SP;
    const auto res = run_cas(insts, 4u, 3u);
    assert(res.ok && res.unhandled_op_count == 0u && validate_ir_v2_c_output(res).ok);
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
  }

  // __cas_exp_3 name collision must pick suffix __cas_exp_3_1 with unhandled_op_count == 0.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    IrCBackendConfig c{};
    c.naming.default_func_name = "__cas_exp_3";
    c.naming.default_func_name_len = 11u;
    const auto res = run_cas(insts, 4u, 3u, c);
    assert(res.ok && res.unhandled_op_count == 0u && validate_ir_v2_c_output(res).ok);
    assert(!res.func_ast.diagnostic_unsupported_calls);
    assert(!contains(res.printed, "uint64_t __cas_exp_3;"));
    assert(contains(res.printed, "__cas_exp_3_1"));
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
  }

  // D8-R1-004/005: an unknown operation cannot be rendered as LDADD,
  // even with a dead result. A collision must not shadow the function.
  for (unsigned tag : {0u, 255u, unsigned(ATOMIC_LDADD), unsigned(ATOMIC_LDSMAX)}) {
    for (uint32_t ret : {0u, 3u}) {
      IrInst insts[8]{};
      make_cas_base(insts);
      insts[3].op = OP_ATOMIC_RMW;
      insts[3].subop = static_cast<uint8_t>(tag);
      insts[3].src2 = kNoVal;
      IrCBackendConfig c{};
      c.naming.default_func_name = "__at_ptr_3";
      c.naming.default_func_name_len = 10u;
      const auto res = run_cas(insts, 4u, ret, c);
      const bool valid = tag == ATOMIC_LDADD || tag == ATOMIC_LDSMAX;
      assert(res.ok && res.unhandled_op_count == (valid ? 0u : 1u));
      assert(validate_ir_v2_c_output(res).ok == valid);
      assert(contains(res.printed, "__atomic_fetch_add(") == (tag == ATOMIC_LDADD));
      assert(contains(res.printed, "__hex_atomic_rmw(") == !valid);
      if (tag == ATOMIC_LDSMAX) {
        assert(contains(res.printed, "__at_ptr_3_1"));
        assert(contains(res.printed, "__atomic_compare_exchange_n("));
      }
    }
  }

  // PR #10199: the function claims the base name, and an external call
  // after the RMW claims the first suffix. The local must shadow neither.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[3].op = OP_ATOMIC_RMW;
    insts[3].subop = ATOMIC_LDSMAX;
    insts[3].src2 = kNoVal;
    insts[4] = mk_inst(OP_CALL, 64, 0, 0x9010);
    insts[4].imm = 0xa000u;
    const TilAddrSymbol callee{insts[4].imm, "__at_ptr_3_1", 12u};
    const TilSymbolTable symbols{&callee, 1u};
    IrCBackendConfig c{};
    c.naming.default_func_name = "__at_ptr_3";
    c.naming.default_func_name_len = 10u;
    c.printer.emit_unk_extern_decls = true;
    c.printer.emit_stdint_header = true;
    const auto res = run_cas(insts, 5u, 4u, c, &symbols);
    assert(res.ok && !res.unhandled_op_count && validate_ir_v2_c_output(res).ok);
    assert(contains(res.printed, "extern uint64_t __at_ptr_3_1();"));
    assert(contains(res.printed, "= __at_ptr_3_1();"));
    assert(contains(res.printed, "uint64_t* __at_ptr_3_2;"));
    assert(contains(res.printed, "__atomic_compare_exchange_n("));
  }

  // Unused malformed CAS (REG_CLASS_MEM, result not read) still fails closed.
  {
    IrInst insts[8]{};
    make_cas_base(insts);
    insts[3].reg_class = REG_CLASS_MEM;
    const auto res = run_cas(insts, 4u, 0u);
    assert(res.ok && res.unhandled_op_count == 1u && !validate_ir_v2_c_output(res).ok);
    assert(!contains(res.printed, "__atomic_compare_exchange_n"));
    assert(contains(res.printed, "__hex_atomic_cas(19, 8, 64, 0, a1, a2, a3)"));
  }
}

}  // namespace

int main() {
  test_e2_select_operand_order();
  test_e4_fp_mov_immediate();
  test_e1_phi_diamond_and_cyclic_swap();
  test_phi_typed_cycle();
  test_missing_phi_predecessor_rejected();
  test_long_ssa_chain_defined_before_use();
  test_e3_explicit_ops_zero_unhandled();
  test_atomic_signed_index_width();
  test_atomic_cas_fail_closed_and_diag();
  test_validator_fail_closed_and_void_return();
  std::printf("test_ir_c_validate_native: ALL PASS\n");
  return 0;
}
