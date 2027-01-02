#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <string_view>
#include <vector>

#include "../include/hex_abi.hpp"
#include "../src/decompiler/ir/ir_decompile.hpp"
#include "../src/decompiler/ir/ir_library_inputs.hpp"
#include "../src/decompiler/passes/arm64_ir_pipeline.hpp"
#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"
#include "../src/decompiler/ir/ir_reduction_display.hpp"
#include "../src/decompiler/ir/ir_ssa_sccp.hpp"
#include "../src/decompiler/ir/ir_ssa_types.hpp"

using namespace hex::decompiler::ir;

static uint32_t g_checks = 0u;
static constexpr uint64_t kBase = 0x100000ULL;

// =============================================================================
// ARM64 instruction encoders for test programs
// =============================================================================

static inline uint32_t enc_nop() { return 0xD503201Fu; }
static inline uint32_t enc_ret(uint32_t rn = 30u) { return 0xD65F0000u | ((rn & 31u) << 5u); }

static inline uint32_t enc_movz(bool sf, uint32_t rd, uint32_t imm16, uint32_t hw = 0u) {
  return (sf ? 0xD2800000u : 0x52800000u) | ((hw & 3u) << 21u) | ((imm16 & 0xFFFFu) << 5u) | (rd & 31u);
}

static inline uint32_t enc_add_imm(bool sf, bool S, uint32_t rd, uint32_t rn, uint32_t imm12, uint32_t sh = 0u) {
  return (sf ? 0x91000000u : 0x11000000u) | (S ? (1u << 29u) : 0u) |
         ((sh & 1u) << 22u) | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
}

static inline uint32_t enc_sub_imm(bool sf, bool S, uint32_t rd, uint32_t rn, uint32_t imm12, uint32_t sh = 0u) {
  return (sf ? 0xD1000000u : 0x51000000u) | (S ? (1u << 29u) : 0u) |
         ((sh & 1u) << 22u) | ((imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rd & 31u);
}

static inline uint32_t enc_add_reg(bool sf, bool S, uint32_t rd, uint32_t rn, uint32_t rm, uint32_t shift = 0u, uint32_t imm6 = 0u) {
  return (sf ? 0x8B000000u : 0x0B000000u) | (S ? (1u << 29u) : 0u) |
         ((shift & 3u) << 22u) | ((rm & 31u) << 16u) | ((imm6 & 0x3Fu) << 10u) |
         ((rn & 31u) << 5u) | (rd & 31u);
}

static inline uint32_t enc_orr_reg(bool sf, uint32_t rd, uint32_t rn, uint32_t rm) {
  return (sf ? 0xAA000000u : 0x2A000000u) | ((rm & 31u) << 16u) | ((rn & 31u) << 5u) | (rd & 31u);
}

static inline uint32_t enc_mov_reg(bool sf, uint32_t rd, uint32_t rm) {
  return enc_orr_reg(sf, rd, 31u, rm);
}

static inline uint32_t enc_b(int32_t delta_words) {
  return 0x14000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}

static inline uint32_t enc_bl(int32_t delta_words) {
  return 0x94000000u | (static_cast<uint32_t>(delta_words) & 0x03FFFFFFu);
}

static inline uint32_t enc_blr(uint32_t rn) {
  return 0xD63F0000u | ((rn & 31u) << 5u);
}

static inline uint32_t enc_br(uint32_t rn) {
  return 0xD61F0000u | ((rn & 31u) << 5u);
}

static inline uint32_t enc_b_cond(uint32_t cond, int32_t delta_words) {
  return 0x54000000u | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | (cond & 0xFu);
}

static inline uint32_t enc_cbz(bool sf, uint32_t rt, int32_t delta_words) {
  return (sf ? 0xB4000000u : 0x34000000u) | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | (rt & 31u);
}

static inline uint32_t enc_cbnz(bool sf, uint32_t rt, int32_t delta_words) {
  return (sf ? 0xB5000000u : 0x35000000u) | ((static_cast<uint32_t>(delta_words) & 0x7FFFFu) << 5u) | (rt & 31u);
}

static inline uint32_t enc_adrp(uint32_t rd, int32_t page_delta) {
  const uint32_t u = static_cast<uint32_t>(page_delta) & 0x1FFFFFu;
  const uint32_t immlo = u & 3u;
  const uint32_t immhi = (u >> 2u) & 0x7FFFFu;
  return 0x90000000u | (immlo << 29u) | (immhi << 5u) | (rd & 31u);
}

static inline uint32_t enc_str_uoff_x(uint32_t rt, uint32_t rn, uint32_t scaled_imm12) {
  return 0xF9000000u | ((scaled_imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}

static inline uint32_t enc_ldr_uoff_x(uint32_t rt, uint32_t rn, uint32_t scaled_imm12) {
  return 0xF9400000u | ((scaled_imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (rt & 31u);
}

static inline uint32_t enc_str_uoff_q(uint32_t vt, uint32_t rn, uint32_t scaled_imm12) {
  return 0x3D800000u | ((scaled_imm12 & 0xFFFu) << 10u) | ((rn & 31u) << 5u) | (vt & 31u);
}

// =============================================================================
// Determinism comparator (bit-exact across two independent runs)
// =============================================================================

static void assert_ssa_equal(const SsaFunction& a, const SsaFunction& b) {
  assert(a.base_addr == b.base_addr);
  assert(a.word_count == b.word_count);
  assert(a.num_slots == b.num_slots);
  assert(a.num_blocks == b.num_blocks);
  assert(a.num_edges == b.num_edges);
  assert(a.irreducible_cfg == b.irreducible_cfg);
  assert(a.num_insts == b.num_insts);
  assert(a.num_phi_args == b.num_phi_args);
  assert(a.total_blk_ir == b.total_blk_ir);
  assert(a.entry_mem_token == b.entry_mem_token);
  assert(a.max_param_count == b.max_param_count);
  assert(a.ret_width == b.ret_width);
  assert(a.has_ret_val == b.has_ret_val);
  assert(a.live_inst_count == b.live_inst_count);

  assert(std::memcmp(a.blk_start, b.blk_start, a.num_blocks * sizeof(uint32_t)) == 0);
  assert(std::memcmp(a.blk_end, b.blk_end, a.num_blocks * sizeof(uint32_t)) == 0);
  assert(std::memcmp(a.blk_addr, b.blk_addr, a.num_blocks * sizeof(uint64_t)) == 0);
  assert(std::memcmp(a.succ_off, b.succ_off, (a.num_blocks + 1u) * sizeof(uint32_t)) == 0);
  if (a.num_edges > 0u) {
    assert(std::memcmp(a.succ_dst, b.succ_dst, a.num_edges * sizeof(int32_t)) == 0);
    assert(std::memcmp(a.pred_src, b.pred_src, a.num_edges * sizeof(int32_t)) == 0);
  }
  assert(std::memcmp(a.pred_off, b.pred_off, (a.num_blocks + 1u) * sizeof(uint32_t)) == 0);
  assert(std::memcmp(a.insts, b.insts, a.num_insts * sizeof(IrInst)) == 0);
  if (a.num_phi_args > 0u) {
    assert(std::memcmp(a.phi_args, b.phi_args, a.num_phi_args * sizeof(PhiArg)) == 0);
  }
  assert(std::memcmp(a.terms, b.terms, a.num_blocks * sizeof(BlockTerm)) == 0);
  assert(std::memcmp(a.blk_ir_ids, b.blk_ir_ids, a.total_blk_ir * sizeof(uint32_t)) == 0);
  ++g_checks;
}

static SsaFunction run_twice_deterministic(
    uint8_t* buf1, size_t cap1,
    uint8_t* buf2, size_t cap2,
    const uint32_t* words, uint32_t count,
    const SsaBuildOptions* opts = nullptr) {
  hex::Arena a1;
  hex::Arena a2;
  a1.init_fixed(buf1, cap1);
  a2.init_fixed(buf2, cap2);
  SsaFunction fn1{};
  SsaFunction fn2{};
  const HexStatus st1 = build_and_optimize_arm64_ssa(a1, words, count, kBase, opts, &fn1);
  const HexStatus st2 = build_and_optimize_arm64_ssa(a2, words, count, kBase, opts, &fn2);
  assert(st1 == HEX_OK);
  assert(st2 == HEX_OK);
  assert_ssa_equal(fn1, fn2);
  return fn1;
}

// Shared reusable arena backing buffers (4 MiB each)
alignas(IrInst) static uint8_t g_buf1[4u * 1024u * 1024u];
alignas(IrInst) static uint8_t g_buf2[4u * 1024u * 1024u];

// =============================================================================
// 1. Straight-line ALU: Constant folding, Copy propagation, DCE
// =============================================================================

static void test_straightline_alu_and_opt() {
  // movz x1, #10
  // movz x2, #32
  // add  x3, x1, x2      ; folds to 42
  // mov  x4, x3          ; copy prop -> 42
  // add  x5, x0, #0      ; algebraic x + 0 -> x0
  // movz x9, #999        ; dead code -> eliminated by DCE
  // add  x0, x5, x4      ; x0 + 42
  // ret
  const uint32_t prog[] = {
      enc_movz(true, 1u, 10u),
      enc_movz(true, 2u, 32u),
      enc_add_reg(true, false, 3u, 1u, 2u),
      enc_mov_reg(true, 4u, 3u),
      enc_add_imm(true, false, 5u, 0u, 0u),
      enc_movz(true, 9u, 999u),
      enc_add_reg(true, false, 0u, 5u, 4u),
      enc_ret(),
  };

  // REG-SSA-ARENA-REUSE. The byte-level SSA determinism contract must
  // hold even when the two arenas last served different functions.
  std::memset(g_buf1, 0xa5, sizeof(g_buf1));
  std::memset(g_buf2, 0x5a, sizeof(g_buf2));
  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0])));
  assert(fn.num_blocks == 1u);
  assert(!fn.irreducible_cfg);
  assert(fn.has_ret_val);
  assert(fn.ret_width == 64u);
  assert(fn.max_param_count == 1u);
  assert(fn.terms[0].op == TERM_RET);
  assert(fn.terms[0].val != kNoVal);

  const IrInst& ret_ins = fn.insts[fn.terms[0].val];
  assert(!ret_ins.dead);
  assert(ret_ins.op == OP_ADD);
  // One operand should be OP_PARAM(x0), the other folded OP_CONST(42)
  const IrInst& lhs = fn.insts[ret_ins.src0];
  const IrInst& rhs = fn.insts[ret_ins.src1];
  assert(lhs.op == OP_PARAM && lhs.imm == 0ULL);
  assert(rhs.op == OP_CONST && rhs.imm == 42ULL);

  // Dead constant 999 must be eliminated
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    if (fn.insts[i].op == OP_CONST && fn.insts[i].imm == 999ULL) {
      assert(fn.insts[i].dead == 1u);
    }
  }
  ++g_checks;
}

// =============================================================================
// 2. Branch (diamond) & Natural Loop (PHI placement + loop analysis)
// =============================================================================

static void test_branch_and_loop() {
  // If-else diamond using B.EQ + B:
  //   0: subs xzr, x0, #0
  //   1: b.eq +3 -> idx 4
  //   2: add  x0, x1, #10
  //   3: b    +2 -> idx 5
  //   4: add  x0, x1, #20
  //   5: ret
  {
    const uint32_t diamond[] = {
        enc_sub_imm(true, true, 31u, 0u, 0u),
        enc_b_cond(0x0u, 3),
        enc_add_imm(true, false, 0u, 1u, 10u),
        enc_b(2),
        enc_add_imm(true, false, 0u, 1u, 20u),
        enc_ret(),
    };
    const SsaFunction dfn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                    diamond, static_cast<uint32_t>(sizeof(diamond) / sizeof(diamond[0])));
    assert(dfn.num_blocks == 4u);
    assert(!dfn.irreducible_cfg);
    assert(dfn.terms[3].op == TERM_RET);
    assert(dfn.insts[dfn.terms[3].val].op == OP_PHI);
    assert(dfn.insts[dfn.terms[3].val].phi_cnt == 2u);
  }

  // Loop sum:
  //   0: movz x1, #0          (sum = 0)
  //   1: cbz  x0, +4          (if n == 0 goto 5)
  //   2: add  x1, x1, x0      (loop body: sum += n)
  //   3: sub  x0, x0, #1      (n -= 1)
  //   4: cbnz x0, -2          (if n != 0 goto 2)
  //   5: mov  x0, x1
  //   6: ret
  const uint32_t prog[] = {
      enc_movz(true, 1u, 0u),
      enc_cbz(true, 0u, 4),
      enc_add_reg(true, false, 1u, 1u, 0u),
      enc_sub_imm(true, false, 0u, 0u, 1u),
      enc_cbnz(true, 0u, -2),
      enc_mov_reg(true, 0u, 1u),
      enc_ret(),
  };

  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0])));
  assert(fn.num_blocks == 3u);
  assert(!fn.irreducible_cfg);
  assert(fn.loops.num_loops == 1u);

  // Verify live PHIs exist for loop header (x0 and x1) and merge block (x1)
  uint32_t live_phis = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead && ins.op == OP_PHI) {
      ++live_phis;
      assert(ins.phi_cnt >= 2u);
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        assert(fn.phi_args[ins.phi_off + k].val != kNoVal);
      }
    }
  }
  assert(live_phis >= 3u);
  ++g_checks;
}

// =============================================================================
// 3. Irreducible CFG (2-entry loop): MUST succeed with irreducible_cfg == true
// =============================================================================

static void test_irreducible_cfg_two_entry_loop() {
  // B0 [0..1]: cmp x0, #0; b.eq B2 (+5 -> idx 6)
  // B1 [2..4]: add x1, x1, #1; subs x2, x2, #1; b.gt B2 (+2 -> idx 6)
  // B3 [5..5]: ret (via x0 = x1; wait make B3 [5..6] mov x0, x1; ret)
  // Let's lay out indices explicitly:
  //   0: subs xzr, x0, #0       (B0)
  //   1: b.eq +6  -> idx 7      (B0 -> B2=7, fallthrough B1=2)
  //   2: add  x1, x1, #1        (B1)
  //   3: subs x2, x2, #1        (B1)
  //   4: b.gt +3  -> idx 7      (B1 -> B2=7, fallthrough B3=5)
  //   5: mov  x0, x1            (B3)
  //   6: ret                    (B3)
  //   7: add  x1, x1, #2        (B2)
  //   8: subs x2, x2, #1        (B2)
  //   9: b.gt -7  -> idx 2      (B2 -> B1=2, fallthrough B4=10)
  //  10: mov  x0, x1            (B4)
  //  11: ret                    (B4)
  const uint32_t prog[] = {
      enc_sub_imm(true, true, 31u, 0u, 0u),   // 0: cmp x0, #0
      enc_b_cond(0x0u, 6),                    // 1: b.eq 7
      enc_add_imm(true, false, 1u, 1u, 1u),   // 2: add x1, x1, #1
      enc_sub_imm(true, true, 2u, 2u, 1u),    // 3: subs x2, x2, #1
      enc_b_cond(0xCu, 3),                    // 4: b.gt 7
      enc_mov_reg(true, 0u, 1u),              // 5: mov x0, x1
      enc_ret(),                              // 6: ret
      enc_add_imm(true, false, 1u, 1u, 2u),   // 7: add x1, x1, #2
      enc_sub_imm(true, true, 2u, 2u, 1u),    // 8: subs x2, x2, #1
      enc_b_cond(0xCu, -7),                   // 9: b.gt 2
      enc_mov_reg(true, 0u, 1u),              // 10: mov x0, x1
      enc_ret(),                              // 11: ret
  };

  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0])));
  assert(fn.num_blocks == 5u);
  assert(fn.irreducible_cfg == true);

  const uint32_t b1 = fn.insn_to_blk[2];
  const uint32_t b2 = fn.insn_to_blk[7];
  assert(b1 != b2);

  // Both loop entries B1 and B2 must have valid live PHIs for x1 and x2 with no kNoVal incoming args
  bool b1_phi_x1 = false, b1_phi_x2 = false;
  bool b2_phi_x1 = false, b2_phi_x2 = false;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || ins.op != OP_PHI) continue;
    assert(ins.phi_cnt == 2u);
    for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
      assert(fn.phi_args[ins.phi_off + k].val != kNoVal);
    }
    if (ins.block == b1 && ins.slot == reg_slot_gp(1u)) b1_phi_x1 = true;
    if (ins.block == b1 && ins.slot == reg_slot_gp(2u)) b1_phi_x2 = true;
    if (ins.block == b2 && ins.slot == reg_slot_gp(1u)) b2_phi_x1 = true;
    if (ins.block == b2 && ins.slot == reg_slot_gp(2u)) b2_phi_x2 = true;
  }
  assert(b1_phi_x1 && b1_phi_x2 && b2_phi_x1 && b2_phi_x2);
  ++g_checks;
}

// =============================================================================
// 4. Calls & Memory Token Ordering (including global store & branch mem-PHI)
// =============================================================================

static void test_calls_and_memory_token_ordering() {
  //   0: adrp x9, #1           (OP_ADDR_GLOBAL)
  //   1: add  x9, x9, #0x10
  //   2: str  x0, [x9]         (store0: advances mem token)
  //   3: ldr  x1, [x9]         (load0: uses store0 token)
  //   4: cbz  x1, +3           (if == 0 skip call -> idx 7)
  //   5: bl   +0x100           (call0: external direct call, advances mem token)
  //   6: blr  x2               (icall0: indirect call, advances mem token)
  //   7: ldr  x3, [x9]         (load1: uses Memory PHI merging store0 & icall0!)
  //   8: str  x3, [x9, #8]     (store1: advances mem token from Memory PHI)
  //   9: mov  x0, x3
  //  10: ret
  const uint32_t prog[] = {
      enc_adrp(9u, 1),                        // 0
      enc_add_imm(true, false, 9u, 9u, 0x10u),// 1
      enc_str_uoff_x(0u, 9u, 0u),             // 2
      enc_ldr_uoff_x(1u, 9u, 0u),             // 3
      enc_cbz(true, 1u, 3),                   // 4 -> 7
      enc_bl(0x40),                           // 5 (external)
      enc_blr(2u),                            // 6
      enc_ldr_uoff_x(3u, 9u, 0u),             // 7
      enc_str_uoff_x(3u, 9u, 1u),             // 8 ([x9 + 8])
      enc_mov_reg(true, 0u, 3u),              // 9
      enc_ret(),                              // 10
  };

  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0])));
  assert(!fn.irreducible_cfg);
  assert(fn.num_blocks == 3u);

  uint32_t addr_global_id = kNoVal;
  uint32_t store0_id = kNoVal;
  uint32_t load0_id = kNoVal;
  uint32_t call_id = kNoVal;
  uint32_t icall_id = kNoVal;
  uint32_t mem_phi_id = kNoVal;
  uint32_t load1_id = kNoVal;
  uint32_t store1_id = kNoVal;

  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead) continue;
    if (ins.op == OP_ADDR_GLOBAL) addr_global_id = i;
    else if (ins.op == OP_MEM_STORE && ins.block == 0u) store0_id = i;
    else if (ins.op == OP_MEM_LOAD && ins.block == 0u) load0_id = i;
    else if (ins.op == OP_CALL) call_id = i;
    else if (ins.op == OP_ICALL) icall_id = i;
    else if (ins.op == OP_PHI && ins.slot == kSlotMemToken) mem_phi_id = i;
    else if (ins.op == OP_MEM_LOAD && ins.block == 2u) load1_id = i;
    else if (ins.op == OP_MEM_STORE && ins.block == 2u) store1_id = i;
  }

  assert(addr_global_id != kNoVal);
  assert(store0_id != kNoVal);
  assert(load0_id != kNoVal);
  assert(call_id != kNoVal);
  assert(icall_id != kNoVal);
  assert(mem_phi_id != kNoVal);
  assert(load1_id != kNoVal);
  assert(store1_id != kNoVal);

  // Verify strict memory token ordering chain:
  // entry_mem_token -> store0 -> load0 (reads store0)
  //                 -> call (reads store0) -> icall (reads call)
  //                 -> mem_phi(store0, icall) -> load1 (reads mem_phi) & store1 (reads mem_phi)
  assert(fn.insts[store0_id].mem_token == fn.entry_mem_token);
  assert(fn.insts[load0_id].mem_token == store0_id);
  assert(fn.insts[call_id].mem_token == store0_id);
  assert(fn.insts[icall_id].mem_token == call_id);
  assert(fn.insts[load1_id].mem_token == mem_phi_id);
  assert(fn.insts[store1_id].mem_token == mem_phi_id);

  // Verify mem_phi merges store0 and icall
  const IrInst& mphi = fn.insts[mem_phi_id];
  assert(mphi.phi_cnt == 2u);
  bool saw_store0 = false, saw_icall = false;
  for (uint32_t k = 0u; k < mphi.phi_cnt; ++k) {
    if (fn.phi_args[mphi.phi_off + k].val == store0_id) saw_store0 = true;
    if (fn.phi_args[mphi.phi_off + k].val == icall_id) saw_icall = true;
  }
  assert(saw_store0 && saw_icall);
  ++g_checks;
}

