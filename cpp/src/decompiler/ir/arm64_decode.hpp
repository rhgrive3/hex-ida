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
  DEC_SMADDL,       // rd = ra + sext(rn) * sext(rm)
  DEC_SMSUBL,       // rd = ra - sext(rn) * sext(rm)
  DEC_UMADDL,       // rd = ra + zext(rn) * zext(rm)
  DEC_UMSUBL,       // rd = ra - zext(rn) * zext(rm)
  DEC_SMULH,        // rd = high64(sext128(rn) * sext128(rm))
  DEC_UMULH,        // rd = high64(zext128(rn) * zext128(rm))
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
  DEC_CCMP_REG,     // subop: cond, aux: nzcv, DEC_FLAG_INVERT_RM = CCMN
  DEC_CCMP_IMM,     // subop: cond, aux: nzcv, imm_u: imm5, DEC_FLAG_INVERT_RM = CCMN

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
  DEC_SIMD_BINOP,   // ADD / SUB / AND / ORR / EOR / FADD / FMUL / FSUB / FABD / FDIV / FMAX* / FMIN* / FCM* / FAC* / FMLA / FMLS
  DEC_SIMD_DUP,     // DUP (general / element)
  DEC_SIMD_MOVI,    // MOVI / FMOV (vector imm)
  DEC_SIMD_FP_UNOP, // FNEG / FABS / FSQRT / SCVTF / UCVTF / FCVTZS / FCVTZU / FCVTN* / FCVTL* / FCMEQ#0 / FCM*#0
  DEC_SIMD_FP_ELEM, // FMUL / FMLA / FMLS (vector by element)
  DEC_SIMD_STRUCT_LDST, // LD1 / LD1R / ST1 / LD2 / ST2 / LD3 / ST3 / LD4 / ST4
  DEC_NEON_OPAQUE,  // UMOV / SMOV / INS / EXT / USHLL / SLI / CMHI / BIT / BIF / LD1 / LD2

  // System, PAC & Traps
  DEC_MRS,
  DEC_MSR,
  DEC_PAC,          // PACIASP / AUTIASP / PACIBSP / AUTIBSP / RETAA / RETAB / BRAA / BRAB / BLRAA / BLRAB / BRAAZ / BLRAAZ / XPACI / XPACD / XPACLRI
  DEC_TRAP,         // BRK / UDF
  DEC_CLREX,        // CLREX {#imm}, clears the local exclusive monitor

  DEC_ADD_CARRY,    // subop: 0=ADC, 1=SBC; carry is read from NZCV; DEC_FLAG_SETS_FLAGS for ADCS/SBCS
  DEC_SIMD_SMOV,    // GP result width; aux=element width, aux2=bit offset in Vn.
  DEC_FP_CCMP,      // FCCMP / FCCMPE (subop=cond, aux=nzcv, aux2=signaling)
  DEC_SVC,          // SVC #imm16
  DEC_SIMD_UNOP,    // NEG/ABS/MVN/CNT/REV*/CM*0/SHL/USHR/SSHR/XTN/UXTL/SXTL/UADDLV/ADDV
  DEC_SIMD_LANE,    // DUP (scalar); INS/UMOV/FMOV D[1] decode as DEC_SIMD_INS_*/UMOV
  DEC_SIMD_TBL,     // TBL (table lookup)
  DEC_SIMD_UMOV,    // same fields as SMOV, but unsigned extraction
  DEC_SIMD_INS_GP,  // width=GP source width; aux=element width, aux2=destination bit offset
  DEC_SIMD_INS_ELEM,// aux=element width, aux2=destination bit offset, imm_u=source bit offset
  DEC_BARRIER,      // DSB/DMB/ISB: subop=class, aux=option, imm_u=encoding
  DEC_SIMD_TAIL = 100, // Clusters 2D/2E/2F NEON integer/widening/saturating/shift ops

  // Recognized machine operations that require additional lowering semantics.
  DEC_RCPC_LOAD,    // LDAPR / LDAPUR, aux element bytes, imm_s byte displacement
  DEC_RCPC_STORE,   // STLUR
  DEC_STGP,         // store pair with allocation tag
  DEC_CASP,         // compare pair Ra:Ra+1 with desired pair Rd:Rd+1
  DEC_SYS,          // SYS with encoded system operation in imm_u
  DEC_SYSL,
  DEC_MSR_IMM,      // PSTATE field in subop (op1:op2), CRm in imm_u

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
  FP_FABD = 4,
  FP_MAX = 5,
  FP_MIN = 6,
  FP_MAXNM = 7,
  FP_MINNM = 8,
  FP_NMUL = 9,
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
  // FRINT<mode> (scalar S/D): round to an integral value in the same format.
  FP_RINTN = 3,  // to nearest, ties to even
  FP_RINTP = 4,  // toward +inf
  FP_RINTM = 5,  // toward -inf
  FP_RINTZ = 6,  // toward zero
  FP_RINTA = 7,  // to nearest, ties away from zero
  FP_RINTX = 8,  // current rounding mode, signals inexact
  FP_RINTI = 9,  // current rounding mode
};

