#pragma once
#include "decompiler/ir/ir_ssa.hpp"
#include "targets/arm64_decode.hpp"
#include "hex_core/arena.hpp"

// Pinpoint verification ABI. Rows carry raw instruction positions, not
// presentation row numbers. The JS reader translates positions for the UI.
namespace hex::verify {
using namespace hex::decompiler::ir;
constexpr uint32_t none = UINT32_MAX, sp = 31, zr = 64, fp = 32;
constexpr uint32_t max_rows = 6000, ssa_limit = 160;
enum Flag : uint32_t {
  Load=1, Store=2, Call=4, Ret=8, Branch=16, Conditional=32, Pair=64,
  Stack=128, Indexed=256, Pre=512, Post=1024, Imm=2048, Copy=4096,
  Join=8192, Self=16384, HasCompare=32768, Propagated=65536, Unknown=131072,
  Getter=262144, SetterArg=524288, Threshold=1048576, SetsFlags=2097152,
  UsesFlags=4194304, Clamp=8388608, Direct=16777216, Loop=33554432,
  BlockStart=67108864, Indirect=134217728, Shifted=268435456, Fused=536870912, Ref=1073741824
};
enum Op : uint32_t {
  NoOp, Mov, Add, Sub, Mul, Madd, Msub, Smull, Umull, Sdiv, Udiv,
  And, Orr, Eor, Bic, Lsl, Lsr, Asr, Neg, Mvn, Fadd, Fsub, Fmul, Fdiv,
  Fmadd, Fmsub, Fneg, Fmov, Fmax, Fmin, Fmaxnm, Fminnm, Movz, Movk,
  Sxtw, Uxtw, Sxth, Uxth, Sxtb, Uxtb, Csel, Csinc, Csinv, Csneg, Adds, Subs, Rev
};
enum UpdateKind : uint32_t { Write=1, Read, Transfer, Rmw, Compute };
enum UpdateFlag : uint32_t { IsSelf=1, Global=2, IsStack=4, IsHelper=8, Ambiguous=16, Unkeyed=32 };
enum Origin : uint32_t { NoOrigin, Immediate, Argument, Field, Result, Computed, StackValue, GlobalValue };
struct Row {
  int64_t disp;
  uint64_t imm, target, threshold;
  uint32_t flags, op, bits, dst, a, b, c, dst2, base, size, helper, guard, cmp_reg, self_mask;
  bool has(uint32_t mask) const { return (flags & mask) != 0; }
  bool writes(uint32_t r) const { return r < zr && (dst == r || dst2 == r ||
      (has(Pre|Post) && base == r)); }
  bool reads(uint32_t r) const { return r < zr && (r == a || r == b || r == c || r == base); }
};
struct Update {
  int64_t offset, from_offset;
  uint32_t kind, row, load, root, base, from, size, reg, first, count, score, flags, operation, origin;
};
struct Step {
  uint64_t value;
  uint32_t row, source, other, origin;
};
struct Summary {
  uint32_t updates, steps, mode, loads, stores, calls, conditional, returns,
           indirect, loops, args, self, multi, unknown, reserved[2];
};
static_assert(sizeof(Row)==22*4 && sizeof(Update)==18*4 && sizeof(Step)==6*4 && sizeof(Summary)==16*4);

inline bool caller_saved(uint32_t r) {
  return r <= 18 || r == 30 || (r >= fp && r < zr && (r < fp + 8 || r >= fp + 16));
}
inline bool is_copy(uint32_t op) { return op==Mov || op==Fmov || op==Movz || (op>=Sxtw && op<=Uxtb); }
inline uint32_t reg(uint32_t r) { return r == 31 ? zr : r; }
inline uint32_t regbit(uint32_t r) { return r < 31 ? (1u << r) : 0u; }
inline bool same_slot(const Row& a, const Row& b) {
  return a.base == b.base && a.disp == b.disp && !a.has(Indexed) && !b.has(Indexed);
}

struct Scan {
  uint32_t n;
  uint64_t pc;
  Summary& sum;
  Row* rows;
  Update* updates;
  Step* steps;
  uint32_t step_capacity;
  bool failed = false;

