#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cstdlib>

#include "../include/hex_abi.hpp"
#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"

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
static uint8_t g_buf1[4u * 1024u * 1024u];
static uint8_t g_buf2[4u * 1024u * 1024u];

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

int main() {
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
