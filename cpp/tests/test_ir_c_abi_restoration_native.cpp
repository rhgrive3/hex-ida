#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <unistd.h>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_validate.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/ir_ssa_call_abi.hpp"

using namespace hex::decompiler::ir;

namespace {

static uint32_t g_checks = 0u;

#define CHECK(cond)                                                              \
  do {                                                                           \
    ++g_checks;                                                                  \
    if (!(cond)) {                                                               \
      std::fprintf(stderr, "[FAIL] %s:%d: %s\n", __FILE__, __LINE__, #cond);     \
      std::exit(1);                                                              \
    }                                                                            \
  } while (0)

static bool contains_str(const char* hay, const char* needle) {
  return hay != nullptr && std::strstr(hay, needle) != nullptr;
}

static uint32_t count_substr(const char* hay, const char* needle) {
  const size_t nlen = std::strlen(needle);
  if (!hay || nlen == 0u) return 0u;
  uint32_t cnt = 0u;
  const char* p = hay;
  while ((p = std::strstr(p, needle)) != nullptr) {
    ++cnt;
    p += nlen;
  }
  return cnt;
}

static IrInst make_inst(IrOp op, uint32_t blk, uint64_t pc, uint8_t reg_class,
                        uint8_t slot, uint8_t width) {
  IrInst ins{};
  ins.op = op;
  ins.block = blk;
  ins.pc = pc;
  ins.reg_class = reg_class;
  ins.slot = slot;
  ins.width = width;
  ins.src0 = kNoVal;
  ins.src1 = kNoVal;
  ins.src2 = kNoVal;
  ins.mem_token = kNoVal;
  return ins;
}

static void test_hfa_and_struct_packed_call_args_and_sret_x8() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  // Synthetic SSA function calling sub_2000(x8_sret_buf, float4_hfa(v0..v3), struct16(x0, x1))
  IrInst insts[16]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 8u, 64u);
  insts[1] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0 + 0u, 32u);
  insts[2] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0 + 1u, 32u);
  insts[3] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0 + 2u, 32u);
  insts[4] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0 + 3u, 32u);
  insts[5] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 0u, 64u);
  insts[6] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 1u, 64u);
  insts[7] = make_inst(OP_CALL, 0u, 0x1004ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[7].imm = 0x2000ULL;
  insts[8] = make_inst(OP_CONST, 0u, 0x1008ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[8].imm = 0ULL;
  uint32_t inst_count = 9u;

  uint64_t block_addrs[1] = {0x1000ULL};
  BlockTerm terms[1]{};
  terms[0].op = TERM_RET;
  terms[0].val = 8u;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;

  SsaCallSite site{};
  site.call_inst_id = 7u;
  site.target = 0x2000ULL;
  site.has_proto = true;
  site.abi.uses_x8_sret = true;
  site.sret_value_id = 0u;
  site.arg_count = 2u;
  site.abi.arg_count = 2u;

  // Arg 0: HFA float[4] in v0..v3
  site.abi.args[0].kind = hex::decomp::ir::CallArgBindingKind::REG_MULTI;
  site.abi.args[0].reg_count = 4u;
  site.abi.args[0].bits = 128u;
  site.abi.args[0].bytes = 16u;
  site.abi.args[0].is_hfa = true;
  site.abi.args[0].is_aggregate = true;
  site.abi.args[0].is_fp = true;
  site.abi.args[0].elem_count = 4u;
  site.abi.args[0].elem_bits = 32u;
  for (uint8_t p = 0u; p < 4u; ++p) {
    site.abi.args[0].regs[p] = hex::abi::RegRef{hex::abi::RegBank::FP, p};
    site.arg_piece_value_ids[0][p] = 1u + p;
  }
  site.arg_value_ids[0] = 1u;

  // Arg 1: 16B struct in x0..x1
  site.abi.args[1].kind = hex::decomp::ir::CallArgBindingKind::REG_PAIR;
  site.abi.args[1].reg_count = 2u;
  site.abi.args[1].bits = 128u;
  site.abi.args[1].bytes = 16u;
  site.abi.args[1].is_aggregate = true;
  site.abi.args[1].regs[0] = hex::abi::RegRef{hex::abi::RegBank::GP, 0u};
  site.abi.args[1].regs[1] = hex::abi::RegRef{hex::abi::RegBank::GP, 1u};
  site.arg_piece_value_ids[1][0] = 5u;
  site.arg_piece_value_ids[1][1] = 6u;
  site.arg_value_ids[1] = 5u;

  site.abi.ret.kind = hex::decomp::ir::CallReturnKind::SRET_X8;
  site.abi.ret.sret_reg = 8u;

  SsaCallAbiTable abi_table{};
  abi_table.sites = &site;
  abi_table.count = 1u;

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 16u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;
  in.call_abi = &abi_table;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::u(64u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(contains_str(c, "__hex_pack_hfa("));
  CHECK(contains_str(c, "__hex_pack_struct("));
  CHECK(contains_str(c, "sub_2000(__hex_pack_hfa("));
  CHECK(contains_str(c, ", __hex_pack_struct("));
  CHECK(contains_str(c, "= sub_2000("));
  CHECK(!validate_ir_v2_c_output(res).ok);  // synthetic aggregates are diagnostic only
}

static void test_ambiguous_variadic_order_is_rejected() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  IrInst insts[4]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[1] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 1u, 64u);
  insts[2] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0, 64u);
  insts[3] = make_inst(OP_CALL, 0u, 0x1004ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[3].imm = 0x5000ULL;
  insts[3].call_arg_cnt = 3u;
  const uint32_t args[] = {0u, 1u, 2u};
  uint32_t count = 4u;
  BlockTerm terms[1]{};
  terms[0].op = TERM_RET;
  terms[0].val = 3u;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;
  SsaCallSite site{};
  site.call_inst_id = 3u;
  site.target = 0x5000ULL;
  site.has_proto = true;
  site.partial = true;
  site.variadic_order_unknown = true;
  site.arg_count = 1u;
  site.abi.arg_count = 1u;
  site.abi.args[0].kind = hex::decomp::ir::CallArgBindingKind::REG;
  site.abi.args[0].reg_count = 1u;
  site.arg_value_ids[0] = 0u;
  site.arg_piece_value_ids[0][0] = 0u;
  site.abi.ret.kind = hex::decomp::ir::CallReturnKind::GPR1;
  site.abi.ret.bits = 64u;
  site.variadic_arg_count = 2u;
  site.variadic_arg_ids[0] = 1u;
  site.variadic_arg_ids[1] = 2u;
  SsaCallAbiTable table{&site, 1u};
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &count;
  in.inst_cap = 4u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.call_args = args;
  in.call_arg_count = 3u;
  in.call_abi = &table;
  const IrCBackendResult res = run_ir_c_backend(arena, in);
  CHECK(res.printed.ok);
  CHECK(res.unknown_arg_count > 0u);
  CHECK(!validate_ir_v2_c_output(res).ok);
}