// =============================================================================
// 5. FP / SIMD / PAC / Atomic / Sys / Trap / Switch
// =============================================================================

static void test_fp_deterministic_bit_level_opt() {
  // FMOV D0, #2.0 (imm8 = 0x00 -> 0x4000000000000000) : 0x1E601000
  // FNEG D1, D0   (-> 0xC000000000000000)             : 0x1E614001
  // FABS D2, D1   (-> 0x4000000000000000)             : 0x1E60C022
  // FMOV X0, D2   (-> OP_CONST 0x4000000000000000)    : 0x9E660040
  // RET
  const uint32_t prog[] = {
      0x1E601000u,  // fmov d0, #2.0
      0x1E614001u,  // fneg d1, d0
      0x1E60C022u,  // fabs d2, d1
      0x9E660040u,  // fmov x0, d2
      enc_ret(),
  };

  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0])));
  assert(fn.terms[0].op == TERM_RET);
  const IrInst& ret_val = fn.insts[fn.terms[0].val];
  assert(!ret_val.dead);
  assert(ret_val.op == OP_CONST);
  assert(ret_val.imm == 0x4000000000000000ULL);  // exact IEEE-754 +2.0 bit pattern without host float!

  // Also test non-constant FP ops (FADD, FCMP, FCSEL, FCVTZS) survive cleanly
  const uint32_t prog2[] = {
      0x1E612802u,  // fadd d2, d0, d1
      0x1E612000u,  // fcmp d0, d1
      0x1E610C43u,  // fcsel d3, d2, d1, eq
      0x9E780060u,  // fcvtzs x0, d3
      enc_ret(),
  };
  const SsaFunction fn2 = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                  prog2, static_cast<uint32_t>(sizeof(prog2) / sizeof(prog2[0])));
  bool saw_fadd = false, saw_fcmp = false, saw_fcsel = false, saw_fcvtzs = false;
  for (uint32_t i = 0u; i < fn2.num_insts; ++i) {
    if (fn2.insts[i].dead) continue;
    if (fn2.insts[i].op == OP_FP_ADD) saw_fadd = true;
    if (fn2.insts[i].op == OP_FP_CMP) saw_fcmp = true;
    if (fn2.insts[i].op == OP_FP_SELECT) saw_fcsel = true;
    if (fn2.insts[i].op == OP_FP_FCVTZS) saw_fcvtzs = true;
  }
  assert(saw_fadd && saw_fcmp && saw_fcsel && saw_fcvtzs);
  ++g_checks;
}

static void test_simd_pac_atomic_sys_trap_switch() {
  // SIMD + PAC + Atomic + Sys combined:
  //   0: paciasp                 (0xD503233F)
  //   1: movi v0.4s, #1          (0x4F000420)
  //   2: dup  v1.4s, w0          (0x4E040C01)
  //   3: add  v2.4s, v0.4s, v1.4s(0x4EA18402)
  //   4: str  q2, [x1]           (store SIMD vector -> advances mem token)
  //   5: ldar x3, [x1]           (0xC8DFFC23 -> OP_ATOMIC_LOAD, advances mem token)
  //   6: ldaddal x2, x4, [x1]    (0xF8E20024 -> OP_ATOMIC_RMW, advances mem token)
  //   7: casal x4, x3, [x1]      (0xC8E4FC23 -> OP_ATOMIC_CAS, advances mem token)
  //   8: stlr x4, [x1]           (0xC89FFC24 -> OP_ATOMIC_STORE, advances mem token)
  //   9: mrs x5, tpidr_el0       (0xD53BD045 -> OP_SYS_INTRINSIC)
  //  10: add x0, x4, x5
  //  11: xpaci x0                (0xDAC143E0 -> OP_PAC_INTRINSIC)
  //  12: autiasp                 (0xD50323BF)
  //  13: retaa                   (0xD65F0BFF)
  const uint32_t prog[] = {
      0xD503233Fu,  // paciasp
      0x4F000420u,  // movi v0.4s, #1
      0x4E040C01u,  // dup v1.4s, w0
      0x4EA18402u,  // add v2.4s, v0.4s, v1.4s
      enc_str_uoff_q(2u, 1u, 0u),
      0xC8DFFC23u,  // ldar x3, [x1]
      0xF8E20024u,  // ldaddal x2, x4, [x1]
      0xC8E4FC23u,  // casal x4, x3, [x1]
      0xC89FFC24u,  // stlr x4, [x1]
      0xD53BD045u,  // mrs x5, tpidr_el0
      enc_add_reg(true, false, 0u, 4u, 5u),
      0xDAC143E0u,  // xpaci x0
      0xD50323BFu,  // autiasp
      0xD65F0BFFu,  // retaa
  };

  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, static_cast<uint32_t>(sizeof(prog) / sizeof(prog[0])));
  assert(fn.num_blocks == 1u);
  assert(fn.terms[0].op == TERM_RET);

  uint32_t neon_cnt = 0u, pac_cnt = 0u, sys_cnt = 0u;
  uint32_t str_id = kNoVal, aload_id = kNoVal, armw_id = kNoVal, acas_id = kNoVal, astore_id = kNoVal;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead) continue;
    if (ins.op == OP_NEON_INTRINSIC) {
      ++neon_cnt;
      assert(ins.vec_arrangement == ARR_4S);
    } else if (ins.op == OP_PAC_INTRINSIC) {
      ++pac_cnt;
    } else if (ins.op == OP_SYS_INTRINSIC) {
      ++sys_cnt;
    } else if (ins.op == OP_MEM_STORE) {
      str_id = i;
    } else if (ins.op == OP_ATOMIC_LOAD) {
      aload_id = i;
    } else if (ins.op == OP_ATOMIC_RMW) {
      armw_id = i;
    } else if (ins.op == OP_ATOMIC_CAS) {
      acas_id = i;
    } else if (ins.op == OP_ATOMIC_STORE) {
      astore_id = i;
    }
  }
  assert(neon_cnt == 3u);
  assert(pac_cnt >= 1u);  // xpaci x0 is live via ret
  assert(sys_cnt == 1u);
  assert(str_id != kNoVal && aload_id != kNoVal && armw_id != kNoVal && acas_id != kNoVal && astore_id != kNoVal);

  // Strict memory token chain across store -> ldar -> ldaddal -> casal -> stlr
  assert(fn.insts[str_id].mem_token == fn.entry_mem_token);
  assert(fn.insts[aload_id].mem_token == str_id);
  assert(fn.insts[armw_id].mem_token == aload_id);
  assert(fn.insts[acas_id].mem_token == armw_id);
  assert(fn.insts[astore_id].mem_token == acas_id);

  // Test TRAP (BRK #0x1)
  const uint32_t trap_prog[] = {
      0xD4200020u,  // brk #1
  };
  const SsaFunction trap_fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                      trap_prog, 1u);
  assert(trap_fn.terms[0].op == TERM_TRAP);
  assert(trap_fn.insts[trap_fn.terms[0].val].op == OP_TRAP);

  // Test SWITCH (BR x8 with SsaSwitchHint -> 3 case targets)
  const uint32_t sw_prog[] = {
      enc_br(8u),                // 0: switch dispatch
      enc_movz(true, 0u, 10u),   // 1: case 0
      enc_ret(),                 // 2
      enc_movz(true, 0u, 20u),   // 3: case 1
      enc_ret(),                 // 4
      enc_movz(true, 0u, 30u),   // 5: case 2
      enc_ret(),                 // 6
  };
  const uint32_t sw_targets[3] = {1u, 3u, 5u};
  const SsaSwitchHint sw_hint{0u, sw_targets, 3u};
  SsaBuildOptions sw_opts{};
  sw_opts.run_optimize = true;
  sw_opts.switch_hints = &sw_hint;
  sw_opts.switch_hint_count = 1u;

  const SsaFunction sw_fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                    sw_prog, 7u, &sw_opts);
  assert(sw_fn.num_blocks == 4u);
  assert(sw_fn.terms[0].op == TERM_SWITCH);
  assert(sw_fn.insts[sw_fn.terms[0].val].op == OP_SWITCH);
  assert(sw_fn.succ_off[1] - sw_fn.succ_off[0] == 3u);

  // REG-SWITCH-FANOUT: thousands of cases sharing destinations retain
  // the first edge order and every individual case in the terminator.
  constexpr uint32_t destinations = 256, cases = 8192;
  static uint32_t dense[destinations + 1], targets[cases];
  dense[0] = enc_br(8u);
  for (uint32_t i = 1; i <= destinations; ++i) dense[i] = enc_ret();
  for (uint32_t i = 0; i < cases; ++i) targets[i] = destinations - i % destinations;
  const SsaSwitchHint hint{0u, targets, cases};
  sw_opts.switch_hints = &hint;
  const auto fan = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                            dense, destinations + 1, &sw_opts);
  assert(fan.num_edges == destinations);
  for (uint32_t i = 0; i < destinations; ++i)
    assert(fan.succ_dst[i] == static_cast<int32_t>(targets[i]));
  assert(fan.terms[0].op == TERM_SWITCH);
  assert(fan.switch_target_counts[0] == cases);
  ++g_checks;
}

// =============================================================================
// 6. Large Function (>512 words, e.g., 640 words & 1200 words) + Limits
// =============================================================================

static void test_large_function_over_512_words() {
  // Build a 640-word function with multiple loops, branches, and ALU ops (>512 words!)
  constexpr uint32_t kLargeWords = 640u;
  static uint32_t prog[kLargeWords];
  uint32_t idx = 0u;
  prog[idx++] = enc_movz(true, 1u, 0u);  // acc = 0
  // Emit 80 blocks of 7-word diamond/loop segments (560 words) + linear tail
  for (uint32_t k = 0u; k < 70u; ++k) {
    // cbz x0, +2 -> skip add
    prog[idx++] = enc_cbz(true, 0u, 2);
    prog[idx++] = enc_add_imm(true, false, 1u, 1u, (k & 0xFFu) + 1u);
    prog[idx++] = enc_add_reg(true, false, 1u, 1u, 0u);
    prog[idx++] = enc_sub_imm(true, false, 0u, 0u, 1u);
    prog[idx++] = enc_add_imm(true, false, 2u, 1u, 3u);
    prog[idx++] = enc_add_reg(true, false, 1u, 1u, 2u);
    prog[idx++] = enc_nop();
  }
  while (idx < kLargeWords - 2u) {
    prog[idx++] = enc_add_imm(true, false, 1u, 1u, 1u);
  }
  prog[idx++] = enc_mov_reg(true, 0u, 1u);
  prog[idx++] = enc_ret();
  assert(idx == kLargeWords);

  const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 prog, kLargeWords);
  assert(fn.word_count == kLargeWords);
  assert(fn.num_blocks > 70u);
  assert(!fn.irreducible_cfg);
  assert(fn.has_ret_val);
  assert(fn.live_inst_count > 0u);

  // Also test 1200-word straight+loop function to verify arena scaling well beyond 512
  constexpr uint32_t kVeryLargeWords = 1200u;
  static uint32_t prog2[kVeryLargeWords];
  for (uint32_t i = 0u; i < kVeryLargeWords - 2u; ++i) {
    prog2[i] = enc_add_imm(true, false, 0u, 0u, 1u);
  }
  prog2[kVeryLargeWords - 2u] = enc_add_reg(true, false, 0u, 0u, 1u);
  prog2[kVeryLargeWords - 1u] = enc_ret();

  const SsaFunction fn2 = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                  prog2, kVeryLargeWords);
  assert(fn2.word_count == kVeryLargeWords);
  assert(fn2.num_blocks == 1u);
  assert(fn2.has_ret_val);

  // Boundary & error handling checks
  hex::Arena small_arena;
  uint8_t tiny[64];
  small_arena.init_fixed(tiny, sizeof(tiny));
  SsaFunction err_fn{};
  assert(build_and_optimize_arm64_ssa(small_arena, prog, 0u, kBase, nullptr, &err_fn) == HEX_ERR_INVALID_ARG);
  assert(build_and_optimize_arm64_ssa(small_arena, prog, kMaxSsaWords + 1u, kBase, nullptr, &err_fn) == HEX_ERR_RESOURCE_LIMIT);
  assert(build_and_optimize_arm64_ssa(small_arena, prog, 8u, kBase, nullptr, &err_fn) == HEX_ERR_OOM);

  hex::Arena ok_arena;
  ok_arena.init_fixed(g_buf1, sizeof(g_buf1));
  const uint32_t bad_word[1] = {0xFFFFFFFFu};
  assert(build_and_optimize_arm64_ssa(ok_arena, bad_word, 1u, kBase, nullptr, &err_fn) == HEX_ERR_UNSUPPORTED);
  ++g_checks;
}


// REG-FP-REDUCTION-VIEWS. A separate pointer result with observable FP
// exceptions is legal even for a full reduction. Keep both SSA roots live.
static void test_reduction_display_width() {
  uint32_t words[] = {
      0x1e220026u, 0x0f000400u, 0x7100003fu, 0x540001adu, // scvtf; zero; cmp; b.le empty
      0xaa0003e3u, 0x8b21c804u,                          // cursor and end
      0xbc404462u, 0x1e222800u, 0xeb04007fu, 0x54ffffa1u, // ldr; fadd; cmp; b.ne loop
      0x36000081u, 0x8b010800u, 0xbd400401u, 0x1e212800u, // optional tail via adjusted X0
      0x1e261800u, 0xd65f03c0u, 0x1e261800u, 0xd65f03c0u};
  SsaBuildOptions opts{};
  opts.preserve_display_returns = true;
  auto build = [&]() {
    return run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), words, 18u, &opts);
  };
  auto fn = build();
  assert(fn.ret_abi_ambiguous && !fn.ret_is_fp && fn.has_ret_val);
  assert(detail::reduction_display_width(fn) == 32u);
  unsigned returns = 0u;
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (fn.terms[b].op != TERM_RET) continue;
    ++returns;
    assert(fn.fp_returns[b].count == 1u && fn.fp_returns[b].width == 32u);
    assert(fn.terms[b].val < fn.num_insts && !fn.insts[fn.terms[b].val].dead);
    assert(fn.insts[fn.fp_returns[b].ids[0]].op == OP_FP_DIV);
    auto& value = fn.insts[fn.terms[b].val];
    if (value.op == OP_PHI) {
      assert(value.phi_cnt == 2u);
      auto& first = fn.phi_args[value.phi_off].val;
      auto& second = fn.phi_args[value.phi_off + 1u].val;
      const auto saved = first;
      first = second;
      second = saved; // The adjusted pointer now comes from the bypass.
      assert(detail::reduction_display_width(fn) == 0u);
      second = first;
      first = saved;
    }
  }
  assert(returns == 2u);
  auto reject = [&](unsigned slot, uint32_t replacement) {
    const auto saved = words[slot];
    words[slot] = replacement;
    auto neg = build();
    assert(detail::reduction_display_width(neg) == 0u);
    words[slot] = saved;
  };
  reject(0u, 0x1e230026u);  // ucvtf s6,w1, unsigned conversion
  reject(0u, 0x9e220026u);  // scvtf s6,x1, full-width count
  reject(11u, 0x8b010840u); // add x0,x2,x1,lsl #2, unrelated base
  reject(12u, 0xbd400441u); // ldr s1,[x2,#4], unconsumed cursor
  reject(13u, 0x1e222800u); // fadd s0,s0,s2, no tail dependence
  reject(13u, 0x1e212840u); // fadd s0,s2,s1, drops the loop sum on this edge
  reject(7u, 0x1e222840u);  // fadd s0,s2,s2, no loop-carried sum
  reject(16u, 0x1e262800u); // fadd s0,s0,s6, conflicting exit
  reject(10u, 0xf9000040u); // str x0,[x2], exposed pointer
  reject(13u, 0x1e202820u); // fadd s0,s1,s0, unsupported operand order
  reject(16u, 0x14000000u); // b ., no terminating empty-input path

  // FDIV S31,S6,S0 can raise FE_DIVBYZERO even though S31 is dead.
  uint32_t extra[19]{};
  std::memcpy(extra, words, 14u * sizeof(uint32_t));
  extra[3] = 0x540001cdu; // redirect b.le over the extra instruction
  extra[14] = 0x1e2018dfu;
  std::memcpy(extra + 15u, words + 14u, 4u * sizeof(uint32_t));
  const auto dead = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                           extra, 19u, &opts);
  assert(dead.ret_abi_ambiguous && detail::reduction_display_width(dead) == 0u);
  ++g_checks;
}

static void test_float_return_with_x0_residue_ssa() {
  // he-035-O2: running float max over a pointer cursor in x0; the -10000.0f
  // constant is built in w0/w2 by MOVZ/MOVK and moved to s0. x0 is residue.
  {
    const uint32_t prog[19] = {
        0x7100003fu, 0x540001cdu, 0x52880002u, 0x8b21c801u, 0x72b8c382u, 0x1e270040u, 0xbd400001u,
        0x1e212010u, 0x540000a4u, 0x91001000u, 0xeb00003fu, 0x54ffff61u, 0xd65f03c0u, 0x1e204020u,
        0x17fffffbu, 0x52880000u, 0x72b8c380u, 0x1e270000u, 0xd65f03c0u};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 19u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    ++g_checks;
  }
  // he-035-O0: x0 reloads the loop index for a compare; s0 is reloaded before ret.
  {
    const uint32_t prog[34] = {
        0xd10083ffu, 0xf90007e0u, 0xb90007e1u, 0x52880000u, 0x72b8c380u, 0x1e270000u, 0xbd001be0u,
        0xb9001fffu, 0x14000013u, 0xb9801fe0u, 0xd37ef400u, 0xf94007e1u, 0x8b000020u, 0xbd400000u,
        0xbd401be1u, 0x1e202030u, 0x54000044u, 0x14000007u, 0xb9801fe0u, 0xd37ef400u, 0xf94007e1u,
        0x8b000020u, 0xbd400000u, 0xbd001be0u, 0xb9401fe0u, 0x11000400u, 0xb9001fe0u, 0xb9401fe1u,
        0xb94007e0u, 0x6b00003fu, 0x54fffd6bu, 0xbd401be0u, 0x910083ffu, 0xd65f03c0u};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 34u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    ++g_checks;
  }
  // Negative: a pointer cursor with an untouched v0 stays an integer return.
  {
    const uint32_t prog[2] = {enc_add_imm(true, false, 0u, 0u, 4u), enc_ret()};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 2u);
    assert(fn.has_ret_val && !fn.ret_is_fp);
    ++g_checks;
  }
}

