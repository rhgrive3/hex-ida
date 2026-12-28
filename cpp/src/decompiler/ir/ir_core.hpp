#pragma once

#include <stddef.h>
#include <stdint.h>

namespace hex::decompiler::ir {

// Sentinel for absent SSA value / virtual slot / target index.
static constexpr uint32_t kNoVal = 0xFFFFFFFFu;

// -----------------------------------------------------------------------------
// Register Space (x0..x30, sp, flags, v0..v31 [128-bit with b/h/s/d/q subviews])
// -----------------------------------------------------------------------------

enum RegClass : uint8_t {
  REG_CLASS_GP = 0,          // x0..x30 (32-bit wN / 64-bit xN)
  REG_CLASS_SP = 1,          // stack pointer (sp)
  REG_CLASS_FLAGS = 2,       // NZCV condition flags
  REG_CLASS_VEC = 3,         // v0..v31 (128-bit with b/h/s/d/q subview)
  REG_CLASS_MEM = 4,         // SSA memory token
  REG_CLASS_STACK_SLOT = 5,  // promoted stack frame slot
};

enum VecSubview : uint8_t {
  VEC_SUB_NONE = 0,
  VEC_SUB_B = 1,   // 8-bit scalar (b0..b31)
  VEC_SUB_H = 2,   // 16-bit scalar (h0..h31)
  VEC_SUB_S = 3,   // 32-bit scalar (s0..s31)
  VEC_SUB_D = 4,   // 64-bit scalar (d0..d31)
  VEC_SUB_Q = 5,   // 128-bit vector/quad (q0..q31 / v0..v31)
};

enum VecArrangement : uint8_t {
  ARR_NONE = 0,
  ARR_8B = 1,    // 64-bit:  8 x 8-bit
  ARR_16B = 2,   // 128-bit: 16 x 8-bit
  ARR_4H = 3,    // 64-bit:  4 x 16-bit
  ARR_8H = 4,    // 128-bit: 8 x 16-bit
  ARR_2S = 5,    // 64-bit:  2 x 32-bit
  ARR_4S = 6,    // 128-bit: 4 x 32-bit
  ARR_1D = 7,    // 64-bit:  1 x 64-bit
  ARR_2D = 8,    // 128-bit: 2 x 64-bit
};

// Flat virtual slot indices for SSA construction / renaming:
//   [0..30]   x0..x30
//   [31]      sp
//   [32]      flags (NZCV)
//   [33..64]  v0..v31 (128-bit SIMD/FP bank)
//   [65]      memory token
//   [66]      exclusive monitor provenance (only when decoded)
//   [67..]    promoted stack slots
static constexpr uint32_t kNumGpRegs = 31u;
static constexpr uint32_t kNumVecRegs = 32u;
static constexpr uint32_t kSlotX0 = 0u;
static constexpr uint32_t kSlotX30 = 30u;
static constexpr uint32_t kSlotSP = 31u;
static constexpr uint32_t kSlotFlags = 32u;
static constexpr uint32_t kSlotV0 = 33u;
static constexpr uint32_t kSlotV31 = 64u;
static constexpr uint32_t kSlotMemToken = 65u;
static constexpr uint32_t kSlotExclusiveMonitor = 66u;
static constexpr uint32_t kNumArchSlots = 67u;
static constexpr uint32_t kSlotStackBase = kNumArchSlots;

static inline constexpr uint32_t reg_slot_gp(uint8_t idx) {
  return (idx < kNumGpRegs) ? static_cast<uint32_t>(kSlotX0 + idx) : kNoVal;
}

static inline constexpr uint32_t reg_slot_sp() {
  return kSlotSP;
}

static inline constexpr uint32_t reg_slot_flags() {
  return kSlotFlags;
}

static inline constexpr uint32_t reg_slot_vec(uint8_t idx) {
  return (idx < kNumVecRegs) ? static_cast<uint32_t>(kSlotV0 + idx) : kNoVal;
}

static inline constexpr uint32_t reg_slot_mem() {
  return kSlotMemToken;
}

static inline constexpr bool reg_slot_is_gp(uint32_t slot) {
  return slot <= kSlotX30;
}

static inline constexpr bool reg_slot_is_vec(uint32_t slot) {
  return slot >= kSlotV0 && slot <= kSlotV31;
}

static inline constexpr uint8_t vec_subview_bits(VecSubview sub) {
  switch (sub) {
    case VEC_SUB_B: return 8u;
    case VEC_SUB_H: return 16u;
    case VEC_SUB_S: return 32u;
    case VEC_SUB_D: return 64u;
    case VEC_SUB_Q: return 128u;
    default: return 0u;
  }
}

static inline constexpr uint8_t vec_arrangement_bits(VecArrangement arr) {
  switch (arr) {
    case ARR_8B:
    case ARR_4H:
    case ARR_2S:
    case ARR_1D:
      return 64u;
    case ARR_16B:
    case ARR_8H:
    case ARR_4S:
    case ARR_2D:
      return 128u;
    default:
      return 0u;
  }
}

static inline constexpr uint8_t vec_arrangement_lanes(VecArrangement arr) {
  switch (arr) {
    case ARR_1D: return 1u;
    case ARR_2S:
    case ARR_2D: return 2u;
    case ARR_4H:
    case ARR_4S: return 4u;
    case ARR_8B:
    case ARR_8H: return 8u;
    case ARR_16B: return 16u;
    default: return 0u;
  }
}

static inline constexpr uint8_t vec_arrangement_elem_bits(VecArrangement arr) {
  switch (arr) {
    case ARR_8B:
    case ARR_16B: return 8u;
    case ARR_4H:
    case ARR_8H: return 16u;
    case ARR_2S:
    case ARR_4S: return 32u;
    case ARR_1D:
    case ARR_2D: return 64u;
    default: return 0u;
  }
}

struct RegRef {
  RegClass reg_class = REG_CLASS_GP;
  uint8_t index = 0u;           // 0..30 for GP, 0..31 for VEC
  uint8_t width_bits = 64u;     // 8, 16, 32, 64, 128
  VecSubview subview = VEC_SUB_NONE;
  VecArrangement arrangement = ARR_NONE;

