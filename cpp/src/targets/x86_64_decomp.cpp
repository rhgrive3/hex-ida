#include "x86_64_decomp.hpp"
#include "decompiler/user_context_apply.hpp"
#include "../cfg/loop_engine.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex {
namespace runtime {
hex::Arena* shared_emit_arena();
hex::Arena* shared_scratch_arena();
}  // namespace runtime
}  // namespace hex
#endif

namespace {

constexpr uint32_t kMaxX86Bytes = 4096u;
constexpr uint32_t kMaxX86Insns = 128u;
constexpr uint32_t kMaxX86Blocks = 64u;
constexpr uint32_t kMaxStackSlots = 32u;
constexpr uint32_t kMaxEmitBytes = 256u * 1024u;
constexpr uint8_t kRegNone = 0xffu;

#if !defined(HEX_UNIFIED_WASM)
constexpr uint32_t kX86WorkArenaBytes = 1024u * 1024u;
constexpr uint32_t kX86EmitArenaBytes = 1024u * 1024u;

alignas(16) uint8_t g_x86_work_storage[kX86WorkArenaBytes];
alignas(16) uint8_t g_x86_emit_storage[kX86EmitArenaBytes];

hex::Arena g_x86_work_arena;
hex::Arena g_x86_emit_arena;
bool g_x86_arenas_init = false;

void ensure_x86_arenas() {
  if (!g_x86_arenas_init) {
    g_x86_work_arena.init_fixed(g_x86_work_storage, sizeof(g_x86_work_storage));
    g_x86_emit_arena.init_fixed(g_x86_emit_storage, sizeof(g_x86_emit_storage));
    g_x86_arenas_init = true;
  }
}
#endif

hex::Arena& x86_work_arena() {
#if defined(HEX_UNIFIED_WASM)
  return *hex::runtime::shared_scratch_arena();
#else
  ensure_x86_arenas();
  return g_x86_work_arena;
#endif
}

hex::Arena& x86_emit_arena() {
#if defined(HEX_UNIFIED_WASM)
  return *hex::runtime::shared_emit_arena();
#else
  ensure_x86_arenas();
  return g_x86_emit_arena;
#endif
}

const char* g_x86_last_text = nullptr;
uint32_t g_x86_last_text_len = 0u;
const HexLineMapEntry* g_x86_last_linemap = nullptr;
uint32_t g_x86_last_linemap_count = 0u;
bool g_x86_last_user_ctx_applied = false;

void clear_x86_last_output() {
  g_x86_last_text = nullptr;
  g_x86_last_text_len = 0u;
  g_x86_last_linemap = nullptr;
  g_x86_last_linemap_count = 0u;
  g_x86_last_user_ctx_applied = false;
}

// x86_64 GPR indices:
// 0=rax, 1=rcx, 2=rdx, 3=rbx, 4=rsp, 5=rbp, 6=rsi, 7=rdi, 8..15=r8..r15
int32_t abi_param_index(uint32_t abi_id, uint8_t reg) {
  if (abi_id == HEX_X86_ABI_SYSV_AMD64) {
    // rdi, rsi, rdx, rcx, r8, r9
    switch (reg) {
      case 7u: return 0;
      case 6u: return 1;
      case 2u: return 2;
      case 1u: return 3;
      case 8u: return 4;
      case 9u: return 5;
      default: return -1;
    }
  }
  if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
    // rcx, rdx, r8, r9
    switch (reg) {
      case 1u: return 0;
      case 2u: return 1;
      case 8u: return 2;
      case 9u: return 3;
      default: return -1;
    }
  }
  return -1;
}

bool map_alu_group_to_binop(uint8_t grp, uint8_t& out_subop) {
  switch (grp) {
    case 0u: out_subop = CEMIT_BIN_ADD; return true;
    case 1u: out_subop = CEMIT_BIN_OR; return true;
    case 4u: out_subop = CEMIT_BIN_AND; return true;
    case 5u: out_subop = CEMIT_BIN_SUB; return true;
    case 6u: out_subop = CEMIT_BIN_XOR; return true;
    default: return false;
  }
}

bool map_x86_cc_to_cemit_cmp(uint8_t cc, uint8_t& out_cmp) {
  switch (cc & 0x0fu) {
    case 0x2u: out_cmp = CEMIT_CMP_ULT; return true;  // jb
    case 0x3u: out_cmp = CEMIT_CMP_UGE; return true;  // jae
    case 0x4u: out_cmp = CEMIT_CMP_EQ; return true;   // je
    case 0x5u: out_cmp = CEMIT_CMP_NE; return true;   // jne
    case 0x6u: out_cmp = CEMIT_CMP_ULE; return true;  // jbe
    case 0x7u: out_cmp = CEMIT_CMP_UGT; return true;  // ja
    case 0xcu: out_cmp = CEMIT_CMP_SLT; return true;  // jl
    case 0xdu: out_cmp = CEMIT_CMP_SGE; return true;  // jge
    case 0xeu: out_cmp = CEMIT_CMP_SLE; return true;  // jle
    case 0xfu: out_cmp = CEMIT_CMP_SGT; return true;  // jg
    default: return false;
  }
}

// Per-block frame state relative to entry RSP.
struct FrameState {
  int64_t sp_delta;
  bool fp_valid;
  int64_t fp_delta;

  bool operator==(const FrameState& o) const {
    return sp_delta == o.sp_delta && fp_valid == o.fp_valid && (!fp_valid || fp_delta == o.fp_delta);
  }
  bool operator!=(const FrameState& o) const { return !(*this == o); }
};

enum FrameStepKind : uint8_t {
  FRAME_NOT_FRAME = 0u,
  FRAME_OK = 1u,
  FRAME_BAIL = 2u,
};

uint8_t instruction_dst_gpr_if_mod3_or_imm(const HexX86Decoded& d) {
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
  if (d.kind == HEX_X86_KIND_MOV) {
    if (d.opcode >= 0xb0u && d.opcode <= 0xb7u) {
      if (d.rex == 0u && d.rm >= 4u && d.rm <= 7u) return kRegNone;
      return d.rm;
    }
    if (d.opcode >= 0xb8u && d.opcode <= 0xbfu) return d.rm;
    if ((d.opcode == 0xc6u || d.opcode == 0xc7u) && mod == 3u) return d.rm;
    if ((d.opcode == 0x88u || d.opcode == 0x89u) && mod == 3u) return d.rm;
    if (d.opcode == 0x8au || d.opcode == 0x8bu) return d.reg;
  } else if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_LEA || d.kind == HEX_X86_KIND_MUL) {
    return d.reg;
  } else if (d.kind == HEX_X86_KIND_ALU) {
    if (d.opcode < 0x40u) {
      const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
      if (sub == 1u && mod == 3u) return d.rm;
      if (sub == 3u) return d.reg;
      if (sub == 5u) return 0u;
    } else if ((d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) && mod == 3u) {
      return d.rm;
    } else if ((d.opcode == 0xc0u || d.opcode == 0xc1u ||
                (d.opcode >= 0xd0u && d.opcode <= 0xd3u)) && mod == 3u) {
      return d.rm;
    } else if ((d.opcode == 0xf6u || d.opcode == 0xf7u) && mod == 3u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
      if (grp == 2u || grp == 3u) return d.rm;
    } else if ((d.opcode == 0xfeu || d.opcode == 0xffu) && mod == 3u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
      if (grp == 0u || grp == 1u) return d.rm;
    }
  }
  return kRegNone;
}

// Frame prologue/epilogue recognizers + entry-RSP-relative state transition.
FrameStepKind step_frame_state(const HexX86Decoded& d, FrameState& st) {
  // push rbp (0x55) / pop rbp (0x5d)
  if (d.kind == HEX_X86_KIND_PUSH && d.opcode == 0x55u && d.rm == 5u) {
    if (d.op_size != 64u) return FRAME_BAIL;
    st.sp_delta -= 8;
    return FRAME_OK;
  }
  if (d.kind == HEX_X86_KIND_POP && d.opcode == 0x5du && d.rm == 5u) {
    if (d.op_size != 64u) return FRAME_BAIL;
    st.sp_delta += 8;
    st.fp_valid = false;
    return FRAME_OK;
  }
  // Any other push/pop modifies RSP dynamically/outside frame prologue -> bail to general.
  if (d.kind == HEX_X86_KIND_PUSH || d.kind == HEX_X86_KIND_POP) {
    return FRAME_BAIL;
  }
  // leave (0xc9, tagged as NOP in decode loop)
  if (d.opcode == 0xc9u && d.kind == HEX_X86_KIND_NOP) {
    if (!st.fp_valid) return FRAME_BAIL;
    st.sp_delta = st.fp_delta + 8;
    st.fp_valid = false;
    return FRAME_OK;
  }
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
  // mov rbp, rsp
  if (d.kind == HEX_X86_KIND_MOV && (d.opcode == 0x89u || d.opcode == 0x8bu) &&
      (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
    const uint8_t dst = (d.opcode == 0x89u) ? d.rm : d.reg;
    const uint8_t src = (d.opcode == 0x89u) ? d.reg : d.rm;
    if (dst == 5u && src == 4u) {
      if (d.op_size != 64u) return FRAME_BAIL;
      st.fp_valid = true;
      st.fp_delta = st.sp_delta;
      return FRAME_OK;
    }
  }
  // lea rbp, [rsp + disp]
  if (d.kind == HEX_X86_KIND_LEA && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u &&
      mod != 3u && (d.flags & HEX_X86_FLAG_RIP_REL) == 0u &&
      d.reg == 5u && d.rm == 4u && d.index_reg == kRegNone) {
    if (d.op_size != 64u) return FRAME_BAIL;
    const int64_t disp = (d.flags & HEX_X86_FLAG_HAS_DISP) != 0u ? d.disp : 0;
    st.fp_valid = true;
    st.fp_delta = st.sp_delta + disp;
    return FRAME_OK;
  }
  // sub rsp, imm / add rsp, imm (and fail-closed on other RSP ALU like `and rsp, -16`)
  if (d.kind == HEX_X86_KIND_ALU && (d.opcode == 0x81u || d.opcode == 0x83u) &&
      (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u && d.rm == 4u) {
    if (d.op_size != 64u) return FRAME_BAIL;
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
    if (grp == 0u) {
      st.sp_delta += d.imm;
      return FRAME_OK;
    }
    if (grp == 5u) {
      st.sp_delta -= d.imm;
      return FRAME_OK;
    }
    return FRAME_BAIL;
  }
  // Any other instruction writing RSP (dynamic allocation/stack pivot) must bail to general.
  const uint8_t dst = instruction_dst_gpr_if_mod3_or_imm(d);
  if (dst == 4u) return FRAME_BAIL;
  if (dst == 5u) st.fp_valid = false;
  return FRAME_NOT_FRAME;
}

bool is_stack_mem_operand(const HexX86Decoded& d, const FrameState& st,
                          int64_t& out_slot_key, bool& out_invalid_fp) {
  out_invalid_fp = false;
  if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u) return false;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
  if (mod == 3u) return false;
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return false;
  if (d.index_reg != kRegNone) return false;
  const int64_t disp = (d.flags & HEX_X86_FLAG_HAS_DISP) != 0u ? d.disp : 0;
  if (d.rm == 5u) {
    if (!st.fp_valid) {
      out_invalid_fp = true;
      return false;
    }
    out_slot_key = st.fp_delta + disp;
    return true;
  }
  if (d.rm == 4u) {
    out_slot_key = st.sp_delta + disp;
    return true;
  }
  return false;
}

struct LiftBuilder {
  hex::Vec<CEmitInst> insts;
  uint32_t reg_val[16];
  uint32_t reg_fixed_var[16];
  uint32_t param_val[6];

  int64_t slot_keys[kMaxStackSlots];
  uint32_t slot_val[kMaxStackSlots];
  uint32_t slot_fixed_var[kMaxStackSlots];
  uint16_t slot_width[kMaxStackSlots];
  uint32_t num_slots;

  uint32_t next_ssa;
  uint32_t num_params;
  uint32_t abi_id;
  uint64_t base_addr;
  FrameState frame;
  bool multi_block;
  bool wrote_rax;
  uint8_t ret_width;
  bool oom;
  uint64_t cur_pc;
  // 1 = reg_val[r] is a 32-bit result that is not zero-extended to 64 bits yet (single-block only).
  uint8_t reg32_raw[16];

  // Last CMP state in current basic block for Jcc
  bool has_cmp;
  uint32_t cmp_lhs;
  uint32_t cmp_rhs;
  uint16_t cmp_width;

  explicit LiftBuilder(hex::Arena* arena, uint32_t abi, uint64_t base, bool is_multi)
      : insts(arena),
        num_slots(0u),
        next_ssa(0u),
        num_params(0u),
        abi_id(abi),
        base_addr(base),
        frame{0, false, 0},
        multi_block(is_multi),
        wrote_rax(false),
        ret_width(0u),
        oom(false),
        cur_pc(0u),
        has_cmp(false),
        cmp_lhs(CEMIT_IR_NO_VAL),
        cmp_rhs(CEMIT_IR_NO_VAL),
        cmp_width(32u) {
    for (uint32_t i = 0u; i < 16u; ++i) {
      reg_val[i] = CEMIT_IR_NO_VAL;
      reg_fixed_var[i] = CEMIT_IR_NO_VAL;
      reg32_raw[i] = 0u;
    }
    for (uint32_t i = 0u; i < 6u; ++i) param_val[i] = CEMIT_IR_NO_VAL;
    for (uint32_t i = 0u; i < kMaxStackSlots; ++i) {
      slot_keys[i] = 0;
      slot_val[i] = CEMIT_IR_NO_VAL;
      slot_fixed_var[i] = CEMIT_IR_NO_VAL;
      slot_width[i] = 0u;
    }
  }

  uint32_t emit_inst_dst(uint8_t op, uint8_t flags, uint16_t width,
                         uint32_t dst_id, uint32_t src0, uint32_t src1,
                         uint64_t imm, uint64_t addr) {
    CEmitInst ci{};
    ci.op = op;
    ci.flags = flags;
    ci.width = width;
    ci.dst = dst_id;
    ci.src0 = src0;
    ci.src1 = src1;
    ci.src2 = CEMIT_IR_NO_VAL;
    ci.imm = imm;
    ci.addr = addr;
    if (!insts.push_back(ci)) {
      oom = true;
      return CEMIT_IR_NO_VAL;
    }
    return ci.dst;
  }

  uint32_t emit_inst(uint8_t op, uint8_t flags, uint16_t width,
                     uint32_t src0, uint32_t src1, uint64_t imm, uint64_t addr,
                     bool has_dst) {
    const uint32_t dst_id = has_dst ? next_ssa++ : CEMIT_IR_NO_VAL;
    return emit_inst_dst(op, flags, width, dst_id, src0, src1, imm, addr);
  }

  uint32_t emit_const(uint16_t width, uint64_t val, uint64_t addr) {
    return emit_inst(CEMIT_IR_CONST, 0u, width, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, val, addr, true);
  }

  bool has_overlapping_other_slot(int64_t key, uint16_t width) const {
    const int64_t byte_w = static_cast<int64_t>(width / 8u);
    if (byte_w <= 0) return true;
    const int64_t end = key + byte_w;
    for (uint32_t i = 0u; i < num_slots; ++i) {
      if (slot_keys[i] == key || slot_width[i] == 0u) continue;
      const int64_t o_start = slot_keys[i];
      const int64_t o_end = o_start + static_cast<int64_t>(slot_width[i] / 8u);
      if (key < o_end && end > o_start) return true;
    }
    return false;
  }

  int32_t find_or_add_slot(int64_t key) {
    for (uint32_t i = 0u; i < num_slots; ++i) {
      if (slot_keys[i] == key) return static_cast<int32_t>(i);
    }
    if (num_slots >= kMaxStackSlots) return -1;
    const uint32_t idx = num_slots++;
    slot_keys[idx] = key;
    slot_val[idx] = CEMIT_IR_NO_VAL;
    slot_fixed_var[idx] = multi_block ? next_ssa++ : CEMIT_IR_NO_VAL;
    slot_width[idx] = 0u;
    return static_cast<int32_t>(idx);
  }

  uint32_t read_slot(int64_t key, uint16_t width) {
    const int32_t idx = find_or_add_slot(key);
    if (idx < 0) return CEMIT_IR_NO_VAL;
    if (slot_width[idx] == 0u || slot_width[idx] != width) return CEMIT_IR_NO_VAL;
    if (has_overlapping_other_slot(key, width)) return CEMIT_IR_NO_VAL;
    if (multi_block) {
      return slot_val[idx] != CEMIT_IR_NO_VAL ? slot_val[idx] : CEMIT_IR_NO_VAL;
    }
    return slot_val[idx];
  }

  bool write_slot(int64_t key, uint32_t val, uint16_t width, uint64_t addr) {
    if (has_overlapping_other_slot(key, width)) return false;
    const int32_t idx = find_or_add_slot(key);
    if (idx < 0) return false;
    if (slot_width[idx] != 0u && slot_width[idx] != width) return false;
    slot_width[idx] = width;
    if (multi_block) {
      const uint32_t fv = slot_fixed_var[idx];
      emit_inst_dst(CEMIT_IR_COPY, 0u, width, fv, val, CEMIT_IR_NO_VAL, 0u, addr);
      if (oom) return false;
      slot_val[idx] = fv;
      return true;
    }
    slot_val[idx] = val;
    return true;
  }

  uint32_t read_reg(uint8_t reg) {
    if (reg >= 16u) return CEMIT_IR_NO_VAL;
    if (reg_val[reg] != CEMIT_IR_NO_VAL && reg32_raw[reg] != 0u) {
      const uint32_t lo = emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 32u, reg_val[reg],
                                    CEMIT_IR_NO_VAL, 0u, cur_pc, true);
      if (oom) return CEMIT_IR_NO_VAL;
      const uint32_t z64 = emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 64u, lo,
                                     CEMIT_IR_NO_VAL, 0u, cur_pc, true);
      if (oom) return CEMIT_IR_NO_VAL;
      reg_val[reg] = z64;
      reg32_raw[reg] = 0u;
      return z64;
    }
    if (reg_val[reg] != CEMIT_IR_NO_VAL) return reg_val[reg];
    const int32_t pidx = abi_param_index(abi_id, reg);
    if (pidx < 0 || pidx >= 6) return CEMIT_IR_NO_VAL;
    if (param_val[pidx] == CEMIT_IR_NO_VAL) {
      const uint32_t pv = emit_inst(
          CEMIT_IR_PARAM, 0u, 64u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL,
          static_cast<uint64_t>(pidx), base_addr, true);
      if (oom) return CEMIT_IR_NO_VAL;
      param_val[pidx] = pv;
      const uint32_t needed = static_cast<uint32_t>(pidx) + 1u;
      if (needed > num_params) num_params = needed;
    }
    reg_val[reg] = param_val[pidx];
    return reg_val[reg];
  }

  // Operand read for a `width`-bit operation. Operations of 32 bits or fewer only use the low bits,
  // so a raw 32-bit result is used as is; 64-bit operations get the zero-extended value.
  uint32_t read_reg_w(uint8_t reg, uint8_t width) {
    if (width <= 32u && reg < 16u && reg32_raw[reg] != 0u) return reg_val[reg];
    return read_reg(reg);
  }
  // Register operand of a CMP/TEST at width `width`: an 8/16/32-bit compare reads only the
  // low bits (SDM CMP: the operands have the instruction's operand size).
  uint32_t read_reg_cmp(uint8_t reg, uint16_t width) {
    const uint32_t v = read_reg_w(reg, static_cast<uint8_t>(width));
    if (v == CEMIT_IR_NO_VAL || width >= 64u) return v;
    return emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, width, v, CEMIT_IR_NO_VAL, 0u, cur_pc, true);
  }
  uint32_t alloc_dst_for_reg(uint8_t reg) {
    if (multi_block && reg < 16u && reg_fixed_var[reg] != CEMIT_IR_NO_VAL) {
      return reg_fixed_var[reg];
    }
    return next_ssa++;
  }

  void write_reg(uint8_t reg, uint32_t ssa_id, uint8_t width) {
    if (reg >= 16u) return;
    reg_val[reg] = ssa_id;
    reg32_raw[reg] = 0u;
    if (reg == 0u) {
      wrote_rax = true;
      ret_width = width;
    }
  }
  // Fresh SSA id for a register result of `width` bits. 64-bit results may go straight into the
  // register's multi-block fixed variable; 32-bit results are computed first and then zero-extended.
  uint32_t result_dst(uint8_t reg, uint8_t width) {
    return (width == 64u) ? alloc_dst_for_reg(reg) : next_ssa++;
  }
  // Register write with x86-64 width semantics (Intel SDM Vol. 1, 3.4.1.1): a 32-bit write
  // zero-extends into bits 63:32. Single-block: the 32-bit value is kept raw and zero-extended by
  // read_reg() only when a 64-bit consumer needs it. Multi-block: zero-extend now, into the
  // register's fixed variable, because blocks join through those variables.
  // Callers must not pass 8/16-bit writes here.
  void write_reg_result(uint8_t reg, uint32_t val, uint8_t width, uint64_t pc) {
    if (reg >= 16u) return;
    if (width == 32u && !multi_block) {
      write_reg(reg, val, width);
      reg32_raw[reg] = 1u;
      return;
    }
    if (width == 32u) {
      const uint32_t lo = emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 32u, val, CEMIT_IR_NO_VAL, 0u, pc, true);
      if (oom) return;
      const uint32_t zv = emit_inst_dst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 64u, alloc_dst_for_reg(reg),
                                        lo, CEMIT_IR_NO_VAL, 0u, pc);
      if (oom) return;
      write_reg(reg, zv, width);
      return;
    }
    write_reg(reg, val, width);
  }

  // Compute general memory effective address `[base + index*scale + disp]` (non-stack, non-RIP).
  uint32_t emit_mem_addr(const HexX86Decoded& d) {
    if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return CEMIT_IR_NO_VAL;
    uint32_t acc = CEMIT_IR_NO_VAL;
    if (d.rm != kRegNone) {
      const uint32_t bv = read_reg(d.rm);
      if (bv == CEMIT_IR_NO_VAL) return CEMIT_IR_NO_VAL;
      acc = bv;
    }
    if (d.index_reg != kRegNone) {
      const uint32_t iv = read_reg(d.index_reg);
      if (iv == CEMIT_IR_NO_VAL) return CEMIT_IR_NO_VAL;
      uint32_t scaled = iv;
      if (d.scale > 1u) {
        const uint32_t sc = emit_const(64u, static_cast<uint64_t>(d.scale), d.pc);
        if (oom) return CEMIT_IR_NO_VAL;
        scaled = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_MUL, 64u, iv, sc, 0u, d.pc, true);
        if (oom) return CEMIT_IR_NO_VAL;
      }
      if (acc == CEMIT_IR_NO_VAL) {
        acc = scaled;
      } else {
        acc = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, 64u, acc, scaled, 0u, d.pc, true);
        if (oom) return CEMIT_IR_NO_VAL;
      }
    }
    if ((d.flags & HEX_X86_FLAG_HAS_DISP) != 0u && d.disp != 0) {
      if (acc == CEMIT_IR_NO_VAL) {
        acc = emit_const(64u, static_cast<uint64_t>(d.disp), d.pc);
      } else if (d.disp > 0) {
        const uint32_t dv = emit_const(64u, static_cast<uint64_t>(d.disp), d.pc);
        if (oom) return CEMIT_IR_NO_VAL;
        acc = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, 64u, acc, dv, 0u, d.pc, true);
      } else {
        const uint64_t mag = 0ULL - static_cast<uint64_t>(d.disp);
        const uint32_t dv = emit_const(64u, mag, d.pc);
        if (oom) return CEMIT_IR_NO_VAL;
        acc = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_SUB, 64u, acc, dv, 0u, d.pc, true);
      }
      if (oom) return CEMIT_IR_NO_VAL;
    }
    return acc;
  }

  // Read either a stack slot or a general memory operand into an SSA value.
  uint32_t read_mem_operand(const HexX86Decoded& d, uint16_t width) {
    int64_t slot_key = 0;
    bool invalid_fp = false;
    if (is_stack_mem_operand(d, frame, slot_key, invalid_fp)) {
      return read_slot(slot_key, width);
    }
    if (invalid_fp) return CEMIT_IR_NO_VAL;
    const uint32_t addr_v = emit_mem_addr(d);
    if (addr_v == CEMIT_IR_NO_VAL) return CEMIT_IR_NO_VAL;
    return emit_inst(CEMIT_IR_LOAD, 0u, width, addr_v, CEMIT_IR_NO_VAL, 0u, d.pc, true);
  }

  // Write an SSA value to either a stack slot or a general memory operand.
  bool write_mem_operand(const HexX86Decoded& d, uint32_t val, uint16_t width) {
    int64_t slot_key = 0;
    bool invalid_fp = false;
    if (is_stack_mem_operand(d, frame, slot_key, invalid_fp)) {
      return write_slot(slot_key, val, width, d.pc);
    }
    if (invalid_fp) return false;
    const uint32_t addr_v = emit_mem_addr(d);
    if (addr_v == CEMIT_IR_NO_VAL) return false;
    emit_inst(CEMIT_IR_STORE, 0u, width, addr_v, val, 0u, d.pc, false);
    return !oom;
  }
};

static inline bool is_high8_reg(const HexX86Decoded& d, uint8_t reg, uint8_t op_size) {
  return op_size == 8u &&
         (d.flags & HEX_X86_FLAG_HAS_REX) == 0u &&
         reg >= 4u && reg <= 7u;
}

static inline uint8_t phys_gpr_index(const HexX86Decoded& d, uint8_t reg, uint8_t op_size) {
  return is_high8_reg(d, reg, op_size) ? static_cast<uint8_t>(reg - 4u) : reg;
}