enum DecFpCvtIntOp : uint8_t {
  FP_SCVTF = 0,
  FP_UCVTF = 1,
  FP_FCVTZS = 2,
  FP_FCVTZU = 3,
  FP_SCVTF_VEC = 4,
  FP_UCVTF_VEC = 5,
  FP_FCVTZS_VEC = 6,
  FP_FCVTZU_VEC = 7,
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
  SIMD_BIC = 7,
  SIMD_ORN = 8,
  SIMD_BSL = 9,
  SIMD_BIT = 10,
  SIMD_BIF = 11,
  SIMD_USHL = 12,
  SIMD_CMEQ = 13,
  SIMD_CMHI = 14,
  SIMD_CMHS = 15,
  SIMD_CMGT = 16,
  SIMD_CMGE = 17,
  SIMD_UZP1 = 18,
  SIMD_UZP2 = 19,
  SIMD_ZIP1 = 20,
  SIMD_ZIP2 = 21,
  SIMD_TRN1 = 22,
  SIMD_TRN2 = 23,
  SIMD_EXT = 24,
  SIMD_FSUB = 25,
  SIMD_FDIV = 26,
  SIMD_FMAX = 27,
  SIMD_FMIN = 28,
  SIMD_FMAXNM = 29,
  SIMD_FMINNM = 30,
  SIMD_FCMEQ = 31,
  SIMD_FCMGT = 32,
  SIMD_FCMGE = 33,
  SIMD_FACGT = 34,
  SIMD_FACGE = 35,
  SIMD_FMLA = 36,
  SIMD_FMLS = 37,
  SIMD_FABD = 38,
  SIMD_SADDW = 39,  // aux = high half of Vm, aux2 = narrow element width
  SIMD_UADDW = 40,
  SIMD_SSUBW = 41,
  SIMD_USUBW = 42,
};

enum DecSimdUnOp : uint8_t {
  SIMD_UN_MVN = 0,
  SIMD_UN_NEG = 1,
  SIMD_UN_ABS = 2,
  SIMD_UN_CNT = 3,
  SIMD_UN_REV64 = 4,
  SIMD_UN_REV32 = 5,
  SIMD_UN_REV16 = 6,
  SIMD_UN_CMEQ_ZERO = 7,
  SIMD_UN_CMLT_ZERO = 8,
  SIMD_UN_CMGT_ZERO = 9,
  SIMD_UN_CMGE_ZERO = 10,
  SIMD_UN_SHL_IMM = 11,
  SIMD_UN_USHR_IMM = 12,
  SIMD_UN_SSHR_IMM = 13,
  SIMD_UN_XTN = 14,
  SIMD_UN_UXTL = 15,
  SIMD_UN_SXTL = 16,
  SIMD_UN_UADDLV = 17,
  SIMD_UN_ADDV = 18,
};

enum DecSimdLaneOp : uint8_t {
  SIMD_LANE_INS_ELEM = 0,
  SIMD_LANE_INS_GEN = 1,
  SIMD_LANE_UMOV = 2,
  SIMD_LANE_DUP_SCALAR = 3,
};

enum DecSimdFpUnOp : uint8_t {
  SIMD_FP_FNEG = 0,
  SIMD_FP_FABS = 1,
  SIMD_FP_FSQRT = 2,
  SIMD_FP_SCVTF = 3,
  SIMD_FP_UCVTF = 4,
  SIMD_FP_FCVTZS = 5,
  SIMD_FP_FCVTZU = 6,
  SIMD_FP_FCVTN = 7,
  SIMD_FP_FCVTN2 = 8,
  SIMD_FP_FCVTL = 9,
  SIMD_FP_FCVTL2 = 10,
  SIMD_FP_FCMEQ0 = 11,
  SIMD_FP_FCMGT0 = 12,
  SIMD_FP_FCMGE0 = 13,
  SIMD_FP_FCMLE0 = 14,
  SIMD_FP_FCMLT0 = 15,
  SIMD_FP_FRINTN = 16,
  SIMD_FP_FRINTP = 17,
  SIMD_FP_FRINTM = 18,
  SIMD_FP_FRINTZ = 19,
  SIMD_FP_FRINTA = 20,
};