static void test_gpr2_and_hfa_return_types() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrInst insts[8]{};
  insts[0] = make_inst(OP_CALL, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[0].imm = 0x3000ULL;
  insts[1] = make_inst(OP_CALL, 0u, 0x1004ULL, REG_CLASS_VEC, kSlotV0, 64u);
  insts[1].imm = 0x4000ULL;
  insts[2] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 2u, 64u);
  insts[3] = make_inst(OP_MEM_STORE, 0u, 0x1008ULL, REG_CLASS_MEM, 0u, 64u);
  insts[3].src0 = 2u;
  insts[3].src1 = 1u;
  insts[3].mem_bytes = 8u;
  uint32_t inst_count = 4u;

  uint64_t block_addrs[1] = {0x1000ULL};
  BlockTerm terms[1] = {{TERM_RET, 64u, 0u, 0u, 0u, -1, -1, 0x1008ULL}};

  SsaCallSite sites[2]{};
  sites[0].call_inst_id = 0u;
  sites[0].target = 0x3000ULL;
  sites[0].has_proto = true;
  sites[0].abi.ret.kind = hex::decomp::ir::CallReturnKind::GPR2;
  sites[0].abi.ret.bits = 128u;
  sites[0].abi.ret.is_signed = false;

  sites[1].call_inst_id = 1u;
  sites[1].target = 0x4000ULL;
  sites[1].has_proto = true;
  sites[1].abi.ret.kind = hex::decomp::ir::CallReturnKind::HFA_HVA;
  sites[1].abi.ret.bits = 128u;
  sites[1].abi.ret.is_hfa = true;
  sites[1].abi.ret.is_aggregate = true;
  sites[1].abi.ret.elem_count = 4u;
  sites[1].abi.ret.elem_bits = 32u;

  SsaCallAbiTable abi_table{};
  abi_table.sites = sites;
  abi_table.count = 2u;

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 8u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;
  in.call_abi = &abi_table;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::u(128u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(contains_str(c, "unsigned __int128"));
  CHECK(contains_str(c, "hex_hfa_f32x4_t"));
  CHECK(!validate_ir_v2_c_output(res).ok);
}

