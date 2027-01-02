#pragma once

#include "ir_ssa.hpp"
#include "ir_ssa_call_abi.hpp"
#include "ir_types.hpp"

namespace hex::decompiler::ir::detail {

// REG-NULLABLE-ALLOCATOR (test_nullable_allocator_returns). A realloc
// loop may keep its result in X0 or copy it into a saved register. SSA
// optimizations can hide a W-register truncation, so independently trace
// the register at each RET. One live-out demand per block bounds the walk
// through back edges. Conflicting demands require a more general proof.
inline bool nullable_register_flow(const SsaFunction& fn, const uint32_t* words,
                                   const IrInst& root, bool expect_null) {
  uint8_t demand[64]{};
  uint64_t pending = 0u;
  for (uint32_t b = 0; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
    demand[b] = 1u;  // X0, encoded as register number + 1.
    pending |= 1ULL << b;
  }
  bool saw_root = false;
  bool saw_null = false;
  while (pending) {
    const auto b = static_cast<uint32_t>(__builtin_ctzll(pending));
    pending &= pending - 1u;
    uint8_t reg = demand[b] - 1u;
    const auto begin = fn.blk_start[b], end = fn.blk_end[b];
    if (reg >= 31u || begin >= end || end > fn.word_count ||
        (fn.terms[b].op == TERM_RET && words[end - 1u] != 0xd65f03c0u)) return false;
    bool defined = false;
    for (uint32_t k = end; k > begin; --k) {
      const auto& d = fn.dec[k - 1u];
      if (d.kind == DEC_INVALID) return false;
      if (!dec_insn_may_write_gp_reg(d, reg)) continue;
      const uint32_t w = words[k - 1u];
      if ((w & 0xffe0ffffu) == (0xaa0003e0u | reg)) {  // MOV Xd, Xm
        reg = static_cast<uint8_t>((w >> 16u) & 31u);
        if (reg != 31u) continue;
        saw_null = true;
      } else if ((w & 0xff9fffffu) == (0xd2800000u | reg)) {  // MOVZ Xd, #0
        saw_null = true;
      } else if (!reg && d.pc == root.pc && b == root.block &&
                 ((root.op == OP_CALL && d.kind == DEC_BL && d.target_addr == root.imm) ||
                  (root.op == OP_MEM_LOAD && d.kind == DEC_MEM_LOAD && !d.rd))) {
        saw_root = true;
      } else {
        return false;
      }
      defined = true;
      break;
    }
    if (defined) continue;
    if (!b) return false;  // An incoming register is not an allocator result.
    bool predecessor = false;
    for (uint32_t p = fn.pred_off[b]; p < fn.pred_off[b + 1u]; ++p) {
      const auto pred = static_cast<uint32_t>(fn.pred_src[p]);
      if (pred >= fn.num_blocks) return false;
      if (!fn.cfg.reachable_mask[pred]) continue;
      predecessor = true;
      if (demand[pred] && demand[pred] != reg + 1u) return false;
      if (demand[pred]) continue;
      demand[pred] = reg + 1u;
      pending |= 1ULL << pred;
    }
    if (!predecessor) return false;
  }
  return saw_root && saw_null == expect_null;
}

// REG-SPILL-RESIZE (test_nullable_allocator_returns). Only promote the
// element type if a single verified producer accounts for every write.
struct SpillElement {
  uint32_t store = kNoVal;
  uint32_t producer_site = kNoVal;
};

// The frame scan admits at most 256 words. Only mark stores after their
// machine instruction and live SSA operands have both been checked.
struct SpillWrites {
  uint32_t zero = kNoVal;
  uint32_t resize = kNoVal;
  uint64_t preserved[4]{};
};

// REG-FRESH-SPILL (test_nullable_allocator_returns). Check the memory
// token at the reload, including every edge of a loop or diamond.
// The caller has checked a fixed frame and the intervening callees.
inline bool reaches_fresh_spill(const SsaFunction& fn, const IrInst& load, uint32_t store,
                                const uint32_t* words, uint32_t slot, hex::Arena& scratch,
                                const SpillWrites& writes = {}) {
  hex::ArenaScope scope(scratch);
  MemSsaScratch ms;
  if (!ms.init(scratch, fn.num_insts) || load.mem_token >= fn.num_insts) return false;
  ms.stamp[load.mem_token] = ms.next_stamp();
  ms.worklist[0] = load.mem_token;
  bool found = false;
  for (uint32_t tail = 1u; tail;) {
    const uint32_t id = ms.worklist[--tail];
    const auto& v = fn.insts[id];
    if (v.dead) return false;
    if (id == store || id == writes.zero) {
      found |= id == store;
      continue;
    }
    // REG-FRESH-SPILL-ALIAS (test_nullable_allocator_returns). Follow
    // a verified resize through to its input. An earlier STR XZR,[SP,#24]
    // still invalidates the original allocation even after its replacement.
    if (v.op == OP_MEM_STORE && id != writes.resize) {
      const auto delta = v.pc - fn.base_addr;
      if (!words || delta % 4u || delta / 4u >= fn.word_count) return false;
      const auto w = words[delta / 4u];
      const auto width = 1u << (w >> 30u);
      const auto k = delta / 4u;
      const bool preserved = k < 256u && (writes.preserved[k / 64u] & (1ULL << (k % 64u)));
      if (!preserved && ((w & 0x3fc003e0u) != 0x390003e0u || v.mem_bytes != width ||
                         (((w >> 10u) & 4095u) * width) / 8u == slot)) return false;
    }
    if ((v.op != OP_PHI && v.op != OP_COPY && v.op != OP_CALL && v.op != OP_MEM_STORE) ||
        !ms.enqueue_memory_inputs(v, fn.phi_args, fn.num_phi_args, tail)) return false;
  }
  return found;
}

// REG-ALLOCATOR-SPILL (test_nullable_allocator_returns). The function
// owns a fixed, unexposed AAPCS64 frame. Reject SP/FP aliases, writeback,
// unknown callees, partial writes and uninitialized paths. In particular,
// STR WZR,[SP,#28] invalidates a pointer stored at [SP,#24].
template<class VerifyCall>
inline uint32_t spilled_allocation_id(const SsaFunction& fn, const IrTypeMap& types,
                                      const uint32_t* words, const SsaCallAbiTable& table,
                                      const IrInst& reload, const char* const* names, const uint32_t* lens,
                                      const VerifyCall& verified, SpillElement* element = nullptr,
                                      const IrInst* protected_load = nullptr, hex::Arena* fresh_scratch = nullptr) {
  const uint32_t n = fn.word_count;
  if (!fn.num_blocks || fn.num_blocks > 64u || n < 6u || n > 256u || fn.num_insts > 1024u ||
      !fn.insn_to_blk || table.count > 16u ||
      fn.pred_off[1] || fn.blk_end[0] < 2u || !fn.cfg.dom_tin || !fn.cfg.dom_tout ||
      (words[0] & 0xffc07fffu) != 0xa9807bfdu || words[1] != 0x910003fdu ||
      words[n - 1u] != 0xd65f03c0u || fn.insn_to_blk[n - 1u] != fn.insn_to_blk[n - 2u])
    return kNoVal;
  const uint32_t units = 128u - ((words[0] >> 15u) & 127u);
  if (units < 4u || units > 32u || (units & 1u) ||
      words[n - 2u] != (0xa8c07bfdu | (units << 15u))) return kNoVal;
  const auto index = [&](const IrInst& v) {
    const auto delta = v.pc - fn.base_addr;
    return delta % 4u == 0u && delta / 4u < n ? static_cast<uint32_t>(delta / 4u) : kNoVal;
  };
  const auto ret = index(reload);
  if (ret == kNoVal || reload.block >= fn.num_blocks || (words[ret] & 0xffc003ffu) != 0xf94003e0u ||
      reload.mem_flags || reload.mem_bytes != 8u) return kNoVal;
  const uint32_t slot = (words[ret] >> 10u) & 4095u;
  if (slot < 2u || slot >= units) return kNoVal;

  uint32_t initializer = kNoVal, store = kNoVal;
  uint32_t resize = kNoVal;
  uint32_t incoming = 0u, written = 0u;
  uint32_t external = 0u, calls = 0u;
  bool prefix = true, extended = false;
  for (uint32_t k = 2u; k < n - 2u; ++k) {
    const auto& d = fn.dec[k];
    const auto w = words[k], b = fn.insn_to_blk[k];
    if (b >= fn.num_blocks || !fn.cfg.reachable_mask[b]) return kNoVal;
    prefix &= !b && d.kind == DEC_MEM_STORE && d.rn == 31u;
    switch (d.kind) {
      case DEC_MEM_LOAD:
      case DEC_MEM_STORE: {
        // Unsigned immediate addressing only, without base writeback.
        if ((w & 0x3f000000u) != 0x39000000u || d.rd == 29u || d.rn == 29u)
          return kNoVal;
        const bool write = d.kind == DEC_MEM_STORE;
        if (d.rn != 31u) {
          if (write) ++external;
          break;
        }
        const uint32_t width = 1u << (w >> 30u);
        const uint32_t off = ((w >> 10u) & 4095u) * width;
        if (off < 16u || off + width > units * 8u) return kNoVal;
        // A naturally aligned access never straddles two eight-byte slots.
        const uint32_t bit = 1u << (off / 8u);
        if (write) {
          if (prefix && width == 8u && d.rd < 8u && !(written & bit)) incoming |= bit;
          else incoming &= ~bit;
          written |= bit;
        }
        if (off / 8u != slot) break;
        if (width != 8u) return kNoVal;
        if (write) {
          if (d.rd == 31u && !b && initializer == kNoVal) {
            initializer = k;
          } else if (!d.rd && k > fn.blk_start[b] && fn.dec[k - 1u].kind == DEC_BL) {
            if (store == kNoVal) {
              store = k;
              if (initializer == kNoVal) initializer = k;
            } else if (resize == kNoVal && initializer == store && !fn.insn_to_blk[store]) {
              // A unique fresh allocation in non-reentrant entry dominates
              // every use. The second definition must resize this same slot.
              resize = k;
            } else return kNoVal;
          } else return kNoVal;
        } else if (initializer == kNoVal || !fn.dominates(fn.insn_to_blk[initializer], b)) {
          return kNoVal;
        }
        break;
      }
      case DEC_BL:
        ++calls;
        break;
      case DEC_ADD_IMM:
      case DEC_SUB_IMM:
        // An ADD from SP can export the slot address. Rd=31 without
        // flag-setting writes SP, while CMP merely updates flags.
        if (d.rn == 31u || (!(w & (1u << 29u)) && d.rd == 31u) || d.rn == 29u)
          return kNoVal;
        break;
      case DEC_ADD_REG:
      case DEC_SUB_REG:
      case DEC_LOGIC_REG:
        if (d.rm == 29u || d.rn == 29u) return kNoVal;
        break;
      case DEC_SBFM:
      case DEC_UBFM:
        if (d.rn == 29u) return kNoVal;
        break;
      // REG-FRESH-SPILL. MUL and SDIV read only GP operands, never SP.
      // Disallow the frame register even as the fourth input of MADD.
      case DEC_MADD:
      case DEC_MSUB:
      case DEC_SDIV:
      case DEC_UDIV:
      case DEC_COND_SEL:
        extended = true;
        if (!fresh_scratch || d.rn == 29u || d.rm == 29u || d.ra == 29u) return kNoVal;
        break;
      case DEC_MOVZ:
      case DEC_MOVN:
      case DEC_B:
      case DEC_B_COND:
      case DEC_CBZ:
      case DEC_CBNZ:
      case DEC_NOP:
        break;
      default: return kNoVal;
    }
  }
  if (store == kNoVal || calls != table.count || !names || !lens) return kNoVal;
  if (extended && (initializer != store || resize != kNoVal || fn.insn_to_blk[store])) return kNoVal;
  // A BL on a path that never reaches this reload cannot type it.
  // Check both definitions against this reverse reachability set.
  // REG-SSA-LIBRARY-SPILL-ALIAS (test_forwarded_string_inputs).
  // Count paths with at least one edge so membership of the start
  // block distinguishes a backedge from straight-line instruction order.
  auto predecessors = [&](uint32_t start, uint64_t& seen) {
    if (start >= fn.num_blocks || fn.num_blocks > 64u) return false;
    uint64_t pending = 1ULL << start;
    while (pending) {
      const auto b = static_cast<uint32_t>(__builtin_ctzll(pending));
      pending &= pending - 1u;
      for (uint32_t p = fn.pred_off[b]; p < fn.pred_off[b + 1u]; ++p) {
        const auto pred = static_cast<uint32_t>(fn.pred_src[p]);
        if (pred >= fn.num_blocks) return false;
        if (!fn.cfg.reachable_mask[pred]) continue;
        const uint64_t bit = 1ULL << pred;
        pending |= bit & ~seen;
        seen |= bit;
      }
    }
    return true;
  };
  uint64_t visited = 0u, reaches_load = 0u;
  if (!predecessors(reload.block, visited)) return kNoVal;
  visited |= 1ULL << reload.block;
  if (protected_load && (index(*protected_load) == kNoVal ||
                         !predecessors(protected_load->block, reaches_load))) return kNoVal;
  if (!(visited & (1ULL << fn.insn_to_blk[store])) ||
      (fn.insn_to_blk[store] == reload.block && store >= ret)) return kNoVal;
  const auto carrier = [&](uint32_t id) {
    const auto& v = fn.insts[id];
    const auto ty = types.type_of(id);
    return !v.dead && v.width == 64u && v.reg_class == REG_CLASS_GP &&
           types.source_of(id) <= TypeSource::INFERRED &&
           (ty.is_unknown() || ((ty.kind == TypeKind::INT_N || ty.kind == TypeKind::UINT_N) &&
                                ty.bit_width == 64u));
  };
  // REG-SPILL-RESIZE: a different slot or a truncated W0 is not the
  // current object. Check both the physical LDR and the ABI-bound SSA use.
  const auto argument_slot = [&](const SsaCallSite& site, uint32_t k) {
    const auto& call = fn.insts[site.call_inst_id];
    if (!site.arg_count) return kNoVal;
    const auto id = site.arg_value_ids[0];
    if (!k || k <= fn.blk_start[call.block] || !fn.call_args ||
        !call.call_arg_cnt || call.call_arg_off >= fn.num_call_args ||
        id >= fn.num_insts || id != fn.call_args[call.call_arg_off] ||
        (words[k - 1u] & 0xffc003ffu) != 0xf94003e0u) return kNoVal;
    const auto& load = fn.insts[id];
    if (load.op != OP_MEM_LOAD || load.mem_flags || load.mem_bytes != 8u ||
        !carrier(id) || index(load) != k - 1u) return kNoVal;
    return (words[k - 1u] >> 10u) & 4095u;
  };
  uint32_t allocation = kNoVal, resized = kNoVal, temporary = kNoVal;
  uint32_t temp_store = kNoVal, temp_slot = kNoVal, freed_slot = kNoVal;
  uint32_t duplicate_site = kNoVal, release = kNoVal;
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    // REG-ALLOCATOR-SPILL: a recursive BL can share a library name.
    // Verify the actual return binding for every call before trusting it.
    if (!site.target || site.target - fn.base_addr < 4u * n || !names[i] ||
        site.abi.call_target != site.target ||
        site.call_inst_id >= fn.num_insts || !site.library_proto || !site.has_arg_proto() ||
        site.is_variadic || site.proto_inferred || site.callee_inferred || site.partial ||
        site.abi.partial || site.abi.ret.partial || site.abi.fp_ret_mask ||
        site.arg_count > 8u || site.abi.uses_x8_sret) return kNoVal;
    for (uint32_t j = 0; j < site.arg_count; ++j) {
      const auto& a = site.abi.args[j];
      if (a.reg_count != 1u || a.regs[0].bank != hex::abi::RegBank::GP ||
          a.regs[0].index != j) return kNoVal;
    }
    const auto& call = fn.insts[site.call_inst_id];
    const auto k = index(call);
    if (call.op != OP_CALL || call.dead || site.target != call.imm || k == kNoVal ||
        fn.dec[k].kind != DEC_BL || fn.dec[k].target_addr != site.target ||
        call.block != fn.insn_to_blk[k]) return kNoVal;
    const hex::StringView name{names[i], lens[i]};
    if (name == "free") {
      // Only a distinct, private temporary may be released. Require its
      // release immediately before the final reload, with no back edge.
      if (resize == kNoVal || freed_slot != kNoVal || k + 1u != ret ||
          call.block != fn.insn_to_blk[n - 1u] || site.ret_value_count ||
          site.abi.gp_ret_mask || site.abi.ret.kind != hex::decomp::ir::CallReturnKind::VOID ||
          !verified(site, name)) return kNoVal;
      release = k;
      freed_slot = argument_slot(site, k);
      if (freed_slot == kNoVal || freed_slot == slot) return kNoVal;
      continue;
    }
    if (site.ret_value_count != 1u || site.ret_value_ids[0] != site.call_inst_id ||
        site.abi.gp_ret_mask != 1u) return kNoVal;
    const bool fresh = name == "malloc" || name == "calloc" || name == "aligned_alloc";
    if (k + 1u == store) {
      if ((extended || resize != kNoVal) && !fresh) return kNoVal;
      allocation = site.call_inst_id;
      continue;
    }
    if (!verified(site, name)) return kNoVal;
    if (k + 1u == resize) {
      if (name != "realloc" || !carrier(site.call_inst_id) || argument_slot(site, k) != slot ||
          !(visited & (1ULL << call.block)) || (call.block == reload.block && resize >= ret))
        return kNoVal;
      resized = site.call_inst_id;
    } else if (resize != kNoVal && fresh && !call.block && temporary == kNoVal &&
               k + 1u < fn.blk_end[0] && (words[k + 1u] & 0xffc003ffu) == 0xf90003e0u) {
      if (!carrier(site.call_inst_id)) return kNoVal;
      temporary = site.call_inst_id;
      temp_store = k + 1u;
      temp_slot = (words[temp_store] >> 10u) & 4095u;
    } else if (resize != kNoVal && (name == "strdup" || name == "strndup") &&
               duplicate_site == kNoVal && carrier(site.call_inst_id)) {
      duplicate_site = i;
    } else if (name != "strlen" && name != "strcmp" && name != "strncmp" && name != "memcmp" &&
               name != "strchr" && name != "strrchr" && name != "memchr" && name != "strstr") {
      return kNoVal;
    }
  }
  if (allocation == kNoVal || !carrier(allocation) || (resize != kNoVal && resized == kNoVal) ||
      temp_slot != freed_slot) return kNoVal;
  if (temp_slot != kNoVal) {
    // Partial overwrites, even by a W store in the upper half, invalidate
    // the identity used by free and by every temporary-buffer write.
    for (uint32_t k = 2u; k < n - 2u; ++k) {
      const auto& d = fn.dec[k];
      if (d.kind != DEC_MEM_STORE && d.kind != DEC_MEM_LOAD) continue;
      // REG-SPILL-LIFETIME (test_nullable_allocator_returns). After
      // free even X19 may still hold a stale temporary. Only unrelated
      // frame reloads can be justified during the final restoration.
      if (k > release && (d.rn != 31u || d.kind != DEC_MEM_LOAD)) return kNoVal;
      if (d.rn != 31u) continue;
      const auto bytes = 1u << (words[k] >> 30u);
      if ((((words[k] >> 10u) & 4095u) * bytes) / 8u != temp_slot) continue;
      if (bytes != 8u || k < temp_store || k >= release || (d.kind == DEC_MEM_STORE && k != temp_store))
        return kNoVal;
    }
  }