inline bool is_simd_fp_round(uint8_t op) {
  return op >= SIMD_FP_FRINTN && op <= SIMD_FP_FRINTA;
}

enum DecSimdFpElemOp : uint8_t {
  SIMD_ELEM_FMUL = 0,
  SIMD_ELEM_FMLA = 1,
  SIMD_ELEM_FMLS = 2,
};

enum DecSimdStructKind : uint8_t {
  SIMD_STRUCT_MULTI = 0,
  SIMD_STRUCT_LD1R = 1,
  SIMD_STRUCT_SINGLE = 2,
};

enum DecSimdDupOp : uint8_t {
  SIMD_DUP_GEN = 0,
  SIMD_DUP_ELEM = 1,
};


enum DecSimdTailOp : uint8_t {
  // Binops (src0=Vn, src1=Vm)
  TAIL_MUL = 100,
  TAIL_SQDMULH = 101,
  TAIL_UMULL = 102,
  TAIL_SMULL = 103,
  TAIL_UADDL = 104,
  TAIL_PMULL = 105,
  TAIL_SHADD = 106,
  TAIL_UHADD = 107,
  TAIL_SRHADD = 108,
  TAIL_URHADD = 109,
  TAIL_SQADD = 110,
  TAIL_UQADD = 111,
  TAIL_SQSUB = 112,
  TAIL_UQSUB = 113,
  TAIL_SMAX = 114,
  TAIL_UMAX = 115,
  TAIL_SMIN = 116,
  TAIL_UMIN = 117,
  TAIL_CMTST = 118,
  TAIL_ADDP = 119,
  // Terops (src0=Vn, src1=Vm, src2=Vd)
  TAIL_MLA = 120,
  TAIL_MLS = 121,
  TAIL_UMLAL = 122,
  TAIL_ADDHN = 123,
  // Across-lanes unops (src0=Vn)
  TAIL_SMAXV = 124,
  TAIL_UMAXV = 125,
  TAIL_SMINV = 126,
  TAIL_UMINV = 127,
  // Shift-imm (src0=Vn, [src1=Vd])
  TAIL_SHRN = 128,
  TAIL_SQSHRUN = 129,
  TAIL_SSHLL = 130,
  TAIL_USHLL = 131,
  TAIL_SSRA = 132,
  TAIL_USRA = 133,
  TAIL_SRI = 134,
  TAIL_ADDP_SCALAR = 135,
  TAIL_SQDMULH_ELEM = 136,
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

// DEC_BLR subop, also stored in OP_ICALL::subop. The decoder produces BLR_REG.
enum DecBlrOp : uint8_t {
  BLR_REG = 0,
  BLR_SVC = 1,            // SVC #imm_u rewritten by SsaBuildOptions::mark_unmodeled_insns
  BLR_CHKSTK_DARWIN = 2,  // Verified __DATA_CONST.__got chained bind to libSystem ___chkstk_darwin
  BLR_TLV_BOOTSTRAP = 3,  // Verified Darwin TLV bootstrap call
  BLR_SWIFT_VWT = 4,      // Verified Swift 5+ Value Witness Table indirect call
};

enum DecTrapOp : uint8_t {
  TRAP_BRK = 0,
  TRAP_UDF = 1,
  TRAP_UNDECODED = 2,  // SSA marking only; imm_u is the raw word (mark_unmodeled_insns)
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
// Returns true on recognized instructions, false with DEC_INVALID otherwise.
bool decode_arm64_word(uint32_t w, uint64_t pc, uint64_t base_addr, uint32_t word_count, DecInsn* d);

// ARM64-MEM-003 / ARM64-R3D3-001 / ARM64-R2D3-002: recognizing STGP
// (0x69000440) does not license treating it as STP and dropping the tag.
// Preserve the unsupported path until the exact effects can be lowered.
// See test_arm64_ir_decode_native.
inline bool decode_arm64_for_lifting(uint32_t w, uint64_t pc, uint64_t base_addr,
                                     uint32_t word_count, DecInsn* d) {
  if (!decode_arm64_word(w, pc, base_addr, word_count, d)) return false;
  if (d->kind < DEC_RCPC_LOAD || d->kind > DEC_MSR_IMM) return true;
  *d = DecInsn{};
  d->pc = pc;
  d->target_idx = kInvalidTargetIdx;
  return false;
}

// Bitmask immediate decoder exposed for reuse by lifting/testing.
bool decode_arm64_bitmask_imm(uint32_t sf, uint32_t N, uint32_t immr, uint32_t imms, uint64_t* out);

}  // namespace hex::decompiler::ir
