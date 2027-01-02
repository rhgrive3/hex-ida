#pragma once

#include "ir_decompile.hpp"
#include "ir_nullable_allocator_return.hpp"

namespace hex::decompiler::ir::detail {

// REG-ADDRESS-COUNTERS (test_address_flow). Keep the single register
// demand per exit for identity proofs. A nested counter may demand X4
// and X7 at the same exit. Validate both independently, once per pair.
// Only first-use queries cut paths that have passed the witness.
template <bool Multiple = false, typename Walk>
bool trace_input_register(const SsaFunction& fn, const IrInst& use, uint8_t slot,
                          bool first_use, Walk walk) {
  if (fn.num_blocks > 64u || slot >= 31u) return false;
  uint32_t demand[64]{}, queued[64]{};
  uint64_t pending = 0;
  auto trace = [&](uint32_t b, uint32_t end, uint8_t reg) {
    if (fn.blk_start[b] > end || end > fn.blk_end[b] || end > fn.word_count) return false;
    bool done = false;
    if (!walk(b, end, reg, done)) return false;
    if (done) return true;
    bool pred = false;
    for (uint32_t j = fn.pred_off[b]; j < fn.pred_off[b + 1u]; ++j) {
      const auto p = static_cast<uint32_t>(fn.pred_src[j]);
      if (p >= fn.num_blocks) return false;
      if (!fn.cfg.reachable_mask[p]) continue;
      pred = true;
      if (first_use && fn.dominates(use.block, p)) continue;
      if (reg >= 31u) return false;
      const auto bit = 1u << reg;
      if (!Multiple && demand[p] && demand[p] != bit) return false;
      if (!(demand[p] & bit)) {
        demand[p] |= bit;
        queued[p] |= bit;
        pending |= 1ULL << p;
      }
    }
    return pred;
  };
  const auto offset = use.pc - fn.base_addr;
  if (use.block >= fn.num_blocks || offset % 4u || offset / 4u >= fn.word_count) return false;
  const auto pc = static_cast<uint32_t>(offset / 4u);
  if (pc >= fn.blk_end[use.block] || !trace(use.block, pc, slot)) return false;
  while (pending) {
    const uint32_t b = __builtin_ctzll(pending);
    pending &= pending - 1u;
    auto regs = queued[b];
    queued[b] = 0u;
    while (regs) {
      if (!trace(b, fn.blk_end[b], __builtin_ctz(regs))) return false;
      regs &= regs - 1u;
    }
  }
  return true;
}

// REG-SSA-LIBRARY-INPUT (test_forwarded_string_inputs). MOV W19,W2
// followed by MOV X1,X19 loses the high half of X2. SSA can elide a
// register move, so check the reaching machine definition independently.
// Demand one register at each predecessor exit. An incompatible second
// demand, including one arriving over a backedge, vetoes this projection.
inline bool reaches_library_argument(const SsaFunction& fn, const uint32_t* words,
                                      const IrInst& call, uint8_t slot, uint8_t input) {
  const auto pc = (call.pc - fn.base_addr) / 4u;
  if (pc >= fn.word_count || fn.dec[pc].kind != DEC_BL || fn.dec[pc].target_addr != call.imm) return false;
  bool entry = false;
  auto trace = [&](uint32_t b, uint32_t end, uint8_t& reg, bool& done) {
    const uint32_t begin = fn.blk_start[b];
    for (uint32_t k = end; k > begin; --k) {
      const auto& d = fn.dec[k - 1u];
      if (d.kind == DEC_INVALID) return false;
      if (!dec_insn_may_write_gp_reg(d, reg)) continue;
      const uint32_t w = words[k - 1u];
      if ((w & 0xffe0ffffu) != (0xaa0003e0u | reg)) return false;
      reg = static_cast<uint8_t>((w >> 16u) & 31u);
      if (reg == 31u) return false;
    }
    if (!b) {
      done = entry = true;
      return reg == input;
    }
    return true;
  };
  return trace_input_register(fn, call, slot, false, trace) && entry;
}

// Shared with the private-spill proof below. Use only with a verified
// library binding. Constness alone cannot rule out a callback or write.
inline bool returns_interior(hex::StringView name) {
  return name == "strstr" || name == "strchr" || name == "strrchr" || name == "memchr";
}
inline bool reads_only_input(hex::StringView name) {
  return returns_interior(name) || name == "strlen" || name == "strcmp" || name == "strncmp" ||
         name == "memcmp";
}

// REG-ADDRESS-INPUT (test_address_inputs). STR X0,[SP,#24] followed
// by LDR X0,[SP,#24] can supply an argument even if the slot is also
// used later. Inspect the actual prefix up to the load. An overlapping
// STR WZR,[SP,#28], a possible alias, or an opaque call kills the proof.
inline uint32_t entry_spill_input(const SsaFunction& fn, const uint32_t* words, uint32_t load,
                                  const SsaCallAbiTable& table, uint32_t readonly_calls, uint32_t& save) {
  if (load < 3u || load >= fn.blk_end[0] || (words[0] & 0xffc07fffu) != 0xa9807bfdu ||
      words[1] != 0x910003fdu || (words[load] & 0xffc003e0u) != 0xf94003e0u) return kNoVal;
  const uint32_t slots = 128u - ((words[0] >> 15u) & 127u);
  const uint32_t slot = (words[load] >> 10u) & 4095u;
  if (slots > 32u || (slots & 1u) || slot < 2u || slot >= slots) return kNoVal;
  uint32_t input = kNoVal;
  for (uint32_t k = 2u; k < load; ++k) {
    const auto w = words[k];
    if (fn.dec[k].kind == DEC_NOP) continue;
    if (input != kNoVal) {
      // The saved register may be reused after its store. Another
      // verified reader of a disjoint slot cannot replace this save.
      if ((w & 0xffc003e0u) == 0xf94003e0u || fn.dec[k].kind == DEC_ADRP ||
          (fn.dec[k].kind == DEC_ADD_IMM && fn.dec[k].rd != 31u && fn.dec[k].rn != 31u)) continue;
      if (fn.dec[k].kind == DEC_BL) {
        bool verified = false;
        for (uint32_t i = 0; i < table.count; ++i)
          if ((readonly_calls & (1u << i)) && fn.insts[table.sites[i].call_inst_id].pc == fn.dec[k].pc &&
              table.sites[i].target == fn.dec[k].target_addr) verified = true;
        if (verified) continue;
      }
    }
    if ((w & 0x3fc003e0u) != 0x390003e0u) return kNoVal; // unsigned-offset GP STR to SP
    const uint32_t size = 1u << (w >> 30u);
    if ((((w >> 10u) & 4095u) * size) / 8u != slot) continue;
    if (size != 8u || input != kNoVal || (w & 31u) >= 8u) return kNoVal;
    input = w & 31u;
    save = k;
  }
  return input;
}

// REG-ADDRESS-INPUT (test_address_inputs). A cursor can be advanced
// differently at several latches. Its first access still identifies
// the base: walk every path *to the first execution* of the access.
// A predecessor dominated by the access block has already executed it.
// For [Xn,Xm,LSL #k] demand a zero initial index by the same proof;
// without that, either input could be an integer displacement.
inline uint32_t initial_address_register(const SsaFunction& fn, const uint32_t* words,
                                         const IrInst& use, uint8_t slot, bool index,
                                         uint32_t& budget) {
  uint32_t origin = kNoVal;
  auto merge = [&](uint32_t value) {
    if (origin != kNoVal && origin != value) return false;
    origin = value;
    return true;
  };
  auto trace = [&](uint32_t b, uint32_t end, uint8_t& reg, bool& done) {
    for (uint32_t k = end; k > fn.blk_start[b]; --k) {
      if (!budget) return false;
      --budget;
      const auto& d = fn.dec[k - 1u];
      if (d.kind == DEC_INVALID) return false;
      if (!dec_insn_may_write_gp_reg(d, reg)) continue;
      const uint32_t w = words[k - 1u];
      if (index && d.kind == DEC_MOVZ && !d.imm_u) {
        done = true;
        return merge(0u);
      }
      if ((w & 0xffe0ffffu) == (0xaa0003e0u | reg)) {
        reg = (w >> 16u) & 31u;
      } else if (!index && (w & 0xffc0001fu) == (0x91000000u | reg)) {
        reg = d.rn; // ADD Xd,Xn,#byte_offset
      } else {
        return false;
      }
      if (reg == 31u) return false;
    }
    if (b) return true;
    done = true;
    return !index && reg < 8u && merge(reg);
  };
  return trace_input_register(fn, use, slot, true, trace) ? origin : kNoVal;
}

// REG-ADDRESS-FLOW (test_address_flow). A zero/one-based counter may
// be incremented on either latch before reaching the other store. Unlike
// the first-use proof, follow *all* backedges. An incoming X4, a reload,
// or a clobber on any edge could supply a second base. Only MOVZ seeds,
// copies and immediate increments can close this finite register graph.
inline bool counter_index(const SsaFunction& fn, const uint32_t* words, const IrInst& use,
                          uint8_t slot, uint32_t& budget) {
  bool seeded = false;
  auto trace = [&](uint32_t b, uint32_t end, uint8_t& reg, bool& done) {
    for (uint32_t k = end; k > fn.blk_start[b]; --k) {
      if (!budget) return false;
      --budget;
      const auto& d = fn.dec[k - 1u];
      if (d.kind == DEC_INVALID) return false;
      if (!dec_insn_may_write_gp_reg(d, reg)) continue;
      const uint32_t w = words[k - 1u];
      if ((w & 0x7fffffdfu) == (0x52800000u | reg)) {
        done = seeded = true;
        return true;
      }
      if ((w & 0x7fe0ffffu) == (0x2a0003e0u | reg)) reg = d.rm;
      else if ((w & 0x7fc0001fu) == (0x11000000u | reg) ||
               (w & 0xfffffc1fu) == (0x93407c00u | reg)) reg = d.rn;
      else return false;
      if (reg >= 31u) return false;
    }
    return b != 0u;
  };
  return trace_input_register<true>(fn, use, slot, false, trace) && seeded;
}

// REG-ADDRESS-FLOW (test_address_flow). strlen(base + (int32_t)i)
// constrains the full-width base only. Two wide addends are ambiguous.
// Require the actual ADD destination to reach BL without even an elided
// MOV W0,W0. Check the ADD source independently against the SSA input.
inline uint32_t slice_input(const SsaFunction& fn, const uint32_t* words, const IrInst& call,
                            const IrInst& add, uint8_t reg, uint32_t& budget) {
  const auto k = (add.pc - fn.base_addr) / 4u, bl = (call.pc - fn.base_addr) / 4u;
  if (add.dead || add.width != 64u || add.block != call.block || k >= bl || bl >= fn.word_count ||
      fn.dec[bl].kind != DEC_BL || fn.dec[bl].target_addr != call.imm || fn.dec[k].rd != reg ||
      add.src0 >= fn.num_insts || (words[k] & 0xffe06000u) != 0x8b204000u) return kNoVal;
  const auto& p = fn.insts[add.src0];
  if (p.op != OP_PARAM || p.reg_class != REG_CLASS_GP || p.imm >= 8u) return kNoVal;
  for (uint32_t i = k + 1u; i < bl; ++i) {
    if (!budget || fn.dec[i].kind == DEC_INVALID || dec_insn_may_write_gp_reg(fn.dec[i], reg)) return kNoVal;
    --budget;
  }
  const auto input = initial_address_register(fn, words, add, fn.dec[k].rn, false, budget);
  return input == p.imm ? input : kNoVal;
}

// REG-ADDRESS-FLOW (test_address_flow). A leaf may allocate the frame
// with SUB SP rather than a pre-indexed STP. The entry-relative interval
// used for competing reads must be computed from the matching prologue.
inline uint32_t input_frame_slots(uint32_t w) {
  if ((w & 0xffc003ffu) == 0xd10003ffu) return ((w >> 10u) & 4095u) / 8u;
  return 128u - ((w >> 15u) & 127u);
}

// REG-ADDRESS-FLOW (test_address_flow). An entry STR X0,[SP,#8] can
// reach a loop body through a header or a diamond. Check every path to
// the first reload. STR WZR,[SP,#12] or a possible alias before it kills
// the witness. A subsequent iteration is not evidence for the first.
inline uint32_t first_spill_input(const SsaFunction& fn, const uint32_t* words, const IrInst& load,
                                  uint32_t& save, uint32_t& budget) {
  const auto k = (load.pc - fn.base_addr) / 4u;
  if (load.dead || load.op != OP_MEM_LOAD || load.width != 64u || load.mem_bytes != 8u ||
      load.reg_class != REG_CLASS_GP || load.mem_flags || k >= fn.word_count ||
      (words[k] & 0xffc003e0u) != 0xf94003e0u) return kNoVal;
  const bool pair = (words[0] & 0xffc07fffu) == 0xa9807bfdu;
  if (pair ? (fn.blk_end[0] < 3u || words[1] != 0x910003fdu)
           : (words[0] & 0xffc03fffu) != 0xd10003ffu) return kNoVal;
  const uint32_t slots = input_frame_slots(words[0]), slot = (words[k] >> 10u) & 4095u;
  if (slots > 32u || (slots & 1u) || slot >= slots || (pair && slot < 2u)) return kNoVal;
  const uint32_t start = pair ? 2u : 1u;
  uint32_t input = kNoVal;
  auto trace = [&](uint32_t b, uint32_t end, uint8_t&, bool& done) {
    for (uint32_t i = end; i > fn.blk_start[b]; --i) {
      if (!budget) return false;
      --budget;
      const auto& d = fn.dec[i - 1u];
      const auto w = words[i - 1u];
      switch (d.kind) {
        case DEC_MEM_STORE: {
          if ((w & 0x3fc003e0u) != 0x390003e0u) return false;
          const uint32_t size = 1u << (w >> 30u);
          if ((((w >> 10u) & 4095u) * size) / 8u != slot) break;
          if (b || i <= start || size != 8u || d.rd >= 8u) return false;
          for (uint32_t j = start; j < i - 1u; ++j) {
            if (!budget || (words[j] & 0x3fc003e0u) != 0x390003e0u) return false;
            --budget;
          }
          save = i - 1u;
          input = d.rd;
          done = true;
          return true;
        }
        case DEC_MEM_LOAD:
          if (d.addr_mode != ADDR_UNSIGNED_OFFSET || d.rn != 31u) return false;
          break;
        case DEC_ADD_IMM: case DEC_SUB_IMM:
          if (d.rn == 31u || (d.rd == 31u && !(w & (1u << 29u)))) return false;
          break;
        case DEC_NOP: case DEC_MOVZ: case DEC_MOVN: case DEC_SBFM: case DEC_UBFM:
        case DEC_ADD_REG: case DEC_SUB_REG: case DEC_LOGIC_REG: case DEC_B:
        case DEC_B_COND: case DEC_CBZ: case DEC_CBNZ:
          break;
        default: return false;
      }
    }
    return b != 0u;
  };
  return trace_input_register(fn, load, 0u, true, trace) ? input : kNoVal;
}

// REG-ADDRESS-FLOW (test_address_flow). For a folded array address
// distinguish the X reload from an LDRSW index into elements at
// least as wide as the access. LSL of an arbitrary X register is not index evidence.
inline uint32_t array_spill_input(const SsaFunction& fn, const uint32_t* words, const IrInst& use,
                                  uint32_t& save, uint32_t& budget) {
  const auto k = (use.pc - fn.base_addr) / 4u;
  if (!k || k >= fn.word_count || use.src0 >= fn.num_insts || !use.mem_bytes ||
      fn.dec[k].addr_mode != ADDR_UNSIGNED_OFFSET || fn.dec[k].imm_s ||
      (use.op != OP_MEM_LOAD && use.op != OP_MEM_STORE)) return kNoVal;
  auto id = use.src0;
  const auto& addr = fn.insts[id];
  if (addr.op == OP_ADD) {
    if (k < 5u || k - 4u < fn.blk_start[use.block] || addr.src0 >= fn.num_insts ||
        addr.pc != fn.dec[k - 1u].pc || addr.width != 64u) return kNoVal;
    const auto& add = fn.dec[k - 1u];
    const uint32_t shift = 64u - ((words[k - 3u] >> 16u) & 63u);
    if ((words[k - 1u] & 0xffe0fc00u) != 0x8b000000u || add.rd != fn.dec[k].rn ||
        add.rm == add.rn || add.rm >= 31u || add.rn != fn.dec[k - 2u].rd ||
        (words[k - 4u] & 0xffc003ffu) != (0xb98003e0u | add.rm) ||
        !shift || shift > 4u || (1u << shift) < use.mem_bytes) return kNoVal;
    const uint32_t lsl = 0xd3400000u | ((64u - shift) << 16u) | ((63u - shift) << 10u) |
                         (add.rm << 5u) | add.rm;
    if (words[k - 3u] != lsl) return kNoVal;
    id = addr.src0;
    if (fn.insts[id].pc != fn.dec[k - 2u].pc) return kNoVal;
  } else if (addr.pc != fn.dec[k - 1u].pc || addr.block != use.block ||
             fn.dec[k - 1u].rd != fn.dec[k].rn) return kNoVal;
  return first_spill_input(fn, words, fn.insts[id], save, budget);
}

// REG-ADDRESS-ATOMIC (test_address_flow). LDXP and LDAXP read both
// lanes even if one destination is ZR. Ordinary pairs have separate IR.
inline uint32_t input_access_span(const IrInst& u) {
  const bool pair = (u.op == OP_ATOMIC_LOAD && (u.subop == ATOMIC_LDXP || u.subop == ATOMIC_LDAXP)) ||
                    (u.op == OP_ATOMIC_STORE && (u.subop == ATOMIC_STXP || u.subop == ATOMIC_STLXP));
  return pair ? 2u * u.mem_bytes : u.mem_bytes;
}

// REG-ADDRESS-RELOADED (test_address_flow). MOV X9,SP; STR X9,[SP,#24];
// LDR X9,[SP,#24]; LDR W9,[X9,#8] reads a save at SP+8. Record
// possible frame addresses only for vetoes, never as positive evidence.
// The private-spill proofs admit at most 32 aligned eight-byte slots.
inline bool track_frame_reloads(const SsaFunction& fn, uint32_t slots, SpOffsetTable& sp,
                                const SsaCallAbiTable& table, uint32_t readonly_calls, uint32_t search_calls,
                                int64_t above_saves) {
  if (!slots || slots > 32u || sp.entry_sp_id == kNoVal) return false;
  const int64_t bottom = -8 * static_cast<int64_t>(slots);
  uint32_t stores[32]{}, occupied = 0u;
  for (uint32_t i = 0; i < fn.num_insts; ++i) {
    const auto& u = fn.insts[i];
    if (u.dead) continue;
    // A store through X2 can reappear through an unrelated address.
    // Partial, atomic and ambiguous saves cannot establish a private slot.
    if (u.op == OP_MEM_STORE && sp.is_derived(u.src1)) {
      if (u.mem_bytes != 8u || u.mem_flags || !sp.has_offset(u.src1) || !sp.has_offset(u.src0))
        return false;
      const auto at = sp.offset_of(u.src0);
      if (at < bottom || at >= 0 || at % 8) return false;
      const uint32_t slot = (at - bottom) / 8;
      if (stores[slot]) return false;
      stores[slot] = i + 1u;
      occupied |= 1u << slot;
    }
  }

  // Extend this local table along exact full-width address calculations.
  // New entries only go from unrelated to a fixed possible offset. Revisit
  // out-of-order users, declining on unresolved edges or exhaustion.
  for (uint32_t pass = 0; pass < 16u; ++pass) {
    bool changed = false;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& u = fn.insts[i];
      if (u.dead || u.op == OP_CALL_CLOBBER) continue;
      if (u.op == OP_CALL) {
        if ((u.call_arg_cnt && !fn.call_args) || u.call_arg_off > fn.num_call_args ||
            u.call_arg_cnt > fn.num_call_args - u.call_arg_off) return false;
        // REG-ADDRESS-STACK-ARG (test_address_flow). STR X9,[SP] with
        // X9 = SP exposes the frame to a callee even with scalar GP args.
        bool needs_reader = occupied != 0u, searched = false;
        for (uint32_t k = 0; k < u.call_arg_cnt; ++k) {
          const auto id = fn.call_args[u.call_arg_off + k];
          if (!sp.is_derived(id)) continue;
          // REG-ADDRESS-UPPER-BUFFER (test_address_flow). strcmp(s, SP+32)
          // reads forward, clear of s at [SP+24, SP+32). Starting lower
          // can expose individual bytes of a save even without a local LDR.
          if (!sp.has_offset(id) || sp.offset_of(id) < above_saves) return false;
          needs_reader = true;
          searched |= !k;
        }
        if (needs_reader) {
          bool verified = false;
          for (uint32_t t = 0; t < table.count && t < 32u; ++t) {
            if (table.sites[t].call_inst_id != i) continue;
            verified = (readonly_calls & (1u << t)) != 0u;
            searched &= (search_calls & (1u << t)) != 0u;
            break;
          }
          if (!verified) return false;
        }
        // REG-FRAME-SEARCH (test_pointer_inputs). strchr(SP+32, c) may
        // return SP+40, and STURB W1,[X0,#-16] then reaches a save at
        // SP+24. The result is a frame address at an unknown offset:
        // testing it for NULL is harmless, while every dereference,
        // adjustment or further call below declines the spill proofs.
        if (searched && !sp.is_derived(i)) {
          sp.sp_derived[i] = 1u;
          changed = true;
        }
        continue;
      }
      if (u.op == OP_PHI) {
        if (!fn.phi_args || u.phi_off > fn.num_phi_args || u.phi_cnt > fn.num_phi_args - u.phi_off)
          return false;
        if (!sp.has_offset(i))
          for (uint32_t k = 0; k < u.phi_cnt; ++k)
            if (sp.is_derived(fn.phi_args[u.phi_off + k].val)) return false;
        continue;
      }
      const bool addr = sp.is_derived(u.src0);
      const bool other = sp.is_derived(u.src1) || sp.is_derived(u.src2);
      if (!addr && !other) continue;
      int64_t offset = 0;
      if (u.op == OP_MEM_LOAD || u.op == OP_MEM_STORE || u.op == OP_LOAD || ir_op_is_atomic(u.op)) {
        if (other && u.op != OP_MEM_STORE) return false;
        if (!occupied && !other) continue;
        if (!sp.has_offset(u.src0) || !u.mem_bytes) return false;
        const auto at = sp.offset_of(u.src0);
        if (other) {
          // Only the original frame-address saves are accounted for.
          // A reload saved again would require another alias analysis.
          if (at < bottom || at >= 0 || stores[(at - bottom) / 8] != i + 1u) return false;
          continue;
        }
        // Any overlapping access must be an exact GP reload. Partial
        // reads and other writes leave the loaded address ambiguous.
        int64_t end = 0;
        if (__builtin_add_overflow(at, input_access_span(u), &end)) return false;
        if (at >= 0 || end <= bottom) continue;
        const uint32_t first = at < bottom ? 0u : (at - bottom) / 8;
        const uint32_t last = end >= 0 ? slots - 1u : (end - 1 - bottom) / 8;
        if (!(occupied & (~0u << first) & (~0u >> (31u - last)))) continue;
        if (u.op != OP_MEM_LOAD || u.reg_class != REG_CLASS_GP || u.width != 64u ||
            u.mem_bytes != 8u || u.mem_flags || at % 8) return false;
        offset = sp.offset_of(fn.insts[stores[first] - 1u].src1);
      } else {
        // REG-ADDRESS-TRANSFER (test_address_flow). FMOV D0,X9 or DUP
        // V0.2D,X9 can copy an address beyond the GP offset lattice.
        if (sp.is_derived(i) || u.reg_class == REG_CLASS_FLAGS) continue;
        uint32_t base = u.src0;
        int64_t delta = 0;
        if (u.reg_class != REG_CLASS_GP || u.width != 64u ||
            (u.op != OP_COPY && !sp_addsub_shape(u, sp, &base, &delta)) ||
            !sp.has_offset(base) || __builtin_add_overflow(sp.offset_of(base), delta, &offset))
          return false;
      }
      if (!sp.is_derived(i)) {
        sp.sp_derived[i] = 1u;
        sp.state[i] = SP_CONST;
        sp.offset[i] = offset;
        changed = true;
      }
    }
    if (!changed) return true;
  }
  return false;
}

