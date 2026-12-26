#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <initializer_list>

#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_core.hpp"

using namespace hex::decompiler::ir;

static uint32_t g_test_count = 0u;

static constexpr uint64_t kBase = 0x10000ULL;
static constexpr uint32_t kWords = 64u;  // [0x10000, 0x10100)

static DecInsn must_decode(uint32_t word, uint64_t pc = kBase + 0x10ULL) {
  DecInsn d1{};
  DecInsn d2{};
  const bool ok1 = decode_arm64_word(word, pc, kBase, kWords, &d1);
  const bool ok2 = decode_arm64_word(word, pc, kBase, kWords, &d2);
  assert(ok1 == true);
  assert(ok2 == true);
  assert(std::memcmp(&d1, &d2, sizeof(DecInsn)) == 0);
  assert(d1.kind != DEC_INVALID);
  assert(d1.pc == pc);
  ++g_test_count;
  return d1;
}

static void must_reject(uint32_t word, uint64_t pc = kBase + 0x10ULL) {
  DecInsn d1{};
  DecInsn d2{};
  const bool ok1 = decode_arm64_word(word, pc, kBase, kWords, &d1);
  const bool ok2 = decode_arm64_word(word, pc, kBase, kWords, &d2);
  assert(ok1 == false);
  assert(ok2 == false);
  assert(d1.kind == DEC_INVALID);
  assert(d2.kind == DEC_INVALID);
  assert(std::memcmp(&d1, &d2, sizeof(DecInsn)) == 0);
  ++g_test_count;
}

static void test_ir_core_definitions() {
  // Verify register slot layout: x0..x30, sp, flags, v0..v31, mem_token
  assert(reg_slot_gp(0u) == kSlotX0);
  assert(reg_slot_gp(30u) == kSlotX30);
  assert(reg_slot_gp(31u) == kNoVal);
  assert(reg_slot_sp() == kSlotSP);
  assert(reg_slot_flags() == kSlotFlags);
  assert(reg_slot_vec(0u) == kSlotV0);
  assert(reg_slot_vec(31u) == kSlotV31);
  assert(reg_slot_vec(32u) == kNoVal);
  assert(reg_slot_mem() == kSlotMemToken);
  assert(reg_slot_is_gp(0u) && reg_slot_is_gp(30u) && !reg_slot_is_gp(kSlotSP));
  assert(reg_slot_is_vec(kSlotV0) && reg_slot_is_vec(kSlotV31) && !reg_slot_is_vec(kSlotMemToken));

  // Verify subview & arrangement helpers
  assert(vec_subview_bits(VEC_SUB_B) == 8u);
  assert(vec_subview_bits(VEC_SUB_H) == 16u);
  assert(vec_subview_bits(VEC_SUB_S) == 32u);
  assert(vec_subview_bits(VEC_SUB_D) == 64u);
  assert(vec_subview_bits(VEC_SUB_Q) == 128u);

  assert(vec_arrangement_bits(ARR_8B) == 64u && vec_arrangement_lanes(ARR_8B) == 8u && vec_arrangement_elem_bits(ARR_8B) == 8u);
  assert(vec_arrangement_bits(ARR_16B) == 128u && vec_arrangement_lanes(ARR_16B) == 16u && vec_arrangement_elem_bits(ARR_16B) == 8u);
  assert(vec_arrangement_bits(ARR_4H) == 64u && vec_arrangement_lanes(ARR_4H) == 4u && vec_arrangement_elem_bits(ARR_4H) == 16u);
  assert(vec_arrangement_bits(ARR_8H) == 128u && vec_arrangement_lanes(ARR_8H) == 8u && vec_arrangement_elem_bits(ARR_8H) == 16u);
  assert(vec_arrangement_bits(ARR_2S) == 64u && vec_arrangement_lanes(ARR_2S) == 2u && vec_arrangement_elem_bits(ARR_2S) == 32u);
  assert(vec_arrangement_bits(ARR_4S) == 128u && vec_arrangement_lanes(ARR_4S) == 4u && vec_arrangement_elem_bits(ARR_4S) == 32u);
  assert(vec_arrangement_bits(ARR_1D) == 64u && vec_arrangement_lanes(ARR_1D) == 1u && vec_arrangement_elem_bits(ARR_1D) == 64u);
  assert(vec_arrangement_bits(ARR_2D) == 128u && vec_arrangement_lanes(ARR_2D) == 2u && vec_arrangement_elem_bits(ARR_2D) == 64u);

  const RegRef r_gp = RegRef::gp(5u, 64u);
  assert(r_gp.reg_class == REG_CLASS_GP && r_gp.index == 5u && r_gp.width_bits == 64u);
  const RegRef r_sp = RegRef::sp();
  assert(r_sp.reg_class == REG_CLASS_SP && r_sp.width_bits == 64u);
  const RegRef r_fl = RegRef::flags();
  assert(r_fl.reg_class == REG_CLASS_FLAGS);
  const RegRef r_s = RegRef::vec_scalar(7u, VEC_SUB_S);
  assert(r_s.reg_class == REG_CLASS_VEC && r_s.index == 7u && r_s.width_bits == 32u && r_s.subview == VEC_SUB_S);
  const RegRef r_q = RegRef::vec_typed(3u, ARR_4S);
  assert(r_q.reg_class == REG_CLASS_VEC && r_q.index == 3u && r_q.width_bits == 128u && r_q.subview == VEC_SUB_Q && r_q.arrangement == ARR_4S);

  // Verify IrOp classification & memory token support
  assert(ir_op_has_mem_token(OP_MEM_LOAD));
  assert(ir_op_has_mem_token(OP_MEM_STORE));
  assert(ir_op_has_mem_token(OP_ATOMIC_LOAD));
  assert(ir_op_has_mem_token(OP_ATOMIC_STORE));
  assert(ir_op_has_mem_token(OP_ATOMIC_RMW));
  assert(ir_op_has_mem_token(OP_ATOMIC_CAS));
  assert(ir_op_has_mem_token(OP_CALL));
  assert(ir_op_has_mem_token(OP_ICALL));
  assert(ir_op_has_mem_token(OP_TAILCALL));
  assert(!ir_op_has_mem_token(OP_ADD));
  assert(ir_op_is_fp(OP_FP_ADD) && ir_op_is_fp(OP_FP_SELECT) && !ir_op_is_fp(OP_ADD));
  assert(ir_op_is_atomic(OP_ATOMIC_CAS) && !ir_op_is_atomic(OP_MEM_LOAD));

  IrInst inst{};
  inst.op = OP_MEM_LOAD;
  inst.mem_token = 42u;
  inst.mem_bytes = 8u;
  inst.mem_flags = IR_MEM_SIGNED | IR_MEM_ACQUIRE;
  assert(inst.op == OP_MEM_LOAD && inst.mem_token == 42u && inst.mem_bytes == 8u);
  inst.op = OP_ADDR_GLOBAL;
  inst.op = OP_NEON_INTRINSIC;
  inst.op = OP_SYS_INTRINSIC;
  inst.op = OP_PAC_INTRINSIC;
  inst.op = OP_TRAP;
  inst.op = OP_SWITCH;
  assert(inst.op == OP_SWITCH);
  ++g_test_count;
}

