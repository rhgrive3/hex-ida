#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;
using hex::abi::Arm64AbiVariant;

namespace {

static uint32_t g_checks = 0u;

#define CHECK(cond)                                                          \
  do {                                                                       \
    ++g_checks;                                                              \
    if (!(cond)) {                                                           \
      std::fprintf(stderr, "[FAIL] %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      assert(cond);                                                          \
      return;                                                                \
    }                                                                        \
  } while (0)

static constexpr uint64_t kBase = 0x100000ULL;
static uint8_t g_out_buf[1024u * 1024u];
static uint8_t g_scr_buf[4u * 1024u * 1024u];

static void test_const_folded_branch_phi_edge() {
  // Positive: block 0 has constant cmp #1, #1 -> b.ne blk2 else blk1; blk1 -> blk2;
  // blk2 has OP_PHI(blk0: c10, blk1: c20) -> returns phi.
  // Constant folding blk0 -> TERM_BR(blk1) drops edge blk0->blk2; unassigned_phi_count must be 0.
  {
    IrInst insts[16]{};
    uint32_t n = 0u;
    auto mk = [&](IrOp op, uint8_t w, uint32_t blk) -> uint32_t {
      IrInst& ins = insts[n];
      ins.op = op;
      ins.width = w;
      ins.block = blk;
      ins.reg_class = REG_CLASS_GP;
      ins.pc = kBase + n * 4ULL;
      ins.src0 = ins.src1 = ins.src2 = ins.mem_token = kNoVal;
      ins.var_idx = -1;
      return n++;
    };
    const uint32_t c1 = mk(OP_CONST, 32u, 0u); insts[c1].imm = 1u;
    const uint32_t fl = mk(OP_FLAG_SUB, 32u, 0u);
    insts[fl].reg_class = REG_CLASS_FLAGS;
    insts[fl].src0 = c1; insts[fl].src1 = c1;
    const uint32_t c10 = mk(OP_CONST, 64u, 0u); insts[c10].imm = 10u;
    const uint32_t c20 = mk(OP_CONST, 64u, 1u); insts[c20].imm = 20u;
    const uint32_t phi = mk(OP_PHI, 64u, 2u);
    insts[phi].phi_off = 0u; insts[phi].phi_cnt = 2u;

    PhiArg phi_args[2] = {{0u, c10}, {1u, c20}};
    BlockTerm terms[3]{};
    terms[0].op = TERM_COND_FLAG; terms[0].cond = 1u; /* NE (false) */ terms[0].val = fl;
    terms[0].succ_true = 2; terms[0].succ_false = 1; terms[0].pc = kBase;
    terms[1].op = TERM_BR; terms[1].succ_true = 2; terms[1].succ_false = -1; terms[1].pc = kBase + 16u;
    terms[2].op = TERM_RET; terms[2].val = phi; terms[2].succ_true = -1; terms[2].succ_false = -1; terms[2].pc = kBase + 24u;

    hex::Arena out, scr;
    out.init_fixed(g_out_buf, sizeof(g_out_buf));
    scr.init_fixed(g_scr_buf, sizeof(g_scr_buf));
    IrCBackendInput bi{};
    bi.insts = insts; bi.io_inst_count = &n; bi.inst_cap = 16u;
    bi.phi_args = phi_args; bi.phi_arg_count = 2u;
    bi.block_terms = terms; bi.block_count = 3u; bi.entry_block = 0u;
    bi.code_begin = kBase; bi.code_end = kBase + 32u;
    IrCBackendConfig cfg{};
    const IrCBackendResult res = run_ir_c_backend(out, scr, bi, cfg);
    CHECK(res.ok && res.unassigned_phi_count == 0u);
  }

  // A constant branch cannot excuse a PHI edge that never existed.
  {
    IrInst insts[16]{};
    uint32_t n = 0u;
    auto mk = [&](IrOp op, uint8_t w, uint32_t blk) -> uint32_t {
      IrInst& ins = insts[n];
      ins.op = op;
      ins.width = w;
      ins.block = blk;
      ins.reg_class = REG_CLASS_GP;
      ins.pc = kBase + n * 4ULL;
      ins.src0 = ins.src1 = ins.src2 = ins.mem_token = kNoVal;
      ins.var_idx = -1;
      return n++;
    };
    const uint32_t c1 = mk(OP_CONST, 32u, 0u); insts[c1].imm = 1u;
    const uint32_t fl = mk(OP_FLAG_SUB, 32u, 0u);
    insts[fl].reg_class = REG_CLASS_FLAGS;
    insts[fl].src0 = c1; insts[fl].src1 = c1;
    const uint32_t c10 = mk(OP_CONST, 64u, 0u); insts[c10].imm = 10u;
    const uint32_t c20 = mk(OP_CONST, 64u, 1u); insts[c20].imm = 20u;
    const uint32_t phi = mk(OP_PHI, 64u, 2u);
    insts[phi].phi_off = 0u; insts[phi].phi_cnt = 2u;

    PhiArg phi_args[2] = {{0u, c10}, {1u, c20}};
    BlockTerm terms[3]{};
    terms[0].op = TERM_COND_FLAG; terms[0].cond = 1u; /* NE (false) */ terms[0].val = fl;
    terms[0].succ_true = 1; terms[0].succ_false = 1; terms[0].pc = kBase;
    terms[1].op = TERM_BR; terms[1].succ_true = 2; terms[1].succ_false = -1; terms[1].pc = kBase + 16u;
    terms[2].op = TERM_RET; terms[2].val = phi; terms[2].succ_true = -1; terms[2].succ_false = -1; terms[2].pc = kBase + 24u;

    hex::Arena out, scr;
    out.init_fixed(g_out_buf, sizeof(g_out_buf));
    scr.init_fixed(g_scr_buf, sizeof(g_scr_buf));
    IrCBackendInput bi{};
    bi.insts = insts; bi.io_inst_count = &n; bi.inst_cap = 16u;
    bi.phi_args = phi_args; bi.phi_arg_count = 2u;
    bi.block_terms = terms; bi.block_count = 3u; bi.entry_block = 0u;
    bi.code_begin = kBase; bi.code_end = kBase + 32u;
    IrCBackendConfig cfg{};
    const IrCBackendResult res = run_ir_c_backend(out, scr, bi, cfg);
    CHECK(res.unassigned_phi_count > 0u);
  }

  // Negative fail-closed: non-const-folded bogus pred_blk (blk0 is TERM_BR -> blk1, not blk2)
  // must still increment unassigned_phi_count.
  {
    IrInst insts[16]{};
    uint32_t n = 0u;
    auto mk = [&](IrOp op, uint8_t w, uint32_t blk) -> uint32_t {
      IrInst& ins = insts[n];
      ins.op = op; ins.width = w; ins.block = blk;
      ins.reg_class = REG_CLASS_GP; ins.pc = kBase + n * 4ULL;
      ins.src0 = ins.src1 = ins.src2 = ins.mem_token = kNoVal;
      ins.var_idx = -1;
      return n++;
    };
    const uint32_t c10 = mk(OP_CONST, 64u, 0u); insts[c10].imm = 10u;
    const uint32_t c20 = mk(OP_CONST, 64u, 1u); insts[c20].imm = 20u;
    const uint32_t phi = mk(OP_PHI, 64u, 2u);
    insts[phi].phi_off = 0u; insts[phi].phi_cnt = 2u;

    PhiArg phi_args[2] = {{0u, c10}, {1u, c20}};
    BlockTerm terms[3]{};
    terms[0].op = TERM_BR; terms[0].succ_true = 1; terms[0].succ_false = -1; terms[0].pc = kBase;
    terms[1].op = TERM_BR; terms[1].succ_true = 2; terms[1].succ_false = -1; terms[1].pc = kBase + 16u;
    terms[2].op = TERM_RET; terms[2].val = phi; terms[2].succ_true = -1; terms[2].succ_false = -1; terms[2].pc = kBase + 24u;

    hex::Arena out, scr;
    out.init_fixed(g_out_buf, sizeof(g_out_buf));
    scr.init_fixed(g_scr_buf, sizeof(g_scr_buf));
    IrCBackendInput bi{};
    bi.insts = insts; bi.io_inst_count = &n; bi.inst_cap = 16u;
    bi.phi_args = phi_args; bi.phi_arg_count = 2u;
    bi.block_terms = terms; bi.block_count = 3u; bi.entry_block = 0u;
    bi.code_begin = kBase; bi.code_end = kBase + 32u;
    IrCBackendConfig cfg{};
    const IrCBackendResult res = run_ir_c_backend(out, scr, bi, cfg);
    CHECK(res.unassigned_phi_count > 0u);
  }
}

}  // namespace

int main() {
  test_const_folded_branch_phi_edge();
  std::printf("[PASS] exact pruned PHI edge validation (%u checks)\n", g_checks);
  return 0;
}