// REG-ADDRESS-INPUT (test_address_inputs). AND (X0 + 1), #7 is an
// integer use of X0 even through a join. Propagate conflicts backwards
// over *value* operands only. An address does not inherit the uses of
// the word read through it. A stored payload is not the store address.
struct AddressConflicts {
  uint64_t bits[64]{};

  bool has(uint32_t id) const {
    return id < 4096u && (bits[id / 64u] & (1ULL << (id % 64u)));
  }
  bool mark(uint32_t id) {
    if (id >= 4096u || has(id)) return false;
    bits[id / 64u] |= 1ULL << (id % 64u);
    return true;
  }

  bool propagate(hex::Arena& scratch, const SsaFunction& fn, const uint32_t* words,
                 const SsaCallAbiTable& table, uint32_t readonly_calls, uint32_t search_calls,
                 const uint32_t (&saves)[8],
                 uint32_t& candidate, uint32_t& flow_budget) {
    hex::ArenaScope scope(scratch);
    SpOffsetTable sp{};
    const auto slots = input_frame_slots(words[0]);
    uint32_t past_last_save = 0u;
    for (auto save : saves) {
      if (!save) continue;
      if (save >= fn.word_count) return false;
      const uint32_t slot = (words[save] >> 10u) & 4095u;
      if (slot >= slots) return false;
      if (slot >= past_last_save) past_last_save = slot + 1u;
    }
    if (past_last_save) {
      const int64_t above_saves = 8 * (static_cast<int64_t>(past_last_save) - slots);
      if (!compute_sp_offsets(scratch, scratch, fn.insts, fn.num_insts, fn.phi_args, fn.num_phi_args, &sp))
        return false;
      if (!track_frame_reloads(fn, slots, sp, table, readonly_calls, search_calls, above_saves)) {
        // An unknown frame alias vetoes spill proofs only. Do not use
        // any partial offsets or discard unrelated register witnesses.
        for (uint32_t r = 0; r < 8u; ++r)
          if (saves[r]) candidate &= ~(1u << r);
        if (!candidate) return false;
        sp = {};
      }
    }
    for (uint32_t b = 0; b < fn.num_blocks; ++b) {
      const auto& t = fn.terms[b];
      if (t.op != TERM_RET && !(t.op == TERM_COND_ZERO && t.width == 64u)) mark(t.val);
    }
    // REG-ADDRESS-FLOW (test_address_flow). A vectorization guard
    // compares dst - (src + 1) with a byte count. It is evidence about
    // neither base. Allow it only for independently witnessed inputs and
    // a single 64-bit comparison use. Returning the difference, masking
    // it, or replacing dst with an unproved integer must still veto src.
    AddressConflicts compared;
    auto witnessed = [&](uint32_t id) {
      if (id >= fn.num_insts) return false;
      const auto& p = fn.insts[id];
      return p.op == OP_PARAM && p.reg_class == REG_CLASS_GP && p.imm < 8u &&
             (candidate & (1u << p.imm)) != 0u;
    };
    auto word = [&](uint32_t id) {
      if (id >= fn.num_insts) return false;
      const auto& v = fn.insts[id];
      return v.width == 32u || ((v.op == OP_SEXT || v.op == OP_ZEXT) && v.imm == 32u);
    };
    // REG-ADDRESS-FLOW. The tested gap may start at src + (i << 2).
    // Track only offsets derived from word values and constants. Never
    // treat an arbitrary X register as an index in an overlap check.
    AddressConflicts offsets;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      const bool high_word = (v.op == OP_LSR || v.op == OP_ASR) && v.src1 < fn.num_insts &&
          fn.insts[v.src1].op == OP_CONST && fn.insts[v.src1].imm >= 32u && fn.insts[v.src1].imm < 64u;
      if (!v.dead && (word(i) || v.op == OP_CONST || high_word ||
          ((v.op == OP_ADD || v.op == OP_SUB || v.op == OP_SHL || v.op == OP_MUL ||
            v.op == OP_LSR || v.op == OP_ASR) &&
           offsets.has(v.src0) && offsets.has(v.src1)))) offsets.mark(i);
    }
    // REG-ADDRESS-OVERLAP-PEER (test_address_flow). AND X9,X20,#7
    // retires X20, so X19 - (X20 + 1) must then veto X19 too. Recheck
    // both bases against the shrinking candidate set on every scan.
    auto overlap_guard = [&](uint32_t id) {
      if (id >= fn.num_insts) return false;
      const auto& diff = fn.insts[id];
      if (diff.op != OP_SUB || diff.width != 64u || diff.use_count != 1u ||
          !witnessed(diff.src0) || diff.src1 >= fn.num_insts) return false;
      const auto& rhs = fn.insts[diff.src1];
      return rhs.op == OP_ADD && rhs.width == 64u && witnessed(rhs.src0) &&
             rhs.src1 < fn.num_insts && offsets.has(rhs.src1);
    };
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& cmp = fn.insts[i];
      if (!cmp.dead && cmp.op == OP_FLAG_SUB && cmp.width == 64u && cmp.src1 < fn.num_insts &&
          fn.insts[cmp.src1].op == OP_CONST && overlap_guard(cmp.src0)) compared.mark(cmp.src0);
    }
    // REG-ADDRESS-ENDPOINT (test_address_flow). A compiler may commute
    // a word offset and (base - 1) when comparing a cursor with its end.
    // A second wide input, a stored result or another use is ambiguous.
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& cmp = fn.insts[i];
      if (cmp.dead || cmp.op != OP_FLAG_SUB || cmp.width != 64u || cmp.src1 >= fn.num_insts) continue;
      const auto& end = fn.insts[cmp.src1];
      if (end.op != OP_ADD || end.width != 64u || end.use_count != 1u ||
          end.src0 >= fn.num_insts || end.src1 >= fn.num_insts) continue;
      const auto& delta = fn.insts[end.src0];
      const auto& rhs = fn.insts[end.src1];
      if ((rhs.op == OP_ADD || rhs.op == OP_SUB) && rhs.width == 64u && witnessed(rhs.src0) &&
          rhs.src1 < fn.num_insts && fn.insts[rhs.src1].op == OP_CONST &&
          (word(end.src0) || (delta.op == OP_SUB && word(delta.src0) && word(delta.src1))))
        compared.mark(cmp.src1);
    }
    // REG-ADDRESS-FLAGS (test_address_flow). CMP X19,#4095; CSET GT
    // consumes an integer, even when strlen receives X19 + SXTW(W1).
    // For a cursor comparison intersect possible origins on every PHI
    // edge, including backedges. Start at top and only remove bits.
    // A loop with distinct initial addresses cannot prove a common base.
    auto* origins = hex::arena_alloc_zeroed<uint8_t>(scratch, fn.num_insts);
    if (!origins) return false;
    auto root = [&](uint32_t id) -> uint8_t { return id < fn.num_insts ? origins[id] : 0u; };
    AddressConflicts equality;
    for (uint32_t b = 0; b < fn.num_blocks; ++b) {
      const auto& t = fn.terms[b];
      if (t.op == TERM_COND_FLAG && t.cond <= 1u) equality.mark(t.val);
    }
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead) continue;
      if (v.op == OP_SELECT && v.subop <= 1u) equality.mark(v.src0);
      if (v.width != 64u || v.reg_class != REG_CLASS_GP) continue;
      // REG-ADDRESS-COUNTERS (test_address_inputs). The loop bound
      // base + SXTW(n)*4 may be compared with base + (i+1)*4. A wide
      // ADD offset needs the same all-path counter proof as an indexed
      // load. Prove it once at the ADD, before iterating over PHIs.
      if ((v.op == OP_ADD || v.op == OP_SUB) && !compared.has(i) && !offsets.has(v.src1)) {
        const auto k = (v.pc - fn.base_addr) / 4u;
        if (v.op != OP_ADD || k >= fn.word_count || (words[k] & 0xffe00000u) != 0x8b000000u ||
            ((words[k] >> 10u) & 63u) > 4u || !counter_index(fn, words, v, fn.dec[k].rm, flow_budget))
          continue;
      }
      if (witnessed(i)) origins[i] = 1u << v.imm;
      if (v.op == OP_ADD || v.op == OP_SUB || v.op == OP_COPY || v.op == OP_PHI) origins[i] = 0xffu;
    }
    for (uint32_t pass = 0;; ++pass) {
      if (pass == 16u) return false;
      bool changed = false;
      for (uint32_t i = 0; i < fn.num_insts; ++i) {
        const auto& v = fn.insts[i];
        if (!origins[i] || v.op == OP_PARAM) continue;
        uint8_t mask = root(v.src0);
        if (v.op == OP_PHI) {
          if (!fn.phi_args || !v.phi_cnt || v.phi_off > fn.num_phi_args ||
              v.phi_cnt > fn.num_phi_args - v.phi_off) return false;
          mask = 0xffu;
          for (uint32_t k = 0; k < v.phi_cnt; ++k) mask &= root(fn.phi_args[v.phi_off + k].val);
        } else if (compared.has(i)) {
          mask = v.op == OP_ADD ? root(v.src1) : 0u;
        }
        if (mask != origins[i]) {
          origins[i] = mask;
          changed = true;
        }
      }
      if (!changed) break;
    }
    // REG-ADDRESS-EQUALITY (test_address_flow). Two distinct verified
    // addresses can be tested for equality. Ordered comparisons still
    // require the same base. Unknown or mixed origins prove neither.
    auto address = [&](uint32_t id) {
      const auto mask = root(id);
      return (candidate & mask) && !(mask & (mask - 1u));
    };
    auto zero = [&](uint32_t id) {
      return id < fn.num_insts && fn.insts[id].op == OP_CONST && !fn.insts[id].imm;
    };
    // Reuse the entry-SP lattice for competing reads and escapes.
    // LDR [X29,#24] aliases [SP,#24] even though the bases differ.
    auto veto_range = [&](uint32_t id, uint32_t span) {
      if (!sp.is_derived(id)) return true;
      int64_t end = 0;
      if (!sp.has_offset(id) || !span || __builtin_add_overflow(sp.offset_of(id), span, &end))
        return false;
      for (uint32_t r = 0; r < 8u; ++r) {
        if (!saves[r]) continue;
        const int64_t start = 8 * (((words[saves[r]] >> 10u) & 4095u) - static_cast<int64_t>(slots));
        if (sp.offset_of(id) < start + 8 && start < end) candidate &= ~(1u << r);
      }
      return true;
    };
    // Acyclic value chains normally take a single reverse scan. Give
    // backedges a bounded number of revisits and decline on exhaustion.
    for (uint32_t pass = 0; pass < 16u; ++pass) {
      bool changed = false;
      const auto before = candidate;
      for (uint32_t j = fn.num_insts; j-- > 0u;) {
        const auto& u = fn.insts[j];
        if (u.dead || u.op == OP_CALL_CLOBBER || u.op == OP_CALL) continue;
        // REG-ADDRESS-PEER (test_address_flow). After CMP X19,X20,
        // AND X9,X20,#7 invalidates X20 as an equality witness for X19.
        // Origins are fixed, but scalar and range vetoes shrink the set
        // of eligible roots. Revisit comparisons after either change.
        if (u.op == OP_PARAM && u.reg_class == REG_CLASS_GP && u.imm < 8u && has(j))
          candidate &= ~(1u << u.imm);
        const bool bad = u.width != 64u || has(j);
        if (u.op == OP_PHI) {
          if (!fn.phi_args || u.phi_off > fn.num_phi_args || u.phi_cnt > fn.num_phi_args - u.phi_off)
            return false;
          if (bad && u.reg_class == REG_CLASS_GP)
            for (uint32_t k = 0; k < u.phi_cnt; ++k) changed |= mark(fn.phi_args[u.phi_off + k].val);
          continue;
        }
        if (u.op == OP_SELECT && !bad) {
          changed |= mark(u.src0); // condition, not either selected value
          continue;
        }
        if (u.op == OP_FLAG_SUB && u.width == 64u) {
          const uint8_t common = root(u.src0) & root(u.src1);
          if ((common && !(common & (common - 1u))) ||
              (u.use_count == 1u && equality.has(j) &&
               (zero(u.src0) || zero(u.src1) || (address(u.src0) && address(u.src1)))) ||
              (compared.has(u.src0) && overlap_guard(u.src0))) continue;
        }
        const auto pc = (u.pc - fn.base_addr) / 4u;
        if (u.op == OP_MEM_STORE && u.src1 < fn.num_insts) {
          const auto& p = fn.insts[u.src1];
          if (p.op == OP_PARAM && p.reg_class == REG_CLASS_GP && p.imm < 8u &&
              saves[p.imm] && saves[p.imm] == pc && u.mem_bytes == 8u && !u.mem_flags) continue;
        }
        const bool memory = u.op == OP_MEM_LOAD || u.op == OP_MEM_STORE || u.op == OP_LOAD ||
            (u.op == OP_NEON_INTRINSIC && pc < fn.word_count && fn.dec[pc].kind == DEC_SIMD_STRUCT_LDST);
        const bool base = !bad && (u.op == OP_ADD || u.op == OP_SUB || u.op == OP_COPY);
        if ((!memory && !base) || (u.op == OP_ADD && compared.has(j))) changed |= mark(u.src0);
        if (bad || !compared.has(j)) changed |= mark(u.src1); // index, displacement or payload
        changed |= mark(u.src2);
        if (u.op == OP_ATOMIC_STORE && u.subop != ATOMIC_STLR) changed |= mark(static_cast<uint32_t>(u.imm));
        // REG-ADDRESS-ESCAPE (test_address_flow). A stored &slot may
        // reappear through a load which no longer carries SP provenance.
        // Veto an address into any byte of the save. Include the second
        // lane of a pair store and the replacement operand of CAS.
        if (!pass) {
          if ((u.op == OP_MEM_STORE || u.op == OP_ATOMIC_STORE || u.op == OP_ATOMIC_RMW) &&
              !veto_range(u.src1, 1u)) return false;
          if ((u.op == OP_ATOMIC_STORE || u.op == OP_ATOMIC_CAS) && !veto_range(u.src2, 1u)) return false;
        }
        if (!sp.is_derived(u.src0)) continue;
        // REG-ADDRESS-RELEASE (test_address_flow). An STLR is write-only.
        // Writes preceding a witness are checked by the reaching-save walk.
        if (u.op == OP_ATOMIC_STORE && u.subop == ATOMIC_STLR) continue;
        if (u.op == OP_NEON_INTRINSIC && memory) return false;
        if (!ir_op_is_atomic(u.op) && u.op != OP_LOAD &&
            (u.op != OP_MEM_LOAD || (!bad && u.reg_class == REG_CLASS_GP && u.mem_bytes == 8u))) continue;
        // REG-ADDRESS-ATOMIC (test_address_flow). LDAR W9,[SP+8]
        // consumes the low word of the same spill. Never drop atomic
        // competitors just because they have a separate IR opcode.
        if (!veto_range(u.src0, input_access_span(u))) return false;
      }
      if (!changed && before == candidate) return true;
    }
    return false;
  }
};

