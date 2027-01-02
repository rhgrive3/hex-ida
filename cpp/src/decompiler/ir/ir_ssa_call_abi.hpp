#pragma once

// W2a: caller-side ARM64 call ABI binding on the SSA IR (hex::decompiler::ir).
//
// Classifies each OP_CALL / OP_ICALL / OP_TAILCALL of an SsaFunction with the single
// canonical classifier (cpp/src/abi/arm64_abi_classifier.*) through
// hex::decomp::ir::materialize_call_abi(), and binds every register argument,
// resolved stack argument, and return piece to an SSA value id. No new ABI rules live here.
//
// Rules (G9 — never invent facts):
//   * No prototype -> has_proto = false, partial = true, arg_count = 0, ret_value_count = 0.
//   * Register argument -> the SSA value live in that register immediately before the
//     call (SsaFunction::call_snaps). Missing snapshot -> kNoVal + partial.
//   * Stack argument -> exact-width, non-aliased reaching stack store along mem_token
//     (or OP_PHI where all branches agree on one SSA value), else kNoVal + partial.
//   * Return piece in x0 -> the OP_CALL / OP_ICALL value itself (OP_TAILCALL has no
//     post-call return value in the caller). Other return registers ->
//     find_call_defined_value(): x0 = the call itself, other pieces = W1 OP_CALL_CLOBBER values.

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/arm64_callee_reads.hpp"
#include "abi/arm64_abi_classifier.hpp"
#include "decompiler/ir/ir_call_abi.hpp"
#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_sp_analysis.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/ir_types.hpp"
#include "hex_abi.hpp"

namespace hex::decompiler::ir {

// A bounded stack-frame replay query. True includes incomplete walks.
bool stack_frame_may_depend_on_clobber(const SsaFunction& fn, uint32_t root,
                                       const SpOffsetTable& sp, int64_t base,
                                       int64_t saved_top, bool darwin);

// Determine whether bytes from a particular store can reach a memory use.
// Each PHI predecessor is checked separately. Unknown addresses cannot prove
// an overwrite and unknown memory history conservatively retains the store.
template <typename ResolveOffset>
bool memory_store_may_reach(const IrInst* insts, uint32_t inst_count,
                            const PhiArg* phi_args, uint32_t phi_count,
                            uint32_t token, uint32_t store, int64_t lo, int64_t hi,
                            ResolveOffset resolve_offset) {
  constexpr uint32_t cap = 256u;
  uint32_t pending[cap], seen[cap], np = 1u, ns = 0u;
  pending[0] = token;
  while (np != 0u) {
    const uint32_t id = pending[--np];
    if (id == store || id >= inst_count) return true;
    bool visited = false;
    for (uint32_t k = 0u; k < ns; ++k) {
      if (seen[k] == id) {
        visited = true;
        break;
      }
    }
    if (visited) continue;
    if (ns == cap) return true;
    seen[ns++] = id;
    const IrInst& ins = insts[id];
    if (ins.dead) return true;
    if (ins.op == OP_PARAM && ins.reg_class == REG_CLASS_MEM) continue;
    if (ins.op == OP_MEM_STORE && ins.mem_bytes != 0u) {
      int64_t start = 0, end = 0;
      if (resolve_offset(ins.src0, &start) && start <= lo &&
          !__builtin_add_overflow(start, static_cast<int64_t>(ins.mem_bytes), &end) &&
          end >= hi) continue;
    }
    if (ins.op == OP_PHI) {
      if (!phi_args || !ins.phi_cnt || ins.phi_off > phi_count ||
          ins.phi_cnt > phi_count - ins.phi_off || ins.phi_cnt > cap - np) return true;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) pending[np++] = phi_args[ins.phi_off + k].val;
    } else {
      pending[np++] = ins.op == OP_COPY ? ins.src0 : ins.mem_token;
    }
  }
  return false;
}

