#include "hex_deobf.hpp"

#include <limits.h>

namespace {

static constexpr HexArm64EmuFault kFaultUninitRead = HEX_ARM64_FAULT_MEM_OOB;

struct EmuInitShadow {
  const HexArm64EmuState* key = nullptr;
  uint32_t gpr_init_mask = 0u;
  bool nzcv_known = false;
  uint64_t shadow_x[31] = {};
  uint32_t shadow_nzcv = 0u;
  uint8_t shadow_stack[HEX_ARM64_EMU_STACK_SIZE] = {};
  uint8_t stack_init[HEX_ARM64_EMU_STACK_SIZE / 8u] = {};
};

static constexpr uint32_t kShadowSlots = 16u;
EmuInitShadow g_shadows[kShadowSlots];
uint32_t g_shadow_next = 0u;

EmuInitShadow* find_shadow(const HexArm64EmuState* s) {
  for (uint32_t i = 0u; i < kShadowSlots; ++i) {
    if (g_shadows[i].key == s) return &g_shadows[i];
  }
  return nullptr;
}

EmuInitShadow* alloc_shadow(const HexArm64EmuState* s) {
  EmuInitShadow* slot = find_shadow(s);
  if (slot == nullptr) {
    slot = &g_shadows[g_shadow_next % kShadowSlots];
    ++g_shadow_next;
  }
  slot->key = s;
  slot->gpr_init_mask = (1u << 30) | (1u << 31);  // LR (x30) and SP initialized at entry
  slot->nzcv_known = false;
  for (uint32_t i = 0u; i < 31u; ++i) slot->shadow_x[i] = 0ULL;
  slot->shadow_x[30] = HEX_ARM64_EMU_SENTINEL_LR;
  slot->shadow_nzcv = 0u;
  for (uint32_t i = 0u; i < HEX_ARM64_EMU_STACK_SIZE; ++i) {
    slot->shadow_stack[i] = 0u;
  }
  for (uint32_t i = 0u; i < (HEX_ARM64_EMU_STACK_SIZE / 8u); ++i) {
    slot->stack_init[i] = 0u;
  }
  return slot;
}

// Detect direct external writes to state->x[i] or state->nzcv made after hex_arm64_emu_init.
void sync_external_writes(const HexArm64EmuState* s, EmuInitShadow* sh) {
  for (uint32_t i = 0u; i < 31u; ++i) {
    if (s->x[i] != sh->shadow_x[i]) {
      sh->shadow_x[i] = s->x[i];
      sh->gpr_init_mask |= (1u << i);
    }
  }
  if (s->nzcv != sh->shadow_nzcv) {
    sh->shadow_nzcv = s->nzcv;
    sh->nzcv_known = true;
  }
  for (uint32_t i = 0u; i < HEX_ARM64_EMU_STACK_SIZE; ++i) {
    if (s->stack[i] != sh->shadow_stack[i]) {
      sh->shadow_stack[i] = s->stack[i];
      sh->stack_init[i >> 3u] |= static_cast<uint8_t>(1u << (i & 7u));
    }
  }
}

inline int64_t sign_extend(uint64_t val, uint32_t bits) {
  const uint32_t shift = 64u - bits;
  return static_cast<int64_t>(val << shift) >> shift;
}

inline uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

inline uint64_t read_le_bytes(const uint8_t* p, uint32_t width) {
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < width; ++i) {
    v |= static_cast<uint64_t>(p[i]) << (i * 8u);
  }
  return v;
}

inline void write_le_bytes(uint8_t* p, uint32_t width, uint64_t v) {
  for (uint32_t i = 0u; i < width; ++i) {
    p[i] = static_cast<uint8_t>((v >> (i * 8u)) & 0xFFULL);
  }
}

inline bool read_gpr(const HexArm64EmuState* s, const EmuInitShadow* sh,
                     uint32_t reg, bool sp_mode, bool is64, uint64_t& out) {
  uint64_t v = 0ULL;
  if (reg == 31u) {
    if (!sp_mode) {
      out = 0ULL;
      return true;
    }
    if (((sh->gpr_init_mask >> 31u) & 1u) == 0u) return false;
    v = s->sp;
  } else {
    if (((sh->gpr_init_mask >> reg) & 1u) == 0u) return false;
    v = s->x[reg];
  }
  out = is64 ? v : (v & 0xFFFFFFFFULL);
  return true;
}

inline void write_gpr(HexArm64EmuState* s, EmuInitShadow* sh,
                      uint32_t reg, uint64_t val, bool sp_mode, bool is64) {
  const uint64_t masked = is64 ? val : (val & 0xFFFFFFFFULL);
  if (reg == 31u) {
    if (sp_mode) {
      s->sp = masked;
      sh->gpr_init_mask |= (1u << 31u);
    }
  } else {
    s->x[reg] = masked;
    sh->shadow_x[reg] = masked;
    sh->gpr_init_mask |= (1u << reg);
  }
}

inline void set_nzcv(HexArm64EmuState* s, EmuInitShadow* sh, uint32_t nzcv) {
  s->nzcv = nzcv;
  sh->shadow_nzcv = nzcv;
  sh->nzcv_known = true;
}