// REG-POINTER-FLOW (test_pointer_inputs, test_pointer_flow).
// The earlier proofs recognize particular O0 and O2 shapes. Derive the
// same facts from a forward data-flow over the decoded instructions:
// every X register and every aligned 8-byte word of the private frame
// holds the set of objects it may designate. The states only grow, and
// facts are published from a separate pass over the fixed point.
struct PointerFacts {
  uint8_t inputs = 0u;      // X0..X7 dereferenced or passed as a declared pointer
  uint8_t returned = 0u;    // unchanged inputs reaching a RET
  bool allocation = false;  // every RET is NULL or a live allocation
  bool pointers = false;    // every RET is NULL or some valid object address
};

enum class CallEffect : uint8_t {
  Opaque, Pure, Measure, Search, Copy, Append, Format, Print, Parse, Fresh, Duplicate, Resize, Free
};

// Use only with a verified library binding. Anything else is opaque.
inline CallEffect library_effect(hex::StringView n) {
  if (n == "malloc" || n == "calloc" || n == "aligned_alloc") return CallEffect::Fresh;
  if (n == "strdup" || n == "strndup") return CallEffect::Duplicate;
  if (n == "realloc") return CallEffect::Resize;
  if (n == "free") return CallEffect::Free;
  if (n == "strtol" || n == "strtod" || n == "strtof") return CallEffect::Parse;
  if (n == "sprintf" || n == "snprintf") return CallEffect::Format;
  if (n == "printf") return CallEffect::Print;
  if (returns_interior(n)) return CallEffect::Search;
  if (n == "memcpy" || n == "memmove" || n == "memset" || n == "strcpy" || n == "strncpy" ||
      n == "strcat" || n == "strncat") return CallEffect::Copy;
  if (n == "stpcpy" || n == "stpncpy") return CallEffect::Append;
  if (n == "strlen") return CallEffect::Measure;
  if (reads_only_input(n) || n == "atoi" || n == "atof" || n == "abs" || n == "puts" ||
      n == "putchar" || n == "toupper" || n == "tolower" || n == "isalpha" || n == "isdigit" ||
      n == "isalnum" || n == "isspace" || n == "isupper" || n == "islower" || n == "ispunct" ||
      n == "__ctype_b_loc" || n == "__ctype_tolower_loc" || n == "__ctype_toupper_loc" ||
      n == "__stack_chk_fail") return CallEffect::Pure;
  return CallEffect::Opaque;
}

class PointerFlow {
  using V = uint64_t;
  // Bits 0..7 name inputs, 8..39 allocation sites and 54..61 the words
  // of a pointer array addressed by an input. An exact frame address
  // keeps its entry-SP offset in the low half instead.
  static constexpr V kInputs = 0xffu, kSites = 0xffffffffULL << 8u, kElements = 0xffULL << 54u;
  static constexpr V kNull = 1ULL << 40u, kInt = 1ULL << 41u;
  static constexpr V kWord = 1ULL << 42u;     // zero-extended W result, not a signed index
  static constexpr V kUnknown = 1ULL << 43u;  // may be any caller-visible address
  static constexpr V kPlain = 1ULL << 44u;    // unknown value which was never scaled
  static constexpr V kOdd = 1ULL << 45u;      // not known to be a multiple of eight
  static constexpr V kFrame = 1ULL << 46u, kFrameAny = 1ULL << 47u, kGlobal = 1ULL << 48u;
  static constexpr V kMoved = 1ULL << 49u, kIndexed = 1ULL << 50u;
  static constexpr V kSmashed = 1ULL << 51u;  // some path may have overwritten the slot
  static constexpr V kWide = 1ULL << 52u;     // an integer which may exceed 32 bits before scaling
  static constexpr V kDead = 1ULL << 53u;
  static constexpr V kStale = 1ULL << 63u;    // some path stored through an input since
  static constexpr V kSaved = 1ULL << 62u;    // entry value of a callee-saved register
  // REG-ABSOLUTE-CONSTANT (test_pointer_flow). MOVZ X0,#1,LSL
  // #16 is no more an object address than MOVZ X0,#42. It may still be
  // the base of an access, so an index next to it proves nothing either.
  static constexpr V kAbsConst = kGlobal | kInt;
  static constexpr V kPointer = kInputs | kSites | kElements | kGlobal | kDead;
  static constexpr V kFrames = kFrame | kFrameAny;
  static constexpr V kOpaque = kUnknown | kPlain | kOdd, kInteger = kInt | kOdd;
  static constexpr uint32_t kSp = 31u, kDeadSites = 32u, kUntouched = 33u, kWritten = 34u, kSlots = 39u;
  static constexpr uint32_t kMaxBlocks = 128u, kMaxSlots = 128u, kMaxWords = 2048u, kUseWords = kMaxWords / 64u;

  struct Site {
    const SsaCallSite* site = nullptr;
    CallEffect effect = CallEffect::Opaque;
    bool args = false;      // argument registers match an independent declaration
    bool verified = false;  // the complete library signature, including its result
    bool stack_fail = false;  // terminal __stack_chk_fail, possibly known by name only
  };

  const SsaFunction& fn;
  const uint32_t* words;
  const SsaCallAbiTable& table;
  Site sites[32]{};
  V heap[32]{};
  V* st = nullptr;
  uint32_t slots = 0u;
  V bad = 0u, used = 0u, returns = 0u, repeated = 0u;
  uint32_t empty = 0u;  // heap cells read before any recorded store
  bool publish = false, failed = false, heap_changed = false;
  bool live = true, returns_ok = true;
  uint32_t here = 0u, block = 0u;  // the instruction being interpreted
  uint64_t stores[kUseWords]{};  // instructions which may overwrite any frame word
  uint64_t* uses = nullptr;      // accesses of X0..X7 and of their elements behind a store
  uint64_t* writes = nullptr;    // stores through X0..X7 which are no pointer into this frame
  V reads = 0u;                  // inputs with an access other than their own stores
  uint32_t element_at[8]{};  // one plus the first load of an element of each input
  V element_sp[8]{};
  static constexpr uint8_t kNoWrite = 0xffu, kAnySlot = 0xfeu;
  uint8_t* fw_lo = nullptr;  // inclusive frame write range per instruction
  uint8_t* fw_hi = nullptr;
  uint8_t* fw_bytes = nullptr;  // union of byte positions within the affected slots

  static constexpr V frame(int64_t off) { return kFrame | static_cast<uint32_t>(off); }
  static constexpr int64_t offset(V v) { return static_cast<int32_t>(static_cast<uint32_t>(v)); }
  static constexpr bool one(V v) { return v && !(v & (v - 1u)); }
  static constexpr V join(V a, V b) {
    if (a == b) return a;
    if (a & kFrame) a = kFrameAny;
    if (b & kFrame) b = kFrameAny;
    return a | b;
  }
  static constexpr bool null(V v) { return (v & ~kStale) == kNull; }
  V reg(uint32_t r) const { return r >= 31u ? kNull : st[r]; }
  void set(uint32_t r, V v) {
    if (r >= 31u) return;
    st[r] = v;
    wrote(r);
  }
  // X0..X7 written since the last call and frame words ever written.
  // Only these can hold an anonymous argument of printf. Use the low
  // half of each word, since join() interprets the bits above it.
  void wrote(uint32_t i) {
    if (i < 8u) st[kWritten] |= 1ULL << i;
    else if (i >= kSlots) st[kWritten + 1u + (i - kSlots) / 32u] |= 1ULL << ((i - kSlots) % 32u);
  }
  bool written(uint32_t i) const {
    return i < 8u ? st[kWritten] >> i & 1u : st[kWritten + 1u + (i - kSlots) / 32u] >> ((i - kSlots) % 32u) & 1u;
  }

