#pragma once

#include "decompiler/ir/elf_display_strings.hpp"
#include "decompiler/ir/ir_decompile.hpp"

namespace hex::decompiler::ir {

// Call-site evidence only: x1..x7 and v0..v7 are ordered *within* their
// respective banks. A constant, immutable printf format can interleave them;
// the register setup order cannot. Never override an explicit prototype.
struct ElfDisplayPrintf {
  enum class Arg : uint8_t { I32, U32, F64, CharPtr };
  struct Format {
    Arg args[15]{};
    uint8_t count = 0;
  };
  static bool parse(hex::StringView s, Format& out) {
    if (s.empty()) return false; // Missing evidence is not a zero-argument format.
    Format f{};
    unsigned gp = 1, fp = 0; // x0 is the format.
    for (size_t i = 0; i < s.size(); ++i) {
      if (s[i] != '%') continue;
      if (++i == s.size()) return false;
      if (s[i] == '%') continue;
      while (i < s.size() && (s[i] == '-' || s[i] == '+' || s[i] == ' ' || s[i] == '#' || s[i] == '0')) ++i;
      while (i < s.size() && s[i] >= '0' && s[i] <= '9') ++i;
      if (i < s.size() && s[i] == '.') {
        ++i;
        while (i < s.size() && s[i] >= '0' && s[i] <= '9') ++i;
      }
      if (i == s.size() || f.count >= 15u) return false;
      Arg arg;
      switch (s[i]) {
        case 'd': case 'i': case 'c': arg = Arg::I32; break;
        case 's': arg = Arg::CharPtr; break;
        case 'u': case 'x': case 'X': case 'o': arg = Arg::U32; break;
        case 'f': case 'F': case 'g': case 'G': case 'e': case 'E':
        case 'a': case 'A': arg = Arg::F64; break;
        default: return false; // *, n$, lengths, %n, %p, extensions, malformed.
      }
      if (arg == Arg::F64 ? ++fp > 8u : ++gp > 8u) return false;
      f.args[f.count++] = arg;
    }
    out = f;
    return true;
  }

  const SsaCallProtoLookup* base;
  const UserDecompileContext* user;
  const SsaFunction& fn;
  ElfDisplayStrings strings;
  struct Entry { uint64_t addr; Format fmt; bool valid; };
  Entry cached[16]{};
  unsigned used = 0;
  hex::abi::TypeDesc args[16]{};

  // Accept only the fully determined virtual address, not a pointer loaded
  // from memory, a narrowing cast or a guessed value at a control-flow join.
  bool address(uint32_t id, uint64_t& va, unsigned depth = 0) const {
    if (depth >= 8 || id >= fn.num_insts) return false;
    const auto& x = fn.insts[id];
    if (x.width != 64 || x.reg_class != REG_CLASS_GP) return false;
    if (x.op == OP_ADDR_GLOBAL) { va = x.imm; return true; }
    if (x.op == OP_COPY) return address(x.src0, va, depth + 1u);
    if (x.op != OP_ADD || x.src1 >= fn.num_insts || !address(x.src0, va, depth + 1u)) return false;
    const auto& offset = fn.insts[x.src1];
    if (offset.op != OP_CONST || offset.imm > UINT64_MAX - va) return false;
    va += offset.imm;
    return true;
  }

  bool verified(uint64_t target) const {
    if (!target || !user) return false;
    const auto* pe = user->lookup_call_proto(target);
    const auto* sym = user->lookup_name(target);
    // The host independently verifies the ELF PLT/JUMP_SLOT for a matching
    // import (inferred | verified_import). A local or renamed homonym is not libc.
    return pe && pe->proto_flags == (2u | 4u) && sym && hex::StringView(sym) == "printf";
  }

  const Format* format(uint64_t target, uint32_t id) {
    if (!fn.call_snaps || !fn.insts || fn.num_call_snaps > 128u || id >= fn.num_insts) return nullptr;
    const auto& call = fn.insts[id];
    // REG-MCP-ELF-PRINTF-TAIL: short_print in the shared AArch64 string fixture
    // moves W0 into W1 and branches directly to the verified printf import.
    // A sibling B uses the same argument banks. An indirect tail has no
    // exact target, so it cannot borrow this immutable-format evidence.
    const bool direct_tail = call.op == OP_TAILCALL && call.subop == 0u;
    if ((call.op != OP_CALL && !direct_tail) || call.imm != target) return nullptr;
    uint64_t addr = 0;
    for (uint32_t i = 0; i < fn.num_call_snaps; ++i) {
      if (fn.call_snaps[i].call_inst == id) {
        if (!address(fn.call_snaps[i].gp[0], addr)) return nullptr;
        break;
      }
    }
    if (!addr) return nullptr;
    unsigned n = 0;
    for (; n < used; ++n) if (cached[n].addr == addr) break;
    if (n == used) {
      if (used == 16) return nullptr;
      ++used;
      cached[n].addr = addr;
      cached[n].valid = parse(strings.at(addr, false, {}, true), cached[n].fmt);
    }
    return cached[n].valid ? &cached[n].fmt : nullptr;
  }