static void test_calls_branches_and_tailcalls() {
  // BL +0x40 (from 0x10010 -> 0x10050, internal)
  {
    const DecInsn d = must_decode(0x94000010u, kBase + 0x10ULL);
    assert(d.kind == DEC_BL);
    assert(d.imm_s == 0x40);
    assert(d.target_addr == kBase + 0x50ULL);
    assert(d.target_idx == 0x50u / 4u);
  }
  // BL -0x100 (external call -> target_idx == kInvalidTargetIdx)
  {
    const DecInsn d = must_decode(0x97FFFFC0u, kBase + 0x10ULL);
    assert(d.kind == DEC_BL);
    assert(d.imm_s == -0x100);
    assert(d.target_addr == kBase + 0x10ULL - 0x100ULL);
    assert(d.target_idx == kInvalidTargetIdx);
  }
  // BLR X8
  {
    const DecInsn d = must_decode(0xD63F0100u);
    assert(d.kind == DEC_BLR);
    assert(d.rn == 8u);
    assert(d.width == 64u);
  }
  // BR X16 (indirect branch / tailcall candidate)
  {
    const DecInsn d = must_decode(0xD61F0200u);
    assert(d.kind == DEC_BR);
    assert(d.rn == 16u);
    assert((d.flags & DEC_FLAG_TAILCALL) != 0u);
  }
  // B +0x20 (internal branch: 0x10010 -> 0x10030)
  {
    const DecInsn d = must_decode(0x14000008u, kBase + 0x10ULL);
    assert(d.kind == DEC_B);
    assert(d.target_addr == kBase + 0x30ULL);
    assert(d.target_idx == 12u);
    assert((d.flags & DEC_FLAG_TAILCALL) == 0u);
  }
  // B +0x400 (external tailcall candidate: 0x10010 -> 0x10410)
  {
    const DecInsn d = must_decode(0x14000100u, kBase + 0x10ULL);
    assert(d.kind == DEC_B_TAIL);
    assert(d.target_addr == kBase + 0x410ULL);
    assert(d.target_idx == kInvalidTargetIdx);
    assert((d.flags & DEC_FLAG_TAILCALL) != 0u);
  }
  // B.EQ +0x10
  {
    const DecInsn d = must_decode(0x54000080u, kBase + 0x10ULL);
    assert(d.kind == DEC_B_COND);
    assert(d.subop == 0u);
    assert(d.target_addr == kBase + 0x20ULL);
    assert(d.target_idx == 8u);
  }
  // CBZ X0, +0x0C / CBNZ W1, -0x08
  {
    const DecInsn d1 = must_decode(0xB4000060u, kBase + 0x10ULL);
    assert(d1.kind == DEC_CBZ && d1.width == 64u && d1.rd == 0u && d1.target_idx == 7u);
    const DecInsn d2 = must_decode(0x35FFFFC1u, kBase + 0x10ULL);
    assert(d2.kind == DEC_CBNZ && d2.width == 32u && d2.rd == 1u && d2.target_idx == 2u);
  }
  // TBZ X2, #35, +0x08 / TBNZ W3, #5, +0x08
  {
    const DecInsn d1 = must_decode(0xB6180042u, kBase + 0x10ULL);
    assert(d1.kind == DEC_TBZ && d1.width == 64u && d1.rd == 2u && d1.aux == 35u);
    const DecInsn d2 = must_decode(0x37280043u, kBase + 0x10ULL);
    assert(d2.kind == DEC_TBNZ && d2.width == 32u && d2.rd == 3u && d2.aux == 5u);
  }
  // RET (X30) & RET X1
  {
    const DecInsn d1 = must_decode(0xD65F03C0u);
    assert(d1.kind == DEC_RET && d1.rn == 30u);
    const DecInsn d2 = must_decode(0xD65F0020u);
    assert(d2.kind == DEC_RET && d2.rn == 1u);
  }
}

static void test_scalar_multiply_high_requires_canonical_ra() {
  constexpr uint32_t kSmulh = 0x9b427c20u;  // smulh x0, x1, x2
  constexpr uint32_t kUmulh = 0x9bc27c20u;  // umulh x0, x1, x2
  constexpr uint32_t kRaMask = 31u << 10u;
  const DecInsn smulh = must_decode(kSmulh);
  const DecInsn umulh = must_decode(kUmulh);
  assert(smulh.kind == DEC_SMULH && smulh.ra == 31u &&
         smulh.width == 64u && smulh.rd == 0u && smulh.rn == 1u && smulh.rm == 2u);
  assert(umulh.kind == DEC_UMULH && umulh.ra == 31u &&
         umulh.width == 64u && umulh.rd == 0u && umulh.rn == 1u && umulh.rm == 2u);
  for (uint32_t ra = 0u; ra < 31u; ++ra) {
    must_reject((kSmulh & ~kRaMask) | (ra << 10u));
    must_reject((kUmulh & ~kRaMask) | (ra << 10u));
  }
  // Long multiply-add does use an accumulator field and still accepts x3.
  const DecInsn smaddl = must_decode(0x9b220c20u);
  const DecInsn umaddl = must_decode(0x9ba20c20u);
  assert(smaddl.kind == DEC_SMADDL && smaddl.ra == 3u);
  assert(umaddl.kind == DEC_UMADDL && umaddl.ra == 3u);
}

static void test_adr_adrp_and_ldr_literal() {
  // ADR X0, +0x25 (immhi=9, immlo=1 -> 37)
  {
    const DecInsn d = must_decode(0x30000120u, 0x10010ULL);
    assert(d.kind == DEC_ADR && d.rd == 0u && d.width == 64u);
    assert(d.imm_s == 37);
    assert(d.target_addr == 0x10035ULL);
  }
  // ADR X1, -4 (imm21 = -4 = 0x1FFFFC -> immhi=0x7FFFF, immlo=0)
  {
    const DecInsn d = must_decode(0x10FFFFE1u, 0x10010ULL);
    assert(d.kind == DEC_ADR && d.rd == 1u && d.imm_s == -4 && d.target_addr == 0x1000CULL);
  }
  // ADRP X2, +0x2000 (from pc=0x10124 -> page 0x10000 + 0x2000 = 0x12000)
  {
    const DecInsn d = must_decode(0xD0000002u, 0x10124ULL);
    assert(d.kind == DEC_ADRP && d.rd == 2u && d.width == 64u);
    assert(d.imm_s == 0x2000);
    assert(d.target_addr == 0x12000ULL);
  }
  // LDR W0, +0x10 (literal 32-bit)
  {
    const DecInsn d = must_decode(0x18000080u, 0x10010ULL);
    assert(d.kind == DEC_LDR_LIT && d.rd == 0u && d.width == 32u && d.aux == 4u);
    assert(d.mem_kind == MEM_LITERAL && d.addr_mode == ADDR_LITERAL);
    assert((d.flags & (DEC_FLAG_FP_SIMD | DEC_FLAG_SIGNED)) == 0u);
    assert(d.target_addr == 0x10020ULL);
  }
  // LDR X3, +0x20 (literal 64-bit)
  {
    const DecInsn d = must_decode(0x58000103u, 0x10010ULL);
    assert(d.kind == DEC_LDR_LIT && d.rd == 3u && d.width == 64u && d.aux == 8u);
    assert(d.target_addr == 0x10030ULL);
  }
  // LDRSW X4, -0x08 (literal signed 32->64)
  {
    const DecInsn d = must_decode(0x98FFFFC4u, 0x10010ULL);
    assert(d.kind == DEC_LDR_LIT && d.rd == 4u && d.width == 64u && d.aux == 4u);
    assert((d.flags & DEC_FLAG_SIGNED) != 0u && d.aux2 == 1u);
    assert(d.target_addr == 0x10008ULL);
  }
  // LDR S5 / D6 / Q7 (FP/SIMD literals)
  {
    const DecInsn ds = must_decode(0x1C000045u, 0x10010ULL);
    assert(ds.kind == DEC_LDR_LIT && ds.rd == 5u && ds.width == 32u && ds.aux == 4u && ds.vec_subview == VEC_SUB_S && (ds.flags & DEC_FLAG_FP_SIMD));
    const DecInsn dd = must_decode(0x5C000046u, 0x10010ULL);
    assert(dd.kind == DEC_LDR_LIT && dd.rd == 6u && dd.width == 64u && dd.aux == 8u && dd.vec_subview == VEC_SUB_D && (dd.flags & DEC_FLAG_FP_SIMD));
    const DecInsn dq = must_decode(0x9C000047u, 0x10010ULL);
    assert(dq.kind == DEC_LDR_LIT && dq.rd == 7u && dq.width == 128u && dq.aux == 16u && dq.vec_subview == VEC_SUB_Q && (dq.flags & DEC_FLAG_FP_SIMD));
  }
}