  static constexpr RegRef gp(uint8_t r, uint8_t bits = 64u) {
    return RegRef{REG_CLASS_GP, r, bits, VEC_SUB_NONE, ARR_NONE};
  }
  static constexpr RegRef sp() {
    return RegRef{REG_CLASS_SP, 0u, 64u, VEC_SUB_NONE, ARR_NONE};
  }
  static constexpr RegRef flags() {
    return RegRef{REG_CLASS_FLAGS, 0u, 32u, VEC_SUB_NONE, ARR_NONE};
  }
  static constexpr RegRef vec_scalar(uint8_t v, VecSubview sub) {
    return RegRef{REG_CLASS_VEC, v, vec_subview_bits(sub), sub, ARR_NONE};
  }
  static constexpr RegRef vec_typed(uint8_t v, VecArrangement arr) {
    const uint8_t bits = vec_arrangement_bits(arr);
    return RegRef{REG_CLASS_VEC, v, bits, (bits == 128u) ? VEC_SUB_Q : VEC_SUB_D, arr};
  }
};

// -----------------------------------------------------------------------------
// SSA-IR Operations
// -----------------------------------------------------------------------------

enum IrOp : uint8_t {
  OP_NOP = 0,
  OP_PARAM,
  OP_CALLEE_SAVED,
  OP_CONST,
  OP_COPY,
  OP_PHI,

  // Integer arithmetic & bitwise
  OP_ADD,
  OP_SUB,
  OP_MUL,
  OP_UDIV,
  OP_SDIV,
  OP_AND,
  OP_OR,
  OP_XOR,
  OP_SHL,
  OP_LSR,
  OP_ASR,
  OP_ROR,
  OP_NEG,
  OP_NOT,
  OP_SEXT,
  OP_ZEXT,

  // Bit manipulation
  OP_CLZ,
  OP_RBIT,
  OP_REV,
  OP_EXTR,
  OP_BFM,

  // Condition flags & select
  OP_FLAG_SUB,
  OP_FLAG_ADD,
  OP_FLAG_TST,
  OP_SELECT,

  // Legacy pure read-only load (kept for backward compatibility)
  OP_LOAD,

  // Calls & control
  OP_CALL,
  OP_TAILCALL,
  OP_ICALL,
  OP_SWITCH,

  // Global address & token-ordered memory
  OP_ADDR_GLOBAL,
  OP_MEM_LOAD,
  OP_MEM_STORE,

  // Atomics (memory-token ordered)
  OP_ATOMIC_LOAD,
  OP_ATOMIC_STORE,
  OP_ATOMIC_RMW,
  OP_ATOMIC_CAS,

