#pragma once

#include <stddef.h>
#include <stdint.h>

#include <hex_core/hex_core.hpp>

#include "decompiler/ir/ir_core.hpp"

namespace hex::decompiler::ir {

// -----------------------------------------------------------------------------
// C Type Representation (lightweight, freestanding, arena-friendly)
// -----------------------------------------------------------------------------

enum CTypeKind : uint8_t {
  CTYPE_UNKNOWN = 0,
  CTYPE_VOID,
  CTYPE_BOOL,
  CTYPE_INT,
  CTYPE_UINT,
  CTYPE_FLOAT,
  CTYPE_PTR,
  CTYPE_ARRAY,
  CTYPE_STRUCT,
  CTYPE_CUSTOM,
  CTYPE_FUNC_PTR,
};

struct CFuncSig;

struct CType {
  CTypeKind kind = CTYPE_UNKNOWN;
  uint16_t width_bits = 0u;  // scalar width or aggregate representation width
  uint8_t ptr_depth = 0u;    // pointer indirection level (0 for non-pointer)
  uint8_t is_const = 0u;     // 1 if const-qualified
  uint32_t array_len = 0u;   // element count for CTYPE_ARRAY (0 if unspecified)
  hex::StringView custom_name{};  // e.g. "MyStruct", "FILE", or typedef name
  const CFuncSig* func_sig = nullptr;  // non-null for CTYPE_FUNC_PTR

  static constexpr CType unknown() { return CType{}; }
  static constexpr CType void_t() {
    CType t{};
    t.kind = CTYPE_VOID;
    return t;
  }
  static constexpr CType bool_t() {
    CType t{};
    t.kind = CTYPE_BOOL;
    t.width_bits = 8u;
    return t;
  }
  static constexpr CType i(uint8_t bits) {
    CType t{};
    t.kind = CTYPE_INT;
    t.width_bits = bits;
    return t;
  }
  static constexpr CType u(uint8_t bits) {
    CType t{};
    t.kind = CTYPE_UINT;
    t.width_bits = bits;
    return t;
  }
  static constexpr CType f(uint8_t bits) {
    CType t{};
    t.kind = CTYPE_FLOAT;
    t.width_bits = bits;
    return t;
  }
  static constexpr CType ptr_to(CType base) {
    CType t = base;
    if (t.kind == CTYPE_UNKNOWN) {
      t.kind = CTYPE_VOID;
    }
    if (t.ptr_depth < 255u) {
      ++t.ptr_depth;
    }
    return t;
  }
  static constexpr CType custom(hex::StringView name, uint16_t bits = 0u, uint8_t ptr = 0u) {
    CType t{};
    t.kind = CTYPE_CUSTOM;
    t.width_bits = bits;
    t.ptr_depth = ptr;
    t.custom_name = name;
    return t;
  }
  static constexpr CType struct_t(hex::StringView name, uint8_t ptr = 0u) {
    CType t{};
    t.kind = CTYPE_STRUCT;
    t.ptr_depth = ptr;
    t.custom_name = name;
    return t;
  }

  bool is_known() const { return kind != CTYPE_UNKNOWN; }

  inline bool equals(const CType& o) const;
};

struct CFuncSig {
  CType ret_type{};
  const CType* param_types = nullptr;
  uint32_t param_count = 0u;
  bool is_variadic = false;
  bool indirect_result_x8 = false;
  bool x8_vector_inout = false;
  uint8_t bridge_gp_results = 0u;  // X0..Xn saved by the call bridge, never an HFA.
  bool swift_context_last = false;  // Last argument is the mutating Swift self in X20.
};

inline bool CType::equals(const CType& o) const {
  if (kind != o.kind ||
      width_bits != o.width_bits ||
      ptr_depth != o.ptr_depth ||
      is_const != o.is_const ||
      array_len != o.array_len ||
      custom_name != o.custom_name) {
    return false;
  }
  if (kind == CTYPE_FUNC_PTR) {
    if (func_sig == o.func_sig) return true;
    if (!func_sig || !o.func_sig) return false;
    if (func_sig->param_count != o.func_sig->param_count) return false;
    if (func_sig->is_variadic != o.func_sig->is_variadic ||
        func_sig->indirect_result_x8 != o.func_sig->indirect_result_x8 ||
        func_sig->x8_vector_inout != o.func_sig->x8_vector_inout ||
        func_sig->swift_context_last != o.func_sig->swift_context_last ||
        func_sig->bridge_gp_results != o.func_sig->bridge_gp_results) return false;
    if (!func_sig->ret_type.equals(o.func_sig->ret_type)) return false;
    for (uint32_t i = 0u; i < func_sig->param_count; ++i) {
      if (!func_sig->param_types[i].equals(o.func_sig->param_types[i])) return false;
    }
  }
  return true;
}

// -----------------------------------------------------------------------------
// C Expression AST Nodes
// -----------------------------------------------------------------------------

enum CExprKind : uint8_t {
  CEXPR_CONST_INT = 0,
  CEXPR_CONST_FLOAT,
  CEXPR_CONST_STR,
  CEXPR_VAR,
  CEXPR_UNARY,
  CEXPR_BINARY,
  CEXPR_COMPARE,
  CEXPR_CAST,
  CEXPR_CALL,
  CEXPR_INDEX,    // base[index]
  CEXPR_FIELD,    // base->field or base.field
  CEXPR_DEREF,    // *operand
  CEXPR_ADDR_OF,  // &operand
  CEXPR_TERNARY,  // cond ? then_expr : else_expr
  CEXPR_ASSIGN,   // inline assignment (e.g. for-step)
  CEXPR_RESUME_ERROR, // Captured X21 at a verified post-call branch.
  CEXPR_BIT_CAST, // same-width scalar object representation
};

enum CUnaryOp : uint8_t {
  CUN_NEG = 0,      // -x
  CUN_BIT_NOT,      // ~x
  CUN_LOG_NOT,      // !x
  CUN_PRE_INC,      // ++x
  CUN_PRE_DEC,      // --x
  CUN_POST_INC,     // x++
  CUN_POST_DEC,     // x--
};

enum CBinaryOp : uint8_t {
  CBIN_ADD = 0,     // +
  CBIN_SUB,         // -
  CBIN_MUL,         // *
  CBIN_DIV,         // /
  CBIN_MOD,         // %
  CBIN_SHL,         // <<
  CBIN_SHR,         // >>
  CBIN_BIT_AND,     // &
  CBIN_BIT_XOR,     // ^
  CBIN_BIT_OR,      // |
  CBIN_LOG_AND,     // &&
  CBIN_LOG_OR,      // ||
  CBIN_COMMA,       // ,
};

enum CCmpOp : uint8_t {
  CCMP_EQ = 0,      // ==
  CCMP_NE,          // !=
  CCMP_LT,          // <
  CCMP_LE,          // <=
  CCMP_GT,          // >
  CCMP_GE,          // >=
};

enum CAssignOp : uint8_t {
  CASSIGN_EQ = 0,   // =
  CASSIGN_ADD,      // +=
  CASSIGN_SUB,      // -=
  CASSIGN_MUL,      // *=
  CASSIGN_DIV,      // /=
  CASSIGN_MOD,      // %=
  CASSIGN_AND,      // &=
  CASSIGN_OR,       // |=
  CASSIGN_XOR,      // ^=
  CASSIGN_SHL,      // <<=
  CASSIGN_SHR,      // >>=
};

struct CBridgeOverrideNode {
  const struct CExpr* call = nullptr;
  uint8_t vec_mask = 0u;
  uint8_t gp_mask = 0u;
  struct CExpr* vec_exprs[8]{};
  struct CExpr* gp_exprs[8]{};
  CBridgeOverrideNode* next = nullptr;
};

struct CExpr {
  CExprKind kind = CEXPR_CONST_INT;
  uint8_t op = 0u;        // CUnaryOp / CBinaryOp / CCmpOp / CAssignOp
  uint8_t flags = 0u;     // bit0: signed/arrow/f32, bit1: prefer_hex
  uint8_t restore_entry_gp = 0u;  // Direct register call: restore these X lanes before BL.
  uint32_t stack_gp_sources = 0u;  // Source lane per stack helper input (four bits each, zero = unchanged).
  CType type{};
  uint64_t source_addr = 0ULL;
  uint32_t source_block = kNoVal;
  uint32_t outgoing_stack_bytes = 0u;  // Size in bytes, including argument padding.