static void test_memory_load_store_nonstack_and_fp_simd() {
  // Non-stack LDRB W0, [X1, #3]
  {
    const DecInsn d = must_decode(0x39400C20u);
    assert(d.kind == DEC_MEM_LOAD && d.rd == 0u && d.rn == 1u && d.aux == 1u && d.width == 32u);
    assert(d.imm_s == 3 && d.mem_kind == MEM_NON_STACK && d.addr_mode == ADDR_UNSIGNED_OFFSET);
    assert((d.flags & DEC_FLAG_SIGNED) == 0u);
  }
  // Non-stack LDRH W2, [X3, #6]
  {
    const DecInsn d = must_decode(0x79400C62u);
    assert(d.kind == DEC_MEM_LOAD && d.rd == 2u && d.rn == 3u && d.aux == 2u && d.width == 32u && d.imm_s == 6);
    assert(d.mem_kind == MEM_NON_STACK);
  }
  // Signed loads: LDRSB X0, [X1, #1]; LDRSB W0, [X1, #1]; LDRSH X2, [X3, #2]; LDRSH W2, [X3, #2]; LDRSW X4, [X5, #8]
  {
    const DecInsn sb64 = must_decode(0x39800420u);
    assert(sb64.kind == DEC_MEM_LOAD && sb64.aux == 1u && sb64.width == 64u && (sb64.flags & DEC_FLAG_SIGNED) && sb64.imm_s == 1);
    const DecInsn sb32 = must_decode(0x39C00420u);
    assert(sb32.kind == DEC_MEM_LOAD && sb32.aux == 1u && sb32.width == 32u && (sb32.flags & DEC_FLAG_SIGNED) && sb32.imm_s == 1);
    const DecInsn sh64 = must_decode(0x79800462u);
    assert(sh64.kind == DEC_MEM_LOAD && sh64.aux == 2u && sh64.width == 64u && (sh64.flags & DEC_FLAG_SIGNED) && sh64.imm_s == 2);
    const DecInsn sh32 = must_decode(0x79C00462u);
    assert(sh32.kind == DEC_MEM_LOAD && sh32.aux == 2u && sh32.width == 32u && (sh32.flags & DEC_FLAG_SIGNED) && sh32.imm_s == 2);
    const DecInsn sw64 = must_decode(0xB98008A4u);
    assert(sw64.kind == DEC_MEM_LOAD && sw64.aux == 4u && sw64.width == 64u && (sw64.flags & DEC_FLAG_SIGNED) && sw64.imm_s == 8);
  }
  // Non-stack STRB / STRH / STR W / STR X
  {
    const DecInsn stb = must_decode(0x39000420u);
    assert(stb.kind == DEC_MEM_STORE && stb.aux == 1u && stb.width == 8u && stb.mem_kind == MEM_NON_STACK && stb.imm_s == 1);
    const DecInsn sth = must_decode(0x79000820u);
    assert(sth.kind == DEC_MEM_STORE && sth.aux == 2u && sth.width == 16u && sth.mem_kind == MEM_NON_STACK && sth.imm_s == 4);
    const DecInsn stw = must_decode(0xB9000820u);
    assert(stw.kind == DEC_MEM_STORE && stw.aux == 4u && stw.width == 32u && stw.mem_kind == MEM_NON_STACK && stw.imm_s == 8);
    const DecInsn stx = must_decode(0xF9000820u);
    assert(stx.kind == DEC_MEM_STORE && stx.aux == 8u && stx.width == 64u && stx.mem_kind == MEM_NON_STACK && stx.imm_s == 16);
  }
  // Stack STR X0, [SP, #16] -> MEM_STACK
  {
    const DecInsn d = must_decode(0xF9000BE0u);
    assert(d.kind == DEC_MEM_STORE && d.rn == 31u && d.mem_kind == MEM_STACK && d.imm_s == 16);
  }
  // Pre-index LDR X0, [X1, #8]! & Post-index STR X0, [X1], #-8 & Unscaled LDUR X0, [X1, #-16]
  {
    const DecInsn pre = must_decode(0xF8408C20u);
    assert(pre.kind == DEC_MEM_LOAD && pre.addr_mode == ADDR_PRE_INDEX && pre.imm_s == 8);
    const DecInsn post = must_decode(0xF81F8420u);
    assert(post.kind == DEC_MEM_STORE && post.addr_mode == ADDR_POST_INDEX && post.imm_s == -8);
    const DecInsn unsc = must_decode(0xF85F0020u);
    assert(unsc.kind == DEC_MEM_LOAD && unsc.addr_mode == ADDR_UNSCALED && unsc.imm_s == -16);
  }
  // Register-offset LDR X0, [X1, X2, LSL #3]
  {
    const DecInsn reg = must_decode(0xF8627820u);
    assert(reg.kind == DEC_MEM_LOAD && reg.addr_mode == ADDR_REG_OFFSET && reg.rn == 1u && reg.rm == 2u);
    assert(reg.aux == 8u && reg.subop == 3u && reg.aux2 == 3u);
  }
  // FP/SIMD scalar LDR/STR: B, H, S, D, Q
  {
    const DecInsn lb = must_decode(0x3D400420u);
    assert(lb.kind == DEC_MEM_LOAD && (lb.flags & DEC_FLAG_FP_SIMD) && lb.vec_subview == VEC_SUB_B && lb.aux == 1u && lb.width == 8u && lb.imm_s == 1);
    const DecInsn lh = must_decode(0x7D400420u);
    assert(lh.kind == DEC_MEM_LOAD && (lh.flags & DEC_FLAG_FP_SIMD) && lh.vec_subview == VEC_SUB_H && lh.aux == 2u && lh.width == 16u && lh.imm_s == 2);
    const DecInsn ls = must_decode(0xBD400420u);
    assert(ls.kind == DEC_MEM_LOAD && (ls.flags & DEC_FLAG_FP_SIMD) && ls.vec_subview == VEC_SUB_S && ls.aux == 4u && ls.width == 32u && ls.imm_s == 4);
    const DecInsn ld = must_decode(0xFD400420u);
    assert(ld.kind == DEC_MEM_LOAD && (ld.flags & DEC_FLAG_FP_SIMD) && ld.vec_subview == VEC_SUB_D && ld.aux == 8u && ld.width == 64u && ld.imm_s == 8);
    const DecInsn lq = must_decode(0x3DC00420u);
    assert(lq.kind == DEC_MEM_LOAD && (lq.flags & DEC_FLAG_FP_SIMD) && lq.vec_subview == VEC_SUB_Q && lq.aux == 16u && lq.width == 128u && lq.imm_s == 16);
    const DecInsn sq = must_decode(0x3D800420u);
    assert(sq.kind == DEC_MEM_STORE && (sq.flags & DEC_FLAG_FP_SIMD) && sq.vec_subview == VEC_SUB_Q && sq.aux == 16u && sq.width == 128u && sq.imm_s == 16);
  }
  // Non-stack LDP/STP: GP 32/64/LDPSW & FP S/D/Q
  {
    // STP X0, X1, [X2, #16]
    const DecInsn stp64 = must_decode(0xA9010440u);
    assert(stp64.kind == DEC_STP && stp64.width == 64u && stp64.aux == 8u && stp64.rd == 0u && stp64.rm == 1u && stp64.rn == 2u);
    assert(stp64.mem_kind == MEM_PAIR && stp64.addr_mode == ADDR_SIGNED_OFFSET && stp64.imm_s == 16);
    // LDP W0, W1, [X2], #8 (post-index)
    const DecInsn ldp32 = must_decode(0x28C10440u);
    assert(ldp32.kind == DEC_LDP && ldp32.width == 32u && ldp32.aux == 4u && ldp32.addr_mode == ADDR_POST_INDEX && ldp32.imm_s == 8);
    // LDPSW X0, X1, [X2, #8]
    const DecInsn ldpsw = must_decode(0x69410440u);
    assert(ldpsw.kind == DEC_LDP && ldpsw.width == 64u && ldpsw.aux == 4u && (ldpsw.flags & DEC_FLAG_SIGNED) && ldpsw.imm_s == 8);
    // STP Q0, Q1, [X2, #-32]! (pre-index FP 128-bit pair)
    const DecInsn stpq = must_decode(0xADBF0440u);
    assert(stpq.kind == DEC_STP && stpq.width == 128u && stpq.aux == 16u && stpq.vec_subview == VEC_SUB_Q && (stpq.flags & DEC_FLAG_FP_SIMD));
    assert(stpq.addr_mode == ADDR_PRE_INDEX && stpq.imm_s == -32 && stpq.mem_kind == MEM_PAIR);
    // LDP D2, D3, [SP, #16] -> MEM_STACK_PAIR
    const DecInsn ldpd = must_decode(0x6D410FE2u);
    assert(ldpd.kind == DEC_LDP && ldpd.width == 64u && ldpd.vec_subview == VEC_SUB_D && ldpd.mem_kind == MEM_STACK_PAIR && ldpd.imm_s == 16);
  }
}