bool lift_one_x86_insn(LiftBuilder& b, const HexX86Decoded& d) {
  b.cur_pc = d.pc;
  const FrameStepKind fstep = step_frame_state(d, b.frame);
  if (fstep == FRAME_BAIL) return false;
  if (fstep == FRAME_OK) {
    if (d.kind == HEX_X86_KIND_PUSH && d.opcode == 0x55u && d.rm == 5u) {
      // The implicit push store overwrites bytes at the new RSP.
      const int64_t start = b.frame.sp_delta;
      for (uint32_t i = 0u; i < b.num_slots; ++i) {
        if (b.slot_width[i] != 0u && b.slot_keys[i] < start + 8 &&
            b.slot_keys[i] + b.slot_width[i] / 8u > start) return false;
      }
    }
    if (d.kind == HEX_X86_KIND_ALU) b.has_cmp = false;
    return true;
  }
  if (d.kind == HEX_X86_KIND_NOP) return true;

  if (d.op_size != 8u && d.op_size != 16u && d.op_size != 32u && d.op_size != 64u) {
    return false;
  }
  const uint16_t w = d.op_size;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);

  if (d.kind == HEX_X86_KIND_MOV) {
    // mov r, imm32/64 (B8..BF)
    if (d.opcode >= 0xb8u && d.opcode <= 0xbfu) {
      if (w != 32u && w != 64u) return false;
      if (d.rm >= 16u) return false;
      uint64_t val = static_cast<uint64_t>(d.imm);
      if (w == 32u) val &= 0xffffffffULL;
      const uint32_t cv = b.emit_inst_dst(
          CEMIT_IR_CONST, 0u, w, b.alloc_dst_for_reg(d.rm),
          CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, val, d.pc);
      if (b.oom) return false;
      b.write_reg(d.rm, cv, d.op_size);
      return true;
    }
    // mov r/m, imm32 (C7 /0) or mov r/m8, imm8 (C6 /0)
    if ((d.opcode == 0xc6u || d.opcode == 0xc7u) && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      uint64_t val = static_cast<uint64_t>(d.imm);
      if (w == 8u) val &= 0xffULL;
      else if (w == 16u) val &= 0xffffULL;
      else if (w == 32u) val &= 0xffffffffULL;
      if (mod == 3u) {
        if (d.rm >= 16u || w < 32u || is_high8_reg(d, d.rm, d.op_size)) return false;
        const uint32_t cv = b.emit_inst_dst(
            CEMIT_IR_CONST, 0u, w, b.alloc_dst_for_reg(d.rm),
            CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, val, d.pc);
        if (b.oom) return false;
        b.write_reg(d.rm, cv, d.op_size);
        return true;
      }
      const uint32_t cv = b.emit_const(w, val, d.pc);
      if (b.oom) return false;
      return b.write_mem_operand(d, cv, w);
    }
    // mov r/m, r (88/89) or mov r, r/m (8A/8B)
    if ((d.opcode >= 0x88u && d.opcode <= 0x8bu) && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      const bool dst_is_rm = (d.opcode == 0x88u || d.opcode == 0x89u);
      if (mod == 3u) {
        const uint8_t dst = dst_is_rm ? d.rm : d.reg;
        const uint8_t src = dst_is_rm ? d.reg : d.rm;
        if (is_high8_reg(d, dst, d.op_size) || is_high8_reg(d, src, d.op_size)) return false;
        // 8/16-bit register writes merge with the old register bits: left to the general emitter.
        if (w != 32u && w != 64u) return false;
        const uint32_t sv = b.read_reg_w(src, w);
        if (sv == CEMIT_IR_NO_VAL) return false;
        if (w == 32u) {
          b.write_reg_result(dst, sv, d.op_size, d.pc);
          return !b.oom;
        }
        const uint32_t mv = b.emit_inst_dst(
            CEMIT_IR_COPY, 0u, w, b.alloc_dst_for_reg(dst),
            sv, CEMIT_IR_NO_VAL, 0u, d.pc);
        if (b.oom) return false;
        b.write_reg(dst, mv, d.op_size);
        return true;
      }
      if (is_high8_reg(d, d.reg, d.op_size)) return false;
      if (dst_is_rm) {
        const uint32_t sv = b.read_reg(d.reg);
        if (sv == CEMIT_IR_NO_VAL) return false;
        return b.write_mem_operand(d, sv, w);
      } else {
        // 8/16-bit loads into a register merge with the old bits: left to the general emitter.
        if (w != 32u && w != 64u) return false;
        const uint32_t lv = b.read_mem_operand(d, w);
        if (lv == CEMIT_IR_NO_VAL) return false;
        if (w == 32u) {
          b.write_reg_result(d.reg, lv, d.op_size, d.pc);
          return !b.oom;
        }
        if (b.multi_block && d.reg < 16u && b.reg_fixed_var[d.reg] != CEMIT_IR_NO_VAL) {
          const uint32_t mv = b.emit_inst_dst(
              CEMIT_IR_COPY, 0u, w, b.reg_fixed_var[d.reg], lv, CEMIT_IR_NO_VAL, 0u, d.pc);
          if (b.oom) return false;
          b.write_reg(d.reg, mv, d.op_size);
        } else {
          b.write_reg(d.reg, lv, d.op_size);
        }
        return true;
      }
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_MOVZX) {
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u) return false;
    // 16-bit destination merges with the old register bits: left to the general emitter.
    if (w != 32u && w != 64u) return false;
    const uint16_t src_w = (d.opcode2 == 0xb6u) ? 8u : 16u;
    uint32_t sv = CEMIT_IR_NO_VAL;
    if (mod == 3u) {
      if (is_high8_reg(d, d.rm, static_cast<uint8_t>(src_w))) return false;
      sv = b.read_reg_w(d.rm, static_cast<uint8_t>(src_w));
      if (sv == CEMIT_IR_NO_VAL) return false;
      // Only the low src_w bits of the source register are read (movzx eax, cl reads cl only).
      sv = b.emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, src_w, sv, CEMIT_IR_NO_VAL, 0u, d.pc, true);
      if (b.oom) return false;
    } else {
      sv = b.read_mem_operand(d, src_w);
    }
    if (sv == CEMIT_IR_NO_VAL) return false;
    if (w == 32u) {
      b.write_reg_result(d.reg, sv, d.op_size, d.pc);
      return !b.oom;
    }
    const uint32_t zv = b.emit_inst_dst(
        CEMIT_IR_UNOP, CEMIT_UN_ZEXT, w, b.alloc_dst_for_reg(d.reg),
        sv, CEMIT_IR_NO_VAL, 0u, d.pc);
    if (b.oom) return false;
    b.write_reg(d.reg, zv, d.op_size);
    return true;
  }

  if (d.kind == HEX_X86_KIND_CMP) {
    // cmp r/m, imm (80/81/83 /7)
    if ((d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      if (mod == 3u && is_high8_reg(d, d.rm, d.op_size)) return false;
      uint32_t lv = (mod == 3u) ? b.read_reg_cmp(d.rm, w) : b.read_mem_operand(d, w);
      if (b.oom || lv == CEMIT_IR_NO_VAL) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 8u) imm_val &= 0xffULL;
      else if (w == 16u) imm_val &= 0xffffULL;
      else if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t rv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    // cmp r/m, r (38/39) or cmp r, r/m (3A/3B)
    if (d.opcode >= 0x38u && d.opcode <= 0x3bu && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      if (is_high8_reg(d, d.reg, d.op_size) || (mod == 3u && is_high8_reg(d, d.rm, d.op_size))) {
        return false;
      }
      const bool lhs_is_rm = (d.opcode == 0x38u || d.opcode == 0x39u);
      uint32_t lv = CEMIT_IR_NO_VAL;
      uint32_t rv = CEMIT_IR_NO_VAL;
      if (mod == 3u) {
        lv = b.read_reg_cmp(lhs_is_rm ? d.rm : d.reg, w);
        rv = b.read_reg_cmp(lhs_is_rm ? d.reg : d.rm, w);
      } else if (lhs_is_rm) {
        lv = b.read_mem_operand(d, w);
        rv = b.read_reg_cmp(d.reg, w);
      } else {
        lv = b.read_reg_cmp(d.reg, w);
        rv = b.read_mem_operand(d, w);
      }
      if (b.oom || lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    // cmp al/rax, imm (3C/3D)
    if ((d.opcode == 0x3cu || d.opcode == 0x3du) && (d.flags & HEX_X86_FLAG_HAS_IMM) != 0u) {
      const uint32_t lv = b.read_reg_cmp(0u, w);
      if (b.oom || lv == CEMIT_IR_NO_VAL) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 8u) imm_val &= 0xffULL;
      else if (w == 16u) imm_val &= 0xffffULL;
      else if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t rv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    // test r, r (84/85 mod == 3, same reg -> cmp r, 0)
    if ((d.opcode == 0x84u || d.opcode == 0x85u) &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u && d.reg == d.rm) {
      if (is_high8_reg(d, d.reg, d.op_size)) return false;
      const uint32_t lv = b.read_reg_cmp(d.reg, w);
      if (b.oom || lv == CEMIT_IR_NO_VAL) return false;
      const uint32_t rv = b.emit_const(w, 0u, d.pc);
      if (b.oom) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_ALU) {
    // Flag-clobbering ALU instructions (add/sub/xor/and/or) invalidate any prior cmp state.
    b.has_cmp = false;
    if (w != 32u && w != 64u) return false;

    // Standard ALU: 01/03 (add), 09/0B (or), 21/23 (and), 29/2B (sub), 31/33 (xor)
    if (d.opcode < 0x40u) {
      const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3) & 7u);
      const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
      uint8_t binop = 0u;
      if (!map_alu_group_to_binop(grp, binop)) return false;

      if (sub == 1u || sub == 3u) {
        if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u) return false;
        if (mod == 3u) {
          const uint8_t dst = (sub == 1u) ? d.rm : d.reg;
          const uint8_t rhs_reg = (sub == 1u) ? d.reg : d.rm;
          if (binop == CEMIT_BIN_XOR && dst == rhs_reg) {
            const uint32_t zv = b.emit_inst_dst(
                CEMIT_IR_CONST, 0u, w, b.alloc_dst_for_reg(dst),
                CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0u, d.pc);
            if (b.oom) return false;
            b.write_reg(dst, zv, d.op_size);
            return true;
          }
          const uint32_t lv = b.read_reg_w(dst, w);
          const uint32_t rv = b.read_reg_w(rhs_reg, w);
          if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
          const uint32_t ov = b.emit_inst_dst(
              CEMIT_IR_BINOP, binop, w, b.result_dst(dst, d.op_size), lv, rv, 0u, d.pc);
          if (b.oom) return false;
          b.write_reg_result(dst, ov, d.op_size, d.pc);
          return true;
        }
        // Memory operand form: e.g. `add eax, dword ptr [rbp - 0x10]` (sub == 3)
        if (sub == 3u) {
          const uint32_t lv = b.read_reg_w(d.reg, w);
          const uint32_t rv = b.read_mem_operand(d, w);
          if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
          const uint32_t ov = b.emit_inst_dst(
              CEMIT_IR_BINOP, binop, w, b.result_dst(d.reg, d.op_size), lv, rv, 0u, d.pc);
          if (b.oom) return false;
          b.write_reg_result(d.reg, ov, d.op_size, d.pc);
          return true;
        }
        // sub == 1 with memory destination: `add [rbp - 0x10], eax`
        const uint32_t lv = b.read_mem_operand(d, w);
        const uint32_t rv = b.read_reg(d.reg);
        if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
        const uint32_t ov = b.emit_inst(CEMIT_IR_BINOP, binop, w, lv, rv, 0u, d.pc, true);
        if (b.oom) return false;
        return b.write_mem_operand(d, ov, w);
      }

      if (sub == 5u && (d.flags & HEX_X86_FLAG_HAS_IMM) != 0u) {
        const uint32_t lv = b.read_reg_w(0u, w);
        if (lv == CEMIT_IR_NO_VAL) return false;
        uint64_t imm_val = static_cast<uint64_t>(d.imm);
        if (w == 32u) imm_val &= 0xffffffffULL;
        const uint32_t iv = b.emit_const(w, imm_val, d.pc);
        if (b.oom) return false;
        const uint32_t ov = b.emit_inst_dst(
            CEMIT_IR_BINOP, binop, w, b.result_dst(0u, d.op_size), lv, iv, 0u, d.pc);
        if (b.oom) return false;
        b.write_reg_result(0u, ov, d.op_size, d.pc);
        return true;
      }
      return false;
    }

    // Group 1 ALU r/m, imm8/imm32 (81 / 83)
    if ((d.opcode == 0x81u || d.opcode == 0x83u) && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
      uint8_t binop = 0u;
      if (!map_alu_group_to_binop(grp, binop)) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t iv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      if (mod == 3u) {
        const uint32_t lv = b.read_reg_w(d.rm, w);
        if (lv == CEMIT_IR_NO_VAL) return false;
        const uint32_t ov = b.emit_inst_dst(
            CEMIT_IR_BINOP, binop, w, b.result_dst(d.rm, d.op_size), lv, iv, 0u, d.pc);
        if (b.oom) return false;
        b.write_reg_result(d.rm, ov, d.op_size, d.pc);
        return true;
      }
      const uint32_t lv = b.read_mem_operand(d, w);
      if (lv == CEMIT_IR_NO_VAL) return false;
      const uint32_t ov = b.emit_inst(CEMIT_IR_BINOP, binop, w, lv, iv, 0u, d.pc, true);
      if (b.oom) return false;
      return b.write_mem_operand(d, ov, w);
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_MUL) {
    // Flag-clobbering IMUL instructions invalidate any prior cmp state.
    b.has_cmp = false;
    if (w != 32u && w != 64u) return false;
    if (d.opcode == 0x0fu && d.opcode2 == 0xafu &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
      const uint32_t lv = b.read_reg_w(d.reg, w);
      const uint32_t rv = b.read_reg_w(d.rm, w);
      if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
      const uint32_t ov = b.emit_inst_dst(
          CEMIT_IR_BINOP, CEMIT_BIN_MUL, w, b.result_dst(d.reg, d.op_size), lv, rv, 0u, d.pc);
      if (b.oom) return false;
      b.write_reg_result(d.reg, ov, d.op_size, d.pc);
      return true;
    }
    if ((d.opcode == 0x69u || d.opcode == 0x6bu) &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
      const uint32_t lv = b.read_reg_w(d.rm, w);
      if (lv == CEMIT_IR_NO_VAL) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t iv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      const uint32_t ov = b.emit_inst_dst(
          CEMIT_IR_BINOP, CEMIT_BIN_MUL, w, b.result_dst(d.reg, d.op_size), lv, iv, 0u, d.pc);
      if (b.oom) return false;
      b.write_reg_result(d.reg, ov, d.op_size, d.pc);
      return true;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_LEA) {
    if (w != 32u && w != 64u) return false;
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u || mod == 3u) return false;
    if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return false;
    if (d.reg >= 16u) return false;

    uint32_t acc = CEMIT_IR_NO_VAL;
    if (d.rm != kRegNone) {
      const uint32_t bv = b.read_reg_w(d.rm, w);
      if (bv == CEMIT_IR_NO_VAL) return false;
      acc = bv;
    }
    if (d.index_reg != kRegNone) {
      const uint32_t iv = b.read_reg_w(d.index_reg, w);
      if (iv == CEMIT_IR_NO_VAL) return false;
      uint32_t scaled = iv;
      if (d.scale > 1u) {
        const uint32_t sc = b.emit_const(w, static_cast<uint64_t>(d.scale), d.pc);
        if (b.oom) return false;
        scaled = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_MUL, w, iv, sc, 0u, d.pc, true);
        if (b.oom) return false;
      }
      if (acc == CEMIT_IR_NO_VAL) {
        acc = scaled;
      } else {
        acc = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, w, acc, scaled, 0u, d.pc, true);
        if (b.oom) return false;
      }
    }
    if ((d.flags & HEX_X86_FLAG_HAS_DISP) != 0u && d.disp != 0) {
      if (acc == CEMIT_IR_NO_VAL) {
        uint64_t dv = static_cast<uint64_t>(d.disp);
        if (w == 32u) dv &= 0xffffffffULL;
        acc = b.emit_const(w, dv, d.pc);
        if (b.oom) return false;
      } else if (d.disp > 0) {
        const uint32_t dv = b.emit_const(w, static_cast<uint64_t>(d.disp), d.pc);
        if (b.oom) return false;
        acc = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, w, acc, dv, 0u, d.pc, true);
        if (b.oom) return false;
      } else {
        const uint64_t mag = 0ULL - static_cast<uint64_t>(d.disp);
        const uint32_t dv = b.emit_const(w, mag, d.pc);
        if (b.oom) return false;
        acc = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_SUB, w, acc, dv, 0u, d.pc, true);
        if (b.oom) return false;
      }
    }
    if (acc == CEMIT_IR_NO_VAL) {
      acc = b.emit_const(w, 0u, d.pc);
      if (b.oom) return false;
    }
    if (b.multi_block && b.reg_fixed_var[d.reg] != CEMIT_IR_NO_VAL) {
      acc = b.emit_inst_dst(CEMIT_IR_COPY, 0u, w, b.reg_fixed_var[d.reg], acc, CEMIT_IR_NO_VAL, 0u, d.pc);
      if (b.oom) return false;
    }
    b.write_reg_result(d.reg, acc, d.op_size, d.pc);
    return true;
  }

  return false;
}

int32_t find_insn_by_pc(const HexX86Decoded* decoded, uint32_t count, uint64_t target_pc) {
  for (uint32_t i = 0u; i < count; ++i) {
    if (decoded[i].pc == target_pc) return static_cast<int32_t>(i);
  }
  return -1;
}


static inline bool is_gen_alpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

static inline bool is_gen_digit(char c) {
  return c >= '0' && c <= '9';
}

static bool str_eq(const char* a, const char* b) {
  if (!a || !b) return false;
  uint32_t i = 0u;
  while (a[i] != '\0' && b[i] != '\0') {
    if (a[i] != b[i]) return false;
    ++i;
  }
  return a[i] == '\0' && b[i] == '\0';
}

static bool is_reserved_c11_or_reg_name(const char* s) {
  static const char* const kReserved[] = {
      // C11 keywords
      "auto", "break", "case", "char", "const", "continue", "default", "do",
      "double", "else", "enum", "extern", "float", "for", "goto", "if",
      "inline", "int", "long", "register", "restrict", "return", "short",
      "signed", "sizeof", "static", "struct", "switch", "typedef", "union",
      "unsigned", "void", "volatile", "while",
      "_Alignas", "_Alignof", "_Atomic", "_Bool", "_Complex", "_Generic",
      "_Imaginary", "_Noreturn", "_Static_assert", "_Thread_local",
      // Fixed-width prelude typedefs
      "uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64",
      "uint8_t", "uintptr_t",
      // x86-64 GPR & XMM register names used as local variables
      "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
      "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
      "xmm0", "xmm1", "xmm2", "xmm3", "xmm4", "xmm5", "xmm6", "xmm7",
      "xmm8", "xmm9", "xmm10", "xmm11", "xmm12", "xmm13", "xmm14", "xmm15",
  };
  for (uint32_t i = 0u; i < static_cast<uint32_t>(sizeof(kReserved) / sizeof(kReserved[0])); ++i) {
    if (str_eq(s, kReserved[i])) return true;
  }
  return false;
}

static uint32_t format_sub_name(uint64_t addr, char* out_buf, uint32_t out_cap) {
  if (out_cap < 8u) return 0u;
  uint32_t sp = 0u;
  out_buf[sp++] = 's';
  out_buf[sp++] = 'u';
  out_buf[sp++] = 'b';
  out_buf[sp++] = '_';
  static const char kHi[] = "0123456789ABCDEF";
  char tmp[16];
  uint32_t tn = 0u;
  uint64_t v = addr;
  do {
    tmp[tn++] = kHi[v & 0xFu];
    v >>= 4u;
  } while (v != 0ULL && tn < 16u);
  while (tn > 0u && sp + 1u < out_cap) {
    out_buf[sp++] = tmp[--tn];
  }
  out_buf[sp] = '\0';
  return sp;
}

static uint32_t sanitize_func_name(
    const char* raw,
    uint32_t raw_len,
    uint64_t base_addr,
    char* out_buf,
    uint32_t out_cap) {
  if (out_cap < 16u) return 0u;
  if (raw == nullptr || raw_len == 0u) {
    return format_sub_name(base_addr, out_buf, out_cap);
  }
  uint32_t out_len = 0u;
  if (is_gen_digit(raw[0])) {
    out_buf[out_len++] = 'f';
    out_buf[out_len++] = 'n';
    out_buf[out_len++] = '_';
  }
  for (uint32_t i = 0u; i < raw_len && out_len + 1u < out_cap; ++i) {
    const char c = raw[i];
    if (is_gen_alpha(c) || is_gen_digit(c) || c == '_') {
      out_buf[out_len++] = c;
    } else {
      out_buf[out_len++] = '_';
    }
  }
  if (out_len == 0u) {
    return format_sub_name(base_addr, out_buf, out_cap);
  }
  out_buf[out_len] = '\0';
  if (is_reserved_c11_or_reg_name(out_buf)) {
    const uint32_t max_body = (out_cap > 4u) ? (out_cap - 4u) : 0u;
    const uint32_t keep = (out_len < max_body) ? out_len : max_body;
    for (uint32_t k = keep; k > 0u; --k) {
      out_buf[k + 2u] = out_buf[k - 1u];
    }
    out_buf[0] = 'f';
    out_buf[1] = 'n';
    out_buf[2] = '_';
    out_len = keep + 3u;
    out_buf[out_len] = '\0';
  }
  return out_len;
}

// Validate that strict C output has zero `goto` statements and no out-of-scope `vN` uses.
static bool validate_strict_c_output(const char* text, uint32_t len) {
  if (!text || len == 0u) return false;

  auto is_ident_char = [](char c) -> bool {
    return is_gen_alpha(c) || is_gen_digit(c) || c == '_';
  };

  uint32_t body_pos = 0u;
  while (body_pos < len && text[body_pos] != '{') ++body_pos;
  if (body_pos >= len) return false;

  // 1. Reject any `goto ` statement inside the function body so irreducible or
  //    partially structured strict CFGs fall through to the 0-goto general emitter.
  for (uint32_t i = body_pos + 1u; i + 5u <= len; ++i) {
    if (text[i] == 'g' && text[i + 1u] == 'o' && text[i + 2u] == 't' &&
        text[i + 3u] == 'o' && (text[i + 4u] == ' ' || text[i + 4u] == '\t') &&
        !is_ident_char(text[i - 1u])) {
      return false;
    }
  }

  // 2. Check every `v<N>` inside the function body is declared in an enclosing brace scope.
  constexpr uint32_t kTrackVars = 512u;
  uint8_t var_depth[kTrackVars];
  hex::mem_set(var_depth, 0, sizeof(var_depth));
  uint32_t depth = 1u;
  auto is_type_tok = [](const char* s, uint32_t n) -> bool {
    static const char* const kTypes[] = {
        "uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64"};
    for (uint32_t t = 0u; t < 8u; ++t) {
      const char* tn = kTypes[t];
      uint32_t m = 0u;
      while (tn[m] != '\0' && m < n && tn[m] == s[m]) ++m;
      if (tn[m] == '\0' && m == n) return true;
    }
    return false;
  };

  for (uint32_t i = body_pos + 1u; i < len; ++i) {
    const char c = text[i];
    if (c == '{') {
      ++depth;
      continue;
    }
    if (c == '}') {
      for (uint32_t k = 0u; k < kTrackVars; ++k) {
        if (var_depth[k] == depth) var_depth[k] = 0u;
      }
      if (depth == 0u) return false;
      --depth;
      continue;
    }
    if (c == 'v' && i + 1u < len && is_gen_digit(text[i + 1u]) &&
        (i == 0u || !is_ident_char(text[i - 1u]))) {
      uint32_t j = i + 1u;
      uint32_t vid = 0u;
      while (j < len && is_gen_digit(text[j])) {
        if (vid < kTrackVars) vid = vid * 10u + static_cast<uint32_t>(text[j] - '0');
        ++j;
      }
      if (j < len && is_ident_char(text[j])) continue;
      if (vid < kTrackVars) {
        // Check if preceded by a fixed-width type token on the same line (declaration).
        uint32_t p = i;
        while (p > body_pos && text[p - 1u] == ' ') --p;
        uint32_t tok_end = p;
        while (p > body_pos && is_ident_char(text[p - 1u])) --p;
        const bool is_decl = (tok_end > p) && is_type_tok(text + p, tok_end - p);
        if (is_decl) {
          var_depth[vid] = static_cast<uint8_t>(depth < 255u ? depth : 255u);
        } else if (var_depth[vid] == 0u) {
          return false;
        }
      }
      i = j - 1u;
    }
  }
  return depth == 0u;
}

// ============================================================================
// Strict/Structured Fast-Path Emitter (small clean x86-64 functions)
// ============================================================================