  // An integer use. A frame address converted to an integer could reach
  // memory again without its offset, so there is nothing left to prove.
  void scalar(V v) {
    if (v & kFrames) failed = true;
    else bad |= v & (kInputs | kElements);
  }
  V plus(V a, V b) {
    if (!a || !b) return 0u;  // no value has reached this heap cell yet
    if ((a | b) & kFrames) {
      // REG-ADDRESS-UPPER-BUFFER: ADD X0,SP,X0 with an unknown X0.
      if ((a & b & kFrames) || (((a & kFrames) ? b : a) & (kFrames | kPointer | kUnknown))) failed = true;
      return kFrameAny;
    }
    if (!(a & kPointer)) { const V t = a; a = b; b = t; }
    if (!(a & kPointer)) {
      const V kind = (a | b) & (kUnknown | kPlain | kWord | kSmashed | kStale | kWide);
      return kOdd | (kind & (kUnknown | kWord) ? kind : kind | kInt);
    }
    // REG-ADDRESS-COUNTERS: X0 + X4 has two possible bases. A shifted
    // X4 can only be an index, yet it remains unproven for an input.
    if ((b & kPointer) || (b & kPlain)) {
      scalar(a | b);
      return kOpaque;
    }
    if (b & kUnknown) {
      scalar(a);
      if (a & (kInputs | kElements)) return kOpaque;
    }
    return a | kIndexed | (b & (kWord | kOdd | kSmashed | kStale | kWide)) | (b & kUnknown ? kWide : 0u);
  }
  V moved(V v, int64_t delta) {
    if (!delta || !v) return v;
    if (v & kFrame) return frame(offset(v) + delta);
    if (v & kFrameAny) return v;
    if ((v & kPointer) == kGlobal) return v;
    // REG-HEAP-ALIGNMENT (test_pointer_inputs). LDUR X0,[X19,#4]
    // spans two pointer cells. A later aligned displacement cannot
    // restore an alignment guarantee already lost.
    if (v & kPointer) return v | kMoved | ((delta & 7) ? kOdd : 0u);
    // REG-HEAP-STRIDE (test_pointer_inputs, he-113). X9 starts at
    // zero and ADD X9,X9,#8 preserves its low three zero bits.
    if (!(v & ~(kNull | kInt)) && !(delta & 7)) return kInt;
    return v & (kUnknown | kWord) ? v | kOdd : (v & (kSmashed | kStale | kWide)) | kInteger;
  }
  V minus(V a, V b) {
    if (!((a | b) & kFrames) && !(b & (kPointer | kUnknown))) return plus(a, b);
    const V ids = kInputs | kSites | kElements;
    if (!((a | b) & (kFrames | kUnknown | kDead | kGlobal)) && one(a & ids) && (a & ids) == (b & ids))
      return kInteger;  // the distance between two cursors
    scalar(a | b);
    return kOpaque;
  }
  void compare(V a, V b, bool equality) {
    const V ids = kInputs | kElements;
    if (!((a | b) & ids)) return;
    const V rest = (a | b) & ~(ids | kNull | kMoved | kIndexed | kOdd | kWord | kSmashed | kStale | kWide);
    if (!rest && one(a & ids) && (a & ids) == (b & ids)) return;
    if (equality && (null(a) || null(b))) return;
    scalar(a | b);
  }
  V shifted(V v, uint32_t type, uint32_t amount) {
    if (!amount || !v) return v;
    if (v & (kPointer | kFrames)) {
      scalar(v);
      v = kOpaque;
    }
    if (type) return v & kUnknown ? kOpaque : v | kOdd;
    // REG-SHIFTED-ADDRESS (test_pointer_inputs). With X1 = 1,
    // LSL X9,X1,#33; LDR W0,[X0,X9] reads page 1 << 33 at offset X0.
    // Only the scale of an array element identifies an index.
    if (amount > 4u && !null(v)) return kUnknown | (v & (kSmashed | kStale));
    return amount >= 3u ? v & ~(kPlain | kOdd) : (v & ~kPlain) | kOdd;
  }
  V extended(V v, uint32_t option, uint32_t amount) {
    if ((option & 3u) != 3u) {
      scalar(v);
      v = option >= 4u || option < 2u ? kInteger : kWord | kOdd;
    }
    return shifted(v, 0u, amount);
  }

  // A base address, dereferenced here or by a verified callee.
  void address(V v, bool store = false) {
    if (v & kDead) live = false;
    const V ids = v & (kInputs | kElements);
    if (!publish || !one(ids) ||
        (v & ~(ids | kMoved | kIndexed | kOdd | kWord | kNull | kSmashed | kStale))) return;
    if (v & (kSmashed | kStale)) {
      uses[origin(ids) * kUseWords + (here >> 6u)] |= 1ULL << (here & 63u);
      return;
    }
    used |= ids;
    if (!store) reads |= ids;
  }
  static uint32_t origin(V id) {
    uint32_t i = 0u;
    while (!(id >> i & 1u)) ++i;
    return i < 8u ? i : i - 46u;
  }
  // REG-SMASHED-SLOT (test_pointer_inputs). A W1 == 0 arm
  // overwrites the saved X0 through strchr(SP + 32, c) - 17, and a later
  // W1 == 0 arm dereferences that slot. An unharmed W1 != 0 path into
  // the join is no evidence, as it never executes the access. A loop
  // which writes a[i] is different: whichever of its accesses runs first
  // follows no store at all. Accept a set of accesses only if every path
  // from the entry to the first of them is free of stores. Accesses
  // which some path reaches behind a store are removed from the set.
  //
  // REG-ADDRESS-FLOW: STR X1,[X4] may replace a saved X0 as well, since
  // that store is the only reason to call X4 an address. An input which
  // the function also reads through has a witness of its own. It names an
  // object of the caller, and so do its stores (he-070-O0, he-120-O0).
  void judge() {
    uint64_t dirt[kUseWords], use[kUseWords];
    for (bool again = true; again;) {
      for (uint32_t k = 0; k < kUseWords; ++k) {
        dirt[k] = stores[k];
        for (uint32_t i = 0; i < 8u; ++i)
          if (!(reads >> i & 1u)) dirt[k] |= writes[i * kUseWords + k];
      }
      again = false;
      for (uint32_t i = 0; i < 8u && !again; ++i) {
        if (reads >> i & 1u) continue;
        for (uint32_t k = 0; k < kUseWords; ++k) use[k] = uses[i * kUseWords + k] & ~writes[i * kUseWords + k];
        if (!first_use_is_clean(use, dirt)) continue;
        reads |= 1ULL << i;
        again = true;
      }
    }
    for (uint32_t i = 0; i < 16u; ++i) {
      const V id = 1ULL << (i < 8u ? i : i + 46u);
      if (!(used & id) && first_use_is_clean(uses + i * kUseWords, dirt)) used |= id;
    }
  }
  bool first_use_is_clean(uint64_t* use, const uint64_t* dirt) const {
    bool any = false;
    for (uint32_t k = 0; k < kUseWords; ++k) any |= use[k] != 0u;
    if (!any) return false;
    for (;;) {
      uint8_t seen[kMaxBlocks]{}, work[2u * kMaxBlocks];  // 1 = no store so far, 2 = some store
      uint32_t count = 0u;
      const auto push = [&](uint32_t b, uint8_t state) {
        if (seen[b] & state) return;
        seen[b] |= state;
        work[count++] = static_cast<uint8_t>(b | (state == 2u ? 128u : 0u));
      };
      bool found = false, removed = false;
      push(0u, 1u);
      while (count) {
        const uint8_t item = work[--count];
        const uint32_t b = item & 127u;
        bool dirty = item & 128u, stop = false;
        for (uint32_t k = fn.blk_start[b]; k < fn.blk_end[b] && !stop; ++k) {
          const uint64_t bit = 1ULL << (k & 63u);
          if (use[k >> 6u] & bit) {
            if (dirty) {
              use[k >> 6u] &= ~bit;
              removed = true;
            } else {
              found = stop = true;
            }
          }
          dirty |= (dirt[k >> 6u] & bit) != 0u;
        }
        for (uint32_t j = fn.succ_off[b]; !stop && j < fn.succ_off[b + 1u]; ++j)
          push(static_cast<uint32_t>(fn.succ_dst[j]), dirty ? 2u : 1u);
      }
      if (!removed) return found;
    }
  }

  // REG-ELEMENT-UNIFORM (test_pointer_flow). For a pair such as
  // struct { char* name; int64_t id; }, strlen([X0]) says nothing about
  // the value of [X0, W1, SXTW #3]. An input counts as an array of
  // pointers only if every access to it loads a word at one and the same
  // address expression. he-012-O0 passes a[i] to strlen and returns it.
  void mixed(V v) {
    if (publish) bad |= (v & kInputs) << 54u;
  }
  void element(V in) {
    if (!publish) return;
    uint32_t i = 0u;
    while (!(in >> i & 1u)) ++i;
    if (!element_at[i]) {
      element_at[i] = here + 1u;
      element_sp[i] = st[kSp];
    } else if (element_sp[i] != st[kSp] || !same_address(element_at[i] - 1u, here, element_sp[i])) {
      mixed(in);
    }
  }

  bool slot_range(int64_t off, uint32_t bytes, uint8_t& lo, uint8_t& hi) const {
    const int64_t bottom = -8 * static_cast<int64_t>(slots);
    if (!bytes || off < bottom || off + bytes > 0) return false;
    lo = static_cast<uint8_t>((off - bottom) / 8);
    hi = static_cast<uint8_t>((off - bottom + bytes - 1) / 8);
    return true;
  }
  // REG-ELEMENT-RELOAD: STR W0,[SP,#52] saves strlen's result next
  // to the index at SP+48 in he-012-O0. They share a slot but no bytes.
  static uint8_t slot_bytes(int64_t off, uint32_t bytes) {
    const uint32_t start = static_cast<uint32_t>(off) & 7u;
    if (bytes > 8u - start) return 0xffu;
    return static_cast<uint8_t>(((1u << bytes) - 1u) << start);
  }
  void invalidate_frame() { fw_lo[here] = fw_hi[here] = kAnySlot; }
  void frame_write(int64_t off, uint32_t bytes) {
    uint8_t lo, hi;
    if (!slot_range(off, bytes, lo, hi)) return invalidate_frame();
    if (fw_lo[here] == kAnySlot) return;
    // STP visits both halves. Keep the union across fixed-point visits too.
    fw_bytes[here] |= slot_bytes(off, bytes);
    if (lo < fw_lo[here]) fw_lo[here] = lo;
    if (fw_hi[here] == kNoWrite || hi > fw_hi[here]) fw_hi[here] = hi;
  }

  // REG-ELEMENT-RELOAD (test_pointer_flow). Two copies of LDR W9,[SP]
  // can index different elements after STR W10,[SP]. Trace predecessors
  // from the second access back to the dominating reload. This excludes
  // the i++ latch after out = a[i] in he-012-O0, even on a back edge.
  bool unchanged_slots(uint32_t first, uint32_t last, const uint64_t* need_slots,
                       const uint8_t* need_bytes) const {
    const uint32_t from = fn.insn_to_blk[first], to = fn.insn_to_blk[last];
    if (from == to) {
      if (first >= last) return false;
    } else if (!fn.pred_src || !fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(from, to)) {
      return false;
    }
    const auto unchanged = [&](uint32_t begin, uint32_t end) {
      for (uint32_t k = begin; k < end; ++k) {
        if (fw_lo[k] == kNoWrite) continue;
        if (fw_lo[k] == kAnySlot) return false;
        for (uint32_t s = fw_lo[k]; s <= fw_hi[k]; ++s)
          if ((need_slots[s >> 6u] & (1ULL << (s & 63u))) && (need_bytes[s] & fw_bytes[k])) return false;
      }
      return true;
    };
    bool checked_tail = false;
    uint8_t work[kMaxBlocks], seen[kMaxBlocks]{};
    uint32_t count = 0u;
    work[count++] = static_cast<uint8_t>(to);
    seen[to] = 1u;
    while (count) {
      const uint32_t b = work[--count];
      const uint32_t begin = b == from ? first + 1u : fn.blk_start[b];
      const uint32_t end = b == to ? last : fn.blk_end[b];
      if (!unchanged(begin, end)) return false;
      if (b == from) continue;
      for (uint32_t j = fn.pred_off[b]; j < fn.pred_off[b + 1u]; ++j) {
        const auto pred = static_cast<uint32_t>(fn.pred_src[j]);
        if (pred >= fn.num_blocks) return false;
        // REG-ELEMENT-BACKEDGE (test_pointer_flow). A write after
        // a[i] also reaches that load if a back edge bypasses the
        // first reload. Check the tail once, only on such cycles.
        if (pred == to && !checked_tail) {
          if (!unchanged(last, fn.blk_end[to])) return false;
          checked_tail = true;
        }
        if (seen[pred] || !fn.cfg.reachable_mask[pred]) continue;
        seen[pred] = 1u;
        work[count++] = static_cast<uint8_t>(pred);
      }
    }
    return true;
  }

  bool same_address(uint32_t p, uint32_t q, V sp) const {
    if (p == q) return true;
    if ((words[p] ^ words[q]) & ~31u || fn.dec[p].rn == 31u) return false;
    uint32_t need = 1u << fn.dec[p].rn;
    if (fn.dec[p].addr_mode == ADDR_REG_OFFSET) need |= 1u << fn.dec[p].rm;
    if (fn.insn_to_blk[p] == fn.insn_to_blk[q]) {  // neither register changes in between
      uint32_t k = p < q ? p : q;
      const uint32_t last = p < q ? q : p;
      while (k < last && !(arm64_reg_effects(words[k], fn.dec[k]).may_write & need)) ++k;
      if (k == last) return true;
    }
    const uint32_t p_orig = p, q_orig = q;
    uint64_t need_slots[2]{};
    uint8_t need_bytes[kMaxSlots]{};
    const auto starts = [&](uint32_t k) {
      return !k || fn.insn_to_blk[k] != fn.insn_to_blk[k - 1u];
    };
    for (uint32_t steps = 0; need && steps < 16u; ++steps) {
      if (starts(p) || starts(q) || words[--p] != words[--q]) return false;
      const auto& d = fn.dec[p];
      if (!(arm64_reg_effects(words[p], d).may_write & need)) continue;
      need &= ~(1u << d.rd);
      switch (d.kind) {
        case DEC_MEM_LOAD: {
          if (d.rn != kSp || (words[p] & 0x3b000000u) != 0x39000000u) return false;
          uint8_t lo, hi;
          const int64_t off = offset(sp) + d.imm_s;
          if (!slot_range(off, d.aux, lo, hi)) return false;
          for (uint32_t s = lo; s <= hi; ++s) {
            need_slots[s >> 6u] |= 1ULL << (s & 63u);
            need_bytes[s] |= slot_bytes(off, d.aux);
          }
          break;
        }
        case DEC_ADD_REG:
          need |= 1u << d.rm;
          [[fallthrough]];
        case DEC_SBFM: case DEC_UBFM:
          need |= 1u << d.rn;
          break;
        default:
          return false;
      }
      if (need >> 31u) return false;
    }
    if (need) return false;
    if (!(need_slots[0] | need_slots[1])) return true;
    return unchanged_slots(p, q_orig, need_slots, need_bytes) || unchanged_slots(q, p_orig, need_slots, need_bytes);
  }
  void touch(V v) {
    const V in = v & kInputs;
    if (one(in) && !(v & ~(in | kNull | kStale))) st[kUntouched] &= ~in;
  }