  // Payload fields (POD, zero-initialized, arena-allocated)
  uint64_t int_val = 0ULL;    // CEXPR_CONST_INT (bit pattern), CEXPR_CONST_FLOAT (IEEE-754 bits)
  hex::StringView text{};     // CEXPR_VAR, CEXPR_CONST_STR, CEXPR_FIELD (field name), CEXPR_DEREF (location hint), CEXPR_CALL (direct name)
  CExpr* lhs = nullptr;       // unary/cast/deref/addr_of operand; binary/compare/assign lhs; index/field base; call callee; ternary cond
  CExpr* rhs = nullptr;       // binary/compare/assign rhs; index subscript; ternary then_expr; stack call X20
  CExpr* third = nullptr;     // ternary else_expr; captured direct call Q0 input
  CExpr** args = nullptr;     // CEXPR_CALL arguments
  uint32_t arg_count = 0u;
  uint8_t captured_x8_lane = 0u;  // Only for a call marked kCExprFlagCapturedX8.
  uint8_t frame_step_gp_mask = 0u;  // Only for a call marked kCExprFlagFrameStep.
  uint8_t frame_step_vec_mask = 0u;  // V0..V7 overrides for a call marked kCExprFlagFrameStep.
  bool printf_inputs_unproven = false;  // CEXPR_CALL: visible uncertainty, not an invented source signature.
  const CFuncSig* call_sig = nullptr;  // optional canonical prototype for direct CEXPR_CALL
};

// VAR only: a declared, nonvolatile by-value parameter. An unmarked
// identifier may instead refer to storage with observable reads.
static constexpr uint8_t kCExprFlagValueParam = 1u << 4u;
// VAR holding a rendered [super selector] with no embedded argument uses.
static constexpr uint8_t kCExprFlagNullarySuper = 1u << 3u;
static constexpr uint8_t kCExprFlagSigned = 1u << 0u;
static constexpr uint8_t kCExprFlagPreferHex = 1u << 1u;
static constexpr uint8_t kCExprFlagArrow = 1u << 0u;
// FIELD only: generated frame members have exact, nonvolatile declarations.
static constexpr uint8_t kCExprFlagFrameMember = 1u << 1u;
static constexpr uint8_t kCExprFlagFloat32 = 1u << 0u;
// CAST: a machine-width coercion, not merely inferred C type decoration.
// It must survive the printer's redundant-cast elision.
static constexpr uint8_t kCExprFlagKeepCast = 1u << 2u;
// CALL: prototype-required site could not construct a sound signature; fail closed
// (do not emit an unprototyped extern declaration).
static constexpr uint8_t kCExprFlagNoUnprotoDecl = 1u << 3u;
static constexpr uint8_t kCExprFlagUnknownStackArgs = 1u << 4u;
static constexpr uint8_t kCExprFlagUnknownSimdArg = 1u << 5u;
static constexpr uint8_t kCExprFlagUnknownIndirectResult = 1u << 6u;
static constexpr uint8_t kCExprFlagZeroQ0 = 1u << 1u;  // CALL only
static constexpr uint8_t kCExprFlagCapturedX8 = 1u << 0u;  // CALL only
static constexpr uint8_t kCExprFlagEntryX8 = 1u << 7u;
static constexpr uint8_t kCExprFlagFrameStep = 1u << 2u;  // CALL only: subsequent frame-step call

// -----------------------------------------------------------------------------
// C Declaration & Statement AST Nodes
// -----------------------------------------------------------------------------

struct CDecl {
  hex::StringView name{};
  CType type{};
  CExpr* init = nullptr;
  hex::StringView comment{};
  uint64_t source_addr = 0ULL;
  uint32_t source_block = kNoVal;
  uint8_t is_param = 0u;
  uint8_t reserved[3] = {0u, 0u, 0u};
};

enum CStmtKind : uint8_t {
  CSTMT_BLOCK = 0,
  CSTMT_IF,
  CSTMT_WHILE,
  CSTMT_DO_WHILE,
  CSTMT_FOR,
  CSTMT_SWITCH,
  CSTMT_BREAK,
  CSTMT_CONTINUE,
  CSTMT_RETURN,
  CSTMT_GOTO,
  CSTMT_LABEL,
  CSTMT_ASSIGN,
  CSTMT_EXPR,
  CSTMT_COMMENT,
};

struct CStmt;

struct CSwitchCase {
  int64_t* values = nullptr;
  uint32_t value_count = 0u;
  uint8_t is_default = 0u;
  uint8_t reserved[3] = {0u, 0u, 0u};
  CStmt* body = nullptr;
  uint64_t source_addr = 0ULL;
  uint32_t source_block = kNoVal;
};

struct CStmt {
  CStmtKind kind = CSTMT_BLOCK;
  uint8_t assign_op = CASSIGN_EQ;
  uint8_t reserved = 0u;
  uint8_t resume_write = 0u;
  // REG-GUARDED-RETURN-SWITCH: folded instructions from a predecessor
  // retain its block ID. Zero keeps the statement's own block (also ID 0).
  uint32_t folded_block_plus_one = 0u;
  uint64_t source_addr = 0ULL;
  uint32_t source_block = kNoVal;