HexStatus try_emit_x86_64_strict(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* local_name,
    uint32_t local_name_len,
    uint32_t abi_id,
    uint32_t emit_flags) {
  if (byte_len > kMaxX86Bytes) return HEX_ERR_UNSUPPORTED;

  hex::Arena& work_arena = x86_work_arena();
#if !defined(HEX_UNIFIED_WASM)
  work_arena.reset();
#endif
  // ArenaScope preserves caller-allocated input buffers on shared_scratch_arena().
  hex::ArenaScope work_scope(work_arena);

  // Stage 1: Full-buffer fail-closed decode (supporting 1-byte `leave` 0xC9 as epilogue).
  HexX86Decoded* decoded = work_arena.alloc<HexX86Decoded>(kMaxX86Insns);
  if (!decoded) return HEX_ERR_OOM;

  uint32_t off = 0u;
  uint32_t insn_count = 0u;
  bool has_ret = false;
  while (off < byte_len) {
    if (insn_count >= kMaxX86Insns) return HEX_ERR_UNSUPPORTED;
    HexX86Decoded& d = decoded[insn_count];
    if (bytes[off] == 0xc9u) {
      hex::mem_set(&d, 0, sizeof(HexX86Decoded));
      d.pc = base_addr + static_cast<uint64_t>(off);
      d.length = 1u;
      d.opcode = 0xc9u;
      d.kind = HEX_X86_KIND_NOP;
      d.cap = HEX_X86_CAP_DECOMP;
      d.valid = 1u;
      d.reg = kRegNone;
      d.rm = kRegNone;
      d.index_reg = kRegNone;
      d.mn[0] = 'l'; d.mn[1] = 'e'; d.mn[2] = 'a'; d.mn[3] = 'v'; d.mn[4] = 'e'; d.mn[5] = '\0';
    } else {
      const HexStatus st = hex_x86_64_decode_one(
          bytes + off, byte_len - off, base_addr + static_cast<uint64_t>(off), &d);
      if (st != HEX_OK) return HEX_ERR_UNSUPPORTED;
      if (d.valid == 0u || d.length == 0u ||
          (d.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) != 0u ||
          d.cap != HEX_X86_CAP_DECOMP) {
        return HEX_ERR_UNSUPPORTED;
      }
      if (static_cast<uint32_t>(d.length) > byte_len - off) return HEX_ERR_UNSUPPORTED;
    }

    if (d.kind == HEX_X86_KIND_CALL) return HEX_ERR_UNSUPPORTED;
    if (d.kind == HEX_X86_KIND_RET) {
      if (d.opcode != 0xc3u) return HEX_ERR_UNSUPPORTED;
      has_ret = true;
    }
    if ((d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
        (d.flags & HEX_X86_FLAG_HAS_TARGET) == 0u) {
      return HEX_ERR_UNSUPPORTED;
    }

    off += static_cast<uint32_t>(d.length);
    ++insn_count;
  }
  if (off != byte_len || insn_count == 0u || !has_ret) return HEX_ERR_UNSUPPORTED;

  // Stage 2: Basic block partitioning & jump target validation.
  uint8_t is_leader[kMaxX86Insns];
  uint32_t insn_to_block[kMaxX86Insns];
  hex::mem_set(is_leader, 0, insn_count);
  is_leader[0] = 1u;

  for (uint32_t i = 0u; i < insn_count; ++i) {
    const HexX86Decoded& d = decoded[i];
    if (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) {
      const int32_t tidx = find_insn_by_pc(decoded, insn_count, d.target);
      if (tidx < 0) return HEX_ERR_UNSUPPORTED;  // out-of-function or misaligned branch target
      is_leader[static_cast<uint32_t>(tidx)] = 1u;
      if (i + 1u < insn_count) is_leader[i + 1u] = 1u;
    } else if (d.kind == HEX_X86_KIND_RET) {
      if (i + 1u < insn_count) is_leader[i + 1u] = 1u;
    }
  }

  uint32_t block_start[kMaxX86Blocks];
  uint32_t block_end[kMaxX86Blocks];
  uint64_t block_addr[kMaxX86Blocks];
  uint32_t num_blocks = 0u;
  for (uint32_t i = 0u; i < insn_count; ++i) {
    if (is_leader[i]) {
      if (num_blocks >= kMaxX86Blocks) return HEX_ERR_UNSUPPORTED;
      if (num_blocks > 0u) block_end[num_blocks - 1u] = i;
      block_start[num_blocks] = i;
      block_addr[num_blocks] = decoded[i].pc;
      ++num_blocks;
    }
    insn_to_block[i] = num_blocks - 1u;
  }
  block_end[num_blocks - 1u] = insn_count;

  // Build CFG successor CSR arrays (for Jcc: succ[0]=taken, succ[1]=fallthrough).
  uint32_t succ_off[kMaxX86Blocks + 1u];
  int32_t succ_dst_i32[kMaxX86Blocks * 2u];
  uint32_t succ_dst_u32[kMaxX86Blocks * 2u];
  uint32_t edge_cursor = 0u;

  for (uint32_t b = 0u; b < num_blocks; ++b) {
    succ_off[b] = edge_cursor;
    const uint32_t last_i = block_end[b] - 1u;
    const HexX86Decoded& tail = decoded[last_i];
    if (tail.kind == HEX_X86_KIND_RET) {
      // no successors
    } else if (tail.kind == HEX_X86_KIND_JMP) {
      const int32_t tidx = find_insn_by_pc(decoded, insn_count, tail.target);
      if (tidx < 0) return HEX_ERR_UNSUPPORTED;
      const uint32_t tb = insn_to_block[static_cast<uint32_t>(tidx)];
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(tb);
      succ_dst_u32[edge_cursor] = tb;
      ++edge_cursor;
    } else if (tail.kind == HEX_X86_KIND_JCC) {
      const int32_t tidx = find_insn_by_pc(decoded, insn_count, tail.target);
      if (tidx < 0 || b + 1u >= num_blocks) return HEX_ERR_UNSUPPORTED;
      const uint32_t tb = insn_to_block[static_cast<uint32_t>(tidx)];
      const uint32_t fb = b + 1u;
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(tb);
      succ_dst_u32[edge_cursor] = tb;
      ++edge_cursor;
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(fb);
      succ_dst_u32[edge_cursor] = fb;
      ++edge_cursor;
    } else {
      if (b + 1u >= num_blocks) return HEX_ERR_UNSUPPORTED;  // fall off end without ret
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(b + 1u);
      succ_dst_u32[edge_cursor] = b + 1u;
      ++edge_cursor;
    }
  }
  succ_off[num_blocks] = edge_cursor;

  // Stage 3: Dominators & Natural Loops via loop_engine (for multi-block functions).
  const bool multi_block = (num_blocks > 1u);
  HexLoopResult loop_res{};
  int32_t single_idom[1] = {-1};
  int32_t single_ipdom[1] = {-1};
  uint32_t* loop_headers_u32 = nullptr;

  if (multi_block) {
    const HexStatus lst = hex_loop_analyze_arena(
        work_arena,
        num_blocks,
        succ_off,
        edge_cursor > 0u ? succ_dst_i32 : nullptr,
        0,
        nullptr,
        nullptr,
        &loop_res);
    if (lst != HEX_OK) return lst;
    if (loop_res.num_loops > 0u) {
      loop_headers_u32 = work_arena.alloc<uint32_t>(loop_res.num_loops);
      if (!loop_headers_u32) return HEX_ERR_OOM;
      for (uint32_t l = 0u; l < loop_res.num_loops; ++l) {
        loop_headers_u32[l] = static_cast<uint32_t>(loop_res.loop_header[l]);
      }
    }
  }

  // Stage 4: Lift each basic block into CEmitInst SSA/mutable-var IR.
  LiftBuilder builder(&work_arena, abi_id, base_addr, multi_block);
  if (!builder.insts.reserve(static_cast<size_t>(insn_count) * 4u + 16u)) {
    return HEX_ERR_OOM;
  }

  // For multi-block functions (branches/loops), pre-allocate persistent variable IDs
  // for registers written in multiple blocks so cross-block/loop updates stay coherent.
  bool reg_written_in_bb0[16];
  uint16_t reg_max_width[16];
  for (uint32_t r = 0u; r < 16u; ++r) {
    reg_written_in_bb0[r] = false;
    reg_max_width[r] = 0u;
  }
  if (multi_block) {
    uint32_t reg_write_blocks[16];
    uint32_t reg_last_block[16];
    for (uint32_t r = 0u; r < 16u; ++r) {
      reg_write_blocks[r] = 0u;
      reg_last_block[r] = 0xffffffffu;
    }
    for (uint32_t b = 0u; b < num_blocks; ++b) {
      for (uint32_t i = block_start[b]; i < block_end[b]; ++i) {
        const HexX86Decoded& d = decoded[i];
        if (d.kind == HEX_X86_KIND_NOP) continue;
        FrameState dummy_frame{0, false, 0};
        if (step_frame_state(d, dummy_frame) != FRAME_NOT_FRAME) continue;
        uint8_t dst = kRegNone;
        const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
        if (d.kind == HEX_X86_KIND_MOV) {
          if (d.opcode >= 0xb8u && d.opcode <= 0xbfu) dst = d.rm;
          else if ((d.opcode == 0xc6u || d.opcode == 0xc7u) && mod == 3u) dst = d.rm;
          else if ((d.opcode == 0x88u || d.opcode == 0x89u) && mod == 3u) dst = d.rm;
          else if (d.opcode == 0x8au || d.opcode == 0x8bu) dst = d.reg;
        } else if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_LEA || d.kind == HEX_X86_KIND_MUL) {
          dst = d.reg;
        } else if (d.kind == HEX_X86_KIND_ALU) {
          if (d.opcode < 0x40u) {
            const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
            if (sub == 1u && mod == 3u) dst = d.rm;
            else if (sub == 3u) dst = d.reg;
            else if (sub == 5u) dst = 0u;
          } else if ((d.opcode == 0x81u || d.opcode == 0x83u) && mod == 3u) {
            dst = d.rm;
          }
        }
        if (dst < 16u) {
          if (b == 0u) reg_written_in_bb0[dst] = true;
          if (d.op_size > reg_max_width[dst]) reg_max_width[dst] = d.op_size;
          if (reg_last_block[dst] != b) {
            reg_last_block[dst] = b;
            ++reg_write_blocks[dst];
          }
        }
      }
    }
    for (uint32_t r = 0u; r < 16u; ++r) {
      if (reg_write_blocks[r] > 1u) {
        builder.reg_fixed_var[r] = builder.next_ssa++;
      }
    }
  }

  // Forward CFG dataflow pass for (sp_delta, fp_valid, fp_delta) relative to entry RSP.
  FrameState block_in_frame[kMaxX86Blocks];
  bool block_visited[kMaxX86Blocks];
  uint32_t wl[kMaxX86Blocks];
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    block_in_frame[b] = FrameState{0, false, 0};
    block_visited[b] = false;
  }
  uint32_t wl_head = 0u;
  uint32_t wl_tail = 0u;
  block_visited[0] = true;
  wl[wl_tail++] = 0u;
  while (wl_head < wl_tail) {
    const uint32_t b = wl[wl_head++];
    FrameState cur = block_in_frame[b];
    for (uint32_t i = block_start[b]; i < block_end[b]; ++i) {
      if (step_frame_state(decoded[i], cur) == FRAME_BAIL) {
        return HEX_ERR_UNSUPPORTED;
      }
    }
    for (uint32_t e = succ_off[b]; e < succ_off[b + 1u]; ++e) {
      const uint32_t succ = succ_dst_u32[e];
      if (!block_visited[succ]) {
        block_visited[succ] = true;
        block_in_frame[succ] = cur;
        wl[wl_tail++] = succ;
      } else if (block_in_frame[succ] != cur) {
        return HEX_ERR_UNSUPPORTED;
      }
    }
  }

  uint32_t block_inst_off[kMaxX86Blocks + 1u];
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    block_inst_off[b] = static_cast<uint32_t>(builder.insts.size());
    builder.has_cmp = false;
    builder.frame = block_visited[b] ? block_in_frame[b] : FrameState{0, false, 0};

    // Pre-declare multi-block fixed vars not written in entry bb0 at function scope
    // so C11 branch scopes (if/else) never leave them undeclared in sibling blocks.
    if (multi_block && b == 0u) {
      for (uint32_t r = 0u; r < 16u; ++r) {
        if (builder.reg_fixed_var[r] != CEMIT_IR_NO_VAL && !reg_written_in_bb0[r]) {
          const uint16_t init_w = (reg_max_width[r] == 8u || reg_max_width[r] == 16u ||
                                   reg_max_width[r] == 32u || reg_max_width[r] == 64u)
                                      ? reg_max_width[r]
                                      : 64u;
          const uint32_t zc = builder.emit_const(init_w, 0u, base_addr);
          if (builder.oom) return HEX_ERR_OOM;
          builder.emit_inst_dst(
              CEMIT_IR_COPY, 0u, init_w, builder.reg_fixed_var[r],
              zc, CEMIT_IR_NO_VAL, 0u, base_addr);
          if (builder.oom) return HEX_ERR_OOM;
        }
      }
    }

    const uint32_t bs = block_start[b];
    const uint32_t be = block_end[b];
    for (uint32_t i = bs; i < be; ++i) {
      const HexX86Decoded& d = decoded[i];
      if (d.kind == HEX_X86_KIND_RET) {
        builder.emit_inst(
            CEMIT_IR_RET, 0u, builder.wrote_rax ? builder.ret_width : 0u,
            builder.wrote_rax ? builder.reg_val[0] : CEMIT_IR_NO_VAL,
            CEMIT_IR_NO_VAL, 0u, d.pc, false);
        if (builder.oom) return HEX_ERR_OOM;
        continue;
      }
      if (d.kind == HEX_X86_KIND_JMP) {
        builder.emit_inst(
            CEMIT_IR_BRANCH, 0u, 0u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, d.target, d.pc, false);
        if (builder.oom) return HEX_ERR_OOM;
        continue;
      }
      if (d.kind == HEX_X86_KIND_JCC) {
        if (!builder.has_cmp) return HEX_ERR_UNSUPPORTED;
        const uint8_t cc = (d.opcode == 0x0fu) ? static_cast<uint8_t>(d.opcode2 & 0x0fu)
                                               : static_cast<uint8_t>(d.opcode & 0x0fu);
        uint8_t cmp_op = 0u;
        if (!map_x86_cc_to_cemit_cmp(cc, cmp_op)) return HEX_ERR_UNSUPPORTED;
        const uint32_t cond_v = builder.emit_inst(
            CEMIT_IR_CMP, cmp_op, builder.cmp_width, builder.cmp_lhs, builder.cmp_rhs, 0u, d.pc, true);
        if (builder.oom) return HEX_ERR_OOM;
        builder.emit_inst(
            CEMIT_IR_CONDBR, cmp_op, 0u, cond_v, CEMIT_IR_NO_VAL, d.target, d.pc, false);
        if (builder.oom) return HEX_ERR_OOM;
        continue;
      }
      if (!lift_one_x86_insn(builder, d)) {
        return builder.oom ? HEX_ERR_OOM : HEX_ERR_UNSUPPORTED;
      }
      if (builder.oom) return HEX_ERR_OOM;
    }
  }
  block_inst_off[num_blocks] = static_cast<uint32_t>(builder.insts.size());

  // Stage 5: Emit structured C text + linemap into the physically isolated g_x86_emit_arena.
  CEmitFunctionView view{};
  view.func_name = local_name_len > 0u ? local_name : nullptr;
  view.func_name_len = local_name_len;
  view.entry_va = base_addr;
  view.num_params = builder.num_params;
  view.ret_width = builder.wrote_rax ? builder.ret_width : 0u;
  view.ret_is_signed = (builder.wrote_rax && builder.ret_width == 32u) ? 1u : 0u;
  view.num_blocks = num_blocks;
  view.entry_block = 0u;
  view.block_inst_off = block_inst_off;
  view.block_addr = block_addr;
  view.insts = builder.insts.data();
  view.num_insts = static_cast<uint32_t>(builder.insts.size());
  view.succ_off = succ_off;
  view.succ_dst = edge_cursor > 0u ? succ_dst_u32 : nullptr;
  view.idom = multi_block ? loop_res.cfg.idom : single_idom;
  view.ipdom = multi_block ? loop_res.cfg.pdom_idom : single_ipdom;
  view.num_loops = multi_block ? loop_res.num_loops : 0u;
  view.loop_header = loop_headers_u32;
  view.loop_parent = multi_block ? loop_res.loop_parent : nullptr;
  view.node_innermost_loop = multi_block ? loop_res.node_innermost_loop : nullptr;

  hex::decompiler::bind_arena(&x86_emit_arena());
  const int32_t emit_rc = hex_decomp_emit_c_ex(&view, kMaxEmitBytes, emit_flags);
  if (emit_rc != HEX_OK) {
    clear_x86_last_output();
    return static_cast<HexStatus>(emit_rc);
  }

  const char* emitted_text = hex_decomp_get_text_ptr();
  const uint32_t emitted_len = hex_decomp_get_text_len();
  if (!validate_strict_c_output(emitted_text, emitted_len)) {
    clear_x86_last_output();
    return HEX_ERR_UNSUPPORTED;
  }

  g_x86_last_text = emitted_text;
  g_x86_last_text_len = emitted_len;
  g_x86_last_linemap = hex_decomp_get_linemap_ptr();
  g_x86_last_linemap_count = hex_decomp_get_linemap_count();
  return HEX_OK;
}

// ============================================================================
// General x86-64 C11 Emitter (100% real-world x86-64 coverage up to 32 KiB)
// ============================================================================

constexpr uint32_t kMaxGeneralX86Bytes = 32768u;
constexpr uint32_t kMaxGeneralX86Insns = 4096u;
constexpr uint32_t kMaxGeneralTextCap = 512u * 1024u;
constexpr uint32_t kMaxGeneralLineMapCap = 8192u;  // >= one entry per instruction, with margin
constexpr uint32_t kMaxGeneralCallees = 512u;
constexpr uint32_t kMaxGeneralGlobals = 512u;

static const char* const kGpr64Names[16] = {
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
    "r8",  "r9",  "r10", "r11", "r12", "r13", "r14", "r15",
};

struct GenTextBuf {
  char* data;
  uint32_t cap;
  uint32_t len;
  uint32_t line_no;
  bool overflow;
  HexLineMapEntry* lm;
  uint32_t lm_cap;
  uint32_t lm_count;
  bool lm_overflow = false;  // a line-map entry did not fit (never drop one silently)

  void put_char(char c) {
    if (overflow) return;
    if (len + 1u >= cap) {
      overflow = true;
      return;
    }
    data[len++] = c;
    data[len] = '\0';
    if (c == '\n') ++line_no;
  }

  void put_str(const char* s) {
    if (!s || overflow) return;
    while (*s != '\0') {
      put_char(*s++);
      if (overflow) return;
    }
  }

  void put_bytes(const char* s, uint32_t n) {
    if (!s || overflow) return;
    for (uint32_t i = 0u; i < n; ++i) {
      put_char(s[i]);
      if (overflow) return;
    }
  }

  void put_indent(uint32_t depth) {
    for (uint32_t i = 0u; i < depth; ++i) {
      put_str("    ");
    }
  }

  void put_u64_hex(uint64_t val, bool upper) {
    static const char kLo[] = "0123456789abcdef";
    static const char kHi[] = "0123456789ABCDEF";
    const char* d = upper ? kHi : kLo;
    char tmp[16];
    uint32_t n = 0u;
    do {
      tmp[n++] = d[val & 0xFu];
      val >>= 4u;
    } while (val != 0u);
    while (n > 0u) put_char(tmp[--n]);
  }

  void put_u8_hex2(uint8_t val) {
    static const char kHi[] = "0123456789ABCDEF";
    put_char(kHi[(val >> 4u) & 0xFu]);
    put_char(kHi[val & 0xFu]);
  }

  void put_u64_dec(uint64_t val) {
    char tmp[24];
    uint32_t n = 0u;
    do {
      tmp[n++] = static_cast<char>('0' + (val % 10u));
      val /= 10u;
    } while (val != 0u);
    while (n > 0u) put_char(tmp[--n]);
  }

  void put_imm_u64(uint64_t val) {
    if (val >= 100ULL) {
      put_str("0x");
      put_u64_hex(val, true);
      if (val > 0xFFFFFFFFULL) put_str("ULL");
    } else {
      put_u64_dec(val);
    }
  }

  void put_gpr(uint8_t reg) {
    put_str(kGpr64Names[reg & 15u]);
  }

  void put_xmm(uint8_t reg) {
    put_str("xmm");
    put_u64_dec(reg & 15u);
  }

  void record_line(uint64_t addr) {
    if (!lm) return;
    if (lm_count > 0u && lm[lm_count - 1u].line_no == line_no &&
        lm[lm_count - 1u].addr == addr) {
      return;
    }
    if (lm_count >= lm_cap) {
      lm_overflow = true;
      return;
    }
    lm[lm_count].line_no = line_no;
    lm[lm_count].block_id = 0u;
    lm[lm_count].addr = addr;
    ++lm_count;
  }
};

struct GeneralInsn {
  HexX86Decoded d;
  uint8_t is_raw;
  uint8_t raw_byte;
  uint8_t is_xchg;
  uint8_t is_leave;
  uint8_t is_f3_movq;
  uint8_t is_trap;  // int3 / hlt / ud2: execution never continues past this instruction
  uint8_t is_flagop;  // clc (F8) / stc (F9) / cmc (F5): only CF changes
  uint8_t is_popcnt;  // popcnt r, r/m ([66] F3 [REX] 0F B8 /r); d holds the modrm operands
  uint8_t is_strop;   // movs / stos (A4 A5 AA AB); d.opcode is the string opcode
  uint8_t strop_rep;  // F3 (rep) prefix on a string instruction
  uint8_t is_bswap;   // bswap r32/r64 ([REX] 0F C8+r); d.rm is the register, d.op_size 32/64
};

// Decomp-local segment-override markers stored in HexX86Decoded::flags (the decoder only
// uses bits 0..9). FS/GS change the effective address in 64-bit mode; CS/DS/ES/SS do not.
constexpr uint32_t kGenFlagSegFs = 1u << 20;
constexpr uint32_t kGenFlagSegGs = 1u << 21;

struct LegacyPrefixInfo {
  uint8_t seg;    // 0 none, 0x64 fs, 0x65 gs (last FS/GS override wins)
  bool has_67;
};

static LegacyPrefixInfo scan_legacy_prefixes(const uint8_t* p, uint32_t len) {
  LegacyPrefixInfo info{0u, false};
  for (uint32_t k = 0u; k < len && k < 15u; ++k) {
    const uint8_t b = p[k];
    if (b == 0x64u || b == 0x65u) {
      info.seg = b;
      continue;
    }
    if (b == 0x67u) {
      info.has_67 = true;
      continue;
    }
    if (b == 0x66u || b == 0xf0u || b == 0xf2u || b == 0xf3u ||
        b == 0x26u || b == 0x2eu || b == 0x36u || b == 0x3eu) {
      continue;
    }
    break;
  }
  return info;
}

static bool decoded_has_mem_operand(const HexX86Decoded& d) {
  return (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && ((d.modrm >> 6u) & 3u) != 3u;
}

static int32_t find_gen_insn_by_pc(const GeneralInsn* insns, uint32_t count, uint64_t target_pc) {
  uint32_t lo = 0u;
  uint32_t hi = count;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    const uint64_t pc = insns[mid].d.pc;
    if (pc == target_pc) return static_cast<int32_t>(mid);
    if (pc < target_pc) lo = mid + 1u;
    else hi = mid;
  }
  return -1;
}

static bool add_unique_u64(uint64_t* arr, uint32_t* count, uint32_t cap, uint64_t val) {
  for (uint32_t i = 0u; i < *count; ++i) {
    if (arr[i] == val) return true;
  }
  if (*count < cap) {
    arr[(*count)++] = val;
    return true;
  }
  return false;
}

static bool contains_u64(const uint64_t* arr, uint32_t count, uint64_t val) {
  for (uint32_t i = 0u; i < count; ++i) {
    if (arr[i] == val) return true;
  }
  return false;
}

static const char* width_to_uint_type(uint8_t op_size) {
  switch (op_size) {
    case 8u: return "uint8";
    case 16u: return "uint16";
    case 32u: return "uint32";
    default: return "uint64";
  }
}

static const char* width_to_int_type(uint8_t op_size) {
  switch (op_size) {
    case 8u: return "int8";
    case 16u: return "int16";
    case 32u: return "int32";
    default: return "int64";
  }
}

static uint64_t mask_imm_by_size(int64_t imm, uint8_t op_size) {
  const uint64_t u = static_cast<uint64_t>(imm);
  switch (op_size) {
    case 8u: return u & 0xffULL;
    case 16u: return u & 0xffffULL;
    case 32u: return u & 0xffffffffULL;
    default: return u;
  }
}

static bool is_sse2_insn(const HexX86Decoded& d) {
  if (d.opcode != 0x0fu) return false;
  switch (d.opcode2) {
    case 0x10u:
    case 0x11u:
    case 0x28u:
    case 0x29u:
    case 0x57u:
    case 0x6eu:
    case 0x6fu:
    case 0x7eu:
    case 0x7fu:
    case 0xefu:
      return true;
    default:
      return false;
  }
}

static bool is_cmovcc_insn(const HexX86Decoded& d) {
  return d.opcode == 0x0fu && (d.opcode2 & 0xf0u) == 0x40u;
}

static bool is_setcc_insn(const HexX86Decoded& d) {
  return d.opcode == 0x0fu && (d.opcode2 & 0xf0u) == 0x90u;
}

// Explicit EFLAGS model of the general emitter. Each flag-producing instruction whose
// result is live writes the architectural flags it defines (Intel SDM Vol. 1 3.4.3 /
// Vol. 2 instruction pages) into uint8 locals; condition codes read them directly.
// AF is not materialized: no instruction supported by this emitter can observe it
// (LAHF/PUSHF/AAA-family are not decoded), so it is never live.
constexpr uint8_t kFlCF = 1u;
constexpr uint8_t kFlZF = 2u;
constexpr uint8_t kFlSF = 4u;
constexpr uint8_t kFlOF = 8u;
constexpr uint8_t kFlPF = 16u;
constexpr uint8_t kFlAll = 31u;

static uint8_t cc_flag_use(uint8_t cc) {
  switch ((cc & 0x0fu) >> 1u) {
    case 0u: return kFlOF;                    // o / no
    case 1u: return kFlCF;                    // b / ae
    case 2u: return kFlZF;                    // e / ne
    case 3u: return kFlCF | kFlZF;            // be / a
    case 4u: return kFlSF;                    // s / ns
    case 5u: return kFlPF;                    // p / np
    case 6u: return kFlSF | kFlOF;            // l / ge
    default: return kFlZF | kFlSF | kFlOF;    // le / g
  }
}

static void emit_cc_expr(GenTextBuf& tb, uint8_t cc) {
  switch (cc & 0x0fu) {
    case 0x0u: tb.put_str("__hex_of != 0"); break;                                   // o
    case 0x1u: tb.put_str("__hex_of == 0"); break;                                   // no
    case 0x2u: tb.put_str("__hex_cf != 0"); break;                                   // b
    case 0x3u: tb.put_str("__hex_cf == 0"); break;                                   // ae
    case 0x4u: tb.put_str("__hex_zf != 0"); break;                                   // e
    case 0x5u: tb.put_str("__hex_zf == 0"); break;                                   // ne
    case 0x6u: tb.put_str("(__hex_cf | __hex_zf) != 0"); break;                      // be
    case 0x7u: tb.put_str("(__hex_cf | __hex_zf) == 0"); break;                      // a
    case 0x8u: tb.put_str("__hex_sf != 0"); break;                                   // s
    case 0x9u: tb.put_str("__hex_sf == 0"); break;                                   // ns
    case 0xau: tb.put_str("__hex_pf != 0"); break;                                   // p
    case 0xbu: tb.put_str("__hex_pf == 0"); break;                                   // np
    case 0xcu: tb.put_str("__hex_sf != __hex_of"); break;                            // l
    case 0xdu: tb.put_str("__hex_sf == __hex_of"); break;                            // ge
    case 0xeu: tb.put_str("__hex_zf != 0 || __hex_sf != __hex_of"); break;           // le
    default: tb.put_str("__hex_zf == 0 && __hex_sf == __hex_of"); break;             // g
  }
}

static void emit_mem_addr_expr_noseg(GenTextBuf& tb, const HexX86Decoded& d,
                                     const uint64_t* globals, uint32_t global_count);

static void emit_mem_addr_expr(GenTextBuf& tb, const HexX86Decoded& d,
                               const uint64_t* globals, uint32_t global_count) {
  if ((d.flags & (kGenFlagSegFs | kGenFlagSegGs)) != 0u) {
    // Segment base is not a constant: keep it explicit instead of dropping the override.
    tb.put_str((d.flags & kGenFlagSegFs) != 0u ? "(__hex_fs_base() + (" : "(__hex_gs_base() + (");
    emit_mem_addr_expr_noseg(tb, d, globals, global_count);
    tb.put_str("))");
    return;
  }
  emit_mem_addr_expr_noseg(tb, d, globals, global_count);
}

static void emit_mem_addr_expr_noseg(GenTextBuf& tb, const HexX86Decoded& d,
                                     const uint64_t* globals, uint32_t global_count) {
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
    if (contains_u64(globals, global_count, d.target)) {
      tb.put_str("(uint64)(uintptr_t)&global_");
      tb.put_u64_hex(d.target, true);
    } else {
      tb.put_str("(uint64)0x");
      tb.put_u64_hex(d.target, true);
      tb.put_str("ULL");
    }
    return;
  }
  bool has_term = false;
  if (d.rm != kRegNone && d.rm < 16u) {
    tb.put_gpr(d.rm);
    has_term = true;
  }
  if (d.index_reg != kRegNone && d.index_reg < 16u) {
    if (has_term) tb.put_str(" + ");
    if (d.scale > 1u) {
      tb.put_char('(');
      tb.put_gpr(d.index_reg);
      tb.put_str(" * ");
      tb.put_u64_dec(d.scale);
      tb.put_char(')');
    } else {
      tb.put_gpr(d.index_reg);
    }
    has_term = true;
  }
  if ((d.flags & HEX_X86_FLAG_HAS_DISP) != 0u && d.disp != 0) {
    if (!has_term) {
      tb.put_imm_u64(static_cast<uint64_t>(d.disp));
    } else if (d.disp > 0) {
      tb.put_str(" + ");
      tb.put_imm_u64(static_cast<uint64_t>(d.disp));
    } else {
      const uint64_t mag = static_cast<uint64_t>(-(d.disp + 1)) + 1ULL;
      tb.put_str(" - ");
      tb.put_imm_u64(mag);
    }
    has_term = true;
  }
  if (!has_term) {
    tb.put_str("0ULL");
  }
}

static void emit_mem_deref(GenTextBuf& tb, const HexX86Decoded& d, uint8_t op_size,
                           const uint64_t* globals, uint32_t global_count) {
  tb.put_str("*(");
  tb.put_str(width_to_uint_type(op_size));
  tb.put_str("*)(uintptr_t)(");
  emit_mem_addr_expr(tb, d, globals, global_count);
  tb.put_char(')');
}

static void emit_gpr_read(GenTextBuf& tb, uint8_t reg, uint8_t op_size, bool high8 = false) {
  if (op_size == 8u) {
    if (high8 && reg >= 4u && reg <= 7u) {
      tb.put_str("(uint8)(");
      tb.put_gpr(static_cast<uint8_t>(reg - 4u));
      tb.put_str(" >> 8)");
    } else {
      tb.put_str("(uint8)");
      tb.put_gpr(reg);
    }
  } else if (op_size == 16u) {
    tb.put_str("(uint16)");
    tb.put_gpr(reg);
  } else if (op_size == 32u) {
    tb.put_str("(uint32)");
    tb.put_gpr(reg);
  } else {
    tb.put_gpr(reg);
  }
}

static void emit_rm_read(GenTextBuf& tb, const HexX86Decoded& d, uint8_t op_size,
                         const uint64_t* globals, uint32_t global_count) {
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
  if (mod == 3u) {
    emit_gpr_read(tb, d.rm, op_size, is_high8_reg(d, d.rm, op_size));
  } else {
    emit_mem_deref(tb, d, op_size, globals, global_count);
  }
}

static void emit_gpr_write_prefix(GenTextBuf& tb, uint8_t reg, uint8_t op_size,
                                  bool rhs_is_u32 = false, bool high8 = false) {
  if (op_size == 8u && high8 && reg >= 4u && reg <= 7u) {
    const uint8_t phys = static_cast<uint8_t>(reg - 4u);
    tb.put_gpr(phys);
    tb.put_str(" = (");
    tb.put_gpr(phys);
    tb.put_str(" & ~0xFF00ULL) | ((uint64)(uint8)(");
    return;
  }
  tb.put_gpr(reg);
  if (op_size == 8u) {
    tb.put_str(" = (");
    tb.put_gpr(reg);
    tb.put_str(" & ~0xFFULL) | (uint64)(uint8)(");
  } else if (op_size == 16u) {
    tb.put_str(" = (");
    tb.put_gpr(reg);
    tb.put_str(" & ~0xFFFFULL) | (uint64)(uint16)(");
  } else if (op_size == 32u && !rhs_is_u32) {
    tb.put_str(" = (uint32)(");
  } else {
    tb.put_str(" = ");
  }
}

static void emit_gpr_write_suffix(GenTextBuf& tb, uint8_t op_size,
                                  bool rhs_is_u32 = false, bool high8 = false) {
  if (op_size == 8u && high8) {
    tb.put_str(") << 8);\n");
  } else if (op_size == 8u || op_size == 16u || (op_size == 32u && !rhs_is_u32)) {
    tb.put_str(");\n");
  } else {
    tb.put_str(";\n");
  }
}

static void emit_abi_call_args(GenTextBuf& tb, uint32_t abi_id, bool use_six_if_sysv, uint32_t gpr_used_mask) {
  if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
    tb.put_str("rcx, rdx, r8, r9");
  } else {
    if (use_six_if_sysv && ((gpr_used_mask & (1u << 9u)) != 0u)) {
      tb.put_str("rdi, rsi, rdx, rcx, r8, r9");
    } else if (use_six_if_sysv && ((gpr_used_mask & (1u << 8u)) != 0u)) {
      tb.put_str("rdi, rsi, rdx, rcx, r8");
    } else {
      tb.put_str("rdi, rsi, rdx, rcx");
    }
  }
}

static void emit_abi_exact_args(GenTextBuf& tb, uint32_t abi_id, uint32_t n_params) {
  static const char* const kSysV[6] = {"rdi", "rsi", "rdx", "rcx", "r8", "r9"};
  static const char* const kWin64[4] = {"rcx", "rdx", "r8", "r9"};
  const uint32_t max_p = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;
  const uint32_t cnt = (n_params < max_p) ? n_params : max_p;
  for (uint32_t i = 0u; i < cnt; ++i) {
    if (i > 0u) tb.put_str(", ");
    tb.put_str((abi_id == HEX_X86_ABI_MICROSOFT_X64) ? kWin64[i] : kSysV[i]);
  }
}

static bool is_flag_reading_insn(const GeneralInsn& gi) {
  if (gi.is_raw || gi.is_xchg || gi.is_leave) return false;
  const HexX86Decoded& d = gi.d;
  return d.kind == HEX_X86_KIND_JCC || is_cmovcc_insn(d) || is_setcc_insn(d);
}

static bool is_test_opcode(uint8_t opcode) {
  return opcode == 0x84u || opcode == 0x85u || opcode == 0xa8u || opcode == 0xa9u ||
         opcode == 0xf6u || opcode == 0xf7u;
}

static bool is_adc_sbb_rcl_rcr(const GeneralInsn& gi) {
  if (gi.is_raw || gi.is_xchg || gi.is_leave) return false;
  const HexX86Decoded& d = gi.d;
  if (d.kind != HEX_X86_KIND_ALU) return false;
  if (d.opcode < 0x40u) {
    const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
    return grp == 2u || grp == 3u;  // adc / sbb
  }
  if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
    return grp == 2u || grp == 3u;  // adc / sbb
  }
  if (d.opcode == 0xc0u || d.opcode == 0xc1u || (d.opcode >= 0xd0u && d.opcode <= 0xd3u)) {
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
    return grp == 2u || grp == 3u;  // rcl / rcr
  }
  return false;
}

static bool reads_flags_conservatively(const GeneralInsn& gi) {
  if (gi.is_popcnt || gi.is_strop) return false;
  if (gi.is_flagop) return true;  // treat CF-only writers as observers (never fuse across them)
  return is_flag_reading_insn(gi) || is_adc_sbb_rcl_rcr(gi);
}

static bool kills_all_flags(const GeneralInsn& gi) {
  if (gi.is_popcnt) return true;  // POPCNT writes ZF and clears CF/OF/SF/PF (AF too)
  if (gi.is_raw || gi.is_xchg || gi.is_leave || gi.is_strop) return false;
  const HexX86Decoded& d = gi.d;
  if (is_sse2_insn(d)) return false;
  if (d.kind == HEX_X86_KIND_CMP) return true;
  if (d.kind == HEX_X86_KIND_ALU) {
    if (d.opcode < 0x40u) {
      const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
      return grp != 2u && grp != 3u;  // add, or, and, sub, xor
    }
    if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
      return grp != 2u && grp != 3u;
    }
    if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
      return grp == 3u;  // neg
    }
  }
  return false;
}

static bool can_fuse_cc_for_cmp(uint8_t cmp_opcode, uint8_t cc) {
  const uint8_t c = static_cast<uint8_t>(cc & 0x0fu);
  if (is_test_opcode(cmp_opcode)) {
    // TEST sets OF=0, CF=0: je(4), jne(5), js(8), jns(9), jl(c), jge(d), jle(e), jg(f)
    return c == 0x4u || c == 0x5u || c == 0x8u || c == 0x9u || (c >= 0xcu && c <= 0xfu);
  }
  // CMP: jb(2), jae(3), je(4), jne(5), jbe(6), ja(7), jl(c), jge(d), jle(e), jg(f)
  return (c >= 0x2u && c <= 0x7u) || (c >= 0xcu && c <= 0xfu);
}