  // REG-AAPCS64-PRIVATE-FRAME (test_pointer_flow). No
  // conforming caller holds an address below entry SP. An incoming
  // pointer therefore cannot name a slot, and neither can [X9,#4] once
  // [X9] itself was accessed. An arbitrary index or integer still can.
  // A sign-extended word with the scale of an element cannot: the upper
  // half of [X9, W0, SXTW #2] comes from X9, which therefore is an
  // address, and no object of the caller extends below entry SP.
  //
  // REG-ELEMENT-OVERWRITE (test_pointer_flow). MOV X10,#42;
  // STR X10,[X0] replaces the element which an earlier LDR W9,[X8]
  // dereferenced. Inputs may alias each other, so any store outside the
  // frame and the allocations of this function invalidates all of them.
  void smash(V v) {
    if (!v) return;
    const V in = v & kInputs;
    const bool any = (v & (kUnknown | kInt | kDead | kSmashed | kElements)) ||
        !(v & (kInputs | kSites | kGlobal)) ||
        ((v & kIndexed) && ((v & (kNull | kWord)) || ((v & kWide) && (v & (kInputs | kGlobal))))) ||
        ((v & kMoved) && (in & st[kUntouched]));
    if (any || (v & (kInputs | kGlobal))) bad |= kElements;
    if (any) {
      for (auto& h : heap) remember(h, kOpaque);
      // No object at all: [XZR + X9*8], or [W8]. The function does not
      // work the way this analysis models it (REG-ALLOCATOR-SPILL).
      if (!(v & (kPointer | kPlain))) live = false;
    }
    if (!any) {
      for (uint32_t i = 0; i < 8u; ++i)
        if (in >> i & 1u) writes[i * kUseWords + (here >> 6u)] |= 1ULL << (here & 63u);
      for (uint32_t s = 0; in && s < slots; ++s) st[kSlots + s] |= kStale;
      return;
    }
    invalidate_frame();
    stores[here >> 6u] |= 1ULL << (here & 63u);
    for (uint32_t s = 0; s < slots; ++s) {
      st[kSlots + s] |= kSmashed;
      wrote(kSlots + s);
    }
  }
  void remember(V& cell, V v) {
    const V next = cell | v;
    if (next != cell) heap_changed = true;
    cell = next;
  }
  void fill_heap(V base, V v) {
    for (uint32_t i = 0; i < 32u; ++i)
      if (base & (1ULL << (8u + i))) remember(heap[i], v);
  }

  // [off, off + bytes) within the tracked frame, as slot numbers.
  template <class Each>
  void each_slot(int64_t off, int64_t bytes, Each each) {
    const int64_t bottom = -8 * static_cast<int64_t>(slots);
    if (off < bottom) failed = true;
    for (uint32_t s = 0; !failed && s < slots; ++s)
      if (off < bottom + 8 * (s + 1) && bottom + 8 * s < off + bytes) each(st[kSlots + s]);
  }
  void read_slots(int64_t off, int64_t bytes) {
    bool input = false;
    each_slot(off, bytes, [&](V& slot) { input |= (slot & (kInputs | kElements)) != 0u; });
    // REG-ADDRESS-UPPER-BUFFER: an unbounded string read which can
    // reach one save says nothing about the contents of the others.
    for (uint32_t s = 0; input && s < slots; ++s) scalar(st[kSlots + s]);
  }

  V load(V base, uint32_t bytes, bool gp, bool wide, bool sign) {
    const V narrow = sign || bytes < 4u ? kInteger : kWord | kOdd;
    if (base & kFrame) {
      const auto off = offset(base);
      if (off >= 0) return wide ? kOpaque : narrow;
      V v = kOpaque;
      const bool exact = gp && wide && bytes == 8u && !(off & 7);
      each_slot(off, bytes, [&](V& slot) { if (exact) v = slot; else scalar(slot); });
      if (v & kDead) live = false;
      return wide ? v : narrow;
    }
    if (base & kFrameAny) {
      read_slots(-8 * static_cast<int64_t>(slots), 8 * static_cast<int64_t>(slots));
      return wide ? kOpaque : narrow;
    }
    address(base);
    const V in = base & kInputs;
    const bool is_element = one(in) && wide && gp && bytes == 8u && !(base & ~(in | kIndexed | kSmashed | kStale));
    if (is_element) element(in);
    else mixed(base);
    touch(base);
    if (!wide) return narrow;
    if (gp && wide && bytes == 8u && !(base & kOdd) && (base & kSites) && !(base & (kPointer & ~kSites))) {
      V v = 0u;
      for (uint32_t i = 0; i < 32u; ++i)
        if (base & (1ULL << (8u + i))) {
          v |= heap[i];
          if (!heap[i]) empty |= 1u << i;
        }
      if (!v) return 0u;
      if (v & st[kDeadSites]) v = (v & ~st[kDeadSites]) | kDead;
      return v;
    }
    return is_element ? (in << 54u) | (base & (kSmashed | kStale)) : kOpaque;
  }
  void store(V base, uint32_t bytes, bool gp, V v) {
    if (v & kFrames) failed = true;  // the slot address escapes
    const bool exact = gp && bytes == 8u;
    if (gp && !exact) {
      if (v & kSites) live = false;  // half of an allocation
      scalar(v);
    }
    if (base & kFrame) {
      const auto off = offset(base);
      if (off < 0) frame_write(off, bytes);
      const bool whole = exact && !(off & 7);
      // REG-ALLOCATOR-SPILL: NULL replacing a live allocation in its
      // own slot is a clobbered result, not an initializer.
      if (off < 0) each_slot(off, bytes, [&](V& slot) {
        if ((slot & kSites) && null(v)) live = false;
        slot = whole ? v : kOpaque;
        wrote(static_cast<uint32_t>(&slot - st));
      });
      // REG-OUTGOING-TAIL-ARG (test_pointer_inputs). STR X0,[SP];
      // B callee hands X0 over as the ninth argument of the callee.
      if (off + static_cast<int64_t>(bytes) > 0) {
        if (v & kSites) live = false;
        scalar(v);
      }
      return;
    }
    // REG-FRAME-STORE-ANY (test_pointer_inputs). The target of
    // STR X10,[X9,#16] with X9 = SP + W1 may be any saved input. Nothing
    // in this frame can be tracked any further.
    if (base & kFrameAny) {
      invalidate_frame();
      failed = true;
      return;
    }
    address(base, true);
    // REG-RETURN-POINTER-JOIN: STR X19,[X21] hands out another alias.
    if ((v & kSites) && ((v & base & kSites) || (base & kPointer & ~kSites))) live = false;
    if (exact) bad |= v & (kInputs | kElements);
    fill_heap(base, (exact && !(base & kOdd)) ? v : kOpaque);
    smash(base);
    touch(base);
  }

  void release(V v) {
    // REG-RELEASED-INPUT (test_pointer_flow). After free(p), even a
    // different input q may alias p. Keep the argument evidence, but
    // remember the possible release on paths reaching a return.
    const bool external = (v & ~(kSites | kNull | kStale)) != 0u;
    if (external) {
      st[kDeadSites] |= kInputs | kElements;
      live = false;
      bad |= kElements;  // free(a[i]) leaves a dangling element behind
    }
    const V gone = v & kSites;
    for (uint32_t i = 0; i < kSlots + slots; ++i)
      if ((i < kSp || i >= kSlots) && !(st[i] & kFrame) && (st[i] & gone))
        st[i] = (st[i] & ~gone) | kDead;
    st[kDeadSites] |= gone;
  }

  // REG-PRINTF-COUNT (test_pointer_inputs). %n stores through an
  // anonymous argument, even for snprintf(NULL, 0, "%n", X19). Nothing
  // here decodes the format, so each argument which could be an address
  // may receive that store. W registers and small constants cannot.
  void print_to(V v) {
    if (!(v & ~(kNull | kInt | kWord | kOdd))) return;
    fill_heap(v, kOpaque);
    if (v & ~(kInputs | kSites | kNull)) live = false;
    smash(v);
  }

  // REG-ADDRESS-STACK-ARG (test_pointer_inputs). STR X0,[SP] before BL
  // or BLR may pass X0 as the ninth argument. The outgoing area ends at
  // the first register which this function saved for its caller. In
  // he-022-O0 the canary check finds live locals there. That BL has no
  // arguments and no successor, whatever else is known about it.
  void stack_arguments(bool formats) {
    const int64_t sp = offset(st[kSp]) / 8 + slots;
    for (uint32_t a = sp < 0 ? 0u : static_cast<uint32_t>(sp); a < slots; ++a) {
      if (st[kSlots + a] & kSaved) break;
      scalar(st[kSlots + a]);
      if (formats && written(kSlots + a)) print_to(st[kSlots + a]);
    }
  }

  void call(uint32_t k) {
    uint32_t i = 0;
    while (i < table.count && (fn.insts[table.sites[i].call_inst_id].pc != fn.dec[k].pc)) ++i;
    const Site none{};
    const Site& s = i < table.count ? sites[i] : none;
    V result = kOpaque;
    const auto effect = s.effect;
    const bool known = s.args && effect != CallEffect::Opaque;
    const bool pure = effect == CallEffect::Pure || effect == CallEffect::Print;
    const bool formats = effect == CallEffect::Format || effect == CallEffect::Print;
    if (!known || (!s.verified && !pure)) live = false;
    const uint32_t fixed = s.args ? s.site->is_variadic ? s.site->fixed_param_count : s.site->arg_count : 0u;
    for (uint32_t a = 0; a < 8u; ++a) {
      const V v = st[a];
      if (a >= fixed) {
        // REG-SPILL-BASE-USE: a stale X1 is no argument of strdup(X0).
        // The anonymous tail of sprintf and an unknown arity might be.
        if (!s.args || s.site->is_variadic) {
          if (v & kDead) live = false;
          scalar(v);
          if (formats) print_to(written(a) ? v : v & kInputs);  // passed on unchanged
        }
        continue;
      }
      if (s.site->abi.args[a].abi_class != hex::abi::AbiClass::POINTER) {
        if (v & kSites) live = false;
        scalar(v);
        continue;
      }
      if (!(v & kFrames)) {
        address(v, a == (effect == CallEffect::Parse ? 1u : 0u) && known && !pure && effect != CallEffect::Measure &&
                       effect != CallEffect::Search);
        mixed(v);
        continue;
      }
      // REG-ADDRESS-UPPER-BUFFER (is_pal). Only callees which cannot
      // write or retain a frame address are followed.
      if (effect == CallEffect::Parse && a == 1u) {
        const auto off = offset(v);
        if (v & kFrame) frame_write(off, 8u);
        else invalidate_frame();
        if (!(v & kFrame) || (off & 7) || off >= 0) failed = true;
        else each_slot(off, 8, [&](V& slot) {
          slot = st[0] & kPointer ? st[0] | kIndexed | kOdd : kOpaque;
          wrote(static_cast<uint32_t>(&slot - st));
        });
      } else if (known && (pure || effect == CallEffect::Measure ||
                           effect == CallEffect::Search || effect == CallEffect::Parse)) {
        const int64_t bottom = -8 * static_cast<int64_t>(slots);
        const int64_t off = v & kFrame ? offset(v) : bottom;
        if (off < 0) read_slots(off, -off);
      } else {
        failed = true;
      }
    }
    if ((!s.args || s.site->is_variadic) && !s.stack_fail) stack_arguments(formats);
    const V source = st[0];
    const bool gp = !s.verified || s.site->abi.ret.kind == hex::decomp::ir::CallReturnKind::GPR1;
    switch (effect) {
      case CallEffect::Opaque:
        smash(kOpaque);
        break;
      case CallEffect::Pure:
      case CallEffect::Print:
        break;
      case CallEffect::Measure:
        // A size may index an allocation. For an input it is no better
        // than any other X register (REG-ADDRESS-ENDPOINT).
        result = kUnknown | kOdd;
        break;
      case CallEffect::Search:
        // REG-FRAME-SEARCH (test_pointer_inputs): strchr(buf, c) returns
        // an address inside the same frame, at an unknown offset.
        if (st[0] & kFrames) result = kFrameAny;
        else if (!st[0] || (st[0] & kPointer)) result = st[0] ? st[0] | kIndexed | kOdd | kNull : 0u;
        break;
      case CallEffect::Parse:
        if (!(st[1] & kFrames) && !null(st[1])) smash(st[1]);
        result = kUnknown | kOdd;
        break;
      case CallEffect::Copy:
      case CallEffect::Append:
      case CallEffect::Format:
        // snprintf(NULL, 0, ...) only measures.
        if (!null(st[0])) {
          fill_heap(st[0], kOpaque);
          smash(st[0]);
        }
        if (effect == CallEffect::Copy) result = st[0];
        if (effect == CallEffect::Append && st[0]) result = st[0] | kIndexed | kOdd;
        break;
      case CallEffect::Resize:
      case CallEffect::Free:
        release(st[0]);
        [[fallthrough]];
      case CallEffect::Fresh:
      case CallEffect::Duplicate:
        if (effect == CallEffect::Free) break;
        result = 1ULL << (8u + i);
        for (uint32_t j = 0; j < 32u; ++j)
          if (effect == CallEffect::Resize && (source & (1ULL << (8u + j)))) remember(heap[i], heap[j]);
        // REG-RETURN-POINTER-JOIN: another iteration makes a second
        // object while the first one is still in use.
        for (uint32_t r = 0; r < kSlots + slots; ++r)
          if (effect != CallEffect::Resize && (r < kSp || r >= kSlots) && !(st[r] & kFrame))
            repeated |= st[r] & result & kSites;
        break;
    }
    clobber();
    if (gp) set(0u, result);
  }
  // An unwritten argument register holds garbage which no conforming
  // caller passes on. X0 may be the result of the call.
  void clobber() {
    for (uint32_t r = 0; r <= 18u; ++r) st[r] = kOpaque;
    st[30] = kOpaque;
    st[kWritten] = 1u;
  }

  // CMP X0,#0 is a null test only when every consumer asks EQ or NE.
  // REG-CROSS-BLOCK-FLAGS (test_pointer_inputs). CMP X0,#0;
  // B.EQ; B.LE is a signed test of X0. Follow NZCV into the successors
  // until it is redefined, or dead at a call or a return.
  bool equality_only(uint32_t k) const {
    uint64_t seen[2]{};
    uint8_t work[kMaxBlocks];
    uint32_t count = 0u, b = block;
    bool found = false;
    for (++k;;) {
      bool dead = false;
      for (const uint32_t end = fn.blk_end[b]; !dead && k < end; ++k) {
        const auto& d = fn.dec[k];
        switch (d.kind) {
          case DEC_B_COND: case DEC_COND_SEL:
            if ((d.kind == DEC_B_COND ? d.subop : d.aux) > 1u) return false;
            found = true;
            break;
          case DEC_CCMP_IMM: case DEC_CCMP_REG: case DEC_ADD_CARRY: case DEC_FP_CSEL: case DEC_FP_CCMP:
          case DEC_MRS: case DEC_MSR: case DEC_MSR_IMM: case DEC_SVC: case DEC_SYS: case DEC_SYSL: case DEC_INVALID:
            return false;
          case DEC_BL: case DEC_BLR: case DEC_B_TAIL: case DEC_RET:
            dead = true;
            break;
          default:
            dead = d.flags & DEC_FLAG_SETS_FLAGS;
            break;
        }
      }
      for (uint32_t j = fn.succ_off[b]; !dead && j < fn.succ_off[b + 1u]; ++j) {
        const auto next = static_cast<uint32_t>(fn.succ_dst[j]);
        if (next >= fn.num_blocks) return false;
        if (seen[next >> 6u] >> (next & 63u) & 1u) continue;
        seen[next >> 6u] |= 1ULL << (next & 63u);
        work[count++] = static_cast<uint8_t>(next);
      }
      if (!count) return found;
      b = work[--count];
      k = fn.blk_start[b];
    }
  }