  // Floating-point scalar
  OP_FP_ADD,
  OP_FP_SUB,
  OP_FP_MUL,
  OP_FP_DIV,
  OP_FP_MADD,
  OP_FP_MSUB,
  OP_FP_NEG,
  OP_FP_ABS,
  OP_FP_SQRT,
  OP_FP_CVT,
  OP_FP_SCVTF,  // imm: GP width; subop: fractional bits (0 for integer input)
  OP_FP_UCVTF,  // imm: GP width; subop: fractional bits (0 for integer input)
  OP_FP_FCVTZS,
  OP_FP_FCVTZU,
  OP_FP_MOV,
  OP_FP_CMP,
  OP_FP_SELECT,

  // SIMD / System / PAC / Trap intrinsics
  OP_NEON_INTRINSIC,
  OP_SYS_INTRINSIC,
  OP_PAC_INTRINSIC,
  OP_TRAP,

  // Call effects (appended; do not renumber the ops above).
  // A fresh, unknown value for a register that a call (OP_CALL / OP_ICALL)
  // does not preserve. Optimizations must never see through it.
  //   src0     = the call instruction id
  //   src1     = pre-call value (only for CLOBBER_KEEP_LO64, else kNoVal)
  //   imm      = register index (GP 0..30, VEC 0..31, FLAGS 0)
  //   reg_class= REG_CLASS_GP / REG_CLASS_VEC / REG_CLASS_FLAGS
  //   subop    = CallClobberKind
  //   pc       = call pc
  OP_CALL_CLOBBER,

  // Clear the local exclusive monitor (CLREX, imm = CRm hint).
  OP_EXCLUSIVE_CLEAR,

  // Packed NZCV conditional compare: src0 = incoming flags, src1 = compare flags,
  // src2 = 4-bit NZCV fallback, subop = condition.
  OP_FLAG_CCMP,
  // High half of 64x64 product: subop 1 unsigned, 2 signed.
  OP_MULH,
  // Extended scalar FP operations (Wave 2).
  OP_FP_MAX,
  OP_FP_MIN,
  OP_FP_MAXNM,
  OP_FP_MINNM,
  OP_FP_RINT,       // subop: DecFpUnOp (FP_RINTN..FP_RINTA)
  // Flag-setting carry/borrow arithmetic: src0=lhs, src1=rhs, src2=incoming_flags.
  OP_FLAG_ADC,
  OP_FLAG_SBC,
};

// IrInst::subop for OP_CALL_CLOBBER.
enum CallClobberKind : uint8_t {
  // The whole register is unknown after the call.
  CLOBBER_FULL = 0u,
  // AAPCS64 v8..v15: the low 64 bits (d8..d15) are callee-saved and keep
  // src1's value; the upper 64 bits are unknown. Reads of <= 64 bits see
  // src1, reads of the full 128-bit q view see this unknown value.
  CLOBBER_KEEP_LO64 = 1u,
};

enum TermOp : uint8_t {
  TERM_NONE = 0,
  TERM_BR,
  TERM_COND_FLAG,
  TERM_COND_ZERO,
  TERM_COND_BIT,
  TERM_RET,
  TERM_TAILCALL,
  TERM_SWITCH,
  TERM_TRAP,
};

// Memory access flags for IrInst::mem_flags
enum IrMemFlags : uint8_t {
  IR_MEM_NONE = 0u,
  IR_MEM_SIGNED = 1u << 0u,
  IR_MEM_FP_SIMD = 1u << 1u,
  IR_MEM_ACQUIRE = 1u << 2u,
  IR_MEM_RELEASE = 1u << 3u,
  IR_MEM_VOLATILE = 1u << 4u,
  IR_MEM_LITERAL = 1u << 5u,
  IR_MEM_FRAME_RECORD = 1u << 6u,  // ARM64 entry FP/LR pair
  IR_MEM_CALLEE_SPILL = 1u << 7u,  // Proven callee-saved spill store / matching restore load
};

enum IrCallArgFlags : uint16_t {
  IR_CALL_ARG_UNPROTOTYPED_WIDE = 1u << 0u,
  IR_CALL_CLOBBER_RET_VAL = 1u << 1u,
  IR_CALL_BEFORE_DYNAMIC_ESCAPE = 1u << 4u,
  IR_CALL_ARG_MISSING_WIDE = 1u << 6u,
  IR_CALL_SAVED_RECEIVER = 1u << 7u,  // Matched X20 writeback pair, pass the loaded receiver separately.
};

// Memory-specific extended flags share IrInst::call_arg_flags storage.
// Keep bit values distinct from IrCallArgFlags; mem_flags is already full.
enum IrExtendedMemFlags : uint16_t {
  IR_MEM_PROLOGUE_CALLEE_SAVE = 1u << 2u,         // Proven ABI prologue callee-save (Call-ABI only; not C-elidable)
  IR_MEM_PRE_ESCAPE_SAVE = 1u << 5u,  // ABI-only bound at IR_CALL_BEFORE_DYNAMIC_ESCAPE calls
  IR_MEM_DISPLAY_EVAL = 1u << 8u,  // Display an unused read at its original PC in a void IMP.
  // Bit 3 reserved: a forward-only escape bound is not a C-elision proof.
};

struct IrInst {
  IrOp op;
  uint8_t width;            // 8, 16, 32, 64, or 128
  uint8_t subop;            // cond / atomic subop / neon subop / sys subop / pac subop
  uint8_t dead;             // 1 if eliminated
  uint32_t block;
  uint32_t slot;            // virtual slot index (for PHI / SSA rename)
  uint32_t src0;
  uint32_t src1;
  uint32_t src2;
  uint32_t mem_token;       // input memory SSA token (kNoVal if non-memory)
  // For ARM64 STXR/STLXR/STXP/STLXP this is the reaching SSA monitor
  // definition (not a known-success value). For LD(A)XP lane 1 it is the
  // byte offset; src1 identifies the transaction that produced both lanes.
  uint64_t imm;
  uint64_t pc;
  uint32_t phi_off;         // offset into phi_args[] (or switch extra args)
  uint16_t phi_cnt;
  uint16_t use_count;
  uint32_t call_arg_off;    // offset into SsaFunction::call_args[]
  uint16_t call_arg_cnt;    // variable-length call argument count
  uint16_t call_arg_flags;   // IrCallArgFlags; zero for proven/prototyped arguments
  uint8_t inlined;
  uint8_t is_signed_hint;
  uint8_t reg_class;        // RegClass
  uint8_t vec_subview;      // VecSubview
  uint8_t vec_arrangement;  // VecArrangement
  uint8_t mem_bytes;        // 1, 2, 4, 8, 16 for memory/atomic ops
  uint8_t mem_flags;        // IrMemFlags bitmask
  uint8_t reserved;
  int32_t var_idx;          // assigned local variable index (-1 if none)
};

struct PhiArg {
  uint32_t pred_blk;
  uint32_t val;
};

// Per-block FP roots. Only a nonzero hfa_count authorizes a typed
// homogeneous return. Other candidates are for annotated display.
struct FpReturnCandidates {
  uint32_t ids[4];
  uint8_t count;
  uint8_t width;

