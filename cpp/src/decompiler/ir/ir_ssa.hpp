#pragma once

#include <stddef.h>
#include <stdint.h>

#include "cfg/cfg_engine.hpp"
#include "cfg/loop_engine.hpp"
#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_core.hpp"
#include "hex_abi.hpp"

namespace hex::decompiler::ir {

// Maximum supported function word count (matches HEX_ENGINE_MAX_DECOMP_WORDS).
static constexpr uint32_t kMaxSsaWords = 32768u;

// Subop encodings for OP_NEON_INTRINSIC
enum IrNeonSubop : uint8_t {
  IR_NEON_ADD = 0,
  IR_NEON_SUB = 1,
  IR_NEON_AND = 2,
  IR_NEON_ORR = 3,
  IR_NEON_EOR = 4,
  IR_NEON_FADD = 5,
  IR_NEON_FMUL = 6,
  IR_NEON_BIC = 7,
  IR_NEON_ORN = 8,
  IR_NEON_BSL = 9,
  IR_NEON_BIT = 10,
  IR_NEON_BIF = 11,
  IR_NEON_USHL = 12,
  IR_NEON_CMEQ = 13,
  IR_NEON_CMHI = 14,
  IR_NEON_CMHS = 15,
  IR_NEON_DUP_GEN = 16,
  IR_NEON_DUP_ELEM = 17,
  IR_NEON_CMGT = 18,
  IR_NEON_CMGE = 19,
  IR_NEON_UZP1 = 20,
  IR_NEON_UZP2 = 21,
  IR_NEON_ZIP1 = 22,
  IR_NEON_ZIP2 = 23,
  IR_NEON_TRN1 = 24,
  IR_NEON_TRN2 = 25,
  IR_NEON_EXT = 26,
  IR_NEON_MOVI = 32,
  // Scalar SMOV with proven GP-backed storage: imm=[raw width:element width:bit offset].
  IR_NEON_SMOV_PROVEN_GP = 33,
  IR_NEON_MVNI = 34,
  IR_NEON_ORR_IMM = 35,
  IR_NEON_BIC_IMM = 36,
  IR_NEON_MVN = 40,
  IR_NEON_NEG = 41,
  IR_NEON_ABS = 42,
  IR_NEON_CNT = 43,
  IR_NEON_REV64 = 44,
  IR_NEON_REV32 = 45,
  IR_NEON_REV16 = 46,
  IR_NEON_CMEQ_ZERO = 47,
  IR_NEON_CMLT_ZERO = 48,
  IR_NEON_CMGT_ZERO = 49,
  IR_NEON_CMGE_ZERO = 50,
  IR_NEON_SHL_IMM = 51,
  IR_NEON_USHR_IMM = 52,
  IR_NEON_SSHR_IMM = 53,
  IR_NEON_XTN = 54,
  IR_NEON_UXTL = 55,
  IR_NEON_SXTL = 56,
  IR_NEON_UADDLV = 57,
  IR_NEON_ADDV = 58,
  IR_NEON_LANE_INS_ELEM = 60,
  IR_NEON_LANE_INS_GEN = 61,
  IR_NEON_LANE_UMOV = 62,
  IR_NEON_SMOV = 63,
  IR_NEON_DUP_SCALAR = 64,
  IR_NEON_TBL = 65,
  IR_NEON_TBL_STEP = 66,
  IR_NEON_FABD = 69,
  IR_NEON_FSUB = 70,
  IR_NEON_FDIV = 71,
  IR_NEON_FMAX = 72,
  IR_NEON_FMIN = 73,
  IR_NEON_FMAXNM = 74,
  IR_NEON_FMINNM = 75,
  IR_NEON_FCMEQ = 76,
  IR_NEON_FCMGT = 77,
  IR_NEON_FCMGE = 78,
  IR_NEON_FACGT = 79,
  IR_NEON_FACGE = 80,
  IR_NEON_FMLA = 81,
  IR_NEON_FMLS = 82,
  IR_NEON_FP_UNOP = 83,
  IR_NEON_FP_ELEM = 84,
  IR_NEON_LD1R = 85,
  IR_NEON_LD_LANE = 86,
  IR_NEON_ST_LANE = 87,
  IR_NEON_LD_STRUCT_LANE = 88,
  IR_NEON_ST_STRUCT_REG = 89,
  IR_NEON_TAIL_BINOP = 100,
  IR_NEON_TAIL_TEROP = 101,
  IR_NEON_TAIL_UNOP = 102,
  IR_NEON_TAIL_SHIFT = 103,
  IR_NEON_TAIL_SHIFT_ACC = 104,
  IR_NEON_UMOV_PROVEN_GP = 37,
};

// Subop encodings for OP_SYS_INTRINSIC
enum IrSysSubop : uint8_t {
  IR_SYS_MRS = 0,
  IR_SYS_MSR = 1,
  IR_SYS_BARRIER = 2,  // ordered effect, imm=full A64 encoding; no portable C lowering
  IR_SYS_SVC = 3,
};

// A64 MRS/MSR system register selector, bits [20:5]. FPCR is S3_3_C4_C4_0;
// FPSR is S3_3_C4_C4_1. Match only these registers, not generic system ops.
inline constexpr uint64_t kSysRegTpidrEl0 = 0xde82u;  // S3_3_C13_C0_2
inline constexpr uint64_t kSysRegFpcr = 0xda20u;
inline constexpr uint64_t kSysRegFpsr = 0xda21u;

// Optional external switch-table target hint for indirect branch (DEC_BR -> OP_SWITCH / TERM_SWITCH).
struct SsaSwitchHint {
  uint32_t br_word_idx = 0u;
  const uint32_t* target_idxs = nullptr;
  uint32_t target_count = 0u;
  const int64_t* case_values = nullptr;  // optional; defaults to 0..target_count-1
  int32_t default_idx = -1;              // optional; -1 if bounds check is in pred block
  uint8_t selector_reg = 0xFFu;          // optional GP reg for switch(selector); 0xFF = use BR reg
  uint8_t selector_width = 64u;
};

struct SsaSwitchTarget {
  int64_t value = 0;
  int32_t target_block = -1;
};

struct SsaBuildOptions {
  bool is_swift_abi = false;
  // Call-clobber model for x18. false (default) = generic AAPCS64: x18 is a
  // caller-saved temporary and is clobbered by calls (the safe choice when
  // the platform is unknown). true = Apple Darwin: x18 is reserved for the
  // platform and never modified by user code, so it survives calls.
  bool darwin_abi = false;
  bool run_optimize = true;
  // Optional callback returning true iff `target` is a provably noreturn callee.
  bool (*is_noreturn_target)(void* user, uint64_t target) = nullptr;
  void* is_noreturn_user = nullptr;
  const SsaSwitchHint* switch_hints = nullptr;
  uint32_t switch_hint_count = 0u;
  // Optional read-only image/section memory reader for external jump tables (.rodata).
  bool (*read_mem)(void* user, uint64_t addr, uint32_t size, uint8_t* out) = nullptr;
  void* read_mem_user = nullptr;
  // Optional read-only callee instruction regions (Arm64CodeRegion[]) for
  // resolving outlined epilogues/trampolines and pure register-shuffle tail thunks.
  const void* callee_code_regions = nullptr;
  uint32_t callee_code_count = 0u;
  // W3a/E13: which pre-call registers are real call arguments and must stay live through DCE.
  // Bits 0..30 = x0..x30 (x0..x8 + Swift x20..x22), bits 32..39 = v0..v7.
  // Swift roles: x20 = swift_self, x21 = swift_error, x22 = swift_async.
  // Called once per OP_CALL / OP_ICALL with a snapshot; target = 0 for OP_ICALL.
  // null (default) = old behavior (snapshots are not roots).
  static constexpr uint32_t kCallArgRootVecShift = 32u;
  struct SsaCallArgRootInfo {
    bool proto_known = false;
    bool ret_proto_known = false;
    bool is_variadic = false;
    bool compact_selector = false; // C identifier already encodes the selector.
    bool selector_stub = false; // X1 is supplied by the linker stub.
    bool nullary_stub = false;
    bool msgsend_slots = false;
    uint8_t forwarded_gp_end = 0u; // exclusive end of verified GP inputs from X2
    uint64_t reg_mask = 0ULL;
    uint64_t ret_reg_mask = 0ULL;
    uint8_t ret_fp_bits = 0u;
    bool ret_is_void = false;
    bool proto_inferred = false; // An inferred mask is not authoritative.
    bool leaf_preserves_arg_tail = false;  // V1..V7 and X1..X7 except possible writes below.
    uint8_t leaf_gp_writes = 0u;
    uint8_t callee_gp_end = 0u;  // Dense, witnessed X0..Xn inputs, not a prototype.
    uint8_t callee_sparse_gp_mask = 0u;  // Sparse proven GP mask for bare tail-thunk OP_PARAM liveness.
    uint8_t callee_unread_gp = 0u;   // X0..X7 proven never read by direct callee.
    bool callee_unread_vec = false;  // V0..V7 proven never read by direct callee.
    bool overwrites_void_x0 = false;
    bool replaces_x0 = false;  // Display-only. Never a prototype.
  };
  using SsaCallArgRootFn = uint64_t (*)(void* user, uint32_t call_inst_id, uint64_t target);
  using SsaCallArgRootInfoFn = bool (*)(void* user, uint32_t call_inst_id, uint64_t target,
                                        SsaCallArgRootInfo* out);
  SsaCallArgRootFn call_arg_roots = nullptr;
  SsaCallArgRootInfoFn call_arg_roots_v2 = nullptr;
  void* call_arg_roots_user = nullptr;
  // When true, unprototyped calls (no call_arg_roots bits) keep live/written
  // GP (x0..x7) and FP (v0..v7) arguments alive across DCE and attach them
  // to SsaFunction::call_args[].
  bool preserve_unprototyped_call_args = false;
  // Authoritative return-bank declaration from user metadata, if any.
  // VOID suppresses local X0/V0 return roots. A scalar declaration can
  // constrain local return-bank inference but does not prove an opaque
  // callee's return ABI; downstream mismatch validation remains mandatory.
  enum class ExplicitRetBank : uint8_t {
    NONE = 0,
    VOID = 1,
    GP = 2,
    FP = 3,
  };
  ExplicitRetBank explicit_ret_bank = ExplicitRetBank::NONE;
  // False when the user declared a result that is not a known 128-bit vector.
  bool infer_vec128_return = true;
  bool preserve_display_returns = false;
  bool preserve_discarded_loads = false;  // Display only. No effect on return inference.
  // Display only. A reachable word that the decoder does not know ends its path
  // with a TRAP_UNDECODED marker, and SVC becomes an opaque call. The backend
  // prints both as unresolved helpers and reports the loss. When false (the
  // default, and always in Recompile) such words reject the function.
  bool mark_unmodeled_insns = false;
  // Width restoration must not silently drop an ABI return piece in executable C.
  bool check_executable_return_abi = false;
  // Only an identified ordinary target can share inferred result banks.
  // Missing names and dynamic dispatch entries do not establish identity.
  bool (*can_share_direct_return_bank)(void* user, uint64_t target) = nullptr;
  void* direct_return_bank_user = nullptr;
  // C lowering cannot yet emit copies on the virtual caller edge of block 0.
  bool require_lowerable_entry = false;
};

// Register state reaching a call, captured immediately before each OP_CALL / OP_ICALL
// (W2a). The SSA IR records only x0..x2 as call operands, and non-PHI definitions do
// not carry a register slot, so the caller-side ABI binding needs this snapshot to
// find the value live in each argument register. Values are canonicalized through
// copy propagation by optimize_arm64_ssa(), but they are NOT uses: DCE may mark a
// snapshot value dead when nothing else reads it (the IR C path must keep bound
// arguments live).
static constexpr uint32_t kCallSnapGpRegs = 31u;   // x0..x30
static constexpr uint32_t kCallSnapVecRegs = 8u;   // v0..v7
struct SsaCallRegSnapshot {
  uint32_t call_inst;                 // OP_CALL / OP_ICALL / OP_TAILCALL instruction id
  uint32_t gp[kCallSnapGpRegs];       // value in x0..x30 before the call (kNoVal if none)
  uint32_t vec[kCallSnapVecRegs];     // value in v0..v7 before the call
  uint32_t sp;                        // value in sp before the call
};

struct SsaFunction {
  uint64_t base_addr = 0ULL;
  uint32_t word_count = 0u;
  uint32_t num_slots = 0u;

