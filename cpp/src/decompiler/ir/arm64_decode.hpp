#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/ir_core.hpp"

namespace hex::decompiler::ir {

static constexpr uint32_t kInvalidTargetIdx = 0xFFFFFFFFu;

enum DecKind : uint8_t {
  DEC_INVALID = 0,
  DEC_NOP,

  // Integer arithmetic & bitwise
  DEC_ADD_IMM,
  DEC_SUB_IMM,
  DEC_SP_ADD_IMM,   // add/sub sp, sp, #imm (disp in imm_s)
  DEC_FP_FROM_SP,   // add x29, sp, #imm    (disp in imm_s)
  DEC_SP_FROM_FP,   // add sp, x29, #imm    (disp in imm_s)
  DEC_ADD_REG,      // shifted reg
  DEC_SUB_REG,      // shifted reg
  DEC_ADD_EXT,      // extended reg
  DEC_SUB_EXT,      // extended reg
  DEC_MADD,         // rd = ra + rn * rm
  DEC_MSUB,         // rd = ra - rn * rm
  DEC_UDIV,
  DEC_SDIV,
  DEC_LOGIC_IMM,    // subop: 0=AND, 1=ORR, 2=EOR, 3=ANDS
  DEC_LOGIC_REG,    // subop: (opc<<2)|shift; DEC_FLAG_INVERT_RM = invert rm
  DEC_SHIFTV,       // subop: 0=LSLV, 1=LSRV, 2=ASRV, 3=RORV
  DEC_UBFM,
  DEC_SBFM,
  DEC_BFM,
  DEC_EXTR,
  DEC_BITOP,        // subop: DecBitOp (CLZ, CLS, RBIT, REV, REV16, REV32)
  DEC_MOVZ,
  DEC_MOVN,
  DEC_MOVK,
  DEC_COND_SEL,     // subop: 0=CSEL, 1=CSINC, 2=CSINV, 3=CSNEG

  // Branches, calls & returns
  DEC_B,            // internal unconditional branch
  DEC_B_TAIL,       // external unconditional branch (tailcall candidate)
  DEC_B_COND,
  DEC_CBZ,
  DEC_CBNZ,
  DEC_TBZ,
  DEC_TBNZ,
  DEC_BL,           // direct call
  DEC_BLR,          // indirect call
  DEC_BR,           // indirect branch / tailcall / switch jump
  DEC_RET,

  // PC-relative address & literal load
  DEC_ADR,
  DEC_ADRP,
  DEC_LDR_LIT,

  // Memory load/store (stack & non-stack, GP & FP/SIMD)
  DEC_STP,          // pair store (subop: 0=signed/np, 1=pre, 2=post)
  DEC_LDP,          // pair load  (subop: 0=signed/np, 1=pre, 2=post)
  DEC_MEM_STORE,    // scalar store (GP b/h/w/x or FP/SIMD b/h/s/d/q)
  DEC_MEM_LOAD,     // scalar load  (GP b/h/w/x signed/unsigned or FP/SIMD b/h/s/d/q)

  // Atomics
  DEC_ATOMIC_LDXR,  // LDXR / LDAXR / LDXP / LDAXP / LDAR
  DEC_ATOMIC_STXR,  // STXR / STLXR / STXP / STLXP / STLR
  DEC_ATOMIC_RMW,   // LDADD* / LDCLR* / LDEOR* / LDSET* / LDSMAX* / LDSMIN* / LDUMAX* / LDUMIN*
  DEC_ATOMIC_SWP,   // SWP*
  DEC_ATOMIC_CAS,   // CAS*

  // Floating-point scalar
  DEC_FP_BINOP,     // FADD / FSUB / FMUL / FDIV
  DEC_FP_MADD,      // FMADD / FMSUB / FNMADD / FNMSUB
  DEC_FP_UNOP,      // FNEG / FABS / FSQRT
  DEC_FP_CVT,       // FCVT (f16/f32/f64 conversion)
  DEC_FP_CVT_INT,   // SCVTF / UCVTF / FCVTZS / FCVTZU
  DEC_FP_MOV,       // FMOV (reg / imm / fp<->gp)
  DEC_FP_CMP,       // FCMP / FCMPE (reg or #0.0)
  DEC_FP_CSEL,      // FCSEL