  void step(uint32_t k) {
    const auto& d = fn.dec[k];
    here = k;
    const auto w = words[k];
    const bool wide = d.width == 64u;
    switch (d.kind) {
      case DEC_NOP: case DEC_B: case DEC_B_COND: case DEC_TRAP: case DEC_BARRIER:
        return;
      case DEC_RET:
        if (d.rn != 30u) failed = true;
        return;
      case DEC_ADD_IMM: case DEC_SUB_IMM: case DEC_SP_ADD_IMM: case DEC_FP_FROM_SP: case DEC_SP_FROM_FP: {
        const auto imm = static_cast<int64_t>((w >> 10u) & 4095u) << ((w >> 22u) & 1u ? 12u : 0u);
        const bool sub = (w >> 30u) & 1u, flags = (w >> 29u) & 1u;
        const uint32_t rd = w & 31u;
        V v = st[(w >> 5u) & 31u];
        if (flags) compare(v, imm ? kInteger : kNull, equality_only(k));
        if (!(w >> 31u)) {
          scalar(v);
          v = kWord | kOdd;
        } else {
          v = moved(v, sub ? -imm : imm);
        }
        // REG-ALLOCATOR-SPILL: ADD X2,SP,#24 may become an alias.
        if ((v & kFrames) && rd != 29u && rd != kSp) live = false;
        if (rd == kSp && !flags) {
          if (!(v & kFrame) || offset(v) > 0) failed = true;
          if (st[kSp] != v) invalidate_frame();
          st[kSp] = v;
        } else {
          set(rd, v);
        }
        return;
      }
      case DEC_ADD_REG: case DEC_SUB_REG: case DEC_ADD_EXT: case DEC_SUB_EXT: {
        const bool ext = d.kind == DEC_ADD_EXT || d.kind == DEC_SUB_EXT;
        const bool sub = d.kind == DEC_SUB_REG || d.kind == DEC_SUB_EXT;
        const bool flags = d.flags & DEC_FLAG_SETS_FLAGS;
        const V a = ext ? st[d.rn] : reg(d.rn);
        V b = reg(d.rm);
        if (!wide) {
          scalar(a);
          scalar(b);
          set(d.rd, kWord | kOdd);
          if (ext && d.rd == 31u && !flags) failed = true;
          return;
        }
        b = ext ? extended(b, d.subop, d.aux) : shifted(b, d.subop, d.aux);
        if (flags) compare(a, b, equality_only(k));
        if (flags && d.rd == 31u) return;
        const V v = d.kind == DEC_ADD_REG && d.rn == 31u ? b : sub ? minus(a, b) : plus(a, b);
        if (v & kFrames) live = false;
        if (ext && d.rd == 31u) failed = true;
        set(d.rd, v);
        return;
      }
      case DEC_LOGIC_REG:
        if (wide && (w & 0xffe0ffe0u) == 0xaa0003e0u) {
          const V v = reg(d.rm);
          if (v & kFrames) live = false;
          set(d.rd, v);
          return;
        }
        break;
      case DEC_LOGIC_IMM:
        if (d.rd == 31u && d.subop != 3u) failed = true;
        if (d.rn == 31u || (d.subop == 0u && !(d.imm_u >> 31u))) {
          scalar(reg(d.rn));
          set(d.rd, d.rn == 31u && wide && d.imm_u >> 16u ? kAbsConst : kInteger);
          return;
        }
        break;
      case DEC_MOVZ:
        // An absolute table address is no index: MOVZ X1,#1,LSL #16;
        // LDRB W0,[X1,X0] does not dereference X0.
        set(d.rd, !d.imm_u ? kNull : d.aux && wide ? kAbsConst : kInteger);
        return;
      case DEC_MOVK:
        scalar(reg(d.rd));
        set(d.rd, wide ? kAbsConst : kWord | kOdd);
        return;
      case DEC_MOVN:
        set(d.rd, !wide ? kWord | kOdd : d.aux && d.imm_u ? kAbsConst : kInteger);
        return;
      case DEC_SBFM: case DEC_UBFM: {
        const bool sign = d.kind == DEC_SBFM;
        V v = reg(d.rn);
        scalar(v);
        if (!wide) v = kWord | kOdd;
        else if (d.aux2 <= 31u && (d.aux > d.aux2 || !d.aux))  // (sign) extend a word, then shift
          v = shifted(sign || d.aux2 < 31u ? kInteger : kWord | kOdd, 0u, d.aux ? 64u - d.aux : 0u);
        else if (d.aux > d.aux2) v = shifted(v & (kPointer | kFrames) ? kOpaque : v, 0u, 64u - d.aux);
        else v = d.aux >= 32u || !(v & (kUnknown | kPointer)) ? kInteger : kOpaque;
        set(d.rd, v);
        return;
      }
      case DEC_MADD: case DEC_MSUB: case DEC_SMADDL: case DEC_SMSUBL: case DEC_UMADDL: case DEC_UMSUBL: {
        const V a = reg(d.rn), b = reg(d.rm);
        scalar(a);
        scalar(b);
        if (!wide) break;
        const V product = (d.kind == DEC_MADD || d.kind == DEC_MSUB) && ((a | b) & (kUnknown | kPointer))
                              ? kOpaque : kInteger | kWide | ((a | b) & kWord);
        set(d.rd, d.ra == 31u ? product : plus(reg(d.ra), product));
        return;
      }
      case DEC_COND_SEL: {
        if (!wide) break;
        const V b = reg(d.rm);
        if (d.subop) scalar(b);
        set(d.rd, join(reg(d.rn), d.subop ? b & (kUnknown | kPointer) ? kOpaque : kInteger | (b & kWide) : b));
        return;
      }
      case DEC_CCMP_IMM: case DEC_CCMP_REG:
        if (!wide) break;
        compare(reg(d.rn), d.kind == DEC_CCMP_REG ? reg(d.rm) : d.imm_u ? kInteger : kNull,
                equality_only(k));
        return;
      case DEC_CBZ: case DEC_CBNZ:
        if (!wide) scalar(reg(d.rd));
        return;
      case DEC_ADR: case DEC_ADRP:
        set(d.rd, kGlobal);
        return;
      case DEC_LDR_LIT:
        if (!(d.flags & DEC_FLAG_FP_SIMD)) set(d.rd, kOpaque);
        return;
      case DEC_MEM_LOAD: case DEC_MEM_STORE: case DEC_LDP: case DEC_STP: {
        const bool pair = d.kind == DEC_LDP || d.kind == DEC_STP;
        const bool loads = d.kind == DEC_MEM_LOAD || d.kind == DEC_LDP;
        const bool gp = !(d.flags & DEC_FLAG_FP_SIMD);
        const uint32_t bytes = d.aux;
        if (!bytes || d.addr_mode == ADDR_UNPRIVILEGED) failed = true;
        const V base = st[d.rn];
        V at = base;
        if (d.addr_mode == ADDR_REG_OFFSET) at = plus(base, extended(reg(d.rm), d.aux2, d.subop));
        else if (d.addr_mode != ADDR_POST_INDEX) at = moved(base, d.imm_s);
        V got[2]{};
        for (uint32_t n = 0; n < (pair ? 2u : 1u); ++n) {
          const V ea = moved(at, static_cast<int64_t>(n) * bytes);
          const uint32_t rt = n ? d.rm : d.rd;
          if (loads) got[n] = load(ea, bytes, gp, bytes >= 8u, d.flags & DEC_FLAG_SIGNED);
          else store(ea, bytes, gp, gp ? reg(rt) : kOpaque);
        }
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) {
          const V next = d.addr_mode == ADDR_PRE_INDEX ? at : moved(base, d.imm_s);
          if (d.rn == kSp && (!(next & kFrame) || offset(next) > 0)) failed = true;
          if (d.rn == kSp) {
            if (st[kSp] != next) invalidate_frame();
            st[kSp] = next;
          } else set(d.rn, next);
        }
        if (loads && gp) {
          set(d.rd, got[0]);
          if (pair) set(d.rm, got[1]);
        }
        return;
      }
      case DEC_SIMD_STRUCT_LDST: {
        const V base = st[d.rn];
        if (base & kFrames) failed = true;
        address(base, !(d.aux & 0x80u));
        mixed(base);
        if (!(d.aux & 0x80u)) {
          fill_heap(base, kOpaque);
          smash(base | kIndexed);
        }
        if (d.addr_mode == ADDR_POST_INDEX) {
          // PR #10308 / 5120583464: LD1 {v0.b}[0],[x19],#1 advances
          // one byte, so an ensuing pointer-width load spans two cells.
          // All SIMD structure forms supply the immediate stride in imm_u.
          const V next = d.rm == 31u ? moved(base, static_cast<int64_t>(d.imm_u)) : plus(base, reg(d.rm));
          if (d.rn == kSp) failed = true;
          else set(d.rn, next);
        }
        return;
      }
      case DEC_BL: case DEC_B_TAIL:
        call(k);
        return;
      case DEC_BLR:
        scalar(reg(d.rn));
        for (uint32_t a = 0; a < 9u; ++a) scalar(st[a]);
        stack_arguments(false);
        smash(kOpaque);
        live = false;
        clobber();
        return;
      case DEC_BR:
        // REG-INDIRECT-TAIL (test_pointer_inputs, G-RECOMPILE
        // 1819 and 1822). BR X2 leaves the function with X0 as an
        // argument of unknown type. Only a resolved jump table stays.
        if (fn.succ_off[block] == fn.succ_off[block + 1u]) failed = true;
        scalar(reg(d.rn));
        return;
      case DEC_PAC:
        // REG-AUTHENTICATED-CALL (test_pointer_inputs). BLRAAZ X1
        // after ADD X0,SP,#16 exposes the saved X0 to an unknown callee.
        // Signing X30 or stripping a code pointer is an integer use.
        switch (d.subop) {
          case PAC_PACIASP: case PAC_AUTIASP: case PAC_PACIBSP: case PAC_AUTIBSP: case PAC_XPACI: case PAC_XPACD:
          case PAC_XPACLRI: case PAC_DATA: case PAC_DATA_Z: case PAC_GA:
            break;
          default:  // RETAA, BRAA, BLRAA and their variants
            failed = true;
            return;
        }
        break;
      case DEC_ATOMIC_LDXR: case DEC_ATOMIC_STXR: case DEC_ATOMIC_RMW: case DEC_ATOMIC_SWP:
      case DEC_ATOMIC_CAS: case DEC_NEON_OPAQUE: case DEC_SVC: case DEC_MSR: case DEC_RCPC_LOAD:
      case DEC_RCPC_STORE: case DEC_STGP: case DEC_CASP: case DEC_SYS: case DEC_SYSL: case DEC_MSR_IMM:
      case DEC_INVALID:
        // STLUR X10,[X0] and DC ZVA,X0 store like STR does.
        failed = true;
        return;
      default:
        break;
    }
    // Everything else consumes integers. FMOV D0,X9 and DUP V0.2D,X9
    // count as such uses as well (REG-ADDRESS-TRANSFER).
    const auto e = arm64_reg_effects(w, d);
    bool integers = true;
    for (uint32_t r = 0; r < 31u; ++r) {
      if (!(e.reads & (1ULL << r))) continue;
      scalar(st[r]);
      integers &= !(st[r] & (kPointer | kUnknown | kFrames));
    }
    const V v = (e.reads & 0x7fffffffu) && integers && d.kind != DEC_PAC ? kInteger | kWide : kOpaque;
    const bool gp32 = d.width == 32u && d.kind != DEC_PAC && !(d.flags & DEC_FLAG_FP_SIMD);
    for (uint32_t r = 0; r < 31u; ++r)
      if (e.may_write & (1ULL << r)) set(r, gp32 ? kWord | kOdd : v);
  }

 public:
  PointerFlow(const IrV2Inputs& in, const SsaFunction& f, const SsaCallAbiTable& t)
      : fn(f), words(in.words), table(t) {}

  // verify(i) checks the complete library signature of a call. Its
  // arguments are certified separately, including explicit declarations.
  template <class Verify>
  bool run(hex::Arena& scratch, const IrV2Inputs& in, const char* const* names, const uint32_t* lens,
           const Verify& verify, PointerFacts& out) {
    const uint32_t n = fn.num_blocks;
    if (!words || !fn.dec || !n || n > kMaxBlocks || !fn.word_count || fn.word_count > kMaxWords ||
        in.swift_abi || in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || fn.inst_overflow ||
        !fn.pred_off || fn.pred_off[1] || !fn.succ_off || !fn.succ_dst || !fn.cfg.reachable_mask || !fn.insn_to_blk ||
        table.count > 32u || (table.count && !table.sites) ||
        (in.user_ctx && (in.user_ctx->var_type_count || in.user_ctx->var_struct_count ||
                         in.user_ctx->has_cxx_this_class()))) return false;
    int64_t size = 0;
    for (uint32_t k = 0; k < fn.word_count; ++k) {
      const auto& d = fn.dec[k];
      if (d.kind == DEC_SP_ADD_IMM && d.imm_s < 0) size -= d.imm_s;
      if (d.kind == DEC_STP && d.rn == 31u && d.addr_mode == ADDR_PRE_INDEX && d.imm_s < 0) size -= d.imm_s;
      if (d.kind == DEC_MEM_STORE && d.rn == 31u && d.addr_mode == ADDR_PRE_INDEX && d.imm_s < 0) size -= d.imm_s;
    }
    if (size > 8 * static_cast<int64_t>(kMaxSlots) || (size & 15)) return false;
    slots = static_cast<uint32_t>(size / 8);
    for (uint32_t i = 0; i < table.count; ++i)
      if (table.sites[i].call_inst_id >= fn.num_insts) return false;
    for (uint32_t i = 0; i < table.count; ++i) bind(in, i, names, lens, verify(i));

    hex::ArenaScope scope(scratch);
    const uint32_t stride = kSlots + slots;
    V* const states = hex::arena_alloc_zeroed<V>(scratch, (n + 1u) * stride);
    uses = hex::arena_alloc_zeroed<uint64_t>(scratch, 24u * kUseWords);
    fw_lo = scratch.alloc<uint8_t>(fn.word_count);
    fw_hi = scratch.alloc<uint8_t>(fn.word_count);
    fw_bytes = hex::arena_alloc_zeroed<uint8_t>(scratch, fn.word_count);
    if (!states || !uses || !fw_lo || !fw_hi || !fw_bytes) return false;
    hex::mem_set(fw_lo, kNoWrite, fn.word_count);
    hex::mem_set(fw_hi, kNoWrite, fn.word_count);
    writes = uses + 16u * kUseWords;
    st = states + n * stride;
    V* const entry = states;
    for (uint32_t i = 0; i < stride; ++i) entry[i] = kOpaque;
    for (uint32_t i = 0; i < 8u; ++i) entry[i] = 1ULL << i;
    for (uint32_t i = 19u; i < 31u; ++i) entry[i] |= kSaved;
    entry[kSp] = frame(0);
    entry[kDeadSites] = 0u;
    entry[kUntouched] = kInputs;
    for (uint32_t i = kWritten; i < kSlots; ++i) entry[i] = 0u;
    uint64_t seen[2]{1u, 0u}, dirty[2]{1u, 0u};
    uint32_t budget = 65536u;
    for (;;) {
      bool any = false;
      for (uint32_t b = 0; b < n && !failed; ++b) {
        const uint64_t bit = 1ULL << (b & 63u);
        if (!(publish ? seen[b >> 6u] & bit : dirty[b >> 6u] & bit)) continue;
        dirty[b >> 6u] &= ~bit;
        any = true;
        for (uint32_t i = 0; i < stride; ++i) st[i] = states[b * stride + i];
        const uint32_t start = fn.blk_start[b], end = fn.blk_end[b];
        if (start >= end || end > fn.word_count || !fn.cfg.reachable_mask[b] || end - start > budget) return false;
        budget -= end - start;
        block = b;
        for (uint32_t k = start; k < end && !failed; ++k) step(k);
        if (failed) return false;
        if (fn.terms[b].op == TERM_RET) {
          if (fn.dec[end - 1u].kind != DEC_RET || st[kSp] != frame(0)) return false;
          if (publish) finish();
          continue;
        }
        for (uint32_t j = fn.succ_off[b]; j < fn.succ_off[b + 1u]; ++j) {
          const auto next = static_cast<uint32_t>(fn.succ_dst[j]);
          if (next >= n) return false;
          const uint64_t to = 1ULL << (next & 63u);
          V* const into = states + next * stride;
          const bool first = !(seen[next >> 6u] & to);
          bool changed = first;
          for (uint32_t i = 0; i < stride; ++i) {
            const V v = first ? st[i] : join(into[i], st[i]);
            changed |= v != into[i];
            into[i] = v;
          }
          if (!(into[kSp] & kFrame)) return false;
          seen[next >> 6u] |= to;
          if (changed) dirty[next >> 6u] |= to;
        }
      }
      if (failed) return false;
      if (publish) break;
      if (heap_changed) {
        heap_changed = false;
        dirty[0] = seen[0];
        dirty[1] = seen[1];
      } else if (!any && empty) {
        for (uint32_t i = 0; i < 32u; ++i)
          if ((empty & (1u << i)) && !heap[i]) remember(heap[i], kOpaque);
        empty = 0u;
      } else if (!any) {
        // Conflicts seen before the fixed point remain conflicts, since
        // no value ever loses an origin. Evidence is not monotone.
        publish = live = true;
        budget = 65536u;
      }
    }
    judge();
    // REG-RETURNED-INPUT: LDR W9,[X0]; RET next to MOVZ X0,#1,LSL #16;
    // RET returns an integer. X0 takes part in it, whatever it is else.
    if (returns & kInt) scalar(returns);
    out.inputs = static_cast<uint8_t>(used & ~bad);
    const uint8_t elements = static_cast<uint8_t>((used & ~bad) >> 54u) & out.inputs;
    const V fresh = returns & kSites;
    bool allocator = false, mixed = false, table_of_pointers = false;
    uint32_t origins = 0u;
    for (uint32_t i = 0; i < table.count; ++i) {
      if (!(fresh & (1ULL << (8u + i)))) continue;
      const bool resized = sites[i].effect == CallEffect::Resize;
      allocator |= resized || sites[i].effect == CallEffect::Fresh;
      origins += !resized;
      // REG-RETURN-POINTER-JOIN: a pointer element next to an integer
      // or half-word element contradicts the recovered object.
      mixed |= (heap[i] & kSites) && (heap[i] & ~(kSites | kNull | kStale));
      table_of_pointers |= (heap[i] & kSites) != 0u;
    }
    // ... and the elements of one allocation say nothing about a second
    // one returned from another branch.
    mixed |= table_of_pointers && origins > 1u;
    const bool sound = returns_ok &&
        (!fresh || (allocator && live && !mixed && !(fresh & repeated)));
    out.allocation = sound && fresh && !(returns & ~(kSites | kNull | kStale));
    out.returned = static_cast<uint8_t>(returns);
    out.pointers = sound && (returns & (kInputs | kElements)) &&
        !((returns >> 54u) & 0xffu & ~static_cast<V>(elements));
    return true;
  }

 private:
  void finish() {
    const V v = st[0];
    if (!fn.has_ret_val || fn.ret_is_fp) return;
    if (fn.ret_width != 64u) {
      scalar(v);
      returns_ok = false;
      return;
    }
    if (v & kFrames) {  // the low half is an offset, not a set of inputs
      returns_ok = false;
      return;
    }
    // REG-RESIZE-LOOP (test_pointer_flow, he-101 and he-117). A new
    // realloc result can have the same site as its released predecessor.
    // Registers and slots already carry kDead for the old object, and
    // heap loads check released sites. Only external origins lack that
    // distinction and must be rejected here even through another alias.
    if (v & st[kDeadSites] & (kInputs | kElements)) returns_ok = false;
    // REG-ADDRESS-ENDPOINT: a returned X0 + W1 may be an integer sum.
    if (v & kIndexed) scalar(v);
    if (v & ~(kInputs | kSites | kElements | kGlobal | kNull | kStale)) returns_ok = false;
    returns |= v;
  }

  template <class Ok>
  void bind(const IrV2Inputs& in, uint32_t i, const char* const* names, const uint32_t* lens, Ok verified) {
    const auto& site = table.sites[i];
    Site& s = sites[i];
    s.site = &site;
    const auto& call = fn.insts[site.call_inst_id];
    const auto at = call.pc - fn.base_addr;
    // REG-STACK-FAIL-PC (test_stack_fail_binding). As for malloc, a PC
    // of base + 6, a dead call or a plain branch certifies no BL.
    const bool direct = !call.dead && call.pc >= fn.base_addr && !(at % 4u) && at / 4u < fn.word_count &&
                        fn.dec[at / 4u].pc == call.pc && fn.dec[at / 4u].kind == DEC_BL;
    s.stack_fail = direct && names && lens && names[i] &&
                   hex::StringView{names[i], lens[i]} == "__stack_chk_fail" &&
                   call.block < fn.num_blocks && fn.terms[call.block].op == TERM_TRAP &&
                   at / 4u + 1u == fn.blk_end[call.block];
    if (site.arg_count > hex::abi::kMaxClassifierArgs) return;
    hex::abi::CallPrototype proto{};
    const auto* declared = in.user_ctx ? in.user_ctx->lookup_call_proto(site.target) : nullptr;
    const bool named = site.library_proto && names && lens && names[i] && lens[i];
    const hex::StringView name = named ? hex::StringView{names[i], lens[i]} : hex::StringView{};
    const bool hosted = named && (name[0] != '_' || library_effect(name) != CallEffect::Opaque);
    const bool user = declared && !declared->proto_flags && !declared->leaf_evidence &&
                      declared->arg_count == site.arg_count;
    if (!(hosted || user) || call.dead || call.imm != site.target || !site.target ||
        call.pc < fn.base_addr || at % 4u || at / 4u >= fn.word_count ||
        !((call.op == OP_CALL && fn.dec[at / 4u].kind == DEC_BL) ||
          (call.op == OP_TAILCALL && fn.dec[at / 4u].kind == DEC_B_TAIL)) ||
        fn.dec[at / 4u].pc != call.pc || fn.dec[at / 4u].target_addr != site.target ||
        site.target - fn.base_addr < 4u * fn.word_count || !site.has_arg_proto() || site.proto_inferred ||
        site.callee_inferred || site.abi.call_target != site.target || site.abi.variant != in.abi_variant ||
        site.abi.uses_x8_sret || site.abi.ret.partial || !in.protos || !in.protos->resolve ||
        !in.protos->resolve(in.protos->user, site.target, site.call_inst_id, &proto) || !proto.has_args ||
        proto.name_only || proto.caller_inferred || proto.callee_inferred ||
        proto.library_proto != site.library_proto || proto.variadic != site.is_variadic) return;
    const uint32_t fixed = site.is_variadic ? site.fixed_param_count : site.arg_count;
    if (fixed > site.arg_count || fixed > 8u || (fixed && !proto.args) || proto.arg_count < fixed ||
        (!site.is_variadic && (site.partial || site.abi.partial || proto.arg_count != fixed))) return;
    uint32_t gp = 0u;
    for (uint32_t a = 0; a < fixed; ++a) {
      const auto& arg = site.abi.args[a];
      const bool pointer = arg.abi_class == hex::abi::AbiClass::POINTER;
      if (arg.kind != hex::decomp::ir::CallArgBindingKind::REG || arg.reg_count != 1u ||
          arg.param_index != static_cast<int32_t>(a) ||
          pointer != (proto.args[a].is_pointer == hex::abi::TriBool::TRUE_VAL) ||
          (pointer && (arg.bits != 64u || proto.args[a].bits != 64u)) ||
          arg.regs[0].bank != hex::abi::RegBank::GP || arg.regs[0].index != a) return;
      ++gp;
    }
    s.args = gp == fixed;
    if (named) s.effect = library_effect(name);
    s.verified = verified && named;
  }
};