static void test_ccmp_flags_and_shrink_wrapped_callee_saved() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  // Block 0:
  //   0: OP_PARAM x0
  //   1: OP_CALLEE_SAVED x27 (spill-only into stack_frame)
  //   2: OP_PARAM sp
  //   3: OP_CONST 0
  //   4: OP_CONST 1
  //   5: OP_FLAG_SUB(x0, 0)
  //   6: OP_FLAG_SUB(x0, 1)
  //   7: OP_CONST 4 (nzcv Z=1 fallback -> false for NE)
  //   8: OP_SELECT(flags=5, true_flags=6, false_nzcv=7, subop=NE)  // CCMP
  //   9: OP_MEM_STORE(sp, x27)
  //  10: OP_CONST 42 (ret)
  IrInst insts[16]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[1] = make_inst(OP_CALLEE_SAVED, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 27u, 64u);
  insts[2] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_SP, kSlotSP, 64u);
  insts[3] = make_inst(OP_CONST, 0u, 0x1004ULL, REG_CLASS_GP, kSlotX0 + 9u, 64u);
  insts[3].imm = 0ULL;
  insts[4] = make_inst(OP_CONST, 0u, 0x1008ULL, REG_CLASS_GP, kSlotX0 + 10u, 64u);
  insts[4].imm = 1ULL;
  insts[5] = make_inst(OP_FLAG_SUB, 0u, 0x100CULL, REG_CLASS_FLAGS, kSlotFlags, 32u);
  insts[5].src0 = 0u;
  insts[5].src1 = 3u;
  insts[6] = make_inst(OP_FLAG_SUB, 0u, 0x1010ULL, REG_CLASS_FLAGS, kSlotFlags, 32u);
  insts[6].src0 = 0u;
  insts[6].src1 = 4u;
  insts[7] = make_inst(OP_CONST, 0u, 0x1014ULL, REG_CLASS_GP, kSlotX0 + 11u, 32u);
  insts[7].imm = 4ULL;
  insts[8] = make_inst(OP_SELECT, 0u, 0x1018ULL, REG_CLASS_FLAGS, kSlotFlags, 32u);
  insts[8].src0 = 5u;
  insts[8].src1 = 6u;
  insts[8].src2 = 7u;
  insts[8].subop = 1u;  // NE
  insts[9] = make_inst(OP_MEM_STORE, 0u, 0x101CULL, REG_CLASS_MEM, 0u, 64u);
  insts[9].src0 = 2u;
  insts[9].src1 = 1u;
  insts[9].mem_bytes = 8u;
  insts[10] = make_inst(OP_CONST, 1u, 0x1020ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[10].imm = 42ULL;
  uint32_t inst_count = 11u;

  uint64_t block_addrs[3] = {0x1000ULL, 0x1020ULL, 0x1024ULL};
  BlockTerm terms[3]{};
  terms[0].op = TERM_COND_FLAG;
  terms[0].val = 8u;
  terms[0].cond = 1u;  // NE
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  terms[1].op = TERM_RET;
  terms[1].val = 10u;
  terms[1].succ_true = -1;
  terms[1].succ_false = -1;
  terms[2].op = TERM_RET;
  terms[2].val = 3u;
  terms[2].succ_true = -1;
  terms[2].succ_false = -1;

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 16u;
  in.block_terms = terms;
  in.block_count = 3u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::u(64u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(res.unhandled_op_count == 0u);
  CHECK(res.undeclared_ref_count == 0u);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(!contains_str(c, "in_x27"));
  CHECK(contains_str(c, "&&"));
}


// A fully bound memset on a disjoint local is not authority to observe
// the saved register. Overlapping/unknown accesses and escaping results
// must retain the real register value.
static void test_bounded_frame_call_preserves_only_observable_spills() {
  for (uint32_t mode = 0; mode < 5u; ++mode) {
    static uint8_t arena_buf[1024 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrInst insts[16]{};
    insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_SP, kSlotSP, 64u);
    insts[1] = make_inst(OP_CALLEE_SAVED, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 19u, 64u);
    insts[2] = make_inst(OP_CONST, 0u, 0x1004ULL, REG_CLASS_GP, kSlotX0 + 10u, 64u);
    insts[2].imm = 8u;
    insts[3] = make_inst(OP_SUB, 0u, 0x1008ULL, REG_CLASS_GP, kSlotX0 + 11u, 64u);
    insts[3].src0 = 0u; insts[3].src1 = 2u;
    insts[4] = make_inst(OP_MEM_STORE, 0u, 0x100cULL, REG_CLASS_MEM, 0u, 64u);
    insts[4].src0 = 3u; insts[4].src1 = 1u; insts[4].mem_bytes = 8u;
    insts[5] = make_inst(OP_CONST, 0u, 0x1010ULL, REG_CLASS_GP, kSlotX0 + 12u, 64u);
    insts[5].imm = 24u;
    insts[6] = make_inst(OP_SUB, 0u, 0x1014ULL, REG_CLASS_GP, kSlotX0, 64u);
    insts[6].src0 = 0u; insts[6].src1 = 5u;
    insts[7] = make_inst(OP_CONST, 0u, 0x1018ULL, REG_CLASS_GP, kSlotX0 + 1u, 32u);
    insts[8] = make_inst(mode == 3u ? OP_PARAM : OP_CONST, 0u, 0x101cULL, REG_CLASS_GP, kSlotX0 + 2u, 64u);
    insts[8].imm = mode == 1u ? 24u : 8u;
    insts[9] = make_inst(OP_CALL, 0u, 0x1020ULL, REG_CLASS_GP, kSlotX0, 64u);
    insts[9].imm = 0x2000ULL; insts[9].mem_token = 4u;
    insts[10] = make_inst(OP_CONST, 0u, 0x1024ULL, REG_CLASS_GP, kSlotX0, 64u);
    uint32_t count = 11u;
    BlockTerm terms[] = {{TERM_RET, 64u, 0u, 0u, mode == 4u ? 9u : 10u, -1, -1, 0x1028ULL}};
    const uint64_t addrs[] = {0x1000ULL};
    SsaCallSite site{};
    site.call_inst_id = 9u; site.target = 0x2000ULL;
    site.has_proto = true; site.arg_count = site.abi.arg_count = 3u;
    site.sret_value_id = kNoVal;
    site.abi.ret.kind = hex::decomp::ir::CallReturnKind::GPR1;
    site.abi.ret.bits = 64u; site.abi.ret.bytes = 8u;
    site.abi.ret.reg_count = 1u;
    site.abi.ret.regs[0] = {hex::abi::RegBank::GP, 0u};
    site.ret_value_count = 1u; site.ret_value_ids[0] = 9u;
    for (uint32_t a = 0; a < 3u; ++a) {
      auto& binding = site.abi.args[a];
      binding.kind = hex::decomp::ir::CallArgBindingKind::REG;
      binding.reg_count = 1u; binding.regs[0] = {hex::abi::RegBank::GP, static_cast<uint8_t>(a)};
      binding.bits = a == 1u ? 32u : 64u;
      binding.bytes = binding.bits / 8u;
      site.arg_value_ids[a] = site.arg_piece_value_ids[a][0] = 6u + a;
    }
    SsaCallAbiTable table{&site, 1u};
    const char* name = mode == 2u ? "custom" : "memset";
    TilAddrSymbol symbol{0x2000ULL, name, 6u};
    TilSymbolTable symbols{};
    symbols.addr_syms = &symbol; symbols.addr_sym_count = 1u;
    IrCBackendInput in{};
    in.insts = insts; in.io_inst_count = &count; in.inst_cap = 16u;
    in.block_terms = terms; in.block_count = 1u; in.block_addrs = addrs;
    in.call_abi = &table; in.til_syms = &symbols;
    IrCBackendConfig cfg{};
    cfg.naming.func_addr = 0x1000ULL; cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(contains_str(res.printed.text, "stack_frame"));
    CHECK(contains_str(res.printed.text, "in_x19") == (mode != 0u));
    CHECK(!contains_str(res.printed.text, "saved_x19"));
  }
}

static void test_mixed_phi_store_preserves_callee_input() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  IrInst insts[16]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[1] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 1u, 64u);
  insts[2] = make_inst(OP_CALLEE_SAVED, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 19u, 64u);
  insts[3] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_SP, kSlotSP, 64u);
  insts[4] = make_inst(OP_PHI, 3u, 0x1010ULL, REG_CLASS_GP, kSlotX0 + 9u, 64u);
  insts[4].phi_off = 0u;
  insts[4].phi_cnt = 2u;
  insts[5] = make_inst(OP_MEM_STORE, 3u, 0x1014ULL, REG_CLASS_MEM, 0u, 64u);
  insts[5].src0 = 3u;
  insts[5].src1 = 4u;
  insts[5].mem_bytes = 8u;
  insts[6] = make_inst(OP_MEM_LOAD, 3u, 0x1018ULL, REG_CLASS_GP, kSlotX0, 64u);
  insts[6].src0 = 3u;
  insts[6].mem_token = 5u;
  insts[6].mem_bytes = 8u;
  // Distinct negative-offset slots: direct save at SP-32 and real PHI
  // store/load at SP-16. Both must be included in stack-slot discovery.
  insts[7] = make_inst(OP_CONST, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 10u, 64u);
  insts[7].imm = 32ULL;
  insts[8] = make_inst(OP_SUB, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 11u, 64u);
  insts[8].src0 = 3u;
  insts[8].src1 = 7u;
  insts[9] = make_inst(OP_MEM_STORE, 0u, 0x1000ULL, REG_CLASS_MEM, 0u, 64u);
  insts[9].src0 = 8u;
  insts[9].src1 = 2u;
  insts[9].mem_bytes = 8u;
  insts[10] = make_inst(OP_CONST, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 12u, 64u);
  insts[10].imm = 16ULL;
  insts[11] = make_inst(OP_SUB, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 13u, 64u);
  insts[11].src0 = 3u;
  insts[11].src1 = 10u;
  insts[5].src0 = 11u;
  insts[5].mem_token = 9u;
  insts[6].src0 = 11u;
  uint32_t inst_count = 12u;
  const PhiArg phi_args[2] = {{1u, 2u}, {2u, 1u}};
  uint64_t block_addrs[4] = {0x1000ULL, 0x1004ULL, 0x1008ULL, 0x1010ULL};
  BlockTerm terms[4] = {
    {TERM_COND_ZERO, 64u, 0u, 0u, 0u, 1, 2, 0x1000ULL},
    {TERM_BR, 0u, 0u, 0u, kNoVal, 3, -1, 0x1004ULL},
    {TERM_BR, 0u, 0u, 0u, kNoVal, 3, -1, 0x1008ULL},
    {TERM_RET, 64u, 0u, 0u, 6u, -1, -1, 0x101cULL},
  };
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 16u;
  in.phi_args = phi_args;
  in.phi_arg_count = 2u;
  in.block_terms = terms;
  in.block_count = 4u;
  in.block_addrs = block_addrs;
  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::u(64u);
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(validate_ir_v2_c_output(res).ok);
  CHECK(res.undeclared_ref_count == 0u);
  CHECK(res.printed.text != nullptr);
  CHECK(contains_str(res.printed.text, "in_x19"));
  CHECK(!contains_str(res.printed.text, "saved_x19"));
}