static void test_scalar_advsimd_fabd_and_cvt_ssa() {
  // 1. fabd s0, s1, s0; ret -> OP_FP_SUB + OP_FP_ABS, ret_is_fp=true, width=32
  {
    const uint32_t prog[2] = {0x7EA0D420u, enc_ret()};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 2u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    bool saw_sub = false, saw_abs = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (fn.insts[i].dead) continue;
      if (fn.insts[i].op == OP_FP_SUB && fn.insts[i].width == 32u) saw_sub = true;
      if (fn.insts[i].op == OP_FP_ABS && fn.insts[i].width == 32u) saw_abs = true;
    }
    assert(saw_sub && saw_abs);
    ++g_checks;
  }

  // 2. fabd d0, d1, d0; ret -> OP_FP_SUB + OP_FP_ABS, ret_is_fp=true, width=64
  {
    const uint32_t prog[2] = {0x7EE0D420u, enc_ret()};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 2u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 64u);
    bool saw_sub = false, saw_abs = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (fn.insts[i].dead) continue;
      if (fn.insts[i].op == OP_FP_SUB && fn.insts[i].width == 64u) saw_sub = true;
      if (fn.insts[i].op == OP_FP_ABS && fn.insts[i].width == 64u) saw_abs = true;
    }
    assert(saw_sub && saw_abs);
    ++g_checks;
  }

  // 3. he-002-O2 pattern: fcvtzs s1, s0; scvtf s1, s1; fsub s0, s0, s1; ret
  {
    const uint32_t prog[4] = {0x5EA1B801u, 0x5E21D821u, 0x1E213800u, enc_ret()};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 4u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    bool saw_fcvtzs = false, saw_scvtf = false, saw_fsub = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (fn.insts[i].dead) continue;
      if (fn.insts[i].op == OP_FP_FCVTZS) saw_fcvtzs = true;
      if (fn.insts[i].op == OP_FP_SCVTF) saw_scvtf = true;
      if (fn.insts[i].op == OP_FP_SUB) saw_fsub = true;
    }
    assert(saw_fcvtzs && saw_scvtf && saw_fsub);
    ++g_checks;
  }

  // 4. MOVI #0 preserves vector width; scalar reads project FP zero when needed.
  //    Bare movi v0.2s, #0; ret does not falsely set ret_is_fp.
  {
    const uint32_t prog[2] = {0x0F000400u, enc_ret()};  // movi v0.2s, #0; ret
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 2u);
    assert(!fn.has_ret_val && !fn.ret_is_fp);
    ++g_checks;
  }
  {
    const uint32_t prog[3] = {0x0F000400u, 0x1E212800u, enc_ret()};  // movi v0.2s, #0; fadd s0, s0, s1; ret
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 3u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    bool saw_fp_zero = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (fn.insts[i].dead) continue;
      if (fn.insts[i].op == OP_FP_MOV && fn.insts[i].subop == FP_MOV_IMM &&
          fn.insts[i].imm == 0ULL && fn.insts[i].width == 32u) {
        saw_fp_zero = true;
      }
    }
    assert(saw_fp_zero);
    ++g_checks;
  }
  {
    const uint32_t prog[2] = {0x2F00E400u, enc_ret()};  // movi d0, #0; ret
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 2u);
    // The instruction establishes positive zero, not the ABI result width.
    // Both float and double use these exact bits; retain the live root and
    // defer signature selection until independent type evidence is available.
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 0u);
    bool saw_fp_zero = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (fn.insts[i].dead) continue;
      if (fn.insts[i].op == OP_FP_MOV && fn.insts[i].subop == FP_MOV_IMM &&
          fn.insts[i].imm == 0ULL && fn.insts[i].width == 64u) {
        saw_fp_zero = true;
      }
    }
    assert(saw_fp_zero);
    ++g_checks;
  }

  // MOVI v0.2d, #0 must retain all 128 bits when stored as Q, not lower to a D scalar.
  {
    const uint32_t prog[3] = {0x6F00E400u, enc_str_uoff_q(0u, 0u, 0u), enc_ret()};
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 3u);
    bool saw_q_store = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& st = fn.insts[i];
      if (st.dead || st.op != OP_MEM_STORE) continue;
      assert(st.mem_bytes == 16u && st.src1 < fn.num_insts);
      const IrInst& v = fn.insts[st.src1];
      assert(!v.dead && v.op == OP_NEON_INTRINSIC && v.subop == IR_NEON_MOVI);
      assert(v.width == 128u && v.vec_subview == VEC_SUB_Q &&
             v.vec_arrangement == ARR_2D && v.imm == 0ULL);
      saw_q_store = true;
    }
    assert(saw_q_store);
    ++g_checks;
  }
  // A scalar D consumer of the same vector can still read a scalar FP zero.
  {
    const uint32_t prog[3] = {0x6F00E400u, 0x1E612800u, enc_ret()}; // movi v0.2d, #0; fadd d0, d0, d1
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 3u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 64u);
    bool saw_fp_zero = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& v = fn.insts[i];
      if (!v.dead && v.op == OP_FP_MOV && v.subop == FP_MOV_IMM &&
          v.width == 64u && v.imm == 0ULL) saw_fp_zero = true;
    }
    assert(saw_fp_zero);
    ++g_checks;
  }

  // 5. Scratch w0 consumed by cmp does NOT block scalar FP return in s0 (he-004-O0 pattern)
  {
    const uint32_t prog[5] = {
      0x528000A0u,  // mov w0, #5
      0x6B00003Fu,  // cmp w1, w0 (consumes w0)
      0x5E21D800u,  // scvtf s0, s0
      0x1E211800u,  // fdiv s0, s0, s1
      enc_ret(),
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 5u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    ++g_checks;
  }
}

// Adapted from #9995: exercise semantics rather than obsolete decoder enums
// or exact optimized expression shapes. Keep checks active under NDEBUG.
static void test_rescued_instruction_ssa() {
  const auto require = [](bool ok) {
    if (!ok) {
      std::fputs("rescued instruction SSA regression failed\n", stderr);
      std::abort();
    }
  };
  const auto build = [&](const uint32_t* words, uint32_t count, bool optimize) {
    hex::Arena arena;
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    SsaBuildOptions opts{};
    opts.run_optimize = optimize;
    SsaFunction fn{};
    require(build_and_optimize_arm64_ssa(arena, words, count, kBase, &opts, &fn) == HEX_OK);
    return fn;
  };
  const auto has = [](const SsaFunction& fn, IrOp op, int subop = -1) {
    for (uint32_t i = 0; i < fn.num_insts; ++i)
      if (!fn.insts[i].dead && fn.insts[i].op == op &&
          (subop < 0 || fn.insts[i].subop == subop)) return true;
    return false;
  };
  const uint32_t ret = enc_ret();
  {
    // Conditional comparison consumes previous flags and supplies its own NZCV fallback.
    const uint32_t words[] = {0xeb01001fu, 0xfa430044u, 0x54000061u,
                              0xd2800020u, ret, 0xd2800040u, ret};
    const SsaFunction fn = build(words, 7u, false);
    bool found = false;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const IrInst& cc = fn.insts[i];
      if (cc.op != OP_FLAG_CCMP || cc.dead) continue;
      require(cc.src0 < fn.num_insts && cc.src1 < fn.num_insts && cc.src2 < fn.num_insts);
      require(fn.insts[cc.src0].op == OP_FLAG_SUB && fn.insts[cc.src1].op == OP_FLAG_SUB);
      require(fn.insts[cc.src2].op == OP_CONST && fn.insts[cc.src2].imm == 4u);
      found = true;
    }
    require(found);
  }
  {
    // The flag slot must merge the comparison on only one incoming path.
    const uint32_t words[] = {0xeb01001fu, 0x54000042u, 0xfa433848u, 0x54000060u,
                              0xd2800020u, ret, 0xd2800040u, ret};
    const SsaFunction fn = build(words, 8u, false);
    bool found = false;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const IrInst& phi = fn.insts[i];
      if (phi.op != OP_PHI || phi.slot != kSlotFlags || phi.phi_cnt != 2u) continue;
      require(phi.phi_off + phi.phi_cnt <= fn.num_phi_args);
      bool comparison = false, conditional = false;
      for (uint32_t j = 0; j < phi.phi_cnt; ++j) {
        const uint32_t value = fn.phi_args[phi.phi_off + j].val;
        require(value < fn.num_insts);
        comparison |= fn.insts[value].op == OP_FLAG_SUB;
        conditional |= fn.insts[value].op == OP_FLAG_CCMP;
      }
      found |= comparison && conditional;
    }
    require(found);
  }
  {
    const uint32_t words[] = {0x9b227c20u, ret};
    const SsaFunction fn = build(words, 2u, false);
    require(has(fn, OP_MUL) && has(fn, OP_SEXT));
  }
  {
    const uint32_t words[] = {0x9ba20c20u, ret};
    const SsaFunction fn = build(words, 2u, false);
    require(has(fn, OP_MUL) && has(fn, OP_ZEXT) && has(fn, OP_ADD));
  }
  {
    const uint32_t words[] = {0x9b427c20u, ret};
    require(has(build(words, 2u, false), OP_MULH, 2));
    const uint32_t unsigned_words[] = {0x9bc27c20u, ret};
    require(has(build(unsigned_words, 2u, false), OP_MULH, 1));
  }
  {
    const uint32_t words[] = {0x9eaf0000u, 0x9eae0000u, ret};
    const SsaFunction fn = build(words, 3u, true);
    require(has(fn, OP_NEON_INTRINSIC, IR_NEON_UMOV_PROVEN_GP));
    require(!has(fn, OP_NEON_INTRINSIC, IR_NEON_LANE_INS_GEN));
  }
  {
    const uint32_t words[] = {0x1e18e000u, ret};
    const SsaFunction fn = build(words, 2u, false);
    require(has(fn, OP_FP_MUL) && has(fn, OP_FP_FCVTZS));
  }
  {
    const uint32_t words[] = {0xd50339bfu, 0xf9400020u, ret};
    const SsaFunction fn = build(words, 3u, false);
    bool found = false;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.op != OP_MEM_LOAD || ins.mem_token >= fn.num_insts) continue;
      const IrInst& barrier = fn.insts[ins.mem_token];
      found |= barrier.op == OP_SYS_INTRINSIC && barrier.subop == IR_SYS_BARRIER &&
               barrier.imm == 0xd50339bfULL;
    }
    require(found);
  }
  ++g_checks;
}

// REG-IR-JUMP-ENTRY-EXT: both 11 - 1 and 11 + 255 are valid targets.
// Checking only for TERM_SWITCH would miss a wrong but in-bounds edge.
static void test_jump_entry_extension() {
  uint32_t words[268] = {
      0x7100041fu,  // cmp w0, #1
      0x540001c8u,  // b.hi -> 15
      0x100000c9u,  // adr x9, +24 -> 8 (table)
      0x1000010au,  // adr x10, +32 -> 11 (target base)
      0u, 0u, enc_br(10u), enc_nop(),
      0x140002ffu,  // table bytes ff, 02
  };
  for (uint32_t i = 9; i < 268; ++i) words[i] = enc_nop();
  words[10] = words[13] = words[15] = words[266] = words[267] = enc_ret();
  auto check = [&](uint32_t load, uint32_t add, int first) {
    words[4] = load;
    words[5] = add;
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), words, 268u);
    if (first < 0) {
      assert(fn.terms[1].op != TERM_SWITCH);
      return;
    }
    assert(fn.terms[1].op == TERM_SWITCH && fn.switch_target_counts[1] == 2u);
    const auto* edges = fn.switch_targets[1];
    assert(edges[0].value == 0 && edges[0].target_block >= 0);
    assert(edges[1].value == 1 && edges[1].target_block >= 0);
    assert(fn.blk_start[edges[0].target_block] == static_cast<uint32_t>(first));
    assert(fn.blk_start[edges[1].target_block] == 13u);
  };
  constexpr uint32_t ldrb = 0x3860492bu;   // ldrb w11,[x9,w0,uxtw]
  constexpr uint32_t ldrsb_w = 0x38e0492bu;
  constexpr uint32_t ldrsb_x = 0x38a0492bu;
  constexpr uint32_t lsl2 = 0x8b0b094au;   // add x10,x10,x11,lsl #2
  check(ldrb, 0x8b2b894au, 10);            // sxtb #2: 0xff becomes -1
  check(ldrb, 0x8b2b094au, 266);           // uxtb #2: 0xff stays +255
  check(ldrsb_x, 0x8b2b094au, 266);        // discard the sign extension
  check(ldrsb_x, lsl2, 10);
  check(ldrsb_w, lsl2, -1);               // W writes clear X[63:32]
  check(ldrsb_w, 0x8b2bc94au, 10);         // sxtw #2 restores the sign

  // Shift high bits out before adding the base. Signed scaling or negating
  // INT64_MIN here would be undefined in C++.
  words[2] = 0x100001c9u;  // adr x9, +56 -> 16
  words[16] = 0xffffffffu;
  words[17] = 0x7fffffffu;
  words[18] = 2u;
  words[19] = 0x80000000u;
  constexpr uint32_t ldr_x = 0xf860592bu;  // ldr x11,[x9,w0,uxtw #3]
  check(ldr_x, lsl2, 10);
  words[16] = 0u;
  words[17] = 0x80000000u;
  check(ldr_x, 0x8b0b014au, -1);  // unshifted INT64_MIN is outside the function
}

// REG-SCCP-EDGE. A reachable predecessor can have an infeasible edge to a
// join. Check the actual lift, optimizer and result IDs, including both arms.
static void test_conditional_phi_constants() {
  auto result = [](const uint32_t* code, uint32_t size) {
    const SsaFunction f = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                                 code, size);
    const auto& ret = f.terms[f.num_blocks - 1];
    assert(ret.op == TERM_RET && ret.val < f.num_insts && !f.insts[ret.val].dead);
    return f.insts[ret.val];
  };
  // mov x8,1; mov x0,99; cbz x8,join; mov x0,42; join: ret
  // Block 0 executes but its edge directly to the join does not.
  uint32_t diamond[] = {enc_movz(true, 8, 1), enc_movz(true, 0, 99), enc_cbz(true, 8, 2),
                        enc_movz(true, 0, 42), enc_ret()};
  auto v = result(diamond, 5);
  assert(v.op == OP_CONST && v.imm == 42 && v.width == 64 && v.phi_cnt == 0);
  diamond[2] = enc_cbnz(true, 8, 2);
  v = result(diamond, 5);
  assert(v.op == OP_CONST && v.imm == 99);

  // W and X tests of 1<<32 have opposite outcomes.
  diamond[0] = enc_movz(true, 8, 1, 2);
  diamond[2] = enc_cbz(false, 8, 2);
  v = result(diamond, 5);
  assert(v.op == OP_CONST && v.imm == 99);
  diamond[2] = enc_cbz(true, 8, 2);
  v = result(diamond, 5);
  assert(v.op == OP_CONST && v.imm == 42);
  diamond[2] = enc_cbz(true, 1, 2);
  assert(result(diamond, 5).op == OP_PHI);  // unknown condition, conflicting values
  diamond[3] = enc_movz(true, 0, 99);
  v = result(diamond, 5);
  assert(v.op == OP_CONST && v.imm == 99);  // same value, distinct definitions
  diamond[3] = enc_movz(false, 0, 99);
  assert(result(diamond, 5).op == OP_PHI);  // no W/X join conversion
  diamond[3] = enc_ldr_uoff_x(0, 2, 0);
  assert(result(diamond, 5).op == OP_PHI);  // unknown load

  // A third predecessor contributes another 7, while only the edge carrying
  // 99 is infeasible. A conflict on the last live arm must invalidate the join.
  uint32_t multi[] = {enc_movz(true, 0, 7), enc_cbz(true, 1, 5), enc_movz(true, 8, 1),
                      enc_movz(true, 0, 99), enc_cbz(true, 8, 2), enc_movz(true, 0, 7), enc_ret()};
  v = result(multi, 7);
  assert(v.op == OP_CONST && v.imm == 7);
  multi[5] = enc_movz(true, 0, 8);
  assert(result(multi, 7).op == OP_PHI);

  // Missing or contradictory proof must leave the conflicting PHI alone.
  diamond[2] = enc_cbz(true, 8, 2);
  diamond[3] = enc_movz(true, 0, 42);
  for (unsigned fault = 0; fault < 6; ++fault) {
    hex::Arena arena;
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    SsaFunction f{};
    if (build_arm64_ssa(arena, diamond, 5, kBase, nullptr, &f) != HEX_OK) std::abort();
    auto& branch = f.terms[0];
    auto& phi = f.insts[f.terms[2].val];
    assert(phi.op == OP_PHI && phi.phi_cnt == 2);
    auto* arms = f.phi_args + phi.phi_off;
    switch (fault) {
      case 0: branch.width = 16; break;
      case 1: branch.cond = 2; break;
      case 2: branch.op = TERM_COND_BIT; branch.bit_pos = 64; break;
      case 3: branch.succ_true = branch.succ_false; break;
      case 4: arms[0].pred_blk = arms[1].pred_blk; break;
      case 5: {
        const uint32_t tmp = arms[0].val;
        arms[0].val = arms[1].val;
        arms[1].val = tmp;
        break;
      }
    }
    if (optimize_arm64_ssa(arena, f) != HEX_OK) std::abort();
    assert(phi.op == OP_PHI && !phi.dead);
  }

  // Two diamonds. Only the executable 0 path of the first PHI can reach the
  // second branch; its value is consumed through a W add before bit testing.
  const uint32_t nested[] = {
      enc_movz(false, 8, 0), enc_cbz(false, 8, 3), enc_movz(false, 9, 7), enc_b(2),
      enc_movz(false, 9, 0), enc_add_imm(false, false, 10, 9, 1),
      enc_movz(false, 0, 42), 0x3700004au, // tbnz w10, #0, +2
      enc_movz(false, 0, 99), enc_ret(),
  };
  v = result(nested, 10);
  assert(v.op == OP_CONST && v.imm == 42 && v.width == 32);

  // Keep the adjacent MOVZ shortcut out of the second run: the first join
  // must be resolved by executable edges before the arithmetic fold.
  uint32_t separated[11] = {nested[0], enc_nop()};
  std::memcpy(separated + 2, nested + 1, 9 * sizeof(uint32_t));
  v = result(separated, 11);
  assert(v.op == OP_CONST && v.imm == 42 && v.width == 32);

  // The first loop entry is constant, but its backedge changes the value.
  const uint32_t loop[] = {enc_movz(true, 0, 2), enc_sub_imm(true, false, 0, 0, 1),
                           enc_cbnz(true, 0, -1), enc_ret()};
  assert(result(loop, 4).op == OP_SUB);
  ++g_checks;
}

