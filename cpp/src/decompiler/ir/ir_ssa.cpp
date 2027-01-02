#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/arm64_callee_reads.hpp"

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/ir_sp_analysis.hpp"
#include "decompiler/user_context.hpp"
#include "hex_core/arena.hpp"
#include "hex_core/types.hpp"

namespace hex::decompiler::ir {

namespace {

static inline uint64_t mask_width(uint64_t v, uint8_t width) {
  if (width == 8u) return v & 0xFFULL;
  if (width == 16u) return v & 0xFFFFULL;
  if (width == 32u) return v & 0xFFFFFFFFULL;
  return v;
}

static inline uint64_t fp_sign_bit_mask(uint8_t width) {
  if (width == 16u) return 1ULL << 15u;
  if (width == 32u) return 1ULL << 31u;
  if (width == 64u) return 1ULL << 63u;
  return 0ULL;
}

static inline bool is_pac_terminator(const DecInsn& d) {
  if (d.kind != DEC_PAC) return false;
  return d.subop == PAC_RETAA || d.subop == PAC_RETAB ||
         d.subop == PAC_BRAA || d.subop == PAC_BRAB || d.subop == PAC_BRAAZ || d.subop == PAC_BRABZ;
}

static inline bool is_pac_call(const DecInsn& d) {
  if (d.kind != DEC_PAC) return false;
  return d.subop == PAC_BLRAA || d.subop == PAC_BLRAB || d.subop == PAC_BLRAAZ || d.subop == PAC_BLRABZ;
}

static inline bool is_block_terminator(const DecInsn& d) {
  switch (d.kind) {
    case DEC_B:
    case DEC_B_TAIL:
    case DEC_B_COND:
    case DEC_CBZ:
    case DEC_CBNZ:
    case DEC_TBZ:
    case DEC_TBNZ:
    case DEC_BR:
    case DEC_RET:
    case DEC_TRAP:
      return true;
    case DEC_PAC:
      return is_pac_terminator(d);
    default:
      return false;
  }
}


static inline bool is_noreturn_bl(const SsaBuildOptions& opts, const DecInsn& d) {
  return d.kind == DEC_BL && opts.is_noreturn_target != nullptr &&
         opts.is_noreturn_target(opts.is_noreturn_user, d.target_addr);
}

static inline const SsaSwitchHint* find_switch_hint(const SsaBuildOptions& opts, uint32_t word_idx) {
  if (!opts.switch_hints || opts.switch_hint_count == 0u) return nullptr;
  for (uint32_t i = 0u; i < opts.switch_hint_count; ++i) {
    if (opts.switch_hints[i].br_word_idx == word_idx) {
      return &opts.switch_hints[i];
    }
  }
  return nullptr;
}

static inline bool is_cond_branch_kind(DecKind k) {
  return k == DEC_B_COND || k == DEC_CBZ || k == DEC_CBNZ || k == DEC_TBZ || k == DEC_TBNZ;
}

static inline bool insn_writes_gp_reg_listed(const DecInsn& d, uint8_t reg) {
  if (reg >= 31u) return false;
  // FP/SIMD-to-GP transfers and conversions set DEC_FLAG_FP_SIMD yet overwrite GP rd.
  if (d.kind == DEC_FP_MOV && d.subop == FP_MOV_TO_GP) return d.rd == reg;
  if (d.kind == DEC_FP_CVT_INT) {
    if (d.subop == FP_SCVTF || d.subop == FP_UCVTF || d.subop >= FP_SCVTF_VEC) {
      return false;
    }
    return d.rd == reg;
  }
  if (d.kind == DEC_SIMD_UMOV || d.kind == DEC_SIMD_SMOV) {
    return d.rd == reg;
  }
  if ((d.flags & DEC_FLAG_FP_SIMD) != 0u) return false;
  switch (d.kind) {
    case DEC_ADD_IMM:
    case DEC_SUB_IMM:
    case DEC_ADD_REG:
    case DEC_SUB_REG:
    case DEC_ADD_EXT:
    case DEC_SUB_EXT:
    case DEC_MADD:
    case DEC_MSUB:
    case DEC_SMADDL:
    case DEC_SMSUBL:
    case DEC_UMADDL:
    case DEC_UMSUBL:
    case DEC_SMULH:
    case DEC_UMULH:
    case DEC_UDIV:
    case DEC_SDIV:
    case DEC_LOGIC_IMM:
    case DEC_LOGIC_REG:
    case DEC_SHIFTV:
    case DEC_UBFM:
    case DEC_SBFM:
    case DEC_BFM:
    case DEC_EXTR:
    case DEC_BITOP:
    case DEC_MOVZ:
    case DEC_MOVN:
    case DEC_MOVK:
    case DEC_COND_SEL:
    case DEC_ADR:
    case DEC_ADRP:
    case DEC_LDR_LIT:
    case DEC_MEM_LOAD:
    case DEC_MRS:
    case DEC_FP_FROM_SP:
    case DEC_SP_FROM_FP:
      return d.rd == reg;
    case DEC_LDP:
      return d.rd == reg || d.rm == reg;
    default:
      return false;
  }
}

// Every caller scans backwards for the reaching definition of a GP register,
// so an instruction must count as a write unless it provably leaves every X
// register unchanged. An unlisted writer (FMOV X8,D0; UMOV; FCVTZS; a load
// or store with base writeback) must stop the scan, not be skipped.
static inline bool insn_writes_gp_reg(const DecInsn& d, uint8_t reg) {
  if (reg >= 31u) return false;
  // A call (BL, BLR, BLRAA/BLRAB[Z]) writes LR and may change every
  // AAPCS64 caller-saved register X0-X18. X19-X29 are callee-saved.
  if (d.kind == DEC_BL || d.kind == DEC_BLR || is_pac_call(d)) return reg <= 18u || reg == 30u;
  switch (d.kind) {
    case DEC_SVC:
      // The kernel returns results in X0/X1; treat every caller-saved
      // register as possibly changed rather than rely on one OS's contract.
      return reg <= 18u;
    case DEC_PAC:
      // PACIASP/AUTIASP/PACIBSP/AUTIBSP/XPACLRI sign, authenticate or strip
      // X30 in place; their encodings carry no register field.
      if (d.subop == PAC_PACIASP || d.subop == PAC_AUTIASP || d.subop == PAC_PACIBSP ||
          d.subop == PAC_AUTIBSP || d.subop == PAC_XPACLRI) {
        return reg == 30u;
      }
      // XPACI/XPACD, PAC*/AUT* Xd,Xn (and the X17/X30 HINT forms), PACGA.
      if (d.subop == PAC_XPACI || d.subop == PAC_XPACD || d.subop == PAC_DATA ||
          d.subop == PAC_DATA_Z || d.subop == PAC_GA) {
        return d.rd == reg;
      }
      // RETAA/RETAB/BRAA/BRAB[Z] write no register.
      return false;
    case DEC_LDR_LIT:
      // LDR St/Dt/Qt, label writes a V register.
      return (d.flags & DEC_FLAG_FP_SIMD) == 0u && d.rd == reg;
    case DEC_FP_MOV:
      // FMOV Xd/Wd, Dn/Sn/Hn writes a GP register; every other form writes V.
      return d.subop == FP_MOV_TO_GP && d.rd == reg;
    case DEC_FP_CVT_INT:
      // SCVTF/UCVTF (scalar or vector) write V; FCVTZS/FCVTZU scalar write
      // the GP destination.
      if (d.subop == FP_SCVTF || d.subop == FP_UCVTF || d.subop >= FP_SCVTF_VEC) return false;
      return d.rd == reg;
    case DEC_SIMD_LANE:
      // Only UMOV/MOV Xd, Vn.D[i] leaves the vector file.
      return d.subop == SIMD_LANE_UMOV && d.rd == reg;
    case DEC_SIMD_SMOV:
    case DEC_SIMD_UMOV:
      return d.rd == reg;
    case DEC_NEON_OPAQUE: {
      // The raw word is kept in imm_u. Structure loads/stores write back
      // their base only in the post-index class (bit 23); the AdvSIMD copy
      // class writes a GP register only for UMOV (imm4=0111) / SMOV (0101).
      const uint32_t w = static_cast<uint32_t>(d.imm_u);
      if ((w & 0xBE000000u) == 0x0C000000u) return ((w >> 23u) & 1u) != 0u && d.rn == reg;
      if ((w & 0x9FE08400u) == 0x0E000400u) {
        const uint32_t imm5 = (w >> 10u) & 0x1Fu;
        return (imm5 == 0x0Fu || imm5 == 0x0Bu) && d.rd == reg;
      }
      return false;
    }
    case DEC_MEM_STORE:
    case DEC_STP:
    case DEC_MEM_LOAD:
    case DEC_LDP:
    case DEC_SIMD_STRUCT_LDST: {
      const bool writeback = d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX;
      if (writeback && d.rn == reg) return true;
      // Apart from base writeback, stores write no X register, and LD1..LD4
      // and FP/SIMD loads write only V registers.
      if (d.kind == DEC_MEM_STORE || d.kind == DEC_STP || d.kind == DEC_SIMD_STRUCT_LDST) return false;
      return insn_writes_gp_reg_listed(d, reg);
    }
    // Conditional branches read Rt (stored in rd), but do not write GP.
    case DEC_B:
    case DEC_B_TAIL:
    case DEC_B_COND:
    case DEC_CBZ:
    case DEC_CBNZ:
    case DEC_TBZ:
    case DEC_TBNZ:
    case DEC_BR:
    case DEC_RET:
    // BRK/UDF decode no register (rd stays 0) and write nothing. Guard
    // (PR #10016, regression test_ir_ssa_gp_write_native "brk #1"/"udf #1").
    case DEC_TRAP:
    case DEC_NOP:
    case DEC_CCMP_REG:
    case DEC_CCMP_IMM:
    case DEC_FP_CMP:
    case DEC_FP_CCMP:
    case DEC_BARRIER:
    case DEC_MSR:
    case DEC_CLREX:
    // FP/SIMD operations whose destination is a V register.
    case DEC_FP_BINOP:
    case DEC_FP_MADD:
    case DEC_FP_UNOP:
    case DEC_FP_CVT:
    case DEC_FP_CSEL:
    case DEC_SIMD_BINOP:
    case DEC_SIMD_DUP:
    case DEC_SIMD_MOVI:
    case DEC_SIMD_FP_UNOP:
    case DEC_SIMD_FP_ELEM:
    case DEC_SIMD_UNOP:
    case DEC_SIMD_INS_GP:
    case DEC_SIMD_INS_ELEM:
    case DEC_SIMD_TBL:
    case DEC_SIMD_TAIL:
      return false;
    case DEC_ATOMIC_LDXR:
      // LDXR/LDAXR/LDAR write Rt; LDXP/LDAXP also write Rt2 (rm).
      return d.rd == reg ||
             ((d.subop == ATOMIC_LDXP || d.subop == ATOMIC_LDAXP) && d.rm == reg);
    case DEC_ATOMIC_STXR:
      // STXR/STLXR/STXP/STLXP write the status register Ws (ra); STLR
      // writes nothing.
      return d.subop != ATOMIC_STLR && d.ra == reg;
    case DEC_ATOMIC_RMW:
    case DEC_ATOMIC_SWP:
      // LD<op>/SWP write the old value to Rt; ST<op> is Rt = XZR.
      return d.rd == reg;
    case DEC_ATOMIC_CAS:
      // Guard (PR #10016, regression test_ir_ssa_gp_write_native
      // "cas x5, x3, [x4]"): only x5 is written; counting Rt/x0 too made
      // unrelated constants unresolvable.
      // CAS writes the old memory value to Rs (ra); Rt is only read. CASP is
      // not decoded (it fails the pair-exclusive size check), so no pair
      // register needs counting here.
      return d.ra == reg;
    default:
      // Listed GP writers, plus any other instruction that names this register
      // as its destination (ADC/SBC, and any kind added later).
      return insn_writes_gp_reg_listed(d, reg) || d.rd == reg;
  }
}

// Guard (PR #10016, regression test_ir_decompile_native
// test_indirect_branch_to_local_page_address "AND with XZR is not a MOV" and
// "local ADR through MOV"): `adr x10,L; and x9,xzr,x10,lsr #0; br x9` was
// rendered as `goto L` (x9 is 0), and `mov x9,x10; br x9` was not resolved.
// MOV Xd, Xm is ORR Xd, XZR, Xm with a zero shift amount. The logical
// subop packs opc << 2 | shift, so ORR is opc 1 whatever the shift type;
// AND (opc 0), EOR (opc 2) and the inverted forms are not copies.
static bool is_mov_x_reg(const DecInsn& d) {
  return d.kind == DEC_LOGIC_REG && d.width == 64u && (d.subop >> 2u) == 1u && d.rn == 31u &&
         d.aux == 0u && (d.flags & DEC_FLAG_INVERT_RM) == 0u;
}

static bool resolve_straight_line_const_gp(const DecInsn* dec,
                                           const uint8_t* is_branch_target,
                                           uint32_t word_count,
                                           uint32_t up_to,
                                           uint8_t reg,
                                           uint32_t depth,
                                           uint64_t* out_val) {
  if (reg >= 31u || depth > 12u || up_to > word_count) return false;
  // The instruction being resolved can itself be a control-flow join.
  // A preceding lexical definition does not dominate that join.
  if (up_to < word_count && is_branch_target[up_to]) return false;
  for (uint32_t idx = up_to; idx > 0u; --idx) {
    const uint32_t k = idx - 1u;
    const DecInsn& dk = dec[k];
    if (is_block_terminator(dk) || dk.kind == DEC_BL || dk.kind == DEC_BLR) {
      return false;
    }
    if (insn_writes_gp_reg(dk, reg)) {
      if (dk.kind == DEC_ADR || dk.kind == DEC_ADRP) {
        *out_val = dk.target_addr;
        return true;
      }
      // Guard (PR #10016, regression test_ir_ssa_call_abi_native Item 6 and
      // test_ir_decompile_native test_indirect_branch_to_local_page_address):
      // `movz x16, #0x1, lsl #16; br x16` must target 0x10000, not 0x1.
      if (dk.kind == DEC_MOVZ || dk.kind == DEC_MOVN || dk.kind == DEC_MOVK) {
        // imm16 is shifted by hw*16 (hw in aux). A W destination writes the
        // low 32 bits and zeroes bits 32..63 of the X register.
        if (dk.width != 32u && dk.width != 64u) return false;
        if (dk.aux >= dk.width / 16u || dk.imm_u > 0xFFFFu) return false;
        const uint32_t sh = static_cast<uint32_t>(dk.aux) * 16u;
        const uint64_t mask = dk.width == 32u ? 0xFFFFFFFFULL : ~0ULL;
        const uint64_t field = dk.imm_u << sh;
        uint64_t v = 0ULL;
        if (dk.kind == DEC_MOVZ) {
          v = field;
        } else if (dk.kind == DEC_MOVN) {
          v = ~field;
        } else {
          // MOVK keeps the other bits of the same register's reaching value.
          uint64_t prev = 0ULL;
          if (!resolve_straight_line_const_gp(dec, is_branch_target, word_count, k, reg, depth + 1u, &prev)) {
            return false;
          }
          v = (prev & ~(0xFFFFULL << sh)) | field;
        }
        *out_val = v & mask;
        return true;
      }
      if (dk.kind == DEC_LOGIC_IMM && dk.subop <= 3u && (dk.width == 32u || dk.width == 64u)) {
        // AND/ORR/EOR/ANDS Rd, Rn, #bitmask. Rn = 31 is XZR here (MOV
        // bitmask immediate is ORR with XZR). A W result zero-extends.
        const uint64_t mask = dk.width == 32u ? 0xFFFFFFFFULL : ~0ULL;
        uint64_t src = 0ULL;
        if (dk.rn != 31u &&
            !resolve_straight_line_const_gp(dec, is_branch_target, word_count, k, dk.rn, depth + 1u, &src)) {
          return false;
        }
        const uint64_t imm = dk.imm_u & mask;
        const uint64_t v = dk.subop == 1u ? (src | imm) : dk.subop == 2u ? (src ^ imm) : (src & imm);
        *out_val = v & mask;
        return true;
      }
      if (dk.kind == DEC_ADD_IMM && dk.width == 64u && (dk.flags & DEC_FLAG_USES_SP) == 0u) {
        uint64_t base = 0ULL;
        if (!resolve_straight_line_const_gp(dec, is_branch_target, word_count, k, dk.rn, depth + 1u, &base)) {
          return false;
        }
        *out_val = base + dk.imm_u;
        return true;
      }
      if (is_mov_x_reg(dk)) {
        return resolve_straight_line_const_gp(dec, is_branch_target, word_count, k, dk.rm, depth + 1u, out_val);
      }
      if (dk.kind == DEC_ADD_REG && dk.width == 64u && dk.subop == 0u && dk.aux == 0u) {
        uint64_t v0 = 0ULL, v1 = 0ULL;
        if (resolve_straight_line_const_gp(dec, is_branch_target, word_count, k, dk.rn, depth + 1u, &v0) &&
            resolve_straight_line_const_gp(dec, is_branch_target, word_count, k, dk.rm, depth + 1u, &v1)) {
          *out_val = v0 + v1;
          return true;
        }
        return false;
      }
      return false;
    }
    if (is_branch_target[k]) return false;
  }
  return false;
}

static bool read_target_bytes(const uint32_t* words,
                              uint64_t base_addr,
                              uint32_t word_count,
                              const SsaBuildOptions& opts,
                              uint64_t addr,
                              uint32_t size,
                              uint8_t* out_bytes) {
  if (size == 0u || size > 8u) return false;
  const uint64_t code_bytes = static_cast<uint64_t>(word_count) * 4ULL;
  if (base_addr <= UINT64_MAX - code_bytes &&
      addr >= base_addr &&
      addr < base_addr + code_bytes &&
      size <= (base_addr + code_bytes) - addr) {
    const uint64_t off = addr - base_addr;
    for (uint32_t b = 0u; b < size; ++b) {
      const uint64_t boff = off + b;
      const uint32_t w = words[boff >> 2u];
      out_bytes[b] = static_cast<uint8_t>((w >> ((boff & 3ULL) * 8ULL)) & 0xFFu);
    }
    return true;
  }
  if (opts.read_mem) {
    return opts.read_mem(opts.read_mem_user, addr, size, out_bytes);
  }
  return false;
}

static bool lookup_swift_vwt_witness(uint64_t off,
                                     uint8_t* out_argc,
                                     bool* out_void,
                                     uint8_t* out_ret_bits) {
  switch (off) {
    case 0x00ULL: // initializeBufferWithCopyOfBuffer(dest, src, self) -> ptr
    case 0x10ULL: // initializeWithCopy(dest, src, self) -> ptr
    case 0x18ULL: // assignWithCopy(dest, src, self) -> ptr
    case 0x20ULL: // initializeWithTake(dest, src, self) -> ptr
    case 0x28ULL: // assignWithTake(dest, src, self) -> ptr
      if (out_argc) *out_argc = 3u;
      if (out_void) *out_void = false;
      if (out_ret_bits) *out_ret_bits = 64u;
      return true;
    case 0x08ULL: // destroy(value, self) -> void
      if (out_argc) *out_argc = 2u;
      if (out_void) *out_void = true;
      if (out_ret_bits) *out_ret_bits = 64u;
      return true;
    case 0x30ULL: // getEnumTagSinglePayload(enumAddr, emptyCases, self) -> uint32_t
      if (out_argc) *out_argc = 3u;
      if (out_void) *out_void = false;
      if (out_ret_bits) *out_ret_bits = 32u;
      return true;
    case 0x38ULL: // storeEnumTagSinglePayload(enumAddr, whichCase, emptyCases, self) -> void
      if (out_argc) *out_argc = 4u;
      if (out_void) *out_void = true;
      if (out_ret_bits) *out_ret_bits = 64u;
      return true;
    case 0x68ULL: // destructiveInjectEnumTag(enumAddr, tag, self) -> void
      if (out_argc) *out_argc = 3u;
      if (out_void) *out_void = true;
      if (out_ret_bits) *out_ret_bits = 64u;
      return true;
    default:
      return false;
  }
}

static uint32_t follow_ssa_copies_local(const IrInst* insts, uint32_t num_insts, uint32_t id) {
  for (uint32_t hops = 0u; hops < 16u && id < num_insts; ++hops) {
    const IrInst& ins = insts[id];
    if (ins.op == OP_COPY && ins.src0 != kNoVal && ins.src0 < num_insts && ins.src0 != id) {
      id = ins.src0;
    } else {
      break;
    }
  }
  return id;
}

static bool dec_may_clobber_gp(const DecInsn& d, uint8_t reg) {
  if (reg >= 31u) return false;
  switch (d.kind) {
    case DEC_NOP:
    case DEC_BARRIER:
    case DEC_CLREX:
    case DEC_MSR:
    case DEC_MSR_IMM:
    case DEC_FP_CMP:
    case DEC_FP_CCMP:
    case DEC_FP_BINOP:
    case DEC_FP_MADD:
    case DEC_FP_UNOP:
    case DEC_FP_CVT:
    case DEC_FP_CSEL:
    case DEC_SIMD_BINOP:
    case DEC_SIMD_DUP:
    case DEC_SIMD_MOVI:
    case DEC_SIMD_FP_UNOP:
    case DEC_SIMD_FP_ELEM:
    case DEC_SIMD_STRUCT_LDST:
    case DEC_SIMD_UNOP:
    case DEC_SIMD_LANE:
    case DEC_SIMD_TBL:
    case DEC_SIMD_INS_GP:
    case DEC_SIMD_INS_ELEM:
    case DEC_NEON_OPAQUE:
      return false;
    case DEC_MEM_STORE:
    case DEC_STP:
      return (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) && d.rn == reg;
    case DEC_MEM_LOAD:
    case DEC_LDR_LIT:
      if ((d.flags & DEC_FLAG_FP_SIMD) == 0u && d.rd == reg) return true;
      return (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) && d.rn == reg;
    case DEC_LDP:
      if ((d.flags & DEC_FLAG_FP_SIMD) == 0u && (d.rd == reg || d.rm == reg)) return true;
      return (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) && d.rn == reg;
    case DEC_ADD_IMM:
    case DEC_SUB_IMM:
    case DEC_SP_ADD_IMM:
    case DEC_FP_FROM_SP:
    case DEC_SP_FROM_FP:
    case DEC_ADD_REG:
    case DEC_SUB_REG:
    case DEC_ADD_EXT:
    case DEC_SUB_EXT:
    case DEC_MADD:
    case DEC_MSUB:
    case DEC_SMADDL:
    case DEC_SMSUBL:
    case DEC_UMADDL:
    case DEC_UMSUBL:
    case DEC_SMULH:
    case DEC_UMULH:
    case DEC_UDIV:
    case DEC_SDIV:
    case DEC_ADD_CARRY:
    case DEC_LOGIC_IMM:
    case DEC_LOGIC_REG:
    case DEC_SHIFTV:
    case DEC_UBFM:
    case DEC_SBFM:
    case DEC_BFM:
    case DEC_EXTR:
    case DEC_BITOP:
    case DEC_MOVZ:
    case DEC_MOVN:
    case DEC_MOVK:
    case DEC_COND_SEL:
    case DEC_ADR:
    case DEC_ADRP:
    case DEC_FP_MOV:
    case DEC_FP_CVT_INT:
    case DEC_SIMD_SMOV:
    case DEC_SIMD_UMOV:
    case DEC_MRS:
      return d.rd == reg;
    default:
      // Fail closed on calls, PAC, SVC, traps, atomics, and unknown ops.
      return true;
  }
}

static bool dec_may_alias_vwt_mem(const DecInsn& d) {
  switch (d.kind) {
    case DEC_BL:
    case DEC_BLR:
    case DEC_PAC:
    case DEC_SVC:
    case DEC_TRAP:
    case DEC_ATOMIC_LDXR:
    case DEC_ATOMIC_STXR:
    case DEC_ATOMIC_RMW:
    case DEC_ATOMIC_SWP:
    case DEC_ATOMIC_CAS:
    case DEC_RCPC_STORE:
    case DEC_STGP:
    case DEC_CASP:
    case DEC_SYS:
    case DEC_SYSL:
      return true;
    case DEC_MEM_STORE:
    case DEC_STP:
      // Allow SP-relative frame spills; reject stores that could alias VWT/metadata.
      return d.rn != 31u;
    default:
      return false;
  }
}

static bool try_match_swift_vwt_blr(const DecInsn* dec,
                                    uint32_t blk_start,
                                    uint32_t blr_idx,
                                    uint64_t* out_vwt_off,
                                    uint8_t* out_argc,
                                    bool* out_void,
                                    uint8_t* out_ret_bits,
                                    uint8_t* out_meta_reg) {
  if (!dec || blr_idx < blk_start + 2u) return false;
  const DecInsn& blr = dec[blr_idx];
  if (blr.kind != DEC_BLR || blr.subop != BLR_REG || blr.rn != 8u) return false;

  // Step 1: find LDR x8, [xR, #off] with canonical Swift 5+ VWT offset.
  uint32_t fn_idx = kNoVal;
  uint8_t vwt_reg = 31u;
  uint64_t vwt_off = 0ULL;
  uint8_t vwt_argc = 0u;
  bool vwt_void = false;
  uint8_t vwt_ret_bits = 64u;
  for (uint32_t j = blr_idx; j > blk_start; --j) {
    const uint32_t idx = j - 1u;
    const DecInsn& ins = dec[idx];
    if (ins.kind == DEC_MEM_LOAD &&
        ins.width == 64u &&
        (ins.flags & DEC_FLAG_FP_SIMD) == 0u &&
        ins.rd == 8u &&
        ins.rn < 31u &&
        (ins.addr_mode == ADDR_UNSIGNED_OFFSET ||
         ins.addr_mode == ADDR_UNSCALED ||
         ins.addr_mode == ADDR_SIGNED_OFFSET) &&
        ins.imm_s >= 0 &&
        lookup_swift_vwt_witness(static_cast<uint64_t>(ins.imm_s), &vwt_argc, &vwt_void, &vwt_ret_bits)) {
      fn_idx = idx;
      vwt_reg = ins.rn;
      vwt_off = static_cast<uint64_t>(ins.imm_s);
      break;
    }
    if (dec_may_clobber_gp(ins, 8u) || dec_may_alias_vwt_mem(ins)) {
      return false;
    }
  }
  if (fn_idx == kNoVal || fn_idx <= blk_start || vwt_reg >= 31u) return false;

  // Reject if xR is clobbered between fn_idx + 1 and blr_idx - 1.
  for (uint32_t idx = fn_idx + 1u; idx < blr_idx; ++idx) {
    if (dec_may_clobber_gp(dec[idx], vwt_reg)) return false;
  }

  // Step 2: find LDUR xR, [xMeta, #-8].
  uint32_t vwt_ld_idx = kNoVal;
  uint8_t meta_reg = 31u;
  for (uint32_t j = fn_idx; j > blk_start; --j) {
    const uint32_t idx = j - 1u;
    const DecInsn& ins = dec[idx];
    if (ins.kind == DEC_MEM_LOAD &&
        ins.width == 64u &&
        (ins.flags & DEC_FLAG_FP_SIMD) == 0u &&
        ins.rd == vwt_reg &&
        ins.rn < 31u &&
        ins.rn != vwt_reg &&
        (ins.addr_mode == ADDR_UNSCALED || ins.addr_mode == ADDR_SIGNED_OFFSET) &&
        ins.imm_s == -8) {
      vwt_ld_idx = idx;
      meta_reg = ins.rn;
      break;
    }
    if (dec_may_clobber_gp(ins, vwt_reg) || dec_may_alias_vwt_mem(ins)) {
      return false;
    }
  }
  if (vwt_ld_idx == kNoVal || meta_reg >= 31u) return false;

  // Reject if xMeta is clobbered between vwt_ld_idx + 1 and blr_idx - 1.
  for (uint32_t idx = vwt_ld_idx + 1u; idx < blr_idx; ++idx) {
    if (dec_may_clobber_gp(dec[idx], meta_reg)) return false;
  }

  if (out_vwt_off) *out_vwt_off = vwt_off;
  if (out_argc) *out_argc = vwt_argc;
  if (out_void) *out_void = vwt_void;
  if (out_ret_bits) *out_ret_bits = vwt_ret_bits;
  if (out_meta_reg) *out_meta_reg = meta_reg;
  return true;
}

static bool decompose_ssa_base_disp_local(const IrInst* insts, uint32_t num_insts,
                                          uint32_t addr_id, uint32_t* out_base,
                                          int64_t* out_disp) {
  addr_id = follow_ssa_copies_local(insts, num_insts, addr_id);
  if (addr_id == kNoVal || addr_id >= num_insts) return false;
  const IrInst& a = insts[addr_id];
  if (a.op == OP_ADD && a.src0 != kNoVal && a.src1 != kNoVal &&
      a.src0 < num_insts && a.src1 < num_insts) {
    const uint32_t s1 = follow_ssa_copies_local(insts, num_insts, a.src1);
    if (s1 != kNoVal && s1 < num_insts && insts[s1].op == OP_CONST) {
      const uint32_t b0 = follow_ssa_copies_local(insts, num_insts, a.src0);
      if (b0 != kNoVal && b0 < num_insts) {
        *out_base = b0;
        *out_disp = static_cast<int64_t>(insts[s1].imm);
        return true;
      }
    }
    const uint32_t s0 = follow_ssa_copies_local(insts, num_insts, a.src0);
    if (s0 != kNoVal && s0 < num_insts && insts[s0].op == OP_CONST) {
      const uint32_t b1 = follow_ssa_copies_local(insts, num_insts, a.src1);
      if (b1 != kNoVal && b1 < num_insts) {
        *out_base = b1;
        *out_disp = static_cast<int64_t>(insts[s0].imm);
        return true;
      }
    }
  } else if (a.op == OP_SUB && a.src0 != kNoVal && a.src1 != kNoVal &&
             a.src0 < num_insts && a.src1 < num_insts) {
    const uint32_t s1 = follow_ssa_copies_local(insts, num_insts, a.src1);
    if (s1 != kNoVal && s1 < num_insts && insts[s1].op == OP_CONST) {
      const int64_t imm = static_cast<int64_t>(insts[s1].imm);
      if (imm != INT64_MIN) {
        const uint32_t b0 = follow_ssa_copies_local(insts, num_insts, a.src0);
        if (b0 != kNoVal && b0 < num_insts) {
          *out_base = b0;
          *out_disp = -imm;
          return true;
        }
      }
    }
  }
  *out_base = addr_id;
  *out_disp = 0;
  return true;
}

static bool try_match_swift_vwt_ssa(const SsaFunction* fn,
                                    uint32_t cur_blk,
                                    uint32_t word_count,
                                    uint8_t fn_reg,
                                    const uint32_t* cur_val,
                                    uint64_t* out_vwt_off,
                                    uint8_t* out_argc,
                                    bool* out_void,
                                    uint8_t* out_ret_bits) {
  if (!fn || !fn->insts || !cur_val || fn_reg >= 31u) return false;
  const IrInst* insts = fn->insts;
  const uint32_t n = fn->num_insts;

  // Hop 2: fn_id = *(vwt_base + vwt_disp), 64-bit GP load, canonical VWT offset.
  const uint32_t fn_id = follow_ssa_copies_local(insts, n, cur_val[reg_slot_gp(fn_reg)]);
  if (fn_id == kNoVal || fn_id >= n) return false;
  const IrInst& fn_ins = insts[fn_id];
  if (fn_ins.op != OP_MEM_LOAD || fn_ins.width != 64u || fn_ins.mem_bytes != 8u ||
      fn_ins.reg_class != REG_CLASS_GP) {
    return false;
  }
  uint32_t vwt_base = kNoVal;
  int64_t vwt_disp = 0;
  if (!decompose_ssa_base_disp_local(insts, n, fn_ins.src0, &vwt_base, &vwt_disp) ||
      vwt_disp < 0) {
    return false;
  }
  uint8_t vwt_argc = 0u;
  bool vwt_void = false;
  uint8_t vwt_ret_bits = 64u;
  const uint64_t vwt_off = static_cast<uint64_t>(vwt_disp);
  if (!lookup_swift_vwt_witness(vwt_off, &vwt_argc, &vwt_void, &vwt_ret_bits)) {
    return false;
  }

  // Hop 1: vwt_base = *(meta_val - 8), 64-bit GP load at strict offset -8.
  if (vwt_base == kNoVal || vwt_base >= n) return false;
  const IrInst& vwt_ins = insts[vwt_base];
  if (vwt_ins.op != OP_MEM_LOAD || vwt_ins.width != 64u || vwt_ins.mem_bytes != 8u ||
      vwt_ins.reg_class != REG_CLASS_GP) {
    return false;
  }
  uint32_t meta_val = kNoVal;
  int64_t meta_disp = 0;
  if (!decompose_ssa_base_disp_local(insts, n, vwt_ins.src0, &meta_val, &meta_disp) ||
      meta_disp != -8 || meta_val == kNoVal || meta_val >= n) {
    return false;
  }
  // Swift 5+ Value Witness Table pointers at [meta - 8] and their witness entries
  // are immutable once published. Allow an intervening mem_token change ONLY when
  // both loads are in the same block (vwt_base < fn_id), meta_val is not entry SP,
  // and every memory-modifying op in (vwt_base, fn_id) is strictly an SP-based spill.
  if (vwt_ins.mem_token != fn_ins.mem_token) {
    if (vwt_ins.block != fn_ins.block || vwt_base >= fn_id) return false;
    if (insts[meta_val].op == OP_PARAM && insts[meta_val].reg_class == REG_CLASS_SP) return false;
    for (uint32_t si = vwt_base + 1u; si < fn_id; ++si) {
      const IrInst& mi = insts[si];
      if (mi.block != vwt_ins.block) continue;
      if (mi.op == OP_CALL || mi.op == OP_ICALL || mi.op == OP_TAILCALL ||
          ir_op_is_atomic(mi.op)) {
        return false;
      }
      if (mi.op == OP_MEM_STORE) {
        uint32_t sb = kNoVal;
        int64_t sd = 0;
        if (!decompose_ssa_base_disp_local(insts, n, mi.src0, &sb, &sd) ||
            sb == kNoVal || sb >= n ||
            insts[sb].op != OP_PARAM || insts[sb].reg_class != REG_CLASS_SP) {
          return false;
        }
      }
    }
  }

  // Preserve strict same-block VWT-register liveness check when caller-saved fn_reg
  // loaded from a distinct VWT base register (rejects clobbered vwt_reg patterns).
  if (fn_reg <= 18u && fn_ins.block == cur_blk && vwt_ins.block == cur_blk &&
      fn->dec && fn_ins.pc >= fn->base_addr && ((fn_ins.pc - fn->base_addr) & 3ULL) == 0ULL) {
    const uint64_t widx = (fn_ins.pc - fn->base_addr) >> 2u;
    if (widx < word_count) {
      const uint8_t vwt_reg = fn->dec[widx].rn;
      if (vwt_reg < 31u && vwt_reg != fn_reg) {
        const uint32_t cur_vwt = follow_ssa_copies_local(insts, n, cur_val[reg_slot_gp(vwt_reg)]);
        if (cur_vwt != vwt_base) return false;
      }
    }
  }

  // Soundness guard: trailing `const Metadata *self` argument (x1/x2/x3 per argc-1)
  // MUST resolve to the exact same SSA value ID as meta_val captured at LDUR.
  const uint8_t self_reg = static_cast<uint8_t>(vwt_argc - 1u);
  const uint32_t self_val = follow_ssa_copies_local(insts, n, cur_val[reg_slot_gp(self_reg)]);
  if (self_val == kNoVal || self_val != meta_val) return false;

  if (out_vwt_off) *out_vwt_off = vwt_off;
  if (out_argc) *out_argc = vwt_argc;
  if (out_void) *out_void = vwt_void;
  if (out_ret_bits) *out_ret_bits = vwt_ret_bits;
  return true;
}

enum class OutlinedTailKind : uint8_t {
  NONE = 0,
  EPILOGUE_RET = 1,
  EPILOGUE_TAIL = 2,
  TRAMPOLINE_B = 3,
};

static bool is_outlined_epilogue_prefix_insn(const DecInsn& d) {
  if (d.kind == DEC_LDP) {
    if (d.rn != 31u) return false;
    if (d.addr_mode != ADDR_SIGNED_OFFSET &&
        d.addr_mode != ADDR_POST_INDEX &&
        d.addr_mode != ADDR_PRE_INDEX &&
        d.addr_mode != ADDR_UNSCALED) {
      return false;
    }
    const bool is_vec = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
    if (is_vec) {
      return d.rd >= 8u && d.rd <= 15u && d.rm >= 8u && d.rm <= 15u;
    }
    return d.rd >= 19u && d.rd <= 30u && d.rm >= 19u && d.rm <= 30u;
  }
  if (d.kind == DEC_SP_ADD_IMM) {
    return d.rd == 31u && d.rn == 31u;
  }
  if (d.kind == DEC_ADD_IMM) {
    return d.rd == 31u && d.rn == 31u && (d.flags & DEC_FLAG_SETS_FLAGS) == 0u;
  }
  return false;
}

static bool read_insn_word_at(const uint32_t* words,
                              uint64_t base_addr,
                              uint32_t word_count,
                              const SsaBuildOptions& opts,
                              uint64_t addr,
                              uint32_t* out_word) {
  if ((addr & 3ULL) != 0ULL) return false;
  uint8_t buf[4];
  if (!read_target_bytes(words, base_addr, word_count, opts, addr, 4u, buf)) {
    return false;
  }
  *out_word = static_cast<uint32_t>(buf[0]) |
              (static_cast<uint32_t>(buf[1]) << 8u) |
              (static_cast<uint32_t>(buf[2]) << 16u) |
              (static_cast<uint32_t>(buf[3]) << 24u);
  return true;
}

static OutlinedTailKind resolve_outlined_tailcall(const uint32_t* words,
                                                  uint64_t base_addr,
                                                  uint32_t word_count,
                                                  const SsaBuildOptions& opts,
                                                  uint64_t caller_pc,
                                                  uint64_t initial_target,
                                                  uint64_t* out_target) {
  if (out_target) *out_target = initial_target;
  uint64_t seen[4] = {caller_pc, initial_target, 0ULL, 0ULL};
  uint32_t seen_cnt = 2u;
  auto already_seen = [&](uint64_t a) {
    for (uint32_t s = 0u; s < seen_cnt; ++s) {
      if (seen[s] == a) return true;
    }
    return false;
  };

  uint64_t cur_pc = initial_target;
  OutlinedTailKind result = OutlinedTailKind::NONE;
  for (uint32_t depth = 0u; depth < 2u; ++depth) {
    uint32_t w0 = 0u;
    if (!read_insn_word_at(words, base_addr, word_count, opts, cur_pc, &w0)) {
      return result;
    }
    DecInsn d0{};
    if (!decode_arm64_for_lifting(w0, cur_pc, cur_pc, 7u, &d0)) {
      return result;
    }
    if (d0.kind == DEC_B || d0.kind == DEC_B_TAIL) {
      if (already_seen(d0.target_addr)) return OutlinedTailKind::NONE;
      if (out_target) *out_target = d0.target_addr;
      result = OutlinedTailKind::TRAMPOLINE_B;
      if (seen_cnt < 4u) seen[seen_cnt++] = d0.target_addr;
      cur_pc = d0.target_addr;
      continue;
    }
    if (!is_outlined_epilogue_prefix_insn(d0)) {
      return result;
    }
    // Scan up to 6 prefix instructions (k = 1..6) followed by RET or B.
    for (uint32_t k = 1u; k <= 6u; ++k) {
      uint32_t wk = 0u;
      const uint64_t pk = cur_pc + static_cast<uint64_t>(k) * 4ULL;
      if (!read_insn_word_at(words, base_addr, word_count, opts, pk, &wk)) {
        return result;
      }
      DecInsn dk{};
      if (!decode_arm64_for_lifting(wk, pk, cur_pc, 7u, &dk)) {
        return result;
      }
      if (dk.kind == DEC_RET) {
        return OutlinedTailKind::EPILOGUE_RET;
      }
      if (dk.kind == DEC_B || dk.kind == DEC_B_TAIL) {
        if (already_seen(dk.target_addr)) return OutlinedTailKind::NONE;
        if (out_target) *out_target = dk.target_addr;
        return OutlinedTailKind::EPILOGUE_TAIL;
      }
      if (k == 6u || !is_outlined_epilogue_prefix_insn(dk)) {
        return result;
      }
    }
    return result;
  }
  return result;
}

struct OutlinedRegShuffleMove {
  bool is_fp;
  uint8_t width;
  uint8_t rd;
  uint8_t rs;
  uint8_t vec_subview;
};

static bool resolve_outlined_reg_shuffle_tailcall(const uint32_t* words,
                                                  uint64_t base_addr,
                                                  uint32_t word_count,
                                                  const SsaBuildOptions& opts,
                                                  uint64_t caller_pc,
                                                  uint64_t initial_target,
                                                  OutlinedRegShuffleMove* out_moves,
                                                  uint32_t* out_move_count,
                                                  uint64_t* out_target) {
  if (!out_moves || !out_move_count || !out_target) return false;
  *out_move_count = 0u;
  *out_target = initial_target;
  if (opts.check_executable_return_abi) return false;
  // Detect a 1..8-insn pure register-shuffle tail-call thunk (e.g. LLVM MachineOutliner
  // `fmov d0..d3, d8..d11; b _CGRectGetMinX`): only caller-saved arg regs (x0..x7 / v0..v7)
  // are written, no stack/memory/flags/callee-saved effects, ending in unconditional B.
  auto read_thunk_word = [&](uint64_t addr, uint32_t* out_w) -> bool {
    if ((addr & 3ULL) != 0ULL) return false;
    if (opts.callee_code_regions && opts.callee_code_count > 0u) {
      const auto* regs = static_cast<const Arm64CodeRegion*>(opts.callee_code_regions);
      for (uint32_t ri = 0u; ri < opts.callee_code_count; ++ri) {
        const auto& reg = regs[ri];
        if (!reg.words || reg.count == 0u) continue;
        const uint64_t bytes = static_cast<uint64_t>(reg.count) * 4ULL;
        if (reg.va <= UINT64_MAX - bytes && addr >= reg.va && addr < reg.va + bytes) {
          *out_w = reg.words[(addr - reg.va) >> 2u];
          return true;
        }
      }
    }
    return read_insn_word_at(words, base_addr, word_count, opts, addr, out_w);
  };
  uint32_t mcnt = 0u;
  for (uint32_t k = 0u; k <= 8u; ++k) {
    uint32_t wk = 0u;
    const uint64_t pk = initial_target + static_cast<uint64_t>(k) * 4ULL;
    if (!read_thunk_word(pk, &wk)) return false;
    DecInsn dk{};
    if (!decode_arm64_for_lifting(wk, pk, initial_target, 9u, &dk)) return false;
    if (dk.kind == DEC_B || dk.kind == DEC_B_TAIL) {
      if (mcnt == 0u || dk.target_addr == caller_pc || dk.target_addr == initial_target) return false;
      // Only inline-forward when the final target has a verified prototype in the active context
      // (so we never rewrite a thunk call into an unknown/unverified target).
      const auto& uctx = hex::decompiler::get_user_decompile_context();
      if (uctx.disable_outlined_reg_shuffle || !uctx.lookup_call_proto(dk.target_addr)) return false;
      *out_move_count = mcnt;
      *out_target = dk.target_addr;
      return true;
    }
    if (mcnt >= 8u) return false;
    if (dk.kind == DEC_FP_MOV && dk.subop == FP_MOV_REG && dk.rd < 8u && dk.rn < 32u) {
      out_moves[mcnt++] = OutlinedRegShuffleMove{true, dk.width, dk.rd, dk.rn, dk.vec_subview};
      continue;
    }
    if ((wk & 0x7FE0FFE0u) == 0x2A0003E0u) {
      const uint8_t rd = static_cast<uint8_t>(wk & 31u);
      const uint8_t rm = static_cast<uint8_t>((wk >> 16u) & 31u);
      const uint8_t wbits = (wk >> 31u) ? 64u : 32u;
      if (rd < 8u && rm < 31u) {
        out_moves[mcnt++] = OutlinedRegShuffleMove{false, wbits, rd, rm, 0u};
        continue;
      }
    }
    return false;
  }
  return false;
}

// A lone B.LS may be the in-range edge into dispatch. Every other incoming
// edge, including a later resolved BR or switch, makes it an ordinary join.
constexpr uint8_t kOnlyLsTarget = 2u;

// Resolve a single-def ADRP/ADR + optional ADD #imm table base hoisted into the
// function entry block (block 0). Fails closed if the register is redefined
// anywhere reachable after the entry def or if a caller-saved register could
// be clobbered by a call after the def.
static bool resolve_entry_hoisted_adrp_add(const DecInsn* dec,
                                           const uint8_t* is_branch_target,
                                           uint32_t word_count,
                                           uint32_t ld_idx,
                                           uint8_t reg,
                                           uint64_t* out_val) {
  if (reg >= 31u || ld_idx >= word_count) return false;
  uint32_t entry_end = 0u;
  while (entry_end < word_count) {
    if (entry_end > 0u && is_branch_target[entry_end]) break;
    const DecInsn& d = dec[entry_end++];
    if (is_block_terminator(d)) break;
  }
  if (entry_end == 0u || ld_idx < entry_end) return false;

  const bool is_callee_saved = (reg >= 19u && reg <= 28u);
  bool have_base = false;
  uint64_t val = 0ULL;
  uint32_t def_idx = UINT32_MAX;
  for (uint32_t i = 0u; i < entry_end; ++i) {
    const DecInsn& d = dec[i];
    if (!is_callee_saved && have_base &&
        (d.kind == DEC_BL || d.kind == DEC_BLR || is_pac_call(d) || d.kind == DEC_SVC)) {
      have_base = false;
      def_idx = UINT32_MAX;
    }
    if (!insn_writes_gp_reg(d, reg)) continue;
    if (d.kind == DEC_ADRP || d.kind == DEC_ADR) {
      have_base = true;
      val = d.target_addr;
      def_idx = i;
    } else if (have_base && d.kind == DEC_ADD_IMM && d.width == 64u &&
               (d.flags & DEC_FLAG_USES_SP) == 0u && d.rn == reg) {
      val += d.imm_u;
      def_idx = i;
    } else {
      have_base = false;
      def_idx = UINT32_MAX;
    }
  }
  if (!have_base || def_idx == UINT32_MAX) return false;

  uint32_t cur_blk_start = 0u;
  for (uint32_t k = def_idx + 1u; k < word_count; ++k) {
    if (is_branch_target[k] || (k > 0u && is_block_terminator(dec[k - 1u]))) {
      cur_blk_start = k;
    }
    const DecInsn& dk = dec[k];
    if (!is_callee_saved &&
        (dk.kind == DEC_BL || dk.kind == DEC_BLR || is_pac_call(dk) || dk.kind == DEC_SVC)) {
      return false;
    }
    if (insn_writes_gp_reg(dk, reg)) {
      // Allow callee-saved restore/overwrite only inside a straight-line epilogue
      // block ending in DEC_RET that cannot reach ld_idx.
      uint32_t blk_end = k;
      bool is_pure_epilogue = false;
      while (blk_end < word_count) {
        if (blk_end > k && is_branch_target[blk_end]) break;
        const DecInsn& de = dec[blk_end];
        if (de.kind == DEC_RET) {
          is_pure_epilogue = true;
          ++blk_end;
          break;
        }
        if (is_block_terminator(de) || de.kind == DEC_BL || de.kind == DEC_BLR ||
            is_pac_call(de) || de.kind == DEC_SVC) {
          break;
        }
        ++blk_end;
      }
      if (!is_pure_epilogue || (ld_idx >= cur_blk_start && ld_idx < blk_end)) {
        return false;
      }
      k = blk_end - 1u;
    }
  }
  *out_val = val;
  return true;
}

// Decode a Mach-O DYLD_CHAINED_PTR_64_OFFSET rebase entry into a target VA.
// Rejects binds (bit 63), non-zero reserved bits [50:44], and non-zero high8 [43:36].
static bool decode_chained_rebase_ptr(uint64_t raw, uint64_t fn_base, uint64_t* out_pc) {
  if ((raw >> 63) != 0ULL) return false;
  if (((raw >> 44) & 0x7FULL) != 0ULL) return false;
  if (((raw >> 36) & 0xFFULL) != 0ULL) return false;
  const uint64_t off = raw & 0xFFFFFFFFFULL;
  if (off == 0ULL) return false;
  const uint64_t ubase = hex::decompiler::get_user_decompile_context().macho_image_base;
  const uint64_t image_base = (ubase != 0ULL) ? ubase : (fn_base & ~0xFFFFFFFFULL);
  if (off > UINT64_MAX - image_base) return false;
  *out_pc = image_base + off;
  return true;
}

static bool try_recover_pic_jump_table(hex::Arena& arena,
                                       const uint32_t* words,
                                       uint64_t base_addr,
                                       uint32_t word_count,
                                       const DecInsn* dec,
                                       const uint8_t* is_branch_target,
                                       const SsaBuildOptions& opts,
                                       uint32_t br_idx,
                                       SsaSwitchHint* out_hint,
                                       uint32_t* out_sel_capture_idx = nullptr) {
  const DecInsn& br = dec[br_idx];
  if (br.kind != DEC_BR || br.rn >= 31u) return false;

  uint32_t run_start = br_idx;
  while (run_start > 0u) {
    if (is_branch_target[run_start]) break;
    const DecInsn& prev = dec[run_start - 1u];
    if (is_block_terminator(prev) || prev.kind == DEC_BL || prev.kind == DEC_BLR) break;
    --run_start;
  }

  uint8_t cur_reg = br.rn;
  uint32_t cursor = br_idx;
  while (cursor > run_start) {
    --cursor;
    const DecInsn& dk = dec[cursor];
    if (!insn_writes_gp_reg(dk, cur_reg)) continue;
    if (is_mov_x_reg(dk)) {
      cur_reg = dk.rm;
      continue;
    }
    break;
  }
  if (cursor < run_start || !insn_writes_gp_reg(dec[cursor], cur_reg)) return false;

  bool has_base = false;
  uint64_t base_pc = 0ULL;
  uint8_t entry_shift = 0u;
  uint32_t ld_idx = UINT32_MAX;

  const DecInsn& def = dec[cursor];
  if (def.kind == DEC_MEM_LOAD && def.aux == 8u && def.addr_mode == ADDR_REG_OFFSET) {
    ld_idx = cursor;
  } else if ((def.kind == DEC_ADD_REG || def.kind == DEC_ADD_EXT) && def.width == 64u) {
    uint64_t bval = 0ULL;
    uint8_t entry_reg = 0xFFu;
    if (def.kind == DEC_ADD_REG && def.subop == 0u &&
        resolve_straight_line_const_gp(dec, is_branch_target, word_count, cursor, def.rn, 0u, &bval)) {
      has_base = true;
      base_pc = bval;
      entry_reg = def.rm;
      entry_shift = def.aux;
    } else if (def.kind == DEC_ADD_REG && def.subop == 0u && def.aux == 0u &&
               resolve_straight_line_const_gp(dec, is_branch_target, word_count, cursor, def.rm, 0u, &bval)) {
      has_base = true;
      base_pc = bval;
      entry_reg = def.rn;
      entry_shift = 0u;
    } else if (def.kind == DEC_ADD_EXT &&
               resolve_straight_line_const_gp(dec, is_branch_target, word_count, cursor, def.rn, 0u, &bval)) {
      has_base = true;
      base_pc = bval;
      entry_reg = def.rm;
      entry_shift = def.aux;
    }
    if (entry_reg >= 31u || entry_shift > 4u) return false;
    for (uint32_t k = cursor; k > run_start; --k) {
      const DecInsn& dk = dec[k - 1u];
      if (!insn_writes_gp_reg(dk, entry_reg)) continue;
      if (dk.kind == DEC_MEM_LOAD && dk.addr_mode == ADDR_REG_OFFSET &&
          (dk.aux == 1u || dk.aux == 2u || dk.aux == 4u || dk.aux == 8u)) {
        ld_idx = k - 1u;
      }
      break;
    }
  } else {
    return false;
  }

  if (ld_idx == UINT32_MAX) return false;
  const DecInsn& ld = dec[ld_idx];
  // REG-IR-RODATA (test_arm64_general_emit_native): ldr x8,[x8,w1,sxtw]
  // advances one byte. Reading consecutive u64 entries would invent cases.
  if (ld.rm >= 31u || ld.subop > 3u || (1u << ld.subop) != ld.aux) return false;

  uint64_t table_addr = 0ULL;
  if (!resolve_straight_line_const_gp(dec, is_branch_target, word_count, ld_idx, ld.rn, 0u, &table_addr) &&
      !resolve_entry_hoisted_adrp_add(dec, is_branch_target, word_count, ld_idx, ld.rn, &table_addr)) {
    return false;
  }

  const uint8_t idx_reg = ld.rm;
  bool found_bounds = false;
  uint32_t case_count = 0u;
  uint8_t sel_reg = idx_reg;
  uint8_t sel_width = 32u;
  int64_t min_case_val = 0;

  auto check_cmp_before = [&](uint32_t bcond_idx, uint8_t reg_to_match) -> bool {
    if (bcond_idx == 0u || dec[bcond_idx].kind != DEC_B_COND) return false;
    const uint8_t cc = dec[bcond_idx].subop;
    if (cc != 8u && cc != 2u && cc != 9u) return false;
    const uint32_t lim = (bcond_idx > 8u) ? (bcond_idx - 8u) : 0u;
    for (uint32_t k = bcond_idx; k > lim; --k) {
      // REG-IR-SWITCH-GUARD: no entry may bypass CMP and supply other flags.
      if (is_branch_target[k]) return false;
      const DecInsn& dk = dec[k - 1u];
      if (dk.kind == DEC_SUB_IMM && (dk.flags & DEC_FLAG_SETS_FLAGS) != 0u &&
          dk.rd == 31u && dk.rn == reg_to_match) {
        const uint64_t imm = dk.imm_u;
        const uint64_t cnt64 = (cc == 2u) ? imm : (imm + 1ULL);
        if (cnt64 == 0ULL || cnt64 > 4096ULL) return false;
        // The unsigned guard proves 0..4095, so UXTW and SXTW agree on
        // both W and X comparisons. CMP Wn proves nothing about Xn[63:32]
        // consumed by LSL/SXTX (REG-IR-SWITCH-WIDTH).
        if (dk.width != 32u && dk.width != 64u) return false;
        if (ld.aux2 != 2u && ld.aux2 != 6u &&
            !(dk.width == 64u && (ld.aux2 == 3u || ld.aux2 == 7u))) return false;
        case_count = static_cast<uint32_t>(cnt64);
        sel_width = dk.width;
        const uint32_t sub_lim = (k - 1u > 6u) ? (k - 7u) : 0u;
        for (uint32_t m = k - 1u; m > sub_lim; --m) {
          const DecInsn& dm = dec[m - 1u];
          if (is_branch_target[m] || is_block_terminator(dm)) break;
          if (insn_writes_gp_reg(dm, reg_to_match)) {
            if (dm.kind == DEC_SUB_IMM && dm.width == dk.width && (dm.flags & DEC_FLAG_USES_SP) == 0u &&
                dm.rn < 31u && dm.imm_u <= 0x7FFFFFFFULL) {
              // The selector is read at BR, not at SUB. If SUB overwrites
              // its source (or the source is overwritten later), use the
              // normalized index and zero-based cases instead.
              bool original_live = dm.rn != reg_to_match;
              for (uint32_t q = m; original_live && q < br_idx; ++q) {
                if (q > bcond_idx && q < run_start) continue;  // skipped default arm of B.LS
                if (insn_writes_gp_reg(dec[q], dm.rn) ||
                    dec[q].kind == DEC_BL || dec[q].kind == DEC_BLR) original_live = false;
              }
              if (original_live) {
                sel_reg = dm.rn;
                min_case_val = static_cast<int64_t>(dm.imm_u);
              }
            }
            break;
          }
        }
        return true;
      }
      if ((dk.flags & DEC_FLAG_SETS_FLAGS) != 0u || is_block_terminator(dk) ||
          dk.kind == DEC_BL || dk.kind == DEC_BLR || is_pac_call(dk) || dk.kind == DEC_SVC ||
          dk.kind == DEC_MSR || insn_writes_gp_reg(dk, reg_to_match)) break;
    }
    return false;
  };

  // REG-IR-SWITCH-GUARD (test_arm64_ir_ssa_native): the checked value
  // must reach the load unchanged, even when BR uses the pre-SUB selector.
  bool idx_clobbered_before_ld = false;
  uint32_t idx_last_write_before_ld = UINT32_MAX;
  for (uint32_t q = run_start; q < ld_idx; ++q) {
    if (insn_writes_gp_reg(dec[q], idx_reg)) {
      idx_clobbered_before_ld = true;
      idx_last_write_before_ld = q;
    }
  }
  if (!idx_clobbered_before_ld) {
    if (run_start > 0u && !is_branch_target[run_start] && dec[run_start - 1u].kind == DEC_B_COND &&
        (dec[run_start - 1u].subop == 8u || dec[run_start - 1u].subop == 2u) &&
        dec[run_start - 1u].target_idx > br_idx) {
      found_bounds = check_cmp_before(run_start - 1u, idx_reg);
    }
    if (!found_bounds && run_start > 0u && is_branch_target[run_start] == kOnlyLsTarget &&
        is_block_terminator(dec[run_start - 1u]) && !is_cond_branch_kind(dec[run_start - 1u].kind)) {
      const uint32_t scan_lo = (run_start > 16u) ? (run_start - 16u) : 0u;
      for (uint32_t k = run_start; k > scan_lo; --k) {
        const DecInsn& dk = dec[k - 1u];
        if (dk.kind == DEC_B_COND && dk.subop == 9u && dk.target_idx == run_start) {
          if (check_cmp_before(k - 1u, idx_reg)) {
            found_bounds = true;
            break;
          }
        }
      }
    }
  }
  uint32_t sel_capture_idx = UINT32_MAX;
  if (!found_bounds && idx_clobbered_before_ld && idx_last_write_before_ld < ld_idx) {
    // Pattern: AND Wd/Xd, Wn/Xn, #mask (contiguous low-bit mask proving 0..mask)
    const DecInsn& m = dec[idx_last_write_before_ld];
    if (m.kind == DEC_LOGIC_IMM && m.subop == 0u && (m.width == 32u || m.width == 64u)) {
      const uint64_t wmask = (m.width == 32u) ? 0xFFFFFFFFULL : ~0ULL;
      const uint64_t imm = m.imm_u & wmask;
      if (imm > 0ULL && imm < 4096ULL && ((imm & (imm + 1ULL)) == 0ULL)) {
        if (ld.aux2 == 2u || ld.aux2 == 6u || ld.aux2 == 3u || ld.aux2 == 7u) {
          found_bounds = true;
          case_count = static_cast<uint32_t>(imm + 1ULL);
          sel_reg = idx_reg;
          sel_width = m.width;
          min_case_val = 0;
          if (insn_writes_gp_reg(ld, idx_reg)) {
            sel_capture_idx = ld_idx;
          }
        }
      }
    }
    // Pattern: UBFM (LSR #shift / UBFX #lsb, #width) proving unsigned 0..(2^bits - 1).
    if (!found_bounds && (ld.aux2 == 2u || ld.aux2 == 6u || ld.aux2 == 3u || ld.aux2 == 7u)) {
      const uint32_t mw = words[idx_last_write_before_ld];
      const bool is_ubfm64 = (mw & 0xFFC00000u) == 0xD3400000u && (mw & 31u) == idx_reg;
      const bool is_ubfm32 = (mw & 0xFFC00000u) == 0x53000000u && (mw & 31u) == idx_reg;
      if (is_ubfm64 || is_ubfm32) {
        const uint32_t immr = (mw >> 16u) & (is_ubfm64 ? 63u : 31u);
        const uint32_t imms = (mw >> 10u) & (is_ubfm64 ? 63u : 31u);
        if (imms >= immr) {
          const uint32_t bits = imms - immr + 1u;
          if (bits >= 1u && bits <= 12u) {
            found_bounds = true;
            case_count = 1u << bits;
            sel_reg = idx_reg;
            sel_width = is_ubfm64 ? 64u : 32u;
            min_case_val = 0;
            if (insn_writes_gp_reg(ld, idx_reg)) {
              sel_capture_idx = ld_idx;
            }
          }
        }
      }
    }
  }
  if (!found_bounds || case_count == 0u) return false;
  if (table_addr > UINT64_MAX - (static_cast<uint64_t>(case_count) * ld.aux - 1u)) return false;
  // A recovered selector must still contain the checked index at BR (or be
  // captured immediately before ld_idx overwrites it).
  for (uint32_t q = (sel_capture_idx == ld_idx) ? (ld_idx + 1u) : ld_idx; q < br_idx; ++q) {
    if (insn_writes_gp_reg(dec[q], sel_reg)) return false;
  }

  uint32_t* target_idxs = arena.alloc<uint32_t>(case_count);
  int64_t* case_vals = arena.alloc<int64_t>(case_count);
  if (!target_idxs || !case_vals) return false;

  const uint64_t code_bytes = static_cast<uint64_t>(word_count) * 4ULL;
  const uint64_t code_end = (base_addr <= UINT64_MAX - code_bytes) ? (base_addr + code_bytes) : UINT64_MAX;
  // REG-IR-JUMP-ENTRY-EXT (test_jump_entry_extension): a signed load
  // into W clears the upper X bits; ADD then applies its own extension
  // before shifting. Both the correct and a misextended edge can be local.
  auto extend = [](uint64_t value, uint8_t width, bool sign) -> uint64_t {
    value = mask_width(value, width);
    if (sign && (value & (1ULL << (width - 1u)))) value |= ~mask_width(UINT64_MAX, width);
    return value;
  };

  for (uint32_t k = 0u; k < case_count; ++k) {
    uint8_t raw[8] = {};
    const uint64_t entry_addr = table_addr + static_cast<uint64_t>(k) * ld.aux;
    if (!read_target_bytes(words, base_addr, word_count, opts, entry_addr, ld.aux, raw)) {
      return false;
    }
    uint64_t uval = 0ULL;
    for (uint32_t b = 0u; b < ld.aux; ++b) {
      uval |= static_cast<uint64_t>(raw[b]) << (b * 8u);
    }
    uint64_t target_pc = uval;
    if (has_base) {
      uint64_t entry = extend(uval, static_cast<uint8_t>(ld.aux * 8u), (ld.flags & DEC_FLAG_SIGNED) != 0u);
      entry = mask_width(entry, ld.width);
      if (def.kind == DEC_ADD_EXT) {
        const uint8_t width = static_cast<uint8_t>(8u << (def.subop & 3u));
        entry = extend(entry, width, (def.subop & 4u) != 0u);
      }
      // X-register arithmetic is modulo 2^64, even for INT64_MIN.
      target_pc = base_pc + (entry << entry_shift);
    } else if (ld.aux == 8u && (target_pc < base_addr || target_pc >= code_end)) {
      uint64_t decoded_pc = 0ULL;
      if (decode_chained_rebase_ptr(uval, base_addr, &decoded_pc)) {
        target_pc = decoded_pc;
      }
    }

    if (target_pc < base_addr || target_pc >= code_end || ((target_pc - base_addr) & 3ULL) != 0ULL) {
      return false;
    }
    target_idxs[k] = static_cast<uint32_t>((target_pc - base_addr) / 4ULL);
    case_vals[k] = min_case_val + static_cast<int64_t>(k);
  }

  out_hint->br_word_idx = br_idx;
  out_hint->target_idxs = target_idxs;
  out_hint->target_count = case_count;
  out_hint->case_values = case_vals;
  out_hint->default_idx = -1;
  out_hint->selector_reg = sel_reg;
  out_hint->selector_width = sel_width;
  if (out_sel_capture_idx) *out_sel_capture_idx = sel_capture_idx;
  return true;
}

static inline bool ir_op_has_side_effect(const IrInst& ins) {
  switch (ins.op) {
    case OP_MEM_LOAD:
      return (ins.call_arg_flags & IR_MEM_DISPLAY_EVAL) != 0u;
    case OP_ATOMIC_LOAD:
      return ins.imm == 0ULL;  // a pair result projection is not another access
    case OP_EXCLUSIVE_CLEAR:
    case OP_MEM_STORE:
    case OP_CALL:
    case OP_ICALL:
    case OP_TAILCALL:
    case OP_ATOMIC_STORE:
    case OP_ATOMIC_RMW:
    case OP_ATOMIC_CAS:
    case OP_SYS_INTRINSIC:
    case OP_PAC_INTRINSIC:
    case OP_TRAP:
    case OP_SWITCH:
      return true;
    case OP_NEON_INTRINSIC:
      return ins.reg_class == REG_CLASS_MEM;
    default:
      return false;
  }
}

// -----------------------------------------------------------------------------
// Call clobber model (AAPCS64 / Darwin / Swift)
// -----------------------------------------------------------------------------
// After OP_CALL / OP_ICALL every register the callee may change gets a fresh
// OP_CALL_CLOBBER value, so no pre-call value is reused across the call (G14).
//   GP:    x1..x17 and x30 clobbered (x0 is the call result itself).
//          x18 clobbered for AAPCS64, preserved for Darwin (opts.darwin_abi).
//          Swift calls: x21 (swifterror) is written by the callee -> clobbered;
//          x20 (self) and x22 (async context) are callee-saved -> preserved.
//          x19..x29 and sp preserved.
//   VEC:   v0..v7 and v16..v31 fully clobbered.
//          v8..v15: low 64 bits (d8..d15) preserved, upper 64 bits clobbered.
//          The SSA keeps one 128-bit slot per V register, so this is a
//          CLOBBER_KEEP_LO64 value whose src1 is the pre-call value; reads of
//          <= 64 bits look through it (read_vec), 128-bit reads do not.
//   FLAGS: NZCV clobbered.
// Tail calls (OP_TAILCALL / BR) end the function and need no clobbers.
static constexpr uint32_t kMaxCallClobberSlots = 17u + 1u + 1u + 1u + kNumVecRegs + 1u;

enum SlotClobber : uint8_t {
  SLOT_PRESERVED = 0u,
  SLOT_CLOBBER_FULL = 1u,
  SLOT_CLOBBER_KEEP_LO64 = 2u,
};

static inline SlotClobber call_clobber_for_slot(uint32_t slot, const SsaBuildOptions& opts) {
  if (reg_slot_is_gp(slot)) {
    const uint32_t r = slot - kSlotX0;
    if (r >= 1u && r <= 17u) return SLOT_CLOBBER_FULL;
    if (r == 18u) return opts.darwin_abi ? SLOT_PRESERVED : SLOT_CLOBBER_FULL;
    if (r == 30u) return SLOT_CLOBBER_FULL;
    if (r == 21u && opts.is_swift_abi) return SLOT_CLOBBER_FULL;
    return SLOT_PRESERVED;
  }
  if (reg_slot_is_vec(slot)) {
    const uint32_t v = slot - kSlotV0;
    return (v >= 8u && v <= 15u) ? SLOT_CLOBBER_KEEP_LO64 : SLOT_CLOBBER_FULL;
  }
  if (slot == kSlotFlags) return SLOT_CLOBBER_FULL;
  return SLOT_PRESERVED;
}

static inline bool dec_is_clobbering_call(const DecInsn& d) {
  return d.kind == DEC_BL || d.kind == DEC_BLR || (d.kind == DEC_PAC && is_pac_call(d));
}

static inline uint32_t add_inst(SsaFunction& fn, const IrInst& ins) {
  if (fn.num_insts >= fn.inst_cap) {
    fn.inst_overflow = true;
    return kNoVal;
  }
  const uint32_t id = fn.num_insts++;
  fn.insts[id] = ins;
  return id;
}

static inline IrInst make_base_inst(IrOp op, uint8_t width, uint32_t blk, uint64_t pc) {
  IrInst ins{};
  ins.op = op;
  ins.width = width;
  ins.block = blk;
  ins.slot = kNoVal;
  ins.src0 = kNoVal;
  ins.src1 = kNoVal;
  ins.src2 = kNoVal;
  ins.mem_token = kNoVal;
  ins.pc = pc;
  ins.var_idx = -1;
  return ins;
}

static uint64_t fold_binop(IrOp op, uint8_t width, uint64_t a, uint64_t b) {
  const bool is32 = (width == 32u);
  const uint64_t va = mask_width(a, width);
  const uint64_t vb = mask_width(b, width);
  const uint32_t sh_mask = is32 ? 31u : 63u;
  const uint32_t sh = static_cast<uint32_t>(vb) & sh_mask;
  switch (op) {
    case OP_ADD: return mask_width(va + vb, width);
    case OP_SUB: return mask_width(va - vb, width);
    case OP_MUL: return mask_width(va * vb, width);
    case OP_UDIV:
      if (vb == 0ULL) return 0ULL;
      return mask_width(va / vb, width);
    case OP_SDIV: {
      if (vb == 0ULL) return 0ULL;
      if (is32) {
        const int32_t sa = static_cast<int32_t>(static_cast<uint32_t>(va));
        const int32_t sb = static_cast<int32_t>(static_cast<uint32_t>(vb));
        if (sa == INT32_MIN && sb == -1) return static_cast<uint64_t>(static_cast<uint32_t>(sa));
        return static_cast<uint64_t>(static_cast<uint32_t>(sa / sb));
      }
      const int64_t sa = static_cast<int64_t>(va);
      const int64_t sb = static_cast<int64_t>(vb);
      if (sa == INT64_MIN && sb == -1LL) return static_cast<uint64_t>(sa);
      return static_cast<uint64_t>(sa / sb);
    }
    case OP_AND: return mask_width(va & vb, width);
    case OP_OR: return mask_width(va | vb, width);
    case OP_XOR: return mask_width(va ^ vb, width);
    case OP_SHL:
      if (is32) return static_cast<uint64_t>(static_cast<uint32_t>(va) << sh);
      return va << sh;
    case OP_LSR:
      if (is32) return static_cast<uint64_t>(static_cast<uint32_t>(va) >> sh);
      return va >> sh;
    case OP_ASR: {
      if (is32) {
        const uint32_t u = static_cast<uint32_t>(va);
        if (sh == 0u) return static_cast<uint64_t>(u);
        const uint32_t sfill = ((u & 0x80000000u) != 0u) ? (~0u << (32u - sh)) : 0u;
        return static_cast<uint64_t>((u >> sh) | sfill);
      }
      if (sh == 0u) return va;
      const uint64_t sfill = ((va & (1ULL << 63u)) != 0ULL) ? (~0ULL << (64u - sh)) : 0ULL;
      return (va >> sh) | sfill;
    }
    case OP_ROR:
      if (sh == 0u) return va;
      if (is32) {
        const uint32_t u = static_cast<uint32_t>(va);
        return static_cast<uint64_t>((u >> sh) | (u << (32u - sh)));
      }
      return (va >> sh) | (va << (64u - sh));
    default:
      return 0ULL;
  }
}

static uint64_t fold_unop(IrOp op, uint8_t subop, uint8_t width, uint64_t a, uint64_t imm) {
  const uint64_t va = mask_width(a, width);
  switch (op) {
    case OP_NEG: return mask_width(0ULL - va, width);
    case OP_NOT: return mask_width(~va, width);
    case OP_ZEXT: {
      if (imm == 8ULL) return mask_width(va & 0xFFULL, width);
      if (imm == 16ULL) return mask_width(va & 0xFFFFULL, width);
      if (imm == 32ULL) return mask_width(va & 0xFFFFFFFFULL, width);
      return va;
    }
    case OP_SEXT: {
      if (imm == 8ULL) {
        const uint64_t v = va & 0xFFULL;
        const uint64_t ext = (v & 0x80ULL) ? (v | ~0xFFULL) : v;
        return mask_width(ext, width);
      }
      if (imm == 16ULL) {
        const uint64_t v = va & 0xFFFFULL;
        const uint64_t ext = (v & 0x8000ULL) ? (v | ~0xFFFFULL) : v;
        return mask_width(ext, width);
      }
      if (imm == 32ULL) {
        const uint64_t v = va & 0xFFFFFFFFULL;
        const uint64_t ext = (v & 0x80000000ULL) ? (v | ~0xFFFFFFFFULL) : v;
        return mask_width(ext, width);
      }
      return va;
    }
    case OP_CLZ: {
      const uint32_t bits = (width == 32u) ? 32u : 64u;
      if (subop == BITOP_CLS) {
        const uint64_t sign = (va >> (bits - 1u)) & 1ULL;
        uint32_t cnt = 0u;
        for (uint32_t i = 1u; i < bits; ++i) {
          const uint32_t bit = bits - 1u - i;
          if (((va >> bit) & 1ULL) != sign) break;
          ++cnt;
        }
        return static_cast<uint64_t>(cnt);
      }
      uint32_t cnt = 0u;
      for (uint32_t i = 0u; i < bits; ++i) {
        const uint32_t bit = bits - 1u - i;
        if ((va & (1ULL << bit)) != 0ULL) break;
        ++cnt;
      }
      return static_cast<uint64_t>(cnt);
    }
    case OP_RBIT: {
      const uint32_t bits = (width == 32u) ? 32u : 64u;
      uint64_t out = 0ULL;
      for (uint32_t i = 0u; i < bits; ++i) {
        if ((va & (1ULL << i)) != 0ULL) {
          out |= (1ULL << (bits - 1u - i));
        }
      }
      return mask_width(out, width);
    }
    case OP_REV: {
      if (width == 32u) {
        const uint32_t u = static_cast<uint32_t>(va);
        const uint32_t r = ((u & 0x000000FFu) << 24u) |
                           ((u & 0x0000FF00u) << 8u) |
                           ((u & 0x00FF0000u) >> 8u) |
                           ((u & 0xFF000000u) >> 24u);
        return static_cast<uint64_t>(r);
      }
      uint64_t r = 0ULL;
      for (uint32_t b = 0u; b < 8u; ++b) {
        r |= ((va >> (b * 8u)) & 0xFFULL) << ((7u - b) * 8u);
      }
      return r;
    }
    default:
      return va;
  }
}

static bool eval_flag_cond_const(IrOp flag_op, uint8_t width, uint64_t a, uint64_t b, uint8_t cond, bool* out) {
  const bool is32 = (width == 32u);
  const uint64_t va = mask_width(a, width);
  const uint64_t vb = mask_width(b, width);
  const uint64_t sign_bit = is32 ? 0x80000000ULL : (1ULL << 63u);

  bool N = false, Z = false, C = false, V = false;
  if (flag_op == OP_FLAG_SUB) {
    const uint64_t res = mask_width(va - vb, width);
    N = (res & sign_bit) != 0ULL;
    Z = (res == 0ULL);
    C = (va >= vb);
    V = (((va ^ vb) & (va ^ res)) & sign_bit) != 0ULL;
  } else if (flag_op == OP_FLAG_ADD) {
    const uint64_t res = mask_width(va + vb, width);
    N = (res & sign_bit) != 0ULL;
    Z = (res == 0ULL);
    C = is32 ? (va + vb > 0xFFFFFFFFULL) : (res < va);
    V = (((~(va ^ vb)) & (va ^ res)) & sign_bit) != 0ULL;
  } else if (flag_op == OP_FLAG_TST) {
    const uint64_t res = mask_width(va & vb, width);
    N = (res & sign_bit) != 0ULL;
    Z = (res == 0ULL);
    C = false;
    V = false;
  } else {
    return false;
  }

  switch (cond & 0xFu) {
    case 0x0u: *out = Z; return true;               // EQ
    case 0x1u: *out = !Z; return true;              // NE
    case 0x2u: *out = C; return true;               // CS/HS
    case 0x3u: *out = !C; return true;              // CC/LO
    case 0x4u: *out = N; return true;               // MI
    case 0x5u: *out = !N; return true;              // PL
    case 0x6u: *out = V; return true;               // VS
    case 0x7u: *out = !V; return true;              // VC
    case 0x8u: *out = C && !Z; return true;         // HI
    case 0x9u: *out = !C || Z; return true;         // LS
    case 0xAu: *out = (N == V); return true;        // GE
    case 0xBu: *out = (N != V); return true;        // LT
    case 0xCu: *out = !Z && (N == V); return true;  // GT
    case 0xDu: *out = Z || (N != V); return true;   // LE
    case 0xEu:
    case 0xFu: *out = true; return true;            // AL/NV
    default: return false;
  }
}

// 3-color DFS on non-back-edge graph: returns true if CFG is reducible, false if irreducible.
// Sets *oom = true if scratch allocation failed.
static bool check_cfg_reducible(hex::Arena& arena, const SsaFunction& fn, bool* oom) {
  *oom = false;
  if (fn.num_blocks == 0u) return true;
  hex::ArenaScope sc(arena);
  uint8_t* color = hex::arena_alloc_zeroed<uint8_t>(arena, fn.num_blocks);
  int32_t* stack_node = arena.alloc<int32_t>(fn.num_blocks + 1u);
  uint32_t* stack_edge = arena.alloc<uint32_t>(fn.num_blocks + 1u);
  if (!color || !stack_node || !stack_edge) {
    *oom = true;
    return false;
  }

  uint32_t sp = 0u;
  color[0] = 1u;
  stack_node[sp] = 0;
  stack_edge[sp] = fn.succ_off[0];
  ++sp;

  while (sp > 0u) {
    const int32_t u = stack_node[sp - 1u];
    uint32_t& e = stack_edge[sp - 1u];
    const uint32_t end = fn.succ_off[static_cast<uint32_t>(u) + 1u];
    if (e >= end) {
      color[static_cast<uint32_t>(u)] = 2u;
      --sp;
      continue;
    }
    const int32_t v = fn.succ_dst[e++];
    if (v < 0 || static_cast<uint32_t>(v) >= fn.num_blocks) continue;
    // Skip dominating back-edges
    if (fn.dominates(v, u)) continue;
    const uint8_t cv = color[static_cast<uint32_t>(v)];
    if (cv == 1u) {
      // Non-dominating cycle detected => irreducible CFG
      return false;
    }
    if (cv == 0u) {
      color[static_cast<uint32_t>(v)] = 1u;
      stack_node[sp] = v;
      stack_edge[sp] = fn.succ_off[static_cast<uint32_t>(v)];
      ++sp;
    }
  }
  return true;
}

static void collect_block_slot_defs(
    const SsaFunction& fn,
    const SsaBuildOptions& opts,
    uint32_t blk,
    uint32_t blk_words,
    uint32_t* def_blocks) {
  auto mark_def = [&](uint32_t slot) {
    if (slot < fn.num_slots) {
      def_blocks[static_cast<size_t>(slot) * blk_words + (blk >> 5u)] |= (1u << (blk & 31u));
    }
  };
  auto mark_gp = [&](uint8_t r) {
    if (r < kNumGpRegs) mark_def(reg_slot_gp(r));
  };
  auto mark_vec = [&](uint8_t v) {
    if (v < kNumVecRegs) mark_def(reg_slot_vec(v));
  };

  for (uint32_t i = fn.blk_start[blk]; i < fn.blk_end[blk]; ++i) {
    const DecInsn& d = fn.dec[i];
    if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) {
      mark_def(kSlotFlags);
    }
    if (dec_is_clobbering_call(d)) mark_def(kSlotExclusiveMonitor);
    switch (d.kind) {
      case DEC_NOP:
      case DEC_B:
      case DEC_B_COND:
      case DEC_CBZ:
      case DEC_CBNZ:
      case DEC_TBZ:
      case DEC_TBNZ:
      case DEC_RET:
      case DEC_TRAP:
        break;
      case DEC_SP_ADD_IMM:
      case DEC_SP_FROM_FP:
        mark_def(kSlotSP);
        break;
      case DEC_FP_FROM_SP:
        mark_gp(29u);
        break;
      case DEC_ADD_IMM:
      case DEC_SUB_IMM:
      case DEC_ADD_EXT:
      case DEC_SUB_EXT:
      case DEC_LOGIC_IMM:
        if (d.rd == 31u && (d.flags & DEC_FLAG_USES_SP) != 0u &&
            (d.flags & DEC_FLAG_SETS_FLAGS) == 0u) {
          mark_def(kSlotSP);
        } else {
          mark_gp(d.rd);
        }
        break;
      case DEC_ADD_REG:
      case DEC_SUB_REG:
      case DEC_ADD_CARRY:
        mark_gp(d.rd);
        if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) mark_def(kSlotFlags);
        break;
      case DEC_MADD:
      case DEC_MSUB:
      case DEC_SMADDL:
      case DEC_SMSUBL:
      case DEC_UMADDL:
      case DEC_UMSUBL:
      case DEC_SMULH:
      case DEC_UMULH:
      case DEC_UDIV:
      case DEC_SDIV:
      case DEC_LOGIC_REG:
      case DEC_SHIFTV:
      case DEC_UBFM:
      case DEC_SBFM:
      case DEC_BFM:
      case DEC_EXTR:
      case DEC_BITOP:
      case DEC_MOVZ:
      case DEC_MOVN:
      case DEC_MOVK:
      case DEC_COND_SEL:
      case DEC_ADR:
      case DEC_ADRP:
      case DEC_MRS:
        mark_gp(d.rd);
        break;
      case DEC_LDR_LIT:
        if ((d.flags & DEC_FLAG_FP_SIMD) != 0u) mark_vec(d.rd);
        else mark_gp(d.rd);
        break;
      case DEC_MEM_LOAD:
        if ((d.flags & DEC_FLAG_FP_SIMD) != 0u) mark_vec(d.rd);
        else mark_gp(d.rd);
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) {
          if (d.rn == 31u) mark_def(kSlotSP);
          else mark_gp(d.rn);
        }
        break;
      case DEC_MEM_STORE:
        mark_def(kSlotMemToken);
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) {
          if (d.rn == 31u) mark_def(kSlotSP);
          else mark_gp(d.rn);
        }
        break;
      case DEC_LDP:
        if ((d.flags & DEC_FLAG_FP_SIMD) != 0u) {
          mark_vec(d.rd);
          mark_vec(d.rm);
        } else {
          mark_gp(d.rd);
          mark_gp(d.rm);
        }
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) {
          if (d.rn == 31u) mark_def(kSlotSP);
          else mark_gp(d.rn);
        }
        break;
      case DEC_STP:
        mark_def(kSlotMemToken);
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) {
          if (d.rn == 31u) mark_def(kSlotSP);
          else mark_gp(d.rn);
        }
        break;
      case DEC_BL:
      case DEC_BLR:
        mark_gp(0u);
        mark_def(kSlotMemToken);
        for (uint32_t s = 0u; s < kNumArchSlots; ++s) {
          if (call_clobber_for_slot(s, opts) != SLOT_PRESERVED) mark_def(s);
        }
        break;
      case DEC_B_TAIL:
        mark_def(kSlotMemToken);
        break;
      case DEC_BR:
        if (!find_switch_hint(opts, i)) {
          mark_def(kSlotMemToken);
        }
        break;
      case DEC_ATOMIC_LDXR:
        mark_def(kSlotMemToken);
        if (d.subop != ATOMIC_LDAR) mark_def(kSlotExclusiveMonitor);
        mark_gp(d.rd);
        if (d.subop == ATOMIC_LDXP || d.subop == ATOMIC_LDAXP) {
          mark_gp(d.rm);
        }
        break;
      case DEC_ATOMIC_STXR:
        mark_def(kSlotMemToken);
        if (d.subop == ATOMIC_STXR || d.subop == ATOMIC_STLXR ||
            d.subop == ATOMIC_STXP || d.subop == ATOMIC_STLXP) {
          mark_def(kSlotExclusiveMonitor);
          mark_gp(d.ra);
        }
        break;
      case DEC_CLREX:
        mark_def(kSlotMemToken);
        mark_def(kSlotExclusiveMonitor);
        break;
      case DEC_ATOMIC_RMW:
      case DEC_ATOMIC_SWP:
        mark_def(kSlotMemToken);
        mark_gp(d.rd);
        break;
      case DEC_ATOMIC_CAS:
        mark_def(kSlotMemToken);
        mark_gp(d.ra);
        break;
      case DEC_FP_BINOP:
      case DEC_FP_MADD:
      case DEC_FP_UNOP:
      case DEC_FP_CVT:
      case DEC_FP_CSEL:
      case DEC_SIMD_BINOP:
      case DEC_SIMD_DUP:
      case DEC_SIMD_MOVI:
      case DEC_SIMD_UNOP:
      case DEC_SIMD_TBL:
      case DEC_SIMD_TAIL:
        mark_vec(d.rd);
        break;
      case DEC_SIMD_LANE:
        if (d.subop == SIMD_LANE_UMOV) mark_gp(d.rd);
        else mark_vec(d.rd);
        break;
      case DEC_SIMD_FP_UNOP:
      case DEC_SIMD_FP_ELEM:
        mark_vec(d.rd);
        break;
      case DEC_SIMD_STRUCT_LDST: {
        const bool is_load = (d.aux & 0x80u) != 0u;
        const uint32_t k = (d.aux >> 2u) & 7u;
        if (is_load) {
          for (uint32_t r = 0u; r < k; ++r) {
            mark_vec(static_cast<uint8_t>((d.rd + r) & 31u));
          }
        } else {
          mark_def(kSlotMemToken);
        }
        if (d.addr_mode == ADDR_POST_INDEX) {
          if (d.rn == 31u) mark_def(kSlotSP);
          else mark_gp(d.rn);
        }
        break;
      }
      case DEC_FP_CVT_INT:
        if (d.subop == FP_SCVTF || d.subop == FP_UCVTF ||
            d.subop >= FP_SCVTF_VEC) mark_vec(d.rd);
        else mark_gp(d.rd);
        break;
      case DEC_SIMD_SMOV:
      case DEC_SIMD_UMOV:
        mark_gp(d.rd);
        break;
      case DEC_SIMD_INS_GP:
      case DEC_SIMD_INS_ELEM:
        mark_vec(d.rd);
        break;
      case DEC_FP_MOV:
        if (d.subop == FP_MOV_TO_GP) mark_gp(d.rd);
        else mark_vec(d.rd);
        break;
      case DEC_FP_CMP:
      case DEC_FP_CCMP:
      case DEC_CCMP_REG:
      case DEC_CCMP_IMM:
        mark_def(kSlotFlags);
        break;
      case DEC_NEON_OPAQUE: {
        const uint32_t w = static_cast<uint32_t>(d.imm_u);
        const bool is_ldst = (w & 0xBE000000u) == 0x0C000000u;
        if (is_ldst && ((w >> 22u) & 1u) == 0u) {
          mark_def(kSlotMemToken);
        } else if ((w & 0x9FE08400u) == 0x0E000400u &&
                   (((w >> 10u) & 0x1Fu) == 0x0Fu || ((w >> 10u) & 0x1Fu) == 0x0Bu)) {
          mark_gp(d.rd);
        } else {
          mark_vec(d.rd);
        }
        break;
      }
      case DEC_MSR:
      case DEC_BARRIER:
      case DEC_SVC:
        mark_def(kSlotMemToken);
        break;
      case DEC_PAC:
        if (d.subop == PAC_PACIASP || d.subop == PAC_AUTIASP ||
            d.subop == PAC_PACIBSP || d.subop == PAC_AUTIBSP ||
            d.subop == PAC_XPACLRI) {
          mark_gp(30u);
        } else if (d.subop == PAC_XPACI || d.subop == PAC_XPACD ||
                   d.subop == PAC_DATA || d.subop == PAC_DATA_Z || d.subop == PAC_GA) {
          mark_gp(d.rd);
        } else if (is_pac_call(d)) {
          mark_gp(0u);
          mark_def(kSlotMemToken);
          for (uint32_t s = 0u; s < kNumArchSlots; ++s) {
            if (call_clobber_for_slot(s, opts) != SLOT_PRESERVED) mark_def(s);
          }
        } else if (d.subop == PAC_BRAA || d.subop == PAC_BRAB || d.subop == PAC_BRAAZ || d.subop == PAC_BRABZ) {
          mark_def(kSlotMemToken);
        }
        break;
      default:
        break;
    }
  }
}

static inline uint8_t mem_flags_from_dec(const DecInsn& d) {
  uint8_t mf = IR_MEM_NONE;
  if ((d.flags & DEC_FLAG_SIGNED) != 0u) mf |= IR_MEM_SIGNED;
  if ((d.flags & DEC_FLAG_FP_SIMD) != 0u) mf |= IR_MEM_FP_SIMD;
  if ((d.flags & DEC_FLAG_ACQUIRE) != 0u) mf |= IR_MEM_ACQUIRE;
  if ((d.flags & DEC_FLAG_RELEASE) != 0u) mf |= IR_MEM_RELEASE;
  if (d.mem_kind == MEM_LITERAL) mf |= IR_MEM_LITERAL;
  return mf;
}

static constexpr uint32_t kMaxCalleeSlots = 20u;

struct CalleeSlotSpec {
  uint32_t slot;
  uint8_t is_vec;
  uint8_t reg_idx;
};

static uint32_t collect_callee_slots(const SsaBuildOptions& opts, CalleeSlotSpec out[kMaxCalleeSlots]) {
  uint32_t n = 0u;
  for (uint32_t r = 19u; r <= 30u; ++r) {
    if (opts.is_swift_abi && (r == 20u || r == 21u || r == 22u)) continue;
    out[n++] = CalleeSlotSpec{reg_slot_gp(static_cast<uint8_t>(r)), 0u, static_cast<uint8_t>(r)};
  }
  for (uint32_t v = 8u; v <= 15u; ++v) {
    out[n++] = CalleeSlotSpec{reg_slot_vec(static_cast<uint8_t>(v)), 1u, static_cast<uint8_t>(v)};
  }
  return n;
}

static void sort_i64(int64_t* a, uint32_t n) {
  if (n < 2u) return;
  for (uint32_t start = n / 2u; start > 0u; ) {
    --start;
    uint32_t root = start;
    while (root * 2u + 1u < n) {
      uint32_t child = root * 2u + 1u;
      if (child + 1u < n && a[child] < a[child + 1u]) ++child;
      if (a[root] < a[child]) {
        const int64_t tmp = a[root];
        a[root] = a[child];
        a[child] = tmp;
        root = child;
      } else {
        break;
      }
    }
  }
  for (uint32_t end = n; end > 1u; ) {
    --end;
    const int64_t tmp = a[0];
    a[0] = a[end];
    a[end] = tmp;
    uint32_t root = 0u;
    while (root * 2u + 1u < end) {
      uint32_t child = root * 2u + 1u;
      if (child + 1u < end && a[child] < a[child + 1u]) ++child;
      if (a[root] < a[child]) {
        const int64_t t2 = a[root];
        a[root] = a[child];
        a[child] = t2;
        root = child;
      } else {
        break;
      }
    }
  }
}

static bool has_escaped_in_range(const int64_t* sorted, uint32_t n, int64_t /*lo*/, int64_t hi) {
  // An escaped stack pointer with unknown access extent (including a CSEL/PHI arm)
  // can read or write forward from its base offset: any slot with hi > min_escaped_off
  // is reachable via *(ptr + k) for k >= 0.
  return n > 0u && sorted[0] < hi;
}

static bool has_exact_escaped_in_range(const int64_t* sorted, uint32_t n, int64_t lo, int64_t hi) {
  uint32_t l = 0u, r = n;
  while (l < r) {
    const uint32_t mid = l + (r - l) / 2u;
    if (sorted[mid] < lo) l = mid + 1u;
    else r = mid;
  }
  return l < n && sorted[l] < hi;
}

static inline bool inst_dec_insn(const SsaFunction& fn, const IrInst& ins, const DecInsn** out_dec) {
  if (!fn.dec || ins.pc < fn.base_addr) return false;
  const uint64_t diff = ins.pc - fn.base_addr;
  if ((diff & 3ULL) != 0ULL) return false;
  const uint64_t idx = diff >> 2u;
  if (idx >= fn.word_count) return false;
  *out_dec = &fn.dec[idx];
  return true;
}

static inline bool is_mem_write_inst(const IrInst& ins) {
  return ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
         ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS ||
         (ins.op == OP_NEON_INTRINSIC && (ins.subop == 0xFEu || ins.subop == IR_NEON_ST_LANE || ins.subop == IR_NEON_ST_STRUCT_REG));
}

static inline bool is_mem_read_inst(const IrInst& ins) {
  return ins.op == OP_MEM_LOAD || ins.op == OP_LOAD || ins.op == OP_ATOMIC_LOAD ||
         ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS ||
         (ins.op == OP_NEON_INTRINSIC && (ins.subop == 0xFDu || ins.subop == IR_NEON_LD1R || ins.subop == IR_NEON_LD_LANE || ins.subop == IR_NEON_LD_STRUCT_LANE));
}

static HexStatus mark_proven_callee_saved_spills(
    hex::Arena& arena,
    SsaFunction& fn,
    const SsaBuildOptions& opts,
    const uint32_t* exit_callee_vals,
    const uint8_t* exit_is_ret) {
  const uint32_t ni = fn.num_insts;
  const uint32_t nb = fn.num_blocks;
  if (ni == 0u || nb == 0u || !exit_callee_vals || !exit_is_ret) return HEX_OK;

  hex::ArenaScope sc(arena);

  SpOffsetTable sp_table{};
  if (!compute_sp_offsets(arena, arena, fn.insts, ni, fn.phi_args, fn.num_phi_args, &sp_table)) {
    return HEX_ERR_OOM;
  }
  if (sp_table.entry_sp_id == kNoVal) return HEX_OK;

  SpIntervalTable sp_iv{};
  if (!compute_sp_intervals(arena, arena, fn.insts, ni, fn.phi_args, fn.num_phi_args, sp_table, &sp_iv)) {
    return HEX_ERR_OOM;
  }

  MemSsaScratch ms{};
  MemSsaScratch ms_exit{};
  MemSsaScratch ms_fwd_l{};
  if (!ms.init(arena, ni) || !ms_exit.init(arena, ni) || !ms_fwd_l.init(arena, ni)) {
    return HEX_ERR_OOM;
  }

  uint32_t* use_off = hex::arena_alloc_zeroed<uint32_t>(arena, ni + 1u);
  uint32_t* use_cur = arena.alloc<uint32_t>(ni);
  uint8_t* has_external_use = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  uint8_t* val_escaped = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  int64_t* escaped_offs = arena.alloc<int64_t>(ni);
  uint32_t* mem_writes = arena.alloc<uint32_t>(ni);
  uint32_t* mem_reads = arena.alloc<uint32_t>(ni);
  uint32_t* blk_stamp = hex::arena_alloc_zeroed<uint32_t>(arena, nb);
  uint32_t* blk_queue = arena.alloc<uint32_t>(nb + 1u);
  uint32_t* ret_blks = arena.alloc<uint32_t>(nb);
  uint32_t* cand_ids = arena.alloc<uint32_t>(ni);
  int64_t* cand_lo = arena.alloc<int64_t>(ni);
  int64_t* cand_hi = arena.alloc<int64_t>(ni);
  uint32_t* is_cand_stamp = hex::arena_alloc_zeroed<uint32_t>(arena, ni);
  uint32_t* restore_stamp = hex::arena_alloc_zeroed<uint32_t>(arena, ni);
  uint32_t* restore_list = arena.alloc<uint32_t>(ni);
  int64_t* restore_lo = arena.alloc<int64_t>(ni);
  int64_t* restore_hi = arena.alloc<int64_t>(ni);
  uint8_t* proven_spill = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  uint8_t* proven_abi_save = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  uint8_t* proven_pre_escape = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  uint8_t* proven_frame = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  uint32_t* store_fail_stamp = hex::arena_alloc_zeroed<uint32_t>(arena, ni);
  // ARM64-MEM-005: test_callee_saved_spill_marking 1a restores X19
  // and then X29/X30. Only check a pending load against candidates
  // of its own register. Another register's walk reaches entry memory
  // without finding the spill and would invalidate a proven restore.
  constexpr uint8_t kPendingRestore = 2u;
  uint8_t* mark_restore = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  if (!use_off || !use_cur || !has_external_use || !val_escaped || !escaped_offs ||
      !mem_writes || !mem_reads || !blk_stamp || !blk_queue || !ret_blks ||
      !cand_ids || !cand_lo || !cand_hi || !is_cand_stamp || !restore_stamp ||
      !restore_list || !restore_lo || !restore_hi || !proven_spill || !proven_abi_save || !proven_pre_escape ||
      !proven_frame || !store_fail_stamp || !mark_restore) {
    return HEX_ERR_OOM;
  }

  bool has_dynamic_sp_escape = false;
  bool has_unbounded_sp_escape = false;
  bool has_dynamic_sp_read = false;
  bool has_dynamic_sp_write = false;
  uint32_t num_escaped_offs = 0u;
  uint32_t num_mem_writes = 0u;
  uint32_t num_mem_reads = 0u;

  auto record_sp_escape = [&](uint32_t root) {
    if (root == kNoVal || root >= ni) return;
    if (!sp_table.is_derived(root)) return;
    const bool fixed = sp_table.has_offset(root);
    // #10016 (test_sp_escape_reaches_call): start exposure at the
    // definition of each escaping dynamic address, even when we already
    // visited it as a PHI input. A later CSEL cannot affect an earlier
    // call unless there is a path back to it. Zero means no exposure.
    has_dynamic_sp_escape = true;
    if (!fixed) {
      has_unbounded_sp_escape = true;
      const uint32_t block = fn.insts[root].block;
      if (block < nb && (!blk_stamp[block] || root + 1u < blk_stamp[block])) {
        blk_stamp[block] = root + 1u;
      }
    }
    if (val_escaped[root]) return;
    // Keep concrete offsets too: an exact escape of a save slot
    // forbids even an ABI-only bound.
    uint32_t sp_w = 0u;
    val_escaped[root] = 1u;
    ms.worklist[sp_w++] = root;
    while (sp_w > 0u) {
      const uint32_t v = ms.worklist[--sp_w];
      if (sp_table.has_offset(v)) {
        escaped_offs[num_escaped_offs++] = sp_table.offset_of(v);
        continue;
      }
      const IrInst& vi = fn.insts[v];
      if (vi.dead) continue;
      auto push_arm = [&](uint32_t arm) {
        if (arm >= ni) return;
        if (!sp_table.is_derived(arm) || val_escaped[arm]) return;
        val_escaped[arm] = 1u;
        ms.worklist[sp_w++] = arm;
      };
      if (vi.op == OP_COPY && vi.width >= 64u) {
        push_arm(vi.src0);
      } else if (vi.op == OP_SELECT && vi.width >= 64u) {
        push_arm(vi.src1);
        push_arm(vi.src2);
      } else if (vi.op == OP_PHI && vi.width >= 64u && fn.phi_args && vi.phi_cnt > 0u &&
                 vi.phi_off <= fn.num_phi_args && vi.phi_cnt <= fn.num_phi_args - vi.phi_off) {
        for (uint32_t k = 0u; k < vi.phi_cnt; ++k) {
          push_arm(fn.phi_args[vi.phi_off + k].val);
        }
      }
    }
  };
  auto mark_external_and_escape = [&](uint32_t v) {
    if (v == kNoVal || v >= ni) return;
    has_external_use[v] = 1u;
    record_sp_escape(v);
  };
  auto check_dynamic_addr = [&](uint32_t /*addr*/) {
    // Dynamic SP-derived memory addresses (e.g. indexed local arrays, aligned SP)
    // are checked per candidate spill slot [lo, hi) via SpIntervalTable::may_overlap().
  };

  auto count_edge = [&](uint32_t def_id) {
    if (def_id < ni) ++use_off[def_id + 1u];
  };

  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || ins.block >= nb || !fn.cfg.reachable_mask[ins.block]) continue;
    if (is_mem_write_inst(ins)) {
      mem_writes[num_mem_writes++] = i;
      // #10016 R15 Role D (corpus 2204, 3576): record the earliest dynamic
      // SP-derived write per block so IR_CALL_BEFORE_DYNAMIC_ESCAPE never
      // covers calls at or after it.
      if (opts.check_executable_return_abi &&
          ins.src0 < ni && sp_table.is_derived(ins.src0) && !sp_table.has_offset(ins.src0)) {
        has_dynamic_sp_write = true;
        if (!blk_stamp[ins.block] || i + 1u < blk_stamp[ins.block]) {
          blk_stamp[ins.block] = i + 1u;
        }
      }
    }
    if (is_mem_read_inst(ins)) {
      mem_reads[num_mem_reads++] = i;
      // #10016, test_pre_escape_save_before_dynamic_sp_read (corpus 2324).
      // Record the earliest dynamic SP-derived read per block so
      // IR_CALL_BEFORE_DYNAMIC_ESCAPE never covers calls at or after it.
      if (ins.src0 < ni && sp_table.is_derived(ins.src0) && !sp_table.has_offset(ins.src0)) {
        has_dynamic_sp_read = true;
        if (!blk_stamp[ins.block] || i + 1u < blk_stamp[ins.block]) {
          blk_stamp[ins.block] = i + 1u;
        }
      }
    }

    if (ins.op == OP_NOP) continue;
    if (ins.op == OP_PHI) {
      if (fn.phi_args && ins.phi_cnt > 0u && ins.phi_off <= fn.num_phi_args &&
          ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
          if (pv != i) count_edge(pv);
        }
      }
      continue;
    }
    if (ins.op == OP_CALL_CLOBBER) {
      if (ins.subop == CLOBBER_KEEP_LO64 && ins.src1 != i) count_edge(ins.src1);
      continue;
    }

    if (ins.src0 != i) count_edge(ins.src0);
    if (ins.src1 != i && ins.src1 != ins.src0) count_edge(ins.src1);
    if (ins.src2 != i && ins.src2 != ins.src0 && ins.src2 != ins.src1) count_edge(ins.src2);

    if (fn.call_args && ins.call_arg_cnt > 0u &&
        ins.call_arg_off <= fn.num_call_args &&
        ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        const uint32_t av = fn.call_args[ins.call_arg_off + k];
        if (av != i) {
          count_edge(av);
          mark_external_and_escape(av);
        }
      }
    }

    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_CONST ||
        ins.op == OP_ADDR_GLOBAL || ins.op == OP_TRAP || ins.op == OP_EXCLUSIVE_CLEAR ||
        ins.op == OP_COPY || ins.op == OP_SELECT || ins.op == OP_ADD || ins.op == OP_SUB ||
        ins.op == OP_FLAG_SUB || ins.op == OP_FLAG_ADD || ins.op == OP_FLAG_TST) {
      // Value propagation / non-escaping defs.
    } else if (ins.op == OP_MEM_LOAD || ins.op == OP_LOAD || ins.op == OP_ATOMIC_LOAD ||
               (ins.op == OP_NEON_INTRINSIC && ins.subop == 0xFDu)) {
      check_dynamic_addr(ins.src0);
    } else if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
               ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS ||
               (ins.op == OP_NEON_INTRINSIC && ins.subop == 0xFEu)) {
      check_dynamic_addr(ins.src0);
      record_sp_escape(ins.src1);
      if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_CAS) record_sp_escape(ins.src2);
    } else {
      // OP_CALL / OP_ICALL / OP_TAILCALL / OP_SWITCH and all non-pointer-arithmetic ops.
      record_sp_escape(ins.src0);
      record_sp_escape(ins.src1);
      record_sp_escape(ins.src2);
    }
  }

  for (uint32_t b = 0u; b < nb; ++b) {
    if (!fn.cfg.reachable_mask[b]) continue;
    const BlockTerm& tm = fn.terms[b];
    if (tm.op == TERM_RET || tm.op == TERM_SWITCH) {
      mark_external_and_escape(tm.val);
    } else if (tm.op == TERM_COND_ZERO || tm.op == TERM_COND_BIT || tm.op == TERM_COND_FLAG) {
      if (tm.val != kNoVal && tm.val < ni) has_external_use[tm.val] = 1u;
    }
  }

  for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
    const SsaCallRegSnapshot& sn = fn.call_snaps[c];
    if (sn.call_inst >= ni) continue;
    const IrInst& ci = fn.insts[sn.call_inst];
    if (ci.dead || ci.block >= nb || !fn.cfg.reachable_mask[ci.block]) continue;

    uint64_t root_mask = 0ULL;
    bool have_proto_mask = false;
    const uint64_t target =
        (ci.op == OP_CALL || (ci.op == OP_TAILCALL && ci.subop == 0u)) ? ci.imm : 0ULL;
    if (fn.call_arg_roots_v2 != nullptr) {
      SsaBuildOptions::SsaCallArgRootInfo info{};
      if (fn.call_arg_roots_v2(fn.call_arg_roots_user, sn.call_inst, target, &info) &&
          info.proto_known) {
        have_proto_mask = true;
        root_mask = info.reg_mask;
      }
    } else if (fn.call_arg_roots != nullptr) {
      const uint64_t m = fn.call_arg_roots(fn.call_arg_roots_user, sn.call_inst, target);
      if (m != 0ULL) {
        have_proto_mask = true;
        root_mask = m;
      }
    }

    for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r) {
      mark_external_and_escape(sn.gp[r]);
    }
    if (opts.is_swift_abi) {
      for (uint32_t r = 20u; r <= 22u && r < kCallSnapGpRegs; ++r) {
        mark_external_and_escape(sn.gp[r]);
      }
    }
    if (have_proto_mask) {
      for (uint32_t r = 8u; r < kCallSnapGpRegs; ++r) {
        if ((root_mask & (1ULL << r)) != 0ULL) mark_external_and_escape(sn.gp[r]);
      }
    }
    for (uint32_t v = 0u; v < 8u && v < kCallSnapVecRegs; ++v) {
      mark_external_and_escape(sn.vec[v]);
    }
  }

  if (has_unbounded_sp_escape || has_dynamic_sp_read || has_dynamic_sp_write) {
    // All successors of an exposed block are exposed from entry. A
    // backedge into a seed also moves its first exposure to block entry.
    uint32_t tail = 0u;
    for (uint32_t b = 0u; b < nb; ++b) {
      if (blk_stamp[b]) blk_queue[tail++] = b;
    }
    for (uint32_t head = 0u; head < tail; ++head) {
      const uint32_t b = blk_queue[head];
      for (uint32_t e = fn.succ_off[b]; e < fn.succ_off[b + 1u]; ++e) {
        const uint32_t dst = static_cast<uint32_t>(fn.succ_dst[e]);
        if (dst >= nb) continue;
        if (!blk_stamp[dst]) blk_queue[tail++] = dst;
        blk_stamp[dst] = 1u;
      }
    }
    for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
      const uint32_t id = fn.call_snaps[c].call_inst;
      if (id >= ni || fn.insts[id].block >= nb) continue;
      const uint32_t first = blk_stamp[fn.insts[id].block];
      if (tail && (!first || id + 1u < first)) {
        fn.insts[id].call_arg_flags |= IR_CALL_BEFORE_DYNAMIC_ESCAPE;
      }
    }
    hex::mem_set(blk_stamp, 0, sizeof(uint32_t) * nb);
  }

  for (uint32_t i = 0u; i < ni; ++i) use_off[i + 1u] += use_off[i];
  const uint32_t total_uses = use_off[ni];
  uint32_t* use_dst = arena.alloc<uint32_t>(total_uses > 0u ? total_uses : 1u);
  if (!use_dst) return HEX_ERR_OOM;
  for (uint32_t i = 0u; i < ni; ++i) use_cur[i] = use_off[i];

  auto add_edge = [&](uint32_t def_id, uint32_t user_id) {
    if (def_id < ni) use_dst[use_cur[def_id]++] = user_id;
  };
  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || ins.block >= nb || !fn.cfg.reachable_mask[ins.block]) continue;
    if (ins.op == OP_NOP) continue;
    if (ins.op == OP_PHI) {
      if (fn.phi_args && ins.phi_cnt > 0u && ins.phi_off <= fn.num_phi_args &&
          ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
          if (pv != i) add_edge(pv, i);
        }
      }
      continue;
    }
    if (ins.op == OP_CALL_CLOBBER) {
      if (ins.subop == CLOBBER_KEEP_LO64 && ins.src1 != i) add_edge(ins.src1, i);
      continue;
    }
    if (ins.src0 != i) add_edge(ins.src0, i);
    if (ins.src1 != i && ins.src1 != ins.src0) add_edge(ins.src1, i);
    if (ins.src2 != i && ins.src2 != ins.src0 && ins.src2 != ins.src1) add_edge(ins.src2, i);
    if (fn.call_args && ins.call_arg_cnt > 0u &&
        ins.call_arg_off <= fn.num_call_args &&
        ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        const uint32_t av = fn.call_args[ins.call_arg_off + k];
        if (av != i) add_edge(av, i);
      }
    }
  }

  sort_i64(escaped_offs, num_escaped_offs);

  auto follow_copies = [&](uint32_t v) -> uint32_t {
    for (uint32_t step = 0u; step < ni && v != kNoVal && v < ni; ++step) {
      const IrInst& ins = fn.insts[v];
      if (ins.dead || ins.op != OP_COPY || ins.width < 64u) break;
      v = ins.src0;
    }
    return v;
  };

  auto sp_abs_resolve = [&](uint32_t addr, int64_t* out_off) -> bool {
    if (!sp_table.has_offset(addr)) return false;
    if (out_off) *out_off = sp_table.offset_of(addr);
    return true;
  };

  auto read_offset_bounds = [&](uint32_t rid, int64_t* out_lo, int64_t* out_hi) -> bool {
    const IrInst& rins = fn.insts[rid];
    if (rins.mem_bytes == 0u || !sp_table.has_offset(rins.src0)) return false;
    int64_t rlo = sp_table.offset_of(rins.src0);
    if (rins.op == OP_ATOMIC_LOAD && rins.src1 != kNoVal) {
      if (__builtin_add_overflow(rlo, static_cast<int64_t>(rins.imm), &rlo)) return false;
    }
    int64_t rhi = 0LL;
    if (__builtin_add_overflow(rlo, static_cast<int64_t>(rins.mem_bytes), &rhi)) return false;
    *out_lo = rlo;
    *out_hi = rhi;
    return true;
  };

  CalleeSlotSpec specs[kMaxCalleeSlots]{};
  const uint32_t num_specs = collect_callee_slots(opts, specs);

  uint32_t cs_by_slot[kNumArchSlots];
  for (uint32_t s = 0u; s < kNumArchSlots; ++s) cs_by_slot[s] = kNoVal;
  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead && ins.op == OP_CALLEE_SAVED && ins.slot < kNumArchSlots) {
      cs_by_slot[ins.slot] = i;
    }
  }

  uint32_t cur_blk_stamp = 0u;
  uint32_t cur_cand_stamp = 0u;
  uint32_t cur_rest_stamp = 0u;
  uint32_t cur_fail_stamp = 0u;

  // Record whether cs_id has clean spill-only uses (computed per slot).
  bool cs_step2_ok[kMaxCalleeSlots]{};
  uint32_t cs_cand_stamp[kMaxCalleeSlots]{};

  for (uint32_t s_idx = 0u; s_idx < num_specs; ++s_idx) {
    const CalleeSlotSpec& sp = specs[s_idx];
    const uint32_t cs_id = (sp.slot < kNumArchSlots) ? cs_by_slot[sp.slot] : kNoVal;
    if (cs_id == kNoVal) continue;
    const bool is_vec = (sp.is_vec != 0u);

    if (++cur_cand_stamp == 0u) {
      hex::mem_set(is_cand_stamp, 0, sizeof(uint32_t) * ni);
      cur_cand_stamp = 1u;
    }
    const uint32_t cst = cur_cand_stamp;
    cs_cand_stamp[s_idx] = cst;

    // 1. Collect candidate spill stores S for cs_id.
    uint32_t num_cands = 0u;
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead || ins.op != OP_MEM_STORE || ins.block >= nb ||
          !fn.cfg.reachable_mask[ins.block]) {
        continue;
      }
      if ((ins.mem_flags & IR_MEM_VOLATILE) != 0u) continue;
      if (!(ins.mem_bytes == 8u || (is_vec && ins.mem_bytes == 16u))) continue;
      if (follow_copies(ins.src1) != cs_id) continue;
      if (!sp_table.has_offset(ins.src0)) continue;
      const int64_t lo = sp_table.offset_of(ins.src0);
      int64_t hi = 0LL;
      if (__builtin_add_overflow(lo, static_cast<int64_t>(ins.mem_bytes), &hi)) continue;
      if (!(lo < 0LL && hi <= 0LL)) continue;
      is_cand_stamp[i] = cst;
      cand_lo[i] = lo;
      cand_hi[i] = hi;
      cand_ids[num_cands++] = i;
    }
    if (num_cands == 0u) continue;

    // #10016, test_single_gp_window (767, 963). STR X20,[SP,#-32]!
    // and LDR X20,[SP],#32 enclose one BL/BLR. Record the exact
    // writeback pair before DCE drops the reload. An LDP would also
    // read the unsaved second word. Do not elide the store or assume
    // the callee cannot observe it, even when X20 has other uses.
    if (!is_vec && sp.reg_idx == 20u && nb == 1u && exit_is_ret[0] && fn.terms[0].op == TERM_RET &&
        num_cands == 1u && fn.call_snaps && fn.num_call_snaps == 1u) {
      const uint32_t sid = cand_ids[0];
      const uint32_t lid = follow_copies(exit_callee_vals[s_idx]);
      const uint32_t call = fn.call_snaps[0].call_inst;
      const DecInsn *save = nullptr, *restore = nullptr;
      const uint32_t self = follow_copies(fn.call_snaps[0].gp[20]);
      if (sid < self && self < call && call < lid && lid < ni && cand_lo[sid] == -32 &&
          fn.insts[self].op == OP_MEM_LOAD && fn.insts[self].reg_class == REG_CLASS_GP &&
          fn.insts[self].mem_bytes == 8u && !(fn.insts[self].mem_flags & IR_MEM_VOLATILE) &&
          follow_copies(fn.insts[self].src0) == cs_id &&
          fn.insts[lid].op == OP_MEM_LOAD && sp_table.has_offset(fn.insts[lid].src0) &&
          sp_table.offset_of(fn.insts[lid].src0) == cand_lo[sid] &&
          inst_dec_insn(fn, fn.insts[sid], &save) && inst_dec_insn(fn, fn.insts[lid], &restore) &&
          save->kind == DEC_MEM_STORE && save->addr_mode == ADDR_PRE_INDEX && save->imm_s == -32 &&
          restore->kind == DEC_MEM_LOAD && restore->addr_mode == ADDR_POST_INDEX && restore->imm_s == 32 &&
          save->rn == 31u && restore->rn == 31u && save->rd == sp.reg_idx && restore->rd == sp.reg_idx &&
          save->aux == 8u && restore->aux == 8u && !((save->flags | restore->flags) & DEC_FLAG_FP_SIMD))
        fn.insts[call].call_arg_flags |= IR_CALL_SAVED_RECEIVER;
    }

    // 2. Forward BFS from cs_id through OP_COPY / OP_PHI (/ CLOBBER_KEEP_LO64 for VEC).
    bool bad_use = (has_external_use[cs_id] != 0u);
    const uint32_t st_fwd = ms.next_stamp();
    if (!bad_use) {
      uint32_t qh = 0u, qt = 0u;
      ms.stamp[cs_id] = st_fwd;
      ms.worklist[qt++] = cs_id;
      while (qh < qt && !bad_use) {
        const uint32_t u = ms.worklist[qh++];
        for (uint32_t e = use_off[u]; e < use_off[u + 1u]; ++e) {
          const uint32_t user = use_dst[e];
          const IrInst& ui = fn.insts[user];
          if ((ui.op == OP_COPY && ui.width >= 64u) ||
              (ui.op == OP_PHI && ui.width >= 64u) ||
              (is_vec && ui.op == OP_CALL_CLOBBER && ui.subop == CLOBBER_KEEP_LO64 && ui.src1 == u)) {
            if (has_external_use[user] != 0u) {
              bad_use = true;
              break;
            }
            if (ms.stamp[user] != st_fwd) {
              ms.stamp[user] = st_fwd;
              ms.worklist[qt++] = user;
            }
          } else if (is_cand_stamp[user] == cst) {
            if (follow_copies(ui.src0) == cs_id) {
              bad_use = true;
              break;
            }
          } else {
            bad_use = true;
            break;
          }
        }
      }
      for (uint32_t ci = 0u; ci < num_cands && !bad_use; ++ci) {
        const uint32_t sid = cand_ids[ci];
        if (fn.insts[sid].src0 < ni && ms.stamp[fn.insts[sid].src0] == st_fwd) {
          bad_use = true;
        }
      }
    }
    if (bad_use) continue;
    cs_step2_ok[s_idx] = true;

    // 3. Validate each candidate spill store S.
    if (++cur_fail_stamp == 0u) {
      hex::mem_set(store_fail_stamp, 0, sizeof(uint32_t) * ni);
      cur_fail_stamp = 1u;
    }
    const uint32_t fail_st = cur_fail_stamp;

    for (uint32_t ci = 0u; ci < num_cands; ++ci) {
      const uint32_t sid = cand_ids[ci];
      const IrInst& s_ins = fn.insts[sid];
      const int64_t lo = cand_lo[sid];
      const int64_t hi = cand_hi[sid];
      const uint32_t b_s = s_ins.block;

      // An interior pointer can reach the frame record backwards. Do not
      // give STP x29/x30 an elision exception. A later bounded-call analysis
      // may establish disjoint access independently.
      const bool elidable_escape_blocked =
          has_dynamic_sp_escape ||
          has_escaped_in_range(escaped_offs, num_escaped_offs, lo, hi);
      const bool exact_slot_escaped =
          has_exact_escaped_in_range(escaped_offs, num_escaped_offs, lo, hi);
      if (elidable_escape_blocked && exact_slot_escaped) {
        store_fail_stamp[sid] = fail_st;
        continue;
      }

      // Compute CFG blocks reachable from b_s.
      if (++cur_blk_stamp == 0u) {
        hex::mem_set(blk_stamp, 0, sizeof(uint32_t) * nb);
        cur_blk_stamp = 1u;
      }
      const uint32_t bst = cur_blk_stamp;
      uint32_t bqh = 0u, bqt = 0u;
      uint32_t num_ret_blks = 0u;
      blk_stamp[b_s] = bst;
      blk_queue[bqt++] = b_s;
      while (bqh < bqt) {
        const uint32_t blk = blk_queue[bqh++];
        if (exit_is_ret[blk] != 0u) ret_blks[num_ret_blks++] = blk;
        for (uint32_t e = fn.succ_off[blk]; e < fn.succ_off[blk + 1u]; ++e) {
          const int32_t dst = fn.succ_dst[e];
          if (dst >= 0 && static_cast<uint32_t>(dst) < nb &&
              fn.cfg.reachable_mask[static_cast<uint32_t>(dst)] &&
              blk_stamp[static_cast<uint32_t>(dst)] != bst) {
            blk_stamp[static_cast<uint32_t>(dst)] = bst;
            blk_queue[bqt++] = static_cast<uint32_t>(dst);
          }
        }
      }

      if (num_ret_blks == 0u) {
        // Special entry frame-record rule for non-returning functions.
        store_fail_stamp[sid] = fail_st;
        if (elidable_escape_blocked) continue;
        if (is_vec || (sp.reg_idx != 29u && sp.reg_idx != 30u)) continue;
        const DecInsn* dec_s = nullptr;
        if (!inst_dec_insn(fn, s_ins, &dec_s) || dec_s->kind != DEC_STP ||
            (dec_s->flags & DEC_FLAG_FP_SIMD) != 0u ||
            dec_s->rd != 29u || dec_s->rm != 30u || dec_s->aux != 8u) {
          continue;
        }
        const uint32_t pid = (sp.reg_idx == 29u) ? (sid + 1u) : (sid > 0u ? sid - 1u : kNoVal);
        if (pid >= ni) continue;
        const IrInst& p_ins = fn.insts[pid];
        if (p_ins.dead || p_ins.op != OP_MEM_STORE || p_ins.block != b_s || p_ins.pc != s_ins.pc ||
            (p_ins.mem_flags & IR_MEM_VOLATILE) != 0u || p_ins.mem_bytes != 8u ||
            !sp_table.has_offset(p_ins.src0)) {
          continue;
        }
        const int64_t p_lo = sp_table.offset_of(p_ins.src0);
        int64_t p_hi = 0LL;
        if (__builtin_add_overflow(p_lo, 8LL, &p_hi)) continue;
        if (sp.reg_idx == 29u) {
          if (p_lo != hi) continue;
        } else {
          if (p_hi != lo) continue;
        }
        const uint8_t partner_reg = (sp.reg_idx == 29u) ? 30u : 29u;
        const uint32_t partner_cs = cs_by_slot[reg_slot_gp(partner_reg)];
        if (partner_cs == kNoVal || follow_copies(p_ins.src1) != partner_cs) continue;
        if (has_escaped_in_range(escaped_offs, num_escaped_offs, p_lo, p_hi)) continue;

        // Verify neither S nor partner is read or overwritten.
        auto check_noreturn_clean = [&](uint32_t store_id, int64_t slo, int64_t shi) -> bool {
          const IrInst& st_i = fn.insts[store_id];
          if (st_i.mem_token < ni &&
              memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                          st_i.mem_token, store_id, slo, shi, sp_abs_resolve, ms)) {
            return false;
          }
          for (uint32_t wi = 0u; wi < num_mem_writes; ++wi) {
            const uint32_t wid = mem_writes[wi];
            if (wid == store_id) continue;
            const IrInst& wi_ins = fn.insts[wid];
            if (!sp_table.has_offset(wi_ins.src0)) {
              if (sp_table.is_derived(wi_ins.src0) &&
                  sp_iv.may_overlap(wi_ins.src0, wi_ins.mem_bytes, slo, shi)) {
                if (wi_ins.mem_token >= ni ||
                    memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                                wi_ins.mem_token, store_id, slo, shi,
                                                sp_abs_resolve, ms)) {
                  return false;
                }
              }
              continue;
            }
            if (wi_ins.mem_bytes == 0u) return false;
            const int64_t wlo = sp_table.offset_of(wi_ins.src0);
            int64_t whi = 0LL;
            if (__builtin_add_overflow(wlo, static_cast<int64_t>(wi_ins.mem_bytes), &whi)) return false;
            if (whi <= slo || wlo >= shi) continue;
            const int64_t ov_lo = (wlo > slo) ? wlo : slo;
            const int64_t ov_hi = (whi < shi) ? whi : shi;
            if (wi_ins.mem_token >= ni ||
                memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                            wi_ins.mem_token, store_id, ov_lo, ov_hi,
                                            sp_abs_resolve, ms)) {
              return false;
            }
          }
          for (uint32_t ri = 0u; ri < num_mem_reads; ++ri) {
            const uint32_t rid = mem_reads[ri];
            const IrInst& ri_ins = fn.insts[rid];
            if (!sp_table.has_offset(ri_ins.src0)) {
              if (sp_table.is_derived(ri_ins.src0) &&
                  sp_iv.may_overlap(ri_ins.src0, ri_ins.mem_bytes, slo, shi)) {
                if (ri_ins.mem_token >= ni ||
                    memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                                ri_ins.mem_token, store_id, slo, shi,
                                                sp_abs_resolve, ms)) {
                  return false;
                }
              }
              continue;
            }
            int64_t rlo = 0LL, rhi = 0LL;
            if (!read_offset_bounds(rid, &rlo, &rhi)) return false;
            if (rhi <= slo || rlo >= shi) continue;
            const int64_t ov_lo = (rlo > slo) ? rlo : slo;
            const int64_t ov_hi = (rhi < shi) ? rhi : shi;
            if (ri_ins.mem_token >= ni ||
                memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                            ri_ins.mem_token, store_id, ov_lo, ov_hi,
                                            sp_abs_resolve, ms)) {
              return false;
            }
          }
          return true;
        };
        if (check_noreturn_clean(sid, lo, hi) && check_noreturn_clean(pid, p_lo, p_hi)) {
          // Verify partner's CS register also has no non-spill uses.
          bool partner_uses_ok = false;
          for (uint32_t ps = 0u; ps < num_specs; ++ps) {
            if (specs[ps].slot == reg_slot_gp(partner_reg)) {
              // If partner hasn't been checked yet (e.g. x30 after x29), defer;
              // if x29 already checked (when s_idx is x30), cs_step2_ok[ps] is known.
              // Also check directly if partner_reg == 30 (since x29 runs before x30).
              if (ps < s_idx) partner_uses_ok = cs_step2_ok[ps];
              else {
                // Quick forward check on partner_cs.
                partner_uses_ok = (has_external_use[partner_cs] == 0u);
                if (partner_uses_ok) {
                  const uint32_t p_st = ms.next_stamp();
                  uint32_t pqh = 0u, pqt = 0u;
                  ms.stamp[partner_cs] = p_st;
                  ms.worklist[pqt++] = partner_cs;
                  while (pqh < pqt && partner_uses_ok) {
                    const uint32_t u = ms.worklist[pqh++];
                    for (uint32_t e = use_off[u]; e < use_off[u + 1u]; ++e) {
                      const uint32_t user = use_dst[e];
                      const IrInst& ui = fn.insts[user];
                      if ((ui.op == OP_COPY && ui.width >= 64u) ||
                          (ui.op == OP_PHI && ui.width >= 64u)) {
                        if (has_external_use[user] != 0u) { partner_uses_ok = false; break; }
                        if (ms.stamp[user] != p_st) {
                          ms.stamp[user] = p_st;
                          ms.worklist[pqt++] = user;
                        }
                      } else if (user == pid && follow_copies(ui.src1) == partner_cs &&
                                 follow_copies(ui.src0) != partner_cs) {
                        // ok
                      } else if (ui.op == OP_MEM_STORE && !ui.dead &&
                                 !(ui.mem_flags & IR_MEM_VOLATILE) && ui.mem_bytes == 8u &&
                                 follow_copies(ui.src1) == partner_cs &&
                                 sp_table.has_offset(ui.src0)) {
                        // another spill candidate of partner_cs
                      } else {
                        partner_uses_ok = false;
                        break;
                      }
                    }
                  }
                }
              }
              break;
            }
          }
          if (partner_uses_ok) {
            proven_frame[sid] = 1u;
            proven_frame[pid] = 1u;
          }
        }
        continue;
      }

      // >= 1 returning exits reachable from b_s.
      bool s_ok = true;
      if (++cur_rest_stamp == 0u) {
        hex::mem_set(restore_stamp, 0, sizeof(uint32_t) * ni);
        cur_rest_stamp = 1u;
      }
      const uint32_t rst = cur_rest_stamp;
      uint32_t num_restores = 0u;
      bool has_matching_slot_restore = false;

      const uint32_t est = ms_exit.next_stamp();
      uint32_t eqh = 0u, eqt = 0u;
      for (uint32_t ri = 0u; ri < num_ret_blks && s_ok; ++ri) {
        const uint32_t rb = ret_blks[ri];
        const uint32_t ev = exit_callee_vals[static_cast<size_t>(rb) * kMaxCalleeSlots + s_idx];
        if (ev >= ni) {
          s_ok = false;
          break;
        }
        if (ms_exit.stamp[ev] != est) {
          ms_exit.stamp[ev] = est;
          ms_exit.worklist[eqt++] = ev;
        }
      }

      while (eqh < eqt && s_ok) {
        const uint32_t val = ms_exit.worklist[eqh++];
        if (val == cs_id) continue;
        const IrInst& vi = fn.insts[val];
        if (vi.dead || vi.block >= nb || !fn.cfg.reachable_mask[vi.block]) {
          s_ok = false;
          break;
        }
        if (vi.op == OP_COPY && vi.width >= 64u) {
          if (vi.src0 >= ni) { s_ok = false; break; }
          if (ms_exit.stamp[vi.src0] != est) {
            ms_exit.stamp[vi.src0] = est;
            ms_exit.worklist[eqt++] = vi.src0;
          }
        } else if (vi.op == OP_PHI && vi.width >= 64u) {
          if (!fn.phi_args || vi.phi_cnt == 0u || vi.phi_off > fn.num_phi_args ||
              vi.phi_cnt > fn.num_phi_args - vi.phi_off) {
            s_ok = false;
            break;
          }
          for (uint32_t k = 0u; k < vi.phi_cnt; ++k) {
            const uint32_t pv = fn.phi_args[vi.phi_off + k].val;
            if (pv >= ni) { s_ok = false; break; }
            if (ms_exit.stamp[pv] != est) {
              ms_exit.stamp[pv] = est;
              ms_exit.worklist[eqt++] = pv;
            }
          }
        } else if (is_vec && s_ins.mem_bytes == 8u &&
                   vi.op == OP_CALL_CLOBBER && vi.subop == CLOBBER_KEEP_LO64) {
          if (vi.src1 >= ni) { s_ok = false; break; }
          if (ms_exit.stamp[vi.src1] != est) {
            ms_exit.stamp[vi.src1] = est;
            ms_exit.worklist[eqt++] = vi.src1;
          }
        } else if (vi.op == OP_MEM_LOAD && !vi.dead &&
                   (vi.mem_flags & IR_MEM_VOLATILE) == 0u &&
                   vi.mem_bytes == s_ins.mem_bytes &&
                   sp_table.has_offset(vi.src0)) {
          const int64_t l_lo = sp_table.offset_of(vi.src0);
          int64_t l_hi = 0LL;
          if (__builtin_add_overflow(l_lo, static_cast<int64_t>(vi.mem_bytes), &l_hi) ||
              !(l_lo < 0LL && l_hi <= 0LL)) {
            s_ok = false;
            break;
          }
          if (restore_stamp[val] != rst) {
            restore_stamp[val] = rst;
            restore_lo[num_restores] = l_lo;
            restore_hi[num_restores] = l_hi;
            restore_list[num_restores++] = val;
            if (l_lo == lo && l_hi == hi) has_matching_slot_restore = true;
          }
        } else {
          s_ok = false;
          break;
        }
      }

      if (!s_ok || num_restores == 0u || !has_matching_slot_restore) {
        store_fail_stamp[sid] = fail_st;
        continue;
      }

      const bool is_entry_gp_prologue_save =
          opts.check_executable_return_abi &&
          !is_vec && sp.reg_idx >= 19u && sp.reg_idx <= 30u && b_s == 0u &&
          s_ins.mem_bytes == 8u;
      bool blocked_by_dynamic_write = false;
      bool reached_self_S = false;
      for (uint32_t rli = 0u; rli < num_restores && s_ok; ++rli) {
        const uint32_t lid = restore_list[rli];
        const int64_t l_lo = restore_lo[rli];
        const int64_t l_hi = restore_hi[rli];

        // Forward check from L: zero non-exit uses via COPY/PHI(/CLOBBER_KEEP_LO64).
        if (has_external_use[lid] != 0u) {
          s_ok = false;
          break;
        }
        const uint32_t fl_st = ms_fwd_l.next_stamp();
        uint32_t fqh = 0u, fqt = 0u;
        ms_fwd_l.stamp[lid] = fl_st;
        ms_fwd_l.worklist[fqt++] = lid;
        while (fqh < fqt && s_ok) {
          const uint32_t u = ms_fwd_l.worklist[fqh++];
          for (uint32_t e = use_off[u]; e < use_off[u + 1u]; ++e) {
            const uint32_t user = use_dst[e];
            const IrInst& ui = fn.insts[user];
            if ((ui.op == OP_COPY && ui.width >= 64u) ||
                (ui.op == OP_PHI && ui.width >= 64u) ||
                (is_vec && s_ins.mem_bytes == 8u &&
                 ui.op == OP_CALL_CLOBBER && ui.subop == CLOBBER_KEEP_LO64 && ui.src1 == u)) {
              if (has_external_use[user] != 0u) {
                s_ok = false;
                break;
              }
              if (ms_fwd_l.stamp[user] != fl_st) {
                ms_fwd_l.stamp[user] = fl_st;
                ms_fwd_l.worklist[fqt++] = user;
              }
            } else {
              s_ok = false;
              break;
            }
          }
        }
        if (!s_ok) break;

        // Backward Memory SSA walk from L.mem_token (no cap).
        const uint32_t ltok = fn.insts[lid].mem_token;
        if (ltok >= ni) {
          s_ok = false;
          break;
        }
        const uint32_t m_st = ms.next_stamp();
        uint32_t mqh = 0u, mqt = 0u;
        ms.stamp[ltok] = m_st;
        ms.worklist[mqt++] = ltok;
        while (mqh < mqt && s_ok) {
          const uint32_t tok = ms.worklist[mqh++];
          if (tok >= ni) { s_ok = false; break; }
          const IrInst& ti = fn.insts[tok];
          if (ti.dead || ti.block >= nb || !fn.cfg.reachable_mask[ti.block]) {
            s_ok = false;
            break;
          }
          if (ti.op == OP_PARAM && ti.reg_class == REG_CLASS_MEM) {
            s_ok = false;
            break;
          }
          if (is_cand_stamp[tok] == cst && cand_lo[tok] == l_lo && cand_hi[tok] == l_hi) {
            if (tok == sid) reached_self_S = true;
            continue;
          }
          if (is_mem_write_inst(ti)) {
            if (!sp_table.has_offset(ti.src0)) {
              if (sp_table.is_derived(ti.src0) &&
                  sp_iv.may_overlap(ti.src0, ti.mem_bytes, l_lo, l_hi)) {
                if (is_entry_gp_prologue_save) {
                  blocked_by_dynamic_write = true;
                } else {
                  s_ok = false;
                  break;
                }
              }
            } else {
              if (ti.mem_bytes == 0u) { s_ok = false; break; }
              const int64_t wlo = sp_table.offset_of(ti.src0);
              int64_t whi = 0LL;
              if (__builtin_add_overflow(wlo, static_cast<int64_t>(ti.mem_bytes), &whi)) {
                s_ok = false;
                break;
              }
              if (whi > l_lo && wlo < l_hi) {
                s_ok = false;
                break;
              }
            }
          }
          s_ok = ms.enqueue_memory_inputs(ti, fn.phi_args, fn.num_phi_args, mqt);
        }
      }

      if (!s_ok || !reached_self_S) {
        store_fail_stamp[sid] = fail_st;
        continue;
      }

      // Reject S if any non-restore live memory read R overlapping [lo, hi) may see S.
      // A dynamic SP-derived read prevents elision and post-read ABI bounds, but
      // S still bounds calls strictly before any dynamic SP read/escape
      // (IR_MEM_PRE_ESCAPE_SAVE, #10016).
      bool blocked_by_dynamic_read = false;
      for (uint32_t ri = 0u; ri < num_mem_reads && s_ok; ++ri) {
        const uint32_t rid = mem_reads[ri];
        if (restore_stamp[rid] == rst) continue;
        const IrInst& rins = fn.insts[rid];
        if (!sp_table.has_offset(rins.src0)) {
          if (sp_table.is_derived(rins.src0) &&
              sp_iv.may_overlap(rins.src0, rins.mem_bytes, lo, hi)) {
            if (rins.mem_token >= ni ||
                memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                            rins.mem_token, sid, lo, hi,
                                            sp_abs_resolve, ms)) {
              blocked_by_dynamic_read = true;
            }
          }
          continue;
        }
        int64_t rlo = 0LL, rhi = 0LL;
        if (!read_offset_bounds(rid, &rlo, &rhi)) {
          s_ok = false;
          break;
        }
        if (rhi <= lo || rlo >= hi) continue;
        const int64_t ov_lo = (rlo > lo) ? rlo : lo;
        const int64_t ov_hi = (rhi < hi) ? rhi : hi;
        if (rins.mem_token >= ni ||
            memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                        rins.mem_token, sid, ov_lo, ov_hi,
                                        sp_abs_resolve, ms)) {
          s_ok = false;
          break;
        }
      }

      if (!s_ok) {
        store_fail_stamp[sid] = fail_st;
        continue;
      }

      if (blocked_by_dynamic_read || blocked_by_dynamic_write) {
        proven_pre_escape[sid] = 1u;
      } else if (!elidable_escape_blocked) {
        proven_spill[sid] = 1u;
        for (uint32_t rli = 0u; rli < num_restores; ++rli) {
          if (restore_lo[rli] == lo && restore_hi[rli] == hi) {
            mark_restore[restore_list[rli]] = kPendingRestore;
          }
        }
      } else {
        // PR #10016 / HeyDeer 4888750080: an opaque callee receiving SP+16
        // can read the saved X30 at SP+8 (negative displacement). A fixed
        // escape above the store is ABI evidence only, never an elision proof.
        // Regression: test_arm64_wave2_semantic_decode_native, cluster 7b.
        proven_abi_save[sid] = 1u;
      }
    }

    // Ensure no restore load marked for this cs_id can be reached from a failed candidate store of cs_id.
    for (uint32_t lid = 0u; lid < ni; ++lid) {
      if (mark_restore[lid] != kPendingRestore) continue;
      const IrInst& lins = fn.insts[lid];
      if (lins.op != OP_MEM_LOAD || lins.mem_token >= ni) {
        mark_restore[lid] = 0u;
        continue;
      }
      const int64_t l_lo = sp_table.offset_of(lins.src0);
      const int64_t l_hi = l_lo + static_cast<int64_t>(lins.mem_bytes);
      const uint32_t m_st = ms.next_stamp();
      uint32_t mqh = 0u, mqt = 0u;
      ms.stamp[lins.mem_token] = m_st;
      ms.worklist[mqt++] = lins.mem_token;
      bool all_proven = true;
      while (mqh < mqt && all_proven) {
        const uint32_t tok = ms.worklist[mqh++];
        if (tok >= ni) { all_proven = false; break; }
        const IrInst& ti = fn.insts[tok];
        if (is_cand_stamp[tok] == cst && cand_lo[tok] == l_lo && cand_hi[tok] == l_hi) {
          if (!proven_spill[tok]) all_proven = false;
          continue;
        }
        all_proven = ms.enqueue_memory_inputs(ti, fn.phi_args, fn.num_phi_args, mqt);
      }
      mark_restore[lid] = all_proven ? 1u : 0u;
    }
  }

  // Apply IR_MEM_CALLEE_SPILL, IR_MEM_PROLOGUE_CALLEE_SAVE, and
  // IR_MEM_FRAME_RECORD flags.
  for (uint32_t i = 0u; i < ni; ++i) {
    if (proven_spill[i] != 0u) {
      fn.insts[i].mem_flags |= IR_MEM_CALLEE_SPILL;
    }
    if ((proven_abi_save[i] & 1u) != 0u) {
      fn.insts[i].call_arg_flags |= has_unbounded_sp_escape
          ? IR_MEM_PRE_ESCAPE_SAVE : IR_MEM_PROLOGUE_CALLEE_SAVE;
    }
    if (proven_pre_escape[i] != 0u) {
      fn.insts[i].call_arg_flags |= IR_MEM_PRE_ESCAPE_SAVE;
    }
    if (mark_restore[i] != 0u) {
      fn.insts[i].mem_flags |= IR_MEM_CALLEE_SPILL;
    }
    if (proven_frame[i] != 0u) {
      fn.insts[i].mem_flags |= IR_MEM_FRAME_RECORD;
    }
  }

  // Also set IR_MEM_FRAME_RECORD on proven returning x29/x30 DEC_STP pairs.
  for (uint32_t i = 0u; i + 1u < ni; ++i) {
    if (!proven_spill[i] || !proven_spill[i + 1u]) continue;
    const IrInst& s0 = fn.insts[i];
    const IrInst& s1 = fn.insts[i + 1u];
    if (s0.op != OP_MEM_STORE || s1.op != OP_MEM_STORE || s0.pc != s1.pc || s0.block != s1.block) {
      continue;
    }
    const DecInsn* dec_s = nullptr;
    if (!inst_dec_insn(fn, s0, &dec_s) || dec_s->kind != DEC_STP ||
        (dec_s->flags & DEC_FLAG_FP_SIMD) != 0u ||
        dec_s->rd != 29u || dec_s->rm != 30u || dec_s->aux != 8u) {
      continue;
    }
    fn.insts[i].mem_flags |= IR_MEM_FRAME_RECORD;
    fn.insts[i + 1u].mem_flags |= IR_MEM_FRAME_RECORD;
  }

  return HEX_OK;
}

// REG-IV-S3-X0-WRITEBACK-RETURN: find pre/post-index results of base X0 that
// reach a RET. *result_only is set when one of them is read by no instruction
// other than the memory access that produced it. Returns false on OOM.
bool find_returned_x0_writeback(hex::Arena& arena, const SsaFunction& fn, bool* found,
                                bool* result_only) {
  *found = false;
  *result_only = false;
  if (!fn.dec || !fn.word_count || !fn.num_insts) return true;
  hex::ArenaScope scope(arena);
  const uint32_t ni = fn.num_insts;
  uint8_t* seen = hex::arena_alloc_zeroed<uint8_t>(arena, ni);
  uint32_t* work = arena.alloc<uint32_t>(ni);
  if (!seen || !work) return false;
  uint32_t count = 0u;
  auto push = [&](uint32_t id) {
    if (id >= ni || seen[id]) return;
    seen[id] = 1u;
    work[count++] = id;
  };
  // Follow COPY and PHI inputs of everything pushed from index `from`.
  auto close = [&](uint32_t from) {
    for (uint32_t j = from; j < count; ++j) {
      const IrInst& v = fn.insts[work[j]];
      if (v.op == OP_COPY) push(v.src0);
      if (v.op != OP_PHI || !fn.phi_args) continue;
      for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
        const PhiArg& arm = fn.phi_args[v.phi_off + k];
        if (arm.pred_blk >= fn.num_blocks || fn.cfg.reachable_mask[arm.pred_blk]) push(arm.val);
      }
    }
  };
  auto is_x0_writeback = [&](uint32_t id) {
    const IrInst& v = fn.insts[id];
    if (v.op != OP_ADD || v.pc < fn.dec[0].pc) return false;
    const uint64_t word = (v.pc - fn.dec[0].pc) / 4u;
    if (word >= fn.word_count) return false;
    const DecInsn& d = fn.dec[word];
    return d.rn == 0u && (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX);
  };

  for (uint32_t b = 0u; b < fn.num_blocks; ++b)
    if (fn.cfg.reachable_mask[b] && fn.terms[b].op == TERM_RET) push(fn.terms[b].val);
  close(0u);
  uint32_t* roots = arena.alloc<uint32_t>(count ? count : 1u);
  if (!roots) return false;
  uint32_t num_roots = 0u;
  for (uint32_t j = 0u; j < count; ++j)
    if (is_x0_writeback(work[j])) roots[num_roots++] = work[j];
  if (!num_roots) return true;
  *found = true;

  // Mark every value read by a real consumer, through COPY and PHI. The access
  // `str w1,[x0,#4]!` addresses memory with its own writeback result; that is
  // not a later read.
  for (uint32_t i = 0u; i < ni; ++i) seen[i] = 0u;
  count = 0u;
  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& v = fn.insts[i];
    if (v.op == OP_PHI || v.op == OP_COPY || !fn.cfg.reachable_mask[v.block]) continue;
    const uint32_t srcs[] = {v.src0, v.src1, v.src2};
    for (const uint32_t src : srcs)
      if (src < ni && !(is_x0_writeback(src) && fn.insts[src].pc == v.pc)) push(src);
    for (uint32_t k = 0u; fn.call_args && k < v.call_arg_cnt; ++k)
      if (v.call_arg_off + k < fn.num_call_args) push(fn.call_args[v.call_arg_off + k]);
  }
  for (uint32_t b = 0u; b < fn.num_blocks; ++b)
    if (fn.cfg.reachable_mask[b] && fn.terms[b].op != TERM_RET) push(fn.terms[b].val);
  close(0u);
  for (uint32_t j = 0u; j < num_roots; ++j)
    if (!seen[roots[j]]) *result_only = true;
  return true;
}

}  // namespace

bool dec_insn_may_write_gp_reg(const DecInsn& d, uint8_t reg) {
  return insn_writes_gp_reg(d, reg);
}

bool is_known_noreturn_symbol(const char* sym, uint32_t len) {
  if (!sym || sym[0] == '\0') return false;
  uint32_t n = 0u;
  if (len > 0u) {
    while (n < len && sym[n] != '\0') ++n;
  } else {
    while (n < 256u && sym[n] != '\0') ++n;
  }
  uint32_t start = 0u;
  auto has_pfx = [&](const char* pfx, uint32_t plen) -> bool {
    if (start + plen > n) return false;
    for (uint32_t i = 0u; i < plen; ++i) {
      if (sym[start + i] != pfx[i]) return false;
    }
    return true;
  };
  if (has_pfx("sym.imp.", 8u)) start += 8u;
  else if (has_pfx("imp___stubs__", 13u)) start += 13u;
  else if (has_pfx("imp.", 4u)) start += 4u;
  else if (has_pfx("plt.", 4u)) start += 4u;
  else if (has_pfx("__imp_", 6u)) start += 6u;
  else if (has_pfx("j_", 2u)) start += 2u;

  uint32_t end = start;
  while (end < n && sym[end] != '@') ++end;

  // Check _Exit / __Exit (Darwin) before stripping leading underscores so plain "Exit" is not matched.
  if (end - start == 5u && sym[start] == '_' && sym[start + 1u] == 'E' &&
      sym[start + 2u] == 'x' && sym[start + 3u] == 'i' && sym[start + 4u] == 't') {
    return true;
  }
  if (end - start == 6u && sym[start] == '_' && sym[start + 1u] == '_' &&
      sym[start + 2u] == 'E' && sym[start + 3u] == 'x' &&
      sym[start + 4u] == 'i' && sym[start + 5u] == 't') {
    return true;
  }
  while (start < end && sym[start] == '_') ++start;
  const uint32_t slen = end - start;
  if (slen == 0u) return false;

  static const char* const kNoreturnNames[] = {
      "abort",
      "abort_with_reason",
      "abort_with_payload",
      "exit",
      "quick_exit",
      "thrd_exit",
      "pthread_exit",
      "longjmp",
      "longjmp_chk",
      "siglongjmp",
      "stack_chk_fail",
      "chk_fail",
      "fortify_fail",
      "assert_rtn",
      "assert_fail",
      "assert",
      "wassert",
      "cxa_throw",
      "cxa_rethrow",
      "cxa_throw_bad_array_new_length",
      "cxa_bad_cast",
      "cxa_bad_typeid",
      "cxa_pure_virtual",
      "cxa_deleted_virtual",
      "cxa_call_unexpected",
      "Unwind_Resume",
      "ZSt9terminatev",
      "clang_call_terminate",
      "objc_exception_throw",
      "objc_exception_rethrow",
      "objc_terminate",
      "swift_fatalError",
      "swift_Concurrency_fatalError",
      "swift_abortRetainUnowned",
      "swift_stdlib_reportFatalError",
      "swift_stdlib_reportFatalErrorInFile",
      "swift_unexpectedError",
      "swift_deletedMethodError",
      "swift_errorInMain",
      "llvm_unreachable_internal",
      // #10244: a local report_fatal_error may return (test_arm64_noreturn_call_native).
  };
  for (const char* k : kNoreturnNames) {
    uint32_t i = 0u;
    while (i < slen && k[i] != '\0' && sym[start + i] == k[i]) ++i;
    if (i == slen && k[i] == '\0') return true;
  }
  return false;
}


// #10016, test_scaled_call_result. In the sole RET block the last BL
// supplies X0:X1 and Q1..Q3 unchanged. FMUL defines the whole Q0 lane
// (S0 and zero upper bits). Require both factors in the actual SSA graph.
uint32_t scaled_call_return_block(const SsaFunction& fn, const uint32_t* v0_roots) {
  if (!fn.ret_abi_ambiguous || !fn.has_ret_val || fn.hfa_count ||
      fn.num_call_snaps < 2u || !fn.dec || !fn.blk_end || !fn.blk_start ||
      !fn.terms || !fn.cfg.reachable_mask || fn.word_count < 6u) return kNoVal;
  uint32_t b = kNoVal;
  for (uint32_t i = 0u; i < fn.num_blocks; ++i) {
    if (!fn.cfg.reachable_mask[i]) continue;
    if (fn.terms[i].op == TERM_TAILCALL) return kNoVal;
    if (fn.terms[i].op != TERM_RET) continue;
    if (b != kNoVal) return kNoVal;
    b = i;
  }
  if (b == kNoVal || fn.blk_end[b] != fn.word_count) return kNoVal;
  uint32_t end = fn.word_count - 1u;
  if (fn.dec[end].kind != DEC_RET || fn.dec[end].rn != 30u) return kNoVal;
  uint32_t restored_fp = 0u;
  while (end && fn.dec[end - 1u].kind == DEC_LDP) {
    const auto& d = fn.dec[--end];
    const bool gp = !d.flags && d.rd >= 19u && d.rm >= 19u && d.rd <= 30u && d.rm <= 30u;
    const bool fp = d.flags == DEC_FLAG_FP_SIMD && d.rd >= 8u && d.rd <= 15u &&
                    d.rm >= 8u && d.rm <= 15u;
    if (d.rn != 31u || d.width != 64u || (!gp && !fp)) return kNoVal;
    if (fp) restored_fp |= (1u << d.rd) | (1u << d.rm);
  }
  if (end < 4u || fn.blk_start[b] > end - 4u || end == fn.word_count - 1u) return kNoVal;
  const auto* t = fn.dec + (end - 4u);
  if (t[0].kind != DEC_MEM_LOAD || t[0].flags != DEC_FLAG_FP_SIMD ||
      t[0].addr_mode != ADDR_UNSIGNED_OFFSET || t[0].width != 32u ||
      t[0].rd < 8u || t[0].rd > 15u || !(restored_fp & (1u << t[0].rd)) || t[0].rn > 28u ||
      t[1].kind != DEC_ADD_IMM || t[1].flags || t[1].width != 64u ||
      t[1].rd != 0u || t[1].rn < 19u || t[1].rn > 28u || t[2].kind != DEC_BL ||
      t[3].kind != DEC_FP_BINOP || t[3].subop != FP_MUL || t[3].width != 32u ||
      t[3].rd != 0u || t[3].rn != t[0].rd || t[3].rm != 0u) return kNoVal;
  const auto id = v0_roots ? v0_roots[b] : fn.terms[b].val;
  if (id >= fn.num_insts) return kNoVal;
  const auto& mul = fn.insts[id];
  if (mul.dead || mul.op != OP_FP_MUL || mul.pc != t[3].pc || mul.width != 32u ||
      mul.src0 >= fn.num_insts || mul.src1 >= fn.num_insts) return kNoVal;
  const auto& load = fn.insts[mul.src0];
  const auto& lane = fn.insts[mul.src1];
  if (load.dead || load.op != OP_MEM_LOAD || load.pc != t[0].pc || load.width != 32u ||
      lane.dead || lane.op != OP_CALL_CLOBBER || lane.reg_class != REG_CLASS_VEC ||
      lane.imm || lane.subop != CLOBBER_FULL || lane.src0 >= fn.num_insts) return kNoVal;
  const auto& call = fn.insts[lane.src0];
  if (call.dead || call.op != OP_CALL || call.pc != t[2].pc ||
      (v0_roots && fn.terms[b].val != lane.src0)) return kNoVal;
  return b;
}

// #10016 (2029, 3654), test_saved_double_results. A final untyped BL
// leaves X0:X1 live alongside a reconstructed pair or quartet of doubles.
// In the same-block form D0 is adjusted by a literal or by a load
// after a comparison of two saved doubles. Higher lanes are copied
// from saved registers or untouched by the suffix.
uint32_t saved_double_result_block(const SsaFunction& fn, uint32_t* count) {
  if (!count) return kNoVal;
  if (fn.ret_is_fp || !fn.has_ret_val || fn.hfa_count ||
      fn.num_call_snaps < 2u || !fn.dec || !fn.blk_end || !fn.blk_start ||
      !fn.terms || !fn.cfg.reachable_mask || fn.word_count < 8u) return kNoVal;
  uint32_t b = kNoVal;
  for (uint32_t i = 0; i < fn.num_blocks; ++i) {
    if (!fn.cfg.reachable_mask[i]) continue;
    if (fn.terms[i].op == TERM_TAILCALL) return kNoVal;
    if (fn.terms[i].op != TERM_RET) continue;
    if (b != kNoVal) return kNoVal;
    b = i;
  }
  if (b == kNoVal || !fn.blk_end[b] || fn.blk_end[b] > fn.word_count) return kNoVal;
  const bool guarded = fn.blk_end[b] != fn.word_count;
  if (!guarded && !fn.ret_abi_ambiguous) return kNoVal;
  uint32_t end = fn.blk_end[b] - 1u;
  if (fn.dec[end].kind != DEC_RET || fn.dec[end].rn != 30u) return kNoVal;
  if (guarded) {
    if (!end || fn.dec[end - 1u].kind != DEC_SP_ADD_IMM || fn.dec[end - 1u].imm_s <= 0)
      return kNoVal;
    --end;
  }
  uint32_t restored = 0u;
  while (end && fn.dec[end - 1u].kind == DEC_LDP) {
    const auto& d = fn.dec[--end];
    if (d.width != 64u || d.rn != 31u) return kNoVal;
    if (d.flags == DEC_FLAG_FP_SIMD && d.rd >= 8u && d.rd <= 15u &&
        d.rm >= 8u && d.rm <= 15u) restored |= (1u << d.rd) | (1u << d.rm);
    else if (d.flags || d.rd < 19u || d.rd > 30u || d.rm < 19u || d.rm > 30u)
      return kNoVal;
  }
  const auto saved = [&](uint32_t r) { return r < 16u && (restored & (1u << r)); };
  const auto add = [](const DecInsn& d) {
    return d.kind == DEC_FP_BINOP && d.subop == FP_ADD && d.width == 64u && d.rd == 0u;
  };
  const auto move = [&](const DecInsn& d, uint32_t r) {
    return d.kind == DEC_FP_MOV && d.subop == FP_MOV_REG && d.width == 64u &&
           d.rd == r && saved(d.rn);
  };
  // #10016 (3230), test_guarded_saved_pair. The sole normal return
  // copies two saved doubles after a guard check. Prove its unique
  // predecessor has the cleanup BL giving the GP result, and the only
  // intervening writes are to scratch GPs and flags. The failure edge
  // leads directly to the terminal BL, never back to the return block.
  if (guarded) {
    if (end < 2u || fn.blk_start[b] != end - 2u ||
        !move(fn.dec[end - 2u], 0u) || !move(fn.dec[end - 1u], 1u) ||
        fn.dec[end - 2u].rn == fn.dec[end - 1u].rn ||
        fn.blk_end[b] != fn.word_count - 1u || fn.dec[fn.blk_end[b]].kind != DEC_BL ||
        !fn.pred_off || !fn.pred_src || fn.pred_off[b + 1u] != fn.pred_off[b] + 1u ||
        fn.terms[b].val >= fn.num_insts) return kNoVal;
    // Require a complete initial pair, even if one lane is later
    // replaced on a loop exit. Never assume a live-in D register
    // is a saved return value or combine mismatched scalar widths.
    if (fn.blk_end[0] > fn.word_count) return kNoVal;
    uint32_t first = 0u;
    while (first < fn.blk_end[0] && fn.dec[first].kind != DEC_BL) ++first;
    if (fn.blk_end[0] - first < 3u) return kNoVal;
    for (uint32_t j = 0u; j < 2u; ++j) {
      const auto& save = fn.dec[first + 1u + j];
      if (save.kind != DEC_FP_MOV || save.subop != FP_MOV_REG || save.width != 64u ||
          save.rn != j || save.rd != fn.dec[end - 2u + j].rn) return kNoVal;
    }
    const auto pred = static_cast<uint32_t>(fn.pred_src[fn.pred_off[b]]);
    const auto& call = fn.insts[fn.terms[b].val];
    if (pred >= fn.num_blocks || fn.blk_end[pred] != fn.blk_start[b] ||
        call.dead || call.op != OP_CALL || call.block != pred ||
        call.pc < fn.base_addr || (call.pc - fn.base_addr) % 4u) return kNoVal;
    const auto start = (call.pc - fn.base_addr) / 4u;
    const auto stop = fn.blk_end[pred];
    if (stop < 4u || start < fn.blk_start[pred] || start > stop - 4u ||
        fn.dec[start].kind != DEC_BL) return kNoVal;
    const auto& branch = fn.dec[stop - 1u];
    const auto& cmp = fn.dec[stop - 2u];
    if (branch.kind != DEC_B_COND || branch.target_idx != fn.blk_end[b] ||
        cmp.kind != DEC_SUB_REG || cmp.rd != 31u || cmp.flags != DEC_FLAG_SETS_FLAGS)
      return kNoVal;
    for (auto k = start + 1u; k < stop - 2u; ++k) {
      const auto& d = fn.dec[k];
      if (d.rd < 8u || d.rd > 17u) return kNoVal;
      if (d.kind != DEC_ADRP &&
          (d.kind != DEC_MEM_LOAD || d.flags || d.width != 64u ||
           (d.addr_mode != ADDR_UNSIGNED_OFFSET && d.addr_mode != ADDR_UNSCALED)))
        return kNoVal;
    }
    *count = 2u;
    return b;
  }
  if (end < 7u || fn.blk_start[b] > end - 7u) return kNoVal;
  const auto* t = fn.dec + (end - 7u);
  if (t[0].kind != DEC_BL) return kNoVal;
  if (t[1].kind == DEC_MOVZ && t[1].width == 64u && t[1].rd == 8u &&
      t[2].kind == DEC_FP_MOV && t[2].subop == FP_MOV_FROM_GP &&
      t[2].width == 64u && t[2].rn == 8u && t[2].rd == 0u &&
      add(t[3]) && saved(t[3].rn) && t[3].rm == 0u &&
      move(t[4], 1u) && move(t[5], 2u) && move(t[6], 3u)) {
    *count = 4u;
    return b;
  }
  if (t[1].kind == DEC_FP_CMP && t[1].width == 64u && saved(t[1].rn) && saved(t[1].rm) &&
      t[2].kind == DEC_FP_CSEL && t[2].width == 64u && t[2].rd == 0u &&
      saved(t[2].rn) && saved(t[2].rm) && t[3].kind == DEC_ADRP && t[3].rd == 8u &&
      t[4].kind == DEC_MEM_LOAD && t[4].flags == DEC_FLAG_FP_SIMD &&
      t[4].addr_mode == ADDR_UNSIGNED_OFFSET && t[4].width == 64u &&
      t[4].rn == 8u && t[4].rd == 1u && add(t[5]) && !t[5].rn && t[5].rm == 1u &&
      move(t[6], 1u)) {
    *count = 2u;
    return b;
  }
  return kNoVal;
}

static HexStatus build_arm64_ssa_sized(
    hex::Arena& arena,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const SsaBuildOptions* opts_in,
    uint32_t insts_per_word,
    SsaFunction* out) {
  if (!words || !out || word_count == 0u) return HEX_ERR_INVALID_ARG;
  if (word_count > kMaxSsaWords) return HEX_ERR_RESOURCE_LIMIT;
  if (static_cast<uint64_t>(word_count) * 4ULL > UINT64_MAX - base_addr) return HEX_ERR_INVALID_ARG;

  const SsaBuildOptions opts = opts_in ? *opts_in : SsaBuildOptions{};
  *out = SsaFunction{};
  out->base_addr = base_addr;
  out->word_count = word_count;
  // Do not add a definition or PHI budget to functions without exclusives.
  out->num_slots = kSlotExclusiveMonitor;
  out->call_arg_roots = opts.call_arg_roots;
  out->call_arg_roots_v2 = opts.call_arg_roots_v2;
  out->call_arg_roots_user = opts.call_arg_roots_user;
  out->preserve_unprototyped_call_args = opts.preserve_unprototyped_call_args;
  out->is_swift_abi = opts.is_swift_abi;

  // Stage 1: Decode all words into arena-allocated DecInsn array
  out->dec = arena.alloc<DecInsn>(word_count);
  if (!out->dec) return HEX_ERR_OOM;

  for (uint32_t i = 0u; i < word_count; ++i) {
    const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
    (void)decode_arm64_for_lifting(words[i], pc, base_addr, word_count, &out->dec[i]);
    if (opts.mark_unmodeled_insns) {
      DecInsn& m = out->dec[i];
      // REG-DISPLAY-UNDECODED-WORD (corpus 4278, 4285, 4872): obfuscated code
      // puts junk words such as 0x252DE7F7 on the static fallthrough of an
      // opaque B.NE. Nothing is known about the state after such a word, so
      // end the path there instead of skipping it or losing the whole
      // function. See test_display_unmodeled_effects_native.
      if (m.kind == DEC_INVALID || (m.kind == DEC_NEON_OPAQUE && m.subop == 0u)) {
        m = DecInsn{};
        m.kind = DEC_TRAP;
        m.subop = TRAP_UNDECODED;
        m.imm_u = words[i];
        m.pc = pc;
        m.target_idx = kInvalidTargetIdx;
      } else if (m.kind == DEC_SVC && (m.imm_u == 0u || m.imm_u == 0x80u)) {
        // REG-DISPLAY-SVC-OPAQUE-CALL (corpus 4920, 4921): MOV W16,#39;
        // SVC #0x80; CMP W0,#1 must not compare the X0 from before the
        // kernel call. The syscall convention is OS-specific, so reuse the
        // conservative BLR effects: X0 is a new value, and flags, memory and
        // every other caller-saved register are unknown. Darwin (#0x80)
        // passes the number in X16, Linux (#0) in X8, and both preserve
        // X19-X29. Nothing is known about any other immediate: still rejected.
        m.kind = DEC_BLR;
        m.width = 64u;
        m.rn = m.imm_u == 0x80u ? 16u : 8u;
        m.subop = BLR_SVC;
      }
    }
    const DecInsn& d = out->dec[i];
    if (d.kind == DEC_CLREX ||
        (d.kind == DEC_ATOMIC_LDXR && d.subop != ATOMIC_LDAR) ||
        (d.kind == DEC_ATOMIC_STXR && d.subop != ATOMIC_STLR)) {
      out->num_slots = kNumArchSlots;
    }
  }

  // Stage 1b: Resolve direct intra-function ADR/ADRP+ADD indirect branches to DEC_B,
  // and recover sound AArch64 PIC jump tables into SsaSwitchHint.
  struct SwitchSelCapture {
    uint32_t ld_idx = kNoVal;
    uint32_t br_idx = kNoVal;
    uint8_t sel_reg = 0xFFu;
    uint8_t sel_width = 32u;
    uint32_t captured_val = kNoVal;
  };
  SwitchSelCapture* sw_captures = nullptr;
  uint32_t sw_capture_count = 0u;
  SsaBuildOptions eff_opts = opts;
  {
    uint8_t* is_branch_target = hex::arena_alloc_zeroed<uint8_t>(arena, word_count);
    if (!is_branch_target) return HEX_ERR_OOM;
    for (uint32_t i = 0u; i < word_count; ++i) {
      const DecInsn& d = out->dec[i];
      if ((d.kind == DEC_B || is_cond_branch_kind(d.kind)) && d.target_idx < word_count) {
        auto& mark = is_branch_target[d.target_idx];
        mark = (!mark && d.kind == DEC_B_COND && d.subop == 9u) ? kOnlyLsTarget : 1u;
      }
    }
    if (opts.switch_hints) {
      for (uint32_t i = 0u; i < opts.switch_hint_count; ++i) {
        const auto fallback = opts.switch_hints[i].default_idx;
        if (fallback >= 0 && static_cast<uint32_t>(fallback) < word_count) is_branch_target[fallback] = 1u;
        for (uint32_t k = 0u; k < opts.switch_hints[i].target_count; ++k) {
          const uint32_t ti = opts.switch_hints[i].target_idxs ? opts.switch_hints[i].target_idxs[k] : word_count;
          if (ti < word_count) is_branch_target[ti] = 1u;
        }
      }
    }

    uint32_t br_count = 0u;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (out->dec[i].kind == DEC_BR) ++br_count;
    }
    if (br_count > 0u) {
      const uint32_t max_hints = opts.switch_hint_count + br_count;
      SsaSwitchHint* combined = arena.alloc<SsaSwitchHint>(max_hints);
      uint32_t* br_idxs = arena.alloc<uint32_t>(br_count);
      sw_captures = arena.alloc<SwitchSelCapture>(br_count);
      if (!combined || !br_idxs || !sw_captures) return HEX_ERR_OOM;
      for (uint32_t i = 0u, n = 0u; i < word_count; ++i) {
        if (out->dec[i].kind == DEC_BR) br_idxs[n++] = i;
      }
      const uint64_t code_bytes = static_cast<uint64_t>(word_count) * 4ULL;
      const uint64_t code_end = (base_addr <= UINT64_MAX - code_bytes) ? (base_addr + code_bytes) : UINT64_MAX;
      // Guard (PR #10016, regression test_ir_decompile_native
      // test_indirect_branch_to_local_page_address "later BR target inside an
      // earlier BR's run"): a BR resolved later can target the straight-line
      // run of an earlier BR, so targets are iterated to a fixpoint and every
      // BR is re-resolved when a new target appears; expected: unsupported.
      // Which BR made each barrier: 0 none, n + 1 only br_idxs[n], kSharedTarget
      // a direct branch, a jump table or more than one BR.
      constexpr uint32_t kSharedTarget = 0xFFFFFFFFu;
      uint32_t* target_owner = hex::arena_alloc_zeroed<uint32_t>(arena, word_count);
      uint32_t* br_own_target = arena.alloc<uint32_t>(br_count);
      if (!target_owner || !br_own_target) return HEX_ERR_OOM;
      for (uint32_t k = 0u; k < word_count; ++k)
        if (is_branch_target[k]) target_owner[k] = kSharedTarget;
      for (uint32_t n = 0u; n < br_count; ++n) br_own_target[n] = kNoVal;
      auto resolve_pc = [&](uint32_t i, uint32_t* tidx) -> bool {
        uint64_t direct_pc = 0ULL;
        if (!resolve_straight_line_const_gp(out->dec, is_branch_target, word_count, i, out->dec[i].rn, 0u,
                                            &direct_pc) ||
            direct_pc < base_addr || direct_pc >= code_end || ((direct_pc - base_addr) & 3ULL) != 0ULL) {
          return false;
        }
        *tidx = static_cast<uint32_t>((direct_pc - base_addr) / 4ULL);
        return true;
      };
      // Guard (PR #10016 review thread 4838360652, regression
      // test_ir_decompile_native test_indirect_branch_self_loop):
      // `adr x8, loop; loop: br x8` resolves BR to itself; the barrier that
      // resolution adds at `loop` then made the final scan refuse it (an
      // indirect tail call instead of a local loop; the merge base emitted
      // `while (1)`). A barrier only this BR made, at or before it, is its
      // own back edge: the walk from the BR back to the definition passes
      // the target with no write to the register, and the BR itself writes
      // none, so the back edge carries the same value. Any other branch,
      // jump table or BR into that run keeps the barrier.
      auto direct_target = [&](uint32_t n, uint32_t* tidx) -> bool {
        const uint32_t i = br_idxs[n];
        if (resolve_pc(i, tidx)) return true;
        const uint32_t own = br_own_target[n];
        if (own >= word_count || own > i || target_owner[own] != n + 1u) return false;
        // `0: adr x8, 0b; 1: add x8, x8, #4; br x8` reaches 1 the first time
        // and 2 on the back edge: a write between the target and the BR
        // changes the value the back edge carries.
        for (uint32_t k = own; k < i; ++k)
          if (insn_writes_gp_reg(out->dec[k], out->dec[i].rn)) return false;
        is_branch_target[own] = 0u;
        const bool ok = resolve_pc(i, tidx) && *tidx == own;
        is_branch_target[own] = 1u;
        return ok;
      };
      // A resolved target is a join that cuts every straight-line run
      // through it, including the one an earlier BR was resolved over. Mark
      // targets until none is new, then resolve against the final set; a
      // target that an invalidated resolution added only adds a barrier.
      // Recovered jump tables add targets too: start over when they do.
      bool settled = false;
      for (uint32_t round = 0u; round < 8u && !settled; ++round) {
        for (bool grew = true; grew;) {
          grew = false;
          for (uint32_t n = 0u; n < br_count; ++n) {
            uint32_t tidx = 0u;
            if (find_switch_hint(opts, br_idxs[n]) || !direct_target(n, &tidx)) continue;
            if (is_branch_target[tidx] == 0u) {
              is_branch_target[tidx] = 1u;
              target_owner[tidx] = n + 1u;
              br_own_target[n] = tidx;
              grew = true;
            } else if (target_owner[tidx] != n + 1u) {
              is_branch_target[tidx] = 1u;
              target_owner[tidx] = kSharedTarget;
            }
          }
        }
        uint32_t hint_cnt = 0u;
        sw_capture_count = 0u;
        if (opts.switch_hints && opts.switch_hint_count > 0u) {
          hex::mem_copy(combined, opts.switch_hints, opts.switch_hint_count * sizeof(SsaSwitchHint));
          hint_cnt = opts.switch_hint_count;
        }
        eff_opts.switch_hints = opts.switch_hints;
        eff_opts.switch_hint_count = opts.switch_hint_count;
        for (uint32_t n = 0u; n < br_count; ++n) {
          const uint32_t i = br_idxs[n];
          if (find_switch_hint(eff_opts, i)) continue;
          uint32_t tidx = 0u;
          if (direct_target(n, &tidx)) {
            out->dec[i].kind = DEC_B;
            out->dec[i].target_idx = tidx;
            out->dec[i].target_addr = base_addr + static_cast<uint64_t>(tidx) * 4ULL;
            continue;
          }
          SsaSwitchHint rec{};
          uint32_t sel_cap_idx = UINT32_MAX;
          if (try_recover_pic_jump_table(arena, words, base_addr, word_count, out->dec, is_branch_target, opts, i, &rec, &sel_cap_idx)) {
            if (sel_cap_idx != UINT32_MAX && sw_capture_count < br_count) {
              sw_captures[sw_capture_count++] = SwitchSelCapture{sel_cap_idx, i, rec.selector_reg, rec.selector_width, kNoVal};
            }
            combined[hint_cnt++] = rec;
            eff_opts.switch_hints = combined;
            eff_opts.switch_hint_count = hint_cnt;
          }
        }
        settled = true;
        for (uint32_t h = opts.switch_hint_count; h < hint_cnt; ++h) {
          for (uint32_t k = 0u; k < combined[h].target_count; ++k) {
            const uint32_t ti = combined[h].target_idxs ? combined[h].target_idxs[k] : word_count;
            if (ti < word_count) target_owner[ti] = kSharedTarget;
            if (ti < word_count && is_branch_target[ti] != 1u) {
              is_branch_target[ti] = 1u;
              settled = false;
            }
          }
        }
        if (!settled) {
          for (uint32_t n = 0u; n < br_count; ++n) {
            DecInsn& d = out->dec[br_idxs[n]];
            d.kind = DEC_BR;
            d.target_idx = kInvalidTargetIdx;
            d.target_addr = 0ULL;
          }
          eff_opts.switch_hints = opts.switch_hints;
          eff_opts.switch_hint_count = opts.switch_hint_count;
        }
      }
    }
  }

  // CBZ/CBNZ and TBZ/TBNZ read register 31 as architectural zero,
  // never SP. Normalize local transfers before building predecessors:
  // test_zero_register_branch_prunes_opaque_return_arm otherwise includes
  // an impossible opaque call as evidence at a shared RET.
  // Keep the original branch barriers for Stage 1b and leave out-of-range
  // targets to the existing branch/tail-call policy.
  for (uint32_t i = 0u; i < word_count; ++i) {
    DecInsn& d = out->dec[i];
    if (d.rd != 31u || d.target_idx >= word_count) continue;
    if (d.kind == DEC_CBZ || d.kind == DEC_TBZ) {
      d.kind = DEC_B;
    } else if (d.kind == DEC_CBNZ || d.kind == DEC_TBNZ) {
      const uint64_t pc = d.pc;
      d = DecInsn{};
      d.kind = DEC_NOP;
      d.target_idx = kInvalidTargetIdx;
      d.pc = pc;
    }
  }

  // Stage 2: Basic block partitioning (leaders at entry, internal branch targets, switch targets, post-terminator)
  uint8_t* is_leader = nullptr;
  {
    is_leader = hex::arena_alloc_zeroed<uint8_t>(arena, word_count);
    out->insn_to_blk = arena.alloc<uint32_t>(word_count);
    if (!is_leader || !out->insn_to_blk) return HEX_ERR_OOM;
  }

  is_leader[0] = 1u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    const DecInsn& d = out->dec[i];
    if (d.kind == DEC_B || d.kind == DEC_B_COND || d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
        d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
      if (d.target_idx < word_count) is_leader[d.target_idx] = 1u;
      if (i + 1u < word_count) is_leader[i + 1u] = 1u;
    } else if (d.kind == DEC_BR) {
      const SsaSwitchHint* sh = find_switch_hint(eff_opts, i);
      if (sh && sh->target_idxs) {
        for (uint32_t k = 0u; k < sh->target_count; ++k) {
          if (sh->target_idxs[k] < word_count) {
            is_leader[sh->target_idxs[k]] = 1u;
          }
        }
      }
      if (i + 1u < word_count) is_leader[i + 1u] = 1u;
    } else if (is_block_terminator(d) || is_noreturn_bl(opts, d)) {
      if (i + 1u < word_count) is_leader[i + 1u] = 1u;
    }
  }

  uint32_t nb = 0u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (is_leader[i]) ++nb;
    out->insn_to_blk[i] = nb - 1u;
  }
  const uint32_t real_nb = nb;
  uint32_t* tmp_start = arena.alloc<uint32_t>(real_nb);
  uint32_t* tmp_end = arena.alloc<uint32_t>(real_nb);
  uint64_t* tmp_addr = arena.alloc<uint64_t>(real_nb);
  int32_t* synth_tail_blk = arena.alloc<int32_t>(real_nb);
  if (!tmp_start || !tmp_end || !tmp_addr || !synth_tail_blk) return HEX_ERR_OOM;
  {
    uint32_t b = 0u;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (is_leader[i]) {
        if (b > 0u) tmp_end[b - 1u] = i;
        tmp_start[b] = i;
        tmp_addr[b] = out->dec[i].pc;
        synth_tail_blk[b] = -1;
        ++b;
      }
    }
    tmp_end[real_nb - 1u] = word_count;
  }

  // Keep original entry leaders: an edge entering at the test can bypass a
  // preceding MOVZ unless they share a block.
  for (uint32_t b = 0u; b < real_nb; ++b) {
    const uint32_t end = tmp_end[b];
    if (end - tmp_start[b] < 2u || end >= word_count) continue;
    DecInsn& branch = out->dec[end - 1u];
    const DecInsn& def = out->dec[end - 2u];
    if (branch.target_idx >= word_count || branch.rd >= kNumGpRegs ||
        def.kind != DEC_MOVZ || def.rd != branch.rd ||
        (def.width != 32u && def.width != 64u) ||
        def.aux >= def.width / 16u || def.imm_u > 0xFFFFu) {
      continue;
    }

    // A W destination zeroes the upper half of X; a W test sees only
    // the low half, even if MOVZ wrote X.
    const uint64_t value = def.imm_u << (def.aux * 16u);
    bool taken;
    if (branch.kind == DEC_CBZ || branch.kind == DEC_CBNZ) {
      if (branch.width != 32u && branch.width != 64u) continue;
      const uint64_t observed = branch.width == 32u ? value & 0xFFFFFFFFu : value;
      taken = (observed == 0u) == (branch.kind == DEC_CBZ);
    } else if (branch.kind == DEC_TBZ || branch.kind == DEC_TBNZ) {
      if (branch.aux >= 64u) continue;
      taken = (((value >> branch.aux) & 1u) == 0u) == (branch.kind == DEC_TBZ);
    } else {
      continue;
    }

    // Normalize before successor construction so the impossible return arm
    // cannot contribute opaque ABI evidence.
    if (taken) {
      branch.kind = DEC_B;
    } else {
      const uint64_t pc = branch.pc;
      branch = DecInsn{};
      branch.kind = DEC_NOP;
      branch.target_idx = kInvalidTargetIdx;
      branch.pc = pc;
    }
  }

  uint32_t synth_nb = 0u;
  for (uint32_t b = 0u; b < real_nb; ++b) {
    const DecInsn& last = out->dec[tmp_end[b] - 1u];
    if (is_cond_branch_kind(last.kind) && last.target_idx >= word_count) {
      synth_tail_blk[b] = static_cast<int32_t>(real_nb + synth_nb);
      ++synth_nb;
    }
  }
  nb = real_nb + synth_nb;
  out->num_blocks = nb;

  out->blk_start = arena.alloc<uint32_t>(nb);
  out->blk_end = arena.alloc<uint32_t>(nb);
  out->blk_addr = arena.alloc<uint64_t>(nb);
  uint64_t* synth_target_addr = hex::arena_alloc_zeroed<uint64_t>(arena, nb);
  if (!out->blk_start || !out->blk_end || !out->blk_addr || !synth_target_addr) return HEX_ERR_OOM;

  for (uint32_t b = 0u; b < real_nb; ++b) {
    out->blk_start[b] = tmp_start[b];
    out->blk_end[b] = tmp_end[b];
    out->blk_addr[b] = tmp_addr[b];
    if (synth_tail_blk[b] >= 0) {
      const uint32_t sb = static_cast<uint32_t>(synth_tail_blk[b]);
      out->blk_start[sb] = tmp_end[b];
      out->blk_end[sb] = tmp_end[b];
      out->blk_addr[sb] = out->dec[tmp_end[b] - 1u].pc;
      synth_target_addr[sb] = out->dec[tmp_end[b] - 1u].target_addr;
    }
  }

  // Count maximum possible CFG edges (including switch hints) with overflow checks
  uint64_t max_edges_u64 = static_cast<uint64_t>(nb) * 2ULL + 1ULL;
  if (eff_opts.switch_hints) {
    for (uint32_t i = 0u; i < eff_opts.switch_hint_count; ++i) {
      const uint32_t tc = eff_opts.switch_hints[i].target_count;
      if (tc > UINT16_MAX) return HEX_ERR_RESOURCE_LIMIT;
      if (tc > 0x0FFFFFFFULL - max_edges_u64) return HEX_ERR_RESOURCE_LIMIT;
      max_edges_u64 += tc;
    }
  }
  const uint32_t max_edges = static_cast<uint32_t>(max_edges_u64);

  out->succ_off = arena.alloc<uint32_t>(nb + 1u);
  out->succ_dst = arena.alloc<int32_t>(max_edges);
  uint8_t* term_mask = hex::arena_alloc_zeroed<uint8_t>(arena, nb);
  if (!out->succ_off || !out->succ_dst || !term_mask) return HEX_ERR_OOM;

  // REG-SWITCH-FANOUT (test_arm64_ir_ssa_native): 8192 cases, 256
  // destinations. Keep first-occurrence order without rescanning the growing
  // successor list. tmp_start is dead after the copy to blk_start above.
  uint32_t* switch_seen = tmp_start;
  for (uint32_t b = 0; b < real_nb; ++b) switch_seen[b] = UINT32_MAX;
  uint32_t edge_cnt = 0u;
  out->succ_off[0] = 0u;
  for (uint32_t b = 0u; b < nb; ++b) {
    if (b >= real_nb) {
      term_mask[b] = 1u;
      out->succ_off[b + 1u] = edge_cnt;
      continue;
    }
    const uint32_t last_idx = out->blk_end[b] - 1u;
    const DecInsn& last = out->dec[last_idx];
    const uint32_t edge_begin = edge_cnt;
    auto push_unique_succ = [&](int32_t dst) {
      for (uint32_t e = edge_begin; e < edge_cnt; ++e) {
        if (out->succ_dst[e] == dst) return;
      }
      out->succ_dst[edge_cnt++] = dst;
    };

    if (last.kind == DEC_B) {
      if (last.target_idx < word_count) {
        push_unique_succ(static_cast<int32_t>(out->insn_to_blk[last.target_idx]));
      } else {
        term_mask[b] = 1u;
      }
    } else if (last.kind == DEC_B_COND || last.kind == DEC_CBZ || last.kind == DEC_CBNZ ||
               last.kind == DEC_TBZ || last.kind == DEC_TBNZ) {
      if (last.target_idx < word_count) {
        push_unique_succ(static_cast<int32_t>(out->insn_to_blk[last.target_idx]));
      } else if (synth_tail_blk[b] >= 0) {
        push_unique_succ(synth_tail_blk[b]);
      }
      if (out->blk_end[b] < word_count) {
        push_unique_succ(static_cast<int32_t>(out->insn_to_blk[out->blk_end[b]]));
      }
      if (edge_cnt == edge_begin) term_mask[b] = 1u;
    } else if (last.kind == DEC_BR) {
      const SsaSwitchHint* sh = find_switch_hint(eff_opts, last_idx);
      if (sh && sh->target_idxs && sh->target_count > 0u) {
        for (uint32_t k = 0u; k < sh->target_count; ++k) {
          if (sh->target_idxs[k] < word_count) {
            const uint32_t dst = out->insn_to_blk[sh->target_idxs[k]];
            if (switch_seen[dst] == b) continue;
            switch_seen[dst] = b;
            out->succ_dst[edge_cnt++] = static_cast<int32_t>(dst);
          }
        }
      }
      if (edge_cnt == edge_begin) term_mask[b] = 1u;
    } else if (last.kind == DEC_RET || last.kind == DEC_B_TAIL || last.kind == DEC_TRAP ||
               is_pac_terminator(last) || is_noreturn_bl(opts, last)) {
      term_mask[b] = 1u;
    } else {
      if (out->blk_end[b] < word_count) {
        push_unique_succ(static_cast<int32_t>(out->insn_to_blk[out->blk_end[b]]));
      } else {
        term_mask[b] = 1u;
      }
    }
    out->succ_off[b + 1u] = edge_cnt;
  }
  out->num_edges = edge_cnt;

  // Build CSR predecessors
  out->pred_off = hex::arena_alloc_zeroed<uint32_t>(arena, nb + 1u);
  out->pred_src = arena.alloc<int32_t>(edge_cnt + 1u);
  if (!out->pred_off || !out->pred_src) return HEX_ERR_OOM;

  for (uint32_t b = 0u; b < nb; ++b) {
    for (uint32_t e = out->succ_off[b]; e < out->succ_off[b + 1u]; ++e) {
      const uint32_t dst = static_cast<uint32_t>(out->succ_dst[e]);
      out->pred_off[dst + 1u]++;
    }
  }
  for (uint32_t b = 0u; b < nb; ++b) out->pred_off[b + 1u] += out->pred_off[b];
  {
    hex::ArenaScope sc(arena);
    uint32_t* cur = arena.alloc<uint32_t>(nb);
    if (!cur) return HEX_ERR_OOM;
    for (uint32_t b = 0u; b < nb; ++b) cur[b] = out->pred_off[b];
    for (uint32_t b = 0u; b < nb; ++b) {
      for (uint32_t e = out->succ_off[b]; e < out->succ_off[b + 1u]; ++e) {
        const uint32_t dst = static_cast<uint32_t>(out->succ_dst[e]);
        out->pred_src[cur[dst]++] = static_cast<int32_t>(b);
      }
    }
  }

  // Analyze CFG (reachability, dominators, post-dominators) and natural loops
  const HexStatus cfg_st = hex_cfg_analyze_arena(
      arena, nb, out->succ_off, edge_cnt ? out->succ_dst : nullptr, 0, term_mask, &out->cfg);
  if (cfg_st != HEX_OK) return cfg_st;

  // Reject DEC_INVALID / unsupported DEC_NEON_OPAQUE(0) only on CFG-reachable blocks.
  for (uint32_t b = 0u; b < nb; ++b) {
    if (!out->cfg.reachable_mask[b]) continue;
    for (uint32_t i = out->blk_start[b]; i < out->blk_end[b]; ++i) {
      const DecInsn& d = out->dec[i];
      if (d.kind == DEC_INVALID || (d.kind == DEC_NEON_OPAQUE && d.subop == 0u)) {
        return HEX_ERR_UNSUPPORTED;
      }
    }
  }

  const HexStatus loop_st = hex_loop_analyze_arena(
      arena, nb, out->succ_off, edge_cnt ? out->succ_dst : nullptr, 0, term_mask, nullptr, &out->loops);
  if (loop_st != HEX_OK) return loop_st;

  // Record irreducibility flag WITHOUT failing SSA construction!
  {
    bool oom = false;
    const bool reducible = check_cfg_reducible(arena, *out, &oom);
    if (oom) return HEX_ERR_OOM;
    out->irreducible_cfg = !reducible;
  }

  // Stage 3: Cytron SSA construction with arena-scaled capacities
  const uint32_t nslots = out->num_slots;

  // Call-clobber capacity (W1): each clobbering call defines up to
  // kMaxCallClobberSlots fresh values, and those slots may need PHIs at every
  // join block (bounded by join blocks / their predecessor edges).
  uint32_t call_sites = 0u;
  uint32_t active_words = 0u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (out->dec[i].kind != DEC_NOP) ++active_words;
    if (dec_is_clobbering_call(out->dec[i])) ++call_sites;
  }
  uint32_t join_blocks = 0u;
  uint32_t join_edges = 0u;
  for (uint32_t b = 0u; b < nb; ++b) {
    const uint32_t np = out->pred_off[b + 1u] - out->pred_off[b];
    if (np >= 2u) {
      ++join_blocks;
      join_edges += np;
    }
  }
  uint64_t clobber_insts = 0u;
  uint64_t clobber_phi_args = 0u;
  if (call_sites > 0u) {
    clobber_insts = static_cast<uint64_t>(call_sites) * kMaxCallClobberSlots +
                    static_cast<uint64_t>(join_blocks) * kMaxCallClobberSlots;
    clobber_phi_args = static_cast<uint64_t>(join_edges) * kMaxCallClobberSlots;
  }
  const uint64_t join_inst_need = static_cast<uint64_t>(active_words) * 10u + 256u +
                                  static_cast<uint64_t>(join_blocks) * nslots;
  const uint64_t base_inst_cap = static_cast<uint64_t>(active_words) * 10u + 256u + clobber_insts;
  const uint64_t inst_cap_raw = (join_inst_need > base_inst_cap) ? join_inst_need : base_inst_cap;
  if (inst_cap_raw > 0x0FFFFFFFULL) return HEX_ERR_RESOURCE_LIMIT;
  out->inst_cap = (inst_cap_raw < 512u) ? 512u : static_cast<uint32_t>(inst_cap_raw);
  const uint64_t phi_cap_a = static_cast<uint64_t>(active_words) * 8u + 256u;
  const uint64_t phi_cap_b = static_cast<uint64_t>(edge_cnt) * 12u + 512u;
  const uint64_t phi_cap_join = static_cast<uint64_t>(join_edges) * nslots + 512u;
  uint64_t phi_cap_raw = ((phi_cap_a > phi_cap_b) ? phi_cap_a : phi_cap_b) + clobber_phi_args;
  if (phi_cap_join > phi_cap_raw) phi_cap_raw = phi_cap_join;
  if (phi_cap_raw > 0x0FFFFFFFULL) return HEX_ERR_RESOURCE_LIMIT;

  out->terms = hex::arena_alloc_zeroed<BlockTerm>(arena, nb);
  const SsaSwitchTarget** sw_targets_arr = hex::arena_alloc_zeroed<const SsaSwitchTarget*>(arena, nb);
  uint32_t* sw_counts_arr = hex::arena_alloc_zeroed<uint32_t>(arena, nb);
  int32_t* sw_defaults_arr = arena.alloc<int32_t>(nb);
  if (!sw_targets_arr || !sw_counts_arr || !sw_defaults_arr) return HEX_ERR_OOM;
  for (uint32_t b = 0u; b < nb; ++b) sw_defaults_arr[b] = -1;
  out->switch_targets = sw_targets_arr;
  out->switch_target_counts = sw_counts_arr;
  out->switch_defaults = sw_defaults_arr;
  uint64_t switch_args = 0u;
  for (uint32_t b = 0u; b < real_nb; ++b) {
    const uint32_t last_idx = out->blk_end[b] - 1u;
    if (out->dec[last_idx].kind != DEC_BR) continue;
    const SsaSwitchHint* sh = find_switch_hint(eff_opts, last_idx);
    if (!sh || !sh->target_idxs || sh->target_count == 0u) continue;
    SsaSwitchTarget* stgts = arena.alloc<SsaSwitchTarget>(sh->target_count);
    if (!stgts) return HEX_ERR_OOM;
    for (uint32_t k = 0u; k < sh->target_count; ++k) {
      stgts[k].value = sh->case_values ? sh->case_values[k] : static_cast<int64_t>(k);
      stgts[k].target_block = (sh->target_idxs[k] < word_count)
                                  ? static_cast<int32_t>(out->insn_to_blk[sh->target_idxs[k]])
                                  : -1;
    }
    sw_targets_arr[b] = stgts;
    sw_counts_arr[b] = sh->target_count;
    if (out->cfg.reachable_mask[b]) switch_args += sh->target_count;
    sw_defaults_arr[b] = (sh->default_idx >= 0 && static_cast<uint32_t>(sh->default_idx) < word_count)
                             ? static_cast<int32_t>(out->insn_to_blk[static_cast<uint32_t>(sh->default_idx)])
                             : -1;
  }
  // PR #9993 B4/B7: OP_SWITCH shares phi_args, but its case labels are
  // not deduplicated like CFG successors. An entry backedge also needs
  // the implicit caller input: add both edges for a single predecessor
  // (not yet a join), or just that input for an already-counted join.
  // Use existing headroom first; ordinary non-switch functions are unchanged.
  // Regression: test_switch_with_entry_phis_rows_69_70.
  if (switch_args != 0u) {
    const uint32_t preds = out->pred_off[1] - out->pred_off[0];
    const uint32_t extra_edges = preds == 0u ? 0u : (preds == 1u ? 2u : 1u);
    const uint64_t needed = (static_cast<uint64_t>(join_edges) + extra_edges) * nslots + switch_args;
    if (needed > 0x0FFFFFFFULL) return HEX_ERR_RESOURCE_LIMIT;
    if (needed > phi_cap_raw) phi_cap_raw = needed;
  }
  out->phi_arg_cap = static_cast<uint32_t>(phi_cap_raw);
  if (out->terms) {
    for (uint32_t b = 0u; b < nb; ++b) {
      out->terms[b].val = kNoVal;
      out->terms[b].succ_true = -1;
      out->terms[b].succ_false = -1;
    }
  }
  out->dom_child_off = hex::arena_alloc_zeroed<uint32_t>(arena, nb + 1u);
  out->dom_child_dst = arena.alloc<uint32_t>(nb + 1u);
  if (!out->terms || !out->dom_child_off || !out->dom_child_dst) {
    return HEX_ERR_OOM;
  }

  // W2a: one pre-call register snapshot per potential call word (BL / BLR / B_TAIL / BR / PAC).
  {
    uint32_t call_words = 0u;
    for (uint32_t i = 0u; i < word_count; ++i) {
      const DecInsn& d = out->dec[i];
      if (d.kind == DEC_BL || d.kind == DEC_BLR || d.kind == DEC_B_TAIL ||
          d.kind == DEC_BR || d.kind == DEC_PAC) {
        ++call_words;
      }
    }
    call_words += synth_nb;
    out->num_call_snaps = 0u;
    out->call_snap_cap = call_words;
    out->call_snaps = nullptr;
    out->num_call_args = 0u;
    out->call_arg_cap = 0u;
    out->call_args = nullptr;
    if (call_words > 0u) {
      out->call_snaps = arena.alloc<SsaCallRegSnapshot>(call_words);
      if (!out->call_snaps) return HEX_ERR_OOM;
      const uint32_t init_arg_cap = call_words * 16u;
      out->call_args = arena.alloc<uint32_t>(init_arg_cap);
      if (!out->call_args) return HEX_ERR_OOM;
      out->call_arg_cap = init_arg_cap;
    }
  }

  // The register snapshots are lift-scope temporaries. Copy candidate IDs
  // into function-owned storage before the scope is rewound.
  const bool infer_local_hfa = opts.check_executable_return_abi && !opts.is_swift_abi &&
      opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE;
  if (opts.preserve_display_returns || infer_local_hfa) {
    out->fp_returns = hex::arena_alloc_zeroed<FpReturnCandidates>(arena, nb);
    if (!out->fp_returns) return HEX_ERR_OOM;
  }

  // Build dominator tree children CSR
  for (uint32_t b = 1u; b < nb; ++b) {
    if (!out->cfg.reachable_mask[b]) continue;
    const int32_t p = out->cfg.idom[b];
    if (p >= 0 && static_cast<uint32_t>(p) < nb) {
      out->dom_child_off[static_cast<uint32_t>(p) + 1u]++;
    }
  }
  for (uint32_t b = 0u; b < nb; ++b) out->dom_child_off[b + 1u] += out->dom_child_off[b];
  {
    hex::ArenaScope sc(arena);
    uint32_t* cur = arena.alloc<uint32_t>(nb);
    if (!cur) return HEX_ERR_OOM;
    for (uint32_t b = 0u; b < nb; ++b) cur[b] = out->dom_child_off[b];
    for (uint32_t b = 1u; b < nb; ++b) {
      if (!out->cfg.reachable_mask[b]) continue;
      const int32_t p = out->cfg.idom[b];
      if (p >= 0 && static_cast<uint32_t>(p) < nb) {
        out->dom_child_dst[cur[static_cast<uint32_t>(p)]++] = b;
      }
    }
  }

  // The capacities above are upper bounds that only the lift needs. Keep both
  // arrays last so that the unused part can be returned to the arena.
  // REG-LARGE-FUNCTION-MEMORY (test_ir_large_function_native): a 100 KB
  // function reserved 37 MB for 538,000 instructions, held 180,000, and kept
  // the reservation until printing. It no longer fitted the WASM memory.
  out->insts = arena.alloc<IrInst>(out->inst_cap);
  out->phi_args = arena.alloc<PhiArg>(out->phi_arg_cap);
  if (!out->insts || !out->phi_args) return HEX_ERR_OOM;
  const auto end_of_insts = [&]() -> size_t {
    return static_cast<size_t>(reinterpret_cast<uint8_t*>(out->insts) - arena.base()) +
           sizeof(IrInst) * static_cast<size_t>(out->inst_cap);
  };

  // Place PHIs & lift instructions using temporary scratch scope that frees DF/def_blocks/undo after lifting
  {
    hex::ArenaScope lift_sc(arena);

    // Sparse Dominator Frontier CSR (O(CFG) memory, scales cleanly to 8192 blocks)
    uint32_t* df_off = hex::arena_alloc_zeroed<uint32_t>(arena, nb + 1u);
    uint32_t* last_mark = arena.alloc<uint32_t>(nb);
    if (!df_off || !last_mark) return HEX_ERR_OOM;
    for (uint32_t b = 0u; b < nb; ++b) last_mark[b] = kNoVal;

    for (uint32_t b = 0u; b < nb; ++b) {
      if (!out->cfg.reachable_mask[b]) continue;
      const uint32_t pb = out->pred_off[b];
      const uint32_t pe = out->pred_off[b + 1u];
      uint32_t reach_preds = 0u;
      for (uint32_t e = pb; e < pe; ++e) {
        const int32_t p = out->pred_src[e];
        if (p >= 0 && static_cast<uint32_t>(p) < nb && out->cfg.reachable_mask[static_cast<uint32_t>(p)]) {
          ++reach_preds;
        }
      }
      // Block 0 has an implicit virtual entry predecessor (function entry).
      const uint32_t eff_preds = reach_preds + (b == 0u ? 1u : 0u);
      if (eff_preds < 2u) continue;
      const int32_t ib = (b == 0u) ? -1 : out->cfg.idom[b];
      for (uint32_t e = pb; e < pe; ++e) {
        int32_t runner = out->pred_src[e];
        while (runner >= 0 && runner != ib) {
          const uint32_t ur = static_cast<uint32_t>(runner);
          if (ur >= nb || !out->cfg.reachable_mask[ur]) break;
          if (last_mark[ur] != b) {
            last_mark[ur] = b;
            df_off[ur + 1u]++;
          }
          const int32_t next_r = out->cfg.idom[ur];
          if (next_r == runner) break;
          runner = next_r;
        }
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) df_off[b + 1u] += df_off[b];
    const uint32_t df_total = df_off[nb];
    uint32_t* df_dst = arena.alloc<uint32_t>(df_total + 1u);
    uint32_t* df_cur = arena.alloc<uint32_t>(nb);
    if (!df_dst || !df_cur) return HEX_ERR_OOM;
    for (uint32_t b = 0u; b < nb; ++b) {
      df_cur[b] = df_off[b];
      last_mark[b] = kNoVal;
    }
    for (uint32_t b = 0u; b < nb; ++b) {
      if (!out->cfg.reachable_mask[b]) continue;
      const uint32_t pb = out->pred_off[b];
      const uint32_t pe = out->pred_off[b + 1u];
      uint32_t reach_preds = 0u;
      for (uint32_t e = pb; e < pe; ++e) {
        const int32_t p = out->pred_src[e];
        if (p >= 0 && static_cast<uint32_t>(p) < nb && out->cfg.reachable_mask[static_cast<uint32_t>(p)]) {
          ++reach_preds;
        }
      }
      // Block 0 has an implicit virtual entry predecessor (function entry).
      const uint32_t eff_preds = reach_preds + (b == 0u ? 1u : 0u);
      if (eff_preds < 2u) continue;
      const int32_t ib = (b == 0u) ? -1 : out->cfg.idom[b];
      for (uint32_t e = pb; e < pe; ++e) {
        int32_t runner = out->pred_src[e];
        while (runner >= 0 && runner != ib) {
          const uint32_t ur = static_cast<uint32_t>(runner);
          if (ur >= nb || !out->cfg.reachable_mask[ur]) break;
          if (last_mark[ur] != b) {
            last_mark[ur] = b;
            df_dst[df_cur[ur]++] = b;
          }
          const int32_t next_r = out->cfg.idom[ur];
          if (next_r == runner) break;
          runner = next_r;
        }
      }
    }

    // Collect per-slot defining blocks bitmatrix [nslots x blk_words]
    const uint32_t blk_words = (nb + 31u) / 32u;
    uint32_t* def_blocks = hex::arena_alloc_zeroed<uint32_t>(arena, static_cast<size_t>(nslots) * blk_words);
    if (!def_blocks) return HEX_ERR_OOM;
    for (uint32_t b = 0u; b < nb; ++b) {
      if (!out->cfg.reachable_mask[b]) continue;
      collect_block_slot_defs(*out, opts, b, blk_words, def_blocks);
    }

    // Insert PHI nodes via Iterated Dominator Frontier
    uint32_t* work = arena.alloc<uint32_t>(nb + 1u);
    uint8_t* in_work = arena.alloc<uint8_t>(nb);
    uint8_t* has_phi = arena.alloc<uint8_t>(nb);
    uint32_t* blk_phi_off = hex::arena_alloc_zeroed<uint32_t>(arena, nb + 1u);
    if (!work || !in_work || !has_phi || !blk_phi_off) return HEX_ERR_OOM;

    const uint32_t phi_start_inst = out->num_insts;
    for (uint32_t s = 0u; s < nslots; ++s) {
      hex::mem_set(in_work, 0, nb);
      hex::mem_set(has_phi, 0, nb);
      uint32_t wt = 0u;
      for (uint32_t b = 0u; b < nb; ++b) {
        if ((def_blocks[static_cast<size_t>(s) * blk_words + (b >> 5u)] & (1u << (b & 31u))) != 0u) {
          work[wt++] = b;
          in_work[b] = 1u;
        }
      }
      uint32_t wh = 0u;
      while (wh < wt) {
        const uint32_t x = work[wh++];
        for (uint32_t e = df_off[x]; e < df_off[x + 1u]; ++e) {
          const uint32_t y = df_dst[e];
          if (has_phi[y]) continue;
          has_phi[y] = 1u;

          // Count reachable predecessors for PHI arity
          const uint32_t pb = out->pred_off[y];
          const uint32_t pe = out->pred_off[y + 1u];
          uint32_t pcnt = 0u;
          for (uint32_t k = pb; k < pe; ++k) {
            const int32_t pr = out->pred_src[k];
            if (pr >= 0 && static_cast<uint32_t>(pr) < nb &&
                out->cfg.reachable_mask[static_cast<uint32_t>(pr)]) {
              ++pcnt;
            }
          }
          if (pcnt == 0u) continue;
          const bool has_virtual_entry = (y == 0u);
          const uint32_t total_pcnt = pcnt + (has_virtual_entry ? 1u : 0u);
          if (out->num_phi_args + total_pcnt > out->phi_arg_cap) return HEX_ERR_OOM;

          IrInst phi = make_base_inst(OP_PHI, 64u, y, out->blk_addr[y]);
          phi.slot = s;
          if (reg_slot_is_vec(s)) {
            phi.width = 128u;
            phi.reg_class = REG_CLASS_VEC;
            phi.vec_subview = VEC_SUB_Q;
          } else if (s == kSlotMemToken || s == kSlotExclusiveMonitor) {
            phi.width = 64u;
            phi.reg_class = REG_CLASS_MEM;
          } else if (s == kSlotSP) {
            phi.width = 64u;
            phi.reg_class = REG_CLASS_SP;
          } else if (s == kSlotFlags) {
            phi.width = 32u;
            phi.reg_class = REG_CLASS_FLAGS;
          } else {
            phi.width = 64u;
            phi.reg_class = REG_CLASS_GP;
          }
          phi.phi_off = out->num_phi_args;
          phi.phi_cnt = static_cast<uint16_t>(total_pcnt);
          if (has_virtual_entry) {
            out->phi_args[out->num_phi_args++] = PhiArg{kNoVal, kNoVal};
          }
          for (uint32_t k = pb; k < pe; ++k) {
            const int32_t pr = out->pred_src[k];
            if (pr >= 0 && static_cast<uint32_t>(pr) < nb &&
                out->cfg.reachable_mask[static_cast<uint32_t>(pr)]) {
              out->phi_args[out->num_phi_args++] = PhiArg{static_cast<uint32_t>(pr), kNoVal};
            }
          }
          const uint32_t pid = add_inst(*out, phi);
          if (pid == kNoVal) return HEX_ERR_OOM;
          blk_phi_off[y + 1u]++;

          if (!in_work[y]) {
            in_work[y] = 1u;
            work[wt++] = y;
          }
        }
      }
    }
    const uint32_t total_phis = out->num_insts - phi_start_inst;
    // The PHI count is exact now, and only blk_phi_off outlives the placement.
    const uint64_t lift_need = static_cast<uint64_t>(total_phis) + static_cast<uint64_t>(active_words) * insts_per_word +
                               256u + static_cast<uint64_t>(call_sites) * kMaxCallClobberSlots;
    if (out->inst_cap > 65536u && lift_need < out->inst_cap) {
      out->inst_cap = static_cast<uint32_t>(lift_need);
      arena.restore(end_of_insts());
      PhiArg* args = arena.alloc<PhiArg>(out->phi_arg_cap);
      if (!args) return HEX_ERR_OOM;
      __builtin_memmove(args, out->phi_args, sizeof(PhiArg) * static_cast<size_t>(out->num_phi_args));
      out->phi_args = args;
      uint32_t* offs = arena.alloc<uint32_t>(nb + 1u);
      if (!offs) return HEX_ERR_OOM;
      __builtin_memmove(offs, blk_phi_off, sizeof(uint32_t) * (static_cast<size_t>(nb) + 1u));
      blk_phi_off = offs;
    }
    for (uint32_t b = 0u; b < nb; ++b) blk_phi_off[b + 1u] += blk_phi_off[b];
    uint32_t* blk_phi_ids = arena.alloc<uint32_t>(total_phis + 1u);
    uint32_t* blk_phi_cur = arena.alloc<uint32_t>(nb);
    if (!blk_phi_ids || !blk_phi_cur) return HEX_ERR_OOM;
    for (uint32_t b = 0u; b < nb; ++b) blk_phi_cur[b] = blk_phi_off[b];
    for (uint32_t id = phi_start_inst; id < out->num_insts; ++id) {
      const uint32_t b = out->insts[id].block;
      blk_phi_ids[blk_phi_cur[b]++] = id;
    }

    // Create entry definitions in block 0 for all architectural slots
    uint32_t* cur_val = arena.alloc<uint32_t>(nslots);
    if (!cur_val) return HEX_ERR_OOM;
    for (uint32_t s = 0u; s < nslots; ++s) cur_val[s] = kNoVal;

    // x0..x30
    for (uint32_t r = 0u; r < kNumGpRegs; ++r) {
      const bool is_callee_saved = (r >= 19u) && !(opts.is_swift_abi && (r == 20u || r == 21u || r == 22u));
      IrInst p = make_base_inst(is_callee_saved ? OP_CALLEE_SAVED : OP_PARAM, 64u, 0u, base_addr);
      p.slot = reg_slot_gp(static_cast<uint8_t>(r));
      p.reg_class = REG_CLASS_GP;
      p.imm = r;
      const uint32_t id = add_inst(*out, p);
      if (id == kNoVal) return HEX_ERR_OOM;
      cur_val[p.slot] = id;
    }
    // sp
    {
      IrInst p = make_base_inst(OP_PARAM, 64u, 0u, base_addr);
      p.slot = kSlotSP;
      p.reg_class = REG_CLASS_SP;
      const uint32_t id = add_inst(*out, p);
      if (id == kNoVal) return HEX_ERR_OOM;
      cur_val[kSlotSP] = id;
    }
    // flags
    {
      IrInst p = make_base_inst(OP_PARAM, 32u, 0u, base_addr);
      p.slot = kSlotFlags;
      p.reg_class = REG_CLASS_FLAGS;
      const uint32_t id = add_inst(*out, p);
      if (id == kNoVal) return HEX_ERR_OOM;
      cur_val[kSlotFlags] = id;
    }
    // v0..v31
    for (uint32_t v = 0u; v < kNumVecRegs; ++v) {
      const bool is_callee_saved = (v >= 8u && v <= 15u);
      IrInst p = make_base_inst(is_callee_saved ? OP_CALLEE_SAVED : OP_PARAM, 128u, 0u, base_addr);
      p.slot = reg_slot_vec(static_cast<uint8_t>(v));
      p.reg_class = REG_CLASS_VEC;
      p.vec_subview = VEC_SUB_Q;
      p.imm = v;
      const uint32_t id = add_inst(*out, p);
      if (id == kNoVal) return HEX_ERR_OOM;
      cur_val[p.slot] = id;
    }
    // memory token
    {
      IrInst p = make_base_inst(OP_PARAM, 64u, 0u, base_addr);
      p.slot = kSlotMemToken;
      p.reg_class = REG_CLASS_MEM;
      const uint32_t id = add_inst(*out, p);
      if (id == kNoVal) return HEX_ERR_OOM;
      cur_val[kSlotMemToken] = id;
      out->entry_mem_token = id;
    }
    // The incoming reservation is unknown, not cleared: it can be established
    // before function entry. This pseudo parameter is not a C argument.
    if (kSlotExclusiveMonitor < nslots) {
      IrInst p = make_base_inst(OP_PARAM, 64u, 0u, base_addr);
      p.slot = kSlotExclusiveMonitor;
      p.reg_class = REG_CLASS_MEM;
      const uint32_t id = add_inst(*out, p);
      if (id == kNoVal) return HEX_ERR_OOM;
      cur_val[kSlotExclusiveMonitor] = id;
    }

    // Entry definitions, to detect values carried around a back edge into
    // block 0 (see the PR10016-ENTRY-LOOP guard after the walk).
    uint32_t* entry_val = arena.alloc<uint32_t>(nslots);
    uint8_t* entry_redef = hex::arena_alloc_zeroed<uint8_t>(arena, nslots);
    if (!entry_val || !entry_redef) return HEX_ERR_OOM;
    for (uint32_t sl = 0u; sl < nslots; ++sl) entry_val[sl] = cur_val[sl];
    bool edge_into_entry = false;

    // Iterative Dominator Tree walk with undo log (O(defs) memory instead of O(nb * nslots))
    struct DomFrame {
      uint32_t blk;
      uint32_t child_idx;
      uint32_t undo_mark;
      bool entered;
    };
    struct UndoEntry {
      uint32_t slot;
      uint32_t prev_val;
    };

    const uint32_t undo_cap = total_phis + word_count * 4u + nslots * 2u + 128u +
                              call_sites * kMaxCallClobberSlots;
    CalleeSlotSpec callee_specs[kMaxCalleeSlots]{};
    const uint32_t num_callee_slots = collect_callee_slots(opts, callee_specs);
    uint32_t* exit_callee_vals = arena.alloc<uint32_t>(static_cast<size_t>(nb) * kMaxCalleeSlots);
    uint8_t* exit_is_ret = hex::arena_alloc_zeroed<uint8_t>(arena, nb);
    DomFrame* dstack = arena.alloc<DomFrame>(nb + 1u);
    UndoEntry* undo_log = arena.alloc<UndoEntry>(undo_cap);
    uint32_t* ret_vec = arena.alloc<uint32_t>(nb);
    uint32_t* ret_vec_hi = arena.alloc<uint32_t>(nb * 3u);
    uint32_t single_ret_gp_hi[3] = {kNoVal, kNoVal, kNoVal};
    if (!exit_callee_vals || !exit_is_ret || !dstack || !undo_log || !ret_vec || !ret_vec_hi) {
      return HEX_ERR_OOM;
    }
    for (size_t idx = 0u; idx < static_cast<size_t>(nb) * kMaxCalleeSlots; ++idx) {
      exit_callee_vals[idx] = kNoVal;
    }
    uint32_t undo_top = 0u;
    bool oom_hit = false;

    auto set_slot = [&](uint32_t slot, uint32_t val) -> bool {
      if (slot >= nslots) return true;
      if (undo_top >= undo_cap) {
        oom_hit = true;
        return false;
      }
      undo_log[undo_top++] = UndoEntry{slot, cur_val[slot]};
      cur_val[slot] = val;
      return true;
    };

    auto make_const = [&](uint32_t blk, uint8_t width, uint64_t val, uint64_t pc) -> uint32_t {
      IrInst c = make_base_inst(OP_CONST, width, blk, pc);
      c.reg_class = REG_CLASS_GP;
      c.imm = mask_width(val, width);
      return add_inst(*out, c);
    };

    auto read_gp = [&](uint32_t blk, uint8_t r, uint8_t width, uint64_t pc, bool allow_sp = false) -> uint32_t {
      if (r == 31u) {
        return allow_sp ? cur_val[kSlotSP] : make_const(blk, width, 0ULL, pc);
      }
      return cur_val[reg_slot_gp(r)];
    };

    // `bits` is the width actually read. Reads of <= 64 bits look through
    // CLOBBER_KEEP_LO64 values (callee-saved d8..d15); 128-bit reads do not.
    auto read_vec = [&](uint8_t v, uint8_t bits = 128u) -> uint32_t {
      if (v >= kNumVecRegs) return kNoVal;
      uint32_t val = cur_val[reg_slot_vec(v)];
      if (bits <= 64u) {
        uint32_t hops = 0u;
        while (val != kNoVal && val < out->num_insts && hops < 64u) {
          const IrInst& c = out->insts[val];
          if (c.op != OP_CALL_CLOBBER || c.subop != CLOBBER_KEEP_LO64 || c.src1 == kNoVal) break;
          val = c.src1;
          ++hops;
        }
      }
      if ((bits == 32u || bits == 64u) && val < out->num_insts &&
          out->insts[val].op == OP_NEON_INTRINSIC &&
          out->insts[val].subop == IR_NEON_MOVI && out->insts[val].imm == 0ULL) {
        IrInst zero = make_base_inst(OP_FP_MOV, bits, out->insts[val].block, out->insts[val].pc);
        zero.reg_class = REG_CLASS_VEC;
        zero.vec_subview = bits == 32u ? VEC_SUB_S : VEC_SUB_D;
        zero.subop = FP_MOV_IMM;
        return add_inst(*out, zero);
      }
      return val;
    };

    // Define a fresh OP_CALL_CLOBBER value for every register the call at
    // `call_id` does not preserve (see call_clobber_for_slot).
    auto emit_call_clobbers = [&](uint32_t blk, uint32_t call_id, uint64_t pc) -> bool {
      uint64_t ret_reg_mask = 0ULL;
      uint8_t ret_fp_bits = 0u;
      bool preserve_arg_tail = false;
      uint8_t leaf_gp_writes = 0u;
      if (opts.call_arg_roots_v2 != nullptr && call_id < out->num_insts) {
        const IrInst& call_ins = out->insts[call_id];
        const uint64_t target = (call_ins.op == OP_CALL) ? call_ins.imm : 0ULL;
        SsaBuildOptions::SsaCallArgRootInfo info{};
        if (opts.call_arg_roots_v2(opts.call_arg_roots_user, call_id, target, &info)) {
          ret_reg_mask = info.ret_reg_mask;
          ret_fp_bits = info.ret_fp_bits;
          preserve_arg_tail = info.leaf_preserves_arg_tail;
          leaf_gp_writes = info.leaf_gp_writes;
        }
      }
      for (uint32_t slot = 0u; slot < kNumArchSlots; ++slot) {
        const SlotClobber k = call_clobber_for_slot(slot, opts);
        if (k == SLOT_PRESERVED) continue;
        // #10016 review 4927999935, test_leaf_call_evidence: ADD X0,X0,X1
        // leaves X1 intact even when it is the second field of a result.
        // REG-ARM64-SPILL-TAIL (test_spilled_word_leaf): a leaf may
        // overwrite W1 while leaving X2 intact. Only proven untouched
        // registers retain their pre-call values.
        if (preserve_arg_tail) {
          if (slot > kSlotV0 && slot <= kSlotV0 + 7u) continue;
          if (slot > kSlotX0 && slot <= kSlotX0 + 7u &&
              !(leaf_gp_writes & (1u << (slot - kSlotX0)))) continue;
        }
        IrInst c = make_base_inst(OP_CALL_CLOBBER, 64u, blk, pc);
        c.src0 = call_id;
        c.subop = CLOBBER_FULL;
        if (reg_slot_is_gp(slot)) {
          c.reg_class = REG_CLASS_GP;
          c.imm = slot - kSlotX0;
          if (c.imm < 31ULL && (ret_reg_mask & (1ULL << c.imm)) != 0ULL) {
            c.call_arg_flags |= IR_CALL_CLOBBER_RET_VAL;
          }
        } else if (reg_slot_is_vec(slot)) {
          c.reg_class = REG_CLASS_VEC;
          c.width = 128u;
          c.vec_subview = VEC_SUB_Q;
          c.imm = slot - kSlotV0;
          if (k == SLOT_CLOBBER_KEEP_LO64 && cur_val[slot] != kNoVal) {
            c.subop = CLOBBER_KEEP_LO64;
            c.src1 = cur_val[slot];
          } else if (c.imm < 8ULL &&
                     (ret_reg_mask & (1ULL << (SsaBuildOptions::kCallArgRootVecShift + c.imm))) != 0ULL) {
            c.call_arg_flags |= IR_CALL_CLOBBER_RET_VAL;
            if (c.imm == 0ULL && (ret_fp_bits == 32u || ret_fp_bits == 64u)) {
              c.width = ret_fp_bits;
              c.vec_subview = (ret_fp_bits == 32u) ? VEC_SUB_S : VEC_SUB_D;
            }
          }
        } else {
          c.reg_class = REG_CLASS_FLAGS;
          c.width = 32u;
          c.imm = 0u;
        }
        const uint32_t id = add_inst(*out, c);
        if (id == kNoVal) return false;
        if (!set_slot(slot, id)) return false;
      }
      // Unknown callee effects: a call cannot preserve a proof of a reaching
      // reservation, and may establish one. Its definition represents unknown.
      return kSlotExclusiveMonitor >= nslots || set_slot(kSlotExclusiveMonitor, call_id);
    };

    auto emit_bin = [&](uint32_t blk, IrOp op, uint8_t width, uint32_t s0, uint32_t s1, uint64_t pc) -> uint32_t {
      if (s0 == kNoVal || s1 == kNoVal) return kNoVal;
      IrInst ins = make_base_inst(op, width, blk, pc);
      ins.reg_class = (op == OP_FLAG_SUB || op == OP_FLAG_ADD || op == OP_FLAG_TST) ? REG_CLASS_FLAGS : REG_CLASS_GP;
      ins.src0 = s0;
      ins.src1 = s1;
      return add_inst(*out, ins);
    };

    auto emit_un = [&](uint32_t blk, IrOp op, uint8_t width, uint32_t s0, uint64_t imm, uint64_t pc) -> uint32_t {
      if (s0 == kNoVal) return kNoVal;
      IrInst ins = make_base_inst(op, width, blk, pc);
      ins.reg_class = REG_CLASS_GP;
      ins.src0 = s0;
      ins.imm = imm;
      return add_inst(*out, ins);
    };

    auto emit_shifted = [&](uint32_t blk, uint8_t rm, uint8_t width, uint8_t shift, uint8_t amt, uint64_t pc) -> uint32_t {
      uint32_t v = read_gp(blk, rm, width, pc, false);
      if (v == kNoVal) return kNoVal;
      if (amt == 0u) return v;
      const uint32_t c = make_const(blk, width, amt, pc);
      if (c == kNoVal) return kNoVal;
      const IrOp sop = (shift == 0u) ? OP_SHL : (shift == 1u ? OP_LSR : (shift == 2u ? OP_ASR : OP_ROR));
      return emit_bin(blk, sop, width, v, c, pc);
    };

    auto compute_mem_addr = [&](uint32_t blk, const DecInsn& d, uint32_t* out_new_base) -> uint32_t {
      *out_new_base = kNoVal;
      const uint32_t base = read_gp(blk, d.rn, 64u, d.pc, true);
      if (base == kNoVal) return kNoVal;
      if (d.addr_mode == ADDR_REG_OFFSET) {
        uint32_t idx = read_gp(blk, d.rm, 64u, d.pc, false);
        if (idx == kNoVal) return kNoVal;
        const uint8_t opt = d.aux2;
        if (opt == 2u) {
          idx = emit_un(blk, OP_ZEXT, 64u, idx, 32ULL, d.pc);
        } else if (opt == 6u) {
          idx = emit_un(blk, OP_SEXT, 64u, idx, 32ULL, d.pc);
        }
        if (idx == kNoVal) return kNoVal;
        if (d.subop != 0u) {
          const uint32_t sc = make_const(blk, 64u, d.subop, d.pc);
          if (sc == kNoVal) return kNoVal;
          idx = emit_bin(blk, OP_SHL, 64u, idx, sc, d.pc);
          if (idx == kNoVal) return kNoVal;
        }
        return emit_bin(blk, OP_ADD, 64u, base, idx, d.pc);
      }
      if (d.addr_mode == ADDR_PRE_INDEX) {
        uint32_t addr = base;
        if (d.imm_s != 0) {
          const uint32_t disp = make_const(blk, 64u, static_cast<uint64_t>(d.imm_s), d.pc);
          if (disp == kNoVal) return kNoVal;
          addr = emit_bin(blk, OP_ADD, 64u, base, disp, d.pc);
          if (addr == kNoVal) return kNoVal;
        }
        *out_new_base = addr;
        return addr;
      }
      if (d.addr_mode == ADDR_POST_INDEX) {
        uint32_t wb = base;
        if (d.imm_s != 0) {
          const uint32_t disp = make_const(blk, 64u, static_cast<uint64_t>(d.imm_s), d.pc);
          if (disp == kNoVal) return kNoVal;
          wb = emit_bin(blk, OP_ADD, 64u, base, disp, d.pc);
          if (wb == kNoVal) return kNoVal;
        }
        *out_new_base = wb;
        return base;
      }
      if (d.imm_s != 0) {
        const uint32_t disp = make_const(blk, 64u, static_cast<uint64_t>(d.imm_s), d.pc);
        if (disp == kNoVal) return kNoVal;
        return emit_bin(blk, OP_ADD, 64u, base, disp, d.pc);
      }
      return base;
    };

    bool any_x0_written = false;
    uint32_t dsp = 0u;
    dstack[dsp++] = DomFrame{0u, out->dom_child_off[0], 0u, false};

    while (dsp > 0u) {
      DomFrame& fr = dstack[dsp - 1u];
      const uint32_t b = fr.blk;
      if (!fr.entered) {
        fr.entered = true;
        fr.undo_mark = undo_top;

        // Activate PHIs at top of block b (for block 0, seed virtual entry edge from OP_PARAM/OP_CALLEE_SAVED).
        for (uint32_t k = blk_phi_off[b]; k < blk_phi_off[b + 1u]; ++k) {
          const uint32_t pid = blk_phi_ids[k];
          const IrInst& phi = out->insts[pid];
          if (b == 0u) {
            for (uint32_t a = 0u; a < phi.phi_cnt; ++a) {
              PhiArg& pa = out->phi_args[phi.phi_off + a];
              if (pa.pred_blk == kNoVal) {
                pa.val = cur_val[phi.slot];
              }
            }
          }
          if (!set_slot(phi.slot, pid)) return HEX_ERR_OOM;
        }

        uint32_t last_term_inst = kNoVal;
        bool tail_is_outlined_ret = false;
        for (uint32_t i = out->blk_start[b]; i < out->blk_end[b]; ++i) {
          const DecInsn& d = out->dec[i];
          // W2a: capture the register state reaching a potential call before it is lowered.
          const uint32_t pre_insn_inst_count = out->num_insts;
          SsaCallRegSnapshot* pending_snap = nullptr;
          if ((d.kind == DEC_BL || d.kind == DEC_BLR || d.kind == DEC_B_TAIL ||
               d.kind == DEC_BR || d.kind == DEC_PAC) &&
              out->call_snaps && out->num_call_snaps < out->call_snap_cap) {
            pending_snap = &out->call_snaps[out->num_call_snaps];
            pending_snap->call_inst = kNoVal;
            for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) {
              const uint32_t s = reg_slot_gp(static_cast<uint8_t>(r));
              pending_snap->gp[r] = (s < nslots) ? cur_val[s] : kNoVal;
            }
            for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
              const uint32_t s = reg_slot_vec(static_cast<uint8_t>(v));
              pending_snap->vec[v] = (s < nslots) ? cur_val[s] : kNoVal;
            }
            pending_snap->sp = (kSlotSP < nslots) ? cur_val[kSlotSP] : kNoVal;
          }
          switch (d.kind) {
            case DEC_NOP:
            case DEC_B:
            case DEC_B_COND:
            case DEC_CBZ:
            case DEC_CBNZ:
            case DEC_TBZ:
            case DEC_TBNZ:
            case DEC_RET:
              break;

            case DEC_SP_ADD_IMM: {
              const uint32_t spv = cur_val[kSlotSP];
              const uint32_t rhs = make_const(b, 64u, static_cast<uint64_t>(d.imm_s), d.pc);
              const uint32_t res = emit_bin(b, OP_ADD, 64u, spv, rhs, d.pc);
              if (res == kNoVal) return HEX_ERR_OOM;
              out->insts[res].reg_class = REG_CLASS_SP;
              if (!set_slot(kSlotSP, res)) return HEX_ERR_OOM;
              break;
            }
            case DEC_FP_FROM_SP: {
              const uint32_t spv = cur_val[kSlotSP];
              uint32_t res = spv;
              if (d.imm_s != 0) {
                const uint32_t rhs = make_const(b, 64u, static_cast<uint64_t>(d.imm_s), d.pc);
                res = emit_bin(b, OP_ADD, 64u, spv, rhs, d.pc);
              } else {
                res = emit_un(b, OP_COPY, 64u, spv, 0ULL, d.pc);
              }
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_gp(29u), res)) return HEX_ERR_OOM;
              break;
            }
            case DEC_SP_FROM_FP: {
              const uint32_t fpv = cur_val[reg_slot_gp(29u)];
              uint32_t res = fpv;
              if (d.imm_s != 0) {
                const uint32_t rhs = make_const(b, 64u, static_cast<uint64_t>(d.imm_s), d.pc);
                res = emit_bin(b, OP_ADD, 64u, fpv, rhs, d.pc);
              } else {
                res = emit_un(b, OP_COPY, 64u, fpv, 0ULL, d.pc);
              }
              if (res == kNoVal) return HEX_ERR_OOM;
              out->insts[res].reg_class = REG_CLASS_SP;
              if (!set_slot(kSlotSP, res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_MOVZ: {
              if (d.rd < kNumGpRegs) {
                const uint64_t v = d.imm_u << (d.aux * 16u);
                const uint32_t id = make_const(b, d.width, v, d.pc);
                if (id == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), id)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }
            case DEC_MOVN: {
              if (d.rd < kNumGpRegs) {
                const uint64_t v = ~(d.imm_u << (d.aux * 16u));
                const uint32_t id = make_const(b, d.width, v, d.pc);
                if (id == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), id)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }
            case DEC_MOVK: {
              if (d.rd < kNumGpRegs) {
                const uint32_t prev = read_gp(b, d.rd, d.width, d.pc, false);
                const uint64_t clr_mask = mask_width(~(0xFFFFULL << (d.aux * 16u)), d.width);
                const uint64_t ins_bits = d.imm_u << (d.aux * 16u);
                const uint32_t cm = make_const(b, d.width, clr_mask, d.pc);
                const uint32_t cleared = emit_bin(b, OP_AND, d.width, prev, cm, d.pc);
                const uint32_t ib = make_const(b, d.width, ins_bits, d.pc);
                const uint32_t res = emit_bin(b, OP_OR, d.width, cleared, ib, d.pc);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_ADD_IMM:
            case DEC_SUB_IMM: {
              const bool rn_is_sp = (d.rn == 31u) && ((d.flags & DEC_FLAG_USES_SP) != 0u);
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, rn_is_sp);
              const uint32_t rhs = make_const(b, d.width, d.imm_u, d.pc);
              if (lhs == kNoVal || rhs == kNoVal) return HEX_ERR_OOM;
              if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) {
                const uint32_t fl = emit_bin(b, d.kind == DEC_SUB_IMM ? OP_FLAG_SUB : OP_FLAG_ADD,
                                             d.width, lhs, rhs, d.pc);
                if (fl == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotFlags, fl)) return HEX_ERR_OOM;
              }
              const bool rd_is_sp = (d.rd == 31u) && ((d.flags & DEC_FLAG_USES_SP) != 0u) &&
                                    ((d.flags & DEC_FLAG_SETS_FLAGS) == 0u);
              if (d.rd < kNumGpRegs || rd_is_sp) {
                const uint32_t res = emit_bin(b, d.kind == DEC_SUB_IMM ? OP_SUB : OP_ADD,
                                              d.width, lhs, rhs, d.pc);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (rd_is_sp) {
                  out->insts[res].reg_class = REG_CLASS_SP;
                  if (!set_slot(kSlotSP, res)) return HEX_ERR_OOM;
                } else {
                  if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                  if (d.rd == 0u) any_x0_written = true;
                }
              }
              break;
            }

            case DEC_ADD_EXT:
            case DEC_SUB_EXT: {
              const bool rn_is_sp = (d.rn == 31u) && ((d.flags & DEC_FLAG_USES_SP) != 0u);
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, rn_is_sp);
              uint32_t rhs = read_gp(b, d.rm, d.width, d.pc, false);
              if (lhs == kNoVal || rhs == kNoVal) return HEX_ERR_OOM;
              const uint32_t opt_lo = d.subop & 3u;
              const bool is_signed_ext = (d.subop & 4u) != 0u;
              const uint64_t ext_bits = (opt_lo == 0u) ? 8ULL : (opt_lo == 1u ? 16ULL : (opt_lo == 2u ? 32ULL : 64ULL));
              if (ext_bits < static_cast<uint64_t>(d.width)) {
                rhs = emit_un(b, is_signed_ext ? OP_SEXT : OP_ZEXT, d.width, rhs, ext_bits, d.pc);
                if (rhs == kNoVal) return HEX_ERR_OOM;
              }
              if (d.aux > 0u) {
                const uint32_t shc = make_const(b, d.width, d.aux, d.pc);
                rhs = emit_bin(b, OP_SHL, d.width, rhs, shc, d.pc);
                if (rhs == kNoVal) return HEX_ERR_OOM;
              }
              if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) {
                const uint32_t fl = emit_bin(b, d.kind == DEC_SUB_EXT ? OP_FLAG_SUB : OP_FLAG_ADD,
                                             d.width, lhs, rhs, d.pc);
                if (fl == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotFlags, fl)) return HEX_ERR_OOM;
              }
              const bool rd_is_sp = (d.rd == 31u) && ((d.flags & DEC_FLAG_USES_SP) != 0u) &&
                                    ((d.flags & DEC_FLAG_SETS_FLAGS) == 0u);
              if (d.rd < kNumGpRegs || rd_is_sp) {
                const uint32_t res = emit_bin(b, d.kind == DEC_SUB_EXT ? OP_SUB : OP_ADD,
                                              d.width, lhs, rhs, d.pc);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (rd_is_sp) {
                  out->insts[res].reg_class = REG_CLASS_SP;
                  if (!set_slot(kSlotSP, res)) return HEX_ERR_OOM;
                } else {
                  if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                  if (d.rd == 0u) any_x0_written = true;
                }
              }
              break;
            }

            case DEC_ADD_REG:
            case DEC_SUB_REG: {
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, false);
              const uint32_t rhs = emit_shifted(b, d.rm, d.width, d.subop, d.aux, d.pc);
              if (lhs == kNoVal || rhs == kNoVal) return HEX_ERR_OOM;
              if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) {
                const uint32_t fl = emit_bin(b, d.kind == DEC_SUB_REG ? OP_FLAG_SUB : OP_FLAG_ADD,
                                             d.width, lhs, rhs, d.pc);
                if (fl == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotFlags, fl)) return HEX_ERR_OOM;
              }
              if (d.rd < kNumGpRegs) {
                const uint32_t res = (d.kind == DEC_SUB_REG && d.rn == 31u)
                                         ? emit_un(b, OP_NEG, d.width, rhs, 0ULL, d.pc)
                                         : emit_bin(b, d.kind == DEC_SUB_REG ? OP_SUB : OP_ADD,
                                                    d.width, lhs, rhs, d.pc);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_ADD_CARRY: {
              const bool sets_flags = (d.flags & DEC_FLAG_SETS_FLAGS) != 0u;
              if (d.rd >= kNumGpRegs && !sets_flags) break;
              const bool subtract = d.subop != 0u;
              const uint32_t flags = cur_val[kSlotFlags];
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, false);
              const uint32_t rhs = read_gp(b, d.rm, d.width, d.pc, false);
              if (flags == kNoVal || lhs == kNoVal || rhs == kNoVal) return HEX_ERR_OOM;
              if (d.rd < kNumGpRegs) {
                const uint32_t one = make_const(b, d.width, 1u, d.pc);
                const uint32_t zero = make_const(b, d.width, 0u, d.pc);
                if (one == kNoVal || zero == kNoVal) return HEX_ERR_OOM;
                // ADC adds C; SBC subtracts (1 - C). Keep NZCV as an SSA
                // dependency so a PHI or unknown flags cannot be treated as zero.
                IrInst bit = make_base_inst(OP_SELECT, d.width, b, d.pc);
                bit.reg_class = REG_CLASS_GP;
                bit.subop = subtract ? 3u : 2u;  // CC (borrow) or CS (carry)
                bit.src0 = flags;
                bit.src1 = one;
                bit.src2 = zero;
                const uint32_t adjustment = add_inst(*out, bit);
                if (adjustment == kNoVal) return HEX_ERR_OOM;
                const IrOp op = subtract ? OP_SUB : OP_ADD;
                const uint32_t pair = emit_bin(b, op, d.width, lhs, rhs, d.pc);
                if (pair == kNoVal) return HEX_ERR_OOM;
                const uint32_t result = emit_bin(b, op, d.width, pair, adjustment, d.pc);
                if (result == kNoVal || !set_slot(reg_slot_gp(d.rd), result)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              if (sets_flags) {
                IrInst fl = make_base_inst(subtract ? OP_FLAG_SBC : OP_FLAG_ADC, d.width, b, d.pc);
                fl.reg_class = REG_CLASS_FLAGS;
                fl.src0 = lhs;
                fl.src1 = rhs;
                fl.src2 = flags;
                const uint32_t fid = add_inst(*out, fl);
                if (fid == kNoVal || !set_slot(kSlotFlags, fid)) return HEX_ERR_OOM;
              }
              break;
            }

            case DEC_MADD:
            case DEC_MSUB: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                const uint32_t vm = read_gp(b, d.rm, d.width, d.pc, false);
                const uint32_t prod = emit_bin(b, OP_MUL, d.width, vn, vm, d.pc);
                if (prod == kNoVal) return HEX_ERR_OOM;
                uint32_t res = prod;
                if (d.ra == 31u) {
                  if (d.kind == DEC_MSUB) res = emit_un(b, OP_NEG, d.width, prod, 0ULL, d.pc);
                } else {
                  const uint32_t va = read_gp(b, d.ra, d.width, d.pc, false);
                  res = emit_bin(b, d.kind == DEC_MSUB ? OP_SUB : OP_ADD, d.width, va, prod, d.pc);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_SMADDL:
            case DEC_SMSUBL:
            case DEC_UMADDL:
            case DEC_UMSUBL: {
              if (d.rd < kNumGpRegs) {
                const bool is_signed = (d.kind == DEC_SMADDL || d.kind == DEC_SMSUBL);
                const bool is_sub = (d.kind == DEC_SMSUBL || d.kind == DEC_UMSUBL);
                const uint32_t vn32 = read_gp(b, d.rn, 32u, d.pc, false);
                const uint32_t vm32 = read_gp(b, d.rm, 32u, d.pc, false);
                const IrOp ext_op = is_signed ? OP_SEXT : OP_ZEXT;
                const uint32_t vn64 = emit_un(b, ext_op, 64u, vn32, 32ULL, d.pc);
                const uint32_t vm64 = emit_un(b, ext_op, 64u, vm32, 32ULL, d.pc);
                if (vn64 == kNoVal || vm64 == kNoVal) return HEX_ERR_OOM;
                const uint32_t prod = emit_bin(b, OP_MUL, 64u, vn64, vm64, d.pc);
                if (prod == kNoVal) return HEX_ERR_OOM;
                uint32_t res = prod;
                if (d.ra == 31u) {
                  if (is_sub) res = emit_un(b, OP_NEG, 64u, prod, 0ULL, d.pc);
                } else {
                  const uint32_t va = read_gp(b, d.ra, 64u, d.pc, false);
                  res = emit_bin(b, is_sub ? OP_SUB : OP_ADD, 64u, va, prod, d.pc);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_SMULH:
            case DEC_UMULH: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, 64u, d.pc, false);
                const uint32_t vm = read_gp(b, d.rm, 64u, d.pc, false);
                if (vn == kNoVal || vm == kNoVal) return HEX_ERR_OOM;
                IrInst ins = make_base_inst(OP_MULH, 64u, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.subop = (d.kind == DEC_SMULH) ? 2u : 1u;
                ins.src0 = vn;
                ins.src1 = vm;
                ins.imm = (d.kind == DEC_SMULH) ? 1ULL : 0ULL;
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_UDIV:
            case DEC_SDIV: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                const uint32_t vm = read_gp(b, d.rm, d.width, d.pc, false);
                const uint32_t res = emit_bin(b, d.kind == DEC_SDIV ? OP_SDIV : OP_UDIV,
                                              d.width, vn, vm, d.pc);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_SHIFTV: {
              if (d.rd < kNumGpRegs) {
                uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                uint32_t vm = read_gp(b, d.rm, d.width, d.pc, false);
                const IrOp sop = (d.subop == 0u) ? OP_SHL : (d.subop == 1u ? OP_LSR : (d.subop == 2u ? OP_ASR : OP_ROR));
                if (sop != OP_ROR) {
                  // A64 variable shifts use UInt(Rm) MOD datasize. Carry this
                  // into SSA so native C never evaluates an oversized shift.
                  const uint32_t mask = make_const(b, d.width, d.width - 1u, d.pc);
                  vm = emit_bin(b, OP_AND, d.width, vm, mask, d.pc);
                  // The zero-shift fold can replace the shift with its input.
                  // Preserve a W read even if the previous definition was X.
                  if (d.width == 32u && vn < out->num_insts &&
                      out->insts[vn].width != 32u) {
                    vn = emit_un(b, OP_ZEXT, 32u, vn, 32ULL, d.pc);
                  }
                }
                const uint32_t res = emit_bin(b, sop, d.width, vn, vm, d.pc);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_LOGIC_IMM: {
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, false);
              const uint32_t rhs = make_const(b, d.width, d.imm_u, d.pc);
              if (lhs == kNoVal || rhs == kNoVal) return HEX_ERR_OOM;
              if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) {
                const uint32_t fl = emit_bin(b, OP_FLAG_TST, d.width, lhs, rhs, d.pc);
                if (fl == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotFlags, fl)) return HEX_ERR_OOM;
              }
              const bool dst_is_sp =
                  (d.rd == 31u) && ((d.flags & DEC_FLAG_USES_SP) != 0u) &&
                  ((d.flags & DEC_FLAG_SETS_FLAGS) == 0u);
              if (d.rd < kNumGpRegs || dst_is_sp) {
                uint32_t res = kNoVal;
                if (d.subop == 1u && d.rn == 31u) {
                  res = rhs;
                } else {
                  const IrOp lop = (d.subop == 1u) ? OP_OR : (d.subop == 2u ? OP_XOR : OP_AND);
                  res = emit_bin(b, lop, d.width, lhs, rhs, d.pc);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                const uint32_t dst_slot = dst_is_sp ? kSlotSP : reg_slot_gp(d.rd);
                if (!set_slot(dst_slot, res)) return HEX_ERR_OOM;
                if (!dst_is_sp && d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_LOGIC_REG: {
              const uint8_t opc = static_cast<uint8_t>((d.subop >> 2u) & 3u);
              const uint8_t shift = static_cast<uint8_t>(d.subop & 3u);
              const bool inv = (d.flags & DEC_FLAG_INVERT_RM) != 0u;
              uint32_t rhs = emit_shifted(b, d.rm, d.width, shift, d.aux, d.pc);
              if (rhs == kNoVal) return HEX_ERR_OOM;
              if (inv) {
                rhs = emit_un(b, OP_NOT, d.width, rhs, 0ULL, d.pc);
                if (rhs == kNoVal) return HEX_ERR_OOM;
              }
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, false);
              if (lhs == kNoVal) return HEX_ERR_OOM;
              if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) {
                const uint32_t fl = emit_bin(b, OP_FLAG_TST, d.width, lhs, rhs, d.pc);
                if (fl == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotFlags, fl)) return HEX_ERR_OOM;
              }
              if (d.rd < kNumGpRegs) {
                uint32_t res = kNoVal;
                if (opc == 1u && d.rn == 31u) {
                  res = emit_un(b, OP_COPY, d.width, rhs, 0ULL, d.pc);
                } else {
                  const IrOp lop = (opc == 1u) ? OP_OR : (opc == 2u ? OP_XOR : OP_AND);
                  res = emit_bin(b, lop, d.width, lhs, rhs, d.pc);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_UBFM: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                if (vn == kNoVal) return HEX_ERR_OOM;
                const uint32_t immr = d.aux;
                const uint32_t imms = d.aux2;
                uint32_t res = kNoVal;
                if (imms == static_cast<uint32_t>(d.width) - 1u) {
                  const uint32_t sh = make_const(b, d.width, immr, d.pc);
                  res = emit_bin(b, OP_LSR, d.width, vn, sh, d.pc);
                } else if (imms + 1u == immr) {
                  const uint32_t sh = make_const(b, d.width, static_cast<uint32_t>(d.width) - immr, d.pc);
                  res = emit_bin(b, OP_SHL, d.width, vn, sh, d.pc);
                } else if (imms >= immr) {
                  const uint32_t bits = imms - immr + 1u;
                  if (immr == 0u && (bits == 8u || bits == 16u)) {
                    res = emit_un(b, OP_ZEXT, d.width, vn, bits, d.pc);
                  } else {
                    uint32_t cur = vn;
                    if (immr != 0u) {
                      const uint32_t sh = make_const(b, d.width, immr, d.pc);
                      cur = emit_bin(b, OP_LSR, d.width, cur, sh, d.pc);
                    }
                    const uint64_t m = (bits == 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
                    const uint32_t mc = make_const(b, d.width, m, d.pc);
                    res = emit_bin(b, OP_AND, d.width, cur, mc, d.pc);
                  }
                } else {
                  const uint32_t bits = imms + 1u;
                  const uint64_t m = (bits == 64u) ? ~0ULL : ((1ULL << bits) - 1ULL);
                  const uint32_t mc = make_const(b, d.width, m, d.pc);
                  const uint32_t masked = emit_bin(b, OP_AND, d.width, vn, mc, d.pc);
                  const uint32_t sh = make_const(b, d.width, static_cast<uint32_t>(d.width) - immr, d.pc);
                  res = emit_bin(b, OP_SHL, d.width, masked, sh, d.pc);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_SBFM: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                if (vn == kNoVal) return HEX_ERR_OOM;
                const uint32_t immr = d.aux;
                const uint32_t imms = d.aux2;
                uint32_t res = kNoVal;
                if (imms == static_cast<uint32_t>(d.width) - 1u) {
                  const uint32_t sh = make_const(b, d.width, immr, d.pc);
                  res = emit_bin(b, OP_ASR, d.width, vn, sh, d.pc);
                } else if (imms >= immr) {
                  const uint32_t bits = imms - immr + 1u;
                  if (immr == 0u && (bits == 8u || bits == 16u || (d.width == 64u && bits == 32u))) {
                    res = emit_un(b, OP_SEXT, d.width, vn, bits, d.pc);
                  } else {
                    const uint32_t shl_amt = static_cast<uint32_t>(d.width) - 1u - imms;
                    const uint32_t asr_amt = static_cast<uint32_t>(d.width) - bits;
                    uint32_t cur = vn;
                    if (shl_amt != 0u) {
                      const uint32_t c1 = make_const(b, d.width, shl_amt, d.pc);
                      cur = emit_bin(b, OP_SHL, d.width, cur, c1, d.pc);
                    }
                    const uint32_t c2 = make_const(b, d.width, asr_amt, d.pc);
                    res = emit_bin(b, OP_ASR, d.width, cur, c2, d.pc);
                  }
                } else {
                  const uint32_t bits = imms + 1u;
                  const uint32_t shl1 = static_cast<uint32_t>(d.width) - bits;
                  const uint32_t c1 = make_const(b, d.width, shl1, d.pc);
                  const uint32_t t1 = emit_bin(b, OP_SHL, d.width, vn, c1, d.pc);
                  const uint32_t t2 = emit_bin(b, OP_ASR, d.width, t1, c1, d.pc);
                  const uint32_t c2 = make_const(b, d.width, static_cast<uint32_t>(d.width) - immr, d.pc);
                  res = emit_bin(b, OP_SHL, d.width, t2, c2, d.pc);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_BFM: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vdst = read_gp(b, d.rd, d.width, d.pc, false);
                const uint32_t vsrc = read_gp(b, d.rn, d.width, d.pc, false);
                IrInst ins = make_base_inst(OP_BFM, d.width, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.src0 = vdst;
                ins.src1 = vsrc;
                ins.imm = (static_cast<uint64_t>(d.aux) << 8u) | static_cast<uint64_t>(d.aux2);
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_EXTR: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                const uint32_t vm = read_gp(b, d.rm, d.width, d.pc, false);
                uint32_t res = kNoVal;
                if (d.rn == d.rm) {
                  const uint32_t sh = make_const(b, d.width, d.aux, d.pc);
                  res = emit_bin(b, OP_ROR, d.width, vn, sh, d.pc);
                } else {
                  IrInst ins = make_base_inst(OP_EXTR, d.width, b, d.pc);
                  ins.reg_class = REG_CLASS_GP;
                  ins.src0 = vn;
                  ins.src1 = vm;
                  ins.imm = d.aux;
                  res = add_inst(*out, ins);
                }
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_BITOP: {
              if (d.rd < kNumGpRegs) {
                const uint32_t vn = read_gp(b, d.rn, d.width, d.pc, false);
                IrOp bop = OP_CLZ;
                if (d.subop == BITOP_RBIT) bop = OP_RBIT;
                else if (d.subop == BITOP_REV || d.subop == BITOP_REV16 || d.subop == BITOP_REV32) bop = OP_REV;
                else bop = OP_CLZ;
                IrInst ins = make_base_inst(bop, d.width, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.subop = d.subop;
                ins.src0 = vn;
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_COND_SEL: {
              if (d.rd < kNumGpRegs) {
                const uint32_t fl = cur_val[kSlotFlags];
                const uint32_t tval = read_gp(b, d.rn, d.width, d.pc, false);
                uint32_t fval = read_gp(b, d.rm, d.width, d.pc, false);
                if (fl == kNoVal || tval == kNoVal || fval == kNoVal) return HEX_ERR_OOM;
                if (d.subop == 1u) {
                  const uint32_t one = make_const(b, d.width, 1ULL, d.pc);
                  fval = emit_bin(b, OP_ADD, d.width, fval, one, d.pc);
                } else if (d.subop == 2u) {
                  fval = emit_un(b, OP_NOT, d.width, fval, 0ULL, d.pc);
                } else if (d.subop == 3u) {
                  fval = emit_un(b, OP_NEG, d.width, fval, 0ULL, d.pc);
                }
                if (fval == kNoVal) return HEX_ERR_OOM;
                IrInst sel = make_base_inst(OP_SELECT, d.width, b, d.pc);
                sel.reg_class = REG_CLASS_GP;
                sel.subop = d.aux;
                sel.src0 = fl;
                sel.src1 = tval;
                sel.src2 = fval;
                const uint32_t res = add_inst(*out, sel);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_CCMP_REG:
            case DEC_CCMP_IMM: {
              const uint32_t fl_prev = cur_val[kSlotFlags];
              const uint32_t lhs = read_gp(b, d.rn, d.width, d.pc, false);
              const uint32_t rhs = (d.kind == DEC_CCMP_IMM)
                  ? make_const(b, d.width, d.imm_u, d.pc)
                  : read_gp(b, d.rm, d.width, d.pc, false);
              if (fl_prev == kNoVal || lhs == kNoVal || rhs == kNoVal) return HEX_ERR_OOM;
              const bool is_ccmn = (d.flags & DEC_FLAG_INVERT_RM) != 0u;
              const uint32_t fl_cmp = emit_bin(b, is_ccmn ? OP_FLAG_ADD : OP_FLAG_SUB, d.width, lhs, rhs, d.pc);
              const uint32_t nzcv_c = make_const(b, 32u, static_cast<uint64_t>(d.aux & 15u), d.pc);
              if (fl_cmp == kNoVal || nzcv_c == kNoVal) return HEX_ERR_OOM;
              IrInst sel = make_base_inst(OP_FLAG_CCMP, 32u, b, d.pc);
              sel.reg_class = REG_CLASS_FLAGS;
              sel.subop = d.subop;
              sel.src0 = fl_prev;
              sel.src1 = fl_cmp;
              sel.src2 = nzcv_c;
              const uint32_t fl_res = add_inst(*out, sel);
              if (fl_res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotFlags, fl_res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_ADR:
            case DEC_ADRP: {
              if (d.rd < kNumGpRegs) {
                IrInst ag = make_base_inst(OP_ADDR_GLOBAL, 64u, b, d.pc);
                ag.reg_class = REG_CLASS_GP;
                ag.subop = (d.kind == DEC_ADRP) ? 1u : 0u;
                ag.imm = d.target_addr;
                const uint32_t res = add_inst(*out, ag);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_LDR_LIT: {
              IrInst ag = make_base_inst(OP_ADDR_GLOBAL, 64u, b, d.pc);
              ag.reg_class = REG_CLASS_GP;
              ag.imm = d.target_addr;
              const uint32_t addr = add_inst(*out, ag);
              if (addr == kNoVal) return HEX_ERR_OOM;

              IrInst ld = make_base_inst(OP_MEM_LOAD, d.width, b, d.pc);
              ld.src0 = addr;
              ld.mem_token = cur_val[kSlotMemToken];
              ld.mem_bytes = d.aux;
              ld.mem_flags = mem_flags_from_dec(d);
              if ((d.flags & DEC_FLAG_FP_SIMD) != 0u) {
                ld.reg_class = REG_CLASS_VEC;
                ld.vec_subview = d.vec_subview;
                const uint32_t res = add_inst(*out, ld);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              } else if (d.rd < kNumGpRegs) {
                ld.reg_class = REG_CLASS_GP;
                const uint32_t res = add_inst(*out, ld);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_MEM_LOAD: {
              uint32_t wb_base = kNoVal;
              const uint32_t addr = compute_mem_addr(b, d, &wb_base);
              if (addr == kNoVal) return HEX_ERR_OOM;

              IrInst ld = make_base_inst(OP_MEM_LOAD, d.width, b, d.pc);
              ld.src0 = addr;
              ld.mem_token = cur_val[kSlotMemToken];
              ld.mem_bytes = d.aux;
              ld.mem_flags = mem_flags_from_dec(d);
              const bool is_vec = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
              ld.reg_class = is_vec ? REG_CLASS_VEC : REG_CLASS_GP;
              ld.vec_subview = d.vec_subview;
              const uint32_t res = add_inst(*out, ld);
              if (res == kNoVal) return HEX_ERR_OOM;

              if (sw_capture_count > 0u && !is_vec) {
                for (uint32_t c = 0u; c < sw_capture_count; ++c) {
                  if (sw_captures[c].ld_idx == i) {
                    sw_captures[c].captured_val = read_gp(b, sw_captures[c].sel_reg, sw_captures[c].sel_width, d.pc, false);
                    if (sw_captures[c].captured_val == kNoVal) return HEX_ERR_OOM;
                  }
                }
              }
              if (wb_base != kNoVal) {
                if (d.rn == 31u) {
                  out->insts[wb_base].reg_class = REG_CLASS_SP;
                  if (!set_slot(kSlotSP, wb_base)) return HEX_ERR_OOM;
                } else if (d.rn < kNumGpRegs) {
                  if (!set_slot(reg_slot_gp(d.rn), wb_base)) return HEX_ERR_OOM;
                }
              }
              if (is_vec) {
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              } else if (d.rd < kNumGpRegs) {
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_MEM_STORE: {
              uint32_t wb_base = kNoVal;
              const uint32_t addr = compute_mem_addr(b, d, &wb_base);
              if (addr == kNoVal) return HEX_ERR_OOM;
              const bool is_vec = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
              const uint32_t val = is_vec ? read_vec(d.rd, static_cast<uint8_t>(d.aux <= 8u ? d.aux * 8u : 128u))
                                          : read_gp(b, d.rd, d.width, d.pc, false);
              if (val == kNoVal) return HEX_ERR_OOM;

              IrInst st = make_base_inst(OP_MEM_STORE, d.width, b, d.pc);
              st.src0 = addr;
              st.src1 = val;
              st.mem_token = cur_val[kSlotMemToken];
              st.mem_bytes = d.aux;
              st.mem_flags = mem_flags_from_dec(d);
              st.reg_class = REG_CLASS_MEM;
              st.vec_subview = d.vec_subview;
              const uint32_t sid = add_inst(*out, st);
              if (sid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, sid)) return HEX_ERR_OOM;

              if (wb_base != kNoVal) {
                if (d.rn == 31u) {
                  out->insts[wb_base].reg_class = REG_CLASS_SP;
                  if (!set_slot(kSlotSP, wb_base)) return HEX_ERR_OOM;
                } else if (d.rn < kNumGpRegs) {
                  if (!set_slot(reg_slot_gp(d.rn), wb_base)) return HEX_ERR_OOM;
                }
              }
              break;
            }

            case DEC_LDP: {
              uint32_t wb_base = kNoVal;
              const uint32_t addr0 = compute_mem_addr(b, d, &wb_base);
              if (addr0 == kNoVal) return HEX_ERR_OOM;
              const uint32_t off1 = make_const(b, 64u, d.aux, d.pc);
              const uint32_t addr1 = emit_bin(b, OP_ADD, 64u, addr0, off1, d.pc);
              if (addr1 == kNoVal) return HEX_ERR_OOM;

              const bool is_vec = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
              const uint32_t mtok = cur_val[kSlotMemToken];
              const uint8_t mf = mem_flags_from_dec(d);

              IrInst ld0 = make_base_inst(OP_MEM_LOAD, d.width, b, d.pc);
              ld0.src0 = addr0;
              ld0.mem_token = mtok;
              ld0.mem_bytes = d.aux;
              ld0.mem_flags = mf;
              ld0.reg_class = is_vec ? REG_CLASS_VEC : REG_CLASS_GP;
              ld0.vec_subview = d.vec_subview;
              const uint32_t v0 = add_inst(*out, ld0);

              IrInst ld1 = make_base_inst(OP_MEM_LOAD, d.width, b, d.pc);
              ld1.src0 = addr1;
              ld1.mem_token = mtok;
              ld1.mem_bytes = d.aux;
              ld1.mem_flags = mf;
              ld1.reg_class = is_vec ? REG_CLASS_VEC : REG_CLASS_GP;
              ld1.vec_subview = d.vec_subview;
              const uint32_t v1 = add_inst(*out, ld1);
              if (v0 == kNoVal || v1 == kNoVal) return HEX_ERR_OOM;

              if (wb_base != kNoVal) {
                if (d.rn == 31u) {
                  out->insts[wb_base].reg_class = REG_CLASS_SP;
                  if (!set_slot(kSlotSP, wb_base)) return HEX_ERR_OOM;
                } else if (d.rn < kNumGpRegs) {
                  if (!set_slot(reg_slot_gp(d.rn), wb_base)) return HEX_ERR_OOM;
                }
              }
              if (is_vec) {
                if (!set_slot(reg_slot_vec(d.rd), v0)) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rm), v1)) return HEX_ERR_OOM;
              } else {
                if (d.rd < kNumGpRegs) {
                  if (!set_slot(reg_slot_gp(d.rd), v0)) return HEX_ERR_OOM;
                  if (d.rd == 0u) any_x0_written = true;
                }
                if (d.rm < kNumGpRegs) {
                  if (!set_slot(reg_slot_gp(d.rm), v1)) return HEX_ERR_OOM;
                  if (d.rm == 0u) any_x0_written = true;
                }
              }
              break;
            }

            case DEC_STP: {
              uint32_t wb_base = kNoVal;
              const uint32_t addr0 = compute_mem_addr(b, d, &wb_base);
              if (addr0 == kNoVal) return HEX_ERR_OOM;
              const uint32_t off1 = make_const(b, 64u, d.aux, d.pc);
              const uint32_t addr1 = emit_bin(b, OP_ADD, 64u, addr0, off1, d.pc);
              if (addr1 == kNoVal) return HEX_ERR_OOM;

              const bool is_vec = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
              const uint8_t vec_bits = static_cast<uint8_t>(d.aux <= 8u ? d.aux * 8u : 128u);
              const uint32_t val0 = is_vec ? read_vec(d.rd, vec_bits) : read_gp(b, d.rd, d.width, d.pc, false);
              const uint32_t val1 = is_vec ? read_vec(d.rm, vec_bits) : read_gp(b, d.rm, d.width, d.pc, false);
              if (val0 == kNoVal || val1 == kNoVal) return HEX_ERR_OOM;
              uint8_t mf = mem_flags_from_dec(d);

              IrInst st0 = make_base_inst(OP_MEM_STORE, d.width, b, d.pc);
              st0.src0 = addr0;
              st0.src1 = val0;
              st0.mem_token = cur_val[kSlotMemToken];
              st0.mem_bytes = d.aux;
              st0.mem_flags = mf;
              st0.reg_class = REG_CLASS_MEM;
              st0.vec_subview = d.vec_subview;
              const uint32_t s0 = add_inst(*out, st0);
              if (s0 == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, s0)) return HEX_ERR_OOM;

              IrInst st1 = make_base_inst(OP_MEM_STORE, d.width, b, d.pc);
              st1.src0 = addr1;
              st1.src1 = val1;
              st1.mem_token = s0;
              st1.mem_bytes = d.aux;
              st1.mem_flags = mf;
              st1.reg_class = REG_CLASS_MEM;
              st1.vec_subview = d.vec_subview;
              const uint32_t s1 = add_inst(*out, st1);
              if (s1 == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, s1)) return HEX_ERR_OOM;

              if (wb_base != kNoVal) {
                if (d.rn == 31u) {
                  out->insts[wb_base].reg_class = REG_CLASS_SP;
                  if (!set_slot(kSlotSP, wb_base)) return HEX_ERR_OOM;
                } else if (d.rn < kNumGpRegs) {
                  if (!set_slot(reg_slot_gp(d.rn), wb_base)) return HEX_ERR_OOM;
                }
              }
              break;
            }

            case DEC_BL: {
              uint64_t bl_target = d.target_addr;
              OutlinedRegShuffleMove smoves[8]{};
              uint32_t smove_cnt = 0u;
              if (resolve_outlined_reg_shuffle_tailcall(
                      words, base_addr, word_count, eff_opts, d.pc, d.target_addr,
                      smoves, &smove_cnt, &bl_target)) {
                for (uint32_t mi = 0u; mi < smove_cnt; ++mi) {
                  const auto& mv = smoves[mi];
                  if (mv.is_fp) {
                    const uint32_t res = read_vec(mv.rs, mv.width ? mv.width : 64u);
                    if (res == kNoVal) return HEX_ERR_OOM;
                    if (!set_slot(reg_slot_vec(mv.rd), res)) return HEX_ERR_OOM;
                  } else {
                    const uint32_t res = read_gp(b, mv.rs, mv.width, d.pc, false);
                    if (res == kNoVal) return HEX_ERR_OOM;
                    if (!set_slot(reg_slot_gp(mv.rd), res)) return HEX_ERR_OOM;
                    if (mv.rd == 0u) any_x0_written = true;
                  }
                }
                if (pending_snap) {
                  for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) {
                    const uint32_t s = reg_slot_gp(static_cast<uint8_t>(r));
                    pending_snap->gp[r] = (s < nslots) ? cur_val[s] : kNoVal;
                  }
                  for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
                    const uint32_t s = reg_slot_vec(static_cast<uint8_t>(v));
                    pending_snap->vec[v] = (s < nslots) ? cur_val[s] : kNoVal;
                  }
                }
              }
              IrInst call = make_base_inst(OP_CALL, 64u, b, d.pc);
              call.reg_class = REG_CLASS_GP;
              call.imm = bl_target;
              call.mem_token = cur_val[kSlotMemToken];
              call.src0 = cur_val[reg_slot_gp(0u)];
              call.src1 = cur_val[reg_slot_gp(1u)];
              call.src2 = cur_val[reg_slot_gp(2u)];
              const uint32_t cid = add_inst(*out, call);
              if (cid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_gp(0u), cid)) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, cid)) return HEX_ERR_OOM;
              any_x0_written = true;
              if (!emit_call_clobbers(b, cid, d.pc)) return HEX_ERR_OOM;
              break;
            }

            case DEC_BLR: {
              // REG-MACHO-GOT-CHKSTK-BLR (arm64-args/06):
              // Verified non-weak __DATA_CONST.__got chained bind to libSystem's
              // ___chkstk_darwin. It reads only X9 (probe size), returns void, and
              // preserves X0..X15, X19..X28, V0..V31, and SP.
              if (!opts.check_executable_return_abi && d.subop == BLR_REG &&
                  hex::decompiler::get_user_decompile_context().is_chkstk_blr(d.pc)) {
                const uint32_t probe_bytes = read_gp(b, 9u, 64u, d.pc, false);
                if (probe_bytes == kNoVal) return HEX_ERR_OOM;
                IrInst call = make_base_inst(OP_ICALL, 64u, b, d.pc);
                call.subop = BLR_CHKSTK_DARWIN;
                call.reg_class = REG_CLASS_GP;
                call.src0 = probe_bytes;
                call.src1 = kNoVal;
                call.src2 = kNoVal;
                call.mem_token = cur_val[kSlotMemToken];
                const uint32_t cid = add_inst(*out, call);
                if (cid == kNoVal) return HEX_ERR_OOM;
                break;
              }
              // Verified Darwin Mach-O S_THREAD_LOCAL_VARIABLES (__DATA,__thread_vars)
              // TLV bootstrap call: X0 is a 24-byte-aligned descriptor address in
              // __DATA,__thread_vars. Darwin _tlv_get_addr takes X0=&desc, returns
              // void* in X0, and preserves all other volatile/argument registers.
              if (!opts.check_executable_return_abi && d.subop == BLR_REG &&
                  hex::decompiler::get_user_decompile_context().tlv_vars_size != 0ULL) {
                const uint32_t x0_raw = cur_val[reg_slot_gp(0u)];
                const uint32_t x0_def = follow_ssa_copies_local(out->insts, out->num_insts, x0_raw);
                uint64_t tlv_va = 0ULL;
                bool has_tlv_va = false;
                if (x0_def != kNoVal && x0_def < out->num_insts) {
                  const IrInst& xi = out->insts[x0_def];
                  if (xi.op == OP_CONST || xi.op == OP_ADDR_GLOBAL) {
                    tlv_va = xi.imm;
                    has_tlv_va = true;
                  } else if (xi.op == OP_ADD) {
                    const uint32_t lhs = follow_ssa_copies_local(out->insts, out->num_insts, xi.src0);
                    const uint32_t rhs = follow_ssa_copies_local(out->insts, out->num_insts, xi.src1);
                    if (lhs != kNoVal && lhs < out->num_insts &&
                        (out->insts[lhs].op == OP_CONST || out->insts[lhs].op == OP_ADDR_GLOBAL) &&
                        rhs != kNoVal && rhs < out->num_insts && out->insts[rhs].op == OP_CONST) {
                      tlv_va = out->insts[lhs].imm + out->insts[rhs].imm;
                      has_tlv_va = true;
                    }
                  }
                }
                bool rn_is_tlv_thunk = false;
                if (has_tlv_va && d.rn < 31u &&
                    hex::decompiler::get_user_decompile_context().is_tlv_descriptor_va(tlv_va)) {
                  auto check_tlv_load_direct = [&](uint32_t cand) -> bool {
                    cand = follow_ssa_copies_local(out->insts, out->num_insts, cand);
                    if (cand == kNoVal || cand >= out->num_insts) return false;
                    const IrInst& fi = out->insts[cand];
                    if ((fi.op != OP_LOAD && fi.op != OP_MEM_LOAD) || fi.imm != 0ULL) return false;
                    const uint32_t laddr = follow_ssa_copies_local(out->insts, out->num_insts, fi.src0);
                    if (laddr == x0_def) return true;
                    if (laddr == kNoVal || laddr >= out->num_insts) return false;
                    const IrInst& li = out->insts[laddr];
                    uint64_t lva = 0ULL;
                    bool has_lva = false;
                    if (li.op == OP_CONST || li.op == OP_ADDR_GLOBAL) {
                      lva = li.imm; has_lva = true;
                    } else if (li.op == OP_ADD) {
                      const uint32_t al = follow_ssa_copies_local(out->insts, out->num_insts, li.src0);
                      const uint32_t ar = follow_ssa_copies_local(out->insts, out->num_insts, li.src1);
                      if (al == x0_def && ar != kNoVal && ar < out->num_insts &&
                          out->insts[ar].op == OP_CONST && out->insts[ar].imm == 0ULL) {
                        return true;
                      }
                      if (al != kNoVal && al < out->num_insts &&
                          (out->insts[al].op == OP_CONST || out->insts[al].op == OP_ADDR_GLOBAL) &&
                          ar != kNoVal && ar < out->num_insts && out->insts[ar].op == OP_CONST) {
                        lva = out->insts[al].imm + out->insts[ar].imm; has_lva = true;
                      }
                    }
                    return has_lva && lva == tlv_va;
                  };
                  auto check_tlv_load = [&](auto&& self, uint32_t cand, uint32_t depth) -> bool {
                    cand = follow_ssa_copies_local(out->insts, out->num_insts, cand);
                    if (cand == kNoVal || cand >= out->num_insts) return false;
                    if (check_tlv_load_direct(cand)) return true;
                    if (depth >= 2u) return false;
                    const IrInst& fi = out->insts[cand];
                    // Unwrap OP_PHI when all non-self incoming values resolve to the same TLV load.
                    if (fi.op == OP_PHI && fi.phi_cnt > 0u && out->phi_args &&
                        fi.phi_off <= out->num_phi_args &&
                        fi.phi_cnt <= out->num_phi_args - fi.phi_off) {
                      bool any_non_self = false;
                      for (uint32_t pi = 0u; pi < fi.phi_cnt; ++pi) {
                        const uint32_t av = follow_ssa_copies_local(
                            out->insts, out->num_insts, out->phi_args[fi.phi_off + pi].val);
                        if (av == cand) continue;
                        any_non_self = true;
                        if (!self(self, av, depth + 1u)) return false;
                      }
                      return any_non_self;
                    }
                    // Unwrap same-block local stack spill of the TLV thunk pointer.
                    if (fi.op == OP_MEM_LOAD && fi.width == 64u && fi.mem_bytes == 8u &&
                        fi.block == b) {
                      uint32_t sb = kNoVal;
                      int64_t sd = 0;
                      if (decompose_ssa_base_disp_local(out->insts, out->num_insts, fi.src0, &sb, &sd) &&
                          sb != kNoVal && sb < out->num_insts &&
                          sd <= INT64_MAX - 8 &&
                          out->insts[sb].op == OP_PARAM &&
                          out->insts[sb].reg_class == REG_CLASS_SP) {
                        auto is_sp_derived = [&](uint32_t val_id) -> bool {
                          uint32_t vb = kNoVal;
                          int64_t vd = 0;
                          return val_id != kNoVal && val_id < out->num_insts &&
                                 decompose_ssa_base_disp_local(out->insts, out->num_insts, val_id, &vb, &vd) &&
                                 vb == sb;
                        };
                        uint32_t reaching_store = kNoVal;
                        bool slot_safe = true;
                        for (uint32_t si = cand; si-- > 0u;) {
                          const IrInst& st = out->insts[si];
                          if (st.block != b) break;
                          if (ir_op_is_atomic(st.op)) { slot_safe = false; break; }
                          if (st.op == OP_CALL || st.op == OP_ICALL || st.op == OP_TAILCALL) {
                            if (is_sp_derived(st.src0) || is_sp_derived(st.src1) || is_sp_derived(st.src2)) {
                              slot_safe = false; break;
                            }
                            if (out->call_args && st.call_arg_off <= out->num_call_args &&
                                st.call_arg_cnt <= out->num_call_args - st.call_arg_off) {
                              for (uint32_t ca = 0u; ca < st.call_arg_cnt; ++ca) {
                                if (is_sp_derived(out->call_args[st.call_arg_off + ca])) {
                                  slot_safe = false; break;
                                }
                              }
                              if (!slot_safe) break;
                            }
                            continue;
                          }
                          if (st.op != OP_MEM_STORE) continue;
                          uint32_t stb = kNoVal;
                          int64_t std = 0;
                          if (!decompose_ssa_base_disp_local(out->insts, out->num_insts, st.src0, &stb, &std) ||
                              stb == kNoVal || stb >= out->num_insts) {
                            slot_safe = false; break;
                          }
                          if (stb == sb) {
                            const int64_t st_bytes = static_cast<int64_t>(st.mem_bytes ? st.mem_bytes : 8u);
                            if (std > INT64_MAX - st_bytes) { slot_safe = false; break; }
                            if (std == sd && st_bytes == 8) {
                              reaching_store = si;
                              break;
                            } else if (std < sd + 8 && std + st_bytes > sd) {
                              slot_safe = false; break;
                            }
                          } else {
                            // Any non-SP store between spill and reload could alias [sb + sd] if SP escaped.
                            slot_safe = false; break;
                          }
                        }
                        if (slot_safe && reaching_store != kNoVal) {
                          // Also reject if SP escaped into memory before the reload in this block.
                          for (uint32_t si = 0u; si < cand && slot_safe; ++si) {
                            const IrInst& st = out->insts[si];
                            if (st.op == OP_MEM_STORE && is_sp_derived(st.src1)) {
                              slot_safe = false;
                            }
                          }
                          if (slot_safe && self(self, out->insts[reaching_store].src1, depth + 1u)) {
                            return true;
                          }
                        }
                      }
                    }
                    return false;
                  };
                  rn_is_tlv_thunk = check_tlv_load(check_tlv_load, cur_val[reg_slot_gp(d.rn)], 0u);
                }
                if (rn_is_tlv_thunk) {
                  IrInst call = make_base_inst(OP_ICALL, 64u, b, d.pc);
                  call.subop = BLR_TLV_BOOTSTRAP;
                  call.reg_class = REG_CLASS_GP;
                  call.src0 = x0_raw;
                  call.src1 = kNoVal;
                  call.src2 = kNoVal;
                  call.mem_token = cur_val[kSlotMemToken];
                  if (out->call_args && out->num_call_args < out->call_arg_cap) {
                    call.call_arg_off = out->num_call_args;
                    call.call_arg_cnt = 1u;
                    out->call_args[out->num_call_args++] = x0_raw;
                  }
                  const uint32_t cid = add_inst(*out, call);
                  if (cid == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(reg_slot_gp(0u), cid)) return HEX_ERR_OOM;
                  if (!set_slot(kSlotMemToken, cid)) return HEX_ERR_OOM;
                  any_x0_written = true;
                  break;
                }
              }
              // Swift 5+ Value Witness Table indirect call (SSA-matched):
              //   LDUR xVWT, [xMeta, #-8]; LDR xFn, [xVWT, #off]; BLR xFn
              // Soundness guard: trailing self argument (x1/x2/x3 per argc-1) MUST
              // resolve to the exact same SSA value ID as xMeta captured at LDUR.
              {
                uint64_t vwt_off = 0ULL;
                uint8_t vwt_argc = 0u;
                bool vwt_void = false;
                uint8_t vwt_ret_bits = 64u;
                if ((!opts.check_executable_return_abi) &&
                    d.subop == BLR_REG &&
                    try_match_swift_vwt_ssa(out, b, word_count, d.rn, cur_val,
                                            &vwt_off, &vwt_argc, &vwt_void, &vwt_ret_bits)) {
                  uint32_t vargs[4] = {kNoVal, kNoVal, kNoVal, kNoVal};
                  bool all_args_ok = true;
                  for (uint8_t a = 0u; a < vwt_argc && a < 4u; ++a) {
                    vargs[a] = cur_val[reg_slot_gp(a)];
                    if (vargs[a] == kNoVal) all_args_ok = false;
                  }
                  if (all_args_ok) {
                    IrInst call = make_base_inst(OP_ICALL, vwt_ret_bits, b, d.pc);
                    call.subop = BLR_SWIFT_VWT;
                    call.reg_class = REG_CLASS_GP;
                    call.imm = vwt_off;
                    call.src0 = vargs[0];
                    call.src1 = vargs[1];
                    call.src2 = (vwt_argc >= 3u) ? vargs[2] : kNoVal;
                    call.mem_token = cur_val[kSlotMemToken];
                    if (out->call_args && out->num_call_args + vwt_argc <= out->call_arg_cap) {
                      call.call_arg_off = out->num_call_args;
                      call.call_arg_cnt = vwt_argc;
                      for (uint8_t a = 0u; a < vwt_argc; ++a) {
                        out->call_args[out->num_call_args++] = vargs[a];
                      }
                    }
                    const uint32_t cid = add_inst(*out, call);
                    if (cid == kNoVal) return HEX_ERR_OOM;
                    if (!vwt_void) {
                      if (!set_slot(reg_slot_gp(0u), cid)) return HEX_ERR_OOM;
                      any_x0_written = true;
                    }
                    if (!set_slot(kSlotMemToken, cid)) return HEX_ERR_OOM;
                    if (!emit_call_clobbers(b, cid, d.pc)) return HEX_ERR_OOM;
                    break;
                  }
                }
              }
              const uint32_t tgt = read_gp(b, d.rn, 64u, d.pc, false);
              if (tgt == kNoVal) return HEX_ERR_OOM;
              IrInst call = make_base_inst(OP_ICALL, 64u, b, d.pc);
              call.reg_class = REG_CLASS_GP;
              call.src0 = tgt;
              if (d.subop == BLR_SVC) {
                call.subop = BLR_SVC;
                call.imm = d.imm_u;
              }
              call.src1 = cur_val[reg_slot_gp(0u)];
              call.src2 = cur_val[reg_slot_gp(1u)];
              call.mem_token = cur_val[kSlotMemToken];
              const uint32_t cid = add_inst(*out, call);
              if (cid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_gp(0u), cid)) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, cid)) return HEX_ERR_OOM;
              any_x0_written = true;
              const uint32_t link = cur_val[reg_slot_gp(30u)];
              if (!emit_call_clobbers(b, cid, d.pc)) return HEX_ERR_OOM;
              // Unlike BLR, SVC does not write the link register (corpus 4921).
              if (d.subop == BLR_SVC && !set_slot(reg_slot_gp(30u), link)) return HEX_ERR_OOM;
              break;
            }

            case DEC_B_TAIL: {
              uint64_t tc_target = d.target_addr;
              const OutlinedTailKind ot_kind = resolve_outlined_tailcall(
                  words, base_addr, word_count, eff_opts, d.pc, d.target_addr, &tc_target);
              if (ot_kind == OutlinedTailKind::EPILOGUE_RET) {
                tail_is_outlined_ret = true;
                break;
              }
              if (ot_kind == OutlinedTailKind::NONE) {
                OutlinedRegShuffleMove smoves[8]{};
                uint32_t smove_cnt = 0u;
                uint64_t shuf_target = tc_target;
                if (resolve_outlined_reg_shuffle_tailcall(
                        words, base_addr, word_count, eff_opts, d.pc, d.target_addr,
                        smoves, &smove_cnt, &shuf_target)) {
                  for (uint32_t mi = 0u; mi < smove_cnt; ++mi) {
                    const auto& mv = smoves[mi];
                    if (mv.is_fp) {
                      const uint32_t res = read_vec(mv.rs, mv.width ? mv.width : 64u);
                      if (res == kNoVal) return HEX_ERR_OOM;
                      if (!set_slot(reg_slot_vec(mv.rd), res)) return HEX_ERR_OOM;
                    } else {
                      const uint32_t res = read_gp(b, mv.rs, mv.width, d.pc, false);
                      if (res == kNoVal) return HEX_ERR_OOM;
                      if (!set_slot(reg_slot_gp(mv.rd), res)) return HEX_ERR_OOM;
                      if (mv.rd == 0u) any_x0_written = true;
                    }
                  }
                  if (pending_snap) {
                    for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) {
                      const uint32_t s = reg_slot_gp(static_cast<uint8_t>(r));
                      pending_snap->gp[r] = (s < nslots) ? cur_val[s] : kNoVal;
                    }
                    for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
                      const uint32_t s = reg_slot_vec(static_cast<uint8_t>(v));
                      pending_snap->vec[v] = (s < nslots) ? cur_val[s] : kNoVal;
                    }
                  }
                  tc_target = shuf_target;
                }
              }
              IrInst tc = make_base_inst(OP_TAILCALL, 64u, b, d.pc);
              tc.reg_class = REG_CLASS_GP;
              tc.imm = tc_target;
              tc.src0 = cur_val[reg_slot_gp(0u)];
              tc.src1 = cur_val[reg_slot_gp(1u)];
              tc.mem_token = cur_val[kSlotMemToken];
              const uint32_t tid = add_inst(*out, tc);
              if (tid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, tid)) return HEX_ERR_OOM;
              last_term_inst = tid;
              break;
            }

            case DEC_BR: {
              const SsaSwitchHint* sh = find_switch_hint(eff_opts, i);
              const uint8_t sel_r = (sh && sh->selector_reg < 31u) ? sh->selector_reg : d.rn;
              const uint8_t sel_w = (sh && sh->selector_reg < 31u && sh->selector_width) ? sh->selector_width : 64u;
              uint32_t tgt = kNoVal;
              if (sh && sh->target_idxs && sh->target_count > 0u && sw_capture_count > 0u) {
                for (uint32_t c = 0u; c < sw_capture_count; ++c) {
                  if (sw_captures[c].br_idx == i && sw_captures[c].captured_val != kNoVal) {
                    tgt = sw_captures[c].captured_val;
                    break;
                  }
                }
              }
              if (tgt == kNoVal) {
                tgt = read_gp(b, sel_r, sel_w, d.pc, false);
                if (tgt == kNoVal) return HEX_ERR_OOM;
              }
              if (sh && sh->target_idxs && sh->target_count > 0u) {
                if (sh->target_count > UINT16_MAX) return HEX_ERR_RESOURCE_LIMIT;
                if (out->num_phi_args + sh->target_count > out->phi_arg_cap) return HEX_ERR_OOM;
                IrInst sw = make_base_inst(OP_SWITCH, sel_w, b, d.pc);
                sw.reg_class = REG_CLASS_GP;
                sw.src0 = tgt;
                sw.phi_off = out->num_phi_args;
                sw.phi_cnt = static_cast<uint16_t>(sh->target_count);
                for (uint32_t k = 0u; k < sh->target_count; ++k) {
                  const uint32_t tblk = (sh->target_idxs[k] < word_count) ? out->insn_to_blk[sh->target_idxs[k]] : kNoVal;
                  out->phi_args[out->num_phi_args++] = PhiArg{k, tblk};
                }
                const uint32_t swid = add_inst(*out, sw);
                if (swid == kNoVal) return HEX_ERR_OOM;
                last_term_inst = swid;
              } else {
                uint64_t vwt_off = 0ULL;
                uint8_t vwt_argc = 0u;
                bool vwt_void = false;
                uint8_t vwt_ret_bits = 64u;
                bool emitted_vwt_tail = false;
                if ((!opts.check_executable_return_abi) &&
                    try_match_swift_vwt_ssa(out, b, word_count, d.rn, cur_val,
                                            &vwt_off, &vwt_argc, &vwt_void, &vwt_ret_bits)) {
                  uint32_t vargs[4] = {kNoVal, kNoVal, kNoVal, kNoVal};
                  bool all_args_ok = true;
                  for (uint8_t a = 0u; a < vwt_argc && a < 4u; ++a) {
                    vargs[a] = cur_val[reg_slot_gp(a)];
                    if (vargs[a] == kNoVal) all_args_ok = false;
                  }
                  if (all_args_ok) {
                    IrInst call = make_base_inst(OP_ICALL, vwt_ret_bits, b, d.pc);
                    call.subop = BLR_SWIFT_VWT;
                    call.reg_class = REG_CLASS_GP;
                    call.imm = vwt_off;
                    call.src0 = vargs[0];
                    call.src1 = vargs[1];
                    call.src2 = (vwt_argc >= 3u) ? vargs[2] : kNoVal;
                    call.mem_token = cur_val[kSlotMemToken];
                    if (out->call_args && out->num_call_args + vwt_argc <= out->call_arg_cap) {
                      call.call_arg_off = out->num_call_args;
                      call.call_arg_cnt = vwt_argc;
                      for (uint8_t a = 0u; a < vwt_argc; ++a) {
                        out->call_args[out->num_call_args++] = vargs[a];
                      }
                    }
                    const uint32_t cid = add_inst(*out, call);
                    if (cid == kNoVal) return HEX_ERR_OOM;
                    if (!vwt_void) {
                      if (!set_slot(reg_slot_gp(0u), cid)) return HEX_ERR_OOM;
                      any_x0_written = true;
                    }
                    if (!set_slot(kSlotMemToken, cid)) return HEX_ERR_OOM;
                    if (!emit_call_clobbers(b, cid, d.pc)) return HEX_ERR_OOM;
                    last_term_inst = cid;
                    emitted_vwt_tail = true;
                  }
                }
                if (!emitted_vwt_tail) {
                  IrInst tc = make_base_inst(OP_TAILCALL, 64u, b, d.pc);
                  tc.reg_class = REG_CLASS_GP;
                  tc.subop = 1u;  // indirect tailcall
                  tc.src0 = tgt;
                  tc.src1 = cur_val[reg_slot_gp(0u)];
                  tc.mem_token = cur_val[kSlotMemToken];
                  const uint32_t tid = add_inst(*out, tc);
                  if (tid == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(kSlotMemToken, tid)) return HEX_ERR_OOM;
                  last_term_inst = tid;
                }
              }
              break;
            }

            case DEC_ATOMIC_LDXR: {
              const uint32_t addr = read_gp(b, d.rn, 64u, d.pc, true);
              if (addr == kNoVal) return HEX_ERR_OOM;
              const bool is_pair = d.subop == ATOMIC_LDXP || d.subop == ATOMIC_LDAXP;
              const bool discard = d.rd >= kNumGpRegs;
              IrInst at = make_base_inst(OP_ATOMIC_LOAD, d.width, b, d.pc);
              at.reg_class = discard ? REG_CLASS_MEM : REG_CLASS_GP;
              at.subop = d.subop;
              at.src0 = addr;
              at.mem_token = cur_val[kSlotMemToken];
              at.mem_bytes = d.aux;
              at.mem_flags = mem_flags_from_dec(d);
              // An acquire load still accesses memory when its destination
              // is ZR, but acquires only if at least one result is retained.
              if (discard && (!is_pair || d.rm >= kNumGpRegs)) {
                at.mem_flags &= static_cast<uint8_t>(~IR_MEM_ACQUIRE);
              }
              const uint32_t aid = add_inst(*out, at);
              if (aid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, aid)) return HEX_ERR_OOM;
              if (d.subop != ATOMIC_LDAR && !set_slot(kSlotExclusiveMonitor, aid)) return HEX_ERR_OOM;
              if (d.rd < kNumGpRegs) {
                if (!set_slot(reg_slot_gp(d.rd), aid)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              if (is_pair && d.rm < kNumGpRegs) {
                IrInst at2 = make_base_inst(OP_ATOMIC_LOAD, d.width, b, d.pc);
                at2.reg_class = REG_CLASS_GP;
                at2.subop = d.subop;
                at2.src0 = addr;
                at2.src1 = aid;  // second result of the same exclusive access
                at2.imm = d.aux;  // byte offset, not an element index
                at2.mem_token = aid;
                at2.mem_bytes = d.aux;
                at2.mem_flags = at.mem_flags;
                const uint32_t aid2 = add_inst(*out, at2);
                if (aid2 == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(d.rm), aid2)) return HEX_ERR_OOM;
                if (d.rm == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_ATOMIC_STXR: {
              const uint32_t addr = read_gp(b, d.rn, 64u, d.pc, true);
              const uint32_t val0 = read_gp(b, d.rd, d.width, d.pc, false);
              const bool is_pair = (d.subop == ATOMIC_STXP || d.subop == ATOMIC_STLXP);
              const uint32_t val1 = is_pair ? read_gp(b, d.rm, d.width, d.pc, false) : kNoVal;
              if (addr == kNoVal || val0 == kNoVal || (is_pair && val1 == kNoVal)) return HEX_ERR_OOM;
              // STXR/STLXR/STXP/STLXP write Ws, irrespective of the memory
              // element width in mem_bytes. WZR discards the status.
              const bool has_status = d.subop != ATOMIC_STLR && d.ra < kNumGpRegs;
              IrInst at = make_base_inst(OP_ATOMIC_STORE, has_status ? 32u : d.width, b, d.pc);
              at.reg_class = has_status ? REG_CLASS_GP : REG_CLASS_MEM;
              at.subop = d.subop;
              at.src0 = addr;
              at.src1 = val0;
              at.src2 = val1;
              at.mem_token = cur_val[kSlotMemToken];
              if (d.subop != ATOMIC_STLR) at.imm = cur_val[kSlotExclusiveMonitor];
              at.mem_bytes = d.aux;
              at.mem_flags = mem_flags_from_dec(d);
              const uint32_t aid = add_inst(*out, at);
              if (aid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, aid)) return HEX_ERR_OOM;
              // Record the STX* attempt as new provenance even when Ws is
              // discarded. This is not proof of a cleared monitor: a
              // mismatched transfer may leave its state unknown.
              if (d.subop != ATOMIC_STLR && !set_slot(kSlotExclusiveMonitor, aid)) return HEX_ERR_OOM;
              if (has_status) {
                if (!set_slot(reg_slot_gp(d.ra), aid)) return HEX_ERR_OOM;
                if (d.ra == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_CLREX: {
              IrInst clear = make_base_inst(OP_EXCLUSIVE_CLEAR, 64u, b, d.pc);
              clear.reg_class = REG_CLASS_MEM;
              clear.imm = d.imm_u;
              clear.mem_token = cur_val[kSlotMemToken];
              const uint32_t cid = add_inst(*out, clear);
              if (cid == kNoVal || !set_slot(kSlotMemToken, cid) ||
                  !set_slot(kSlotExclusiveMonitor, cid)) return HEX_ERR_OOM;
              break;
            }

            case DEC_ATOMIC_RMW:
            case DEC_ATOMIC_SWP: {
              const uint32_t addr = read_gp(b, d.rn, 64u, d.pc, true);
              const uint32_t operand = read_gp(b, d.ra, d.width, d.pc, false);
              if (addr == kNoVal || operand == kNoVal) return HEX_ERR_OOM;
              IrInst at = make_base_inst(OP_ATOMIC_RMW, d.width, b, d.pc);
              at.reg_class = REG_CLASS_GP;
              at.subop = d.subop;
              at.src0 = addr;
              at.src1 = operand;
              at.mem_token = cur_val[kSlotMemToken];
              at.mem_bytes = d.aux;
              at.mem_flags = mem_flags_from_dec(d);
              const uint32_t aid = add_inst(*out, at);
              if (aid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, aid)) return HEX_ERR_OOM;
              if (d.rd < kNumGpRegs) {
                if (!set_slot(reg_slot_gp(d.rd), aid)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_ATOMIC_CAS: {
              const uint32_t addr = read_gp(b, d.rn, 64u, d.pc, true);
              const uint32_t cmp_val = read_gp(b, d.ra, d.width, d.pc, false);
              const uint32_t new_val = read_gp(b, d.rd, d.width, d.pc, false);
              if (addr == kNoVal || cmp_val == kNoVal || new_val == kNoVal) return HEX_ERR_OOM;
              IrInst at = make_base_inst(OP_ATOMIC_CAS, d.width, b, d.pc);
              at.reg_class = REG_CLASS_GP;
              at.subop = d.subop;
              at.src0 = addr;
              at.src1 = cmp_val;
              at.src2 = new_val;
              at.mem_token = cur_val[kSlotMemToken];
              at.mem_bytes = d.aux;
              at.mem_flags = mem_flags_from_dec(d);
              const uint32_t aid = add_inst(*out, at);
              if (aid == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, aid)) return HEX_ERR_OOM;
              if (d.ra < kNumGpRegs) {
                if (!set_slot(reg_slot_gp(d.ra), aid)) return HEX_ERR_OOM;
                if (d.ra == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_FP_BINOP: {
              if (d.subop == FP_FABD) {
                IrInst diff = make_base_inst(OP_FP_SUB, d.width, b, d.pc);
                diff.reg_class = REG_CLASS_VEC;
                diff.vec_subview = d.vec_subview;
                diff.src0 = read_vec(d.rn, d.width);
                diff.src1 = read_vec(d.rm, d.width);
                const uint32_t diff_id = add_inst(*out, diff);
                if (diff_id == kNoVal) return HEX_ERR_OOM;
                IrInst abs_ins = make_base_inst(OP_FP_ABS, d.width, b, d.pc);
                abs_ins.reg_class = REG_CLASS_VEC;
                abs_ins.vec_subview = d.vec_subview;
                abs_ins.src0 = diff_id;
                const uint32_t res = add_inst(*out, abs_ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
                break;
              }
              if (d.subop == FP_NMUL) {
                IrInst mul = make_base_inst(OP_FP_MUL, d.width, b, d.pc);
                mul.reg_class = REG_CLASS_VEC;
                mul.vec_subview = d.vec_subview;
                mul.src0 = read_vec(d.rn, d.width);
                mul.src1 = read_vec(d.rm, d.width);
                const uint32_t prod = add_inst(*out, mul);
                if (prod == kNoVal) return HEX_ERR_OOM;
                IrInst neg = make_base_inst(OP_FP_NEG, d.width, b, d.pc);
                neg.reg_class = REG_CLASS_VEC;
                neg.vec_subview = d.vec_subview;
                neg.src0 = prod;
                const uint32_t res = add_inst(*out, neg);
                if (res == kNoVal || !set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
                break;
              }
              const IrOp fop = (d.subop == FP_MUL)   ? OP_FP_MUL
                             : (d.subop == FP_DIV)   ? OP_FP_DIV
                             : (d.subop == FP_ADD)   ? OP_FP_ADD
                             : (d.subop == FP_MAX)   ? OP_FP_MAX
                             : (d.subop == FP_MIN)   ? OP_FP_MIN
                             : (d.subop == FP_MAXNM) ? OP_FP_MAXNM
                             : (d.subop == FP_MINNM) ? OP_FP_MINNM : OP_FP_SUB;
              IrInst ins = make_base_inst(fop, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.src0 = read_vec(d.rn, d.width);
              ins.src1 = read_vec(d.rm, d.width);
              if (ins.src0 == kNoVal || ins.src1 == kNoVal) return HEX_ERR_OOM;
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_FP_MADD: {
              const IrOp fop = (d.subop == FP_MADD || d.subop == FP_NMADD) ? OP_FP_MADD : OP_FP_MSUB;
              IrInst ins = make_base_inst(fop, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.subop = d.subop;
              ins.src0 = read_vec(d.rn, 64u);
              ins.src1 = read_vec(d.rm, 64u);
              ins.src2 = read_vec(d.ra, 64u);
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_FP_UNOP: {
              const bool is_rint = (d.subop >= FP_RINTN && d.subop <= FP_RINTI);
              const IrOp fop = is_rint ? OP_FP_RINT
                             : (d.subop == FP_ABS) ? OP_FP_ABS
                             : (d.subop == FP_NEG) ? OP_FP_NEG : OP_FP_SQRT;
              IrInst ins = make_base_inst(fop, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              if (is_rint) ins.subop = d.subop;
              ins.src0 = read_vec(d.rn, d.width);
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_FP_CVT: {
              IrInst ins = make_base_inst(OP_FP_CVT, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.subop = d.aux2;  // src_subview
              ins.imm = d.aux;     // src_bits
              ins.src0 = read_vec(d.rn, 64u);
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_FP_CVT_INT: {
              if (d.subop >= FP_SCVTF_VEC) {
                const bool to_fp_vec = (d.subop == FP_SCVTF_VEC || d.subop == FP_UCVTF_VEC);
                if (to_fp_vec) {
                  IrInst to_gp = make_base_inst(OP_FP_MOV, d.width, b, d.pc);
                  to_gp.subop = FP_MOV_TO_GP;
                  to_gp.reg_class = REG_CLASS_GP;
                  to_gp.vec_subview = d.vec_subview;
                  to_gp.imm = d.aux;
                  to_gp.src0 = read_vec(d.rn, d.aux);
                  const uint32_t gp_bits = add_inst(*out, to_gp);
                  if (gp_bits == kNoVal) return HEX_ERR_OOM;

                  const IrOp cvt_op = (d.subop == FP_SCVTF_VEC) ? OP_FP_SCVTF : OP_FP_UCVTF;
                  IrInst cvt = make_base_inst(cvt_op, d.width, b, d.pc);
                  cvt.reg_class = REG_CLASS_VEC;
                  cvt.vec_subview = d.vec_subview;
                  cvt.imm = d.aux;
                  cvt.src0 = gp_bits;
                  const uint32_t res = add_inst(*out, cvt);
                  if (res == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
                } else {
                  const IrOp cvt_op = (d.subop == FP_FCVTZS_VEC) ? OP_FP_FCVTZS : OP_FP_FCVTZU;
                  IrInst cvt = make_base_inst(cvt_op, d.width, b, d.pc);
                  cvt.reg_class = REG_CLASS_GP;
                  cvt.vec_subview = d.vec_subview;
                  cvt.imm = d.aux;
                  cvt.subop = 0u;  // toward-zero truncation
                  cvt.src0 = read_vec(d.rn, d.aux);
                  const uint32_t gp_bits = add_inst(*out, cvt);
                  if (gp_bits == kNoVal) return HEX_ERR_OOM;

                  IrInst from_gp = make_base_inst(OP_FP_MOV, d.width, b, d.pc);
                  from_gp.subop = FP_MOV_FROM_GP;
                  from_gp.reg_class = REG_CLASS_VEC;
                  from_gp.vec_subview = d.vec_subview;
                  from_gp.imm = d.width;
                  from_gp.src0 = gp_bits;
                  const uint32_t res = add_inst(*out, from_gp);
                  if (res == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
                }
                break;
              }
              const bool to_fp = (d.subop == FP_SCVTF || d.subop == FP_UCVTF);
              const IrOp fop = (d.subop == FP_SCVTF) ? OP_FP_SCVTF
                             : (d.subop == FP_UCVTF) ? OP_FP_UCVTF
                             : (d.subop == FP_FCVTZS) ? OP_FP_FCVTZS : OP_FP_FCVTZU;
              IrInst ins = make_base_inst(fop, d.width, b, d.pc);
              ins.vec_subview = d.vec_subview;
              ins.imm = d.aux;
              // Zero is truncation (also the default for synthetic FCVTZ IR).
              // 1/2/3 select nearest-even/+Inf/-Inf; 4 is ties-away.
              if (!to_fp) {
                const uint8_t rmode = d.aux2 >> 3u;
                ins.subop = (d.aux2 & 4u) != 0u ? 4u : (rmode == 3u ? 0u : rmode + 1u);
              }
              if (to_fp) {
                ins.reg_class = REG_CLASS_VEC;
                ins.subop = static_cast<uint8_t>(d.imm_u);  // zero for unscaled conversions
                ins.src0 = read_gp(b, d.rn, d.aux, d.pc, false);
                if (ins.src0 == kNoVal) return HEX_ERR_OOM;
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              } else {
                ins.reg_class = REG_CLASS_GP;
                ins.src0 = read_vec(d.rn, d.aux);
                if (ins.src0 == kNoVal) return HEX_ERR_OOM;
                if (d.imm_u != 0u) {
                  // Value semantics under the existing default FP environment
                  // contract. Power-of-two scaling is exact until overflow,
                  // which saturates to the same integer endpoint.
                  if (d.imm_u > d.width || (d.aux != 32u && d.aux != 64u))
                    return HEX_ERR_UNSUPPORTED;
                  const IrInst& source = out->insts[ins.src0];
                  // Mixed-width scalar reads need an explicit bit bridge.
                  if ((source.width == 32u || source.width == 64u) &&
                      source.width != d.aux) return HEX_ERR_UNSUPPORTED;
                  IrInst factor = make_base_inst(OP_FP_MOV, d.aux, b, d.pc);
                  factor.reg_class = REG_CLASS_VEC;
                  factor.vec_subview = d.vec_subview;
                  factor.subop = FP_MOV_IMM;
                  factor.imm = d.aux == 32u ? (127ULL + d.imm_u) << 23u
                                             : (1023ULL + d.imm_u) << 52u;
                  const uint32_t factor_id = add_inst(*out, factor);
                  if (factor_id == kNoVal) return HEX_ERR_OOM;
                  IrInst scaled = make_base_inst(OP_FP_MUL, d.aux, b, d.pc);
                  scaled.reg_class = REG_CLASS_VEC;
                  scaled.vec_subview = d.vec_subview;
                  scaled.src0 = ins.src0;
                  scaled.src1 = factor_id;
                  ins.src0 = add_inst(*out, scaled);
                  if (ins.src0 == kNoVal) return HEX_ERR_OOM;
                }
                if (d.rd < kNumGpRegs) {
                  const uint32_t res = add_inst(*out, ins);
                  if (res == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                  if (d.rd == 0u) any_x0_written = true;
                }
              }
              break;
            }

            case DEC_SIMD_INS_GP:
            case DEC_SIMD_INS_ELEM: {
              // Preserve the whole architectural destination as a lane insert.
              // A later proven scalar extraction can still read through it.
              const bool gp = d.kind == DEC_SIMD_INS_GP;
              const uint32_t esize = d.aux;
              if (esize == 0u || (d.aux2 % esize) != 0u || (!gp && (d.imm_u % esize) != 0u))
                return HEX_ERR_UNSUPPORTED;
              IrInst lane = make_base_inst(OP_NEON_INTRINSIC, 128u, b, d.pc);
              lane.reg_class = REG_CLASS_VEC;
              lane.vec_subview = VEC_SUB_Q;
              lane.subop = gp ? IR_NEON_LANE_INS_GEN : IR_NEON_LANE_INS_ELEM;
              lane.src0 = read_vec(d.rd, 128u);
              lane.src1 = gp ? read_gp(b, d.rn, 64u, d.pc, false) : read_vec(d.rn, 128u);
              lane.imm = (static_cast<uint64_t>(esize) << 16u) |
                         (gp ? 0u : static_cast<uint64_t>(d.imm_u / esize) << 8u) |
                         static_cast<uint64_t>(d.aux2 / esize);
              if (lane.src0 == kNoVal || lane.src1 == kNoVal) return HEX_ERR_OOM;
              const uint32_t result = add_inst(*out, lane);
              if (result == kNoVal || !set_slot(reg_slot_vec(d.rd), result)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_UMOV: {
              struct LaneProof { uint32_t raw = kNoVal; uint8_t width = 0u; uint8_t shift = 0u; bool zero = false; };
              const auto prove = [&](auto&& self, uint32_t id, uint32_t shift, uint32_t elem,
                                     uint32_t depth, LaneProof* proof) -> bool {
                if (depth >= 32u || id >= out->num_insts || shift + elem > 128u) return false;
                const IrInst& def = out->insts[id];
                if (def.dead || def.reg_class != REG_CLASS_VEC) return false;
                auto raw_proof = [&](uint32_t raw, uint32_t width, uint32_t offset) -> bool {
                  if (raw >= out->num_insts || (width != 32u && width != 64u) || offset + elem > width)
                    return false;
                  const IrInst& value = out->insts[raw];
                  if (value.dead || value.reg_class != REG_CLASS_GP ||
                      (value.op != OP_PARAM && value.op != OP_CONST)) return false;
                  proof->raw = raw;
                  proof->width = static_cast<uint8_t>(width);
                  proof->shift = static_cast<uint8_t>(offset);
                  return true;
                };
                if (def.op == OP_FP_MOV && def.subop == FP_MOV_FROM_GP &&
                    (def.width == 32u || def.width == 64u) && def.imm == def.width &&
                    def.vec_subview == (def.width == 32u ? VEC_SUB_S : VEC_SUB_D)) {
                  if (shift >= def.width) { proof->zero = true; return true; }
                  return raw_proof(def.src0, def.width, shift);
                }
                if (def.op == OP_NEON_INTRINSIC &&
                    (def.subop == IR_NEON_LANE_INS_GEN || def.subop == IR_NEON_LANE_INS_ELEM)) {
                  const uint32_t size = static_cast<uint32_t>((def.imm >> 16u) & 0xffu);
                  const uint32_t dst = static_cast<uint32_t>(def.imm & 0xffu) * size;
                  const uint32_t source = static_cast<uint32_t>((def.imm >> 8u) & 0xffu) * size;
                  if (shift + elem <= dst || shift >= dst + size)
                    return self(self, def.src0, shift, elem, depth + 1u, proof);
                  if (shift < dst || shift + elem > dst + size) return false;
                  if (def.subop == IR_NEON_LANE_INS_GEN) return raw_proof(def.src1, 64u, shift - dst);
                  return self(self, def.src1, source + shift - dst, elem, depth + 1u, proof);
                }
                return false;
              };
              const uint32_t vector = read_vec(d.rn, d.aux2 + d.aux <= 64u ? 64u : 128u);
              LaneProof proof;
              if (d.rd >= kNumGpRegs) break;
              if (!prove(prove, vector, d.aux2, d.aux, 0u, &proof)) {
                // No scalar origin: read the lane from the vector value itself.
                if (d.aux == 0u || (d.aux2 % d.aux) != 0u || vector >= out->num_insts) return HEX_ERR_UNSUPPORTED;
                IrInst lane = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                lane.reg_class = REG_CLASS_GP;
                lane.subop = IR_NEON_LANE_UMOV;
                lane.src0 = vector;
                lane.imm = (static_cast<uint64_t>(d.aux) << 8u) | static_cast<uint64_t>(d.aux2 / d.aux);
                const uint32_t res = add_inst(*out, lane);
                if (res == kNoVal || !set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
                break;
              }
              uint32_t result = kNoVal;
              if (proof.zero) {
                result = make_const(b, d.width, 0ULL, d.pc);
              } else {
                IrInst lane = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                lane.reg_class = REG_CLASS_GP;
                lane.subop = IR_NEON_UMOV_PROVEN_GP;
                lane.src0 = proof.raw;
                lane.imm = (static_cast<uint64_t>(proof.width) << 16u) |
                           (static_cast<uint64_t>(d.aux) << 8u) | proof.shift;
                result = add_inst(*out, lane);
              }
              if (result == kNoVal || !set_slot(reg_slot_gp(d.rd), result)) return HEX_ERR_OOM;
              if (d.rd == 0u) any_x0_written = true;
              break;
            }

            case DEC_SIMD_SMOV: {
              const uint32_t end = static_cast<uint32_t>(d.aux2) + d.aux;
              // Only D8–D15's low half can be proved live across an AAPCS64 call.
              const uint32_t vector = read_vec(d.rn, end <= 64u ? 64u : 128u);
              if (vector >= out->num_insts) return HEX_ERR_UNSUPPORTED;
              const IrInst& def = out->insts[vector];
              const uint8_t raw_width = def.width;
              const bool gp_backed =
                  (!def.dead && def.reg_class == REG_CLASS_VEC && def.op == OP_FP_MOV &&
                   def.subop == FP_MOV_FROM_GP && (raw_width == 32u || raw_width == 64u) &&
                   def.imm == raw_width &&
                   def.vec_subview == (raw_width == 32u ? VEC_SUB_S : VEC_SUB_D) &&
                   def.src0 < out->num_insts &&
                   !out->insts[def.src0].dead && out->insts[def.src0].reg_class == REG_CLASS_GP &&
                   (out->insts[def.src0].op == OP_PARAM || out->insts[def.src0].op == OP_CONST) &&
                   !(d.aux2 < raw_width && end > raw_width));
              if (!gp_backed) {
                // The backend already lowers signed lane extraction from a
                // vector value. Admit only proven Q loads/live-in Q values,
                // not arbitrary scalar, PHI or call-clobbered definitions.
                const bool q_load = def.op == OP_MEM_LOAD && def.mem_bytes == 16u &&
                    (def.mem_flags & IR_MEM_FP_SIMD) != 0u;
                const bool q_param = def.op == OP_PARAM && def.reg_class == REG_CLASS_VEC &&
                    def.width == 128u;
                if (def.dead || d.aux == 0u || (d.aux2 % d.aux) != 0u || end > 128u ||
                    (def.op != OP_NEON_INTRINSIC && !q_load && !q_param)) {
                  return HEX_ERR_UNSUPPORTED;
                }
                if (d.rd >= kNumGpRegs) break;
                IrInst lane = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                lane.reg_class = REG_CLASS_GP;
                lane.is_signed_hint = 1u;
                lane.subop = IR_NEON_SMOV;
                lane.src0 = vector;
                lane.imm = (static_cast<uint64_t>(d.aux) << 8u) |
                           static_cast<uint64_t>(d.aux2 / d.aux);
                const uint32_t result = add_inst(*out, lane);
                if (result == kNoVal || !set_slot(reg_slot_gp(d.rd), result)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
                break;
              }
              const uint32_t raw = def.src0;
              if (d.rd >= kNumGpRegs) break;
              uint32_t result = kNoVal;
              if (d.aux2 >= raw_width) {
                result = make_const(b, d.width, 0ULL, d.pc);
              } else {
                IrInst lane = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                lane.reg_class = REG_CLASS_GP;
                lane.is_signed_hint = d.width == 64u ? 1u : 0u;
                lane.subop = IR_NEON_SMOV_PROVEN_GP;
                lane.src0 = raw;
                lane.imm = (static_cast<uint64_t>(raw_width) << 16u) |
                           (static_cast<uint64_t>(d.aux) << 8u) | d.aux2;
                result = add_inst(*out, lane);
              }
              if (result == kNoVal || !set_slot(reg_slot_gp(d.rd), result)) return HEX_ERR_OOM;
              if (d.rd == 0u) any_x0_written = true;
              break;
            }

            case DEC_FP_MOV: {
              IrInst ins = make_base_inst(OP_FP_MOV, d.width, b, d.pc);
              ins.subop = d.subop;
              ins.vec_subview = d.vec_subview;
              if (d.subop == FP_MOV_TO_GP || d.subop == FP_MOV_FROM_GP) ins.imm = d.aux;
              if (d.subop == FP_MOV_IMM) {
                ins.reg_class = REG_CLASS_VEC;
                ins.imm = d.imm_u;  // exact IEEE-754 bit pattern (no host float!)
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              } else if (d.subop == FP_MOV_REG) {
                ins.reg_class = REG_CLASS_VEC;
                ins.src0 = read_vec(d.rn, 64u);
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              } else if (d.subop == FP_MOV_FROM_GP) {
                ins.reg_class = REG_CLASS_VEC;
                ins.src0 = read_gp(b, d.rn, d.aux, d.pc, false);
                if (ins.src0 == kNoVal) return HEX_ERR_OOM;
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              } else {
                // FP_MOV_TO_GP
                ins.reg_class = REG_CLASS_GP;
                ins.src0 = read_vec(d.rn, d.aux);
                if (d.rd < kNumGpRegs) {
                  const uint32_t res = add_inst(*out, ins);
                  if (res == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                  if (d.rd == 0u) any_x0_written = true;
                }
              }
              break;
            }

            case DEC_FP_CMP: {
              IrInst ins = make_base_inst(OP_FP_CMP, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_FLAGS;
              ins.vec_subview = d.vec_subview;
              ins.subop = d.subop;
              ins.src0 = read_vec(d.rn, d.width);
              if ((d.subop & 1u) != 0u) {
                // FCMP/FCMPE #0.0 has an actual positive floating zero
                // operand, not a missing SSA value or integer zero.
                IrInst zero = make_base_inst(OP_FP_MOV, d.width, b, d.pc);
                zero.reg_class = REG_CLASS_VEC;
                zero.vec_subview = d.vec_subview;
                zero.subop = FP_MOV_IMM;
                ins.src1 = add_inst(*out, zero);
              } else {
                ins.src1 = read_vec(d.rm, d.width);
              }
              if (ins.src0 == kNoVal || ins.src1 == kNoVal) return HEX_ERR_OOM;
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotFlags, res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_FP_CCMP: {
              if (d.aux2 != 0u) return HEX_ERR_UNSUPPORTED;  // signaling FCCMPE
              const uint32_t incoming = cur_val[kSlotFlags];
              const uint32_t imm_nzcv = make_const(b, 32u, d.aux, d.pc);
              if (incoming == kNoVal || imm_nzcv == kNoVal) return HEX_ERR_OOM;
              IrInst cmp = make_base_inst(OP_FP_CMP, d.width, b, d.pc);
              cmp.reg_class = REG_CLASS_FLAGS;
              cmp.vec_subview = d.vec_subview;
              cmp.subop = d.aux2 ? 2u : 0u;
              cmp.src0 = read_vec(d.rn, d.width);
              cmp.src1 = read_vec(d.rm, d.width);
              const uint32_t cmp_id = add_inst(*out, cmp);
              if (cmp_id == kNoVal) return HEX_ERR_OOM;
              IrInst cc = make_base_inst(OP_FLAG_CCMP, 32u, b, d.pc);
              cc.reg_class = REG_CLASS_FLAGS;
              cc.subop = d.subop;
              cc.src0 = incoming;
              cc.src1 = cmp_id;
              cc.src2 = imm_nzcv;
              const uint32_t res = add_inst(*out, cc);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotFlags, res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_FP_CSEL: {
              IrInst ins = make_base_inst(OP_FP_SELECT, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.subop = d.subop;  // cond
              ins.src0 = cur_val[kSlotFlags];
              ins.src1 = read_vec(d.rn, 64u);
              ins.src2 = read_vec(d.rm, 64u);
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_BINOP: {
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.vec_arrangement = d.vec_arrangement;
              switch (d.subop) {
                case SIMD_CMGT:   ins.subop = IR_NEON_CMGT; break;
                case SIMD_CMGE:   ins.subop = IR_NEON_CMGE; break;
                case SIMD_UZP1:   ins.subop = IR_NEON_UZP1; break;
                case SIMD_UZP2:   ins.subop = IR_NEON_UZP2; break;
                case SIMD_ZIP1:   ins.subop = IR_NEON_ZIP1; break;
                case SIMD_ZIP2:   ins.subop = IR_NEON_ZIP2; break;
                case SIMD_TRN1:   ins.subop = IR_NEON_TRN1; break;
                case SIMD_TRN2:   ins.subop = IR_NEON_TRN2; break;
                case SIMD_EXT:    ins.subop = IR_NEON_EXT; ins.imm = d.aux; break;
                case SIMD_FSUB:   ins.subop = IR_NEON_FSUB; break;
                case SIMD_FDIV:   ins.subop = IR_NEON_FDIV; break;
                case SIMD_FMAX:   ins.subop = IR_NEON_FMAX; break;
                case SIMD_FMIN:   ins.subop = IR_NEON_FMIN; break;
                case SIMD_FMAXNM: ins.subop = IR_NEON_FMAXNM; break;
                case SIMD_FMINNM: ins.subop = IR_NEON_FMINNM; break;
                case SIMD_FCMEQ:  ins.subop = IR_NEON_FCMEQ; break;
                case SIMD_FCMGT:  ins.subop = IR_NEON_FCMGT; break;
                case SIMD_FCMGE:  ins.subop = IR_NEON_FCMGE; break;
                case SIMD_FACGT:  ins.subop = IR_NEON_FACGT; break;
                case SIMD_FACGE:  ins.subop = IR_NEON_FACGE; break;
                case SIMD_FMLA:   ins.subop = IR_NEON_FMLA; break;
                case SIMD_FMLS:   ins.subop = IR_NEON_FMLS; break;
                default:          ins.subop = d.subop; break;
              }
              if (d.subop == SIMD_BSL || d.subop == SIMD_BIT || d.subop == SIMD_BIF) {
                ins.src0 = read_vec(d.ra, d.width);
                ins.src1 = read_vec(d.rn, d.width);
                ins.src2 = read_vec(d.rm, d.width);
              } else {
                ins.src0 = read_vec(d.rn, d.width);
                ins.src1 = read_vec(d.rm, d.width);
                if (d.subop == SIMD_FMLA || d.subop == SIMD_FMLS) {
                  ins.src2 = read_vec(d.rd, d.width);
                }              }
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_FP_UNOP: {
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.vec_arrangement = d.vec_arrangement;
              ins.subop = IR_NEON_FP_UNOP;
              ins.imm = static_cast<uint64_t>(d.subop) |
                        (static_cast<uint64_t>(d.vec_arrangement) << 8u);
              const uint8_t src_w = (d.subop == SIMD_FP_FCVTN || d.subop == SIMD_FP_FCVTN2 ||
                                     d.subop == SIMD_FP_FCVTL2) ? 128u : d.width;
              ins.src0 = read_vec(d.rn, src_w);
              if (d.subop == SIMD_FP_FCVTN2) {
                ins.src1 = read_vec(d.rd, 128u);
              }
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_FP_ELEM: {
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.vec_arrangement = d.vec_arrangement;
              ins.subop = IR_NEON_FP_ELEM;
              ins.imm = static_cast<uint64_t>(d.subop) |
                        (static_cast<uint64_t>(d.aux) << 8u) |
                        (static_cast<uint64_t>(d.vec_arrangement) << 16u);
              ins.src0 = read_vec(d.rn, d.width);
              ins.src1 = read_vec(d.rm, 128u);
              if (d.subop == SIMD_ELEM_FMLA || d.subop == SIMD_ELEM_FMLS) {
                ins.src2 = read_vec(d.rd, d.width);
              }
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_STRUCT_LDST: {
              const uint32_t base_addr_id = read_gp(b, d.rn, 64u, d.pc, true);
              if (base_addr_id == kNoVal) return HEX_ERR_OOM;
              const bool is_load = (d.aux & 0x80u) != 0u;
              const bool is_ld1_st1 = (d.aux & 0x40u) != 0u;
              const uint32_t k = (d.aux >> 2u) & 7u;
              const uint32_t esize_log2 = d.aux & 3u;
              const uint8_t esize = static_cast<uint8_t>(1u << esize_log2);
              const uint8_t reg_bytes = static_cast<uint8_t>(d.width / 8u);

              if (d.subop == SIMD_STRUCT_MULTI && is_ld1_st1) {
                for (uint32_t r = 0u; r < k; ++r) {
                  uint32_t addr_r = base_addr_id;
                  if (r > 0u) {
                    const uint32_t off_k = make_const(b, 64u, static_cast<uint64_t>(r) * reg_bytes, d.pc);
                    if (off_k == kNoVal) return HEX_ERR_OOM;
                    { IrInst add = make_base_inst(OP_ADD, 64u, b, d.pc); add.reg_class = REG_CLASS_GP; add.src0 = base_addr_id; add.src1 = off_k; addr_r = add_inst(*out, add); }
                    if (addr_r == kNoVal) return HEX_ERR_OOM;
                  }
                  const uint8_t vreg = static_cast<uint8_t>((d.rd + r) & 31u);
                  if (is_load) {
                    IrInst ld = make_base_inst(OP_MEM_LOAD, d.width, b, d.pc);
                    ld.reg_class = REG_CLASS_VEC;
                    ld.vec_subview = d.vec_subview;
                    ld.src0 = addr_r;
                    ld.mem_token = cur_val[kSlotMemToken];
                    ld.mem_bytes = reg_bytes;
                    ld.mem_flags = IR_MEM_FP_SIMD;
                    const uint32_t lid = add_inst(*out, ld);
                    if (lid == kNoVal) return HEX_ERR_OOM;
                    if (!set_slot(reg_slot_vec(vreg), lid)) return HEX_ERR_OOM;
                  } else {
                    const uint32_t val = read_vec(vreg, d.width);
                    if (val == kNoVal) return HEX_ERR_OOM;
                    IrInst st = make_base_inst(OP_MEM_STORE, d.width, b, d.pc);
                    st.reg_class = REG_CLASS_VEC;
                    st.vec_subview = d.vec_subview;
                    st.src0 = addr_r;
                    st.src1 = val;
                    st.mem_token = cur_val[kSlotMemToken];
                    st.mem_bytes = reg_bytes;
                    st.mem_flags = IR_MEM_FP_SIMD;
                    const uint32_t sid = add_inst(*out, st);
                    if (sid == kNoVal) return HEX_ERR_OOM;
                    if (!set_slot(kSlotMemToken, sid)) return HEX_ERR_OOM;
                  }
                }
              } else if (d.subop == SIMD_STRUCT_MULTI) {
                for (uint32_t r = 0u; r < k; ++r) {
                  const uint8_t vreg = static_cast<uint8_t>((d.rd + r) & 31u);
                  if (is_load) {
                    IrInst ld = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                    ld.reg_class = REG_CLASS_VEC;
                    ld.vec_subview = d.vec_subview;
                    ld.subop = IR_NEON_LD_STRUCT_LANE;
                    ld.src0 = base_addr_id;
                    ld.imm = (static_cast<uint64_t>(k) << 16u) |
                             (static_cast<uint64_t>(r) << 8u) |
                             (static_cast<uint64_t>(esize_log2) << 4u) |
                             (d.width == 128u ? 1ULL : 0ULL);
                    ld.mem_token = cur_val[kSlotMemToken];
                    ld.mem_bytes = reg_bytes;
                    const uint32_t lid = add_inst(*out, ld);
                    if (lid == kNoVal) return HEX_ERR_OOM;
                    if (!set_slot(reg_slot_vec(vreg), lid)) return HEX_ERR_OOM;
                  } else {
                    const uint32_t val = read_vec(vreg, d.width);
                    if (val == kNoVal) return HEX_ERR_OOM;
                    IrInst st = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                    st.reg_class = REG_CLASS_MEM;
                    st.subop = IR_NEON_ST_STRUCT_REG;
                    st.src0 = base_addr_id;
                    st.src1 = val;
                    st.imm = (static_cast<uint64_t>(k) << 16u) |
                             (static_cast<uint64_t>(r) << 8u) |
                             (static_cast<uint64_t>(esize_log2) << 4u) |
                             (d.width == 128u ? 1ULL : 0ULL);
                    st.mem_token = cur_val[kSlotMemToken];
                    st.mem_bytes = reg_bytes;
                    const uint32_t sid = add_inst(*out, st);
                    if (sid == kNoVal) return HEX_ERR_OOM;
                    if (!set_slot(kSlotMemToken, sid)) return HEX_ERR_OOM;
                  }
                }
              } else if (d.subop == SIMD_STRUCT_LD1R) {
                IrInst ld = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                ld.reg_class = REG_CLASS_VEC;
                ld.vec_subview = d.vec_subview;
                ld.subop = IR_NEON_LD1R;
                ld.src0 = base_addr_id;
                ld.imm = static_cast<uint64_t>(esize_log2) | (d.width == 128u ? 0x10ULL : 0ULL);
                ld.mem_token = cur_val[kSlotMemToken];
                ld.mem_bytes = esize;
                const uint32_t lid = add_inst(*out, ld);
                if (lid == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), lid)) return HEX_ERR_OOM;
              } else if (d.subop == SIMD_STRUCT_SINGLE) {
                const uint32_t vec_val = read_vec(d.rd, 128u);
                if (vec_val == kNoVal) return HEX_ERR_OOM;
                if (is_load) {
                  IrInst ld = make_base_inst(OP_NEON_INTRINSIC, 128u, b, d.pc);
                  ld.reg_class = REG_CLASS_VEC;
                  ld.vec_subview = VEC_SUB_Q;
                  ld.subop = IR_NEON_LD_LANE;
                  ld.src0 = base_addr_id;
                  ld.src1 = vec_val;
                  ld.imm = static_cast<uint64_t>(d.aux2) | (static_cast<uint64_t>(esize_log2) << 8u);
                  ld.mem_token = cur_val[kSlotMemToken];
                  ld.mem_bytes = esize;
                  const uint32_t lid = add_inst(*out, ld);
                  if (lid == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(reg_slot_vec(d.rd), lid)) return HEX_ERR_OOM;
                } else {
                  IrInst st = make_base_inst(OP_NEON_INTRINSIC, 128u, b, d.pc);
                  st.reg_class = REG_CLASS_MEM;
                  st.subop = IR_NEON_ST_LANE;
                  st.src0 = base_addr_id;
                  st.src1 = vec_val;
                  st.imm = static_cast<uint64_t>(d.aux2) | (static_cast<uint64_t>(esize_log2) << 8u);
                  st.mem_token = cur_val[kSlotMemToken];
                  st.mem_bytes = esize;
                  const uint32_t sid = add_inst(*out, st);
                  if (sid == kNoVal) return HEX_ERR_OOM;
                  if (!set_slot(kSlotMemToken, sid)) return HEX_ERR_OOM;
                }
              }

              if (d.addr_mode == ADDR_POST_INDEX) {
                const uint32_t off_id = (d.rm == 31u)
                    ? make_const(b, 64u, d.imm_u, d.pc)
                    : read_gp(b, d.rm, 64u, d.pc, false);
                if (off_id == kNoVal) return HEX_ERR_OOM;
                IrInst add = make_base_inst(OP_ADD, 64u, b, d.pc); add.reg_class = REG_CLASS_GP; add.src0 = base_addr_id; add.src1 = off_id; const uint32_t wb = add_inst(*out, add);
                if (wb == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(d.rn == 31u ? kSlotSP : reg_slot_gp(d.rn), wb)) return HEX_ERR_OOM;
              }
              break;
            }

            case DEC_SIMD_DUP: {
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.vec_arrangement = d.vec_arrangement;
              ins.subop = (d.subop == SIMD_DUP_GEN) ? IR_NEON_DUP_GEN : IR_NEON_DUP_ELEM;
              ins.imm = d.aux;  // lane
              ins.src0 = (d.subop == SIMD_DUP_GEN) ? read_gp(b, d.rn, 64u, d.pc, false) : read_vec(d.rn);
              if (ins.src0 == kNoVal) return HEX_ERR_OOM;
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_TAIL: {
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.imm = static_cast<uint64_t>(d.subop) |
                        (static_cast<uint64_t>(d.aux) << 8u) |
                        (static_cast<uint64_t>(d.aux2) << 16u);
              const uint32_t Q = (d.aux >> 2u) & 1u;
              if (d.subop == TAIL_ADDP_SCALAR) {
                ins.subop = IR_NEON_TAIL_UNOP;
                ins.src0 = read_vec(d.rn, 128u);
              } else if (d.subop == TAIL_SQDMULH_ELEM) {
                const uint32_t sz_log2 = d.aux & 3u;
                const uint32_t esize = 8u << sz_log2;
                const uint32_t end_bit = (static_cast<uint32_t>(d.aux2) + 1u) * esize;
                IrInst dup = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                dup.reg_class = REG_CLASS_VEC;
                dup.vec_subview = d.vec_subview;
                // HEX-AUD-013: SQDMULH by element broadcasts vm.Ts[idx] across ALL lanes
                // (IR_NEON_DUP_ELEM), not lane 0 only (IR_NEON_DUP_SCALAR).
                // Failing inputs: aud013_sqdmulh_4h lane 1 expected 0x2000 (got 0);
                // aud013_sqdmulh_4s lane 2 expected 0x20000000 (got 0).
                // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud013_*).
                dup.vec_arrangement = (sz_log2 == 1u) ? (Q ? ARR_8H : ARR_4H)
                                    : (sz_log2 == 2u) ? (Q ? ARR_4S : ARR_2S)
                                                      : d.vec_arrangement;
                dup.subop = IR_NEON_DUP_ELEM;
                dup.src0 = read_vec(d.rm, end_bit <= 64u ? 64u : 128u);
                dup.imm = static_cast<uint64_t>(d.aux2);
                const uint32_t dup_id = add_inst(*out, dup);
                if (dup_id == kNoVal) return HEX_ERR_OOM;
                ins.subop = IR_NEON_TAIL_BINOP;
                ins.imm = static_cast<uint64_t>(TAIL_SQDMULH) |
                          (static_cast<uint64_t>(d.aux) << 8u);
                ins.src0 = read_vec(d.rn, d.width);
                ins.src1 = dup_id;
              } else if (d.subop >= TAIL_SMAXV && d.subop <= TAIL_UMINV) {
                ins.subop = IR_NEON_TAIL_UNOP;
                ins.src0 = read_vec(d.rn, Q ? 128u : 64u);
              } else if (d.subop >= TAIL_SHRN && d.subop <= TAIL_SRI) {
                const bool needs_vd = (d.subop == TAIL_SSRA || d.subop == TAIL_USRA || d.subop == TAIL_SRI) ||
                                      ((d.subop == TAIL_SHRN || d.subop == TAIL_SQSHRUN) && Q != 0u);
                ins.subop = needs_vd ? IR_NEON_TAIL_SHIFT_ACC : IR_NEON_TAIL_SHIFT;
                const uint8_t src_w = (d.subop == TAIL_SHRN || d.subop == TAIL_SQSHRUN) ? 128u
                                    : ((d.subop == TAIL_SSHLL || d.subop == TAIL_USHLL) ? (Q ? 128u : 64u) : d.width);
                ins.src0 = read_vec(d.rn, src_w);
                if (needs_vd) ins.src1 = read_vec(d.rd, 128u);
              } else if (d.subop >= TAIL_MLA && d.subop <= TAIL_ADDHN) {
                const bool needs_vd = (d.subop != TAIL_ADDHN) || (Q != 0u);
                ins.subop = needs_vd ? IR_NEON_TAIL_TEROP : IR_NEON_TAIL_BINOP;
                const uint8_t src_w = (d.subop == TAIL_ADDHN) ? 128u
                                    : (d.subop == TAIL_UMLAL ? (Q ? 128u : 64u) : d.width);
                ins.src0 = read_vec(d.rn, src_w);
                ins.src1 = read_vec(d.rm, src_w);
                if (needs_vd) ins.src2 = read_vec(d.rd, 128u);
              } else {
                ins.subop = IR_NEON_TAIL_BINOP;
                const bool is_widen = (d.subop == TAIL_UMULL || d.subop == TAIL_SMULL ||
                                       d.subop == TAIL_UADDL || d.subop == TAIL_PMULL);
                const uint8_t src_w = is_widen ? (Q ? 128u : 64u) : d.width;
                ins.src0 = read_vec(d.rn, src_w);
                ins.src1 = read_vec(d.rm, src_w);
              }
              if (ins.src0 == kNoVal) return HEX_ERR_OOM;
              if ((ins.subop == IR_NEON_TAIL_BINOP || ins.subop == IR_NEON_TAIL_TEROP ||
                   ins.subop == IR_NEON_TAIL_SHIFT_ACC) && ins.src1 == kNoVal) {
                return HEX_ERR_OOM;
              }
              if (ins.subop == IR_NEON_TAIL_TEROP && ins.src2 == kNoVal) {
                return HEX_ERR_OOM;
              }
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_MOVI: {
              // Only the scalar D form is an FP zero at definition time.
              // Keep multi-lane MOVI at its full width; read_vec projects scalar zeros on demand.
              if (d.aux2 == 0u && d.imm_u == 0ULL && d.vec_arrangement == ARR_1D) {
                IrInst ins = make_base_inst(OP_FP_MOV, 64u, b, d.pc);
                ins.subop = FP_MOV_IMM;
                ins.reg_class = REG_CLASS_VEC;
                ins.vec_subview = VEC_SUB_D;
                ins.vec_arrangement = d.vec_arrangement;
                ins.imm = 0ULL;
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
                break;
              }
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.vec_arrangement = d.vec_arrangement;
              if (d.aux2 == 1u) ins.subop = IR_NEON_MVNI;
              else if (d.aux2 == 2u) { ins.subop = IR_NEON_ORR_IMM; ins.src0 = read_vec(d.rd, d.width); }
              else if (d.aux2 == 3u) { ins.subop = IR_NEON_BIC_IMM; ins.src0 = read_vec(d.rd, d.width); }
              else ins.subop = IR_NEON_MOVI;
              ins.imm = d.imm_u;
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_UNOP: {
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = d.vec_subview;
              ins.vec_arrangement = d.vec_arrangement;
              const DecSimdUnOp uop = static_cast<DecSimdUnOp>(d.subop);
              uint8_t src_w = d.width;
              switch (uop) {
                case SIMD_UN_MVN: ins.subop = IR_NEON_MVN; break;
                case SIMD_UN_NEG: ins.subop = IR_NEON_NEG; break;
                case SIMD_UN_ABS: ins.subop = IR_NEON_ABS; break;
                case SIMD_UN_CNT: ins.subop = IR_NEON_CNT; break;
                case SIMD_UN_REV64: ins.subop = IR_NEON_REV64; break;
                case SIMD_UN_REV32: ins.subop = IR_NEON_REV32; break;
                case SIMD_UN_REV16: ins.subop = IR_NEON_REV16; break;
                case SIMD_UN_CMEQ_ZERO: ins.subop = IR_NEON_CMEQ_ZERO; break;
                case SIMD_UN_CMLT_ZERO: ins.subop = IR_NEON_CMLT_ZERO; break;
                case SIMD_UN_CMGT_ZERO: ins.subop = IR_NEON_CMGT_ZERO; break;
                case SIMD_UN_CMGE_ZERO: ins.subop = IR_NEON_CMGE_ZERO; break;
                case SIMD_UN_SHL_IMM: ins.subop = IR_NEON_SHL_IMM; break;
                case SIMD_UN_USHR_IMM: ins.subop = IR_NEON_USHR_IMM; break;
                case SIMD_UN_SSHR_IMM: ins.subop = IR_NEON_SSHR_IMM; break;
                case SIMD_UN_XTN:
                  ins.subop = IR_NEON_XTN;
                  src_w = 128u;
                  break;
                case SIMD_UN_UXTL:
                case SIMD_UN_SXTL:
                  ins.subop = (uop == SIMD_UN_UXTL) ? IR_NEON_UXTL : IR_NEON_SXTL;
                  src_w = (d.aux2 & 0x80u) ? 128u : 64u;
                  break;
                case SIMD_UN_UADDLV:
                  ins.subop = IR_NEON_UADDLV;
                  src_w = d.aux ? 128u : 64u;
                  break;
                case SIMD_UN_ADDV:
                  ins.subop = IR_NEON_ADDV;
                  src_w = d.aux ? 128u : 64u;
                  break;
              }
              if (uop == SIMD_UN_XTN) {
                ins.imm = (static_cast<uint64_t>(d.aux) << 8u) | static_cast<uint64_t>(d.aux2);
                ins.src0 = (d.aux != 0u) ? read_vec(d.rd, 128u) : kNoVal;
                ins.src1 = read_vec(d.rn, 128u);
                if (d.aux != 0u) ins.width = 128u;
              } else if (uop == SIMD_UN_UXTL || uop == SIMD_UN_SXTL) {
                const uint64_t is_high = (d.aux2 >> 7u) & 1u;
                const uint64_t esize = d.aux2 & 0x7Fu;
                ins.imm = (is_high << 16u) | (esize << 8u) | static_cast<uint64_t>(d.aux);
                ins.src0 = read_vec(d.rn, src_w);
              } else {
                ins.imm = (static_cast<uint64_t>(d.aux2) << 8u) | static_cast<uint64_t>(d.aux);
                ins.src0 = read_vec(d.rn, src_w);
              }
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_LANE: {
              const DecSimdLaneOp lop = static_cast<DecSimdLaneOp>(d.subop);
              if (lop == SIMD_LANE_UMOV) {
                if (d.rd >= kNumGpRegs) break;
                IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.subop = IR_NEON_LANE_UMOV;
                const uint32_t end_bit = (static_cast<uint32_t>(d.aux) + 1u) * d.aux2;
                ins.src0 = read_vec(d.rn, end_bit <= 64u ? 64u : 128u);
                ins.imm = (static_cast<uint64_t>(d.aux2) << 8u) | static_cast<uint64_t>(d.aux);
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal || !set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
                break;
              }
              IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
              ins.reg_class = REG_CLASS_VEC;
              ins.vec_subview = (d.width == 128u) ? VEC_SUB_Q : VEC_SUB_D;
              if (lop == SIMD_LANE_INS_ELEM) {
                ins.subop = IR_NEON_LANE_INS_ELEM;
                ins.src0 = read_vec(d.rd, 128u);
                ins.src1 = read_vec(d.rn, 128u);
                ins.imm = (static_cast<uint64_t>(d.aux2) << 16u) |
                          (static_cast<uint64_t>(d.rm) << 8u) |
                          static_cast<uint64_t>(d.aux);
              } else if (lop == SIMD_LANE_INS_GEN) {
                ins.subop = IR_NEON_LANE_INS_GEN;
                ins.src0 = read_vec(d.rd, 128u);
                ins.src1 = read_gp(b, d.rn, 64u, d.pc, false);
                ins.imm = (static_cast<uint64_t>(d.aux2) << 16u) | static_cast<uint64_t>(d.aux);
              } else {
                ins.subop = IR_NEON_DUP_SCALAR;
                const uint32_t end_bit = (static_cast<uint32_t>(d.aux) + 1u) * d.aux2;
                ins.src0 = read_vec(d.rn, end_bit <= 64u ? 64u : 128u);
                ins.imm = (static_cast<uint64_t>(d.aux2) << 8u) | static_cast<uint64_t>(d.aux);
              }
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SIMD_TBL: {
              const uint32_t len = d.aux & 3u;
              const bool is_tbx = (d.subop != 0u);
              if (len == 0u && !is_tbx) {
                IrInst ins = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                ins.reg_class = REG_CLASS_VEC;
                ins.vec_subview = d.vec_subview;
                ins.vec_arrangement = d.vec_arrangement;
                ins.subop = IR_NEON_TBL;
                ins.src0 = read_vec(d.rn, 128u);
                ins.src1 = read_vec(d.rm, d.width);
                ins.imm = 0ULL;
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), res)) return HEX_ERR_OOM;
                break;
              }
              const uint32_t idx_val = read_vec(d.rm, d.width);
              if (idx_val == kNoVal) return HEX_ERR_OOM;
              uint32_t acc = is_tbx ? read_vec(d.rd, d.width) : kNoVal;
              if (is_tbx && acc == kNoVal) return HEX_ERR_OOM;
              for (uint32_t r = 0u; r <= len; ++r) {
                const uint8_t tbl_reg = static_cast<uint8_t>((d.rn + r) & 31u);
                IrInst step = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                step.reg_class = REG_CLASS_VEC;
                step.vec_subview = d.vec_subview;
                step.vec_arrangement = d.vec_arrangement;
                step.subop = IR_NEON_TBL_STEP;
                step.src0 = read_vec(tbl_reg, 128u);
                step.src1 = idx_val;
                step.src2 = acc;
                step.imm = static_cast<uint64_t>(r * 16u);
                acc = add_inst(*out, step);
                if (acc == kNoVal) return HEX_ERR_OOM;
              }
              if (!set_slot(reg_slot_vec(d.rd), acc)) return HEX_ERR_OOM;
              break;
            }

            case DEC_NEON_OPAQUE: {
              if (d.subop == 1u) {
                const uint32_t addr = read_gp(b, d.rn, 64u, d.pc, true);
                const uint32_t val = read_vec(d.rd, d.width);
                if (addr == kNoVal || val == kNoVal) return HEX_ERR_OOM;
                IrInst st = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                st.reg_class = REG_CLASS_MEM;
                st.subop = 0xFEu;
                st.src0 = addr;
                st.src1 = val;
                st.mem_token = cur_val[kSlotMemToken];
                st.mem_bytes = static_cast<uint8_t>(d.width / 8u);
                const uint32_t sid = add_inst(*out, st);
                if (sid == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotMemToken, sid)) return HEX_ERR_OOM;
                break;
              }
              if (d.subop == 2u) {
                const uint32_t addr = read_gp(b, d.rn, 64u, d.pc, true);
                if (addr == kNoVal) return HEX_ERR_OOM;
                IrInst ld = make_base_inst(OP_NEON_INTRINSIC, d.width, b, d.pc);
                ld.reg_class = REG_CLASS_VEC;
                ld.subop = 0xFDu;
                ld.src0 = addr;
                ld.mem_token = cur_val[kSlotMemToken];
                ld.mem_bytes = static_cast<uint8_t>(d.width / 8u);
                const uint32_t lid = add_inst(*out, ld);
                if (lid == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_vec(d.rd), lid)) return HEX_ERR_OOM;
                break;
              }
              return HEX_ERR_UNSUPPORTED;
            }

            case DEC_BARRIER: {
              IrInst ins = make_base_inst(OP_SYS_INTRINSIC, 64u, b, d.pc);
              ins.reg_class = REG_CLASS_MEM;
              ins.subop = IR_SYS_BARRIER;
              ins.imm = d.imm_u;
              ins.mem_token = cur_val[kSlotMemToken];
              const uint32_t effect = add_inst(*out, ins);
              if (effect == kNoVal || !set_slot(kSlotMemToken, effect)) return HEX_ERR_OOM;
              break;
            }

            case DEC_MRS: {
              IrInst ins = make_base_inst(OP_SYS_INTRINSIC, 64u, b, d.pc);
              ins.reg_class = REG_CLASS_GP;
              ins.subop = IR_SYS_MRS;
              ins.imm = d.imm_u;
              ins.mem_token = cur_val[kSlotMemToken];
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (d.rd < kNumGpRegs) {
                if (!set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              }
              break;
            }

            case DEC_MSR: {
              const uint32_t val = read_gp(b, d.rd, 64u, d.pc, false);
              if (val == kNoVal) return HEX_ERR_OOM;
              IrInst ins = make_base_inst(OP_SYS_INTRINSIC, 64u, b, d.pc);
              ins.reg_class = REG_CLASS_MEM;
              ins.subop = IR_SYS_MSR;
              ins.src0 = val;
              ins.imm = d.imm_u;
              ins.mem_token = cur_val[kSlotMemToken];
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_SVC: {
              IrInst ins = make_base_inst(OP_SYS_INTRINSIC, 64u, b, d.pc);
              ins.reg_class = REG_CLASS_MEM;
              ins.subop = IR_SYS_SVC;
              ins.imm = d.imm_u;
              ins.mem_token = cur_val[kSlotMemToken];
              const uint32_t res = add_inst(*out, ins);
              if (res == kNoVal) return HEX_ERR_OOM;
              if (!set_slot(kSlotMemToken, res)) return HEX_ERR_OOM;
              break;
            }

            case DEC_PAC: {
              if (d.subop == PAC_PACIASP || d.subop == PAC_AUTIASP ||
                  d.subop == PAC_PACIBSP || d.subop == PAC_AUTIBSP ||
                  d.subop == PAC_XPACLRI) {
                IrInst ins = make_base_inst(OP_PAC_INTRINSIC, 64u, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.subop = d.subop;
                ins.imm = d.imm_u;
                ins.src0 = cur_val[reg_slot_gp(30u)];
                if (d.subop != PAC_XPACLRI) ins.src1 = cur_val[kSlotSP];
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(30u), res)) return HEX_ERR_OOM;
              } else if (d.subop == PAC_XPACI || d.subop == PAC_XPACD ||
                         d.subop == PAC_DATA || d.subop == PAC_DATA_Z || d.subop == PAC_GA) {
                IrInst ins = make_base_inst(OP_PAC_INTRINSIC, 64u, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.subop = d.subop;
                ins.imm = d.imm_u;
                if (d.subop == PAC_GA) {
                  ins.src0 = read_gp(b, d.rn, 64u, d.pc, false);
                  ins.src1 = read_gp(b, d.rm, 64u, d.pc, true);
                } else {
                  ins.src0 = read_gp(b, d.rd, 64u, d.pc, false);
                  if (d.subop == PAC_DATA) ins.src1 = read_gp(b, d.rn, 64u, d.pc, true);
                }
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                if (d.rd < kNumGpRegs && !set_slot(reg_slot_gp(d.rd), res)) return HEX_ERR_OOM;
                if (d.rd == 0u) any_x0_written = true;
              } else if (d.subop == PAC_RETAA || d.subop == PAC_RETAB) {
                IrInst ins = make_base_inst(OP_PAC_INTRINSIC, 64u, b, d.pc);
                ins.reg_class = REG_CLASS_GP;
                ins.subop = d.subop;
                ins.imm = d.imm_u;
                ins.src0 = cur_val[reg_slot_gp(30u)];
                ins.src1 = cur_val[kSlotSP];
                const uint32_t res = add_inst(*out, ins);
                if (res == kNoVal) return HEX_ERR_OOM;
                // An authenticated return consumes LR and SP but does not
                // write the authenticated target back to LR.
              } else if (is_pac_call(d)) {
                IrInst pac = make_base_inst(OP_PAC_INTRINSIC, 64u, b, d.pc);
                pac.reg_class = REG_CLASS_GP;
                pac.subop = d.subop;
                pac.imm = d.imm_u;
                pac.src0 = read_gp(b, d.rn, 64u, d.pc, false);
                if (d.subop != PAC_BLRAAZ && d.subop != PAC_BLRABZ) {
                  pac.src1 = read_gp(b, d.rm, 64u, d.pc, true);
                }
                const uint32_t pid = add_inst(*out, pac);
                if (pid == kNoVal) return HEX_ERR_OOM;

                IrInst call = make_base_inst(OP_ICALL, 64u, b, d.pc);
                call.reg_class = REG_CLASS_GP;
                call.src0 = pid;
                call.src1 = cur_val[reg_slot_gp(0u)];
                call.mem_token = cur_val[kSlotMemToken];
                const uint32_t cid = add_inst(*out, call);
                if (cid == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(reg_slot_gp(0u), cid)) return HEX_ERR_OOM;
                if (!set_slot(kSlotMemToken, cid)) return HEX_ERR_OOM;
                any_x0_written = true;
                if (!emit_call_clobbers(b, cid, d.pc)) return HEX_ERR_OOM;
              } else {
                // PAC_BRAA / PAC_BRAB / PAC_BRAAZ (authenticated tailcall)
                IrInst pac = make_base_inst(OP_PAC_INTRINSIC, 64u, b, d.pc);
                pac.reg_class = REG_CLASS_GP;
                pac.subop = d.subop;
                pac.imm = d.imm_u;
                pac.src0 = read_gp(b, d.rn, 64u, d.pc, false);
                if (d.subop != PAC_BRAAZ && d.subop != PAC_BRABZ) {
                  pac.src1 = read_gp(b, d.rm, 64u, d.pc, true);
                }
                const uint32_t pid = add_inst(*out, pac);
                if (pid == kNoVal) return HEX_ERR_OOM;

                IrInst tc = make_base_inst(OP_TAILCALL, 64u, b, d.pc);
                tc.reg_class = REG_CLASS_GP;
                tc.subop = 1u;
                tc.src0 = pid;
                tc.src1 = cur_val[reg_slot_gp(0u)];
                tc.mem_token = cur_val[kSlotMemToken];
                const uint32_t tid = add_inst(*out, tc);
                if (tid == kNoVal) return HEX_ERR_OOM;
                if (!set_slot(kSlotMemToken, tid)) return HEX_ERR_OOM;
                last_term_inst = tid;
              }
              break;
            }

            case DEC_TRAP: {
              IrInst tr = make_base_inst(OP_TRAP, 32u, b, d.pc);
              tr.subop = d.subop;
              tr.imm = d.imm_u;
              tr.mem_token = cur_val[kSlotMemToken];
              const uint32_t tid = add_inst(*out, tr);
              if (tid == kNoVal) return HEX_ERR_OOM;
              last_term_inst = tid;
              break;
            }

            default:
              return HEX_ERR_UNSUPPORTED;
          }
          if (oom_hit) return HEX_ERR_OOM;
          // W2a: commit the snapshot only if this word actually produced a call.
          if (pending_snap) {
            for (uint32_t id = pre_insn_inst_count; id < out->num_insts; ++id) {
              const IrOp op = out->insts[id].op;
              if (op == OP_CALL || op == OP_ICALL || op == OP_TAILCALL) {
                pending_snap->call_inst = id;
                ++out->num_call_snaps;
                break;
              }
            }
          }
        }

        // Build block terminator
        BlockTerm& tm = out->terms[b];
        tm.succ_true = -1;
        tm.succ_false = -1;
        tm.val = kNoVal;

        if (b >= real_nb) {
          tm.pc = out->blk_addr[b];
          tm.op = TERM_TAILCALL;
          IrInst tc = make_base_inst(OP_TAILCALL, 64u, b, out->blk_addr[b]);
          tc.reg_class = REG_CLASS_GP;
          tc.imm = synth_target_addr[b];
          tc.src0 = cur_val[reg_slot_gp(0u)];
          tc.src1 = cur_val[reg_slot_gp(1u)];
          tc.mem_token = cur_val[kSlotMemToken];
          const uint32_t tid = add_inst(*out, tc);
          if (tid == kNoVal) return HEX_ERR_OOM;
          if (!set_slot(kSlotMemToken, tid)) return HEX_ERR_OOM;
          if (out->call_snaps && out->num_call_snaps < out->call_snap_cap) {
            SsaCallRegSnapshot& snap = out->call_snaps[out->num_call_snaps++];
            snap.call_inst = tid;
            for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) {
              const uint32_t s = reg_slot_gp(static_cast<uint8_t>(r));
              snap.gp[r] = (s < nslots) ? cur_val[s] : kNoVal;
            }
            for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
              const uint32_t s = reg_slot_vec(static_cast<uint8_t>(v));
              snap.vec[v] = (s < nslots) ? cur_val[s] : kNoVal;
            }
            snap.sp = (kSlotSP < nslots) ? cur_val[kSlotSP] : kNoVal;
          }
          tm.val = tid;
        } else {
        const uint32_t last_idx = out->blk_end[b] - 1u;
        const DecInsn& last = out->dec[last_idx];
        tm.pc = last.pc;

        if (last.kind == DEC_B) {
          tm.op = TERM_BR;
          tm.succ_true = (last.target_idx < word_count) ? static_cast<int32_t>(out->insn_to_blk[last.target_idx]) : -1;
        } else if (last.kind == DEC_B_COND) {
          tm.op = TERM_COND_FLAG;
          tm.cond = last.subop;
          tm.val = cur_val[kSlotFlags];
          tm.succ_true = (last.target_idx < word_count) ? static_cast<int32_t>(out->insn_to_blk[last.target_idx]) : synth_tail_blk[b];
          tm.succ_false = (out->blk_end[b] < word_count) ? static_cast<int32_t>(out->insn_to_blk[out->blk_end[b]]) : -1;
        } else if (last.kind == DEC_CBZ || last.kind == DEC_CBNZ) {
          tm.op = TERM_COND_ZERO;
          tm.width = last.width;
          tm.cond = static_cast<uint8_t>(last.kind == DEC_CBNZ ? 1u : 0u);
          tm.val = read_gp(b, last.rd, last.width, last.pc, false);
          if (tm.val == kNoVal) return HEX_ERR_OOM;
          tm.succ_true = (last.target_idx < word_count) ? static_cast<int32_t>(out->insn_to_blk[last.target_idx]) : synth_tail_blk[b];
          tm.succ_false = (out->blk_end[b] < word_count) ? static_cast<int32_t>(out->insn_to_blk[out->blk_end[b]]) : -1;
        } else if (last.kind == DEC_TBZ || last.kind == DEC_TBNZ) {
          tm.op = TERM_COND_BIT;
          tm.width = last.width;
          tm.cond = static_cast<uint8_t>(last.kind == DEC_TBNZ ? 1u : 0u);
          tm.bit_pos = last.aux;
          tm.val = read_gp(b, last.rd, last.width, last.pc, false);
          if (tm.val == kNoVal) return HEX_ERR_OOM;
          tm.succ_true = (last.target_idx < word_count) ? static_cast<int32_t>(out->insn_to_blk[last.target_idx]) : synth_tail_blk[b];
          tm.succ_false = (out->blk_end[b] < word_count) ? static_cast<int32_t>(out->insn_to_blk[out->blk_end[b]]) : -1;
        } else if (last.kind == DEC_RET || tail_is_outlined_ret || (last.kind == DEC_PAC && (last.subop == PAC_RETAA || last.subop == PAC_RETAB))) {
          tm.op = TERM_RET;
          const bool explicit_void =
              eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::VOID;
          tm.val = explicit_void ? kNoVal : cur_val[reg_slot_gp(0u)];
          if (!explicit_void && nb == 1u && b == 0u) {
            single_ret_gp_hi[0] = cur_val[reg_slot_gp(1u)];
            single_ret_gp_hi[1] = cur_val[reg_slot_gp(2u)];
            single_ret_gp_hi[2] = cur_val[reg_slot_gp(3u)];
          }
          ret_vec[b] = explicit_void ? kNoVal : cur_val[reg_slot_vec(0u)];
          for (uint32_t k = 0u; k < 3u; ++k) {
            ret_vec_hi[b * 3u + k] = cur_val[reg_slot_vec(1u + k)];
          }
          if (ret_vec[b] < out->num_insts) {
            const IrInst& v0 = out->insts[ret_vec[b]];
            if (v0.reg_class == REG_CLASS_VEC && v0.op != OP_PARAM && v0.op != OP_CALL_CLOBBER) {
              out->ret_v0_computed = true;
            }
          }
        } else if (last.kind == DEC_B_TAIL ||
                   (last.kind == DEC_PAC && (last.subop == PAC_BRAA || last.subop == PAC_BRAB || last.subop == PAC_BRAAZ || last.subop == PAC_BRABZ))) {
          tm.op = TERM_TAILCALL;
          tm.val = last_term_inst;
        } else if (last.kind == DEC_BR) {
          const SsaSwitchHint* sh = find_switch_hint(eff_opts, last_idx);
          if (sh && sh->target_idxs && sh->target_count > 0u) {
            tm.op = TERM_SWITCH;
            tm.val = last_term_inst;
          } else if (last_term_inst != kNoVal && last_term_inst < out->num_insts &&
                     out->insts[last_term_inst].op == OP_ICALL &&
                     out->insts[last_term_inst].subop == BLR_SWIFT_VWT) {
            tm.op = TERM_RET;
            bool vwt_void = false;
            lookup_swift_vwt_witness(out->insts[last_term_inst].imm, nullptr, &vwt_void, nullptr);
            tm.val = vwt_void ? kNoVal : last_term_inst;
          } else {
            tm.op = TERM_TAILCALL;
            tm.val = last_term_inst;
          }
        } else if (last.kind == DEC_TRAP) {
          tm.op = TERM_TRAP;
          tm.val = last_term_inst;
        } else if (is_noreturn_bl(opts, last)) {
          tm.op = TERM_TRAP;
          tm.val = kNoVal;
        } else {
          if (out->blk_end[b] < word_count) {
            tm.op = TERM_BR;
            tm.succ_true = static_cast<int32_t>(out->insn_to_blk[out->blk_end[b]]);
          } else {
            tm.op = TERM_NONE;
          }
        }
        }

        if (tm.op == TERM_RET || tm.op == TERM_TAILCALL) {
          exit_is_ret[b] = 1u;
          for (uint32_t s_idx = 0u; s_idx < num_callee_slots; ++s_idx) {
            const uint32_t sl = callee_specs[s_idx].slot;
            exit_callee_vals[static_cast<size_t>(b) * kMaxCalleeSlots + s_idx] =
                (sl < nslots) ? cur_val[sl] : kNoVal;
          }
        }

        // Fill incoming PHI operands in all successors of block b
        for (uint32_t e = out->succ_off[b]; e < out->succ_off[b + 1u]; ++e) {
          const uint32_t succ = static_cast<uint32_t>(out->succ_dst[e]);
          if (succ == 0u) {
            edge_into_entry = true;
            for (uint32_t sl = 0u; sl < nslots; ++sl) {
              if (sl == kSlotMemToken || sl == kSlotExclusiveMonitor) continue;
              if (cur_val[sl] != entry_val[sl]) entry_redef[sl] = 1u;
            }
          }
          for (uint32_t k = blk_phi_off[succ]; k < blk_phi_off[succ + 1u]; ++k) {
            const uint32_t pid = blk_phi_ids[k];
            const IrInst& phi = out->insts[pid];
            for (uint32_t a = 0u; a < phi.phi_cnt; ++a) {
              PhiArg& pa = out->phi_args[phi.phi_off + a];
              if (pa.pred_blk == b) {
                pa.val = cur_val[phi.slot];
              }
            }
          }
        }
      }

      if (fr.child_idx < out->dom_child_off[b + 1u]) {
        const uint32_t ch = out->dom_child_dst[fr.child_idx++];
        dstack[dsp++] = DomFrame{ch, out->dom_child_off[ch], 0u, false};
      } else {
        while (undo_top > fr.undo_mark) {
          --undo_top;
          cur_val[undo_log[undo_top].slot] = undo_log[undo_top].prev_val;
        }
        --dsp;
      }
    }

    // Guard (stable ID PR10016-ENTRY-LOOP, found while reproducing PR #10016
    // review thread 4835574432; regression test_ir_decompile_native
    // test_branch_to_entry_is_refused): #9993 joins the caller and the
    // back edge in SSA, but C lowering cannot initialize such a PHI on
    // the virtual predecessor. Losing the update repeats the first
    // iteration. `1: add x1,x1,#1; cmp x1,#4; b.ne 1b; mov x0,x1; ret`
    // returns 4 but became `do { v1 = a2 + 1; } while (v1 != 4);`, which
    // never ends for a2 != 3. Refuse when a slot redefined around such an
    // edge has its entry value read; a loop that recomputes everything it
    // reads (an LL/SC retry loop) is unaffected.
    if (edge_into_entry) {
      uint8_t* entry_read = hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      if (!entry_read) return HEX_ERR_OOM;
      auto note = [&](uint32_t v) { if (v < out->num_insts) entry_read[v] |= 1u; };
      // Bit 1 marks calls with a complete fixed register-argument mask;
      // bit 0 is the original entry-read bit. No extra allocation is needed.
      for (uint32_t c = 0u; out->call_snaps && c < out->num_call_snaps; ++c) {
        const SsaCallRegSnapshot& snap = out->call_snaps[c];
        SsaBuildOptions::SsaCallArgRootInfo info{};
        bool fixed = false;
        if (snap.call_inst < out->num_insts && out->call_arg_roots_v2) {
          const IrInst& ci = out->insts[snap.call_inst];
          if (ci.op == OP_CALL || ci.op == OP_ICALL || ci.op == OP_TAILCALL) {
            const bool indirect = ci.op == OP_ICALL || (ci.op == OP_TAILCALL && ci.subop == 1u);
            fixed = out->call_arg_roots_v2(out->call_arg_roots_user, snap.call_inst,
                                         indirect ? 0ULL : ci.imm, &info) &&
                    info.proto_known && !info.is_variadic;
            if (fixed) {
              entry_read[snap.call_inst] |= 2u;
              if (indirect) note(ci.src0);
            }
          }
        }
        for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r)
          if (!fixed || (info.reg_mask & (1ULL << r)) != 0ULL) note(snap.gp[r]);
        for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r)
          if (!fixed || (info.reg_mask & (1ULL << (SsaBuildOptions::kCallArgRootVecShift + r))) != 0ULL)
            note(snap.vec[r]);
      }
      for (uint32_t i = 0u; i < out->num_insts; ++i) {
        const IrInst& ins = out->insts[i];
        if ((entry_read[i] & 2u) == 0u) {
          note(ins.src0);
          // KEEP_LO64 is a synthetic definition, not an architectural
          // read of the old register unless its result is actually used.
          if (ins.op != OP_CALL_CLOBBER || ins.subop != CLOBBER_KEEP_LO64) note(ins.src1);
          note(ins.src2);
        }
        if (ins.op == OP_PHI && out->phi_args && ins.phi_off <= out->num_phi_args &&
            ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
            const PhiArg& arg = out->phi_args[ins.phi_off + k];
            // #9993 rows 69/70: the virtual seed is not a machine read.
            // A dead entry PHI for a register overwritten before use must
            // not reject an LL/SC retry (test_arm64_llsc_native).
            if (ins.block == 0u && arg.pred_blk == kNoVal) continue;
            note(arg.val);
          }
        }
      }
      for (uint32_t a2 = 0u; out->call_args && a2 < out->num_call_args; ++a2) note(out->call_args[a2]);
      for (uint32_t b = 0u; b < nb; ++b) note(out->terms[b].val);
      // The preserved source is the previously existing register definition,
      // so its instruction ID is smaller than this synthetic clobber's ID.
      // A reverse pass propagates all real reads of chained clobbers without
      // treating a completely unused preserved register as a loop input.
      for (uint32_t i = out->num_insts; i > 0u; --i) {
        const uint32_t id = i - 1u;
        const IrInst& ins = out->insts[id];
        if ((entry_read[id] & 1u) != 0u &&
            ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_KEEP_LO64) {
          note(ins.src1);
        }
      }
      if (opts.require_lowerable_entry) {
        for (uint32_t k = blk_phi_off[0]; k < blk_phi_off[1]; ++k) {
          const uint32_t id = blk_phi_ids[k];
          if (entry_redef[out->insts[id].slot] && (entry_read[id] & 1u) != 0u)
            return HEX_ERR_UNSUPPORTED;
        }
      }
      for (uint32_t sl = 0u; sl < nslots; ++sl) {
        if (!entry_redef[sl]) continue;
        // A promoted stack slot has no entry definition to compare reads with.
        if (sl >= kNumArchSlots) return HEX_ERR_UNSUPPORTED;
        const uint32_t ev = entry_val[sl];
        if (ev < out->num_insts && (entry_read[ev] & 1u) != 0u) return HEX_ERR_UNSUPPORTED;
      }
    }

    // Project IR_NEON_MOVI(0) incoming arms of scalar FP OP_PHI nodes to scalar FP zero
    // without shrinking the original MOVI definition (preserving 128-bit ARR_2D uses).
    for (uint32_t pid = 0u; pid < out->num_insts; ++pid) {
      IrInst& phi = out->insts[pid];
      if (phi.op != OP_PHI || phi.reg_class != REG_CLASS_VEC || phi.phi_cnt == 0u) continue;
      bool has_movi_zero = false;
      uint8_t scalar_bits = 0u;
      bool all_compat = true;
      for (uint32_t a = 0u; a < phi.phi_cnt; ++a) {
        const uint32_t aval = out->phi_args[phi.phi_off + a].val;
        if (aval == pid) continue;
        if (aval == kNoVal || aval >= out->num_insts) { all_compat = false; break; }
        const IrInst& src = out->insts[aval];
        // HEX-AUD-016: Clang emits `movi d0, #0` (lowered to OP_FP_MOV FP_MOV_IMM ARR_1D imm=0)
        // for both 0.0f and 0.0; treat it as polymorphic zero in FP PHI narrowing.
        // Failing input: aud016_c21(5, 1.25f) became void instead of returning 6.25f.
        // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud016_c21).
        const bool is_poly_zero =
            (src.op == OP_NEON_INTRINSIC && src.subop == IR_NEON_MOVI && src.imm == 0ULL) ||
            (src.op == OP_FP_MOV && src.subop == FP_MOV_IMM && src.imm == 0ULL &&
             src.vec_arrangement == ARR_1D);
        if (is_poly_zero) {
          has_movi_zero = true;
          continue;
        }
        const uint8_t sbits = (src.vec_subview == VEC_SUB_S) ? 32u
                            : (src.vec_subview == VEC_SUB_D) ? 64u
                            : 0u;
        if (sbits == 0u) { all_compat = false; break; }
        if (scalar_bits == 0u) scalar_bits = sbits;
        else if (scalar_bits != sbits) { all_compat = false; break; }
      }
      if (!has_movi_zero || !all_compat || scalar_bits == 0u) continue;
      for (uint32_t a = 0u; a < phi.phi_cnt; ++a) {
        PhiArg& pa = out->phi_args[phi.phi_off + a];
        if (pa.val == kNoVal || pa.val >= out->num_insts) continue;
        const IrInst& src = out->insts[pa.val];
        const bool is_poly_zero =
            (src.op == OP_NEON_INTRINSIC && src.subop == IR_NEON_MOVI && src.imm == 0ULL) ||
            (src.op == OP_FP_MOV && src.subop == FP_MOV_IMM && src.imm == 0ULL &&
             src.vec_arrangement == ARR_1D);
        if (is_poly_zero) {
          IrInst zero = make_base_inst(OP_FP_MOV, scalar_bits, src.block, src.pc);
          zero.reg_class = REG_CLASS_VEC;
          zero.vec_subview = (scalar_bits == 32u) ? VEC_SUB_S : VEC_SUB_D;
          zero.subop = FP_MOV_IMM;
          const uint32_t zid = add_inst(*out, zero);
          if (zid == kNoVal) return HEX_ERR_OOM;
          pa.val = zid;
        }
      }
      out->insts[pid].width = scalar_bits;
      out->insts[pid].vec_subview = (scalar_bits == 32u) ? VEC_SUB_S : VEC_SUB_D;
    }

    const HexStatus spill_st =
        mark_proven_callee_saved_spills(arena, *out, opts, exit_callee_vals, exit_is_ret);
    if (spill_st != HEX_OK) return spill_st;

    if (eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::VOID) {
      out->has_ret_val = false;
      out->ret_is_fp = false;
      out->ret_width = 0u;
      // #10212 (test_objc_dispatch_display_native): X0 and V0 have
      // no return use. Root the reads themselves through both DCE passes
      // so an intervening ADD or store cannot move them to the RET.
      if (eff_opts.preserve_discarded_loads) {
        for (uint32_t i = 0; i < out->num_insts; ++i) {
          auto& ins = out->insts[i];
          if (ins.op == OP_MEM_LOAD && !(ins.mem_flags & (IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD)))
            ins.call_arg_flags |= IR_MEM_DISPLAY_EVAL;
        }
      }
    } else {
    out->has_ret_val = any_x0_written;
    // Without signature metadata, recover a scalar FP return only when
    // there is no competing x0 result and every return reaches a consistent
    // explicit scalar definition of v0 (possibly through PHIs). In particular,
    // an untouched incoming v0, a clobber, and a vector result are not evidence.
    // A value already consumed by a store might merely be a scratch value of a
    // void routine; do not infer a return from that ambiguous register residue.
    hex::ArenaScope ret_scope(arena);
    const size_t ret_words = (static_cast<size_t>(out->num_insts) + 31u) / 32u;
    uint32_t* non_ret_used = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
    uint32_t* flag_used = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
    uint32_t* non_flag_used = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
    // non_ret_used without COPY and call clobbers as readers: naming a value
    // there only moves it (`mov x0,x2; ret`) or ties it to its call.
    uint32_t* read_used = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
    if (!non_ret_used || !flag_used || !non_flag_used || !read_used) return HEX_ERR_OOM;
    // Known fixed prototypes define the actual call inputs. Legacy inline
    // x0..x2 placeholders must not create spurious GP return evidence.
    uint32_t* snap_by_inst = nullptr;
    if (out->call_arg_roots_v2 && out->call_snaps && out->num_call_snaps > 0u) {
      snap_by_inst = hex::arena_alloc_zeroed<uint32_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      if (!snap_by_inst) return HEX_ERR_OOM;
      for (uint32_t c = 0u; c < out->num_call_snaps; ++c) {
        const uint32_t id = out->call_snaps[c].call_inst;
        if (id < out->num_insts) snap_by_inst[id] = c + 1u;
      }
    }
    auto visit_known_call_inputs = [&](uint32_t id, auto&& visit,
                                       bool trust_inferred = true) -> bool {
      if (!snap_by_inst || id >= out->num_insts || snap_by_inst[id] == 0u) return false;
      const IrInst& ci = out->insts[id];
      if (ci.op != OP_CALL && ci.op != OP_ICALL && ci.op != OP_TAILCALL) return false;
      const bool indirect = ci.op == OP_ICALL || (ci.op == OP_TAILCALL && ci.subop == 1u);
      SsaBuildOptions::SsaCallArgRootInfo info{};
      if (!out->call_arg_roots_v2(out->call_arg_roots_user, id,
                                 indirect ? 0ULL : ci.imm, &info) ||
          !info.proto_known || info.is_variadic ||
          (!trust_inferred && info.proto_inferred)) return false;
      const SsaCallRegSnapshot& snap = out->call_snaps[snap_by_inst[id] - 1u];
      if (indirect) visit(ci.src0);
      for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r)
        if ((info.reg_mask & (1ULL << r)) != 0ULL) visit(snap.gp[r]);
      for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r)
        if ((info.reg_mask & (1ULL << (SsaBuildOptions::kCallArgRootVecShift + r))) != 0ULL)
          visit(snap.vec[r]);
      return true;
    };
    auto mark_bitset = [&](uint32_t* bs, uint32_t id) {
      for (uint32_t hop = 0u; id < out->num_insts && hop < 64u; ++hop) {
        bs[id >> 5u] |= 1u << (id & 31u);
        if (out->insts[id].op != OP_COPY) break;
        id = out->insts[id].src0;
      }
    };
    for (uint32_t i = 0u; i < out->num_insts; ++i) {
      const IrInst& ins = out->insts[i];
      if (!out->cfg.reachable_mask[ins.block] || ins.op == OP_PHI) continue;
      const bool is_flag_cmp = (ins.op == OP_FLAG_SUB || ins.op == OP_FLAG_ADD ||
                                ins.op == OP_FLAG_TST || ins.op == OP_FLAG_CCMP ||
                                ins.op == OP_FP_CMP);
      auto mark_op = [&](uint32_t id) {
        if (id == kNoVal) return;
        mark_bitset(non_ret_used, id);
        mark_bitset(is_flag_cmp ? flag_used : non_flag_used, id);
        if (ins.op != OP_COPY && ins.op != OP_CALL_CLOBBER) mark_bitset(read_used, id);
      };
      if (visit_known_call_inputs(i, mark_op)) continue;
      mark_op(ins.src0);
      mark_op(ins.src1);
      mark_op(ins.src2);
      if ((ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) && out->call_args) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
          const uint32_t a = ins.call_arg_off + k;
          if (a < out->num_call_args) {
            mark_bitset(non_ret_used, out->call_args[a]);
            mark_bitset(non_flag_used, out->call_args[a]);
            mark_bitset(read_used, out->call_args[a]);
          }
        }
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) {
      if (!out->cfg.reachable_mask[b]) continue;
      if ((out->terms[b].op == TERM_COND_ZERO || out->terms[b].op == TERM_COND_BIT) &&
          out->terms[b].val != kNoVal) {
        // Branch-on-zero/bit-test consumes x0 as a real tested value, never as a flag-only compare.
        mark_bitset(non_ret_used, out->terms[b].val);
        mark_bitset(non_flag_used, out->terms[b].val);
        mark_bitset(read_used, out->terms[b].val);
      }
    }
    // Propagate non-RET / flag usage backward through OP_COPY and OP_PHI so
    // loop-carried values that feed a real consumer via a loop-header PHI are
    // distinguished from return-only PHI merges (PRRT_kwDOTzQT387A_gIW).
    uint32_t* non_ret_used_thru_phi =
        hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
    uint32_t* used_phi_work =
        arena.alloc<uint32_t>(out->num_insts > 0u ? out->num_insts : 1u);
    if (!non_ret_used_thru_phi || !used_phi_work) return HEX_ERR_OOM;
    auto propagate_uses = [&](const uint32_t* seeds, uint32_t* reached) {
      uint32_t up_head = 0u, up_tail = 0u;
      auto mark_used_thru_phi = [&](uint32_t id) {
        if (id >= out->num_insts) return;
        if (((reached[id >> 5u] >> (id & 31u)) & 1u) != 0u) return;
        reached[id >> 5u] |= 1u << (id & 31u);
        used_phi_work[up_tail++] = id;
      };
      for (uint32_t i = 0u; i < out->num_insts; ++i) {
        if (((seeds[i >> 5u] >> (i & 31u)) & 1u) != 0u) {
          mark_used_thru_phi(i);
        }
      }
      while (up_head < up_tail) {
        const uint32_t id = used_phi_work[up_head++];
        const IrInst& ins = out->insts[id];
        if (!out->cfg.reachable_mask[ins.block]) continue;
        if (ins.op == OP_COPY) {
          mark_used_thru_phi(ins.src0);
        } else if (ins.op == OP_PHI && out->phi_args &&
                   ins.phi_off <= out->num_phi_args &&
                   ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
            const PhiArg& arm = out->phi_args[ins.phi_off + k];
            if (arm.pred_blk < nb && out->cfg.reachable_mask[arm.pred_blk]) {
              mark_used_thru_phi(arm.val);
            }
          }
        }
      }
    };
    // flag_used is a subset of non_ret_used. COPY-only uses still count
    // there, but cannot establish a real read of a moved return argument.
    propagate_uses(non_ret_used, non_ret_used_thru_phi);
    // Guard (PR #10016 adversarial review round 4, regression
    // test_ir_ssa_call_abi_native test_self_loop_fp_accumulator_is_hfa_piece):
    // an HFA piece counts as used only if it reaches a real sink (store,
    // call, atomic, system op, a terminator, or the X0/D0 return), traced
    // backward from the sinks. `struct P { double x, y; } f(const double *a, long n)`
    // accumulating `p.y += a[i] * a[i]` in d1 (`fmadd d1, d2, d2, d1`) feeds
    // only its own loop PHI; operand-use marks made the cycle look consumed,
    // and `double f` dropped p.y.
    uint32_t* hfa_sink_live =
        hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
    uint32_t* hfa_live_work = arena.alloc<uint32_t>(out->num_insts > 0u ? out->num_insts : 1u);
    // The same trace without the V0-at-RET seed: what X0/V0 candidates are
    // consumed by, apart from being returned (REG-IV-S1-VEC128-RETURN).
    uint32_t* effect_live = arena.alloc<uint32_t>(ret_words > 0u ? ret_words : 1u);
    if (!hfa_sink_live || !hfa_live_work || !effect_live) return HEX_ERR_OOM;
    {
      uint32_t lw_head = 0u, lw_tail = 0u;
      auto push_live = [&](uint32_t id) {
        if (id >= out->num_insts) return;
        if ((hfa_sink_live[id >> 5u] >> (id & 31u)) & 1u) return;
        hfa_sink_live[id >> 5u] |= 1u << (id & 31u);
        hfa_live_work[lw_tail++] = id;
      };
      for (uint32_t i = 0u; i < out->num_insts; ++i) {
        const IrInst& ins = out->insts[i];
        if (!out->cfg.reachable_mask[ins.block] || ins.op == OP_NOP) continue;
        const bool is_neon_store = (ins.op == OP_NEON_INTRINSIC &&
            (ins.subop == 0xFEu || ins.subop == IR_NEON_ST_LANE || ins.subop == IR_NEON_ST_STRUCT_REG));
        if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW ||
            ins.op == OP_ATOMIC_CAS || ins.op == OP_SYS_INTRINSIC || is_neon_store ||
            ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
          push_live(i);
        }
      }
      for (uint32_t b = 0u; b < nb; ++b) {
        if (!out->cfg.reachable_mask[b]) continue;
        if (out->terms[b].val != kNoVal) push_live(out->terms[b].val);
      }
      auto drain_live = [&]() {
        while (lw_head < lw_tail) {
          const uint32_t id = hfa_live_work[lw_head++];
          const IrInst& ins = out->insts[id];
          if (!out->cfg.reachable_mask[ins.block]) continue;
          if (ins.op == OP_CALL_CLOBBER) {
            if (ins.subop == CLOBBER_KEEP_LO64) push_live(ins.src1);
            continue;
          }
          if (ins.op == OP_PHI) {
            if (out->phi_args && ins.phi_off <= out->num_phi_args &&
                ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
              for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
                push_live(out->phi_args[ins.phi_off + k].val);
              }
            }
            continue;
          }
          push_live(ins.src0);
          push_live(ins.src1);
          push_live(ins.src2);
          if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
            push_live(static_cast<uint32_t>(ins.imm));
          }
          if ((ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) && out->call_args &&
              ins.call_arg_off <= out->num_call_args &&
              ins.call_arg_cnt <= out->num_call_args - ins.call_arg_off) {
            for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
              push_live(out->call_args[ins.call_arg_off + k]);
            }
          }
          // Register snapshots of calls whose prototype is unknown may read
          // any argument register; keep their values live.
          if ((ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) &&
              snap_by_inst && snap_by_inst[id] != 0u) {
            const SsaCallRegSnapshot& sn = out->call_snaps[snap_by_inst[id] - 1u];
            for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) push_live(sn.gp[r]);
            for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r) push_live(sn.vec[r]);
          }
        }
      };
      drain_live();
      for (size_t w = 0u; w < ret_words; ++w) effect_live[w] = hfa_sink_live[w];
      // The X0 and D0 returns are sinks too (a piece used to compute the
      // returned D0 is consumed); only V1-V3 at the RET are not.
      for (uint32_t b = 0u; b < nb; ++b) {
        if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) push_live(ret_vec[b]);
      }
      drain_live();
    }
    // BUG-5: detect a locally computed, unused FP/VEC value in v1..v3 reaching
    // TERM_RET alongside a scalar v0 return (e.g. 2/3/4-element HFA).
    auto has_unused_local_hfa_hi_piece = [&](uint32_t root, uint8_t expected_fp_width) -> bool {
      if (root == kNoVal || root >= out->num_insts) return false;
      if (((hfa_sink_live[root >> 5u] >> (root & 31u)) & 1u) != 0u) {
        return false;
      }
      uint32_t walk[128] = {root};
      uint32_t count = 1u;
      for (uint32_t j = 0u; j < count; ++j) {
        const uint32_t id = walk[j];
        if (id == kNoVal || id >= out->num_insts) continue;
        if (((hfa_sink_live[id >> 5u] >> (id & 31u)) & 1u) != 0u) {
          continue;
        }
        const IrInst& ins = out->insts[id];
        if (ins.op == OP_PARAM || ins.op == OP_CALL_CLOBBER) continue;
        if (ins.op == OP_COPY) {
          uint32_t seen = 0u;
          while (seen < count && walk[seen] != ins.src0) ++seen;
          if (seen == count) {
            if (count == 128u) return true;
            walk[count++] = ins.src0;
          }
          continue;
        }
        if (ins.op == OP_PHI) {
          if (!out->phi_args || ins.phi_cnt == 0u ||
              ins.phi_off > out->num_phi_args ||
              ins.phi_cnt > out->num_phi_args - ins.phi_off) {
            return true;
          }
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
            const PhiArg& arm = out->phi_args[ins.phi_off + k];
            if (arm.pred_blk >= nb) return true;
            if (!out->cfg.reachable_mask[arm.pred_blk]) continue;
            const uint32_t pv = arm.val;
            uint32_t seen = 0u;
            while (seen < count && walk[seen] != pv) ++seen;
            if (seen == count) {
              if (count == 128u) return true;
              walk[count++] = pv;
            }
          }
          continue;
        }
        if (ins.reg_class == REG_CLASS_VEC) {
          const bool matching_scalar_fp =
              (ins.vec_subview == VEC_SUB_S || ins.vec_subview == VEC_SUB_D) &&
              (ins.width == 32u || ins.width == 64u) &&
              (expected_fp_width == 0u || ins.width == expected_fp_width);
          if (matching_scalar_fp || ins.width == 128u) return true;
        }
      }
      return false;
    };
    // R24 (tests/deep-audit-r24.test.mjs): ADRP X0; MOVI D0,#0;
    // LDR D6,[X0,#2912]; FMOV D16,D0; RET. Reading D0 does not kill
    // its reaching definition. The zero fits either scalar FP width
    // (HEX-AUD-016), but only a declaration can select that bank here.
    auto direct_fp_zero = [&](uint32_t id) {
      if (id >= out->num_insts) return false;
      const IrInst& v = out->insts[id];
      return !v.dead && v.reg_class == REG_CLASS_VEC && v.op == OP_FP_MOV &&
             v.subop == FP_MOV_IMM && v.imm == 0ULL && v.vec_arrangement == ARR_1D;
    };
    bool try_fp_ret = !any_x0_written;
    bool display_only_gp_load = false;
    bool ambiguous_cvt_bank = false;
    if (any_x0_written) {
      auto is_scalar_fp_compute = [](IrOp op) -> bool {
        switch (op) {
          case OP_FP_ADD:
          case OP_FP_SUB:
          case OP_FP_MUL:
          case OP_FP_DIV:
          case OP_FP_MADD:
          case OP_FP_MSUB:
          case OP_FP_NEG:
          case OP_FP_ABS:
          case OP_FP_SQRT:
          case OP_FP_CVT:
          case OP_FP_SCVTF:
          case OP_FP_UCVTF:
          case OP_FP_SELECT:
            return true;
          default:
            return false;
        }
      };
      // Precompute O(N) per-instruction FP-transfer usage summary so
      // `is_gp_only_for_fp_transfer` runs in O(1) instead of O(N) per query.
      constexpr uint8_t kXferHasFmov = 1u << 0u;
      constexpr uint8_t kXferHasCvt = 1u << 1u;
      constexpr uint8_t kXferBadUse = 1u << 2u;
      constexpr uint8_t kXferMultiPhi = 1u << 3u;
      constexpr uint8_t kStoredValue = 1u << 4u;
      constexpr uint8_t kFpOperand = 1u << 5u;
      const uint32_t xfer_n = out->num_insts > 0u ? out->num_insts : 1u;
      uint8_t* gp_xfer_flags = hex::arena_alloc_zeroed<uint8_t>(arena, xfer_n);
      uint32_t* gp_xfer_phi_owner = arena.alloc<uint32_t>(xfer_n);
      if (!gp_xfer_flags || !gp_xfer_phi_owner) return HEX_ERR_OOM;
      for (uint32_t i = 0u; i < xfer_n; ++i) gp_xfer_phi_owner[i] = kNoVal;
      for (uint32_t i = 0u; i < out->num_insts; ++i) {
        const IrInst& u = out->insts[i];
        if (!out->cfg.reachable_mask[u.block]) continue;
        auto record_use = [&](uint32_t v, bool is_src0_only) {
          if (v == kNoVal || v >= out->num_insts) return;
          if (u.op == OP_CALL_CLOBBER && is_src0_only) return;
          if (u.op == OP_MEM_STORE && u.src1 == v) gp_xfer_flags[v] |= kStoredValue;
          // PR #10300 (test_ir_decompile_native, extrema): FMAX d31,d31,d0
          // also reads the return candidate. This is operand evidence only,
          // independent of the rules for an FP result computed for RET.
          if (is_scalar_fp_compute(u.op) || u.op == OP_FP_MAX || u.op == OP_FP_MIN ||
              u.op == OP_FP_MAXNM || u.op == OP_FP_MINNM) gp_xfer_flags[v] |= kFpOperand;
          if (is_src0_only && u.op == OP_FP_MOV && u.subop == FP_MOV_FROM_GP) {
            gp_xfer_flags[v] |= kXferHasFmov;
          } else if (is_src0_only && (u.op == OP_FP_UCVTF || u.op == OP_FP_SCVTF)) {
            gp_xfer_flags[v] |= kXferHasCvt;
          } else {
            gp_xfer_flags[v] |= kXferBadUse;
          }
        };
        const uint32_t s0 = u.src0, s1 = u.src1, s2 = u.src2;
        if (s0 != kNoVal) record_use(s0, s1 != s0 && s2 != s0);
        if (s1 != kNoVal && s1 != s0) record_use(s1, false);
        if (s2 != kNoVal && s2 != s0 && s2 != s1) record_use(s2, false);
        // A call is also the memory-token definition; the memory-state PHI
        // that joins it (slot kSlotMemToken) is not a use of its X0 result
        // (PR #10016 review thread 4834589168: it made a shared-epilogue
        // `bl get_int64; scvtf d0, x0` arm look multiply used).
        if (u.op == OP_PHI && u.slot != kSlotMemToken && u.slot != kSlotExclusiveMonitor &&
            out->phi_args && u.phi_off <= out->num_phi_args &&
            u.phi_cnt <= out->num_phi_args - u.phi_off) {
          for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
            const uint32_t pv = out->phi_args[u.phi_off + k].val;
            if (pv >= out->num_insts) continue;
            if (gp_xfer_phi_owner[pv] == kNoVal) gp_xfer_phi_owner[pv] = i;
            else if (gp_xfer_phi_owner[pv] != i) gp_xfer_flags[pv] |= kXferMultiPhi;
          }
        }
      }
      for (uint32_t a = 0u; out->call_args && a < out->num_call_args; ++a) {
        const uint32_t v = out->call_args[a];
        if (v < out->num_insts) gp_xfer_flags[v] |= kXferBadUse;
      }
      for (uint32_t t = 0u; t < nb; ++t) {
        if (out->terms[t].op != TERM_RET && out->terms[t].val < out->num_insts) {
          gp_xfer_flags[out->terms[t].val] |= kXferBadUse;
        }
      }
      uint8_t* gp_xfer_live_use = nullptr;
      auto is_gp_only_for_fp_transfer = [&](uint32_t id, uint32_t via_phi,
                                            bool allow_cvt,
                                            const uint32_t* live_non_ret_bs) -> bool {
        if (id == kNoVal || id >= out->num_insts) return false;
        const uint8_t f = gp_xfer_flags[id];
        if ((f & kXferBadUse) != 0u || (f & kXferMultiPhi) != 0u) return false;
        if (gp_xfer_phi_owner[id] != kNoVal && gp_xfer_phi_owner[id] != via_phi) return false;
        if (!allow_cvt && (f & kXferHasCvt) != 0u) return false;
        if (live_non_ret_bs && gp_xfer_live_use && gp_xfer_live_use[id] != 0u) return false;
        return allow_cvt ? ((f & (kXferHasFmov | kXferHasCvt)) != 0u)
                         : ((f & kXferHasFmov) != 0u);
      };
      // x0 residue of a float routine: a constant only moved into a vector
      // register, or the incoming x0 walked by constant steps (a pointer cursor).
      auto x0_fp_residue_one = [&](uint32_t id, uint32_t via_phi) -> bool {
        if (id >= out->num_insts) return false;
        // MOVZ/MOVK build a constant as an AND/OR tree over constants.
        auto is_const_tree = [&](uint32_t root) -> bool {
          uint32_t stack[16] = {root};
          uint32_t depth = 1u, visits = 0u;
          while (depth > 0u) {
            const uint32_t cur = stack[--depth];
            if (cur >= out->num_insts || ++visits > 16u) return false;
            const IrInst& c = out->insts[cur];
            if (c.op == OP_CONST) continue;
            if (c.op != OP_AND && c.op != OP_OR && c.op != OP_COPY) return false;
            if (depth + 2u > 16u) return false;
            stack[depth++] = c.src0;
            if (c.op != OP_COPY) stack[depth++] = c.src1;
          }
          return true;
        };
        if (is_const_tree(id)) {
          return is_gp_only_for_fp_transfer(id, via_phi, /*allow_cvt=*/false, nullptr);
        }
        {
          // An address whose only uses are float loads (x0 = &l[i]; s0 = *x0).
          bool fp_loads = false, other = false;
          for (uint32_t i = 0u; i < out->num_insts && !other; ++i) {
            const IrInst& u = out->insts[i];
            if (!out->cfg.reachable_mask[u.block]) continue;
            if (u.src0 != id && u.src1 != id && u.src2 != id) continue;
            if (u.op == OP_CALL_CLOBBER && u.src1 != id && u.src2 != id) continue;
            if (u.op == OP_MEM_LOAD && u.reg_class == REG_CLASS_VEC && u.src0 == id &&
                u.src1 != id && u.src2 != id) fp_loads = true;
            else other = true;
          }
          for (uint32_t a = 0u; !other && out->call_args && a < out->num_call_args; ++a) {
            if (out->call_args[a] == id) other = true;
          }
          for (uint32_t t = 0u; !other && t < nb; ++t) {
            if (out->terms[t].op != TERM_RET && out->terms[t].val == id) other = true;
          }
          for (uint32_t i = 0u; !other && i < out->num_insts; ++i) {
            const IrInst& u = out->insts[i];
            if (u.op != OP_PHI || !out->cfg.reachable_mask[u.block]) continue;
            if (i == via_phi) continue;
            for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
              if (out->phi_args[u.phi_off + k].val == id) other = true;
            }
          }
          if (fp_loads && !other) return true;
        }
        uint32_t walk[32] = {id};
        uint32_t count = 1u;
        bool reached_x0 = false;
        for (uint32_t j = 0u; j < count; ++j) {
          const IrInst& v = out->insts[walk[j]];
          uint32_t next[8];
          uint32_t n = 0u;
          if (v.op == OP_PARAM && v.reg_class == REG_CLASS_GP && v.imm == 0u) {
            reached_x0 = true;
            continue;
          } else if (v.op == OP_COPY) {
            next[n++] = v.src0;
          } else if ((v.op == OP_ADD || v.op == OP_SUB) && v.src1 < out->num_insts &&
                     out->insts[v.src1].op == OP_CONST) {
            next[n++] = v.src0;
          } else if (v.op == OP_PHI && v.phi_cnt <= 8u) {
            for (uint32_t k = 0u; k < v.phi_cnt; ++k) next[n++] = out->phi_args[v.phi_off + k].val;
          } else {
            return false;
          }
          for (uint32_t k = 0u; k < n; ++k) {
            if (next[k] >= out->num_insts) return false;
            uint32_t seen = 0u;
            while (seen < count && walk[seen] != next[k]) ++seen;
            if (seen < count) continue;
            if (count == 32u) return false;
            walk[count++] = next[k];
          }
        }
        return reached_x0;
      };
      auto x0_fp_residue = [&](uint32_t id) -> bool {
        if (x0_fp_residue_one(id, kNoVal)) return true;
        if (id >= out->num_insts || out->insts[id].op != OP_PHI || out->insts[id].phi_cnt == 0u) return false;
        // Each incoming value of a join is a float routine's residue on its own path.
        const IrInst& phi = out->insts[id];
        for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
          if (!x0_fp_residue_one(out->phi_args[phi.phi_off + k].val, id)) return false;
        }
        return true;
      };
      hex::ArenaScope ret_infer_scope(arena);
      bool all_x0_scratch = true;
      bool has_ret = false;
      // Precompute live non-RET uses once (O(N + B)) so dead/unused FP scratch
      // (e.g. `bl g; fabs d0, d0; ret`) is not counted as positive FP-return
      // evidence, and shared calls are never re-scanned per TERM_RET block.
      uint8_t* call_fp_ret_clobbered_x0 =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      uint8_t* call_ret_proto_known =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      uint8_t* call_ret_fp_mask =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      uint8_t* call_ret_has_gp =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      uint8_t* call_ret_is_scalar_fp =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      uint8_t* call_ret_is_void =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      uint8_t* call_has_gp_use_arr =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      // Subset of call_has_gp_use_arr: X0 read by an instruction, a branch or
      // a declared parameter, not merely passed along as an unprototyped
      // call's possible argument (which the callee may ignore). Bit 0: read
      // somewhere. Bit 1: read in the value's own block, so every execution
      // that enters that block reads it (needed before a PHI forwards a read
      // to its operands: a correlated branch can skip a read elsewhere).
      uint8_t* call_has_genuine_gp_use =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      // Distinguish a return-only FCVT beside a sibling FP constant from
      // actual use of the FP bank. A live consumer supersedes this hint.
      constexpr uint8_t kRetOnlyCvt = 2u;
      bool has_gp_cvt_alternative = false;
      bool conflicting_return_source = false;
      uint8_t* call_has_live_fp =
          hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts > 0u ? out->num_insts : 1u);
      gp_xfer_live_use = hex::arena_alloc_zeroed<uint8_t>(arena, xfer_n);
      uint32_t* live_non_ret = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
      uint32_t* live_work = arena.alloc<uint32_t>(out->num_insts > 0u ? out->num_insts : 1u);
      uint32_t* shared_cvt_views = nullptr;
      // Missing semantic evidence must never become a zero-use proof.
      if (!call_fp_ret_clobbered_x0 || !call_ret_proto_known || !call_ret_fp_mask ||
          !call_ret_has_gp || !call_ret_is_scalar_fp || !call_ret_is_void ||
          !call_has_gp_use_arr || !call_has_genuine_gp_use || !call_has_live_fp ||
          !gp_xfer_live_use || !live_non_ret || !live_work) return HEX_ERR_OOM;
      {
        uint32_t lw_head = 0u, lw_tail = 0u;
        auto push_live = [&](uint32_t id) {
          if (id >= out->num_insts) return;
          if ((live_non_ret[id >> 5u] >> (id & 31u)) & 1u) return;
          live_non_ret[id >> 5u] |= 1u << (id & 31u);
          live_work[lw_tail++] = id;
        };
        for (uint32_t i = 0u; i < out->num_insts; ++i) {
          const IrInst& ins = out->insts[i];
          if (!out->cfg.reachable_mask[ins.block] || ins.op == OP_NOP) continue;
          const bool is_neon_store = (ins.op == OP_NEON_INTRINSIC &&
              (ins.subop == 0xFEu || ins.subop == IR_NEON_ST_LANE || ins.subop == IR_NEON_ST_STRUCT_REG));
          if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW ||
              ins.op == OP_ATOMIC_CAS || ins.op == OP_SYS_INTRINSIC || is_neon_store ||
              ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
            push_live(i);
          }
        }
        for (uint32_t b = 0u; b < nb; ++b) {
          if (!out->cfg.reachable_mask[b]) continue;
          if (out->terms[b].op != TERM_RET && out->terms[b].val != kNoVal) {
            push_live(out->terms[b].val);
          }
        }
        while (lw_head < lw_tail) {
          const uint32_t id = live_work[lw_head++];
          const IrInst& ins = out->insts[id];
          if (ins.op == OP_CALL_CLOBBER) {
            if (ins.subop == CLOBBER_KEEP_LO64) push_live(ins.src1);
            continue;
          }
          if (visit_known_call_inputs(id, push_live)) continue;
          if (ins.op == OP_PHI && out->phi_args && ins.phi_off <= out->num_phi_args &&
              ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
            for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
              push_live(out->phi_args[ins.phi_off + k].val);
            }
          } else {
            push_live(ins.src0);
            push_live(ins.src1);
            push_live(ins.src2);
            if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
              push_live(static_cast<uint32_t>(ins.imm));
            }
            if ((ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) && out->call_args &&
                ins.call_arg_off <= out->num_call_args &&
                ins.call_arg_cnt <= out->num_call_args - ins.call_arg_off) {
              for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
                push_live(out->call_args[ins.call_arg_off + k]);
              }
            }
          }
        }
        for (uint32_t i = 0u; i < out->num_insts; ++i) {
          const IrInst& u = out->insts[i];
          if (!out->cfg.reachable_mask[u.block]) continue;
          if (((live_non_ret[i >> 5u] >> (i & 31u)) & 1u) == 0u) continue;
          if (((u.op == OP_FP_MOV && u.subop == FP_MOV_FROM_GP) ||
               u.op == OP_FP_UCVTF || u.op == OP_FP_SCVTF) &&
              u.src0 < out->num_insts) {
            gp_xfer_live_use[u.src0] = 1u;
          }
        }
        uint8_t* call_has_gp_use = call_has_gp_use_arr;
        // Values that reach some RET's X0 through COPY/PHI forwarding.
        uint32_t* ret_x0_flow = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
        if (!ret_x0_flow) return HEX_ERR_OOM;
        {
          uint32_t rf_head = 0u, rf_tail = 0u;
          auto push_rf = [&](uint32_t id) {
            if (id >= out->num_insts) return;
            if ((ret_x0_flow[id >> 5u] >> (id & 31u)) & 1u) return;
            ret_x0_flow[id >> 5u] |= 1u << (id & 31u);
            live_work[rf_tail++] = id;
          };
          for (uint32_t b = 0u; b < nb; ++b) {
            if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) push_rf(out->terms[b].val);
          }
          while (rf_head < rf_tail) {
            const IrInst& ins = out->insts[live_work[rf_head++]];
            if (ins.op == OP_COPY) {
              push_rf(ins.src0);
            } else if (ins.op == OP_PHI && out->phi_args && ins.phi_off <= out->num_phi_args &&
                       ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
              for (uint32_t k = 0u; k < ins.phi_cnt; ++k) push_rf(out->phi_args[ins.phi_off + k].val);
            }
          }
        }
        {
          // #10016: BL; FCVT S0,D0; RET versus a sibling returning 0.0f
          // (test_fp_return_from_ret_only_fcvt_and_consumed_gp_residue).
          // Follow *only* forwarding edges from V0. An FP operation somewhere
          // in the operand graph need not be a return. Gather all leaves before
          // pairing a conversion with an independent, same-width FP constant.
          // The worklist has one entry per SSA value, including cyclic PHIs.
          hex::ArenaScope roots_scope(arena);
          auto* seen = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words ? ret_words : 1u);
          if (!seen) return HEX_ERR_OOM;
          uint32_t count = 0u;
          auto push_root = [&](uint32_t id) {
            if (id >= out->num_insts) return;
            const uint32_t bit = 1u << (id & 31u);
            if (seen[id >> 5u] & bit) return;
            seen[id >> 5u] |= bit;
            live_work[count++] = id;
          };
          for (uint32_t b = 0u; b < nb; ++b) {
            if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) push_root(ret_vec[b]);
          }
          uint8_t width = 0u;
          bool independent = false, compatible = true;
          for (uint32_t j = 0u; j < count; ++j) {
            const uint32_t id = live_work[j];
            const IrInst& v = out->insts[id];
            if (v.op == OP_COPY) {
              push_root(v.src0);
              continue;
            }
            if (v.op == OP_PHI && out->phi_args && v.phi_off <= out->num_phi_args &&
                v.phi_cnt <= out->num_phi_args - v.phi_off) {
              for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
                const PhiArg& arm = out->phi_args[v.phi_off + k];
                if (arm.pred_blk < nb && out->cfg.reachable_mask[arm.pred_blk]) push_root(arm.val);
              }
              continue;
            }
            if (v.reg_class != REG_CLASS_VEC || (v.width != 32u && v.width != 64u) ||
                (v.vec_subview != VEC_SUB_S && v.vec_subview != VEC_SUB_D) ||
                (width && width != v.width) ||
                ((live_non_ret[id >> 5u] >> (id & 31u)) & 1u)) {
              compatible = false;
              break;
            }
            width = v.width;
            if (v.op == OP_FP_MOV && (v.subop == FP_MOV_IMM ||
                (v.subop == FP_MOV_FROM_GP && v.src0 < out->num_insts &&
                 out->insts[v.src0].op == OP_CONST))) {
              independent = true;
            } else if (v.op != OP_FP_CVT || (v.imm != 32u && v.imm != 64u) || v.imm == v.width) {
              compatible = false;
              break;
            }
          }
          if (compatible && independent && !eff_opts.is_swift_abi) {
            for (uint32_t j = 0u; j < count; ++j) {
              const IrInst& v = out->insts[live_work[j]];
              if (v.op != OP_FP_CVT || v.src0 >= out->num_insts) continue;
              const IrInst& src = out->insts[v.src0];
              if (src.op == OP_CALL_CLOBBER && src.subop == CLOBBER_FULL &&
                  src.reg_class == REG_CLASS_VEC && src.imm == 0u && src.src0 < out->num_insts) {
                call_has_live_fp[src.src0] = kRetOnlyCvt;
              }
            }
          }
          // Companion proof for explicit return-only `fmov d8, d0; ...; fmov d0, d8; ret`
          // where an unprototyped call's V0 clobber is explicitly moved via a return-only
          // OP_FP_MOV(FP_MOV_REG) and merged with independent same-width scalar FP defs
          // (no entry OP_PARAM(v0) passthrough, no entry OP_PARAM(x0) reaching RET).
          if (!eff_opts.is_swift_abi &&
              eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE) {
            bool any_ret_param_x0 = false;
            for (uint32_t i = 0u; i < out->num_insts; ++i) {
              if (((ret_x0_flow[i >> 5u] >> (i & 31u)) & 1u) != 0u &&
                  out->insts[i].op == OP_PARAM && out->insts[i].reg_class == REG_CLASS_GP &&
                  out->insts[i].imm == 0u) {
                any_ret_param_x0 = true;
                break;
              }
            }
            if (!any_ret_param_x0) {
              hex::ArenaScope fm_scope(arena);
              uint8_t* fm_seen = hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts ? out->num_insts : 1u);
              struct FmNode { uint32_t id; bool via_fmov; };
              FmNode* fm_q = arena.alloc<FmNode>(out->num_insts ? out->num_insts * 2u : 2u);
              if (fm_seen && fm_q) {
                uint32_t fm_cnt = 0u;
                auto push_fm = [&](uint32_t id, bool via_fmov) {
                  if (id >= out->num_insts) return;
                  const uint8_t bit = via_fmov ? 2u : 1u;
                  if ((fm_seen[id] & bit) != 0u) return;
                  fm_seen[id] |= bit;
                  fm_q[fm_cnt++] = FmNode{id, via_fmov};
                };
                for (uint32_t b = 0u; b < nb; ++b) {
                  if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) {
                    push_fm(ret_vec[b], false);
                  }
                }
                uint8_t fm_w = 0u;
                bool fm_ok = fm_cnt > 0u;
                bool fm_indep = false;
                bool fm_has_clob = false;
                for (uint32_t j = 0u; j < fm_cnt && fm_ok; ++j) {
                  const uint32_t id = fm_q[j].id;
                  const bool via_fmov = fm_q[j].via_fmov;
                  const IrInst& v = out->insts[id];
                  if (v.op == OP_COPY) {
                    push_fm(v.src0, via_fmov);
                    continue;
                  }
                  if (v.op == OP_PHI && out->phi_args && v.phi_off <= out->num_phi_args &&
                      v.phi_cnt <= out->num_phi_args - v.phi_off) {
                    for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
                      const PhiArg& arm = out->phi_args[v.phi_off + k];
                      if (arm.pred_blk < nb && out->cfg.reachable_mask[arm.pred_blk]) {
                        push_fm(arm.val, via_fmov);
                      }
                    }
                    continue;
                  }
                  if (v.op == OP_FP_MOV && v.subop == FP_MOV_REG &&
                      v.reg_class == REG_CLASS_VEC && (v.width == 32u || v.width == 64u) &&
                      (v.vec_subview == VEC_SUB_S || v.vec_subview == VEC_SUB_D) &&
                      ((live_non_ret[id >> 5u] >> (id & 31u)) & 1u) == 0u &&
                      (fm_w == 0u || fm_w == v.width)) {
                    fm_w = v.width;
                    push_fm(v.src0, true);
                    continue;
                  }
                  if (v.op == OP_CALL_CLOBBER) {
                    if (v.subop == CLOBBER_KEEP_LO64 && v.reg_class == REG_CLASS_VEC) {
                      push_fm(v.src1, via_fmov);
                      continue;
                    }
                    if (via_fmov && v.subop == CLOBBER_FULL && v.reg_class == REG_CLASS_VEC &&
                        v.imm == 0u && v.src0 < out->num_insts) {
                      fm_has_clob = true;
                      continue;
                    }
                    fm_ok = false;
                    break;
                  }
                  if (v.op == OP_PARAM || v.reg_class != REG_CLASS_VEC ||
                      (v.width != 32u && v.width != 64u) ||
                      (v.vec_subview != VEC_SUB_S && v.vec_subview != VEC_SUB_D) ||
                      (fm_w != 0u && fm_w != v.width)) {
                    fm_ok = false;
                    break;
                  }
                  fm_w = v.width;
                  const bool is_ret_only = ((live_non_ret[id >> 5u] >> (id & 31u)) & 1u) == 0u;
                  if (v.op == OP_FP_MOV && (v.subop == FP_MOV_IMM ||
                      (v.subop == FP_MOV_FROM_GP && v.src0 < out->num_insts &&
                       out->insts[v.src0].op == OP_CONST))) {
                    if (is_ret_only) fm_indep = true;
                  } else if (v.op == OP_MEM_LOAD || is_scalar_fp_compute(v.op)) {
                    if (is_ret_only) fm_indep = true;
                  } else {
                    fm_ok = false;
                    break;
                  }
                }
                if (fm_ok && fm_indep && fm_has_clob) {
                  for (uint32_t j = 0u; j < fm_cnt; ++j) {
                    if (!fm_q[j].via_fmov) continue;
                    const IrInst& v = out->insts[fm_q[j].id];
                    if (v.op == OP_CALL_CLOBBER && v.subop == CLOBBER_FULL &&
                        v.reg_class == REG_CLASS_VEC && v.imm == 0u && v.src0 < out->num_insts) {
                      call_has_live_fp[v.src0] = 1u;
                    }
                  }
                }
              }
            }
          }
        }
        {
          // Reuse the finished worklist. Record a single scalar input width
          // for the new shared-RET proof only. OR-ing 32 and 64 marks a
          // conflict; bit 0 means a use whose width is not established.
          if (eff_opts.check_executable_return_abi) {
            shared_cvt_views = live_work;
            for (uint32_t i = 0u; i < out->num_insts; ++i) shared_cvt_views[i] = 0u;
          }
          for (uint32_t i = 0u; i < out->num_insts; ++i) {
            const IrInst& u = out->insts[i];
            if (!out->cfg.reachable_mask[u.block] || u.op == OP_NOP) continue;
            if (u.op == OP_CALL_CLOBBER) {
              if (u.src0 < out->num_insts && u.subop == CLOBBER_FULL) {
                const bool cl_live = (((live_non_ret[i >> 5u] >> (i & 31u)) & 1u) != 0u);
                if (cl_live && u.reg_class == REG_CLASS_VEC && u.imm <= 3u) {
                  call_has_live_fp[u.src0] = 1u;
                }
                if (cl_live &&
                    u.reg_class == REG_CLASS_GP && u.imm >= 1u && u.imm <= 3u) {
                  call_has_gp_use[u.src0] = 1u;
                }
              }
              continue;
            }
            // Only live non-RET consumers provide independent evidence that a
            // callee returned in the GP bank (dead pre-DCE instructions and
            // return-only COPY/PHI forwarding must not fabricate GP use).
            const bool live_consumer = (((live_non_ret[i >> 5u] >> (i & 31u)) & 1u) != 0u);
            auto mark_direct = [&](uint32_t id, uint32_t at_blk) {
              call_has_genuine_gp_use[id] |=
                  static_cast<uint8_t>(out->insts[id].block == at_blk ? 3u : 1u);
            };
            if (!live_consumer) {
              // Guard (PR #10016 review round 3 F4, regression
              // test_ir_decompile_native test_t1_resolves_gp_join_with_compare_only_d0):
              // in `long D1(long c,double*pd){ if(*pd>0.5) return c; return c*gl(1); }`
              // the `mul x0,x8,x19` reading gl's X0 feeds only the RET. It is
              // still a real read: were D1 returning in D0, that mul would be
              // dead code computing on a garbage X0. Only a computing
              // instruction counts; COPY/PHI forwarding to the RET, calls
              // and clobber placeholders never do.
              if (((ret_x0_flow[i >> 5u] >> (i & 31u)) & 1u) != 0u &&
                  u.reg_class == REG_CLASS_GP &&
                  u.op != OP_COPY && u.op != OP_PHI && u.op != OP_CALL &&
                  u.op != OP_ICALL && u.op != OP_TAILCALL && u.op != OP_PARAM) {
                if (u.src0 < out->num_insts) mark_direct(u.src0, u.block);
                if (u.src1 < out->num_insts) mark_direct(u.src1, u.block);
                if (u.src2 < out->num_insts) mark_direct(u.src2, u.block);
              }
              continue;
            }
            if (visit_known_call_inputs(i, [&](uint32_t id) {
                  if (id < out->num_insts) {
                    call_has_gp_use[id] = 1u;
                    if (shared_cvt_views) shared_cvt_views[id] |= 1u;
                    mark_direct(id, u.block);
                  }
                })) continue;
            // Forwarding (COPY/PHI) only moves the value toward its real
            // consumer, which may itself be an unprototyped call argument.
            const bool is_call_use = u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL ||
                                     u.op == OP_COPY || u.op == OP_PHI;
            auto mark_use = [&](uint32_t id) {
              if (id >= out->num_insts) return;
              call_has_gp_use[id] = 1u;
              if (shared_cvt_views) {
                shared_cvt_views[id] |= u.op == OP_MEM_STORE && u.src1 == id
                                           ? static_cast<uint32_t>(u.mem_bytes) * 8u : 1u;
              }
              if (!is_call_use) mark_direct(id, u.block);
            };
            mark_use(u.src0);
            mark_use(u.src1);
            mark_use(u.src2);
            // An indirect call's target is a real read of that value.
            if (u.op == OP_ICALL && u.src0 < out->num_insts) mark_direct(u.src0, u.block);
            if (u.op == OP_PHI && out->phi_args && u.phi_off <= out->num_phi_args &&
                u.phi_cnt <= out->num_phi_args - u.phi_off) {
              for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
                mark_use(out->phi_args[u.phi_off + k].val);
              }
            }
            if ((u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) && out->call_args &&
                u.call_arg_off <= out->num_call_args &&
                u.call_arg_cnt <= out->num_call_args - u.call_arg_off) {
              for (uint32_t k = 0u; k < u.call_arg_cnt; ++k) {
                const uint32_t av = out->call_args[u.call_arg_off + k];
                if (av < out->num_insts) {
                  call_has_gp_use[av] = 1u;
                  if (shared_cvt_views) shared_cvt_views[av] |= 1u;
                }
              }
            }
          }
          for (uint32_t tb = 0u; tb < nb; ++tb) {
            if (out->cfg.reachable_mask[tb] && out->terms[tb].op != TERM_RET &&
                out->terms[tb].val < out->num_insts) {
              const uint32_t tv = out->terms[tb].val;
              call_has_gp_use[tv] = 1u;
              call_has_genuine_gp_use[tv] |= static_cast<uint8_t>(out->insts[tv].block == tb ? 3u : 1u);
            }
          }
          // A COPY forwards a read of its result to its source: the source
          // is then read on some path (and in its own block when the copy
          // and its read both are). A PHI forwards only a read every entry
          // to its block performs: a read reached on just some paths out of
          // the join may never follow a given incoming edge.
          for (bool changed = true; changed;) {
            changed = false;
            for (uint32_t i = out->num_insts; i-- > 0u;) {
              const IrInst& u = out->insts[i];
              const uint8_t ui = call_has_genuine_gp_use[i];
              if (ui == 0u || !out->cfg.reachable_mask[u.block]) continue;
              auto mark = [&](uint32_t id, uint8_t bits) {
                if (id >= out->num_insts) return;
                const uint8_t nv = static_cast<uint8_t>(call_has_genuine_gp_use[id] | bits);
                if (nv != call_has_genuine_gp_use[id]) {
                  call_has_genuine_gp_use[id] = nv;
                  changed = true;
                }
              };
              if (u.op == OP_COPY) {
                const bool same = u.src0 < out->num_insts && out->insts[u.src0].block == u.block;
                mark(u.src0, static_cast<uint8_t>(((ui & 2u) != 0u && same) ? 3u : 1u));
              } else if (u.op == OP_PHI && (ui & 2u) != 0u && out->phi_args &&
                         u.phi_off <= out->num_phi_args &&
                         u.phi_cnt <= out->num_phi_args - u.phi_off) {
                for (uint32_t k = 0u; k < u.phi_cnt; ++k) mark(out->phi_args[u.phi_off + k].val, 1u);
              }
            }
          }
          for (uint32_t i = 0u; i < out->num_insts; ++i) {
            const IrInst& ci = out->insts[i];
            if (ci.op != OP_CALL && ci.op != OP_ICALL) continue;
            const bool forwards_x0 = (ret_x0_flow[i >> 5u] >> (i & 31u)) & 1u;
            if (out->call_arg_roots_v2 != nullptr) {
              SsaBuildOptions::SsaCallArgRootInfo info{};
              const uint64_t target = (ci.op == OP_CALL) ? ci.imm : 0ULL;
              const bool resolved = out->call_arg_roots_v2(out->call_arg_roots_user, i, target, &info);
              if (forwards_x0 && resolved && info.ret_proto_known)
                conflicting_return_source = true;
              if (resolved && info.proto_inferred && shared_cvt_views) {
                // The backend binds a guessed prototype too. Use it only to
                // veto incompatible reads, never to establish a return bank.
                shared_cvt_views[i] = info.ret_fp_bits ? info.ret_fp_bits : 1u;
              }
              if (resolved && info.ret_proto_known) {
                call_ret_proto_known[i] = 1u;
                const uint64_t fp_ret_mask =
                    (info.ret_reg_mask >> SsaBuildOptions::kCallArgRootVecShift) & 0xFFULL;
                if (call_ret_fp_mask) {
                  call_ret_fp_mask[i] = static_cast<uint8_t>(fp_ret_mask);
                }
                const bool has_fp_ret = (fp_ret_mask & 0xFULL) != 0ULL;
                const bool has_gp_ret = (info.ret_reg_mask & 1ULL) != 0ULL;
                if (call_ret_has_gp) {
                  call_ret_has_gp[i] = has_gp_ret ? 1u : 0u;
                }
                if (has_fp_ret && !has_gp_ret && call_has_gp_use[i] == 0u) {
                  call_fp_ret_clobbered_x0[i] = 1u;
                }
                if (fp_ret_mask == 1ULL && !has_gp_ret &&
                    (info.ret_fp_bits == 32u || info.ret_fp_bits == 64u)) {
                  call_ret_is_scalar_fp[i] = 1u;
                }
                if (info.ret_is_void) {
                  call_ret_is_void[i] = 1u;
                }
                continue;
              }
            }
            if (!eff_opts.is_swift_abi && call_has_live_fp[i] != 0u && call_has_gp_use[i] == 0u) {
              call_fp_ret_clobbered_x0[i] = 1u;
              if (forwards_x0) {
                if (call_has_live_fp[i] == kRetOnlyCvt) has_gp_cvt_alternative = true;
                else conflicting_return_source = true;
              }
            }
          }
        }
      }
      // #10016, review 4922437531, test_selector_dispatch_does_not_share_return_bank:
      // a second BL may return D0 even if X0 from the first was tested (e.g.
      // an unnamed objc_msgSend with a different selector). Require a resolved
      // ordinary target, not just equal addresses. Keep local reads and explicit
      // prototypes independent of this inference; never share Swift mixed banks.
      constexpr uint8_t kSameTargetGp = 4u;
      if (!eff_opts.is_swift_abi && eff_opts.can_share_direct_return_bank && out->num_call_snaps > 1u) {
        hex::ArenaScope scope(arena);
        enum : uint8_t { gp = 1u, conflict = 2u, checked_gp = 4u };
        hex::OrderedMap<uint64_t, uint8_t> banks(&arena);
        if (!banks.reserve(out->num_call_snaps)) return HEX_ERR_OOM;
        for (uint32_t n = 0u; n < out->num_call_snaps; ++n) {
          const uint32_t id = out->call_snaps[n].call_inst;
          if (id >= out->num_insts) continue;
          const IrInst& call = out->insts[id];
          if (call.op != OP_CALL || !out->cfg.reachable_mask[call.block]) continue;
          const bool incompatible = call_has_live_fp[id] ||
              (call_ret_proto_known[id] && (!call_ret_has_gp[id] || call_ret_fp_mask[id]));
          if (!incompatible && !call_has_genuine_gp_use[id]) continue;
          const uint8_t observed = incompatible ? conflict : gp;
          if (auto* prior = banks.find(call.imm)) *prior |= observed;
          else if (!banks.set(call.imm, observed)) return HEX_ERR_OOM;
        }
        for (uint32_t n = 0u; n < out->num_call_snaps; ++n) {
          const uint32_t id = out->call_snaps[n].call_inst;
          if (id >= out->num_insts || call_ret_proto_known[id] || call_has_genuine_gp_use[id]) continue;
          const IrInst& call = out->insts[id];
          if (call.op != OP_CALL || !out->cfg.reachable_mask[call.block]) continue;
          auto* bank = banks.find(call.imm);
          if (!bank) continue;
          if (*bank == gp) {
            *bank = eff_opts.can_share_direct_return_bank(eff_opts.direct_return_bank_user, call.imm)
                        ? checked_gp : conflict;
          }
          if (*bank == checked_gp) call_has_genuine_gp_use[id] |= kSameTargetGp;
        }
      }
      auto uses_call_fp_clobber = [&](uint32_t root, uint32_t cid) -> bool {
        // COPY/PHI forwarding alone also exists for unused volatile SIMD
        // registers in ordinary GP-returning functions. Require an actual
        // value-consuming operation on the path from RET to the clobber.
        if (root >= out->num_insts) return false;
        hex::ArenaScope clob_scope(arena);
        const uint32_t n = out->num_insts;
        uint8_t* seen = hex::arena_alloc_zeroed<uint8_t>(arena, n);
        struct FpPath { uint32_t id; bool consumed; };
        FpPath* walk = arena.alloc<FpPath>(n * 2u);
        if (!seen || !walk) return true;
        uint32_t count = 0u;
        seen[root] = 1u;
        walk[count++] = FpPath{root, false};
        for (uint32_t j = 0u; j < count; ++j) {
          const uint32_t id = walk[j].id;
          const IrInst& ins = out->insts[id];
          if (ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_FULL &&
              ins.reg_class == REG_CLASS_VEC && ins.imm <= 3u && ins.src0 == cid) {
            if (walk[j].consumed) return true;
            continue;
          }
          if (ins.op == OP_CALL_CLOBBER) continue;
          const bool consumed = walk[j].consumed || (ins.op != OP_COPY && ins.op != OP_PHI);
          const uint8_t bit = consumed ? 2u : 1u;
          auto push_u = [&](uint32_t v) {
            if (v >= n) return;
            if ((seen[v] & bit) != 0u) return;
            seen[v] |= bit;
            walk[count++] = FpPath{v, consumed};
          };
          if (ins.op == OP_PHI && out->phi_args && ins.phi_cnt > 0u &&
              ins.phi_off <= out->num_phi_args && ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
            for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
              push_u(out->phi_args[ins.phi_off + k].val);
            }
          } else {
            push_u(ins.src0);
            push_u(ins.src1);
            push_u(ins.src2);
          }
        }
        return false;
      };
      // A D0-only join after a call can merge the untouched callee result
      // with an explicit scalar definition while X0 remains one SSA value.
      // Unlike a join of unused clobbers, this is competing return evidence.
      auto fp_join_has_explicit_alternative = [&](uint32_t root, uint32_t cid) -> bool {
        if (root == kNoVal || root >= out->num_insts) return false;
        hex::ArenaScope fja_scope(arena);
        const uint32_t n = out->num_insts;
        uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(arena, (n + 31u) / 32u);
        uint32_t* walk = arena.alloc<uint32_t>(n);
        if (!seen || !walk) return true;
        uint32_t count = 0u;
        auto push = [&](uint32_t arg) {
          if (arg == kNoVal || arg >= n) return;
          if ((seen[arg >> 5u] >> (arg & 31u)) & 1u) return;
          seen[arg >> 5u] |= 1u << (arg & 31u);
          walk[count++] = arg;
        };
        push(root);
        bool saw_phi = false, saw_call = false, saw_scalar = false;
        for (uint32_t j = 0u; j < count; ++j) {
          const uint32_t id = walk[j];
          const IrInst& v = out->insts[id];
          if (v.op == OP_COPY) { push(v.src0); continue; }
          if (v.op == OP_PHI) {
            saw_phi = true;
            if (!out->phi_args || v.phi_off > out->num_phi_args ||
                v.phi_cnt > out->num_phi_args - v.phi_off) return true;
            for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
              const PhiArg& arm = out->phi_args[v.phi_off + k];
              if (arm.pred_blk >= nb) return true;
              if (out->cfg.reachable_mask[arm.pred_blk]) push(arm.val);
            }
            continue;
          }
          if (v.op == OP_CALL_CLOBBER) {
            if (v.subop == CLOBBER_FULL && v.reg_class == REG_CLASS_VEC &&
                v.imm == 0u && v.src0 == cid) saw_call = true;
            continue;
          }
          if (v.op != OP_PARAM && v.reg_class == REG_CLASS_VEC &&
              (v.vec_subview == VEC_SUB_S || v.vec_subview == VEC_SUB_D) &&
              (v.width == 32u || v.width == 64u) &&
              (non_ret_used[id >> 5u] & (1u << (id & 31u))) == 0u) saw_scalar = true;
        }
        return saw_phi && saw_call && saw_scalar;
      };
      // Classify the return-only COPY/PHI graph before discarding either
      // architectural return bank. Unknown or mixed call-return evidence
      // must not be hidden by a shared epilogue.
      // A V1-V3 value computed for nothing but a return (e.g. the second
      // double of an HFA) is FP-result evidence the X0/D0 pairs miss.
      // Function-wide; computed on first use.
      // Guard (PR #10016, regression test_ir_ssa_call_abi_native "HFA:
      // struct P { double x, y; } f(long c, double x)"): an opaque join next to
      // `fmov d1, #2.0; ret` was published as a GP result; expected: ambiguous.
      int8_t hi_fp_def_cache = -1;
      auto unconsumed_hi_fp_def_reaches_ret = [&]() -> bool {
        if (hi_fp_def_cache >= 0) return hi_fp_def_cache != 0;
        hi_fp_def_cache = 1;
        hex::ArenaScope hi_scope(arena);
        const uint32_t n = out->num_insts > 0u ? out->num_insts : 1u;
        uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(arena, (n + 31u) / 32u);
        uint32_t* work = arena.alloc<uint32_t>(n);
        if (!seen || !work) return true;
        uint32_t tail = 0u;
        bool malformed = false;
        auto add = [&](uint32_t v) {
          if (v == kNoVal) return;
          if (v >= out->num_insts) { malformed = true; return; }
          if ((seen[v >> 5u] >> (v & 31u)) & 1u) return;
          seen[v >> 5u] |= 1u << (v & 31u);
          work[tail++] = v;
        };
        for (uint32_t rb = 0u; rb < nb; ++rb) {
          if (!out->cfg.reachable_mask[rb] || out->terms[rb].op != TERM_RET) continue;
          for (uint32_t k = 0u; k < 3u; ++k) add(ret_vec_hi[rb * 3u + k]);
        }
        for (uint32_t head = 0u; head < tail && !malformed; ++head) {
          const uint32_t id = work[head];
          const IrInst& ins = out->insts[id];
          if (ins.op == OP_COPY) {
            add(ins.src0);
            continue;
          }
          if (ins.op == OP_PHI) {
            if (!out->phi_args || ins.phi_off > out->num_phi_args ||
                ins.phi_cnt > out->num_phi_args - ins.phi_off) return true;
            for (uint32_t m = 0u; m < ins.phi_cnt; ++m) {
              const PhiArg& pa = out->phi_args[ins.phi_off + m];
              if (pa.pred_blk >= nb) return true;
              if (out->cfg.reachable_mask[pa.pred_blk]) add(pa.val);
            }
            continue;
          }
          if (ins.op == OP_PARAM || ins.reg_class != REG_CLASS_VEC) continue;
          if (ins.op == OP_CALL_CLOBBER) {
            if (ins.src0 < out->num_insts && call_ret_proto_known && call_ret_fp_mask &&
                call_ret_proto_known[ins.src0] != 0u && ins.imm < 8u &&
                ((call_ret_fp_mask[ins.src0] >> ins.imm) & 1u) != 0u) return true;
            continue;
          }
          // Reaching a store, call or branch (through PHIs too): local FP
          // scratch rather than a result-only definition.
          if (((live_non_ret[id >> 5u] >> (id & 31u)) & 1u) == 0u) return true;
        }
        if (malformed) return true;
        hi_fp_def_cache = 0;
        return false;
      };
      // BUG-3: Direct forwarding of an unprototyped call passed an explicit
      // scalar FP argument (compute, load, or FP PHI) leaves both X0 and D0
      // untouched from `cid` at RET -> genuinely ambiguous, fail closed.
      // Exclude 32/64-bit FP/SIMD memory loads already consumed as OP_MEM_STORE
      // value operands without any FP/SIMD arithmetic or known-FP-call use
      // (scratch data copy, e.g. `ldr d0, [x0, #8]; str d0, [sp, #16]; bl foo`).
      auto is_copy_only_fp_load = [&](uint32_t load_id) -> bool {
        bool stored = false;
        for (uint32_t ui = 0u; ui < out->num_insts; ++ui) {
          const IrInst& u = out->insts[ui];
          if (!out->cfg.reachable_mask[u.block] || u.op == OP_NOP || u.op == OP_COPY ||
              u.op == OP_PHI || u.op == OP_CALL_CLOBBER) {
            continue;
          }
          auto matches_load = [&](uint32_t v) -> bool {
            for (uint32_t hop = 0u; v < out->num_insts && hop < 64u; ++hop) {
              if (v == load_id) return true;
              if (out->insts[v].op != OP_COPY) break;
              v = out->insts[v].src0;
            }
            return false;
          };
          if (u.op == OP_MEM_STORE && matches_load(u.src1)) {
            stored = true;
            continue;
          }
          if (u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) {
            // PR #10016: the known argument mask identifies roots, not
            // individual incoming SSA values. A saved LDR D0 reaching
            // a real D0 argument through a PHI is not a copy-only load.
            // See test_c2_c3_agiw_regressions, known-argument PHI control.
            auto known_arg_may_use_load = [&](uint32_t root) -> bool {
              if (root >= out->num_insts) return true;
              hex::ArenaScope ka_scope(arena);
              const uint32_t n = out->num_insts;
              uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(arena, (n + 31u) / 32u);
              uint32_t* walk = arena.alloc<uint32_t>(n);
              if (!seen || !walk) return true;
              uint32_t cnt = 0u;
              auto add = [&](uint32_t v) -> bool {
                if (v >= n) return false;
                if ((seen[v >> 5u] >> (v & 31u)) & 1u) return true;
                seen[v >> 5u] |= 1u << (v & 31u);
                walk[cnt++] = v;
                return true;
              };
              add(root);
              for (uint32_t j = 0u; j < cnt; ++j) {
                const uint32_t v = walk[j];
                if (v == load_id) return true;
                const IrInst& def = out->insts[v];
                if (def.op == OP_COPY) {
                  if (!add(def.src0)) return true;
                } else if (def.op == OP_PHI) {
                  if (!out->phi_args || def.phi_cnt == 0u ||
                      def.phi_off > out->num_phi_args ||
                      def.phi_cnt > out->num_phi_args - def.phi_off)
                    return true;
                  for (uint32_t k = 0u; k < def.phi_cnt; ++k) {
                    const PhiArg& arm = out->phi_args[def.phi_off + k];
                    if (arm.pred_blk >= nb) return true;
                    if (out->cfg.reachable_mask[arm.pred_blk] && !add(arm.val)) return true;
                  }
                }
              }
              return false;
            };
            bool known_fp_arg = false;
            if (visit_known_call_inputs(ui, [&](uint32_t v) {
                  if (known_arg_may_use_load(v)) known_fp_arg = true;
                }, false)) {
              if (known_fp_arg) return false;
              continue;
            }
            // Guard (PR #10016 review thread 4848150430, regression
            // test_ir_ssa_call_abi_native test_c2_c3_agiw_regressions
            // [NEG-C3-3]): a store does not consume D0. In
            // `ldr d0, [x0, #8]; str d0, [x1, #8]; bl foo; ret` an
            // unprototyped foo may be `double foo(double)` taking the load
            // and returning in D0, so the load is still an FP argument
            // candidate wherever it reaches V0-V7 (directly or through a
            // PHI) at a call with no known prototype.
            if (snap_by_inst && snap_by_inst[ui] != 0u) {
              const SsaCallRegSnapshot& sn = out->call_snaps[snap_by_inst[ui] - 1u];
              hex::ArenaScope sn_scope(arena);
              const uint32_t n = out->num_insts;
              const size_t seen_words = (n + 31u) / 32u;
              uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(arena, seen_words ? seen_words : 1u);
              uint32_t* walk = arena.alloc<uint32_t>(n ? n : 1u);
              if (!seen || !walk) return false;
              uint32_t cnt = 0u;
              auto add_sn = [&](uint32_t v) {
                if (v >= n) return;
                if ((seen[v >> 5u] >> (v & 31u)) & 1u) return;
                seen[v >> 5u] |= 1u << (v & 31u);
                walk[cnt++] = v;
              };
              for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r) add_sn(sn.vec[r]);
              for (uint32_t j = 0u; j < cnt; ++j) {
                uint32_t v = walk[j];
                for (uint32_t hop = 0u; v < n && hop < 64u; ++hop) {
                  if (v == load_id) return false;
                  if (out->insts[v].op != OP_COPY) break;
                  v = out->insts[v].src0;
                }
                if (v >= n || out->insts[v].op != OP_PHI) continue;
                const IrInst& ph = out->insts[v];
                if (!out->phi_args || ph.phi_off > out->num_phi_args ||
                    ph.phi_cnt > out->num_phi_args - ph.phi_off) {
                  return false;
                }
                for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
                  const PhiArg& arm = out->phi_args[ph.phi_off + k];
                  if (arm.pred_blk >= nb) return false;
                  if (out->cfg.reachable_mask[arm.pred_blk]) add_sn(arm.val);
                }
              }
            } else {
              return false;
            }
            continue;
          }
          if (matches_load(u.src0) || matches_load(u.src1) || matches_load(u.src2)) {
            return false;
          }
        }
        return stored;
      };
      auto call_forwards_d0_with_explicit_fp_arg = [&](uint32_t rv, uint32_t cid,
                                                      bool* inspected = nullptr) -> bool {
        if (cid < out->num_insts && (call_has_genuine_gp_use[cid] & kSameTargetGp)) return false;
        if (eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::NONE) return false;
        for (uint32_t hop = 0u; rv < out->num_insts && hop < 64u; ++hop) {
          if (out->insts[rv].op != OP_COPY) break;
          rv = out->insts[rv].src0;
        }
        if (rv >= out->num_insts) return false;
        const IrInst& cl = out->insts[rv];
        if (cl.op != OP_CALL_CLOBBER || cl.subop != CLOBBER_FULL ||
            cl.reg_class != REG_CLASS_VEC || cl.imm != 0u || cl.src0 != cid) {
          return false;
        }
        if (!out->call_snaps || out->num_call_snaps == 0u) return false;
        auto is_explicit_scalar_fp_def = [&](uint32_t root_id) -> bool {
          if (root_id >= out->num_insts) return false;
          hex::ArenaScope efp_scope(arena);
          const uint32_t n = out->num_insts;
          uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(arena, (n + 31u) / 32u);
          uint32_t* walk = arena.alloc<uint32_t>(n);
          if (!seen || !walk) return true;
          uint32_t cnt = 0u;
          auto add_efp = [&](uint32_t v) {
            if (v >= n) return;
            if ((seen[v >> 5u] >> (v & 31u)) & 1u) return;
            seen[v >> 5u] |= 1u << (v & 31u);
            walk[cnt++] = v;
          };
          add_efp(root_id);
          for (uint32_t j = 0u; j < cnt; ++j) {
            uint32_t id = walk[j];
            for (uint32_t hop = 0u; id < n && hop < 64u; ++hop) {
              if (out->insts[id].op != OP_COPY) break;
              id = out->insts[id].src0;
            }
            if (id >= n) continue;
            const IrInst& ai = out->insts[id];
            if (ai.op == OP_PARAM || ai.op == OP_CALL_CLOBBER) continue;
            if (ai.op == OP_PHI) {
              if (!out->phi_args || ai.phi_cnt == 0u ||
                  ai.phi_off > out->num_phi_args ||
                  ai.phi_cnt > out->num_phi_args - ai.phi_off) {
                return true;
              }
              for (uint32_t k = 0u; k < ai.phi_cnt; ++k) {
                const PhiArg& arm = out->phi_args[ai.phi_off + k];
                if (arm.pred_blk >= nb) return true;
                if (out->cfg.reachable_mask[arm.pred_blk]) add_efp(arm.val);
              }
              continue;
            }
            if (ai.reg_class != REG_CLASS_VEC) continue;
            if (ai.op == OP_MEM_LOAD) {
              if ((ai.mem_flags & IR_MEM_FP_SIMD) != 0u &&
                  (ai.mem_bytes == 4u || ai.mem_bytes == 8u || ai.mem_bytes == 16u) &&
                  !is_copy_only_fp_load(id)) {
                return true;
              }
              continue;
            }
            if ((ai.vec_subview == VEC_SUB_S || ai.vec_subview == VEC_SUB_D) &&
                (ai.width == 32u || ai.width == 64u) &&
                (ai.vec_arrangement == ARR_NONE || ai.vec_arrangement == ARR_1D) &&
                (is_scalar_fp_compute(ai.op) || ai.op == OP_FP_MOV || ai.op == OP_FP_CVT ||
                 ai.op == OP_FP_SCVTF || ai.op == OP_FP_UCVTF || ai.op == OP_FP_SELECT ||
                 ai.op == OP_FP_MAX || ai.op == OP_FP_MIN || ai.op == OP_FP_MAXNM ||
                 ai.op == OP_FP_MINNM || ai.op == OP_FP_RINT ||
                 // Guard (PR #10016 adversarial review round 1, regression
                 // test_ir_ssa_call_abi_native
                 // test_scalar_neon_fp_arg_keeps_forward_ambiguous): a scalar
                 // S/D result of a NEON op (`mov d0, v1.d[1]`, `dup d0,
                 // v1.d[0]`, `fmul d0, d1, v2.d[1]`) is an explicit FP
                 // argument as much as an fadd. `double g(float64x2_t v)
                 // { return foo(vgetq_lane_f64(v, 1)); }` was published as
                 // `int64_t g` returning foo's X0.
                 ai.op == OP_NEON_INTRINSIC)) {
              return true;
            }
            // Guard (PR #10016 adversarial review round 2, regression
            // test_ir_ssa_call_abi_native
            // test_scalar_neon_fp_arg_keeps_forward_ambiguous): a NEON
            // result of at most 64 bits in any arrangement (`uaddlv d0,
            // v0.4s`, `fadd v0.2s, ...`, `cnt v0.8b`, `addv s0, v0.4s`) is
            // passed as a double by the C backend's guessed-argument path,
            // so it is an explicit FP argument too. `double g(uint32x4_t v)
            // { return foo(vcreate_u64(vaddlvq_u32(v))); }` was published as
            // `int64_t g` returning foo's X0.
            // A full-width vector argument also leaves the callee's return
            // bank unknown. PR #10016: movi v0.2d, #0; bl foo; ret can
            // forward either X0 or D0. The argument width cannot resolve
            // that ambiguity; test_scalar_neon_fp_arg_keeps_forward_ambiguous.
            if (ai.op == OP_NEON_INTRINSIC && ai.width != 0u &&
                (ai.width <= 64u || ai.width == 128u)) {
              return true;
            }
          }
          return false;
        };
        uint64_t candidate_mask = 0xFFULL;
        if (out->call_arg_roots_v2 && cid < out->num_insts) {
          const IrInst& call = out->insts[cid];
          SsaBuildOptions::SsaCallArgRootInfo info{};
          const uint64_t target = call.op == OP_CALL ? call.imm : 0ULL;
          if (out->call_arg_roots_v2(out->call_arg_roots_user, cid, target, &info) &&
              info.proto_known && !info.is_variadic && !info.proto_inferred) {
            candidate_mask = (info.reg_mask >> SsaBuildOptions::kCallArgRootVecShift) & 0xFFULL;
          }
        }
        for (uint32_t sidx = 0u; sidx < out->num_call_snaps; ++sidx) {
          const SsaCallRegSnapshot& sn = out->call_snaps[sidx];
          if (sn.call_inst != cid) continue;
          if (inspected) *inspected = true;
          // Every eligible V0-V7 value is scanned. A call clobber in V0 does not show
          // that the callee takes no FP/SIMD argument: it can be an earlier
          // callee's double result passed on, as in `foo(bar(), 1.0)` ->
          // `bl bar; fmov d1, #1.0; bl foo; ret` (PR #10016 adversarial
          // review rounds 2 and 3; regression
          // test_scalar_neon_fp_arg_keeps_forward_ambiguous). AAPCS64
          // assigns V0 first, so an explicit FP value in V1 makes V0 an
          // argument too.
          for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r) {
            if ((candidate_mask & (1ULL << r)) != 0ULL &&
                is_explicit_scalar_fp_def(sn.vec[r])) return true;
          }
          break;
        }
        return false;
      };
      int8_t func_has_fp_op_cache = -1;
      auto func_has_fp_op = [&]() -> bool {
        if (func_has_fp_op_cache >= 0) return func_has_fp_op_cache != 0;
        for (uint32_t ii = 0u; ii < out->num_insts; ++ii) {
          const IrInst& ins = out->insts[ii];
          if (!out->cfg.reachable_mask[ins.block]) continue;
          if (is_scalar_fp_compute(ins.op) || ins.op == OP_FP_CMP || ins.op == OP_FP_MOV ||
              ins.op == OP_FP_MAX || ins.op == OP_FP_MIN || ins.op == OP_FP_MAXNM ||
              ins.op == OP_FP_MINNM || ins.op == OP_FP_RINT || ins.op == OP_FP_FCVTZS ||
              ins.op == OP_FP_FCVTZU) {
            func_has_fp_op_cache = 1;
            return true;
          }
        }
        func_has_fp_op_cache = 0;
        return false;
      };
      int8_t func_non_stack_se_cache = -1;
      auto func_has_non_stack_side_effect = [&]() -> bool {
        if (func_non_stack_se_cache >= 0) return func_non_stack_se_cache != 0;
        for (uint32_t ii = 0u; ii < out->num_insts; ++ii) {
          const IrInst& ins = out->insts[ii];
          if (!out->cfg.reachable_mask[ins.block]) continue;
          if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
            func_non_stack_se_cache = 1;
            return true;
          }
          if (ins.op == OP_MEM_STORE && (ins.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) == 0u) {
            bool is_sp = false;
            uint32_t a = ins.src0;
            for (uint32_t hop = 0u; hop < 8u && a < out->num_insts; ++hop) {
              if (out->insts[a].reg_class == REG_CLASS_SP) {
                is_sp = true;
                break;
              }
              if (out->insts[a].op == OP_COPY || out->insts[a].op == OP_ADD ||
                  out->insts[a].op == OP_SUB) {
                a = out->insts[a].src0;
              } else {
                break;
              }
            }
            if (!is_sp) {
              func_non_stack_se_cache = 1;
              return true;
            }
          }
        }
        func_non_stack_se_cache = 0;
        return false;
      };
      auto strip_copy = [&](uint32_t id) -> uint32_t {
        for (uint32_t hop = 0u; id != kNoVal && id < out->num_insts && hop < 64u; ++hop) {
          if (out->insts[id].op != OP_COPY) return id;
          id = out->insts[id].src0;
        }
        return kNoVal;
      };
      // A value used only to select a returned table entry differs from
      // one used by an observable store. Keep the former heuristic narrow:
      // no observable side effect (non-spill store/atomic/etc.) or post-call
      // may be reachable from `id`, `peer` must be reachable after `id`,
      // and `id` must feed a branch condition that selects distinct inputs
      // into a PHI contributing to `peer` (either a loaded table address/index
      // or a scalar FP compute over such a load; PR #10016 corpus 3018/3177/3091,
      // regression test_ir_decompile_native test_call_selects_fp_table_in_sibling_or_mul).
      auto call_selects_fp_result = [&](uint32_t id, uint32_t peer) -> bool {
        if (id >= out->num_insts || peer >= out->num_insts || !out->phi_args) return false;
        const auto& call = out->insts[id];
        const auto& pv = out->insts[peer];
        if (call.block >= nb || pv.block >= nb) return false;
        if (call.block == pv.block && peer <= id) return false;
        // Compute blocks reachable from `call.block` (strictly after `call.block`
        // for side-effecting calls; `call.block` itself is checked by instruction order).
        hex::ArenaScope sel_scope(arena);
        const size_t blk_words = (nb + 31u) / 32u;
        uint32_t* reach_after = hex::arena_alloc_zeroed<uint32_t>(arena, blk_words ? blk_words : 1u);
        uint32_t* bq = arena.alloc<uint32_t>(nb ? nb : 1u);
        if (!reach_after || !bq) return false;
        uint32_t bq_cnt = 0u;
        auto push_blk = [&](int32_t sb) {
          if (sb < 0 || static_cast<uint32_t>(sb) >= nb) return;
          const uint32_t u = static_cast<uint32_t>(sb);
          if (!out->cfg.reachable_mask[u]) return;
          if ((reach_after[u >> 5u] >> (u & 31u)) & 1u) return;
          reach_after[u >> 5u] |= 1u << (u & 31u);
          bq[bq_cnt++] = u;
        };
        auto enqueue_succs = [&](uint32_t blk) {
          const BlockTerm& bt = out->terms[blk];
          if (bt.op == TERM_SWITCH && out->switch_targets && out->switch_target_counts) {
            const uint32_t sc = out->switch_target_counts[blk];
            if (out->switch_targets[blk]) {
              for (uint32_t k = 0u; k < sc; ++k) push_blk(static_cast<int32_t>(out->switch_targets[blk][k].target_block));
            }
            if (out->switch_defaults) push_blk(out->switch_defaults[blk]);
          } else {
            push_blk(bt.succ_true);
            push_blk(bt.succ_false);
          }
        };
        enqueue_succs(call.block);
        for (uint32_t bi = 0u; bi < bq_cnt; ++bi) enqueue_succs(bq[bi]);
        const bool peer_reached = (pv.block == call.block) ||
            (((reach_after[pv.block >> 5u] >> (pv.block & 31u)) & 1u) != 0u);
        if (!peer_reached) return false;
        // Compute blocks reachable from call.block without crossing pv.block
        // so we can distinguish calls before/parallel to `peer` (forbidden)
        // from chained-stage calls strictly after `pv.block` (which overwrite
        // X0 on their own branch and are validated independently).
        uint32_t* reach_before_peer =
            hex::arena_alloc_zeroed<uint32_t>(arena, blk_words ? blk_words : 1u);
        uint32_t* bq2 = arena.alloc<uint32_t>(nb ? nb : 1u);
        if (!reach_before_peer || !bq2) return false;
        uint32_t bq2_cnt = 0u;
        auto push_bp = [&](int32_t sb) {
          if (sb < 0 || static_cast<uint32_t>(sb) >= nb) return;
          const uint32_t u = static_cast<uint32_t>(sb);
          if (u == pv.block || !out->cfg.reachable_mask[u]) return;
          if ((reach_before_peer[u >> 5u] >> (u & 31u)) & 1u) return;
          reach_before_peer[u >> 5u] |= 1u << (u & 31u);
          bq2[bq2_cnt++] = u;
        };
        auto enqueue_bp = [&](uint32_t blk) {
          const BlockTerm& bt = out->terms[blk];
          if (bt.op == TERM_SWITCH && out->switch_targets && out->switch_target_counts) {
            const uint32_t sc = out->switch_target_counts[blk];
            if (out->switch_targets[blk]) {
              for (uint32_t k = 0u; k < sc; ++k)
                push_bp(static_cast<int32_t>(out->switch_targets[blk][k].target_block));
            }
            if (out->switch_defaults) push_bp(out->switch_defaults[blk]);
          } else {
            push_bp(bt.succ_true);
            push_bp(bt.succ_false);
          }
        };
        if (call.block != pv.block) {
          enqueue_bp(call.block);
          for (uint32_t bi = 0u; bi < bq2_cnt; ++bi) enqueue_bp(bq2[bi]);
        }
        bool saw_post_peer_call = false;
        uint32_t* post_call_blk =
            hex::arena_alloc_zeroed<uint32_t>(arena, blk_words ? blk_words : 1u);
        if (!post_call_blk) return false;
        for (uint32_t i = 0u; i < out->num_insts; ++i) {
          const auto& u = out->insts[i];
          if (!out->cfg.reachable_mask[u.block] || !ir_op_has_side_effect(u)) continue;
          if (u.op == OP_MEM_STORE && (u.mem_flags & IR_MEM_CALLEE_SPILL)) continue;
          if (u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) {
            const bool after_call = (u.block == call.block)
                ? (i > id)
                : (((reach_after[u.block >> 5u] >> (u.block & 31u)) & 1u) != 0u);
            if (!after_call) continue;
            const bool before_or_at_peer =
                (u.block == call.block && call.block != pv.block) ||
                (u.block == pv.block && i < peer) ||
                (((reach_before_peer[u.block >> 5u] >> (u.block & 31u)) & 1u) != 0u);
            if (before_or_at_peer) return false;
            if (u.block == pv.block && i > peer) return false;
            saw_post_peer_call = true;
            post_call_blk[u.block >> 5u] |= 1u << (u.block & 31u);
            continue;
          }
          return false;
        }
        if (saw_post_peer_call) {
          // Verify `peer` still has a call-free path to a TERM_RET and `id`
          // is not copied/restored in any post-peer block.
          uint32_t* cf_vis =
              hex::arena_alloc_zeroed<uint32_t>(arena, blk_words ? blk_words : 1u);
          uint32_t* cf_q = arena.alloc<uint32_t>(nb ? nb : 1u);
          if (!cf_vis || !cf_q) return false;
          uint32_t cf_cnt = 0u;
          bool reached_ret = false;
          auto push_cf = [&](int32_t sb) {
            if (sb < 0 || static_cast<uint32_t>(sb) >= nb) return;
            const uint32_t u = static_cast<uint32_t>(sb);
            if (!out->cfg.reachable_mask[u]) return;
            if (((post_call_blk[u >> 5u] >> (u & 31u)) & 1u) != 0u) return;
            if ((cf_vis[u >> 5u] >> (u & 31u)) & 1u) return;
            cf_vis[u >> 5u] |= 1u << (u & 31u);
            cf_q[cf_cnt++] = u;
          };
          push_cf(static_cast<int32_t>(pv.block));
          for (uint32_t qi = 0u; qi < cf_cnt; ++qi) {
            const BlockTerm& bt = out->terms[cf_q[qi]];
            if (bt.op == TERM_RET) { reached_ret = true; break; }
            if (bt.op == TERM_SWITCH && out->switch_targets && out->switch_target_counts) {
              const uint32_t sc = out->switch_target_counts[cf_q[qi]];
              if (out->switch_targets[cf_q[qi]]) {
                for (uint32_t k = 0u; k < sc; ++k)
                  push_cf(static_cast<int32_t>(out->switch_targets[cf_q[qi]][k].target_block));
              }
              if (out->switch_defaults) push_cf(out->switch_defaults[cf_q[qi]]);
            } else {
              push_cf(bt.succ_true);
              push_cf(bt.succ_false);
            }
          }
          if (!reached_ret) return false;
        }
        // Collect PHI nodes feeding `peer` (through address/index arithmetic or
        // pure scalar FP compute and memory loads).
        uint32_t pwalk[64] = {peer};
        uint32_t pcnt = 1u;
        uint32_t peer_phis[32];
        uint32_t phi_cnt = 0u;
        for (uint32_t j = 0u; j < pcnt; ++j) {
          const uint32_t pid = pwalk[j];
          if (pid >= out->num_insts) continue;
          const IrInst& u = out->insts[pid];
          if (u.op == OP_PHI) {
            if (u.phi_cnt >= 2u && u.phi_off <= out->num_phi_args &&
                u.phi_cnt <= out->num_phi_args - u.phi_off && phi_cnt < 32u) {
              peer_phis[phi_cnt++] = pid;
            }
            continue;
          }
          if (u.op == OP_CALL_CLOBBER || ir_op_has_side_effect(u)) continue;
          const uint32_t inputs[] = {u.src0, u.src1, u.src2};
          for (uint32_t input : inputs) {
            if (input >= out->num_insts) continue;
            uint32_t k = 0u;
            while (k < pcnt && pwalk[k] != input) ++k;
            if (k == pcnt && pcnt < 64u) pwalk[pcnt++] = input;
          }
        }
        if (phi_cnt == 0u) return false;
        // Follow only pure SSA operands. In particular, a call's clobber
        // and its X0 result are not interchangeable.
        auto depends_on_call = [&](uint32_t root) -> bool {
          uint32_t queue[64] = {root};
          uint32_t count = 1u;
          for (uint32_t j = 0u; j < count; ++j) {
            if (queue[j] == id) return true;
            if (queue[j] >= out->num_insts) continue;
            const auto& u = out->insts[queue[j]];
            if (u.op == OP_CALL_CLOBBER || u.op == OP_PHI || u.op == OP_MEM_LOAD ||
                ir_op_has_side_effect(u)) continue;
            const uint32_t inputs[] = {u.src0, u.src1, u.src2};
            for (uint32_t input : inputs) {
              if (input >= out->num_insts) continue;
              uint32_t k = 0u;
              while (k < count && queue[k] != input) ++k;
              if (k != count) continue;
              if (count == 64u) return false;
              queue[count++] = input;
            }
          }
          return false;
        };
        for (uint32_t b = 0u; b < nb; ++b) {
          if (!out->cfg.reachable_mask[b]) continue;
          if (b != call.block && (((reach_after[b >> 5u] >> (b & 31u)) & 1u) == 0u)) continue;
          const auto& t = out->terms[b];
          if ((t.op != TERM_COND_FLAG && t.op != TERM_COND_ZERO && t.op != TERM_COND_BIT) ||
              t.succ_true < 0 || t.succ_false < 0 ||
              static_cast<uint32_t>(t.succ_true) >= nb || static_cast<uint32_t>(t.succ_false) >= nb ||
              !depends_on_call(t.val)) continue;
          auto collect_arm_vals = [&](uint32_t start_blk, const IrInst& ph,
                                      uint32_t* vals_out, uint32_t cap) -> uint32_t {
            uint32_t vcnt = 0u;
            auto add_val = [&](uint32_t v) {
              if (v == kNoVal || v >= out->num_insts) return;
              for (uint32_t k = 0u; k < vcnt; ++k) if (vals_out[k] == v) return;
              if (vcnt < cap) vals_out[vcnt++] = v;
            };
            if (start_blk == ph.block) {
              for (uint32_t n = 0u; n < ph.phi_cnt; ++n) {
                const auto& arm = out->phi_args[ph.phi_off + n];
                if (arm.pred_blk == b) add_val(strip_copy(arm.val));
              }
              return vcnt;
            }
            hex::ArenaScope arm_scope(arena);
            uint32_t* vis = hex::arena_alloc_zeroed<uint32_t>(arena, blk_words ? blk_words : 1u);
            uint32_t* q = arena.alloc<uint32_t>(nb ? nb : 1u);
            if (!vis || !q) return 0u;
            uint32_t qc = 0u;
            auto push_a = [&](int32_t sb) {
              if (sb < 0 || static_cast<uint32_t>(sb) >= nb) return;
              const uint32_t u = static_cast<uint32_t>(sb);
              if (u == ph.block || !out->cfg.reachable_mask[u]) return;
              if ((vis[u >> 5u] >> (u & 31u)) & 1u) return;
              vis[u >> 5u] |= 1u << (u & 31u);
              q[qc++] = u;
            };
            push_a(static_cast<int32_t>(start_blk));
            for (uint32_t qi = 0u; qi < qc; ++qi) {
              const BlockTerm& bt = out->terms[q[qi]];
              if (bt.op == TERM_SWITCH && out->switch_targets && out->switch_target_counts) {
                const uint32_t sc = out->switch_target_counts[q[qi]];
                if (out->switch_targets[q[qi]]) {
                  for (uint32_t k = 0u; k < sc; ++k)
                    push_a(static_cast<int32_t>(out->switch_targets[q[qi]][k].target_block));
                }
                if (out->switch_defaults) push_a(out->switch_defaults[q[qi]]);
              } else {
                push_a(bt.succ_true);
                push_a(bt.succ_false);
              }
            }
            for (uint32_t n = 0u; n < ph.phi_cnt; ++n) {
              const auto& arm = out->phi_args[ph.phi_off + n];
              if (arm.pred_blk >= nb || !out->cfg.reachable_mask[arm.pred_blk]) continue;
              if (((vis[arm.pred_blk >> 5u] >> (arm.pred_blk & 31u)) & 1u) != 0u) {
                add_val(strip_copy(arm.val));
              }
            }
            return vcnt;
          };
          for (uint32_t pi = 0u; pi < phi_cnt; ++pi) {
            const IrInst& ph = out->insts[peer_phis[pi]];
            uint32_t true_vals[32], false_vals[32];
            const uint32_t tc = collect_arm_vals(static_cast<uint32_t>(t.succ_true), ph, true_vals, 32u);
            const uint32_t fc = collect_arm_vals(static_cast<uint32_t>(t.succ_false), ph, false_vals, 32u);
            if (tc == 0u || fc == 0u) continue;
            bool same_set = (tc == fc);
            for (uint32_t i = 0u; same_set && i < tc; ++i) {
              bool found = false;
              for (uint32_t j = 0u; j < fc; ++j) {
                if (true_vals[i] == false_vals[j]) { found = true; break; }
              }
              if (!found) same_set = false;
            }
            if (!same_set) return true;
          }
        }
        return false;
      };
      constexpr uint16_t kJoinGp = 1u, kJoinFp = 2u, kJoinAmbiguous = 4u,
                         kJoinUnwrittenFp = 8u, kJoinOpaqueForward = 16u,
                         kJoinCompetingFp = 64u, kJoinNeutral = 128u,
                         kJoinProvenNonFpClobber = 256u,
                         kJoinResultOnlyUnwrittenFp = 512u,
                         // classify_joined_x0 only: no arm of the X0 join
                         // is written as a result.
                         kJoinAllUnwritten = 1024u,
                         kJoinGpUnconsumed = 2048u,
                         kJoinOpaquePostBranch = 4096u,
                         kJoinGpPeerParamV0 = 8192u, kJoinUnknownFpPeer = 16384u;
      constexpr uint32_t kMaxReturnPairWalk = 8192u;
      auto collect_ret_x0_evidence = [&](uint32_t root, uint32_t b,
                                         bool* out_saw_phi, bool* out_oom) -> uint16_t {
        constexpr uint16_t kGp = kJoinGp, kFp = kJoinFp, kAmbiguous = kJoinAmbiguous,
                           kUnwrittenFp = kJoinUnwrittenFp, kOpaqueForward = kJoinOpaqueForward,
                           kCompetingFp = kJoinCompetingFp, kNeutral = kJoinNeutral,
                           kProvenNonFpClobber = kJoinProvenNonFpClobber;
        if (out_saw_phi) *out_saw_phi = false;
        if (out_oom) *out_oom = false;
        // Track the corresponding D0 value through each predecessor using the
        // dominator tree so asymmetric PHI merges (fp.block != v.block) never
        // drop the reaching FP value, while preserving loop termination.
        // Dynamically grown in a local ArenaScope up to kMaxReturnPairWalk so
        // deep pure-integer diamond CFGs (60/72/90+ stages) succeed without
        // conflating capacity overflow with semantic ambiguity or real OOM.
        // via: the X0 PHI whose arm this pair is, when that PHI only carries
        // the value to the RET (see Rule C-2); kNoVal otherwise.
        struct ReturnPair { uint32_t gp, fp, via; };
        hex::ArenaScope walk_scope(arena);
        uint32_t cap = 128u;
        ReturnPair* walk = arena.alloc<ReturnPair>(cap);
        if (!walk) {
          if (out_oom) *out_oom = true;
          return kAmbiguous;
        }
        walk[0] = ReturnPair{root, ret_vec[b], kNoVal};
        uint32_t count = 1u;
        uint16_t evidence = 0u;
        bool saw_phi = false;
        // #10016: if (p) { t = rng(); use(t); return *q; } else return 1.0f;
        // X0 can be the already consumed result of rng on the first edge.
        // Collect paired, result-only scalar definitions on every edge before
        // deciding whether the X0 PHI carries a result. A GP use alone never
        // proves the enclosing return bank. See
        // test_fp_return_from_ret_only_fcvt_and_consumed_gp_residue.
        uint8_t result_width = 0u;
        bool conflicting_width = false;
        bool entry_fp = false;
        bool consumed_gp_load = false;
        bool consumed_branch_fp_call = false;
        auto call_only_branches_for_fp = [&](uint32_t cid, uint32_t peer_id) -> bool {
          if (cid >= out->num_insts || peer_id >= out->num_insts || !out->phi_args) return false;
          // Verify `cid` has ZERO non-compare/non-branch uses (never stored,
          // never passed to a call, never used in GP arithmetic).
          bool saw_branch = false;
          for (uint32_t ui = 0u; ui < out->num_insts; ++ui) {
            const IrInst& u = out->insts[ui];
            if (!out->cfg.reachable_mask[u.block] || u.op == OP_NOP || u.op == OP_PHI ||
                u.op == OP_COPY || u.op == OP_CALL_CLOBBER) continue;
            if (u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) {
              if (u.op == OP_ICALL && strip_copy(u.src0) == cid) return false;
              bool known_use = false;
              if (visit_known_call_inputs(ui, [&](uint32_t v) {
                    if (strip_copy(v) == cid) known_use = true;
                  })) {
                if (known_use) return false;
              }
              continue;
            }
            const bool uses_cid = (strip_copy(u.src0) == cid || strip_copy(u.src1) == cid ||
                                   strip_copy(u.src2) == cid);
            if (!uses_cid) continue;
            if (u.op == OP_FLAG_SUB || u.op == OP_FLAG_ADD || u.op == OP_FLAG_TST || u.op == OP_FLAG_CCMP) {
              // Ensure flags only feed a conditional branch terminator.
              saw_branch = true;
              continue;
            }
            return false;
          }
          for (uint32_t tb = 0u; tb < nb; ++tb) {
            if (!out->cfg.reachable_mask[tb] || out->terms[tb].op == TERM_RET) continue;
            if (strip_copy(out->terms[tb].val) == cid) saw_branch = true;
          }
          return saw_branch;
        };
        auto strict_fp_return_def = [&](uint32_t id) -> bool {
          id = strip_copy(id);
          if (id == kNoVal || id >= out->num_insts) return false;
          const IrInst& fp = out->insts[id];
          if (fp.reg_class != REG_CLASS_VEC ||
              (fp.vec_subview != VEC_SUB_S && fp.vec_subview != VEC_SUB_D) ||
              (fp.width != 32u && fp.width != 64u) ||
              (fp.vec_arrangement != ARR_NONE && fp.vec_arrangement != ARR_1D)) return false;
          if (fp.op == OP_PARAM || fp.op == OP_PHI) return false;
          // A scalar used as store/call/other observable scratch is not
          // independent evidence of a return on this predecessor.
          if ((non_flag_used[id >> 5u] & (1u << (id & 31u))) != 0u &&
              (!live_non_ret || (live_non_ret[id >> 5u] & (1u << (id & 31u))) != 0u)) {
            return false;
          }
          if (fp.op == OP_CALL_CLOBBER)
            return fp.src0 != kNoVal && fp.src0 < out->num_insts && call_ret_is_scalar_fp &&
                   call_ret_is_scalar_fp[fp.src0] != 0u && fp.imm == 0u;
          return true;
        };
        // Evidence for an arm whose X0 is not a result but whose D0 is an
        // explicit scalar FP definition. A D0 that is also consumed by an FP
        // compare was needed for control flow; one with no other use was
        // computed only for the return and stays competing FP evidence
        // even after Theorem T1 disproves an FP return on another arm.
        auto unwritten_fp_evidence = [&](uint32_t peer) -> uint16_t {
          const uint32_t fp_id = strip_copy(peer);
          const bool flag_consumed = fp_id != kNoVal && fp_id < out->num_insts &&
              ((flag_used[fp_id >> 5u] >> (fp_id & 31u)) & 1u) != 0u;
          return flag_consumed ? kUnwrittenFp
                               : static_cast<uint16_t>(kUnwrittenFp | kJoinResultOnlyUnwrittenFp);
        };
        auto push = [&](uint32_t id, uint32_t peer, uint32_t via) {
          if (out_oom && *out_oom) return;
          if (id == kNoVal || id >= out->num_insts) { evidence |= kGp; return; }
          id = strip_copy(id);
          peer = strip_copy(peer);
          if (id == kNoVal || id >= out->num_insts) { evidence |= kAmbiguous; return; }
          for (uint32_t k = 0u; k < count; ++k)
            if (walk[k].gp == id && walk[k].fp == peer) return;
          if (count >= cap) {
            if (cap >= kMaxReturnPairWalk) {
              evidence |= kAmbiguous;
              return;
            }
            const uint32_t next_cap = (cap * 2u <= kMaxReturnPairWalk) ? (cap * 2u) : kMaxReturnPairWalk;
            ReturnPair* next_walk = arena.alloc<ReturnPair>(next_cap);
            if (!next_walk) {
              if (out_oom) *out_oom = true;
              evidence |= kAmbiguous;
              return;
            }
            hex::mem_copy(next_walk, walk, sizeof(ReturnPair) * count);
            walk = next_walk;
            cap = next_cap;
          }
          walk[count++] = ReturnPair{id, peer, via};
        };
        for (uint32_t j = 0u; j < count; ++j) {
          const uint32_t raw_gp = walk[j].gp;
          if (raw_gp == kNoVal || raw_gp >= out->num_insts) { evidence |= kGp; continue; }
          const uint32_t id = strip_copy(raw_gp);
          const uint32_t peer = strip_copy(walk[j].fp);
          const uint32_t via = walk[j].via;
          if (id == kNoVal || id >= out->num_insts) { evidence |= kAmbiguous; continue; }
          const IrInst& v = out->insts[id];
          const bool peer_valid = (peer != kNoVal && peer < out->num_insts);
          const bool fp_is_phi = (peer_valid && out->insts[peer].op == OP_PHI);

          // Rule A: Case 3b (v.block strictly dominates fp.block) or non-PHI v
          // paired with an FP PHI peer. Expand the dominated FP PHI first while
          // keeping v fixed; do not set saw_phi when v is not a PHI.
          if (fp_is_phi &&
              (v.op != OP_PHI ||
               (v.block != out->insts[peer].block &&
                out->dominates(static_cast<int32_t>(v.block),
                               static_cast<int32_t>(out->insts[peer].block))))) {
            const IrInst& fp = out->insts[peer];
            if (!out->phi_args || fp.phi_cnt == 0u || fp.phi_off > out->num_phi_args ||
                fp.phi_cnt > out->num_phi_args - fp.phi_off) {
              evidence |= kAmbiguous;
              continue;
            }
            for (uint32_t n = 0u; n < fp.phi_cnt; ++n) {
              const PhiArg& p = out->phi_args[fp.phi_off + n];
              if (p.pred_blk >= nb) { evidence |= kAmbiguous; break; }
              if (out->cfg.reachable_mask[p.pred_blk]) {
                push(id, p.val, via);
              }
            }
            continue;
          }

          // Rule B: Case 1 (same-block PHI pair), Case 2 (fp.block strictly
          // dominates v.block, including OP_PHI), and Case 3a (non-PHI peer).
          if (v.op == OP_PHI) {
            saw_phi = true;
            if (!out->phi_args || v.phi_cnt == 0u || v.phi_off > out->num_phi_args ||
                v.phi_cnt > out->num_phi_args - v.phi_off) {
              evidence |= kAmbiguous;
              continue;
            }
            // This PHI only carries X0 to the RET when it has no use but the
            // RET terminator and, at most, the X0 PHI that led here.
            const uint8_t phi_flags = gp_xfer_flags[id];
            const bool phi_ret_only =
                (phi_flags & (kXferBadUse | kXferMultiPhi | kXferHasFmov | kXferHasCvt)) == 0u &&
                (gp_xfer_phi_owner[id] == kNoVal ||
                 (via != kNoVal && gp_xfer_phi_owner[id] == via)) &&
                (gp_xfer_live_use == nullptr || gp_xfer_live_use[id] == 0u);
            const uint32_t arm_via = phi_ret_only ? id : kNoVal;
            for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
              const PhiArg& arm = out->phi_args[v.phi_off + k];
              if (arm.pred_blk >= nb) { evidence |= kAmbiguous; break; }
              if (!out->cfg.reachable_mask[arm.pred_blk]) continue;
              uint32_t fp_arm = kNoVal;
              if (peer_valid) {
                const IrInst& fp = out->insts[peer];
                if (fp.op == OP_PHI && fp.block == v.block) {
                  // Case 1: same-block PHI pair -> match by pred_blk.
                  if (out->phi_args && fp.phi_off <= out->num_phi_args &&
                      fp.phi_cnt <= out->num_phi_args - fp.phi_off) {
                    for (uint32_t n = 0u; n < fp.phi_cnt; ++n) {
                      const PhiArg& p = out->phi_args[fp.phi_off + n];
                      if (p.pred_blk == arm.pred_blk) { fp_arm = p.val; break; }
                    }
                  }
                } else if (fp.op != OP_PHI ||
                           out->dominates(static_cast<int32_t>(fp.block),
                                          static_cast<int32_t>(v.block))) {
                  // Case 2 (fp.block strictly dominates v.block, including OP_PHI)
                  // and Case 3a (non-PHI def): peer reaches all arms of v.
                  fp_arm = peer;
                } else {
                  // Unordered cross-block PHI pair in malformed IR -> fail-closed.
                  evidence |= kAmbiguous;
                }
              }
              push(arm.val, fp_arm, arm_via);
            }
            continue;
          }
          if (eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::FP) {
            if (strict_fp_return_def(peer) &&
                ((flag_used[peer >> 5u] >> (peer & 31u)) & 1u) == 0u) {
              evidence |= kFp;
              continue;
            }
            if (peer_valid && out->insts[peer].op == OP_PARAM &&
                out->insts[peer].reg_class == REG_CLASS_VEC &&
                out->insts[peer].imm == 0u) {
              evidence |= kNeutral;
              continue;
            }
          }
          const bool fp_result = strict_fp_return_def(peer) &&
              ((flag_used[peer >> 5u] >> (peer & 31u)) & 1u) == 0u;
          if (fp_result) {
            const uint8_t width = out->insts[peer].width;
            conflicting_width |= result_width != 0u && width != result_width;
            result_width = width;
          }
          // Rule C-1: untouched entry X0 parameter.
          if (v.op == OP_PARAM && v.reg_class == REG_CLASS_GP && v.imm == 0u) {
            // #10016 review 4923053744: the short arm of a declared
            // integer wrapper forwards its input even if S0 holds 1.0.
            // See test_fp_return_from_ret_only_fcvt_and_consumed_gp_residue.
            if (eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::GP) {
              evidence |= kNeutral;
              continue;
            }
            if (peer_valid && out->insts[peer].op == OP_PARAM &&
                out->insts[peer].reg_class == REG_CLASS_VEC && out->insts[peer].imm == 0u) {
              evidence |= kNeutral;
              continue;
            }
            if (strict_fp_return_def(peer)) {
              entry_fp |= fp_result;
              evidence |= unwritten_fp_evidence(peer);
              continue;
            }
          }
          // Rule C-2: FP routine X0 residue (pointer cursor / const moved to FP,
          // or in non-Swift ABI a GP computation feeding only scvtf/ucvtf/fmov) + explicit FP.
          // Guard (PR #10016 review thread 4834589168, regression
          // test_ir_decompile_native test_joined_fp_forward_and_int_call_cvt):
          // `if (f) return get_double(); return (double)get_int64();` with a
          // shared epilogue joins X0 = {get_double's clobber, get_int64's
          // result}; the latter's only other use is the scvtf into the
          // returned D0. Passing the RET-only X0 PHI as `via` lets that arm be
          // FP-routine residue as it is on a split RET.
          if (strict_fp_return_def(peer) &&
              (x0_fp_residue_one(id, via) ||
               (!eff_opts.is_swift_abi &&
                is_gp_only_for_fp_transfer(id, via, /*allow_cvt=*/true, live_non_ret)))) {
            evidence |= unwritten_fp_evidence(peer);
            continue;
          }
          // Rule C-3: call / indirect call.
          if (v.op == OP_CALL || v.op == OP_ICALL) {
            if (((call_ret_proto_known && call_ret_proto_known[id]) || !eff_opts.is_swift_abi) &&
                call_fp_ret_clobbered_x0 && call_fp_ret_clobbered_x0[id]) {
              evidence |= kFp;
              continue;
            }
            if (call_ret_is_void && call_ret_is_void[id] != 0u) {
              evidence |= strict_fp_return_def(peer) ? unwritten_fp_evidence(peer) : kNeutral;
              continue;
            }
            if (via != kNoVal && fp_result && !eff_opts.is_swift_abi &&
                eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
                (call_has_genuine_gp_use[id] & 1u) != 0u &&
                (out->insts[peer].op == OP_MEM_LOAD || is_scalar_fp_compute(out->insts[peer].op))) {
              // #10016 (4914923265): an externally visible store can
              // independently explain the read of X0. A subsequent load
              // does not prove that X0 is dead at RET.
              const bool selected = call_selects_fp_result(id, peer);
              const bool display_dom_load = eff_opts.preserve_display_returns &&
                  out->insts[peer].op == OP_MEM_LOAD &&
                  (v.block != out->insts[peer].block || peer > id) &&
                  out->dominates(static_cast<int32_t>(v.block),
                                 static_cast<int32_t>(out->insts[peer].block));
              if (selected || display_dom_load) {
                display_only_gp_load |= !selected;
                consumed_gp_load = true;
                continue;
              }
            }
            if (fp_result && !eff_opts.is_swift_abi &&
                eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
                (call_has_genuine_gp_use[id] & 1u) != 0u &&
                out->insts[peer].op == OP_FP_MOV && out->insts[peer].subop == FP_MOV_REG &&
                call_only_branches_for_fp(id, peer)) {
              consumed_branch_fp_call = true;
              continue;
            }
            // Local GP use does not establish the enclosing return ABI.
            if (!call_ret_proto_known || !call_ret_proto_known[id]) {
              // A matching D0 clobber on this predecessor can be either
              // volatile residue or a forwarded FP return. With no independent
              // GP evidence or return prototype, the two are indistinguishable.
              bool fp_reaches_ret = uses_call_fp_clobber(ret_vec[b], id) ||
                  fp_join_has_explicit_alternative(ret_vec[b], id);
              for (uint32_t k = 0u; k < 3u && !fp_reaches_ret; ++k)
                fp_reaches_ret = uses_call_fp_clobber(ret_vec_hi[b * 3u + k], id);
              if (fp_reaches_ret) { evidence |= kAmbiguous; continue; }
              if (peer_valid) {
                const IrInst& fp = out->insts[peer];
                // Without an unavoidable X0 read (or under Swift's
                // multi-bank convention), this is still opaque. Only
                // the GP-compatible case below can use Theorem T1.
                if (fp.op == OP_CALL_CLOBBER && fp.subop == CLOBBER_FULL &&
                    fp.reg_class == REG_CLASS_VEC && fp.imm == 0u && fp.src0 == id &&
                    (eff_opts.is_swift_abi || call_has_genuine_gp_use[id] == 0u)) {
                  // Guard (PR #10016, regression test_ir_decompile_native
                  // test_direct_gp_use_resolves_opaque_join, corpus idx 1561,
                  // and test_phi_read_skipped_by_correlated_branch_is_not_direct
                  // for the path-unavoidable read requirement).
                  bool inspected = false;
                  if (call_forwards_d0_with_explicit_fp_arg(peer, id, &inspected)) {
                    evidence |= kAmbiguous;
                  } else {
                    evidence |= kOpaqueForward;
                    if (!inspected) evidence |= kJoinUnknownFpPeer;
                    const TermOp ctop = out->terms[v.block].op;
                    if (ctop == TERM_COND_FLAG || ctop == TERM_COND_ZERO ||
                        ctop == TERM_COND_BIT || ctop == TERM_SWITCH) {
                      evidence |= kJoinOpaquePostBranch;
                    }
                  }
                  continue;
                }
              }
            }
          }
          // Rule C-4: GP leaf + competing FP / Theorem T1 (kProvenNonFpClobber).
          evidence |= kGp;
          if (((non_ret_used_thru_phi[id >> 5u] >> (id & 31u)) & 1u) == 0u) {
            evidence |= kJoinGpUnconsumed;
          }
          if (peer_valid && out->insts[peer].op == OP_PARAM &&
              out->insts[peer].reg_class == REG_CLASS_VEC &&
              out->insts[peer].imm == 0u) {
            evidence |= kJoinGpPeerParamV0;
          }
          if (strict_fp_return_def(peer)) {
            evidence |= kCompetingFp;
          } else if (!eff_opts.is_swift_abi && peer_valid) {
            const IrInst& fp = out->insts[peer];
            if (fp.op == OP_CALL_CLOBBER && fp.subop == CLOBBER_FULL &&
                fp.reg_class == REG_CLASS_VEC && fp.imm == 0u &&
                fp.src0 < out->num_insts) {
              const uint32_t cid = fp.src0;
              const bool non_fp_proto = call_ret_proto_known[cid] != 0u &&
                  (call_ret_fp_mask[cid] & 0xFu) == 0u;
              if (call_has_genuine_gp_use[cid] != 0u || non_fp_proto) {
                evidence |= kProvenNonFpClobber;
              } else if (func_has_fp_op()) {
                bool inspected = false;
                if (call_has_live_fp[cid] ||
                    call_forwards_d0_with_explicit_fp_arg(peer, cid, &inspected) || !inspected)
                  evidence |= kJoinUnknownFpPeer;
              }
            } else {
              evidence |= kJoinUnknownFpPeer;
            }
          } else {
            evidence |= kJoinUnknownFpPeer;
          }
        }
        if (consumed_gp_load) {
          if (!entry_fp || conflicting_width ||
              (evidence & ~(kJoinUnwrittenFp | kJoinResultOnlyUnwrittenFp)) != 0u) {
            evidence |= kAmbiguous;
          }
        }
        if (consumed_branch_fp_call) {
          if (conflicting_width || (evidence & kJoinFp) == 0u ||
              (evidence & ~(kJoinFp | kJoinUnwrittenFp | kJoinResultOnlyUnwrittenFp)) != 0u) {
            evidence |= kAmbiguous;
          }
        }
        if (out_saw_phi) *out_saw_phi = saw_phi;
        return evidence;
      };
      // Theorem T1 disproves an FP return: some arm's D0 is the clobber of
      // a call whose X0 is genuinely read (or whose prototype is non-FP),
      // and no arm carries an FP value computed only for the return.
      auto t1_disproves_fp_return = [&](uint16_t evidence) -> bool {
        return !eff_opts.is_swift_abi &&
               (evidence & kJoinProvenNonFpClobber) != 0u &&
               (evidence & (kJoinFp | kJoinCompetingFp | kJoinResultOnlyUnwrittenFp)) == 0u &&
               !unconsumed_hi_fp_def_reaches_ret();
      };
      auto resolve_joined_evidence = [&](uint16_t evidence) -> uint16_t {
        if ((evidence & kJoinAmbiguous) ||
            ((evidence & kJoinGp) != 0u && (evidence & kJoinFp) != 0u)) {
          return kJoinAmbiguous;
        }
        // Guard (PR #10016 review round 3 F4, regression
        // test_ir_decompile_native test_t1_resolves_gp_join_with_compare_only_d0):
        // `long D1(long c,double*pd){ if(*pd>0.5) return c; return c*gl(1); }`
        // joins an untouched-X0 arm whose D0 is the fcmp constant 0.5 with a
        // `mul` arm whose D0 is gl's clobber. gl's X0 is read, so T1 rules out
        // an FP return and the result is `long`; refusing it was a
        // regression. An untouched-X0 arm stays ambiguous when its D0 is
        // computed only for the return, or when T1 does not hold.
        if ((evidence & kJoinGp) != 0u && (evidence & kJoinUnwrittenFp) != 0u &&
            !t1_disproves_fp_return(evidence)) {
          return kJoinAmbiguous;
        }
        if (evidence & kJoinOpaqueForward) {
          // Strict fe7d2af56 policy + Theorem T1: a sibling constant/arithmetic
          // arm cannot disambiguate an opaque call; only a proven non-FP clobber
          // (in non-Swift ABI with zero competing FP evidence) disproves FP return.
          // An HFA's V1-V3 piece computed only for the return is such
          // competing evidence too, as is an untouched-X0 arm's D0 computed
          // only for the return.
          if (t1_disproves_fp_return(evidence)) return kJoinGp;
          if (eff_opts.is_swift_abi ||
              (evidence & (kJoinUnwrittenFp | kJoinCompetingFp | kJoinResultOnlyUnwrittenFp)) ||
              unconsumed_hi_fp_def_reaches_ret()) {
            return kJoinAmbiguous;
          }
          // #10016, test_join_local_fp_scratch. A scalar argument of
          // an earlier BL does not reach a later exit through a full
          // call clobber. Check every paired V0 producer, including
          // those on consumed GP arms. Retain the function-wide check
          // when an exit lacks a snapshot or has a competing FP input.
          // Cluster C2: In non-Swift ABI with no unconsumed GP return arm
          // (preserving split/shared RET parity for constant/load vs opaque),
          // non-forwarding void/side-effect control flow or consumed-GP scratch
          // arms resolve consistently with single-path unprototyped calls.
          const bool no_unconsumed_gp_arm = (evidence & kJoinGpUnconsumed) == 0u;
          const bool no_gp_param_v0 = (evidence & kJoinGpPeerParamV0) == 0u;
          const bool all_gp_arms_consumed =
              (evidence & kJoinGp) != 0u && no_unconsumed_gp_arm && no_gp_param_v0;
          const bool non_forwarding_flow =
              (evidence & kJoinOpaquePostBranch) != 0u ||
              func_has_non_stack_side_effect();
          if (no_unconsumed_gp_arm && no_gp_param_v0 &&
              (!(evidence & kJoinUnknownFpPeer) || !func_has_fp_op()) &&
              (all_gp_arms_consumed || non_forwarding_flow)) {
            return kJoinGp;
          }
          return kJoinAmbiguous;
        }
        if (evidence & kJoinFp) return kJoinFp;
        if (evidence & kJoinGp) return kJoinGp;
        if (evidence & (kJoinUnwrittenFp | kJoinNeutral)) return 0u;
        return kJoinAmbiguous;
      };
      auto classify_joined_x0 = [&](uint32_t root, uint32_t b, bool* out_oom) -> uint16_t {
        bool saw_phi = false;
        const uint16_t ev = collect_ret_x0_evidence(root, b, &saw_phi, out_oom);
        if (out_oom && *out_oom) return kJoinAmbiguous;
        if (!saw_phi) return 0u;
        const uint16_t res = resolve_joined_evidence(ev);
        // Guard (PR #10016 review round 3 F2, regression
        // test_ir_decompile_native test_void_call_x0_join_is_unwritten):
        // `double B1(double a,int c){ if (c) g(); return a*2.0; }` with g
        // declared void joins the entry X0 with g's dead X0. No arm writes a
        // result to X0, so the join is as unwritten as either input alone;
        // it was published as `int64_t B1` returning g's void result.
        if (res == 0u &&
            (ev & (kJoinUnwrittenFp | kJoinNeutral)) != 0u &&
            (ev & ~static_cast<uint16_t>(kJoinUnwrittenFp | kJoinNeutral |
                                         kJoinResultOnlyUnwrittenFp)) == 0u) {
          return kJoinAllUnwritten;
        }
        return res;
      };
      // Helper for Theorem T2: unused explicit scalar FP width at block `b`.
      auto unused_explicit_scalar_fp_width = [&](uint32_t b) -> uint8_t {
        uint32_t rv = ret_vec[b];
        for (uint32_t hop = 0u; rv < out->num_insts && hop < 64u && out->insts[rv].op == OP_COPY; ++hop) {
          rv = out->insts[rv].src0;
        }
        if (rv >= out->num_insts) return 0u;
        const IrInst& fpi = out->insts[rv];
        if (fpi.reg_class != REG_CLASS_VEC ||
            (fpi.vec_subview != VEC_SUB_S && fpi.vec_subview != VEC_SUB_D) ||
            (fpi.width != 32u && fpi.width != 64u) ||
            (fpi.vec_arrangement != ARR_NONE && fpi.vec_arrangement != ARR_1D) ||
            fpi.op == OP_PARAM || fpi.op == OP_CALL_CLOBBER || fpi.op == OP_PHI) {
          return 0u;
        }
        if (((non_ret_used[rv >> 5u] >> (rv & 31u)) & 1u) != 0u) return 0u;
        return fpi.width;
      };
      // Across distinct RETs, a proven scalar FP forwarding exit cannot
      // establish the ABI of an opaque call or a GP forwarding exit.
      bool saw_fp_forward_exit = false;
      bool saw_other_call_exit = false;
      uint8_t forwarded_exit_width = 0u;
      bool conflicting_forwarded_exit_width = false;
      for (uint32_t b = 0u; b < nb; ++b) {
        if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_RET) continue;
        auto strip_exit_copy = [&](uint32_t id) {
          for (uint32_t hop = 0u; id < out->num_insts && hop < 64u; ++hop) {
            if (out->insts[id].op != OP_COPY) return id;
            id = out->insts[id].src0;
          }
          return kNoVal;
        };
        const uint32_t gp = strip_exit_copy(out->terms[b].val);
        const uint32_t fp = strip_exit_copy(ret_vec[b]);
        if (gp >= out->num_insts || fp >= out->num_insts) continue;
        const IrInst& g = out->insts[gp];
        const IrInst& f = out->insts[fp];
        if ((g.op != OP_CALL && g.op != OP_ICALL) ||
            f.op != OP_CALL_CLOBBER || f.reg_class != REG_CLASS_VEC ||
            f.subop != CLOBBER_FULL || f.imm != 0u || f.src0 != gp) continue;
        if (call_ret_is_scalar_fp[gp] != 0u) {
          saw_fp_forward_exit = true;
          if (f.width == 32u || f.width == 64u) {
            if (forwarded_exit_width && forwarded_exit_width != f.width)
              conflicting_forwarded_exit_width = true;
            forwarded_exit_width = f.width;
          }
        } else if (!call_ret_is_void[gp]) saw_other_call_exit = true;
      }
      if ((saw_fp_forward_exit && saw_other_call_exit) ||
          (conflicting_forwarded_exit_width &&
           eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP)) {
        out->ret_abi_ambiguous = true;
        all_x0_scratch = false;
      }
      // Check all reachable TERM_RET blocks for ambiguous unprototyped call GP/FP
      // returns independently of all_x0_scratch, and aggregate cross-RET evidence
      // as a virtual exit join so split-RET epilogue duplication enforces the
      // exact same return-bank contract as a joined PHI.
      uint32_t ret_block_count = 0u;
      uint16_t combined_ret_evidence = 0u;
      for (uint32_t b = 0u; b < nb; ++b) {
        if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_RET) continue;
        ++ret_block_count;
        uint32_t x0_id = out->terms[b].val;
        bool block_saw_phi = false;
        bool block_oom = false;
        const uint16_t block_ev = collect_ret_x0_evidence(x0_id, b, &block_saw_phi, &block_oom);
        if (block_oom) return HEX_ERR_OOM;
        combined_ret_evidence |= block_ev;
        if (block_saw_phi && resolve_joined_evidence(block_ev) == kJoinAmbiguous) {
          out->ret_abi_ambiguous = true;
          all_x0_scratch = false;
          break;
        }
        for (uint32_t hop = 0u; x0_id < out->num_insts && hop < 64u; ++hop) {
          if (out->insts[x0_id].op != OP_COPY) break;
          x0_id = out->insts[x0_id].src0;
        }
        if (x0_id < out->num_insts &&
            (out->insts[x0_id].op == OP_CALL || out->insts[x0_id].op == OP_ICALL) &&
            call_fp_ret_clobbered_x0 && call_fp_ret_clobbered_x0[x0_id] == 0u &&
            (!call_ret_proto_known || call_ret_proto_known[x0_id] == 0u) &&
            (!call_has_gp_use_arr || call_has_gp_use_arr[x0_id] == 0u)) {
          bool fp_reaches_ret = uses_call_fp_clobber(ret_vec[b], x0_id) ||
              fp_join_has_explicit_alternative(ret_vec[b], x0_id) ||
              call_forwards_d0_with_explicit_fp_arg(ret_vec[b], x0_id);
          for (uint32_t k = 0u; k < 3u && !fp_reaches_ret; ++k) {
            fp_reaches_ret = uses_call_fp_clobber(ret_vec_hi[b * 3u + k], x0_id);
          }
          if (fp_reaches_ret) {
            out->ret_abi_ambiguous = true;
            all_x0_scratch = false;
            break;
          }
        }
      }
      if (!out->ret_abi_ambiguous && ret_block_count >= 2u &&
          combined_ret_evidence != 0u &&
          resolve_joined_evidence(combined_ret_evidence) == kJoinAmbiguous) {
        out->ret_abi_ambiguous = true;
        all_x0_scratch = false;
      }
      // Theorem T2 (hardened): In non-Swift AAPCS64/Darwin ABI with unknown
      // return bank, ONLY when return-bank inference hit ret_abi_ambiguous:
      // prove indirect struct return (sret in x8) iff entry OP_PARAM(x8) flows
      // into an actual store destination and NO reachable TERM_RET computes an
      // unused explicit GP or scalar FP return value.
      if (out->ret_abi_ambiguous && !eff_opts.is_swift_abi &&
          eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE) {
        uint32_t* x8_derived =
            hex::arena_alloc_zeroed<uint32_t>(arena, ret_words > 0u ? ret_words : 1u);
        if (!x8_derived) return HEX_ERR_OOM;
        bool has_param_x8 = false;
        for (uint32_t i = 0u; i < out->num_insts; ++i) {
          const IrInst& pi = out->insts[i];
          if (pi.op == OP_PARAM && pi.reg_class == REG_CLASS_GP && pi.imm == 8u) {
            x8_derived[i >> 5u] |= 1u << (i & 31u);
            has_param_x8 = true;
          }
        }
        if (has_param_x8) {
          auto is_x8_der = [&](uint32_t v) -> bool {
            return v < out->num_insts && (((x8_derived[v >> 5u] >> (v & 31u)) & 1u) != 0u);
          };
          bool changed = true;
          while (changed) {
            changed = false;
            for (uint32_t i = 0u; i < out->num_insts; ++i) {
              if (is_x8_der(i)) continue;
              const IrInst& ins = out->insts[i];
              if (!out->cfg.reachable_mask[ins.block]) continue;
              bool mark = false;
              if (ins.op == OP_COPY && is_x8_der(ins.src0)) {
                mark = true;
              } else if ((ins.op == OP_ADD || ins.op == OP_SUB) && is_x8_der(ins.src0)) {
                mark = true;
              } else if (ins.op == OP_PHI && out->phi_args && ins.phi_cnt > 0u &&
                         ins.phi_off <= out->num_phi_args &&
                         ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
                for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
                  const PhiArg& arm = out->phi_args[ins.phi_off + k];
                  if (arm.pred_blk < nb && out->cfg.reachable_mask[arm.pred_blk] &&
                      is_x8_der(arm.val)) {
                    mark = true;
                    break;
                  }
                }
              }
              if (mark) {
                x8_derived[i >> 5u] |= 1u << (i & 31u);
                changed = true;
              }
            }
          }
          bool x8_store_or_fwd = false;
          for (uint32_t i = 0u; i < out->num_insts && !x8_store_or_fwd; ++i) {
            const IrInst& ins = out->insts[i];
            if (!out->cfg.reachable_mask[ins.block] || ins.op == OP_NOP) continue;
            const bool is_neon_st = (ins.op == OP_NEON_INTRINSIC &&
                (ins.subop == 0xFEu || ins.subop == IR_NEON_ST_LANE ||
                 ins.subop == IR_NEON_ST_STRUCT_REG));
            if ((ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
                 ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS || is_neon_st) &&
                is_x8_der(ins.src0)) {
              x8_store_or_fwd = true;
            }
          }
          auto has_unused_explicit_gp_ret = [&](uint32_t root_id) -> bool {
            for (uint32_t hop = 0u; root_id < out->num_insts && hop < 64u &&
                                    out->insts[root_id].op == OP_COPY; ++hop) {
              root_id = out->insts[root_id].src0;
            }
            if (root_id >= out->num_insts) return false;
            auto is_consumed_gp = [&](uint32_t v) -> bool {
              return (((non_ret_used[v >> 5u] >> (v & 31u)) & 1u) != 0u) ||
                     (((flag_used[v >> 5u] >> (v & 31u)) & 1u) != 0u);
            };
            if (is_consumed_gp(root_id)) return false;
            hex::ArenaScope t2_scope(arena);
            const uint32_t n = out->num_insts;
            uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(arena, (n + 31u) / 32u);
            uint32_t* walk = arena.alloc<uint32_t>(n);
            if (!seen || !walk) return true;
            uint32_t cnt = 0u;
            auto add_t2 = [&](uint32_t v) {
              if (v >= n) return;
              if ((seen[v >> 5u] >> (v & 31u)) & 1u) return;
              seen[v >> 5u] |= 1u << (v & 31u);
              walk[cnt++] = v;
            };
            add_t2(root_id);
            for (uint32_t wi = 0u; wi < cnt; ++wi) {
              uint32_t cur = walk[wi];
              for (uint32_t hop = 0u; cur < n && hop < 64u &&
                                      out->insts[cur].op == OP_COPY; ++hop) {
                cur = out->insts[cur].src0;
              }
              if (cur >= n || is_consumed_gp(cur)) continue;
              const IrInst& xv = out->insts[cur];
              if (xv.op == OP_PARAM || xv.op == OP_CALL_CLOBBER) continue;
              if (xv.op == OP_PHI) {
                if (!out->phi_args || xv.phi_cnt == 0u ||
                    xv.phi_off > out->num_phi_args ||
                    xv.phi_cnt > out->num_phi_args - xv.phi_off) {
                  return true;
                }
                for (uint32_t k = 0u; k < xv.phi_cnt; ++k) {
                  const PhiArg& arm = out->phi_args[xv.phi_off + k];
                  if (arm.pred_blk >= nb) return true;
                  if (out->cfg.reachable_mask[arm.pred_blk]) add_t2(arm.val);
                }
                continue;
              }
              if (xv.op == OP_CALL || xv.op == OP_ICALL) {
                if (call_ret_proto_known && call_ret_proto_known[cur] != 0u &&
                    (!call_ret_is_void || call_ret_is_void[cur] == 0u)) {
                  return true;
                }
                continue;
              }
              if (xv.reg_class == REG_CLASS_GP &&
                  (xv.op != OP_FP_MOV || xv.subop == FP_MOV_TO_GP)) {
                return true;
              }
            }
            return false;
          };
          bool has_explicit_ret_compute = false;
          for (uint32_t b = 0u; b < nb && x8_store_or_fwd && !has_explicit_ret_compute; ++b) {
            if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_RET) continue;
            if (unused_explicit_scalar_fp_width(b) != 0u ||
                has_unused_explicit_gp_ret(out->terms[b].val)) {
              has_explicit_ret_compute = true;
              break;
            }
          }
          if (x8_store_or_fwd && !has_explicit_ret_compute) {
            for (uint32_t b = 0u; b < nb; ++b) {
              if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) {
                out->terms[b].val = kNoVal;
              }
            }
            out->has_ret_val = false;
            out->ret_is_fp = false;
            out->ret_width = 0u;
            out->ret_abi_ambiguous = false;
            all_x0_scratch = false;
          }
        }
      }
      // The use scan is independent of the RET block: memoize it per value so
      // a function with many exits scans the instruction list once per x0 value.
      uint8_t* gp_xfer_memo = hex::arena_alloc_zeroed<uint8_t>(arena, out->num_insts ? out->num_insts : 1u);
      if (!gp_xfer_memo) return HEX_ERR_OOM;
      auto gp_only_fp_transfer_at_ret = [&](uint32_t id) -> bool {
        if (id >= out->num_insts) return false;
        if (gp_xfer_memo[id] == 0u) {
          gp_xfer_memo[id] = is_gp_only_for_fp_transfer(id, kNoVal, /*allow_cvt=*/true, live_non_ret) ? 2u : 1u;
        }
        return gp_xfer_memo[id] == 2u;
      };
      // D0/S0 at a RET defined by explicit scalar FP leaves (through COPY
      // and PHI) none of which has any use besides the return.
      // PR #10300, G-RECOMPILE 1050 (test_moved_argument_is_not_hidden_by_fp_leftover):
      // A call on just one branch creates a D0 PHI of incoming and clobbered
      // registers. Neither is a local FP definition competing with MOV X0,X19.
      // Reuse the bounded reachable-leaf walk, keeping real or unknown cases.
      enum class FpLeaves { UnusedScalar, ImplicitOnly };
      auto fp_leaves_match = [&](uint32_t root_id, FpLeaves kind, const IrInst* conversion) -> bool {
        uint32_t walk[32] = {root_id};
        uint32_t wcnt = 1u;
        bool saw_leaf = false;
        for (uint32_t j = 0u; j < wcnt; ++j) {
          const uint32_t id = walk[j];
          if (id >= out->num_insts) return false;
          if (kind == FpLeaves::UnusedScalar &&
              (((flag_used[id >> 5u] | non_flag_used[id >> 5u]) >> (id & 31u)) & 1u) != 0u) {
            return false;
          }
          const IrInst& fpi = out->insts[id];
          if (fpi.op == OP_COPY) {
            uint32_t s = 0u;
            while (s < wcnt && walk[s] != fpi.src0) ++s;
            if (s == wcnt) {
              if (wcnt == 32u) return false;
              walk[wcnt++] = fpi.src0;
            }
            continue;
          }
          if (fpi.op == OP_PHI) {
            if (!out->phi_args || fpi.phi_cnt == 0u ||
                fpi.phi_off > out->num_phi_args ||
                fpi.phi_cnt > out->num_phi_args - fpi.phi_off) {
              return false;
            }
            for (uint32_t k = 0u; k < fpi.phi_cnt; ++k) {
              const PhiArg& arm = out->phi_args[fpi.phi_off + k];
              if (arm.pred_blk >= nb) return false;
              if (!out->cfg.reachable_mask[arm.pred_blk]) continue;
              uint32_t s = 0u;
              while (s < wcnt && walk[s] != arm.val) ++s;
              if (s == wcnt) {
                if (wcnt == 32u) return false;
                walk[wcnt++] = arm.val;
              }
            }
            continue;
          }
          if (kind == FpLeaves::ImplicitOnly) {
            if (fpi.op != OP_PARAM && !(fpi.op == OP_CALL_CLOBBER && fpi.src0 < out->num_insts &&
                !(call_ret_is_scalar_fp && call_ret_is_scalar_fp[fpi.src0] && fpi.imm == 0u))) return false;
            saw_leaf = true;
            continue;
          }
          if (fpi.reg_class != REG_CLASS_VEC ||
              (fpi.vec_subview != VEC_SUB_S && fpi.vec_subview != VEC_SUB_D) ||
              (fpi.width != 32u && fpi.width != 64u) ||
              (conversion && fpi.width != conversion->width) ||
              (fpi.vec_arrangement != ARR_NONE && fpi.vec_arrangement != ARR_1D) ||
              fpi.op == OP_PARAM ||
              (fpi.op == OP_CALL_CLOBBER &&
               !(fpi.src0 < out->num_insts && call_ret_is_scalar_fp &&
                 call_ret_is_scalar_fp[fpi.src0] != 0u && fpi.imm == 0u))) {
            return false;
          }
          if (!conversion || &fpi == conversion) saw_leaf = true;
        }
        return saw_leaf;
      };
      auto is_unused_explicit_scalar_fp = [&](uint32_t root_id, const IrInst* conversion = nullptr) {
        return fp_leaves_match(root_id, FpLeaves::UnusedScalar, conversion);
      };
      // D0/S0 at a RET computed (FP arithmetic, select, conversion or FP
      // constant, through COPY and PHI) for nothing but the return. A leaf
      // fed by the D0-D3 clobber of a call that returns in X0 is not a
      // result (test_fp_return_excludes_clobbered_x0 case 6); a GP->FP
      // register transfer is not a computation (umov_w, v8_keep_lo64_phi).
      auto result_only_fp_compute = [&](uint32_t root_id) -> bool {
        uint32_t walk[32] = {root_id};
        uint32_t wcnt = 1u;
        bool saw_leaf = false;
        auto non_fp_clobber = [&](uint32_t id) -> bool {
          for (uint32_t h = 0u; id < out->num_insts && h < 64u && out->insts[id].op == OP_COPY; ++h)
            id = out->insts[id].src0;
          if (id >= out->num_insts) return false;
          const IrInst& c = out->insts[id];
          if (c.op != OP_CALL_CLOBBER || c.reg_class != REG_CLASS_VEC || c.src0 >= out->num_insts)
            return false;
          const uint32_t cid = c.src0;
          return call_has_genuine_gp_use[cid] != 0u ||
                 (call_ret_proto_known[cid] != 0u && (call_ret_fp_mask[cid] & 0xFu) == 0u);
        };
        for (uint32_t j = 0u; j < wcnt; ++j) {
          const uint32_t id = walk[j];
          if (id >= out->num_insts) return false;
          if ((((flag_used[id >> 5u] | non_flag_used[id >> 5u]) >> (id & 31u)) & 1u) != 0u) return false;
          const IrInst& fpi = out->insts[id];
          if (fpi.op == OP_COPY || fpi.op == OP_PHI) {
            const uint32_t n = fpi.op == OP_PHI ? fpi.phi_cnt : 1u;
            if (fpi.op == OP_PHI && (!out->phi_args || n == 0u || fpi.phi_off > out->num_phi_args ||
                                     n > out->num_phi_args - fpi.phi_off)) return false;
            for (uint32_t k = 0u; k < n; ++k) {
              uint32_t in_id = fpi.src0;
              if (fpi.op == OP_PHI) {
                const PhiArg& arm = out->phi_args[fpi.phi_off + k];
                if (arm.pred_blk >= nb) return false;
                if (!out->cfg.reachable_mask[arm.pred_blk]) continue;
                in_id = arm.val;
              }
              uint32_t sidx = 0u;
              while (sidx < wcnt && walk[sidx] != in_id) ++sidx;
              if (sidx == wcnt) {
                if (wcnt == 32u) return false;
                walk[wcnt++] = in_id;
              }
            }
            continue;
          }
          if (fpi.reg_class != REG_CLASS_VEC ||
              (fpi.vec_subview != VEC_SUB_S && fpi.vec_subview != VEC_SUB_D) ||
              (fpi.width != 32u && fpi.width != 64u) ||
              (fpi.vec_arrangement != ARR_NONE && fpi.vec_arrangement != ARR_1D)) return false;
          const bool is_const = fpi.op == OP_FP_MOV && fpi.subop == FP_MOV_IMM;
          if (!is_const && !is_scalar_fp_compute(fpi.op)) return false;
          if (non_fp_clobber(fpi.src0) || non_fp_clobber(fpi.src1) || non_fp_clobber(fpi.src2))
            return false;
          saw_leaf = true;
        }
        return saw_leaf;
      };
      // Run at most once, using the same linear worklist as the other uses.
      uint32_t* reads_through_phi = nullptr;
      // Whether D0/S0 at RET is an explicit scalar that only RET reads. A join
      // is followed; a direct call clobber is not such a value, because
      // `m = frexp(x, &e); return e;` discards the callee's D0.
      auto fp_kept_only_for_ret = [&](uint32_t b) -> bool {
        const uint32_t rv = ret_vec[b];
        // result_only_fp_compute() decides for a computed D0, and rejects one
        // fed by the clobber of a call that returns in X0.
        if (rv < out->num_insts && is_scalar_fp_compute(out->insts[rv].op))
          return result_only_fp_compute(rv);
        return unused_explicit_scalar_fp_width(b) != 0u ||
               (rv < out->num_insts && out->insts[rv].op == OP_PHI &&
                is_unused_explicit_scalar_fp(rv));
      };
      // Whether every value X0 can hold at RET (through COPY and PHI) is also
      // read by something else. Fails toward "not consumed" on a malformed PHI
      // or when the walk does not fit, so the caller keeps its GP reading.
      auto x0_consumed_before_ret = [&](uint32_t root_id) -> bool {
        uint32_t walk[64] = {root_id};
        uint32_t wcnt = 1u;
        bool saw_leaf = false;
        auto push = [&](uint32_t id) -> bool {
          for (uint32_t s = 0u; s < wcnt; ++s) if (walk[s] == id) return true;
          if (wcnt == 64u) return false;
          walk[wcnt++] = id;
          return true;
        };
        for (uint32_t j = 0u; j < wcnt; ++j) {
          const uint32_t id = walk[j];
          if (id >= out->num_insts) return false;
          const IrInst& gi = out->insts[id];
          if ((read_used[id >> 5u] >> (id & 31u)) & 1u) {
            saw_leaf = true;
            continue;
          }
          if (gi.op == OP_COPY) {
            if (!push(gi.src0)) return false;
            continue;
          }
          if (gi.op != OP_PHI || !out->phi_args || gi.phi_cnt == 0u ||
              gi.phi_off > out->num_phi_args || gi.phi_cnt > out->num_phi_args - gi.phi_off) {
            return false;
          }
          for (uint32_t k = 0u; k < gi.phi_cnt; ++k) {
            const PhiArg& arm = out->phi_args[gi.phi_off + k];
            if (arm.pred_blk >= nb) return false;
            if (out->cfg.reachable_mask[arm.pred_blk] && !push(arm.val)) return false;
          }
        }
        return saw_leaf;
      };
      for (uint32_t b = 0u; b < nb && all_x0_scratch; ++b) {
        if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_RET) continue;
        has_ret = true;
        uint32_t x0_id = out->terms[b].val;
        for (uint32_t hop = 0u; x0_id < out->num_insts && hop < 64u; ++hop) {
          if (out->insts[x0_id].op != OP_COPY) break;
          x0_id = out->insts[x0_id].src0;
        }
        bool cj_oom = false;
        const uint16_t cj_res = classify_joined_x0(x0_id, b, &cj_oom);
        if (cj_oom) return HEX_ERR_OOM;
        const bool is_unwritten = (cj_res == kJoinFp) || (cj_res == kJoinAllUnwritten) ||
            (x0_id >= out->num_insts) ||
            (out->insts[x0_id].op == OP_PARAM) ||
            (out->insts[x0_id].op == OP_CALL_CLOBBER) ||
            (call_fp_ret_clobbered_x0 && call_fp_ret_clobbered_x0[x0_id] != 0u) ||
            (call_ret_is_void && call_ret_is_void[x0_id] != 0u);
        bool is_scratch = is_unwritten;
        // REG-FP-LEFTOVER-MOVED-X0 (test_ir_decompile_native
        // test_moved_argument_is_not_hidden_by_fp_leftover):
        // `unsigned long f(S*p,double*d,unsigned long x){ d[0]*=p->f; ...;
        // return x; }` holds `mov x0,x2`, and D0 ends as an operand of fcmpe.
        // Expected: the integer x. It was published as `double f`, returning
        // that operand, because any X0 parameter counted as untouched (see
        // swift_x0_moved_param). An argument that only RET reads was moved
        // into X0 to be returned. One that is read elsewhere may be a leftover
        // address: `do { s += p->y; p = q; } while (s < lim); return s;` moves
        // X1 into X0 and compares D0. Its D0 wins if only RET reads it, as
        // before; when both are read, neither bank is proven.
        const bool aapcs_x0_moved_param = !eff_opts.is_swift_abi &&
            eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
            x0_id < out->num_insts && out->insts[x0_id].op == OP_PARAM &&
            out->insts[x0_id].reg_class == REG_CLASS_GP && out->insts[x0_id].imm != 0u;
        if (aapcs_x0_moved_param && ret_vec[b] < out->num_insts) {
          uint32_t rv = ret_vec[b];
          for (uint32_t hop = 0u; rv < out->num_insts && hop < 64u && out->insts[rv].op == OP_COPY; ++hop)
            rv = out->insts[rv].src0;
          if (rv < out->num_insts && out->insts[rv].op != OP_PARAM &&
              out->insts[rv].op != OP_CALL_CLOBBER &&
              !(out->insts[rv].op == OP_PHI && fp_leaves_match(rv, FpLeaves::ImplicitOnly, nullptr))) {
            if (!reads_through_phi) {
              reads_through_phi = hex::arena_alloc_zeroed<uint32_t>(arena, ret_words);
              if (!reads_through_phi) return HEX_ERR_OOM;
              propagate_uses(read_used, reads_through_phi);
            }
            const bool x0_read = (reads_through_phi[x0_id >> 5u] >> (x0_id & 31u)) & 1u;
            const bool fp_only_for_ret = fp_kept_only_for_ret(b) || result_only_fp_compute(rv);
            if (!x0_read || !fp_only_for_ret) {
              if (x0_read == !fp_only_for_ret) out->ret_abi_ambiguous = true;
              all_x0_scratch = false;
              break;
            }
          }
        }
        // Swift may return both X0 and D0. Without a declaration, a local
        // scalar FP computation alongside a written GP result is ambiguous,
        // even when X0 was also used as a pointer or conversion input.
        // Guard (PR #10016 adversarial review round 4, regression
        // test_ir_ssa_call_abi_native test_swift_moved_param_x0_is_written):
        // another argument moved into X0 (`mov x0, x1` or `mov x0, x20`) is
        // a written result, as in Swift `(n, a + b) -> (Int, Double)`
        // compiled to `fadd d0, d0, d1; mov x0, x1; ret`. Treating it as an
        // untouched X0 published `double f` and dropped n. Only the entry
        // X0 itself is unwritten here.
        const bool swift_x0_moved_param =
            x0_id < out->num_insts && out->insts[x0_id].op == OP_PARAM &&
            !(out->insts[x0_id].reg_class == REG_CLASS_GP && out->insts[x0_id].imm == 0u);
        if (eff_opts.is_swift_abi &&
            eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
            (!is_unwritten || swift_x0_moved_param) && ret_vec[b] < out->num_insts) {
          const uint32_t fp = ret_vec[b];
          const IrInst& f = out->insts[fp];
          if (f.reg_class == REG_CLASS_VEC && f.op != OP_PARAM &&
              f.op != OP_CALL_CLOBBER &&
              (f.vec_subview == VEC_SUB_S || f.vec_subview == VEC_SUB_D) &&
              (f.width == 32u || f.width == 64u) &&
              (((non_ret_used[fp >> 5u] >> (fp & 31u)) & 1u) == 0u)) {
            out->ret_abi_ambiguous = true;
            all_x0_scratch = false;
            break;
          }
        }
        // #10016, corpus 2072, test_fp_reload_across_opaque_call.
        // LDR D9; BL; FMOV D0,D9 deliberately restores an earlier scalar
        // after the call. The unused X0 of that call is weak evidence next
        // to an explicit return-only transfer. Swift may return both.
        if (!is_scratch && !eff_opts.is_swift_abi &&
            eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
            ret_vec[b] < out->num_insts && !call_ret_proto_known[x0_id] &&
            !call_has_gp_use_arr[x0_id]) {
          const auto& call = out->insts[x0_id];
          const auto& fp = out->insts[ret_vec[b]];
          if ((call.op == OP_CALL || call.op == OP_ICALL) && call.block == b && fp.block == b &&
              ret_vec[b] > x0_id && fp.op == OP_FP_MOV && fp.subop == FP_MOV_REG && fp.src0 < x0_id) {
            const auto& source = out->insts[fp.src0];
            is_scratch = source.op == OP_MEM_LOAD && source.reg_class == REG_CLASS_VEC &&
                         source.width == fp.width && is_unused_explicit_scalar_fp(ret_vec[b]) &&
                         !unconsumed_hi_fp_def_reaches_ret();
          }
        }
        if (!is_scratch &&
            eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::FP &&
            ret_vec[b] < out->num_insts) {
          // Under an authoritative FP return declaration, allow try_fp_ret to
          // validate an explicit scalar D0/S0 return even when X0 holds local
          // scratch or a side-effect call result. If D0/S0 has no consistent
          // explicit scalar definition, try_fp_ret will reject it and
          // declared_return_bank_mismatch will fail closed.
          uint32_t rv = ret_vec[b];
          for (uint32_t hop = 0u; rv < out->num_insts && hop < 64u; ++hop) {
            if (out->insts[rv].op != OP_COPY) break;
            rv = out->insts[rv].src0;
          }
          if (rv < out->num_insts) {
            if (is_unused_explicit_scalar_fp(rv) || direct_fp_zero(ret_vec[b])) is_scratch = true;
          }
        }
        if (!is_scratch) {
          const IrInst& x0_ins = out->insts[x0_id];
          const bool is_reload_or_const = (x0_ins.op == OP_MEM_LOAD || x0_ins.op == OP_CONST);
          const bool x0_flag_only =
              (((flag_used[x0_id >> 5u] >> (x0_id & 31u)) & 1u) != 0u) &&
              (((non_flag_used[x0_id >> 5u] >> (x0_id & 31u)) & 1u) == 0u);
          const bool v0_after_x0 = (x0_ins.block != b) || (ret_vec[b] > x0_id);
          const bool rv_ok = (ret_vec[b] < out->num_insts) &&
              (out->insts[ret_vec[b]].block == b) &&
              (is_scalar_fp_compute(out->insts[ret_vec[b]].op) ||
               (x0_ins.op == OP_MEM_LOAD && out->insts[ret_vec[b]].op == OP_FP_MOV &&
                out->insts[ret_vec[b]].subop == FP_MOV_REG) ||
               // -O0 epilogue: the result is reloaded into s0/d0 after x0 served a loop compare.
               (x0_ins.op == OP_MEM_LOAD && out->insts[ret_vec[b]].op == OP_MEM_LOAD &&
                out->insts[ret_vec[b]].reg_class == REG_CLASS_VEC)) &&
              (((non_ret_used[ret_vec[b] >> 5u] >> (ret_vec[b] & 31u)) & 1u) == 0u);
          is_scratch = eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP &&
                       is_reload_or_const && x0_flag_only && v0_after_x0 && rv_ok;
          if (!is_scratch && eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP &&
              (!eff_opts.is_swift_abi ||
               eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::FP))
            is_scratch = x0_fp_residue(x0_id);
          // BUG-1 / BUG-4: a non-constant GP value (e.g. unprototyped GP call
          // fed into ucvtf/scvtf, or sxtw scratch fed into fmov dN, x0) whose
          // sole use is a non-escaping FP transfer/conversion that actually
          // contributes to an unused scalar FP result defined in block `b`
          // after `x0_id` is FP-routine scratch.
          // Swift ABI can return both GP (x0) and FP (d0) simultaneously in a
          // SWIFT_MULTI tuple, so never treat an x0->d0 conversion as scratch.
          if (!is_scratch && !eff_opts.is_swift_abi &&
              eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP &&
              gp_only_fp_transfer_at_ret(x0_id)) {
            const uint32_t rv_id = ret_vec[b];
            auto rv_depends_on_x0_fp_transfer = [&](uint32_t root_rv, uint32_t gp_id) -> bool {
              uint32_t vw[128] = {root_rv};
              uint32_t vc = 1u;
              auto push_v = [&](uint32_t arg) -> bool {
                if (arg == kNoVal || arg >= out->num_insts) return true;
                for (uint32_t s = 0u; s < vc; ++s) if (vw[s] == arg) return true;
                if (vc == 128u) return false;  // Fail-closed: cannot prove dependency past cap.
                vw[vc++] = arg;
                return true;
              };
              for (uint32_t j = 0u; j < vc; ++j) {
                const uint32_t vid = vw[j];
                if (vid == kNoVal || vid >= out->num_insts) continue;
                const IrInst& vi = out->insts[vid];
                const bool is_x0_xfer =
                    ((vi.op == OP_FP_MOV && vi.subop == FP_MOV_FROM_GP) ||
                     vi.op == OP_FP_UCVTF || vi.op == OP_FP_SCVTF) &&
                    vi.src0 == gp_id;
                if (is_x0_xfer) return true;
                if (vi.op == OP_COPY) {
                  if (!push_v(vi.src0)) return false;
                } else if (vi.op == OP_PHI) {
                  if (!out->phi_args || vi.phi_cnt == 0u ||
                      vi.phi_off > out->num_phi_args ||
                      vi.phi_cnt > out->num_phi_args - vi.phi_off) {
                    return false;
                  }
                  for (uint32_t k = 0u; k < vi.phi_cnt; ++k) {
                    const PhiArg& arm = out->phi_args[vi.phi_off + k];
                    if (arm.pred_blk >= nb) return false;
                    if (out->cfg.reachable_mask[arm.pred_blk] && !push_v(arm.val)) return false;
                  }
                } else if (is_scalar_fp_compute(vi.op) || vi.op == OP_FP_MAX ||
                           vi.op == OP_FP_MIN || vi.op == OP_FP_MAXNM ||
                           vi.op == OP_FP_MINNM || vi.op == OP_FP_RINT ||
                           (vi.op == OP_FP_MOV && vi.subop == FP_MOV_REG) ||
                           vi.op == OP_NEON_INTRINSIC) {
                  if (!push_v(vi.src0) || !push_v(vi.src1) || !push_v(vi.src2)) return false;
                }
              }
              return false;
            };
            const bool fp_xfer_rv_ok = (rv_id != kNoVal && rv_id < out->num_insts) &&
                out->insts[rv_id].block == b &&
                (x0_ins.block != b || rv_id > x0_id) &&
                out->insts[rv_id].reg_class == REG_CLASS_VEC &&
                (out->insts[rv_id].vec_subview == VEC_SUB_S ||
                 out->insts[rv_id].vec_subview == VEC_SUB_D) &&
                (out->insts[rv_id].width == 32u || out->insts[rv_id].width == 64u) &&
                (is_scalar_fp_compute(out->insts[rv_id].op) ||
                 out->insts[rv_id].op == OP_FP_MAX ||
                 out->insts[rv_id].op == OP_FP_MIN ||
                 out->insts[rv_id].op == OP_FP_MAXNM ||
                 out->insts[rv_id].op == OP_FP_MINNM ||
                 out->insts[rv_id].op == OP_FP_RINT ||
                 (out->insts[rv_id].op == OP_FP_MOV &&
                  (out->insts[rv_id].subop == FP_MOV_REG ||
                   out->insts[rv_id].subop == FP_MOV_FROM_GP))) &&
                (((non_ret_used[rv_id >> 5u] >> (rv_id & 31u)) & 1u) == 0u) &&
                rv_depends_on_x0_fp_transfer(rv_id, x0_id);
            if (fp_xfer_rv_ok) is_scratch = true;
          }
        }
        // Guard (PR #10016 review round 3 F1, regression
        // test_ir_decompile_native test_result_only_fp_def_competes_with_x0):
        // `double A1(double a){ g(); return a*2.0; }` with g unprototyped
        // returned g's X0 as int64_t and dropped a*2.0; with gi declared
        // `int64_t`, `float C1(long c,float fl){ if (gi(c)) return fl*2.0f;
        // return 1.5f; }` did the same. A D0/S0 computed for nothing but the
        // return is a result as much as X0 is, so the bank stays unresolved
        // unless X0 is scratch. When another RET's D0 is the clobber of a
        // GP-returning call (Theorem T1), an FP return is already ruled out
        // (test_phi_read_skipped_by_correlated_branch_is_not_direct).
        if (!is_scratch && !eff_opts.is_swift_abi &&
            eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
            (combined_ret_evidence & kJoinProvenNonFpClobber) == 0u &&
            ret_vec[b] < out->num_insts) {
          uint32_t rv = ret_vec[b];
          for (uint32_t hop = 0u; rv < out->num_insts && hop < 64u; ++hop) {
            if (out->insts[rv].op != OP_COPY) break;
            rv = out->insts[rv].src0;
          }
          // R24: a dead FMOV of the zero does not disambiguate a page
          // base used for addressing from an FP return. Preserve both.
          const bool competing_zero = x0_id < out->num_insts &&
              out->insts[x0_id].op == OP_ADDR_GLOBAL && out->insts[x0_id].subop == 1u &&
              ((non_ret_used[x0_id >> 5u] >> (x0_id & 31u)) & 1u) &&
              direct_fp_zero(rv) && !(live_non_ret[rv >> 5u] & (1u << (rv & 31u)));
          // REG-FP-RELOAD-RETURN (test_ir_decompile_native
          // test_consumed_x0_does_not_hide_fp_result): `double f(V*a,unsigned*w)
          // { w[0]=w[0]*3+1; return a->y; }` ends in `ldr d0,[x0,#8]; ldr w0,[x1];
          // ...; str w0,[x1]; ret`. Expected: no complete result, because D0 is
          // loaded for nothing but RET while every value X0 can hold there was
          // already consumed. It was published as a GP function returning w[0],
          // since a load is not an FP computation. An X0 that only RET reads,
          // and a D0 used only as a memory copy, keep their old reading.
          // REG-FP-DUAL-USE (test_ir_decompile_native.cpp, both_used):
          // FSUB uses the loaded D0 that w2e returns. MADD leaves the stored
          // integer in X0. Both are plausible, so preserve both candidates.
          const bool dual_use = rv < out->num_insts && x0_id < out->num_insts &&
              out->insts[rv].op == OP_MEM_LOAD && out->insts[rv].reg_class == REG_CLASS_VEC &&
              ((out->insts[rv].vec_subview == VEC_SUB_D && out->insts[rv].width == 64u) ||
               (out->insts[rv].vec_subview == VEC_SUB_S && out->insts[rv].width == 32u)) &&
              (gp_xfer_flags[rv] & kFpOperand) && (gp_xfer_flags[x0_id] & kStoredValue);
          const bool consumed_x0_hides_fp =
              fp_kept_only_for_ret(b) && x0_consumed_before_ret(x0_id);
          if (rv < out->num_insts &&
              (result_only_fp_compute(rv) || competing_zero || consumed_x0_hides_fp || dual_use)) {
            out->ret_abi_ambiguous = true;
            all_x0_scratch = false;
            break;
          }
        }
        if (!is_scratch) all_x0_scratch = false;
        // If a callee returned multiple FP pieces (e.g. HFA in s0, s1) and any
        // upper piece (v1..v3) reaches TERM_RET, do not collapse the caller's
        // return to a single scalar v0. For unprototyped calls, require either
        // an actual consumer of v1..v3 (C-used) or that ret_vec[b] depends on
        // the same call's v0 clobber (C-paired). Fail closed on 128-node cap.
        auto v0_depends_on_call_v0 = [&](uint32_t v0_root, uint32_t cid) -> bool {
          // #10016: vec PHIs carry 128-bit SSA slots, not the scalar
          // result width. A shared RET may stop at a width conversion
          // if every forwarded leaf has that actual view. A width-restoring
          // consumer, mixed PHI, or an incomplete traversal cannot do so.
          auto keeps_converted_view = [&](const IrInst& cvt) {
            if (!eff_opts.check_executable_return_abi) return true;
            if (v0_root >= out->num_insts) return false;
            const IrInst& root = out->insts[v0_root];
            // #10016: even without a PHI, str d0 followed by fcvt s0,d0
            // needs the full D0. A caller-inferred float binding loses its
            // upper bits. See test_shared_ret_fcvt_views.
            // Review 4922902933: check the inferred binding and the
            // independent source uses separately. A guessed double must
            // not mask STR S0 before FCVT S0,D0 on a direct RET either.
            if (shared_cvt_views[cid] && shared_cvt_views[cid] != cvt.imm) return false;
            const bool used = (live_non_ret[cvt.src0 >> 5u] >> (cvt.src0 & 31u)) & 1u;
            if (used && shared_cvt_views[cvt.src0] != cvt.imm) return false;
            if (root.op != OP_PHI && root.op != OP_COPY) return root.width == cvt.width;
            // A sibling constant alone cannot establish the call's FP bank.
            // Require an enclosing FP declaration or an independent same-view
            // store. A narrower binding would fabricate D0's upper half.
            using Bank = SsaBuildOptions::ExplicitRetBank;
            if (eff_opts.explicit_ret_bank == Bank::GP ||
                (eff_opts.explicit_ret_bank != Bank::FP && !used) ||
                (cvt.imm != 32u && cvt.imm != 64u)) return false;
            return is_unused_explicit_scalar_fp(v0_root, &cvt);
          };
          uint32_t vw[128] = {v0_root};
          uint32_t vc = 1u;
          bool overflowed = false;
          auto push_v = [&](uint32_t arg) {
            if (arg == kNoVal || arg >= out->num_insts) return;
            for (uint32_t s = 0u; s < vc; ++s) if (vw[s] == arg) return;
            if (vc == 128u) { overflowed = true; return; }
            vw[vc++] = arg;
          };
          for (uint32_t j = 0u; j < vc; ++j) {
            if (overflowed) return true;
            const uint32_t vid = vw[j];
            if (vid == kNoVal || vid >= out->num_insts) continue;
            const IrInst& vi = out->insts[vid];
            if (vi.op == OP_CALL_CLOBBER) {
              if (vi.subop == CLOBBER_FULL && vi.reg_class == REG_CLASS_VEC &&
                  vi.imm == 0u && vi.src0 == cid) {
                return true;
              }
              if (vi.subop == CLOBBER_KEEP_LO64 && vi.reg_class == REG_CLASS_VEC) {
                push_v(vi.src1);
              }
              continue;
            }
            if (vi.op == OP_COPY) {
              push_v(vi.src0);
            } else if (vi.op == OP_PHI) {
              if (!out->phi_args || vi.phi_cnt == 0u ||
                  vi.phi_off > out->num_phi_args ||
                  vi.phi_cnt > out->num_phi_args - vi.phi_off) {
                return true;
              }
              for (uint32_t k = 0u; k < vi.phi_cnt; ++k) {
                const PhiArg& arm = out->phi_args[vi.phi_off + k];
                if (arm.pred_blk >= nb) return true;
                if (out->cfg.reachable_mask[arm.pred_blk]) {
                  push_v(arm.val);
                }
              }
            } else if (vi.op == OP_FP_CVT && vi.imm != vi.width &&
                       vi.src0 < out->num_insts && out->insts[vi.src0].op == OP_CALL_CLOBBER &&
                       out->insts[vi.src0].src0 == cid && out->insts[vi.src0].imm == 0u &&
                       !call_ret_proto_known[cid] && call_fp_ret_clobbered_x0[cid] &&
                       keeps_converted_view(vi)) {
              // #10016: rule out an HFA in Recompile only when the final
              // return view is still the converted width. An intermediate
              // D0 -> S0 -> D0 can leave the forwarded D1 piece intact.
              // AAPCS64 §5.9.5: HFA elements must share one fundamental FP type.
              // A width-changing `fcvt s0, d0` / `fcvt d0, s0` on v0 without
              // touching v1..v3 (e.g. `bl strtod; fcvt s0, d0; ret`, corpus idx 826)
              // rules out forwarding a callee HFA in (v0, v1..v3).
              continue;
            } else if (is_scalar_fp_compute(vi.op) || vi.op == OP_FP_MAX ||
                       vi.op == OP_FP_MIN || vi.op == OP_FP_MAXNM ||
                       vi.op == OP_FP_MINNM || vi.op == OP_FP_RINT ||
                       (vi.op == OP_FP_MOV && vi.subop == FP_MOV_REG)) {
              push_v(vi.src0);
              push_v(vi.src1);
              push_v(vi.src2);
            }
          }
          return overflowed;
        };
        auto has_live_fp_hi_piece = [&](uint32_t root, uint32_t v0_root) -> bool {
          uint32_t walk[128] = {root};
          uint32_t count = 1u;
          bool saw_paired_v0 = false;
          bool saw_proven_non_fp_hi_clobber = false;
          for (uint32_t j = 0u; j < count; ++j) {
            const uint32_t id = walk[j];
            if (id == kNoVal || id >= out->num_insts) continue;
            const IrInst& ins = out->insts[id];
            if (ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_FULL &&
                ins.reg_class == REG_CLASS_VEC && ins.imm >= 1u && ins.imm <= 3u) {
              const uint32_t cid = ins.src0;
              if (cid == kNoVal || cid >= out->num_insts) return true;
              if (call_ret_proto_known && call_ret_fp_mask && call_ret_proto_known[cid] != 0u) {
                if (((call_ret_fp_mask[cid] >> ins.imm) & 1u) != 0u) return true;
                if (!eff_opts.is_swift_abi && (call_ret_fp_mask[cid] & 0xFu) == 0u) {
                  saw_proven_non_fp_hi_clobber = true;
                }
                continue;
              }
              const bool c_used =
                  (live_non_ret && ((live_non_ret[id >> 5u] >> (id & 31u)) & 1u) != 0u) ||
                  (((flag_used[id >> 5u] >> (id & 31u)) & 1u) != 0u);
              if (c_used) return true;
              if (v0_depends_on_call_v0(v0_root, cid)) {
                saw_paired_v0 = true;
              } else if (!eff_opts.is_swift_abi && call_has_genuine_gp_use[cid] != 0u) {
                saw_proven_non_fp_hi_clobber = true;
              }
              continue;
            }
            if (ins.op == OP_COPY) {
              uint32_t seen = 0u;
              while (seen < count && walk[seen] != ins.src0) ++seen;
              if (seen == count) {
                if (count == 128u) return true;
                walk[count++] = ins.src0;
              }
            } else if (ins.op == OP_PHI) {
              if (!out->phi_args || ins.phi_cnt == 0u ||
                  ins.phi_off > out->num_phi_args ||
                  ins.phi_cnt > out->num_phi_args - ins.phi_off) {
                return true;
              }
              for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
                const PhiArg& arm = out->phi_args[ins.phi_off + k];
                if (arm.pred_blk >= nb) return true;
                if (!out->cfg.reachable_mask[arm.pred_blk]) continue;
                const uint32_t pv = arm.val;
                uint32_t seen = 0u;
                while (seen < count && walk[seen] != pv) ++seen;
                if (seen == count) {
                  if (count == 128u) return true;
                  walk[count++] = pv;
                }
              }
            }
          }
          return saw_paired_v0 && !saw_proven_non_fp_hi_clobber;
        };
        // Guard (PR #10016, regression test_ir_decompile_native
        // test_forwarded_v0_with_hi_piece_returns_this "used_pair"):
        // `if (c) { z = cg(); *p = cimag(z); return creal(z); } return a;`
        // was published as void; expected: unsupported (ambiguous).
        // Whether a call's FP result is used as one: a prototype says V0 is
        // an FP result, or one of its upper V1..V3 pieces is consumed, so the
        // call returned an FP aggregate whose V0 is a real value too.
        auto call_fp_result_used = [&](uint32_t cid) -> bool {
          if (cid == kNoVal || cid >= out->num_insts) return true;
          if (call_ret_proto_known && call_ret_fp_mask && call_ret_proto_known[cid] != 0u) {
            return (call_ret_fp_mask[cid] & 1u) != 0u;
          }
          for (uint32_t id = 0u; id < out->num_insts; ++id) {
            const IrInst& ci = out->insts[id];
            if (ci.op != OP_CALL_CLOBBER || ci.src0 != cid || ci.reg_class != REG_CLASS_VEC ||
                ci.imm < 1u || ci.imm > 3u) {
              continue;
            }
            if ((live_non_ret && ((live_non_ret[id >> 5u] >> (id & 31u)) & 1u) != 0u) ||
                ((flag_used[id >> 5u] >> (id & 31u)) & 1u) != 0u) {
              return true;
            }
          }
          return false;
        };
        // Whether V0 at RET is computed here, as opposed to only forwarding
        // (through COPY/PHI) entry values and call clobbers, which also reach
        // RET in every function that does not return in V0. Fails toward
        // "computed" on malformed PHIs or a walk that does not finish.
        // A clobber reaching RET directly keeps its void reading. Joined with
        // other values, the clobber of a call whose FP result is used
        // (`if (c) { z = cg(); *p = cimag(z); return creal(z); } return a;`)
        // is a value the join selects, as any other PHI input would be.
        auto v0_is_computed = [&](uint32_t root) -> bool {
          uint32_t vw[128] = {root};
          uint32_t vc = 1u;
          for (uint32_t j = 0u; j < vc; ++j) {
            const uint32_t vid = vw[j];
            if (vid == kNoVal || vid >= out->num_insts) return true;
            const IrInst& vi = out->insts[vid];
            if (vi.op == OP_CALL_CLOBBER) {
              if (j != 0u && vi.reg_class == REG_CLASS_VEC && call_fp_result_used(vi.src0)) {
                return true;
              }
              continue;
            }
            if (vi.op == OP_PARAM) continue;
            // Guard (PR #10016, corpus idx 3839/3285/3822, regression
            // test_ir_decompile_native test_consumed_q_copy_not_computed_v0):
            // A 128-bit vector load (`ldr q0` / `ldp q0, q1`) that is already
            // consumed by a live non-RET instruction (e.g. `str q0` / `stp q0, q1`
            // struct copy in `T& operator=(const T&)`) is memcpy scratch, not a
            // competing scalar/HFA FP return value.
            if (vi.op == OP_MEM_LOAD && vi.reg_class == REG_CLASS_VEC && vi.width == 128u &&
                live_non_ret && ((live_non_ret[vid >> 5u] >> (vid & 31u)) & 1u) != 0u) {
              continue;
            }
            auto push_v = [&](uint32_t arg) -> bool {
              for (uint32_t s = 0u; s < vc; ++s) if (vw[s] == arg) return true;
              if (vc == 128u) return false;
              vw[vc++] = arg;
              return true;
            };
            if (vi.op == OP_COPY) {
              if (!push_v(vi.src0)) return true;
              continue;
            }
            if (vi.op != OP_PHI || !out->phi_args || vi.phi_cnt == 0u ||
                vi.phi_off > out->num_phi_args || vi.phi_cnt > out->num_phi_args - vi.phi_off) {
              return true;
            }
            for (uint32_t k = 0u; k < vi.phi_cnt; ++k) {
              const PhiArg& arm = out->phi_args[vi.phi_off + k];
              if (arm.pred_blk >= nb) return true;
              if (out->cfg.reachable_mask[arm.pred_blk] && !push_v(arm.val)) return true;
            }
          }
          return false;
        };
        auto same_declared_fp_return_pair = [&](uint32_t lo, uint32_t hi, uint32_t reg) {
          auto strip = [&](uint32_t id) {
            for (uint32_t hop = 0u; hop < 64u && id < out->num_insts; ++hop) {
              if (out->insts[id].op != OP_COPY) return id;
              id = out->insts[id].src0;
            }
            return kNoVal;
          };
          lo = strip(lo);
          hi = strip(hi);
          if (lo >= out->num_insts || hi >= out->num_insts) return false;
          const IrInst& l = out->insts[lo];
          const IrInst& h = out->insts[hi];
          const uint32_t cid = l.src0;
          return l.op == OP_CALL_CLOBBER && h.op == OP_CALL_CLOBBER &&
                 l.subop == CLOBBER_FULL && h.subop == CLOBBER_FULL &&
                 l.reg_class == REG_CLASS_VEC && h.reg_class == REG_CLASS_VEC &&
                 l.imm == 0u && h.imm == reg && h.src0 == cid &&
                 cid < out->num_insts && call_ret_proto_known && call_ret_fp_mask &&
                 call_ret_proto_known[cid] != 0u &&
                 (call_ret_fp_mask[cid] & (1u | (1u << reg))) == (1u | (1u << reg));
        };
        for (uint32_t k = 0u; k < 3u && all_x0_scratch; ++k) {
          if (has_live_fp_hi_piece(ret_vec_hi[b * 3u + k], ret_vec[b])) {
            // A computed V0 plus a surviving possible aggregate piece is not
            // evidence of a void return. Preserve ambiguity before DCE.
            const uint32_t fp = ret_vec[b];
            const bool direct_declared_pair =
                eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
                same_declared_fp_return_pair(fp, ret_vec_hi[b * 3u + k], k + 1u);
            if (fp < out->num_insts && (v0_is_computed(fp) || direct_declared_pair) &&
                eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP) {
              out->ret_abi_ambiguous = true;
            }
            all_x0_scratch = false;
          }
        }
      }
      // #10016 (4914923283): BL; FCVT is compatible with a forwarded
      // X0 on one exit and an untouched input on another. Preserve the
      // FP expression in Display. A sibling FP constant cannot rule out
      // returning the call's X0, so require a declaration for executable C.
      // #10016 / 4924831904, test_ret_only_fcvt_marks_ambiguous_display.
      ambiguous_cvt_bank = (eff_opts.preserve_display_returns || eff_opts.check_executable_return_abi) &&
          eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
          has_gp_cvt_alternative && !conflicting_return_source && !unconsumed_hi_fp_def_reaches_ret();
      try_fp_ret = has_ret && all_x0_scratch;
    }
    // Guard (PR #10016 review round 3 F3, regression test_ir_decompile_native
    // test_gp_tailcall_exit_blocks_fp_return):
    // `int E1(long c,double*pd){ if (*pd>0.5) return c; return gi(c); }` with
    // gi declared `int64_t` never writes X0 and leaves the fcmp constant 0.5
    // in D0, so the FP fallback published `double E1` and converted gi's
    // integer result (with the FP fallback off it became `void E1`). A tail
    // call returns the callee's result unchanged: a callee declared to
    // return only in X0 puts the function in the GP bank.
    bool any_reachable_ret = false;
    for (uint32_t b = 0u; b < nb && !any_reachable_ret; ++b)
      any_reachable_ret = out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET;
    if (try_fp_ret && any_reachable_ret && !out->ret_abi_ambiguous &&
        out->call_arg_roots_v2 != nullptr) {
      for (uint32_t b = 0u; b < nb && try_fp_ret; ++b) {
        if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_TAILCALL) continue;
        const uint32_t tid = out->terms[b].val;
        if (tid >= out->num_insts || out->insts[tid].op != OP_TAILCALL) continue;
        SsaBuildOptions::SsaCallArgRootInfo info{};
        if (!out->call_arg_roots_v2(out->call_arg_roots_user, tid, out->insts[tid].imm, &info) ||
            !info.ret_proto_known || info.ret_is_void) continue;
        const uint64_t fp_mask = (info.ret_reg_mask >> SsaBuildOptions::kCallArgRootVecShift) & 0xFFULL;
        if ((info.ret_reg_mask & 1ULL) != 0ULL && fp_mask == 0ULL) {
          // The RET paths, which never write X0, would then return the
          // entry X0; that GP identity return is not modelled, so refuse
          // rather than publish FP or void.
          try_fp_ret = false;
          out->ret_abi_ambiguous = true;
        }
      }
    }
    // Guard (PR #10016 review thread 4834589005, regression
    // test_ir_decompile_native test_swift_passthrough_arg_with_other_bank_result):
    // Swift returns `(Int, Double)` in X0 and D0, so
    // `func pair(_ n: Int, _ p: UnsafePointer<Double>) -> (Int, Double) { (n, p.pointee) }`
    // is `ldr d0, [x1]; ret` and was published as `double f(a1, a2)`,
    // dropping n. An argument register (positionally evidenced because a
    // later argument register of its bank is read) that the function never
    // reads and returns unchanged is an exact pass-through, which only a
    // tuple component explains; without a declaration the result is
    // ambiguous. The mirror `fcvtzs x0, d1; ret` (`(Int(b), a)`) passes D0
    // through beside a computed X0. X0/D0 that is read (`ldr d0,[x0]`,
    // `scvtf d0,x0`) or not an argument (`ldr d0,[x20,#16]`,
    // `fadd d0,d0,d1`, `add x0,x0,#1`) keeps the single result.
    if (!out->ret_abi_ambiguous && eff_opts.is_swift_abi &&
        eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE) {
      uint8_t gp_param_read = 0u;   // bit r: the entry X<r> (r < 8) is read
      uint8_t vec_param_read = 0u;  // bit r: the entry V<r> (r < 8) is read
      auto root_of = [&](uint32_t v) -> uint32_t {
        for (uint32_t hop = 0u; v < out->num_insts && hop < 64u; ++hop) {
          if (out->insts[v].op != OP_COPY) return v;
          v = out->insts[v].src0;
        }
        return kNoVal;
      };
      auto entry_arg = [&](uint32_t v, uint8_t cls, uint64_t r) -> bool {
        const uint32_t x = root_of(v);
        return x < out->num_insts && out->insts[x].op == OP_PARAM &&
               out->insts[x].reg_class == cls && out->insts[x].imm == r;
      };
      auto mark_read = [&](uint32_t v) {
        const uint32_t x = root_of(v);
        if (x >= out->num_insts || out->insts[x].op != OP_PARAM || out->insts[x].imm >= 8u) return;
        const uint8_t bit = static_cast<uint8_t>(1u << out->insts[x].imm);
        if (out->insts[x].reg_class == REG_CLASS_GP) gp_param_read = static_cast<uint8_t>(gp_param_read | bit);
        if (out->insts[x].reg_class == REG_CLASS_VEC) vec_param_read = static_cast<uint8_t>(vec_param_read | bit);
      };
      for (uint32_t i = 0u; i < out->num_insts; ++i) {
        const IrInst& ins = out->insts[i];
        if (ins.dead != 0u || ins.op == OP_COPY || ins.op == OP_NOP) continue;
        if (ins.block < nb && !out->cfg.reachable_mask[ins.block]) continue;
        mark_read(ins.src0);
        mark_read(ins.src1);
        mark_read(ins.src2);
        if (out->phi_args && ins.phi_cnt > 0u && ins.phi_off <= out->num_phi_args &&
            ins.phi_cnt <= out->num_phi_args - ins.phi_off) {
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) mark_read(out->phi_args[ins.phi_off + k].val);
        }
        if (out->call_args && ins.call_arg_cnt > 0u && ins.call_arg_off <= out->num_call_args &&
            ins.call_arg_cnt <= out->num_call_args - ins.call_arg_off) {
          for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) mark_read(out->call_args[ins.call_arg_off + k]);
        }
      }
      bool any_ret = false, x0_pass_all = true, x0_computed_all = true, v0_pass_all = true;
      for (uint32_t b = 0u; b < nb; ++b) {
        if (!out->cfg.reachable_mask[b]) continue;
        if (out->terms[b].op != TERM_RET) {
          mark_read(out->terms[b].val);
          continue;
        }
        any_ret = true;
        const uint32_t x = root_of(out->terms[b].val);
        const bool x_pass = entry_arg(x, REG_CLASS_GP, 0u);
        x0_pass_all = x0_pass_all && x_pass;
        x0_computed_all = x0_computed_all && x < out->num_insts &&
                          out->insts[x].op != OP_PARAM && out->insts[x].op != OP_CALL_CLOBBER &&
                          out->insts[x].op != OP_CALLEE_SAVED;
        v0_pass_all = v0_pass_all && entry_arg(ret_vec[b], REG_CLASS_VEC, 0u);
      }
      const bool x0_dead_arg = (gp_param_read & 1u) == 0u && (gp_param_read & 0xFEu) != 0u;
      const bool v0_dead_arg = (vec_param_read & 1u) == 0u && (vec_param_read & 0xFEu) != 0u;
      if (any_ret && ((try_fp_ret && x0_pass_all && x0_dead_arg) ||
                      (!try_fp_ret && x0_computed_all && v0_pass_all && v0_dead_arg))) {
        out->ret_abi_ambiguous = true;
        try_fp_ret = false;
      }
    }
    uint8_t hfa_width = 0u;
    if (try_fp_ret && !out->ret_abi_ambiguous) {
      const size_t store_words = ret_words;
      uint32_t* stored = hex::arena_alloc_zeroed<uint32_t>(arena, store_words);
      if (!stored) return HEX_ERR_OOM;
      {
        for (uint32_t i = 0u; i < out->num_insts; ++i) {
          const IrInst& ins = out->insts[i];
          if (ins.op != OP_MEM_STORE || !out->cfg.reachable_mask[ins.block]) continue;
          uint32_t source = ins.src1;
          for (uint32_t hop = 0u; source < out->num_insts && hop < 64u; ++hop) {
            stored[source >> 5u] |= 1u << (source & 31u);
            if (out->insts[source].op != OP_COPY) break;
            source = out->insts[source].src0;
          }
        }
      }
      // A resolver-proven scalar return in D0/S0 is still a candidate
      // when the same value is stored. Require the competing X0 root to be
      // residue from that exact call, not an unrelated GP definition.
      auto strip_fwd = [&](uint32_t id) {
        for (uint32_t h = 0u; id < out->num_insts && h < 64u; ++h) {
          if (out->insts[id].op != OP_COPY) return id;
          id = out->insts[id].src0;
        }
        return kNoVal;
      };
      auto proven_forwarded_fp_pair = [&](uint32_t fp, uint32_t gp) -> bool {
        fp = strip_fwd(fp);
        gp = strip_fwd(gp);
        if (fp >= out->num_insts || gp >= out->num_insts || !out->call_arg_roots_v2) return false;
        const IrInst& v = out->insts[fp];
        const IrInst& call = out->insts[gp];
        if (v.op != OP_CALL_CLOBBER || v.reg_class != REG_CLASS_VEC ||
            v.subop != CLOBBER_FULL || v.imm != 0u || v.src0 != gp ||
            (v.width != 32u && v.width != 64u) ||
            (call.op != OP_CALL && call.op != OP_ICALL)) return false;
        SsaBuildOptions::SsaCallArgRootInfo info{};
        const uint64_t target = call.op == OP_CALL ? call.imm : 0ULL;
        return out->call_arg_roots_v2(out->call_arg_roots_user, gp, target, &info) &&
            info.ret_proto_known &&
            info.ret_reg_mask == (1ULL << SsaBuildOptions::kCallArgRootVecShift) &&
            info.ret_fp_bits == v.width;
      };
      // Guard (PR #10016 review thread 4838360660, regression
      // test_ir_decompile_native test_joined_forwarded_fp_survives_store):
      // `if (c) { d = gd(); *p = d; } else d = gd2(); return d;` with gd, gd2
      // declared `double` joins two proven call/clobber pairs in a shared
      // epilogue. The store veto then published `void`; a lone pair is
      // already kept as the return. Returning a defined D0 is also faithful
      // for a void function, whose callers ignore it. Each arm of matching
      // D0/X0 PHIs must be such a pair; widths are checked by the caller.
      auto proven_forwarded_fp = [&](uint32_t fp, uint32_t gp) -> bool {
        if (proven_forwarded_fp_pair(fp, gp)) return true;
        fp = strip_fwd(fp);
        gp = strip_fwd(gp);
        if (fp >= out->num_insts || gp >= out->num_insts || !out->phi_args) return false;
        const IrInst& fv = out->insts[fp];
        const IrInst& gv = out->insts[gp];
        if (fv.op != OP_PHI || gv.op != OP_PHI || fv.block != gv.block ||
            fv.phi_cnt == 0u || fv.phi_cnt != gv.phi_cnt ||
            fv.phi_off > out->num_phi_args || fv.phi_cnt > out->num_phi_args - fv.phi_off ||
            gv.phi_off > out->num_phi_args || gv.phi_cnt > out->num_phi_args - gv.phi_off) {
          return false;
        }
        bool any_arm = false;
        for (uint32_t k = 0u; k < fv.phi_cnt; ++k) {
          const PhiArg& fa = out->phi_args[fv.phi_off + k];
          if (fa.pred_blk >= nb) return false;
          if (!out->cfg.reachable_mask[fa.pred_blk]) continue;
          uint32_t ga = kNoVal;
          for (uint32_t m = 0u; m < gv.phi_cnt; ++m) {
            if (out->phi_args[gv.phi_off + m].pred_blk == fa.pred_blk) {
              ga = out->phi_args[gv.phi_off + m].val;
              break;
            }
          }
          if (ga == kNoVal || !proven_forwarded_fp_pair(fa.val, ga)) return false;
          any_arm = true;
        }
        return any_arm;
      };
      uint8_t fp_width = 0u;
      uint8_t proven_forwarded_width = 0u;
      bool consistent = stored != nullptr;
      bool any_scalar_def = false;
      bool any_poly_zero = false;
      for (uint32_t b = 0u; b < nb && consistent; ++b) {
        if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_RET) continue;
        const bool forwarded_fp = proven_forwarded_fp(ret_vec[b], out->terms[b].val);
        // Without a proven forwarded scalar result, observable non-return
        // uses may instead represent scratch from a void function.
        const bool declared_zero = eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::FP &&
                                   direct_fp_zero(ret_vec[b]);
        if (!forwarded_fp && !declared_zero && any_x0_written && ret_vec[b] < out->num_insts &&
            ((non_flag_used[ret_vec[b] >> 5u] >> (ret_vec[b] & 31u)) & 1u) != 0u) {
          consistent = false;
          break;
        }
        // Bounded graph walk: unusual long/large PHI networks stay ambiguous.
        uint32_t defs[128] = {ret_vec[b]};
        uint32_t count = 1u;
        bool block_has_arm = false;
        for (uint32_t j = 0u; j < count && consistent; ++j) {
          const uint32_t id = defs[j];
          if (id >= out->num_insts || (!forwarded_fp && ((stored[id >> 5u] >> (id & 31u)) & 1u))) {
            consistent = false;
            break;
          }
          const IrInst& value = out->insts[id];
          if (value.op == OP_PHI || value.op == OP_COPY) {
            const uint32_t n = value.op == OP_PHI ? value.phi_cnt : 1u;
            for (uint32_t k = 0u; k < n; ++k) {
              const uint32_t incoming = value.op == OP_PHI
                  ? out->phi_args[value.phi_off + k].val : value.src0;
              uint32_t seen = 0u;
              while (seen < count && defs[seen] != incoming) ++seen;
              if (seen == count) {
                if (count == sizeof(defs) / sizeof(defs[0])) {
                  consistent = false;
                  break;
                }
                defs[count++] = incoming;
              }
            }
            continue;
          }
          // HEX-AUD-017: Incoming v0 parameter returned unmodified on a branch/loop-skip
          // path is compatible with any scalar float/double width established on another arm.
          // Failing input: aud017_c22k(&p, 1, 3.5) became void instead of returning 5.5.
          // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud017_c22k).
          if (value.op == OP_PARAM && value.reg_class == REG_CLASS_VEC && value.imm == 0ULL) {
            block_has_arm = true;
            continue;
          }
          // HEX-AUD-016: movi d0, #0 (ARR_1D zero) materializes both 0.0f and 0.0.
          if (value.op == OP_FP_MOV && value.subop == FP_MOV_IMM && value.imm == 0ULL &&
              value.vec_arrangement == ARR_1D) {
            block_has_arm = true;
            any_poly_zero = true;
            continue;
          }
          if (value.reg_class != REG_CLASS_VEC ||
              (value.vec_arrangement != ARR_NONE && value.vec_arrangement != ARR_1D) ||
              (value.vec_subview != VEC_SUB_S && value.vec_subview != VEC_SUB_D) ||
              (value.width != 32u && value.width != 64u)) {
            consistent = false;
            break;
          }
          if (forwarded_fp) {
            if (proven_forwarded_width && proven_forwarded_width != value.width &&
                eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP) {
              out->ret_abi_ambiguous = true;
            }
            proven_forwarded_width = value.width;
          }
          if (fp_width != 0u && fp_width != value.width) {
            // PR #10016 review thread 4838360673 residual edge case:
            // When one RET computes a local scalar FP (e.g. fmov s0, #1.0; ret)
            // and another RET forwards a proven conflicting-width FP call (bl fd; ret),
            // mark ret_abi_ambiguous before residue cleanup can wipe both roots to void.
            // Regression: cpp/tests/test_ir_decompile_native.cpp
            // (test_split_forwarded_fp_return_widths local-vs-forwarded case).
            if ((forwarded_fp || proven_forwarded_width != 0u) &&
                eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::GP) {
              out->ret_abi_ambiguous = true;
            }
            consistent = false;
            break;
          }
          fp_width = value.width;
          any_scalar_def = true;
          block_has_arm = true;
        }
        if (!block_has_arm) consistent = false;
      }
      // A polymorphic zero, alone or with an untouched entry v0, does not
      // establish a 64-bit return. Keep the return roots live and require
      // independent width evidence before publishing C.
      const bool deferred_fp_width = !any_scalar_def && any_poly_zero;
      if (consistent && ((any_scalar_def && fp_width != 0u) || deferred_fp_width)) {
        bool has_local_hfa_hi = false;
        for (uint32_t b = 0u; b < nb && !has_local_hfa_hi; ++b) {
          if (!out->cfg.reachable_mask[b] || out->terms[b].op != TERM_RET) continue;
          for (uint32_t k = 0u; k < 3u && !has_local_hfa_hi; ++k) {
            if (has_unused_local_hfa_hi_piece(ret_vec_hi[b * 3u + k], fp_width)) {
              has_local_hfa_hi = true;
            }
          }
        }
        if (has_local_hfa_hi) {
          // Local multi-register HFA/HVA return (v0, v1..v3) cannot be lowered
          // through single-root TERM_RET without silently dropping v1..v3 via DCE.
          if (!eff_opts.is_swift_abi) hfa_width = fp_width;
          out->ret_abi_ambiguous = true;
        } else {
          out->has_ret_val = true;
          out->ret_is_fp = true;
          out->ret_width = fp_width;
          for (uint32_t b = 0u; b < nb; ++b) {
            if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) {
              uint32_t rv = ret_vec[b];
              if (fp_width == 32u && rv < out->num_insts) {
                const IrInst& ri = out->insts[rv];
                if (ri.op == OP_FP_MOV && ri.subop == FP_MOV_IMM && ri.imm == 0ULL &&
                    ri.vec_arrangement == ARR_1D) {
                  IrInst z32 = make_base_inst(OP_FP_MOV, 32u, ri.block, ri.pc);
                  z32.reg_class = REG_CLASS_VEC;
                  z32.vec_subview = VEC_SUB_S;
                  z32.subop = FP_MOV_IMM;
                  const uint32_t zid = add_inst(*out, z32);
                  if (zid == kNoVal) return HEX_ERR_OOM;
                  rv = zid;
                }
              }
              // Install the return root before SSA optimization/DCE.
              out->terms[b].val = rv;
            }
          }
        }
      }
    }
    // #10016: before DCE, keep a computed S0/D0 beside a competing
    // X0 result, and contiguous HFA candidates (fmul d0; fadd d1; ret).
    // A call clobber is not another expression to evaluate. See
    // test_swift_fp_return_with_unchanged_x0_is_consistent and
    // test_display_local_hfa_candidates.
    // In non-leaves an extra root can expose an unresolved clobber
    // (BL; FADD D0,D0,D0; RET, test_fp_return_excludes_clobbered_x0).
    // Only retain the independently established tuple in that case.
    // #10016 corpus 811, test_display_local_hfa_candidates. A leaf
    // computing D0 then D1 can return both through an AAPCS64 HFA.
    // Require the same contiguous local definitions on every exit.
    // Do not reinterpret forwarded registers, Swift tuples or a
    // competing GP return as an aggregate.
    bool typed_hfa = infer_local_hfa && hfa_width && !any_x0_written && !out->num_call_snaps;
    if (out->ret_abi_ambiguous && (typed_hfa || eff_opts.preserve_display_returns)) {
      // #10016, test_display_shared_scalar_graph: count distinct SSA
      // nodes, not paths through FADD D0,D0,D0. Only local constant
      // expressions are eligible. Record a node after its inputs succeed.
      uint32_t verified[32];
      uint32_t count = 0u;
      auto local_scalar = [&](auto&& self, uint32_t id, uint32_t depth) -> bool {
        if (id >= out->num_insts) return false;
        for (uint32_t k = 0u; k < count; ++k) if (verified[k] == id) return true;
        if (count + depth >= 32u) return false;
        const IrInst& v = out->insts[id];
        if (v.dead) return false;
        switch (v.op) {
          case OP_CONST: break;
          case OP_FP_MOV:
            if (v.subop != FP_MOV_IMM) return false;
            break;
          case OP_FP_ADD:
          case OP_FP_SUB:
          case OP_FP_MUL:
          case OP_FP_DIV:
            if (!self(self, v.src1, depth + 1u)) return false;
            [[fallthrough]];
          case OP_COPY:
          case OP_FP_ABS:
          case OP_FP_NEG:
          case OP_FP_SQRT:
            if (!self(self, v.src0, depth + 1u)) return false;
            break;
          default: return false;
        }
        verified[count++] = id;
        return true;
      };
      uint8_t arity = 0u;
      for (uint32_t b = 0u; b < nb; ++b) {
        if (!out->cfg.reachable_mask[b]) continue;
        if (out->terms[b].op == TERM_TAILCALL) typed_hfa = false;
        if (out->terms[b].op != TERM_RET) continue;
        if (ret_vec[b] >= out->num_insts) {
          typed_hfa = false;
          continue;
        }
        if (out->num_call_snaps && !hfa_width) {
          count = 0u;
          if (!local_scalar(local_scalar, ret_vec[b], 0u)) continue;
        }
        FpReturnCandidates pieces{};
        pieces.width = hfa_width ? hfa_width : out->insts[ret_vec[b]].width;
        if (pieces.width != 32u && pieces.width != 64u) continue;
        for (uint32_t i = 0u; i < 4u; ++i) {
          const uint32_t id = i ? ret_vec_hi[b * 3u + i - 1u] : ret_vec[b];
          if (id >= out->num_insts) break;
          const IrInst& v = out->insts[id];
          if (v.dead || v.reg_class != REG_CLASS_VEC || v.width != pieces.width ||
              v.vec_subview != (pieces.width == 32u ? VEC_SUB_S : VEC_SUB_D) ||
              v.op == OP_CALL_CLOBBER || v.op == OP_PARAM || v.op == OP_CALLEE_SAVED ||
              (i && (!hfa_width || !has_unused_local_hfa_hi_piece(id, pieces.width)))) break;
          pieces.ids[pieces.count++] = id;
        }
        if (!hfa_width || pieces.count >= 2u) out->fp_returns[b] = pieces;
        if (!typed_hfa) continue;
        if (!arity) arity = pieces.count;
        if (pieces.count < 2u || pieces.count != arity) typed_hfa = false;
        for (uint32_t i = 0u; i < pieces.count; ++i) {
          const auto& v = out->insts[pieces.ids[i]];
          if (v.op == OP_PHI || v.op == OP_COPY || v.vec_arrangement == ARR_1D)
            typed_hfa = false;
        }
        // #10016 / 4924831868, test_display_local_hfa_candidates.
        // A locally consumed D2 can also be a returned field. Only the
        // exact incoming lane can be restored by the HFA entry wrapper.
        for (uint32_t i = pieces.count; i < 4u && typed_hfa; ++i) {
          const uint32_t id = ret_vec_hi[b * 3u + i - 1u];
          if (id >= out->num_insts || out->insts[id].op != OP_PARAM ||
              out->insts[id].reg_class != REG_CLASS_VEC || out->insts[id].imm != i)
            typed_hfa = false;
        }
      }
      if (typed_hfa && arity >= 2u) {
        out->ret_abi_ambiguous = false;
        out->has_ret_val = true;
        out->ret_is_fp = true;
        out->ret_width = hfa_width;
        out->hfa_count = arity;
        for (uint32_t b = 0u; b < nb; ++b) {
          if (out->fp_returns[b].count) out->terms[b].val = kNoVal;
        }
      }
    }
    // #10016 R15 Role S (Cluster S3, corpus 2033): In Recompile mode on a
    // single-block, single-call AAPCS64 function, detect a proven post-call
    // 2-GP {x0, x1} return while failing closed on >2-GP or mixed SIMD returns.
    // A64W-R3-001 (test_ir_decompile_native): when a leaf computes
    // X0 = a+b and X1 = a^b and neither result is consumed, preserve
    // both register values. No source-level aggregate layout is assumed.
    // A temporary X1 used by X0, or a declared scalar, must stay scalar.
    const bool leaf = out->num_call_snaps == 0u;
    if ((eff_opts.check_executable_return_abi || (leaf && eff_opts.preserve_display_returns)) &&
        !eff_opts.is_swift_abi &&
        eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
        nb == 1u && out->terms[0].op == TERM_RET && (leaf || out->num_call_snaps == 1u) &&
        out->has_ret_val && !out->ret_is_fp && !out->ret_abi_ambiguous && !out->hfa_count) {
      const uint32_t call_id = leaf ? kNoVal : out->call_snaps[0].call_inst;
      auto follow_copy_id = [&](uint32_t v) -> uint32_t {
        for (uint32_t hop = 0u; v < out->num_insts && hop < 64u && out->insts[v].op == OP_COPY; ++hop)
          v = out->insts[v].src0;
        return v;
      };
      auto unused_gp_result = [&](uint32_t raw) -> bool {
        const uint32_t v = follow_copy_id(raw);
        if (v >= out->num_insts || (!leaf && v <= call_id)) return false;
        const IrInst& ins = out->insts[v];
        if (ins.dead || ins.reg_class != REG_CLASS_GP || ins.width != 64u) return false;
        if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_CALL_CLOBBER ||
            ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL || ins.op == OP_PHI)
          return false;
        if (((non_ret_used[v >> 5u] >> (v & 31u)) & 1u) != 0u ||
            ((flag_used[v >> 5u] >> (v & 31u)) & 1u) != 0u)
          return false;
        return true;
      };
      auto unused_vec_result = [&](uint32_t raw) -> bool {
        const uint32_t v = follow_copy_id(raw);
        if (v >= out->num_insts || (!leaf && v <= call_id)) return false;
        const IrInst& ins = out->insts[v];
        if (ins.dead || ins.reg_class != REG_CLASS_VEC) return false;
        if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_CALL_CLOBBER ||
            ins.op == OP_PHI)
          return false;
        return (((non_ret_used[v >> 5u] >> (v & 31u)) & 1u) == 0u);
      };
      // Unrelated scratch writes (ADD X0,X0,#1; EOR X1,X1,X2) are
      // equally unused. Without a call, require corroboration from two
      // distinct incoming GP arguments shared by both binary results.
      auto paired_leaf_inputs = [&]() {
        const auto lo = follow_copy_id(out->terms[0].val);
        const auto hi = follow_copy_id(single_ret_gp_hi[0]);
        if (lo == hi || lo >= out->num_insts || hi >= out->num_insts) return false;
        const auto& x = out->insts[lo];
        const auto& y = out->insts[hi];
        if (x.src2 != kNoVal || y.src2 != kNoVal) return false;
        auto argument = [&](uint32_t v) {
          return v < out->num_insts && out->insts[v].op == OP_PARAM &&
                 out->insts[v].reg_class == REG_CLASS_GP && out->insts[v].imm < 8u;
        };
        const auto a = follow_copy_id(x.src0), b = follow_copy_id(x.src1);
        if (a == b || !argument(a) || !argument(b)) return false;
        const auto c = follow_copy_id(y.src0), d = follow_copy_id(y.src1);
        return (a == c && b == d) || (a == d && b == c);
      };
      if (unused_gp_result(out->terms[0].val) && unused_gp_result(single_ret_gp_hi[0]) &&
          (!leaf || paired_leaf_inputs())) {
        if (unused_gp_result(single_ret_gp_hi[1]) ||
            unused_gp_result(single_ret_gp_hi[2]) ||
            unused_vec_result(ret_vec[0])) {
          out->ret_abi_ambiguous = true;
        } else {
          out->ret_gp_x1 = follow_copy_id(single_ret_gp_hi[0]);
        }
      }
    }
    // #10016 (3041), test_scaled_call_result. Keep the multiplication
    // alive through DCE. The unresolved X0:X1 candidate remains in the
    // final call bank. No return type has been proved at this stage.
    if (eff_opts.check_executable_return_abi && !eff_opts.is_swift_abi &&
        eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
        out->ret_abi_ambiguous && !out->ret_is_fp) {
      const uint32_t b = scaled_call_return_block(*out, ret_vec);
      if (b != kNoVal) {
        out->ret_is_fp = true;
        out->ret_width = 32u;
        out->terms[b].val = ret_vec[b];
      }
    }
    // #10016, test_saved_double_results. Preserve the final D values
    // through DCE without inferring a public HFA return type.
    if (infer_local_hfa && out->fp_returns &&
        (out->ret_abi_ambiguous || out->dec[word_count - 1u].kind == DEC_BL)) {
      uint32_t count = 0u;
      const auto b = saved_double_result_block(*out, &count);
      if (b != kNoVal) {
        // A guard between the final BL and RET can hide the FP bank
        // from same-block inference. Require both roots or fail closed.
        out->ret_abi_ambiguous = true;
        const bool guarded = out->blk_end[b] != word_count;
        FpReturnCandidates pieces{};
        pieces.width = 64u;
        for (uint32_t j = 0u; j < count; ++j) {
          const auto id = j ? ret_vec_hi[b * 3u + j - 1u] : ret_vec[b];
          if (id >= out->num_insts || out->insts[id].width != 64u ||
              out->insts[id].op != (j || guarded ? OP_FP_MOV : OP_FP_ADD)) break;
          pieces.ids[pieces.count++] = id;
        }
        if (pieces.count == count) out->fp_returns[b] = pieces;
      }
    }
    // REG-IV-S1-VEC128-RETURN (independent-verify FINDINGS S1): a full Q0
    // result was not a return candidate, so DCE deleted the whole body:
    //   add v2.4s,v1.4s,v0.4s; mla v2.4s,v1.4s,v0.4s; mov v0.16b,v2.16b; ret
    // became `void f(uint64_t a1) { return; }` without any loss flag.
    // f_simd_1(v0=0, v1=1) must return v0=1. Accept only when no X0 result
    // competes and every RET reaches a 128-bit definition of V0 that has no
    // other effect. `ldr q0,[x1]; str q0,[x0]; ret` stays void: Q0 is
    // the residue of a copy. So are the induction vector of a store loop
    // (`str q1,[x0,x2]; add v0.4s,v1.4s,v0.4s`, where only the loop PHI of V0 is
    // stored) and Q0 of `ld2 {v0.4s,v1.4s},[x0]; str q1,[x1]`: a register that
    // a structure or pair load fills beside one that is used. A local Q1
    // beside Q0 is an HVA, which one root cannot express: mark it ambiguous.
    // A tail branch on another path returns its callee's unknown result.
    // Regressions: test_vec128_return_inference,
    // tools/validation/independent-verify/regressions/f_simd_*.json.
    // The type returned as 128 bits is lane-agnostic; Q0 bits are unchanged.
    if (!out->has_ret_val && !out->ret_is_fp && !out->ret_abi_ambiguous && !out->hfa_count &&
        eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE && eff_opts.infer_vec128_return) {
      auto bit = [](const uint32_t* set, uint32_t id) { return ((set[id >> 5u] >> (id & 31u)) & 1u) != 0u; };
      auto is_vec_load = [](const IrInst& v) {
        return v.op == OP_MEM_LOAD || (v.op == OP_NEON_INTRINSIC &&
            (v.subop == 0xFDu || v.subop == IR_NEON_LD1R || v.subop == IR_NEON_LD_LANE ||
             v.subop == IR_NEON_LD_STRUCT_LANE));
      };
      // REG-VEC128-SIBLING-PHI: in `ldp q0,q1,[x0]; cbz w2,L; ldr q1,[x3];
      // L: str q1,[x1]; ret`, Q1 reaches the store through a PHI. That is a use.
      auto load_sibling_used = [&](uint32_t id) -> bool {
        if (!is_vec_load(out->insts[id])) return false;
        const uint64_t pc = out->insts[id].pc;
        auto used = [&](uint32_t s) {
          const IrInst& v = out->insts[s];
          return v.reg_class == REG_CLASS_VEC && !v.dead && is_vec_load(v) && bit(effect_live, s);
        };
        for (uint32_t s = id; s-- > 0u && out->insts[s].pc == pc;)
          if (used(s)) return true;
        for (uint32_t s = id + 1u; s < out->num_insts && out->insts[s].pc == pc; ++s)
          if (used(s)) return true;
        return false;
      };
      // Every definition reaching `root` fits a returned Q register. *defined
      // is set when one of them establishes the 128-bit width.
      auto fits_vec128 = [&](uint32_t root, uint32_t entry_reg, const uint32_t* consumed, bool* defined) -> bool {
        uint32_t defs[64] = {root};
        uint32_t count = 1u;
        for (uint32_t j = 0u; j < count; ++j) {
          const uint32_t id = defs[j];
          if (id >= out->num_insts) return false;
          const IrInst& v = out->insts[id];
          if (v.dead || v.reg_class != REG_CLASS_VEC) return false;
          if (v.op == OP_PARAM && v.imm == entry_reg) continue;
          if (bit(consumed, id) || bit(flag_used, id)) return false;
          if (v.op == OP_PHI || v.op == OP_COPY) {
            const uint32_t n = v.op == OP_PHI ? v.phi_cnt : 1u;
            for (uint32_t k = 0u; k < n; ++k) {
              const uint32_t in = v.op == OP_PHI ? out->phi_args[v.phi_off + k].val : v.src0;
              uint32_t seen = 0u;
              while (seen < count && defs[seen] != in) ++seen;
              if (seen != count) continue;
              if (count == sizeof(defs) / sizeof(defs[0])) return false;
              defs[count++] = in;
            }
            continue;
          }
          // `movi v0.2d,#0; ret` also materializes 0.0 and 0.0f, so a zero
          // alone does not establish a vector return (P1-2 regression 4 in
          // test_arm64_ir_ssa_native). It is compatible with one.
          if (v.width == 128u && v.op == OP_NEON_INTRINSIC && v.subop == IR_NEON_MOVI && v.imm == 0ULL) {
            // Beside an established Q0, a zero Q1 is the second piece of {q, 0}.
            if (entry_reg != 0u) *defined = true;
            continue;
          }
          if (v.width != 128u || v.op == OP_PARAM || v.op == OP_CALL_CLOBBER ||
              v.op == OP_CALLEE_SAVED || v.op == OP_CALL || v.op == OP_ICALL) return false;
          if (load_sibling_used(id)) return false;
          *defined = true;
        }
        return true;
      };
      bool q0_defined = false, all_vec = true, hva = false;
      for (uint32_t b = 0u; b < nb && all_vec; ++b) {
        if (!out->cfg.reachable_mask[b]) continue;
        if (out->terms[b].op == TERM_TAILCALL) all_vec = false;
        if (out->terms[b].op != TERM_RET) continue;
        // One RET may return the entry Q0 (`cbz w0,done; add v0...; ret; done: ret`)
        // when another one establishes the width.
        all_vec = fits_vec128(ret_vec[b], 0u, effect_live, &q0_defined);
        // The pieces of an HVA are contiguous: without Q1, Q2 and Q3 are scratch.
        bool q1_defined = false;
        if (all_vec && fits_vec128(ret_vec_hi[b * 3u], 1u, hfa_sink_live, &q1_defined)) hva = hva || q1_defined;
      }
      if (q0_defined && all_vec) {
        if (hva) out->ret_abi_ambiguous = true;
        out->has_ret_val = true;
        out->ret_is_fp = true;
        out->ret_width = 128u;
        for (uint32_t b = 0u; b < nb; ++b) {
          if (out->cfg.reachable_mask[b] && out->terms[b].op == TERM_RET) out->terms[b].val = ret_vec[b];
        }
      }
    }
    // REG-IV-S3-X0-WRITEBACK-RETURN (independent-verify FINDINGS S3): base
    // writeback moves X0 without setting any_x0_written, so a returned cursor
    // was published as `void` with no loss flag. Failing input:
    //   uint8_t *f(uint8_t *p, uint8_t v, uint32_t n)
    //   { for (i = 0; i < (n & 7); ++i) *p++ = v++; return p; }
    //   ands w8,w2,#7; b.eq end; loop: add w9,w1,#1; subs w8,w8,#1;
    //   strb w1,[x0],#1; mov w1,w9; b.ne loop; end: ret
    // f(p, 0, 1) must leave X0 == p + 1, and the output was `void f`.
    // clang -O1/-O2 emits those same words for the source without
    // `return p`, so the code does not say which one it was. Never pick a type
    // there: mark the return ambiguous (Display reports the loss, Recompile
    // rejects) unless the user declared it.
    // A writeback that no other instruction reads (`str w1,[x0],#4; ret`) is
    // different: it only matters to the caller, just like `add x0,x0,#4; ret`,
    // so it is a result.
    // Regression: test_x0_writeback_return_inference.
    if (!out->has_ret_val && !out->ret_is_fp && !out->ret_abi_ambiguous && !out->hfa_count &&
        eff_opts.explicit_ret_bank != SsaBuildOptions::ExplicitRetBank::FP) {
      bool result_only = false;
      bool found = false;
      if (!find_returned_x0_writeback(arena, *out, &found, &result_only)) return HEX_ERR_OOM;
      if (found) {
        out->has_ret_val = true;
        out->ret_width = 64u;
        out->ret_abi_ambiguous = !result_only &&
            eff_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE;
      }
    }
    // Label the selected FP candidate after installing its roots. Taking
    // the generic ambiguous path earlier would remove the load or FCVT.
    if ((display_only_gp_load || ambiguous_cvt_bank) && out->ret_is_fp)
      out->ret_abi_ambiguous = true;
    }  // Infer a return only when the enclosing function is not explicitly void.
  }

  if (out->inst_overflow) return HEX_ERR_OOM;

  // REG-LARGE-FUNCTION-MEMORY: later passes append few instructions. Leave
  // them ample room and return the rest together with the lift temporaries.
  // Passes stop rewriting when the array is full, so functions that always
  // fitted keep the capacity, and with it the text, that they had.
  const uint64_t keep_insts = static_cast<uint64_t>(out->num_insts) + out->num_insts / 4u + 4096u;
  if (out->inst_cap > 65536u && keep_insts < out->inst_cap) out->inst_cap = static_cast<uint32_t>(keep_insts);
  arena.restore(end_of_insts());
  const uint32_t keep_args = out->num_phi_args > 0u ? out->num_phi_args : 1u;
  PhiArg* kept_args = arena.alloc<PhiArg>(keep_args);
  if (!kept_args) return HEX_ERR_OOM;
  __builtin_memmove(kept_args, out->phi_args, sizeof(PhiArg) * static_cast<size_t>(out->num_phi_args));
  out->phi_args = kept_args;
  out->phi_arg_cap = keep_args;

  // Build per-block instruction index arrays (PHIs first, then program order)
  out->blk_ir_off = hex::arena_alloc_zeroed<uint32_t>(arena, nb + 1u);
  out->blk_ir_cnt = hex::arena_alloc_zeroed<uint32_t>(arena, nb);
  out->blk_ir_ids = arena.alloc<uint32_t>(out->num_insts + 1u);
  if (!out->blk_ir_off || !out->blk_ir_cnt || !out->blk_ir_ids) return HEX_ERR_OOM;

  for (uint32_t i = 0u; i < out->num_insts; ++i) {
    out->blk_ir_off[out->insts[i].block + 1u]++;
  }
  for (uint32_t b = 0u; b < nb; ++b) out->blk_ir_off[b + 1u] += out->blk_ir_off[b];
  for (uint32_t i = 0u; i < out->num_insts; ++i) {
    const uint32_t b = out->insts[i].block;
    out->blk_ir_ids[out->blk_ir_off[b] + out->blk_ir_cnt[b]++] = i;
  }
  out->total_blk_ir = out->num_insts;
  out->live_inst_count = out->num_insts;
  return HEX_OK;
}

// Walk the COPY/PHI sources of a register value at an unprototyped call.
// `wide`: true if some source is a non-parameter definition wider than 64 bits
// (a q-register value, not a scalar FP argument).
// Otherwise: true if some source is missing, dead or call-clobbered, that is,
// the caller did not set the register up on every path.
static bool is_aapcs64_ret_clobber_candidate(const SsaFunction& fn, const IrInst& v,
                                            const uint8_t* call_x0_used) {
  if (!call_x0_used || v.dead || v.op != OP_CALL_CLOBBER || v.subop != CLOBBER_FULL) return false;
  if (v.src0 >= fn.num_insts) return false;
  const IrInst& call_a = fn.insts[v.src0];
  if (call_a.dead || (call_a.op != OP_CALL && call_a.op != OP_ICALL)) return false;
  if (v.reg_class == REG_CLASS_GP) {
    // AAPCS64 §6.9 / Apple ARM64 ABI: non-Swift GP returns use only x0..x1
    // (<= 16 bytes); x2..x3 are GP return registers only under Swift ABI.
    const uint64_t max_ret_gp = fn.is_swift_abi ? 3ULL : 1ULL;
    return v.imm >= 1ULL && v.imm <= max_ret_gp && (fn.is_swift_abi || call_x0_used[v.src0] != 0u);
  }
  if (v.reg_class == REG_CLASS_VEC) {
    return v.imm <= 3ULL && (fn.is_swift_abi || call_x0_used[v.src0] == 0u);
  }
  return false;
}

static bool has_provably_nonreturn_clobber_arm(const SsaFunction& fn,
                                               uint32_t root,
                                               uint8_t reg_cls,
                                               uint32_t reg_idx,
                                               const uint8_t* call_x0_used,
                                               const uint8_t* call_fp_ret_used,
                                               MemSsaScratch& ms) {
  const uint32_t ni = fn.num_insts;
  if (root == kNoVal || root >= ni || fn.insts[root].dead || !call_x0_used) return false;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return false;
  // Follow OP_COPY to check that the reaching value is genuinely an OP_PHI.
  uint32_t cur = root;
  for (uint32_t step = 0u; step < ni && cur < ni; ++step) {
    if (fn.insts[cur].op == OP_COPY && fn.insts[cur].src0 < ni) cur = fn.insts[cur].src0;
    else break;
  }
  if (cur >= ni || fn.insts[cur].dead || fn.insts[cur].op != OP_PHI) return false;

  const uint32_t st = ms.next_stamp();
  uint32_t sp = 0u;
  ms.stamp[cur] = st;
  ms.worklist[sp++] = cur;
  while (sp > 0u) {
    const uint32_t id = ms.worklist[--sp];
    if (id >= ni) continue;
    const IrInst& ins = fn.insts[id];
    if (ins.op == OP_CALL_CLOBBER) {
      if ((ins.call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u) continue;
      // Known non-inferred return prototype on the clobbering call: every actual
      // return register carries IR_CALL_CLOBBER_RET_VAL, so any other clobbered
      // reg is provably scratch. Require ret_proto_known (not mere proto_known,
      // which can be set by an args-only prototype without return metadata;
      // PR #10016 review 0b527814-23fb-4eb8-bc3f-2a8b478060d6, regression
      // test_trailing_nonreturn_clobber_phi_trimming case 4).
      if (fn.call_arg_roots_v2 && ins.src0 < ni) {
        const IrInst& ci = fn.insts[ins.src0];
        if (!ci.dead && (ci.op == OP_CALL || ci.op == OP_ICALL)) {
          SsaBuildOptions::SsaCallArgRootInfo info{};
          const uint64_t target = (ci.op == OP_CALL) ? ci.imm : 0ULL;
          if (fn.call_arg_roots_v2(fn.call_arg_roots_user, ins.src0, target, &info) &&
              info.ret_proto_known && !info.proto_inferred) {
            return true;
          }
        }
      }
      if (reg_cls == REG_CLASS_GP) {
        // AAPCS64 §6.9 / Apple ARM64 ABI: non-Swift GP returns never occupy
        // x2..x7 (only x0..x1 for <=16B); Swift ABI uses x0..x3.
        // Note: check OP_CALL_CLOBBER even when DCE marked it dead before
        // unprototyped call-arg materialization (PR10016-TRAIL-CLOBBER).
        const uint32_t non_ret_gp = fn.is_swift_abi ? 4u : 2u;
        if (reg_idx >= non_ret_gp) return true;
        if (!fn.is_swift_abi && call_fp_ret_used && ins.src0 < ni &&
            call_fp_ret_used[ins.src0] != 0u) {
          // Prior call returned an FP/SIMD value in v0..v3 -> cannot also return in x1.
          return true;
        }
      } else if (reg_cls == REG_CLASS_VEC) {
        if (reg_idx >= 4u) return true;  // v4..v7 are never AAPCS64/Darwin return regs.
        if (!fn.is_swift_abi && ins.src0 < ni && call_x0_used[ins.src0] != 0u) {
          // Prior call returned a GP value in x0 -> cannot also return in v0..v3.
          return true;
        }
      }
      continue;
    }
    if (ins.dead) continue;
    if (!fn.is_swift_abi && reg_cls == REG_CLASS_GP && reg_idx == 0u &&
        (ins.op == OP_CALL || ins.op == OP_ICALL) &&
        call_fp_ret_used && call_fp_ret_used[id] != 0u) {
      return true;
    }
    if (ins.op == OP_COPY && ins.src0 < ni) {
      if (ms.stamp[ins.src0] != st) {
        ms.stamp[ins.src0] = st;
        ms.worklist[sp++] = ins.src0;
      }
      continue;
    }
    if (ins.op == OP_PHI && fn.phi_args && ins.phi_off <= fn.num_phi_args &&
        ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv < ni && ms.stamp[pv] != st) {
          ms.stamp[pv] = st;
          ms.worklist[sp++] = pv;
        }
      }
    }
  }
  return false;
}

static bool unproto_arg_source_fails(const SsaFunction& fn, uint32_t root, bool wide, MemSsaScratch& ms,
                                     const uint8_t* call_x0_used = nullptr,
                                     const uint8_t* call_fp_ret_used = nullptr,
                                     bool reject_fp_ret_residue = false,
                                     uint32_t fp_arg_reg = kNoVal) {
  const uint32_t ni = fn.num_insts;
  if (root >= ni) return true;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return true;
  const uint32_t st = ms.next_stamp();
  uint32_t nwork = 0u;
  ms.stamp[root] = st;
  ms.worklist[nwork++] = root;
  while (nwork > 0u) {
    const uint32_t id = ms.worklist[--nwork];
    if (id >= ni) return true;
    const IrInst& v = fn.insts[id];
    const bool is_proto_ret_clobber =
        (v.op == OP_CALL_CLOBBER) && ((v.call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u);
    // A known return register proves where the earlier call returned a value,
    // not whether an opaque later call consumes it. Preserve uncertainty for
    // unchanged or copy/phi-forwarded FP results instead of inventing an arg.
    if (reject_fp_ret_residue && is_proto_ret_clobber && v.reg_class == REG_CLASS_VEC &&
        (fp_arg_reg == kNoVal || v.imm == fp_arg_reg))
      return true;
    // A snapshot of vN containing a different physical return register's
    // SSA clobber proves an explicit cross-register write, even after COPY
    // folding; a same-register forwarded result still remains uncertain.
    if (!wide && (v.dead ||
                  (v.op == OP_CALL_CLOBBER && !is_proto_ret_clobber &&
                   !is_aapcs64_ret_clobber_candidate(fn, v, call_x0_used)) ||
                  (call_fp_ret_used && (v.op == OP_CALL || v.op == OP_ICALL) &&
                   call_fp_ret_used[id] != 0u))) {
      return true;
    }
    if (v.op == OP_COPY) {
      if (v.src0 >= ni) return true;
      if (ms.stamp[v.src0] != st) {
        ms.stamp[v.src0] = st;
        ms.worklist[nwork++] = v.src0;
      }
    } else if (v.op == OP_PHI) {
      if (!fn.phi_args || v.phi_cnt == 0u || v.phi_off > fn.num_phi_args ||
          v.phi_cnt > fn.num_phi_args - v.phi_off) return true;
      for (uint32_t p = 0u; p < v.phi_cnt; ++p) {
        const uint32_t pv = fn.phi_args[v.phi_off + p].val;
        if (pv >= ni) return true;
        if (ms.stamp[pv] != st) {
          ms.stamp[pv] = st;
          ms.worklist[nwork++] = pv;
        }
      }
    } else if (wide && v.op != OP_PARAM && v.op != OP_CALL_CLOBBER && v.width > 64u) {
      return true;
    }
  }
  return false;
}

// REG-CALLEE-VOID-X0 (test_overwritten_x0): the input must be the
// direct result of a call independently known to return void. A scalar,
// an inferred prototype or a join cannot establish this origin.
static bool drops_stale_x0(const SsaFunction& fn, const SsaCallRegSnapshot& sn,
                           const SsaBuildOptions::SsaCallArgRootInfo& info) {
  if (info.replaces_x0) return true;
  if (!info.overwrites_void_x0 || !fn.call_arg_roots_v2 || sn.gp[0] >= fn.num_insts) return false;
  const IrInst& prev = fn.insts[sn.gp[0]];
  if (prev.op != OP_CALL || prev.dead) return false;
  SsaBuildOptions::SsaCallArgRootInfo root{};
  return fn.call_arg_roots_v2(fn.call_arg_roots_user, sn.gp[0], prev.imm, &root) &&
         root.ret_proto_known && root.ret_is_void && !root.proto_inferred && !root.leaf_preserves_arg_tail;
}

// #10212 (test_objc_dispatch_display_native): keep the same input
// positions before DCE and in the final argument list. A clobber, mixed
// bank, or missing register cannot establish a forwarded GP prefix.
static uint32_t forwarded_gp_end(const SsaFunction& fn, const SsaCallRegSnapshot& sn,
                                 const SsaBuildOptions::SsaCallArgRootInfo& info,
                                 uint32_t gp_count, uint32_t fp_count, MemSsaScratch& ms) {
  // #10212 (test_objc_dispatch_display_native): a prepared D0 does
  // not replace a forwarded receiver. Keep X0 alone without inferring
  // any GP method arguments from a mixed register bank.
  if (fp_count && info.selector_stub && !info.nullary_stub) {
    const uint32_t v = sn.gp[0];
    if (v < fn.num_insts && !fn.insts[v].dead && fn.insts[v].op == OP_PARAM &&
        fn.insts[v].slot == kSlotX0) return 1u;
  }
  // REG-MACHO-SELECTOR-SLOT (wasm-first-migration, fixture 733):
  // BL setViewController: with no writes already has X0..X2 inline.
  // Preserve the X2 candidate across DCE when compacting away X1.
  // A tail B has no inline X2. Do not infer one from ':' alone.
  if (info.compact_selector && !info.nullary_stub && !gp_count && !fp_count &&
      fn.insts[sn.call_inst].op == OP_CALL &&
      sn.gp[2] < fn.num_insts && !fn.insts[sn.gp[2]].dead &&
      fn.insts[sn.gp[2]].op == OP_PARAM && fn.insts[sn.gp[2]].slot == kSlotX0 + 2u)
    return 3u;
  // REG-CALLEE-FORWARDED-GP (test_forwarded_gp_inputs): for MOV X0,#7;
  // BL add(X0,X1), retain the unchanged X1 before DCE and at emission.
  // Never promote a missing last operand to a possible return clobber by
  // extending the list. With no writes, B already carries X0,X1 and BL
  // carries X0..X2 inline. Only extend those lists, never truncate them.
  const bool mapped = info.callee_gp_end && !info.selector_stub && !info.msgsend_slots;
  const uint32_t end = mapped ? info.callee_gp_end : info.forwarded_gp_end;
  if (fp_count || end > 8u || end > kCallSnapGpRegs) return 0u;
  if (mapped) {
    if (end <= gp_count) return 0u;
    if (gp_count) {
      if (unproto_arg_source_fails(fn, sn.gp[gp_count - 1u], false, ms)) return 0u;
    } else if (end <= (fn.insts[sn.call_inst].op == OP_TAILCALL ? 2u : 3u)) {
      return 0u;
    }
  }
  for (uint32_t r = mapped ? gp_count : 2u; r < end; ++r) {
    const uint32_t v = sn.gp[r];
    if (v >= fn.num_insts || fn.insts[v].dead || fn.insts[v].op != OP_PARAM ||
        fn.insts[v].slot != kSlotX0 + r) return 0;
  }
  return end;
}

HexStatus optimize_arm64_ssa(hex::Arena& arena, SsaFunction& fn) {
  const uint32_t ni = fn.num_insts;
  const uint32_t nb = fn.num_blocks;
  if (ni == 0u || nb == 0u) return HEX_OK;

  hex::ArenaScope sc(arena);
  uint32_t* repl = arena.alloc<uint32_t>(ni + 1u);
  uint8_t* live = arena.alloc<uint8_t>(ni + 1u);
  uint32_t* work = arena.alloc<uint32_t>(ni + 1u);
  if (!repl || !live || !work) return HEX_ERR_OOM;
  MemSsaScratch ms_arg{};
  ms_arg.init(arena, ni);

  for (uint32_t i = 0u; i < ni; ++i) repl[i] = i;

  auto resolve = [&](uint32_t v) -> uint32_t {
    uint32_t hops = 0u;
    while (v != kNoVal && v < ni && repl[v] != v && hops < 32u) {
      v = repl[v];
      ++hops;
    }
    return v;
  };

  for (uint32_t iter = 0u; iter < 8u; ++iter) {
    bool changed = false;

    // 1. Rewrite all operands and memory tokens through repl[]
    for (uint32_t i = 0u; i < ni; ++i) {
      IrInst& ins = fn.insts[i];
      if (ins.dead) continue;
      if (ins.src0 != kNoVal) {
        const uint32_t r = resolve(ins.src0);
        if (r != ins.src0) { ins.src0 = r; changed = true; }
      }
      if (ins.src1 != kNoVal) {
        const uint32_t r = resolve(ins.src1);
        if (r != ins.src1) { ins.src1 = r; changed = true; }
      }
      if (ins.src2 != kNoVal) {
        const uint32_t r = resolve(ins.src2);
        if (r != ins.src2) { ins.src2 = r; changed = true; }
      }
      if (ins.mem_token != kNoVal) {
        const uint32_t r = resolve(ins.mem_token);
        if (r != ins.mem_token) { ins.mem_token = r; changed = true; }
      }
      if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
        const uint32_t r = resolve(static_cast<uint32_t>(ins.imm));
        if (r != ins.imm) { ins.imm = r; changed = true; }
      }
      if (ins.op == OP_PHI) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          PhiArg& pa = fn.phi_args[ins.phi_off + k];
          if (pa.val != kNoVal) {
            const uint32_t r = resolve(pa.val);
            if (r != pa.val) { pa.val = r; changed = true; }
          }
        }
      }
      if (fn.call_args && ins.call_arg_cnt > 0u &&
          ins.call_arg_off <= fn.num_call_args &&
          ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
          uint32_t& av = fn.call_args[ins.call_arg_off + k];
          if (av != kNoVal) {
            const uint32_t r = resolve(av);
            if (r != av) { av = r; changed = true; }
          }
        }
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) {
      if (fn.fp_returns && fn.fp_returns[b].canonicalize(resolve)) changed = true;
      if (fn.terms[b].val != kNoVal) {
        const uint32_t r = resolve(fn.terms[b].val);
        if (r != fn.terms[b].val) { fn.terms[b].val = r; changed = true; }
      }
    }
    if (fn.ret_gp_x1 != kNoVal) {
      const uint32_t r = resolve(fn.ret_gp_x1);
      if (r != fn.ret_gp_x1) { fn.ret_gp_x1 = r; changed = true; }
    }
    // W2a: keep pre-call register snapshots pointing at canonical values (not uses; no liveness).
    for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
      SsaCallRegSnapshot& sn = fn.call_snaps[c];
      for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) sn.gp[r] = resolve(sn.gp[r]);
      for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) sn.vec[v] = resolve(sn.vec[v]);
      sn.sp = resolve(sn.sp);
    }

    // 2. Trivial PHI elimination + Copy propagation + Int Const Fold + Deterministic Bit-Level FP
    for (uint32_t i = 0u; i < ni; ++i) {
      IrInst& ins = fn.insts[i];
      if (ins.dead) continue;

      if (ins.op == OP_PHI) {
        uint32_t same = kNoVal;
        bool trivial = true;
        bool all32 = (ins.reg_class == REG_CLASS_GP);
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t v = fn.phi_args[ins.phi_off + k].val;
          if (v == i) continue;
          if (v == kNoVal || v >= ni) { trivial = false; all32 = false; break; }
          if (fn.insts[v].width != 32u) all32 = false;
          if (same == kNoVal) same = v;
          else if (same != v) trivial = false;
        }
        if (trivial && same != kNoVal) {
          repl[i] = same;
          ins.dead = 1u;
          changed = true;
          continue;
        }
        if (all32 && ins.width != 32u) {
          ins.width = 32u;
          changed = true;
        }
        continue;
      }

      if (ins.op == OP_COPY && ins.src0 != kNoVal && ins.src0 < ni) {
        const IrInst& s0 = fn.insts[ins.src0];
        if (s0.op == OP_CONST) {
          ins.op = OP_CONST;
          ins.imm = mask_width(s0.imm, ins.width);
          ins.src0 = kNoVal;
          changed = true;
          continue;
        }
        if (ins.reg_class == REG_CLASS_GP && ins.width == 32u && s0.width > 32u) {
          // Identity folds are not identity on the enclosing X register after
          // a W write. Keep the zero-extending low word view explicit.
          ins.op = OP_ZEXT;
          ins.imm = 32ULL;
          changed = true;
          continue;
        }
        if (ins.width == s0.width || ins.width == 64u) {
          repl[i] = ins.src0;
          ins.dead = 1u;
          changed = true;
          continue;
        }
      }

      // Integer binary constant folding & algebraic identities
      if (ins.op >= OP_ADD && ins.op <= OP_ROR && ins.src0 < ni && ins.src1 < ni) {
        const IrInst& s0 = fn.insts[ins.src0];
        const IrInst& s1 = fn.insts[ins.src1];
        const bool c0 = (s0.op == OP_CONST);
        const bool c1 = (s1.op == OP_CONST);
        if (c0 && c1) {
          const IrOp orig_op = ins.op;
          ins.op = OP_CONST;
          ins.imm = fold_binop(orig_op, ins.width, s0.imm, s1.imm);
          ins.src0 = kNoVal;
          ins.src1 = kNoVal;
          changed = true;
          continue;
        }

        const uint64_t v0 = c0 ? mask_width(s0.imm, ins.width) : 0ULL;
        const uint64_t v1 = c1 ? mask_width(s1.imm, ins.width) : 0ULL;
        const uint64_t all_ones = (ins.width == 32u) ? 0xFFFFFFFFULL : ~0ULL;

        auto to_copy = [&](uint32_t src) {
          ins.op = OP_COPY;
          ins.src0 = src;
          ins.src1 = kNoVal;
          changed = true;
        };
        auto to_const = [&](uint64_t val) {
          ins.op = OP_CONST;
          ins.imm = mask_width(val, ins.width);
          ins.src0 = kNoVal;
          ins.src1 = kNoVal;
          changed = true;
        };

        switch (ins.op) {
          case OP_ADD:
            if (c1 && v1 == 0ULL) to_copy(ins.src0);
            else if (c0 && v0 == 0ULL) to_copy(ins.src1);
            break;
          case OP_SUB:
            if (c1 && v1 == 0ULL) to_copy(ins.src0);
            else if (ins.src0 == ins.src1) to_const(0ULL);
            break;
          case OP_MUL:
            if ((c1 && v1 == 0ULL) || (c0 && v0 == 0ULL)) to_const(0ULL);
            else if (c1 && v1 == 1ULL) to_copy(ins.src0);
            else if (c0 && v0 == 1ULL) to_copy(ins.src1);
            break;
          case OP_UDIV:
          case OP_SDIV:
            if (c1 && v1 == 0ULL) to_const(0ULL);
            else if (c1 && v1 == 1ULL) to_copy(ins.src0);
            break;
          case OP_AND:
            if ((c1 && v1 == 0ULL) || (c0 && v0 == 0ULL)) to_const(0ULL);
            else if (c1 && v1 == all_ones) to_copy(ins.src0);
            else if (c0 && v0 == all_ones) to_copy(ins.src1);
            else if (ins.src0 == ins.src1) to_copy(ins.src0);
            break;
          case OP_OR:
            if (c1 && v1 == 0ULL) to_copy(ins.src0);
            else if (c0 && v0 == 0ULL) to_copy(ins.src1);
            else if (ins.src0 == ins.src1) to_copy(ins.src0);
            break;
          case OP_XOR:
            if (c1 && v1 == 0ULL) to_copy(ins.src0);
            else if (c0 && v0 == 0ULL) to_copy(ins.src1);
            else if (ins.src0 == ins.src1) to_const(0ULL);
            break;
          case OP_SHL:
          case OP_LSR:
          case OP_ASR:
          case OP_ROR: {
            const uint32_t sh_mask = (ins.width == 32u) ? 31u : 63u;
            if (c1 && (v1 & sh_mask) == 0ULL) to_copy(ins.src0);
            break;
          }
          default:
            break;
        }
        continue;
      }

      // Integer unary & bitop constant folding
      if (((ins.op >= OP_NEG && ins.op <= OP_ZEXT) ||
           ins.op == OP_CLZ || ins.op == OP_RBIT ||
           (ins.op == OP_REV && ins.subop == BITOP_REV)) &&
          ins.src0 < ni) {
        const IrInst& s0 = fn.insts[ins.src0];
        if (s0.op == OP_CONST) {
          const IrOp orig_op = ins.op;
          ins.op = OP_CONST;
          ins.imm = fold_unop(orig_op, ins.subop, ins.width, s0.imm, ins.imm);
          ins.src0 = kNoVal;
          changed = true;
          continue;
        }
        if ((ins.op == OP_SEXT || ins.op == OP_ZEXT) && s0.width == ins.width &&
            ((s0.op == ins.op && s0.imm <= ins.imm) ||
             (ins.op == OP_SEXT && s0.op == OP_ZEXT && s0.imm < ins.imm))) {
          ins.op = OP_COPY;
          changed = true;
          continue;
        }
      }

      // Integer SELECT simplification
      if (ins.op == OP_SELECT && ins.src0 < ni && ins.src1 < ni && ins.src2 < ni) {
        if (ins.src1 == ins.src2) {
          ins.op = OP_COPY;
          ins.src0 = ins.src1;
          ins.src1 = kNoVal;
          ins.src2 = kNoVal;
          changed = true;
          continue;
        }
        const IrInst& fl = fn.insts[ins.src0];
        if ((fl.op == OP_FLAG_SUB || fl.op == OP_FLAG_ADD || fl.op == OP_FLAG_TST) &&
            fl.src0 < ni && fl.src1 < ni &&
            fn.insts[fl.src0].op == OP_CONST && fn.insts[fl.src1].op == OP_CONST) {
          bool res = false;
          if (eval_flag_cond_const(fl.op, fl.width, fn.insts[fl.src0].imm, fn.insts[fl.src1].imm, ins.subop, &res)) {
            ins.op = OP_COPY;
            ins.src0 = res ? ins.src1 : ins.src2;
            ins.src1 = kNoVal;
            ins.src2 = kNoVal;
            changed = true;
            continue;
          }
        }
      }

      // Deterministic bit-level FP optimizations (strictly no host float/double arithmetic)
      if (ins.op == OP_FP_MOV && ins.src0 < ni) {
        const IrInst& s0 = fn.insts[ins.src0];
        if (ins.subop == FP_MOV_REG) {
          if (s0.op == OP_FP_MOV && s0.subop == FP_MOV_IMM && s0.width == ins.width) {
            ins.subop = FP_MOV_IMM;
            ins.imm = s0.imm;
            ins.src0 = kNoVal;
            changed = true;
            continue;
          }
          if (s0.width == ins.width && s0.vec_subview == ins.vec_subview && s0.reg_class == REG_CLASS_VEC) {
            repl[i] = ins.src0;
            ins.dead = 1u;
            changed = true;
            continue;
          }
        } else if (ins.subop == FP_MOV_TO_GP) {
          if (s0.op == OP_FP_MOV && s0.subop == FP_MOV_IMM) {
            ins.op = OP_CONST;
            ins.subop = 0u;
            ins.imm = mask_width(s0.imm, ins.width);
            ins.src0 = kNoVal;
            changed = true;
            continue;
          }
        } else if (ins.subop == FP_MOV_FROM_GP) {
          if (s0.op == OP_CONST) {
            ins.subop = FP_MOV_IMM;
            ins.imm = mask_width(s0.imm, ins.width);
            ins.src0 = kNoVal;
            changed = true;
            continue;
          }
        }
      } else if ((ins.op == OP_FP_NEG || ins.op == OP_FP_ABS) && ins.src0 < ni) {
        const IrInst& s0 = fn.insts[ins.src0];
        const uint64_t sbit = fp_sign_bit_mask(ins.width);
        if (sbit != 0ULL && s0.op == OP_FP_MOV && s0.subop == FP_MOV_IMM && s0.width == ins.width) {
          const uint64_t new_bits = (ins.op == OP_FP_NEG) ? (s0.imm ^ sbit) : (s0.imm & ~sbit);
          ins.op = OP_FP_MOV;
          ins.subop = FP_MOV_IMM;
          ins.imm = mask_width(new_bits, ins.width);
          ins.src0 = kNoVal;
          changed = true;
          continue;
        }
        if (ins.op == OP_FP_NEG && s0.op == OP_FP_NEG && s0.width == ins.width && s0.src0 < ni) {
          ins.op = OP_FP_MOV;
          ins.subop = FP_MOV_REG;
          ins.src0 = s0.src0;
          changed = true;
          continue;
        }
        if (ins.op == OP_FP_ABS && s0.op == OP_FP_ABS && s0.width == ins.width) {
          ins.op = OP_FP_MOV;
          ins.subop = FP_MOV_REG;
          changed = true;
          continue;
        }
      } else if (ins.op == OP_FP_SELECT && ins.src1 != kNoVal && ins.src1 == ins.src2) {
        ins.op = OP_FP_MOV;
        ins.subop = FP_MOV_REG;
        ins.src0 = ins.src1;
        ins.src1 = kNoVal;
        ins.src2 = kNoVal;
        changed = true;
        continue;
      }
    }

    // Rewrite operands replaced during step 2 before DCE runs.
    for (uint32_t i = 0u; i < ni; ++i) {
      IrInst& ins = fn.insts[i];
      if (ins.dead) continue;
      if (ins.src0 != kNoVal) {
        const uint32_t r = resolve(ins.src0);
        if (r != ins.src0) { ins.src0 = r; changed = true; }
      }
      if (ins.src1 != kNoVal) {
        const uint32_t r = resolve(ins.src1);
        if (r != ins.src1) { ins.src1 = r; changed = true; }
      }
      if (ins.src2 != kNoVal) {
        const uint32_t r = resolve(ins.src2);
        if (r != ins.src2) { ins.src2 = r; changed = true; }
      }
      if (ins.mem_token != kNoVal) {
        const uint32_t r = resolve(ins.mem_token);
        if (r != ins.mem_token) { ins.mem_token = r; changed = true; }
      }
      if (ins.op == OP_PHI) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          PhiArg& pa = fn.phi_args[ins.phi_off + k];
          if (pa.val != kNoVal) {
            const uint32_t r = resolve(pa.val);
            if (r != pa.val) { pa.val = r; changed = true; }
          }
        }
      }
      if (fn.call_args && ins.call_arg_cnt > 0u &&
          ins.call_arg_off <= fn.num_call_args &&
          ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
          uint32_t& av = fn.call_args[ins.call_arg_off + k];
          if (av != kNoVal) {
            const uint32_t r = resolve(av);
            if (r != av) { av = r; changed = true; }
          }
        }
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) {
      if (fn.fp_returns && fn.fp_returns[b].canonicalize(resolve)) changed = true;
      if (fn.terms[b].val != kNoVal) {
        const uint32_t r = resolve(fn.terms[b].val);
        if (r != fn.terms[b].val) { fn.terms[b].val = r; changed = true; }
      }
    }
    if (fn.ret_gp_x1 != kNoVal) {
      const uint32_t r = resolve(fn.ret_gp_x1);
      if (r != fn.ret_gp_x1) { fn.ret_gp_x1 = r; changed = true; }
    }
    for (uint32_t s = 0u; s < fn.num_call_snaps; ++s) {
      SsaCallRegSnapshot& sn = fn.call_snaps[s];
      for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) sn.gp[r] = resolve(sn.gp[r]);
      for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) sn.vec[v] = resolve(sn.vec[v]);
      sn.sp = resolve(sn.sp);
    }

    // 3. Side-effect-aware Dead-Code Elimination
    hex::mem_set(live, 0, ni);
    uint32_t wt = 0u;
    // #10016, test_recursive_saved_input: the next invocation reads
    // X19 even when its current PHI has no other users. A store of X19
    // solely for a proven spill/restore (idx 3950) is not an input.
    uint32_t saved_gp = 0u;
    auto mark_live = [&](uint32_t v, bool spill = false) {
      if (v >= ni) return;
      const IrInst& def = fn.insts[v];
      if (!spill && def.op == OP_CALLEE_SAVED && def.reg_class == REG_CLASS_GP &&
          def.imm >= 19u && def.imm <= 28u)
        saved_gp |= 1u << def.imm;
      if (!live[v]) {
        live[v] = 1u;
        work[wt++] = v;
      }
    };

    for (uint32_t b = 0u; b < nb; ++b) {
      if (!fn.cfg.reachable_mask[b]) continue;
      if (fn.terms[b].val != kNoVal) mark_live(fn.terms[b].val);
      if (fn.fp_returns) fn.fp_returns[b].for_each(mark_live);
    }
    if (fn.ret_gp_x1 != kNoVal) mark_live(fn.ret_gp_x1);
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead) continue;
      if (!fn.cfg.reachable_mask[ins.block]) continue;
      if (ir_op_has_side_effect(ins)) {
        mark_live(i);
      }
    }
    auto resolve_call_root_info = [&](uint32_t cid, const IrInst& call_ins) -> SsaBuildOptions::SsaCallArgRootInfo {
      SsaBuildOptions::SsaCallArgRootInfo info{};
      const uint64_t target =
          (call_ins.op == OP_CALL || (call_ins.op == OP_TAILCALL && call_ins.subop == 0u))
              ? call_ins.imm
              : 0ULL;
      if (fn.call_arg_roots_v2 != nullptr &&
          fn.call_arg_roots_v2(fn.call_arg_roots_user, cid, target, &info)) {
        return info;
      }
      if (fn.call_arg_roots != nullptr) {
        const uint64_t m = fn.call_arg_roots(fn.call_arg_roots_user, cid, target);
        info.proto_known = (m != 0ULL);
        info.is_variadic = false;
        info.reg_mask = m;
      }
      return info;
    };
    // A direct recursive call has the same ABI inputs as the enclosing
    // function. Do not infer extra parameters from unrelated register writes
    // immediately before that call.
    auto is_self_call = [&](const IrInst& ins) {
      return fn.preserve_unprototyped_call_args && ins.call_arg_cnt == 0u &&
             (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) &&
             ins.imm == fn.base_addr;
    };
    bool has_unprototyped_self = false;
    auto is_written_unproto_arg = [&](uint32_t root, uint8_t reg_cls, uint32_t reg_idx,
                                       bool only_x1_clobbers = false) -> bool {
      if (root == kNoVal || root >= ni) return false;
      if (!ms_arg.stamp || !ms_arg.worklist || ms_arg.cap < ni) return true;
      bool saw_clobber = false;
      const uint32_t st = ms_arg.next_stamp();
      uint32_t sp = 0u;
      ms_arg.stamp[root] = st;
      ms_arg.worklist[sp++] = root;
      while (sp > 0u) {
        const uint32_t v = ms_arg.worklist[--sp];
        const IrInst& def = fn.insts[v];
        if (def.op == OP_CALL_CLOBBER) {
          if (only_x1_clobbers && (def.reg_class != REG_CLASS_GP || def.imm != 1u)) return true;
          saw_clobber = true;
          if ((def.call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u) return true;
          continue;
        }
        if (!only_x1_clobbers && def.op == OP_PARAM && def.reg_class == reg_cls &&
            def.imm == static_cast<uint64_t>(reg_idx)) {
          continue;
        }
        if (!only_x1_clobbers && def.op == OP_COPY && def.src0 != kNoVal) {
          if (def.src0 < ni && ms_arg.stamp[def.src0] != st) {
            ms_arg.stamp[def.src0] = st;
            ms_arg.worklist[sp++] = def.src0;
          }
          continue;
        }
        if (def.op == OP_PHI) {
          if ((only_x1_clobbers && !def.phi_cnt) || !fn.phi_args || def.phi_off > fn.num_phi_args ||
              def.phi_cnt > fn.num_phi_args - def.phi_off) {
            return true;
          }
          for (uint32_t k = 0u; k < def.phi_cnt; ++k) {
            const uint32_t pv = fn.phi_args[def.phi_off + k].val;
            if (only_x1_clobbers && pv >= ni) return true;
            if (pv != kNoVal && pv < ni && ms_arg.stamp[pv] != st) {
              ms_arg.stamp[pv] = st;
              ms_arg.worklist[sp++] = pv;
            }
          }
          continue;
        }
        return true;
      }
      return only_x1_clobbers && !saw_clobber;
    };
    if (fn.call_arg_roots_v2 != nullptr || fn.call_arg_roots != nullptr ||
        fn.preserve_unprototyped_call_args) {
      for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
        const SsaCallRegSnapshot& sn = fn.call_snaps[c];
        if (sn.call_inst >= ni) continue;
        const IrInst& call_ins = fn.insts[sn.call_inst];
        if (call_ins.dead) continue;
        if (!fn.cfg.reachable_mask[call_ins.block]) continue;
        const SsaBuildOptions::SsaCallArgRootInfo info =
            resolve_call_root_info(sn.call_inst, call_ins);
        if (info.proto_known) {
          for (uint32_t i = 0u; i < kCallSnapGpRegs; ++i) {
            // REG-OBJC-STUB-X1 (wasm-first-migration): a verified
            // retain; BL objc_msgSend$setItem: sequence has no use for
            // retain's undefined X1. The stub loads its own selector.
            // Do not remove an explicit X1 setup or any independent use.
            if (i == 1u && info.selector_stub && sn.gp[i] < ni) {
              const auto& x1 = fn.insts[sn.gp[i]];
              // REG-OBJC-SDK-CLASS: a join of X1 clobbers after
              // optional sends is equally unused. Keep any real input,
              // independent X1 use or possible second return word.
              if (x1.op == OP_PHI && !is_written_unproto_arg(sn.gp[i], REG_CLASS_GP, 1u, true)) continue;
              if (x1.op == OP_CALL_CLOBBER && x1.reg_class == REG_CLASS_GP && x1.imm == 1u &&
                  !(x1.call_arg_flags & IR_CALL_CLOBBER_RET_VAL)) continue;
            }
            if (info.reg_mask & (1ULL << i)) mark_live(sn.gp[i]);
          }
          for (uint32_t j = 0u; j < kCallSnapVecRegs; ++j) {
            if (info.reg_mask & (1ULL << (SsaBuildOptions::kCallArgRootVecShift + j))) {
              mark_live(sn.vec[j]);
            }
          }
          if (info.is_variadic) {
            for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r) {
              if (!(info.reg_mask & (1ULL << r)) &&
                  is_written_unproto_arg(sn.gp[r], REG_CLASS_GP, r)) {
                mark_live(sn.gp[r]);
              }
            }
            for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
              if (!(info.reg_mask & (1ULL << (SsaBuildOptions::kCallArgRootVecShift + v))) &&
                  is_written_unproto_arg(sn.vec[v], REG_CLASS_VEC, v)) {
                mark_live(sn.vec[v]);
              }
            }
          }
        } else if (is_self_call(call_ins)) {
          has_unprototyped_self = true;
        } else if (fn.preserve_unprototyped_call_args && call_ins.call_arg_cnt == 0u) {
          uint32_t gp_count = 0u, fp_count = 0u;
          for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r)
            if (is_written_unproto_arg(sn.gp[r], REG_CLASS_GP, r)) gp_count = r + 1u;
          for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v)
            if (is_written_unproto_arg(sn.vec[v], REG_CLASS_VEC, v)) fp_count = v + 1u;
          // Retain the complete candidate extent, including values after a hole.
          // Missing positions are diagnosed later; a hole does not prove absence
          // (e.g. AAPCS64's even-register alignment for a 128-bit integer).
          // When no register is inferred, the inline operands (x0..x2) are the
          // guessed list. It also ends before the first register the caller did
          // not set up for this call.
          IrInst& ci = fn.insts[sn.call_inst];
          const bool indirect = ci.op == OP_ICALL || (ci.op == OP_TAILCALL && ci.subop == 1u);
          uint32_t* const inline_srcs[3] = {&ci.src0, &ci.src1, &ci.src2};
          // REG-DISPLAY-CALLEE-X0 (test_overwritten_x0): BL getter
          // cannot consume a preceding void call's X0. Stop the inline
          // guess at position zero. A prepared X1 or any FP input still
          // needs its original position. Never set proto_known here.
          if (!indirect && drops_stale_x0(fn, sn, info) && gp_count <= 1u && !fp_count &&
              !info.selector_stub && !info.msgsend_slots && !info.forwarded_gp_end) {
            ci.src0 = ci.src1 = ci.src2 = kNoVal;
            continue;
          }
          bool cut = false;
          for (uint32_t s = indirect ? 1u : 0u; s < 3u; ++s) {
            if (!cut && unproto_arg_source_fails(fn, *inline_srcs[s], false, ms_arg)) cut = true;
            if (cut) *inline_srcs[s] = kNoVal;
          }
          // #10201 (test_objc_dispatch_display_native): X1 after BL is
          // genuinely unknown, but B objc_msgSend$foo: overwrites it. Drop
          // only this use. Other instructions may still consume the value.
          if (info.selector_stub) {
            ci.src1 = kNoVal;
            if (info.nullary_stub) ci.src2 = kNoVal;
          }
          const auto end = forwarded_gp_end(fn, sn, info, gp_count, fp_count, ms_arg);
          if (end > gp_count) gp_count = end;
          // #10212: LDR X1 alone does not supply X2. Avoid rooting an
          // unused incoming a3 through the legacy inline operand when
          // retaining an unresolved send (slot_forwarding).
          if (info.msgsend_slots && gp_count == 2u && ci.src2 < ni &&
              fn.insts[ci.src2].op == OP_PARAM && fn.insts[ci.src2].slot == kSlotX0 + 2u)
            ci.src2 = kNoVal;
          // Include unchanged forwarded values in the inferred prefix.
          for (uint32_t r = 0u; r < gp_count; ++r)
            if (!info.selector_stub || r != 1u) mark_live(sn.gp[r]);
          for (uint32_t v = 0u; v < fp_count; ++v) mark_live(sn.vec[v]);
          if (fn.num_blocks == 1u && ci.op == OP_TAILCALL && ci.subop == 0u &&
              info.callee_sparse_gp_mask != 0u && !fp_count) {
            for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r) {
              if (((info.callee_sparse_gp_mask >> r) & 1u) != 0u &&
                  sn.gp[r] < ni && fn.insts[sn.gp[r]].op == OP_PARAM &&
                  fn.insts[sn.gp[r]].slot == kSlotX0 + r) {
                mark_live(sn.gp[r]);
              }
            }
          }
        }
      }
    }

    uint32_t wh = 0u;
    for (;;) {
    while (wh < wt) {
      const uint32_t id = work[wh++];
      const IrInst& ins = fn.insts[id];
      const bool is_call = (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL);
      const bool proto_known = is_call && resolve_call_root_info(id, ins).proto_known;
      if (proto_known || (is_call && is_self_call(ins))) {
        const bool is_indirect =
            (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u));
        if (is_indirect) {
          mark_live(ins.src0);
        }
      } else {
        mark_live(ins.src0);
        mark_live(ins.src1, ins.op == OP_MEM_STORE && (ins.mem_flags & IR_MEM_CALLEE_SPILL));
        mark_live(ins.src2);
      }
      mark_live(ins.mem_token);
      if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
        mark_live(static_cast<uint32_t>(ins.imm));
      }
      if (ins.op == OP_PHI) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          mark_live(fn.phi_args[ins.phi_off + k].val);
        }
      }
      if (fn.call_args && ins.call_arg_cnt > 0u &&
          ins.call_arg_off <= fn.num_call_args &&
          ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
          mark_live(fn.call_args[ins.call_arg_off + k]);
        }
      }
    }
    if (!has_unprototyped_self) break;
    const uint32_t before = wt;
    const uint32_t before_saved = saved_gp;
    uint32_t gp_count = 0u, fp_count = 0u;
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& v = fn.insts[i];
      if (!live[i] || v.op != OP_PARAM || v.imm >= 8u) continue;
      const uint32_t end = static_cast<uint32_t>(v.imm) + 1u;
      if (v.reg_class == REG_CLASS_GP && end > gp_count) gp_count = end;
      if (v.reg_class == REG_CLASS_VEC && end > fp_count) fp_count = end;
    }
    for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
      const SsaCallRegSnapshot& sn = fn.call_snaps[c];
      if (sn.call_inst >= ni || !live[sn.call_inst]) continue;
      const IrInst& ins = fn.insts[sn.call_inst];
      if (!is_self_call(ins) || resolve_call_root_info(sn.call_inst, ins).proto_known) continue;
      for (uint32_t r = 0u; r < gp_count; ++r) mark_live(sn.gp[r]);
      for (uint32_t r = 19u; r <= 28u; ++r)
        if (saved_gp & (1u << r)) mark_live(sn.gp[r]);
      for (uint32_t r = 0u; r < fp_count && r < kCallSnapVecRegs; ++r) mark_live(sn.vec[r]);
    }
    // A live spill can acquire a second use via a different saved
    // register. Reach a fixed point over both SSA nodes and the ten bits.
    fn.recursive_saved_gp_mask = saved_gp;
    if (wt == before && saved_gp == before_saved) break;
    }

    for (uint32_t i = 0u; i < ni; ++i) {
      if (!live[i] && !fn.insts[i].dead) {
        fn.insts[i].dead = 1u;
        changed = true;
      }
    }

    if (!changed) break;
  }

  // W2a: final canonicalization of pre-call snapshots (covers replacements made in the last round).
  for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
    SsaCallRegSnapshot& sn = fn.call_snaps[c];
    for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) sn.gp[r] = resolve(sn.gp[r]);
    for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) sn.vec[v] = resolve(sn.vec[v]);
    sn.sp = resolve(sn.sp);
  }

  // Clear dead legacy src0..src2 slots on prototyped calls after DCE.
  for (uint32_t i = 0u; i < ni; ++i) {
    IrInst& ins = fn.insts[i];
    if (ins.dead) continue;
    if (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
      if (ins.src0 != kNoVal && ins.src0 < ni && fn.insts[ins.src0].dead) ins.src0 = kNoVal;
      if (ins.src1 != kNoVal && ins.src1 < ni && fn.insts[ins.src1].dead) ins.src1 = kNoVal;
      if (ins.src2 != kNoVal && ins.src2 < ni && fn.insts[ins.src2].dead) ins.src2 = kNoVal;
    }
  }

  // Detect unprototyped calls that provably returned an FP/SIMD value in v0..v3
  // (at least one v0..v3 clobber reaches a real architectural consumer, while
  // x0 and x1..x3 clobbers have zero real architectural consumers). Under
  // AAPCS64, such a call clobbers x0 rather than returning a GP value in it.
  uint8_t* call_fp_ret_used = hex::arena_alloc_zeroed<uint8_t>(arena, ni > 0u ? ni : 1u);
  if (!call_fp_ret_used) return HEX_ERR_OOM;
  {
    hex::ArenaScope fp_ret_scope(arena);
    uint8_t* has_real_use = hex::arena_alloc_zeroed<uint8_t>(arena, ni > 0u ? ni : 1u);
    uint8_t* call_has_fp_ret = hex::arena_alloc_zeroed<uint8_t>(arena, ni > 0u ? ni : 1u);
    uint8_t* call_has_gp_ret = hex::arena_alloc_zeroed<uint8_t>(arena, ni > 0u ? ni : 1u);
    if (!has_real_use || !call_has_fp_ret || !call_has_gp_ret) return HEX_ERR_OOM;

    uint32_t rwt = 0u;
    auto seed_real = [&](uint32_t id) {
      if (id < ni && !fn.insts[id].dead && has_real_use[id] == 0u) {
        has_real_use[id] = 1u;
        work[rwt++] = id;
      }
    };
    auto is_proto_call = [&](uint32_t cid, const IrInst& ci) -> bool {
      const uint64_t target =
          (ci.op == OP_CALL || (ci.op == OP_TAILCALL && ci.subop == 0u)) ? ci.imm : 0ULL;
      if (fn.call_arg_roots_v2 != nullptr) {
        SsaBuildOptions::SsaCallArgRootInfo info{};
        return fn.call_arg_roots_v2(fn.call_arg_roots_user, cid, target, &info) && info.proto_known;
      }
      if (fn.call_arg_roots != nullptr) {
        return fn.call_arg_roots(fn.call_arg_roots_user, cid, target) != 0ULL;
      }
      return false;
    };
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead || ins.op == OP_NOP || ins.op == OP_COPY || ins.op == OP_PHI ||
          ins.op == OP_CALL_CLOBBER) {
        continue;
      }
      if (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
        const bool indirect = (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u));
        if (indirect) seed_real(ins.src0);
        if (is_proto_call(i, ins) || !fn.preserve_unprototyped_call_args) {
          if (fn.call_args && ins.call_arg_cnt > 0u && ins.call_arg_off <= fn.num_call_args &&
              ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
            for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) seed_real(fn.call_args[ins.call_arg_off + k]);
          } else {
            if (!indirect) seed_real(ins.src0);
            seed_real(ins.src1);
            seed_real(ins.src2);
          }
        }
        continue;
      }
      seed_real(ins.src0);
      seed_real(ins.src1);
      seed_real(ins.src2);
      if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
        seed_real(static_cast<uint32_t>(ins.imm));
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) {
      if (!fn.cfg.reachable_mask[b]) continue;
      if (fn.terms[b].op != TERM_RET && fn.terms[b].val != kNoVal) {
        seed_real(fn.terms[b].val);
      }
    }
    uint32_t rwh = 0u;
    while (rwh < rwt) {
      const uint32_t id = work[rwh++];
      const IrInst& ins = fn.insts[id];
      if (ins.op == OP_COPY) {
        seed_real(ins.src0);
      } else if (ins.op == OP_PHI && ins.reg_class != REG_CLASS_MEM && fn.phi_args &&
                 ins.phi_off <= fn.num_phi_args && ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) seed_real(fn.phi_args[ins.phi_off + k].val);
      } else if (ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_KEEP_LO64) {
        seed_real(ins.src1);
      }
    }
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead || ins.op != OP_CALL_CLOBBER || ins.subop != CLOBBER_FULL ||
          ins.src0 >= ni || has_real_use[i] == 0u) {
        continue;
      }
      if (ins.reg_class == REG_CLASS_VEC && ins.imm <= 3u) call_has_fp_ret[ins.src0] = 1u;
      else if (ins.reg_class == REG_CLASS_GP && ins.imm >= 1u && ins.imm <= 3u) call_has_gp_ret[ins.src0] = 1u;
    }
    auto is_ret_proto_call = [&](uint32_t cid, const IrInst& ci, bool* out_fp_only) -> bool {
      if (out_fp_only) *out_fp_only = false;
      const uint64_t target =
          (ci.op == OP_CALL || (ci.op == OP_TAILCALL && ci.subop == 0u)) ? ci.imm : 0ULL;
      if (fn.call_arg_roots_v2 != nullptr) {
        SsaBuildOptions::SsaCallArgRootInfo info{};
        if (!fn.call_arg_roots_v2(fn.call_arg_roots_user, cid, target, &info) ||
            !info.ret_proto_known) {
          return false;
        }
        if (out_fp_only) {
          const bool has_fp_ret =
              ((info.ret_reg_mask >> SsaBuildOptions::kCallArgRootVecShift) & 0xFULL) != 0ULL;
          const bool has_gp_ret = (info.ret_reg_mask & 1ULL) != 0ULL;
          *out_fp_only = has_fp_ret && !has_gp_ret;
        }
        return true;
      }
      if (fn.call_arg_roots != nullptr) {
        return fn.call_arg_roots(fn.call_arg_roots_user, cid, target) != 0ULL;
      }
      return false;
    };
    bool any_fp_ret_call = false;
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead || (ins.op != OP_CALL && ins.op != OP_ICALL)) continue;
      bool fp_only = false;
      const bool ret_known = is_ret_proto_call(i, ins, &fp_only);
      if (((!fn.is_swift_abi && !ret_known && call_has_fp_ret[i] != 0u) || fp_only) &&
          has_real_use[i] == 0u && call_has_gp_ret[i] == 0u) {
        call_fp_ret_used[i] = 1u;
        any_fp_ret_call = true;
      }
    }
    // If every reachable TERM_RET in a non-FP-returning function only carries
    // clobbered x0 residue from FP-returning call(s) (and/or untouched param x0 /
    // call clobbers), the function does not return a GP value.
    if (!fn.ret_abi_ambiguous && !fn.is_swift_abi && any_fp_ret_call && !fn.ret_is_fp &&
        ms_arg.stamp && ms_arg.worklist && ms_arg.cap >= ni) {
      bool saw_ret = false;
      bool saw_fp_call_leaf = false;
      bool all_clobbered_residue = true;
      for (uint32_t b = 0u; b < nb && all_clobbered_residue; ++b) {
        if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
        saw_ret = true;
        const uint32_t rv = fn.terms[b].val;
        if (rv == kNoVal) continue;
        if (rv >= ni) { all_clobbered_residue = false; break; }
        const uint32_t st = ms_arg.next_stamp();
        uint32_t sp = 0u;
        ms_arg.stamp[rv] = st;
        ms_arg.worklist[sp++] = rv;
        while (sp > 0u && all_clobbered_residue) {
          const uint32_t v = ms_arg.worklist[--sp];
          const IrInst& d = fn.insts[v];
          if (d.dead) { all_clobbered_residue = false; break; }
          if ((d.op == OP_CALL || d.op == OP_ICALL) && call_fp_ret_used[v] != 0u) {
            saw_fp_call_leaf = true;
            continue;
          }
          if (d.op == OP_CALL_CLOBBER && (d.call_arg_flags & IR_CALL_CLOBBER_RET_VAL) == 0u) continue;
          if (d.op == OP_PARAM && d.reg_class == REG_CLASS_GP && d.imm == 0u) continue;
          if ((d.op == OP_CALL || d.op == OP_ICALL) && fn.call_arg_roots_v2 != nullptr) {
            SsaBuildOptions::SsaCallArgRootInfo rinfo{};
            const uint64_t target = (d.op == OP_CALL) ? d.imm : 0ULL;
            if (fn.call_arg_roots_v2(fn.call_arg_roots_user, v, target, &rinfo) &&
                rinfo.ret_proto_known && rinfo.ret_is_void && rinfo.ret_reg_mask == 0ULL) {
              continue;
            }
          }
          if (d.op == OP_COPY && d.src0 < ni) {
            if (ms_arg.stamp[d.src0] != st) {
              ms_arg.stamp[d.src0] = st;
              ms_arg.worklist[sp++] = d.src0;
            }
            continue;
          }
          if (d.op == OP_PHI && fn.phi_args && d.phi_cnt > 0u &&
              d.phi_off <= fn.num_phi_args && d.phi_cnt <= fn.num_phi_args - d.phi_off) {
            for (uint32_t k = 0u; k < d.phi_cnt; ++k) {
              const PhiArg& arm = fn.phi_args[d.phi_off + k];
              if (arm.pred_blk >= nb) { all_clobbered_residue = false; break; }
              if (!fn.cfg.reachable_mask[arm.pred_blk]) continue;
              const uint32_t pv = arm.val;
              if (pv == kNoVal || pv >= ni) { all_clobbered_residue = false; break; }
              if (ms_arg.stamp[pv] != st) {
                ms_arg.stamp[pv] = st;
                ms_arg.worklist[sp++] = pv;
              }
            }
            continue;
          }
          all_clobbered_residue = false;
        }
      }
      if (saw_ret && saw_fp_call_leaf && all_clobbered_residue) {
        for (uint32_t b = 0u; b < nb; ++b) {
          if (fn.cfg.reachable_mask[b] && fn.terms[b].op == TERM_RET) {
            fn.terms[b].val = kNoVal;
          }
        }
        fn.has_ret_val = false;
      }
    }
  }

  // If preserve_unprototyped_call_args is enabled, materialize written x0..x7 / v0..v7
  // into fn.call_args for any call whose prototype is unknown.
  if (fn.preserve_unprototyped_call_args) {
    auto is_written_live_arg = [&](uint32_t root, uint8_t reg_cls, uint32_t reg_idx) -> bool {
      if (root == kNoVal || root >= ni || fn.insts[root].dead) return false;
      if (!ms_arg.stamp || !ms_arg.worklist || ms_arg.cap < ni) return true;
      const uint32_t st = ms_arg.next_stamp();
      uint32_t sp = 0u;
      ms_arg.stamp[root] = st;
      ms_arg.worklist[sp++] = root;
      while (sp > 0u) {
        const uint32_t v = ms_arg.worklist[--sp];
        const IrInst& def = fn.insts[v];
        if (def.op == OP_CALL_CLOBBER) {
          if ((def.call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u) return true;
          continue;
        }
        if (reg_cls == REG_CLASS_GP && (def.op == OP_CALL || def.op == OP_ICALL) &&
            call_fp_ret_used[v] != 0u) {
          continue;
        }
        if (def.op == OP_PARAM && def.reg_class == reg_cls &&
            def.imm == static_cast<uint64_t>(reg_idx)) {
          continue;
        }
        if (def.op == OP_COPY && def.src0 != kNoVal) {
          if (def.src0 < ni && ms_arg.stamp[def.src0] != st) {
            ms_arg.stamp[def.src0] = st;
            ms_arg.worklist[sp++] = def.src0;
          }
          continue;
        }
        if (def.op == OP_PHI) {
          if (!fn.phi_args || def.phi_off > fn.num_phi_args ||
              def.phi_cnt > fn.num_phi_args - def.phi_off) {
            return true;
          }
          for (uint32_t k = 0u; k < def.phi_cnt; ++k) {
            const uint32_t pv = fn.phi_args[def.phi_off + k].val;
            if (pv != kNoVal && pv < ni && ms_arg.stamp[pv] != st) {
              ms_arg.stamp[pv] = st;
              ms_arg.worklist[sp++] = pv;
            }
          }
          continue;
        }
        return true;
      }
      return false;
    };
    uint8_t* call_x0_used = hex::arena_alloc_zeroed<uint8_t>(arena, ni > 0u ? ni : 1u);
    if (!call_x0_used) return HEX_ERR_OOM;
    auto mark_x0_use = [&](uint32_t id) {
      if (id < ni && (fn.insts[id].op == OP_CALL || fn.insts[id].op == OP_ICALL) &&
          call_fp_ret_used[id] == 0u) {
        call_x0_used[id] = 1u;
      }
    };
    for (uint32_t i = 0u; i < ni; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead || ins.op == OP_CALL_CLOBBER) continue;
      mark_x0_use(ins.src0);
      mark_x0_use(ins.src1);
      mark_x0_use(ins.src2);
      if (ins.op == OP_PHI && ins.reg_class != REG_CLASS_MEM && fn.phi_args &&
          ins.phi_off <= fn.num_phi_args && ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) mark_x0_use(fn.phi_args[ins.phi_off + k].val);
      }
      if (fn.call_args && ins.call_arg_cnt > 0u && ins.call_arg_off <= fn.num_call_args &&
          ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) mark_x0_use(fn.call_args[ins.call_arg_off + k]);
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) {
      if (fn.cfg.reachable_mask[b]) mark_x0_use(fn.terms[b].val);
    }
    for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
      const SsaCallRegSnapshot& sn = fn.call_snaps[c];
      if (sn.call_inst < ni && !fn.insts[sn.call_inst].dead) {
        for (uint32_t r = 0u; r < 8u; ++r) mark_x0_use(sn.gp[r]);
      }
    }
    for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
      const SsaCallRegSnapshot& sn = fn.call_snaps[c];
      if (sn.call_inst >= ni) continue;
      const IrInst& call_ins = fn.insts[sn.call_inst];
      if (call_ins.dead || call_ins.call_arg_cnt > 0u) continue;
      SsaBuildOptions::SsaCallArgRootInfo info{};
      const uint64_t target =
          (call_ins.op == OP_CALL || (call_ins.op == OP_TAILCALL && call_ins.subop == 0u))
              ? call_ins.imm
              : 0ULL;
      if (fn.call_arg_roots_v2 != nullptr &&
          fn.call_arg_roots_v2(fn.call_arg_roots_user, sn.call_inst, target, &info)) {
        if (info.proto_known) continue;
      } else if (fn.call_arg_roots != nullptr) {
        if (fn.call_arg_roots(fn.call_arg_roots_user, sn.call_inst, target) != 0ULL) continue;
      }
      // Guard (REG-ARM64-BR-TARGET-ARG): For an indirect tail call (`BR xN`,
      // OP_TAILCALL subop==1) with N in 0..7, xN holds the branch target
      // pointer itself rather than a callee argument. Exclude it from the
      // unprototyped GP argument scan so generated pseudo-C does not pass the
      // target function pointer as an extra trailing argument (e.g.
      // `ldr x1, [x8, #0x750]; br x1` -> `fn(a1)` instead of `fn(a1, fn)`).
      // Uncertainty flags stay unchanged because the callee prototype is still
      // unknown. See test_ir_indirect_call_native:
      // test_indirect_tailcall_excludes_target_reg_from_args.
      uint32_t target_gp_reg = kNoVal;
      if (call_ins.op == OP_TAILCALL && call_ins.subop == 1u &&
          fn.dec && call_ins.pc >= fn.base_addr) {
        const uint64_t off = call_ins.pc - fn.base_addr;
        if ((off & 3u) == 0u && (off / 4u) < fn.word_count &&
            fn.dec[off / 4u].kind == DEC_BR && fn.dec[off / 4u].rn < 8u) {
          target_gp_reg = fn.dec[off / 4u].rn;
        }
      }
      uint32_t uargs[16];
      uint32_t ucnt = 0u;
      uint32_t gp_count = 0u, fp_count = 0u;
      for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r)
        if (is_written_live_arg(sn.gp[r], REG_CLASS_GP, r)) gp_count = r + 1u;
      for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r)
        if (is_written_live_arg(sn.vec[r], REG_CLASS_VEC, r)) fp_count = r + 1u;
      // Use the same boundary as the pre-DCE roots above.
      if (drops_stale_x0(fn, sn, info) && gp_count <= 1u && !fp_count &&
          !info.selector_stub && !info.msgsend_slots && !info.forwarded_gp_end &&
          call_ins.src0 == kNoVal && call_ins.src1 == kNoVal && call_ins.src2 == kNoVal)
        continue;
      const bool self_call =
          (call_ins.op == OP_CALL || (call_ins.op == OP_TAILCALL && call_ins.subop == 0u)) &&
          call_ins.imm == fn.base_addr;
      if (self_call) {
        gp_count = fp_count = 0u;
        for (uint32_t i = 0u; i < ni; ++i) {
          const IrInst& v = fn.insts[i];
          if (v.dead || v.op != OP_PARAM || v.imm >= 8u) continue;
          const uint32_t end = static_cast<uint32_t>(v.imm) + 1u;
          if (v.reg_class == REG_CLASS_GP && end > gp_count) gp_count = end;
          if (v.reg_class == REG_CLASS_VEC && end > fp_count) fp_count = end;
        }
        // No fallback to stale inline operands for a zero-argument self call.
        fn.insts[sn.call_inst].src0 = kNoVal;
        fn.insts[sn.call_inst].src1 = kNoVal;
        fn.insts[sn.call_inst].src2 = kNoVal;
      }
      if (!self_call) {
        while (fp_count > 0u &&
               (!is_written_live_arg(sn.vec[fp_count - 1u], REG_CLASS_VEC, fp_count - 1u) ||
                has_provably_nonreturn_clobber_arm(fn, sn.vec[fp_count - 1u], REG_CLASS_VEC,
                                                   fp_count - 1u, call_x0_used, call_fp_ret_used, ms_arg))) {
          --fp_count;
        }
        while (gp_count > 0u &&
               (!is_written_live_arg(sn.gp[gp_count - 1u], REG_CLASS_GP, gp_count - 1u) ||
                has_provably_nonreturn_clobber_arm(fn, sn.gp[gp_count - 1u], REG_CLASS_GP,
                                                   gp_count - 1u, call_x0_used, call_fp_ret_used, ms_arg))) {
          --gp_count;
        }
      }
      if (!self_call && !info.selector_stub && !info.msgsend_slots &&
          fn.insts[sn.call_inst].op == OP_CALL) {
        // REG-CALLEE-UNREAD-TAIL (arm64_01, corpus idx 4929 / sub_101919EC0):
        // When analyze_arm64_callee_reads proves a direct BL callee never reads
        // V0..V7 or trailing Xk..X7 on any path, drop those stale caller values
        // from the unprototyped candidate list. Never adds unread/conditional
        // inputs and keeps the call unprototyped.
        if (info.callee_unread_vec) fp_count = 0u;
        while (gp_count > 0u && ((info.callee_unread_gp >> (gp_count - 1u)) & 1u) != 0u) {
          --gp_count;
        }
      }
      const auto end = forwarded_gp_end(fn, sn, info, gp_count, fp_count, ms_arg);
      if (end > gp_count) gp_count = end;
      // Drop the indirect tail-call target register after gp_count has captured
      // any forwarded OP_PARAM registers strictly below it (e.g. idx 712/1925).
      if (!self_call && gp_count > 0u && gp_count - 1u == target_gp_reg) {
        --gp_count;
      }
      // REG-CALLEE-UNREAD-FP (test_forwarded_gp_inputs, fixture 3124):
      // LDR D0,[X1]; STR D0,[X0] consumes two pointers, not the FP
      // temporaries left by the caller. resolve_call_arg_roots_v2 sets
      // callee_gp_end only for an exact GP-only read set. Require a
      // complete matching GP list so no missing position changes bank.
      if (!self_call && fp_count && gp_count && gp_count == info.callee_gp_end &&
          !info.selector_stub && !info.msgsend_slots) {
        bool complete = true;
        for (uint32_t r = 0u; r < gp_count; ++r) {
          if (unproto_arg_source_fails(fn, sn.gp[r], false, ms_arg, nullptr, call_fp_ret_used))
            complete = false;
        }
        if (complete) fp_count = 0u;
      }
      // Preserve positional holes and all later register candidates. A wide
      // SIMD argument has no proven C type without a prototype: retain the SSA
      // value for analysis and flag the call rather than shortening its list.
      auto append = [&](uint32_t id, bool allow_ret_clobber, bool reject_fp_ret_residue = false,
                        uint32_t fp_arg_reg = kNoVal) {
        uargs[ucnt++] =
            unproto_arg_source_fails(fn, id, false, ms_arg,
                                     allow_ret_clobber ? call_x0_used : nullptr,
                                     call_fp_ret_used, reject_fp_ret_residue, fp_arg_reg)
                ? kNoVal
                : id;
      };
      for (uint32_t r = 0u; r < gp_count; ++r) {
        // REG-MACHO-SELECTOR-SLOT: for the C spelling remove just X1.
        // ObjC projection still requires X2 at its original position.
        if (info.compact_selector && r == 1u) continue;
        if (info.selector_stub && r == 1u) uargs[ucnt++] = kNoVal;
        else if (r == target_gp_reg) uargs[ucnt++] = kNoVal;
        else append(sn.gp[r], !self_call && (r + 1u < gp_count));
      }
      // When FP arguments follow, trim trailing GP kNoVal holes so a trailing
      // GP hole is not misclassified as an FP-bank placeholder slot.
      if (fp_count > 0u) {
        while (ucnt > 0u && uargs[ucnt - 1u] == kNoVal) {
          --ucnt;
        }
      }
      for (uint32_t r = 0u; r < fp_count; ++r) {
        append(sn.vec[r], !self_call && (r + 1u < fp_count), !self_call, r);
        // #10016, test_missing_wide_candidate_at_join: PHI(Q0, BL clobber)
        // has no value on one path. Distinguish that hole from a real
        // vector operand, whose full width must survive C lowering.
        if (!self_call && unproto_arg_source_fails(fn, sn.vec[r], true, ms_arg)) {
          fn.insts[sn.call_inst].call_arg_flags |=
              uargs[ucnt - 1u] == kNoVal ? IR_CALL_ARG_MISSING_WIDE : IR_CALL_ARG_UNPROTOTYPED_WIDE;
        }
      }
      if (ucnt > 0u) {
        const HexStatus st = set_ssa_call_args(arena, fn, sn.call_inst, uargs, ucnt);
        if (st != HEX_OK) return st;
      } else {
        if (call_ins.op == OP_TAILCALL && call_ins.subop == 1u && target_gp_reg == 0u &&
            fn.insts[sn.call_inst].src1 == call_ins.src0) {
          fn.insts[sn.call_inst].src1 = kNoVal;
        }
        // Zero-arg unprototyped call: clear any legacy inline operand that
        // references a provably-FP-returning call's clobbered x0 so downstream
        // use_counts do not treat that clobbered x0 as live.
        auto clear_if_clobbered_x0 = [&](uint32_t& slot_val) {
          if (slot_val == kNoVal || slot_val >= ni) return;
          uint32_t cur = slot_val;
          for (uint32_t hop = 0u; hop < 32u && cur < ni && fn.insts[cur].op == OP_COPY; ++hop) {
            cur = fn.insts[cur].src0;
          }
          if (cur < ni && (fn.insts[cur].op == OP_CALL || fn.insts[cur].op == OP_ICALL) &&
              call_fp_ret_used[cur] != 0u) {
            slot_val = kNoVal;
          }
        };
        IrInst& ci_mut = fn.insts[sn.call_inst];
        const bool is_ind = (ci_mut.op == OP_ICALL || (ci_mut.op == OP_TAILCALL && ci_mut.subop == 1u));
        if (!is_ind) clear_if_clobbered_x0(ci_mut.src0);
        clear_if_clobbered_x0(ci_mut.src1);
        clear_if_clobbered_x0(ci_mut.src2);
      }
    }
  }

  // Clear legacy OP_CALL/OP_ICALL arg slots that point to dead values (e.g. pruned OP_PARAMs)
  // so downstream use_count and backend passes do not reference dead instructions.
  if (fn.call_arg_roots != nullptr) {
    for (uint32_t i = 0u; i < ni; ++i) {
      IrInst& ins = fn.insts[i];
      if (ins.dead) continue;
      if (ins.op == OP_CALL) {
        if (ins.src0 != kNoVal && ins.src0 < ni && fn.insts[ins.src0].dead) ins.src0 = kNoVal;
        if (ins.src1 != kNoVal && ins.src1 < ni && fn.insts[ins.src1].dead) ins.src1 = kNoVal;
        if (ins.src2 != kNoVal && ins.src2 < ni && fn.insts[ins.src2].dead) ins.src2 = kNoVal;
      } else if (ins.op == OP_ICALL) {
        if (ins.src1 != kNoVal && ins.src1 < ni && fn.insts[ins.src1].dead) ins.src1 = kNoVal;
        if (ins.src2 != kNoVal && ins.src2 < ni && fn.insts[ins.src2].dead) ins.src2 = kNoVal;
      }
    }
  }

  // Recompute use_count, live_inst_count, max_param_count, and return width
  for (uint32_t i = 0u; i < ni; ++i) fn.insts[i].use_count = 0u;
  auto add_use = [&](uint32_t v) {
    if (v != kNoVal && v < ni && fn.insts[v].use_count < 0xFFFFu) {
      fn.insts[v].use_count++;
    }
  };

  uint32_t live_cnt = 0u;
  uint32_t max_param = 0u;
  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead) continue;
    ++live_cnt;
    add_use(ins.src0);
    add_use(ins.src1);
    add_use(ins.src2);
    add_use(ins.mem_token);
    if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
      add_use(static_cast<uint32_t>(ins.imm));
    }
    if (ins.op == OP_PHI) {
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        add_use(fn.phi_args[ins.phi_off + k].val);
      }
    }
    if (fn.call_args && ins.call_arg_cnt > 0u &&
        ins.call_arg_off <= fn.num_call_args &&
        ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        add_use(fn.call_args[ins.call_arg_off + k]);
      }
    }
    if (ins.op == OP_PARAM && ins.reg_class == REG_CLASS_GP && ins.imm < 8ULL) {
      if (ins.imm + 1ULL > max_param) max_param = static_cast<uint32_t>(ins.imm + 1ULL);
    }
  }
  for (uint32_t b = 0u; b < nb; ++b) {
    if (!fn.cfg.reachable_mask[b]) continue;
    add_use(fn.terms[b].val);
    if (fn.fp_returns) fn.fp_returns[b].for_each(add_use);
  }
  if (fn.ret_gp_x1 != kNoVal) add_use(fn.ret_gp_x1);

  fn.live_inst_count = live_cnt;
  fn.max_param_count = max_param;

  if (!fn.ret_is_fp) fn.ret_width = 0u;
  if (fn.has_ret_val && !fn.ret_is_fp) {
    bool all_ret_32 = true;
    bool found_ret = false;
    for (uint32_t b = 0u; b < nb; ++b) {
      if (!fn.cfg.reachable_mask[b]) continue;
      if (fn.terms[b].op == TERM_RET && fn.terms[b].val != kNoVal && fn.terms[b].val < ni) {
        found_ret = true;
        if (fn.insts[fn.terms[b].val].width != 32u) all_ret_32 = false;
      }
    }
    fn.ret_width = found_ret ? (all_ret_32 ? 32u : 64u) : 0u;
    if (!found_ret) fn.has_ret_val = false;
  }

  return HEX_OK;
}

HexStatus build_arm64_ssa(
    hex::Arena& arena,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const SsaBuildOptions* opts_in,
    SsaFunction* out) {
  // 10 definitions per word always suffice. Compiled code needs about 2, so
  // try a large function with 4 first; an overflow rebuilds from the start.
  if (word_count > 8192u && out) {
    const size_t start = arena.used();
    const HexStatus st = build_arm64_ssa_sized(arena, words, word_count, base_addr, opts_in, 4u, out);
    if (st != HEX_ERR_OOM || !out->inst_overflow) return st;
    arena.restore(start);
  }
  return build_arm64_ssa_sized(arena, words, word_count, base_addr, opts_in, 10u, out);
}

HexStatus set_ssa_call_args(
    hex::Arena& arena,
    SsaFunction& fn,
    uint32_t call_inst_id,
    const uint32_t* arg_ids,
    uint32_t arg_count) {
  if (call_inst_id >= fn.num_insts) return HEX_ERR_INVALID_ARG;
  if (arg_count > UINT16_MAX) return HEX_ERR_RESOURCE_LIMIT;
  IrInst& ins = fn.insts[call_inst_id];
  if (arg_count == 0u) {
    ins.call_arg_off = 0u;
    ins.call_arg_cnt = 0u;
    return HEX_OK;
  }
  if (!arg_ids) return HEX_ERR_INVALID_ARG;
  if (fn.num_call_args + arg_count > fn.call_arg_cap) {
    uint32_t new_cap = (fn.call_arg_cap > 0u) ? (fn.call_arg_cap * 2u) : 64u;
    while (new_cap < fn.num_call_args + arg_count) {
      if (new_cap > (UINT32_MAX / 2u)) {
        new_cap = fn.num_call_args + arg_count;
        break;
      }
      new_cap *= 2u;
    }
    uint32_t* new_buf = arena.alloc<uint32_t>(new_cap);
    if (!new_buf) return HEX_ERR_OOM;
    if (fn.call_args && fn.num_call_args > 0u) {
      hex::mem_copy(new_buf, fn.call_args, sizeof(uint32_t) * fn.num_call_args);
    }
    fn.call_args = new_buf;
    fn.call_arg_cap = new_cap;
  }
  const uint32_t off = fn.num_call_args;
  hex::mem_copy(fn.call_args + off, arg_ids, sizeof(uint32_t) * arg_count);
  fn.num_call_args += arg_count;
  ins.call_arg_off = off;
  ins.call_arg_cnt = static_cast<uint16_t>(arg_count);
  return HEX_OK;
}

HexStatus build_and_optimize_arm64_ssa(
    hex::Arena& arena,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const SsaBuildOptions* opts,
    SsaFunction* out) {
  const HexStatus st = build_arm64_ssa(arena, words, word_count, base_addr, opts, out);
  if (st != HEX_OK) return st;
  const bool do_opt = opts ? opts->run_optimize : true;
  if (do_opt) {
    return optimize_arm64_ssa(arena, *out);
  }
  return HEX_OK;
}

}  // namespace hex::decompiler::ir