  Update* add(uint32_t i, uint32_t kind, uint32_t score) {
    if (sum.updates >= n * 2u) { failed=true; return nullptr; }
    const Row& r = rows[i];
    auto& out = updates[sum.updates++];
    out = {r.disp, 0, kind, i, none, r.base, r.base, none, r.size,
           r.has(Store) ? r.a : 0u, sum.steps, 0, score, 0, NoOp, NoOrigin};
    if (r.has(Self)) out.flags |= IsSelf;
    if (r.has(Stack)) out.flags |= IsStack;
    if (r.has(Indexed)) out.flags |= Unkeyed;
    return &out;
  }
  void append(Update& u, Step step) {
    if (sum.steps >= step_capacity) { failed=true; return; }
    ++u.count;
    steps[sum.steps++] = step;
  }
};

inline void decode_row(Row& r, uint32_t word, const DecInsn& d) {
  r.dst = r.dst2 = r.a = r.b = r.c = r.base = r.cmp_reg = r.guard = none;
  const bool flags = (d.flags & DEC_FLAG_SETS_FLAGS) != 0;
  r.bits = d.width;
  if (flags) r.flags |= SetsFlags;
  const uint32_t x = reg(d.rd), a = reg(d.rn), b = reg(d.rm);
  const auto kind = hex_arm64_classify_word(word);
  if (kind == HEX_ARM64_KIND_CALL || kind == HEX_ARM64_KIND_INDCALL) {
    r.flags |= Call;
    if (kind == HEX_ARM64_KIND_CALL) {
      r.flags |= Direct;
      hex_arm64_branch_imm26(word, d.pc, &r.target);
    } else { r.flags |= Indirect; r.a = (word >> 5) & 31; }
    return;
  }
  if (kind == HEX_ARM64_KIND_RET) { r.flags |= Ret; return; }
  if (kind == HEX_ARM64_KIND_BRANCH || kind == HEX_ARM64_KIND_CONDBR) {
    r.flags |= Branch;
    if (kind == HEX_ARM64_KIND_CONDBR) {
      r.flags |= Conditional | Direct;
      hex_arm64_cond_branch_target(word, d.pc, &r.target);
      if ((word & 0x7e000000u) == 0x34000000u || (word & 0x7e000000u) == 0x36000000u) {
        r.a = reg(word & 31);
        r.flags |= Fused;
        if (word & (1u << 25)) {
          r.flags |= Imm;
          r.imm = ((word >> 26) & 32u) | ((word >> 19) & 31u);
        }
      } else r.flags |= UsesFlags;
    } else if (hex_arm64_branch_imm26(word, d.pc, &r.target)) r.flags |= Direct;
    else { r.flags |= Indirect; r.a = (word >> 5) & 31u; }
    return;
  }
  if (kind == HEX_ARM64_KIND_TRAP) { r.flags |= Unknown | Branch; return; }
  if (d.kind == DEC_LDR_LIT) {
    r.dst = (d.flags & DEC_FLAG_FP_SIMD) ? fp + d.rd : x;
    r.flags |= Direct;
    r.target = d.target_addr;
    return;
  }
  HexArm64MemAccess mem{};
  if (hex_arm64_memory_access(word, &mem)) {
    if (mem.prefetch) return;
    if (mem.rmw) {
      // #10244: CASP replaces two registers. This projection cannot encode
      // all its inputs. Invalidate provenance (wasm-auto-verify.test.mjs).
      if (mem.pair) { r.flags |= Unknown; return; }
      r.base = mem.base;
      r.size = mem.size;
      r.bits = mem.size ? mem.size * 8u : 0u;
      r.disp = mem.disp;
      r.flags |= Load | Store;
      if (r.base == sp || r.base == 29) r.flags |= Stack;
      r.dst = mem.vector ? fp + mem.reg : reg(mem.reg);
      r.a = mem.vector ? fp + mem.value_reg : reg(mem.value_reg);
      return;
    }
    r.base = mem.base;
    r.size = mem.pair ? mem.element_size : mem.size;
    r.bits = d.width ? d.width : (r.size < 4 ? 32u : r.size * 8u);
    if (r.base == sp || r.base == 29) r.flags |= Stack;
    if (mem.mode == HEX_ARM64_MEM_MODE_PRE) r.flags |= Pre;
    if (mem.mode == HEX_ARM64_MEM_MODE_POST) r.flags |= Post;
    if (mem.indexed) { r.flags |= Indexed; r.c = reg((word >> 16) & 31); }
    if (mem.pair) r.flags |= Pair;
    r.disp = r.has(Post) ? 0 : mem.disp;
    const uint32_t rt = mem.vector ? fp + mem.reg : reg(mem.reg);
    const uint32_t rt2 = mem.has_reg2 ? (mem.vector ? fp + mem.reg2 : reg(mem.reg2)) : none;
    if (mem.load) { r.flags |= Load; r.dst=rt; r.dst2=rt2; }
    if (mem.store) { r.flags |= Store; r.a=rt; r.b=rt2; }
    if (mem.has_status_reg) r.dst = reg(mem.status_reg);
    return;
  }
  r.dst=x; r.a=a; r.b=b;
  switch (d.kind) {
    case DEC_INVALID:
      r.flags |= Unknown;
      r.dst=r.a=r.b=none;
      break;
    case DEC_ADD_IMM: case DEC_SUB_IMM:
    case DEC_ADD_REG: case DEC_SUB_REG: case DEC_ADD_EXT: case DEC_SUB_EXT: {
      const bool sub = d.kind==DEC_SUB_IMM || d.kind==DEC_SUB_REG || d.kind==DEC_SUB_EXT;
      const bool imm = d.kind==DEC_SUB_IMM || d.kind==DEC_ADD_IMM;
      r.op = sub ? (flags ? Subs : Sub) : (flags ? Adds : Add);
      if (imm) { r.flags |= Imm; r.imm=d.imm_u; r.b=none; }
      else if (d.aux || d.kind==DEC_ADD_EXT || d.kind==DEC_SUB_EXT) r.flags |= Shifted;
      if (flags && d.rd==31) { r.flags |= Threshold; r.dst=none; r.op=NoOp; }
      break;
    }
    case DEC_MOVZ: case DEC_MOVN: case DEC_MOVK:
      r.op = d.kind==DEC_MOVK ? Movk : Mov;
      r.imm = d.imm_u << (d.aux*16);
      if (d.kind==DEC_MOVN) r.imm = ~r.imm & (r.bits==32 ? UINT32_MAX : UINT64_MAX);
      r.flags |= Imm;
      r.a = d.kind==DEC_MOVK ? x : none;
      r.b = none;
      break;
    case DEC_LOGIC_REG: case DEC_LOGIC_IMM: {
      const bool imm = d.kind==DEC_LOGIC_IMM;
      const uint32_t op = imm ? d.subop : d.subop >> 2;
      r.op = op==1 ? Orr : op==2 ? Eor : And;
      if (imm) { r.flags |= Imm; r.imm=d.imm_u; r.b=none; }
      if (op==1 && a==zr && !(d.flags & DEC_FLAG_INVERT_RM) && (imm || !d.aux)) {
        r.op=Mov; r.a=r.b; r.b=none;
        if (!imm) r.flags |= Copy;
      }
      if (!imm && op==0 && (d.flags & DEC_FLAG_INVERT_RM)) {
        r.op=Bic;
        if (a==b && (d.subop & 3)==2 && d.aux+1==d.width) r.flags |= Clamp;
      }
      break;
    }
    case DEC_MADD: case DEC_MSUB: case DEC_SMADDL: case DEC_UMADDL:
      r.c=reg(d.ra);
      r.op=d.kind==DEC_MSUB ? Msub : d.kind==DEC_UMADDL ? Umull :
          d.kind==DEC_SMADDL ? Smull : d.ra==31 ? Mul : Madd;
      break;
    case DEC_SDIV: r.op=Sdiv; break;
    case DEC_UDIV: r.op=Udiv; break;
    case DEC_COND_SEL:
      r.op=Csel+d.subop;
      r.flags |= UsesFlags;
      break;
    case DEC_CCMP_IMM: case DEC_CCMP_REG:
      r.dst=none; r.flags |= Threshold|UsesFlags|SetsFlags;
      if (d.kind==DEC_CCMP_IMM) { r.imm=d.imm_u; r.flags |= Imm; r.b=none; }
      break;
    case DEC_SBFM: case DEC_UBFM:
      r.flags |= Imm;
      r.b=none;
      if (!d.aux && (d.aux2==7 || d.aux2==15 || d.aux2==31)) {
        r.op=(d.aux2==7 ? Sxtb : d.aux2==15 ? Sxth : Sxtw) + (d.kind==DEC_UBFM ? 1u : 0u);
      } else if (d.aux2+1==r.bits) {
        r.op=d.kind==DEC_UBFM ? Lsr : Asr; r.imm=d.aux;
      } else if (d.kind==DEC_UBFM && d.aux2+1==d.aux && d.aux<=r.bits) {
        r.op=Lsl; r.imm=r.bits-d.aux;
      }
      break;
    case DEC_BITOP:
      if (d.subop==BITOP_REV16 || d.subop==BITOP_REV32 || d.subop==BITOP_REV) r.op=Rev;
      r.b=none;
      break;
    case DEC_ADR: case DEC_ADRP:
      if (d.kind==DEC_ADR) r.flags|=Ref;
      r.flags |= Direct|Imm; r.imm=r.target=d.target_addr; r.a=r.b=none; break;
    case DEC_FP_BINOP: case DEC_FP_MADD: case DEC_FP_MOV: case DEC_FP_CSEL:
    case DEC_FP_UNOP: case DEC_FP_CVT: case DEC_FP_CVT_INT: {
      r.dst=fp+d.rd; r.a=fp+d.rn; r.b=fp+d.rm;
      if (d.kind==DEC_FP_BINOP) {
        constexpr uint32_t ops[]={Fmul,Fdiv,Fadd,Fsub,NoOp,Fmax,Fmin,Fmaxnm,Fminnm};
        if (d.subop<9) r.op=ops[d.subop];
      } else if (d.kind==DEC_FP_MADD) {
        r.op=d.subop & 1 ? Fmsub : Fmadd; r.c=fp+d.ra;
      } else if (d.kind==DEC_FP_CSEL) { r.flags|=UsesFlags; r.op=Csel; }
      else {
        r.b=none;
        if (d.kind==DEC_FP_MOV) {
          r.op=Fmov;
          if (d.subop==FP_MOV_REG) r.flags|=Copy;
          else if (d.subop==FP_MOV_TO_GP) r.dst=x;
          else if (d.subop==FP_MOV_FROM_GP) r.a=a;
          else r.a=none;
        } else if (d.kind==DEC_FP_UNOP && d.subop==FP_NEG) r.op=Fneg;
        else if (d.kind==DEC_FP_CVT_INT) {
          if (d.subop==FP_SCVTF || d.subop==FP_UCVTF) r.a=a;
          else r.dst=x;
        }
      }
      break;
    }
    case DEC_NOP: case DEC_BARRIER: case DEC_PAC: case DEC_CLREX:
      r.a=r.b=r.dst=none; break;
    default:
      if (kind==HEX_ARM64_KIND_SIMD) { r.dst=fp+d.rd; r.a=fp+d.rn; r.b=fp+d.rm; }
      else if (kind==HEX_ARM64_KIND_CMP) { r.dst=none; r.flags|=SetsFlags; }
      else if (kind==HEX_ARM64_KIND_SYS) r.flags|=Unknown;
      break;
  }
}
} // namespace hex::verify