// REG-SCCP-LOOP. The latch and header each feed the other. Both values
// are 7 on every trip, even when the branch bypasses the second MOV.
static void test_loop_phi_constants() {
  auto run = [](const auto& words) {
    return run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2),
                                   words, sizeof(words) / sizeof(words[0]));
  };
  auto result = [](const SsaFunction& fn) {
    const auto& t = fn.terms[fn.insn_to_blk[fn.word_count - 1]];
    assert(fn.loops.num_back_edges && t.op == TERM_RET && t.val < fn.num_insts);
    assert(!fn.insts[t.val].dead);
    return fn.insts[t.val];
  };
  for (unsigned wide = 0; wide <= 1; ++wide) {
    uint32_t cycle[] = {enc_movz(wide, 0, 7), enc_cbz(true, 2, 2), enc_movz(wide, 0, 7),
                        enc_cbnz(true, 1, -2), enc_ret()};
    auto v = result(run(cycle));
    assert(v.op == OP_CONST && v.imm == 7 && v.width == (wide ? 64 : 32));
    cycle[2] = enc_movz(wide, 0, 8);
    assert(result(run(cycle)).op == OP_PHI);
    cycle[2] = enc_movz(!wide, 0, 7);
    assert(result(run(cycle)).op == OP_PHI);  // no implicit W/X conversion
  }

  // The first header visit sees zero. The backedge adds 1, so a previously
  // infeasible edge becomes live and the nonlocal exit PHI loses its constant.
  uint32_t late[] = {enc_movz(true, 1, 0), enc_cbz(true, 1, 3), enc_movz(true, 0, 5),
                     enc_b(2), enc_movz(true, 0, 9), enc_movz(true, 1, 1),
                     enc_cbnz(true, 2, -5), enc_ret()};
  assert(result(run(late)).op == OP_PHI);
  late[5] = enc_movz(true, 1, 0);
  const auto stable = result(run(late));
  assert(stable.op == OP_CONST && stable.imm == 9);

  // Neither the branch block nor its unconditional incoming edge changes
  // when X1 varies. Only a notification from the header PHI can revisit it.
  // With X2 initially 1 return 9, with X2 initially 2 return 5.
  const uint32_t distant[] = {enc_movz(true, 1, 0), enc_b(1), enc_cbz(true, 1, 3),
                              enc_movz(true, 0, 5), enc_b(2), enc_movz(true, 0, 9),
                              enc_movz(true, 1, 1), enc_sub_imm(true, false, 2, 2, 1),
                              enc_cbnz(true, 2, -7), enc_ret()};
  assert(result(run(distant)).op == OP_PHI);

  // One reachable predecessor, one impossible edge. Keep both the store
  // and the physical CFG. W8 is zero but X8 is nonzero on every iteration.
  uint32_t stored[] = {enc_movz(true, 8, 1, 2), enc_movz(true, 0, 9), enc_cbnz(false, 8, 2),
                       enc_movz(true, 0, 42), enc_str_uoff_x(0, 3, 0), enc_cbnz(true, 2, -4), enc_ret()};
  auto fn = run(stored);
  const auto w = result(fn);
  assert(w.op == OP_CONST && w.imm == 42);
  unsigned writes = 0;
  for (uint32_t i = 0; i < fn.num_insts; ++i)
    if (!fn.insts[i].dead && fn.insts[i].op == OP_MEM_STORE) ++writes;
  assert(writes == 1 && fn.terms[fn.insn_to_blk[2]].op == TERM_COND_ZERO);
  stored[2] = enc_cbnz(true, 8, 2);
  const auto x = result(run(stored));
  assert(x.op == OP_CONST && x.imm == 9);
  stored[1] = enc_ldr_uoff_x(0, 3, 0);
  stored[2] = enc_cbnz(false, 8, 2);
  fn = run(stored);
  assert(result(fn).op == OP_PHI);
  unsigned reads = 0;
  for (uint32_t i = 0; i < fn.num_insts; ++i)
    if (!fn.insts[i].dead && fn.insts[i].op == OP_MEM_LOAD) ++reads;
  assert(reads == 1);  // LDR executes even though its outgoing edge does not

  // The call may change X8. Its snapshot and both outcomes must survive.
  const uint32_t call[] = {enc_movz(true, 8, 1), enc_bl(64), enc_movz(true, 0, 9),
                           enc_cbnz(true, 8, 2), enc_movz(true, 0, 42), enc_cbnz(true, 2, -4), enc_ret()};
  fn = run(call);
  assert(result(fn).op == OP_PHI);
  assert(fn.num_call_snaps == 1 && !fn.insts[fn.call_snaps[0].call_inst].dead);
  ++g_checks;
}

// REG-SCCP-LOOP. Independent induction check for the actual substitutions.
// Base: entry has no PHI or incoming edge. Step: close over all successors
// under the proposed constants. At every arrival, including a backedge,
// the original PHI arm must carry the exact proposed register bits. This
// proves the invariant for arbitrary trip counts without assuming the
// solver's facts, traversal order, predecessor list or branch evaluator.
static bool verify_loop_certificate(const SsaFunction& fn, const IrInst* before) {
  const auto nb = fn.num_blocks, ni = fn.num_insts;
  if (!nb || nb > 64) return false;  // these small witnesses use one bit per predecessor
  auto literal = [](const IrInst& v) {
    return v.op == OP_CONST && !v.dead && v.reg_class == REG_CLASS_GP && v.mem_token == kNoVal &&
           (v.width == 64 || (v.width == 32 && v.imm == static_cast<uint32_t>(v.imm)));
  };
  uint64_t structural[64]{}, incoming[64]{};
  for (uint32_t b = 0; b < nb; ++b) {
    if (!fn.cfg.reachable_mask[b]) continue;
    for (uint32_t e = fn.succ_off[b]; e < fn.succ_off[b + 1]; ++e) {
      const auto dst = static_cast<uint32_t>(fn.succ_dst[e]);
      if (!dst || dst >= nb) return false;
      structural[dst] |= 1ULL << b;
    }
  }
  uint32_t queue[64]{}, tail = 1;
  for (uint32_t head = 0; head < tail; ++head) {
    const uint32_t b = queue[head];
    const auto& t = fn.terms[b];
    const auto lo = fn.succ_off[b], hi = fn.succ_off[b + 1];
    int32_t only = -1;  // Unsupported predicates require both paths.
    if (t.val < ni && literal(fn.insts[t.val]) && fn.dominates(before[t.val].block, b) &&
        hi - lo == 2 && fn.succ_dst[lo] == t.succ_true && fn.succ_dst[lo + 1] == t.succ_false &&
        (t.width == 32 || t.width == 64) && t.cond < 2 &&
        (t.op == TERM_COND_ZERO || (t.op == TERM_COND_BIT && t.bit_pos < t.width))) {
      const auto x = fn.insts[t.val].imm;
      const auto word = t.width == 32 ? static_cast<uint32_t>(x) : x;
      const bool nonzero = t.op == TERM_COND_ZERO ? word != 0 : ((word >> t.bit_pos) % 2) != 0;
      only = nonzero == bool(t.cond) ? t.succ_true : t.succ_false;
    }
    for (uint32_t e = lo; e < hi; ++e) {
      const auto dst = fn.succ_dst[e];
      if (only >= 0 && dst != only) continue;
      if (!incoming[dst]) queue[tail++] = dst;
      incoming[dst] |= 1ULL << b;
    }
  }
  for (uint32_t i = 0; i < ni; ++i) {
    const auto& old = before[i];
    const auto& v = fn.insts[i];
    if (!std::memcmp(&old, &v, sizeof(v))) continue;
    if (old.op != OP_PHI || !reg_slot_is_gp(old.slot) || !literal(v) ||
        (old.width != 32 && old.width != 64) || v.width > old.width ||
        old.block >= nb || !incoming[old.block] || old.phi_off > fn.num_phi_args ||
        old.phi_cnt > fn.num_phi_args - old.phi_off) return false;
    IrInst expected;
    std::memcpy(&expected, &old, sizeof(old));
    expected.op = OP_CONST;
    expected.width = v.width;
    expected.imm = v.imm;
    expected.slot = kNoVal;
    expected.phi_cnt = expected.phi_off = 0;
    if (std::memcmp(&expected, &v, sizeof(v))) return false;
    uint64_t missing = structural[old.block];
    for (uint32_t j = 0; j < old.phi_cnt; ++j) {
      const auto& arm = fn.phi_args[old.phi_off + j];
      if (arm.pred_blk >= nb || arm.val >= ni) return false;
      const uint64_t bit = 1ULL << arm.pred_blk;
      const auto& src = fn.insts[arm.val];
      if (!(missing & bit) || !fn.dominates(src.block, arm.pred_blk) ||
          src.dead || src.reg_class != REG_CLASS_GP || src.width != v.width ||
          (src.op != OP_PHI && !literal(src))) return false;
      if ((incoming[old.block] & bit) && (!literal(src) || src.imm != v.imm)) return false;
      missing ^= bit;
    }
    if (missing) return false;
  }
  return true;
}

// Snapshot the original lift. The solver may edit only instruction records.
// Challenge the checker with an invalid answer even on rejected matches.
static bool checked_loop_propagate(hex::Arena& arena, SsaFunction& fn) {
  assert(fn.loops.num_back_edges);
  const size_t size = arena.used();
  const size_t start = reinterpret_cast<const uint8_t*>(fn.insts) - g_buf1;
  const size_t end = start + sizeof(IrInst) * fn.num_insts;
  assert(end <= size && size <= sizeof(g_buf2));
  std::memcpy(g_buf2, g_buf1, size);
  auto* before = reinterpret_cast<const IrInst*>(g_buf2 + start);
  auto* facts = arena.alloc<uint32_t>(fn.num_insts);
  assert(facts);
  const bool changed = sccp::propagate(arena, fn, facts);
  assert(!std::memcmp(g_buf1, g_buf2, start));
  assert(!std::memcmp(g_buf1 + end, g_buf2 + end, size - end));
  assert(verify_loop_certificate(fn, before));
  assert(changed == (std::memcmp(fn.insts, before, end - start) != 0));
  const auto id = fn.terms[fn.insn_to_blk[fn.word_count - 1]].val;
  assert(id < fn.num_insts && before[id].op == OP_PHI);
  auto& ret = fn.insts[id];
  const auto saved = ret;
  ret.op = OP_CONST;
  ret.slot = kNoVal;
  ret.phi_cnt = ret.phi_off = 0;
  if (saved.op == OP_CONST) {
    ret.imm = saved.imm ^ 1;
    assert(!verify_loop_certificate(fn, before));
  } else {
    // Even selecting a real incoming literal is invalid if another
    // executable edge can disagree (including the late X0=5 path).
    const auto& orig = before[id];
    for (uint32_t k = 0; k < orig.phi_cnt; ++k) {
      const auto& source = before[fn.phi_args[orig.phi_off + k].val];
      if (source.op != OP_CONST) continue;
      ret.imm = source.imm;
      assert(!verify_loop_certificate(fn, before));
    }
  }
  if (saved.op == OP_CONST && saved.width == 32) {
    ret.imm = saved.imm | (1ULL << 32);
    assert(!verify_loop_certificate(fn, before));
  }
  ret = saved;
  return changed;
}

static void test_loop_sccp_certificate() {
  hex::Arena arena;
  auto lift = [&](const auto& words) {
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    SsaFunction fn{};
    assert(build_arm64_ssa(arena, words, sizeof(words) / sizeof(words[0]), kBase, nullptr, &fn) == HEX_OK);
    return fn;
  };
  for (unsigned wide = 0; wide <= 1; ++wide) {
    uint32_t cycle[] = {enc_movz(wide, 0, 7), enc_cbz(true, 2, 2), enc_movz(wide, 0, 7),
                        enc_cbnz(true, 1, -2), enc_ret()};
    auto fn = lift(cycle);
    assert(checked_loop_propagate(arena, fn));
    unsigned folded = 0;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.op == OP_CONST && v.imm == 7 && v.width == (wide ? 64 : 32)) ++folded;
    }
    assert(folded == 4);  // two MOVs and both mutually dependent PHIs
    fn = lift(cycle);
    auto& phi = fn.insts[fn.terms[fn.insn_to_blk[4]].val];
    assert(phi.phi_cnt == 2);
    --phi.phi_cnt;
    assert(!checked_loop_propagate(arena, fn));
    cycle[2] = enc_movz(wide, 0, 8);
    fn = lift(cycle);
    assert(!checked_loop_propagate(arena, fn));
    cycle[2] = enc_movz(!wide, 0, 7);
    fn = lift(cycle);
    assert(!checked_loop_propagate(arena, fn));
  }
  // The registered symbolic CBZ/TBZ proof covers the numeric predicate.
  // Bind both outcomes to the real cyclic matcher for every legal bit.
  const uint32_t loop[] = {enc_movz(true, 8, 1), enc_movz(true, 0, 99), enc_cbz(true, 8, 2),
                           enc_movz(true, 0, 42), enc_nop(), enc_cbnz(true, 2, -1), enc_ret()};
  for (int width = 32; width <= 64; width += 32) {
    for (int bit = -1; bit <= width; ++bit) {
      for (unsigned mode = 0; mode < 4; ++mode) {
        auto fn = lift(loop);
        auto& term = fn.terms[0];
        assert(fn.insts[term.val].op == OP_CONST);
        term.width = width;
        term.op = bit == -1 ? TERM_COND_ZERO : TERM_COND_BIT;
        term.bit_pos = bit == -1 ? 0 : bit;
        term.cond = mode & 1;
        fn.insts[term.val].imm = mode >= 2 && bit < width ? 1ULL << term.bit_pos : 0;
        assert(checked_loop_propagate(arena, fn) == (bit < width));
      }
    }
  }
  for (int bad = 0; bad < 4; ++bad) {
    auto fn = lift(loop);
    auto& term = fn.terms[0];
    if (bad == 0) term.width = 16;
    if (bad == 1) term.cond = 2;
    if (bad == 2) term.op = TERM_COND_FLAG;
    if (bad == 3) term.val = kNoVal;
    assert(!checked_loop_propagate(arena, fn));
  }
  ++g_checks;
}

// REG-SCCP-LOOP. Require an independent success alongside each rejected
// fact. A whole-function bailout would otherwise look like convergence.
static void test_loop_sccp_independent_facts() {
  auto check = [](const auto& words, bool varying_return, unsigned stored) {
    hex::Arena arena;
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    SsaFunction fn{};
    assert(build_arm64_ssa(arena, words, sizeof(words) / sizeof(words[0]), kBase, nullptr, &fn) == HEX_OK);
    assert(checked_loop_propagate(arena, fn));
    const auto id = fn.terms[fn.insn_to_blk[fn.word_count - 1]].val;
    assert(id < fn.num_insts);
    const auto& ret = fn.insts[id];
    if (varying_return) assert(ret.op == OP_PHI);
    else assert(ret.op == OP_CONST && ret.imm == 42);
    unsigned writes = 0;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& store = fn.insts[i];
      if (store.op != OP_MEM_STORE || store.dead) continue;
      ++writes;
      assert(store.src1 < fn.num_insts);
      const auto& value = fn.insts[store.src1];
      if (stored) assert(value.op == OP_CONST && value.imm == stored && value.width == 64);
      else assert(value.op == OP_PHI);
    }
    assert(writes == 1);
  };
  // A changed header input must wake the distant CBZ. Its newly live arm
  // changes the return but agrees on 7 at the store.
  const uint32_t distant[] = {
      enc_movz(true, 1, 0), enc_b(1), enc_cbz(true, 1, 4),
      enc_movz(true, 0, 5), enc_movz(true, 9, 7), enc_b(3),
      enc_movz(true, 0, 9), enc_movz(true, 9, 7), enc_str_uoff_x(9, 3, 0),
      enc_movz(true, 1, 1), enc_sub_imm(true, false, 2, 2, 1), enc_cbnz(true, 2, -10), enc_ret()};
  check(distant, true, 7);
  // Only X9 has an incompatible arm. X0 is always 42 since W8 is zero.
  uint32_t mixed[] = {
      enc_movz(true, 8, 1, 2), enc_movz(true, 0, 9), enc_movz(true, 9, 20),
      enc_cbnz(false, 8, 3), enc_movz(true, 0, 42), enc_movz(true, 9, 21),
      enc_str_uoff_x(9, 3, 0), enc_sub_imm(true, false, 2, 2, 1), enc_cbnz(true, 2, -5), enc_ret()};
  check(mixed, false, 21);
  mixed[5] = enc_movz(false, 9, 21);
  check(mixed, false, 0);

  // A branch on the rejected X9 must now keep both outcomes. The separate
  // store remains constant, so abandoning the whole solve fails this test.
  const uint32_t dependent[] = {
      enc_movz(true, 8, 1, 2), enc_movz(true, 9, 20), enc_movz(true, 10, 8),
      enc_cbnz(false, 8, 3), enc_movz(false, 9, 21), enc_movz(true, 10, 7),
      enc_str_uoff_x(10, 3, 0), enc_cbz(true, 9, 3), enc_movz(true, 0, 5),
      enc_b(2), enc_movz(true, 0, 9), enc_sub_imm(true, false, 2, 2, 1),
      enc_cbnz(true, 2, -9), enc_ret()};
  check(dependent, true, 7);
  ++g_checks;
}

// REG-SCCP-LOOP. Discard every provisional fact on incomplete work. Exercise
// the real matcher with all prefix budgets up to its first successful solve.
static void test_loop_sccp_limits() {
  const uint32_t loop[] = {enc_movz(true, 0, 7), enc_cbz(true, 2, 2), enc_movz(true, 0, 7),
                           enc_cbnz(true, 1, -2), enc_ret()};
  hex::Arena arena;
  arena.init_fixed(g_buf1, sizeof(g_buf1));
  SsaFunction fn{};
  assert(build_arm64_ssa(arena, loop, 5, kBase, nullptr, &fn) == HEX_OK);
  const auto id = fn.terms[fn.insn_to_blk[4]].val;
  assert(id < fn.num_insts && fn.insts[id].op == OP_PHI);
  const size_t mark = arena.used();
  auto* facts = arena.alloc<uint32_t>(fn.num_insts);
  assert(facts);
  auto attempt = [&](hex::Arena& scratch, unsigned budget) {
    const size_t used = scratch.used();
    std::memcpy(g_buf2, g_buf1, mark);
    const bool changed = sccp::propagate(scratch, fn, facts, budget);
    assert(scratch.used() == used);
    if (!changed) assert(std::memcmp(g_buf1, g_buf2, mark) == 0);
    return changed;
  };
  hex::Arena tiny;
  uint8_t small[64];
  tiny.init_fixed(small, sizeof(small));
  assert(!attempt(tiny, 1024));
  auto& back = fn.pred_src[fn.pred_off[fn.insn_to_blk[1] + 1] - 1];
  const auto pred = back;
  back = 0;
  assert(!attempt(arena, 1024));
  back = pred;
  auto& arm = fn.phi_args[fn.insts[id].phi_off];
  const auto source = arm.val;
  arm.val = kNoVal;
  assert(!attempt(arena, 1024));
  arm.val = source;
  // REG-SCCP-LOOP: individually in-bounds slices can overlap. A PHI
  // made from a repeated literal slot registers no PHI reader, yet still
  // costs work. The seed earlier in the graph must not bypass the bound.
  const uint32_t param = fn.terms[fn.insn_to_blk[1]].val;
  assert(param < fn.num_insts && fn.insts[param].op == OP_PARAM);
  const auto original = fn.insts[param];
  uint32_t literal = 0;
  while (literal < fn.num_phi_args && fn.insts[fn.phi_args[literal].val].op != OP_CONST) ++literal;
  assert(literal < fn.num_phi_args);
  auto& duplicate = fn.insts[param];
  duplicate.op = OP_PHI;
  duplicate.slot = reg_slot_gp(2);
  duplicate.phi_off = literal;
  duplicate.phi_cnt = 1;
  assert(!attempt(arena, 1024));
  duplicate = original;
  unsigned budget = 0;
  while (budget < 1024 && !attempt(arena, budget)) ++budget;
  assert(budget > fn.num_insts && budget < 1024);
  assert(fn.insts[id].op == OP_CONST && fn.insts[id].imm == 7);
  ++g_checks;
}