static void test_128bit_q_reg_ldp_stp_ldr_str_no_double_truncation() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  // Simulate: ldp q0, q1, [x1]; stp q0, q1, [x0]; ldr q0, [x1, #32]; str q0, [x0, #32]
  IrInst insts[16]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 0u, 64u);
  insts[1] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_GP, kSlotX0 + 1u, 64u);
  insts[2] = make_inst(OP_CONST, 0u, 0x1004ULL, REG_CLASS_GP, kSlotX0 + 9u, 64u);
  insts[2].imm = 16ULL;
  insts[3] = make_inst(OP_ADD, 0u, 0x1004ULL, REG_CLASS_GP, kSlotX0 + 9u, 64u);
  insts[3].src0 = 1u;
  insts[3].src1 = 2u;
  insts[4] = make_inst(OP_ADD, 0u, 0x1008ULL, REG_CLASS_GP, kSlotX0 + 10u, 64u);
  insts[4].src0 = 0u;
  insts[4].src1 = 2u;
  insts[5] = make_inst(OP_CONST, 0u, 0x100CULL, REG_CLASS_GP, kSlotX0 + 11u, 64u);
  insts[5].imm = 32ULL;
  insts[6] = make_inst(OP_ADD, 0u, 0x100CULL, REG_CLASS_GP, kSlotX0 + 11u, 64u);
  insts[6].src0 = 1u;
  insts[6].src1 = 5u;
  insts[7] = make_inst(OP_ADD, 0u, 0x1010ULL, REG_CLASS_GP, kSlotX0 + 12u, 64u);
  insts[7].src0 = 0u;
  insts[7].src1 = 5u;

  auto make_q_load = [&](uint64_t pc, uint32_t addr) {
    IrInst ld = make_inst(OP_MEM_LOAD, 0u, pc, REG_CLASS_VEC, kSlotV0, 128u);
    ld.src0 = addr;
    ld.mem_bytes = 16u;
    ld.mem_flags = IR_MEM_FP_SIMD;
    ld.vec_subview = VEC_SUB_Q;
    return ld;
  };
  auto make_q_store = [&](uint64_t pc, uint32_t addr, uint32_t val) {
    IrInst st = make_inst(OP_MEM_STORE, 0u, pc, REG_CLASS_MEM, 0u, 128u);
    st.src0 = addr;
    st.src1 = val;
    st.mem_bytes = 16u;
    st.mem_flags = IR_MEM_FP_SIMD;
    st.vec_subview = VEC_SUB_Q;
    return st;
  };

  insts[8] = make_q_load(0x1004ULL, 1u);   // ldp q0
  insts[9] = make_q_load(0x1004ULL, 3u);   // ldp q1
  insts[10] = make_q_store(0x1008ULL, 0u, 8u);   // stp q0
  insts[11] = make_q_store(0x1008ULL, 4u, 9u);   // stp q1
  insts[12] = make_q_load(0x100CULL, 6u);        // ldr q0, [x1, #32]
  insts[13] = make_q_store(0x1010ULL, 7u, 12u);  // str q0, [x0, #32]
  uint32_t inst_count = 14u;

  uint64_t block_addrs[1] = {0x1000ULL};
  BlockTerm terms[1] = {{TERM_RET, 64u, 0u, 0u, 0u, -1, -1, 0x1014ULL}};

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 16u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::void_t();

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(!contains_str(c, "double"));
  CHECK(count_substr(c, "unsigned __int128") >= 6u);
}