  // SIMD basic (typed vector)
  DEC_SIMD_BINOP,   // ADD / SUB / AND / ORR / EOR / FADD / FMUL
  DEC_SIMD_DUP,     // DUP (general / element)
  DEC_SIMD_MOVI,    // MOVI

  // System, PAC & Traps
  DEC_MRS,
  DEC_MSR,
  DEC_PAC,          // PACIASP / AUTIASP / PACIBSP / AUTIBSP / RETAA / RETAB / BRAA / BRAB / BLRAA / BLRAB / BRAAZ / BLRAAZ / XPACI / XPACD / XPACLRI
  DEC_TRAP,         // BRK / UDF
  DEC_CLREX,        // CLREX {#imm}, clears the local exclusive monitor

  // Appended kinds (do not renumber the entries above).
  DEC_COND_CMP,     // CCMP / CCMN (reg or imm5). subop: bit0 = CCMN, bit1 = imm5 form.
                    // aux = cond, aux2 = nzcv immediate, rm / imm_u = second operand.
  DEC_FP_COND_CMP,  // FCCMP / FCCMPE. subop bit1 = signaling (FCCMPE).
                    // aux = cond, aux2 = nzcv immediate, width = FP bits.
  DEC_MADD_LONG,    // SMADDL / SMSUBL / UMADDL / UMSUBL (and SMULL / UMULL / SMNEGL / UMNEGL
                    // when ra == 31). subop: bit0 = subtract, bit1 = unsigned.
  DEC_MULH,         // SMULH / UMULH. subop: 0 = signed, 1 = unsigned.
  DEC_ADD_CARRY,    // ADC / SBC / NGC (non flag-setting). subop: 0 = ADC, 1 = SBC.
  DEC_SIMD_LANE,    // UMOV / SMOV / INS (general) / INS (element), incl. FMOV Vd.D[1] <-> Xn.
                    // subop: DecSimdLaneOp. vec_subview = element size (B/H/S/D),
                    // width = GP width (UMOV / SMOV / INS general), aux = lane (destination
                    // lane for INS), aux2 = source lane (INS element).
  DEC_SIMD_CVT_SCALAR,  // Scalar SIMD SCVTF / UCVTF / FCVTZS / FCVTZU (integer lane in a
                        // vector register). subop: DecFpCvtIntOp, width = 32 / 64.
  DEC_BARRIER,      // DSB / DMB / ISB. subop: DecBarrierOp, aux = CRm option field.