// REG-SSA-CURSOR. X3 starts at X0, advances by one storage unit, and
// compares against X0 + ((uint64_t)(int32_t)X1 << 2) in register bits.
// Signedness from the trip count must not turn the base into an integer.
static void test_cursor_arguments() {
  constexpr uint32_t end = 0x8b21c805u;  // add x5,x0,w1,sxtw #2
  constexpr uint32_t cmp = 0xeb05007fu;  // cmp x3,x5
  constexpr uint32_t load = 0xb8404464u; // ldr w4,[x3],#4
  uint32_t code[] = {enc_mov_reg(true, 3, 0), end, load, cmp, enc_b_cond(1, -2),
                     enc_mov_reg(false, 0, 4), enc_ret()};
  auto inspect = [](const auto& words, const IrType& expected, bool incomplete = false, bool pinned = false,
                    bool display = false) {
    hex::Arena arena;
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.preserve_display_returns = display;
    assert(build_and_optimize_arm64_ssa(arena, words, sizeof(words) / sizeof(words[0]),
                                        kBase, display ? &opts : nullptr, &fn) == HEX_OK);
    if (display) assert(fn.ret_abi_ambiguous);
    assert(fn.loops.num_back_edges);
    if (incomplete) fn.loops.complete = 0;
    TypeEnv env{};
    if (pinned) assert(env.add_dwarf_hint("a1", 2u, IrType::int_n(64)));
    IrTypeMap types{};
    const size_t used = arena.used();
    std::memcpy(g_buf2, g_buf1, used);
    assert(propagate_ssa_types(fn, env, arena, arena, &types) == HEX_OK);
    assert(!std::memcmp(g_buf2, g_buf1, used)); // no change to memory, flags or arithmetic
    unsigned found = 0;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead || v.op != OP_PARAM || v.reg_class != REG_CLASS_GP) continue;
      if (v.imm == 1) assert(types.type_of(i).kind != TypeKind::PTR);
      if (v.imm != 0) continue;
      ++found;
      if (expected.is_unknown()) assert(types.type_of(i).kind != TypeKind::PTR);
      else {
        assert(types.type_of(i).equals(expected));
        assert(types.source_of(i) == (pinned ? TypeSource::DWARF : TypeSource::INFERRED));
        assert(env.resolve("a1").equals(expected));
      }
    }
    assert(found == 1);
    ++g_checks;
  };
  const auto u32 = IrType::ptr(1u, "uint32_t", 8u);
  inspect(code, u32);
  inspect(code, IrType::unknown(), true);
  inspect(code, IrType::int_n(64), false, true);
  code[0] = enc_add_imm(true, false, 3, 0, 4);
  inspect(code, u32);
  code[0] = enc_add_imm(true, false, 3, 0, 2);
  inspect(code, IrType::unknown());
  code[0] = enc_mov_reg(false, 3, 0);
  inspect(code, IrType::unknown());
  code[0] = enc_mov_reg(true, 3, 0);
  code[2] = 0xb8408464u; // ldr w4,[x3],#8: padded records
  inspect(code, IrType::unknown());
  code[2] = load;
  code[5] = 0xb2400000u; // orr x0,x0,#1: integer/tag use
  inspect(code, IrType::unknown());
  const uint32_t no_memory[] = {enc_mov_reg(true, 3, 0), end, enc_add_imm(true, false, 3, 3, 4),
                                cmp, enc_b_cond(1, -2), enc_mov_reg(true, 0, 3), enc_ret()};
  inspect(no_memory, IrType::unknown());
  const uint32_t fp[] = {enc_mov_reg(true, 3, 0), end, 0xbc404460u, cmp, enc_b_cond(1, -2), enc_ret()};
  inspect(fp, IrType::ptr(1u, "float", 5u));
  // X19 survives a call in a saved register. Passing the cursor in
  // X0 instead would expose it to an opaque callee.
  uint32_t saved[] = {
      enc_mov_reg(true, 19, 0), 0x8b21cc18u, // add x24,x0,w1,sxtw #3
      enc_ldr_uoff_x(0, 19, 0), enc_nop(), enc_bl(64),
      enc_add_imm(true, false, 19, 19, 8), 0xeb18027fu, enc_b_cond(1, -5),
      enc_movz(false, 0, 1), enc_ret()};
  inspect(saved, IrType::ptr(1u, "uint64_t", 8u));
  saved[3] = enc_mov_reg(true, 0, 19);
  inspect(saved, IrType::unknown());
  // A different endpoint or narrow comparison is not evidence about a
  // byte walk of the same argument.
  code[5] = enc_mov_reg(false, 0, 4);
  code[3] = 0xeb0500dfu; // cmp x6,x5
  inspect(code, IrType::unknown());
  code[3] = 0x6b05007fu; // cmp w3,w5
  inspect(code, IrType::unknown());

  // REG-SSA-MIXED-CURSOR. Scalar and whole-Q passes share an argument.
  // Neither the Q lane type nor array bounds follow from the scalar load.
  uint32_t mixed[] = {
      enc_mov_reg(true, 4, 0), end, 0xbc404480u, 0xbd0000e0u, 0xeb05009fu, enc_b_cond(1, -3),
      enc_mov_reg(true, 3, 0), 0x8b21d006u, 0x3cc10461u, enc_str_uoff_q(1, 7, 0),
      0xeb06007fu, enc_b_cond(1, -3), 0xbc61d800u, 0xbd0000e0u, // copy tail [x0,w1,sxtw #2]
      enc_movz(false, 0, 0), enc_ret()};
  inspect(mixed, IrType::ptr());
  mixed[14] = 0xb2400000u; // orr x0,x0,#1
  inspect(mixed, IrType::unknown());
  mixed[14] = enc_movz(false, 0, 0);
  mixed[8] = 0x3cc08461u; // Q access, but only an 8-byte step
  inspect(mixed, IrType::unknown());

  // Display keeps both return banks. The possible GP result joins the
  // incoming base and a scaled tail address. An integer use still vetoes.
  uint32_t joined[21]{};
  mixed[8] = 0x3cc10461u;
  std::memcpy(joined, mixed, 12 * sizeof(uint32_t));
  joined[12] = enc_cbz(true, 2, 7);
  joined[13] = enc_cbz(true, 3, 5);
  joined[14] = 0x8b21c800u; // add x0,x0,w1,sxtw #2
  joined[15] = 0xb9400406u; // ldr w6,[x0,#4]
  joined[16] = 0xb90000e6u; // str w6,[x7]
  joined[17] = enc_b(2);
  joined[18] = enc_nop();
  joined[19] = 0x1e202800u; // fadd s0,s0,s0
  joined[20] = enc_ret();
  inspect(joined, IrType::ptr(), false, false, true);
  joined[18] = enc_str_uoff_x(0, 7, 0);
  inspect(joined, IrType::unknown(), false, false, true);
  joined[18] = enc_mov_reg(true, 0, 6);
  inspect(joined, IrType::unknown(), false, false, true);
  joined[18] = enc_nop();
  joined[15] = 0xb94000e6u; // Load from X7. No memory access on the joined tail.
  inspect(joined, IrType::unknown(), false, false, true);
}

// REG-SSA-LIBRARY-INPUT. Only the verified ABI plus full-width reaching
// register copies establish that the caller's X2 supplies a string.
static void test_forwarded_string_inputs() {
  using namespace hex::abi;
  struct Lookup {
    const char* name;
    bool verified;
    TypeDesc args[8];
    const char* at(uint64_t target) const { return target == kBase + 0x400u ? "malloc" : name; }
  };
  Lookup lookup{"strstr", true, {}};
  SsaCallProtoLookup protos{};
  protos.user = &lookup;
  protos.resolve = [](void* u, uint64_t target, uint32_t, CallPrototype* out) {
    auto& l = *static_cast<Lookup*>(u);
    return hex::decompiler::passes::resolve_known_library_call_proto(l.at(target), out, l.args, 8u, l.verified);
  };
  uint32_t words[] = {0xa9bf7bfdu, enc_mov_reg(true, 19, 2), enc_mov_reg(true, 1, 19),
                      enc_bl(64), 0xa8c17bfdu, enc_ret()};
  auto check = [&](const auto& program, bool expected, IrV2OutputIntent intent = IrV2OutputIntent::Display) {
    IrV2Inputs in{};
    in.output_intent = intent;
    in.words = program;
    in.word_count = sizeof(program) / 4u;
    in.base_addr = kBase;
    in.abi_variant = Arm64AbiVariant::AAPCS64;
    in.protos = &protos;
    in.callee_name_user = &lookup;
    in.callee_name = [](void* user, uint64_t target, uint32_t* len) {
      const auto* name = static_cast<Lookup*>(user)->at(target);
      *len = static_cast<uint32_t>(std::strlen(name));
      return name;
    };
    hex::Arena out, scratch;
    out.init_fixed(g_buf1, sizeof(g_buf1));
    scratch.init_fixed(g_buf2, sizeof(g_buf2));
    IrV2Result result{};
    assert(decompile_arm64_ir_v2(out, scratch, in, &result) == HEX_OK);
    assert(result.text && result.text_len < sizeof(g_buf1));
    const std::string_view text(result.text, result.text_len);
    assert((text.find("const char* a3") != text.npos) == expected);
    ++g_checks;
  };
  auto inspect = [&](bool expected) { check(words, expected); };
  inspect(true);
  lookup.verified = false;
  inspect(false);
  lookup.verified = true;
  words[1] = enc_mov_reg(false, 19, 2); // W19 loses high address bits
  inspect(false);
  words[1] = enc_mov_reg(true, 19, 2);
  words[2] = enc_mov_reg(true, 0, 19);
  lookup.name = "strlen";
  inspect(true);
  words[2] = enc_mov_reg(false, 0, 19);
  inspect(false);
  words[1] = enc_add_imm(true, false, 19, 2, 1);
  words[2] = enc_mov_reg(true, 0, 19);
  inspect(false); // the library receives X2 + 1, not X2
  words[1] = enc_mov_reg(true, 19, 2);
  lookup.name = "strcmp";
  inspect(true);
  lookup.name = "memcmp";
  inspect(false); // const void* and a second use as the byte count

  // REG-SSA-LIBRARY-SPILL. A single private entry save reaches X1
  // on every iteration even though the call clobbers X2.
  lookup.name = "strstr";
  uint32_t frame[] = {
      0xa9be7bfdu, 0x910003fdu, enc_str_uoff_x(2, 31, 3), enc_nop(),
      enc_ldr_uoff_x(1, 31, 3), enc_nop(), enc_bl(64), enc_nop(),
      enc_cbz(true, 0, -4), 0xa8c27bfdu, enc_ret()};
  check(frame, true);
  lookup.verified = false;
  check(frame, false);
  lookup.verified = true;
  frame[7] = 0xb9001fffu; // str wzr,[sp,#28] clobbers the high half on the backedge
  check(frame, false);
  frame[7] = enc_str_uoff_x(0, 31, 3);
  check(frame, false);
  frame[7] = enc_nop();
  frame[3] = enc_add_imm(true, false, 0, 31, 24); // expose the slot
  check(frame, false);
  frame[3] = enc_mov_reg(true, 0, 29); // alias via FP
  check(frame, false);
  frame[3] = enc_str_uoff_x(2, 31, 2); // second use as data
  check(frame, false);
  frame[3] = enc_nop();
  frame[5] = enc_mov_reg(false, 1, 1); // register truncation after the reload
  check(frame, false);
  frame[5] = enc_nop();
  frame[4] = 0xb9401be1u; // ldr w1,[sp,#24]
  check(frame, false);
  frame[4] = enc_ldr_uoff_x(0, 31, 3);
  lookup.name = "strlen";
  check(frame, true);
  frame[3] = enc_ldr_uoff_x(3, 31, 3); // even a second reload must be accounted for
  check(frame, false);
  frame[3] = enc_str_uoff_x(0, 3, 0); // unresolved store base
  check(frame, false);
  frame[3] = enc_nop();
  frame[6] = enc_bl(-2); // known-looking name on a local target
  check(frame, false);
  frame[6] = enc_bl(64);
  frame[2] = enc_cbz(true, 0, 2); // bypass the only store
  frame[3] = enc_str_uoff_x(2, 31, 3);
  check(frame, false);

  // A non-frame store needs its own independent proof. The allocated
  // result is saved apart from the string, written through and returned.
  uint32_t allocation[] = {
      0xa9be7bfdu, 0x910003fdu, enc_str_uoff_x(2, 31, 2), enc_ldr_uoff_x(0, 31, 2),
      enc_bl(64), enc_bl(256 - 5), enc_str_uoff_x(0, 31, 3), enc_ldr_uoff_x(1, 31, 3),
      enc_str_uoff_x(31, 1, 0), enc_ldr_uoff_x(0, 31, 3), 0xa8c27bfdu, enc_ret()};
  check(allocation, true);
  check(allocation, true, IrV2OutputIntent::Recompile);
  allocation[7] = enc_movz(true, 1, 123);
  check(allocation, false);

  // REG-SSA-LIBRARY-SPILL-ALIAS. X3 can equal entry SP - 40, so the
  // store through its reload can replace the X2 spill with X4. strlen
  // then sees X4 even if the caller supplied the integer 123 in X2.
  const uint32_t incoming[] = {
      0xa9bc7bfdu, 0x910003fdu, enc_str_uoff_x(2, 31, 3), enc_str_uoff_x(3, 31, 4),
      enc_ldr_uoff_x(1, 31, 4), enc_str_uoff_x(4, 1, 0), enc_ldr_uoff_x(0, 31, 3),
      enc_bl(64), enc_bl(256 - 8), enc_str_uoff_x(0, 31, 5), enc_ldr_uoff_x(0, 31, 5),
      0xa8c47bfdu, enc_ret()};
  check(incoming, false);
  check(incoming, false, IrV2OutputIntent::Recompile);

  // An output written after the last use cannot change that use. Add
  // one backedge and the same store can feed the next iteration.
  uint32_t output[] = {
      0xa9bc7bfdu, 0x910003fdu, enc_str_uoff_x(2, 31, 3), enc_str_uoff_x(3, 31, 4),
      enc_ldr_uoff_x(0, 31, 3), enc_bl(64), enc_bl(256 - 6), enc_str_uoff_x(0, 31, 5),
      enc_cbz(true, 0, 4), enc_ldr_uoff_x(1, 31, 4), enc_str_uoff_x(0, 1, 0),
      enc_nop(), enc_ldr_uoff_x(0, 31, 5), 0xa8c47bfdu, enc_ret()};
  check(output, true);
  output[11] = enc_b(-7);
  check(output, false);
  output[8] = enc_nop();
  check(output, false); // the unconditional self-loop makes the exit unreachable
  // REG-SSA-LIBRARY-SPILL-ALIAS. Keep the exit reachable so the CFG
  // cannot reject this case before checking the same-block backedge.
  output[11] = enc_cbz(true, 0, -7);
  check(output, false);
  check(output, false, IrV2OutputIntent::Recompile);
  output[11] = enc_nop(); // the same later write cannot reach an earlier reload
  check(output, true);
  output[11] = enc_b(-7);
  output[8] = enc_cbz(true, 0, 4);
  output[9] = enc_ldr_uoff_x(1, 31, 5); // write through the allocation instead
  check(output, true);
}