inline uint64_t shift_reg(uint64_t v, uint32_t shift_type, uint32_t amount, bool is64) {
  const uint32_t bits = is64 ? 64u : 32u;
  if (!is64) v &= 0xFFFFFFFFULL;
  if (amount == 0u) return v;
  if (amount >= bits) {
    if (shift_type == 2u) {  // ASR
      const bool neg = is64 ? ((v >> 63) != 0ULL) : (((v >> 31) & 1ULL) != 0ULL);
      return neg ? (is64 ? ~0ULL : 0xFFFFFFFFULL) : 0ULL;
    }
    return 0ULL;
  }
  switch (shift_type) {
    case 0u:  // LSL
      return is64 ? (v << amount) : ((v << amount) & 0xFFFFFFFFULL);
    case 1u:  // LSR
      return v >> amount;
    case 2u:  // ASR
      if (is64) return static_cast<uint64_t>(static_cast<int64_t>(v) >> amount);
      return static_cast<uint64_t>(static_cast<uint32_t>(static_cast<int32_t>(v) >> amount));
    case 3u:  // ROR
      if (is64) return (v >> amount) | (v << (64u - amount));
      return ((v >> amount) | (v << (32u - amount))) & 0xFFFFFFFFULL;
    default:
      return v;
  }
}

inline uint32_t compute_add_flags(uint64_t a, uint64_t b, uint64_t res, bool is64) {
  uint32_t flags = 0u;
  if (is64) {
    if ((res >> 63) != 0ULL) flags |= HEX_ARM64_FLAG_N;
    if (res == 0ULL) flags |= HEX_ARM64_FLAG_Z;
    if (res < a) flags |= HEX_ARM64_FLAG_C;
    if (((~(a ^ b)) & (a ^ res) & (1ULL << 63)) != 0ULL) flags |= HEX_ARM64_FLAG_V;
  } else {
    const uint32_t a32 = static_cast<uint32_t>(a);
    const uint32_t b32 = static_cast<uint32_t>(b);
    const uint32_t r32 = static_cast<uint32_t>(res);
    if ((r32 >> 31) != 0u) flags |= HEX_ARM64_FLAG_N;
    if (r32 == 0u) flags |= HEX_ARM64_FLAG_Z;
    if (r32 < a32) flags |= HEX_ARM64_FLAG_C;
    if (((~(a32 ^ b32)) & (a32 ^ r32) & 0x80000000u) != 0u) flags |= HEX_ARM64_FLAG_V;
  }
  return flags;
}

inline uint32_t compute_sub_flags(uint64_t a, uint64_t b, uint64_t res, bool is64) {
  uint32_t flags = 0u;
  if (is64) {
    if ((res >> 63) != 0ULL) flags |= HEX_ARM64_FLAG_N;
    if (res == 0ULL) flags |= HEX_ARM64_FLAG_Z;
    if (a >= b) flags |= HEX_ARM64_FLAG_C;
    if (((a ^ b) & (a ^ res) & (1ULL << 63)) != 0ULL) flags |= HEX_ARM64_FLAG_V;
  } else {
    const uint32_t a32 = static_cast<uint32_t>(a);
    const uint32_t b32 = static_cast<uint32_t>(b);
    const uint32_t r32 = static_cast<uint32_t>(res);
    if ((r32 >> 31) != 0u) flags |= HEX_ARM64_FLAG_N;
    if (r32 == 0u) flags |= HEX_ARM64_FLAG_Z;
    if (a32 >= b32) flags |= HEX_ARM64_FLAG_C;
    if (((a32 ^ b32) & (a32 ^ r32) & 0x80000000u) != 0u) flags |= HEX_ARM64_FLAG_V;
  }
  return flags;
}

inline uint32_t compute_logic_flags(uint64_t res, bool is64) {
  uint32_t flags = 0u;
  if (is64) {
    if ((res >> 63) != 0ULL) flags |= HEX_ARM64_FLAG_N;
    if (res == 0ULL) flags |= HEX_ARM64_FLAG_Z;
  } else {
    const uint32_t r32 = static_cast<uint32_t>(res);
    if ((r32 >> 31) != 0u) flags |= HEX_ARM64_FLAG_N;
    if (r32 == 0u) flags |= HEX_ARM64_FLAG_Z;
  }
  return flags;
}

inline bool eval_cond(uint32_t nzcv, uint32_t cond) {
  const bool N = (nzcv & HEX_ARM64_FLAG_N) != 0u;
  const bool Z = (nzcv & HEX_ARM64_FLAG_Z) != 0u;
  const bool C = (nzcv & HEX_ARM64_FLAG_C) != 0u;
  const bool V = (nzcv & HEX_ARM64_FLAG_V) != 0u;
  bool res = false;
  switch (cond >> 1) {
    case 0u: res = Z; break;
    case 1u: res = C; break;
    case 2u: res = N; break;
    case 3u: res = V; break;
    case 4u: res = C && !Z; break;
    case 5u: res = (N == V); break;
    case 6u: res = !Z && (N == V); break;
    case 7u: res = true; break;
    default: res = false; break;
  }
  if ((cond & 1u) != 0u && (cond >> 1) != 7u) res = !res;
  return res;
}

// Decode ARM64 logical bitmask immediate (N, immr, imms).
bool decode_bitmask_imm(bool is64, uint32_t N, uint32_t immr, uint32_t imms, uint64_t& out) {
  if (!is64 && N != 0u) return false;
  uint32_t len = 0u;
  const uint32_t combined = (N << 6) | (~imms & 0x3Fu);
  for (int32_t bit = 6; bit >= 1; --bit) {
    if (((combined >> bit) & 1u) != 0u) {
      len = static_cast<uint32_t>(bit);
      break;
    }
  }
  if (len < 1u) return false;
  const uint32_t esize = 1u << len;
  const uint32_t levels = esize - 1u;
  const uint32_t S = imms & levels;
  const uint32_t R = immr & levels;
  if (S == levels) return false;

  const uint64_t welem = (1ULL << (S + 1u)) - 1ULL;
  uint64_t rotated = welem;
  if (R != 0u) {
    const uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);
    rotated = ((welem >> R) | (welem << (esize - R))) & mask;
  }
  uint64_t replicated = 0ULL;
  for (uint32_t pos = 0u; pos < 64u; pos += esize) {
    replicated |= (rotated << pos);
  }
  out = is64 ? replicated : (replicated & 0xFFFFFFFFULL);
  return true;
}

