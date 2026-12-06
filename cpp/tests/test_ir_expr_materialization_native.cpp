#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_validate.hpp"
#include "decompiler/ir/ir_decompile.hpp"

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

struct MiniIrBuilder {
  IrInst insts[256];
  uint32_t count = 0u;

  MiniIrBuilder() { std::memset(insts, 0, sizeof(insts)); }

  uint32_t add(IrOp op,
               uint8_t width,
               uint8_t reg_class,
               uint32_t s0 = kNoVal,
               uint32_t s1 = kNoVal,
               uint32_t s2 = kNoVal,
               uint64_t imm = 0ULL,
               uint64_t pc = 0ULL) {
    const uint32_t idx = count++;
    IrInst& ins = insts[idx];
    std::memset(&ins, 0, sizeof(IrInst));
    ins.op = op;
    ins.width = width;
    ins.reg_class = reg_class;
    ins.block = 0u;
    ins.slot = kNoVal;
    ins.src0 = s0;
    ins.src1 = s1;
    ins.src2 = s2;
    ins.mem_token = kNoVal;
    ins.imm = imm;
    ins.pc = pc;
    ins.var_idx = -1;
    return idx;
  }

  uint32_t param(uint32_t slot, uint8_t width, uint64_t pc = 0ULL) {
    const uint32_t idx = add(OP_PARAM, width, REG_CLASS_GP, kNoVal, kNoVal, kNoVal, 0ULL, pc);
    insts[idx].slot = slot;
    return idx;
  }
};

// 1. 16-limb OP_FLAG_ADC carry chain must materialize intermediate flags in O(N) text.
static void test_flag_adc_chain_linear_materialization() {
  static uint8_t arena_buf[2 * 1024 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  MiniIrBuilder b;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x1000ULL);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x1000ULL);
  uint32_t f = b.add(OP_FLAG_ADD, 64u, REG_CLASS_FLAGS, p0, p1, kNoVal, 0ULL, 0x1004ULL);
  b.insts[f].slot = kSlotFlags;
  uint32_t acc = b.add(OP_ADD, 64u, REG_CLASS_GP, p0, p1, kNoVal, 0ULL, 0x1004ULL);

  for (uint32_t step = 0u; step < 16u; ++step) {
    const uint64_t pc = 0x1008ULL + step * 4ULL;
    const uint32_t nf = b.add(OP_FLAG_ADC, 64u, REG_CLASS_FLAGS, acc, p1, f, 0ULL, pc);
    b.insts[nf].slot = kSlotFlags;
    const uint32_t c_bit = b.add(OP_AND, 64u, REG_CLASS_GP,
                                 b.add(OP_LSR, 64u, REG_CLASS_GP,
                                       b.add(OP_ZEXT, 64u, REG_CLASS_GP, nf, kNoVal, kNoVal, 0ULL, pc),
                                       b.add(OP_CONST, 64u, REG_CLASS_GP, kNoVal, kNoVal, kNoVal, 1ULL, pc),
                                       kNoVal, 0ULL, pc),
                                 b.add(OP_CONST, 64u, REG_CLASS_GP, kNoVal, kNoVal, kNoVal, 1ULL, pc),
                                 kNoVal, 0ULL, pc);
    acc = b.add(OP_ADD, 64u, REG_CLASS_GP, acc, c_bit, kNoVal, 0ULL, pc);
    f = nf;
  }

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = acc;
  term.succ_true = -1;
  term.succ_false = -1;
  uint64_t addr = 0x1000ULL;

  IrCBackendInput in{};
  in.insts = b.insts;
  uint32_t cnt = b.count;
  in.io_inst_count = &cnt;
  in.inst_cap = 256u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(!res.printed.truncated);
  CHECK(res.printed.text != nullptr);
  CHECK(res.printed.text_len < 32u * 1024u);
  const IrCValidateResult val = validate_ir_v2_c_output(res);
  CHECK(val.ok);
  CHECK(val.undeclared_ref_count == 0u);
  CHECK(val.unhandled_op_count == 0u);
  CHECK(val.truncated_count == 0u);
}