  // Compatibility aliases matching arm64_ir_pipeline.cpp naming
  DK_INVALID = DEC_INVALID,
  DK_NOP = DEC_NOP,
  DK_ADD_IMM = DEC_ADD_IMM,
  DK_SUB_IMM = DEC_SUB_IMM,
  DK_SP_ADD_IMM = DEC_SP_ADD_IMM,
  DK_FP_FROM_SP = DEC_FP_FROM_SP,
  DK_SP_FROM_FP = DEC_SP_FROM_FP,
  DK_ADD_REG = DEC_ADD_REG,
  DK_SUB_REG = DEC_SUB_REG,
  DK_ADD_EXT = DEC_ADD_EXT,
  DK_SUB_EXT = DEC_SUB_EXT,
  DK_MADD = DEC_MADD,
  DK_MSUB = DEC_MSUB,
  DK_UDIV = DEC_UDIV,
  DK_SDIV = DEC_SDIV,
  DK_LOGIC_IMM = DEC_LOGIC_IMM,
  DK_LOGIC_REG = DEC_LOGIC_REG,
  DK_SHIFTV = DEC_SHIFTV,
  DK_UBFM = DEC_UBFM,
  DK_SBFM = DEC_SBFM,
  DK_MOVZ = DEC_MOVZ,
  DK_MOVN = DEC_MOVN,
  DK_MOVK = DEC_MOVK,
  DK_COND_SEL = DEC_COND_SEL,
  DK_B = DEC_B,
  DK_B_COND = DEC_B_COND,
  DK_CBZ = DEC_CBZ,
  DK_CBNZ = DEC_CBNZ,
  DK_TBZ = DEC_TBZ,
  DK_TBNZ = DEC_TBNZ,
  DK_RET = DEC_RET,
  DK_STP_64 = DEC_STP,
  DK_LDP_64 = DEC_LDP,
  DK_MEM_STORE = DEC_MEM_STORE,
  DK_MEM_LOAD = DEC_MEM_LOAD,
};

// Bitmask flags for DecInsn::flags
enum DecFlags : uint8_t {
  DEC_FLAG_NONE = 0u,
  DEC_FLAG_SETS_FLAGS = 1u << 0u,
  DEC_FLAG_INVERT_RM = 1u << 1u,
  DEC_FLAG_FP_SIMD = 1u << 2u,
  DEC_FLAG_SIGNED = 1u << 3u,
  DEC_FLAG_TAILCALL = 1u << 4u,
  DEC_FLAG_ACQUIRE = 1u << 5u,
  DEC_FLAG_RELEASE = 1u << 6u,
  DEC_FLAG_USES_SP = 1u << 7u,
};

enum DecMemKind : uint8_t {
  MEM_NONE = 0,
  MEM_STACK = 1,
  MEM_NON_STACK = 2,
  MEM_LITERAL = 3,
  MEM_STACK_PAIR = 4,
  MEM_PAIR = 5,
  MEM_ATOMIC = 6,
};

enum DecAddrMode : uint8_t {
  ADDR_NONE = 0,
  ADDR_UNSIGNED_OFFSET = 1,
  ADDR_UNSCALED = 2,
  ADDR_SIGNED_OFFSET = 3,
  ADDR_PRE_INDEX = 4,
  ADDR_POST_INDEX = 5,
  ADDR_REG_OFFSET = 6,
  ADDR_LITERAL = 7,
  ADDR_NON_TEMPORAL = 8,
  ADDR_UNPRIVILEGED = 9,
};

enum DecBitOp : uint8_t {
  BITOP_RBIT = 0,
  BITOP_REV16 = 1,
  BITOP_REV32 = 2,
  BITOP_REV = 3,
  BITOP_CLZ = 4,
  BITOP_CLS = 5,
};

enum DecAtomicSubop : uint8_t {
  ATOMIC_LDXR = 0,
  ATOMIC_LDAXR = 1,
  ATOMIC_STXR = 2,
  ATOMIC_STLXR = 3,
  ATOMIC_LDXP = 4,
  ATOMIC_LDAXP = 5,
  ATOMIC_STXP = 6,
  ATOMIC_STLXP = 7,
  ATOMIC_LDAR = 8,
  ATOMIC_STLR = 9,
  ATOMIC_LDADD = 10,
  ATOMIC_LDCLR = 11,
  ATOMIC_LDEOR = 12,
  ATOMIC_LDSET = 13,
  ATOMIC_LDSMAX = 14,
  ATOMIC_LDSMIN = 15,
  ATOMIC_LDUMAX = 16,
  ATOMIC_LDUMIN = 17,
  ATOMIC_SWP = 18,
  ATOMIC_CAS = 19,
};

enum DecFpBinOp : uint8_t {
  FP_MUL = 0,
  FP_DIV = 1,
  FP_ADD = 2,
  FP_SUB = 3,
  FP_NMUL = 8,   // FNMUL: -(a * b)
  FP_ABD = 9,    // FABD (scalar): |a - b|
};

enum DecSimdLaneOp : uint8_t {
  SIMD_LANE_UMOV = 0,
  SIMD_LANE_SMOV = 1,
  SIMD_LANE_INS_GEN = 2,
  SIMD_LANE_INS_ELEM = 3,
};

enum DecBarrierOp : uint8_t {
  BARRIER_DSB = 0,
  BARRIER_DMB = 1,
  BARRIER_ISB = 2,
};

enum DecFpMaddOp : uint8_t {
  FP_MADD = 0,
  FP_MSUB = 1,
  FP_NMADD = 2,
  FP_NMSUB = 3,
};

enum DecFpUnOp : uint8_t {
  FP_ABS = 0,
  FP_NEG = 1,
  FP_SQRT = 2,
};

enum DecFpCvtIntOp : uint8_t {
  FP_SCVTF = 0,
  FP_UCVTF = 1,
  FP_FCVTZS = 2,
  FP_FCVTZU = 3,
};

enum DecFpMovOp : uint8_t {
  FP_MOV_REG = 0,
  FP_MOV_IMM = 1,
  FP_MOV_TO_GP = 2,
  FP_MOV_FROM_GP = 3,
};

enum DecSimdBinOp : uint8_t {
  SIMD_ADD = 0,
  SIMD_SUB = 1,
  SIMD_AND = 2,
  SIMD_ORR = 3,
  SIMD_EOR = 4,
  SIMD_FADD = 5,
  SIMD_FMUL = 6,
};

enum DecSimdDupOp : uint8_t {
  SIMD_DUP_GEN = 0,
  SIMD_DUP_ELEM = 1,
};

enum DecPacOp : uint8_t {
  PAC_PACIASP = 0,
  PAC_AUTIASP = 1,
  PAC_PACIBSP = 2,
  PAC_AUTIBSP = 3,
  PAC_RETAA = 4,
  PAC_RETAB = 5,
  PAC_BRAA = 6,
  PAC_BRAB = 7,
  PAC_BLRAA = 8,
  PAC_BLRAB = 9,
  PAC_BRAAZ = 10,
  PAC_BLRAAZ = 11,
  PAC_XPACI = 12,
  PAC_XPACD = 13,
  PAC_XPACLRI = 14,
  PAC_BRABZ = 15,
  PAC_BLRABZ = 16,
  PAC_DATA = 17,  // Opaque; raw word identifies the authentication operation.
  PAC_DATA_Z = 18,
  PAC_GA = 19,
};

enum DecTrapOp : uint8_t {
  TRAP_BRK = 0,
  TRAP_UDF = 1,
};

struct DecInsn {
  DecKind kind;
  uint8_t width;            // 8, 16, 32, 64, or 128
  uint8_t rd;               // or rt
  uint8_t rn;               // base / first source
  uint8_t rm;               // second source / rt2 / index reg
  uint8_t ra;               // third source (madd/fmadd) or atomic status/compare reg (rs)
  uint8_t subop;            // opcode variant / shift / cond / pair mode / atomic/fp/simd/pac/trap op
  uint8_t aux;              // imm6 / bit_pos / hw / immr / mem_bytes / lane / scale_shift
  uint8_t aux2;             // imms / is_signed / src_subview / reg_ext_option
  uint8_t flags;            // DecFlags bitmask
  uint8_t mem_kind;         // DecMemKind
  uint8_t addr_mode;        // DecAddrMode
  uint8_t vec_subview;      // VecSubview (B/H/S/D/Q)
  uint8_t vec_arrangement;  // VecArrangement (8B/16B/4H/8H/2S/4S/1D/2D)
  uint64_t imm_u;
  int64_t imm_s;
  uint64_t target_addr;     // resolved PC-relative target for branches, calls, ADR/ADRP, LDR-lit
  uint32_t target_idx;      // word index within [base_addr, code_end), else kInvalidTargetIdx
  uint64_t pc;
};

// Pure freestanding ARM64 32-bit instruction decoder.
// Returns true on supported instructions, false with d->kind == DEC_INVALID on unsupported/invalid encodings.
bool decode_arm64_word(uint32_t w, uint64_t pc, uint64_t base_addr, uint32_t word_count, DecInsn* d);

// Bitmask immediate decoder exposed for reuse by lifting/testing.
bool decode_arm64_bitmask_imm(uint32_t sf, uint32_t N, uint32_t immr, uint32_t imms, uint64_t* out);

}  // namespace hex::decompiler::ir