bool mem_can_write(const HexArm64EmuState* s, uint64_t addr, uint32_t width) {
  if (width == 0u || width > 8u) return false;
  if (addr >= s->stack_base && addr < s->stack_top && (s->stack_top - addr) >= width) {
    const uint64_t off64 = addr - s->stack_base;
    if (off64 <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) &&
        static_cast<uint64_t>(width) <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) - off64) {
      return true;
    }
  }
  return false;
}

bool mem_read(const HexArm64EmuState* s, const EmuInitShadow* sh,
              const uint8_t* code_ptr, uint32_t code_len,
              uint64_t addr, uint32_t width, uint64_t& out_val) {
  if (width == 0u || width > 8u) return false;
  if (addr >= s->stack_base && addr < s->stack_top && (s->stack_top - addr) >= width) {
    const uint64_t off64 = addr - s->stack_base;
    if (off64 <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) &&
        static_cast<uint64_t>(width) <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) - off64) {
      const uint32_t off = static_cast<uint32_t>(off64);
      for (uint32_t i = 0u; i < width; ++i) {
        const uint32_t b = off + i;
        if ((sh->stack_init[b >> 3u] & static_cast<uint8_t>(1u << (b & 7u))) == 0u) {
          return false;
        }
      }
      out_val = read_le_bytes(s->stack + off, width);
      return true;
    }
  }
  if (code_ptr != nullptr && addr >= s->code_va &&
      (addr - s->code_va) <= static_cast<uint64_t>(code_len) &&
      (static_cast<uint64_t>(code_len) - (addr - s->code_va)) >= width) {
    const uint32_t off = static_cast<uint32_t>(addr - s->code_va);
    out_val = read_le_bytes(code_ptr + off, width);
    return true;
  }
  return false;
}

bool mem_write(HexArm64EmuState* s, EmuInitShadow* sh, uint64_t addr, uint32_t width, uint64_t val) {
  if (!mem_can_write(s, addr, width)) return false;
  const uint32_t off = static_cast<uint32_t>(addr - s->stack_base);
  write_le_bytes(s->stack + off, width, val);
  for (uint32_t i = 0u; i < width; ++i) {
    const uint32_t b = off + i;
    sh->shadow_stack[b] = s->stack[b];
    sh->stack_init[b >> 3u] |= static_cast<uint8_t>(1u << (b & 7u));
  }
  return true;
}

inline uint32_t bswap32(uint32_t v) {
  return ((v & 0x000000FFu) << 24) |
         ((v & 0x0000FF00u) << 8) |
         ((v & 0x00FF0000u) >> 8) |
         ((v & 0xFF000000u) >> 24);
}

inline uint64_t bswap64(uint64_t v) {
  return (static_cast<uint64_t>(bswap32(static_cast<uint32_t>(v))) << 32) |
         static_cast<uint64_t>(bswap32(static_cast<uint32_t>(v >> 32)));
}

inline uint64_t rev16_val(uint64_t v, bool is64) {
  const uint32_t count = is64 ? 4u : 2u;
  uint64_t out = 0ULL;
  for (uint32_t i = 0u; i < count; ++i) {
    const uint64_t h = (v >> (i * 16u)) & 0xFFFFULL;
    const uint64_t sw = ((h & 0xFFULL) << 8) | ((h >> 8) & 0xFFULL);
    out |= (sw << (i * 16u));
  }
  return out;
}

HexStatus set_fault(HexArm64EmuState* s, HexArm64EmuFault fault, HexStatus status) {
  s->fault_code = fault;
  s->halted = 1u;
  return status;
}

}  // namespace