// REG-ADDRESS-FLOW. Exercise the actual AAPCS64 lowering in both output modes.
static void test_address_flow() {
  using namespace hex::abi;
  struct Lookup {
    bool verified = true;
    TypeDesc args[3]{};
    const char* other = "strcmp";
    const char* at(uint64_t target) const { return target == kBase + 0x200u ? other : "strlen"; }
  } lookup;
  SsaCallProtoLookup protos{};
  protos.user = &lookup;
  protos.resolve = [](void* u, uint64_t target, uint32_t, CallPrototype* proto) {
    auto& l = *static_cast<Lookup*>(u);
    return hex::decompiler::passes::resolve_known_library_call_proto(l.at(target), proto, l.args, 3u, l.verified);
  };
  auto check = [&](const auto& words, bool pointer, bool both = false, const char* signature = nullptr) {
    for (auto mode : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      hex::Arena out, scratch;
      out.init_fixed(g_buf1, sizeof(g_buf1));
      scratch.init_fixed(g_buf2, sizeof(g_buf2));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(words) / 4u;
      in.base_addr = kBase;
      in.name = "probe";
      in.name_len = 5u;
      in.output_intent = mode;
      in.abi_variant = Arm64AbiVariant::AAPCS64;
      in.protos = &protos;
      in.callee_name_user = &lookup;
      in.callee_name = [](void* user, uint64_t target, uint32_t* len) {
        const char* name = static_cast<Lookup*>(user)->at(target);
        *len = static_cast<uint32_t>(std::strlen(name));
        return name;
      };
      IrV2Result result{};
      assert(decompile_arm64_ir_v2(out, scratch, in, &result) == HEX_OK && result.validate.ok && result.text);
      const std::string_view text(result.text, result.text_len);
      if (pointer) assert(text.find("probe(void* a1") != text.npos);
      else assert(text.find("probe(uint64_t a1") != text.npos || text.find("probe(int64_t a1") != text.npos);
      if (both) assert(text.find("probe(void* a1, void* a2)") != text.npos);
      if (signature) assert(text.find(signature) != text.npos);
      ++g_checks;
    }
  };

  // Two latches can each reach the other's first store. Both increment
  // the zero-seeded counter, but substituting a second base is ambiguous.
  uint32_t loop[] = {
      enc_movz(true, 3, 0), enc_cbz(false, 1, 4), 0x38236802u, // strb w2,[x0,x3]
      enc_add_imm(true, false, 3, 3, 1), enc_b(3), 0x38236802u,
      enc_add_imm(true, false, 3, 3, 1), enc_cbz(false, 2, -6), enc_movz(false, 0, 0), enc_ret()};
  check(loop, true);
  loop[0] = enc_mov_reg(true, 3, 4);
  check(loop, false);
  loop[0] = enc_movz(true, 3, 0);
  loop[3] = loop[6] = enc_mov_reg(true, 3, 4);
  check(loop, false);

  // Both arrays are independently accessed. Their separation is used
  // only by CMP. Leaking the difference or masking a base is a conflict.
  uint32_t overlap[] = {
      enc_add_imm(true, false, 3, 0, 1), 0xcb030024u, // sub x4,x1,x3
      enc_sub_imm(true, true, 31, 4, 14), enc_b_cond(9, 6), enc_movz(true, 3, 0),
      0x38636805u, 0x38236825u, // ldrb w5,[x0,x3]; strb w5,[x1,x3]
      enc_add_imm(true, false, 3, 3, 1), enc_cbz(false, 2, -3), enc_movz(false, 0, 0), enc_ret()};
  check(overlap, true);
  overlap[9] = enc_mov_reg(true, 0, 4);
  check(overlap, false);
  overlap[9] = 0x92400800u; // and x0,x0,#7
  check(overlap, false);
  overlap[9] = enc_movz(false, 0, 0);
  overlap[6] = 0x38236845u; // x1 has no independent address witness
  check(overlap, false);

  // Only a declared pointer argument constrains the base of a slice.
  uint32_t call[] = {
      0xa9bf7bfdu, 0x8b21c000u, enc_nop(), enc_bl(64), 0xa8c17bfdu, enc_ret()}; // add x0,x0,w1,sxtw
  check(call, true);
  lookup.verified = false;
  check(call, false);
  lookup.verified = true;
  call[2] = enc_mov_reg(false, 0, 0);
  check(call, false);
  call[2] = enc_nop();
  call[1] = enc_add_reg(true, false, 0, 0, 1); // either X register might be the base
  check(call, false);

  // A private entry spill reaches the word array through a signed
  // element index. Check overlapping writes, aliases and scalar reloads.
  uint32_t spill[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(0, 31, 1), 0xb90007e1u,
      enc_movz(false, 2, 1), 0xb9001fe2u, enc_nop(), enc_b(9),
      0xb9801fe2u, 0xd37ef442u, enc_ldr_uoff_x(3, 31, 1), enc_add_reg(true, false, 2, 3, 2),
      0xb9400040u, 0xb9401fe2u, enc_add_imm(false, false, 2, 2, 1), 0xb9001fe2u,
      0xb9401fe2u, 0xb94007e3u, 0x6b03005fu, enc_b_cond(11, -11), enc_nop(), enc_nop(),
      enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  check(spill, true);
  spill[5] = 0xb9000fffu; // str wzr,[sp,#12]
  check(spill, false);
  spill[5] = enc_str_uoff_x(1, 4, 0); // unknown alias
  check(spill, false);
  spill[5] = enc_nop();
  spill[19] = enc_ldr_uoff_x(1, 31, 1);
  spill[20] = 0xca010000u; // eor x0,x0,x1
  check(spill, false);
  spill[19] = spill[20] = enc_nop();
  spill[7] = enc_ldr_uoff_x(2, 31, 2); // unknown wide addend
  check(spill, false);

  // REG-ADDRESS-COUNTERS. An inner loop advances X4, while the outer
  // loop increments X7 from its own previous value. Each demand must
  // reach a seed even when the same block carries both registers.
  uint32_t nested[] = {
      enc_movz(true, 7, 1), enc_mov_reg(true, 4, 7), enc_cbz(false, 1, 4),
      0x38246802u, enc_add_imm(true, false, 4, 4, 1), enc_b(3), // strb w2,[x0,x4]
      0x38246802u, enc_add_imm(true, false, 4, 4, 1), enc_cbz(false, 2, -6),
      enc_add_imm(true, false, 7, 7, 1), enc_cbz(false, 3, -9), enc_movz(false, 0, 0), enc_ret()};
  check(nested, true);
  nested[9] = enc_mov_reg(true, 7, 3);
  check(nested, false);
  nested[9] = enc_add_imm(true, false, 7, 7, 1);
  nested[4] = enc_mov_reg(true, 4, 3);
  check(nested, false);

  // REG-ADDRESS-COUNTERS. A proven index at the load does not prove
  // the offset at the comparison. Changing just the latter to X5
  // introduces another possible base, despite the identical scale.
  uint32_t indexed_end[] = {
      0x8b21cc01u, enc_movz(true, 2, 0), 0xf8627803u, // limit = x0 + SXTW(w1)*8, ldr x3,[x0,x2,lsl #3]
      enc_add_imm(true, false, 2, 2, 1), 0x8b020c04u, // add x4,x0,x2,lsl #3
      0xeb04003fu, enc_b_cond(1, -4), enc_mov_reg(true, 0, 3), enc_ret()};
  check(indexed_end, true);
  indexed_end[4] = 0x8b050c04u; // add x4,x0,x5,lsl #3
  check(indexed_end, false);

  // REG-ADDRESS-ENDPOINT. The right addend of a commuted endpoint is
  // still an address. An arbitrary wide left addend is not a word index.
  uint32_t endpoint[] = {
      0xa9bf7bfdu, enc_mov_reg(true, 19, 0), enc_bl(64),
      enc_sub_imm(false, false, 1, 0, 1), enc_add_imm(true, false, 3, 19, 1),
      enc_add_reg(true, false, 4, 1, 3), 0xeb04027fu, enc_b_cond(0, 2),
      enc_movz(false, 0, 1), 0xa8c17bfdu, enc_ret()};
  check(endpoint, true);
  endpoint[3] = enc_mov_reg(true, 1, 0);
  check(endpoint, false);
  endpoint[3] = enc_sub_imm(false, false, 1, 0, 1);
  endpoint[8] = enc_mov_reg(true, 0, 4);
  check(endpoint, false);

  // REG-ADDRESS-FLAGS. A signed bound on the original input is a
  // scalar conflict even when the call receives a verified slice.
  uint32_t flags[] = {
      0xa9be7bfdu, 0xa90153f3u, 0x910003fdu, 0xaa0003f3u, 0xaa0103f4u,
      0x8b21c260u, enc_bl(64), enc_sub_imm(true, true, 31, 19, 4095),
      0x9a9fd7e9u, enc_add_reg(true, false, 0, 0, 9), // cset x9,gt
      0xa94153f3u, 0xa8c27bfdu, enc_ret()};
  check(flags, false);
  flags[7] = 0xeb14027fu; // cmp x19,x20 with unproven peer
  check(flags, false);
  flags[7] = enc_sub_imm(true, true, 31, 19, 0);
  flags[8] = 0x9a9f17e9u; // cset x9,eq
  check(flags, true);

  // REG-ADDRESS-ATOMIC. LDAR W9 competes with the full-width reload
  // through an SP-derived alias. A disjoint atomic read is immaterial.
  uint32_t atomic[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(0, 31, 1),
      enc_cbz(true, 1, 2), enc_str_uoff_x(2, 31, 2), enc_ldr_uoff_x(9, 31, 1),
      enc_ldr_uoff_x(10, 9, 0), enc_add_imm(true, false, 9, 31, 8),
      0x88dffd29u, enc_add_reg(true, false, 0, 10, 9), enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  check(atomic, false);
  atomic[6] = enc_add_imm(true, false, 9, 31, 16);
  check(atomic, true);
  atomic[6] = enc_nop();
  atomic[7] = 0xb9400be9u; // ldr w9,[sp,#8]
  check(atomic, false);

  // REG-ADDRESS-ESCAPE. A frame address can itself be saved. The
  // reloaded address no longer has a direct SSA edge back to SP.
  uint32_t indirect[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(0, 31, 1),
      enc_cbz(true, 1, 2), enc_str_uoff_x(2, 31, 2), enc_ldr_uoff_x(9, 31, 1),
      enc_ldr_uoff_x(10, 9, 0), enc_add_imm(true, false, 9, 31, 8),
      enc_str_uoff_x(9, 31, 3), enc_ldr_uoff_x(9, 31, 3), 0x88dffd29u, // ldar w9,[x9]
      enc_add_reg(true, false, 0, 10, 9), enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  check(indirect, false);
  indirect[6] = enc_add_imm(true, false, 9, 31, 16);
  check(indirect, true);
  indirect[6] = enc_add_imm(true, false, 9, 31, 12); // high half
  indirect[9] = 0xb9400129u; // ldr w9,[x9]
  check(indirect, false);

  // REG-ADDRESS-RELOADED. A stored base can be outside the save
  // while the final read intersects [SP+8,SP+16), even by two bytes.
  indirect[6] = enc_add_imm(true, false, 9, 31, 0);
  indirect[9] = 0xb9400929u; // ldr w9,[x9,#8]
  check(indirect, false);
  indirect[9] = 0xb8406129u; // ldur w9,[x9,#6]
  check(indirect, false);
  indirect[9] = 0xb9400529u; // ldr w9,[x9,#4] ends exactly at the save
  check(indirect, true);
  indirect[9] = 0xb9401129u; // ldr w9,[x9,#16] starts exactly after it
  check(indirect, true);
  indirect[9] = 0xb8616929u; // ldr w9,[x9,x1] has no fixed offset
  check(indirect, false);
  indirect[6] = enc_add_imm(true, false, 9, 31, 16);
  indirect[9] = 0xb85f8129u; // ldur w9,[x9,#-8]
  check(indirect, false);
  indirect[7] = enc_str_uoff_x(9, 2, 0); // base escapes through X2
  indirect[8] = enc_ldr_uoff_x(9, 2, 0);
  check(indirect, false);

  // A known read-only call can still read the save one byte at a time.
  uint32_t call_slot[] = {
      0xa9bd7bfdu, 0x910003fdu, enc_str_uoff_x(0, 31, 3), enc_ldr_uoff_x(0, 31, 3),
      enc_bl(64 - 4), enc_add_imm(true, false, 0, 31, 24), enc_bl(64 - 6), 0xa8c37bfdu, enc_ret()};
  check(call_slot, false);

  // REG-ADDRESS-UPPER-BUFFER. GCC -O0 is_pal saves s at SP+24 and
  // passes a local array beginning at SP+32 to strcmp(s, b).
  call_slot[5] = enc_add_imm(true, false, 0, 31, 16);
  check(call_slot, false);
  call_slot[5] = enc_add_imm(true, false, 0, 31, 31);
  check(call_slot, false);
  call_slot[5] = enc_add_imm(true, false, 0, 31, 32);
  check(call_slot, true);
  call_slot[5] = 0x8b2063e0u; // add x0,sp,x0 with unknown strlen result
  check(call_slot, false);

  // Clearing the first save is insufficient if X1 was saved higher.
  uint32_t two_saves[] = {
      0xa9bd7bfdu, 0x910003fdu, enc_str_uoff_x(0, 31, 2), enc_str_uoff_x(1, 31, 4),
      enc_ldr_uoff_x(0, 31, 2), enc_bl(64 - 5), enc_ldr_uoff_x(0, 31, 4), enc_bl(64 - 7),
      enc_add_imm(true, false, 0, 31, 24), enc_bl(64 - 9), 0xa8c37bfdu, enc_ret()};
  check(two_saves, false, false, "probe(uint64_t a1, uint64_t a2");
  two_saves[8] = enc_add_imm(true, false, 0, 31, 40);
  check(two_saves, true, false, "probe(void* a1, void* a2");

  uint32_t buffer[] = {
      0xa9bd7bfdu, 0x910003fdu, enc_str_uoff_x(0, 31, 3), enc_ldr_uoff_x(0, 31, 3),
      enc_bl(64 - 4), enc_add_imm(true, false, 1, 31, 32), enc_ldr_uoff_x(0, 31, 3),
      enc_bl(128 - 7), 0xa8c37bfdu, enc_ret()};
  check(buffer, true);
  buffer[5] = enc_add_imm(true, false, 1, 31, 24);
  check(buffer, false);
  buffer[5] = enc_add_imm(true, false, 0, 31, 32);
  buffer[6] = enc_ldr_uoff_x(1, 31, 3);
  lookup.other = "strcpy";
  check(buffer, false);

  // REG-ADDRESS-STACK-ARG. A callee can receive SP via [SP] even
  // when its GP argument is an integer. A verified strlen cannot.
  uint32_t stack_arg[] = {
      enc_sub_imm(true, false, 31, 31, 48), enc_str_uoff_x(30, 31, 5), enc_str_uoff_x(0, 31, 1),
      enc_str_uoff_x(2, 31, 2), enc_cbz(true, 1, 2), enc_str_uoff_x(2, 31, 3),
      enc_ldr_uoff_x(9, 31, 1), enc_ldr_uoff_x(10, 9, 0), enc_str_uoff_x(10, 31, 4),
      enc_add_imm(true, false, 9, 31, 0), enc_str_uoff_x(9, 31, 0),
      enc_ldr_uoff_x(0, 31, 2), enc_bl(64 - 12), enc_ldr_uoff_x(9, 31, 4),
      enc_add_reg(true, false, 0, 0, 9), enc_ldr_uoff_x(30, 31, 5),
      enc_add_imm(true, false, 31, 31, 48), enc_ret()};
  check(stack_arg, true);
  lookup.other = "malloc";
  stack_arg[11] = enc_movz(true, 0, 1);
  stack_arg[12] = enc_bl(128 - 12);
  check(stack_arg, false);
  stack_arg[10] = enc_nop();
  check(stack_arg, true);

  uint32_t moved[] = {
      enc_sub_imm(true, false, 31, 31, 48), enc_str_uoff_x(0, 31, 1),
      enc_cbz(true, 1, 2), enc_str_uoff_x(2, 31, 2), enc_ldr_uoff_x(9, 31, 1),
      enc_ldr_uoff_x(10, 9, 0), enc_add_imm(true, false, 9, 31, 0),
      enc_str_uoff_x(9, 31, 3), enc_ldr_uoff_x(9, 31, 3),
      enc_add_imm(true, false, 9, 9, 8), 0x88dffd29u, // ldar w9,[x9]
      enc_add_reg(true, false, 0, 10, 9), enc_add_imm(true, false, 31, 31, 48), enc_ret()};
  check(moved, false);
  moved[9] = enc_add_imm(true, false, 9, 9, 16);
  check(moved, true);
  moved[8] = 0xb9001be2u; // str w2,[sp,#24] partially replaces the stored address
  moved[9] = enc_ldr_uoff_x(9, 31, 3);
  moved[10] = 0xb9401129u; // ldr w9,[x9,#16] no longer proves disjointness
  check(moved, false);

  // REG-ADDRESS-TRANSFER. FMOV and DUP carry address bits even when
  // the value is reloaded through a different register bank or lane.
  moved[6] = enc_add_imm(true, false, 9, 31, 8);
  moved[7] = 0x9e670120u; // fmov d0,x9
  moved[8] = 0xfd000fe0u; // str d0,[sp,#24]
  moved[9] = enc_ldr_uoff_x(9, 31, 3);
  moved[10] = 0xb9400129u; // ldr w9,[x9]
  check(moved, false);
  moved[7] = 0x4e080d20u; // dup v0.2d,x9
  moved[8] = 0x3d8007e0u; // str q0,[sp,#16]
  check(moved, false);
  moved[7] = 0x9e670120u;
  moved[8] = 0x9e660009u; // fmov x9,d0
  moved[9] = enc_nop();
  check(moved, false);

  // REG-ADDRESS-EQUALITY. EQ and NE between two verified arguments
  // preserve both types. An unconstrained third input is insufficient.
  uint32_t distinct[] = {
      0xa9bd7bfdu, 0xa90153f3u, 0xa9025bf5u, 0x910003fdu,
      enc_mov_reg(true, 19, 0), enc_mov_reg(true, 20, 1), enc_bl(64 - 6),
      enc_mov_reg(true, 21, 0), enc_mov_reg(true, 0, 20), enc_bl(64 - 9),
      enc_add_reg(true, false, 0, 0, 21), 0xeb14027fu, 0x9a9f17e9u, // cmp x19,x20; cset x9,eq
      enc_add_reg(true, false, 0, 0, 9), 0xa9425bf5u, 0xa94153f3u, 0xa8c37bfdu, enc_ret()};
  check(distinct, true, true);
  distinct[12] = 0x9a9f07e9u; // cset x9,ne
  check(distinct, true, true);
  distinct[12] = 0x9a9fd7e9u; // cset x9,gt
  check(distinct, false);
  distinct[12] = 0x9a9f17e9u;
  distinct[3] = enc_mov_reg(true, 22, 2);
  distinct[11] = 0xeb16027fu; // cmp x19,x22
  check(distinct, false);

  // REG-ADDRESS-PEER. Both inputs reach strlen, but a subsequent
  // mask or signed bound on X20 invalidates the peer of X19.
  uint32_t peer[] = {
      0xa9bd7bfdu, 0xa90153f3u, 0xa9025bf5u, 0x910003fdu,
      enc_mov_reg(true, 19, 0), enc_mov_reg(true, 20, 1), enc_bl(64 - 6),
      enc_mov_reg(true, 21, 0), enc_mov_reg(true, 0, 20), enc_bl(64 - 9),
      enc_add_reg(true, false, 0, 0, 21), 0xeb14027fu, 0x9a9f17e9u,
      enc_add_reg(true, false, 0, 0, 9), enc_nop(), 0x92400a89u, // and x9,x20,#7
      enc_add_reg(true, false, 0, 0, 9), 0xa9425bf5u, 0xa94153f3u, 0xa8c37bfdu, enc_ret()};
  check(peer, false, false, "probe(uint64_t a1, uint64_t a2)");
  peer[14] = enc_sub_imm(true, true, 31, 20, 4095);
  peer[15] = 0x9a9fd7e9u; // cset x9,gt
  check(peer, false, false, "probe(int64_t a1, int64_t a2)");

  // REG-ADDRESS-OVERLAP-PEER. The comparison of X19 - (X20 + 1)
  // against 16 is harmless only while both strlen witnesses survive.
  uint32_t gap[] = {
      0xa9bd7bfdu, 0xa90153f3u, 0xa9025bf5u, 0x910003fdu,
      enc_mov_reg(true, 19, 0), enc_mov_reg(true, 20, 1), enc_bl(64 - 6),
      enc_mov_reg(true, 21, 0), enc_mov_reg(true, 0, 20), enc_bl(64 - 9),
      enc_add_reg(true, false, 0, 0, 21), enc_add_imm(true, false, 12, 20, 1),
      0xcb0c026cu, enc_sub_imm(true, true, 31, 12, 16), 0x9a9f97ecu, // sub x12,x19,x12; cmp; cset x12,hi
      enc_add_reg(true, false, 0, 0, 12), enc_nop(), enc_movz(true, 9, 0),
      enc_add_reg(true, false, 0, 0, 9), 0xa9425bf5u, 0xa94153f3u, 0xa8c37bfdu, enc_ret()};
  check(gap, true, true);
  gap[17] = 0x92400a89u; // and x9,x20,#7
  check(gap, false, false, "probe(uint64_t a1, uint64_t a2)");
  gap[17] = 0x92400a69u; // and x9,x19,#7
  check(gap, false, false, "probe(uint64_t a1, uint64_t a2)");
  gap[16] = enc_sub_imm(true, true, 31, 20, 4095);
  gap[17] = 0x9a9fd7e9u; // cset x9,gt
  check(gap, false, false, "probe(uint64_t a1, int64_t a2)");

  // Visit X0 == X1 before X1 != X2 on the reverse scan. The latter
  // loses its exemption first, and that veto has to reach X0 as well.
  uint32_t chain[] = {
      0xa9bd7bfdu, 0xa90153f3u, 0xa9025bf5u, 0x910003fdu,
      enc_mov_reg(true, 19, 0), enc_mov_reg(true, 20, 1), enc_mov_reg(true, 21, 2),
      enc_bl(64 - 7), enc_mov_reg(true, 22, 0), enc_mov_reg(true, 0, 20), enc_bl(64 - 10),
      enc_add_reg(true, false, 22, 0, 22), enc_mov_reg(true, 0, 21), enc_bl(64 - 13),
      enc_add_reg(true, false, 0, 0, 22), 0xeb15029fu, 0x9a9f07ecu, // cmp x20,x21; cset x12,ne
      0xeb14027fu, 0x9a9f17e9u, 0x92400aabu, // cmp x19,x20; cset x9,eq; and x11,x21,#7
      enc_add_reg(true, false, 0, 0, 9), enc_add_reg(true, false, 0, 0, 11),
      enc_add_reg(true, false, 0, 0, 12), 0xa9425bf5u, 0xa94153f3u, 0xa8c37bfdu, enc_ret()};
  check(chain, false, false, "probe(uint64_t a1, uint64_t a2, uint64_t a3)");
  chain[19] = enc_movz(true, 11, 7);
  check(chain, true, false, "probe(void* a1, void* a2, void* a3)");

  // REG-ADDRESS-RELEASE. A write after the last dereference cannot
  // read the old payload. A write before the witness kills its proof.
  atomic[6] = enc_add_imm(true, false, 9, 31, 8);
  atomic[7] = 0x889ffd3fu; // stlr wzr,[x9]
  atomic[8] = enc_mov_reg(true, 0, 10);
  check(atomic, true);
  atomic[2] = atomic[6];
  atomic[3] = atomic[7];
  check(atomic, false);
}

// REG-POINTER-FLOW. The GCC -O0 out parameter, the strtol endptr cursor and
// the strcspn-like scan reach memory only through private stack slots.
static void test_pointer_inputs() {
  using namespace hex::abi;
  struct Lookup {
    std::vector<const char*> names;  // callees at kBase + 0x800, + 0x810, ...
    bool verified = true;
    const char* undeclared = "";  // known by symbol name only
    TypeDesc args[3]{};
    const char* at(uint64_t target) const {
      const auto i = (target - kBase - 0x800u) / 16u;
      return i < names.size() ? names[i] : "unknown_call";
    }
  } lookup;
  SsaCallProtoLookup protos{};
  protos.user = &lookup;
  protos.resolve = [](void* u, uint64_t target, uint32_t, CallPrototype* proto) {
    auto& l = *static_cast<Lookup*>(u);
    const char* name = l.at(target);
    return hex::decompiler::passes::resolve_known_library_call_proto(
        name, proto, l.args, 3u, l.verified && std::strcmp(name, l.undeclared) != 0);
  };
  struct Patch { uint32_t at, word; };
  const auto check = [&](const auto& code, const char* signature, std::initializer_list<Patch> patches = {},
                         Arm64AbiVariant abi = Arm64AbiVariant::AAPCS64, bool swift = false,
                         bool recompile = true) {
    uint32_t words[sizeof(code) / 4u];
    std::memcpy(words, code, sizeof(code));
    for (const auto& p : patches) words[p.at] = p.word;
    for (uint32_t k = 0; k < sizeof(code) / 4u; ++k)
      if (words[k] >> 8u == 0x940000u) words[k] = enc_bl(static_cast<int32_t>(0x200u + 4u * (words[k] & 255u) - k));
    for (auto mode : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
      if (mode == IrV2OutputIntent::Recompile && !recompile) continue;  // fails closed on PAC
      hex::Arena out, scratch;
      out.init_fixed(g_buf1, sizeof(g_buf1));
      scratch.init_fixed(g_buf2, sizeof(g_buf2));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = sizeof(code) / 4u;
      in.base_addr = kBase;
      in.name = "probe";
      in.name_len = 5u;
      in.output_intent = mode;
      in.abi_variant = abi;
      in.swift_abi = swift;
      in.protos = &protos;
      in.callee_name_user = &lookup;
      in.callee_name = [](void* user, uint64_t target, uint32_t* len) {
        const char* name = static_cast<Lookup*>(user)->at(target);
        *len = static_cast<uint32_t>(std::strlen(name));
        return name;
      };
      IrV2Result result{};
      assert(decompile_arm64_ir_v2(out, scratch, in, &result) == HEX_OK && result.validate.ok && result.text);
      const std::string_view text(result.text, result.text_len);
      if (text.find(signature) == text.npos)
        std::fprintf(stderr, "expected %s in\n%.*s\n", signature, static_cast<int>(text.size()), text.data());
      assert(text.find(signature) != text.npos);
      ++g_checks;
    }
  };

  // he-022-O0. strtol(cursor, &end, 10) stores the end pointer in the
  // private word [SP+24]. Neither that word nor the cursor overlaps the
  // saved inputs at [SP+8] and [SP].
  static constexpr uint32_t parse[] = {
      0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xf90007e0u, 0xf90003e1u, 0xf00000e0u, 0xf947f400u,
      0xf9400001u, 0xf90017e1u, 0xd2800001u, 0xb90013ffu, 0xf94007e0u, 0xf90013e0u, 0x14000043u,
      0xf94013e0u, 0x91000400u, 0xf90013e0u, 0xf94013e0u, 0x39400000u, 0x7100001fu, 0x54000200u,
      0x94000000u + 0u, 0xf9400001u, 0xf94013e0u, 0x39400000u, 0x92401c00u, 0xd37ff800u,
      0x8b000020u, 0x79400000u, 0x12150000u, 0x7100001fu, 0x540000a1u, 0xf94013e0u, 0x39400000u,
      0x7100b41fu, 0x54fffd61u, 0xf94013e0u, 0x39400000u, 0x7100001fu, 0x540005c0u, 0x910063e0u,
      0x52800142u, 0xaa0003e1u, 0xf94013e0u, 0x94000000u + 1u, 0xb90017e0u, 0xf9400fe0u,
      0xf94013e1u, 0xeb00003fu, 0x540002a0u, 0xf9400fe0u, 0x39400000u, 0x7100b01fu, 0x540000a0u,
      0xf9400fe0u, 0x39400000u, 0x7100001fu, 0x540001a1u, 0xb94013e0u, 0x11000401u, 0xb90013e1u,
      0x90000101u, 0x91006021u, 0x93407c00u, 0xb94017e2u, 0xb8207822u, 0x1400000cu, 0xf9400fe0u,
      0x91000400u, 0xf9000fe0u, 0xf9400fe0u, 0x39400000u, 0x7100001fu, 0x540000a0u, 0xf9400fe0u,
      0x39400000u, 0x7100b01fu, 0x54fffec1u, 0xf9400fe0u, 0xf90013e0u, 0xf94013e0u, 0x39400000u,
      0x7100001fu, 0x54fff7c1u, 0x14000002u, 0xd503201fu, 0xf94003e0u, 0xb94013e1u, 0xb9000001u,
      0x90000100u, 0x91006000u, 0xaa0003e1u, 0xf00000e0u, 0xf947f400u, 0xf94017e3u, 0xf9400002u,
      0xeb020063u, 0xd2800002u, 0x54000040u, 0x94000000u + 2u, 0xaa0103e0u, 0xa9437bfdu,
      0x910103ffu, 0xd65f03c0u};
  lookup.names = {"__ctype_b_loc", "strtol", "__stack_chk_fail"};
  check(parse, "probe(void* a1, void* a2)");
  check(parse, "probe(uint64_t a1, uint64_t a2", {{40u, 0x910073e0u}});  // &end = SP + 28 splits two words
  check(parse, "probe(uint64_t a1, uint64_t a2", {{40u, 0x910003e0u}});  // &end = SP replaces the saved X1
  check(parse, "probe(uint64_t a1, void* a2)", {{10u, 0xb9000fffu}});     // str wzr,[sp,#12] over the saved X0
  check(parse, "probe(uint64_t a1, void* a2)", {{9u, 0xb9400be1u}});      // ldr w1,[sp,#8] reads half of it
  check(parse, "probe(uint64_t a1, uint64_t a2", {}, Arm64AbiVariant::DARWIN_ARM64);
  check(parse, "probe(uint64_t a1, uint64_t a2", {}, Arm64AbiVariant::AAPCS64, true);
  // The ELF bridge has no declaration for __stack_chk_fail. Its BL ends
  // the function, so X0 at [SP+8] is no ninth argument. exit(a1) is one.
  lookup.undeclared = "__stack_chk_fail";
  check(parse, "probe(void* a1, void* a2)");
  lookup.names = {"__ctype_b_loc", "strtol", lookup.undeclared = "exit"};
  check(parse, "probe(uint64_t a1, uint64_t a2");
  lookup.names = {"__ctype_b_loc", "strtol", "__stack_chk_fail"};
  lookup.undeclared = "";
  lookup.verified = false;
  check(parse, "probe(uint64_t a1, uint64_t a2");
  lookup.verified = true;

  // he-070-O0 and he-062-O0. The second array is written only. Its
  // element index comes from a W counter in the same frame.
  static constexpr uint32_t strange_sort[] = {
      0xd10103ffu, 0xf9000fe0u, 0xb90017e1u, 0xf90007e2u, 0xb9002bffu, 0x14000031u, 0xb9402be0u,
      0x11000400u, 0xb9002fe0u, 0x14000026u, 0xb9802be0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000020u,
      0xb9400001u, 0xb9802fe0u, 0xd37ef400u, 0xf9400fe2u, 0x8b000040u, 0xb9400000u, 0x6b00003fu,
      0x540002edu, 0xb9802be0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000020u, 0xb9400000u, 0xb9003fe0u,
      0xb9802fe0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000021u, 0xb9802be0u, 0xd37ef400u, 0xf9400fe2u,
      0x8b000040u, 0xb9400021u, 0xb9000001u, 0xb9802fe0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000020u,
      0xb9403fe1u, 0xb9000001u, 0xb9402fe0u, 0x11000400u, 0xb9002fe0u, 0xb9402fe1u, 0xb94017e0u,
      0x6b00003fu, 0x54fffb0bu, 0xb9402be0u, 0x11000400u, 0xb9002be0u, 0xb94017e0u, 0x51000400u,
      0xb9402be1u, 0x6b00003fu, 0x54fff98bu, 0xb90033ffu, 0xb94017e0u, 0x51000400u, 0xb90037e0u,
      0xb9003bffu, 0x14000036u, 0xb94033e1u, 0xb94037e0u, 0x6b00003fu, 0x54000241u, 0xb94033e0u,
      0x11000401u, 0xb90033e1u, 0x93407c00u, 0xd37ef400u, 0xf9400fe1u, 0x8b000021u, 0xb9403be0u,
      0x11000402u, 0xb9003be2u, 0x93407c00u, 0xd37ef400u, 0xf94007e2u, 0x8b000040u, 0xb9400021u,
      0xb9000001u, 0x14000021u, 0xb94033e0u, 0x11000401u, 0xb90033e1u, 0x93407c00u, 0xd37ef400u,
      0xf9400fe1u, 0x8b000021u, 0xb9403be0u, 0x11000402u, 0xb9003be2u, 0x93407c00u, 0xd37ef400u,
      0xf94007e2u, 0x8b000040u, 0xb9400021u, 0xb9000001u, 0xb94037e0u, 0x51000401u, 0xb90037e1u,
      0x93407c00u, 0xd37ef400u, 0xf9400fe1u, 0x8b000021u, 0xb9403be0u, 0x11000402u, 0xb9003be2u,
      0x93407c00u, 0xd37ef400u, 0xf94007e2u, 0x8b000040u, 0xb9400021u, 0xb9000001u, 0xb94033e1u,
      0xb94037e0u, 0x6b00003fu, 0x54fff90du, 0xd503201fu, 0xd503201fu, 0x910103ffu, 0xd65f03c0u};
  static constexpr uint32_t derivative[] = {
      0xd100c3ffu, 0xf9000fe0u, 0xb90017e1u, 0xf90007e2u, 0x52800020u, 0xb9002fe0u, 0x14000012u,
      0xbd402fe0u, 0x5e21d801u, 0xb9802fe0u, 0xd37ef400u, 0xf9400fe1u, 0x8b000020u, 0xbd400000u,
      0xb9802fe0u, 0xd37ef400u, 0xd1001000u, 0xf94007e1u, 0x8b000020u, 0x1e200820u, 0xbd000000u,
      0xb9402fe0u, 0x11000400u, 0xb9002fe0u, 0xb9402fe1u, 0xb94017e0u, 0x6b00003fu, 0x54fffd8bu,
      0xd503201fu, 0xd503201fu, 0x9100c3ffu, 0xd65f03c0u};
  lookup.names = {};
  check(strange_sort, "probe(void* a1, uint32_t a2, void* a3)");
  check(strange_sort, "probe(void* a1, uint32_t a2, uint64_t a3)", {{4u, 0xb9000fffu}});   // str wzr,[sp,#12]
  check(strange_sort, "probe(void* a1, uint32_t a2, uint64_t a3)", {{122u, 0xb9400be9u}}); // ldr w9,[sp,#8]
  check(strange_sort, "probe(uint64_t a1, uint32_t a2, uint64_t a3)", {}, Arm64AbiVariant::DARWIN_ARM64);
  check(derivative, "probe(void* a1, uint32_t a2, void* a3)");
  check(derivative, "probe(uint64_t a1, uint32_t a2, uint64_t a3)", {}, Arm64AbiVariant::AAPCS64, true);

  // REG-ADDRESS-STACK-ARG. printf(format, ...) may read X0 as its ninth
  // argument from [SP]. The word above the saved X30 is not an argument.
  const uint32_t outgoing[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(30, 31, 2), 0xf9400009u, 0x8b0903e9u, // ldr x9,[x0]
      enc_str_uoff_x(0, 31, 3), 0x90000000u, 0x94000000u, enc_ldr_uoff_x(0, 31, 3),
      enc_ldr_uoff_x(30, 31, 2), enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  lookup.names = {"printf"};
  check(outgoing, "probe(void* a1");
  check(outgoing, "probe(uint64_t a1", {{4u, enc_str_uoff_x(0, 31, 0)}, {7u, enc_ldr_uoff_x(0, 31, 0)}});

  // REG-FRAME-SEARCH. strchr(SP + 32, c) returns an address anywhere in
  // that buffer. A step back from it reaches the saved X0 at [SP+16].
  const uint32_t search[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000be0u, 0xf9400be0u, 0x94000001u,       // [SP+16] = X0; strlen(saved X0)
      0xf9000fe0u, 0x910083e0u, 0xf9400fe1u, enc_movz(true, 2, 16), 0x94000000u, // search(SP + 32, x1, 16)
      enc_nop(), enc_nop(), 0xf9400fe0u, enc_nop(), 0xa8c37bfdu, enc_ret()};
  const uint32_t add = enc_add_reg(true, false, 0, 0, 9);
  // The same search, but the only reload of X0 follows the access.
  const uint32_t rewritten[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000be0u, 0xf9000fffu, 0x910083e0u, 0xf9400fe1u,
      enc_movz(true, 2, 16), 0x94000000u, enc_nop(), enc_nop(), 0xf9400be0u, 0x94000001u,
      0xa8c37bfdu, enc_ret()};
  for (const char* routine : {"strchr", "strrchr", "memchr", "strstr"}) {
    lookup.names = {routine, "strlen"};
    check(search, "probe(void* a1");
    check(search, "probe(void* a1", {{10u, enc_cbz(true, 0, 1)}});                           // null test only
    check(search, "probe(uint64_t a1", {{10u, 0x385f4009u}, {13u, add}});                    // ldurb w9,[x0,#-12]
    check(search, "probe(uint64_t a1", {{10u, 0xd1004009u}, {11u, 0xf9400129u}, {13u, add}}); // sub x9,x0,#16; ldr x9,[x9]
    check(search, "probe(uint64_t a1", {{10u, 0xd1004000u}, {11u, 0x94000001u}, {12u, enc_nop()}}); // strlen(x0 - 16)
    check(rewritten, "probe(void* a1");
    check(rewritten, "probe(uint64_t a1", {{8u, 0x381f401fu}});                      // sturb wzr,[x0,#-12]
    check(rewritten, "probe(uint64_t a1", {{8u, 0xd1004000u}, {9u, 0xf900001fu}});   // sub x0,x0,#16; str xzr,[x0]
  }

  // REG-SMASHED-SLOT. Both tests of W1 agree. The W1 == 0 path replaces
  // [SP+16] = X0 through strchr(SP + 32, 'b') - 17 or SP + W1 + 16 and is
  // the only one to dereference that slot. With X0 = 0xdeadbeef the
  // original function returns *(uint32_t*)unk_100000, not *(X0).
  const uint32_t searched[] = {
      0xa9bc7bfdu, 0x910003fdu, enc_str_uoff_x(0, 31, 2), 0xb9001be1u, enc_movz(false, 9, 0x6261), 0xb90023e9u,
      enc_cbnz(false, 1, 8), enc_add_imm(true, false, 0, 31, 32), enc_movz(false, 1, 'b'), 0x94000000u,
      0xd1004400u, 0x9000000au, 0xf900000au, enc_b(1), 0xb9401be1u, enc_cbnz(false, 1, 4),
      enc_ldr_uoff_x(8, 31, 2), 0xb9400100u, enc_b(2), enc_movz(false, 0, 0), 0xa8c47bfdu, enc_ret()};
  lookup.names = {"strchr"};
  check(searched, "probe(uint64_t a1");
  check(searched, "probe(void* a1", {{10u, enc_nop()}, {12u, enc_nop()}});
  const uint32_t indexed[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(0, 31, 2), enc_cbnz(false, 1, 5), 0x8b2143e9u,
      0x9000000au, 0xf900092au, enc_b(1), enc_cbnz(false, 1, 4), enc_ldr_uoff_x(8, 31, 2), 0xb9400100u,
      enc_b(2), enc_movz(false, 0, 0), enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  lookup.names = {};
  check(indexed, "probe(uint64_t a1");
  check(indexed, "probe(void* a1", {{5u, enc_nop()}});

  // he-051-O0 removes vowels in place. STRB W1,[X0] writes through a
  // cursor loaded from [SP+32], but LDRB W0,[X0] in the loop header runs
  // before the first such store and therefore reads through X0 itself.
  static constexpr uint32_t vowels[] = {
      0xa9bd7bfdu, 0x910003fdu, 0xf9000fe0u, 0x90000000u, 0x91310000u, 0xf90017e0u, 0xf9400fe0u, 0xf90013e0u,
      0x14000011u, 0xf9400fe0u, 0x39400000u, 0x2a0003e1u, 0xf94017e0u, 0x94000000u, 0xf100001fu, 0x540000e1u,
      0xf94013e0u, 0x91000401u, 0xf90013e1u, 0xf9400fe1u, 0x39400021u, 0x39000001u, 0xf9400fe0u, 0x91000400u,
      0xf9000fe0u, 0xf9400fe0u, 0x39400000u, 0x7100001fu, 0x54fffda1u, 0xf94013e0u, 0x3900001fu, 0xd503201fu,
      0xa8c37bfdu, 0xd65f03c0u};
  lookup.names = {"strchr"};
  check(vowels, "probe(void* a1)");
  check(vowels, "probe(uint64_t a1", {{7u, 0x3821683fu}});  // strb wzr,[x1,x1] ahead of the loop
  lookup.names = {};

  // REG-INDIRECT-TAIL. BR X2 passes X0 on without a known type, as in
  // G-RECOMPILE 1819 and 1822. The other path dereferences [SP+16].
  const uint32_t tail[] = {
      0x34000041u, 0xd61f0040u, enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(0, 31, 2),
      enc_ldr_uoff_x(8, 31, 2), 0xb9400100u, enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  check(tail, "probe(uint64_t a1");
  check(tail, "probe(void* a1", {{1u, enc_ret()}});

  // REG-AUTHENTICATED-CALL. BLRAAZ X1 receives SP + 16, the address of
  // the saved X0. Recompile output already fails closed on PAC.
  const uint32_t authenticated[] = {
      0xa9be7bfdu, 0x910003fdu, enc_str_uoff_x(0, 31, 2), enc_add_imm(true, false, 0, 31, 16), 0xd63f083fu,
      enc_ldr_uoff_x(8, 31, 2), 0xb9400100u, 0xa8c27bfdu, enc_ret()};
  const auto variant = Arm64AbiVariant::AAPCS64;
  check(authenticated, "probe(uint64_t a1", {}, variant, false, false);
  check(authenticated, "probe(uint64_t a1", {{4u, 0xd73f0822u}}, variant, false, false);  // blraa x1,x2
  check(authenticated, "probe(uint64_t a1", {{4u, 0xd63f0c3fu}}, variant, false, false);  // blrabz x1
  // ... and may release the malloc(64) which is returned in X0.
  const uint32_t released[] = {
      0xa9be7bfdu, 0x910003fdu, enc_str_uoff_x(0, 31, 2), enc_movz(true, 0, 64), 0x94000000u,
      enc_ldr_uoff_x(8, 31, 2), 0xd63f091fu, 0xa8c27bfdu, enc_ret()};
  lookup.names = {"malloc"};
  check(released, "int64_t probe(", {}, variant, false, false);
  check(released, "int64_t probe(", {{6u, 0xd73f0902u}}, variant, false, false);  // blraa x8,x2
  check(released, "void* probe(", {{6u, enc_nop()}}, variant, false, false);

  // REG-HEAP-ALIGNMENT. Two adjacent pointers in malloc(32) cannot
  // justify a load across their halves, or survive an overlapping store.
  const uint32_t heap[] = {
      0xa9bf7bf3u, enc_movz(true, 0, 32), 0x94000000u, enc_mov_reg(true, 19, 0), enc_movz(true, 0, 8),
      0x94000000u, enc_str_uoff_x(0, 19, 0), enc_str_uoff_x(0, 19, 1), enc_movz(true, 9, 1),
      enc_ldr_uoff_x(0, 19, 1), enc_nop(), 0xa8c17bf3u, enc_ret()};
  check(heap, "int64_t probe(", {{9u, 0xf8404260u}});  // ldur x0,[x19,#4]
  check(heap, "int64_t probe(", {{7u, 0xf8004260u}, {9u, enc_ldr_uoff_x(0, 19, 0)}});  // stur at +4
  const Patch misaligned{8u, enc_add_imm(true, false, 9, 19, 4)};
  check(heap, "int64_t probe(", {misaligned, {9u, 0xa9400520u}});  // ldp x0,x1,[x9]
  check(heap, "int64_t probe(", {misaligned, {9u, 0xa9000120u}, {10u, enc_ldr_uoff_x(0, 19, 0)}});
  check(heap, "void* probe(");  // ldr x0,[x19,#8]
  check(heap, "void* probe(", {{9u, 0xf8697a60u}});  // x9,lsl #3
  check(heap, "void* probe(", {{9u, 0xf869da60u}});  // w9,sxtw #3
  check(heap, "void* probe(", {{9u, 0xf8695a60u}});  // w9,uxtw #3

  // PR #10308 / 5120583464: a post-index LD1 with a lane-sized immediate
  // advances X19 by 1, 2, 4, or 8 bytes, not by the register width. Only
  // a complete aligned heap pointer cell can establish a pointer result.
  for (uint32_t op : {0x0ddf0260u, 0x0ddf4260u, 0x0ddf8260u}) {
    check(heap, "int64_t probe(", {{8u, op}, {9u, enc_ldr_uoff_x(0, 19, 0)}});
  }
  for (uint32_t op : {0x0ddf8660u, 0x4ddfce60u}) {  // LD1 single D / LD1R .2d, #8
    check(heap, "void* probe(", {{8u, op}, {9u, enc_ldr_uoff_x(0, 19, 0)}});
  }

  // REG-HEAP-STRIDE. STR X0,[X19,X9] with X9 = 0, 8 fills two
  // complete cells. A stride of four overwrites half the first cell.
  const uint32_t stride[] = {
      0xa9bf7bf3u, enc_movz(true, 0, 16), 0x94000000u, enc_mov_reg(true, 19, 0), enc_movz(true, 0, 8),
      0x94000000u, enc_movz(true, 9, 0), 0xf8296a60u, enc_add_imm(true, false, 9, 9, 8), 0xf100413fu,
      0x54ffffa3u, enc_ldr_uoff_x(0, 19, 0), 0xa8c17bf3u, enc_ret()};
  check(stride, "void* probe(");
  check(stride, "int64_t probe(", {{8u, enc_add_imm(true, false, 9, 9, 4)}, {9u, 0xf100213fu}});

  // REG-PRINTF-COUNT. X19 = malloc(16) with *X19 = malloc(8). %n writes
  // the number of bytes over that element, also without any output.
  // Recompile output already rejects an unknown number of arguments.
  const uint32_t counted[] = {
      0xa9bd7bfdu, 0x910003fdu, enc_str_uoff_x(19, 31, 2), enc_movz(true, 0, 16), 0x94000000u,
      enc_mov_reg(true, 19, 0), enc_movz(true, 0, 8), 0x94000000u, enc_str_uoff_x(0, 19, 0), 0x90000000u,
      enc_nop(), enc_mov_reg(true, 1, 19), enc_nop(), 0x94000001u, enc_ldr_uoff_x(0, 19, 0),
      enc_ldr_uoff_x(19, 31, 2), 0xa8c37bfdu, enc_ret()};
  lookup.names = {"malloc", "printf"};
  check(counted, "int64_t probe(", {}, variant, false, false);
  check(counted, "void* probe(", {{11u, enc_movz(false, 1, 1)}}, variant, false, false);  // printf(format, 1)
  lookup.names = {"malloc", "snprintf"};
  const Patch none{9u, enc_movz(true, 0, 0)}, empty{10u, enc_movz(true, 1, 0)}, format{11u, 0x90000002u};
  check(counted, "int64_t probe(", {none, empty, format, {12u, enc_mov_reg(true, 3, 19)}}, variant, false, false);
  check(counted, "void* probe(", {none, empty, format, {12u, enc_movz(false, 3, 1)}}, variant, false, false);
  lookup.names = {"malloc", "sprintf"};
  check(counted, "int64_t probe(", {{9u, enc_add_imm(true, false, 0, 31, 32)}, {10u, 0x90000001u},
                                    {11u, enc_mov_reg(true, 2, 19)}}, variant, false, false);
  lookup.names = {};

  // REG-SHIFTED-ADDRESS. LSL X9,X1,#33 is the page and X0 the offset.
  const uint32_t page[] = {0xd35f7829u, enc_add_reg(true, false, 9, 0, 9), 0xb9400120u, enc_ret()};
  check(page, "probe(uint64_t a1, uint64_t a2");
  check(page, "probe(uint64_t a1, uint64_t a2", {{0u, 0xd3607c29u}});  // lsl x9,x1,#32
  check(page, "probe(uint32_t* a1", {{0u, 0xd37e7c29u}});              // ubfiz x9,x1,#2,#32

  // REG-CROSS-BLOCK-FLAGS. CMP X0,#0; B.EQ; B.LE orders X0 and zero.
  const uint32_t ordered[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(0, 31, 2), 0xf100001fu, 0x540000c0u, 0x540000adu,
      enc_ldr_uoff_x(8, 31, 2), 0xb9400100u, enc_add_imm(true, false, 31, 31, 32), enc_ret(),
      enc_movz(false, 0, 0), enc_add_imm(true, false, 31, 31, 32), enc_ret()};
  check(ordered, "probe(uint64_t a1");
  check(ordered, "probe(void* a1", {{4u, 0x540000a0u}});     // b.eq
  check(ordered, "probe(uint64_t a1", {{9u, 0x1a9fa7e0u}});  // cset w0,lt at the target of B.EQ

  // REG-OUTGOING-TAIL-ARG. STR X0,[SP]; B callee passes X0 as the ninth
  // argument of an unknown callee.
  const uint32_t ninth[] = {0x34000081u, enc_str_uoff_x(0, 31, 0), 0xb9400009u, 0x14000200u,
                            enc_movz(false, 0, 0), enc_ret()};
  check(ninth, "probe(uint64_t a1", {}, variant, false, false);
}

// REG-STACK-FAIL-PC. The BL to __stack_chk_fail takes no arguments, so
// X0 at [SP] is none either. Only the decoded instruction at the PC of
// the live call can certify that.
static void test_stack_fail_binding() {
  const uint32_t words[] = {
      enc_sub_imm(true, false, 31, 31, 32), enc_str_uoff_x(30, 31, 2), enc_str_uoff_x(0, 31, 0),
      enc_ldr_uoff_x(9, 31, 0), 0xb9400120u, enc_cbnz(false, 0, 4), enc_ldr_uoff_x(30, 31, 2),
      enc_add_imm(true, false, 31, 31, 32), enc_ret(), enc_bl(0x200)};
  constexpr uint32_t count = sizeof(words) / 4u, at = count - 1u;
  const auto proven = [&](auto change) {
    hex::Arena arena, scratch;
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    scratch.init_fixed(g_buf2, sizeof(g_buf2));
    SsaFunction fn{};
    assert(build_arm64_ssa(arena, words, count, kBase, nullptr, &fn) == HEX_OK);
    uint32_t id = 0;
    while (id < fn.num_insts && fn.insts[id].op != OP_CALL) ++id;
    assert(id < fn.num_insts && fn.dec[at].kind == DEC_BL);
    fn.terms[fn.insts[id].block].op = TERM_TRAP;
    SsaCallSite site{};
    site.target = fn.insts[id].imm;
    site.call_inst_id = id;
    change(fn, fn.insts[id]);
    SsaCallAbiTable table{};
    table.sites = &site;
    table.count = 1u;
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    const char* name = "__stack_chk_fail";
    const uint32_t len = 16u;
    detail::PointerFacts facts;
    detail::PointerFlow flow(in, fn, table);
    assert(flow.run(scratch, in, &name, &len, [](uint32_t) { return false; }, facts));
    assert(scratch.used() == 0u);
    ++g_checks;
    return (facts.inputs & 1u) != 0u;
  };
  assert(proven([](SsaFunction&, IrInst&) {}));
  assert(!proven([](SsaFunction&, IrInst& call) { call.dead = true; }));
  assert(!proven([](SsaFunction& fn, IrInst& call) { fn.dec[at].pc = call.pc += 2u; }));
  assert(!proven([](SsaFunction& fn, IrInst&) { fn.dec[at].kind = DEC_B_TAIL; }));
  assert(!proven([](SsaFunction& fn, IrInst& call) { fn.dec[at].pc = call.pc = kBase - 4u; }));
  // Exhaustion at any allocation leaves the arena as it was.
  for (size_t room = 0;; room += 64u) {
    hex::Arena arena, scratch;
    arena.init_fixed(g_buf1, sizeof(g_buf1));
    scratch.init_fixed(g_buf2, room);
    SsaFunction fn{};
    assert(build_arm64_ssa(arena, words, count, kBase, nullptr, &fn) == HEX_OK);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = kBase;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    detail::PointerFacts facts;
    const SsaCallAbiTable table{};
    detail::PointerFlow flow(in, fn, table);
    const bool done = flow.run(scratch, in, nullptr, nullptr, [](uint32_t) { return false; }, facts);
    assert(scratch.used() == 0u && (done || !facts.inputs));
    ++g_checks;
    if (!done) continue;
    assert(room);
    break;
  }
}

int main() {
  test_address_flow();
  test_pointer_inputs();
  test_stack_fail_binding();
  test_forwarded_string_inputs();
  test_cursor_arguments();
  test_loop_sccp_certificate();
  test_loop_sccp_independent_facts();
  test_loop_sccp_limits();
  test_loop_phi_constants();
  test_conditional_phi_constants();
  test_jump_entry_extension();
  test_rescued_instruction_ssa();
  test_straightline_alu_and_opt();
  test_branch_and_loop();
  test_irreducible_cfg_two_entry_loop();
  test_calls_and_memory_token_ordering();
  test_fp_deterministic_bit_level_opt();
  test_simd_pac_atomic_sys_trap_switch();
  test_large_function_over_512_words();
  test_scalar_advsimd_fabd_and_cvt_ssa();
  test_reduction_display_width();
  test_float_return_with_x0_residue_ssa();
  // P1-2 regression 1: exact counterexample add x0, x1, #1; cbz x0, L; fmov d0, d1; ret; L: fmov d0, d2; ret
  {
    const uint32_t prog[] = {
        0x91000420u,  // add x0, x1, #1
        0xB4000060u,  // cbz x0, +3 (L)
        0x1E604020u,  // fmov d0, d1
        enc_ret(),    // ret
        0x1E604040u,  // L: fmov d0, d2
        enc_ret(),    // ret
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 6u);
    assert(!fn.ret_is_fp);
    ++g_checks;
  }

  // P1-2 regression 2: multi-exit PHI/COPY carrying x0 with later fmov d0 must not set ret_is_fp
  {
    const uint32_t prog[] = {
        0x91000420u,  // add x0, x1, #1
        0xB4000080u,  // cbz x0, +4 (L1)
        0xD28000A0u,  // mov x0, #5
        0x14000002u,  // b +2 (L2)
        0xD28000E0u,  // L1: mov x0, #7
        0x1E604020u,  // L2: fmov d0, d1
        enc_ret(),    // ret
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 7u);
    assert(!fn.ret_is_fp);
    ++g_checks;
  }

  // P1-2 regression 3: he-004-O0 loop-compare reload pattern (ldr w0, [sp, #4]; cmp w1, w0; b.lt loop;
  //   ldr s0, [sp, #4]; scvtf s0, s0; fdiv s0, s1, s0; ret) -> ret_is_fp = true, ret_width = 32u
  {
    const uint32_t prog[] = {
        0xB94007E0u,  // loop: ldr w0, [sp, #4]
        0x6B00003Fu,  // cmp w1, w0
        0x54FFFFCBu,  // b.lt -2 (loop)
        0xBD4007E0u,  // ldr s0, [sp, #4]
        0x5E21D800u,  // scvtf s0, s0
        0x1E201820u,  // fdiv s0, s1, s0
        enc_ret(),    // ret
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 7u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 32u);
    ++g_checks;
  }

  // A comparison-only loaded w0 must not hide explicit scalar FP moves at both exits.
  {
    const uint32_t prog[] = {
        0xB9400000u,  // ldr w0, [x0]
        0x7100001Fu,  // cmp w0, #0
        0x54000060u,  // b.eq +3
        0x1E604020u,  // fmov d0, d1
        enc_ret(),
        0x1E604040u,  // fmov d0, d2
        enc_ret(),
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 7u);
    assert(fn.has_ret_val && fn.ret_is_fp && fn.ret_width == 64u);
    ++g_checks;
  }

  // P1-2 regression 4: movi v0.2d, #0 (ARR_2D) is not shrunk to 64-bit scalar
  {
    const uint32_t prog[] = {
        0x6F00E400u,  // movi v0.2d, #0
        enc_ret(),    // ret
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 2u);
    assert(!fn.has_ret_val && !fn.ret_is_fp);
    ++g_checks;
  }

  // CFG-diamond OP_PHI verification for DEC_SIMD_UNOP, DEC_SIMD_LANE (UMOV & INS), and DEC_SIMD_TBL
  {
    auto has_phi_slot = [](const SsaFunction& fn, uint32_t slot) {
      for (uint32_t i = 0u; i < fn.num_insts; ++i) {
        if (!fn.insts[i].dead && fn.insts[i].op == OP_PHI && fn.insts[i].slot == slot) return true;
      }
      return false;
    };

    // (a) DEC_SIMD_UNOP diamond: cbz x0, +2; neg v0.4s, v0.4s; b +2; abs v0.4s, v0.4s; umov w0, v0.s[0]; ret
    const uint32_t unop_diamond[] = {
        0xB4000060u,  // cbz x0, +12 (word 3)
        0x6EA0B800u,  // neg v0.4s, v0.4s
        0x14000002u,  // b +8 (word 4)
        0x4EA0B800u,  // abs v0.4s, v0.4s
        0x0E043C00u,  // umov w0, v0.s[0]
        enc_ret(),
    };
    const SsaFunction fn_unop = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), unop_diamond, 6u);
    assert(has_phi_slot(fn_unop, reg_slot_vec(0u)));
    ++g_checks;

    // (b) DEC_SIMD_LANE (UMOV -> GP PHI, INS -> VEC PHI). The UMOV source is a
    // computed vector: a UMOV straight from a live-in Q register fails closed.
    const uint32_t lane_diamond[] = {
        0xB4000080u,  // cbz x0, +16 (word 4)
        0x6EA0B821u,  // neg v1.4s, v1.4s
        0x0E043C20u,  // umov w0, v1.s[0]
        0x14000002u,  // b +8 (word 5 -> ret)
        0x52800020u,  // mov w0, #1
        enc_ret(),
    };
    const SsaFunction fn_umov = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), lane_diamond, 6u);
    assert(has_phi_slot(fn_umov, reg_slot_gp(0u)));
    ++g_checks;

    const uint32_t ins_diamond[] = {
        0xB4000060u,  // cbz x0, +12 (word 3)
        0x4E0C1C20u,  // ins v0.s[1], w1
        0x14000002u,  // b +8 (word 4)
        0x4E0C1C40u,  // ins v0.s[1], w2
        0x0E043C00u,  // umov w0, v0.s[0]
        enc_ret(),
    };
    const SsaFunction fn_ins = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), ins_diamond, 6u);
    assert(has_phi_slot(fn_ins, reg_slot_vec(0u)));
    ++g_checks;

    // (c) DEC_SIMD_TBL diamond: cbz x0, +2; tbl v0.16b, {v1.16b}, v2.16b; b +2; tbl v0.16b, {v1.16b}, v3.16b; umov w0, v0.s[0]; ret
    const uint32_t tbl_diamond[] = {
        0xB4000060u,  // cbz x0, +12 (word 3)
        0x4E020020u,  // tbl v0.16b, {v1.16b}, v2.16b
        0x14000002u,  // b +8 (word 4)
        0x4E030020u,  // tbl v0.16b, {v1.16b}, v3.16b
        0x0E043C00u,  // umov w0, v0.s[0]
        enc_ret(),
    };
    const SsaFunction fn_tbl = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), tbl_diamond, 6u);
    assert(has_phi_slot(fn_tbl, reg_slot_vec(0u)));
    ++g_checks;
  }

  // Out-of-range conditional branch materializes synthetic TERM_TAILCALL exit block.
  {
    const uint32_t prog[] = {
        enc_cbz(true, 0u, 20),   // 0: cbz x0, +0x50 (out of range!)
        enc_movz(true, 0u, 1u),  // 1: x0 = 1
        enc_ret(),               // 2: ret
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), prog, 3u);
    assert(fn.num_blocks == 3u);
    assert(fn.terms[0].op == TERM_COND_ZERO);
    assert(fn.terms[0].succ_true == 2);
    assert(fn.terms[0].succ_false == 1);
    assert(fn.terms[2].op == TERM_TAILCALL);
    assert(fn.insts[fn.terms[2].val].op == OP_TAILCALL);
    assert(fn.insts[fn.terms[2].val].imm == fn.base_addr + 20ULL * 4ULL);
    ++g_checks;
  }

  // Inline .text AArch64 PIC jump table recovers TERM_SWITCH; invalid out-of-range entry fails closed.
  {
    // Layout at 0x1000:
    //  0: cmp w0, #2          (0x7100081f)
    //  1: b.hi #10 (-> 11)    (0x54000148)
    //  2: adr x9, #24 (-> 8)  (0x100000c9)  [table at word 8 = 0x1020]
    //  3: adr x10, #12 (-> 6) (0x1000006a)  [base_pc at word 6 = 0x1018]
    //  4: ldrb w11, [x9, w0, uxtw]  (0x3860492b)
    //  5: add x10, x10, x11, lsl #2 (0x8b0b094a)
    //  6: br x10              (0xd61f0140)
    //  7: nop                 (0xd503201f)
    //  8: .byte 2, 4, 6, 0    (0x00060402)  -> targets: 6+2=8? Wait: 6+3=9, 6+5=11, 6+7=13
    // Let's use targets 9, 11, 13 from base_pc=word 6: offsets 3, 5, 7 -> 0x00070503!
    const uint32_t jtbl_ok[] = {
        0x7100081Fu,  // 0: cmp w0, #2
        0x540001C8u,  // 1: b.hi +14 (-> 15: default)
        0x100000C9u,  // 2: adr x9, +24 (-> 8: table)
        0x1000006Au,  // 3: adr x10, +12 (-> 6: base_pc = word 6)
        0x3860492Bu,  // 4: ldrb w11, [x9, w0, uxtw]
        0x8B0B094Au,  // 5: add x10, x10, x11, lsl #2
        0xD61F0140u,  // 6: br x10
        0xD503201Fu,  // 7: nop
        0x14070503u,  // 8: .byte 3, 5, 7, 0 -> words 9, 11, 13
        enc_movz(false, 0u, 10u), enc_ret(),  // 9..10: case 0
        enc_movz(false, 0u, 20u), enc_ret(),  // 11..12: case 1
        enc_movz(false, 0u, 30u), enc_ret(),  // 13..14: case 2
        enc_movz(false, 0u, 99u), enc_ret(),  // 15..16: default
    };
    const SsaFunction fn = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), jtbl_ok, 17u);
    assert(fn.terms[1].op == TERM_SWITCH);
    assert(fn.switch_target_counts && fn.switch_target_counts[1] == 3u);
    ++g_checks;

    // REG-IR-SWITCH-WIDTH: cmp w0,#2 also accepts x0=0x100000001.
    // Only the W-index forms can use that check. CMP X0 bounds all four.
    for (uint32_t option = 2u; option <= 7u; ++option) {
      if (option == 4u || option == 5u) continue;
      for (uint32_t wide = 0; wide <= 1u; ++wide) {
        uint32_t code[17];
        for (uint32_t i = 0; i < 17u; ++i) code[i] = jtbl_ok[i];
        code[0] |= wide << 31u;
        code[4] = (code[4] & ~(7u << 13u)) | (option << 13u);
        const auto r = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), code, 17u);
        assert((r.terms[1].op == TERM_SWITCH) == (wide || option == 2u || option == 6u));
      }
    }

    // REG-IR-SWITCH-GUARD: the original w0 selector is valid only if
    // sub w1,w0,#10 dominates CMP and w1 reaches the indexed load intact.
    constexpr uint32_t nop = 0xd503201fu;
    constexpr uint32_t invert = 0x52000021u;  // eor w1,w1,#1
    uint32_t code[20] = {0x51002801u, 0x7100083fu, nop, enc_b_cond(8u, 15), nop};
    for (uint32_t i = 2u; i < 17u; ++i) code[i + 3u] = jtbl_ok[i];
    code[7] = 0x3861492bu; // ldrb w11,[x9,w1,uxtw]
    const auto first_case = [&]() -> int64_t {
      const auto r = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), code, 20u);
      const uint32_t block = r.insn_to_blk[9];
      return r.terms[block].op == TERM_SWITCH ? r.switch_targets[block][0].value : -1;
    };
    assert(first_case() == 10);
    code[2] = invert;
    assert(first_case() == -1); // CMP -> branch
    code[2] = nop;
    code[4] = invert;
    assert(first_case() == -1); // branch -> LDR
    code[4] = enc_movz(false, 0u, 7u);
    assert(first_case() == 0); // clobbered original selector, valid normalized w1
    code[4] = nop;
    code[10] = enc_b(-9);
    assert(first_case() == 0); // extra edge into CMP bypasses SUB
    code[10] = enc_b(-7);
    assert(first_case() == -1); // extra edge into B.HI bypasses CMP
    code[10] = enc_b(-6);
    assert(first_case() == -1); // extra edge into dispatch bypasses B.HI
    code[10] = nop;
    code[3] = enc_b_cond(9u, 2);
    assert(first_case() == -1); // default falls into B.LS destination
    code[4] = enc_ret();
    assert(first_case() == 10);
    code[10] = enc_b(-5);
    assert(first_case() == -1); // second incoming branch at B.LS destination
    ++g_checks;

    // Negative fail-closed: corrupt entry 2 to point past word_count -> must NOT recover TERM_SWITCH.
    uint32_t jtbl_bad[17];
    for (uint32_t i = 0u; i < 17u; ++i) jtbl_bad[i] = jtbl_ok[i];
    jtbl_bad[8] = 0x14400503u;  // entry 2 = 0x40 -> out of range!
    const SsaFunction fn_bad = run_twice_deterministic(g_buf1, sizeof(g_buf1), g_buf2, sizeof(g_buf2), jtbl_bad, 17u);
    assert(fn_bad.terms[1].op == TERM_TAILCALL);
    ++g_checks;
  }

  std::printf("[PASS] test_arm64_ir_ssa_native (%u check groups, >512 words & irreducible CFG verified)\n", g_checks);
  return 0;
}