static void test_atomics() {
  // LDXR X0, [X1] & LDAXR W0, [X1]
  {
    const DecInsn d1 = must_decode(0xC85F7C20u);
    assert(d1.kind == DEC_ATOMIC_LDXR && d1.subop == ATOMIC_LDXR && d1.mem_kind == MEM_ATOMIC && d1.aux == 8u && d1.width == 64u);
    assert(d1.rd == 0u && d1.rn == 1u && (d1.flags & DEC_FLAG_ACQUIRE) == 0u);
    const DecInsn d2 = must_decode(0x885FFC20u);
    assert(d2.kind == DEC_ATOMIC_LDXR && d2.subop == ATOMIC_LDAXR && d2.aux == 4u && d2.width == 32u && (d2.flags & DEC_FLAG_ACQUIRE));
  }
  // STXR W2, X0, [X1] & STLXR W2, W0, [X1]
  {
    const DecInsn d1 = must_decode(0xC8027C20u);
    assert(d1.kind == DEC_ATOMIC_STXR && d1.subop == ATOMIC_STXR && d1.aux == 8u && d1.rd == 0u && d1.rn == 1u && d1.ra == 2u);
    const DecInsn d2 = must_decode(0x8802FC20u);
    assert(d2.kind == DEC_ATOMIC_STXR && d2.subop == ATOMIC_STLXR && d2.aux == 4u && d2.ra == 2u && (d2.flags & DEC_FLAG_RELEASE));
  }
  // LDADD X1, X0, [X2] & LDADDAL X1, X0, [X2] & LDCLR W1, W0, [X2]
  {
    const DecInsn d1 = must_decode(0xF8210040u);
    assert(d1.kind == DEC_ATOMIC_RMW && d1.subop == ATOMIC_LDADD && d1.mem_kind == MEM_ATOMIC && d1.aux == 8u && d1.width == 64u);
    assert(d1.rd == 0u && d1.rn == 2u && d1.ra == 1u && (d1.flags & (DEC_FLAG_ACQUIRE | DEC_FLAG_RELEASE)) == 0u);
    const DecInsn d2 = must_decode(0xF8E10040u);
    assert(d2.kind == DEC_ATOMIC_RMW && d2.subop == ATOMIC_LDADD && (d2.flags & DEC_FLAG_ACQUIRE) && (d2.flags & DEC_FLAG_RELEASE));
    const DecInsn d3 = must_decode(0xB8211040u);
    assert(d3.kind == DEC_ATOMIC_RMW && d3.subop == ATOMIC_LDCLR && d3.aux == 4u && d3.width == 32u);
  }
  // SWP W1, W0, [X2] & SWPAL X1, X0, [X2]
  {
    const DecInsn d1 = must_decode(0xB8218040u);
    assert(d1.kind == DEC_ATOMIC_SWP && d1.subop == ATOMIC_SWP && d1.aux == 4u && d1.rd == 0u && d1.rn == 2u && d1.ra == 1u);
    const DecInsn d2 = must_decode(0xF8E18040u);
    assert(d2.kind == DEC_ATOMIC_SWP && d2.aux == 8u && (d2.flags & DEC_FLAG_ACQUIRE) && (d2.flags & DEC_FLAG_RELEASE));
  }
  // CAS X0, X1, [X2] & CASAL W0, W1, [X2] & CASB W0, W1, [X2]
  {
    const DecInsn d1 = must_decode(0xC8A07C41u);
    assert(d1.kind == DEC_ATOMIC_CAS && d1.subop == ATOMIC_CAS && d1.aux == 8u && d1.width == 64u && d1.ra == 0u && d1.rd == 1u && d1.rn == 2u);
    const DecInsn d2 = must_decode(0x88E0FC41u);
    assert(d2.kind == DEC_ATOMIC_CAS && d2.aux == 4u && (d2.flags & DEC_FLAG_ACQUIRE) && (d2.flags & DEC_FLAG_RELEASE));
    const DecInsn d3 = must_decode(0x08A07C41u);
    assert(d3.kind == DEC_ATOMIC_CAS && d3.aux == 1u && d3.width == 32u);
  }
}