extern "C" {

// Internal helper for C++ callers (e.g. deobf_eval_arm64.cpp) that explicitly seed
// GPRs including 0ULL values without changing HexArm64EmuState ABI layout.
void hex_arm64_emu_mark_gpr_init(const HexArm64EmuState* state, uint32_t reg_mask) {
  if (state == nullptr) return;
  EmuInitShadow* sh = find_shadow(state);
  if (sh == nullptr) sh = alloc_shadow(state);
  sh->gpr_init_mask |= reg_mask;
  for (uint32_t i = 0u; i < 31u; ++i) {
    if (((reg_mask >> i) & 1u) != 0u) {
      sh->shadow_x[i] = state->x[i];
    }
  }
}

HEX_WASM_EXPORT("hex_arm64_emu_init")
HexStatus hex_arm64_emu_init(
    HexArm64EmuState* state, uint64_t entry_pc, uint64_t code_va,
    uint32_t code_len, uint32_t step_limit) {
  if (state == nullptr || code_len < 4u || step_limit == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  for (uint32_t i = 0u; i < 31u; ++i) state->x[i] = 0ULL;
  state->x[30] = HEX_ARM64_EMU_SENTINEL_LR;
  state->stack_base = HEX_ARM64_EMU_STACK_BASE;
  state->stack_top = HEX_ARM64_EMU_STACK_TOP;
  state->sp = HEX_ARM64_EMU_STACK_TOP - 64ULL;
  state->pc = entry_pc;
  state->nzcv = 0u;
  state->step_count = 0u;
  state->step_limit = step_limit;
  state->fault_code = HEX_ARM64_FAULT_NONE;
  state->code_va = code_va;
  state->code_len = code_len;
  state->halted = 0u;
  for (uint32_t i = 0u; i < HEX_ARM64_EMU_STACK_SIZE; ++i) {
    state->stack[i] = 0u;
  }
  alloc_shadow(state);
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_arm64_emu_step")
HexStatus hex_arm64_emu_step(
    HexArm64EmuState* state, const uint8_t* code_ptr, uint32_t code_len) {
  if (state == nullptr || code_ptr == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  if (state->halted != 0u) {
    return (state->fault_code == HEX_ARM64_FAULT_HALTED_RET) ? HEX_OK : HEX_ERR_RESOURCE_LIMIT;
  }

  EmuInitShadow* sh = find_shadow(state);
  if (sh == nullptr) {
    sh = alloc_shadow(state);
  }
  sync_external_writes(state, sh);

  if (state->pc == HEX_ARM64_EMU_SENTINEL_LR) {
    return set_fault(state, HEX_ARM64_FAULT_HALTED_RET, HEX_OK);
  }

  if (state->step_count >= state->step_limit) {
    return set_fault(state, HEX_ARM64_FAULT_STEP_LIMIT, HEX_ERR_RESOURCE_LIMIT);
  }

  const uint32_t eff_len = (code_len < state->code_len) ? code_len : state->code_len;
  if ((state->pc & 3ULL) != 0ULL || state->pc < state->code_va || eff_len < 4u ||
      (state->pc - state->code_va) > static_cast<uint64_t>(eff_len - 4u)) {
    return set_fault(state, HEX_ARM64_FAULT_PC_OOB, HEX_ERR_RESOURCE_LIMIT);
  }

  const uint32_t insn_off = static_cast<uint32_t>(state->pc - state->code_va);
  const uint32_t insn = read_u32_le(code_ptr + insn_off);
  const uint64_t cur_pc = state->pc;
  uint64_t next_pc = cur_pc + 4ULL;
  ++state->step_count;

  // 1. NOP / PAC / BTI hints (NOP, PACIAZ/SP, PACIBZ/SP, AUTIAZ/SP, AUTIBZ/SP, XPACLRI, BTI)
  if ((insn & 0xFFFFF01Fu) == 0xD503201Fu) {
    state->pc = next_pc;
    return HEX_OK;
  }

  // 2. Unconditional Branch Register: BR / BLR / RET
  if ((insn & 0xFFFFFC1Fu) == 0xD61F0000u) {
    const uint32_t rn = (insn >> 5) & 31u;
    uint64_t target = 0ULL;
    if (!read_gpr(state, sh, rn, false, true, target)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    state->pc = target;
    return HEX_OK;
  }
  if ((insn & 0xFFFFFC1Fu) == 0xD63F0000u) {
    const uint32_t rn = (insn >> 5) & 31u;
    uint64_t target = 0ULL;
    if (!read_gpr(state, sh, rn, false, true, target)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    write_gpr(state, sh, 30u, next_pc, false, true);
    state->pc = target;
    return HEX_OK;
  }
  if ((insn & 0xFFFFFC1Fu) == 0xD65F0000u || insn == 0xD65F0BFFu || insn == 0xD65F0FFFu) {
    const uint32_t rn = (insn == 0xD65F0BFFu || insn == 0xD65F0FFFu) ? 30u : ((insn >> 5) & 31u);
    uint64_t target = 0ULL;
    if (!read_gpr(state, sh, rn, false, true, target)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    state->pc = target;
    if (target == HEX_ARM64_EMU_SENTINEL_LR) {
      return set_fault(state, HEX_ARM64_FAULT_HALTED_RET, HEX_OK);
    }
    return HEX_OK;
  }

  // 3. Unconditional Branch Immediate: B / BL
  if ((insn & 0x7C000000u) == 0x14000000u) {
    const bool is_bl = ((insn >> 31) & 1u) != 0u;
    const int64_t delta = sign_extend(insn & 0x03FFFFFFu, 26u) << 2;
    if (is_bl) write_gpr(state, sh, 30u, next_pc, false, true);
    state->pc = cur_pc + static_cast<uint64_t>(delta);
    return HEX_OK;
  }

  // 4. Conditional Branch: B.cond
  if ((insn & 0xFF000010u) == 0x54000000u) {
    const uint32_t cond = insn & 0xFu;
    if ((cond >> 1) != 7u && !sh->nzcv_known) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    if (eval_cond(state->nzcv, cond)) {
      const int64_t delta = sign_extend((insn >> 5) & 0x7FFFFu, 19u) << 2;
      next_pc = cur_pc + static_cast<uint64_t>(delta);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 5. Compare and Branch: CBZ / CBNZ
  if ((insn & 0x7E000000u) == 0x34000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const bool is_nz = ((insn >> 24) & 1u) != 0u;
    const uint32_t rt = insn & 31u;
    uint64_t val = 0ULL;
    if (!read_gpr(state, sh, rt, false, is64, val)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const bool taken = is_nz ? (val != 0ULL) : (val == 0ULL);
    if (taken) {
      const int64_t delta = sign_extend((insn >> 5) & 0x7FFFFu, 19u) << 2;
      next_pc = cur_pc + static_cast<uint64_t>(delta);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 6. Test Bit and Branch: TBZ / TBNZ
  if ((insn & 0x7E000000u) == 0x36000000u) {
    const uint32_t b5 = (insn >> 31) & 1u;
    const uint32_t b40 = (insn >> 19) & 31u;
    const uint32_t bit_pos = (b5 << 5) | b40;
    const bool is_nz = ((insn >> 24) & 1u) != 0u;
    const uint32_t rt = insn & 31u;
    uint64_t val = 0ULL;
    if (!read_gpr(state, sh, rt, false, true, val)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const bool bit_set = ((val >> bit_pos) & 1ULL) != 0ULL;
    if (is_nz ? bit_set : !bit_set) {
      const int64_t delta = sign_extend((insn >> 5) & 0x3FFFu, 14u) << 2;
      next_pc = cur_pc + static_cast<uint64_t>(delta);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 7. PC-Relative Addressing: ADR / ADRP
  if ((insn & 0x1F000000u) == 0x10000000u) {
    const bool is_adrp = ((insn >> 31) & 1u) != 0u;
    const uint64_t immlo = (insn >> 29) & 3u;
    const uint64_t immhi = (insn >> 5) & 0x7FFFFu;
    const int64_t imm21 = sign_extend((immhi << 2) | immlo, 21u);
    const uint32_t rd = insn & 31u;
    uint64_t res = 0ULL;
    if (is_adrp) {
      res = (cur_pc & ~0xFFFULL) + static_cast<uint64_t>(imm21 << 12);
    } else {
      res = cur_pc + static_cast<uint64_t>(imm21);
    }
    write_gpr(state, sh, rd, res, false, true);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 8. Move Wide Immediate: MOVN / MOVZ / MOVK
  if ((insn & 0x1F800000u) == 0x12800000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t opc = (insn >> 29) & 3u;
    const uint32_t hw = (insn >> 21) & 3u;
    if (!is64 && hw >= 2u) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint64_t imm16 = (insn >> 5) & 0xFFFFu;
    const uint32_t shift = hw * 16u;
    const uint32_t rd = insn & 31u;
    uint64_t res = 0ULL;
    if (opc == 0u) {
      res = ~(imm16 << shift);
    } else if (opc == 2u) {
      res = imm16 << shift;
    } else if (opc == 3u) {
      uint64_t cur = 0ULL;
      if (!read_gpr(state, sh, rd, false, is64, cur)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      res = (cur & ~(0xFFFFULL << shift)) | (imm16 << shift);
    } else {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 9. Add/Sub Immediate: ADD / ADDS / SUB / SUBS
  if ((insn & 0x1F800000u) == 0x11000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const bool is_sub = ((insn >> 30) & 1u) != 0u;
    const bool set_flags = ((insn >> 29) & 1u) != 0u;
    const uint32_t sh_bit = (insn >> 22) & 1u;
    const uint64_t imm = static_cast<uint64_t>((insn >> 10) & 0xFFFu) << (sh_bit ? 12u : 0u);
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    if (!read_gpr(state, sh, rn, true, is64, a)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t res = is_sub ? (a - imm) : (a + imm);
    if (set_flags) {
      set_nzcv(state, sh, is_sub ? compute_sub_flags(a, imm, res, is64)
                                 : compute_add_flags(a, imm, res, is64));
    }
    write_gpr(state, sh, rd, res, !set_flags, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 10. Add/Sub Shifted Register: ADD / ADDS / SUB / SUBS
  if ((insn & 0x1F200000u) == 0x0B000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const bool is_sub = ((insn >> 30) & 1u) != 0u;
    const bool set_flags = ((insn >> 29) & 1u) != 0u;
    const uint32_t shift_type = (insn >> 22) & 3u;
    const uint32_t imm6 = (insn >> 10) & 63u;
    if (shift_type == 3u || (!is64 && imm6 >= 32u)) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    uint64_t b_raw = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a) ||
        !read_gpr(state, sh, rm, false, is64, b_raw)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t b = shift_reg(b_raw, shift_type, imm6, is64);
    const uint64_t res = is_sub ? (a - b) : (a + b);
    if (set_flags) {
      set_nzcv(state, sh, is_sub ? compute_sub_flags(a, b, res, is64)
                                 : compute_add_flags(a, b, res, is64));
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 11. Logical Shifted Register: AND / ORR / EOR / ANDS / BIC / ORN / EON / BICS
  if ((insn & 0x1F000000u) == 0x0A000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t opc = (insn >> 29) & 3u;
    const uint32_t shift_type = (insn >> 22) & 3u;
    const bool invert = ((insn >> 21) & 1u) != 0u;
    const uint32_t imm6 = (insn >> 10) & 63u;
    if (!is64 && imm6 >= 32u) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    uint64_t b_raw = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a) ||
        !read_gpr(state, sh, rm, false, is64, b_raw)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t b = shift_reg(b_raw, shift_type, imm6, is64);
    if (invert) b = ~b;
    uint64_t res = 0ULL;
    if (opc == 0u || opc == 3u) res = a & b;
    else if (opc == 1u) res = a | b;
    else res = a ^ b;
    if (opc == 3u) {
      set_nzcv(state, sh, compute_logic_flags(res, is64));
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 12. Logical Immediate: AND / ORR / EOR / ANDS (TST)
  if ((insn & 0x1F800000u) == 0x12000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t opc = (insn >> 29) & 3u;
    const uint32_t N = (insn >> 22) & 1u;
    const uint32_t immr = (insn >> 16) & 63u;
    const uint32_t imms = (insn >> 10) & 63u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t imm = 0ULL;
    if (!decode_bitmask_imm(is64, N, immr, imms, imm)) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    uint64_t a = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t res = 0ULL;
    if (opc == 0u || opc == 3u) res = a & imm;
    else if (opc == 1u) res = a | imm;
    else res = a ^ imm;
    if (opc == 3u) {
      set_nzcv(state, sh, compute_logic_flags(res, is64));
    }
    write_gpr(state, sh, rd, res, opc != 3u, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 13. Data Processing 3-source: MADD / MSUB (MUL = MADD with Ra=31)
  if ((insn & 0x7FE00000u) == 0x1B000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const bool is_sub = ((insn >> 15) & 1u) != 0u;
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t ra = (insn >> 10) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    uint64_t b = 0ULL;
    uint64_t acc = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a) ||
        !read_gpr(state, sh, rm, false, is64, b) ||
        !read_gpr(state, sh, ra, false, is64, acc)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t res = is_sub ? (acc - a * b) : (acc + a * b);
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 14. Conditional Select: CSEL / CSINC / CSINV / CSNEG (bit 29 S must be 0)
  if ((insn & 0x3FE00800u) == 0x1A800000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const bool op = ((insn >> 30) & 1u) != 0u;
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t cond = (insn >> 12) & 15u;
    const bool o2 = ((insn >> 10) & 1u) != 0u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    if ((cond >> 1) != 7u && !sh->nzcv_known) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t res = 0ULL;
    if (eval_cond(state->nzcv, cond)) {
      if (!read_gpr(state, sh, rn, false, is64, res)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
    } else {
      if (!read_gpr(state, sh, rm, false, is64, res)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      if (op) res = ~res;
      if (o2) res += 1ULL;
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 14b. Conditional Compare (Register & Immediate): CCMP / CCMN
  if ((insn & 0x3FE00C10u) == 0x3A400000u || (insn & 0x3FE00C10u) == 0x3A400800u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const bool is_sub = ((insn >> 30) & 1u) != 0u;
    const bool is_imm = ((insn >> 11) & 1u) != 0u;
    const uint32_t cond = (insn >> 12) & 15u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t imm_nzcv = insn & 15u;
    if ((cond >> 1) != 7u && !sh->nzcv_known) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t a = 0ULL;
    uint64_t b = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    if (is_imm) {
      b = static_cast<uint64_t>((insn >> 16) & 31u);
    } else {
      const uint32_t rm = (insn >> 16) & 31u;
      if (!read_gpr(state, sh, rm, false, is64, b)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
    }
    if (eval_cond(state->nzcv, cond)) {
      const uint64_t res = is_sub ? (a - b) : (a + b);
      set_nzcv(state, sh, is_sub ? compute_sub_flags(a, b, res, is64)
                                 : compute_add_flags(a, b, res, is64));
    } else {
      set_nzcv(state, sh, imm_nzcv << 28u);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 14c. Data Processing (2 source): UDIV / SDIV / LSLV / LSRV / ASRV / RORV
  if ((insn & 0x7FE00000u) == 0x1AC00000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t opcode = (insn >> 10) & 63u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    uint64_t b = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a) ||
        !read_gpr(state, sh, rm, false, is64, b)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t res = 0ULL;
    if (opcode == 0x02u) {  // UDIV
      if (is64) {
        res = (b == 0ULL) ? 0ULL : (a / b);
      } else {
        const uint32_t a32 = static_cast<uint32_t>(a);
        const uint32_t b32 = static_cast<uint32_t>(b);
        res = (b32 == 0u) ? 0ULL : static_cast<uint64_t>(a32 / b32);
      }
    } else if (opcode == 0x03u) {  // SDIV
      if (is64) {
        const int64_t sa = static_cast<int64_t>(a);
        const int64_t sb = static_cast<int64_t>(b);
        if (sb == 0) res = 0ULL;
        else if (sa == INT64_MIN && sb == -1) res = static_cast<uint64_t>(INT64_MIN);
        else res = static_cast<uint64_t>(sa / sb);
      } else {
        const int32_t sa = static_cast<int32_t>(static_cast<uint32_t>(a));
        const int32_t sb = static_cast<int32_t>(static_cast<uint32_t>(b));
        if (sb == 0) res = 0ULL;
        else if (sa == INT32_MIN && sb == -1) res = 0x80000000ULL;
        else res = static_cast<uint64_t>(static_cast<uint32_t>(sa / sb));
      }
    } else if (opcode >= 0x08u && opcode <= 0x0Bu) {  // LSLV / LSRV / ASRV / RORV
      const uint32_t shift_type = opcode - 0x08u;
      const uint32_t amt = static_cast<uint32_t>(b & (is64 ? 63ULL : 31ULL));
      res = shift_reg(a, shift_type, amt, is64);
    } else {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 14d. Data Processing (1 source): RBIT / REV16 / REV32 / REV / CLZ / CLS
  if ((insn & 0x7FFF0000u) == 0x5AC00000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t opcode = (insn >> 10) & 63u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t res = 0ULL;
    if (opcode == 0x00u) {  // RBIT
      const uint32_t bits = is64 ? 64u : 32u;
      for (uint32_t i = 0u; i < bits; ++i) {
        res = (res << 1) | ((a >> i) & 1ULL);
      }
    } else if (opcode == 0x01u) {  // REV16
      res = rev16_val(a, is64);
    } else if (opcode == 0x02u) {  // REV (32-bit) / REV32 (64-bit)
      if (!is64) {
        res = static_cast<uint64_t>(bswap32(static_cast<uint32_t>(a)));
      } else {
        const uint32_t lo = bswap32(static_cast<uint32_t>(a));
        const uint32_t hi = bswap32(static_cast<uint32_t>(a >> 32));
        res = (static_cast<uint64_t>(hi) << 32) | static_cast<uint64_t>(lo);
      }
    } else if (opcode == 0x03u) {  // REV (64-bit)
      if (!is64) {
        return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
      }
      res = bswap64(a);
    } else if (opcode == 0x04u) {  // CLZ
      const uint32_t bits = is64 ? 64u : 32u;
      uint32_t cnt = 0u;
      for (int32_t i = static_cast<int32_t>(bits) - 1; i >= 0; --i) {
        if (((a >> i) & 1ULL) != 0ULL) break;
        ++cnt;
      }
      res = cnt;
    } else if (opcode == 0x05u) {  // CLS
      const uint32_t bits = is64 ? 64u : 32u;
      const uint64_t sign_bit = (a >> (bits - 1u)) & 1ULL;
      uint32_t cnt = 0u;
      for (int32_t i = static_cast<int32_t>(bits) - 2; i >= 0; --i) {
        if (((a >> i) & 1ULL) != sign_bit) break;
        ++cnt;
      }
      res = cnt;
    } else {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 14e. Extract: EXTR (includes ROR immediate alias when Rn == Rm)
  if ((insn & 0x7FA00000u) == 0x13800000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t N = (insn >> 22) & 1u;
    const uint32_t imms = (insn >> 10) & 63u;
    const uint32_t bits = is64 ? 64u : 32u;
    if (N != (is64 ? 1u : 0u) || imms >= bits) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    uint64_t b = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, a) ||
        !read_gpr(state, sh, rm, false, is64, b)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t res = 0ULL;
    if (imms == 0u) {
      res = b;
    } else if (is64) {
      res = (b >> imms) | (a << (64u - imms));
    } else {
      res = ((b >> imms) | (a << (32u - imms))) & 0xFFFFFFFFULL;
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 15. Bitfield: SBFM / UBFM (strict N == sf and immr/imms < bits checks)
  if ((insn & 0x1F800000u) == 0x13000000u) {
    const bool is64 = ((insn >> 31) & 1u) != 0u;
    const uint32_t opc = (insn >> 29) & 3u;
    const uint32_t N = (insn >> 22) & 1u;
    const uint32_t immr = (insn >> 16) & 63u;
    const uint32_t imms = (insn >> 10) & 63u;
    const uint32_t bits = is64 ? 64u : 32u;
    if (N != (is64 ? 1u : 0u) || immr >= bits || imms >= bits) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t src = 0ULL;
    if (!read_gpr(state, sh, rn, false, is64, src)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    uint64_t res = 0ULL;
    if (opc == 2u) {  // UBFM
      if (imms >= immr) {
        const uint32_t width = imms - immr + 1u;
        const uint64_t mask = (width == 64u) ? ~0ULL : ((1ULL << width) - 1ULL);
        res = (src >> immr) & mask;
      } else {
        const uint32_t lshift = bits - immr;
        const uint32_t width = imms + 1u;
        const uint64_t mask = (width == 64u) ? ~0ULL : ((1ULL << width) - 1ULL);
        res = (src & mask) << lshift;
      }
    } else if (opc == 0u) {  // SBFM
      if (imms >= immr) {
        const uint32_t width = imms - immr + 1u;
        const uint64_t mask = (width == 64u) ? ~0ULL : ((1ULL << width) - 1ULL);
        res = static_cast<uint64_t>(sign_extend((src >> immr) & mask, width));
      } else {
        const uint32_t lshift = bits - immr;
        const uint32_t width = imms + 1u;
        const uint64_t mask = (width == 64u) ? ~0ULL : ((1ULL << width) - 1ULL);
        res = static_cast<uint64_t>(sign_extend(src & mask, width)) << lshift;
      }
    } else {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    write_gpr(state, sh, rd, res, false, is64);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 16. LDR Literal (GPR only: bit 26 V == 0 via 0x3F000000u mask)
  if ((insn & 0x3F000000u) == 0x18000000u) {
    const uint32_t opc = (insn >> 30) & 3u;
    const int64_t delta = sign_extend((insn >> 5) & 0x7FFFFu, 19u) << 2;
    const uint64_t addr = cur_pc + static_cast<uint64_t>(delta);
    const uint32_t rt = insn & 31u;
    uint64_t val = 0ULL;
    if (opc == 0u) {
      if (!mem_read(state, sh, code_ptr, eff_len, addr, 4u, val)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, val, false, false);
    } else if (opc == 1u) {
      if (!mem_read(state, sh, code_ptr, eff_len, addr, 8u, val)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, val, false, true);
    } else if (opc == 2u) {
      if (!mem_read(state, sh, code_ptr, eff_len, addr, 4u, val)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(val, 32u)), false, true);
    } else {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 17. Load/Store Pair: LDP / STP (GPR only: bit 26 V == 0 via 0x3E000000u mask)
  if ((insn & 0x3E000000u) == 0x28000000u) {
    const uint32_t opc = (insn >> 30) & 3u;
    const uint32_t mode = (insn >> 23) & 3u;
    const bool is_load = ((insn >> 22) & 1u) != 0u;
    if ((opc != 0u && opc != 2u) || mode == 0u) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const bool is64 = (opc == 2u);
    const uint32_t width = is64 ? 8u : 4u;
    const int64_t imm7 = sign_extend((insn >> 15) & 0x7Fu, 7u) * static_cast<int64_t>(width);
    const uint32_t rt2 = (insn >> 10) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(state, sh, rn, true, true, base)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t addr = (mode == 1u) ? base : (base + static_cast<uint64_t>(imm7));
    if (addr > UINT64_MAX - static_cast<uint64_t>(width)) {
      return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t addr2 = addr + static_cast<uint64_t>(width);

    if (is_load) {
      uint64_t v1 = 0ULL;
      uint64_t v2 = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v1) ||
          !mem_read(state, sh, code_ptr, eff_len, addr2, width, v2)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, v1, false, is64);
      write_gpr(state, sh, rt2, v2, false, is64);
    } else {
      uint64_t v1 = 0ULL;
      uint64_t v2 = 0ULL;
      if (!read_gpr(state, sh, rt, false, is64, v1) ||
          !read_gpr(state, sh, rt2, false, is64, v2)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      if (!mem_can_write(state, addr, width) || !mem_can_write(state, addr2, width)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      mem_write(state, sh, addr, width, v1);
      mem_write(state, sh, addr2, width, v2);
    }
    if (mode == 1u || mode == 3u) {
      write_gpr(state, sh, rn, base + static_cast<uint64_t>(imm7), true, true);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 18. Load/Store Register (Unsigned Offset; GPR only: bit 26 V == 0 via 0x3F000000u)
  if ((insn & 0x3F000000u) == 0x39000000u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    if ((size == 3u && opc == 2u) || (opc == 3u && size >= 2u)) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t width = 1u << size;
    const uint64_t imm = static_cast<uint64_t>((insn >> 10) & 0xFFFu) << size;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(state, sh, rn, true, true, base)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t addr = base + imm;

    if (opc == 0u) {
      uint64_t v = 0ULL;
      if (!read_gpr(state, sh, rt, false, size == 3u, v)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      if (!mem_write(state, sh, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
    } else if (opc == 1u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, v, false, size == 3u);
    } else if (opc == 2u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, true);
    } else {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, false);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 19. Load/Store Register (Pre/Post-index; GPR only: bit 26 V == 0 via 0x3F200400u)
  if ((insn & 0x3F200400u) == 0x38000400u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    if ((size == 3u && opc == 2u) || (opc == 3u && size >= 2u)) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t mode = (insn >> 10) & 3u;
    const uint32_t width = 1u << size;
    const int64_t imm9 = sign_extend((insn >> 12) & 0x1FFu, 9u);
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(state, sh, rn, true, true, base)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t addr = (mode == 1u) ? base : (base + static_cast<uint64_t>(imm9));

    if (opc == 0u) {
      uint64_t v = 0ULL;
      if (!read_gpr(state, sh, rt, false, size == 3u, v)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      if (!mem_write(state, sh, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
    } else if (opc == 1u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, v, false, size == 3u);
    } else if (opc == 2u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, true);
    } else {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, false);
    }
    write_gpr(state, sh, rn, base + static_cast<uint64_t>(imm9), true, true);
    state->pc = next_pc;
    return HEX_OK;
  }

  // 20. Load/Store Register (Register Offset; GPR only: bit 26 V == 0 via 0x3F200C00u)
  if ((insn & 0x3F200C00u) == 0x38200800u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    const uint32_t opt = (insn >> 13) & 7u;
    if ((size == 3u && opc == 2u) || (opc == 3u && size >= 2u) ||
        (opt != 2u && opt != 3u && opt != 6u && opt != 7u)) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t S = (insn >> 12) & 1u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    const uint32_t width = 1u << size;
    const uint32_t shift = S ? size : 0u;
    uint64_t base = 0ULL;
    uint64_t idx_val = 0ULL;
    if (!read_gpr(state, sh, rn, true, true, base) ||
        !read_gpr(state, sh, rm, false, true, idx_val)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    if (opt == 2u) idx_val = idx_val & 0xFFFFFFFFULL;
    else if (opt == 6u) idx_val = static_cast<uint64_t>(sign_extend(idx_val, 32u));
    const uint64_t addr = base + (idx_val << shift);

    if (opc == 0u) {
      uint64_t v = 0ULL;
      if (!read_gpr(state, sh, rt, false, size == 3u, v)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      if (!mem_write(state, sh, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
    } else if (opc == 1u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, v, false, size == 3u);
    } else if (opc == 2u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, true);
    } else {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, false);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  // 21. Load/Store Register (Unscaled Signed 9-bit Immediate: LDUR / STUR; GPR only)
  if ((insn & 0x3F200C00u) == 0x38000000u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    if ((size == 3u && opc == 2u) || (opc == 3u && size >= 2u)) {
      return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
    }
    const uint32_t width = 1u << size;
    const int64_t imm9 = sign_extend((insn >> 12) & 0x1FFu, 9u);
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(state, sh, rn, true, true, base)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    const uint64_t addr = base + static_cast<uint64_t>(imm9);

    if (opc == 0u) {
      uint64_t v = 0ULL;
      if (!read_gpr(state, sh, rt, false, size == 3u, v)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      if (!mem_write(state, sh, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
    } else if (opc == 1u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, v, false, size == 3u);
    } else if (opc == 2u) {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, true);
    } else {
      uint64_t v = 0ULL;
      if (!mem_read(state, sh, code_ptr, eff_len, addr, width, v)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, static_cast<uint64_t>(sign_extend(v, width * 8u)), false, false);
    }
    state->pc = next_pc;
    return HEX_OK;
  }

  return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
}

HEX_WASM_EXPORT("hex_arm64_emu_run")
HexStatus hex_arm64_emu_run(
    HexArm64EmuState* state, const uint8_t* code_ptr, uint32_t code_len) {
  if (state == nullptr || code_ptr == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  while (state->halted == 0u) {
    const HexStatus st = hex_arm64_emu_step(state, code_ptr, code_len);
    if (st != HEX_OK) {
      return st;
    }
  }
  return (state->fault_code == HEX_ARM64_FAULT_HALTED_RET) ? HEX_OK : HEX_ERR_RESOURCE_LIMIT;
}

}  // extern "C"