template <typename ResolveOffset>
inline bool memory_store_may_reach(const IrInst* insts, uint32_t inst_count,
                                   const PhiArg* phi_args, uint32_t phi_count,
                                   uint32_t token, uint32_t store, int64_t lo, int64_t hi,
                                   ResolveOffset&& resolve_offset, MemSsaScratch& ms) {
  return memory_store_may_reach_fast(
      insts, inst_count, phi_args, phi_count, token, store, lo, hi,
      static_cast<ResolveOffset&&>(resolve_offset), ms);
}

// Caller-supplied prototype resolver.
struct SsaCallProtoLookup {
  // Returns true and fills `out` if a prototype is known for this call.
  bool (*resolve)(void* user, uint64_t target, uint32_t call_inst_id, hex::abi::CallPrototype* out);
  void* user;
};

struct SsaCallSite {
  uint32_t call_inst_id;
  uint64_t target;                     // 0 for OP_ICALL
  bool has_proto;
  bool word_accessor;                  // Display-only X0 -> X0 machine contract.
  bool proven_gp_contract;             // Display-only proven GP prefix contract.
  bool proven_sret_x8;                 // Display-only pure leaf X8 indirect-result contract.
  bool proven_leaf;                    // Display-only pure leaf machine contract.
  bool callee_inferred;                // target body supplied the scalar ABI, still an estimate
  uint8_t leaf_gp_defined;             // inferred leaf writes on every return path
  bool proto_inferred;                 // has_proto from a caller-inferred arity (a guess)
  // For has_proto sites, the prototype declares a return (has_return).
  // Otherwise abi.ret.kind defaults to VOID and proves nothing, except for
  // the independently represented ret_only_bound case below. After type
  // propagation, a typed direct tail can also retain a return-only
  // declaration here without any local result or argument proof.
  bool ret_declared;
  // A prototype declaring only the return (has_return without has_args)
  // binds a scalar FP result: abi.ret and ret_value_ids[0] are valid while
  // has_proto stays false and the arguments stay inferred (PR #10016 review
  // thread 4838360598).
  bool ret_only_bound;
  // #9993 review 4987848667: a declared X0/X1 result keeps its binding
  // but is not proof of input arity or register classes. See
  // test_missing_wide_candidate_at_join (Q0 on only one predecessor).
  bool gp_return_only;
  bool has_arg_proto() const { return has_proto && !gp_return_only; }
  bool library_proto;                  // from the library table, not a user override
  bool partial;                        // no proto, or some arg/ret value could not be bound
  bool printf_inputs_unproven;         // ELF printf: evidence does not determine all source arguments.
  uint16_t printf_string_args;         // Positions proven to be %s by an immutable format at this call.
  hex::decomp::ir::IrCallSiteMaterialization abi;   // valid when has_proto
  uint32_t arg_count;
  uint32_t arg_value_ids[hex::abi::kMaxClassifierArgs];   // SSA value feeding each arg (kNoVal if unbound)
  uint32_t ret_value_count;
  uint32_t ret_value_ids[hex::abi::kMaxClassifierPieces]; // SSA values defined by the call for each return piece
  uint32_t swift_error_value_id;       // value defined in x21 by Swift throwing call, else kNoVal
  // Extensions beyond the frozen API (additive):
  // per-arg register piece values (multi-register args: HFA / 128-bit ints / composites).
  uint32_t arg_piece_value_ids[hex::abi::kMaxClassifierArgs][hex::abi::kMaxClassifierPieces];
  uint32_t sret_value_id;              // value in x8 before the call when abi.uses_x8_sret, else kNoVal
  // Inferred anonymous arguments span independent register banks; their source order is not proven.
  bool variadic_order_unknown;
  // Stack stores alone do not establish the Darwin variadic extent.
  bool variadic_extent_unknown;
  // An unprototyped call may observe a reaching callee-save-derived stack store.
  bool unprototyped_stack_args_unknown;
  bool frame_tail;  // Verified direct tail branch after restoring FP, LR and SP.
  uint8_t frame_gp_mask;  // GP pointers into a single call's outgoing frame.
  uint8_t frame_vec_prefix;  // Prepared 128-bit Q0..Q{k-1} loads on a single-call terminal frame (0..4).
  bool guard_before_escape;  // Guard-only entry transfer with live FP/LR stores.
  bool frame_step;           // Subsequent call executed at exact entry SP by frame-step shim.
  uint8_t frame_step_gp_mask; // X0..X7 lanes overwritten since the previous frame-step BL.
  uint32_t frame_step_gp_vals[8]; // SSA values for bits set in frame_step_gp_mask.
  uint8_t frame_step_vec_mask; // V0..V7 lanes overwritten since the previous frame-step BL.
  uint32_t frame_step_vec_vals[8]; // SSA values for bits set in frame_step_vec_mask.
  uint32_t frame_step_x8_val; // Explicit X8 value since previous BL, or kNoVal if untouched.
  uint32_t outgoing_frame_bytes;  // Constant call SP depth, including the final frame record.
  bool has_resume_x8;  // Non-SP X8 SSA value mirrored in resume_general.
  uint32_t resume_x8_val;  // SSA inst index for X8 when has_resume_x8 is true.
  bool indirect_result_unknown;  // X8 points at a subsequently read local object.
  bool forward_entry_gp_tail;   // All omitted GP lanes are untouched entry values.
  bool forwards_entry_x8;       // Raw entry register, independent of a typed sret.
  bool forwards_entry_vectors;  // V0..V7 all reach this call unchanged.
  bool pass_entry_vectors;      // Common inferred ABI for the direct target.
  bool capture_call_outputs;    // Ordinary producer for a later X8 bridge.
  uint8_t bridge_gp_prefix;     // Explicit arguments before entry-tail expansion.
  uint8_t bridge_gp_inputs;     // Omitted X registers reachable directly from entry.
  uint8_t restore_entry_gp;     // All reaching values equal the original input.
  enum class Q0Input : uint8_t { Forward, Zero, Load, Immediate };
  bool has_q0_expression() const { return q0_input == Q0Input::Load || q0_input == Q0Input::Immediate; }
  Q0Input q0_input;              // Source of all 128 bits before the direct call.
  bool vector_bank_inout;       // V0..V7 are updated at each call in this group.
  enum class CapturedX8 : uint8_t { None, LoadedTarget, Direct, Unresolved };
  CapturedX8 captured_x8;       // Proven source of the incoming bank lane.
  // Negative entry-SP displacement for a direct, register-only call
  // whose X8 buffer is independent or shared with another local address.
  int64_t indirect_result_offset;
  uint32_t variadic_arg_count;
  uint32_t variadic_arg_ids[16];
  bool is_variadic;
  uint8_t captured_x8_lane;     // Source register before a possible MOV X8,Xn.
  uint8_t bridge_vec_mask;      // Explicit pre-call full-Q overwrites (bits 0..7 for Q0..Q7).
  uint8_t bridge_gp_override_mask;  // Explicit pre-call GP overrides for omitted lanes (bits bp..7).
  uint32_t fixed_param_count;
  struct SsaCallBridgeOverrides* bridge_overrides;  // Out-of-line override SSA ids when mask != 0.
  uint8_t resume_arg_u32_mask;  // Generalized resumable frame: GP args with 32-bit SSA width.
  bool resume_has_x8_offset;    // Generalized resumable frame: X8 is an in-frame SP offset (may be 0).
  int64_t resume_x8_offset;     // Negative entry-SP offset when resume_has_x8_offset is true.
  bool resume_has_x20_offset;   // Generalized resumable frame: X20 is an in-frame SP offset (may be 0).
  bool resume_capture_error;  // Transfer Swift error at this call, as described by allocated_error.
  bool resume_keep_receiver;  // Keep path-dependent X20 across a join.
  bool resume_has_temp_x21;
  uint32_t resume_temp_x21;
  int64_t resume_x20_offset;    // Negative entry-SP offset when resume_has_x20_offset is true.
  bool resume_error_checked;  // Matched post-call X21 capture and test.
  bool resume_publish_error;  // X0 is the allocated Swift error.
  bool has_resume_x20_val;      // Generalized resumable frame: live non-SP GP value in X20.
  uint32_t resume_x20_val;      // SSA inst ID for X20 when has_resume_x20_val is true.
  bool resume_icall_target_is_x8;  // Generalized resumable frame: OP_ICALL target is also X8 (BLR X8).
  uint8_t resume_vec_mask;         // Generalized resumable frame: modified Q0..Q7 lanes to mirror.
  uint32_t resume_vec_vals[8];     // SSA inst ids for bits set in resume_vec_mask.
  uint8_t resume_extra_gp_mask;    // Generalized resumable frame: reloaded entry X0..X7 lanes past gp_cnt.
  uint32_t resume_extra_gp_vals[8];// SSA inst ids for bits set in resume_extra_gp_mask.
  // Proven from the machine code of a direct callee (analyze_arm64_callee_reads).
  uint8_t callee_unread_gp;     // X0..X7 that the callee never reads.
  bool callee_unread_x8;        // No indirect result pointer.
  bool callee_unread_vec;       // V0..V7 are never read.
  bool callee_unread_stack;     // No stack arguments.
  uint8_t proven_sparse_gp_mask; // Non-zero when proven_sparse_gp_contract supplies 0ULL for gap slots.
};

