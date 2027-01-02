#pragma once

#include "ir_library_inputs.hpp"

namespace hex::decompiler::ir::detail {

// REG-FRESH-RETURN (test_nullable_allocator_returns). The allocation
// returned in X19 survives free(X20) but not free(X19). Follow all
// physical X0 definitions of each consuming call back to an independent
// allocator, checking realloc inputs in turn. A W move loses provenance.
template<class IndependentSource>
inline bool independent_release(const SsaFunction& fn, const uint32_t* words,
                                 const IrInst& call, IndependentSource independent,
                                 bool returning_resize, uint32_t& sources_mask) {
  if (fn.num_blocks > 64u || call.block >= fn.num_blocks || call.pc < fn.base_addr) return false;
  const auto offset = call.pc - fn.base_addr;
  if (offset % 4u || offset / 4u >= fn.blk_end[call.block]) return false;

  // REG-RESIZE-LIVE-OUT (test_nullable_allocator_returns). At he-007-O2's
  // MOV X0,X20; CBZ X1,loop, both X0 (realloc) and X20 (backedge) must
  // reach a valid seed. Each of the 64 * 31 live-out pairs is queued once.
  uint32_t seen[64]{}, pending[64]{};
  uint64_t pending_blocks = 0u;
  bool found = false;
  auto trace = [&](uint32_t b, uint32_t end, uint8_t reg) {
    if (fn.blk_start[b] > end || end > fn.blk_end[b] || fn.blk_end[b] > fn.word_count) return false;
    for (uint32_t k = end; k > fn.blk_start[b]; --k) {
      const auto& d = fn.dec[k - 1u];
      if (d.kind == DEC_INVALID) return false;
      if (!dec_insn_may_write_gp_reg(d, reg)) continue;
      const uint32_t w = words[k - 1u];
      // REG-NULLABLE-RELEASE (test_nullable_allocator_returns). The
      // returned realloc can consume a NULL seed and its own preceding
      // iteration. A cycle alone is insufficient. Neither exception
      // permits free(X20) or a different realloc to consume that result.
      if (returning_resize && (w == (0xaa1f03e0u | reg) ||
                               (w & 0xff9fffffu) == (0xd2800000u | reg))) {
        found = true;
        return true;
      }
      if ((w & 0xffe0ffffu) == (0xaa0003e0u | reg)) {
        reg = static_cast<uint8_t>((w >> 16u) & 31u);
        if (reg == 31u) return false;
        continue;
      }
      if (reg || d.kind != DEC_BL) return false;
      if (returning_resize && d.pc == call.pc) return true;
      const auto source = independent(d.pc);
      if (!source) return false;
      // he-014-O2 resizes a separate temporary in a loop. Its own
      // previous result is an independent site, never its initial seed.
      sources_mask |= source;
      if (d.pc != call.pc) found = true;
      return true;
    }
    if (!b) return false;  // Unresolved at entry.
    bool predecessor = false;
    const uint32_t bit = 1u << reg;
    for (uint32_t j = fn.pred_off[b]; j < fn.pred_off[b + 1u]; ++j) {
      const auto pred = static_cast<uint32_t>(fn.pred_src[j]);
      if (pred >= fn.num_blocks) return false;
      if (!fn.cfg.reachable_mask[pred]) continue;
      predecessor = true;
      if (seen[pred] & bit) continue;
      seen[pred] |= bit;
      pending[pred] |= bit;
      pending_blocks |= 1ULL << pred;
    }
    return predecessor;
  };
  // Trace the call prefix separately from a demand at its block's exit.
  if (!trace(call.block, static_cast<uint32_t>(offset / 4u), 0u)) return false;
  while (pending_blocks) {
    const auto b = static_cast<uint32_t>(__builtin_ctzll(pending_blocks));
    const auto reg = static_cast<uint8_t>(__builtin_ctz(pending[b]));
    pending[b] &= pending[b] - 1u;
    if (!pending[b]) pending_blocks &= pending_blocks - 1u;
    if (!trace(b, fn.blk_end[b], reg)) return false;
  }
  return found;
}

template<class VerifyCall>
inline bool fresh_register_return(const SsaFunction& fn, const uint32_t* words,
                                  const SsaCallAbiTable& table, const char* const* names,
                                  const uint32_t* lens, const VerifyCall& verified, uint32_t root,
                                  bool saw_null) {
  if (!fn.insn_to_blk || fn.num_insts > 4096u || table.count > 32u || fn.pred_off[1]) return false;
  uint32_t fresh = 0, resize = 0, consumes = 0;
  uint32_t calls = 0;
  for (uint32_t k = 0; k < fn.word_count; ++k) {
    if (fn.insn_to_blk[k] >= fn.num_blocks || !fn.cfg.reachable_mask[fn.insn_to_blk[k]]) continue;
    if (fn.dec[k].kind == DEC_BL) ++calls;
  }
  if (calls != table.count) return false;
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& s = table.sites[i];
    if (!names[i] || !s.target || s.target - fn.base_addr < 4u * fn.word_count ||
        !s.library_proto || !s.has_arg_proto() || s.is_variadic || s.partial || s.abi.partial ||
        s.abi.ret.partial || s.proto_inferred || s.callee_inferred || s.abi.call_target != s.target ||
        s.call_inst_id >= fn.num_insts || s.abi.uses_x8_sret || s.abi.fp_ret_mask) return false;
    const auto& call = fn.insts[s.call_inst_id];
    // REG-FRESH-CALL-PC (test_fresh_return_call_pc). A PC of base + 6
    // truncates to word 1 and a PC below the base wraps around. Neither
    // certifies the BL at that index as the instruction being checked.
    if (call.pc < fn.base_addr || (call.pc - fn.base_addr) % 4u) return false;
    const auto k = (call.pc - fn.base_addr) / 4u;
    const hex::StringView name{names[i], lens[i]};
    if (call.op != OP_CALL || call.dead || call.imm != s.target || k >= fn.word_count ||
        fn.dec[k].pc != call.pc || fn.insn_to_blk[k] != call.block || fn.dec[k].kind != DEC_BL ||
        fn.dec[k].target_addr != s.target ||
        !verified(s, name)) return false;
    const uint32_t bit = 1u << i;
    // REG-ALLOCATOR-STACK-FAIL (test_nullable_allocator_returns).
    // he-148-O1..O3 call __stack_chk_fail on a terminal edge. Only a
    // verified void(void) BL ending in a trap cannot reach the return.
    if (name == "__stack_chk_fail") {
      if (call.block >= fn.num_blocks || k + 1u != fn.blk_end[call.block] ||
          fn.terms[call.block].op != TERM_TRAP || fn.terms[call.block].val != kNoVal ||
          s.arg_count || s.ret_value_count || s.abi.gp_ret_mask ||
          s.abi.ret.kind != hex::decomp::ir::CallReturnKind::VOID) return false;
      continue;
    }
    if (name == "free") {
      if (s.ret_value_count || s.abi.gp_ret_mask || s.abi.ret.kind != hex::decomp::ir::CallReturnKind::VOID)
        return false;
      consumes |= bit;
      continue;
    }
    if (s.ret_value_count != 1u || s.ret_value_ids[0] != s.call_inst_id ||
        s.abi.ret.kind != hex::decomp::ir::CallReturnKind::GPR1 || s.abi.gp_ret_mask != 1u) return false;
    // REG-FRESH-COPY (test_nullable_allocator_returns). he-079-O2's
    // verified stpcpy may write the buffer but cannot release it.
    if (name == "malloc" || name == "calloc" || name == "aligned_alloc") fresh |= bit;
    else if (name == "realloc") {
      resize |= bit;
      consumes |= bit;
    } else if (!reads_only_input(name) && name != "memcpy" && name != "memmove" &&
               name != "memset" && name != "strcpy" && name != "strncpy" &&
               name != "stpcpy" && name != "stpncpy" && name != "strcat" &&
               name != "strncat" && name != "strdup" && name != "strndup") return false;
  }
  const auto independent = [&](uint64_t pc) -> uint32_t {
    for (uint32_t i = 0; i < table.count; ++i) {
      const uint32_t id = table.sites[i].call_inst_id;
      if (fn.insts[id].pc == pc && id != root) return (fresh | resize) & (1u << i);
    }
    return 0u;
  };
  uint32_t consumes_from[32]{};
  uint32_t root_idx = kNoVal;
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    const auto bit = 1u << i;
    const bool returning_resize = site.call_inst_id == root && saw_null && (resize & bit);
    if (returning_resize || (site.call_inst_id == root && (fresh & bit))) root_idx = i;
    if (!(consumes & bit)) continue;
    const auto& call = fn.insts[site.call_inst_id];
    if (!site.arg_count || !fn.call_args || !call.call_arg_cnt || call.call_arg_off >= fn.num_call_args ||
        site.arg_value_ids[0] >= fn.num_insts || site.arg_value_ids[0] != fn.call_args[call.call_arg_off] ||
        site.arg_value_ids[0] == root ||
        !independent_release(fn, words, call, independent, returning_resize, consumes_from[i])) return false;
  }
  if (root_idx == kNoVal) return false;
  const auto root_bit = 1u << root_idx;
  if (!(resize & root_bit)) return true;

  // REG-RESIZE-CONSUMERS (test_nullable_allocator_returns). Shrinking
  // malloc(64) to 32 bytes may leave its address unchanged. Even after
  // another shrink, free(original) can release the returned pointer.
  uint32_t root_ancestors = consumes_from[root_idx];
  for (uint32_t step = 0; step < table.count; ++step) {
    const auto before = root_ancestors;
    for (auto bits = before; bits; bits &= bits - 1u)
      root_ancestors |= consumes_from[__builtin_ctz(bits)];
    if (root_ancestors == before) break;
  }
  // Only the resize chain may consume its inputs, each at a single site.
  const auto chain = root_ancestors | root_bit;
  uint32_t claimed = 0u;
  for (auto bits = consumes; bits; bits &= bits - 1u) {
    const auto i = __builtin_ctz(bits);
    const auto sources = consumes_from[i];
    if (!(chain & (1u << i)) && (sources & chain)) return false;
    if (claimed & sources & root_ancestors) return false;
    claimed |= sources;
  }
  return true;
}

}  // namespace hex::decompiler::ir::detail