  // Payload fields
  // REG-DISPLAY-FOLD: folded_addrs are the addresses of definitions folded into
  // this statement (never a CSTMT_BLOCK), kept so that the line map still leads
  // to those instructions. The union and the count keep the node size.
  union {
    CStmt** stmts = nullptr;     // CSTMT_BLOCK children
    const uint64_t* folded_addrs;
  };
  uint32_t stmt_count = 0u;
  uint32_t folded_count = 0u;

  CExpr* cond = nullptr;         // CSTMT_IF, CSTMT_WHILE, CSTMT_DO_WHILE, CSTMT_FOR, CSTMT_SWITCH (selector)
  CExpr* expr = nullptr;         // CSTMT_RETURN, CSTMT_EXPR, CSTMT_ASSIGN (lhs), CSTMT_FOR (step)
  CExpr* rhs = nullptr;          // CSTMT_ASSIGN (rhs)

  CStmt* body = nullptr;         // CSTMT_IF (then), CSTMT_WHILE, CSTMT_DO_WHILE, CSTMT_FOR, CSTMT_LABEL (optional)
  CStmt* else_body = nullptr;    // CSTMT_IF (else), CSTMT_FOR (init stmt)

  CSwitchCase* cases = nullptr;  // CSTMT_SWITCH
  uint32_t case_count = 0u;

