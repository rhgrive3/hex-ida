#include "hex_deobf.hpp"
#include "arm64_softfloat.hpp"

#include <limits.h>

namespace {

using namespace hex::arm64_sf;

static constexpr HexArm64EmuFault kFaultUninitRead = HEX_ARM64_FAULT_MEM_OOB;

struct EmuInitShadow {
  bool in_use = false;
  const void* key = nullptr;
  uint32_t gpr_init_mask = 0u;
  bool nzcv_known = false;
  uint64_t shadow_x[31] = {};
  uint32_t shadow_nzcv = 0u;
  uint8_t shadow_stack[HEX_ARM64_EMU_STACK_SIZE] = {};
  uint8_t stack_init[HEX_ARM64_EMU_STACK_SIZE / 8u] = {};
  uint8_t shadow_v[32][16] = {};
};

struct EmuCoreView {
  const void* key;
  uint64_t* x;
  uint64_t* sp;
  uint64_t* pc;
  uint32_t* nzcv;
  uint32_t* step_count;
  uint32_t* step_limit;
  uint32_t* fault_code;
  uint64_t* code_va;
  uint32_t* code_len;
  uint32_t* halted;
  uint64_t* stack_base;
  uint64_t* stack_top;
  uint8_t* stack;
  // v2-only fields (nullptr for v1 -> fail-closed on FP/SIMD)
  uint8_t (*v)[16];
  uint32_t* fpcr;
  uint32_t* fpsr;
  uint32_t* v_init_mask;
};

inline EmuCoreView make_view_v1(HexArm64EmuState* s) {
  return EmuCoreView{
      s, s->x, &s->sp, &s->pc, &s->nzcv, &s->step_count, &s->step_limit,
      &s->fault_code, &s->code_va, &s->code_len, &s->halted,
      &s->stack_base, &s->stack_top, s->stack,
      nullptr, nullptr, nullptr, nullptr};
}

inline EmuCoreView make_view_v2(HexArm64EmuStateV2* s) {
  return EmuCoreView{
      s, s->x, &s->sp, &s->pc, &s->nzcv, &s->step_count, &s->step_limit,
      &s->fault_code, &s->code_va, &s->code_len, &s->halted,
      &s->stack_base, &s->stack_top, s->stack,
      s->v, &s->fpcr, &s->fpsr, &s->v_init_mask};
}

// Regression: audit/t06-cpp-stability (mini_arm64_emu g_shadows[16]).
// Failing input: >=17 concurrent initialized states silently evicted slot 0 via
// ring-buffer indexing, clobbering active init masks and zero-valued seeded GPRs.
// Expected: never overwrite an active slot; return nullptr when full so callers
// report HEX_ERR_RESOURCE_LIMIT; support explicit release and clean reuse.
// Covered by: cpp/tests/test_t06_cpp_stability_native.cpp.
static constexpr uint32_t kShadowSlots = 16u;
EmuInitShadow g_shadows[kShadowSlots];

EmuInitShadow* find_shadow(const void* key) {
  if (key == nullptr) return nullptr;
  for (uint32_t i = 0u; i < kShadowSlots; ++i) {
    if (g_shadows[i].in_use && g_shadows[i].key == key) return &g_shadows[i];
  }
  return nullptr;
}

EmuInitShadow* alloc_shadow(const void* key) {
  if (key == nullptr) return nullptr;
  EmuInitShadow* slot = find_shadow(key);
  if (slot == nullptr) {
    for (uint32_t i = 0u; i < kShadowSlots; ++i) {
      if (!g_shadows[i].in_use) {
        slot = &g_shadows[i];
        break;
      }
    }
    if (slot == nullptr) return nullptr;
  }
  slot->in_use = true;
  slot->key = key;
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
  for (uint32_t r = 0u; r < 32u; ++r) {
    for (uint32_t b = 0u; b < 16u; ++b) {
      slot->shadow_v[r][b] = 0u;
    }
  }
  return slot;
}

bool release_shadow(const void* key) {
  EmuInitShadow* slot = find_shadow(key);
  if (slot == nullptr) return false;
  slot->in_use = false;
  slot->key = nullptr;
  slot->gpr_init_mask = 0u;
  slot->nzcv_known = false;
  slot->shadow_nzcv = 0u;
  return true;
}

// Detect direct external writes to state->x[i], nzcv, stack, or v[i] made after init.
void sync_external_writes(const EmuCoreView& s, EmuInitShadow* sh) {
  for (uint32_t i = 0u; i < 31u; ++i) {
    if (s.x[i] != sh->shadow_x[i]) {
      sh->shadow_x[i] = s.x[i];
      sh->gpr_init_mask |= (1u << i);
    }
  }
  if (*s.nzcv != sh->shadow_nzcv) {
    sh->shadow_nzcv = *s.nzcv;
    sh->nzcv_known = true;
  }
  for (uint32_t i = 0u; i < HEX_ARM64_EMU_STACK_SIZE; ++i) {
    if (s.stack[i] != sh->shadow_stack[i]) {
      sh->shadow_stack[i] = s.stack[i];
      sh->stack_init[i >> 3u] |= static_cast<uint8_t>(1u << (i & 7u));
    }
  }
  if (s.v != nullptr && s.v_init_mask != nullptr) {
    for (uint32_t r = 0u; r < 32u; ++r) {
      bool changed = false;
      for (uint32_t b = 0u; b < 16u; ++b) {
        if (s.v[r][b] != sh->shadow_v[r][b]) {
          sh->shadow_v[r][b] = s.v[r][b];
          changed = true;
        }
      }
      if (changed) {
        *s.v_init_mask |= (1u << r);
      }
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

inline bool read_gpr(const EmuCoreView& s, const EmuInitShadow* sh,
                     uint32_t reg, bool sp_mode, bool is64, uint64_t& out) {
  uint64_t v = 0ULL;
  if (reg == 31u) {
    if (!sp_mode) {
      out = 0ULL;
      return true;
    }
    if (((sh->gpr_init_mask >> 31u) & 1u) == 0u) return false;
    v = *s.sp;
  } else {
    if (((sh->gpr_init_mask >> reg) & 1u) == 0u) return false;
    v = s.x[reg];
  }
  out = is64 ? v : (v & 0xFFFFFFFFULL);
  return true;
}

inline void write_gpr(const EmuCoreView& s, EmuInitShadow* sh,
                      uint32_t reg, uint64_t val, bool sp_mode, bool is64) {
  const uint64_t masked = is64 ? val : (val & 0xFFFFFFFFULL);
  if (reg == 31u) {
    if (sp_mode) {
      *s.sp = masked;
      sh->gpr_init_mask |= (1u << 31u);
    }
  } else {
    s.x[reg] = masked;
    sh->shadow_x[reg] = masked;
    sh->gpr_init_mask |= (1u << reg);
  }
}

inline void set_nzcv(const EmuCoreView& s, EmuInitShadow* sh, uint32_t nzcv) {
  *s.nzcv = nzcv;
  sh->shadow_nzcv = nzcv;
  sh->nzcv_known = true;
}

inline bool read_v(const EmuCoreView& s, uint32_t reg, uint8_t out[16]) {
  if (s.v == nullptr || s.v_init_mask == nullptr) return false;
  if (((*s.v_init_mask >> reg) & 1u) == 0u) return false;
  for (uint32_t i = 0u; i < 16u; ++i) out[i] = s.v[reg][i];
  return true;
}

inline void write_v(const EmuCoreView& s, EmuInitShadow* sh, uint32_t reg, const uint8_t in[16]) {
  for (uint32_t i = 0u; i < 16u; ++i) {
    s.v[reg][i] = in[i];
    sh->shadow_v[reg][i] = in[i];
  }
  *s.v_init_mask |= (1u << reg);
}

inline bool read_v_scalar(const EmuCoreView& s, uint32_t reg, uint32_t width, uint64_t& out) {
  uint8_t buf[16];
  if (!read_v(s, reg, buf)) return false;
  out = read_le_bytes(buf, width);
  return true;
}

inline void write_v_scalar(const EmuCoreView& s, EmuInitShadow* sh,
                           uint32_t reg, uint64_t val, uint32_t width) {
  uint8_t buf[16] = {};
  write_le_bytes(buf, width, val);
  write_v(s, sh, reg, buf);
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

bool mem_can_write(const EmuCoreView& s, uint64_t addr, uint32_t width) {
  if (width == 0u || width > 16u) return false;
  if (addr >= *s.stack_base && addr < *s.stack_top && (*s.stack_top - addr) >= width) {
    const uint64_t off64 = addr - *s.stack_base;
    if (off64 <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) &&
        static_cast<uint64_t>(width) <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) - off64) {
      return true;
    }
  }
  return false;
}

bool mem_read_bytes(const EmuCoreView& s, const EmuInitShadow* sh,
                    const uint8_t* code_ptr, uint32_t code_len,
                    uint64_t addr, uint32_t width, uint8_t* out_buf) {
  if (width == 0u || width > 16u) return false;
  if (addr >= *s.stack_base && addr < *s.stack_top && (*s.stack_top - addr) >= width) {
    const uint64_t off64 = addr - *s.stack_base;
    if (off64 <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) &&
        static_cast<uint64_t>(width) <= static_cast<uint64_t>(HEX_ARM64_EMU_STACK_SIZE) - off64) {
      const uint32_t off = static_cast<uint32_t>(off64);
      for (uint32_t i = 0u; i < width; ++i) {
        const uint32_t b = off + i;
        if ((sh->stack_init[b >> 3u] & static_cast<uint8_t>(1u << (b & 7u))) == 0u) {
          return false;
        }
      }
      for (uint32_t i = 0u; i < width; ++i) out_buf[i] = s.stack[off + i];
      return true;
    }
  }
  if (code_ptr != nullptr && addr >= *s.code_va &&
      (addr - *s.code_va) <= static_cast<uint64_t>(code_len) &&
      (static_cast<uint64_t>(code_len) - (addr - *s.code_va)) >= width) {
    const uint32_t off = static_cast<uint32_t>(addr - *s.code_va);
    for (uint32_t i = 0u; i < width; ++i) out_buf[i] = code_ptr[off + i];
    return true;
  }
  return false;
}

bool mem_write_bytes(const EmuCoreView& s, EmuInitShadow* sh,
                     uint64_t addr, uint32_t width, const uint8_t* in_buf) {
  if (!mem_can_write(s, addr, width)) return false;
  const uint32_t off = static_cast<uint32_t>(addr - *s.stack_base);
  for (uint32_t i = 0u; i < width; ++i) {
    const uint32_t b = off + i;
    s.stack[b] = in_buf[i];
    sh->shadow_stack[b] = in_buf[i];
    sh->stack_init[b >> 3u] |= static_cast<uint8_t>(1u << (b & 7u));
  }
  return true;
}

bool mem_read(const EmuCoreView& s, const EmuInitShadow* sh,
              const uint8_t* code_ptr, uint32_t code_len,
              uint64_t addr, uint32_t width, uint64_t& out_val) {
  if (width == 0u || width > 8u) return false;
  uint8_t buf[8] = {};
  if (!mem_read_bytes(s, sh, code_ptr, code_len, addr, width, buf)) return false;
  out_val = read_le_bytes(buf, width);
  return true;
}

bool mem_write(const EmuCoreView& s, EmuInitShadow* sh, uint64_t addr, uint32_t width, uint64_t val) {
  if (width == 0u || width > 8u) return false;
  uint8_t buf[8] = {};
  write_le_bytes(buf, width, val);
  return mem_write_bytes(s, sh, addr, width, buf);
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

HexStatus set_fault(const EmuCoreView& s, HexArm64EmuFault fault, HexStatus status) {
  *s.fault_code = fault;
  *s.halted = 1u;
  return status;
}

// ============================================================================
// FP / SIMD Helpers (v2 only)
// ============================================================================

inline uint32_t ftype_bytes(uint32_t ftype) {
  if (ftype == 0u) return 4u;  // F32
  if (ftype == 1u) return 8u;  // F64
  if (ftype == 3u) return 2u;  // F16
  return 0u;
}

inline uint64_t vfp_expand_imm(uint32_t imm8, uint32_t ftype) {
  const uint64_t sign = (imm8 >> 7u) & 1ULL;
  const uint64_t b = (imm8 >> 6u) & 1ULL;
  const uint64_t not_b = b ^ 1ULL;
  const uint64_t ef = (imm8 >> 4u) & 3ULL;
  const uint64_t frac4 = imm8 & 0xFULL;
  if (ftype == 3u) {  // F16
    const uint64_t exp = (not_b << 4u) | (b ? 0x0CULL : 0ULL) | ef;
    return (sign << 15u) | (exp << 10u) | (frac4 << 6u);
  }
  if (ftype == 0u) {  // F32
    const uint64_t exp = (not_b << 7u) | (b ? 0x7CULL : 0ULL) | ef;
    return (sign << 31u) | (exp << 23u) | (frac4 << 19u);
  }
  // F64
  const uint64_t exp = (not_b << 10u) | (b ? 0x3FCULL : 0ULL) | ef;
  return (sign << 63u) | (exp << 52u) | (frac4 << 48u);
}

inline bool decode_imm5_esize_index(uint32_t imm5, uint32_t& out_esize, uint32_t& out_index) {
  if ((imm5 & 0x1Fu) == 0u) return false;
  uint32_t tz = 0u;
  while (((imm5 >> tz) & 1u) == 0u) ++tz;
  if (tz > 3u) return false;
  out_esize = 1u << tz;  // 1, 2, 4, or 8 bytes
  out_index = imm5 >> (tz + 1u);
  return true;
}

// Execute FP & SIMD instructions for v2. Returns true if insn was handled (with out_status set).
bool try_exec_fp_simd(const EmuCoreView& s, EmuInitShadow* sh,
                      const uint8_t* code_ptr, uint32_t eff_len,
                      uint32_t insn, uint64_t cur_pc, uint64_t next_pc,
                      HexStatus& out_status) {
  if (s.v == nullptr) return false;

  const uint32_t fpcr = *s.fpcr;
  uint32_t* fpsr = s.fpsr;

  // --------------------------------------------------------------------------
  // A. FP/SIMD Load & Store
  // --------------------------------------------------------------------------

  // A1. LDR Literal (SIMD&FP: bit 26 V == 1)
  if ((insn & 0x3F000000u) == 0x1C000000u) {
    const uint32_t opc = (insn >> 30u) & 3u;
    if (opc == 3u) return false;
    const uint32_t width = (opc == 0u) ? 4u : ((opc == 1u) ? 8u : 16u);
    const int64_t delta = sign_extend((insn >> 5u) & 0x7FFFFu, 19u) << 2;
    const uint64_t addr = cur_pc + static_cast<uint64_t>(delta);
    const uint32_t rt = insn & 31u;
    uint8_t buf[16] = {};
    if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, width, buf)) {
      out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    write_v(s, sh, rt, buf);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // A2. Load/Store Pair (SIMD&FP: LDP/STP, bit 26 V == 1)
  if ((insn & 0x3E000000u) == 0x2C000000u) {
    const uint32_t opc = (insn >> 30u) & 3u;
    const uint32_t mode = (insn >> 23u) & 3u;
    const bool is_load = ((insn >> 22u) & 1u) != 0u;
    if (opc == 3u || mode == 0u) return false;
    const uint32_t width = (opc == 0u) ? 4u : ((opc == 1u) ? 8u : 16u);
    const int64_t imm7 = sign_extend((insn >> 15u) & 0x7Fu, 7u) * static_cast<int64_t>(width);
    const uint32_t rt2 = (insn >> 10u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(s, sh, rn, true, true, base)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const uint64_t addr = (mode == 1u) ? base : (base + static_cast<uint64_t>(imm7));
    if (addr > UINT64_MAX - static_cast<uint64_t>(width)) {
      out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const uint64_t addr2 = addr + static_cast<uint64_t>(width);

    if (is_load) {
      uint8_t b1[16] = {};
      uint8_t b2[16] = {};
      if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, width, b1) ||
          !mem_read_bytes(s, sh, code_ptr, eff_len, addr2, width, b2)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      write_v(s, sh, rt, b1);
      write_v(s, sh, rt2, b2);
    } else {
      uint8_t b1[16] = {};
      uint8_t b2[16] = {};
      if (!read_v(s, rt, b1) || !read_v(s, rt2, b2)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      if (!mem_can_write(s, addr, width) || !mem_can_write(s, addr2, width)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      mem_write_bytes(s, sh, addr, width, b1);
      mem_write_bytes(s, sh, addr2, width, b2);
    }
    if (mode == 1u || mode == 3u) {
      write_gpr(s, sh, rn, base + static_cast<uint64_t>(imm7), true, true);
    }
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // A3. Load/Store Register (Unsigned Offset, SIMD&FP: bit 26 V == 1)
  if ((insn & 0x3F000000u) == 0x3D000000u) {
    const uint32_t size = (insn >> 30u) & 3u;
    const uint32_t opc = (insn >> 22u) & 3u;
    const uint32_t scale = ((opc & 2u) << 1u) | size;
    if (scale > 4u) return false;
    const bool is_load = (opc & 1u) != 0u;
    const uint32_t width = 1u << scale;
    const uint64_t imm = static_cast<uint64_t>((insn >> 10u) & 0xFFFu) << scale;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(s, sh, rn, true, true, base)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const uint64_t addr = base + imm;
    if (is_load) {
      uint8_t buf[16] = {};
      if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      write_v(s, sh, rt, buf);
    } else {
      uint8_t buf[16] = {};
      if (!read_v(s, rt, buf)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      if (!mem_write_bytes(s, sh, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
    }
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // A4. Load/Store Register (Pre/Post-index, SIMD&FP: bit 26 V == 1)
  if ((insn & 0x3F200400u) == 0x3C000400u) {
    const uint32_t size = (insn >> 30u) & 3u;
    const uint32_t opc = (insn >> 22u) & 3u;
    const uint32_t scale = ((opc & 2u) << 1u) | size;
    if (scale > 4u) return false;
    const bool is_load = (opc & 1u) != 0u;
    const uint32_t mode = (insn >> 10u) & 3u;
    const uint32_t width = 1u << scale;
    const int64_t imm9 = sign_extend((insn >> 12u) & 0x1FFu, 9u);
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(s, sh, rn, true, true, base)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const uint64_t addr = (mode == 1u) ? base : (base + static_cast<uint64_t>(imm9));
    if (is_load) {
      uint8_t buf[16] = {};
      if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      write_v(s, sh, rt, buf);
    } else {
      uint8_t buf[16] = {};
      if (!read_v(s, rt, buf)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      if (!mem_write_bytes(s, sh, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
    }
    write_gpr(s, sh, rn, base + static_cast<uint64_t>(imm9), true, true);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // A5. Load/Store Register (Register Offset, SIMD&FP: bit 26 V == 1)
  if ((insn & 0x3F200C00u) == 0x3C200800u) {
    const uint32_t size = (insn >> 30u) & 3u;
    const uint32_t opc = (insn >> 22u) & 3u;
    const uint32_t scale = ((opc & 2u) << 1u) | size;
    const uint32_t opt = (insn >> 13u) & 7u;
    if (scale > 4u || (opt != 2u && opt != 3u && opt != 6u && opt != 7u)) return false;
    const bool is_load = (opc & 1u) != 0u;
    const uint32_t width = 1u << scale;
    const uint32_t S = (insn >> 12u) & 1u;
    const uint32_t shift = S ? scale : 0u;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    uint64_t idx_val = 0ULL;
    if (!read_gpr(s, sh, rn, true, true, base) ||
        !read_gpr(s, sh, rm, false, true, idx_val)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    if (opt == 2u) idx_val &= 0xFFFFFFFFULL;
    else if (opt == 6u) idx_val = static_cast<uint64_t>(sign_extend(idx_val, 32u));
    const uint64_t addr = base + (idx_val << shift);
    if (is_load) {
      uint8_t buf[16] = {};
      if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      write_v(s, sh, rt, buf);
    } else {
      uint8_t buf[16] = {};
      if (!read_v(s, rt, buf)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      if (!mem_write_bytes(s, sh, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
    }
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // A6. Load/Store Register (Unscaled Immediate: LDUR/STUR, SIMD&FP: bit 26 V == 1)
  if ((insn & 0x3F200C00u) == 0x3C000000u) {
    const uint32_t size = (insn >> 30u) & 3u;
    const uint32_t opc = (insn >> 22u) & 3u;
    const uint32_t scale = ((opc & 2u) << 1u) | size;
    if (scale > 4u) return false;
    const bool is_load = (opc & 1u) != 0u;
    const uint32_t width = 1u << scale;
    const int64_t imm9 = sign_extend((insn >> 12u) & 0x1FFu, 9u);
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(s, sh, rn, true, true, base)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const uint64_t addr = base + static_cast<uint64_t>(imm9);
    if (is_load) {
      uint8_t buf[16] = {};
      if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      write_v(s, sh, rt, buf);
    } else {
      uint8_t buf[16] = {};
      if (!read_v(s, rt, buf)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      if (!mem_write_bytes(s, sh, addr, width, buf)) {
        out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
    }
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // A7. SIMD LD1 / ST1 (multiple structures: no-offset & post-index)
  if ((insn & 0xBFBF0000u) == 0x0C000000u || (insn & 0xBFA00000u) == 0x0C800000u) {
    const bool is_post = ((insn >> 23u) & 1u) != 0u;
    if (is_post && (((insn >> 21u) & 1u) != 0u)) return false;
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const bool is_load = ((insn >> 22u) & 1u) != 0u;
    const uint32_t opcode = (insn >> 12u) & 0xFu;
    uint32_t nregs = 0u;
    if (opcode == 0x7u) nregs = 1u;
    else if (opcode == 0xAu) nregs = 2u;
    else if (opcode == 0x6u) nregs = 3u;
    else if (opcode == 0x2u) nregs = 4u;
    else return false;

    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rt = insn & 31u;
    uint64_t base = 0ULL;
    if (!read_gpr(s, sh, rn, true, true, base)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }

    if (is_load) {
      uint8_t regs[4][16] = {};
      for (uint32_t r = 0u; r < nregs; ++r) {
        const uint64_t addr = base + static_cast<uint64_t>(r * datasize);
        if (!mem_read_bytes(s, sh, code_ptr, eff_len, addr, datasize, regs[r])) {
          out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
          return true;
        }
      }
      for (uint32_t r = 0u; r < nregs; ++r) {
        write_v(s, sh, (rt + r) & 31u, regs[r]);
      }
    } else {
      uint8_t regs[4][16] = {};
      for (uint32_t r = 0u; r < nregs; ++r) {
        if (!read_v(s, (rt + r) & 31u, regs[r])) {
          out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
          return true;
        }
        const uint64_t addr = base + static_cast<uint64_t>(r * datasize);
        if (!mem_can_write(s, addr, datasize)) {
          out_status = set_fault(s, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
          return true;
        }
      }
      for (uint32_t r = 0u; r < nregs; ++r) {
        const uint64_t addr = base + static_cast<uint64_t>(r * datasize);
        mem_write_bytes(s, sh, addr, datasize, regs[r]);
      }
    }

    if (is_post) {
      const uint32_t rm = (insn >> 16u) & 31u;
      uint64_t off = static_cast<uint64_t>(nregs * datasize);
      if (rm != 31u) {
        if (!read_gpr(s, sh, rm, false, true, off)) {
          out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
          return true;
        }
      }
      write_gpr(s, sh, rn, base + off, true, true);
    }
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // --------------------------------------------------------------------------
  // B. Scalar Floating-Point Instructions
  // --------------------------------------------------------------------------

  // B1. Conversion between FP and Integer + FMOV (general)
  // <sf:1> 00 11110 <ftype:2> 1 <rmode:2> <opcode:3> 000000 <Rn:5> <Rd:5>
  if ((insn & 0x7F20FC00u) == 0x1E200000u) {
    const bool is64 = ((insn >> 31u) & 1u) != 0u;
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t rmode = (insn >> 19u) & 3u;
    const uint32_t opcode = (insn >> 16u) & 7u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;

    // FMOV (general): rmode=00 (or 01 for top half of Vd.D[1]), opcode=6 (FP->GPR) or 7 (GPR->FP)
    if (opcode == 6u || opcode == 7u) {
      if (rmode == 1u) {
        if (!is64 || ftype != 2u) return false;
        if (opcode == 6u) {  // FMOV Xd, Vn.D[1]
          uint8_t buf[16] = {};
          if (!read_v(s, rn, buf)) {
            out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
            return true;
          }
          write_gpr(s, sh, rd, read_le_bytes(buf + 8u, 8u), false, true);
        } else {  // FMOV Vd.D[1], Xn
          uint64_t val = 0ULL;
          if (!read_gpr(s, sh, rn, false, true, val)) {
            out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
            return true;
          }
          uint8_t buf[16] = {};
          if (((*s.v_init_mask >> rd) & 1u) != 0u) {
            for (uint32_t i = 0u; i < 16u; ++i) buf[i] = s.v[rd][i];
          }
          write_le_bytes(buf + 8u, 8u, val);
          write_v(s, sh, rd, buf);
        }
        *s.pc = next_pc;
        out_status = HEX_OK;
        return true;
      }
      if (rmode != 0u) return false;
      const uint32_t fbytes = ftype_bytes(ftype);
      if (fbytes == 0u) return false;
      if ((ftype == 0u && is64) || (ftype == 1u && !is64)) return false;

      if (opcode == 6u) {  // FP -> GPR
        uint64_t v = 0ULL;
        if (!read_v_scalar(s, rn, fbytes, v)) {
          out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
          return true;
        }
        write_gpr(s, sh, rd, v, false, is64);
      } else {  // GPR -> FP
        uint64_t v = 0ULL;
        if (!read_gpr(s, sh, rn, false, is64, v)) {
          out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
          return true;
        }
        write_v_scalar(s, sh, rd, v, fbytes);
      }
      *s.pc = next_pc;
      out_status = HEX_OK;
      return true;
    }

    // SCVTF / UCVTF: rmode=00, opcode=2 (SCVTF) or 3 (UCVTF)
    if (rmode == 0u && (opcode == 2u || opcode == 3u)) {
      const uint32_t fbytes = ftype_bytes(ftype);
      if (fbytes == 0u) return false;
      uint64_t iv = 0ULL;
      if (!read_gpr(s, sh, rn, false, is64, iv)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      uint64_t fv = 0ULL;
      const bool is_unsigned = (opcode == 3u);
      if (ftype == 3u) {
        if (is64) fv = is_unsigned ? ucvtf_u64_to_f16(iv, fpcr, fpsr) : scvtf_i64_to_f16(static_cast<int64_t>(iv), fpcr, fpsr);
        else      fv = is_unsigned ? ucvtf_u32_to_f16(static_cast<uint32_t>(iv), fpcr, fpsr) : scvtf_i32_to_f16(static_cast<int32_t>(static_cast<uint32_t>(iv)), fpcr, fpsr);
      } else if (ftype == 0u) {
        if (is64) fv = is_unsigned ? ucvtf_u64_to_f32(iv, fpcr, fpsr) : scvtf_i64_to_f32(static_cast<int64_t>(iv), fpcr, fpsr);
        else      fv = is_unsigned ? ucvtf_u32_to_f32(static_cast<uint32_t>(iv), fpcr, fpsr) : scvtf_i32_to_f32(static_cast<int32_t>(static_cast<uint32_t>(iv)), fpcr, fpsr);
      } else {
        if (is64) fv = is_unsigned ? ucvtf_u64_to_f64(iv, fpcr, fpsr) : scvtf_i64_to_f64(static_cast<int64_t>(iv), fpcr, fpsr);
        else      fv = is_unsigned ? ucvtf_u32_to_f64(static_cast<uint32_t>(iv), fpcr, fpsr) : scvtf_i32_to_f64(static_cast<int32_t>(static_cast<uint32_t>(iv)), fpcr, fpsr);
      }
      write_v_scalar(s, sh, rd, fv, fbytes);
      *s.pc = next_pc;
      out_status = HEX_OK;
      return true;
    }

    // FCVTZS / FCVTZU: rmode=11 (3), opcode=0 (FCVTZS) or 1 (FCVTZU)
    if (rmode == 3u && (opcode == 0u || opcode == 1u)) {
      const uint32_t fbytes = ftype_bytes(ftype);
      if (fbytes == 0u) return false;
      uint64_t fv = 0ULL;
      if (!read_v_scalar(s, rn, fbytes, fv)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
      uint64_t iv = 0ULL;
      const bool is_unsigned = (opcode == 1u);
      if (ftype == 3u) {
        const uint16_t h = static_cast<uint16_t>(fv);
        if (is64) iv = is_unsigned ? fcvtzu_f16_to_u64(h, fpcr, fpsr) : static_cast<uint64_t>(fcvtzs_f16_to_i64(h, fpcr, fpsr));
        else      iv = is_unsigned ? fcvtzu_f16_to_u32(h, fpcr, fpsr) : static_cast<uint32_t>(fcvtzs_f16_to_i32(h, fpcr, fpsr));
      } else if (ftype == 0u) {
        const uint32_t f = static_cast<uint32_t>(fv);
        if (is64) iv = is_unsigned ? fcvtzu_f32_to_u64(f, fpcr, fpsr) : static_cast<uint64_t>(fcvtzs_f32_to_i64(f, fpcr, fpsr));
        else      iv = is_unsigned ? fcvtzu_f32_to_u32(f, fpcr, fpsr) : static_cast<uint32_t>(fcvtzs_f32_to_i32(f, fpcr, fpsr));
      } else {
        if (is64) iv = is_unsigned ? fcvtzu_f64_to_u64(fv, fpcr, fpsr) : static_cast<uint64_t>(fcvtzs_f64_to_i64(fv, fpcr, fpsr));
        else      iv = is_unsigned ? fcvtzu_f64_to_u32(fv, fpcr, fpsr) : static_cast<uint32_t>(fcvtzs_f64_to_i32(fv, fpcr, fpsr));
      }
      write_gpr(s, sh, rd, iv, false, is64);
      *s.pc = next_pc;
      out_status = HEX_OK;
      return true;
    }

    return false;
  }

  // B2. FMOV (immediate): 0001 1110 <ftype:2> 1 <imm8:8> 100 00000 <Rd:5>
  if ((insn & 0xFF201FE0u) == 0x1E201000u) {
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t fbytes = ftype_bytes(ftype);
    if (fbytes == 0u) return false;
    const uint32_t imm8 = (insn >> 13u) & 0xFFu;
    const uint32_t rd = insn & 31u;
    write_v_scalar(s, sh, rd, vfp_expand_imm(imm8, ftype), fbytes);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // B3. FP Compare (FCMP / FCMPE): 0001 1110 <ftype:2> 1 <Rm:5> 00 1000 <Rn:5> <E:1><Z:1>000
  if ((insn & 0xFF20FC07u) == 0x1E202000u) {
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t fbytes = ftype_bytes(ftype);
    if (fbytes == 0u) return false;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const bool signal_qnan = ((insn >> 4u) & 1u) != 0u;
    const bool with_zero = ((insn >> 3u) & 1u) != 0u;
    uint64_t a = 0ULL;
    uint64_t b = 0ULL;
    if (!read_v_scalar(s, rn, fbytes, a)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    if (!with_zero) {
      if (!read_v_scalar(s, rm, fbytes, b)) {
        out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
        return true;
      }
    }
    uint32_t nzcv = 0u;
    if (ftype == 3u) nzcv = fcmp16(static_cast<uint16_t>(a), static_cast<uint16_t>(b), fpcr, fpsr, signal_qnan);
    else if (ftype == 0u) nzcv = fcmp32(static_cast<uint32_t>(a), static_cast<uint32_t>(b), fpcr, fpsr, signal_qnan);
    else nzcv = fcmp64(a, b, fpcr, fpsr, signal_qnan);
    set_nzcv(s, sh, nzcv);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // B4. FP Conditional Select (FCSEL): 0001 1110 <ftype:2> 1 <Rm:5> <cond:4> 11 <Rn:5> <Rd:5>
  if ((insn & 0xFF200C00u) == 0x1E200C00u) {
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t fbytes = ftype_bytes(ftype);
    if (fbytes == 0u) return false;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t cond = (insn >> 12u) & 15u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    if ((cond >> 1u) != 7u && !sh->nzcv_known) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint64_t res = 0ULL;
    const uint32_t src_reg = eval_cond(*s.nzcv, cond) ? rn : rm;
    if (!read_v_scalar(s, src_reg, fbytes, res)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    write_v_scalar(s, sh, rd, res, fbytes);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // B5. FP Data-Processing (1 source): FMOV(reg), FABS, FNEG, FSQRT, FCVT
  // 0001 1110 <ftype:2> 1 <opcode:6> 10000 <Rn:5> <Rd:5>
  if ((insn & 0xFF207C00u) == 0x1E204000u) {
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t fbytes = ftype_bytes(ftype);
    if (fbytes == 0u) return false;
    const uint32_t opcode = (insn >> 15u) & 0x3Fu;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL;
    if (!read_v_scalar(s, rn, fbytes, a)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint64_t res = 0ULL;
    uint32_t out_bytes = fbytes;
    if (opcode == 0x00u) {  // FMOV
      res = a;
    } else if (opcode == 0x01u) {  // FABS
      if (ftype == 3u) res = fabs16(static_cast<uint16_t>(a));
      else if (ftype == 0u) res = fabs32(static_cast<uint32_t>(a));
      else res = fabs64(a);
    } else if (opcode == 0x02u) {  // FNEG
      if (ftype == 3u) res = fneg16(static_cast<uint16_t>(a));
      else if (ftype == 0u) res = fneg32(static_cast<uint32_t>(a));
      else res = fneg64(a);
    } else if (opcode == 0x03u) {  // FSQRT
      if (ftype == 3u) res = fsqrt16(static_cast<uint16_t>(a), fpcr, fpsr);
      else if (ftype == 0u) res = fsqrt32(static_cast<uint32_t>(a), fpcr, fpsr);
      else res = fsqrt64(a, fpcr, fpsr);
    } else if (opcode == 0x04u) {  // FCVT to F32
      if (ftype == 0u) return false;
      out_bytes = 4u;
      res = (ftype == 3u) ? fcvt_f16_to_f32(static_cast<uint16_t>(a), fpcr, fpsr)
                          : fcvt_f64_to_f32(a, fpcr, fpsr);
    } else if (opcode == 0x05u) {  // FCVT to F64
      if (ftype == 1u) return false;
      out_bytes = 8u;
      res = (ftype == 3u) ? fcvt_f16_to_f64(static_cast<uint16_t>(a), fpcr, fpsr)
                          : fcvt_f32_to_f64(static_cast<uint32_t>(a), fpcr, fpsr);
    } else if (opcode == 0x07u) {  // FCVT to F16
      if (ftype == 3u) return false;
      out_bytes = 2u;
      res = (ftype == 0u) ? fcvt_f32_to_f16(static_cast<uint32_t>(a), fpcr, fpsr)
                          : fcvt_f64_to_f16(a, fpcr, fpsr);
    } else {
      return false;
    }
    write_v_scalar(s, sh, rd, res, out_bytes);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // B6. FP Data-Processing (2 source): FMUL, FDIV, FADD, FSUB, FMAX, FMIN, FMAXNM, FMINNM, FNMUL
  // 0001 1110 <ftype:2> 1 <Rm:5> <opcode:4> 10 <Rn:5> <Rd:5>
  if ((insn & 0xFF200C00u) == 0x1E200800u) {
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t fbytes = ftype_bytes(ftype);
    if (fbytes == 0u) return false;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t opcode = (insn >> 12u) & 0xFu;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    if (opcode > 8u) return false;
    uint64_t a = 0ULL;
    uint64_t b = 0ULL;
    if (!read_v_scalar(s, rn, fbytes, a) || !read_v_scalar(s, rm, fbytes, b)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint64_t res = 0ULL;
    if (ftype == 3u) {
      const uint16_t ha = static_cast<uint16_t>(a);
      const uint16_t hb = static_cast<uint16_t>(b);
      switch (opcode) {
        case 0u: res = fmul16(ha, hb, fpcr, fpsr); break;
        case 1u: res = fdiv16(ha, hb, fpcr, fpsr); break;
        case 2u: res = fadd16(ha, hb, fpcr, fpsr); break;
        case 3u: res = fsub16(ha, hb, fpcr, fpsr); break;
        case 4u: res = fmax16(ha, hb, fpcr, fpsr); break;
        case 5u: res = fmin16(ha, hb, fpcr, fpsr); break;
        case 6u: res = fmaxnm16(ha, hb, fpcr, fpsr); break;
        case 7u: res = fminnm16(ha, hb, fpcr, fpsr); break;
        case 8u: res = fneg16(fmul16(ha, hb, fpcr, fpsr)); break;
        default: return false;
      }
    } else if (ftype == 0u) {
      const uint32_t fa = static_cast<uint32_t>(a);
      const uint32_t fb = static_cast<uint32_t>(b);
      switch (opcode) {
        case 0u: res = fmul32(fa, fb, fpcr, fpsr); break;
        case 1u: res = fdiv32(fa, fb, fpcr, fpsr); break;
        case 2u: res = fadd32(fa, fb, fpcr, fpsr); break;
        case 3u: res = fsub32(fa, fb, fpcr, fpsr); break;
        case 4u: res = fmax32(fa, fb, fpcr, fpsr); break;
        case 5u: res = fmin32(fa, fb, fpcr, fpsr); break;
        case 6u: res = fmaxnm32(fa, fb, fpcr, fpsr); break;
        case 7u: res = fminnm32(fa, fb, fpcr, fpsr); break;
        case 8u: res = fneg32(fmul32(fa, fb, fpcr, fpsr)); break;
        default: return false;
      }
    } else {
      switch (opcode) {
        case 0u: res = fmul64(a, b, fpcr, fpsr); break;
        case 1u: res = fdiv64(a, b, fpcr, fpsr); break;
        case 2u: res = fadd64(a, b, fpcr, fpsr); break;
        case 3u: res = fsub64(a, b, fpcr, fpsr); break;
        case 4u: res = fmax64(a, b, fpcr, fpsr); break;
        case 5u: res = fmin64(a, b, fpcr, fpsr); break;
        case 6u: res = fmaxnm64(a, b, fpcr, fpsr); break;
        case 7u: res = fminnm64(a, b, fpcr, fpsr); break;
        case 8u: res = fneg64(fmul64(a, b, fpcr, fpsr)); break;
        default: return false;
      }
    }
    write_v_scalar(s, sh, rd, res, fbytes);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // B7. FP Data-Processing (3 source): FMADD, FMSUB, FNMADD, FNMSUB
  // 0001 1111 <ftype:2> <o1:1> <Rm:5> <o0:1> <Ra:5> <Rn:5> <Rd:5>
  if ((insn & 0xFF000000u) == 0x1F000000u) {
    const uint32_t ftype = (insn >> 22u) & 3u;
    const uint32_t fbytes = ftype_bytes(ftype);
    if (fbytes == 0u) return false;
    const bool o1 = ((insn >> 21u) & 1u) != 0u;
    const bool o0 = ((insn >> 15u) & 1u) != 0u;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t ra = (insn >> 10u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t a = 0ULL, b = 0ULL, c = 0ULL;
    if (!read_v_scalar(s, rn, fbytes, a) ||
        !read_v_scalar(s, rm, fbytes, b) ||
        !read_v_scalar(s, ra, fbytes, c)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const bool neg_prod = (o1 != o0);  // FMSUB (o1=0,o0=1) and FNMADD (o1=1,o0=0)
    const bool neg_add = o1;           // FNMADD and FNMSUB
    uint64_t res = 0ULL;
    if (ftype == 3u) {
      uint16_t ha = static_cast<uint16_t>(a);
      const uint16_t hb = static_cast<uint16_t>(b);
      uint16_t hc = static_cast<uint16_t>(c);
      if (neg_prod) ha = fneg16(ha);
      if (neg_add)  hc = fneg16(hc);
      res = fmadd16(ha, hb, hc, fpcr, fpsr);
    } else if (ftype == 0u) {
      uint32_t fa = static_cast<uint32_t>(a);
      const uint32_t fb = static_cast<uint32_t>(b);
      uint32_t fc = static_cast<uint32_t>(c);
      if (neg_prod) fa = fneg32(fa);
      if (neg_add)  fc = fneg32(fc);
      res = fmadd32(fa, fb, fc, fpcr, fpsr);
    } else {
      if (neg_prod) a = fneg64(a);
      if (neg_add)  c = fneg64(c);
      res = fmadd64(a, b, c, fpcr, fpsr);
    }
    write_v_scalar(s, sh, rd, res, fbytes);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // --------------------------------------------------------------------------
  // C. SIMD Integer & Vector FP Instructions
  // --------------------------------------------------------------------------

  // C1. SIMD Vector ADD / SUB (.8B/.16B/.4H/.8H/.2S/.4S/.2D)
  // 0 <Q:1> <U:1> 01110 <size:2> 1 <Rm:5> 100001 <Rn:5> <Rd:5>
  if ((insn & 0x9F20FC00u) == 0x0E208400u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const bool is_sub = ((insn >> 29u) & 1u) != 0u;
    const uint32_t size = (insn >> 22u) & 3u;
    if (!Q && size == 3u) return false;
    const uint32_t esize = 1u << size;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t va[16] = {}, vb[16] = {}, vd[16] = {};
    if (!read_v(s, rn, va) || !read_v(s, rm, vb)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    for (uint32_t i = 0u; i < lanes; ++i) {
      const uint64_t a = read_le_bytes(va + i * esize, esize);
      const uint64_t b = read_le_bytes(vb + i * esize, esize);
      const uint64_t r = is_sub ? (a - b) : (a + b);
      write_le_bytes(vd + i * esize, esize, r);
    }
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C2. SIMD Bitwise Logic: AND, BIC, ORR, ORN, EOR, BSL, BIT, BIF
  // 0 <Q:1> <U:1> 01110 <size:2> 1 <Rm:5> 000111 <Rn:5> <Rd:5>
  if ((insn & 0x9F20FC00u) == 0x0E201C00u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t U = (insn >> 29u) & 1u;
    const uint32_t size = (insn >> 22u) & 3u;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t va[16] = {}, vb[16] = {}, vd[16] = {};
    if (!read_v(s, rn, va) || !read_v(s, rm, vb)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const bool reads_vd = (U == 1u && size != 0u);  // BSL / BIT / BIF
    if (reads_vd && !read_v(s, rd, vd)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint8_t out[16] = {};
    for (uint32_t i = 0u; i < datasize; ++i) {
      const uint8_t a = va[i];
      const uint8_t b = vb[i];
      const uint8_t d = vd[i];
      if (U == 0u) {
        if (size == 0u)      out[i] = static_cast<uint8_t>(a & b);
        else if (size == 1u) out[i] = static_cast<uint8_t>(a & ~b);
        else if (size == 2u) out[i] = static_cast<uint8_t>(a | b);
        else                 out[i] = static_cast<uint8_t>(a | ~b);
      } else {
        if (size == 0u)      out[i] = static_cast<uint8_t>(a ^ b);
        else if (size == 1u) out[i] = static_cast<uint8_t>((a & d) | (b & ~d));  // BSL
        else if (size == 2u) out[i] = static_cast<uint8_t>((a & b) | (d & ~b));  // BIT
        else                 out[i] = static_cast<uint8_t>((a & ~b) | (d & b));  // BIF
      }
    }
    write_v(s, sh, rd, out);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C3. SIMD DUP (general): 0 <Q:1> 0 01110000 <imm5:5> 000011 <Rn:5> <Rd:5>
  if ((insn & 0xBFE0FC00u) == 0x0E000C00u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t imm5 = (insn >> 16u) & 0x1Fu;
    uint32_t esize = 0u, dummy_idx = 0u;
    if (!decode_imm5_esize_index(imm5, esize, dummy_idx)) return false;
    if (!Q && esize == 8u) return false;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t val = 0ULL;
    if (!read_gpr(s, sh, rn, false, esize == 8u, val)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint8_t out[16] = {};
    for (uint32_t i = 0u; i < lanes; ++i) {
      write_le_bytes(out + i * esize, esize, val);
    }
    write_v(s, sh, rd, out);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C4. SIMD DUP (element): 0 <Q:1> 0 01110000 <imm5:5> 000001 <Rn:5> <Rd:5>
  if ((insn & 0xBFE0FC00u) == 0x0E000400u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t imm5 = (insn >> 16u) & 0x1Fu;
    uint32_t esize = 0u, idx = 0u;
    if (!decode_imm5_esize_index(imm5, esize, idx)) return false;
    if (!Q && esize == 8u) return false;
    if ((idx + 1u) * esize > 16u) return false;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t vn[16] = {};
    if (!read_v(s, rn, vn)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    const uint64_t elem = read_le_bytes(vn + idx * esize, esize);
    uint8_t out[16] = {};
    for (uint32_t i = 0u; i < lanes; ++i) {
      write_le_bytes(out + i * esize, esize, elem);
    }
    write_v(s, sh, rd, out);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C5. SIMD UMOV / SMOV: 0 <Q:1> 0 01110000 <imm5:5> 001<U:1>11 <Rn:5> <Rd:5>
  if ((insn & 0xBFE0EC00u) == 0x0E002C00u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const bool is_umov = ((insn >> 12u) & 1u) != 0u;
    const uint32_t imm5 = (insn >> 16u) & 0x1Fu;
    uint32_t esize = 0u, idx = 0u;
    if (!decode_imm5_esize_index(imm5, esize, idx)) return false;
    if ((idx + 1u) * esize > 16u) return false;
    if (is_umov && ((Q && esize != 8u) || (!Q && esize == 8u))) return false;
    if (!is_umov && (esize == 8u || (!Q && esize == 4u))) return false;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t vn[16] = {};
    if (!read_v(s, rn, vn)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint64_t val = read_le_bytes(vn + idx * esize, esize);
    if (!is_umov) {
      val = static_cast<uint64_t>(sign_extend(val, esize * 8u));
    }
    write_gpr(s, sh, rd, val, false, Q);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C6. SIMD INS (general): 010 01110000 <imm5:5> 000111 <Rn:5> <Rd:5>
  if ((insn & 0xFFE0FC00u) == 0x4E001C00u) {
    const uint32_t imm5 = (insn >> 16u) & 0x1Fu;
    uint32_t esize = 0u, idx = 0u;
    if (!decode_imm5_esize_index(imm5, esize, idx)) return false;
    if ((idx + 1u) * esize > 16u) return false;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint64_t val = 0ULL;
    if (!read_gpr(s, sh, rn, false, esize == 8u, val)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint8_t vd[16] = {};
    if (((*s.v_init_mask >> rd) & 1u) != 0u) {
      for (uint32_t i = 0u; i < 16u; ++i) vd[i] = s.v[rd][i];
    }
    write_le_bytes(vd + idx * esize, esize, val);
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C7. SIMD INS (element): 011 01110000 <imm5:5> 0 <imm4:4> 1 <Rn:5> <Rd:5>
  if ((insn & 0xFFE08400u) == 0x6E000400u) {
    const uint32_t imm5 = (insn >> 16u) & 0x1Fu;
    const uint32_t imm4 = (insn >> 11u) & 0xFu;
    uint32_t esize = 0u, dst_idx = 0u;
    if (!decode_imm5_esize_index(imm5, esize, dst_idx)) return false;
    uint32_t tz = 0u;
    while ((1u << tz) < esize) ++tz;
    const uint32_t src_idx = imm4 >> tz;
    if ((dst_idx + 1u) * esize > 16u || (src_idx + 1u) * esize > 16u) return false;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t vn[16] = {};
    if (!read_v(s, rn, vn)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    uint8_t vd[16] = {};
    if (((*s.v_init_mask >> rd) & 1u) != 0u) {
      for (uint32_t i = 0u; i < 16u; ++i) vd[i] = s.v[rd][i];
    }
    const uint64_t elem = read_le_bytes(vn + src_idx * esize, esize);
    write_le_bytes(vd + dst_idx * esize, esize, elem);
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C8. SIMD Modified Immediate (MOVI / MVNI / FMOV vector imm): immh == 0
  // 0 <Q:1> <op:1> 0111100000 <abc:3> <cmode:4> 01 <defgh:5> <Rd:5>
  if ((insn & 0x9FF80C00u) == 0x0F000400u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t op = (insn >> 29u) & 1u;
    const uint32_t abc = (insn >> 16u) & 7u;
    const uint32_t cmode = (insn >> 12u) & 0xFu;
    const uint32_t defgh = (insn >> 5u) & 0x1Fu;
    const uint32_t imm8 = (abc << 5u) | defgh;
    const uint32_t rd = insn & 31u;
    const uint32_t datasize = Q ? 16u : 8u;
    uint8_t out[16] = {};

    if ((cmode & 0x9u) == 0x0u) {
      // 32-bit shifted immediate (MOVI op=0 / MVNI op=1)
      const uint32_t sh_amt = ((cmode >> 1u) & 3u) * 8u;
      uint32_t w = imm8 << sh_amt;
      if (op == 1u) w = ~w;
      for (uint32_t off = 0u; off < datasize; off += 4u) write_le_bytes(out + off, 4u, w);
    } else if ((cmode & 0xDu) == 0x8u) {
      // 16-bit shifted immediate (MOVI op=0 / MVNI op=1)
      const uint32_t sh_amt = ((cmode >> 1u) & 1u) * 8u;
      uint16_t h = static_cast<uint16_t>(imm8 << sh_amt);
      if (op == 1u) h = static_cast<uint16_t>(~h);
      for (uint32_t off = 0u; off < datasize; off += 2u) write_le_bytes(out + off, 2u, h);
    } else if ((cmode & 0xEu) == 0xCu) {
      // 32-bit shifting ones (MSL)
      const uint32_t sh_amt = (1u + (cmode & 1u)) * 8u;
      uint32_t w = (imm8 << sh_amt) | ((1u << sh_amt) - 1u);
      if (op == 1u) w = ~w;
      for (uint32_t off = 0u; off < datasize; off += 4u) write_le_bytes(out + off, 4u, w);
    } else if (cmode == 0xEu) {
      if (op == 0u) {
        // MOVI 8-bit replicated
        for (uint32_t i = 0u; i < datasize; ++i) out[i] = static_cast<uint8_t>(imm8);
      } else {
        // MOVI 64-bit byte mask replicated
        for (uint32_t off = 0u; off < datasize; off += 8u) {
          for (uint32_t b = 0u; b < 8u; ++b) {
            out[off + b] = (((imm8 >> b) & 1u) != 0u) ? 0xFFu : 0x00u;
          }
        }
      }
    } else if (cmode == 0xFu) {
      if (op == 0u) {
        const uint32_t w = static_cast<uint32_t>(vfp_expand_imm(imm8, 0u));
        for (uint32_t off = 0u; off < datasize; off += 4u) write_le_bytes(out + off, 4u, w);
      } else if (Q) {
        const uint64_t d = vfp_expand_imm(imm8, 1u);
        for (uint32_t off = 0u; off < datasize; off += 8u) write_le_bytes(out + off, 8u, d);
      } else {
        return false;
      }
    } else {
      return false;
    }
    write_v(s, sh, rd, out);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C9. SIMD Shift by Immediate: SHL, USHR, SSHR (immh != 0)
  // 0 <Q:1> <U:1> 011110 <immh:4><immb:3> <opcode:5> 1 <Rn:5> <Rd:5>
  if ((insn & 0x9F800400u) == 0x0F000400u) {
    const uint32_t immh = (insn >> 19u) & 0xFu;
    if (immh == 0u) return false;
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t U = (insn >> 29u) & 1u;
    const uint32_t immb = (insn >> 16u) & 7u;
    const uint32_t opcode = (insn >> 11u) & 0x1Fu;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;

    uint32_t esize = 0u;
    if (immh == 1u) esize = 1u;
    else if ((immh & 0xEu) == 2u) esize = 2u;
    else if ((immh & 0xCu) == 4u) esize = 4u;
    else if ((immh & 0x8u) == 8u) esize = 8u;
    else return false;
    if (!Q && esize == 8u) return false;

    const bool is_shl  = (U == 0u && opcode == 0x0Au);
    const bool is_sshr = (U == 0u && opcode == 0x00u);
    const bool is_ushr = (U == 1u && opcode == 0x00u);
    if (!is_shl && !is_sshr && !is_ushr) return false;

    const uint32_t imm7 = (immh << 3u) | immb;
    const uint32_t ebits = esize * 8u;
    const uint32_t shift = is_shl ? (imm7 - ebits) : (2u * ebits - imm7);
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    uint8_t vn[16] = {}, vd[16] = {};
    if (!read_v(s, rn, vn)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    for (uint32_t i = 0u; i < lanes; ++i) {
      const uint64_t elem = read_le_bytes(vn + i * esize, esize);
      uint64_t r = 0ULL;
      if (is_shl) {
        r = (shift >= ebits) ? 0ULL : (elem << shift);
      } else if (is_ushr) {
        r = (shift >= ebits) ? 0ULL : (elem >> shift);
      } else {
        const int64_t se = sign_extend(elem, ebits);
        r = static_cast<uint64_t>((shift >= ebits) ? (se < 0 ? -1LL : 0LL) : (se >> shift));
      }
      write_le_bytes(vd + i * esize, esize, r);
    }
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C10. SIMD Compare (register): CMEQ, CMGT (signed), CMHI (unsigned)
  // CMEQ: 0 <Q:1> 1 01110 <size:2> 1 <Rm:5> 100011 <Rn:5> <Rd:5>
  // CMGT: 0 <Q:1> 0 01110 <size:2> 1 <Rm:5> 001101 <Rn:5> <Rd:5>
  // CMHI: 0 <Q:1> 1 01110 <size:2> 1 <Rm:5> 001101 <Rn:5> <Rd:5>
  if ((insn & 0xBF20FC00u) == 0x2E208C00u || (insn & 0x9F20FC00u) == 0x0E203400u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t U = (insn >> 29u) & 1u;
    const uint32_t size = (insn >> 22u) & 3u;
    if (!Q && size == 3u) return false;
    const bool is_eq = ((insn & 0x0000FC00u) == 0x00008C00u);
    const uint32_t esize = 1u << size;
    const uint32_t ebits = esize * 8u;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t va[16] = {}, vb[16] = {}, vd[16] = {};
    if (!read_v(s, rn, va) || !read_v(s, rm, vb)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    for (uint32_t i = 0u; i < lanes; ++i) {
      const uint64_t a = read_le_bytes(va + i * esize, esize);
      const uint64_t b = read_le_bytes(vb + i * esize, esize);
      bool cond = false;
      if (is_eq) cond = (a == b);
      else if (U == 1u) cond = (a > b);
      else cond = (sign_extend(a, ebits) > sign_extend(b, ebits));
      write_le_bytes(vd + i * esize, esize, cond ? ~0ULL : 0ULL);
    }
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C11. SIMD Compare (zero): CMEQ #0, CMGT #0
  // CMEQ #0: 0 <Q:1> 0 01110 <size:2> 10000 01001 10 <Rn:5> <Rd:5>
  // CMGT #0: 0 <Q:1> 0 01110 <size:2> 10000 01000 10 <Rn:5> <Rd:5>
  if ((insn & 0xBF3FFC00u) == 0x0E209800u || (insn & 0xBF3FFC00u) == 0x0E208800u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const uint32_t size = (insn >> 22u) & 3u;
    if (!Q && size == 3u) return false;
    const bool is_eq = ((insn & 0x00001000u) != 0u);
    const uint32_t esize = 1u << size;
    const uint32_t ebits = esize * 8u;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t va[16] = {}, vd[16] = {};
    if (!read_v(s, rn, va)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    for (uint32_t i = 0u; i < lanes; ++i) {
      const uint64_t a = read_le_bytes(va + i * esize, esize);
      const bool cond = is_eq ? (a == 0ULL) : (sign_extend(a, ebits) > 0);
      write_le_bytes(vd + i * esize, esize, cond ? ~0ULL : 0ULL);
    }
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C12. SIMD Vector FP: FADD / FSUB (.2S/.4S/.2D)
  // FADD: 0 <Q:1> 0 01110 0 <sz:1> 1 <Rm:5> 110101 <Rn:5> <Rd:5>
  // FSUB: 0 <Q:1> 0 01110 1 <sz:1> 1 <Rm:5> 110101 <Rn:5> <Rd:5>
  if ((insn & 0xBF20FC00u) == 0x0E20D400u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const bool is_sub = ((insn >> 23u) & 1u) != 0u;
    const bool is_f64 = ((insn >> 22u) & 1u) != 0u;
    if (is_f64 && !Q) return false;
    const uint32_t esize = is_f64 ? 8u : 4u;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t va[16] = {}, vb[16] = {}, vd[16] = {};
    if (!read_v(s, rn, va) || !read_v(s, rm, vb)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    for (uint32_t i = 0u; i < lanes; ++i) {
      if (is_f64) {
        const uint64_t a = read_le_bytes(va + i * 8u, 8u);
        const uint64_t b = read_le_bytes(vb + i * 8u, 8u);
        const uint64_t r = is_sub ? fsub64(a, b, fpcr, fpsr) : fadd64(a, b, fpcr, fpsr);
        write_le_bytes(vd + i * 8u, 8u, r);
      } else {
        const uint32_t a = static_cast<uint32_t>(read_le_bytes(va + i * 4u, 4u));
        const uint32_t b = static_cast<uint32_t>(read_le_bytes(vb + i * 4u, 4u));
        const uint32_t r = is_sub ? fsub32(a, b, fpcr, fpsr) : fadd32(a, b, fpcr, fpsr);
        write_le_bytes(vd + i * 4u, 4u, r);
      }
    }
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  // C13. SIMD Vector FP: FMUL / FDIV (.2S/.4S/.2D)
  // FMUL: 0 <Q:1> 1 01110 0 <sz:1> 1 <Rm:5> 110111 <Rn:5> <Rd:5>
  // FDIV: 0 <Q:1> 1 01110 0 <sz:1> 1 <Rm:5> 111111 <Rn:5> <Rd:5>
  if ((insn & 0xBFA0FC00u) == 0x2E20DC00u || (insn & 0xBFA0FC00u) == 0x2E20FC00u) {
    const bool Q = ((insn >> 30u) & 1u) != 0u;
    const bool is_f64 = ((insn >> 22u) & 1u) != 0u;
    const bool is_div = ((insn & 0x00002000u) != 0u);
    if (is_f64 && !Q) return false;
    const uint32_t esize = is_f64 ? 8u : 4u;
    const uint32_t datasize = Q ? 16u : 8u;
    const uint32_t lanes = datasize / esize;
    const uint32_t rm = (insn >> 16u) & 31u;
    const uint32_t rn = (insn >> 5u) & 31u;
    const uint32_t rd = insn & 31u;
    uint8_t va[16] = {}, vb[16] = {}, vd[16] = {};
    if (!read_v(s, rn, va) || !read_v(s, rm, vb)) {
      out_status = set_fault(s, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      return true;
    }
    for (uint32_t i = 0u; i < lanes; ++i) {
      if (is_f64) {
        const uint64_t a = read_le_bytes(va + i * 8u, 8u);
        const uint64_t b = read_le_bytes(vb + i * 8u, 8u);
        const uint64_t r = is_div ? fdiv64(a, b, fpcr, fpsr) : fmul64(a, b, fpcr, fpsr);
        write_le_bytes(vd + i * 8u, 8u, r);
      } else {
        const uint32_t a = static_cast<uint32_t>(read_le_bytes(va + i * 4u, 4u));
        const uint32_t b = static_cast<uint32_t>(read_le_bytes(vb + i * 4u, 4u));
        const uint32_t r = is_div ? fdiv32(a, b, fpcr, fpsr) : fmul32(a, b, fpcr, fpsr);
        write_le_bytes(vd + i * 4u, 4u, r);
      }
    }
    write_v(s, sh, rd, vd);
    *s.pc = next_pc;
    out_status = HEX_OK;
    return true;
  }

  return false;
}

// ============================================================================
// Unified Core Step (shared by v1 and v2)
// ============================================================================

HexStatus emu_step_core(const EmuCoreView& state, const uint8_t* code_ptr, uint32_t code_len) {
  if (*state.halted != 0u) {
    return (*state.fault_code == HEX_ARM64_FAULT_HALTED_RET) ? HEX_OK : HEX_ERR_RESOURCE_LIMIT;
  }

  EmuInitShadow* sh = find_shadow(state.key);
  if (sh == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  sync_external_writes(state, sh);

  if (*state.pc == HEX_ARM64_EMU_SENTINEL_LR) {
    return set_fault(state, HEX_ARM64_FAULT_HALTED_RET, HEX_OK);
  }

  if (*state.step_count >= *state.step_limit) {
    return set_fault(state, HEX_ARM64_FAULT_STEP_LIMIT, HEX_ERR_RESOURCE_LIMIT);
  }

  const uint32_t eff_len = (code_len < *state.code_len) ? code_len : *state.code_len;
  if ((*state.pc & 3ULL) != 0ULL || *state.pc < *state.code_va || eff_len < 4u ||
      (*state.pc - *state.code_va) > static_cast<uint64_t>(eff_len - 4u)) {
    return set_fault(state, HEX_ARM64_FAULT_PC_OOB, HEX_ERR_RESOURCE_LIMIT);
  }

  const uint32_t insn_off = static_cast<uint32_t>(*state.pc - *state.code_va);
  const uint32_t insn = read_u32_le(code_ptr + insn_off);
  const uint64_t cur_pc = *state.pc;
  uint64_t next_pc = cur_pc + 4ULL;
  ++(*state.step_count);

  // 1. NOP / PAC / BTI hints
  if ((insn & 0xFFFFF01Fu) == 0xD503201Fu) {
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 2. Unconditional Branch Register: BR / BLR / RET
  if ((insn & 0xFFFFFC1Fu) == 0xD61F0000u) {
    const uint32_t rn = (insn >> 5) & 31u;
    uint64_t target = 0ULL;
    if (!read_gpr(state, sh, rn, false, true, target)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    *state.pc = target;
    return HEX_OK;
  }
  if ((insn & 0xFFFFFC1Fu) == 0xD63F0000u) {
    const uint32_t rn = (insn >> 5) & 31u;
    uint64_t target = 0ULL;
    if (!read_gpr(state, sh, rn, false, true, target)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    write_gpr(state, sh, 30u, next_pc, false, true);
    *state.pc = target;
    return HEX_OK;
  }
  if ((insn & 0xFFFFFC1Fu) == 0xD65F0000u || insn == 0xD65F0BFFu || insn == 0xD65F0FFFu) {
    const uint32_t rn = (insn == 0xD65F0BFFu || insn == 0xD65F0FFFu) ? 30u : ((insn >> 5) & 31u);
    uint64_t target = 0ULL;
    if (!read_gpr(state, sh, rn, false, true, target)) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    *state.pc = target;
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
    *state.pc = cur_pc + static_cast<uint64_t>(delta);
    return HEX_OK;
  }

  // 4. Conditional Branch: B.cond
  if ((insn & 0xFF000010u) == 0x54000000u) {
    const uint32_t cond = insn & 0xFu;
    if ((cond >> 1) != 7u && !sh->nzcv_known) {
      return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
    }
    if (eval_cond(*state.nzcv, cond)) {
      const int64_t delta = sign_extend((insn >> 5) & 0x7FFFFu, 19u) << 2;
      next_pc = cur_pc + static_cast<uint64_t>(delta);
    }
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 13b. Data Processing 3-source (64-bit widening/high multiply):
  // SMADDL/SMSUBL (SMULL/SMNEGL), UMADDL/UMSUBL (UMULL/UMNEGL), SMULH, UMULH.
  // ARMv8-A C4.1.94: sf=1, op54=00, bits[28:24]=11011.
  if ((insn & 0xFF000000u) == 0x9B000000u) {
    const uint32_t op31 = (insn >> 21) & 7u;
    const bool o0 = ((insn >> 15) & 1u) != 0u;
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t ra = (insn >> 10) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    if (op31 == 1u || op31 == 5u) {
      // SMADDL/SMSUBL (op31=1) and UMADDL/UMSUBL (op31=5): 32x32 -> 64 +/- Ra.
      uint64_t a = 0ULL;
      uint64_t b = 0ULL;
      uint64_t acc = 0ULL;
      if (!read_gpr(state, sh, rn, false, false, a) ||
          !read_gpr(state, sh, rm, false, false, b) ||
          !read_gpr(state, sh, ra, false, true, acc)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      uint64_t prod = 0ULL;
      if (op31 == 1u) {
        const int64_t sa = static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(a)));
        const int64_t sb = static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(b)));
        prod = static_cast<uint64_t>(sa * sb);
      } else {
        prod = static_cast<uint64_t>(static_cast<uint32_t>(a)) *
               static_cast<uint64_t>(static_cast<uint32_t>(b));
      }
      const uint64_t res = o0 ? (acc - prod) : (acc + prod);
      write_gpr(state, sh, rd, res, false, true);
      *state.pc = next_pc;
      return HEX_OK;
    }
    if ((op31 == 2u || op31 == 6u) && !o0) {
      // SMULH (op31=2) / UMULH (op31=6): upper 64 bits of 64x64 product; Ra is ignored.
      uint64_t a = 0ULL;
      uint64_t b = 0ULL;
      if (!read_gpr(state, sh, rn, false, true, a) ||
          !read_gpr(state, sh, rm, false, true, b)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      const uint64_t a_lo = static_cast<uint32_t>(a);
      const uint64_t a_hi = a >> 32;
      const uint64_t b_lo = static_cast<uint32_t>(b);
      const uint64_t b_hi = b >> 32;
      const uint64_t p0 = a_lo * b_lo;
      const uint64_t p1 = a_lo * b_hi;
      const uint64_t p2 = a_hi * b_lo;
      const uint64_t p3 = a_hi * b_hi;
      const uint64_t mid = (p0 >> 32) + static_cast<uint32_t>(p1) + static_cast<uint32_t>(p2);
      uint64_t hi = p3 + (p1 >> 32) + (p2 >> 32) + (mid >> 32);
      if (op31 == 2u) {
        if ((a >> 63) != 0ULL) hi -= b;
        if ((b >> 63) != 0ULL) hi -= a;
      }
      write_gpr(state, sh, rd, hi, false, true);
      *state.pc = next_pc;
      return HEX_OK;
    }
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
    if (eval_cond(*state.nzcv, cond)) {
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
    *state.pc = next_pc;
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
    // ARM64-R1-D6-001: CCMP X3,X4,#11,NE with Z=1 sets NZCV to 11
    // independently of X3 and X4. See test_conditional_compare_reads.
    if (eval_cond(*state.nzcv, cond)) {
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
      const uint64_t res = is_sub ? (a - b) : (a + b);
      set_nzcv(state, sh, is_sub ? compute_sub_flags(a, b, res, is64)
                                 : compute_add_flags(a, b, res, is64));
    } else {
      set_nzcv(state, sh, imm_nzcv << 28u);
    }
    *state.pc = next_pc;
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 14e. Extract: EXTR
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 15. Bitfield: SBFM / UBFM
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 16. LDR Literal (GPR only: bit 26 V == 0)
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 17. Load/Store Pair: LDP / STP (GPR only: bit 26 V == 0)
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 18. Load/Store Register (Unsigned Offset; GPR only: bit 26 V == 0)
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 19. Load/Store Register (Pre/Post-index; GPR only: bit 26 V == 0)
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 20. Load/Store Register (Register Offset; GPR only: bit 26 V == 0)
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
    *state.pc = next_pc;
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
    *state.pc = next_pc;
    return HEX_OK;
  }

  // 21b. ARMv8.1-A LSE Atomic Memory Operations: LDADD/LDCLR/LDEOR/LDSET/SWP (any A/R)
  // Encoding: size[31:30] 111 000 A[23] R[22] 1 Rs[20:16] o3[15] opc[14:12] 00 Rn[9:5] Rt[4:0]
  if ((insn & 0x3F200C00u) == 0x38200000u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t rs = (insn >> 16) & 31u;
    const bool o3 = ((insn >> 15) & 1u) != 0u;
    const uint32_t opc = (insn >> 12) & 7u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    const bool is_swp = o3 && (opc == 0u);
    const bool is_arith_bit = !o3 && (opc <= 3u);
    if (is_swp || is_arith_bit) {
      const uint32_t width = 1u << size;
      const bool is64 = (size == 3u);
      uint64_t addr = 0ULL;
      uint64_t src = 0ULL;
      if (!read_gpr(state, sh, rn, true, true, addr) ||
          !read_gpr(state, sh, rs, false, is64, src)) {
        return set_fault(state, kFaultUninitRead, HEX_ERR_RESOURCE_LIMIT);
      }
      // PR #10040 review (Devin BUG_0002): ARMv8.1-A LSE atomics require natural
      // alignment to the access width; unaligned addresses fault without updating
      // memory or Rt. Regression: test_mini_arm64_emu_native.cpp.
      uint64_t old_val = 0ULL;
      if ((addr & (static_cast<uint64_t>(width) - 1ULL)) != 0ULL ||
          !mem_read(state, sh, code_ptr, eff_len, addr, width, old_val)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      uint64_t new_val = src;
      if (!is_swp) {
        if (opc == 0u) new_val = old_val + src;
        else if (opc == 1u) new_val = old_val & ~src;
        else if (opc == 2u) new_val = old_val ^ src;
        else new_val = old_val | src;
      }
      if (!mem_write(state, sh, addr, width, new_val)) {
        return set_fault(state, HEX_ARM64_FAULT_MEM_OOB, HEX_ERR_RESOURCE_LIMIT);
      }
      write_gpr(state, sh, rt, old_val, false, is64);
      *state.pc = next_pc;
      return HEX_OK;
    }
  }

  // 22. FP / SIMD instructions (v2 only; v1 fails closed with UNSUPPORTED_INSN)
  HexStatus fp_status = HEX_OK;
  if (try_exec_fp_simd(state, sh, code_ptr, eff_len, insn, cur_pc, next_pc, fp_status)) {
    return fp_status;
  }

  return set_fault(state, HEX_ARM64_FAULT_UNSUPPORTED_INSN, HEX_ERR_UNSUPPORTED);
}

}  // namespace

extern "C" {

// Internal helper for C++ callers (e.g. deobf_eval_arm64.cpp) that explicitly seed
// GPRs including 0ULL values without changing HexArm64EmuState ABI layout.
void hex_arm64_emu_mark_gpr_init(const HexArm64EmuState* state, uint32_t reg_mask) {
  if (state == nullptr) return;
  EmuInitShadow* sh = find_shadow(state);
  if (sh == nullptr) sh = alloc_shadow(state);
  if (sh == nullptr) return;
  sh->gpr_init_mask |= reg_mask;
  for (uint32_t i = 0u; i < 31u; ++i) {
    if (((reg_mask >> i) & 1u) != 0u) {
      sh->shadow_x[i] = state->x[i];
    }
  }
}

// Native callers must be able to seed zero-valued registers and bytes without
// relying on the change-detection heuristic. No public WASM ABI change.
void hex_arm64_emu_mark_inputs_v2(const HexArm64EmuStateV2* state, uint32_t reg_mask,
                                  uint32_t stack_off, uint32_t stack_len) {
  if (!state || stack_off > HEX_ARM64_EMU_STACK_SIZE ||
      stack_len > HEX_ARM64_EMU_STACK_SIZE - stack_off) return;
  EmuInitShadow* sh = find_shadow(state);
  if (!sh) sh = alloc_shadow(state);
  if (!sh) return;
  sh->gpr_init_mask |= reg_mask & 0x7fffffffu;
  for (uint32_t i = 0u; i < 31u; ++i)
    if (reg_mask & (1u << i)) sh->shadow_x[i] = state->x[i];
  for (uint32_t i = stack_off; i < stack_off + stack_len; ++i) {
    sh->shadow_stack[i] = state->stack[i];
    sh->stack_init[i >> 3u] |= static_cast<uint8_t>(1u << (i & 7u));
  }
}

HEX_WASM_EXPORT("hex_arm64_emu_init")
HexStatus hex_arm64_emu_init(
    HexArm64EmuState* state, uint64_t entry_pc, uint64_t code_va,
    uint32_t code_len, uint32_t step_limit) {
  if (state == nullptr || code_len < 4u || step_limit == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (alloc_shadow(state) == nullptr) {
    return HEX_ERR_RESOURCE_LIMIT;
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
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_arm64_emu_step")
HexStatus hex_arm64_emu_step(
    HexArm64EmuState* state, const uint8_t* code_ptr, uint32_t code_len) {
  if (state == nullptr || code_ptr == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  return emu_step_core(make_view_v1(state), code_ptr, code_len);
}

HEX_WASM_EXPORT("hex_arm64_emu_set_gpr_init_mask")
HexStatus hex_arm64_emu_set_gpr_init_mask(const void* state, uint32_t mask) {
  if (state == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  EmuInitShadow* sh = find_shadow(state);
  if (sh == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  sh->gpr_init_mask |= mask;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_arm64_emu_release")
HexStatus hex_arm64_emu_release(const void* state) {
  if (state == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  return release_shadow(state) ? HEX_OK : HEX_ERR_INVALID_ARG;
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

HEX_WASM_EXPORT("hex_arm64_emu_init_v2")
HexStatus hex_arm64_emu_init_v2(
    HexArm64EmuStateV2* state, uint64_t entry_pc, uint64_t code_va,
    uint32_t code_len, uint32_t step_limit) {
  if (state == nullptr || code_len < 4u || step_limit == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (alloc_shadow(state) == nullptr) {
    return HEX_ERR_RESOURCE_LIMIT;
  }
  state->version = HEX_ARM64_EMU_STATE_V2_VERSION;
  state->size = sizeof(HexArm64EmuStateV2);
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
  for (uint32_t r = 0u; r < 32u; ++r) {
    for (uint32_t b = 0u; b < 16u; ++b) {
      state->v[r][b] = 0u;
    }
  }
  state->fpcr = 0u;
  state->fpsr = 0u;
  state->v_init_mask = 0u;
  state->reserved = 0u;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_arm64_emu_step_v2")
HexStatus hex_arm64_emu_step_v2(
    HexArm64EmuStateV2* state, const uint8_t* code_ptr, uint32_t code_len) {
  if (state == nullptr || code_ptr == nullptr ||
      state->version != HEX_ARM64_EMU_STATE_V2_VERSION ||
      state->size != sizeof(HexArm64EmuStateV2)) {
    return HEX_ERR_INVALID_ARG;
  }
  return emu_step_core(make_view_v2(state), code_ptr, code_len);
}

HEX_WASM_EXPORT("hex_arm64_emu_run_v2")
HexStatus hex_arm64_emu_run_v2(
    HexArm64EmuStateV2* state, const uint8_t* code_ptr, uint32_t code_len) {
  if (state == nullptr || code_ptr == nullptr ||
      state->version != HEX_ARM64_EMU_STATE_V2_VERSION ||
      state->size != sizeof(HexArm64EmuStateV2)) {
    return HEX_ERR_INVALID_ARG;
  }
  while (state->halted == 0u) {
    const HexStatus st = hex_arm64_emu_step_v2(state, code_ptr, code_len);
    if (st != HEX_OK) {
      return st;
    }
  }
  return (state->fault_code == HEX_ARM64_FAULT_HALTED_RET) ? HEX_OK : HEX_ERR_RESOURCE_LIMIT;
}

}  // extern "C"