  template <typename Resolve>
  bool canonicalize(Resolve resolve) {
    bool changed = false;
    for (uint32_t i = 0u; i < count && i < 4u; ++i) {
      const uint32_t r = resolve(ids[i]);
      if (ids[i] != r) { ids[i] = r; changed = true; }
    }
    return changed;
  }

  template <typename Visit>
  void for_each(Visit visit) const {
    for (uint32_t i = 0u; i < count && i < 4u; ++i) visit(ids[i]);
  }
};

struct BlockTerm {
  TermOp op;
  uint8_t width;
  uint8_t cond;             // arm64 cond (TERM_COND_FLAG), is_nz (ZERO/BIT)
  uint8_t bit_pos;          // TERM_COND_BIT
  uint32_t val;             // flags / tested reg / ret val / switch index
  int32_t succ_true;
  int32_t succ_false;
  uint64_t pc;
};

struct StackSlot {
  int64_t off;
  uint8_t bytes;
};

static inline constexpr bool ir_op_has_mem_token(IrOp op) {
  switch (op) {
    case OP_MEM_LOAD:
    case OP_MEM_STORE:
    case OP_ATOMIC_LOAD:
    case OP_ATOMIC_STORE:
    case OP_ATOMIC_RMW:
    case OP_ATOMIC_CAS:
    case OP_EXCLUSIVE_CLEAR:
    case OP_CALL:
    case OP_ICALL:
    case OP_TAILCALL:
    case OP_SYS_INTRINSIC:
      return true;
    default:
      return false;
  }
}

static inline constexpr bool ir_op_is_fp(IrOp op) {
  return op >= OP_FP_ADD && op <= OP_FP_SELECT;
}

static inline constexpr bool ir_op_is_atomic(IrOp op) {
  return op >= OP_ATOMIC_LOAD && op <= OP_ATOMIC_CAS;
}

}  // namespace hex::decompiler::ir