static void test_fp_long_double_fp16_hva_and_single_vec64_returns() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrInst insts[8]{};
  insts[0] = make_inst(OP_CALL, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0, 128u);  // Linux 128-bit long double
  insts[0].imm = 0x5000ULL;
  insts[1] = make_inst(OP_CALL, 0u, 0x1004ULL, REG_CLASS_VEC, kSlotV0, 64u);   // Darwin 64-bit long double
  insts[1].imm = 0x5010ULL;
  insts[2] = make_inst(OP_CALL, 0u, 0x1008ULL, REG_CLASS_VEC, kSlotV0, 16u);   // __fp16
  insts[2].imm = 0x5020ULL;
  insts[3] = make_inst(OP_CALL, 0u, 0x100CULL, REG_CLASS_VEC, kSlotV0, 128u);  // Multi-elem HVA
  insts[3].imm = 0x5030ULL;
  insts[4] = make_inst(OP_CALL, 0u, 0x1010ULL, REG_CLASS_VEC, kSlotV0, 64u);   // Single-elem 64-bit HVA
  insts[4].imm = 0x5040ULL;
  uint32_t inst_count = 5u;

  uint64_t block_addrs[1] = {0x1000ULL};
  BlockTerm terms[1] = {{TERM_RET, 64u, 0u, 0u, 4u, -1, -1, 0x1014ULL}};

  SsaCallSite sites[5]{};
  sites[0].call_inst_id = 0u;
  sites[0].target = 0x5000ULL;
  sites[0].has_proto = true;
  sites[0].abi.ret.kind = hex::decomp::ir::CallReturnKind::FP_SCALAR;
  sites[0].abi.ret.bits = 128u;
  sites[0].abi.ret.is_fp = true;

  sites[1].call_inst_id = 1u;
  sites[1].target = 0x5010ULL;
  sites[1].has_proto = true;
  sites[1].abi.ret.kind = hex::decomp::ir::CallReturnKind::FP_SCALAR;
  sites[1].abi.ret.bits = 64u;
  sites[1].abi.ret.is_fp = true;

  sites[2].call_inst_id = 2u;
  sites[2].target = 0x5020ULL;
  sites[2].has_proto = true;
  sites[2].abi.ret.kind = hex::decomp::ir::CallReturnKind::FP_SCALAR;
  sites[2].abi.ret.bits = 16u;
  sites[2].abi.ret.is_fp = true;

  sites[3].call_inst_id = 3u;
  sites[3].target = 0x5030ULL;
  sites[3].has_proto = true;
  sites[3].abi.ret.kind = hex::decomp::ir::CallReturnKind::HFA_HVA;
  sites[3].abi.ret.bits = 384u;
  sites[3].abi.ret.is_hva = true;
  sites[3].abi.ret.is_aggregate = true;
  sites[3].abi.ret.elem_count = 3u;
  sites[3].abi.ret.elem_bits = 128u;

  sites[4].call_inst_id = 4u;
  sites[4].target = 0x5040ULL;
  sites[4].has_proto = true;
  sites[4].abi.ret.kind = hex::decomp::ir::CallReturnKind::HFA_HVA;
  sites[4].abi.ret.bits = 64u;
  sites[4].abi.ret.is_hva = true;
  sites[4].abi.ret.is_aggregate = true;
  sites[4].abi.ret.elem_count = 1u;
  sites[4].abi.ret.elem_bits = 64u;

  SsaCallAbiTable abi_table{};
  abi_table.sites = sites;
  abi_table.count = 5u;

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 8u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;
  in.call_abi = &abi_table;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::custom(hex::StringView("hex_vec64_t", 11u), 64u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(contains_str(c, "typedef unsigned char hex_vec64_t __attribute__((vector_size(8)));"));
  CHECK(contains_str(c, "long double"));
  CHECK(contains_str(c, "double "));
  CHECK(contains_str(c, "__fp16"));
  CHECK(contains_str(c, "hex_hva_t"));
  CHECK(contains_str(c, "hex_vec64_t"));
}