static void test_fp_scalar() {
  // FADD S0, S1, S2; FSUB D0, D1, D2; FMUL S0, S1, S2; FDIV D0, D1, D2
  {
    const DecInsn fa = must_decode(0x1E222820u);
    assert(fa.kind == DEC_FP_BINOP && fa.subop == FP_ADD && fa.width == 32u && fa.vec_subview == VEC_SUB_S && fa.rd == 0u && fa.rn == 1u && fa.rm == 2u);
    const DecInsn fs = must_decode(0x1E623820u);
    assert(fs.kind == DEC_FP_BINOP && fs.subop == FP_SUB && fs.width == 64u && fs.vec_subview == VEC_SUB_D);
    const DecInsn fm = must_decode(0x1E220820u);
    assert(fm.kind == DEC_FP_BINOP && fm.subop == FP_MUL && fm.width == 32u);
    const DecInsn fd = must_decode(0x1E621820u);
    assert(fd.kind == DEC_FP_BINOP && fd.subop == FP_DIV && fd.width == 64u);
  }
  // FMADD D0, D1, D2, D3 & FMSUB S0, S1, S2, S3
  {
    const DecInsn d1 = must_decode(0x1F420C20u);
    assert(d1.kind == DEC_FP_MADD && d1.subop == FP_MADD && d1.width == 64u && d1.rd == 0u && d1.rn == 1u && d1.rm == 2u && d1.ra == 3u);
    const DecInsn d2 = must_decode(0x1F028C20u);
    assert(d2.kind == DEC_FP_MADD && d2.subop == FP_MSUB && d2.width == 32u && d2.ra == 3u);
  }
  // FABS / FNEG / FSQRT
  {
    const DecInsn a = must_decode(0x1E20C020u);
    assert(a.kind == DEC_FP_UNOP && a.subop == FP_ABS && a.width == 32u && a.rd == 0u && a.rn == 1u);
    const DecInsn n = must_decode(0x1E614020u);
    assert(n.kind == DEC_FP_UNOP && n.subop == FP_NEG && n.width == 64u);
    const DecInsn q = must_decode(0x1E61C020u);
    assert(q.kind == DEC_FP_UNOP && q.subop == FP_SQRT && q.width == 64u);
  }
  // FCVT D0, S1 & FCVT S0, D1
  {
    const DecInsn s2d = must_decode(0x1E22C020u);
    assert(s2d.kind == DEC_FP_CVT && s2d.width == 64u && s2d.vec_subview == VEC_SUB_D && s2d.aux == 32u && s2d.aux2 == VEC_SUB_S);
    const DecInsn d2s = must_decode(0x1E624020u);
    assert(d2s.kind == DEC_FP_CVT && d2s.width == 32u && d2s.vec_subview == VEC_SUB_S && d2s.aux == 64u && d2s.aux2 == VEC_SUB_D);
  }
  // SCVTF D0, X1; UCVTF S0, W1; FCVTZS W0, D1; FCVTZU X0, S1
  {
    const DecInsn sc = must_decode(0x9E620020u);
    assert(sc.kind == DEC_FP_CVT_INT && sc.subop == FP_SCVTF && sc.width == 64u && sc.aux == 64u && (sc.flags & DEC_FLAG_SIGNED));
    const DecInsn uc = must_decode(0x1E230020u);
    assert(uc.kind == DEC_FP_CVT_INT && uc.subop == FP_UCVTF && uc.width == 32u && uc.aux == 32u && (uc.flags & DEC_FLAG_SIGNED) == 0u);
    const DecInsn zs = must_decode(0x1E780020u);
    assert(zs.kind == DEC_FP_CVT_INT && zs.subop == FP_FCVTZS && zs.width == 32u && zs.aux == 64u && (zs.flags & DEC_FLAG_SIGNED));
    const DecInsn zu = must_decode(0x9E390020u);
    assert(zu.kind == DEC_FP_CVT_INT && zu.subop == FP_FCVTZU && zu.width == 64u && zu.aux == 32u && (zu.flags & DEC_FLAG_SIGNED) == 0u);
  }
  // FMOV: reg, imm (#1.0 = 0x3FF0000000000000), FP->GP, GP->FP
  {
    const DecInsn mr = must_decode(0x1E604020u);
    assert(mr.kind == DEC_FP_MOV && mr.subop == FP_MOV_REG && mr.width == 64u && mr.rd == 0u && mr.rn == 1u);
    const DecInsn mi = must_decode(0x1E6E1000u);
    assert(mi.kind == DEC_FP_MOV && mi.subop == FP_MOV_IMM && mi.width == 64u && mi.aux == 0x70u && mi.imm_u == 0x3FF0000000000000ULL);
    const DecInsn tg = must_decode(0x9E660020u);
    assert(tg.kind == DEC_FP_MOV && tg.subop == FP_MOV_TO_GP && tg.width == 64u && tg.rd == 0u && tg.rn == 1u);
    const DecInsn fg = must_decode(0x1E270020u);
    assert(fg.kind == DEC_FP_MOV && fg.subop == FP_MOV_FROM_GP && fg.width == 32u && fg.rd == 0u && fg.rn == 1u);
  }
  // FCMP D0, D1; FCMP S0, #0.0; FCSEL D0, D1, D2, LT (cond=11)
  {
    const DecInsn c1 = must_decode(0x1E612000u);
    assert(c1.kind == DEC_FP_CMP && c1.width == 64u && c1.rn == 0u && c1.rm == 1u && c1.subop == 0u && (c1.flags & DEC_FLAG_SETS_FLAGS));
    const DecInsn c2 = must_decode(0x1E202008u);
    assert(c2.kind == DEC_FP_CMP && c2.width == 32u && c2.rn == 0u && c2.subop == 1u);
    const DecInsn cs = must_decode(0x1E62BC20u);
    assert(cs.kind == DEC_FP_CSEL && cs.width == 64u && cs.subop == 11u && cs.rd == 0u && cs.rn == 1u && cs.rm == 2u);
  }
}

static void test_simd_basic() {
  // ADD V0.4S, V1.4S, V2.4S & SUB V0.16B, V1.16B, V2.16B & ADD V0.2D, V1.2D, V2.2D
  {
    const DecInsn d1 = must_decode(0x4EA28420u);
    assert(d1.kind == DEC_SIMD_BINOP && d1.subop == SIMD_ADD && d1.width == 128u && d1.vec_arrangement == ARR_4S && d1.vec_subview == VEC_SUB_Q);
    const DecInsn d2 = must_decode(0x6E228420u);
    assert(d2.kind == DEC_SIMD_BINOP && d2.subop == SIMD_SUB && d2.width == 128u && d2.vec_arrangement == ARR_16B);
    const DecInsn d3 = must_decode(0x4EE28420u);
    assert(d3.kind == DEC_SIMD_BINOP && d3.subop == SIMD_ADD && d3.width == 128u && d3.vec_arrangement == ARR_2D);
  }
  // AND V0.8B, ORR V0.16B, EOR V0.16B
  {
    const DecInsn a = must_decode(0x0E221C20u);
    assert(a.kind == DEC_SIMD_BINOP && a.subop == SIMD_AND && a.width == 64u && a.vec_arrangement == ARR_8B && a.vec_subview == VEC_SUB_D);
    const DecInsn o = must_decode(0x4EA21C20u);
    assert(o.kind == DEC_SIMD_BINOP && o.subop == SIMD_ORR && o.width == 128u && o.vec_arrangement == ARR_16B);
    const DecInsn e = must_decode(0x6E221C20u);
    assert(e.kind == DEC_SIMD_BINOP && e.subop == SIMD_EOR && e.width == 128u && e.vec_arrangement == ARR_16B);
  }
  // FADD V0.4S, V1.4S, V2.4S & FMUL V0.2D, V1.2D, V2.2D
  {
    const DecInsn fa = must_decode(0x4E22D420u);
    assert(fa.kind == DEC_SIMD_BINOP && fa.subop == SIMD_FADD && fa.width == 128u && fa.vec_arrangement == ARR_4S);
    const DecInsn fm = must_decode(0x6E62DC20u);
    assert(fm.kind == DEC_SIMD_BINOP && fm.subop == SIMD_FMUL && fm.width == 128u && fm.vec_arrangement == ARR_2D);
  }
  // DUP V0.4S, W1 (gen) & DUP V0.4S, V1.S[2] (elem)
  {
    const DecInsn dg = must_decode(0x4E040C20u);
    assert(dg.kind == DEC_SIMD_DUP && dg.subop == SIMD_DUP_GEN && dg.vec_arrangement == ARR_4S && dg.rd == 0u && dg.rn == 1u);
    const DecInsn de = must_decode(0x4E140420u);
    assert(de.kind == DEC_SIMD_DUP && de.subop == SIMD_DUP_ELEM && de.vec_arrangement == ARR_4S && de.aux == 2u && de.rn == 1u);
  }
  // MOVI V0.16B, #0x55 & MOVI V0.4S, #0x12, LSL #8 & MOVI V0.2D, #0xFF00FF00FF00FF00 (imm8=0xAA)
  {
    const DecInsn m1 = must_decode(0x4F02E6A0u);
    assert(m1.kind == DEC_SIMD_MOVI && m1.vec_arrangement == ARR_16B && m1.aux == 0x55u && m1.imm_u == 0x55ULL);
    const DecInsn m2 = must_decode(0x4F002640u);
    assert(m2.kind == DEC_SIMD_MOVI && m2.vec_arrangement == ARR_4S && m2.aux == 0x12u && m2.imm_u == 0x1200ULL);
    const DecInsn m3 = must_decode(0x6F05E540u);
    assert(m3.kind == DEC_SIMD_MOVI && m3.vec_arrangement == ARR_2D && m3.aux == 0xAAu && m3.imm_u == 0xFF00FF00FF00FF00ULL);
  }
}