struct SsaCallBridgeOverrides {
  uint32_t vec_vals[8];  // SSA value ids for bits set in bridge_vec_mask.
  uint32_t gp_vals[8];   // SSA value ids for bits set in bridge_gp_override_mask.
};

// Word indices of a physical X21 transfer inferred by the ARM64 pipeline.
// Absence means the untyped IR cannot presume a Swift error convention.
struct ErrorTransfer {
  uint32_t save;
  uint32_t allocation;
  uint32_t notification;
  uint32_t restore;
};

struct SsaCallAbiTable {
  SsaCallSite* sites;
  uint32_t count;
  const uint8_t* resume_writes = nullptr;  // Per-instruction X8, W8 or X20 assignments.
  uint32_t resume_inst_count = 0u;  // Lowering can append synthetic instructions.
  uint32_t resume_bytes = 0u;  // Validated shared AAPCS64 frame across calls.
  // A zeroed X21 tested after a direct BL is a possible Swift error
  // result, even for an untyped function in a default AAPCS64 corpus.
  uint64_t error_test_pc = 0u;
  bool resume_byte_loop = false;  // Local STRB indexed by a bounded SSA induction.
  bool mixed_receiver = false;  // D8/X28 save, X21 restored by path.
  uint64_t second_error_test_pc = 0u;  // Second checked Swift transfer sharing the same carrier.
  uint64_t cleanup_pc = 0u;
  uint16_t receiver_offset = 0u;
  uint16_t cleanup_offset = 0u;
  uint8_t receiver_slot = 0u;
  uint8_t error_slot = 0u;
  bool resume_stack_receiver = false;  // Verified terminal BL with X20 = SP.
  bool resume_general = false;  // Generalized stack-only AAPCS64 resumable frame.
  uint32_t resume_saved_gp = 0u;  // Bitmask of saved x19..x28 in prologue/epilogue.
  uint16_t resume_saved_off[10] = {};  // Entry-SP negative offset (F - sp_off) for x19..x28, 0 if unsaved.
  bool resume_saved_doubles = false;  // #10016, test_resume_saved_triples.
  bool resume_x8_general = false;  // Generalized multi-pair resumable frame (x19..x28).
  bool resume_preserve_x21 = false;  // Reserve the second GP spill across both BLs.
  bool split_base_save = false;  // Second lane of the first GP pair is at SP+0.
  bool bank_receiver = false;  // Read-only incoming X20 in register bank.
  bool unverified_error_carrier = false;  // Captured X21 without a complete transfer proof.
  bool allocated_error = false;  // X0 is published in X19 and X21 before notification.
  uint8_t error_carrier_slot = 0u;  // Saved GP bank slot carrying unsaved Swift X21.
  uint16_t resume_fp_depth = 0u;  // Nonzero for FP/LR below the GP save area.
  uint16_t resume_record_q_offset = 0u;  // Guarded receiver copy-back of X8 and Q0.
  bool resume_outgoing_error = false;  // Publish the allocator result in X19/X21.
  uint32_t resume_result_x1_offset = 0u;  // Nonzero: second word of final SP-relative GP pair.
  bool resume_no_caller_stack = false;  // True when body never accesses caller stack (sp_off >= 0).
  uint8_t resume_pair_count = 0u;  // Number of callee-saved GP pairs below x29,x30 (0..5).
  uint8_t resume_pairs[5][2] = {};  // Exact (rd, rm) register numbers for each prologue STP pair.
  uint16_t resume_pair_offs[5] = {};  // Exact SP-relative offset of each prologue STP pair.
  uint8_t resume_fp_pair_count = 0u;  // Number of callee-saved 64-bit FP pairs (d8..d15, 0..4).
  uint8_t resume_fp_pairs[4][2] = {};  // Exact (rd, rm) register numbers for each prologue FP STP pair.
  uint16_t resume_fp_pair_offs[4] = {};  // Exact SP-relative offset of each prologue FP STP pair.
};