// Private, atomically created directory. Fixed names inside it are safe;
// never interpolate an untrusted TMPDIR into a shell command.
struct AbiTempFiles {
  char dir[32] = "/tmp/hex-abi-XXXXXX";
  char c_path[64]{};
  char s_path[64]{};
  AbiTempFiles() {
    CHECK(::mkdtemp(dir) != nullptr);
    std::snprintf(c_path, sizeof(c_path), "%s/input.c", dir);
    std::snprintf(s_path, sizeof(s_path), "%s/output.s", dir);
  }
  ~AbiTempFiles() {
    std::remove(c_path);
    std::remove(s_path);
    ::rmdir(dir);
  }
  AbiTempFiles(const AbiTempFiles&) = delete;
  AbiTempFiles& operator=(const AbiTempFiles&) = delete;
};

static void test_hex_vec64_typedef_and_aarch64_recompile() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrInst insts[4]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0, 64u);
  insts[1] = make_inst(OP_COPY, 0u, 0x1004ULL, REG_CLASS_VEC, kSlotV0, 64u);
  insts[1].src0 = 0u;
  uint32_t inst_count = 2u;

  IrType t_arr[2]{};
  t_arr[0] = IrType::vec(64u);
  t_arr[1] = IrType::vec(64u);
  IrTypeMap tmap{};
  tmap.types = t_arr;
  tmap.value_count = 2u;

  uint64_t block_addrs[1] = {0x1000ULL};
  BlockTerm terms[1] = {{TERM_RET, 64u, 0u, 0u, 1u, -1, -1, 0x1008ULL}};

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 4u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;
  in.types = &tmap;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::custom(hex::StringView("hex_vec64_t", 11u), 64u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(contains_str(c, "typedef unsigned char hex_vec64_t __attribute__((vector_size(8)));"));
  CHECK(contains_str(c, "hex_vec64_t sub_1000(hex_vec64_t"));

  AbiTempFiles tmp;
  const char* c_path = tmp.c_path;
  const char* s_path = tmp.s_path;
  FILE* fp = std::fopen(c_path, "wb");
  CHECK(fp != nullptr);
  std::fwrite(c, 1u, res.printed.text_len, fp);
  std::fclose(fp);

  char cmd[1200];
  if (std::system("command -v aarch64-linux-gnu-gcc >/dev/null 2>&1") == 0) {
    std::snprintf(cmd, sizeof(cmd), "aarch64-linux-gnu-gcc -O2 -S %s -o %s", c_path, s_path);
    CHECK(std::system(cmd) == 0);
  } else {
    std::snprintf(cmd, sizeof(cmd), "clang -fsyntax-only %s", c_path);
    CHECK(std::system(cmd) == 0);
  }
}