static void test_bit_manipulation() {
  // CLZ X0, X1; RBIT W0, W1; REV X0, X1; REV W0, W1; REV32 X0, X1; REV16 W0, W1
  {
    const DecInsn clz = must_decode(0xDAC01020u);
    assert(clz.kind == DEC_BITOP && clz.subop == BITOP_CLZ && clz.width == 64u && clz.rd == 0u && clz.rn == 1u);
    const DecInsn rbit = must_decode(0x5AC00020u);
    assert(rbit.kind == DEC_BITOP && rbit.subop == BITOP_RBIT && rbit.width == 32u);
    const DecInsn rev64 = must_decode(0xDAC00C20u);
    assert(rev64.kind == DEC_BITOP && rev64.subop == BITOP_REV && rev64.width == 64u);
    const DecInsn rev32w = must_decode(0x5AC00820u);
    assert(rev32w.kind == DEC_BITOP && rev32w.subop == BITOP_REV && rev32w.width == 32u);
    const DecInsn rev32x = must_decode(0xDAC00820u);
    assert(rev32x.kind == DEC_BITOP && rev32x.subop == BITOP_REV32 && rev32x.width == 64u);
    const DecInsn rev16 = must_decode(0x5AC00420u);
    assert(rev16.kind == DEC_BITOP && rev16.subop == BITOP_REV16 && rev16.width == 32u);
  }
  // EXTR X0, X1, X2, #8
  {
    const DecInsn ex = must_decode(0x93C22020u);
    assert(ex.kind == DEC_EXTR && ex.width == 64u && ex.rd == 0u && ex.rn == 1u && ex.rm == 2u && ex.aux == 8u);
  }
  // BFM / SBFM / UBFM
  {
    const DecInsn bfm = must_decode(0xB3443C20u);
    assert(bfm.kind == DEC_BFM && bfm.width == 64u && bfm.rd == 0u && bfm.rn == 1u && bfm.aux == 4u && bfm.aux2 == 15u);
    const DecInsn sbfm = must_decode(0x93401C20u);
    assert(sbfm.kind == DEC_SBFM && sbfm.width == 64u && sbfm.aux == 0u && sbfm.aux2 == 7u);
    const DecInsn ubfm = must_decode(0x53027C20u);
    assert(ubfm.kind == DEC_UBFM && ubfm.width == 32u && ubfm.aux == 2u && ubfm.aux2 == 31u);
  }
}

static void test_system_pac_trap_nop() {
  // MRS X0, TPIDR_EL0 & MSR TPIDR_EL0, X0
  {
    const DecInsn mrs = must_decode(0xD53BD040u);
    assert(mrs.kind == DEC_MRS && mrs.rd == 0u && mrs.width == 64u && mrs.imm_u == 0xDE82ULL);
    const DecInsn msr = must_decode(0xD51BD040u);
    assert(msr.kind == DEC_MSR && msr.rd == 0u && msr.width == 64u && msr.imm_u == 0xDE82ULL);
  }
  // PACIASP / AUTIASP / RETAA / RETAB / BRAA / BLRAA / XPACI
  {
    assert(must_decode(0xD503233Fu).subop == PAC_PACIASP);
    assert(must_decode(0xD50323BFu).subop == PAC_AUTIASP);
    assert(must_decode(0xD65F0BFFu).subop == PAC_RETAA);
    assert(must_decode(0xD65F0FFFu).subop == PAC_RETAB);
    const DecInsn braa = must_decode(0xD71F0822u);
    assert(braa.kind == DEC_PAC && braa.subop == PAC_BRAA && braa.rn == 1u && braa.rm == 2u && (braa.flags & DEC_FLAG_TAILCALL));
    const DecInsn blraa = must_decode(0xD73F0822u);
    assert(blraa.kind == DEC_PAC && blraa.subop == PAC_BLRAA && blraa.rn == 1u && blraa.rm == 2u && (blraa.flags & DEC_FLAG_TAILCALL) == 0u);
    const DecInsn xpaci = must_decode(0xDAC143E0u);
    assert(xpaci.kind == DEC_PAC && xpaci.subop == PAC_XPACI && xpaci.rd == 0u);
  }
  // BRK #1 / UDF #0x1234 / NOP
  {
    const DecInsn brk = must_decode(0xD4200020u);
    assert(brk.kind == DEC_TRAP && brk.subop == TRAP_BRK && brk.imm_u == 1ULL);
    const DecInsn udf = must_decode(0x00001234u);
    assert(udf.kind == DEC_TRAP && udf.subop == TRAP_UDF && udf.imm_u == 0x1234ULL);
    const DecInsn nop = must_decode(0xD503201Fu);
    assert(nop.kind == DEC_NOP);
  }
}

static void test_fail_closed_invalid() {
  must_reject(0xFFFFFFFFu);  // unallocated all-ones
  must_reject(0xDEADBEEFu);  // unallocated random
  {
    const DecInsn d_prfm1 = must_decode(0xF9800000u);  // PRFM (unsigned offset) -> DEC_NOP
    assert(d_prfm1.kind == DEC_NOP);
    const DecInsn d_prfm2 = must_decode(0xD8000000u);  // PRFM (literal) -> DEC_NOP
    assert(d_prfm2.kind == DEC_NOP);
    const DecInsn d_fcvtau = must_decode(0x1E650003u);  // FCVTAU w3, d0
    assert(d_fcvtau.kind == DEC_FP_CVT_INT);
    assert(d_fcvtau.subop == FP_FCVTZU);
    assert(d_fcvtau.rd == 3u && d_fcvtau.rn == 0u && d_fcvtau.width == 32u);
  }
  must_reject(0x1EA22820u);  // FP FADD with invalid ftype=2
  must_reject(0x1E229820u);  // FP 2-src unallocated opcode=9
  must_reject(0x1E224020u);  // FCVT S->S (same type invalid)
  must_reject(0x0EE28420u);  // SIMD ADD with Q=0, size=3 (invalid 1D)
  must_reject(0x4E000C20u);  // SIMD DUP with imm5=0 (invalid)
  must_reject(0x5AC00C20u);  // REV 32-bit with opcode=3 (invalid)
  must_reject(0xE9400440u);  // LDP with opc=3 (unallocated)
  must_reject(0xB8219040u);  // Atomic SWP with opc!=0 (unallocated)
  {
    const DecInsn d_and_sp1 = must_decode(0x1200001Fu);  // AND wsp, w0, #1
    assert(d_and_sp1.kind == DEC_LOGIC_IMM);
    assert(d_and_sp1.rd == 31u && (d_and_sp1.flags & DEC_FLAG_USES_SP) != 0u);
    const DecInsn d_and_sp2 = must_decode(0x927CEDFFu);  // AND sp, x15, #-16
    assert(d_and_sp2.kind == DEC_LOGIC_IMM);
    assert(d_and_sp2.rd == 31u && d_and_sp2.rn == 15u && (d_and_sp2.flags & DEC_FLAG_USES_SP) != 0u);
  }
  must_reject(0x0E62D420u);  // SIMD FADD with Q=0, sz=1 (invalid 1D)
  // Null output pointer & address overflow fail-closed
  assert(!decode_arm64_word(0xD503201Fu, kBase, kBase, kWords, nullptr));
  DecInsn overflow_d{};
  assert(!decode_arm64_word(0xD503201Fu, UINT64_MAX - 2ULL, UINT64_MAX - 2ULL, 4u, &overflow_d));
  assert(overflow_d.kind == DEC_INVALID);
  g_test_count += 2u;
}