  hex::StringView text{};        // CSTMT_GOTO (label), CSTMT_LABEL (label), CSTMT_COMMENT (text)
  hex::StringView comment{};     // optional trailing inline comment
};

// #10016, test_resumable_frame. Call identities, not source names,
// select the points at which the private C activation must end.
struct CResumeSite {
  const CExpr* call = nullptr;
  uint32_t result_offset = 0u;
  bool has_result_offset = false;
  bool indirect = false;
  bool capture_error = false;
  bool publish_error = false;
  bool keep_receiver = false;
  bool is_tail = false;       // Verified direct tail branch after restoring the frame.
  uint8_t gp_arg_count = 0u;  // Explicit GP arguments on the call node (0..8).
  uint8_t fp_arg_count = 0u;  // Explicit FP/vec arguments on the call node (0..8).
  const CExpr* x8_expr = nullptr;  // Optional non-SP X8 expression to mirror before call.
  uint8_t arg_u32_mask = 0u;
  bool x8_u32 = false;  // A write to W8 clears the upper half of X8.
  uint16_t receiver_offset = 0u;
  uint8_t receiver_slot = 0u;
  const CExpr* x20_expr = nullptr;  // Optional non-SP X20 receiver expression to mirror before call.
  uint8_t clear_error_slot = 0u;
  uint8_t error_arg_slot = 0u;
  bool indirect_target_is_x8 = false;  // OP_ICALL where X8 also holds the call target (BLR X8).
  uint8_t vec_mask = 0u;               // Modified Q0..Q7 lanes mirrored in resume_x8_general.
  const CExpr* vec_exprs[8]{};         // Expressions for bits set in vec_mask.
  uint8_t extra_gp_mask = 0u;          // Reloaded entry X0..X7 lanes past gp_arg_count.
  const CExpr* temp_x21 = nullptr;  // Ordinary data in X21 before restoring the error.
  const CExpr** saved_d = nullptr;  // Four D snapshots captured with the GP result.
  const CExpr* extra_gp_exprs[8]{};    // Expressions for bits set in extra_gp_mask.
};

// Operations that C cannot express. Display prints each one in place as a
// named helper; the function header explains every kind that was used.
enum UnmodeledNote : uint8_t {
  kNoteExclusive = 1u << 0u,
  kNoteBarrier = 1u << 1u,
  kNotePac = 1u << 2u,
  kNoteFpEnv = 1u << 3u,
  kNoteSvc = 1u << 4u,
  kNoteUndecoded = 1u << 5u,
  kNoteSysReg = 1u << 6u,
};

struct CFuncAst {
  hex::StringView name{};
  CType ret_type{};
  CDecl* params = nullptr;
  uint32_t param_count = 0u;
  CDecl* locals = nullptr;
  uint32_t local_count = 0u;
  CStmt* body = nullptr;
  uint64_t entry_addr = 0ULL;
  uint32_t entry_block = 0u;
  uint8_t degraded_to_goto = 0u;
  uint8_t degrade_reason = 0u;
  bool arm64_fp_to_int_helper = false;
  bool arm64_fp_minmax_helper = false;
  bool arm64_svc_helper = false;
  bool arm64_vec64_typedef = false;
  bool arm64_vec128_typedef = false;
  bool arm64_tpidr_el0_helper = false;
  hex::StringView arm64_x8_gp_name{};
  uint8_t arm64_x8_gp_inputs = 0u;
  bool arm64_capture_x8 = false;
  uint32_t arm64_frame_bytes = 0u;  // Entry SP minus this size for frame-shim BL(s).
  struct CFrameCarry {
    hex::StringView var_name{};
    CType type{};
    uint8_t phys_reg = 0u;       // Callee-saved GP register 19..28 carrying this value across BLs.
    uint8_t slot_idx = 0u;       // Index into hex_carry[0..arm64_frame_carry_slots-1].
    uint16_t restore_off = 0u;   // stack_frame offset where original phys_reg was saved in prologue.
    uint32_t def_step = 0u;      // Step where value is defined (0 for param, call_step+1 for call ret).
    uint32_t last_use_step = 0u; // Last step needing this carry (inclusive; >= arm64_frame_steps for ret).
    bool is_param = false;
    bool is_call_ret = false;
  };
  uint32_t arm64_frame_steps = 0u;  // >1 when entry shim runs multiple sequential BLs at entry SP.
  bool arm64_frame_tail_step = false;  // Final frame step prepares a br x16 tailcall.
  uint8_t arm64_frame_carry_count = 0u;
  uint8_t arm64_frame_carry_slots = 0u;
  uint8_t arm64_frame_carry_slot_regs[10]{};
  uint16_t arm64_frame_carry_slot_offs[10]{};
  CFrameCarry arm64_frame_carries[32]{};
  uint32_t arm64_frame_skip_begin = 0u;  // >0: optional single forward skip of steps [begin, end).
  uint32_t arm64_frame_skip_end = 0u;
  uint8_t arm64_frame_skip_cond_reg = 0u;  // 0 = x0, 19..28 = carried callee-saved GP register.
  bool arm64_frame_skip_nz = false;  // false = cbz, true = cbnz.
  uint8_t arm64_frame_ret_carry_reg = 0u;  // 0 = return last BL x0, 19..28 = mov x0, x<reg> before restore.
  hex::StringView arm64_frame_tail{};  // Direct branch with the target's register results.
  uint32_t arm64_frame_reload = UINT32_MAX;  // Optional X0 reload, relative to SP at BL.
  bool arm64_frame_mask_bool = false;  // Optional post-BL `and w0, w0, #1` before ret.
  bool arm64_frame_epilogue = false;  // Optional post-BL C epilogue over live stack_frame/X0.
  CExpr** arm64_frame_vecs = nullptr;  // Terminal frame prepared Q0..Q3 inputs.
  uint8_t arm64_frame_vec_count = 0u;
  struct CBridgeOverrideNode* arm64_bridge_overrides = nullptr;  // Per-call pre-call bank overrides.
  uint32_t arm64_guard_frame_bytes = 0u;  // Frame exposed by a later call after guard copy-back.
  bool arm64_caller_stack_in_sp = false;  // Entry SP forwarded as trailing const unsigned char *in_sp.
  uint32_t arm64_stack_padding = 0u;  // Reserved above the copied prefix, below the frame record.
  uint8_t arm64_hfa_prefix = 0u;  // Locally defined lanes. Preserve the remaining Q registers through Q3.
  uint8_t arm64_hfa_saved_fp = 0u;  // D8..D15 read by the private HFA body.
  uint8_t arm64_stack_saved_fp = 0u;  // Low halves of V8..V15, after saved GP inputs.
  uint32_t arm64_stack_saved_gp = 0u;  // Private entry registers after the two HVA groups.
  bool arm64_q_helpers = false;
  bool arm64_math_header = false;
  uint16_t arm64_ret_typedef_mask = 0u;
  uint32_t arm64_neon_helper_mask = 0u;
  bool unknown_gp_arg = false;
  uint8_t unknown_fp_arg_bits = 0u;
  bool mixed_fp_arg_holes = false;
  bool arm64_post_call_s_helper = false;
  bool arm64_post_call_d_helper = false;
  bool arm64_post_call_q_helper = false;  // Display-only 128-bit vector lane after a call.
  bool arm64_post_call_gp_helper = false; // Display-only unknown register after a call.
  bool arm64_jumpout_helper = false; // Display only, table destinations unavailable.
  bool arm64_entry_register_helper = false; // Display only; snapshot of implicit entry state.
  uint8_t arm64_unmodeled_notes = 0u; // Display only; UnmodeledNote bits for the header.
  bool arm64_entry_fp_register_helper = false;  // Display only; the same for D8..D15.
  bool arm64_save_registers_helper = false;     // Display only; prologue saves stated as one call.
  bool diagnostic_unsupported_calls = false;  // backend validation must reject these diagnostics
  bool display_abi_gaps = false;
  CResumeSite* resume_sites = nullptr;
  uint32_t resume_count = 0u;
  uint32_t resume_write_count = 0u;
  uint32_t resume_bytes = 0u;
  bool resume_general = false;
  bool resume_physical_error = false;  // Unsaved X21 in the AAPCS64 helper bank.
  uint16_t resume_fp_depth = 0u;  // Nonzero for FP/LR below the GP save area.
  bool resume_split_base_save = false;
  bool resume_bank_receiver = false;
  uint8_t resume_test_count = 0u;
  bool resume_odd_error_frame = false;
  bool resume_mixed_receiver = false;
  bool resume_dual_error = false;
  bool resume_allocated_error = false;
  uint32_t resume_saved_gp = 0u;
  uint16_t resume_saved_off[10] = {};
  uint8_t resume_error_slot = 0u;
  uint8_t resume_receiver_slot = 0u;
  bool resume_x8_general = false;
  bool resume_recursive_gp = false;  // Recursive GP return restores the remaining argument bank.
  bool resume_preserve_x21 = false;  // Reserve the second GP spill across both BLs.
  uint8_t resume_error_carrier_slot = 0u;
  uint16_t resume_record_q_offset = 0u;  // Guarded receiver copy-back of X8 and Q0.
  bool resume_outgoing_error = false;  // Publish the allocator result in X19/X21.
  uint32_t resume_result_x1_offset = 0u;  // Nonzero: second word of final SP-relative GP pair.
  bool resume_no_caller_stack = false;
  uint8_t resume_pair_count = 0u;
  uint8_t resume_pairs[5][2] = {};
  uint16_t resume_pair_offs[5] = {};
  uint8_t resume_fp_pair_count = 0u;
  uint8_t resume_fp_pairs[4][2] = {};
  uint16_t resume_fp_pair_offs[4] = {};
};

static constexpr uint16_t kRetTypedefF32x2 = 1u << 0u;
static constexpr uint16_t kRetTypedefF32x3 = 1u << 1u;
static constexpr uint16_t kRetTypedefF32x4 = 1u << 2u;
static constexpr uint16_t kRetTypedefF64x2 = 1u << 3u;
static constexpr uint16_t kRetTypedefF64x3 = 1u << 4u;
static constexpr uint16_t kRetTypedefF64x4 = 1u << 5u;
static constexpr uint16_t kRetTypedefGp2   = 1u << 6u;
static constexpr uint16_t kRetTypedefGp3   = 1u << 7u;
static constexpr uint16_t kRetTypedefGp4   = 1u << 8u;
static constexpr uint16_t kRetTypedefV128x2 = 1u << 9u;
static constexpr uint16_t kRetTypedefV128x3 = 1u << 10u;
static constexpr uint16_t kRetTypedefV128x4 = 1u << 11u;

static constexpr uint32_t kNeonHelperArith  = 1u << 0u;
static constexpr uint32_t kNeonHelperUnary  = 1u << 1u;
static constexpr uint32_t kNeonHelperPerm   = 1u << 3u;
static constexpr uint32_t kNeonHelperExt    = 1u << 4u;
static constexpr uint32_t kNeonHelperReduce = 1u << 6u;
static constexpr uint32_t kNeonLoadS        = 1u << 8u;
static constexpr uint32_t kNeonLoadD        = 1u << 9u;
static constexpr uint32_t kNeonStoreS       = 1u << 10u;
static constexpr uint32_t kNeonStoreD       = 1u << 11u;
static constexpr uint32_t kNeonHelperFabd   = 1u << 12u;
static constexpr uint32_t kNeonFrintS       = 1u << 13u;
static constexpr uint32_t kNeonFrintD       = 1u << 14u;

// Each independently emitted definition has a matching C guard. The same
// descriptor drives call construction, name collision checks and printing.
struct NeonHelper {
  uint32_t bit;
  hex::StringView symbol;
  hex::StringView guard;
};
inline constexpr NeonHelper kNeonDup{1u << 2u, "__hex_a64_neon_dup", "HEX_A64_NEON_DUP"};
inline constexpr NeonHelper kNeonLaneGet{1u << 15u, "__hex_a64_neon_lane_get", "HEX_A64_NEON_LANE_GET"};
inline constexpr NeonHelper kNeonLaneSet{1u << 16u, "__hex_a64_neon_lane_set", "HEX_A64_NEON_LANE_SET"};
inline constexpr NeonHelper kNeonFpBinop{1u << 17u, "__hex_neon_fp_binop", "HEX_A64_NEON_FP_BINOP"};
inline constexpr NeonHelper kNeonFpElem{1u << 18u, "__hex_neon_fp_elem", "HEX_A64_NEON_FP_ELEM"};
inline constexpr NeonHelper kNeonFpUnop{1u << 19u, "__hex_neon_fp_unop", "HEX_A64_NEON_FP_UNOP"};
inline constexpr NeonHelper kNeonWiden{1u << 5u, "__hex_a64_neon_widen", "HEX_A64_NEON_WIDEN_LANES"};
inline constexpr NeonHelper kNeonXtn{1u << 20u, "__hex_a64_neon_xtn", "HEX_A64_NEON_XTN"};
inline constexpr NeonHelper kNeonTbl{1u << 7u, "__hex_a64_neon_tbl1", "HEX_A64_NEON_TBL1"};
inline constexpr NeonHelper kNeonTblStep{1u << 21u, "__hex_a64_neon_tbl_step", "HEX_A64_NEON_TBL_STEP"};
inline constexpr NeonHelper kNeonLd1r{1u << 22u, "__hex_neon_ld1r", "HEX_A64_NEON_LD1R"};
inline constexpr NeonHelper kNeonLdLane{1u << 23u, "__hex_neon_ld_lane", "HEX_A64_NEON_LD_LANE"};
inline constexpr NeonHelper kNeonStLane{1u << 24u, "__hex_neon_st_lane", "HEX_A64_NEON_ST_LANE"};
inline constexpr NeonHelper kNeonLdStruct{1u << 25u, "__hex_neon_ld_struct_reg", "HEX_A64_NEON_LD_STRUCT"};
inline constexpr NeonHelper kNeonStStruct{1u << 26u, "__hex_neon_st_struct_reg", "HEX_A64_NEON_ST_STRUCT"};
inline constexpr NeonHelper kNeonTailBits{1u << 27u, "__hex_sext_u64", "HEX_A64_NEON_TAIL_BITS"};
inline constexpr NeonHelper kNeonTailBinop{1u << 28u, "__hex_neon_tail_binop", "HEX_A64_NEON_TAIL_BINOP"};
inline constexpr NeonHelper kNeonTailUnop{1u << 29u, "__hex_neon_tail_unop", "HEX_A64_NEON_TAIL_UNOP"};
inline constexpr NeonHelper kNeonTailShift{1u << 30u, "__hex_neon_tail_shift", "HEX_A64_NEON_TAIL_SHIFT"};

// -----------------------------------------------------------------------------
// Arena-Backed AST Builder (zero heap, freestanding C++20)
// -----------------------------------------------------------------------------

class CAstBuilder {
 public:
  explicit CAstBuilder(hex::Arena* arena = nullptr) : arena_(arena), oom_(false) {}