  bool already_evaluated(uint32_t id, uint32_t needle, unsigned depth) const {
    if (!depth || id >= fn.num_insts) return false;
    if (id == needle) return true;
    const auto& x = fn.insts[id];
    // Only data operands evaluated on this path. A phi/select input or a
    // memory/call edge is not a proof of another expression's evaluation.
    switch (x.op) {
      case OP_COPY: case OP_SEXT: case OP_ZEXT: case OP_FP_NEG: case OP_FP_ABS:
      case OP_FP_SQRT: case OP_FP_CVT: case OP_FP_MOV:
        return already_evaluated(x.src0, needle, depth - 1u);
      case OP_ADD: case OP_SUB: case OP_MUL: case OP_AND: case OP_OR: case OP_XOR:
      case OP_FP_ADD: case OP_FP_SUB: case OP_FP_MUL: case OP_FP_DIV:
        return already_evaluated(x.src0, needle, depth - 1u) ||
               already_evaluated(x.src1, needle, depth - 1u);
      default:
        return false;
    }
  }

  void remove_redundant_extras(SsaCallSite& site) const {
    // The immutable format will not consume an extra register. A value
    // already evaluated by a required operand need not be evaluated twice.
    // Unrelated preparations can carry independent effects. Leave those
    // live and visibly uncertain (or reject for recompilation).
    uint32_t n = 0;
    for (uint32_t i = 0; i < site.variadic_arg_count; ++i) {
      const uint32_t v = site.variadic_arg_ids[i];
      bool redundant = false;
      for (uint32_t a = 0; a < site.arg_count && !redundant; ++a)
        redundant = v < fn.num_insts && already_evaluated(site.arg_value_ids[a], v, 6u);
      if (!redundant) site.variadic_arg_ids[n++] = v;
    }
    site.variadic_arg_count = n;
    if (!n) site.variadic_order_unknown = false;
  }

  bool unproven_inputs(SsaCallSite& site) {
    const auto* f = format(site.target, site.call_inst_id);
    if (!f || site.arg_count != 1u + f->count) return true;
    for (unsigned i = 0; i < f->count; ++i)
      if (f->args[i] == Arg::CharPtr) site.printf_string_args |= static_cast<uint16_t>(1u << (i + 1u));
    remove_redundant_extras(site);
    if (site.variadic_arg_count) return true;
    // A format describes what printf reads, not the enclosing function's
    // formal parameters. A forwarded register can equally be an unspecified
    // live-in in an ill-formed caller. Retain its value without claiming proof.
    for (unsigned i = 1; i < site.arg_count; ++i) {
      uint32_t id = site.arg_value_ids[i];
      for (unsigned depth = 0; depth < 8; ++depth) {
        if (id >= fn.num_insts) return true;
        const auto& inst = fn.insts[id];
        if (inst.op == OP_CALL_CLOBBER) return true;
        if (inst.op == OP_PARAM) {
          const auto& binding = site.abi.args[i];
          // MOV W1,W0 establishes a genuine use of incoming X0, unlike
          // simply assuming that untouched X1 contains an argument.
          if (binding.reg_count != 1u || inst.imm == binding.regs[0].index) return true;
          break;
        }
        if (inst.op != OP_COPY && inst.op != OP_ZEXT && inst.op != OP_SEXT) break;
        id = inst.src0;
        if (depth == 7) return true;
      }
    }
    return false;
  }

  bool lookup(uint64_t target, uint32_t id, hex::abi::CallPrototype* p) {
    if (!base->resolve(base->user, target, id, p)) return false;
    if (!p->library_proto || !p->variadic || !p->has_args || p->arg_count != 1 || !p->args ||
        !verified(target)) return true;
    const Format* source = format(target, id);
    if (!source) return true;
    const auto& f = *source;
    args[0] = p->args[0];
    for (unsigned i = 0; i < f.count; ++i) {
      const auto kind = f.args[i];
      auto& t = args[i + 1u];
      t = {};
      t.type_name = kind == Arg::F64 ? "double" : kind == Arg::CharPtr ? "const char *" :
                    kind == Arg::I32 ? "int" : "uint32_t";
      t.bits = (kind == Arg::F64 || kind == Arg::CharPtr) ? 64 : 32;
      t.bytes = t.bits / 8u;
      if (kind == Arg::CharPtr) t.is_pointer = hex::abi::TriBool::TRUE_VAL;
      else if (kind != Arg::F64) t.is_signed = kind == Arg::I32 ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
      t.variadic_param = true;
    }
    p->args = args;
    p->arg_count = 1u + f.count;
    p->fixed_param_count = 1;
    return true;
  }
  static bool resolve(void* ctx, uint64_t target, uint32_t id, hex::abi::CallPrototype* p) {
    return static_cast<ElfDisplayPrintf*>(ctx)->lookup(target, id, p);
  }
};
} // namespace hex::decompiler::ir