static bool flags_possibly_read_from(const GeneralInsn* insns,
                                     const int32_t* target_idx,
                                     uint32_t insn_count,
                                     uint32_t start_idx) {
  uint32_t k = start_idx;
  for (uint32_t steps = 0u; steps < 16u; ++steps) {
    if (k >= insn_count) return false;
    const GeneralInsn& gi = insns[k];
    if (gi.is_raw) return true;
    if (gi.is_leave || gi.is_xchg) {
      ++k;
      continue;
    }
    const HexX86Decoded& d = gi.d;
    if (reads_flags_conservatively(gi)) return true;
    if (kills_all_flags(gi)) return false;
    if (d.kind == HEX_X86_KIND_RET || d.kind == HEX_X86_KIND_CALL) return false;
    if (d.kind == HEX_X86_KIND_JMP) {
      if (target_idx[k] < 0) return false;
      k = static_cast<uint32_t>(target_idx[k]);
      continue;
    }
    ++k;
  }
  return true;
}

static void emit_gpr_read_typed(GenTextBuf& tb, uint8_t reg, uint8_t op_size, bool is_signed,
                                bool high8 = false) {
  if (!is_signed) {
    emit_gpr_read(tb, reg, op_size, high8);
    return;
  }
  if (op_size == 8u && high8 && reg >= 4u && reg <= 7u) {
    tb.put_str("(int8)(");
    tb.put_gpr(static_cast<uint8_t>(reg - 4u));
    tb.put_str(" >> 8)");
    return;
  }
  tb.put_char('(');
  tb.put_str(width_to_int_type(op_size));
  tb.put_char(')');
  tb.put_gpr(reg);
}

static void emit_rm_read_typed(GenTextBuf& tb, const HexX86Decoded& d, uint8_t op_size,
                               bool is_signed, const uint64_t* globals, uint32_t global_count) {
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
  if (mod == 3u) {
    emit_gpr_read_typed(tb, d.rm, op_size, is_signed, is_high8_reg(d, d.rm, op_size));
  } else {
    if (is_signed) {
      tb.put_char('(');
      tb.put_str(width_to_int_type(op_size));
      tb.put_char(')');
    }
    emit_mem_deref(tb, d, op_size, globals, global_count);
  }
}

static void emit_imm_typed(GenTextBuf& tb, int64_t imm, uint8_t op_size, bool is_signed) {
  const uint64_t iv = mask_imm_by_size(imm, op_size);
  if (is_signed) {
    const bool need_cast = (op_size == 8u && iv >= 0x80ULL) ||
                           (op_size == 16u && iv >= 0x8000ULL) ||
                           (op_size == 32u && iv >= 0x80000000ULL) ||
                           (op_size == 64u && iv > 0x7FFFFFFFULL);
    if (need_cast) {
      tb.put_char('(');
      tb.put_str(width_to_int_type(op_size));
      tb.put_char(')');
    }
  }
  tb.put_imm_u64(iv);
}

static void cmp_read_info(const HexX86Decoded& d, uint32_t& read_gpr_mask, bool& reads_mem) {
  read_gpr_mask = 0u;
  reads_mem = false;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
  if (d.opcode == 0x3cu || d.opcode == 0x3du || d.opcode == 0xa8u || d.opcode == 0xa9u) {
    read_gpr_mask |= (1u << 0u);
    return;
  }
  if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
    if ((d.opcode >= 0x38u && d.opcode <= 0x3bu) || d.opcode == 0x84u || d.opcode == 0x85u) {
      const uint8_t pr = phys_gpr_index(d, d.reg, d.op_size);
      if (pr < 16u) read_gpr_mask |= (1u << pr);
    }
    if (mod == 3u) {
      const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
      if (pm < 16u) read_gpr_mask |= (1u << pm);
    } else {
      reads_mem = true;
      if ((d.flags & HEX_X86_FLAG_RIP_REL) == 0u) {
        if (d.rm != kRegNone && d.rm < 16u) read_gpr_mask |= (1u << d.rm);
        if (d.index_reg != kRegNone && d.index_reg < 16u) read_gpr_mask |= (1u << d.index_reg);
      }
    }
  }
}

static bool is_safe_cmp_gap_insn(const GeneralInsn& gi, uint32_t cmp_read_gprs, bool cmp_reads_mem) {
  if (gi.is_raw || gi.is_leave || gi.is_xchg) return false;
  const HexX86Decoded& d = gi.d;
  if (d.kind == HEX_X86_KIND_NOP) return true;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);

  if (is_sse2_insn(d)) {
    // Allow SSE moves only (never clobbers flags; check GPR/mem writes).
    if (d.opcode2 == 0x10u || d.opcode2 == 0x28u || d.opcode2 == 0x6fu || d.opcode2 == 0x6eu) {
      return true;
    }
    if (d.opcode2 == 0x11u || d.opcode2 == 0x29u || d.opcode2 == 0x7fu) {
      return (mod == 3u) || !cmp_reads_mem;
    }
    if (d.opcode2 == 0x7eu) {
      if (gi.is_f3_movq != 0u) return true;
      if (mod == 3u) return d.rm < 16u && (cmp_read_gprs & (1u << d.rm)) == 0u;
      return !cmp_reads_mem;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_MOV) {
    if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
      const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
      return pm < 16u && (cmp_read_gprs & (1u << pm)) == 0u;
    }
    if (d.opcode == 0xc6u || d.opcode == 0xc7u || d.opcode == 0x88u || d.opcode == 0x89u) {
      if (mod == 3u) {
        const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
        return pm < 16u && (cmp_read_gprs & (1u << pm)) == 0u;
      }
      return !cmp_reads_mem;
    }
    if (d.opcode == 0x8au || d.opcode == 0x8bu) {
      const uint8_t pr = phys_gpr_index(d, d.reg, d.op_size);
      return pr < 16u && (cmp_read_gprs & (1u << pr)) == 0u;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_LEA) {
    return d.reg < 16u && (cmp_read_gprs & (1u << d.reg)) == 0u;
  }

  if (d.kind == HEX_X86_KIND_PUSH) {
    return (cmp_read_gprs & (1u << 4u)) == 0u && !cmp_reads_mem;
  }

  if (d.kind == HEX_X86_KIND_POP) {
    if ((cmp_read_gprs & (1u << 4u)) != 0u) return false;
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod != 3u) {
      return !cmp_reads_mem;
    }
    return d.rm < 16u && (cmp_read_gprs & (1u << d.rm)) == 0u;
  }

  return false;
}

static bool is_ident_start_ch(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
}

static bool is_ident_cont_ch(char c) {
  return is_ident_start_ch(c) || (c >= '0' && c <= '9');
}

static bool tok_eq(const char* s, uint32_t len, const char* lit) {
  uint32_t i = 0u;
  while (i < len && lit[i] != '\0') {
    if (s[i] != lit[i]) return false;
    ++i;
  }
  return i == len && lit[i] == '\0';
}

// Locals of the explicit flag model; the first three are uint64 operands/result.
constexpr uint32_t kNumFlagVars = 9u;
static const char* const kFlagVarNames[kNumFlagVars] = {
    "__hex_fa", "__hex_fb", "__hex_fr", "__hex_fc", "__hex_cf",
    "__hex_zf", "__hex_sf", "__hex_of", "__hex_pf",
};

static void scan_body_used_locals(const char* data, uint32_t start, uint32_t end,
                                  uint32_t& used_hex_cmp, bool& used_hex_stack,
                                  uint32_t& used_gpr_mask, uint32_t& used_xmm_mask) {
  used_hex_cmp = 0u;
  used_hex_stack = false;
  used_gpr_mask = 0u;
  used_xmm_mask = 0u;
  uint32_t i = start;
  while (i < end) {
    const char c = data[i];
    if (c == '/' && i + 1u < end && data[i + 1u] == '*') {
      i += 2u;
      while (i + 1u < end && !(data[i] == '*' && data[i + 1u] == '/')) ++i;
      if (i + 1u < end) i += 2u;
      continue;
    }
    if (!is_ident_start_ch(c)) {
      ++i;
      continue;
    }
    const uint32_t t0 = i;
    ++i;
    while (i < end && is_ident_cont_ch(data[i])) ++i;
    const uint32_t tlen = i - t0;
    const char* tok = data + t0;
    if (tok[0] == '_') {
      bool is_flag_tok = false;
      for (uint32_t fv = 0u; fv < kNumFlagVars; ++fv) {
        if (tok_eq(tok, tlen, kFlagVarNames[fv])) {
          used_hex_cmp |= (1u << fv);
          is_flag_tok = true;
          break;
        }
      }
      if (is_flag_tok) {
      } else if (tok_eq(tok, tlen, "__hex_stack")) {
        used_hex_stack = true;
      }
    } else if (tok[0] == 'r' && tlen >= 2u && tlen <= 3u) {
      for (uint32_t r = 0u; r < 16u; ++r) {
        if (tok_eq(tok, tlen, kGpr64Names[r])) {
          used_gpr_mask |= (1u << r);
          break;
        }
      }
    } else if (tok[0] == 'x' && tlen >= 4u && tlen <= 5u &&
               tok[1] == 'm' && tok[2] == 'm') {
      uint32_t idx = 0u;
      bool ok = true;
      if (tlen == 5u && tok[3] == '0') ok = false;
      for (uint32_t k = 3u; k < tlen && ok; ++k) {
        if (tok[k] < '0' || tok[k] > '9') {
          ok = false;
          break;
        }
        idx = idx * 10u + static_cast<uint32_t>(tok[k] - '0');
      }
      if (ok && idx < 16u) {
        used_xmm_mask |= (1u << idx);
      }
    }
  }
}

static void emit_fused_cmp_expr(GenTextBuf& tb, const HexX86Decoded& cmp_d, uint8_t cc,
                                const uint64_t* globals, uint32_t global_count) {
  const uint8_t c = static_cast<uint8_t>(cc & 0x0fu);
  const uint8_t w = (cmp_d.op_size == 8u || cmp_d.op_size == 16u ||
                     cmp_d.op_size == 32u || cmp_d.op_size == 64u)
                        ? cmp_d.op_size
                        : 64u;
  if (is_test_opcode(cmp_d.opcode)) {
    const bool is_self_test =
        (cmp_d.opcode == 0x84u || cmp_d.opcode == 0x85u) &&
        (((cmp_d.modrm >> 6u) & 3u) == 3u) &&
        (cmp_d.rm == cmp_d.reg);
    auto emit_and = [&]() {
      tb.put_char('(');
      if (cmp_d.opcode == 0x84u || cmp_d.opcode == 0x85u) {
        emit_rm_read(tb, cmp_d, w, globals, global_count);
        tb.put_str(" & ");
        emit_gpr_read(tb, cmp_d.reg, w, is_high8_reg(cmp_d, cmp_d.reg, w));
      } else if (cmp_d.opcode == 0xa8u || cmp_d.opcode == 0xa9u) {
        emit_gpr_read(tb, 0u, w);
        tb.put_str(" & ");
        tb.put_imm_u64(mask_imm_by_size(cmp_d.imm, w));
      } else {
        emit_rm_read(tb, cmp_d, w, globals, global_count);
        tb.put_str(" & ");
        tb.put_imm_u64(mask_imm_by_size(cmp_d.imm, w));
      }
      tb.put_char(')');
    };
    const bool rm_h8 = is_high8_reg(cmp_d, cmp_d.rm, w);
    auto emit_signed_val = [&]() {
      if (is_self_test) {
        emit_gpr_read_typed(tb, cmp_d.rm, w, true, rm_h8);
      } else {
        tb.put_char('(');
        tb.put_str(width_to_int_type(w));
        tb.put_char(')');
        emit_and();
      }
    };
    if (c == 0x4u) {
      if (is_self_test) emit_gpr_read(tb, cmp_d.rm, w, rm_h8);
      else emit_and();
      tb.put_str(" == 0");
    } else if (c == 0x5u) {
      if (is_self_test) emit_gpr_read(tb, cmp_d.rm, w, rm_h8);
      else emit_and();
      tb.put_str(" != 0");
    } else if (c == 0x8u || c == 0xcu) {
      emit_signed_val();
      tb.put_str(" < 0");
    } else if (c == 0x9u || c == 0xdu) {
      emit_signed_val();
      tb.put_str(" >= 0");
    } else if (c == 0xeu) {
      emit_signed_val();
      tb.put_str(" <= 0");
    } else {
      emit_signed_val();
      tb.put_str(" > 0");
    }
    return;
  }

  const bool is_signed = (c >= 0xcu && c <= 0xfu);
  const char* op = " == ";
  switch (c) {
    case 0x2u:
    case 0xcu: op = " < "; break;
    case 0x3u:
    case 0xdu: op = " >= "; break;
    case 0x4u: op = " == "; break;
    case 0x5u: op = " != "; break;
    case 0x6u:
    case 0xeu: op = " <= "; break;
    case 0x7u:
    case 0xfu: op = " > "; break;
    default: op = " == "; break;
  }

  if (cmp_d.opcode == 0x3cu || cmp_d.opcode == 0x3du) {
    emit_gpr_read_typed(tb, 0u, w, is_signed);
    tb.put_str(op);
    emit_imm_typed(tb, cmp_d.imm, w, is_signed);
  } else if (cmp_d.opcode == 0x80u || cmp_d.opcode == 0x81u || cmp_d.opcode == 0x83u) {
    emit_rm_read_typed(tb, cmp_d, w, is_signed, globals, global_count);
    tb.put_str(op);
    emit_imm_typed(tb, cmp_d.imm, w, is_signed);
  } else if (cmp_d.opcode == 0x38u || cmp_d.opcode == 0x39u) {
    emit_rm_read_typed(tb, cmp_d, w, is_signed, globals, global_count);
    tb.put_str(op);
    emit_gpr_read_typed(tb, cmp_d.reg, w, is_signed, is_high8_reg(cmp_d, cmp_d.reg, w));
  } else {
    emit_gpr_read_typed(tb, cmp_d.reg, w, is_signed, is_high8_reg(cmp_d, cmp_d.reg, w));
    tb.put_str(op);
    emit_rm_read_typed(tb, cmp_d, w, is_signed, globals, global_count);
  }
}

// ---------------------------------------------------------------------------
// Flag effects (per instruction) used by the general emitter's flag dataflow.
// use:   flags read before the instruction executes.
// def:   flags written with a defined value.
// undef: flags left architecturally undefined.
// cond:  the writes happen only when a run-time shift/rotate count is non-zero, so the
//        instruction does not kill earlier definitions.
// ---------------------------------------------------------------------------
struct FlagFx {
  uint8_t use;
  uint8_t def;
  uint8_t undef;
  bool cond;
};

static bool is_shift_group2(const HexX86Decoded& d) {
  return d.kind == HEX_X86_KIND_ALU &&
         (d.opcode == 0xc0u || d.opcode == 0xc1u || (d.opcode >= 0xd0u && d.opcode <= 0xd3u));
}

static uint8_t shift_count_mask(uint8_t w) {
  return (w == 64u) ? 63u : 31u;
}

// Binary ALU group (add/or/adc/sbb/and/sub/xor/cmp) for 00..3D and 80/81/83, else 0xff.
static uint8_t alu_binary_group(const HexX86Decoded& d) {
  if (d.opcode < 0x40u && (d.opcode & 7u) <= 5u) return static_cast<uint8_t>((d.opcode >> 3u) & 7u);
  if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
    return static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  }
  return 0xffu;
}

static FlagFx flag_effects(const GeneralInsn& gi, bool fused_reader) {
  FlagFx fx{0u, 0u, 0u, false};
  if (gi.is_flagop) {
    fx.def = kFlCF;
    if (gi.d.opcode == 0xf5u) fx.use = kFlCF;  // cmc
    return fx;
  }
  if (gi.is_popcnt) {
    fx.def = kFlAll;  // ZF = (src == 0); CF = OF = SF = PF = 0 (SDM: POPCNT)
    return fx;
  }
  if (gi.is_strop) return fx;  // MOVS / STOS leave EFLAGS unchanged
  if (gi.is_raw || gi.is_xchg || gi.is_leave) return fx;
  const HexX86Decoded& d = gi.d;
  if (is_sse2_insn(d)) return fx;
  if (d.kind == HEX_X86_KIND_JCC) {
    const uint8_t cc = (d.opcode == 0x0fu) ? static_cast<uint8_t>(d.opcode2 & 0x0fu)
                                           : static_cast<uint8_t>(d.opcode & 0x0fu);
    if (!fused_reader) fx.use = cc_flag_use(cc);
    return fx;
  }
  if (is_cmovcc_insn(d) || is_setcc_insn(d)) {
    if (!fused_reader) fx.use = cc_flag_use(static_cast<uint8_t>(d.opcode2 & 0x0fu));
    return fx;
  }
  if (d.kind == HEX_X86_KIND_CALL) {
    fx.undef = kFlAll;  // the callee does not preserve EFLAGS
    return fx;
  }
  if (d.kind == HEX_X86_KIND_CMP) {
    fx.def = kFlAll;
    return fx;
  }
  if (d.kind == HEX_X86_KIND_MUL) {
    fx.def = kFlCF | kFlOF;
    fx.undef = kFlZF | kFlSF | kFlPF;
    return fx;
  }
  if (d.kind != HEX_X86_KIND_ALU) return fx;
  const uint8_t grp_bin = alu_binary_group(d);
  if (grp_bin != 0xffu) {
    fx.def = kFlAll;
    if (grp_bin == 2u || grp_bin == 3u) fx.use = kFlCF;  // adc / sbb
    return fx;
  }
  const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  if (d.opcode == 0xffu || d.opcode == 0xfeu) {
    if (grp == 0u || grp == 1u) fx.def = kFlZF | kFlSF | kFlOF | kFlPF;  // inc/dec keep CF
    return fx;
  }
  if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
    if (grp == 3u) fx.def = kFlAll;                 // neg
    else if (grp == 6u || grp == 7u) fx.undef = kFlAll;  // div / idiv
    return fx;                                       // not: none
  }
  if (is_shift_group2(d)) {
    const uint8_t w = d.op_size;
    const bool by_cl = (d.opcode == 0xd2u || d.opcode == 0xd3u);
    const bool is_rot = (grp <= 3u);
    const bool is_rc = (grp == 2u || grp == 3u);
    const uint8_t defs = is_rot ? kFlCF : static_cast<uint8_t>(kFlCF | kFlZF | kFlSF | kFlPF);
    if (by_cl) {
      fx.cond = true;
      fx.def = defs;
      fx.undef = kFlOF;  // OF is defined only for a count of 1
      if (is_rc) fx.use = kFlCF;
      return fx;
    }
    const uint32_t c = static_cast<uint32_t>(d.imm) & shift_count_mask(w);
    if (c == 0u) return fx;  // count 0: flags unchanged
    if (is_rc) fx.use = kFlCF;
    fx.def = defs;
    if (c == 1u) {
      fx.def |= kFlOF;
    } else {
      fx.undef |= kFlOF;
    }
    if (!is_rot && (grp == 4u || grp == 5u) && c >= w) {
      // SHL/SHR: CF is undefined when the count is >= the operand size (8/16-bit forms).
      fx.def = static_cast<uint8_t>(fx.def & ~kFlCF);
      fx.undef |= kFlCF;
    }
    return fx;
  }
  return fx;
}

static const char* width_mask_cast(uint8_t w) {
  switch (w) {
    case 8u: return "(uint8)";
    case 16u: return "(uint16)";
    case 32u: return "(uint32)";
    default: return "";
  }
}

// ZF/SF/PF from __hex_fr (already reduced to the operand width).
static void emit_flags_zsp(GenTextBuf& tb, uint8_t mask, uint8_t w) {
  if ((mask & kFlZF) != 0u) tb.put_str(" __hex_zf = (uint8)(__hex_fr == 0);");
  if ((mask & kFlSF) != 0u) {
    tb.put_str(" __hex_sf = (uint8)((__hex_fr >> ");
    tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
    tb.put_str(") & 1U);");
  }
  if ((mask & kFlPF) != 0u) {
    // PF = 1 when the low byte has an even number of set bits.
    tb.put_str(" __hex_pf = (uint8)((0x9669U >> ((__hex_fr ^ (__hex_fr >> 4)) & 0xFU)) & 1U);");
  }
}

static void emit_msb(GenTextBuf& tb, const char* var, uint8_t w) {
  tb.put_str("((");
  tb.put_str(var);
  tb.put_str(" >> ");
  tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
  tb.put_str(") & 1U)");
}

enum GenOpndKind : uint8_t { kOpndReg = 0u, kOpndMem = 1u, kOpndImm = 2u, kOpndZero = 3u };

struct GenOpnd {
  uint8_t kind;
  uint8_t reg;
  bool h8;
  uint64_t imm;
};

static GenOpnd opnd_rm(const HexX86Decoded& d, uint8_t w) {
  if (((d.modrm >> 6u) & 3u) == 3u) return GenOpnd{kOpndReg, d.rm, is_high8_reg(d, d.rm, w), 0u};
  return GenOpnd{kOpndMem, kRegNone, false, 0u};
}

static GenOpnd opnd_reg(const HexX86Decoded& d, uint8_t reg, uint8_t w) {
  return GenOpnd{kOpndReg, reg, is_high8_reg(d, reg, w), 0u};
}

static GenOpnd opnd_imm(uint64_t v) {
  return GenOpnd{kOpndImm, kRegNone, false, v};
}

static void emit_opnd_read(GenTextBuf& tb, const HexX86Decoded& d, const GenOpnd& o, uint8_t w,
                           const uint64_t* globals, uint32_t global_count) {
  if (o.kind == kOpndReg) {
    emit_gpr_read(tb, o.reg, w, o.h8);
  } else if (o.kind == kOpndMem) {
    emit_mem_deref(tb, d, w, globals, global_count);
  } else if (o.kind == kOpndImm) {
    tb.put_imm_u64(o.imm);
  } else {
    tb.put_char('0');
  }
}

static void emit_opnd_write(GenTextBuf& tb, uint32_t indent, const HexX86Decoded& d,
                            const GenOpnd& o, uint8_t w, const char* value,
                            const uint64_t* globals, uint32_t global_count) {
  tb.put_indent(indent);
  if (o.kind == kOpndReg) {
    emit_gpr_write_prefix(tb, o.reg, w, false, o.h8);
    tb.put_str(value);
    emit_gpr_write_suffix(tb, w, false, o.h8);
  } else {
    emit_mem_deref(tb, d, w, globals, global_count);
    tb.put_str(" = (");
    tb.put_str(width_to_uint_type(w));
    tb.put_str(")(");
    tb.put_str(value);
    tb.put_str(");\n");
  }
}

static bool alu_needs_carry_in(const HexX86Decoded& d) {
  const uint8_t g = alu_binary_group(d);
  if (g == 2u || g == 3u) return true;
  if (is_shift_group2(d)) {
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
    return grp == 2u || grp == 3u;
  }
  return false;
}

// add/or/adc/sbb/and/sub/xor/cmp/test/inc/dec/neg with explicit result and flags.
// Returns false when the form is not one of those.
static bool emit_alu_flagged(GenTextBuf& tb, uint32_t indent, const HexX86Decoded& d, uint8_t w,
                             uint8_t emit_mask, const uint64_t* globals, uint32_t global_count) {
  enum { kAdd, kSub, kAnd, kOr, kXor } op = kAdd;
  bool carry = false;
  bool writes = true;
  bool keep_cf = false;
  GenOpnd a{kOpndZero, kRegNone, false, 0u};
  GenOpnd b{kOpndZero, kRegNone, false, 0u};
  GenOpnd dst{kOpndZero, kRegNone, false, 0u};
  const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  const uint8_t gb = alu_binary_group(d);
  if (gb != 0xffu) {
    if (d.opcode < 0x40u) {
      const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
      if (sub == 0u || sub == 1u) {
        dst = opnd_rm(d, w);
        b = opnd_reg(d, d.reg, w);
      } else if (sub == 2u || sub == 3u) {
        dst = opnd_reg(d, d.reg, w);
        b = opnd_rm(d, w);
      } else {
        dst = GenOpnd{kOpndReg, 0u, false, 0u};
        b = opnd_imm(mask_imm_by_size(d.imm, w));
      }
    } else {
      dst = opnd_rm(d, w);
      b = opnd_imm(mask_imm_by_size(d.imm, w));
    }
    a = dst;
    switch (gb) {
      case 0u: op = kAdd; break;
      case 1u: op = kOr; break;
      case 2u: op = kAdd; carry = true; break;
      case 3u: op = kSub; carry = true; break;
      case 4u: op = kAnd; break;
      case 5u: op = kSub; break;
      case 6u: op = kXor; break;
      default: op = kSub; writes = false; break;  // cmp
    }
  } else if (d.kind == HEX_X86_KIND_CMP &&
             (d.opcode == 0x84u || d.opcode == 0x85u || d.opcode == 0xa8u || d.opcode == 0xa9u ||
              d.opcode == 0xf6u || d.opcode == 0xf7u)) {
    op = kAnd;
    writes = false;
    if (d.opcode == 0x84u || d.opcode == 0x85u) {
      a = opnd_rm(d, w);
      b = opnd_reg(d, d.reg, w);
    } else if (d.opcode == 0xa8u || d.opcode == 0xa9u) {
      a = GenOpnd{kOpndReg, 0u, false, 0u};
      b = opnd_imm(mask_imm_by_size(d.imm, w));
    } else {
      a = opnd_rm(d, w);
      b = opnd_imm(mask_imm_by_size(d.imm, w));
    }
  } else if ((d.opcode == 0xffu || d.opcode == 0xfeu) && (grp == 0u || grp == 1u)) {
    op = (grp == 0u) ? kAdd : kSub;
    keep_cf = true;
    dst = opnd_rm(d, w);
    a = dst;
    b = opnd_imm(1u);
  } else if ((d.opcode == 0xf6u || d.opcode == 0xf7u) && grp == 3u) {
    op = kSub;  // neg: 0 - x
    dst = opnd_rm(d, w);
    a = GenOpnd{kOpndZero, kRegNone, false, 0u};
    b = dst;
  } else {
    return false;
  }

  tb.put_indent(indent);
  tb.put_str("__hex_fa = (uint64)(");
  emit_opnd_read(tb, d, a, w, globals, global_count);
  tb.put_str("); __hex_fb = (uint64)(");
  emit_opnd_read(tb, d, b, w, globals, global_count);
  tb.put_str(");");
  if (carry) tb.put_str(" __hex_fc = __hex_cf;");
  tb.put_char('\n');

  tb.put_indent(indent);
  tb.put_str("__hex_fr = (uint64)");
  tb.put_str(width_mask_cast(w));
  tb.put_str("(__hex_fa ");
  switch (op) {
    case kAdd: tb.put_char('+'); break;
    case kSub: tb.put_char('-'); break;
    case kAnd: tb.put_char('&'); break;
    case kOr: tb.put_char('|'); break;
    default: tb.put_char('^'); break;
  }
  tb.put_str(" __hex_fb");
  if (carry) tb.put_str((op == kAdd) ? " + (uint64)__hex_fc" : " - (uint64)__hex_fc");
  tb.put_str(");\n");

  if (writes) emit_opnd_write(tb, indent, d, dst, w, "__hex_fr", globals, global_count);

  uint8_t m = emit_mask;
  if (keep_cf) m = static_cast<uint8_t>(m & ~kFlCF);
  if (m != 0u) {
    tb.put_indent(indent);
    if ((m & kFlCF) != 0u) {
      if (op == kAdd) {
        tb.put_str(carry ? "__hex_cf = (uint8)(__hex_fr < __hex_fa || (__hex_fc != 0 && __hex_fr == __hex_fa));"
                         : "__hex_cf = (uint8)(__hex_fr < __hex_fa);");
      } else if (op == kSub) {
        tb.put_str(carry ? "__hex_cf = (uint8)(__hex_fa < __hex_fb || (__hex_fc != 0 && __hex_fa == __hex_fb));"
                         : "__hex_cf = (uint8)(__hex_fa < __hex_fb);");
      } else {
        tb.put_str("__hex_cf = 0;");
      }
    }
    if ((m & kFlOF) != 0u) {
      if (op == kAdd) {
        tb.put_str(" __hex_of = (uint8)((((__hex_fa ^ __hex_fr) & (__hex_fb ^ __hex_fr)) >> ");
        tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
        tb.put_str(") & 1U);");
      } else if (op == kSub) {
        tb.put_str(" __hex_of = (uint8)((((__hex_fa ^ __hex_fb) & (__hex_fa ^ __hex_fr)) >> ");
        tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
        tb.put_str(") & 1U);");
      } else {
        tb.put_str(" __hex_of = 0;");
      }
    }
    emit_flags_zsp(tb, m, w);
    tb.put_char('\n');
  }
  return true;
}