  void init(hex::Arena* arena) {
    arena_ = arena;
    oom_ = false;
  }

  hex::Arena* arena() const { return arena_; }
  bool oom() const { return oom_; }
  void clear_oom() { oom_ = false; }

  template <typename T>
  T* alloc_zero(size_t count = 1u) {
    if (!arena_ || count == 0u) {
      if (!arena_) oom_ = true;
      return nullptr;
    }
    T* p = hex::arena_alloc_zeroed<T>(*arena_, count);
    if (!p) oom_ = true;
    return p;
  }

  hex::StringView clone_str(hex::StringView sv) {
    if (sv.empty()) return hex::StringView("", 0u);
    if (!arena_) {
      oom_ = true;
      return hex::StringView();
    }
    hex::StringView res = hex::clone_string(*arena_, sv);
    if (!res.data()) oom_ = true;
    return res;
  }

  // ---- Declarations ----
  CDecl make_decl(hex::StringView name,
                  CType type,
                  CExpr* init = nullptr,
                  hex::StringView comment = {},
                  uint64_t source_addr = 0ULL,
                  uint32_t source_block = kNoVal,
                  bool is_param = false) {
    CDecl d{};
    d.name = clone_str(name);
    d.type = type;
    d.init = init;
    d.comment = clone_str(comment);
    d.source_addr = source_addr;
    d.source_block = source_block;
    d.is_param = is_param ? 1u : 0u;
    return d;
  }