  // Decoded instructions [word_count]
  DecInsn* dec = nullptr;

  // Basic blocks & CFG
  uint32_t num_blocks = 0u;
  uint32_t* blk_start = nullptr;     // [num_blocks]
  uint32_t* blk_end = nullptr;       // [num_blocks]
  uint64_t* blk_addr = nullptr;      // [num_blocks]
  uint32_t* insn_to_blk = nullptr;   // [word_count]

  uint32_t num_edges = 0u;
  uint32_t* succ_off = nullptr;      // [num_blocks + 1]
  int32_t* succ_dst = nullptr;       // [num_edges]
  uint32_t* pred_off = nullptr;      // [num_blocks + 1]
  int32_t* pred_src = nullptr;       // [num_edges]

  HexCfgResult cfg{};
  HexLoopResult loops{};
  bool irreducible_cfg = false;      // Recorded without failing SSA construction

  // SSA IR instructions & PHI/switch argument pool
  IrInst* insts = nullptr;           // [inst_cap]
  uint32_t num_insts = 0u;
  uint32_t inst_cap = 0u;
  bool inst_overflow = false;        // a definition was refused; the graph is incomplete

  PhiArg* phi_args = nullptr;        // [phi_arg_cap]
  uint32_t num_phi_args = 0u;
  uint32_t phi_arg_cap = 0u;