// Both exits define S0 and leave all other result lanes at entry or last BL.
bool guarded_fcvt_result(const SsaFunction& fn);
// #10016: returns the non-call exit's MOVZ pair, or nullptr on ambiguity.
const DecInsn* guarded_gp_tags(const SsaFunction& fn);

// Value defined by call `call_id` in register `reg` (GP x0..x30 or FP v0..v31).
// Returns kNoVal when the SSA IR does not (yet) model that definition.
uint32_t find_call_defined_value(const SsaFunction& fn, uint32_t call_id, hex::abi::RegRef reg);

// Optional counters for deterministic complexity regressions. No timing or
// host scheduling dependency, and no extra graph storage.
struct SsaCallAbiWorkStats {
  uint64_t reach_queries = 0u;
  uint64_t reach_walk_nodes = 0u;
  uint64_t fallback_queries = 0u;
  uint64_t incoming_nodes = 0u;
  uint64_t frame_record_candidates = 0u;
  uint64_t killer_candidates = 0u;
};

// Sites are emitted for every live OP_CALL / OP_ICALL / OP_TAILCALL, in instruction-id order.
// `lookup` may be null (every site is then has_proto = false / partial).
// Returns HEX_ERR_OOM if `out_arena` is exhausted, HEX_ERR_INVALID_ARG on null `out`.
HexStatus materialize_ssa_call_sites(const SsaFunction& fn, hex::abi::Arm64AbiVariant variant,
                                     const SsaCallProtoLookup* lookup, hex::Arena& out_arena,
                                     SsaCallAbiTable* out,
                                     SsaCallAbiWorkStats* work = nullptr,
                                     bool plan_guard_copy = true,
                                     const ErrorTransfer* transfer = nullptr,
                                     const Arm64CalleeReads* callee_reads = nullptr,
                                     uint32_t callee_reads_count = 0u, bool display_accessors = false);

// Populates `fn.call_args` and each call instruction's `call_arg_off` / `call_arg_cnt`
// with all materialized argument pieces (sret x8, GP/FP/multi-reg pieces, resolved
// stack arguments, and variadic tail arguments). No fixed cap.
HexStatus attach_call_args_to_ssa(hex::Arena& arena, SsaFunction& fn, const SsaCallAbiTable& table,
                                  bool bind_entry_gp = false);

// Adapter for ir_types' TypePropConfig::call_sites. `callee_names` is indexed by site
// index (table.sites[i]) and may be null (then every callee_name is null). Sites
// without a prototype get arg_count = 0 (note: ir_types then falls back to src0..src2).
// Returns the number of entries written (<= out_cap).
uint32_t build_type_call_site_meta(const SsaCallAbiTable& table, const char* const* callee_names,
                                   IrCallSiteMeta* out, uint32_t out_cap,
                                   const uint32_t* callee_name_lens = nullptr,
                                   uint32_t callee_name_lens_count = 0u);

// #10016, test_joined_cursor_store. Return the SSA writeback that
// supplies both the inlined copy destination and a loop call's X0.
uint32_t joined_copy_cursor(const SsaFunction& fn);

}  // namespace hex::decompiler::ir