  // ---- Expressions ----
  CExpr* make_resume_error(uint64_t pc, uint32_t block) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_RESUME_ERROR;
    e->type = CType::u(64u);
    e->source_addr = pc;
    e->source_block = block;
    return e;
  }

  CExpr* make_const_int(uint64_t val,
                        CType type = CType::i(32u),
                        bool is_signed = true,
                        bool prefer_hex = false,
                        uint64_t source_addr = 0ULL,
                        uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_CONST_INT;
    e->flags = (is_signed ? kCExprFlagSigned : 0u) | (prefer_hex ? kCExprFlagPreferHex : 0u);
    e->type = type;
    e->int_val = val;
    e->source_addr = source_addr;
    e->source_block = source_block;
    return e;
  }

  CExpr* make_const_float_bits(uint64_t ieee_bits,
                               bool is_f32 = false,
                               uint64_t source_addr = 0ULL,
                               uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_CONST_FLOAT;
    e->flags = is_f32 ? kCExprFlagFloat32 : 0u;
    e->type = CType::f(is_f32 ? 32u : 64u);
    e->int_val = ieee_bits;
    e->source_addr = source_addr;
    e->source_block = source_block;
    return e;
  }

  CExpr* make_const_str(hex::StringView literal,
                        uint64_t source_addr = 0ULL,
                        uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_CONST_STR;
    CType t = CType::ptr_to(CType::i(8u));
    t.is_const = 1u;
    e->type = t;
    e->text = clone_str(literal);
    e->source_addr = source_addr;
    e->source_block = source_block;
    return e;
  }

  CExpr* make_var(hex::StringView name,
                  CType type = CType::unknown(),
                  uint64_t source_addr = 0ULL,
                  uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_VAR;
    e->type = type;
    e->text = clone_str(name);
    e->source_addr = source_addr;
    e->source_block = source_block;
    return e;
  }