// Record proven inputs without replacing a declared, named or otherwise
// stronger type. Shared by both address analyses.
inline bool publish_address_inputs(const SsaFunction& fn, const IrTypeMap& types, uint32_t candidate,
                                   CType (&params)[8]) {
  bool found = false;
  for (uint32_t id = 0; candidate && id < fn.num_insts; ++id) {
    const auto& p = fn.insts[id];
    if (p.dead || p.op != OP_PARAM || p.block || p.reg_class != REG_CLASS_GP || p.width != 64u ||
        p.imm >= 8u || p.slot != reg_slot_gp(p.imm) || params[p.imm].is_known() ||
        !(candidate & (1u << p.imm)) || types.source_of(id) > TypeSource::INFERRED) continue;
    const auto type = types.type_of(id);
    if (type.name_len || type.til_tid != TIL_TYPE_UNKNOWN ||
        (!type.is_unknown() && !((type.kind == TypeKind::INT_N || type.kind == TypeKind::UINT_N) &&
                                 type.bit_width == 64u))) continue;
    params[p.imm] = CType::ptr_to(CType::void_t());
    found = true;
  }
  return found;
}

inline bool infer_address_inputs(hex::Arena& scratch, const IrV2Inputs& in, const SsaFunction& fn,
                                 const IrTypeMap& types, const SsaCallAbiTable& table,
                                 const char* const* names, const uint32_t* lens, CType (&params)[8]) {
  if (!in.words || !fn.dec || !fn.num_blocks || !fn.word_count || in.swift_abi || fn.inst_overflow || fn.irreducible_cfg ||
      in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || fn.num_blocks > 64u ||
      !fn.pred_off || !fn.pred_src || fn.pred_off[1] || !fn.cfg.reachable_mask ||
      !fn.cfg.dom_tin || !fn.cfg.dom_tout || fn.word_count > 1024u || fn.num_insts > 4096u ||
      fn.num_phi_args > 4096u || fn.num_call_args > 4096u ||
      table.count > 32u || fn.num_call_snaps != table.count ||
      (table.count && (!table.sites || !fn.call_snaps || !fn.call_args)) ||
      (in.user_ctx && (in.user_ctx->var_type_count || in.user_ctx->var_struct_count ||
                       in.user_ctx->has_cxx_this_class()))) return false;

  uint32_t candidate = 0u, readonly_calls = 0u, search_calls = 0u, saves[8]{};
  AddressConflicts conflict;
  uint32_t flow_budget = 32768u;
  // The actual argument register, its snapshot and the classified
  // prototype must agree. OP_CALL's legacy src0..2 are not arguments.
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    if (site.call_inst_id >= fn.num_insts || site.arg_count > hex::abi::kMaxClassifierArgs) return false;
    const auto& call = fn.insts[site.call_inst_id];
    // REG-ADDRESS-INPUT: an inferred arity or a name-only match can
    // look like a pointer in the ABI table. Require an independent
    // declaration from a verified import or explicit user prototype.
    const auto* declared = in.user_ctx ? in.user_ctx->lookup_call_proto(site.target) : nullptr;
    hex::abi::CallPrototype proto{};
    const bool hosted = site.library_proto && names && lens && names[i] && lens[i] && names[i][0] != '_';
    if (call.op != OP_CALL || call.call_arg_off > fn.num_call_args ||
        call.call_arg_cnt > fn.num_call_args - call.call_arg_off || site.variadic_arg_count > 16u) return false;
    const bool user_proto = declared && !declared->proto_flags && !declared->leaf_evidence &&
                            declared->arg_count == site.arg_count;
    const bool verified = (hosted || user_proto) &&
        site.has_arg_proto() && !site.partial && !site.abi.partial && !site.proto_inferred &&
        !site.callee_inferred && !site.is_variadic && site.target &&
        site.target - fn.base_addr >= 4u * fn.word_count && site.abi.call_target == site.target &&
        site.abi.variant == in.abi_variant && !call.dead && call.imm == site.target &&
        call.call_arg_cnt == site.arg_count && in.protos && in.protos->resolve &&
        in.protos->resolve(in.protos->user, site.target, site.call_inst_id, &proto) &&
        proto.has_args && proto.args && !proto.name_only && !proto.caller_inferred && !proto.callee_inferred &&
        !proto.variadic && proto.library_proto == site.library_proto && proto.arg_count == site.arg_count;
    if (verified && hosted && site.arg_count <= 8u && reads_only_input({names[i], lens[i]}) &&
        library_signature(site, {names[i], lens[i]}, site.arg_count, CType::u(64u)))
      readonly_calls |= 1u << i;
    if ((readonly_calls & (1u << i)) && returns_interior({names[i], lens[i]})) search_calls |= 1u << i;
    const SsaCallRegSnapshot* snap = nullptr;
    for (uint32_t j = 0; j < fn.num_call_snaps; ++j)
      if (fn.call_snaps[j].call_inst == site.call_inst_id) snap = &fn.call_snaps[j];
    conflict.mark(site.sret_value_id);
    for (uint32_t v = 0; v < site.variadic_arg_count; ++v) conflict.mark(site.variadic_arg_ids[v]);
    for (uint32_t a = site.arg_count; a < call.call_arg_cnt; ++a)
      conflict.mark(fn.call_args[call.call_arg_off + a]);
    for (uint32_t a = 0; a < site.arg_count; ++a) {
      const auto id = site.arg_value_ids[a];
      const auto& arg = site.abi.args[a];
      if (arg.reg_count > hex::abi::kMaxClassifierPieces) return false;
      if (!verified || id >= fn.num_insts || arg.abi_class != hex::abi::AbiClass::POINTER ||
          proto.args[a].is_pointer != hex::abi::TriBool::TRUE_VAL ||
          proto.args[a].bits != 64u || arg.param_index != static_cast<int32_t>(a) ||
          fn.call_args[call.call_arg_off + a] != id || site.arg_piece_value_ids[a][0] != id ||
          arg.kind != hex::decomp::ir::CallArgBindingKind::REG || arg.reg_count != 1u ||
          arg.bits != 64u || arg.regs[0].bank != hex::abi::RegBank::GP || arg.regs[0].index >= 8u ||
          !snap || snap->gp[arg.regs[0].index] != id) {
        conflict.mark(id);
        if (a < call.call_arg_cnt) conflict.mark(fn.call_args[call.call_arg_off + a]);
        for (uint32_t k = 0; k < arg.reg_count; ++k) conflict.mark(site.arg_piece_value_ids[a][k]);
        continue;
      }
      const auto& v = fn.insts[id];
      const bool direct = v.op == OP_PARAM && v.reg_class == REG_CLASS_GP && v.imm < 8u;
      const uint8_t reg = arg.regs[0].index;
      if (direct && reaches_library_argument(fn, in.words, call, reg, v.imm)) {
        candidate |= 1u << v.imm;
      } else if (v.op == OP_ADD) {
        const auto input = slice_input(fn, in.words, call, v, reg, flow_budget);
        if (input < 8u) candidate |= 1u << input;
      } else if (v.op == OP_MEM_LOAD && v.block == call.block && v.width == 64u && v.mem_bytes == 8u &&
                 !v.mem_flags && v.reg_class == REG_CLASS_GP && call.pc == v.pc + 4u) {
        const auto k = (v.pc - fn.base_addr) / 4u;
        if (k >= fn.word_count - 1u || fn.dec[k].rd != reg || fn.dec[k + 1u].kind != DEC_BL ||
            fn.dec[k + 1u].target_addr != site.target) continue;
        uint32_t save = 0u;
        const auto input = !v.block ? entry_spill_input(fn, in.words, k, table, readonly_calls, save)
                                    : first_spill_input(fn, in.words, v, save, flow_budget);
        if (input < 8u) {
          candidate |= 1u << input;
          saves[input] = save;
        }
      }
    }
  }
  // Each walk contributes only on success. Exhaustion never supplies a
  // missing predecessor, and the scalar-conflict checks still run in full.
  uint32_t budget = 32768u;
  for (uint32_t i = 0; i < fn.num_insts && budget; ++i) {
    const auto& use = fn.insts[i];
    if (use.dead || (use.op != OP_MEM_LOAD && use.op != OP_MEM_STORE && use.op != OP_LOAD &&
                     use.op != OP_NEON_INTRINSIC) ||
        use.block >= fn.num_blocks || !fn.cfg.reachable_mask[use.block]) continue;
    const auto k = (use.pc - fn.base_addr) / 4u;
    if (k >= fn.word_count) continue;
    const auto& d = fn.dec[k];
    if (d.rn >= 31u || (d.kind != DEC_MEM_LOAD && d.kind != DEC_MEM_STORE &&
        d.kind != DEC_STP && d.kind != DEC_LDP && d.kind != DEC_SIMD_STRUCT_LDST)) continue;
    if (d.addr_mode == ADDR_REG_OFFSET &&
        (d.rm >= 31u || (initial_address_register(fn, in.words, use, d.rm, true, budget) != 0u &&
                         !counter_index(fn, in.words, use, d.rm, flow_budget)))) continue;
    const auto gp = initial_address_register(fn, in.words, use, d.rn, false, budget);
    if (gp < 8u) candidate |= 1u << gp;
    else if (flow_budget) {
      uint32_t save = 0u;
      const auto input = array_spill_input(fn, in.words, use, save, flow_budget);
      if (input < 8u) {
        candidate |= 1u << input;
        saves[input] = save;
      }
    }
  }

  if (!candidate || !conflict.propagate(scratch, fn, in.words, table, readonly_calls, search_calls, saves,
                                         candidate, flow_budget)) return false;
  for (uint32_t id = 0; id < fn.num_insts; ++id) {
    const auto& p = fn.insts[id];
    if (p.op == OP_PARAM && p.reg_class == REG_CLASS_GP && p.imm < 8u && conflict.has(id))
      candidate &= ~(1u << p.imm);
  }
  return publish_address_inputs(fn, types, candidate, params);
}