  // Variable-length CALL / ICALL / TAILCALL argument SSA value pool.
  uint32_t* call_args = nullptr;     // [call_arg_cap]
  uint32_t num_call_args = 0u;
  uint32_t call_arg_cap = 0u;

  BlockTerm* terms = nullptr;        // [num_blocks]
  // Optional per-block switch metadata for TERM_SWITCH blocks [num_blocks].
  const SsaSwitchTarget* const* switch_targets = nullptr;
  const uint32_t* switch_target_counts = nullptr;
  const int32_t* switch_defaults = nullptr;

  // Per-block instruction index arrays (PHIs first, then program order)
  uint32_t* blk_ir_off = nullptr;    // [num_blocks + 1]
  uint32_t* blk_ir_cnt = nullptr;    // [num_blocks]
  uint32_t* blk_ir_ids = nullptr;    // [total_blk_ir]
  uint32_t total_blk_ir = 0u;

  // Dominator tree children CSR
  uint32_t* dom_child_off = nullptr; // [num_blocks + 1]
  uint32_t* dom_child_dst = nullptr; // [num_blocks]

  // Summary metadata
  uint32_t entry_mem_token = kNoVal;
  uint32_t max_param_count = 0u;
  // Zero with ret_is_fp && has_ret_val means the scalar FP width is deferred
  // until independent type evidence is checked by the decompilation pipeline.
  uint8_t ret_width = 0u;
  bool has_ret_val = false;
  bool ret_is_fp = false;
  // True when some reachable RET leaves a value computed in this function in v0.
  // Return inference may still pick an integer return; callers use this to fail closed.
  bool ret_v0_computed = false;
  // Architectural V0 before return-bank selection, indexed by reachable RET
  // block. These are provenance IDs only, never additional liveness roots.
  uint32_t* ret_v0 = nullptr;
  // Return ABI is not uniquely established: GP/FP evidence may conflict,
  // including across PHI/RET joins, opaque calls, Swift tuples and local HFAs.
  // Consumers must distinguish best-effort output from proven return semantics.
  bool ret_abi_ambiguous = false;
  FpReturnCandidates* fp_returns = nullptr;
  uint32_t ret_gp_x1 = kNoVal;       // Proven single-block 2-GP {x0, x1} return high lane (Recompile).
  uint8_t hfa_count = 0u;
  // REG-DECLARED-FP-EFFECTS. Scalar operations to evaluate even when
  // the declared result is in X0. This is independent of ret_width.
  uint8_t ordered_fp_width = 0u;
  uint32_t live_inst_count = 0u;