// Group-2 shifts/rotates with explicit result and flags (also used for RCL/RCR, which
// always read CF). Count 0 leaves the flags unchanged; the destination is still written
// (a 32-bit destination is zero-extended even for a count of 0).
static void emit_shift_flagged(GenTextBuf& tb, uint32_t indent, const HexX86Decoded& d, uint8_t w,
                               uint8_t emit_mask, const uint64_t* globals, uint32_t global_count) {
  const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  const bool by_cl = (d.opcode == 0xd2u || d.opcode == 0xd3u);
  const uint8_t cmask = shift_count_mask(w);
  const GenOpnd dst = opnd_rm(d, w);
  const uint32_t imm_cnt = static_cast<uint32_t>(d.imm) & cmask;
  const bool is_rc = (grp == 2u || grp == 3u);

  tb.put_indent(indent);
  tb.put_str("__hex_fa = (uint64)(");
  emit_opnd_read(tb, d, dst, w, globals, global_count);
  tb.put_str("); __hex_fb = ");
  if (by_cl) {
    tb.put_str("(uint64)(rcx & ");
    tb.put_u64_dec(cmask);
    tb.put_str(");");
  } else {
    tb.put_u64_dec(imm_cnt);
    tb.put_str(";");
  }
  if (is_rc) tb.put_str(" __hex_fc = __hex_cf;");
  tb.put_char('\n');

  const char* wc = width_mask_cast(w);
  tb.put_indent(indent);
  if (grp == 4u) {
    tb.put_str("__hex_fr = (uint64)");
    tb.put_str(wc);
    tb.put_str("(__hex_fa << __hex_fb);\n");
  } else if (grp == 5u) {
    tb.put_str("__hex_fr = __hex_fa >> __hex_fb;\n");
  } else if (grp == 7u) {
    tb.put_str("__hex_fr = (uint64)");
    tb.put_str(wc);
    tb.put_str("((int64)(");
    tb.put_str(width_to_int_type(w));
    tb.put_str(")__hex_fa >> __hex_fb);\n");
  } else if (grp == 0u || grp == 1u) {
    // rol / ror: rotate by (count mod width)
    tb.put_str("__hex_fr = (uint64)");
    tb.put_str(wc);
    tb.put_str(grp == 0u ? "((__hex_fa << (__hex_fb % " : "((__hex_fa >> (__hex_fb % ");
    tb.put_u64_dec(w);
    tb.put_str(grp == 0u ? ")) | (__hex_fa >> ((" : ")) | (__hex_fa << ((");
    tb.put_u64_dec(w);
    tb.put_str(" - __hex_fb % ");
    tb.put_u64_dec(w);
    tb.put_str(") % ");
    tb.put_u64_dec(w);
    tb.put_str(")));\n");
  } else {
    // rcl / rcr: (width + 1)-bit rotate through CF
    if (grp == 3u && (emit_mask & kFlOF) != 0u) {
      // RCR: OF = MSB(dest) XOR CF, both taken before the rotation (count == 1 only).
      tb.put_str("if (__hex_fb == 1) __hex_of = (uint8)(");
      emit_msb(tb, "__hex_fa", w);
      tb.put_str(" ^ __hex_fc);\n");
      tb.put_indent(indent);
    }
    tb.put_str("{ uint64 __n = __hex_fb % ");
    tb.put_u64_dec(static_cast<uint64_t>(w) + 1u);
    tb.put_str("; __hex_fr = __hex_fa; while (__n-- != 0) { uint8 __t = (uint8)");
    if (grp == 2u) {
      emit_msb(tb, "__hex_fr", w);
      tb.put_str("; __hex_fr = (uint64)");
      tb.put_str(wc);
      tb.put_str("((__hex_fr << 1) | (uint64)__hex_fc); __hex_fc = __t; } }\n");
    } else {
      tb.put_str("(__hex_fr & 1U); __hex_fr = (__hex_fr >> 1) | ((uint64)__hex_fc << ");
      tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
      tb.put_str("); __hex_fc = __t; } }\n");
    }
  }

  emit_opnd_write(tb, indent, d, dst, w, "__hex_fr", globals, global_count);

  uint8_t m = emit_mask;
  if (m == 0u) return;
  if (!by_cl && imm_cnt == 0u) return;  // flags unchanged
  tb.put_indent(indent);
  if (by_cl) tb.put_str("if (__hex_fb != 0) {");
  if ((m & kFlCF) != 0u) {
    if (grp == 4u) {
      tb.put_str(" __hex_cf = (uint8)(__hex_fb <= ");
      tb.put_u64_dec(w);
      tb.put_str(" ? ((__hex_fa >> (");
      tb.put_u64_dec(w);
      tb.put_str(" - __hex_fb)) & 1U) : 0U);");
    } else if (grp == 5u) {
      tb.put_str(" __hex_cf = (uint8)((__hex_fa >> (__hex_fb - 1)) & 1U);");
    } else if (grp == 7u) {
      tb.put_str(" __hex_cf = (uint8)(((int64)(");
      tb.put_str(width_to_int_type(w));
      tb.put_str(")__hex_fa >> (__hex_fb - 1)) & 1U);");
    } else if (grp == 0u) {
      tb.put_str(" __hex_cf = (uint8)(__hex_fr & 1U);");
    } else if (grp == 1u) {
      tb.put_str(" __hex_cf = (uint8)");
      emit_msb(tb, "__hex_fr", w);
      tb.put_char(';');
    } else {
      tb.put_str(" __hex_cf = __hex_fc;");
    }
  }
  if ((m & kFlOF) != 0u && grp != 3u) {
    // OF is defined only for a count of 1.
    if (by_cl) tb.put_str(" if (__hex_fb == 1)");
    if (by_cl || imm_cnt == 1u) {
      if (grp == 4u || grp == 0u || grp == 2u) {
        // shl / rol / rcl: MSB(result) XOR CF(result)
        tb.put_str(" __hex_of = (uint8)(");
        emit_msb(tb, "__hex_fr", w);
        tb.put_str(" ^ ");
        if (grp == 4u) {
          tb.put_str("(__hex_fb <= ");
          tb.put_u64_dec(w);
          tb.put_str(" ? ((__hex_fa >> (");
          tb.put_u64_dec(w);
          tb.put_str(" - __hex_fb)) & 1U) : 0U)");
        } else if (grp == 0u) {
          tb.put_str("(__hex_fr & 1U)");
        } else {
          tb.put_str("__hex_fc");
        }
        tb.put_str(");");
      } else if (grp == 5u) {
        tb.put_str(" __hex_of = (uint8)");
        emit_msb(tb, "__hex_fa", w);
        tb.put_char(';');
      } else if (grp == 7u) {
        tb.put_str(" __hex_of = 0;");
      } else {
        // ror: MSB(result) XOR next-most-significant bit
        tb.put_str(" __hex_of = (uint8)(");
        emit_msb(tb, "__hex_fr", w);
        tb.put_str(" ^ ((__hex_fr >> ");
        tb.put_u64_dec(static_cast<uint64_t>(w - 2u));
        tb.put_str(") & 1U));");
      }
    }
  }
  if (grp >= 4u) emit_flags_zsp(tb, m, w);
  if (by_cl) tb.put_str(" }");
  tb.put_char('\n');
}

static void mark_reg_read(uint8_t reg, uint32_t abi_id, uint32_t& gpr_used,
                          uint32_t gpr_written, uint32_t& param_used) {
  if (reg >= 16u) return;
  gpr_used |= (1u << reg);
  if ((gpr_written & (1u << reg)) == 0u) {
    const int32_t p = abi_param_index(abi_id, reg);
    if (p >= 0 && p < 6) {
      param_used |= (1u << static_cast<uint32_t>(p));
    }
  }
}

static void mark_reg_write(uint8_t reg, uint32_t& gpr_used, uint32_t& gpr_written) {
  if (reg >= 16u) return;
  gpr_used |= (1u << reg);
  gpr_written |= (1u << reg);
}

// 8/16-bit writes merge with the old register value, so the old value is a read (may be a param).
static void mark_reg_write_w(uint8_t reg, uint8_t width, uint32_t abi_id, uint32_t& gpr_used,
                             uint32_t& gpr_written, uint32_t& param_used) {
  if (width == 8u || width == 16u) mark_reg_read(reg, abi_id, gpr_used, gpr_written, param_used);
  mark_reg_write(reg, gpr_used, gpr_written);
}

static void mark_mem_regs_read(const HexX86Decoded& d, uint32_t abi_id,
                               uint32_t& gpr_used, uint32_t gpr_written,
                               uint32_t& param_used, bool& uses_stack) {
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return;
  if (d.rm != kRegNone && d.rm < 16u) {
    mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
    if (d.rm == 4u || d.rm == 5u) uses_stack = true;
  }
  if (d.index_reg != kRegNone && d.index_reg < 16u) {
    mark_reg_read(d.index_reg, abi_id, gpr_used, gpr_written, param_used);
  }
}

static const char* alu_binop_str(uint8_t grp) {
  switch (grp) {
    case 0u: return "+";
    case 1u: return "|";
    case 2u: return "+";  // adc (approximate without CF)
    case 3u: return "-";  // sbb (approximate without CF)
    case 4u: return "&";
    case 5u: return "-";
    case 6u: return "^";
    default: return "+";
  }
}