// 2. Balanced binary DAG of depth 10 (< kMaterializeDepth=12) must still be bounded by expr_weight.
static void test_balanced_binary_tree_weight_materialization() {
  static uint8_t arena_buf[2 * 1024 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  MiniIrBuilder b;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x2000ULL);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x2000ULL);
  uint32_t cur = b.add(OP_ADD, 64u, REG_CLASS_GP, p0, p1, kNoVal, 0ULL, 0x2004ULL);
  // 10 levels where each level combines two distinct unmaterialized children -> 2^10 leaves if not cut.
  for (uint32_t lvl = 0u; lvl < 10u; ++lvl) {
    const uint64_t pc = 0x2008ULL + lvl * 8ULL;
    const uint32_t l = b.add(OP_XOR, 64u, REG_CLASS_GP, cur, p0, kNoVal, 0ULL, pc);
    const uint32_t r = b.add(OP_ADD, 64u, REG_CLASS_GP, cur, p1, kNoVal, 0ULL, pc + 4ULL);
    cur = b.add(OP_ADD, 64u, REG_CLASS_GP, l, r, kNoVal, 0ULL, pc + 4ULL);
  }

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = cur;
  term.succ_true = -1;
  term.succ_false = -1;
  uint64_t addr = 0x2000ULL;

  IrCBackendInput in{};
  in.insts = b.insts;
  uint32_t cnt = b.count;
  in.io_inst_count = &cnt;
  in.inst_cap = 256u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(!res.printed.truncated);
  CHECK(res.printed.text_len < 8u * 1024u);
  const IrCValidateResult val = validate_ir_v2_c_output(res);
  CHECK(val.ok);
}

// 3. Negative: tight max_text_bytes guard still fails closed with truncated_count == 1.
static void test_truncation_guard_still_fails_closed() {
  static uint8_t arena_buf[512 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  MiniIrBuilder b;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3000ULL);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x3000ULL);
  const uint32_t sum = b.add(OP_ADD, 64u, REG_CLASS_GP, p0, p1, kNoVal, 0ULL, 0x3004ULL);

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = sum;
  term.succ_true = -1;
  term.succ_false = -1;
  uint64_t addr = 0x3000ULL;

  IrCBackendInput in{};
  in.insts = b.insts;
  uint32_t cnt = b.count;
  in.io_inst_count = &cnt;
  in.inst_cap = 256u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;

  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);
  cfg.printer.max_text_bytes = 32u;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.printed.truncated);
  const IrCValidateResult val = validate_ir_v2_c_output(res);
  CHECK(!val.ok);
  CHECK(val.truncated_count == 1u);
}

// 4. End-to-end ARM64 multi-limb ADDS/ADCS sequence stays compact and valid.
static void test_arm64_adcs_chain_decompile() {
  static uint8_t out_buf[2 * 1024 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  // adds x0, x0, x1; 7x adcs x0, x0, x1; adc x0, x0, x1; ret
  const uint32_t words[] = {
      0xab010000u,  // adds x0, x0, x1
      0xba010000u,  // adcs x0, x0, x1
      0xba010000u,
      0xba010000u,
      0xba010000u,
      0xba010000u,
      0xba010000u,
      0xba010000u,
      0x9a010000u,  // adc x0, x0, x1
      0xd65f03c0u,  // ret
  };

  IrV2Inputs in{};
  in.words = words;
  in.word_count = static_cast<uint32_t>(sizeof(words) / sizeof(words[0]));
  in.base_addr = 0x4000ULL;
  in.name = "adcs_chain";
  in.name_len = 10u;

  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  CHECK(st == HEX_OK);
  CHECK(res.status == HEX_OK);
  CHECK(res.validate.ok);
  CHECK(res.validate.truncated_count == 0u);
  CHECK(res.text != nullptr);
  CHECK(res.text_len < 8192u);
}

}  // namespace

int main() {
  test_flag_adc_chain_linear_materialization();
  test_balanced_binary_tree_weight_materialization();
  test_truncation_guard_still_fails_closed();
  test_arm64_adcs_chain_decompile();
  std::printf("[PASS] test_ir_expr_materialization_native (%u checks)\n", g_checks);
  return 0;
}