  CExpr* make_unary(CUnaryOp op,
                    CExpr* operand,
                    CType type = CType::unknown(),
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_UNARY;
    e->op = static_cast<uint8_t>(op);
    e->lhs = operand;
    if (type.is_known()) {
      e->type = type;
    } else if (op == CUN_LOG_NOT) {
      e->type = CType::bool_t();
    } else if (operand) {
      e->type = operand->type;
    }
    e->source_addr = source_addr != 0ULL ? source_addr : (operand ? operand->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (operand ? operand->source_block : kNoVal);
    return e;
  }

  CExpr* make_binary(CBinaryOp op,
                     CExpr* lhs,
                     CExpr* rhs,
                     CType type = CType::unknown(),
                     uint64_t source_addr = 0ULL,
                     uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_BINARY;
    e->op = static_cast<uint8_t>(op);
    e->lhs = lhs;
    e->rhs = rhs;
    if (type.is_known()) {
      e->type = type;
    } else if (op == CBIN_LOG_AND || op == CBIN_LOG_OR) {
      e->type = CType::bool_t();
    } else if (lhs) {
      e->type = lhs->type;
    }
    e->source_addr = source_addr != 0ULL ? source_addr : (lhs ? lhs->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (lhs ? lhs->source_block : kNoVal);
    return e;
  }

  CExpr* make_compare(CCmpOp op,
                      CExpr* lhs,
                      CExpr* rhs,
                      uint64_t source_addr = 0ULL,
                      uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_COMPARE;
    e->op = static_cast<uint8_t>(op);
    e->lhs = lhs;
    e->rhs = rhs;
    e->type = CType::bool_t();
    e->source_addr = source_addr != 0ULL ? source_addr : (lhs ? lhs->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (lhs ? lhs->source_block : kNoVal);
    return e;
  }

  CExpr* make_cast(CType target_type,
                   CExpr* inner,
                   uint64_t source_addr = 0ULL,
                   uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_CAST;
    e->type = target_type;
    e->lhs = inner;
    e->source_addr = source_addr != 0ULL ? source_addr : (inner ? inner->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (inner ? inner->source_block : kNoVal);
    return e;
  }

  CExpr* make_bit_cast(CType target_type,
                       CExpr* inner,
                       uint64_t source_addr,
                       uint32_t source_block) {
    if (!inner) return nullptr;
    CExpr* e = make_cast(target_type, inner, source_addr, source_block);
    if (e) e->kind = CEXPR_BIT_CAST;
    return e;
  }

  CExpr* make_call(hex::StringView callee_name,
                   CExpr* const* args,
                   uint32_t arg_count,
                   CType ret_type = CType::unknown(),
                   uint64_t source_addr = 0ULL,
                   uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_CALL;
    e->text = clone_str(callee_name);
    e->type = ret_type;
    if (arg_count > 0u && args) {
      e->args = alloc_zero<CExpr*>(arg_count);
      if (!e->args) return nullptr;
      for (uint32_t i = 0u; i < arg_count; ++i) e->args[i] = args[i];
      e->arg_count = arg_count;
    }
    e->source_addr = source_addr;
    e->source_block = source_block;
    return e;
  }

  CExpr* make_indirect_call(CExpr* callee_expr,
                            CExpr* const* args,
                            uint32_t arg_count,
                            CType ret_type = CType::unknown(),
                            uint64_t source_addr = 0ULL,
                            uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_CALL;
    e->lhs = callee_expr;
    e->type = ret_type;
    if (arg_count > 0u && args) {
      e->args = alloc_zero<CExpr*>(arg_count);
      if (!e->args) return nullptr;
      for (uint32_t i = 0u; i < arg_count; ++i) e->args[i] = args[i];
      e->arg_count = arg_count;
    }
    e->source_addr = source_addr;
    e->source_block = source_block;
    return e;
  }

  CExpr* make_index(CExpr* base,
                    CExpr* index,
                    CType elem_type = CType::unknown(),
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_INDEX;
    e->lhs = base;
    e->rhs = index;
    e->type = elem_type;
    e->source_addr = source_addr != 0ULL ? source_addr : (base ? base->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (base ? base->source_block : kNoVal);
    return e;
  }

  CExpr* make_field(CExpr* base,
                    hex::StringView field_name,
                    bool is_arrow = true,
                    CType field_type = CType::unknown(),
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_FIELD;
    e->flags = is_arrow ? kCExprFlagArrow : 0u;
    e->lhs = base;
    e->text = clone_str(field_name);
    e->type = field_type;
    e->source_addr = source_addr != 0ULL ? source_addr : (base ? base->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (base ? base->source_block : kNoVal);
    return e;
  }

  CExpr* make_deref(CExpr* ptr,
                    CType pointee_type = CType::unknown(),
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_DEREF;
    e->lhs = ptr;
    if (pointee_type.is_known()) {
      e->type = pointee_type;
    } else if (ptr && ptr->type.ptr_depth > 0u) {
      e->type = ptr->type;
      --e->type.ptr_depth;
    }
    e->source_addr = source_addr != 0ULL ? source_addr : (ptr ? ptr->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (ptr ? ptr->source_block : kNoVal);
    return e;
  }

  CExpr* make_addr_of(CExpr* target,
                      uint64_t source_addr = 0ULL,
                      uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_ADDR_OF;
    e->lhs = target;
    if (target && target->type.is_known()) {
      e->type = CType::ptr_to(target->type);
    }
    e->source_addr = source_addr != 0ULL ? source_addr : (target ? target->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (target ? target->source_block : kNoVal);
    return e;
  }

  CExpr* make_ternary(CExpr* cond,
                      CExpr* then_expr,
                      CExpr* else_expr,
                      CType type = CType::unknown(),
                      uint64_t source_addr = 0ULL,
                      uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_TERNARY;
    e->lhs = cond;
    e->rhs = then_expr;
    e->third = else_expr;
    e->type = type.is_known() ? type : (then_expr ? then_expr->type : CType::unknown());
    e->source_addr = source_addr != 0ULL ? source_addr : (cond ? cond->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (cond ? cond->source_block : kNoVal);
    return e;
  }

  CExpr* make_assign_expr(CAssignOp op,
                          CExpr* lhs,
                          CExpr* rhs,
                          uint64_t source_addr = 0ULL,
                          uint32_t source_block = kNoVal) {
    CExpr* e = alloc_zero<CExpr>();
    if (!e) return nullptr;
    e->kind = CEXPR_ASSIGN;
    e->op = static_cast<uint8_t>(op);
    e->lhs = lhs;
    e->rhs = rhs;
    e->type = lhs ? lhs->type : CType::unknown();
    e->source_addr = source_addr != 0ULL ? source_addr : (lhs ? lhs->source_addr : 0ULL);
    e->source_block = source_block != kNoVal ? source_block : (lhs ? lhs->source_block : kNoVal);
    return e;
  }

  const CFuncSig* make_func_sig(CType ret_type, const CType* param_types, uint32_t param_count,
                                bool is_variadic = false, bool indirect_result_x8 = false,
                                bool x8_vector_inout = false, uint8_t bridge_gp_results = 0u) {
    CFuncSig* sig = alloc_zero<CFuncSig>();
    if (!sig) return nullptr;
    sig->ret_type = ret_type.is_known() ? ret_type : CType::u(64u);
    sig->is_variadic = is_variadic;
    sig->indirect_result_x8 = indirect_result_x8;
    sig->x8_vector_inout = x8_vector_inout;
    sig->bridge_gp_results = bridge_gp_results;
    if (param_count > 0u && param_types) {
      CType* pts = alloc_zero<CType>(param_count);
      if (!pts) return nullptr;
      for (uint32_t i = 0u; i < param_count; ++i) {
        pts[i] = param_types[i];
      }
      sig->param_types = pts;
      sig->param_count = param_count;
    }
    return sig;
  }

  CType make_func_ptr_type(CType ret_type, const CType* param_types, uint32_t param_count,
                           bool is_variadic = false) {
    const CFuncSig* sig = make_func_sig(ret_type, param_types, param_count, is_variadic);
    if (!sig) return CType::ptr_to(CType::void_t());
    CType t{};
    t.kind = CTYPE_FUNC_PTR;
    t.width_bits = 64u;
    t.func_sig = sig;
    return t;
  }

  // ---- Statements ----
  CStmt* make_block(CStmt* const* stmts,
                    uint32_t count,
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_BLOCK;
    if (count > 0u && stmts) {
      s->stmts = alloc_zero<CStmt*>(count);
      if (!s->stmts) return nullptr;
      for (uint32_t i = 0u; i < count; ++i) s->stmts[i] = stmts[i];
      s->stmt_count = count;
    }
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_if(CExpr* cond,
                 CStmt* then_body,
                 CStmt* else_body = nullptr,
                 uint64_t source_addr = 0ULL,
                 uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_IF;
    s->cond = cond;
    s->body = then_body;
    s->else_body = else_body;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_while(CExpr* cond,
                    CStmt* body,
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_WHILE;
    s->cond = cond;
    s->body = body;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_do_while(CStmt* body,
                       CExpr* cond,
                       uint64_t source_addr = 0ULL,
                       uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_DO_WHILE;
    s->body = body;
    s->cond = cond;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_for(CStmt* init_stmt,
                  CExpr* cond,
                  CExpr* step,
                  CStmt* body,
                  uint64_t source_addr = 0ULL,
                  uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_FOR;
    s->else_body = init_stmt;
    s->cond = cond;
    s->expr = step;
    s->body = body;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_switch(CExpr* selector,
                     const CSwitchCase* cases,
                     uint32_t case_count,
                     uint64_t source_addr = 0ULL,
                     uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_SWITCH;
    s->cond = selector;
    if (case_count > 0u && cases) {
      s->cases = alloc_zero<CSwitchCase>(case_count);
      if (!s->cases) return nullptr;
      for (uint32_t i = 0u; i < case_count; ++i) s->cases[i] = cases[i];
      s->case_count = case_count;
    }
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_break(uint64_t source_addr = 0ULL, uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_BREAK;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_continue(uint64_t source_addr = 0ULL, uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_CONTINUE;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_return(CExpr* expr = nullptr,
                     uint64_t source_addr = 0ULL,
                     uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_RETURN;
    s->expr = expr;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_goto(hex::StringView label,
                   uint64_t source_addr = 0ULL,
                   uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_GOTO;
    s->text = clone_str(label);
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_label(hex::StringView label,
                    uint64_t source_addr = 0ULL,
                    uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_LABEL;
    s->text = clone_str(label);
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_assign(CExpr* lhs,
                     CExpr* rhs,
                     CAssignOp op = CASSIGN_EQ,
                     uint64_t source_addr = 0ULL,
                     uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_ASSIGN;
    s->assign_op = static_cast<uint8_t>(op);
    s->expr = lhs;
    s->rhs = rhs;
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  CStmt* make_expr_stmt(CExpr* expr,
                        uint64_t source_addr = 0ULL,
                        uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_EXPR;
    s->expr = expr;
    s->source_addr = source_addr != 0ULL ? source_addr : (expr ? expr->source_addr : 0ULL);
    s->source_block = source_block != kNoVal ? source_block : (expr ? expr->source_block : kNoVal);
    return s;
  }

  CStmt* make_comment(hex::StringView text,
                      uint64_t source_addr = 0ULL,
                      uint32_t source_block = kNoVal) {
    CStmt* s = alloc_zero<CStmt>();
    if (!s) return nullptr;
    s->kind = CSTMT_COMMENT;
    s->text = clone_str(text);
    s->source_addr = source_addr;
    s->source_block = source_block;
    return s;
  }

  // Helper: logically negate a condition expression cleanly.
  CExpr* negate_cond(CExpr* cond,
                     uint64_t source_addr = 0ULL,
                     uint32_t source_block = kNoVal) {
    if (!cond) return nullptr;
    if (cond->kind == CEXPR_COMPARE) {
      CCmpOp inv = CCMP_EQ;
      switch (static_cast<CCmpOp>(cond->op)) {
        case CCMP_EQ: inv = CCMP_NE; break;
        case CCMP_NE: inv = CCMP_EQ; break;
        case CCMP_LT: inv = CCMP_GE; break;
        case CCMP_LE: inv = CCMP_GT; break;
        case CCMP_GT: inv = CCMP_LE; break;
        case CCMP_GE: inv = CCMP_LT; break;
      }
      return make_compare(inv, cond->lhs, cond->rhs,
                          source_addr != 0ULL ? source_addr : cond->source_addr,
                          source_block != kNoVal ? source_block : cond->source_block);
    }
    if (cond->kind == CEXPR_UNARY && static_cast<CUnaryOp>(cond->op) == CUN_LOG_NOT && cond->lhs) {
      return cond->lhs;
    }
    return make_unary(CUN_LOG_NOT, cond, CType::bool_t(),
                      source_addr != 0ULL ? source_addr : cond->source_addr,
                      source_block != kNoVal ? source_block : cond->source_block);
  }

 private:
  hex::Arena* arena_;
  bool oom_;
};

}  // namespace hex::decompiler::ir