static void test_scalar_advsimd_fabd_and_cvt() {
  // Scalar AdvSIMD FABD: S (32-bit) and D (64-bit)
  {
    const DecInsn d = must_decode(0x7EA1D441u);  // fabd s1, s2, s1 (he-000-O2)
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_FABD && d.width == 32u);
    assert(d.vec_subview == VEC_SUB_S && d.rd == 1u && d.rn == 2u && d.rm == 1u);
    assert((d.flags & DEC_FLAG_FP_SIMD) != 0u);
  }
  {
    const DecInsn d = must_decode(0x7EA2D421u);  // fabd s1, s1, s2 (he-004-O2)
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_FABD && d.width == 32u);
    assert(d.rd == 1u && d.rn == 1u && d.rm == 2u);
  }
  {
    const DecInsn d = must_decode(0x7EA0D420u);  // fabd s0, s1, s0 (he-020-O2)
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_FABD && d.width == 32u);
    assert(d.rd == 0u && d.rn == 1u && d.rm == 0u);
  }
  {
    const DecInsn d = must_decode(0x7EE0D420u);  // fabd d0, d1, d0
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_FABD && d.width == 64u);
    assert(d.vec_subview == VEC_SUB_D && d.rd == 0u && d.rn == 1u && d.rm == 0u);
  }
  must_reject(0x5EA1D441u);  // U=0 in scalar three-same FABD slot is unallocated

  // Scalar AdvSIMD SCVTF / UCVTF (vector-register to vector-register)
  {
    const DecInsn d = must_decode(0x5E21D800u);  // scvtf s0, s0 (he-002-O0, he-004-O0)
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_SCVTF_VEC && d.width == 32u && d.aux == 32u);
    assert(d.vec_subview == VEC_SUB_S && d.rd == 0u && d.rn == 0u);
    assert((d.flags & (DEC_FLAG_FP_SIMD | DEC_FLAG_SIGNED)) == (DEC_FLAG_FP_SIMD | DEC_FLAG_SIGNED));
  }
  {
    const DecInsn d = must_decode(0x5E21D821u);  // scvtf s1, s1 (he-002-O2)
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_SCVTF_VEC && d.width == 32u && d.rd == 1u && d.rn == 1u);
  }
  {
    const DecInsn d = must_decode(0x5E61D820u);  // scvtf d0, d1
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_SCVTF_VEC && d.width == 64u && d.aux == 64u);
    assert(d.vec_subview == VEC_SUB_D && d.rd == 0u && d.rn == 1u);
  }
  {
    const DecInsn d = must_decode(0x7E21D800u);  // ucvtf s0, s0
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_UCVTF_VEC && d.width == 32u && d.aux == 32u);
    assert((d.flags & DEC_FLAG_SIGNED) == 0u);
  }
  {
    const DecInsn d = must_decode(0x7E61D843u);  // ucvtf d3, d2
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_UCVTF_VEC && d.width == 64u && d.rd == 3u && d.rn == 2u);
  }

  // Scalar AdvSIMD FCVTZS / FCVTZU (vector-register to vector-register)
  {
    const DecInsn d = must_decode(0x5EA1B800u);  // fcvtzs s0, s0 (he-002-O0)
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZS_VEC && d.width == 32u && d.aux == 32u);
    assert(d.vec_subview == VEC_SUB_S && d.rd == 0u && d.rn == 0u);
    assert((d.flags & (DEC_FLAG_FP_SIMD | DEC_FLAG_SIGNED)) == (DEC_FLAG_FP_SIMD | DEC_FLAG_SIGNED));
  }
  {
    const DecInsn d = must_decode(0x5EA1B801u);  // fcvtzs s1, s0 (he-002-O2)
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZS_VEC && d.width == 32u && d.rd == 1u && d.rn == 0u);
  }
  {
    const DecInsn d = must_decode(0x5EE1B820u);  // fcvtzs d0, d1
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZS_VEC && d.width == 64u && d.aux == 64u);
    assert(d.vec_subview == VEC_SUB_D && d.rd == 0u && d.rn == 1u);
  }
  {
    const DecInsn d = must_decode(0x7EA1B800u);  // fcvtzu s0, s0
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZU_VEC && d.width == 32u && d.aux == 32u);
    assert((d.flags & DEC_FLAG_SIGNED) == 0u);
  }
  {
    const DecInsn d = must_decode(0x7EE1B843u);  // fcvtzu d3, d2
    assert(d.kind == DEC_FP_CVT_INT && d.subop == FP_FCVTZU_VEC && d.width == 64u && d.rd == 3u && d.rn == 2u);
  }
  must_reject(0x5E21C800u);  // FRECPE (bit 12=0), must not match SCVTF_VEC
  must_reject(0x5EA1A800u);  // bit 12=0, must not match FCVTZS_VEC

  // AdvSIMD MOVI #0 (FP zero idioms: 2S, 4S, 1D, 2D, 16B)
  {
    const DecInsn d2s = must_decode(0x0F000401u);  // movi v1.2s, #0x0
    assert(d2s.kind == DEC_SIMD_MOVI && d2s.vec_arrangement == ARR_2S && d2s.imm_u == 0ULL && d2s.rd == 1u);
    const DecInsn d4s = must_decode(0x4F000400u);  // movi v0.4s, #0x0
    assert(d4s.kind == DEC_SIMD_MOVI && d4s.vec_arrangement == ARR_4S && d4s.imm_u == 0ULL && d4s.rd == 0u);
    const DecInsn d1d = must_decode(0x2F00E400u);  // movi d0, #0x0
    assert(d1d.kind == DEC_SIMD_MOVI && d1d.vec_arrangement == ARR_1D && d1d.imm_u == 0ULL && d1d.rd == 0u);
    const DecInsn d2d = must_decode(0x6F00E402u);  // movi v2.2d, #0x0
    assert(d2d.kind == DEC_SIMD_MOVI && d2d.vec_arrangement == ARR_2D && d2d.imm_u == 0ULL && d2d.rd == 2u);
    const DecInsn d16b = must_decode(0x4F00E403u); // movi v3.16b, #0x0
    assert(d16b.kind == DEC_SIMD_MOVI && d16b.vec_arrangement == ARR_16B && d16b.imm_u == 0ULL && d16b.rd == 3u);
  }
}

static void test_advsimd_copy_reserved_sizes() {
  const auto check = [](uint32_t word, bool expected) {
    DecInsn d{};
    const bool got = decode_arm64_word(word, kBase, kBase, kWords, &d);
    if (got != expected || (got && d.kind != DEC_SIMD_LANE && d.kind != DEC_SIMD_UMOV &&
                            d.kind != DEC_SIMD_INS_GP && d.kind != DEC_SIMD_INS_ELEM)) {
      std::fprintf(stderr, "unexpected AdvSIMD copy classification: %08x\n", word);
      std::abort();
    }
    ++g_test_count;
  };
  for (uint32_t word : {0x6E006441u, 0x6E106441u, 0x4E001D20u, 0x0E083C08u, 0x4E0C3C08u})
    check(word, false);
  for (uint32_t word : {0x6E0C6441u, 0x6E0C6C41u, 0x4E0A1D20u, 0x4E083C08u, 0x0E0C3C08u})
    check(word, true);
}