HexStatus try_emit_x86_64_general(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* local_name,
    uint32_t local_name_len,
    uint32_t abi_id) {
  hex::Arena& work_arena = x86_work_arena();
#if !defined(HEX_UNIFIED_WASM)
  work_arena.reset();
#endif
  hex::ArenaScope work_scope(work_arena);

  GeneralInsn* insns = hex::arena_alloc_zeroed<GeneralInsn>(work_arena, kMaxGeneralX86Insns);
  int32_t* target_idx = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  uint16_t* label_refs = hex::arena_alloc_zeroed<uint16_t>(work_arena, kMaxGeneralX86Insns);
  uint16_t* orig_label_refs = hex::arena_alloc_zeroed<uint16_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* sets_live_flags = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* fused_cmp = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  int32_t* fused_src_cmp = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  uint8_t* if_open = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* else_mid = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* if_close = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* do_open = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* do_close = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* skip_insn = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* jcc_inverted = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* loop_ctrl = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint64_t* callees = work_arena.alloc<uint64_t>(kMaxGeneralCallees);
  uint64_t* globals = work_arena.alloc<uint64_t>(kMaxGeneralGlobals);
  if (!insns || !target_idx || !label_refs || !orig_label_refs || !sets_live_flags ||
      !fused_cmp || !fused_src_cmp || !if_open || !else_mid || !if_close || !do_open || !do_close ||
      !skip_insn || !jcc_inverted || !loop_ctrl || !callees || !globals) {
    return HEX_ERR_OOM;
  }

  // Pass 0: Decode all instructions with exact boundaries. An undecodable instruction stops
  // decoding (never resynchronize by skipping single bytes); see the tail check below.
  uint32_t undecoded_tail_off = byte_len;
  uint32_t off = 0u;
  uint32_t insn_count = 0u;
  uint32_t valid_insn_count = 0u;
  bool saw_truncated = false;
  while (off < byte_len && insn_count < kMaxGeneralX86Insns) {
    GeneralInsn& gi = insns[insn_count];
    const uint64_t cur_pc = base_addr + static_cast<uint64_t>(off);
    const uint8_t b0 = bytes[off];

    // CLC / STC / CMC (F8 / F9 / F5): carry-flag only instructions.
    if (b0 == 0xf8u || b0 == 0xf9u || b0 == 0xf5u) {
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = b0;
      gi.d.kind = HEX_X86_KIND_UNKNOWN;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      gi.is_flagop = 1u;
      off += 1u;
      ++insn_count;
      ++valid_insn_count;
      continue;
    }

    // POPCNT r, r/m ([66] F3 [REX] 0F B8 /r) and MOVS / STOS ([66] [F3] [REX] A4/A5/AA/AB).
    // Only the 66 and F3 legacy prefixes are accepted here; any other prefix (segment
    // override, 67 address size, F2, LOCK) leaves the bytes to the decoder, which rejects them.
    {
      uint32_t p = off;
      uint32_t f3_pos = 0xFFFFFFFFu;
      bool p66 = false;
      while (p < byte_len && p - off < 2u) {
        if (bytes[p] == 0x66u && !p66) {
          p66 = true;
        } else if (bytes[p] == 0xf3u && f3_pos == 0xFFFFFFFFu) {
          f3_pos = p;
        } else {
          break;
        }
        ++p;
      }
      uint8_t s_rex = 0u;
      uint32_t q = p;
      if (q < byte_len && (bytes[q] & 0xf0u) == 0x40u) {
        s_rex = bytes[q];
        ++q;
      }
      if (f3_pos != 0xFFFFFFFFu && q + 1u < byte_len && bytes[q] == 0x0fu && bytes[q + 1u] == 0xb8u) {
        // Decode the modrm operands through the decoder's IMUL r, r/m (0F AF) path on a copy
        // without the F3 byte. The copy starts one byte later, so its end address (and so any
        // RIP-relative target) equals the real one.
        uint8_t tmp[16];
        uint32_t tn = 0u;
        const uint32_t avail = byte_len - off;
        const uint32_t lim = (avail < 16u) ? avail : 16u;
        for (uint32_t t = 0u; t < lim; ++t) {
          const uint32_t src = off + t;
          if (src == f3_pos) continue;
          tmp[tn++] = (src == q + 1u) ? static_cast<uint8_t>(0xafu) : bytes[src];
        }
        HexX86Decoded pd;
        hex::mem_set(&pd, 0, sizeof(HexX86Decoded));
        const HexStatus pst = hex_x86_64_decode_one(tmp, tn, cur_pc + 1u, &pd);
        if (pst != HEX_OK || pd.valid == 0u || pd.length == 0u ||
            (pd.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) != 0u ||
            (pd.flags & HEX_X86_FLAG_HAS_MODRM) == 0u || pd.opcode != 0x0fu || pd.opcode2 != 0xafu ||
            static_cast<uint32_t>(pd.length) + 1u > avail ||
            (pd.op_size != 16u && pd.op_size != 32u && pd.op_size != 64u)) {
          return HEX_ERR_UNSUPPORTED;
        }
        gi.d = pd;
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(pd.length + 1u);
        gi.d.opcode = 0x0fu;
        gi.d.opcode2 = 0xb8u;
        gi.d.kind = HEX_X86_KIND_UNKNOWN;
        gi.is_popcnt = 1u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
      if (q < byte_len &&
          (bytes[q] == 0xa4u || bytes[q] == 0xa5u || bytes[q] == 0xaau || bytes[q] == 0xabu)) {
        const uint8_t sop = bytes[q];
        hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(q + 1u - off);
        gi.d.opcode = sop;
        gi.d.op_size = (sop == 0xa4u || sop == 0xaau) ? 8u
                       : (s_rex & 0x08u) != 0u ? 64u
                       : p66 ? 16u : 32u;
        gi.d.kind = HEX_X86_KIND_UNKNOWN;
        gi.d.valid = 1u;
        gi.d.reg = kRegNone;
        gi.d.rm = kRegNone;
        gi.d.index_reg = kRegNone;
        gi.is_strop = 1u;
        gi.strop_rep = (f3_pos != 0xFFFFFFFFu) ? 1u : 0u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
    }

    // CLD (FC): DF = 0. The SysV and Win64 ABIs require DF = 0 at entry and STD is not
    // decoded, so DF is always 0 here and CLD has no observable effect.
    if (b0 == 0xfcu) {
      hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = 0xfcu;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      off += 1u;
      ++insn_count;
      ++valid_insn_count;
      continue;
    }

    // BSWAP r32/r64 ([REX] 0F C8+r). The 16-bit form (66) is undefined and stays unsupported.
    {
      const bool bs_rex = ((b0 & 0xf0u) == 0x40u);
      const uint32_t bs_op = bs_rex ? off + 1u : off;
      if (bs_op + 1u < byte_len && bytes[bs_op] == 0x0fu && (bytes[bs_op + 1u] & 0xf8u) == 0xc8u) {
        const uint8_t rex = bs_rex ? b0 : 0u;
        hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(bs_rex ? 3u : 2u);
        gi.d.opcode = 0x0fu;
        gi.d.opcode2 = bytes[bs_op + 1u];
        gi.d.op_size = (rex & 0x08u) ? 64u : 32u;
        gi.d.kind = HEX_X86_KIND_UNKNOWN;
        gi.d.valid = 1u;
        gi.d.reg = kRegNone;
        gi.d.rm = static_cast<uint8_t>((bytes[bs_op + 1u] & 7u) | ((rex & 1u) << 3u));
        gi.d.index_reg = kRegNone;
        gi.is_bswap = 1u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
    }

    // XCHG r32/r64, r32/r64 (87 /r, register form only; [REX] 87 modrm with mod == 3).
    // The memory form (an implicitly locked swap) and the 8/16-bit forms stay unsupported.
    {
      const bool x_rex = ((b0 & 0xf0u) == 0x40u);
      const uint32_t x_op = x_rex ? off + 1u : off;
      if (x_op + 1u < byte_len && bytes[x_op] == 0x87u && (bytes[x_op + 1u] >> 6u) == 3u) {
        const uint8_t rex = x_rex ? b0 : 0u;
        const uint8_t modrm = bytes[x_op + 1u];
        hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(x_rex ? 3u : 2u);
        gi.d.opcode = 0x87u;
        gi.d.modrm = modrm;
        gi.d.op_size = (rex & 0x08u) ? 64u : 32u;
        gi.d.kind = HEX_X86_KIND_MOV;
        gi.d.valid = 1u;
        gi.d.reg = static_cast<uint8_t>(((modrm >> 3u) & 7u) | ((rex & 4u) << 1u));
        gi.d.rm = static_cast<uint8_t>((modrm & 7u) | ((rex & 1u) << 3u));
        gi.d.index_reg = kRegNone;
        gi.is_xchg = 1u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
    }

    // Coalesce consecutive 1-byte NOP (0x90) padding runs (up to 255 bytes per slot)
    // so 32 KiB NOP-padded functions stay within kMaxGeneralX86Insns without truncating.
    if (b0 == 0x90u) {
      uint32_t run = 1u;
      while (off + run < byte_len && bytes[off + run] == 0x90u && run < 255u) {
        ++run;
      }
      uint32_t merged = 0u;
      if (insn_count > 0u) {
        GeneralInsn& prev = insns[insn_count - 1u];
        if (!prev.is_raw && !prev.is_xchg && !prev.is_leave &&
            prev.d.kind == HEX_X86_KIND_NOP && prev.d.opcode != 0xc9u && prev.d.opcode != 0xfcu) {
          const uint32_t room = 255u - static_cast<uint32_t>(prev.d.length);
          merged = (run < room) ? run : room;
          prev.d.length = static_cast<uint8_t>(prev.d.length + merged);
        }
      }
      off += merged;
      valid_insn_count += merged;
      run -= merged;
      if (run == 0u) continue;
      gi.d.pc = cur_pc + merged;
      gi.d.length = static_cast<uint8_t>(run);
      gi.d.opcode = 0x90u;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      off += run;
      ++insn_count;
      valid_insn_count += run;
      continue;
    }

    // Special 1-byte `leave` (0xC9)
    if (b0 == 0xc9u) {
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = 0xc9u;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      gi.is_leave = 1u;
      off += 1u;
      ++insn_count;
      continue;
    }

    // Special 1-byte / REX `xchg rax, r` (0x91..0x97 or REX + 0x90..0x97 with REX.B)
    if ((b0 >= 0x91u && b0 <= 0x97u) ||
        (((b0 & 0xf0u) == 0x40u) && (off + 1u < byte_len) &&
         (bytes[off + 1u] >= 0x90u && bytes[off + 1u] <= 0x97u) &&
         (bytes[off + 1u] != 0x90u || (b0 & 1u) != 0u))) {
      const bool has_rex = ((b0 & 0xf0u) == 0x40u);
      const uint8_t rex = has_rex ? b0 : 0u;
      const uint8_t op = has_rex ? bytes[off + 1u] : b0;
      const uint8_t r = static_cast<uint8_t>((op & 7u) | ((rex & 1u) << 3u));
      gi.d.pc = cur_pc;
      gi.d.length = has_rex ? 2u : 1u;
      gi.d.opcode = op;
      gi.d.op_size = (rex & 0x08u) ? 64u : 32u;
      gi.d.kind = HEX_X86_KIND_MOV;
      gi.d.valid = 1u;
      gi.d.reg = 0u;
      gi.d.rm = r;
      gi.d.index_reg = kRegNone;
      gi.is_xchg = 1u;
      off += gi.d.length;
      ++insn_count;
      continue;
    }

    const HexStatus st = hex_x86_64_decode_one(bytes + off, byte_len - off, cur_pc, &gi.d);
    if (st == HEX_OK && gi.d.valid != 0u && gi.d.length > 0u &&
        static_cast<uint32_t>(gi.d.length) <= (byte_len - off) &&
        (gi.d.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) == 0u) {
      if (gi.d.opcode == 0x0fu && gi.d.opcode2 == 0x7eu) {
        uint8_t last_rep = 0u;
        for (uint32_t p = 0u; p < static_cast<uint32_t>(gi.d.length); ++p) {
          const uint8_t pb = bytes[off + p];
          if (pb == 0xf2u || pb == 0xf3u) {
            last_rep = pb;
            continue;
          }
          if (pb == 0x66u || pb == 0xf0u || pb == 0x67u ||
              pb == 0x26u || pb == 0x2eu || pb == 0x36u || pb == 0x3eu ||
              pb == 0x64u || pb == 0x65u) {
            continue;
          }
          break;
        }
        gi.is_f3_movq = (last_rep == 0xf3u) ? 1u : 0u;
      }
      if (gi.d.kind == HEX_X86_KIND_NOP && insn_count > 0u) {
        // Coalesce runs of NOP padding into one entry (exact byte extent kept) so that
        // padding does not consume the instruction budget. A branch into the middle of a
        // run no longer lands on a recorded boundary and is rejected in Pass 1.
        GeneralInsn& prev = insns[insn_count - 1u];
        if (!prev.is_raw && !prev.is_xchg && !prev.is_leave &&
            prev.d.kind == HEX_X86_KIND_NOP && prev.d.opcode != 0xc9u && prev.d.opcode != 0xfcu &&
            static_cast<uint32_t>(prev.d.length) + gi.d.length <= 255u) {
          prev.d.length = static_cast<uint8_t>(prev.d.length + gi.d.length);
          off += static_cast<uint32_t>(gi.d.length);
          ++valid_insn_count;
          continue;
        }
      }
      // Legacy prefixes that change the memory operand's meaning in 64-bit mode.
      const LegacyPrefixInfo pfx = scan_legacy_prefixes(bytes + off, gi.d.length);
      if (gi.d.kind != HEX_X86_KIND_NOP &&
          (decoded_has_mem_operand(gi.d) || (gi.d.flags & HEX_X86_FLAG_RIP_REL) != 0u)) {
        // 0x67 truncates the effective address to 32 bits; not modeled -> fail closed.
        if (pfx.has_67) return HEX_ERR_UNSUPPORTED;
        // FS/GS add a segment base to the effective address (LEA ignores segments).
        if (pfx.seg != 0u && gi.d.kind != HEX_X86_KIND_LEA) {
          gi.d.flags |= (pfx.seg == 0x64u) ? kGenFlagSegFs : kGenFlagSegGs;
        }
      }
      off += static_cast<uint32_t>(gi.d.length);
      ++insn_count;
      ++valid_insn_count;
      continue;
    }
    if (st != HEX_OK) {
      return HEX_ERR_UNSUPPORTED;
    }

    // Trap instructions (int3, hlt, ud2) end execution of the path. Keep their exact
    // length so that the instruction stream stays aligned.
    uint8_t trap_len = 0u;
    if (b0 == 0xccu || b0 == 0xf4u) {
      trap_len = 1u;
    } else if (b0 == 0x0fu && off + 1u < byte_len && bytes[off + 1u] == 0x0bu) {
      trap_len = 2u;
    }
    if (trap_len != 0u) {
      hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
      gi.d.pc = cur_pc;
      gi.d.length = trap_len;
      gi.d.opcode = b0;
      gi.d.kind = HEX_X86_KIND_UNKNOWN;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      gi.is_raw = 1u;
      gi.is_trap = 1u;
      gi.raw_byte = b0;
      off += trap_len;
      ++insn_count;
      continue;
    }

    // The instruction at `off` cannot be decoded. Its length is unknown, so no later
    // instruction boundary can be trusted: stop decoding here. The remaining bytes are
    // accepted below only when they are provably unreachable.
    undecoded_tail_off = off;
    break;
  }
  if (undecoded_tail_off == byte_len && off < byte_len) {
    // Instruction budget exhausted before the end of the function: never drop code silently.
    return HEX_ERR_UNSUPPORTED;
  }
  if (valid_insn_count == 0u) {
    return HEX_ERR_UNSUPPORTED;
  }
  (void)saw_truncated;
  if (undecoded_tail_off < byte_len) {
    // The undecodable tail is only safe to ignore when no decoded path can reach it:
    // the last decoded instruction must not fall through and no indirect jump may exist.
    const GeneralInsn& last = insns[insn_count - 1u];
    const bool last_ends_path =
        last.is_trap != 0u ||
        (!last.is_raw && !last.is_xchg && !last.is_leave &&
         (last.d.kind == HEX_X86_KIND_RET || last.d.kind == HEX_X86_KIND_JMP));
    if (!last_ends_path) return HEX_ERR_UNSUPPORTED;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      const GeneralInsn& g = insns[k];
      if (g.is_raw || g.is_xchg || g.is_leave) continue;
      if (g.d.kind == HEX_X86_KIND_JMP && (g.d.flags & HEX_X86_FLAG_HAS_TARGET) == 0u) {
        return HEX_ERR_UNSUPPORTED;
      }
      if (g.d.kind == HEX_X86_KIND_JMP && g.d.opcode == 0xffu) {
        return HEX_ERR_UNSUPPORTED;
      }
    }
  }

  // Recover real instruction boundaries hidden by NOP coalescing before
  // resolving control edges. Never accept targets inside a multi-byte NOP.
  uint8_t* branch_targets = hex::arena_alloc_zeroed<uint8_t>(work_arena, byte_len);
  if (!branch_targets) return HEX_ERR_OOM;
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    const auto& d = gi.d;
    if (!gi.is_raw && !gi.is_xchg && !gi.is_leave &&
        (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
        (d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu &&
        d.target >= base_addr && d.target - base_addr < byte_len) {
      branch_targets[static_cast<uint32_t>(d.target - base_addr)] = 1u;
    }
  }
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const auto& gi = insns[i];
    if (gi.is_raw || gi.is_xchg || gi.is_leave || gi.d.kind != HEX_X86_KIND_NOP || gi.d.length <= 1u) continue;
    const uint32_t begin = static_cast<uint32_t>(gi.d.pc - base_addr);
    const uint32_t end = begin + gi.d.length;
    bool needs_split = false;
    for (uint32_t p = begin + 1u; p < end; ++p) {
      if (branch_targets[p]) { needs_split = true; break; }
    }
    if (!needs_split) continue;
    uint32_t p = begin;
    while (p < end) {
      uint32_t step = 1u;
      if (bytes[p] != 0x90u) {
        HexX86Decoded original{};
        if (hex_x86_64_decode_one(bytes + p, end - p, base_addr + p, &original) != HEX_OK ||
            !original.valid || original.kind != HEX_X86_KIND_NOP || !original.length ||
            original.length > end - p ||
            (original.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) != 0u) {
          return HEX_ERR_UNSUPPORTED;
        }
        step = original.length;
      }
      if (p != begin && branch_targets[p]) {
        if (insn_count == kMaxGeneralX86Insns) return HEX_ERR_UNSUPPORTED;
        const GeneralInsn remainder = insns[i];
        for (uint32_t j = insn_count; j > i + 1u; --j) insns[j] = insns[j - 1u];
        insns[i].d.length = static_cast<uint8_t>(base_addr + p - insns[i].d.pc);
        ++i;
        insns[i] = remainder;
        insns[i].d.pc = base_addr + p;
        insns[i].d.length = static_cast<uint8_t>(end - p);
        ++insn_count;
      }
      p += step;
    }
  }

  // Pass 1: Analyze targets, callees, globals, register usage, and flags.
  uint32_t callee_count = 0u;
  uint32_t global_count = 0u;
  uint32_t gpr_used = (1u << 0u);  // always declare rax for clean `return rax;`
  uint32_t gpr_written = 0u;
  uint32_t param_used = 0u;
  uint32_t xmm_used = 0u;
  bool uses_stack = false;
  bool uses_flags = false;

  for (uint32_t i = 0u; i < insn_count; ++i) {
    target_idx[i] = -1;
    const GeneralInsn& gi = insns[i];
    if (gi.is_raw) continue;
    const HexX86Decoded& d = gi.d;

    if (gi.is_leave) {
      uses_stack = true;
      gpr_used |= (1u << 4u) | (1u << 5u);
      continue;
    }
    if (gi.is_xchg) {
      mark_reg_read(d.reg, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_write(d.reg, gpr_used, gpr_written);
      mark_reg_write(d.rm, gpr_used, gpr_written);
      continue;
    }

    if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
      add_unique_u64(globals, &global_count, kMaxGeneralGlobals, d.target);
    }

    const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod != 3u) {
      mark_mem_regs_read(d, abi_id, gpr_used, gpr_written, param_used, uses_stack);
    }

    if (d.kind == HEX_X86_KIND_NOP || gi.is_flagop) continue;

    if (gi.is_popcnt) {
      if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_write_w(d.reg, d.op_size, abi_id, gpr_used, gpr_written, param_used);
      continue;
    }
    if (gi.is_bswap) {
      mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_write(d.rm, gpr_used, gpr_written);
      continue;
    }
    if (gi.is_strop) {
      const bool is_movs = (d.opcode == 0xa4u || d.opcode == 0xa5u);
      mark_reg_read(7u, abi_id, gpr_used, gpr_written, param_used);                 // rdi
      mark_reg_read(is_movs ? 6u : 0u, abi_id, gpr_used, gpr_written, param_used);  // rsi / rax
      if (gi.strop_rep) {
        mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);  // rcx
        mark_reg_write(1u, gpr_used, gpr_written);
      }
      mark_reg_write(7u, gpr_used, gpr_written);
      if (is_movs) mark_reg_write(6u, gpr_used, gpr_written);
      continue;
    }

    if (d.kind == HEX_X86_KIND_PUSH) {
      uses_stack = true;
      gpr_used |= (1u << 4u);
      if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      } else if ((d.flags & HEX_X86_FLAG_HAS_IMM) == 0u && d.rm < 16u) {
        mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_POP) {
      uses_stack = true;
      gpr_used |= (1u << 4u);
      if (d.rm < 16u) mark_reg_write_w(d.rm, d.op_size, abi_id, gpr_used, gpr_written, param_used);
      continue;
    }

    if (d.kind == HEX_X86_KIND_RET) {
      mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
      continue;
    }

    if (d.kind == HEX_X86_KIND_CALL) {
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode == 0xe8u) {
        add_unique_u64(callees, &callee_count, kMaxGeneralCallees, d.target);
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
        mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      }
      // Mark ABI call arg registers as used so emitted call args are always declared.
      if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
        mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_read(2u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_read(8u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_read(9u, abi_id, gpr_used, gpr_written, param_used);
      } else {
        mark_reg_read(7u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_read(6u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_read(2u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);
      }
      mark_reg_write(0u, gpr_used, gpr_written);
      continue;
    }

    if (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) {
      if (d.kind == HEX_X86_KIND_JCC) uses_flags = true;
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        const int32_t tidx = find_gen_insn_by_pc(insns, insn_count, d.target);
        if (tidx < 0 && d.target >= base_addr &&
            d.target < base_addr + static_cast<uint64_t>(byte_len)) {
          // Branch into the function but not onto a decoded instruction boundary
          // (overlapping code or an undecoded tail): the decode is not trustworthy.
          return HEX_ERR_UNSUPPORTED;
        }
        if (tidx >= 0) {
          target_idx[i] = tidx;
          if (label_refs[tidx] < 0xffffu) ++label_refs[tidx];
        } else {
          if (d.target >= base_addr && (d.target - base_addr) < static_cast<uint64_t>(byte_len)) {
            return HEX_ERR_UNSUPPORTED;
          }
          // External jump / tail call
          add_unique_u64(callees, &callee_count, kMaxGeneralCallees, d.target);
          if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
            mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_read(2u, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_read(8u, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_read(9u, abi_id, gpr_used, gpr_written, param_used);
          } else {
            mark_reg_read(7u, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_read(6u, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_read(2u, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);
          }
        }
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
        if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
          gpr_used |= (1u << 1u) | (1u << 2u) | (1u << 8u) | (1u << 9u);
        } else {
          gpr_used |= (1u << 7u) | (1u << 6u) | (1u << 2u) | (1u << 1u);
        }
      }
      continue;
    }

    if (is_sse2_insn(d)) {
      if (d.reg < 16u) xmm_used |= (1u << d.reg);
      if (d.opcode2 == 0x6eu) {
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      } else if (d.opcode2 == 0x7eu) {
        if (gi.is_f3_movq != 0u) {
          if (mod == 3u && d.rm < 16u) xmm_used |= (1u << d.rm);
        } else {
          if (mod == 3u) mark_reg_write(d.rm, gpr_used, gpr_written);
        }
      } else {
        if (mod == 3u && d.rm < 16u) xmm_used |= (1u << d.rm);
      }
      continue;
    }

    if (is_cmovcc_insn(d)) {
      uses_flags = true;
      if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_read(d.reg, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_write(d.reg, gpr_used, gpr_written);
      continue;
    }

    if (is_setcc_insn(d)) {
      uses_flags = true;
      if (mod == 3u) mark_reg_write_w(phys_gpr_index(d, d.rm, 8u), 8u, abi_id, gpr_used, gpr_written, param_used);
      continue;
    }

    if (d.kind == HEX_X86_KIND_CMP) {
      uses_flags = true;
      if (d.opcode == 0x3cu || d.opcode == 0x3du || d.opcode == 0xa8u || d.opcode == 0xa9u) {
        mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (d.opcode >= 0x38u && d.opcode <= 0x3bu) {
          mark_reg_read(phys_gpr_index(d, d.reg, d.op_size), abi_id, gpr_used, gpr_written, param_used);
          if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
        } else if (d.opcode == 0x84u || d.opcode == 0x85u) {
          mark_reg_read(phys_gpr_index(d, d.reg, d.op_size), abi_id, gpr_used, gpr_written, param_used);
          if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
        } else {
          if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
        }
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_MOV) {
      if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
        mark_reg_write_w(phys_gpr_index(d, d.rm, d.op_size), d.op_size, abi_id, gpr_used, gpr_written, param_used);
      } else if (d.opcode == 0xc6u || d.opcode == 0xc7u) {
        if (mod == 3u) mark_reg_write_w(phys_gpr_index(d, d.rm, d.op_size), d.op_size, abi_id, gpr_used, gpr_written, param_used);
      } else if (d.opcode == 0x88u || d.opcode == 0x89u) {
        mark_reg_read(phys_gpr_index(d, d.reg, d.op_size), abi_id, gpr_used, gpr_written, param_used);
        if (mod == 3u) mark_reg_write_w(phys_gpr_index(d, d.rm, d.op_size), d.op_size, abi_id, gpr_used, gpr_written, param_used);
      } else if (d.opcode == 0x8au || d.opcode == 0x8bu) {
        if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write_w(phys_gpr_index(d, d.reg, d.op_size), d.op_size, abi_id, gpr_used, gpr_written, param_used);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_MOVSX) {
      if (d.opcode == 0x98u) {
        mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write(0u, gpr_used, gpr_written);
      } else if (d.opcode == 0x99u) {
        mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write(2u, gpr_used, gpr_written);
      } else {
        const uint8_t src_w = (d.opcode == 0x63u) ? 32u : ((d.opcode2 == 0xb6u || d.opcode2 == 0xbeu) ? 8u : 16u);
        if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, src_w), abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write_w(d.reg, d.op_size, abi_id, gpr_used, gpr_written, param_used);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_LEA) {
      mark_reg_write_w(d.reg, d.op_size, abi_id, gpr_used, gpr_written, param_used);
      continue;
    }

    if (d.kind == HEX_X86_KIND_MUL) {
      if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
        if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write(0u, gpr_used, gpr_written);
        if (d.opcode == 0xf7u) {
          mark_reg_write(2u, gpr_used, gpr_written);
        }
      } else if (d.opcode == 0x0fu && d.opcode2 == 0xafu) {
        mark_reg_read(d.reg, abi_id, gpr_used, gpr_written, param_used);
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write(d.reg, gpr_used, gpr_written);
      } else {
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
        mark_reg_write_w(d.reg, d.op_size, abi_id, gpr_used, gpr_written, param_used);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_ALU) {
      if (d.opcode < 0x40u) {
        const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
        const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
        if (sub == 0u || sub == 1u) {
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            mark_reg_write(phys_gpr_index(d, d.rm, d.op_size), gpr_used, gpr_written);
          } else {
            mark_reg_read(phys_gpr_index(d, d.reg, d.op_size), abi_id, gpr_used, gpr_written, param_used);
            if (mod == 3u) {
              const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
              mark_reg_read(pm, abi_id, gpr_used, gpr_written, param_used);
              mark_reg_write(pm, gpr_used, gpr_written);
            }
          }
        } else if (sub == 2u || sub == 3u) {
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            mark_reg_write(phys_gpr_index(d, d.reg, d.op_size), gpr_used, gpr_written);
          } else {
            const uint8_t pr = phys_gpr_index(d, d.reg, d.op_size);
            mark_reg_read(pr, abi_id, gpr_used, gpr_written, param_used);
            if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
            mark_reg_write(pr, gpr_used, gpr_written);
          }
        } else {
          mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
          mark_reg_write(0u, gpr_used, gpr_written);
        }
      } else if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u ||
                 d.opcode == 0xc0u || d.opcode == 0xc1u ||
                 (d.opcode >= 0xd0u && d.opcode <= 0xd3u) ||
                 d.opcode == 0xffu) {
        if (d.opcode == 0xd2u || d.opcode == 0xd3u) {
          mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);
        }
        if (mod == 3u) {
          const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
          mark_reg_read(pm, abi_id, gpr_used, gpr_written, param_used);
          mark_reg_write(pm, gpr_used, gpr_written);
        }
      } else if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        if (grp == 6u || grp == 7u) {
          mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
          if (d.opcode == 0xf7u) {
            mark_reg_read(2u, abi_id, gpr_used, gpr_written, param_used);
          }
          if (mod == 3u) mark_reg_read(phys_gpr_index(d, d.rm, d.op_size), abi_id, gpr_used, gpr_written, param_used);
          mark_reg_write(0u, gpr_used, gpr_written);
          if (d.opcode == 0xf7u) {
            mark_reg_write(2u, gpr_used, gpr_written);
          }
        } else {
          if (mod == 3u) {
            const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
            mark_reg_read(pm, abi_id, gpr_used, gpr_written, param_used);
            mark_reg_write(pm, gpr_used, gpr_written);
          }
        }
      }
      continue;
    }
  }

  // Preserve raw branch-target counts before structuring passes decrement label_refs.
  if (insn_count > 0u) {
    hex::mem_copy(orig_label_refs, label_refs, sizeof(uint16_t) * insn_count);
  }

  // Goto-reduction & structuring pass:
  // 1) Fallthrough jump deletion: `jmp/jcc L_next` immediately before `L_next:`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (!gi.is_raw &&
        (gi.d.kind == HEX_X86_KIND_JMP || gi.d.kind == HEX_X86_KIND_JCC) &&
        target_idx[i] == static_cast<int32_t>(i + 1u)) {
      skip_insn[i] = 1u;
      if (label_refs[i + 1u] > 0u) --label_refs[i + 1u];
    }
  }

  // 2) Inverted guard folding: `if (C) goto L_body; goto L_exit; L_body:` -> `if (!(C)) goto L_exit;`
  for (uint32_t i = 0u; i + 2u < insn_count; ++i) {
    if (skip_insn[i] || insns[i].is_raw || insns[i].d.kind != HEX_X86_KIND_JCC) continue;
    if (target_idx[i] != static_cast<int32_t>(i + 2u)) continue;
    if (skip_insn[i + 1u] || insns[i + 1u].is_raw || insns[i + 1u].d.kind != HEX_X86_KIND_JMP) continue;
    if (label_refs[i + 1u] != 0u || target_idx[i + 1u] < 0) continue;
    const int32_t exit_t = target_idx[i + 1u];
    if (exit_t == static_cast<int32_t>(i + 2u)) continue;
    if (label_refs[i + 2u] > 0u) --label_refs[i + 2u];
    target_idx[i] = exit_t;
    jcc_inverted[i] ^= 1u;
    skip_insn[i + 1u] = 1u;
  }

  // 3) Backward Jcc loops -> `do { ... } while (cond);` with loop `break;` & `continue;`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC) continue;
    const int32_t tidx = target_idx[i];
    if (tidx < 0) continue;
    const uint32_t t = static_cast<uint32_t>(tidx);
    if (t < i && (i - t) <= 32u && label_refs[t] == 1u &&
        do_open[t] == 0u && do_close[i] == 0u) {
      bool ok = true;
      uint32_t internal_to_latch = 0u;
      for (uint32_t k = t; k <= i; ++k) {
        if (if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
          ok = false;
          break;
        }
        if (k < i && !skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_JCC) &&
            target_idx[k] == static_cast<int32_t>(i)) {
          ++internal_to_latch;
        }
      }
      if (internal_to_latch != label_refs[i]) ok = false;
      if (ok) {
        do_open[t] = 1u;
        do_close[i] = 1u;
        label_refs[t] = 0u;
        for (uint32_t k = t; k < i; ++k) {
          if (skip_insn[k] || insns[k].is_raw) continue;
          if (insns[k].d.kind != HEX_X86_KIND_JMP && insns[k].d.kind != HEX_X86_KIND_JCC) continue;
          if (i + 1u < insn_count && target_idx[k] == static_cast<int32_t>(i + 1u)) {
            loop_ctrl[k] = 1u;  // break;
            if (label_refs[i + 1u] > 0u) --label_refs[i + 1u];
          } else if (target_idx[k] == static_cast<int32_t>(i)) {
            loop_ctrl[k] = 2u;  // continue;
            if (label_refs[i] > 0u) --label_refs[i];
          }
        }
      }
    }
  }

  // 4) Forward `if-else` structuring:
  //    `if (C) goto L_else; <then> goto L_end; L_else: <else> L_end:`
  //    -> `if (!(C)) { <then> } else { <else> }`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC ||
        loop_ctrl[i] != 0u || if_open[i] || do_close[i]) {
      continue;
    }
    const int32_t t_else_i = target_idx[i];
    if (t_else_i <= static_cast<int32_t>(i + 1u)) continue;
    const uint32_t t_else = static_cast<uint32_t>(t_else_i);
    if (t_else >= insn_count || (t_else - i) > 24u || label_refs[t_else] != 1u) continue;
    const uint32_t j_end = t_else - 1u;
    if (j_end <= i || skip_insn[j_end] || insns[j_end].is_raw ||
        insns[j_end].d.kind != HEX_X86_KIND_JMP || loop_ctrl[j_end] != 0u) {
      continue;
    }
    const int32_t t_end_i = target_idx[j_end];
    if (t_end_i <= static_cast<int32_t>(t_else)) continue;
    const uint32_t t_end = static_cast<uint32_t>(t_end_i);
    if (t_end >= insn_count || (t_end - t_else) > 24u || label_refs[t_end] == 0u) continue;
    if (else_mid[t_else] || if_close[t_end] || else_mid[t_end] || do_open[t_end] || do_close[j_end]) {
      continue;
    }
    bool ok = true;
    for (uint32_t k = i + 1u; k < t_end; ++k) {
      if (if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
        ok = false;
        break;
      }
      if (k != t_else && label_refs[k] > 0u) {
        ok = false;
        break;
      }
      if (k != j_end && !skip_insn[k] && !insns[k].is_raw &&
          (insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_JMP)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      if_open[i] = 1u;
      skip_insn[j_end] = 1u;
      else_mid[t_else] = 1u;
      if_close[t_end] = 1u;
      label_refs[t_else] = 0u;
      --label_refs[t_end];
    }
  }

  // 5) Short forward Jcc skip -> `if (!cond) { ... }`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC ||
        loop_ctrl[i] != 0u || if_open[i] || do_close[i]) {
      continue;
    }
    const int32_t tidx = target_idx[i];
    if (tidx < 0) continue;
    const uint32_t t = static_cast<uint32_t>(tidx);
    if (t > i + 1u && t <= i + 6u && label_refs[t] == 1u &&
        if_close[t] == 0u && else_mid[t] == 0u && do_open[t] == 0u) {
      bool ok = true;
      for (uint32_t k = i + 1u; k < t; ++k) {
        if (label_refs[k] > 0u || if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
          ok = false;
          break;
        }
        if (!skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_JMP)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        if_open[i] = 1u;
        if_close[t] = 1u;
        label_refs[t] = 0u;
      }
    }
  }

  // Check whether any residual `goto` would be emitted after structuring passes 1..5.
  bool use_state_machine = false;
  for (uint32_t i = 0u; i < insn_count; ++i) {
    if (skip_insn[i]) continue;
    const GeneralInsn& gi = insns[i];
    if (gi.is_raw || gi.is_leave || gi.is_xchg) continue;
    const HexX86Decoded& d = gi.d;
    if (d.kind == HEX_X86_KIND_JMP) {
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu &&
          loop_ctrl[i] == 0u && target_idx[i] >= 0) {
        use_state_machine = true;
        break;
      }
    } else if (d.kind == HEX_X86_KIND_JCC) {
      if (!if_open[i] && !do_close[i] && loop_ctrl[i] == 0u && target_idx[i] >= 0) {
        use_state_machine = true;
        break;
      }
    }
  }

  uint32_t* idx_to_state = nullptr;
  if (use_state_machine) {
    // Reset structured-plan arrays and rebuild raw internal jump targets
    // for semantically exact C11 state-machine dispatch (0 gotos guaranteed).
    hex::mem_set(if_open, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(else_mid, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(if_close, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(do_open, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(do_close, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(loop_ctrl, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(skip_insn, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(jcc_inverted, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(label_refs, 0, sizeof(uint16_t) * insn_count);

    for (uint32_t i = 0u; i < insn_count; ++i) {
      target_idx[i] = -1;
      const GeneralInsn& gi = insns[i];
      if (gi.is_raw || gi.is_leave || gi.is_xchg) continue;
      const HexX86Decoded& d = gi.d;
      if ((d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
          (d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        const int32_t tidx = find_gen_insn_by_pc(insns, insn_count, d.target);
        if (tidx >= 0) {
          if (tidx == static_cast<int32_t>(i + 1u)) {
            skip_insn[i] = 1u;
          } else {
            target_idx[i] = tidx;
            if (label_refs[tidx] < 0xffffu) ++label_refs[tidx];
          }
        }
      }
    }

    idx_to_state = work_arena.alloc<uint32_t>(insn_count > 0u ? insn_count : 1u);
    if (!idx_to_state) return HEX_ERR_OOM;
    for (uint32_t i = 0u; i < insn_count; ++i) {
      idx_to_state[i] = 0xFFFFFFFFu;
    }
    if (insn_count > 0u) {
      idx_to_state[0] = 0u;
    }
    uint32_t next_state = 1u;
    for (uint32_t i = 1u; i < insn_count; ++i) {
      if (label_refs[i] > 0u) {
        idx_to_state[i] = next_state++;
      }
    }
  }

  // Direct Compare Fusion: fuse CMP/TEST + JCC/CMOVcc/SETcc (gap = 0..4 within same basic block,
  // skipping only non-flag-clobbering MOV/LEA/PUSH/POP/SSE-move/NOP instructions that do not
  // clobber registers/memory read by CMP/TEST) when no subsequent instruction reads flags.
  for (uint32_t i = 0u; i < insn_count; ++i) {
    fused_src_cmp[i] = -1;
  }
  for (uint32_t i = 0u; i + 1u < insn_count; ++i) {
    if (skip_insn[i]) continue;
    const GeneralInsn& gi_cmp = insns[i];
    if (gi_cmp.is_raw || gi_cmp.is_leave || gi_cmp.is_xchg ||
        gi_cmp.d.kind != HEX_X86_KIND_CMP) {
      continue;
    }
    uint32_t cmp_read_gprs = 0u;
    bool cmp_reads_mem = false;
    cmp_read_info(gi_cmp.d, cmp_read_gprs, cmp_reads_mem);

    for (uint32_t gap = 0u; gap <= 4u; ++gap) {
      const uint32_t j = i + 1u + gap;
      if (j >= insn_count) break;
      if (orig_label_refs[j] != 0u) break;
      if (use_state_machine) {
        if (idx_to_state[j] != 0xFFFFFFFFu) break;
      } else {
        if (label_refs[j] != 0u || else_mid[j] != 0u ||
            if_close[j] != 0u || do_open[j] != 0u) {
          break;
        }
      }
      if (skip_insn[j]) continue;

      const GeneralInsn& gi_u = insns[j];
      const bool valid_u = (!gi_u.is_raw && !gi_u.is_leave && !gi_u.is_xchg);
      const bool is_jcc = valid_u && (gi_u.d.kind == HEX_X86_KIND_JCC);
      const bool is_cmov = valid_u && is_cmovcc_insn(gi_u.d);
      const bool is_set = valid_u && is_setcc_insn(gi_u.d);
      if (is_jcc || is_cmov || is_set) {
        if (fused_src_cmp[j] >= 0) break;
        uint8_t cc = 0u;
        if (is_jcc) {
          const uint8_t raw_cc = (gi_u.d.opcode == 0x0fu)
                                     ? static_cast<uint8_t>(gi_u.d.opcode2 & 0x0fu)
                                     : static_cast<uint8_t>(gi_u.d.opcode & 0x0fu);
          cc = jcc_inverted[j] ? static_cast<uint8_t>(raw_cc ^ 1u) : raw_cc;
        } else {
          cc = static_cast<uint8_t>(gi_u.d.opcode2 & 0x0fu);
        }
        if (!can_fuse_cc_for_cmp(gi_cmp.d.opcode, cc)) break;

        if (is_jcc) {
          const uint32_t fall_idx =
              (jcc_inverted[j] && j + 1u < insn_count && skip_insn[j + 1u]) ? (j + 2u) : (j + 1u);
          if (flags_possibly_read_from(insns, target_idx, insn_count, fall_idx)) break;
          if (target_idx[j] >= 0 &&
              flags_possibly_read_from(insns, target_idx, insn_count,
                                       static_cast<uint32_t>(target_idx[j]))) {
            break;
          }
        } else {
          if (flags_possibly_read_from(insns, target_idx, insn_count, j + 1u)) break;
        }
        fused_cmp[i] = 1u;
        fused_src_cmp[j] = static_cast<int32_t>(i);
        break;
      }

      if (!use_state_machine && (if_open[j] || do_close[j] || loop_ctrl[j] != 0u)) {
        break;
      }
      if (!is_safe_cmp_gap_insn(gi_u, cmp_read_gprs, cmp_reads_mem)) {
        break;
      }
    }
  }

  // Per-flag dataflow over the decoded CFG.
  //  * Backward liveness decides which flags each producer must materialize
  //    (sets_live_flags[i] holds the kFl* mask to emit).
  //  * Forward "maybe undefined" analysis rejects any reader that can observe a flag that
  //    is undefined (after DIV, MUL's ZF/SF/PF, OF after multi-bit shifts, a call, or the
  //    unknown caller state at entry): the emitted C would otherwise invent its value.
  uint8_t* fl_use = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_kill = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_def = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_undef = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_live_in = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_mu_in = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_reach = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_cond = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  if (!fl_use || !fl_kill || !fl_def || !fl_undef || !fl_live_in || !fl_mu_in || !fl_reach ||
      !fl_cond) {
    return HEX_ERR_OOM;
  }
  // Successors: up to two per instruction (fall-through, direct in-function target).
  auto flag_succs = [&](uint32_t k, int32_t& s0, int32_t& s1) {
    s0 = -1;
    s1 = -1;
    const GeneralInsn& g = insns[k];
    if (g.is_trap) return;
    if (!g.is_raw && !g.is_xchg && !g.is_leave) {
      const uint8_t kd = g.d.kind;
      if (kd == HEX_X86_KIND_RET) return;
      if (kd == HEX_X86_KIND_JMP) {
        s0 = target_idx[k];
        return;
      }
      if (kd == HEX_X86_KIND_JCC) s1 = target_idx[k];
    }
    if (k + 1u < insn_count) s0 = static_cast<int32_t>(k + 1u);
  };
  for (uint32_t k = 0u; k < insn_count; ++k) {
    const FlagFx fx = flag_effects(insns[k], fused_src_cmp[k] >= 0);
    fl_use[k] = fx.use;
    if (!insns[k].is_raw && !insns[k].is_xchg && !insns[k].is_leave &&
        insns[k].d.kind == HEX_X86_KIND_JCC && target_idx[k] >= 0 &&
        static_cast<uint32_t>(target_idx[k]) == k + 1u) {
      fl_use[k] = 0u;  // both edges reach the same instruction: the condition is unobservable
    }
    fl_def[k] = fx.def;
    fl_undef[k] = fx.undef;
    fl_cond[k] = fx.cond ? 1u : 0u;
    fl_kill[k] = fx.cond ? 0u : static_cast<uint8_t>(fx.def | fx.undef);
  }
  for (bool changed = true; changed;) {
    changed = false;
    for (uint32_t rev = insn_count; rev > 0u; --rev) {
      const uint32_t k = rev - 1u;
      int32_t s0 = -1;
      int32_t s1 = -1;
      flag_succs(k, s0, s1);
      uint8_t out = 0u;
      if (s0 >= 0) out |= fl_live_in[s0];
      if (s1 >= 0) out |= fl_live_in[s1];
      sets_live_flags[k] = static_cast<uint8_t>(out & fl_def[k]);
      const uint8_t in = static_cast<uint8_t>(fl_use[k] | (out & ~fl_kill[k]));
      if (in != fl_live_in[k]) {
        fl_live_in[k] = in;
        changed = true;
      }
    }
  }
  if (insn_count > 0u) {
    fl_reach[0] = 1u;
    fl_mu_in[0] = kFlAll;
  }
  for (bool changed = true; changed;) {
    changed = false;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      if (!fl_reach[k]) continue;
      const uint8_t in = fl_mu_in[k];
      const uint8_t out = fl_cond[k]
                              ? static_cast<uint8_t>(in | fl_undef[k])
                              : static_cast<uint8_t>((in & ~fl_def[k]) | fl_undef[k]);
      int32_t s0 = -1;
      int32_t s1 = -1;
      flag_succs(k, s0, s1);
      const int32_t ss[2] = {s0, s1};
      for (uint32_t q = 0u; q < 2u; ++q) {
        if (ss[q] < 0) continue;
        const uint32_t t = static_cast<uint32_t>(ss[q]);
        const uint8_t merged = static_cast<uint8_t>(fl_mu_in[t] | out);
        if (!fl_reach[t] || merged != fl_mu_in[t]) {
          fl_reach[t] = 1u;
          fl_mu_in[t] = merged;
          changed = true;
        }
      }
    }
  }
  bool has_flag_state = false;
  for (uint32_t k = 0u; k < insn_count; ++k) {
    if (fl_reach[k] && (fl_use[k] & fl_mu_in[k]) != 0u) {
      // A reachable reader can observe an undefined / unknown flag.
      return HEX_ERR_UNSUPPORTED;
    }
    if (fl_use[k] != 0u || sets_live_flags[k] != 0u) has_flag_state = true;
  }
  const bool needs_hex_cmp = has_flag_state;
  (void)uses_flags;

  // Compute parameter count from param_used bitmask.
  uint32_t num_params = 0u;
  const uint32_t max_abi_params = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;
  for (uint32_t p = 0u; p < max_abi_params; ++p) {
    if ((param_used & (1u << p)) != 0u) num_params = p + 1u;
  }

  // Sanitize function name.
  char func_name[256];
  const uint32_t func_name_out_len = sanitize_func_name(
      local_name, local_name_len, base_addr, func_name, sizeof(func_name));

  // Pass 2: Emit C11 text + linemap into x86_emit_arena().
  hex::Arena& emit_arena = x86_emit_arena();
  emit_arena.reset();
  char* text_mem = emit_arena.alloc<char>(kMaxGeneralTextCap);
  HexLineMapEntry* lm_mem = emit_arena.alloc<HexLineMapEntry>(kMaxGeneralLineMapCap);
  if (!text_mem || !lm_mem) {
    clear_x86_last_output();
    return HEX_ERR_OOM;
  }
  text_mem[0] = '\0';

  GenTextBuf tb{text_mem, kMaxGeneralTextCap, 0u, 1u, false, lm_mem, kMaxGeneralLineMapCap, 0u};

  // Self-contained C11 fixed-width typedef prelude.
  tb.put_str(
      "typedef __UINT8_TYPE__ uint8;\n"
      "typedef __INT8_TYPE__ int8;\n"
      "typedef __UINT16_TYPE__ uint16;\n"
      "typedef __INT16_TYPE__ int16;\n"
      "typedef __UINT32_TYPE__ uint32;\n"
      "typedef __INT32_TYPE__ int32;\n"
      "typedef __UINT64_TYPE__ uint64;\n"
      "typedef __INT64_TYPE__ int64;\n"
      "typedef __UINT8_TYPE__ uint8_t;\n"
      "typedef __UINTPTR_TYPE__ uintptr_t;\n");
  {
    bool uses_fs = false;
    bool uses_gs = false;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      if (insns[k].is_raw) continue;
      if ((insns[k].d.flags & kGenFlagSegFs) != 0u) uses_fs = true;
      if ((insns[k].d.flags & kGenFlagSegGs) != 0u) uses_gs = true;
    }
    if (uses_fs) tb.put_str("uint64 __hex_fs_base(void);\n");
    if (uses_gs) tb.put_str("uint64 __hex_gs_base(void);\n");
  }

  // External RIP-relative globals. Only the code bytes are input here, so the data at these
  // addresses is unknown: declare them extern (storage lives in the image) instead of
  // inventing a zero initializer. The WASM bridge may replace a declaration with the value it
  // reads from the binary.
  if (global_count > 0u) {
    tb.put_str("/* RIP-relative data: defined by the binary image; value not assumed. */\n");
  }
  for (uint32_t g = 0u; g < global_count; ++g) {
    tb.put_str("extern uint64 global_");
    tb.put_u64_hex(globals[g], true);
    tb.put_str(";\n");
  }

  char self_sub[32];
  format_sub_name(base_addr, self_sub, sizeof(self_sub));
  const bool is_self_sub = str_eq(func_name, self_sub);

  // External callee prototypes.
  if (callee_count > 0u) {
    tb.put_str(
        "#ifndef __HEX_ANY_ARGS\n"
        "#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L\n"
        "#define __HEX_ANY_ARGS ...\n"
        "#else\n"
        "#define __HEX_ANY_ARGS\n"
        "#endif\n"
        "#endif\n");
    for (uint32_t c = 0u; c < callee_count; ++c) {
      if (callees[c] == base_addr && is_self_sub) continue;
      tb.put_str("uint64 sub_");
      tb.put_u64_hex(callees[c], true);
      tb.put_str("(__HEX_ANY_ARGS);\n");
    }
  }

  const bool is_main_fn = str_eq(func_name, "main");

  // Function signature.
  tb.record_line(base_addr);
  tb.put_str(is_main_fn ? "int " : "uint64 ");
  tb.put_bytes(func_name, func_name_out_len);
  tb.put_char('(');
  if (num_params == 0u) {
    tb.put_str("void");
  } else if (is_main_fn) {
    if (num_params <= 2u) {
      tb.put_str("int a1, char **a2");
    } else {
      tb.put_str("int a1, char **a2, char **a3");
    }
  } else {
    for (uint32_t p = 0u; p < num_params; ++p) {
      if (p > 0u) tb.put_str(", ");
      tb.put_str("uint64 a");
      tb.put_u64_dec(p + 1u);
    }
  }
  tb.put_str(")\n{\n");

  // Local declarations (recorded for post-body dead local declaration pruning).
  if (uses_stack) {
    gpr_used |= (1u << 4u);
  }
  {
    static const uint8_t kSysVParams[6] = {7u, 6u, 2u, 1u, 8u, 9u};
    static const uint8_t kWin64Params[4] = {1u, 2u, 8u, 9u};
    const uint32_t max_p = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;
    const uint32_t cnt = (num_params < max_p) ? num_params : max_p;
    for (uint32_t p_i = 0u; p_i < cnt; ++p_i) {
      const uint8_t preg = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? kWin64Params[p_i] : kSysVParams[p_i];
      gpr_used |= (1u << preg);
    }
  }
  if (abi_id != HEX_X86_ABI_MICROSOFT_X64 && callee_count > 0u && ((gpr_used & (1u << 9u)) != 0u)) {
    gpr_used |= (1u << 8u);
  }
  auto emit_local_decls = [&](GenTextBuf& dst, bool keep_stack, uint32_t keep_cmp,
                              uint32_t keep_gpr_mask, uint32_t keep_xmm_mask) {
    bool emitted_decl = false;
    if (keep_stack) {
      dst.put_str("    static uint8_t __hex_stack[4096];\n");
      emitted_decl = true;
    }
    if (keep_cmp != 0u) {
      // One line: `uint64 <operands>; uint8 <flags>;` with only the names in use.
      dst.put_str("   ");
      bool first = true;
      for (uint32_t fv = 0u; fv < 3u; ++fv) {
        if ((keep_cmp & (1u << fv)) == 0u) continue;
        dst.put_str(first ? " uint64 " : ", ");
        dst.put_str(kFlagVarNames[fv]);
        dst.put_str(" = 0");
        first = false;
      }
      if (!first) dst.put_char(';');
      first = true;
      for (uint32_t fv = 3u; fv < kNumFlagVars; ++fv) {
        if ((keep_cmp & (1u << fv)) == 0u) continue;
        dst.put_str(first ? " uint8 " : ", ");
        dst.put_str(kFlagVarNames[fv]);
        dst.put_str(" = 0");
        first = false;
      }
      if (!first) dst.put_char(';');
      dst.put_char('\n');
      emitted_decl = true;
    }
    uint8_t zero_gprs[16];
    uint32_t zero_gpr_count = 0u;
    for (uint32_t r = 0u; r < 16u; ++r) {
      if ((gpr_used & (1u << r)) == 0u) continue;
      if (r == 4u && uses_stack) {
        if ((keep_gpr_mask & (1u << 4u)) != 0u) {
          dst.put_str("    uint64 rsp = (uint64)(uintptr_t)(__hex_stack + sizeof(__hex_stack) - 64);\n");
          emitted_decl = true;
        }
      } else if (r == 5u && uses_stack) {
        if ((keep_gpr_mask & (1u << 5u)) != 0u) {
          dst.put_str("    uint64 rbp = rsp;\n");
          emitted_decl = true;
        }
      } else {
        const int32_t pidx = abi_param_index(abi_id, static_cast<uint8_t>(r));
        if (pidx >= 0 && static_cast<uint32_t>(pidx) < num_params) {
          if (is_main_fn) {
            if (pidx == 0) {
              dst.put_str("    uint64 ");
              dst.put_gpr(static_cast<uint8_t>(r));
              dst.put_str(" = (uint64)(int64)a1;\n");
              emitted_decl = true;
            } else if (pidx == 1) {
              dst.put_str("    uint64 ");
              dst.put_gpr(static_cast<uint8_t>(r));
              dst.put_str(" = (uint64)(uintptr_t)a2;\n");
              emitted_decl = true;
            } else if (pidx == 2) {
              dst.put_str("    uint64 ");
              dst.put_gpr(static_cast<uint8_t>(r));
              dst.put_str(" = (uint64)(uintptr_t)a3;\n");
              emitted_decl = true;
            } else if ((keep_gpr_mask & (1u << r)) != 0u) {
              zero_gprs[zero_gpr_count++] = static_cast<uint8_t>(r);
            }
          } else {
            dst.put_str("    uint64 ");
            dst.put_gpr(static_cast<uint8_t>(r));
            dst.put_str(" = a");
            dst.put_u64_dec(static_cast<uint32_t>(pidx) + 1u);
            dst.put_str(";\n");
            emitted_decl = true;
          }
        } else if ((keep_gpr_mask & (1u << r)) != 0u) {
          zero_gprs[zero_gpr_count++] = static_cast<uint8_t>(r);
        }
      }
    }
    for (uint32_t zi = 0u; zi < zero_gpr_count; zi += 4u) {
      dst.put_str("    uint64 ");
      const uint32_t end = (zi + 4u < zero_gpr_count) ? (zi + 4u) : zero_gpr_count;
      for (uint32_t k = zi; k < end; ++k) {
        if (k > zi) dst.put_str(", ");
        dst.put_gpr(zero_gprs[k]);
        dst.put_str(" = 0");
      }
      dst.put_str(";\n");
      emitted_decl = true;
    }
    uint8_t zero_xmms[16];
    uint32_t zero_xmm_count = 0u;
    for (uint32_t x = 0u; x < 16u; ++x) {
      if ((xmm_used & (1u << x)) == 0u) continue;
      if ((keep_xmm_mask & (1u << x)) == 0u) continue;
      zero_xmms[zero_xmm_count++] = static_cast<uint8_t>(x);
    }
    for (uint32_t xi = 0u; xi < zero_xmm_count; xi += 4u) {
      dst.put_str("    uint64 ");
      const uint32_t end = (xi + 4u < zero_xmm_count) ? (xi + 4u) : zero_xmm_count;
      for (uint32_t k = xi; k < end; ++k) {
        if (k > xi) dst.put_str(", ");
        dst.put_xmm(zero_xmms[k]);
        dst.put_str(" = 0");
      }
      dst.put_str(";\n");
      emitted_decl = true;
    }
    if (is_main_fn && num_params == 1u) {
      dst.put_str("    (void)a2;\n");
      emitted_decl = true;
    }
    if (use_state_machine) {
      dst.put_str("    unsigned int __hex_state = 0u;\n");
      emitted_decl = true;
    }
    if (emitted_decl) {
      dst.put_char('\n');
    }
  };

  const uint32_t decl_start_off = tb.len;
  const uint32_t decl_start_line = tb.line_no;
  emit_local_decls(tb, uses_stack, needs_hex_cmp ? ((1u << kNumFlagVars) - 1u) : 0u, gpr_used, xmm_used);
  const uint32_t body_start_off = tb.len;
  const uint32_t body_start_line = tb.line_no;

  // Emit body statements.
  uint32_t indent = 1u;
  uint32_t open_ifs = 0u;
  uint32_t open_dos = 0u;
  bool last_was_return = false;
  bool prev_terminated = false;
  bool truncated_body = false;
  uint32_t truncated_at = insn_count;

  if (use_state_machine) {
    tb.put_str("    while (__hex_state != 0xFFFFFFFFu) {\n");
    tb.put_str("        switch (__hex_state) {\n");
    tb.put_str("        case 0u: /* entry 0x");
    tb.put_u64_hex(base_addr, true);
    tb.put_str(" */\n");
    indent = 3u;
  }

  for (uint32_t i = 0u; i < insn_count; ++i) {
    if (tb.len + 2048u >= tb.cap) {
      truncated_body = true;
      truncated_at = i;
      break;
    }

    if (use_state_machine) {
      if (i > 0u && idx_to_state[i] != 0xFFFFFFFFu) {
        if (!prev_terminated) {
          tb.put_indent(indent);
          tb.put_str("__hex_state = ");
          tb.put_u64_dec(idx_to_state[i]);
          tb.put_str("u; break;\n");
        }
        tb.put_indent(2u);
        tb.put_str("case ");
        tb.put_u64_dec(idx_to_state[i]);
        tb.put_str("u: /* block 0x");
        tb.put_u64_hex(insns[i].d.pc, true);
        tb.put_str(" */\n");
        prev_terminated = false;
      }
    } else {
      if (else_mid[i] && open_ifs > 0u) {
        tb.put_indent(indent - 1u);
        tb.put_str("} else {\n");
        last_was_return = false;
      }

      if (if_close[i] && open_ifs > 0u) {
        --open_ifs;
        --indent;
        tb.put_indent(indent);
        tb.put_str("}\n");
        last_was_return = false;
      }

      if (label_refs[i] > 0u) {
        tb.put_str("loc_");
        tb.put_u64_hex(insns[i].d.pc, true);
        tb.put_str(":\n");
        last_was_return = false;
      }

      if (do_open[i]) {
        tb.put_indent(indent);
        tb.put_str("do {\n");
        ++open_dos;
        ++indent;
        last_was_return = false;
      }
    }

    if (skip_insn[i]) {
      if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
        last_was_return = false;
      }
      continue;
    }
    if (fused_cmp[i] && sets_live_flags[i] == 0u) {
      // Folded into its single reader; no other reader can observe these flags.
      continue;
    }

    const GeneralInsn& gi = insns[i];
    const HexX86Decoded& d = gi.d;

    if (gi.is_raw) {
      tb.record_line(d.pc);
      tb.put_indent(indent);
      if (gi.is_trap) {
        tb.put_str(gi.raw_byte == 0xccu ? "__builtin_trap(); /* int3 */\n"
                   : gi.raw_byte == 0xf4u ? "__builtin_trap(); /* hlt */\n"
                                          : "__builtin_trap(); /* ud2 */\n");
      } else {
        // Unreachable: the decode loop never creates non-trap raw entries.
        clear_x86_last_output();
        return HEX_ERR_UNSUPPORTED;
      }
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_leave) {
      tb.record_line(d.pc);
      tb.put_indent(indent);
      tb.put_str("rsp = rbp; rbp = *(uint64*)(uintptr_t)rsp; rsp += 8;\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_xchg) {
      tb.record_line(d.pc);
      tb.put_indent(indent);
      // 32-bit xchg reads the low 32 bits and zero-extends both results (SDM: XCHG).
      const bool xchg32 = (d.op_size == 32u);
      tb.put_str("{ uint64 __t = ");
      if (xchg32) tb.put_str("(uint32)");
      tb.put_gpr(d.reg);
      tb.put_str("; ");
      tb.put_gpr(d.reg);
      tb.put_str(" = ");
      if (xchg32) tb.put_str("(uint32)");
      tb.put_gpr(d.rm);
      tb.put_str("; ");
      tb.put_gpr(d.rm);
      tb.put_str(" = ");
      if (xchg32) tb.put_str("(uint32)");
      tb.put_str("__t; }\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_flagop) {
      if ((sets_live_flags[i] & kFlCF) != 0u) {
        tb.put_indent(indent);
        tb.put_str(d.opcode == 0xf9u ? "__hex_cf = 1;\n"
                   : d.opcode == 0xf8u ? "__hex_cf = 0;\n"
                                       : "__hex_cf = (uint8)(__hex_cf ^ 1U);\n");
      } else if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
      }
      last_was_return = false;
      continue;
    }

    if (gi.is_popcnt) {
      // SDM POPCNT: dest = number of set bits in src (16-bit dest merges, 32-bit zero-extends);
      // ZF = (src == 0); CF, OF, SF, PF (and AF) are cleared.
      const uint8_t pw = d.op_size;
      const uint8_t live = sets_live_flags[i];
      tb.record_line(d.pc);
      tb.put_indent(indent);
      tb.put_str("{ uint64 __s = (uint64)(");
      emit_rm_read(tb, d, pw, globals, global_count);
      tb.put_str("); ");
      emit_gpr_write_prefix(tb, d.reg, pw);
      tb.put_str("(uint64)__builtin_popcountll(__s)");
      if (pw == 8u || pw == 16u || pw == 32u) {
        tb.put_str(");");
      } else {
        tb.put_str(";");
      }
      if ((live & kFlZF) != 0u) tb.put_str(" __hex_zf = (uint8)(__s == 0);");
      if ((live & kFlCF) != 0u) tb.put_str(" __hex_cf = 0;");
      if ((live & kFlOF) != 0u) tb.put_str(" __hex_of = 0;");
      if ((live & kFlSF) != 0u) tb.put_str(" __hex_sf = 0;");
      if ((live & kFlPF) != 0u) tb.put_str(" __hex_pf = 0;");
      tb.put_str(" }\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_bswap) {
      // SDM BSWAP: reverse the byte order; the 32-bit form zero-extends. No flags change.
      tb.record_line(d.pc);
      tb.put_indent(indent);
      tb.put_gpr(d.rm);
      if (d.op_size == 64u) {
        tb.put_str(" = (uint64)__builtin_bswap64(");
        tb.put_gpr(d.rm);
        tb.put_str(");\n");
      } else {
        tb.put_str(" = (uint64)__builtin_bswap32((uint32)");
        tb.put_gpr(d.rm);
        tb.put_str(");\n");
      }
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_strop) {
      // MOVS / STOS with DF = 0 (the SysV and Win64 ABIs require DF clear at entry, and CLD/STD
      // are not decoded, so DF cannot change inside the function). Each element is copied with
      // memmove/memcpy, so overlapping REP MOVS keeps the element-by-element hardware result.
      const bool is_movs = (d.opcode == 0xa4u || d.opcode == 0xa5u);
      const uint32_t n = static_cast<uint32_t>(d.op_size) / 8u;
      tb.record_line(d.pc);
      tb.put_indent(indent);
      if (gi.strop_rep) tb.put_str("while (rcx != 0) { ");
      if (is_movs) {
        tb.put_str("__builtin_memmove((void*)(uintptr_t)rdi, (const void*)(uintptr_t)rsi, ");
        tb.put_u64_dec(n);
        tb.put_str("); rsi += ");
        tb.put_u64_dec(n);
        tb.put_str("; ");
      } else {
        tb.put_str("{ uint");
        tb.put_u64_dec(d.op_size);
        tb.put_str(" __v = (uint");
        tb.put_u64_dec(d.op_size);
        tb.put_str(")rax; __builtin_memcpy((void*)(uintptr_t)rdi, &__v, ");
        tb.put_u64_dec(n);
        tb.put_str("); } ");
      }
      tb.put_str("rdi += ");
      tb.put_u64_dec(n);
      tb.put_str(";");
      if (gi.strop_rep) tb.put_str(" rcx -= 1; }");
      tb.put_str("\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (d.kind == HEX_X86_KIND_NOP) {
      if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
        last_was_return = false;
      }
      continue;
    }

    const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
    const uint8_t w = (d.op_size == 8u || d.op_size == 16u || d.op_size == 32u || d.op_size == 64u)
                          ? d.op_size
                          : 64u;

    tb.record_line(d.pc);
    prev_terminated = false;

    // RET
    if (d.kind == HEX_X86_KIND_RET) {
      tb.put_indent(indent);
      tb.put_str(is_main_fn ? "return (int)rax;\n" : "return rax;\n");
      last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
      prev_terminated = true;
      continue;
    }

    // PUSH
    if (d.kind == HEX_X86_KIND_PUSH) {
      const bool push16 = (d.op_size == 16u);
      const bool has_imm = (d.flags & HEX_X86_FLAG_HAS_IMM) != 0u;
      const bool has_mem = (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u;
      const uint8_t pw = push16 ? 16u : 64u;
      tb.put_indent(indent);
      // The operand is read before rsp is decremented: `push rsp` stores the old rsp, and
      // `push [rsp + x]` addresses memory with the old rsp (SDM: PUSH).
      if (push16 || (!has_imm && (has_mem || d.rm == 4u))) {
        tb.put_str(push16 ? "{ uint16 __v = " : "{ uint64 __v = ");
        if (has_imm) {
          tb.put_imm_u64(mask_imm_by_size(d.imm, pw));
        } else if (has_mem) {
          emit_rm_read(tb, d, pw, globals, global_count);
        } else {
          emit_gpr_read(tb, d.rm, pw);
        }
        tb.put_str(push16 ? "; rsp -= 2; *(uint16*)(uintptr_t)rsp = __v; }\n"
                          : "; rsp -= 8; *(uint64*)(uintptr_t)rsp = __v; }\n");
        last_was_return = false;
        continue;
      }
      tb.put_str("rsp -= 8; *(uint64*)(uintptr_t)rsp = ");
      if (has_imm) {
        tb.put_imm_u64(static_cast<uint64_t>(d.imm));
      } else if (has_mem) {
        emit_rm_read(tb, d, 64u, globals, global_count);
      } else if (d.rm < 16u) {
        tb.put_gpr(d.rm);
      } else {
        tb.put_str("0");
      }
      tb.put_str(";\n");
      last_was_return = false;
      continue;
    }

    // POP
    if (d.kind == HEX_X86_KIND_POP) {
      const bool pop16 = (d.op_size == 16u);
      tb.put_indent(indent);
      if (d.rm == 4u) {
        // pop rsp: the loaded value becomes rsp; the +8 increment is overwritten (SDM: POP ESP).
        tb.put_str(pop16 ? "rsp = (rsp & ~0xFFFFULL) | *(uint16*)(uintptr_t)rsp;\n"
                         : "rsp = *(uint64*)(uintptr_t)rsp;\n");
      } else {
        if (d.rm < 16u) {
          tb.put_gpr(d.rm);
          if (pop16) {
            tb.put_str(" = (");
            tb.put_gpr(d.rm);
            tb.put_str(" & ~0xFFFFULL) | *(uint16*)(uintptr_t)rsp; ");
          } else {
            tb.put_str(" = *(uint64*)(uintptr_t)rsp; ");
          }
        }
        tb.put_str(pop16 ? "rsp += 2;\n" : "rsp += 8;\n");
      }
      last_was_return = false;
      continue;
    }

    // CALL
    if (d.kind == HEX_X86_KIND_CALL) {
      tb.put_indent(indent);
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode == 0xe8u) {
        const bool is_self_call = (d.target == base_addr && is_self_sub);
        if (is_self_call || contains_u64(callees, callee_count, d.target)) {
          tb.put_str("rax = sub_");
          tb.put_u64_hex(d.target, true);
          tb.put_char('(');
          if (is_self_call) {
            emit_abi_exact_args(tb, abi_id, num_params);
          } else {
            emit_abi_call_args(tb, abi_id, true, gpr_used);
          }
          tb.put_str(");\n");
        } else {
          tb.put_str("rax = ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x");
          tb.put_u64_hex(d.target, true);
          tb.put_str("ULL)(");
          emit_abi_call_args(tb, abi_id, false, gpr_used);
          tb.put_str(");\n");
        }
      } else {
        tb.put_str("rax = ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)(");
        if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
          emit_rm_read(tb, d, 64u, globals, global_count);
        } else {
          tb.put_str("0");
        }
        tb.put_str("))(");
        emit_abi_call_args(tb, abi_id, false, gpr_used);
        tb.put_str(");\n");
      }
      last_was_return = false;
      continue;
    }

    // JMP
    if (d.kind == HEX_X86_KIND_JMP) {
      tb.put_indent(indent);
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        if (!use_state_machine && loop_ctrl[i] == 1u) {
          tb.put_str("break;\n");
          last_was_return = false;
        } else if (!use_state_machine && loop_ctrl[i] == 2u) {
          tb.put_str("continue;\n");
          last_was_return = false;
        } else if (target_idx[i] >= 0) {
          if (use_state_machine) {
            tb.put_str("__hex_state = ");
            tb.put_u64_dec(idx_to_state[target_idx[i]]);
            tb.put_str("u; break;\n");
            prev_terminated = true;
          } else {
            tb.put_str("goto loc_");
            tb.put_u64_hex(insns[target_idx[i]].d.pc, true);
            tb.put_str(";\n");
          }
          last_was_return = false;
        } else {
          const bool is_self_call = (d.target == base_addr && is_self_sub);
          if (is_self_call || contains_u64(callees, callee_count, d.target)) {
            tb.put_str(is_main_fn ? "return (int)sub_" : "return sub_");
            tb.put_u64_hex(d.target, true);
            tb.put_char('(');
            if (is_self_call) {
              emit_abi_exact_args(tb, abi_id, num_params);
            } else {
              emit_abi_call_args(tb, abi_id, true, gpr_used);
            }
            tb.put_str(");\n");
          } else {
            tb.put_str(is_main_fn ? "return (int)((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x"
                                  : "return ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x");
            tb.put_u64_hex(d.target, true);
            tb.put_str("ULL)(");
            emit_abi_call_args(tb, abi_id, false, gpr_used);
            tb.put_str(");\n");
          }
          last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
          prev_terminated = true;
        }
      } else {
        tb.put_str(is_main_fn ? "return (int)((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)("
                              : "return ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)(");
        if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
          emit_rm_read(tb, d, 64u, globals, global_count);
        } else {
          tb.put_str("0");
        }
        tb.put_str("))(");
        emit_abi_call_args(tb, abi_id, false, gpr_used);
        tb.put_str(");\n");
        last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
        prev_terminated = true;
      }
      continue;
    }

    // JCC
    if (d.kind == HEX_X86_KIND_JCC) {
      const uint8_t raw_cc = (d.opcode == 0x0fu) ? static_cast<uint8_t>(d.opcode2 & 0x0fu)
                                                 : static_cast<uint8_t>(d.opcode & 0x0fu);
      const uint8_t cc = jcc_inverted[i] ? static_cast<uint8_t>(raw_cc ^ 1u) : raw_cc;
      auto emit_jcc_cond = [&](uint8_t cond_cc) {
        if (fused_src_cmp[i] >= 0) {
          emit_fused_cmp_expr(tb, insns[fused_src_cmp[i]].d, cond_cc, globals, global_count);
        } else {
          emit_cc_expr(tb, cond_cc);
        }
      };
      if (!use_state_machine && if_open[i]) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(static_cast<uint8_t>(cc ^ 1u));
        tb.put_str(") {\n");
        ++open_ifs;
        ++indent;
      } else if (!use_state_machine && do_close[i] && open_dos > 0u) {
        --open_dos;
        --indent;
        tb.put_indent(indent);
        tb.put_str("} while (");
        emit_jcc_cond(cc);
        tb.put_str(");\n");
      } else if (!use_state_machine && loop_ctrl[i] == 1u) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        tb.put_str(") break;\n");
      } else if (!use_state_machine && loop_ctrl[i] == 2u) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        tb.put_str(") continue;\n");
      } else if (target_idx[i] >= 0) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        if (use_state_machine) {
          tb.put_str(") { __hex_state = ");
          tb.put_u64_dec(idx_to_state[target_idx[i]]);
          tb.put_str("u; break; }\n");
        } else {
          tb.put_str(") goto loc_");
          tb.put_u64_hex(insns[target_idx[i]].d.pc, true);
          tb.put_str(";\n");
        }
      } else {
        const bool is_self_call = (d.target == base_addr && is_self_sub);
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        if (is_self_call || contains_u64(callees, callee_count, d.target)) {
          tb.put_str(is_main_fn ? ") return (int)sub_" : ") return sub_");
          tb.put_u64_hex(d.target, true);
          tb.put_char('(');
          if (is_self_call) {
            emit_abi_exact_args(tb, abi_id, num_params);
          } else {
            emit_abi_call_args(tb, abi_id, true, gpr_used);
          }
          tb.put_str(");\n");
        } else {
          tb.put_str(is_main_fn ? ") return (int)((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x"
                                : ") return ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x");
          tb.put_u64_hex(d.target, true);
          tb.put_str("ULL)(");
          emit_abi_call_args(tb, abi_id, false, gpr_used);
          tb.put_str(");\n");
        }
      }
      last_was_return = false;
      continue;
    }

    // SSE2
    if (is_sse2_insn(d)) {
      tb.put_indent(indent);
      if (d.opcode2 == 0x57u || d.opcode2 == 0xefu) {
        // xorps / xorpd / pxor
        if (mod == 3u && d.reg == d.rm) {
          tb.put_xmm(d.reg);
          tb.put_str(" = 0;\n");
        } else {
          tb.put_xmm(d.reg);
          tb.put_str(" ^= ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x10u || d.opcode2 == 0x28u || d.opcode2 == 0x6fu) {
        // movups/movupd/movss/movsd/movaps/movapd/movdqa/movdqu load
        tb.put_xmm(d.reg);
        tb.put_str(" = ");
        if (mod == 3u) tb.put_xmm(d.rm);
        else emit_mem_deref(tb, d, (d.op_size == 32u) ? 32u : 64u, globals, global_count);
        tb.put_str(";\n");
      } else if (d.opcode2 == 0x11u || d.opcode2 == 0x29u || d.opcode2 == 0x7fu) {
        // store
        if (mod == 3u) {
          tb.put_xmm(d.rm);
          tb.put_str(" = ");
          tb.put_xmm(d.reg);
          tb.put_str(";\n");
        } else {
          const uint8_t sw = (d.op_size == 32u) ? 32u : 64u;
          emit_mem_deref(tb, d, sw, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(sw));
          tb.put_str(")");
          tb.put_xmm(d.reg);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x6eu) {
        // movd/movq xmm, r/m
        tb.put_xmm(d.reg);
        tb.put_str(" = ");
        emit_rm_read(tb, d, (d.op_size == 32u) ? 32u : 64u, globals, global_count);
        tb.put_str(";\n");
      } else if (d.opcode2 == 0x7eu) {
        if (gi.is_f3_movq != 0u) {
          tb.put_xmm(d.reg);
          tb.put_str(" = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(";\n");
        } else if (mod == 3u) {
          const uint8_t sw = (d.op_size == 32u) ? 32u : 64u;
          emit_gpr_write_prefix(tb, d.rm, sw);
          tb.put_xmm(d.reg);
          emit_gpr_write_suffix(tb, sw);
        } else {
          const uint8_t sw = (d.op_size == 32u) ? 32u : 64u;
          emit_mem_deref(tb, d, sw, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(sw));
          tb.put_str(")");
          tb.put_xmm(d.reg);
          tb.put_str(";\n");
        }
      }
      last_was_return = false;
      continue;
    }

    // CMOVcc
    if (is_cmovcc_insn(d)) {
      const uint8_t cc = static_cast<uint8_t>(d.opcode2 & 0x0fu);
      tb.put_indent(indent);
      tb.put_str("if (");
      if (fused_src_cmp[i] >= 0) {
        emit_fused_cmp_expr(tb, insns[fused_src_cmp[i]].d, cc, globals, global_count);
      } else {
        emit_cc_expr(tb, cc);
      }
      tb.put_str(") ");
      if (w == 32u) {
        // 32-bit CMOV zero-extends the destination even when the condition is false (SDM: CMOVcc).
        emit_gpr_write_prefix(tb, d.reg, w, true);
        emit_rm_read(tb, d, w, globals, global_count);
        tb.put_str("; else ");
        emit_gpr_write_prefix(tb, d.reg, w, true);
        emit_gpr_read(tb, d.reg, w);
        emit_gpr_write_suffix(tb, w, true);
      } else {
        emit_gpr_write_prefix(tb, d.reg, w, true);
        emit_rm_read(tb, d, w, globals, global_count);
        emit_gpr_write_suffix(tb, w, true);
      }
      last_was_return = false;
      continue;
    }

    // SETcc
    if (is_setcc_insn(d)) {
      const uint8_t cc = static_cast<uint8_t>(d.opcode2 & 0x0fu);
      auto emit_set_cond = [&]() {
        if (fused_src_cmp[i] >= 0) {
          emit_fused_cmp_expr(tb, insns[fused_src_cmp[i]].d, cc, globals, global_count);
        } else {
          emit_cc_expr(tb, cc);
        }
      };
      tb.put_indent(indent);
      if (mod == 3u) {
        const bool h8 = is_high8_reg(d, d.rm, 8u);
        emit_gpr_write_prefix(tb, d.rm, 8u, false, h8);
        emit_set_cond();
        tb.put_str(" ? 1U : 0U");
        emit_gpr_write_suffix(tb, 8u, false, h8);
      } else {
        emit_mem_deref(tb, d, 8u, globals, global_count);
        tb.put_str(" = (uint8)(");
        emit_set_cond();
        tb.put_str(" ? 1U : 0U);\n");
      }
      last_was_return = false;
      continue;
    }

    // CMP / TEST
    if (d.kind == HEX_X86_KIND_CMP) {
      if (!needs_hex_cmp || !sets_live_flags[i]) {
        last_was_return = false;
        continue;
      }
      if (!emit_alu_flagged(tb, indent, d, w, sets_live_flags[i], globals, global_count)) {
        clear_x86_last_output();
        return HEX_ERR_UNSUPPORTED;
      }
      last_was_return = false;
      continue;
    }

    // MOV
    if (d.kind == HEX_X86_KIND_MOV) {
      tb.put_indent(indent);
      if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
        const bool h8 = is_high8_reg(d, d.rm, w);
        emit_gpr_write_prefix(tb, d.rm, w, true, h8);
        tb.put_imm_u64(mask_imm_by_size(d.imm, w));
        emit_gpr_write_suffix(tb, w, true, h8);
      } else if (d.opcode == 0xc6u || d.opcode == 0xc7u) {
        if (mod == 3u) {
          const bool h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, true, h8);
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
          emit_gpr_write_suffix(tb, w, true, h8);
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")");
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
          tb.put_str(";\n");
        }
      } else if (d.opcode == 0x88u || d.opcode == 0x89u) {
        const bool src_h8 = is_high8_reg(d, d.reg, w);
        if (mod == 3u) {
          const bool dst_h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, true, dst_h8);
          emit_gpr_read(tb, d.reg, w, src_h8);
          emit_gpr_write_suffix(tb, w, true, dst_h8);
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = ");
          emit_gpr_read(tb, d.reg, w, src_h8);
          tb.put_str(";\n");
        }
      } else if (d.opcode == 0x8au || d.opcode == 0x8bu) {
        const bool dst_h8 = is_high8_reg(d, d.reg, w);
        emit_gpr_write_prefix(tb, d.reg, w, true, dst_h8);
        emit_rm_read(tb, d, w, globals, global_count);
        emit_gpr_write_suffix(tb, w, true, dst_h8);
      } else {
        tb.put_str("/* mov */\n");
      }
      last_was_return = false;
      continue;
    }

    // MOVZX
    if (d.kind == HEX_X86_KIND_MOVZX) {
      const uint8_t src_w = (d.opcode2 == 0xb6u) ? 8u : 16u;
      tb.put_indent(indent);
      emit_gpr_write_prefix(tb, d.reg, w, true);
      emit_rm_read(tb, d, src_w, globals, global_count);
      emit_gpr_write_suffix(tb, w, true);
      last_was_return = false;
      continue;
    }

    // MOVSX / MOVSXD / CDQE / CDQ / CQO
    if (d.kind == HEX_X86_KIND_MOVSX) {
      tb.put_indent(indent);
      if (d.opcode == 0x98u) {
        if (w == 64u) {
          tb.put_str("rax = (uint64)(int64)(int32)rax;\n");
        } else if (w == 32u) {
          tb.put_str("rax = (uint32)(int32)(int16)rax;\n");
        } else {
          tb.put_str("rax = (rax & ~0xFFFFULL) | (uint16)(int16)(int8)rax;\n");
        }
      } else if (d.opcode == 0x99u) {
        if (w == 64u) {
          tb.put_str("rdx = ((int64)rax < 0) ? ~0ULL : 0ULL;\n");
        } else if (w == 32u) {
          tb.put_str("rdx = ((int32)rax < 0) ? 0xFFFFFFFFULL : 0ULL;\n");
        } else {
          tb.put_str("rdx = (rdx & ~0xFFFFULL) | (((int16)rax < 0) ? 0xFFFFULL : 0ULL);\n");
        }
      } else {
        const uint8_t src_w = (d.opcode == 0x63u) ? ((w == 64u) ? 32u : w)
                                                  : ((d.opcode2 == 0xbeu) ? 8u : 16u);
        emit_gpr_write_prefix(tb, d.reg, w);
        tb.put_str("(uint64)(int64)(");
        tb.put_str(width_to_int_type(src_w));
        tb.put_str(")(");
        emit_rm_read(tb, d, src_w, globals, global_count);
        tb.put_char(')');
        emit_gpr_write_suffix(tb, w);
      }
      last_was_return = false;
      continue;
    }

    // LEA
    if (d.kind == HEX_X86_KIND_LEA) {
      tb.put_indent(indent);
      emit_gpr_write_prefix(tb, d.reg, w);
      emit_mem_addr_expr(tb, d, globals, global_count);
      emit_gpr_write_suffix(tb, w);
      last_was_return = false;
      continue;
    }

    // MUL / IMUL
    if (d.kind == HEX_X86_KIND_MUL) {
      const uint8_t mul_fl = static_cast<uint8_t>(sets_live_flags[i] & (kFlCF | kFlOF));
      const bool mul_one_op = (d.opcode == 0xf6u || d.opcode == 0xf7u);
      if (mul_fl != 0u && !mul_one_op) {
        // Capture both factors before the destination is overwritten.
        tb.put_indent(indent);
        tb.put_str("__hex_fa = (uint64)(");
        if (d.opcode == 0x0fu) {
          emit_gpr_read(tb, d.reg, w);
        } else {
          emit_rm_read(tb, d, w, globals, global_count);
        }
        tb.put_str("); __hex_fb = (uint64)(");
        if (d.opcode == 0x0fu) {
          emit_rm_read(tb, d, w, globals, global_count);
        } else {
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
        }
        tb.put_str(");\n");
      }
      tb.put_indent(indent);
      if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const bool is_signed_mul = (grp != 4u);
        if (w == 8u) {
          if (!is_signed_mul) {
            tb.put_str("{ uint16 __p = (uint16)((uint16)(uint8)rax * (uint16)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str(")); rax = (rax & ~0xFFFFULL) | (uint64)__p; }\n");
          } else {
            tb.put_str("{ int16 __p = (int16)((int16)(int8)rax * (int16)(int8)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str(")); rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__p; }\n");
          }
        } else if (w == 16u) {
          if (!is_signed_mul) {
            tb.put_str("{ uint32 __p = (uint32)(uint16)rax * (uint32)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__p; rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)(__p >> 16); }\n");
          } else {
            tb.put_str("{ int32 __p = (int32)(int16)rax * (int32)(int16)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__p; rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)((uint32)__p >> 16); }\n");
          }
        } else if (w == 32u) {
          if (!is_signed_mul) {
            tb.put_str("{ uint64 __p = (uint64)(uint32)rax * (uint64)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); rax = (uint32)__p; rdx = (uint32)(__p >> 32); }\n");
          } else {
            tb.put_str("{ int64 __p = (int64)(int32)rax * (int64)(int32)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); rax = (uint32)__p; rdx = (uint32)((uint64)__p >> 32); }\n");
          }
        } else {
          tb.put_str("{ uint64 __a = rax, __b = (uint64)(");
          emit_rm_read(tb, d, 64u, globals, global_count);
          tb.put_str("); uint64 __al = __a & 0xFFFFFFFFULL, __ah = __a >> 32, __bl = __b & 0xFFFFFFFFULL, __bh = __b >> 32; "
                     "uint64 __p0 = __al * __bl, __p1 = __al * __bh, __p2 = __ah * __bl, __p3 = __ah * __bh; "
                     "uint64 __cy = ((__p0 >> 32) + (__p1 & 0xFFFFFFFFULL) + (__p2 & 0xFFFFFFFFULL)) >> 32; "
                     "rax = __a * __b; rdx = __p3 + (__p1 >> 32) + (__p2 >> 32) + __cy");
          if (is_signed_mul) {
            tb.put_str(" - (((int64)__a < 0) ? __b : 0ULL) - (((int64)__b < 0) ? __a : 0ULL)");
          }
          tb.put_str("; }\n");
        }
      } else if (d.opcode == 0x0fu && d.opcode2 == 0xafu) {
        // 16-bit factors are widened to uint32 first: (uint16)a * (uint16)b would be an int
        // multiplication after C integer promotion and can overflow (undefined behavior).
        const char* widen = (w < 32u) ? "(uint32)" : "";
        emit_gpr_write_prefix(tb, d.reg, w, true);
        tb.put_str(widen);
        emit_gpr_read(tb, d.reg, w);
        tb.put_str(" * ");
        tb.put_str(widen);
        emit_rm_read(tb, d, w, globals, global_count);
        emit_gpr_write_suffix(tb, w, true);
      } else {
        const char* widen = (w < 32u) ? "(uint32)" : "";
        emit_gpr_write_prefix(tb, d.reg, w, true);
        tb.put_str(widen);
        emit_rm_read(tb, d, w, globals, global_count);
        tb.put_str(" * ");
        tb.put_imm_u64(mask_imm_by_size(d.imm, w));
        if (w < 32u) tb.put_char('U');
        emit_gpr_write_suffix(tb, w, true);
      }
      if (mul_fl != 0u) {
        // CF = OF = 1 when the full product does not fit the destination (SDM MUL/IMUL);
        // ZF/SF/PF are undefined and rejected by the flag dataflow if read.
        tb.put_indent(indent);
        tb.put_str("__hex_cf = __hex_of = (uint8)(");
        const bool is_signed_mul = !(mul_one_op && ((d.modrm >> 3u) & 7u) == 4u);
        if (mul_one_op) {
          if (!is_signed_mul) {
            if (w == 8u) tb.put_str("((rax >> 8) & 0xFFU) != 0");
            else if (w == 16u) tb.put_str("(uint16)rdx != 0");
            else if (w == 32u) tb.put_str("(uint32)rdx != 0");
            else tb.put_str("rdx != 0");
          } else {
            if (w == 8u) tb.put_str("(uint8)(rax >> 8) != (uint8)((int8)(uint8)rax >> 7)");
            else if (w == 16u) tb.put_str("(uint16)rdx != (uint16)((int16)(uint16)rax >> 15)");
            else if (w == 32u) tb.put_str("(uint32)rdx != (uint32)((int32)(uint32)rax >> 31)");
            else tb.put_str("rdx != (uint64)((int64)rax >> 63)");
          }
        } else if (w == 64u) {
          tb.put_str("((__int128)(int64)__hex_fa * (__int128)(int64)__hex_fb) != (__int128)(int64)(__hex_fa * __hex_fb)");
        } else {
          tb.put_str("(int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")__hex_fa * (int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")__hex_fb != (int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")(__hex_fa * __hex_fb)");
        }
        tb.put_str(");\n");
      }
      last_was_return = false;
      continue;
    }

    // ALU (add, sub, and, or, xor, adc, sbb, shifts, inc, dec, neg, not, div, idiv)
    if (d.kind == HEX_X86_KIND_ALU) {
      if (sets_live_flags[i] != 0u || alu_needs_carry_in(d)) {
        // Explicit result + flag computation (and the CF input of adc/sbb/rcl/rcr).
        if (is_shift_group2(d)) {
          emit_shift_flagged(tb, indent, d, w, sets_live_flags[i], globals, global_count);
        } else if (!emit_alu_flagged(tb, indent, d, w, sets_live_flags[i], globals, global_count)) {
          clear_x86_last_output();
          return HEX_ERR_UNSUPPORTED;
        }
        last_was_return = false;
        continue;
      }
      uint8_t flag_reg = kRegNone;
      bool flag_from_mem = false;
      tb.put_indent(indent);

      if (d.opcode < 0x40u) {
        const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
        const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
        const char* op_s = alu_binop_str(grp);
        if (sub == 0u || sub == 1u) {
          const bool reg_h8 = is_high8_reg(d, d.reg, w);
          if (mod == 3u) {
            const bool rm_h8 = is_high8_reg(d, d.rm, w);
            if (grp == 6u && d.reg == d.rm) {
              emit_gpr_write_prefix(tb, d.rm, w, true, rm_h8);
              tb.put_str("0");
              emit_gpr_write_suffix(tb, w, true, rm_h8);
            } else {
              emit_gpr_write_prefix(tb, d.rm, w, true, rm_h8);
              emit_gpr_read(tb, d.rm, w, rm_h8);
              tb.put_char(' ');
              tb.put_str(op_s);
              tb.put_char(' ');
              emit_gpr_read(tb, d.reg, w, reg_h8);
              emit_gpr_write_suffix(tb, w, true, rm_h8);
            }
            flag_reg = d.rm;
          } else {
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_str(" = (");
            tb.put_str(width_to_uint_type(w));
            tb.put_str(")(");
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_char(' ');
            tb.put_str(op_s);
            tb.put_char(' ');
            emit_gpr_read(tb, d.reg, w, reg_h8);
            tb.put_str(");\n");
            flag_from_mem = true;
          }
        } else if (sub == 2u || sub == 3u) {
          const bool reg_h8 = is_high8_reg(d, d.reg, w);
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            emit_gpr_write_prefix(tb, d.reg, w, true, reg_h8);
            tb.put_str("0");
            emit_gpr_write_suffix(tb, w, true, reg_h8);
          } else {
            emit_gpr_write_prefix(tb, d.reg, w, true, reg_h8);
            emit_gpr_read(tb, d.reg, w, reg_h8);
            tb.put_char(' ');
            tb.put_str(op_s);
            tb.put_char(' ');
            emit_rm_read(tb, d, w, globals, global_count);
            emit_gpr_write_suffix(tb, w, true, reg_h8);
          }
          flag_reg = d.reg;
        } else {
          emit_gpr_write_prefix(tb, 0u, w, true);
          emit_gpr_read(tb, 0u, w);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_char(' ');
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
          emit_gpr_write_suffix(tb, w, true);
          flag_reg = 0u;
        }
      } else if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const char* op_s = alu_binop_str(grp);
        const uint64_t iv = mask_imm_by_size(d.imm, w);
        if (mod == 3u) {
          const bool rm_h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, true, rm_h8);
          emit_gpr_read(tb, d.rm, w, rm_h8);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_char(' ');
          tb.put_imm_u64(iv);
          emit_gpr_write_suffix(tb, w, true, rm_h8);
          flag_reg = d.rm;
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")(");
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_char(' ');
          tb.put_imm_u64(iv);
          tb.put_str(");\n");
          flag_from_mem = true;
        }
      } else if (d.opcode == 0xc0u || d.opcode == 0xc1u ||
                 (d.opcode >= 0xd0u && d.opcode <= 0xd3u)) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const bool by_cl = (d.opcode == 0xd2u || d.opcode == 0xd3u);
        const uint32_t shift_mask = (w == 64u) ? 63u : 31u;
        const uint32_t imm_cnt = static_cast<uint32_t>(d.imm) & shift_mask;
        auto emit_shift_rhs = [&]() {
          if (grp == 7u) {
            // sar (arithmetic right shift)
            tb.put_str("((");
            tb.put_str(width_to_int_type(w));
            tb.put_str(")(");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str(") >> ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(shift_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(imm_cnt);
            }
            tb.put_char(')');
          } else if (grp == 0u || grp == 1u || grp == 2u || grp == 3u) {
            // rol / ror / rcl / rcr
            const bool is_left = (grp == 0u || grp == 2u);
            const uint32_t rot_bits = w;
            const uint32_t rot_mask = w - 1u;
            const uint32_t rot_imm = static_cast<uint32_t>(d.imm) & rot_mask;
            tb.put_str("(((");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str(is_left ? ") << " : ") >> ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(rot_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(rot_imm);
            }
            tb.put_str(") | ((");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str(is_left ? ") >> ((" : ") << ((");
            tb.put_u64_dec(rot_bits);
            tb.put_str(" - ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(rot_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(rot_imm);
            }
            tb.put_str(") & ");
            tb.put_u64_dec(rot_mask);
            tb.put_str(")))");
          } else {
            // shl (4) / shr (5). 8/16-bit operands are widened to uint32 so that the C shift
            // is never a signed int shift after integer promotion (count is at most 31).
            tb.put_char('(');
            if (w < 32u) tb.put_str("(uint32)");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str((grp == 4u) ? " << " : " >> ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(shift_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(imm_cnt);
            }
            tb.put_char(')');
          }
        };
        if (mod == 3u) {
          const bool rm_h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, false, rm_h8);
          emit_shift_rhs();
          emit_gpr_write_suffix(tb, w, false, rm_h8);
          flag_reg = d.rm;
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")");
          emit_shift_rhs();
          tb.put_str(";\n");
          flag_from_mem = true;
        }
      } else if (d.opcode == 0xffu) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const char* op_s = (grp == 0u) ? "+" : "-";
        if (mod == 3u) {
          emit_gpr_write_prefix(tb, d.rm, w, true);
          emit_gpr_read(tb, d.rm, w);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_str(" 1");
          emit_gpr_write_suffix(tb, w, true);
          flag_reg = d.rm;
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")(");
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_str(" 1);\n");
          flag_from_mem = true;
        }
      } else if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        if (grp == 2u || grp == 3u) {
          // not (2) / neg (3)
          if (mod == 3u) {
            const bool rm_h8 = is_high8_reg(d, d.rm, w);
            emit_gpr_write_prefix(tb, d.rm, w, false, rm_h8);
            if (grp == 2u) {
              tb.put_str("~(");
              emit_gpr_read(tb, d.rm, w, rm_h8);
              tb.put_char(')');
            } else {
              tb.put_str("0ULL - (uint64)(");
              emit_gpr_read(tb, d.rm, w, rm_h8);
              tb.put_char(')');
            }
            emit_gpr_write_suffix(tb, w, false, rm_h8);
            if (grp == 3u) flag_reg = d.rm;
          } else {
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_str(" = (");
            tb.put_str(width_to_uint_type(w));
            tb.put_str(")(");
            tb.put_str(grp == 2u ? "~(" : "0ULL - (uint64)(");
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_str("));\n");
            if (grp == 3u) flag_from_mem = true;
          }
        } else if (grp == 6u) {
          // div r/m. #DE (divide error) when the divisor is 0 or the quotient does not fit
          // the destination (Intel SDM DIV); modeled as a trap, never as "skip".
          if (w == 8u) {
            tb.put_str("{ uint32 __d = (uint32)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str("); uint32 __n = (uint32)(uint16)rax; if (__d == 0 || __n / __d > 0xFFU) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint8)(__n / __d) | ((uint64)(uint8)(__n % __d) << 8); }\n");
          } else if (w == 16u) {
            tb.put_str("{ uint32 __d = (uint32)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); uint32 __n = (((uint32)(uint16)rdx) << 16) | (uint32)(uint16)rax; "
                       "if (__d == 0 || __n / __d > 0xFFFFU) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint16)(__n / __d); rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)(__n % __d); }\n");
          } else if (w == 32u) {
            tb.put_str("{ uint64 __d = (uint64)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); uint64 __n = (((uint64)(uint32)rdx) << 32) | (uint64)(uint32)rax; "
                       "if (__d == 0 || __n / __d > 0xFFFFFFFFULL) __builtin_trap(); "
                       "rax = (uint32)(__n / __d); rdx = (uint32)(__n % __d); }\n");
          } else {
            tb.put_str("{ uint64 __d = (uint64)(");
            emit_rm_read(tb, d, 64u, globals, global_count);
            tb.put_str("); if (__d == 0 || rdx >= __d) __builtin_trap(); "
                       "unsigned __int128 __n = (((unsigned __int128)rdx) << 64) | (unsigned __int128)rax; "
                       "rax = (uint64)(__n / __d); rdx = (uint64)(__n % __d); }\n");
          }
        } else if (grp == 7u) {
          // idiv r/m. #DE when the divisor is 0 or the signed quotient is out of range
          // (including MIN / -1). The division is done in a wider type so C never overflows.
          if (w == 8u) {
            tb.put_str("{ int64 __d = (int64)(int8)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str("); int64 __n = (int64)(int16)(uint16)rax; if (__d == 0) __builtin_trap(); "
                       "int64 __q = __n / __d, __r = __n % __d; if (__q < -128 || __q > 127) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint8)__q | ((uint64)(uint8)__r << 8); }\n");
          } else if (w == 16u) {
            tb.put_str("{ int64 __d = (int64)(int16)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); int64 __n = (int64)(int32)((((uint32)(uint16)rdx) << 16) | (uint32)(uint16)rax); "
                       "if (__d == 0) __builtin_trap(); "
                       "int64 __q = __n / __d, __r = __n % __d; if (__q < -32768 || __q > 32767) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__q; rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)__r; }\n");
          } else if (w == 32u) {
            tb.put_str("{ __int128 __d = (__int128)(int32)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); __int128 __n = (__int128)(int64)((((uint64)(uint32)rdx) << 32) | (uint64)(uint32)rax); "
                       "if (__d == 0) __builtin_trap(); "
                       "__int128 __q = __n / __d, __r = __n % __d; "
                       "if (__q < -(__int128)0x80000000LL || __q > (__int128)0x7FFFFFFFLL) __builtin_trap(); "
                       "rax = (uint32)(int32)__q; rdx = (uint32)(int32)__r; }\n");
          } else {
            tb.put_str("{ int64 __d = (int64)(");
            emit_rm_read(tb, d, 64u, globals, global_count);
            tb.put_str("); __int128 __n = (__int128)((((unsigned __int128)rdx) << 64) | (unsigned __int128)rax); "
                       "if (__d == 0 || (__d == -1 && __n == (__int128)((unsigned __int128)1 << 127))) __builtin_trap(); "
                       "__int128 __q = __n / __d, __r = __n % __d; "
                       "if (__q < (__int128)(-0x7FFFFFFFFFFFFFFFLL - 1) || __q > (__int128)0x7FFFFFFFFFFFFFFFLL) __builtin_trap(); "
                       "rax = (uint64)(int64)__q; rdx = (uint64)(int64)__r; }\n");
          }
        } else {
          clear_x86_last_output();
          return HEX_ERR_UNSUPPORTED;
        }
      } else {
        // Decoded ALU form without an emitter: never drop its effects silently.
        clear_x86_last_output();
        return HEX_ERR_UNSUPPORTED;
      }

      (void)flag_reg;
      (void)flag_from_mem;
      last_was_return = false;
      continue;
    }

    // Any other decoded instruction has no modeled semantics: fail closed instead of
    // emitting a comment that silently drops its register, memory and flag effects.
    clear_x86_last_output();
    return HEX_ERR_UNSUPPORTED;
  }

  if (truncated_body) {
    // The text budget ran out before every instruction was emitted. A shortened body would
    // silently drop the effects of the remaining instructions: fail closed.
    clear_x86_last_output();
    return HEX_ERR_RESOURCE_LIMIT;
  }

  if (use_state_machine) {
    if (truncated_body) {
      tb.put_indent(indent);
      tb.put_str("/* x86_64 output truncated at buffer limit */\n");
      prev_terminated = false;
    }
    if (!prev_terminated) {
      tb.put_indent(indent);
      tb.put_str("__hex_state = 0xFFFFFFFFu; break;\n");
    }
    tb.put_str("        default:\n");
    tb.put_str("            __hex_state = 0xFFFFFFFFu;\n");
    tb.put_str("            break;\n");
    tb.put_str("        }\n");
    tb.put_str("    }\n");
    tb.put_str(is_main_fn ? "    return (int)rax;\n" : "    return rax;\n");
    tb.put_str("}\n");
  } else {
    // Close any still-open structured blocks cleanly.
    while (open_ifs > 0u) {
      --open_ifs;
      --indent;
      tb.put_indent(indent);
      tb.put_str("}\n");
      last_was_return = false;
    }
    while (open_dos > 0u) {
      --open_dos;
      --indent;
      tb.put_indent(indent);
      tb.put_str("} while (0);\n");
      last_was_return = false;
    }
    if (truncated_body) {
      tb.put_str("    /* x86_64 output truncated at buffer limit */\n");
      for (uint32_t k = truncated_at; k < insn_count; ++k) {
        if (label_refs[k] > 0u) {
          tb.put_str("loc_");
          tb.put_u64_hex(insns[k].d.pc, true);
          tb.put_str(": (void)0;\n");
        }
      }
      last_was_return = false;
    }
    if (!last_was_return) {
      tb.put_str(is_main_fn ? "    return (int)rax;\n" : "    return rax;\n");
    }
    tb.put_str("}\n");
  }

  if (tb.overflow || tb.len == 0u) {
    clear_x86_last_output();
    return HEX_ERR_OOM;
  }
  if (tb.lm_overflow) {
    // An incomplete line map would point the UI at wrong or missing addresses: fail closed.
    clear_x86_last_output();
    return HEX_ERR_RESOURCE_LIMIT;
  }

  // Post-body dead local declaration pruning: omit unused zero-init / stack / cmp locals
  // in-place and adjust body linemap entries by delta_lines.
  if (tb.len > body_start_off && body_start_off >= decl_start_off) {
    uint32_t used_hex_cmp = 0u;
    bool used_hex_stack = false;
    uint32_t used_gpr_mask = 0u;
    uint32_t used_xmm_mask = 0u;
    scan_body_used_locals(tb.data, body_start_off, tb.len,
                          used_hex_cmp, used_hex_stack, used_gpr_mask, used_xmm_mask);
    if (uses_stack) {
      if ((used_gpr_mask & (1u << 5u)) != 0u) {
        used_gpr_mask |= (1u << 4u);
      }
      if ((used_gpr_mask & (1u << 4u)) != 0u) {
        used_hex_stack = true;
      }
    }
    const bool keep_stack = uses_stack && used_hex_stack;
    const uint32_t keep_cmp = needs_hex_cmp ? used_hex_cmp : 0u;

    char pruned_decl[2048];
    pruned_decl[0] = '\0';
    GenTextBuf decl_tb{pruned_decl, sizeof(pruned_decl), 0u, 1u, false, nullptr, 0u, 0u};
    emit_local_decls(decl_tb, keep_stack, keep_cmp, used_gpr_mask, used_xmm_mask);

    const uint32_t old_decl_len = body_start_off - decl_start_off;
    const uint32_t new_decl_len = decl_tb.len;
    const uint32_t old_decl_lines = body_start_line - decl_start_line;
    const uint32_t new_decl_lines = decl_tb.line_no - 1u;
    if (!decl_tb.overflow && new_decl_len < old_decl_len && new_decl_lines <= old_decl_lines) {
      const uint32_t body_len = tb.len - body_start_off;
      for (uint32_t k = 0u; k < new_decl_len; ++k) {
        tb.data[decl_start_off + k] = pruned_decl[k];
      }
      const uint32_t new_body_off = decl_start_off + new_decl_len;
      for (uint32_t k = 0u; k < body_len; ++k) {
        tb.data[new_body_off + k] = tb.data[body_start_off + k];
      }
      tb.len = new_body_off + body_len;
      tb.data[tb.len] = '\0';

      const uint32_t delta_lines = old_decl_lines - new_decl_lines;
      if (delta_lines > 0u) {
        for (uint32_t k = 0u; k < tb.lm_count; ++k) {
          if (tb.lm[k].line_no >= body_start_line) {
            tb.lm[k].line_no -= delta_lines;
          }
        }
        tb.line_no -= delta_lines;
      }
    }
  }

  g_x86_last_text = tb.data;
  g_x86_last_text_len = tb.len;
  g_x86_last_linemap = tb.lm;
  g_x86_last_linemap_count = tb.lm_count;
  return HEX_OK;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_engine_decompile_x86_64")
