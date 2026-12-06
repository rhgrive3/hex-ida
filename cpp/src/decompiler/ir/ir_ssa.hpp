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
static constexpr uint32_t kMaxSsaWords = 8192u;

// Subop encodings for OP_NEON_INTRINSIC
enum IrNeonSubop : uint8_t {
  IR_NEON_ADD = 0,
  IR_NEON_SUB = 1,
  IR_NEON_AND = 2,
  IR_NEON_ORR = 3,
  IR_NEON_EOR = 4,
  IR_NEON_FADD = 5,
  IR_NEON_FMUL = 6,
  IR_NEON_DUP_GEN = 16,
  IR_NEON_DUP_ELEM = 17,
  IR_NEON_MOVI = 32,
  // Scalar SMOV with proven GP-backed storage: imm=[raw width:element width:bit offset].
  IR_NEON_SMOV_PROVEN_GP = 33,
  IR_NEON_UMOV_PROVEN_GP = 34,
  IR_NEON_INS_GP = 35,  // full vector carrier; src0=old Q, src1=GP, imm=lane metadata
  IR_NEON_INS_ELEM = 36,// full vector carrier; src0=old Q, src1=source Q, imm=lane metadata
};

// Subop encodings for OP_SYS_INTRINSIC
enum IrSysSubop : uint8_t {
  IR_SYS_MRS = 0,
  IR_SYS_MSR = 1,
  IR_SYS_BARRIER = 2,  // ordered effect, imm=full A64 encoding; no portable C lowering
};

// Optional external switch-table target hint for indirect branch (DEC_BR -> OP_SWITCH / TERM_SWITCH).
struct SsaSwitchHint {
  uint32_t br_word_idx = 0u;
  const uint32_t* target_idxs = nullptr;
  uint32_t target_count = 0u;
};

struct SsaBuildOptions {
  bool is_swift_abi = false;
  // Call-clobber model for x18. false (default) = generic AAPCS64: x18 is a
  // caller-saved temporary and is clobbered by calls (the safe choice when
  // the platform is unknown). true = Apple Darwin: x18 is reserved for the
  // platform and never modified by user code, so it survives calls.
  bool darwin_abi = false;
  bool run_optimize = true;
  const SsaSwitchHint* switch_hints = nullptr;
  uint32_t switch_hint_count = 0u;
  // W3a/E13: which pre-call registers are real call arguments and must stay live through DCE.
  // Bits 0..30 = x0..x30 (x0..x8 + Swift x20..x22), bits 32..39 = v0..v7.
  // Called once per OP_CALL / OP_ICALL with a snapshot; target = 0 for OP_ICALL.
  // null (default) = old behavior (snapshots are not roots).
  static constexpr uint32_t kCallArgRootVecShift = 32u;
  struct SsaCallArgRootInfo {
    bool proto_known = false;
    bool is_variadic = false;
    uint64_t reg_mask = 0ULL;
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

  PhiArg* phi_args = nullptr;        // [phi_arg_cap]
  uint32_t num_phi_args = 0u;
  uint32_t phi_arg_cap = 0u;

  // Variable-length CALL / ICALL / TAILCALL argument SSA value pool.
  uint32_t* call_args = nullptr;     // [call_arg_cap]
  uint32_t num_call_args = 0u;
  uint32_t call_arg_cap = 0u;

  BlockTerm* terms = nullptr;        // [num_blocks]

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
  uint8_t ret_width = 0u;
  bool has_ret_val = false;
  bool ret_is_fp = false;
  uint32_t live_inst_count = 0u;

  // Pre-call register snapshots (one per emitted OP_CALL / OP_ICALL, dominator-walk order).
  SsaCallRegSnapshot* call_snaps = nullptr;
  uint32_t num_call_snaps = 0u;
  uint32_t call_snap_cap = 0u;

  // W3a: copied from SsaBuildOptions by build_arm64_ssa() for optimize_arm64_ssa().
  SsaBuildOptions::SsaCallArgRootFn call_arg_roots = nullptr;
  SsaBuildOptions::SsaCallArgRootInfoFn call_arg_roots_v2 = nullptr;
  void* call_arg_roots_user = nullptr;
  bool preserve_unprototyped_call_args = false;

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