  // Pre-call register snapshots (one per emitted OP_CALL / OP_ICALL, dominator-walk order).
  SsaCallRegSnapshot* call_snaps = nullptr;
  uint32_t recursive_saved_gp_mask = 0u;  // Live, non-spill entry registers at self-calls.
  uint32_t num_call_snaps = 0u;
  uint32_t call_snap_cap = 0u;

  // W3a: copied from SsaBuildOptions by build_arm64_ssa() for optimize_arm64_ssa().
  SsaBuildOptions::SsaCallArgRootFn call_arg_roots = nullptr;
  SsaBuildOptions::SsaCallArgRootInfoFn call_arg_roots_v2 = nullptr;
  void* call_arg_roots_user = nullptr;
  bool preserve_unprototyped_call_args = false;
  bool is_swift_abi = false;

  bool dominates(int32_t d, int32_t n) const {
    if (d < 0 || n < 0) return false;
    const uint32_t ud = static_cast<uint32_t>(d);
    const uint32_t un = static_cast<uint32_t>(n);
    if (ud >= num_blocks || un >= num_blocks) return false;
    if (!cfg.reachable_mask || !cfg.reachable_mask[ud] || !cfg.reachable_mask[un]) return false;
    const int32_t tin_d = cfg.dom_tin[ud];
    return tin_d >= 0 && tin_d <= cfg.dom_tin[un] && cfg.dom_tout[un] <= cfg.dom_tout[ud];
  }
};

// Build CFG, dominators, loops, irreducibility flag, and full register-space SSA IR
// (x0..x30, sp, flags, v0..v31, mem_token) using dynamic allocations from `arena`.
// Irreducible CFGs are accepted (sets out->irreducible_cfg = true).
bool is_known_noreturn_symbol(const char* sym, uint32_t len = 0u);

// False only when the decoded instruction provably leaves X<reg> (and its W
// alias) unchanged; reg 31 (SP/XZR) always yields false. Backward
// reaching-definition scans over decoded words use this predicate.
bool dec_insn_may_write_gp_reg(const DecInsn& d, uint8_t reg);

// #10016. The unique block returning a saved scalar times a BL result.
// Supply pre-DCE V0 roots during construction, or recheck the installed root.
uint32_t scaled_call_return_block(const SsaFunction& fn, const uint32_t* v0_roots = nullptr);

// #10016. Find the sole return of a saved or adjusted D0 and saved D1..Dn.
uint32_t saved_double_result_block(const SsaFunction& fn, uint32_t* count);

HexStatus build_arm64_ssa(
    hex::Arena& arena,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const SsaBuildOptions* opts,
    SsaFunction* out);

// Optimize SSA IR in-place: copy propagation, trivial PHI elimination, integer constant
// folding & algebraic simplification, deterministic bit-level FP transforms (no host float),
// and side-effect-aware dead-code elimination.
HexStatus optimize_arm64_ssa(
    hex::Arena& arena,
    SsaFunction& fn);

// Appends variable-length call argument SSA value IDs to `fn.call_args`
// (growing from `arena` if needed) and updates `fn.insts[call_inst_id]`.
HexStatus set_ssa_call_args(
    hex::Arena& arena,
    SsaFunction& fn,
    uint32_t call_inst_id,
    const uint32_t* arg_ids,
    uint32_t arg_count);

// Convenience entrypoint: build_arm64_ssa followed by optimize_arm64_ssa (if opts->run_optimize).
HexStatus build_and_optimize_arm64_ssa(
    hex::Arena& arena,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const SsaBuildOptions* opts,
    SsaFunction* out);

}  // namespace hex::decompiler::ir
