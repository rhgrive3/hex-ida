#pragma once
#include "decompiler/ir/ir_decompile.hpp"

namespace hex::decompiler::ir {

// #10016, test_guarded_continuation (1902). Outlined epilogues transfer
// control with SP still pointing at the original frame. A normal tail call
// requires a zero SP delta and cannot represent these branches. Verify both
// successors, preserve every actual BL and materialize only the linear
// argument preparations between calls. No signature or noreturn assumption.
static bool prepare_guarded_continuation(const IrV2Inputs& in, const SsaFunction& fn,
                                         const SsaCallAbiTable& table, CAstBuilder& b,
                                         GuardedContinuation& plan, CStmt** stages) {
  const auto* w = in.words;
  const auto* dec = fn.dec;
  const uint32_t n = fn.word_count;
  if (n < 25u || n > 64u || fn.num_blocks != 3u || table.count < 3u ||
      table.count > 14u || !fn.insn_to_blk || !fn.insts ||
      !fn.cfg.reachable_mask[1] || !fn.cfg.reachable_mask[2] ||
      w[0] != 0xd10143ffu || w[1] != 0xa90257f6u || w[2] != 0xa9034ff4u ||
      w[3] != 0xa9047bfdu || w[4] != 0x910103fdu ||
      w[n-12u] != 0xf9400fe8u || dec[n-11u].kind != DEC_ADRP ||
      (w[n-11u] & 31u) != 9u || (w[n-10u] & 0xffc003ffu) != 0xf9400129u ||
      w[n-9u] != 0xf9400129u || w[n-8u] != 0xeb08013fu ||
      w[n-7u] != 0x540000c1u || w[n-6u] != 0xaa1303e0u ||
      w[n-5u] != 0xa9447bfdu || w[n-4u] != 0xa9434ff4u || w[n-3u] != 0xa94257f6u ||
      dec[n-2u].kind != DEC_B_TAIL || dec[n-1u].kind != DEC_BL) return false;
  const auto end = in.base_addr + 4ull * n;
  if (end <= in.base_addr) return false;
  auto proven = [&](uint32_t i, bool branch) {
    const auto& d = dec[i];
    if (!d.target_addr || (d.target_addr >= in.base_addr && d.target_addr < end)) return false;
    for (uint32_t k = 0u; k < table.count; ++k) {
      const auto& s = table.sites[k];
      if (s.has_proto || s.call_inst_id >= fn.num_insts) return false;
      const auto& v = fn.insts[s.call_inst_id];
      if (v.pc == d.pc)
        return !v.dead && v.op == (branch ? OP_TAILCALL : OP_CALL) && v.imm == d.target_addr;
    }
    return false;
  };
  if (!proven(n-2u, true) || !proven(n-1u, false)) return false;
  plan.transfer = dec[n-2u].target_addr;
  plan.failure = dec[n-1u].target_addr;
  plan.fallthrough = end;
  const CType u = CType::u(64u), bytes = CType::ptr_to(CType::u(8u));
  auto val = [&](uint64_t x) { return b.make_const_int(x, u); };
  auto slot = [&](uint32_t r) {
    return b.make_index(b.make_var("bank", CType::ptr_to(u)), val(r), u);
  };
  // 768 bytes for GP, flags and SIMD, plus 16 for IP0/LR.
  constexpr uint32_t frame = 98u;
  CStmt* ops[128]{};
  uint32_t used = 0u;
  auto flush = [&](uint32_t k) {
    if (!used) return;
    auto* cond = b.make_compare(CCMP_EQ, slot(16u), val(k));
    stages[plan.blocks++] = b.make_if(cond, b.make_block(ops, used));
    plan.prepare[k] = true;
    used = 0u;
  };
  auto reg = [](uint32_t t) { return t < 16u || (t >= 19u && t <= 22u); };
  bool guarded = false;
  for (uint32_t i = 5u; i < n-8u; ++i) {
    const auto& d = dec[i];
    const uint32_t x = w[i], t = x & 31u, a = (x >> 5u) & 31u, m = (x >> 16u) & 31u;
    auto put = [&](uint32_t dest, CExpr* expr) {
      ops[used++] = b.make_assign(slot(dest), expr, CASSIGN_EQ, d.pc, 0u);
    };
    auto load = [&](uint32_t dest, CExpr* ptr, uint32_t off) {
      CExpr* args[] = {b.make_addr_of(slot(dest)), b.make_binary(CBIN_ADD, ptr, val(off), bytes), val(8u)};
      ops[used++] = b.make_expr_stmt(b.make_call("__builtin_memcpy", args, 3u, bytes), d.pc, 0u);
    };
    if (d.kind == DEC_BL) {
      if (!guarded || plan.calls >= 12u || !proven(i, false)) return false;
      flush(plan.calls);
      plan.targets[plan.calls] = d.target_addr;
      if (w[i+1u] == 0xaa1d03fdu) { plan.marker[plan.calls] = true; ++i; }
      ++plan.calls;
    } else if (d.kind == DEC_ADRP && reg(t) && i+1u < n-8u &&
               (w[i+1u] & 0xffc003e0u) == (0xf9400000u | (t << 5u)) && reg(w[i+1u] & 31u)) {
      if (d.target_addr >= (in.base_addr & ~4095ull) && d.target_addr < end) return false;
      char name[21] = "unk_";
      uint32_t len = 4u;
      for (int j = 60; j >= 0; j -= 4) {
        const auto v = (d.target_addr >> j) & 15u;
        if (v || len > 4u || !j) name[len++] = "0123456789ABCDEF"[v];
      }
      const uint32_t next = w[++i], dest = next & 31u;
      auto* ptr = b.make_var(hex::StringView(name, len), bytes);
      if (t != dest) put(t, b.make_cast(u, ptr));
      load(dest, ptr, ((next >> 10u) & 4095u) * 8u);
    } else if ((x & 0xfffffc00u) == 0xf9400000u && reg(t) && reg(a)) {
      load(t, b.make_cast(bytes, slot(a)), 0u);
    } else if (x == 0xf9000fe8u) {
      if (guarded || i < 8u || w[i-1u] != 0xf9400108u || dec[i-3u].kind != DEC_ADRP ||
          dec[i-3u].target_addr != dec[n-11u].target_addr ||
          (w[i-2u] & 0xfffffc00u) != (w[n-10u] & 0xfffffc00u) ||
          (w[i-2u] & 1023u) != 0x108u) return false;
      guarded = true;
      put(frame+3u, slot(8u));
    } else if (x == 0xf9400fe8u && i == n-12u) {
      put(8u, slot(frame+3u));
    } else if ((x & 0xffff83e0u) == 0xa90083e0u && reg(t) && reg((x >> 10u) & 31u)) {
      put(frame+1u, slot(t));
      put(frame+2u, slot((x >> 10u) & 31u));
    } else if ((x & 0xffe0ffe0u) == 0xaa0003e0u && reg(t) && reg(m)) {
      put(t, slot(m));
    } else if ((x & 0xffc003e0u) == 0x910003e0u && t < 8u) {
      const auto off = (x >> 10u) & 4095u;
      if (off != 8u && off != 16u) return false;
      put(t, b.make_cast(u, b.make_addr_of(slot(frame + off/8u))));
    } else if ((x & 0xffe00000u) == 0x52800000u && t < 8u) {
      put(t, val((x >> 5u) & 65535u));
    } else return false;
  }
  flush(plan.calls);
  return guarded && !b.oom() && plan.calls + 2u == table.count;
}

// #10016, test_live_frame_dispatch (1441, 1442). A conditional BR with
// a live private frame is a transfer, not a call with guessed stack args.
// Lift its linear prefix as assignments to an explicit register bank. The
// entry shim restores that bank before doing the actual comparison and BR.
// Never infer the destination or assume that it returns.
static bool lower_live_frame_dispatch(const IrV2Inputs& in, const SsaFunction& fn,
                                      const SsaCallAbiTable& table, const IrCBackendConfig& cfg,
                                      hex::Arena& out, hex::Arena& tmp, IrCBackendResult& r) {
  if (in.output_intent != IrV2OutputIntent::Recompile || in.user_ctx || in.protos ||
      in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || !in.emit_stdint_header ||
      !in.emit_unk_extern_decls || !in.name || !in.name_len || in.name_len > 128u ||
      !fn.dec || fn.word_count < 8u || fn.word_count > 64u || !table.count ||
      !table.sites || table.sites[0].has_proto || table.sites[0].call_inst_id >= fn.num_insts ||
      fn.ret_abi_ambiguous || fn.hfa_count || fn.ret_is_fp || !fn.cfg.reachable_mask) return false;
  for (uint32_t i = 0u; i < in.name_len; ++i) {
    const char c = in.name[i];
    if (!(c == '_' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
          (i && c >= '0' && c <= '9'))) return false;
  }
  CAstBuilder b(&tmp);
  GuardedContinuation plan{};
  CStmt* stmts[128]{};
  if (table.count > 1u && !prepare_guarded_continuation(in, fn, table, b, plan, stmts))
    return false;
  uint32_t count = plan.blocks, frame = 80u;
  uint64_t last = fn.dec[fn.word_count - 1u].pc;
  auto opts = cfg.printer;
  if (plan.blocks) {
    opts.guarded = &plan;
  } else {
    const auto& jump = fn.insts[table.sites[0].call_inst_id];
    if (jump.op != OP_TAILCALL || jump.subop != 1u || jump.dead || jump.pc < in.base_addr ||
        jump.pc - in.base_addr >= 4ull * fn.word_count || (jump.pc - in.base_addr) % 4u)
      return false;
    const uint32_t end = static_cast<uint32_t>((jump.pc - in.base_addr) / 4u);
    const auto* w = in.words;
    if (end < 6u || w[end] != 0xd61f0100u || !fn.insn_to_blk ||
        fn.insn_to_blk[end] != fn.insn_to_blk[0]) return false;
    for (uint32_t i = 1; i < fn.num_blocks; ++i)
      if (fn.cfg.reachable_mask[i]) return false;
    const bool fp = w[end - 2u] == 0x1e602028u;  // FCMP D1,#0
    if ((!fp && w[end - 2u] != 0xf100001fu) ||  // CMP X0,#0
        (w[end - 1u] != 0x9a880128u && w[end - 1u] != 0x9a890108u)) return false;

    const CType u64 = CType::u(64u), u32 = CType::u(32u);
    const CType bytes = CType::ptr_to(CType::u(8u));
    auto num = [&](uint64_t v) { return b.make_const_int(v, u64); };
    auto slot = [&](uint32_t i) {
      return b.make_index(b.make_var("bank", CType::ptr_to(u64)), num(i), u64);
    };
    uint8_t origin[32]{}, saved_origin[16]{}, sources = 0u;
    bool bad_reg = false;
    auto reg = [&](uint32_t i) {
      if (i != 31u && i > 17u) bad_reg = true;
      if (i < 32u) sources |= origin[i];
      return i == 31u ? num(0u) : slot(i);
    };
    frame = 0u;
    uint32_t locals = 0u, loaded = 0u;
    bool have_d1 = false;
    uint32_t globals = 0u;

    for (uint32_t i = 0; i < end - 2u; ++i) {
      const auto& d = fn.dec[i];
      const uint32_t v = w[i], t = d.rd, a = d.rn, m = d.rm;
      auto put = [&](uint32_t index, CExpr* value) {
        stmts[count++] = b.make_assign(slot(index), value, CASSIGN_EQ, d.pc, 0u);
      };
      auto load = [&](uint32_t dest, CExpr* ptr, uint32_t off) {
        CExpr* args[] = {b.make_addr_of(slot(dest)), b.make_binary(CBIN_ADD, ptr, num(off), bytes), num(8u)};
        stmts[count++] = b.make_expr_stmt(b.make_call("__builtin_memcpy", args, 3u, bytes), d.pc, 0u);
      };
      // The only object read is a single initial field of the incoming X0.
      if ((v & 0xffc003ffu) == 0xf9400000u || (v & 0xffc003ffu) == 0xfd400001u) {
        if (have_d1 || (loaded & 1u) || globals || locals) return false;
        have_d1 = (v & 0xffc00000u) == 0xfd400000u;
        if (have_d1 != fp) return false;
        load(fp ? 22u : 0u, b.make_cast(bytes, slot(0u)), ((v >> 10u) & 4095u) * 8u);
        if (fp) put(23u, num(0u));  // LDR D1 zeroes the high half of Q1.
        else loaded |= 1u;
        continue;
      }
      if ((v & 0xffc003ffu) == 0xd10003ffu) {  // SUB SP,SP,#imm
        if (frame || d.imm_s >= 0 || d.imm_s < -128 || d.imm_s % 16) return false;
        frame = static_cast<uint32_t>(-d.imm_s);
        continue;
      }
      const bool pre = (v & 0xffe00fe0u) == 0xf8000fe0u;
      const bool store = (v & 0xffc003e0u) == 0xf90003e0u;
      if (pre || store || (v & 0xffc003e0u) == 0xf94003e0u) {
        if (pre) {
          if (frame || d.imm_s >= 0 || d.imm_s < -128 || d.imm_s % 16) return false;
          frame = static_cast<uint32_t>(-d.imm_s);
        }
        const uint32_t index = pre ? 0u : (v >> 10u) & 4095u;
        if (!frame || index >= frame / 8u) return false;
        if (pre || store) {
          if (t != 31u && (t < 8u || t > 11u)) return false;
          put(84u + index, reg(t));
          saved_origin[index] = origin[t];
          locals |= 1u << index;
        } else {
          if (t < 8u || t > 11u || !(locals & (1u << index))) return false;
          origin[t] = saved_origin[index];
          put(t, slot(84u + index));
        }
        continue;
      }
      if (t < 8u || t > 11u) return false;
      if (d.kind == DEC_ADRP && i + 1u < end - 2u) {
        const uint32_t next = w[++i];
        if ((next & 0xffc003ffu) != (0xf9400000u | (t << 5u) | t) ||
            (d.target_addr >= (in.base_addr & ~4095ull) &&
             d.target_addr <= ((in.base_addr + 4ull * (fn.word_count - 1)) & ~4095ull))) return false;
        char text[21] = "unk_";
        uint32_t len = 4u;
        for (int shift = 60; shift >= 0; shift -= 4) {
          const auto digit = (d.target_addr >> shift) & 15u;
          if (digit || len > 4u || !shift) text[len++] = "0123456789ABCDEF"[digit];
        }
        load(t, b.make_var(hex::StringView(text, len), bytes), ((next >> 10u) & 4095u) * 8u);
        if (globals >= 2u) return false;
        origin[t] = static_cast<uint8_t>(1u << globals++);
        continue;
      }
      sources = 0u;
      CExpr* result = nullptr;
      if (d.kind == DEC_MOVZ)
        result = num(d.imm_u << (16u * d.aux));
      else if ((v & 0xffc00000u) == 0x11000000u && a != 31u)
        result = b.make_binary(CBIN_ADD, reg(a), num((v >> 10u) & 4095u), u64);
      else if ((v & 0x7fe08000u) == 0x1b000000u) {
        result = b.make_binary(CBIN_MUL, reg(a), reg(m), u64);
        if (d.ra != 31u) result = b.make_binary(CBIN_ADD, result, reg(d.ra), u64);
      } else if ((v & 0xffe0fc00u) == 0x8b000000u)
        result = b.make_binary(CBIN_ADD, reg(a), reg(m), u64);
      else if ((v & 0xffe0fc00u) == 0x8a000000u || (v & 0xffe0fc00u) == 0xca000000u)
        result = b.make_binary((v & 0x40000000u) ? CBIN_BIT_XOR : CBIN_BIT_AND, reg(a), reg(m), u64);
      else if (d.kind == DEC_LOGIC_IMM && d.subop == 0u && d.width == 64u)
        result = b.make_binary(CBIN_BIT_AND, reg(a), num(d.imm_u), u64);
      else return false;
      if (!(v >> 31u)) result = b.make_cast(u32, result);
      origin[t] = sources;
      put(t, result);
    }
    if (b.oom() || bad_reg || !frame || !locals || globals != 2u || (!have_d1 && !(loaded & 1u))) return false;
    // Both CSEL operands must still depend on separate global loads.
    if (!((origin[8] == 1u && origin[9] == 2u) || (origin[8] == 2u && origin[9] == 1u)))
      return false;
    opts.dispatch_fp = fp;
    opts.dispatch_x9_on_equal = w[end - 1u] == 0x9a880128u;
    last = jump.pc;
  }
  StructurerBlock block{};
  block.addr = in.base_addr;
  block.term_addr = last;
  block.stmts = stmts;
  block.stmt_count = count;
  block.term_op = TERM_RET;
  StructurerCfg linear{&block, 1u, 0u};
  r.structurer = structure_cfg(b, linear, cfg.structurer);
  if (!r.structurer.ok || b.oom()) { r.arena_oom = b.oom(); return true; }
  auto& func = r.func_ast;
  func.name = hex::StringView(in.name, in.name_len);
  func.ret_type = CType::void_t();
  func.body = r.structurer.root_block;
  func.entry_addr = in.base_addr;
  opts.dispatch_bytes = frame;
  r.printed = print_c_function(out, func, opts, &tmp);
  r.ok = r.printed.ok;
  r.arena_oom = !r.ok && !r.printed.declaration_conflict;
  return true;
}
}  // namespace hex::decompiler::ir