static void test_rescued_decode_fields() {
  const DecInsn cc = must_decode(0xFA490140u);
  const DecInsn cm = must_decode(0x3A451824u);
  const DecInsn um = must_decode(0x0E0C3C08u);
  const DecInsn ins = must_decode(0x4E0A1D20u);
  const DecInsn ie = must_decode(0x6E0C6441u);
  const DecInsn ie_ignored_bits = must_decode(0x6E0C6C41u);
  const DecInsn upper_in = must_decode(0x9EAF00A0u);
  const DecInsn upper_out = must_decode(0x9EAE0066u);
  if (cc.kind != DEC_CCMP_REG || cc.width != 64u || cc.rn != 10u || cc.rm != 9u ||
      cc.subop != 0u || cc.aux != 0u ||
      cm.kind != DEC_CCMP_IMM || cm.width != 32u || cm.imm_u != 5u ||
      cm.subop != 1u || cm.aux != 4u || !(cm.flags & DEC_FLAG_INVERT_RM) ||
      um.kind != DEC_SIMD_UMOV || um.aux != 32u || um.aux2 != 32u ||
      ins.kind != DEC_SIMD_INS_GP || ins.aux != 16u || ins.aux2 != 32u ||
      ie.kind != DEC_SIMD_INS_ELEM || ie.aux != 32u || ie.aux2 != 32u || ie.imm_u != 96u ||
      ie_ignored_bits.imm_u != ie.imm_u ||
      upper_in.kind != DEC_SIMD_INS_GP || upper_in.aux2 != 64u || upper_in.rn != 5u ||
      upper_out.kind != DEC_SIMD_UMOV || upper_out.aux2 != 64u || upper_out.rn != 3u)
    std::abort();
  must_reject(0xFA490150u);
}

static void test_barrier_decode() {
  const DecInsn dmb = must_decode(0xD50339BFu);
  const DecInsn dsb = must_decode(0xD5033F9Fu);
  const DecInsn isb = must_decode(0xD5033FDFu);
  if (dmb.kind != DEC_BARRIER || dmb.subop != 1u || dmb.aux != 9u ||
      dsb.kind != DEC_BARRIER || dsb.subop != 0u || dsb.aux != 15u ||
      isb.kind != DEC_BARRIER || isb.subop != 2u || isb.aux != 15u) std::abort();
}

static void test_fixed_point_inverse_decode() {
  const DecInsn s = must_decode(0x1E18E000u);
  const DecInsn u = must_decode(0x9E598000u);
  const DecInsn edge = must_decode(0x9E580000u);
  if (s.kind != DEC_FP_CVT_INT || s.subop != FP_FCVTZS || s.width != 32u ||
      s.aux != 32u || s.imm_u != 8u ||
      u.kind != DEC_FP_CVT_INT || u.subop != FP_FCVTZU || u.width != 64u ||
      u.aux != 64u || u.imm_u != 32u ||
      edge.kind != DEC_FP_CVT_INT || edge.subop != FP_FCVTZS ||
      edge.imm_u != 64u) std::abort();
  must_reject(0x1E184000u);
}

// ARM64-MEM-003/007, ARM64-R2D3-002, ARM64-R3D3-001. Verify actual
// IR operands separately from eligibility to generate SSA.
static void test_extended_decoding() {
  const struct { uint32_t word; DecKind kind; } cases[] = {
    {0xf8bfc020, DEC_RCPC_LOAD}, {0x38bfc020, DEC_RCPC_LOAD},
    {0xd9c009e3, DEC_RCPC_LOAD}, {0xd9408020, DEC_RCPC_LOAD},
    {0x99800020, DEC_RCPC_LOAD}, {0x19000020, DEC_RCPC_STORE},
    {0x69000440, DEC_STGP}, {0x69bf0fe2, DEC_STGP},
    {0x08207c42, DEC_CASP}, {0x4860fc42, DEC_CASP},
    {0xd50f9643, DEC_SYS}, {0xd52a6525, DEC_SYSL},
  };
  for (auto& ex : cases) {
    auto d = must_decode(ex.word);
    assert(d.kind == ex.kind && d.rn == (ex.kind == DEC_SYS || ex.kind == DEC_SYSL ? 0u : (ex.word >> 5) & 31u));
    assert(d.rd == (ex.word & 31));
    assert(!decode_arm64_for_lifting(ex.word, kBase, kBase, 1, &d));
    assert(d.kind == DEC_INVALID && d.pc == kBase && d.target_idx == kInvalidTargetIdx);
  }
  auto d = must_decode(0xd9c009e3);
  assert(d.addr_mode == ADDR_POST_INDEX && d.imm_s == 8 && d.width == 64 && d.flags == DEC_FLAG_ACQUIRE);
  d = must_decode(0x99800020);
  assert(d.aux == 4 && d.width == 64 && d.flags == (DEC_FLAG_SIGNED | DEC_FLAG_ACQUIRE));
  d = must_decode(0x19000020);
  assert(d.addr_mode == ADDR_UNSCALED && d.aux == 1 && d.flags == DEC_FLAG_RELEASE);
  d = must_decode(0x69bf0fe2);
  assert(d.imm_s == -32 && d.width == 64 && d.rm == 3 && d.addr_mode == ADDR_PRE_INDEX);
  d = must_decode(0x4860fc42);
  assert(d.aux == 8 && d.ra == 0 && d.flags == (DEC_FLAG_ACQUIRE | DEC_FLAG_RELEASE));
  must_reject(0xf8201c20); // PR #9993 B6, authentication requires explicit IR
  must_reject(0xf8a00c20);
  for (uint32_t w : {0xd5034fdfu, 0xd50340ffu, 0xd50041bfu, 0xd500419fu, 0xd503415fu, 0xd503413fu,
                     0xd500417fu, 0xd503419fu, 0xd501411fu, 0xd501431fu, 0xd503437fu, 0xd503457fu, 0xd503477fu}) {
    d = must_decode(w);
    assert(d.kind == DEC_MSR_IMM && d.imm_u == ((w >> 8) & 15));
    assert(!decode_arm64_for_lifting(w, kBase, kBase, 1, &d));
  }
  assert(decode_arm64_for_lifting(0xd53bd040, kBase, kBase, 1, &d) && d.kind == DEC_MRS);
  assert(decode_arm64_for_lifting(0xd5192384, kBase, kBase, 1, &d) && d.kind == DEC_MSR);
  for (uint32_t w : {0x087f0440u, 0x08200440u, 0x08217c02u, 0x08207c01u, 0x68000440u,
                     0xd9c00800u, 0xf8200c00u, 0xd501441fu, 0xd5034fdeu, 0x38bec020u})
    must_reject(w);
  for (uint32_t op = 0; op < 9; ++op) {
    const uint32_t w = 0xf8a00020u | op << 12;
    assert(must_decode(w).flags == DEC_FLAG_ACQUIRE);
    assert(must_decode(w | 31).flags == 0);
    assert(must_decode(w | 0x40001f).flags == DEC_FLAG_RELEASE);
  }
  assert(must_decode(0xc8ff7c20).flags == DEC_FLAG_ACQUIRE); // CASA uses different fields
}

int main() {
  test_extended_decoding();
  test_rescued_decode_fields();
  test_barrier_decode();
  test_fixed_point_inverse_decode();
  test_advsimd_copy_reserved_sizes();
  test_ir_core_definitions();
  test_calls_branches_and_tailcalls();
  test_scalar_multiply_high_requires_canonical_ra();
  test_adr_adrp_and_ldr_literal();
  test_memory_load_store_nonstack_and_fp_simd();
  test_atomics();
  test_fp_scalar();
  test_simd_basic();
  test_bit_manipulation();
  test_system_pac_trap_nop();
  test_fail_closed_invalid();
  test_scalar_advsimd_fabd_and_cvt();
  std::printf("test_arm64_ir_decode_native: PASS (%u checks)\n", g_test_count);
  return 0;
}