  // A non-frame write can only be through an untouched incoming pointer
  // spill or through a proven allocation. Unresolved store bases invalidate
  // the proof even if the returned load itself looks like a clean spill.
  SpillWrites proven;
  uint32_t saved = kNoVal;
  bool temp_matched = temporary == kNoVal;
  uint32_t writes = 0u, pointer_store = kNoVal, pointer_base = kNoVal;
  for (uint32_t i = 0; i < fn.num_insts; ++i) {
    const auto& v = fn.insts[i];
    if (v.dead || v.op != OP_MEM_STORE) continue;
    const auto k = index(v);
    if (k == kNoVal) return kNoVal;
    if (k == store && v.src1 == allocation && v.mem_bytes == 8u && !v.mem_flags) saved = i;
    if (k == initializer && k != store && v.mem_bytes == 8u && !v.mem_flags &&
        v.src1 < fn.num_insts && fn.insts[v.src1].op == OP_CONST && !fn.insts[v.src1].imm)
      proven.zero = i;
    if (k == resize && v.src1 == resized && v.mem_bytes == 8u && !v.mem_flags) proven.resize = i;
    if (k == temp_store && v.src1 == temporary && v.mem_bytes == 8u && !v.mem_flags) temp_matched = true;
    if (fn.dec[k].rn == 31u) continue;
    if (!external || v.src0 >= fn.num_insts) return kNoVal;
    --external;
    const auto& addr = fn.insts[v.src0];
    // REG-ALLOCATOR-SPILL (indexed, bypass). A W addition or shift
    // can truncate the address. A zero initializer reaching the reload
    // does not establish that an allocation supplied the store base.
    const bool indexed = addr.op == OP_ADD;
    if (addr.dead || addr.width != 64u || addr.reg_class != REG_CLASS_GP) return kNoVal;
    uint32_t base_id = v.src0;
    bool scaled = false, pointer_index = false;
    if (indexed) {
      if (addr.src0 >= fn.num_insts || addr.src1 >= fn.num_insts) return kNoVal;
      const bool swap = fn.insts[addr.src1].op == OP_MEM_LOAD &&
                        fn.insts[addr.src1].mem_bytes == 8u;
      const auto& shift = fn.insts[swap ? addr.src0 : addr.src1];
      if (shift.dead || shift.width != 64u || shift.reg_class != REG_CLASS_GP) return kNoVal;
      scaled = shift.op == OP_SHL;
      pointer_index = scaled && shift.src1 < fn.num_insts && fn.insts[shift.src1].op == OP_CONST &&
                      fn.insts[shift.src1].imm == 3u;
      // Only the separate byte buffer admits a sign-extended byte index.
      if (!scaled && !(temp_slot != kNoVal && v.mem_bytes == 1u &&
          ((shift.op == OP_SEXT && shift.imm == 32u) ||
           (shift.op == OP_MEM_LOAD && shift.mem_bytes == 4u && shift.mem_flags == IR_MEM_SIGNED &&
            index(shift) != kNoVal && (words[index(shift)] & 0xffc003e0u) == 0xb98003e0u))))
        return kNoVal;
      base_id = swap ? addr.src1 : addr.src0;
    }
    const auto& base = fn.insts[base_id];
    const auto j = index(base);
    if (base.op != OP_MEM_LOAD || base.dead || base.width != 64u || base.mem_bytes != 8u ||
        base.mem_flags || base.reg_class != REG_CLASS_GP || j == kNoVal ||
        (words[j] & 0xffc003e0u) != 0xf94003e0u) return kNoVal;
    const uint32_t src = (words[j] >> 10u) & 4095u;
    // X3 can point at the caller's saved X2. A store through that
    // incoming pointer is harmless to an earlier string reload only
    // when no path (including a subsequent iteration) can read it again.
    // Require an allocation destination for all potentially reaching writes.
    if (protected_load && src != slot) {
      const auto b = fn.insn_to_blk[k];
      if (b >= fn.num_blocks || (reaches_load & (1ULL << b)) ||
          (b == protected_load->block && k < index(*protected_load))) return kNoVal;
    }
    if (src == slot) {
      const auto owner = fn.insn_to_blk[store];
      if ((indexed && !scaled) || !fn.dominates(owner, base.block) ||
          (owner == base.block && store >= j)) return kNoVal;
      // No pre-resize alias can supply a store to the replacement object.
      if (resize != kNoVal && (base.block != v.block || j >= k || (j < resize && resize < k)))
        return kNoVal;
      ++writes;
      if (duplicate_site != kNoVal && v.src1 == table.sites[duplicate_site].call_inst_id &&
          pointer_index && addr.use_count == 1u && v.mem_bytes == 8u && !v.mem_flags &&
          (words[k] & 0xfffffc1fu) == 0xf9000000u && index(fn.insts[v.src1]) + 1u == k &&
          fn.insts[v.src1].block == v.block) {
        pointer_store = i;
        pointer_base = base_id;
      }
    } else if (src == temp_slot) {
      if (j <= temp_store || v.mem_bytes != 1u || v.mem_flags) return kNoVal;
    } else {
      // REG-AAPCS64-PRIVATE-FRAME (test_nullable_allocator_returns).
      // AAPCS64 §6.2.2 has no red zone. With no SP/FP escape, *out_size
      // in he-001-O0, he-006-O0 and he-007-O0 cannot alias this private
      // frame when its address is an untouched, unindexed argument.
      if (indexed || src >= units || !(incoming & (1u << src))) return kNoVal;
    }
    proven.preserved[k / 64u] |= 1ULL << (k % 64u);
  }
  if (saved == kNoVal || (resize != kNoVal && proven.resize == kNoVal) || !temp_matched || external)
    return kNoVal;
  // The library-input query separately protects its own reload above.
  // Every return query must check the memory token, including NULL arms.
  if (!protected_load && (!fresh_scratch ||
      !reaches_fresh_spill(fn, reload, saved, words, slot, *fresh_scratch, proven))) return kNoVal;
  if (!element || writes != 1u || pointer_store == kNoVal || resize == kNoVal) return allocation;