static void test_hex_vec128_typedef_and_aarch64_q0_abi() {
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  // Single-element 128-bit HVA call return -> hex_vec128_t, plus hex_vec128_t function param & return
  IrInst insts[4]{};
  insts[0] = make_inst(OP_PARAM, 0u, 0x1000ULL, REG_CLASS_VEC, kSlotV0, 128u);
  insts[1] = make_inst(OP_CALL, 0u, 0x1004ULL, REG_CLASS_VEC, kSlotV0, 128u);
  insts[1].imm = 0x6000ULL;
  uint32_t inst_count = 2u;

  IrType t_arr[2]{};
  t_arr[0] = IrType::vec(128u);
  t_arr[1] = IrType::vec(128u);
  IrTypeMap tmap{};
  tmap.types = t_arr;
  tmap.value_count = 2u;

  SsaCallSite site{};
  site.call_inst_id = 1u;
  site.target = 0x6000ULL;
  site.has_proto = true;
  site.abi.ret.kind = hex::decomp::ir::CallReturnKind::HFA_HVA;
  site.abi.ret.bits = 128u;
  site.abi.ret.is_hva = true;
  site.abi.ret.is_aggregate = true;
  site.abi.ret.elem_count = 1u;
  site.abi.ret.elem_bits = 128u;

  SsaCallAbiTable abi_table{};
  abi_table.sites = &site;
  abi_table.count = 1u;

  uint64_t block_addrs[1] = {0x1000ULL};
  BlockTerm terms[1] = {{TERM_RET, 128u, 0u, 0u, 0u, -1, -1, 0x1008ULL}};

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 4u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;
  in.types = &tmap;
  in.call_abi = &abi_table;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.ret_type = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  const char* c = res.printed.text;
  CHECK(c != nullptr && res.printed.text_len > 0u);
  CHECK(contains_str(c, "typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));"));
  CHECK(contains_str(c, "hex_vec128_t sub_1000(hex_vec128_t"));

  // Real AArch64 GCC ABI verification: hex_vec128_t returns in q0 (not x0/x1)
  AbiTempFiles tmp;
  const char* c_path = tmp.c_path;
  const char* s_path = tmp.s_path;
  FILE* fp = std::fopen(c_path, "wb");
  CHECK(fp != nullptr);
  std::fwrite(c, 1u, res.printed.text_len, fp);
  std::fclose(fp);

  if (std::system("command -v aarch64-linux-gnu-gcc >/dev/null 2>&1") == 0) {
    char cmd[1200];
    std::snprintf(cmd, sizeof(cmd),
                  "aarch64-linux-gnu-gcc -O2 -S -Wno-implicit-function-declaration %s -o %s",
                  c_path, s_path);
    CHECK(std::system(cmd) == 0);
    FILE* sf = std::fopen(s_path, "rb");
    CHECK(sf != nullptr);
    char sbuf[4096];
    const size_t nread = std::fread(sbuf, 1u, sizeof(sbuf) - 1u, sf);
    std::fclose(sf);
    sbuf[nread] = '\0';
    // Verify call/return does NOT pass/return via x0/x1 integer pair
    CHECK(!contains_str(sbuf, "mov\tx1,"));
  }
}

}  // namespace

int main() {
  test_hfa_and_struct_packed_call_args_and_sret_x8();
  test_gpr2_and_hfa_return_types();
  test_ambiguous_variadic_order_is_rejected();
  test_ccmp_flags_and_shrink_wrapped_callee_saved();
  test_bounded_frame_call_preserves_only_observable_spills();
  test_mixed_phi_store_preserves_callee_input();
  test_128bit_q_reg_ldp_stp_ldr_str_no_double_truncation();
  test_fp_long_double_fp16_hva_and_single_vec64_returns();
  test_hex_vec64_typedef_and_aarch64_recompile();
  test_hex_vec128_typedef_and_aarch64_q0_abi();

  std::printf("[PASS] test_ir_c_abi_restoration_native (%u checks)\n", g_checks);
  return 0;
}