// REG-SSA-LIBRARY-SPILL (test_forwarded_string_inputs). STR X2,[SP,#24]
// and LDR X1,[SP,#24] can carry a library argument even across a loop.
// Require one entry save, one static reload and a private fixed frame.
// STR WZR,[SP,#28] on any backedge kills that fact. This is a type edge
// only. The actual store, load and call retain their original SSA values.
inline uint32_t spilled_string_input(const SsaFunction& fn, const uint32_t* words, const IrTypeMap& types,
                                     const SsaCallAbiTable& table, const char* const* names,
                                     const uint32_t* lens, const CFuncSig* const* sigs,
                                     uint32_t call_id, uint32_t arg) {
  const uint32_t n = fn.word_count;
  if (n < 7u || n > 256u || fn.num_insts > 1024u || !fn.insn_to_blk || !fn.cfg.dom_tin ||
      !fn.cfg.dom_tout || fn.blk_end[0] < 2u || (words[0] & 0xffc07fffu) != 0xa9807bfdu ||
      words[1] != 0x910003fdu || words[n - 1u] != 0xd65f03c0u ||
      fn.insn_to_blk[n - 1u] != fn.insn_to_blk[n - 2u]) return kNoVal;
  const uint32_t slots = 128u - ((words[0] >> 15u) & 127u);
  if (slots < 4u || slots > 32u || (slots & 1u) ||
      words[n - 2u] != (0xa8c07bfdu | (slots << 15u))) return kNoVal;

  const auto& call = fn.insts[call_id];
  const uint32_t value = fn.call_args[call.call_arg_off + arg];
  const auto& load = fn.insts[value];
  const auto at = (load.pc - fn.base_addr) / 4u;
  const auto bl = (call.pc - fn.base_addr) / 4u;
  if (load.dead || load.op != OP_MEM_LOAD || load.reg_class != REG_CLASS_GP || load.width != 64u ||
      load.mem_bytes != 8u || load.mem_flags || load.block != call.block || at >= bl || bl >= n ||
      fn.insn_to_blk[at] != load.block || fn.insn_to_blk[bl] != call.block ||
      fn.dec[bl].kind != DEC_BL || fn.dec[bl].target_addr != call.imm ||
      (words[at] & 0xffc003ffu) != (0xf94003e0u | arg)) return kNoVal;
  // SSA can erase a W-register write between the X reload and BL.
  for (uint32_t k = at + 1u; k < bl; ++k)
    if (dec_insn_may_write_gp_reg(fn.dec[k], arg)) return kNoVal;
  const uint32_t slot = (words[at] >> 10u) & 4095u;
  if (slot < 2u || slot >= slots) return kNoVal;

  uint32_t save = kNoVal, calls = 0u;
  bool prefix = true, external = false;
  for (uint32_t k = 2u; k < n - 2u; ++k) {
    const auto& d = fn.dec[k];
    const auto w = words[k], b = fn.insn_to_blk[k];
    if (b >= fn.num_blocks || !fn.cfg.reachable_mask[b]) return kNoVal;
    prefix &= !b && d.kind == DEC_MEM_STORE && d.rn == 31u;
    switch (d.kind) {
      case DEC_MEM_LOAD:
      case DEC_MEM_STORE: {
        // Naturally aligned unsigned offsets never span two 8-byte slots.
        if ((w & 0x3f000000u) != 0x39000000u || d.rd == 29u || d.rn == 29u) return kNoVal;
        if (d.rn != 31u) {
          external |= d.kind == DEC_MEM_STORE;
          break;
        }
        const uint32_t width = 1u << (w >> 30u);
        const uint32_t off = ((w >> 10u) & 4095u) * width;
        if (off < 16u || off + width > slots * 8u) return kNoVal;
        if (off / 8u != slot || k == at) break;
        if (!prefix || width != 8u || d.rd >= 8u || save != kNoVal || k >= at) return kNoVal;
        save = k;
        break;
      }
      case DEC_BL:
        ++calls;
        break;
      case DEC_ADD_IMM: case DEC_SUB_IMM:
        // Neither an SP adjustment nor a copy of SP or FP is safe.
        if (d.rn == 31u || d.rn == 29u || (d.rd == 31u && !(w & (1u << 29u)))) return kNoVal;
        break;
      case DEC_ADD_REG: case DEC_SUB_REG: case DEC_LOGIC_REG:
        if (d.rm == 29u || d.rn == 29u) return kNoVal;
        break;
      case DEC_SBFM: case DEC_UBFM:
        if (d.rn == 29u) return kNoVal;
        break;
      case DEC_MOVZ: case DEC_MOVN: case DEC_B: case DEC_B_COND:
      case DEC_CBZ: case DEC_CBNZ: case DEC_NOP:
        break;
      default: return kNoVal;
    }
  }
  if (save == kNoVal || calls != table.count || !fn.dominates(0u, load.block)) return kNoVal;
  // All signatures were checked by library_string_inputs. Exclude callbacks,
  // output buffers and hidden stack arguments. For non-frame stores reuse
  // the allocator proof of the destination, including dominance of the BL.
  uint32_t allocator = kNoVal;
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    const auto& v = fn.insts[site.call_inst_id];
    const auto k = (v.pc - fn.base_addr) / 4u;
    // A target inside this function can carry a stale library label.
    if (site.target - fn.base_addr < 4u * n || k >= n || fn.dec[k].kind != DEC_BL ||
        fn.dec[k].target_addr != site.target || fn.insn_to_blk[k] != v.block ||
        site.abi.ret.partial || site.abi.gp_ret_mask != 1u || site.abi.fp_ret_mask ||
        site.ret_value_count != 1u || site.ret_value_ids[0] != site.call_inst_id) return kNoVal;
    const hex::StringView name{names[i], lens[i]};
    if (name == "realloc" || name == "malloc" || name == "calloc" || name == "aligned_alloc") {
      if (allocator != kNoVal || !sigs[i]->ret_type.equals(CType::ptr_to(CType::void_t()))) return kNoVal;
      allocator = site.call_inst_id;
    } else if (!reads_only_input(name)) return kNoVal;
  }
  if (external) {
    const auto exit = fn.insn_to_blk[n - 1u];
    if (allocator == kNoVal || exit >= fn.num_blocks || fn.terms[exit].op != TERM_RET ||
        fn.terms[exit].val >= fn.num_insts) return kNoVal;
    const auto& root = fn.insts[fn.terms[exit].val];
    auto verified = [&](const SsaCallSite& site, hex::StringView name) {
      for (uint32_t i = 0; i < table.count; ++i)
        if (&site == &table.sites[i])
          return library_signature(site, name, site.arg_count, sigs[i]->ret_type) == sigs[i];
      return false;
    };
    if (root.op != OP_MEM_LOAD ||
        spilled_allocation_id(fn, types, words, table, root, names, lens, verified, nullptr, &load) != allocator)
      return kNoVal;
  }

  uint32_t input = kNoVal;
  for (uint32_t i = 0; i < fn.num_insts; ++i) {
    const auto& st = fn.insts[i];
    if (st.dead || st.op != OP_MEM_STORE || st.pc != fn.dec[save].pc) continue;
    if (input != kNoVal || st.block || st.mem_bytes != 8u || st.mem_flags || st.src1 >= fn.num_insts)
      return kNoVal;
    input = st.src1;
  }
  if (input == kNoVal) return kNoVal;
  const auto& p = fn.insts[input];
  if (p.dead || p.op != OP_PARAM || p.block || p.reg_class != REG_CLASS_GP || p.width != 64u ||
      p.imm != fn.dec[save].rd || p.slot != reg_slot_gp(p.imm)) return kNoVal;
  const uint32_t ids[] = {input, value};
  for (auto id : ids) {
    const auto t = types.type_of(id);
    if (types.source_of(id) > TypeSource::INFERRED || fn.ret_gp_x1 == id || t.til_tid != TIL_TYPE_UNKNOWN ||
        !(t.is_unknown() || (t.kind == TypeKind::UINT_N && t.bit_width == 64u && !t.name_len))) return kNoVal;
    for (uint32_t b = 0; b < fn.num_blocks; ++b)
      if (fn.terms[b].val == id) return kNoVal;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead || v.op == OP_CALL_CLOBBER) continue;
      if (v.op == OP_CALL) {
        if (v.call_arg_off > fn.num_call_args || v.call_arg_cnt > fn.num_call_args - v.call_arg_off)
          return kNoVal;
        for (uint32_t a = 0; a < v.call_arg_cnt; ++a)
          if (fn.call_args[v.call_arg_off + a] == id && (id != value || i != call_id || a != arg))
            return kNoVal;
        continue;
      }
      if (id == input && v.op == OP_MEM_STORE && v.pc == fn.dec[save].pc) continue;
      if (v.src0 == id || v.src1 == id || v.src2 == id) return kNoVal;
      if (v.op != OP_PHI) continue;
      if (v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off) return kNoVal;
      for (uint32_t k = 0; k < v.phi_cnt; ++k)
        if (fn.phi_args[v.phi_off + k].val == id) return kNoVal;
    }
  }
  return static_cast<uint32_t>(p.imm);
}

// A name alone, a return-only prototype, or an argument used as an
// integer elsewhere cannot justify const char*. Require a complete
// direct call binding and agreement on every use of each forwarded
// parameter. Unknown slots stay unknown, including the return type.
template <typename Resolve>
bool library_string_inputs(const IrV2Inputs& in, const SsaFunction& fn, const IrTypeMap& types,
                           const SsaCallAbiTable& table, const char* const* names, const uint32_t* lens,
                           Resolve resolve, CType (&params)[8]) {
  if (!table.count || table.count > 16u || fn.num_call_snaps != table.count || !fn.call_snaps ||
      in.swift_abi || fn.inst_overflow || fn.irreducible_cfg ||
      in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || !in.words || !fn.dec ||
      !names || !lens || !fn.pred_off || !fn.pred_src || fn.pred_off[1] || !fn.cfg.reachable_mask ||
      fn.num_blocks > 64u || fn.word_count > 1024u || fn.num_insts > 4096u ||
      fn.num_phi_args > 4096u || fn.num_call_args > 4096u || !fn.call_args ||
      (in.user_ctx && (in.user_ctx->var_type_count || in.user_ctx->var_struct_count ||
                       in.user_ctx->has_cxx_this_class()))) return false;
  const CFuncSig* sigs[16]{};
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    if (!site.library_proto || !site.has_arg_proto() || site.partial || site.abi.partial ||
        site.is_variadic || site.proto_inferred || site.callee_inferred || site.arg_count > 8u ||
        site.abi.variant != in.abi_variant || site.call_inst_id >= fn.num_insts ||
        !site.target || site.target == fn.base_addr || site.abi.call_target != site.target) return false;
    const auto& call = fn.insts[site.call_inst_id];
    if (call.dead || call.op != OP_CALL || call.imm != site.target || call.call_arg_cnt != site.arg_count ||
        call.call_arg_off > fn.num_call_args || call.call_arg_cnt > fn.num_call_args - call.call_arg_off)
      return false;
    const SsaCallRegSnapshot* snap = nullptr;
    for (uint32_t j = 0; j < fn.num_call_snaps; ++j)
      if (fn.call_snaps[j].call_inst == site.call_inst_id) snap = &fn.call_snaps[j];
    if (!snap) return false;
    for (uint32_t a = 0; a < site.arg_count; ++a) {
      const auto& arg = site.abi.args[a];
      if (arg.kind != hex::decomp::ir::CallArgBindingKind::REG || arg.reg_count != 1u ||
          arg.regs[0].bank != hex::abi::RegBank::GP || arg.regs[0].index != a ||
          site.arg_value_ids[a] >= fn.num_insts || site.arg_value_ids[a] != site.arg_piece_value_ids[a][0] ||
          fn.call_args[call.call_arg_off + a] != site.arg_value_ids[a] ||
          snap->gp[a] != site.arg_value_ids[a]) return false;
    }
    sigs[i] = resolve(i);
    if (!sigs[i] || sigs[i]->param_count != site.arg_count) return false;
  }
  auto string = CType::custom("char", 8u, 1u);
  string.is_const = 1u;
  bool found = false;
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    for (uint32_t a = 0; a < site.arg_count; ++a) {
      if (!sigs[i]->param_types[a].equals(string) || fn.insts[site.arg_value_ids[a]].op != OP_MEM_LOAD)
        continue;
      const auto input = spilled_string_input(fn, in.words, types, table, names, lens, sigs, site.call_inst_id, a);
      if (input == kNoVal) continue;
      params[input] = string;
      found = true;
    }
  }
  for (uint32_t id = 0; id < fn.num_insts; ++id) {
    const auto& p = fn.insts[id];
    if (p.dead || p.op != OP_PARAM || p.block || p.reg_class != REG_CLASS_GP || p.width != 64u ||
        p.imm >= 8u || p.slot != reg_slot_gp(p.imm) || !types.type_of(id).is_unknown() ||
        types.source_of(id) > TypeSource::INFERRED || fn.ret_gp_x1 == id) continue;
    bool used = false, ok = true;
    for (uint32_t i = 0; ok && i < table.count; ++i) {
      const auto& site = table.sites[i];
      for (uint32_t a = 0; a < site.arg_count; ++a) {
        if (site.arg_value_ids[a] != id) continue;
        used = true;
        if (!sigs[i]->param_types[a].equals(string) ||
            !reaches_library_argument(fn, in.words, fn.insts[site.call_inst_id], a, p.imm)) {
          ok = false;
          break;
        }
      }
    }
    if (!used || !ok) continue;
    for (uint32_t b = 0; b < fn.num_blocks; ++b)
      if (fn.terms[b].val == id) ok = false;
    for (uint32_t i = 0; ok && i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead || v.op == OP_CALL_CLOBBER || v.op == OP_CALL) continue;
      if (v.src0 == id || v.src1 == id || v.src2 == id) ok = false;
      if (v.op != OP_PHI) continue;
      if (v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off) return false;
      for (uint32_t k = 0; k < v.phi_cnt; ++k)
        if (fn.phi_args[v.phi_off + k].val == id) ok = false;
    }
    if (ok) {
      params[p.imm] = string;
      found = true;
    }
  }
  return found;
}

}  // namespace hex::decompiler::ir::detail