  // REG-SPILL-BASE-USE (test_nullable_allocator_returns). Match each
  // physical reload to a proven role. A conflicting dereference through
  // the very same loaded X1 does not increase the number of slot reads.
  const auto base_word = index(fn.insts[pointer_base]);
  const auto resize_input = resize - 2u;  // LDR X0, slot; BL realloc; STR X0, slot
  if (base_word == resize_input || base_word == ret || resize_input == ret ||
      reload.use_count != 1u) return allocation;
  for (uint32_t k = 2u; k < n - 2u; ++k) {
    if (fn.dec[k].kind == DEC_MEM_LOAD && fn.dec[k].rn == 31u &&
        ((words[k] >> 10u) & 4095u) == slot &&
        k != ret && k != base_word && k != resize_input) return allocation;
  }
  // REG-SPILL-BASE-USE: LDR W10, [X8] may disappear from live SSA
  // when a subsequent BL clobbers W10. Check the decoded register too.
  const auto reg = fn.dec[base_word].rd;
  const auto end = fn.blk_end[fn.insn_to_blk[base_word]];
  if (end > n || reg >= 31u) return allocation;
  for (uint32_t k = base_word + 1u; k < end; ++k) {
    const auto& d = fn.dec[k];
    if (d.kind == DEC_MEM_LOAD && d.rn == reg) return allocation;
    if (dec_insn_may_write_gp_reg(d, reg)) break;
  }
  // use_count includes snapshots of unused GP registers (e.g. X1 at
  // strdup(X0)). Only fully bound call arguments constitute actual uses.
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    for (uint32_t j = 0; j < site.arg_count; ++j)
      if (site.arg_value_ids[j] == pointer_base) return allocation;
  }
  for (uint32_t i = 0; i < fn.num_insts; ++i) {
    const auto& use = fn.insts[i];
    if (use.dead || use.op == OP_CALL || i == fn.insts[pointer_store].src0) continue;
    if (use.src0 == pointer_base || use.src1 == pointer_base || use.src2 == pointer_base)
      return allocation;
    if (use.op != OP_PHI) continue;
    if (!fn.phi_args || use.phi_off > fn.num_phi_args ||
        use.phi_cnt > fn.num_phi_args - use.phi_off) return allocation;
    for (uint32_t j = 0; j < use.phi_cnt; ++j)
      if (fn.phi_args[use.phi_off + j].val == pointer_base) return allocation;
  }
  for (uint32_t b = 0; b < fn.num_blocks; ++b)
    if (fn.terms[b].val == pointer_base) return allocation;
  *element = {pointer_store, duplicate_site};
  return allocation;
}

