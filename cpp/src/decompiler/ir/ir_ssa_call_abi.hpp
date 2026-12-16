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

#include "abi/arm64_abi_classifier.hpp"
#include "decompiler/ir/ir_call_abi.hpp"
#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_sp_analysis.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/ir_types.hpp"
#include "hex_abi.hpp"

namespace hex::decompiler::ir {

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
  bool callee_inferred;                // target body supplied the scalar ABI, still an estimate
  bool proto_inferred;                 // has_proto from a caller-inferred arity (a guess)
  // For has_proto sites, the prototype declares a return (has_return).
  // Otherwise abi.ret.kind defaults to VOID and proves nothing, except for
  // the independently represented ret_only_bound case below.
  bool ret_declared;
  // A prototype declaring only the return (has_return without has_args)
  // binds a scalar FP result: abi.ret and ret_value_ids[0] are valid while
  // has_proto stays false and the arguments stay inferred (PR #10016 review
  // thread 4838360598).
  bool ret_only_bound;
  bool partial;                        // no proto, or some arg/ret value could not be bound
  hex::decomp::ir::IrCallSiteMaterialization abi;   // valid when has_proto
  uint32_t arg_count;
  uint32_t arg_value_ids[hex::abi::kMaxClassifierArgs];   // SSA value feeding each arg (kNoVal if unbound)
  uint32_t ret_value_count;
  uint32_t ret_value_ids[hex::abi::kMaxClassifierPieces]; // SSA values defined by the call for each return piece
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
  bool guard_before_escape;  // Guard-only entry transfer with live FP/LR stores.
  uint32_t outgoing_frame_bytes;  // Constant call SP depth, including the final frame record.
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
  uint32_t fixed_param_count;
};

struct SsaCallAbiTable {
  SsaCallSite* sites;
  uint32_t count;
};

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
                                     bool plan_guard_copy = true);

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

}  // namespace hex::decompiler::ir