HexStatus hex_engine_decompile_x86_64(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t abi_id,
    uint32_t emit_flags) {
  clear_x86_last_output();

  if (bytes == nullptr || byte_len == 0u) return HEX_ERR_INVALID_ARG;
  if (func_name_len > 0u && func_name_utf8 == nullptr) return HEX_ERR_INVALID_ARG;
  if (abi_id != HEX_X86_ABI_SYSV_AMD64 && abi_id != HEX_X86_ABI_MICROSOFT_X64) {
    return HEX_ERR_INVALID_ARG;
  }
  if (byte_len > kMaxGeneralX86Bytes) return HEX_ERR_UNSUPPORTED;

  // Copy & sanitize function name to stack so it is never aliased with any arena
  // and never collides with C11 keywords or x86-64 register names on either emitter path.
  char local_name[256];
  uint32_t local_name_len = 0u;
  if (func_name_utf8 != nullptr && func_name_len > 0u) {
    local_name_len = sanitize_func_name(
        func_name_utf8, func_name_len, base_addr, local_name, sizeof(local_name));
  }

  auto apply_x86_user_ctx = [&]() {
    g_x86_last_user_ctx_applied = false;
    if (!g_x86_last_text || g_x86_last_text_len == 0u) return;
    const auto& uctx = hex::decompiler::active_user_decompile_context();
    if (!hex::decompiler::user_context_is_active(uctx)) return;
    char* shared_buf = hex::decompiler::user_context_shared_out_buf();
    uint32_t applied_len = 0u;
    if (hex::decompiler::apply_user_context_to_text(
            uctx, g_x86_last_text, g_x86_last_text_len, g_x86_last_linemap, g_x86_last_linemap_count,
            shared_buf, hex::decompiler::kUserContextOutBufCap,
            &applied_len) == HEX_OK) {
      g_x86_last_text = shared_buf;
      g_x86_last_text_len = applied_len;
      g_x86_last_user_ctx_applied = true;
    }
  };

  // Fast path: strict structured C emitter for small clean functions (preserves 100% compatibility).
  if (byte_len <= kMaxX86Bytes) {
    const HexStatus strict_st = try_emit_x86_64_strict(
        bytes, byte_len, base_addr, local_name, local_name_len, abi_id, emit_flags);
    if (strict_st == HEX_OK) {
      apply_x86_user_ctx();
      return HEX_OK;
    }
  }

  // General fallback: handles modeled x86-64 instructions up to 32 KiB / 4,096 insns.
  // Fails closed with HEX_ERR_UNSUPPORTED on unmodeled encodings (e.g., AVX/FMA/EVEX/x87/string ops).
  clear_x86_last_output();
  const HexStatus gen_st = try_emit_x86_64_general(
      bytes, byte_len, base_addr, local_name, local_name_len, abi_id);
  if (gen_st == HEX_OK) apply_x86_user_ctx();
  return gen_st;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_text_ptr")
const char* hex_x86_64_decomp_get_text_ptr(void) {
  return g_x86_last_text;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_text_len")
uint32_t hex_x86_64_decomp_get_text_len(void) {
  return g_x86_last_text_len;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_linemap_ptr")
const HexLineMapEntry* hex_x86_64_decomp_get_linemap_ptr(void) {
  return g_x86_last_linemap;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_linemap_count")
uint32_t hex_x86_64_decomp_get_linemap_count(void) {
  return g_x86_last_linemap_count;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_was_user_ctx_applied")
uint32_t hex_x86_64_decomp_was_user_ctx_applied(void) {
  return g_x86_last_user_ctx_applied ? 1u : 0u;
}

}  // extern "C"