// Follow all return values through full-width copies and PHIs to one
// origin and optional literal zero. Neither a cycle nor NULL alone is
// evidence. The caller must still establish the allocator prototype.
inline uint32_t allocation_return_root(const SsaFunction& fn, const IrTypeMap& types,
                                       const uint32_t* words, const SsaCallAbiTable& table,
                                       bool& saw_null) {
  if (!words || !fn.num_blocks || !fn.cfg.reachable_mask || !fn.terms || !fn.insts || !fn.dec ||
      !fn.blk_start || !fn.blk_end || !table.sites || !fn.pred_off || !fn.pred_src || fn.inst_overflow || fn.irreducible_cfg ||
      fn.num_blocks > 64u || fn.word_count > 1024u || fn.num_phi_args > 4096u ||
      fn.ret_width != 64u || fn.ret_is_fp || fn.ret_abi_ambiguous ||
      fn.ret_gp_x1 != kNoVal || fn.hfa_count) return kNoVal;
  uint32_t work[64];
  uint32_t count = 0u;
  const auto enqueue = [&](uint32_t id) {
    if (id >= fn.num_insts) return false;
    for (uint32_t i = 0; i < count; ++i) if (work[i] == id) return true;
    if (count == 64u) return false;
    work[count++] = id;
    return true;
  };
  for (uint32_t b = 0; b < fn.num_blocks; ++b) {
    if (fn.cfg.reachable_mask[b] && fn.terms[b].op == TERM_RET &&
        !enqueue(fn.terms[b].val)) return kNoVal;
  }
  saw_null = false;
  uint32_t root = kNoVal;
  for (uint32_t i = 0; i < count; ++i) {
    const auto id = work[i];
    const auto& v = fn.insts[id];
    if (v.dead || v.width != 64u || v.reg_class != REG_CLASS_GP ||
        types.source_of(id) > TypeSource::INFERRED) return kNoVal;
    const auto ty = types.type_of(id);
    // The type solver may have selected a register-sized integer carrier.
    // A named pointer or a conflicting narrower type is not such a carrier.
    if (!ty.is_unknown() && !((ty.kind == TypeKind::INT_N || ty.kind == TypeKind::UINT_N) &&
                              ty.bit_width == 64u)) return kNoVal;
    if (v.op == OP_CONST && !v.imm) {
      saw_null = true;
    } else if ((v.op == OP_CALL || v.op == OP_MEM_LOAD) && root == kNoVal) {
      root = id;
    } else if (v.op == OP_COPY) {
      if (!enqueue(v.src0)) return kNoVal;
    } else if (v.op == OP_PHI && fn.phi_args && v.phi_cnt &&
               v.phi_off <= fn.num_phi_args && v.phi_cnt <= fn.num_phi_args - v.phi_off) {
      for (uint32_t j = 0; j < v.phi_cnt; ++j)
        if (!enqueue(fn.phi_args[v.phi_off + j].val)) return kNoVal;
    } else {
      return kNoVal;
    }
  }
  if (root == kNoVal || !nullable_register_flow(fn, words, fn.insts[root], saw_null)) return kNoVal;
  return root;
}

}  // namespace hex::decompiler::ir::detail
